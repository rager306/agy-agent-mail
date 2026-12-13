# agy-agent-mail

Zero-dependency, cross-platform Antigravity (`agy`) plugin integrating workspaces on **Ubuntu CLI**, **Windows Antigravity IDE / App**, and **WSL** with [`mcp_agent_mail_rust`](https://github.com/Dicklesworthstone/mcp_agent_mail_rust) via declarative configuration — no custom agents (`1×` standard quota), no shell/Python hook dependencies, and zero hardcoded host details.

## Install

```bash
agy plugin install https://github.com/rager306/agy-agent-mail
```

Install independently inside each OS boundary (never symlink plugins across `/mnt/c/` between Windows and WSL).

## What It Provides

| Component | File | Behavior |
| --- | --- | --- |
| **`SessionStart` hook** | `scripts/session-start.mjs` | Runs one bounded `fetch_inbox` (`mark_read: false`, `include_bodies: false`, `limit: 10`, timeout `<= 1500 ms`) and injects a compact summary of unread/unacknowledged messages (plus optional Web UI link) without `metadata`. Fails open (`{}`) in ~0 ms when unconfigured or disabled. |
| **`PreInvocation` & `Stop` guard** | `scripts/inbox-guard.mjs` | Bound to `rootConversationId \|\| parentConversationId \|\| conversationId` under `PLUGIN_DATA` / `os.tmpdir()`. Skips subagents (`isSubagentPayload` and `SYSTEM`/`SYSTEM_SDK` transcripts). `PreInvocation` polls at most once per `pollIntervalMs` (default `60 s`) and injects once only when the actionable (`high`/`urgent` unread or unacked) signature changes. `Stop` reminds once when unacknowledged `ack_required` messages remain. |
| **`/agent-mail` skill** | `skills/agent-mail/SKILL.md` | Teaches the 4-step cross-repo contract lifecycle (`[PROPOSED] -> [ACCEPTED] -> [DELIVERED] -> [VERIFIED]`), ACK etiquette, `mark_read: false` peek rules, and safe escalation boundaries. |
| **Silent mail watcher** | `scripts/mail-watcher.mjs` | Zero-LLM polling CLI for Linux `systemd` timers and Windows Task Scheduler. Exits silently with 0 tokens when empty, deduplicates `seenIds`, ignores self-authored messages, and supports `--mode notify` (default) and opt-in rate-limited `--mode dispatch`. |

## Configuration

Settings resolve in ascending priority:
1. Global fallback: `~/.gemini/config/agent-mail.json` (respects `GEMINI_HOME`)
2. Repository config: `<workspace>/.agents/agent-mail.json`
3. Environment overrides: `AGY_AGENT_MAIL_*`

### Schema (`.agents/agent-mail.json`)

```json
{
  "serverUrl": "http://127.0.0.1:8765/mcp/",
  "hubProject": "/workspace/coordination-hub",
  "agent": "my-service-agent",
  "role": "implementer",
  "webUrl": "http://127.0.0.1:8765/",
  "tokenEnv": "AGY_AGENT_MAIL_TOKEN",
  "timeoutMs": 1500,
  "pollIntervalMs": 60000,
  "enabled": true
}
```

> **Security note:** Never put private hostnames, internal IPs, or raw bearer tokens into tracked public repository configs. Keep machine-specific URLs in `~/.gemini/config/agent-mail.json` (or `.agents/agent-mail.json` in private repos only) and pass bearer tokens exclusively via `AGY_AGENT_MAIL_TOKEN` (or `tokenEnv`). Repo-level `.agents/agent-mail.json` `tokenEnv` is restricted to `AGY_AGENT_MAIL_*` / `AGENT_MAIL_*` variable names, and global bearer tokens are never attached if an untrusted repo overrides `serverUrl` to a different non-loopback origin (unless `AGY_AGENT_MAIL_TRUST_REPO_SERVER_URL=1` or `AGY_AGENT_MAIL_SERVER_URL` is set).

### Environment Overrides

- `AGY_AGENT_MAIL_ENABLED` (`true` / `false` / `1` / `0` / `on` / `off`)
- `AGY_AGENT_MAIL_SERVER_URL` (`http://` or `https://` MCP endpoint)
- `AGY_AGENT_MAIL_HUB_PROJECT` (logical `project_key` passed verbatim to `fetch_inbox`)
- `AGY_AGENT_MAIL_AGENT` (registered `agent_name`)
- `AGY_AGENT_MAIL_ROLE` (optional descriptive role)
- `AGY_AGENT_MAIL_WEB_URL` (optional `http://` or `https://` Web UI link)
- `AGY_AGENT_MAIL_TIMEOUT_MS` (`200`–`10000`, default `1500` for hooks, `5000` for watcher)
- `AGY_AGENT_MAIL_POLL_INTERVAL_MS` (`5000`–`3600000`, default `60000`)
- `AGY_AGENT_MAIL_TOKEN` / `AGY_AGENT_MAIL_TOKEN_ENV` (optional bearer auth from env)
- `AGY_AGENT_MAIL_DATA_DIR` (recommended for standalone `systemd`/Task Scheduler watcher runs so `seenIds` persist across reboots; defaults to `PLUGIN_DATA`, `<ANTIGRAVITY_APP_DATA_DIR>/plugin_data/agy-agent-mail`, single installed surface `plugin_data/agy-agent-mail`, or per-UID `os.tmpdir()`)
- `AGY_AGENT_MAIL_TRUST_REPO_SERVER_URL` (`1`/`true` to explicitly allow repo `.agents/agent-mail.json` remote `serverUrl` overrides to use global bearer tokens)
- `AGY_AGENT_MAIL_WEBHOOK_URL` (optional HTTP(S) webhook for `mail-watcher.mjs --mode notify`)

## Silent Mail Watcher Setup

### Linux (`systemd` user timer)

```ini
# ~/.config/systemd/user/agy-agent-mail-watch.service
[Unit]
Description=AGY Agent Mail Silent Watcher

[Service]
Type=oneshot
ExecStart=/usr/bin/env node %h/.gemini/config/plugins/agy-agent-mail/scripts/mail-watcher.mjs --cwd %h/projects/my-repo --mode notify
```

```ini
# ~/.config/systemd/user/agy-agent-mail-watch.timer
[Unit]
Description=Poll Agent Mail every 2 minutes (0 LLM tokens when idle)

[Timer]
OnBootSec=1min
OnUnitActiveSec=2min
Persistent=true

[Install]
WantedBy=timers.target
```

### Windows (Task Scheduler / PowerShell)

```powershell
$action = New-ScheduledTaskAction -Execute "node.exe" `
  -Argument "`"$env:USERPROFILE\.gemini\config\plugins\agy-agent-mail\scripts\mail-watcher.mjs`" --cwd `"C:\work\my-repo`" --mode notify"
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 2)
Register-ScheduledTask -TaskName "AgyAgentMailWatcher" -Action $action -Trigger $trigger
```

## Verification

```bash
biome ci --error-on-warnings .
node --test tests/*.test.mjs
agy plugin validate . --strict
```

## License

[MIT](./LICENSE)
