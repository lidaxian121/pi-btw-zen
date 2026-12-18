# pi-btw-zen

English | [简体中文](README.zh-CN.md)

A **prompt-cache-reusing** `/btw` side-conversation extension for [Pi](https://pi.dev) (`pi-coding-agent` 1.x), featuring a streaming Markdown modal, edge-to-edge wide layout, **100% full-screen Zen mode** with instant main-window swapping, **cache-preserving tool execution**, and **one-key fork to an official Pi session** (with `tmux` window support).

## Why `pi-btw-zen`?

Many `/btw` extensions spawn a separate sub-session that appends extra text to the leading `system` prompt or changes the declared `tools` list. On prefix-based KV-cache providers (DeepSeek, Volcengine Ark, Anthropic, OpenAI, etc.), mutating anything near the top of the prompt invalidates the entire main session cache—forcing you to pay full uncached input rates for hundreds of thousands of tokens every time you open `/btw`.

`pi-btw-zen` keeps the main session's **exact** `system` prompt, `tools` declarations, thinking settings, and `sessionId` prefix intact, and only appends your side question at the tail:

- **97%–99%+ prompt cache reuse** on long-context sessions—even across multi-turn follow-ups and tool calls.
- **Works immediately after `/reload` or `/resume`**: if no live main turn has run in the current process yet, it reconstructs the exact recorded transcript (including the original `role: "system"` message and `toolsAdded` declarations) from `sessionManager`.
- **Cache-preserving tool execution**: runs Pi's native built-in tools locally without altering the prompt's `tools` prefix (`tools:ro` by default, `tools:full`, or `tools:off`).
- **Zen full-screen mode & instant swap**: press `Alt+Z` to expand BTW into a distraction-free 100%×100% screen, and `Alt+/` to swap back and forth with the main Pi window.
- **Promote / Fork to official session (`Ctrl+F`)**: branch at the exact main-session anchor point plus all BTW turns (including tool calls/results) into a real persisted `.jsonl` Pi session—switch in-place, spawn a new `tmux` window without interrupting a running main agent, or save only.

## Install

### From GitHub

```bash
pi install git:github.com/lidaxian121/pi-btw-zen
```

Pin to a specific release tag:

```bash
pi install git:github.com/lidaxian121/pi-btw-zen@v0.1.0
```

### Try once without installing

```bash
pi -e git:github.com/lidaxian121/pi-btw-zen
```

> If you previously installed another `/btw` package (such as `pi-btw` or `@narumitw/pi-btw`), remove it first to avoid `/btw` command conflicts, then run `/reload`.

## Commands

| Command | Description |
| --- | --- |
| `/btw [question]` / `/side [question]` | Open the BTW modal (and stream an answer immediately if a question is given) |
| `/btw:zen [question]` | Open or toggle BTW in 100% full-screen Zen mode |
| `/btw:wide` | Toggle edge-to-edge wide layout (clean `Shift+drag` copy in `tmux`) |
| `/btw:tools [ro\|full\|off]` | Set or cycle BTW tool execution mode |
| `/btw:fork [--window\|--save]` | Fork the BTW thread into a real persisted Pi session |
| `/btw:new [question]` | Sync to the latest main-session context and start a fresh BTW thread |
| `/btw:clear` | Clear and close the BTW thread |
| `/btw:copy` | Copy the latest BTW answer to the system clipboard |

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `Enter` | Send follow-up question |
| `Alt+Z` | Toggle **Zen full-screen mode** (`100% × 100%`) ↔ floating/wide window |
| `Alt+W` | Toggle **Wide edge-to-edge mode** (`100%` width, no side borders) ↔ centered modal |
| `Alt+/` | In Zen mode: **swap between BTW full-screen and Main window**; in Modal/Wide: toggle keyboard focus |
| `Ctrl+T` | Cycle tool mode: `tools:ro` (default) → `tools:full` → `tools:off` |
| `Ctrl+O` | Expand / collapse thinking blocks |
| `Ctrl+F` | Open inline **Fork to official session** menu (`[1/Enter]` switch here · `[2]` new tmux window · `[3]` save only) |
| `Ctrl+R` | Sync BTW anchor to the latest main-session progress and clear old BTW turns |
| `Ctrl+Y` | Copy latest BTW answer to clipboard (`wl-copy` / `xclip` / `xsel` / `pbcopy`) |
| `Up` / `Down` / `PgUp` / `PgDn` / Mouse wheel | Scroll transcript |
| `Esc` | Abort active stream/tool if running; otherwise close BTW (thread stays in memory) |

## Tool Execution Modes

The `tools` declarations sent to the model always match the main session verbatim (preserving KV cache). Local execution is governed by the active mode (`Ctrl+T` or `/btw:tools`):

- **`tools:ro` (default)**: Allows `read`, `bash`, `grep`, `find`, and `ls`, instructs the model to stay read-only, and blocks `edit` / `write` so BTW cannot conflict with a running main agent.
- **`tools:full`**: Enables `read`, `bash`, `grep`, `find`, `ls`, `edit`, and `write`.
- **`tools:off`**: Pure text answers only; no tools are executed.

## Optional Environment Variables

- `PI_BIN`: Explicit path to your `pi` executable (used when `/btw:fork --window` launches a new `tmux` window; defaults to `pi` on `PATH`).
- `PI_BTW_CURRENCY_SYMBOL` & `PI_BTW_USD_RATE`: Optional display currency override for the per-turn stats line (e.g. `PI_BTW_CURRENCY_SYMBOL="¥" PI_BTW_USD_RATE="6.8"`). Defaults to USD (`$`).

## Compatibility

- Requires **Pi (`@earendil-works/pi-coding-agent`) 1.x** (tested on Pi `1.10.0`) and **Node.js >= 22.19.0**.
- Tested inside `tmux` (`134×33` and smaller panes) with strictly unambiguous ASCII chrome separators to prevent CJK/East-Asian-Ambiguous line-wrap artifacts.

## Acknowledgements

The provider `streamSimple` prefix-capture observer pattern (`observeProvider` / `replayOptions`) is adapted from [`@spinejit/pi-btw-cached`](https://github.com/GhabiX/pi-btw-cached) by GhabiX (Apache-2.0). See [NOTICE](NOTICE) for details.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
