# Changelog

All notable changes to `pi-btw-zen` will be documented in this file.

## [0.1.0] - 2026-12-18

### Added
- Cache-reusing `/btw` (and `/side`) side conversation extension for Pi 1.x that preserves the main session's exact `system` prompt, `tools` declarations, thinking settings, and `sessionId` prefix.
- Session-history reconstruction fallback via `buildSessionContext` + `convertToLlm`, so `/btw` works immediately after `/reload` or `/resume` while still hitting the main prompt cache.
- Streaming Markdown modal, edge-to-edge wide layout (`Alt+W` / `/btw:wide`), and 100% full-screen Zen mode (`Alt+Z` / `/btw:zen`) with instant swap back to the main window (`Alt+/`).
- Cache-preserving local tool execution with `Ctrl+T` / `/btw:tools` cycling `tools:ro` (default: `read`/`bash`/`grep`/`find`/`ls`, write tools blocked), `tools:full` (adds `edit`/`write`), and `tools:off`.
- Live per-tool execution indicators that collapse into a per-exchange tool & prompt-cache summary line, plus `Ctrl+O` thinking block expand/collapse.
- `Ctrl+F` / `/btw:fork` to promote a BTW side thread (anchored at the exact branch point, including tool traces) into a persisted official Pi session: switch in-place, open a new `tmux` window without interrupting the running main agent, or save only.
