# Changelog

## 1.1.0

- **Global multi-workspace map (`workspaces`)** in `<GEMINI_HOME>/config/agent-mail.json`: resolves workspaces by exact normalized path, deepest parent directory (including linked git worktree `.git` pointer parents), or directory basename without creating `.agents/agent-mail.json` inside every repo; preserves cross-origin token-exfiltration guards and prevents untrusted repo configs from weakening global `dispatchAllowedFrom` / `dispatchRequireTag` gates.
- **Observable supervised mode (`mail-watcher.mjs --mode herdr`):** discovers idle Herdr panes via `herdr agent list` / `herdr pane list` (`shell: false`), emits best-effort `herdr notification show` toasts, defaults to `--herdr-stage` (`herdr pane send-text` without submitting) with explicit `--herdr-submit` (`herdr agent prompt`), and avoids consuming `seenIds` when panes are busy or Herdr is offline (with optional `--herdr-fallback-notify`).
- **Hardened `--mode dispatch`:** adds `dispatchAllowedFrom` / `--allow-from`, `dispatchRequireTag` / `--require-tag`, `--agy-mode <accept-edits|auto|plan>`, `--print-timeout`, 45-minute `--dispatch-timeout-ms` ceiling (`2700000`), isolated detached `--worktree` execution (auto-cleaning clean worktrees and preserving dirty/failed ones), and automatic `[FAILED]` / `[STALLED]` Agent Mail `reply_message` (with `send_message` fallback + redacted stderr tail) and webhook alerting on failure or timeout.

## 1.0.0

- Initial public release of `agy-agent-mail`:
  - Declarative config discovery (`.agents/agent-mail.json`, `~/.gemini/config/agent-mail.json`, `AGY_AGENT_MAIL_*` overrides, env-only bearer auth).
  - Zero-dependency HTTP JSON-RPC + SSE MCP client with stateless `tools/call`, automatic `initialize` + `Mcp-Session-Id` retry, and mandatory `mark_read: false` on automated peeks.
  - Cross-platform `SessionStart` inbox summary hook and state-gated `PreInvocation` / `Stop` ACK guards (`injectSteps` without `metadata`, `SYSTEM`/`SYSTEM_SDK` subagent skipping, WSL UNC skip, `unref()` watchdogs).
  - `/agent-mail` skill documenting the `[PROPOSED] -> [ACCEPTED] -> [DELIVERED] -> [VERIFIED]` cross-repo workflow.
  - Zero-LLM `scripts/mail-watcher.mjs` CLI with atomic PID locking, `seenIds` deduplication, `--mode notify` (stdout/webhook), and rate-limited opt-in `--mode dispatch`.
