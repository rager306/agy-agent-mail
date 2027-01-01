# agy-agent-mail

Zero-dependency, cross-platform **Antigravity (`agy`)** and **oh-my-pi (`omp`)** plugin integrating workspaces on **Ubuntu CLI**, **Windows Antigravity IDE / App**, and **WSL** with [`mcp_agent_mail_rust`](https://github.com/Dicklesworthstone/mcp_agent_mail_rust) via declarative configuration — no custom agents (`1×` standard quota), no shell/Python hook dependencies, and zero hardcoded host details.

## Install

### Antigravity (`agy`)

```bash
agy plugin install https://github.com/rager306/agy-agent-mail
```

### oh-my-pi (`omp`)

Install as an OMP extension package (loads **both** `extensions/omp-agent-mail.mjs` lifecycle guards/status bar and the `/agent-mail` skill):

```bash
omp plugin install git+https://github.com/rager306/agy-agent-mail.git
# Or link a local checkout during development:
# omp plugin link /path/to/agy-agent-mail
```

> Note: Installing via `omp plugin marketplace add` + `install` loads `skills/` only and does not activate `package.json` `omp.extensions` in `omp v19.7.x`. Use `omp plugin install git+...` (or `omp plugin link`) for full extension + skill support.

Install independently inside each OS boundary (never symlink plugins across `/mnt/c/` between Windows and WSL). When using `omp`, ensure your `agent-mail` MCP server is also registered in `~/.omp/agent/mcp.json` so the agent can call `fetch_inbox`, `acknowledge_message`, and `reply_message`.

## What It Provides

| Component | File | Behavior |
| --- | --- | --- |
| **`SessionStart` hook (`agy`)** | `scripts/session-start.mjs` | Runs one bounded `fetch_inbox` (`mark_read: false`, `include_bodies: false`, `limit: 10`, timeout `<= 1500 ms`) and injects a compact summary of unread/unacknowledged messages (plus optional Web UI link) without `metadata`. Fails open (`{}`) in ~0 ms when unconfigured or disabled. |
| **`PreInvocation` & `Stop` guard (`agy`)** | `scripts/inbox-guard.mjs` | Bound to `rootConversationId \|\| parentConversationId \|\| conversationId` under `PLUGIN_DATA` / `os.tmpdir()`. Skips subagents (`isSubagentPayload` and `SYSTEM`/`SYSTEM_SDK` transcripts). `PreInvocation` polls at most once per `pollIntervalMs` (default `60 s`) and injects once only when the actionable (`high`/`urgent` unread or unacked) signature changes. `Stop` reminds once when unacknowledged `ack_required` messages remain. |
| **In-process OMP extension (`omp`)** | `extensions/omp-agent-mail.mjs` | Native `oh-my-pi` / Pi extension reusing `scripts/mail-lib.mjs` via `session_start`, `before_agent_start`, `session_stop`, `mcp_notification`, and `session_switch`: updates the OMP status bar (`mail: Xu/Yack`), emits compact UI notifications, delivers Turn-1 and signature-change reminders, and blocks `session_stop` once per unacknowledged signature. |
| **`/agent-mail` skill** | `skills/agent-mail/SKILL.md` | Teaches the 4-step cross-repo contract lifecycle (`[PROPOSED] -> [ACCEPTED] -> [DELIVERED] -> [VERIFIED]`), ACK etiquette, `mark_read: false` peek rules, and safe escalation boundaries. |
| **Silent mail watcher** | `scripts/mail-watcher.mjs` | Zero-LLM polling CLI for Linux `systemd` timers and Windows Task Scheduler. Exits silently with 0 tokens when empty, deduplicates `seenIds`, ignores self-authored messages, and supports `--mode notify` (default), observable `--mode herdr`, native Antigravity `--mode conversation`, CLI server `--mode cli-server`, surface-routed `--mode auto`, and hardened `--mode dispatch` for both `--harness agy` and `--harness omp`. |
| **Coordinator status & dispatch CLI** | `scripts/conv-status.mjs` | Read-only cross-workspace table (`workspace \| agent \| surface \| projectId \| active_conv \| runState \| updated \| mail_unread \| mail_unacked`) combining IDE `ConversationService`, batched `agy server status` / `agy conversations list --limit 0`, Herdr pane status, and non-consuming `fetch_inbox` peeks, plus surface-aware manual `dispatch --workspace ... --message-id <ID> [--dry-run]`. |
| **Opt-in `hc` shadow informer & report** | `scripts/hc-informer.mjs`, `scripts/hc-shadow-report.mjs` | Off by default (`--shadow` required). Subscribes to `hc events --json` (zero `hc ls`/`hc get`/`hc send` polling), checks Agent Mail inboxes when `cli-hc` terminals become deliverable (`idle`/`done`, unlocked), logs strict 5-field DLP-safe NDJSON records (`ts`, `address`, `message_id`, `state`, `decision`) under `<informerDir>/shadow.ndjson`, and pairs them with timer deliveries via `hc-shadow-report.mjs`. |

## Configuration

Settings resolve in ascending priority:
1. Global top-level defaults: `~/.gemini/config/agent-mail.json` (respects `GEMINI_HOME`), falling back to `~/.omp/agent/agent-mail.json` (respects `PI_CODING_AGENT_DIR` / `PI_CONFIG_DIR`) when the Gemini file is absent
2. Matched `workspaces[key]` entry inside the global config (exact normalized path -> deepest parent / linked git worktree parent -> directory basename)
3. Repository config: `<workspace>/.agents/agent-mail.json`
4. Environment overrides: `AGY_AGENT_MAIL_*`

### Machine-Local Multi-Workspace Schema (`~/.gemini/config/agent-mail.json`)

Recommended for mapping multiple repositories and git worktrees outside git without adding `.agents/agent-mail.json` inside every checkout:

```json
{
  "serverUrl": "http://127.0.0.1:8765/mcp/",
  "hubProject": "/workspace/coordination-hub",
  "webUrl": "http://127.0.0.1:8765/",
  "tokenEnv": "AGY_AGENT_MAIL_TOKEN",
  "dispatchAllowedFrom": ["coordinator"],
  "dispatchRequireTag": "[GO]",
  "workspaces": {
    "/workspace/service-a": {
      "agent": "service-a",
      "role": "Core",
      "surface": "ide-conversation",
      "conversationProjectId": "project-uuid-a",
      "conversationAnchorId": "anchor-conv-uuid-a",
      "conversationModel": "flash",
      "conversationTags": ["agent-mail", "hq-dispatch"]
    },
    "/workspace/cli-worker": {
      "agent": "cli-worker",
      "role": "CLI Worker",
      "surface": "cli-server",
      "cliModel": "gemini-helium-high"
    },
    "C:\\work\\datalake": { "agent": "service-datalake", "role": "Datalake", "surface": "remote-mail" }
  }
}
```

### Per-Repository Schema (`.agents/agent-mail.json`)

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

> **Security note:** Never put private hostnames, internal IPs, or raw bearer tokens into tracked public repository configs. Keep machine-specific URLs in `~/.gemini/config/agent-mail.json` (or `.agents/agent-mail.json` in private repos only) and pass bearer tokens exclusively via `AGY_AGENT_MAIL_TOKEN` (or `tokenEnv`). Repo-level `.agents/agent-mail.json` `tokenEnv` is restricted to `AGY_AGENT_MAIL_*` / `AGENT_MAIL_*` variable names, global bearer tokens are never attached if an untrusted repo overrides `serverUrl` to a different non-loopback origin (unless `AGY_AGENT_MAIL_TRUST_REPO_SERVER_URL=1` or `AGY_AGENT_MAIL_SERVER_URL` is set), and global `dispatchAllowedFrom` / `dispatchRequireTag` policies cannot be weakened by repo configs.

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
- `AGY_AGENT_MAIL_DISPATCH_ALLOWED_FROM` (comma-separated allowed sender names for `herdr --herdr-submit` and `dispatch`)
- `AGY_AGENT_MAIL_DISPATCH_REQUIRE_TAG` (required subject/first-line tag such as `[GO]` for `herdr --herdr-submit` and `dispatch`)
- `AGY_AGENT_MAIL_AUTONOMOUS_FROM` / `AGY_AGENT_MAIL_AUTONOMOUS_TAG` (opt-in trusted senders and tag — default `[]` / `"[GO]"` — whose high/`ack_required` orders emit `[Agent Mail AUTONOMOUS GO]` end-to-end execution prompts; ignored in untrusted `.agents/agent-mail.json`)
- `AGY_AGENT_MAIL_WEBHOOK_URL` (optional HTTP(S) webhook for `mail-watcher.mjs --mode notify`, blocked injection alerts, and failed `--mode dispatch` alerts)
- `AGY_AGENT_MAIL_DECISION_TRIAGE` (`on` / `off`, optional opt-in `gemini-decision-2` inbox triage for `mail-watcher.mjs`; can also be set via `mailWatcher.enabled: true` in `~/.gemini/config/decision.json` or `~/.omp/agent/decision.json`, or `--decision-triage` / `--no-decision-triage`)
- `AGY_AGENT_MAIL_SURFACE` / `AGY_AGENT_MAIL_CLI_MODEL` / `AGY_AGENT_MAIL_HERDR_SESSION` / `AGY_AGENT_MAIL_HC_BIN` / `AGY_AGENT_MAIL_HC_TERMINAL_NAME` / `AGY_AGENT_MAIL_HC_KEEP` / `AGY_AGENT_MAIL_HC_SPACE` / `AGY_AGENT_MAIL_HC_TAB` / `AGY_AGENT_MAIL_FACTORY_ID` (optional overrides for workspace `surface`: `ide-conversation | cli-server | cli-herdr | cli-hc | cli-dispatch | remote-mail`, explicit CLI `--model` ID, named Herdr `--session <name>`, `herdr-core` binary, `hc` terminal name, `--keep` flag, and factory `herdr.space`/`herdr.tab`/`factory` labels; ignored in untrusted `.agents/agent-mail.json`)
- `AGY_AGENT_MAIL_HERDR_AUTOSTART_CMD` / `AGY_AGENT_MAIL_BOOT_TIER` / `AGY_AGENT_MAIL_BOOT_RESUME_MODE` / `AGY_AGENT_MAIL_HERDR_AGENT_KIND` (trusted-only Tier-2 Wake-on-Mail overrides for external launcher command, `core | on-demand | manual` boot tier, `auto | fresh | continue | conversation` resume mode, and `agy | omp` agent kind; ignored in untrusted `.agents/agent-mail.json`)
- `AGY_AGENT_MAIL_CONVERSATION_PROJECT_ID` / `AGY_AGENT_MAIL_CONVERSATION_ENVIRONMENT_ID` / `AGY_AGENT_MAIL_CONVERSATION_ANCHOR_ID` / `AGY_AGENT_MAIL_CONVERSATION_MODEL` / `AGY_AGENT_MAIL_CONVERSATION_TAGS` (optional overrides for `--mode conversation` and `conv-status.mjs`; `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are read strictly from environment variables and validated as loopback-only)

## Silent Mail Watcher Setup

### Watcher Modes

- **`--mode notify` (default, 0 LLM tokens):** prints compact JSON and optionally POSTs to `AGY_AGENT_MAIL_WEBHOOK_URL` / `--webhook-env`.
- **`--mode herdr` (observable supervised mode):** locates an idle Herdr pane across running named sessions (`herdr session list` + `--session <name>`, or explicit `herdrSession` / `--herdr-session`), emits a best-effort toast (`herdr notification show`), and stages the prompt without submitting (`--herdr-stage`, default via `herdr pane send-text`) or submits explicitly (`--herdr-submit` via `herdr agent prompt`, gated by `dispatchAllowedFrom` + `dispatchRequireTag` + cooldown/hourly cap). When `autonomousExecuteFrom` (trusted global config or `--autonomous-from`) matches a high/`ack_required` `[GO]` order, the watcher emits `[Agent Mail AUTONOMOUS GO]` (`autonomous: true`) so workers execute end-to-end without pausing for interactive confirmation. Add opt-in `--herdr-fyi-submit` with `--herdr-submit` to also deliver `normal` non-`ack_required` replies from `dispatchAllowedFrom` peers using a loop-proof `[Agent Mail FYI - DO NOT REPLY]` summary prompt (`agent_mail_herdr_fyi_submitted`). Add opt-in `--herdr-autostart` (with optional trusted `herdrAutostartCmd` / `--herdr-autostart-cmd <bin>`, `--herdr-autostart-cooldown-ms`, default `120000`, and `--herdr-autostart-manual` for `bootTier: "manual"` workspaces) to wake stopped `cli-herdr` sessions on demand strictly for authorized actionable `[GO]` orders (never for normal FYI messages or `pane_busy`): invokes `herdrAutostartCmd` (`shell: false`, `[herdrSession, "--stagger", "0"]`) when configured, or launches headless `herdr --session <session> server` (`systemd-run --unit=herdr-session-<session>` on Linux when available, else detached spawn), honors Herdr `0.9.5` `session.json` auto-restore (`AUTO_RESTORED`, re-probing on `agent_pane_busy`/`agent_name_taken`), and falls back to `herdr agent start` with normalized agent names (`^[a-z][a-z0-9_-]{0,31}$`). On boot failure, emits `agent_mail_herdr_autostart_failed` without consuming `seenIds`. If no idle pane is available or Herdr is offline (without autostart), `seenIds` are NOT consumed so the next poll retries automatically (pass `--herdr-fallback-notify` to fall back to notify output instead).
- **`--mode conversation` (native Antigravity `ConversationService` channel):** connects exclusively to loopback `ANTIGRAVITY_LS_ADDRESS` using env-only `ANTIGRAVITY_CSRF_TOKEN` (`DeleteConversation` is strictly unimplemented). Defaults to safe `--conversation-stage` preview without consuming `seenIds`. Opt-in `--conversation-create` enforces `dispatchAllowedFrom`, `dispatchRequireTag`, optional `--decision-triage`, cooldown, `maxPerHour`, required `conversationProjectId` (refusing `"default-cli-project"` without `--allow-default-project`), and anti-race pre-flight (`deferred_busy` when anchor or `["agent-mail", config.agent]` conversation is `RUN_STATE_RUNNING` / `RUN_STATE_CANCELLING`). Opt-in `--conversation-annotate` stars and appends `"needs-attention"` to `conversationAnchorId`'s `annotations.tags` (preserving existing tags) on `[BLOCKED]` or high/urgent unacked messages. Pass `--conversation-fallback-notify` to fall back to notify when the local Antigravity LS is unavailable.
- **`--mode cli-server`, `--mode hc`, & `--mode auto` (surface-aware routing):** `--mode auto` routes each workspace by its configured `surface` (`ide-conversation`, `cli-server`, `cli-herdr`, `cli-hc`, `cli-dispatch`, `remote-mail`; inferred as `ide-conversation` when `conversationProjectId` is set, else `cli-dispatch`). `--mode hc` (`surface: "cli-hc"`) probes `herdr-core` (`hc ls --json`, `hc get <target> --json`, OSC 7501 `HC_WORKING` / `HC_BLOCKED` / `HC_IDLE` / `HC_ERROR`, with `hc read --lines 18` screen fallback when `reported: false`), delivers gated prompts via `hc send <target> <text>`, supports Tier-2 Wake-on-Mail (`--herdr-autostart` via `herdrAutostartCmd` or native `hc run --bg --no-parent --outlive-parent --name <name> --cwd <cwd> -- <agy|omp>`), and supports safe idle-only `conv-status.mjs recycle` (`hc send "/exit"` -> wait exit -> `hc rm` -> `hc run`). `--mode cli-server` checks official `agy server status` (`shell: false`), defers without consuming `seenIds` on `Active turns > 0` (`deferred_busy`) or `Status: inactive` (`deferred_server_inactive`, with opt-in `--cli-fallback-dispatch` or `--conversation-fallback-notify`), and executes standalone `agy -p --output-format json` (capturing `conversation_id`, never passing `--server -p` which `agy 1.6.x` rejects for headless runs). Workspaces marked `surface: "remote-mail"` fail closed (`remote_host_mail_only`) on any local execution mode while allowing read-only `--mode notify`.
- **Coordinator CLI (`scripts/conv-status.mjs`):** run `node scripts/conv-status.mjs --all-workspaces [--rss-warn-mib 2560] [--json]` to inspect all configured workspaces across IDE, CLI server, Herdr (including `agy` and `omp` busy detection, RSS/swap/uptime, and high-RSS `!` warnings), headless CLI, and remote-mail surfaces in one batched pass; run `node scripts/conv-status.mjs dispatch --workspace <path|agent> --message-id <ID> [--surface <surface>] [--dry-run]` to dispatch a gated `[GO]` message; or run `node scripts/conv-status.mjs recycle --workspace <path|agent> [--apply] [--min-rss-mib 2560] [--force-idle] [--resume-mode continue|conversation|fresh]` to preview or gracefully recycle an **idle-only** high-RSS Herdr `agy` or `omp` worker (`/exit` + `herdr agent start --kind <agy|omp> ... -- -c`, refusing busy panes, active spinners, overlays, or drafts).
- **`--mode dispatch` (opt-in headless mode):** supports `--harness <agy|omp>`, `--allow-from`, `--require-tag`, `--agy-mode <accept-edits|auto|plan>`, `--print-timeout <duration>`, `--omp-bin <bin>`, `--omp-only-mcp <csv|none>` (defaults to `agent-mail` under `--harness omp`), `--omp-max-time <duration>`, `--omp-auto-approve`, `--dispatch-timeout-ms` up to `2700000` (45 minutes), and `--worktree` (detached git worktree under `<watcherDir>/worktrees/`, auto-cleaned only when completely clean and preserved on edits/failures). On non-zero exit, signal, or timeout, automatically posts `[FAILED]` / `[STALLED]` back to Agent Mail (`reply_message` with `send_message` fallback, redacted stderr tail + worktree path) and fires `webhookUrl`.
- **Opt-in `--decision-triage` (`gemini-decision-2`):** runs strictly **after** hard `allowFrom` / `requireTag` gates (never weakens deterministic floors) using one batched `v1beta/decisions` call (`inj_<id>` `noul`, `route_<id>` `choice` via `criteria`: `{ dispatch_worker, ignore, notify_only, stage_herdr }`, `urg_<id>` `score`). Refuses execution and emits `agent_mail_injection_blocked` (+ optional webhook) when prompt injection is detected (`>= 0.65`), safely downgrades high-confidence non-`ack_required` `notify_only` / `ignore` chatter, reads non-secret shared config from `~/.gemini/config/decision.json` (or `~/.omp/agent/decision.json`, refusing literal `apiKey` and supporting optional `"apiKeyEnvFile"` fallback), and fails open to deterministic watcher behavior on API errors or timeouts.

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

> **Antigravity `1.6.x` compatibility notes:** Prefer `agy-agent-mail` over native cross-process `send_message` for cross-session coordination (upstream `#2767` can trigger ghost turns ignoring `presence/*.lock`). Under `agy >= 1.6.0` Auto mode, MCP tools exposing `readOnlyHint: true` (`fetch_inbox`, `summarize_thread`) run without manual prompts. For headless `--mode dispatch` (`agy -p`), remove unused global MCP servers via `agy mcp remove <name>` rather than `"disabled": true` (`#2614`).

## Verification

```bash
biome ci --error-on-warnings .
node --test tests/*.test.mjs
agy plugin validate . --strict
```

## License

[MIT](./LICENSE)
