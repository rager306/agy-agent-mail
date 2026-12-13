# Changelog

## 1.0.0

- Initial public release of `agy-agent-mail`:
  - Declarative config discovery (`.agents/agent-mail.json`, `~/.gemini/config/agent-mail.json`, `AGY_AGENT_MAIL_*` overrides, env-only bearer auth).
  - Zero-dependency HTTP JSON-RPC + SSE MCP client with stateless `tools/call`, automatic `initialize` + `Mcp-Session-Id` retry, and mandatory `mark_read: false` on automated peeks.
  - Cross-platform `SessionStart` inbox summary hook and state-gated `PreInvocation` / `Stop` ACK guards (`injectSteps` without `metadata`, `SYSTEM`/`SYSTEM_SDK` subagent skipping, WSL UNC skip, `unref()` watchdogs).
  - `/agent-mail` skill documenting the `[PROPOSED] -> [ACCEPTED] -> [DELIVERED] -> [VERIFIED]` cross-repo workflow.
  - Zero-LLM `scripts/mail-watcher.mjs` CLI with atomic PID locking, `seenIds` deduplication, `--mode notify` (stdout/webhook), and rate-limited opt-in `--mode dispatch`.
