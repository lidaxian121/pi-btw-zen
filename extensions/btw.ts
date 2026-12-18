import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { Api, AssistantMessage, Message, Model, SimpleStreamOptions, ToolCall } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ProviderConfig,
  SessionManager,
  type Theme,
  buildSessionContext,
  convertToLlm,
  createBashTool,
  createEditTool,
  createFindTool,
  createGrepTool,
  createLsTool,
  createReadTool,
  createWriteTool,
  getMarkdownTheme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type Focusable,
  Input,
  Key,
  Markdown,
  type OverlayHandle,
  type OverlayOptions,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

type StreamSimple = NonNullable<ProviderConfig["streamSimple"]>;
type Selection = Pick<Model<Api>, "provider" | "id" | "api">;
type ViewMode = "modal" | "wide" | "zen";
type ToolMode = "readonly" | "full" | "off";
type ForkTargetMode = "switch" | "window" | "save";

interface CapturedMainRequest extends Selection {
  sessionId: string;
  messages: readonly Message[];
  length: number;
  tailMessages: Message[];
  anchorLeafId: string | null;
  options: SimpleStreamOptions;
  revision: number;
}

interface ToolStepRecord {
  name: string;
  preview: string;
  status: "running" | "ok" | "error" | "blocked";
}

interface BtwExchange {
  question: string;
  userMessage: Message;
  // All assistant + toolResult messages produced during this exchange (in order),
  // used for exact multi-turn cache replay and full-fidelity /btw:fork persistence.
  turnMessages: Message[];
  completed: boolean;
  toolSteps: ToolStepRecord[];
  thinkingText: string;
  answerText: string;
  errorText?: string;
  streaming: boolean;
  // First-turn prompt cache stats (shows main-session prefix hit rate) + total usage across all rounds
  firstTurnInput: number;
  firstTurnCacheRead: number;
  totalInput: number;
  totalCacheRead: number;
  totalOutput: number;
  totalCostUsd: number;
  rounds: number;
  provider: string;
}

const OBSERVERS = Symbol.for("pi-btw-zen/observers/v1");
const BTW_STATUS_KEY = "pi-btw-zen-view";
const MAX_TOOL_ROUNDS = 12;

const READONLY_ALLOWED_TOOLS = new Set(["read", "bash", "grep", "find", "ls"]);
const FULL_ALLOWED_TOOLS = new Set(["read", "bash", "grep", "find", "ls", "edit", "write"]);

type CaptureFn = (model: Model<Api>, messages: readonly Message[], options: SimpleStreamOptions) => void;
type ObserversMap = WeakMap<AbortSignal, CaptureFn>;
type ObservedStreamSimple = StreamSimple & { [OBSERVERS]?: ObserversMap };

function matchesSelection(a: Selection, b: Selection): boolean {
  return a.provider === b.provider && a.id === b.id && a.api === b.api;
}

function replayOptions(options: SimpleStreamOptions): SimpleStreamOptions {
  const {
    temperature,
    samplingParams,
    maxTokens,
    transport,
    cacheRetention,
    identity,
    metadata,
    timeoutMs,
    websocketConnectTimeoutMs,
    maxRetries,
    maxRetryDelayMs,
    onPayload,
    toolChoice,
    reasoning,
    thinkingBudgets,
  } = options;
  return {
    temperature,
    samplingParams,
    maxTokens,
    transport,
    cacheRetention,
    identity,
    metadata,
    timeoutMs,
    websocketConnectTimeoutMs,
    maxRetries,
    maxRetryDelayMs,
    onPayload,
    toolChoice,
    reasoning,
    thinkingBudgets,
  };
}

// Keep tools, system prompt, and tool_choice byte-identical to the main request
// so prefix KV-caching reuses the entire main session context even when running tools.
function buildSideUserPrompt(question: string, isFirstTurn: boolean, toolMode: ToolMode): string {
  if (toolMode === "off") {
    return isFirstTurn
      ? `${question}\n\n(Side question / BTW: answer directly in text based on the conversation so far. Tools are disabled in this mode, so do not call any tools.)`
      : `${question}\n\n(Side follow-up: answer in text only without calling any tools.)`;
  }
  if (toolMode === "readonly") {
    return isFirstTurn
      ? `${question}\n\n(Side question / BTW: you may use read or read-only bash commands to inspect files and verify facts, but stay read-only and do not modify files or workspace state.)`
      : `${question}\n\n(Side follow-up: stay read-only; you may inspect files or run read-only commands, but do not edit or write files.)`;
  }
  return isFirstTurn
    ? `${question}\n\n(Side question / BTW: you may read files, run commands, or make edits if explicitly asked; prefer staying read-only unless modification is requested.)`
    : `${question}\n\n(Side follow-up: use tools as needed and answer concisely.)`;
}

function observeProvider(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  model: Selection,
): ObserversMap | undefined {
  const id = model.provider;
  const native = ctx.modelRegistry.getRegisteredNativeProvider(id);
  const registration = ctx.modelRegistry.getRegisteredProviderConfig(id);
  const stream: ObservedStreamSimple | undefined = native?.streamSimple ?? registration?.streamSimple;
  const existing = stream?.[OBSERVERS];

  if (!native && registration?.api && registration.api !== model.api) {
    if (!existing || registration.models) return undefined;
    pi.registerProvider(id, { api: model.api, streamSimple: stream });
  }
  if (existing) return existing;

  const provider = native ?? ctx.modelRegistry.getProvider(id);
  if (!provider) return undefined;

  const observers: ObserversMap = new WeakMap();
  const decorated: StreamSimple = (target, context, options) => {
    if (options?.signal && !options.signal.aborted) {
      observers.get(options.signal)?.(target, context.messages, options);
    }
    return provider.streamSimple(target, context, options);
  };
  Object.defineProperty(decorated, OBSERVERS, { value: observers });

  if (native) {
    pi.registerProvider({ ...native, streamSimple: decorated });
  } else {
    pi.registerProvider(id, { api: model.api, streamSimple: decorated });
  }
  return observers;
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function summarizeToolSteps(steps: ToolStepRecord[]): string {
  if (steps.length === 0) return "";
  const counts = new Map<string, number>();
  for (const s of steps) {
    counts.set(s.name, (counts.get(s.name) ?? 0) + 1);
  }
  const breakdown = [...counts.entries()].map(([name, n]) => `${n} ${name}`).join(", ");
  return `tools ${steps.length} (${breakdown})`;
}

function formatToolCallPreview(call: ToolCall): string {
  const args = (call.arguments ?? {}) as Record<string, unknown>;
  const raw =
    typeof args.path === "string"
      ? args.path
      : typeof args.command === "string"
        ? args.command
        : typeof args.pattern === "string"
          ? args.pattern
          : "";
  const oneLine = raw.replace(/\s+/g, " ").trim();
  return oneLine.length > 64 ? `${oneLine.slice(0, 61)}...` : oneLine;
}

function formatDisplayCost(costUsd: number): string {
  const symbol = process.env.PI_BTW_CURRENCY_SYMBOL?.trim();
  const rate = Number(process.env.PI_BTW_USD_RATE);
  if (symbol && Number.isFinite(rate) && rate > 0) {
    const converted = costUsd * rate;
    return `${symbol}${converted < 1 ? converted.toFixed(4) : converted.toFixed(2)}`;
  }
  return `$${costUsd < 0.01 ? costUsd.toFixed(4) : costUsd.toFixed(3)}`;
}

// Use strictly unambiguous ASCII separators so tmux and CJK terminals never miscalculate
// column widths on 100%-wide rows.
function formatExchangeStats(ex: BtwExchange): string {
  const parts: string[] = [];
  if (ex.toolSteps.length > 0) {
    parts.push(summarizeToolSteps(ex.toolSteps));
  }
  const promptTotal = ex.totalInput + ex.totalCacheRead;
  const hitRate = promptTotal > 0 ? `${((ex.totalCacheRead / promptTotal) * 100).toFixed(1)}%` : "--";
  parts.push(
    `cache ${hitRate}`,
    `in ${formatCompactTokens(ex.totalInput)}`,
    `hit ${formatCompactTokens(ex.totalCacheRead)}`,
    `out ${formatCompactTokens(ex.totalOutput)}`,
  );
  if (ex.totalCostUsd > 0) {
    parts.push(formatDisplayCost(ex.totalCostUsd));
  }
  return parts.join(" | ");
}

function copyTextToClipboard(text: string): boolean {
  const candidates: Array<[string, string[]]> = [
    ["wl-copy", []],
    ["xclip", ["-selection", "clipboard"]],
    ["xsel", ["--clipboard", "--input"]],
    ["pbcopy", []],
  ];
  for (const [cmd, args] of candidates) {
    try {
      const res = spawnSync(cmd, args, { input: text, encoding: "utf8", timeout: 2000 });
      if (res.status === 0) return true;
    } catch {
      // Try next clipboard helper.
    }
  }
  return false;
}

function padLineToWidth(line: string, width: number): string {
  if (width <= 0) return "";
  const clipped = visibleWidth(line) > width ? truncateToWidth(line, width) : line;
  const pad = Math.max(0, width - visibleWidth(clipped));
  return clipped + " ".repeat(pad);
}

function resolvePiExecutable(): string {
  const envBin = process.env.PI_BIN?.trim();
  if (envBin) return envBin;
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const res = spawnSync(cmd, ["pi"], { encoding: "utf8", timeout: 1500 });
    const first = res.stdout?.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (res.status === 0 && first && existsSync(first)) {
      return first;
    }
  } catch {
    // Fall back to plain "pi".
  }
  return "pi";
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function isInsideTmux(): boolean {
  return Boolean(process.env.TMUX);
}

function toolModeLabel(mode: ToolMode): string {
  if (mode === "readonly") return "tools:ro";
  if (mode === "full") return "tools:full";
  return "tools:off";
}

function nextToolMode(mode: ToolMode): ToolMode {
  if (mode === "readonly") return "full";
  if (mode === "full") return "off";
  return "readonly";
}

type ExecutableTool = {
  execute: (
    toolCallId: string,
    params: any,
    signal?: AbortSignal,
    onUpdate?: (partial: any) => void,
  ) => Promise<{ content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>; isError?: boolean }>;
};

function createBuiltinToolMap(cwd: string): Map<string, ExecutableTool> {
  const map = new Map<string, ExecutableTool>();
  map.set("read", createReadTool(cwd) as unknown as ExecutableTool);
  map.set("bash", createBashTool(cwd) as unknown as ExecutableTool);
  map.set("edit", createEditTool(cwd) as unknown as ExecutableTool);
  map.set("write", createWriteTool(cwd) as unknown as ExecutableTool);
  map.set("grep", createGrepTool(cwd) as unknown as ExecutableTool);
  map.set("find", createFindTool(cwd) as unknown as ExecutableTool);
  map.set("ls", createLsTool(cwd) as unknown as ExecutableTool);
  return map;
}

export default function piBtwZenExtension(pi: ExtensionAPI): void {
  let latestMain: CapturedMainRequest | undefined;
  let mainRevision = 0;
  let activeRun: { signal: AbortSignal; observers: ObserversMap } | undefined;

  let threadAnchor: CapturedMainRequest | undefined;
  let exchanges: BtwExchange[] = [];
  let pendingController: AbortController | undefined;
  let showThinking = false;
  let viewMode: ViewMode = "modal";
  let lastNonZenMode: "modal" | "wide" = "modal";
  let toolMode: ToolMode = "readonly";
  let lastCommandCtx: ExtensionCommandContext | undefined;

  let cachedToolCwd: string | undefined;
  let cachedTools: Map<string, ExecutableTool> | undefined;

  // Persisted UI state across overlay tear-down/reopen (required when changing overlayOptions)
  let savedDraft = "";
  let savedScrollOffset = 0;
  let savedAutoFollow = true;
  let savedForkPromptOpen = false;

  interface OverlayController {
    tui: TUI;
    handle?: OverlayHandle;
    close: (preserveUiState?: boolean) => void;
    requestRender: (force?: boolean) => void;
    scrollToBottom: () => void;
    focus: () => void;
    unfocus: () => void;
    hideToMain: () => void;
    showFromMain: () => void;
    isFocused: () => boolean;
    isHidden: () => boolean;
    getDraft: () => string;
    getScrollState: () => { scrollOffset: number; autoFollow: boolean; forkPromptOpen: boolean };
  }

  let activeOverlay: OverlayController | undefined;

  function getToolMap(cwd: string): Map<string, ExecutableTool> {
    if (!cachedTools || cachedToolCwd !== cwd) {
      cachedTools = createBuiltinToolMap(cwd);
      cachedToolCwd = cwd;
    }
    return cachedTools;
  }

  function setHiddenStatus(ctx: ExtensionContext | undefined, visible: boolean): void {
    if (!ctx || !ctx.hasUI) return;
    try {
      ctx.ui.setStatus(
        BTW_STATUS_KEY,
        visible ? "btw: zen hidden (Alt+/ return | Alt+Z exit)" : undefined,
      );
    } catch {
      // Ignore stale context during reload/shutdown.
    }
  }

  function detachObserver(): void {
    if (activeRun) {
      activeRun.observers.delete(activeRun.signal);
      activeRun = undefined;
    }
  }

  function abortPending(): void {
    if (pendingController) {
      const ctrl = pendingController;
      pendingController = undefined;
      ctrl.abort();
    }
  }

  function clearThread(): void {
    abortPending();
    exchanges = [];
    threadAnchor = undefined;
    savedScrollOffset = 0;
    savedAutoFollow = true;
    savedForkPromptOpen = false;
    activeOverlay?.requestRender();
  }

  function resetAll(_event?: unknown, ctx?: ExtensionContext): void {
    detachObserver();
    abortPending();
    latestMain = undefined;
    threadAnchor = undefined;
    exchanges = [];
    savedDraft = "";
    savedScrollOffset = 0;
    savedAutoFollow = true;
    savedForkPromptOpen = false;
    setHiddenStatus(ctx ?? lastCommandCtx, false);
    if (activeOverlay) {
      const overlay = activeOverlay;
      activeOverlay = undefined;
      overlay.close(false);
    }
  }

  pi.on("session_start", resetAll);
  pi.on("session_shutdown", resetAll);
  pi.on("session_tree", resetAll);
  pi.on("session_compact", resetAll);
  pi.on("model_select", resetAll);
  pi.on("agent_end", detachObserver);

  pi.on("turn_start", (_event, ctx) => {
    detachObserver();
    const { model, signal } = ctx;
    if (!model || !signal || model.api === "pi-virtual") return;
    const observers = observeProvider(pi, ctx, model);
    if (!observers) return;
    const sessionId = ctx.sessionManager.getSessionId();
    const leafIdAtStart = ctx.sessionManager.getLeafId();
    activeRun = { signal, observers };
    observers.set(signal, (target, messages, options) => {
      if (options.sessionId !== sessionId || !matchesSelection(target, model)) return;
      mainRevision += 1;
      latestMain = {
        provider: target.provider,
        id: target.id,
        api: target.api,
        sessionId,
        messages,
        length: messages.length,
        tailMessages: [],
        anchorLeafId: leafIdAtStart,
        options: replayOptions(options),
        revision: mainRevision,
      };
      activeOverlay?.requestRender();
    });
  });

  pi.on("turn_end", (event, ctx) => {
    if (!latestMain || latestMain.sessionId !== ctx.sessionManager.getSessionId()) return;
    const msg = event.message as AssistantMessage | undefined;
    if (!msg || msg.role !== "assistant") return;
    if (msg.stopReason === "error" || msg.stopReason === "aborted") return;

    const hasToolCalls = Array.isArray(msg.content) && msg.content.some((b) => b.type === "toolCall");
    if (hasToolCalls) {
      if (event.toolResults && event.toolResults.length > 0) {
        latestMain.tailMessages = [msg, ...(event.toolResults as unknown as Message[])];
        const lastToolEntryId = event.toolResultEntryIds?.[event.toolResultEntryIds.length - 1];
        latestMain.anchorLeafId = lastToolEntryId ?? event.messageEntryId ?? ctx.sessionManager.getLeafId();
        mainRevision += 1;
        latestMain.revision = mainRevision;
      }
    } else {
      latestMain.tailMessages = [msg];
      latestMain.anchorLeafId = event.messageEntryId ?? ctx.sessionManager.getLeafId();
      mainRevision += 1;
      latestMain.revision = mainRevision;
    }
    activeOverlay?.requestRender();
  });

  function buildAnchorFromSession(
    ctx: ExtensionContext,
    model: Model<Api>,
  ): CapturedMainRequest | undefined {
    const leafId = ctx.sessionManager.getLeafId();
    const entries = ctx.sessionManager.getEntries();
    const llmMessages: Message[] =
      entries.length > 0
        ? (convertToLlm(buildSessionContext(entries, leafId).messages) as Message[])
        : [];

    const hasSystem = llmMessages.some((m) => (m as { role: string }).role === "system");
    if (!hasSystem) {
      const sysPrompt = ctx.getSystemPrompt();
      if (sysPrompt) {
        llmMessages.unshift({
          role: "system",
          content: sysPrompt,
          timestamp: Date.now(),
        } as Message);
      }
    }

    const thinkingLevel = pi.getThinkingLevel();
    const options: SimpleStreamOptions = {
      ...(thinkingLevel && thinkingLevel !== "off" ? { reasoning: thinkingLevel } : {}),
    };

    return {
      provider: model.provider,
      id: model.id,
      api: model.api,
      sessionId: ctx.sessionManager.getSessionId(),
      messages: llmMessages,
      length: llmMessages.length,
      tailMessages: [],
      anchorLeafId: leafId,
      options,
      revision: mainRevision,
    };
  }

  function resolveReadyAnchor(ctx: ExtensionContext): { anchor: CapturedMainRequest; model: Model<Api> } | { error: string } {
    const model = ctx.model;
    if (!model) {
      return { error: "No active model selected." };
    }
    if (threadAnchor && matchesSelection(threadAnchor, model) && threadAnchor.sessionId === ctx.sessionManager.getSessionId()) {
      return { anchor: threadAnchor, model };
    }
    if (latestMain && matchesSelection(latestMain, model) && latestMain.sessionId === ctx.sessionManager.getSessionId()) {
      threadAnchor = {
        ...latestMain,
        tailMessages: [...latestMain.tailMessages],
      };
      return { anchor: threadAnchor, model };
    }
    const reconstructed = buildAnchorFromSession(ctx, model);
    if (reconstructed) {
      threadAnchor = reconstructed;
      return { anchor: threadAnchor, model };
    }
    return { error: "Unable to build BTW context for the current session." };
  }

  function createForkedSessionFile(ctx: ExtensionContext): { path: string; exchangesIncluded: number } {
    const completed = exchanges.filter((e) => e.completed && e.turnMessages.length > 0);
    const anchorLeafId =
      threadAnchor?.anchorLeafId ?? latestMain?.anchorLeafId ?? ctx.sessionManager.getLeafId();
    const sourceSessionFile = ctx.sessionManager.getSessionFile();

    let forkedSm: SessionManager | undefined;
    let forkedPath: string | undefined;

    if (sourceSessionFile && existsSync(sourceSessionFile) && anchorLeafId) {
      try {
        const reader = SessionManager.open(sourceSessionFile, ctx.sessionManager.getSessionDir());
        if (reader.getEntry(anchorLeafId)) {
          const branchedPath = reader.createBranchedSession(anchorLeafId);
          if (branchedPath) {
            forkedSm = reader;
            forkedPath = branchedPath;
          }
        }
      } catch {
        // Fall through to in-memory branch copy fallback below.
      }
    }

    if (!forkedSm || !forkedPath) {
      const fresh = SessionManager.create(ctx.cwd, ctx.sessionManager.getSessionDir());
      const branch = ctx.sessionManager.getBranch(anchorLeafId ?? undefined);
      for (const entry of branch) {
        if (entry.type === "message") {
          const msg = entry.message;
          if (msg.role !== "branchSummary" && msg.role !== "compactionSummary") {
            fresh.appendMessage(msg);
          }
        } else if (entry.type === "model_change") {
          fresh.appendModelChange(entry.provider, entry.modelId);
        } else if (entry.type === "thinking_level_change") {
          fresh.appendThinkingLevelChange(entry.thinkingLevel);
        } else if (entry.type === "compaction") {
          fresh.appendCompaction(
            entry.summary,
            null,
            entry.tokensBefore,
            entry.details,
            entry.fromHook,
            entry.usage,
          );
        } else if (entry.type === "branch_summary") {
          fresh.appendCustomMessageEntry("btw-fork-summary", entry.summary, true);
        }
      }
      if (ctx.model && !branch.some((e) => e.type === "model_change")) {
        fresh.appendModelChange(ctx.model.provider, ctx.model.id);
      }
      forkedSm = fresh;
      forkedPath = fresh.getSessionFile();
    }

    for (const ex of completed) {
      forkedSm.appendMessage({
        role: "user",
        content: [{ type: "text", text: ex.question }],
        timestamp: ex.userMessage.timestamp,
      });
      for (const m of ex.turnMessages) {
        forkedSm.appendMessage(m);
      }
    }

    const firstQ = completed[0]?.question.replace(/\s+/g, " ").trim().slice(0, 48);
    forkedSm.appendSessionInfo(firstQ ? `BTW Fork: ${firstQ}` : "BTW Fork");

    const finalPath = forkedSm.getSessionFile() ?? forkedPath;
    if (!finalPath) {
      throw new Error("Failed to create a persisted session file.");
    }
    return { path: finalPath, exchangesIncluded: completed.length };
  }

  async function executeFork(
    mode: ForkTargetMode,
    ctx: ExtensionCommandContext,
  ): Promise<void> {
    if (pendingController) {
      ctx.ui.notify("BTW is still streaming. Wait for it to finish or press Esc to cancel before forking.", "warning");
      return;
    }
    const completedCount = exchanges.filter((e) => e.completed && e.turnMessages.length > 0).length;
    if (completedCount === 0 && !threadAnchor && !latestMain) {
      ctx.ui.notify("No BTW context to fork yet. Complete at least one turn first.", "warning");
      return;
    }

    if (mode === "switch" && !ctx.isIdle()) {
      ctx.ui.notify("Main session is busy. Use [2] new tmux window or [3] save only instead.", "warning");
      return;
    }

    let forked: { path: string; exchangesIncluded: number };
    try {
      forked = createForkedSessionFile(ctx);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`Fork failed: ${msg}`, "error");
      return;
    }

    const piExe = resolvePiExecutable();
    const launchCmd = `${piExe} --session ${shellQuote(forked.path)}`;

    if (mode === "window") {
      if (isInsideTmux()) {
        const res = spawnSync(
          "tmux",
          ["new-window", "-c", ctx.cwd, "-n", "btw-fork", piExe, "--session", forked.path],
          { encoding: "utf8", timeout: 5000 },
        );
        if (res.status === 0) {
          ctx.ui.notify(
            `Forked BTW (${forked.exchangesIncluded} turn${forked.exchangesIncluded === 1 ? "" : "s"}) into a new tmux window (btw-fork). Original session untouched.`,
            "info",
          );
          return;
        }
      }
      const copied = copyTextToClipboard(launchCmd);
      ctx.ui.notify(
        `Forked BTW (${forked.exchangesIncluded} turn${forked.exchangesIncluded === 1 ? "" : "s"}). ${copied ? "Launch command copied:" : "Run in another terminal:"}\n${launchCmd}`,
        "info",
      );
      return;
    }

    if (mode === "save") {
      const copied = copyTextToClipboard(launchCmd);
      ctx.ui.notify(
        `Saved forked session (${forked.exchangesIncluded} BTW turn${forked.exchangesIncluded === 1 ? "" : "s"}). Open via /resume or${copied ? " (copied)" : ""}:\n${launchCmd}`,
        "info",
      );
      return;
    }

    const parentFile = ctx.sessionManager.getSessionFile();
    setHiddenStatus(ctx, false);
    if (activeOverlay) {
      const ov = activeOverlay;
      activeOverlay = undefined;
      ov.close(false);
    }
    exchanges = [];
    threadAnchor = undefined;
    savedDraft = "";

    const result = await ctx.switchSession(forked.path);
    if (result.cancelled) {
      ctx.ui.notify(`Switch cancelled; forked session saved at:\n${forked.path}`, "warning");
      return;
    }
    ctx.ui.notify(
      `Switched to forked session (${forked.exchangesIncluded} BTW turn${forked.exchangesIncluded === 1 ? "" : "s"}, full tools enabled).${parentFile ? " Use /resume to return to the original session." : ""}`,
      "info",
    );
  }

  async function executeSingleToolCall(
    call: ToolCall,
    mode: ToolMode,
    ctx: ExtensionContext,
    signal: AbortSignal,
    step: ToolStepRecord,
  ): Promise<Message> {
    const allowedSet =
      mode === "full" ? FULL_ALLOWED_TOOLS : mode === "readonly" ? READONLY_ALLOWED_TOOLS : new Set<string>();

    if (!allowedSet.has(call.name)) {
      step.status = "blocked";
      activeOverlay?.requestRender();
      const reason =
        mode === "off"
          ? `Tool "${call.name}" is disabled in BTW (tools:off). Answer from existing context or switch mode with Ctrl+T.`
          : mode === "readonly"
            ? `Tool "${call.name}" is blocked in BTW read-only mode (tools:ro). Answer without modifying files, or tell the user to press Ctrl+T (tools:full) or Ctrl+F (fork).`
            : `Tool "${call.name}" is not available in BTW side channel.`;
      return {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text: reason }],
        isError: true,
        timestamp: Date.now(),
      } as Message;
    }

    const tool = getToolMap(ctx.cwd).get(call.name);
    if (!tool) {
      step.status = "blocked";
      activeOverlay?.requestRender();
      return {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text: `Tool "${call.name}" is not supported in BTW.` }],
        isError: true,
        timestamp: Date.now(),
      } as Message;
    }

    try {
      const res = await tool.execute(call.id, call.arguments ?? {}, signal);
      step.status = res.isError ? "error" : "ok";
      activeOverlay?.requestRender();
      return {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: res.content && res.content.length > 0 ? res.content : [{ type: "text", text: "(empty tool output)" }],
        isError: Boolean(res.isError),
        timestamp: Date.now(),
      } as Message;
    } catch (err) {
      step.status = "error";
      activeOverlay?.requestRender();
      const msg = err instanceof Error ? err.message : String(err);
      return {
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text: `Tool error: ${msg}` }],
        isError: true,
        timestamp: Date.now(),
      } as Message;
    }
  }

  async function sendBtwQuestion(question: string, ctx: ExtensionContext): Promise<BtwExchange | undefined> {
    const trimmed = question.trim();
    if (!trimmed) return undefined;
    if (pendingController) {
      ctx.ui.notify("/btw is still streaming. Press Esc to cancel before asking another question.", "warning");
      return undefined;
    }

    const resolved = resolveReadyAnchor(ctx);
    if ("error" in resolved) {
      ctx.ui.notify(resolved.error, "warning");
      return undefined;
    }

    const { anchor, model } = resolved;
    const activeToolMode = toolMode;
    const isFirstTurn = exchanges.length === 0;
    const userMessage: Message = {
      role: "user",
      content: buildSideUserPrompt(trimmed, isFirstTurn, activeToolMode),
      timestamp: Date.now(),
    };

    const messages: Message[] = anchor.messages.slice(0, anchor.length);
    if (anchor.tailMessages.length > 0) {
      messages.push(...anchor.tailMessages);
    }
    for (const prev of exchanges) {
      if (prev.completed && prev.turnMessages.length > 0) {
        messages.push(prev.userMessage, ...prev.turnMessages);
      }
    }
    messages.push(userMessage);

    const exchange: BtwExchange = {
      question: trimmed,
      userMessage,
      turnMessages: [],
      completed: false,
      toolSteps: [],
      thinkingText: "",
      answerText: "",
      streaming: true,
      firstTurnInput: 0,
      firstTurnCacheRead: 0,
      totalInput: 0,
      totalCacheRead: 0,
      totalOutput: 0,
      totalCostUsd: 0,
      rounds: 0,
      provider: model.provider,
    };
    exchanges.push(exchange);
    activeOverlay?.scrollToBottom();
    activeOverlay?.requestRender();

    const controller = new AbortController();
    pendingController = controller;

    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        if (pendingController !== controller || controller.signal.aborted) break;

        let roundThinking = "";
        let roundAnswer = "";
        const baseThinking = exchange.thinkingText;

        const eventStream = ctx.modelRegistry.streamSimple(
          model,
          { messages },
          {
            ...anchor.options,
            sessionId: anchor.sessionId,
            signal: controller.signal,
            disableContinuation: true,
            ...(model.api === "openai-codex-responses" ? { transport: "sse" as const } : {}),
          },
        );

        for await (const ev of eventStream) {
          if (pendingController !== controller) break;
          if (ev.type === "thinking_delta") {
            roundThinking += ev.delta;
            exchange.thinkingText = baseThinking ? `${baseThinking}\n\n${roundThinking}` : roundThinking;
            activeOverlay?.requestRender();
          } else if (ev.type === "text_delta") {
            roundAnswer += ev.delta;
            exchange.answerText = roundAnswer;
            activeOverlay?.requestRender();
          }
        }

        const finalMsg = await eventStream.result();
        if (pendingController !== controller) {
          exchange.streaming = false;
          activeOverlay?.requestRender();
          return exchange;
        }

        const rIn = finalMsg.usage?.input ?? 0;
        const rCr = finalMsg.usage?.cacheRead ?? 0;
        const rOut = finalMsg.usage?.output ?? 0;
        const rCost = finalMsg.usage?.cost?.total ?? 0;
        if (round === 0) {
          exchange.firstTurnInput = rIn;
          exchange.firstTurnCacheRead = rCr;
        }
        exchange.totalInput += rIn;
        exchange.totalCacheRead += rCr;
        exchange.totalOutput += rOut;
        exchange.totalCostUsd += rCost;
        exchange.rounds += 1;

        if (finalMsg.stopReason === "aborted") {
          exchange.errorText = "(cancelled)";
          break;
        }
        if (finalMsg.stopReason === "error") {
          exchange.errorText = finalMsg.errorMessage || "Request failed";
          break;
        }

        const toolCalls = finalMsg.content.filter((p): p is ToolCall => p.type === "toolCall");
        const textBlocks = finalMsg.content
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("\n");

        if (toolCalls.length === 0) {
          exchange.turnMessages.push(finalMsg);
          exchange.answerText = textBlocks || "(no text response)";
          exchange.completed = true;
          break;
        }

        // In tools:off mode, do not execute tools or loop — just report cleanly.
        if (activeToolMode === "off") {
          exchange.turnMessages.push(finalMsg);
          exchange.answerText =
            textBlocks ||
            `(Model requested tools: ${toolCalls.map((c) => c.name).join(", ")}. Press Ctrl+T to enable tools in BTW.)`;
          exchange.completed = Boolean(textBlocks);
          break;
        }

        // Execute requested tools locally while keeping the main prompt prefix untouched.
        exchange.turnMessages.push(finalMsg);
        messages.push(finalMsg);

        if (round === MAX_TOOL_ROUNDS - 1) {
          exchange.errorText = `Reached BTW tool round limit (${MAX_TOOL_ROUNDS}). Press Ctrl+F to fork into a full session.`;
          exchange.answerText = textBlocks || exchange.answerText;
          break;
        }

        // Clear intermediate pre-tool narration so final answer stays crisp once tools return.
        exchange.answerText = "";

        for (const call of toolCalls) {
          if (pendingController !== controller || controller.signal.aborted) break;
          const step: ToolStepRecord = {
            name: call.name,
            preview: formatToolCallPreview(call),
            status: "running",
          };
          exchange.toolSteps.push(step);
          activeOverlay?.scrollToBottom();
          activeOverlay?.requestRender();

          const toolResultMsg = await executeSingleToolCall(call, activeToolMode, ctx, controller.signal, step);
          exchange.turnMessages.push(toolResultMsg);
          messages.push(toolResultMsg);
        }
      }
      exchange.streaming = false;
    } catch (err) {
      exchange.streaming = false;
      if (controller.signal.aborted) {
        exchange.errorText = "(cancelled)";
      } else {
        exchange.errorText = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (pendingController === controller) {
        pendingController = undefined;
      }
      activeOverlay?.requestRender();
    }

    return exchange;
  }

  function buildOverlayOptions(mode: ViewMode): OverlayOptions {
    if (mode === "zen") {
      return {
        width: "100%",
        maxHeight: "100%",
        anchor: "top-left",
        row: 0,
        col: 0,
        margin: 0,
        nonCapturing: true,
      };
    }
    if (mode === "wide") {
      return {
        width: "100%",
        maxHeight: "76%",
        anchor: "top-center",
        margin: { top: 1, bottom: 1, left: 0, right: 0 },
        nonCapturing: true,
      };
    }
    return {
      width: "82%",
      minWidth: 50,
      maxHeight: "76%",
      anchor: "top-center",
      margin: { top: 1, bottom: 1, left: 2, right: 2 },
      nonCapturing: true,
    };
  }

  function computeExactOverlayMaxHeight(mode: ViewMode, termRows: number): number {
    if (mode === "zen") {
      return Math.max(6, termRows);
    }
    const availHeight = Math.max(6, termRows - 2);
    return Math.max(6, Math.min(Math.floor(termRows * 0.76), availHeight));
  }

  function switchViewMode(ctx: ExtensionCommandContext, nextMode: ViewMode): void {
    if (nextMode === "zen" && viewMode !== "zen") {
      lastNonZenMode = viewMode;
    } else if (nextMode !== "zen") {
      lastNonZenMode = nextMode;
    }

    const modeChanged = viewMode !== nextMode;
    viewMode = nextMode;

    if (!activeOverlay) {
      openBtwOverlay(ctx, undefined);
      return;
    }

    if (!modeChanged) {
      activeOverlay.showFromMain();
      activeOverlay.focus();
      activeOverlay.requestRender(true);
      return;
    }

    const prev = activeOverlay;
    savedDraft = prev.getDraft();
    const st = prev.getScrollState();
    savedScrollOffset = st.scrollOffset;
    savedAutoFollow = st.autoFollow;
    savedForkPromptOpen = st.forkPromptOpen;

    activeOverlay = undefined;
    prev.close(true);
    openBtwOverlay(ctx, undefined);
  }

  function openBtwOverlay(ctx: ExtensionCommandContext, initialQuestion?: string): void {
    lastCommandCtx = ctx;
    const mountedMode = viewMode;

    if (activeOverlay) {
      activeOverlay.showFromMain();
      activeOverlay.focus();
      activeOverlay.requestRender();
      if (initialQuestion) {
        void sendBtwQuestion(initialQuestion, ctx);
      }
      return;
    }

    void ctx.ui
      .custom<void>(
        (tui: TUI, theme: Theme, _keybindings, done) => {
          const mdTheme = getMarkdownTheme();
          const input = new Input({
            prompt: theme.fg("accent", "> "),
            placeholder: "Ask a follow-up...",
            placeholderStyle: (s) => theme.fg("dim", s),
          });
          if (savedDraft) {
            input.setValue(savedDraft);
          }

          let isFocusedState = true;
          let isHiddenState = false;
          let forkPromptOpen = savedForkPromptOpen;
          let scrollOffset = savedScrollOffset;
          let autoFollow = savedAutoFollow;
          let closed = false;
          let lastBodyHeight = 14;
          let lastTotalLines = 0;

          const mdCache = new Map<BtwExchange, { text: string; width: number; lines: readonly string[]; md: Markdown }>();

          const close = (preserveUiState = false) => {
            if (closed) return;
            closed = true;
            if (preserveUiState) {
              savedDraft = input.getValue();
              savedScrollOffset = scrollOffset;
              savedAutoFollow = autoFollow;
              savedForkPromptOpen = forkPromptOpen;
            } else {
              savedDraft = input.getValue();
              savedForkPromptOpen = false;
            }
            setHiddenStatus(ctx, false);
            if (activeOverlay === controller) {
              activeOverlay = undefined;
            }
            done();
            tui.requestRender(true);
          };

          const requestRender = (force = false) => {
            if (!closed) {
              tui.requestRender(force);
            }
          };

          const scrollToBottom = () => {
            autoFollow = true;
            scrollOffset = Number.MAX_SAFE_INTEGER;
          };

          const scrollBy = (delta: number) => {
            const maxOffset = Math.max(0, lastTotalLines - lastBodyHeight);
            const current = autoFollow ? maxOffset : Math.min(scrollOffset, maxOffset);
            const next = Math.max(0, Math.min(maxOffset, current + delta));
            scrollOffset = next;
            autoFollow = next >= maxOffset;
            requestRender();
          };

          input.onSubmit = (value) => {
            const q = value.trim();
            if (!q) return;
            input.setValue("");
            savedDraft = "";
            scrollToBottom();
            requestRender();
            void sendBtwQuestion(q, ctx);
          };

          input.onEscape = () => {
            if (forkPromptOpen) {
              forkPromptOpen = false;
              requestRender();
              return;
            }
            if (pendingController) {
              abortPending();
              requestRender();
              return;
            }
            close(false);
          };

          const controller: OverlayController = {
            tui,
            close,
            requestRender,
            scrollToBottom,
            focus: () => {
              if (isHiddenState) {
                isHiddenState = false;
                controller.handle?.setHidden(false);
                setHiddenStatus(ctx, false);
              }
              controller.handle?.focus();
              isFocusedState = true;
              input.focused = true;
              requestRender(true);
            },
            unfocus: () => {
              controller.handle?.unfocus();
              isFocusedState = false;
              input.focused = false;
              requestRender();
            },
            hideToMain: () => {
              isHiddenState = true;
              isFocusedState = false;
              input.focused = false;
              controller.handle?.unfocus();
              controller.handle?.setHidden(true);
              setHiddenStatus(ctx, true);
              requestRender(true);
            },
            showFromMain: () => {
              if (!isHiddenState) return;
              isHiddenState = false;
              controller.handle?.setHidden(false);
              setHiddenStatus(ctx, false);
              controller.handle?.focus();
              isFocusedState = true;
              input.focused = true;
              requestRender(true);
            },
            isFocused: () => isFocusedState,
            isHidden: () => isHiddenState,
            getDraft: () => input.getValue(),
            getScrollState: () => ({ scrollOffset, autoFollow, forkPromptOpen }),
          };
          activeOverlay = controller;

          function renderTranscriptLines(contentWidth: number): string[] {
            const out: string[] = [];
            if (exchanges.length === 0) {
              const hasCaptured = Boolean(
                (threadAnchor && ctx.model && matchesSelection(threadAnchor, ctx.model)) ||
                  (latestMain && ctx.model && matchesSelection(latestMain, ctx.model)),
              );
              const hasHistory = ctx.sessionManager.getEntries().length > 0;
              out.push("");
              out.push(
                ...wrapTextWithAnsi(
                  theme.fg(
                    "dim",
                    hasCaptured || hasHistory
                      ? `Main session context ready (${toolModeLabel(toolMode)}). Type a question and press Enter (cache-reusing, not saved to main history).`
                      : `Fresh session (${toolModeLabel(toolMode)}). Type a question and press Enter (not saved to main history).`,
                  ),
                  contentWidth,
                ),
              );
              out.push("");
              return out;
            }

            for (let idx = 0; idx < exchanges.length; idx++) {
              const ex = exchanges[idx];
              if (idx > 0) {
                out.push(theme.fg("border", "-".repeat(Math.max(1, contentWidth))));
              }

              const qLines = wrapTextWithAnsi(
                `${theme.bold(theme.fg("accent", "Q:"))} ${ex.question}`,
                contentWidth,
              );
              out.push(...qLines);

              if (ex.thinkingText) {
                if (showThinking) {
                  out.push(theme.fg("dim", "-- Thinking (Ctrl+O collapse) --"));
                  const tLines = wrapTextWithAnsi(theme.fg("dim", ex.thinkingText), contentWidth);
                  out.push(...tLines);
                  out.push(theme.fg("dim", "--------------------------------"));
                } else {
                  const status = ex.streaming && !ex.answerText ? "streaming..." : "collapsed";
                  out.push(
                    theme.fg("dim", `[Thinking: ${status}, ${ex.thinkingText.length} chars | Ctrl+O expand]`),
                  );
                }
              }

              // Show live per-tool lines while streaming; collapse into stats summary once finished.
              if (ex.streaming && ex.toolSteps.length > 0) {
                const visibleSteps = ex.toolSteps.slice(-6);
                for (const s of visibleSteps) {
                  const tag =
                    s.status === "running"
                      ? theme.fg("accent", "[run]")
                      : s.status === "ok"
                        ? theme.fg("dim", "[ok]")
                        : s.status === "blocked"
                          ? theme.fg("warning", "[blocked]")
                          : theme.fg("error", "[err]");
                  const detail = s.preview ? ` ${s.preview}` : "";
                  out.push(truncateToWidth(`${tag} ${s.name}${theme.fg("dim", detail)}`, contentWidth));
                }
              }

              if (ex.answerText) {
                let entry = mdCache.get(ex);
                if (!entry) {
                  const md = new Markdown(ex.answerText, 0, 0, mdTheme);
                  const lines = md.render(contentWidth);
                  entry = { text: ex.answerText, width: contentWidth, lines, md };
                  mdCache.set(ex, entry);
                } else if (entry.text !== ex.answerText || entry.width !== contentWidth) {
                  if (entry.text !== ex.answerText) entry.md.setText(ex.answerText);
                  entry.text = ex.answerText;
                  entry.width = contentWidth;
                  entry.lines = entry.md.render(contentWidth);
                }
                out.push(...entry.lines);
              } else if (ex.streaming) {
                const runningTool = [...ex.toolSteps].reverse().find((s) => s.status === "running");
                out.push(
                  theme.fg(
                    "dim",
                    runningTool
                      ? `Running ${runningTool.name}...`
                      : ex.thinkingText
                        ? "Generating answer..."
                        : "Requesting...",
                  ),
                );
              }

              if (ex.errorText) {
                out.push(theme.fg("error", `[!] ${ex.errorText}`));
              }

              if (!ex.streaming && (ex.totalInput > 0 || ex.totalCacheRead > 0 || ex.totalOutput > 0)) {
                out.push(theme.fg("dim", formatExchangeStats(ex)));
              }
            }

            return out;
          }

          const component: Component & Focusable & { dispose?(): void } = {
            get focused(): boolean {
              return isFocusedState;
            },
            set focused(value: boolean) {
              isFocusedState = value;
              input.focused = value;
            },
            invalidate(): void {
              mdCache.clear();
              input.invalidate();
            },
            dispose(): void {
              closed = true;
              setHiddenStatus(ctx, false);
              if (activeOverlay === controller) {
                activeOverlay = undefined;
              }
            },
            handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
              if (event.type === "wheel" && typeof event.wheelDelta === "number" && event.wheelDelta !== 0) {
                scrollBy(event.wheelDelta);
                return { handled: true, render: true };
              }
              return undefined;
            },
            handleInput(data: string): void {
              if (forkPromptOpen) {
                if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
                  forkPromptOpen = false;
                  requestRender();
                  return;
                }
                if (data === "1" || matchesKey(data, Key.enter)) {
                  forkPromptOpen = false;
                  requestRender();
                  void executeFork("switch", ctx);
                  return;
                }
                if (data === "2") {
                  forkPromptOpen = false;
                  requestRender();
                  void executeFork("window", ctx);
                  return;
                }
                if (data === "3") {
                  forkPromptOpen = false;
                  requestRender();
                  void executeFork("save", ctx);
                  return;
                }
                return;
              }

              if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
                if (pendingController) {
                  abortPending();
                  requestRender();
                } else {
                  close(false);
                }
                return;
              }
              if (matchesKey(data, Key.alt("z"))) {
                const next = mountedMode === "zen" ? lastNonZenMode : "zen";
                switchViewMode(ctx, next);
                return;
              }
              if (matchesKey(data, Key.alt("w"))) {
                const next = mountedMode === "wide" ? "modal" : "wide";
                switchViewMode(ctx, next);
                return;
              }
              if (matchesKey(data, Key.alt("/"))) {
                if (mountedMode === "zen") {
                  controller.hideToMain();
                } else {
                  controller.unfocus();
                }
                return;
              }
              if (matchesKey(data, Key.ctrl("o"))) {
                showThinking = !showThinking;
                requestRender();
                return;
              }
              if (matchesKey(data, Key.ctrl("f"))) {
                if (pendingController) {
                  ctx.ui.notify("BTW is still streaming. Wait or press Esc to cancel before forking.", "warning");
                  return;
                }
                forkPromptOpen = true;
                requestRender();
                return;
              }
              if (matchesKey(data, Key.ctrl("r"))) {
                clearThread();
                if (latestMain && ctx.model && matchesSelection(latestMain, ctx.model)) {
                  threadAnchor = { ...latestMain, tailMessages: [...latestMain.tailMessages] };
                } else if (ctx.model) {
                  threadAnchor = buildAnchorFromSession(ctx, ctx.model);
                }
                requestRender();
                return;
              }
              if (matchesKey(data, Key.ctrl("t"))) {
                toolMode = nextToolMode(toolMode);
                requestRender();
                return;
              }
              if (matchesKey(data, Key.ctrl("y"))) {
                const last = [...exchanges].reverse().find((e) => e.answerText);
                if (!last) {
                  ctx.ui.notify("No BTW answer to copy yet.", "warning");
                } else if (copyTextToClipboard(last.answerText)) {
                  ctx.ui.notify("Copied latest BTW answer to clipboard.", "info");
                } else {
                  ctx.ui.notify("No clipboard helper found (wl-copy/xclip/xsel).", "warning");
                }
                return;
              }
              if (matchesKey(data, Key.up)) {
                scrollBy(-1);
                return;
              }
              if (matchesKey(data, Key.down)) {
                scrollBy(1);
                return;
              }
              if (matchesKey(data, Key.pageUp)) {
                scrollBy(-Math.max(4, Math.floor(lastBodyHeight * 0.75)));
                return;
              }
              if (matchesKey(data, Key.pageDown)) {
                scrollBy(Math.max(4, Math.floor(lastBodyHeight * 0.75)));
                return;
              }

              input.handleInput(data);
              savedDraft = input.getValue();
              requestRender();
            },
            render(width: number): string[] {
              const totalWidth = Math.max(24, width);
              const termRows = (tui as unknown as { terminal?: { rows?: number } }).terminal?.rows ?? 32;
              const maxRows = computeExactOverlayMaxHeight(mountedMode, termRows);

              const modelLabel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no model";
              const modeTitle =
                mountedMode === "zen"
                  ? "BTW Zen"
                  : mountedMode === "wide"
                    ? "BTW Wide"
                    : "BTW";
              const toolBadge =
                toolMode === "full"
                  ? theme.fg("warning", ` | ${toolModeLabel(toolMode)}`)
                  : theme.fg("dim", ` | ${toolModeLabel(toolMode)}`);
              const stale =
                threadAnchor && latestMain && latestMain.revision > threadAnchor.revision
                  ? theme.fg("warning", " | main updated (Ctrl+R)")
                  : "";
              const streamingBadge = pendingController ? theme.fg("accent", " | streaming...") : "";
              const headerText = `${theme.bold(theme.fg("accent", modeTitle))} ${theme.fg("dim", `(${modelLabel})`)}${toolBadge}${streamingBadge}${stale}`;

              const tmuxOpt = isInsideTmux() ? "[2] new tmux window" : "[2] save & copy cmd";
              const switchOpt = ctx.isIdle() ? "[1/Enter] switch here" : "[1] main busy";

              if (mountedMode === "zen" || mountedMode === "wide") {
                const innerWidth = Math.max(16, totalWidth - 2);
                const borderColor = (s: string) => theme.fg(isFocusedState ? "accent" : "border", s);
                const rule = borderColor("─".repeat(totalWidth));
                const row = (content: string) => ` ${padLineToWidth(content, innerWidth)} `;

                const chromeRows = mountedMode === "zen" ? 5 : 7;
                const bodyHeight = Math.max(1, maxRows - chromeRows);
                lastBodyHeight = bodyHeight;

                const transcriptLines = renderTranscriptLines(innerWidth);
                lastTotalLines = transcriptLines.length;
                const maxOffset = Math.max(0, lastTotalLines - bodyHeight);
                const effectiveOffset = autoFollow ? maxOffset : Math.min(scrollOffset, maxOffset);
                scrollOffset = effectiveOffset;

                const visibleBody = transcriptLines.slice(effectiveOffset, effectiveOffset + bodyHeight);
                while (visibleBody.length < bodyHeight) {
                  visibleBody.push("");
                }

                const scrollInfo =
                  lastTotalLines > bodyHeight
                    ? ` [${effectiveOffset + 1}-${Math.min(lastTotalLines, effectiveOffset + bodyHeight)}/${lastTotalLines}]`
                    : "";

                const normalHint =
                  mountedMode === "zen"
                    ? `Alt+/ main | Alt+Z exit zen | Ctrl+T tools | Ctrl+O think | Ctrl+F fork | Ctrl+R sync | Esc ${pendingController ? "cancel" : "close"}${scrollInfo}`
                    : `Alt+W window | Alt+Z zen | Alt+/ focus | Ctrl+T tools | Ctrl+O think | Ctrl+F fork | Ctrl+R sync | Esc ${pendingController ? "cancel" : "close"}${scrollInfo}`;

                const footerText = forkPromptOpen
                  ? theme.bold(theme.fg("accent", `Fork to session: ${switchOpt} | ${tmuxOpt} | [3] save only | [Esc] cancel`))
                  : theme.fg("dim", normalHint);

                const inputLines = input.render(innerWidth);
                const renderedInput = inputLines[0] ?? "";

                if (mountedMode === "zen") {
                  return [
                    row(headerText),
                    rule,
                    ...visibleBody.map(row),
                    rule,
                    row(renderedInput),
                    row(footerText),
                  ];
                }
                return [
                  rule,
                  row(headerText),
                  rule,
                  ...visibleBody.map(row),
                  rule,
                  row(renderedInput),
                  row(footerText),
                  rule,
                ];
              }

              const innerWidth = Math.max(16, totalWidth - 4);
              const bodyHeight = Math.max(1, maxRows - 7);
              lastBodyHeight = bodyHeight;

              const transcriptLines = renderTranscriptLines(innerWidth);
              lastTotalLines = transcriptLines.length;
              const maxOffset = Math.max(0, lastTotalLines - bodyHeight);
              const effectiveOffset = autoFollow ? maxOffset : Math.min(scrollOffset, maxOffset);
              scrollOffset = effectiveOffset;

              const visibleBody = transcriptLines.slice(effectiveOffset, effectiveOffset + bodyHeight);
              while (visibleBody.length < bodyHeight) {
                visibleBody.push("");
              }

              const scrollInfo =
                lastTotalLines > bodyHeight
                  ? ` [${effectiveOffset + 1}-${Math.min(lastTotalLines, effectiveOffset + bodyHeight)}/${lastTotalLines}]`
                  : "";

              const footerHint = forkPromptOpen
                ? theme.bold(theme.fg("accent", `Fork to session: ${switchOpt} | ${tmuxOpt} | [3] save only | [Esc] cancel`))
                : theme.fg(
                    "dim",
                    `Alt+Z zen | Alt+W wide | Alt+/ focus | Ctrl+T tools | Ctrl+O think | Ctrl+F fork | Ctrl+R sync | Esc ${pendingController ? "cancel" : "close"}${scrollInfo}`,
                  );

              const border = (s: string) => theme.fg(isFocusedState ? "accent" : "border", s);
              const topLine = border(`╭${"─".repeat(totalWidth - 2)}╮`);
              const sepLine = border(`├${"─".repeat(totalWidth - 2)}┤`);
              const botLine = border(`╰${"─".repeat(totalWidth - 2)}╯`);
              const frameRow = (content: string) => `${border("│")} ${padLineToWidth(content, innerWidth)} ${border("│")}`;

              const inputLines = input.render(innerWidth);
              const renderedInput = inputLines[0] ?? "";

              return [
                topLine,
                frameRow(headerText),
                sepLine,
                ...visibleBody.map(frameRow),
                sepLine,
                frameRow(renderedInput),
                frameRow(footerHint),
                botLine,
              ];
            },
          };

          if (initialQuestion) {
            void sendBtwQuestion(initialQuestion, ctx);
          }

          return component;
        },
        {
          overlay: true,
          overlayOptions: buildOverlayOptions(mountedMode),
          onHandle: (handle) => {
            if (activeOverlay) {
              activeOverlay.handle = handle;
              handle.focus();
            }
          },
        },
      )
      .catch(() => {
        setHiddenStatus(ctx, false);
        activeOverlay = undefined;
      });
  }

  pi.registerShortcut("alt+/", {
    description: "Swap between BTW window (Zen/modal/wide) and main session window",
    handler: async () => {
      if (!activeOverlay) return;
      if (viewMode === "zen") {
        if (activeOverlay.isHidden()) {
          activeOverlay.showFromMain();
        } else {
          activeOverlay.hideToMain();
        }
        return;
      }
      if (activeOverlay.isHidden()) {
        activeOverlay.showFromMain();
      } else if (activeOverlay.isFocused()) {
        activeOverlay.unfocus();
      } else {
        activeOverlay.focus();
      }
    },
  });

  pi.registerShortcut("alt+z", {
    description: "Toggle BTW Zen fullscreen mode",
    handler: async () => {
      if (!lastCommandCtx || lastCommandCtx.mode !== "tui") return;
      if (!activeOverlay) {
        viewMode = "zen";
        openBtwOverlay(lastCommandCtx, undefined);
        return;
      }
      if (activeOverlay.isHidden()) {
        switchViewMode(lastCommandCtx, "zen");
        return;
      }
      switchViewMode(lastCommandCtx, viewMode === "zen" ? lastNonZenMode : "zen");
    },
  });

  pi.registerShortcut("alt+w", {
    description: "Toggle BTW edge-to-edge wide mode",
    handler: async () => {
      if (!lastCommandCtx || lastCommandCtx.mode !== "tui") return;
      if (!activeOverlay) return;
      switchViewMode(lastCommandCtx, viewMode === "wide" ? "modal" : "wide");
    },
  });

  async function handleBtwCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
    lastCommandCtx = ctx;
    const trimmed = args.trim();
    if (trimmed === "--clear" || trimmed === "clear") {
      clearThread();
      if (activeOverlay) activeOverlay.close(false);
      ctx.ui.notify("Cleared BTW thread.", "info");
      return;
    }
    if (trimmed === "--cancel") {
      if (pendingController) {
        abortPending();
        ctx.ui.notify("Cancelled BTW request.", "info");
      } else if (activeOverlay) {
        activeOverlay.close(false);
      } else {
        ctx.ui.notify("No BTW request in progress.", "info");
      }
      return;
    }

    if (ctx.mode !== "tui") {
      if (!trimmed) {
        ctx.ui.notify("Usage: /btw <question>", "info");
        return;
      }
      const ex = await sendBtwQuestion(trimmed, ctx);
      if (ex) {
        const body = ex.errorText ? `Error: ${ex.errorText}` : ex.answerText;
        const stats = ex.totalInput > 0 || ex.totalCacheRead > 0 ? `\n[${formatExchangeStats(ex)}]` : "";
        ctx.ui.notify(`${body}${stats}`, ex.errorText ? "error" : "info");
      }
      return;
    }

    openBtwOverlay(ctx, trimmed || undefined);
  }

  pi.registerCommand("btw", {
    description: "Cache-reusing side question modal with tools (Ctrl+T tools | Ctrl+O think | Alt+Z Zen | Ctrl+F Fork)",
    handler: handleBtwCommand,
  });

  pi.registerCommand("side", {
    description: "Alias for cached /btw side question modal",
    handler: handleBtwCommand,
  });

  pi.registerCommand("btw:tools", {
    description: "Set BTW tool mode: ro (default), full, or off",
    handler: async (args, ctx) => {
      lastCommandCtx = ctx;
      const arg = args.trim().toLowerCase();
      if (!arg) {
        toolMode = nextToolMode(toolMode);
      } else if (arg === "ro" || arg === "readonly") {
        toolMode = "readonly";
      } else if (arg === "full" || arg === "all" || arg === "on") {
        toolMode = "full";
      } else if (arg === "off" || arg === "none") {
        toolMode = "off";
      } else {
        ctx.ui.notify("Usage: /btw:tools [ro|full|off]", "warning");
        return;
      }
      activeOverlay?.requestRender();
      ctx.ui.notify(`BTW tool mode set to ${toolModeLabel(toolMode)}.`, "info");
    },
  });

  pi.registerCommand("btw:zen", {
    description: "Open or toggle BTW in full-screen Zen mode (Alt+/ swaps back to main window)",
    handler: async (args, ctx) => {
      lastCommandCtx = ctx;
      const trimmed = args.trim();
      if (ctx.mode !== "tui") {
        if (trimmed) await handleBtwCommand(trimmed, ctx);
        else ctx.ui.notify("/btw:zen is only available in interactive TUI mode.", "warning");
        return;
      }
      if (activeOverlay && !trimmed) {
        if (activeOverlay.isHidden()) {
          switchViewMode(ctx, "zen");
        } else {
          switchViewMode(ctx, viewMode === "zen" ? lastNonZenMode : "zen");
        }
        return;
      }
      if (viewMode !== "zen") lastNonZenMode = viewMode;
      viewMode = "zen";
      if (activeOverlay) {
        switchViewMode(ctx, "zen");
        if (trimmed) void sendBtwQuestion(trimmed, ctx);
      } else {
        openBtwOverlay(ctx, trimmed || undefined);
      }
    },
  });

  pi.registerCommand("btw:wide", {
    description: "Toggle BTW edge-to-edge wide mode (clean copy selection in tmux)",
    handler: async (_args, ctx) => {
      lastCommandCtx = ctx;
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/btw:wide is only available in interactive TUI mode.", "warning");
        return;
      }
      switchViewMode(ctx, viewMode === "wide" ? "modal" : "wide");
    },
  });

  pi.registerCommand("btw:fork", {
    description: "Fork BTW into a real official Pi session (--window for new tmux window, --save for file only)",
    handler: async (args, ctx) => {
      lastCommandCtx = ctx;
      const flag = args.trim().toLowerCase();
      if (flag === "--window" || flag === "-w" || flag === "window") {
        await executeFork("window", ctx);
      } else if (flag === "--save" || flag === "-s" || flag === "save") {
        await executeFork("save", ctx);
      } else if (!ctx.isIdle()) {
        await executeFork("window", ctx);
      } else {
        await executeFork("switch", ctx);
      }
    },
  });

  pi.registerCommand("btw:new", {
    description: "Sync to latest main context and start a fresh cached BTW thread",
    handler: async (args, ctx) => {
      lastCommandCtx = ctx;
      clearThread();
      const trimmed = args.trim();
      if (ctx.mode !== "tui") {
        if (trimmed) await handleBtwCommand(trimmed, ctx);
        return;
      }
      openBtwOverlay(ctx, trimmed || undefined);
    },
  });

  pi.registerCommand("btw:clear", {
    description: "Close and clear the cached BTW thread",
    handler: async (_args, ctx) => {
      lastCommandCtx = ctx;
      clearThread();
      if (activeOverlay) activeOverlay.close(false);
      ctx.ui.notify("Cleared and closed BTW.", "info");
    },
  });

  pi.registerCommand("btw:copy", {
    description: "Copy the latest cached BTW answer to clipboard",
    handler: async (_args, ctx) => {
      lastCommandCtx = ctx;
      const last = [...exchanges].reverse().find((e) => e.answerText);
      if (!last) {
        ctx.ui.notify("No BTW answer to copy yet.", "warning");
        return;
      }
      if (copyTextToClipboard(last.answerText)) {
        ctx.ui.notify("Copied latest BTW answer to clipboard.", "info");
      } else {
        ctx.ui.notify("No clipboard helper found (wl-copy/xclip/xsel).", "warning");
      }
    },
  });
}
