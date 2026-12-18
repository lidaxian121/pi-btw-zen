# pi-btw-zen

[English](README.md) | 简体中文

一个面向 [Pi](https://pi.dev)（`pi-coding-agent` 1.x）的**主会话前缀缓存复用版 `/btw` 旁白扩展**：支持流式 Markdown 浮窗、通栏宽屏、**100% 禅定全屏模式**与主窗口秒切、**缓存无损工具执行**，以及**一键 Fork 转正为独立正式 Pi 会话**（支持 `tmux` 自动新开窗口）。

## 核心特性

- **97% ~ 99%+ 复用主会话 Prompt Cache**：原样保留主会话的 `system` prompt、`tools` 声明、思考参数与 `sessionId`，仅在消息末尾追加旁白提问，避免在几十万 token 上下文下反复重建缓存。
- **`/reload` 与 `/resume` 后即开即用**：无需先在主会话发消息，自动通过 `buildSessionContext` + `convertToLlm` 从 `sessionManager` 还原原始系统提示与工具声明，照常命中主缓存。
- **缓存无损的工具执行（`Ctrl+T`）**：发给模型的 `tools` 前缀保持不变，本地按模式控制执行权限：
  - `tools:ro`（默认）：放行 `read` / `bash` / `grep` / `find` / `ls`，硬拦截 `edit` / `write`，避免与正在运行的主 Agent 冲突；
  - `tools:full`：放行全部内置编码工具（含 `edit` / `write`）；
  - `tools:off`：纯文本回答，不执行工具。
- **三种视图 + 禅定秒切**：
  - 居中浮窗（默认，主输入框保持无遮挡）
  - `Alt+W` 通栏宽屏（100% 满宽无侧边框，方便 `tmux` 里 `Shift+拖拽` 干净复制）
  - `Alt+Z` 禅定全屏（100%×100% 沉浸阅读），配合 **`Alt+/`** 与主会话全屏瞬间互换。
- **一键 Fork 为正式会话（`Ctrl+F` / `/btw:fork`）**：
  - 从精确的 `anchorLeafId` 分叉，把主会话历史 + BTW 全部问答（含工具调用记录）写入新 `.jsonl` 会话文件，原主会话完全不受污染；
  - 支持当前窗口切换、`tmux` 新开独立窗口（不打断正在跑的主任务）、或仅落盘保存。

## 安装

```bash
# 从 GitHub 安装
pi install git:github.com/lidaxian121/pi-btw-zen

# 或锁定到指定 Release 版本
pi install git:github.com/lidaxian121/pi-btw-zen@v0.1.0

# 仅本次试用（不写入配置）
pi -e git:github.com/lidaxian121/pi-btw-zen
```

> 若之前装过其他 `/btw` 扩展（如 `pi-btw` 或 `@narumitw/pi-btw`），请先卸载以免命令冲突，再执行 `/reload`。

## 快捷键与命令

- 命令：`/btw [问题]`、`/side [问题]`、`/btw:zen`、`/btw:wide`、`/btw:tools [ro|full|off]`、`/btw:fork [--window|--save]`、`/btw:new`、`/btw:clear`、`/btw:copy`
- 快捷键：
  - `Alt+Z`：切换禅定全屏 / 退出禅定
  - `Alt+W`：切换 100% 通栏宽屏 / 居中浮窗
  - `Alt+/`：禅定模式下与主窗口互换；浮窗/宽屏模式下切换焦点
  - `Ctrl+T`：切换工具模式（`tools:ro` → `tools:full` → `tools:off`）
  - `Ctrl+O`：展开 / 折叠 Thinking 思考过程
  - `Ctrl+F`：Fork 成为正式 Pi 会话（`1` 当前窗口切换 / `2` 新开 tmux 窗口 / `3` 仅保存）
  - `Ctrl+R`：同步到最新主会话进度并清空旧 BTW 支线
  - `Ctrl+Y`：复制最新回答 · `Esc`：中止流/关闭浮窗

## 致谢与许可

前缀拦截思路（`observeProvider` / `replayOptions`）参考改编自 GhabiX 的 [`@spinejit/pi-btw-cached`](https://github.com/GhabiX/pi-btw-cached)（Apache-2.0），详见 [NOTICE](NOTICE) 与 [LICENSE](LICENSE)。
