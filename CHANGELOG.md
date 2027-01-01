# Changelog

## 1.12.0

- **Validated `agy.conv` exact-conversation resume across `cli-hc` restart and reclaim paths (`scripts/hc-surface.mjs`, `scripts/cli-surface.mjs`, `scripts/hc-recycle.mjs`, `scripts/watcher-hc.mjs`, `scripts/conv-status.mjs`):**
  - Added `HC_CONV_LABEL = "agy.conv"`, `validateHcConversationId`, and `readHcConversationLabel` (strict `/^[a-zA-Z0-9][a-zA-Z0-9._-]{7,127}$/` validation rejecting `..`, slashes, whitespace, leading dashes, and shell metacharacters with a redacted stderr warning and fail-closed fallback).
  - Updated `hc-recycle.mjs` and `watcher-hc.mjs` (`reclaimStaleShellIfPresent` + `runHcNativeAutostart`) to automatically resume observed valid `agy.conv` via `agy --conversation <id>` (`omp --resume <id>`) unless `--fresh` / `resumeMode: "fresh"` is requested, keeping `agy.conv` strictly local (excluded from `HC_PRESERVED_LABEL_KEYS`, shadow logs, and Agent Mail payloads).
  - Added `--fresh` shorthand for `--resume-mode fresh` to `conv-status.mjs`.
- **Stage 1 public `cli-herdr` deprecation funnel (`scripts/herdr-legacy-adapter.mjs`, `scripts/cli-surface.mjs`, `scripts/watcher-modes.mjs`, `scripts/conv-dispatch.mjs`, `scripts/conv-recycle.mjs`, `scripts/conv-status.mjs`, `scripts/mail-watcher.mjs`):**
  - Quarantined all legacy `herdr 0.9.5` probing, pane matching, staging/submitting, Wake-on-Mail autostart, and recycle orchestration behind lazily imported `scripts/herdr-legacy-adapter.mjs`, keeping `cli-hc` hot paths free of legacy `herdr` execution and warnings.
  - Emits one bounded deprecation warning per process whenever `surface: "cli-herdr"` or `--mode herdr` is used, naming pinned release lines (`agy-agent-mail` `1.10.x`, `workflow-hygiene` `2.26.x`) and the `cli-hc` migration path while keeping existing `cli-herdr` functionality intact.

## 1.11.1

- **Shadow report multi-turn re-check coalescing and optional `--idle-poll-ms` reconciliation (`scripts/hc-shadow-report.mjs`, `scripts/hc-informer.mjs`, `scripts/hc-informer-core.mjs`):**
  - Updated `compareShadowAndTimer()` in `scripts/hc-shadow-report.mjs` to group additional shadow records for the same `(address, message_id)` inside a paired timer delivery window under `shadow_rechecks` (`summary.shadow_recheck_count`) rather than counting valid multi-turn shadow re-checks as false `informer_only` entries, and attached DLP-safe `delivery_age_ms` (from `created_ts` when present) on `timer_only` entries to distinguish short timer-preempted shadow races from missed deliveries.
  - Added opt-in `--idle-poll-ms <ms>` (default `0` = heartbeat-only `15 s`) to `scripts/hc-informer.mjs` so already-`idle`/`done` cached terminals can be reconciled between `hc events --json` heartbeats without invoking `hc` subprocesses or duplicating sweeps on snapshot/heartbeat frames.

## 1.11.0

- **Opt-in `herdr-core` (`hc events --json`) shadow mail informer and comparison report (`scripts/hc-informer-core.mjs`, `scripts/hc-informer.mjs`, `scripts/hc-shadow-report.mjs`, `scripts/mail-runtime.mjs`):**
  - Added pure Sans-I/O stream cache, deliverability classifier (`idle` and `done` deliverable; `working`, `blocked`, `error`, missing status, exited, and `recycle_locked` non-deliverable), `missed` gap + fresh-snapshot rebuild with stale `seq` filtering, turn-aware `(address, message_id)` deduplication, and strict 5-field DLP-safe record builder (`ts`, `address`, `message_id`, `state`, `decision`) in `scripts/hc-informer-core.mjs`.
  - Added standalone opt-in `scripts/hc-informer.mjs` (off by default; requires `--shadow` or `AGY_AGENT_MAIL_HC_INFORMER=shadow`) that subscribes to `hc events --json` (`shell: false`, zero `hc ls`/`hc get`/`hc send` calls), enforces a configurable heartbeat liveness watchdog (`--heartbeat-timeout-ms`, default `45000`), re-verifies live terminal state after async `fetch_inbox` calls, and appends rotated DLP-safe NDJSON records under `<informerDir>/shadow.ndjson` with persisted dedupe state in `<informerDir>/state.json`.
  - Added `scripts/hc-shadow-report.mjs` to pair timer delivery logs (`agent_mail_hc_submitted` / `agent_mail_hc_fyi_submitted` from JSONL or `journalctl`) with shadow informer records, computing paired latency gap statistics (`min`, `median`, `p90`, `max`), unmatched timer deliveries, unmatched informer records, and any shadow record made while `working` or `blocked`.
  - Extended `resolveDataDirs()` in `scripts/mail-runtime.mjs` with `informerDir`. Existing `mail-watcher.mjs` and `cli-herdr` behavior remain unchanged.

## 1.10.2

- **Honored `herdr-core` `labels.recycle_lock` across `mail-watcher.mjs` and `conv-status.mjs` (`scripts/hc-surface.mjs`, `scripts/cli-surface.mjs`, `scripts/watcher-hc.mjs`, `scripts/watcher-herdr-autostart.mjs`, `scripts/hc-recycle.mjs`, `scripts/conv-dispatch.mjs`, `scripts/conv-status.mjs`):**
  - Added `readHcRecycleLock`, `isHcRecycleLocked`, and `findRecycleLockedHcTerminal` in `scripts/hc-surface.mjs` (re-exported via `scripts/cli-surface.mjs`), mapping non-empty `labels.recycle_lock` (object or `key=value` array form) to `agentStatus: "recycle_locked"` / `runState: "HC_RECYCLE_LOCKED"` while treating cleared or whitespace-only values (`""`) as unlocked.
  - Updated `watcher-hc.mjs` and `watcher-herdr-autostart.mjs` to defer delivery (`status: "hc_deferred"`, `reason: "recycle_locked"`) whenever a live or exited workspace terminal carries a non-empty `recycle_lock` — skipping `hc send` (`--herdr-submit` / `--herdr-fyi-submit`), skipping `--herdr-autostart` / stale-shell reclaim (`hc kill` / `hc rm` / `hc run`), and preserving `seenIds` (even with `--herdr-fallback-notify`) so the next poll delivers pending messages cleanly once the lock clears.
  - Updated `hc-recycle.mjs`, `conv-dispatch.mjs`, and `conv-status.mjs` so `conv-status status` surfaces `HC_RECYCLE_LOCKED` + `recycle_lock`, `conv-status dispatch` fails closed with `reason: "recycle_locked"`, and `conv-status recycle` refuses both live and exited locked terminals with `reason: "refused_recycle_locked"` to prevent dual-recycler collisions.

## 1.10.1

- **Aligned native `Stop` hook with `agy 1.6.7` `hooks.md` and raised hook timeout headroom (`scripts/mail-format.mjs`, `scripts/inbox-guard.mjs`, `hooks.json`):**
  - Switched `buildStopBlockResponse` from `"block"` to the canonical `hooks.md` `{ decision: "continue", reason }` payload (verified live on `agy 1.6.7`).
  - Added early exit in `handleStop` when `payload.continuationActive === true`, `payload.executionNum > 0`, or `lastUserInput` is a `/compact` (including `/compact [auto-resume]`) turn so `Stop` ACK reminders never loop or collide with `agy-workflow-hygiene` auto-compaction.
  - Raised `SessionStart`, `PreInvocation`, and `Stop` `timeout` in `hooks.json` from `5s` to `10s` (keeping internal `fetchInbox` timeout at `1.5s` and JS watchdog at `4.5s`) to prevent Node cold-start kills under CPU load.

## 1.10.0

- **Preserved `--keep` and factory `herdr.space`/`herdr.tab` labels across `hc-recycle.mjs` and native `watcher-hc.mjs` (`scripts/mail-config.mjs`, `scripts/hc-surface.mjs`, `scripts/hc-recycle.mjs`, `scripts/watcher-hc.mjs`):**
  - Added optional trusted workspace config fields (`hcKeep` boolean defaulting to `false`, plus `hcSpace`, `hcTab`, and `factoryId` validated against `/^[a-zA-Z0-9._/-]{1,64}$/`) and corresponding env overrides (`AGY_AGENT_MAIL_HC_KEEP`, `AGY_AGENT_MAIL_HC_SPACE`, `AGY_AGENT_MAIL_HC_TAB`, `AGY_AGENT_MAIL_FACTORY_ID`), strictly ignored in untrusted repo `.agents/agent-mail.json`.
  - Updated `hc-recycle.mjs` to preserve `keep` (`info.detail?.keep === true || wsConfig.hcKeep === true`) and managed labels (`agent`, `tier`, `factory`, `herdr.space`, `herdr.tab`, merging existing terminal labels with trusted workspace overrides while dropping internal runtime labels) across `hc rm` -> `hc run`.
  - Updated `watcher-hc.mjs` (`buildHcNativeRunArgs`) to pass `--keep` and configured labels for root workspace terminals (stripping `herdr.space`/`herdr.tab` for short-lived helper subagents) and added a fail-closed stale bare-shell reclaim guard (`hc kill` -> wait exit -> `hc rm` before `hc run --name ...`) so `hc --keep` terminals recovered as bare shells after loss never cause name collisions while live non-shell terminals are never killed.

## 1.9.1

- **Fixed `cli-hc` parent-directory false match (`scripts/hc-surface.mjs`):**
  - Updated `isNestedDir(termDir, workspaceDir)` so nested directory matching only matches when a terminal's directory is strictly inside the target workspace (``termDir.startsWith(`${workspaceDir}/`)``), preventing a generic shell terminal sitting in a parent directory from falsely matching stopped workspaces beneath it as `HC_OPEN` instead of `HC_NONE`.
  - Added unit tests in `tests/cli-hc.test.mjs` covering parent-directory rejection (`HC_NONE`), sibling-prefix non-collision, nested subdirectory and exact-path precedence (`HC_MATCHED`) when `preferredName` misses, Windows path normalization, and end-to-end `conv-status` output.

## 1.9.0

- **`herdr-core` (`surface: "cli-hc"`) surface probe, status, dispatch, Wake-on-Mail, and safe recycle (`scripts/hc-surface.mjs`, `scripts/watcher-hc.mjs`, `scripts/hc-recycle.mjs`, `scripts/mail-config.mjs`, `scripts/cli-surface.mjs`, `scripts/conv-status.mjs`, `scripts/conv-dispatch.mjs`, `scripts/conv-recycle.mjs`, `scripts/mail-watcher.mjs`):**
  - Added trusted-only `surface: "cli-hc"` to `VALID_SURFACES`, plus optional `hcBin` (default `herdr-core`, fallback `hc`), `hcTerminalName` (`^[a-z0-9][a-z0-9_-]{0,31}$`), and `AGY_AGENT_MAIL_HC_BIN` / `AGY_AGENT_MAIL_HC_TERMINAL_NAME` env overrides (strictly ignored in untrusted `.agents/agent-mail.json`).
  - Added `hc ls --json` + `hc get <name|addr> --json` probing with OSC 7501 state mapping (`working` -> `HC_WORKING`, `blocked` -> `HC_BLOCKED`, `idle|done` -> `HC_IDLE`, `error` -> `HC_ERROR`), `hc read --lines 18 <target>` screen fallback for non-OSC-7501 agents like `omp` (`reported: false`), and live RSS/swap/uptime telemetry from `foreground.pid` / `pid`.
  - Added `mail-watcher.mjs` (`--mode auto` / `--mode hc`) and `conv-status.mjs dispatch` prompt delivery via `hc send <target> <text>` preserving all fail-closed security gates, Tier-2 Wake-on-Mail (`--herdr-autostart` via `herdrAutostartCmd` or native `hc run --bg --no-parent --outlive-parent --name <name> --cwd <cwd> -- <agy|omp>` + `hc get` idle polling), and safe idle-only `conv-status.mjs recycle` (`hc send <target> "/exit"` -> wait exit -> `hc rm <target>` -> `hc run ... -- <agy|omp> [-c]`).

## 1.8.0

- **Tier-2 Wake-on-Mail (`--herdr-autostart`) for stopped `cli-herdr` sessions (`scripts/watcher-herdr-autostart.mjs`, `scripts/mail-config.mjs`, `scripts/watcher-args.mjs`, `scripts/watcher-modes.mjs`, `scripts/mail-watcher.mjs`):**
  - Added trusted-only workspace boot metadata (`herdrAutostartCmd`, `bootTier`: `core|on-demand|manual`, `bootResumeMode`: `auto|fresh|continue|conversation`, `herdrAgentKind`: `agy|omp`) and env overrides (`AGY_AGENT_MAIL_HERDR_AUTOSTART_CMD`, `AGY_AGENT_MAIL_BOOT_TIER`, `AGY_AGENT_MAIL_BOOT_RESUME_MODE`, `AGY_AGENT_MAIL_HERDR_AGENT_KIND`), strictly ignored in untrusted repo `.agents/agent-mail.json`.
  - Added optional external launcher support (`herdrAutostartCmd` / `--herdr-autostart-cmd <bin>`, invoked with `shell: false` and `[herdrSession, "--stagger", "0"]`, blocking Windows `.cmd`/`.bat` shims) and built-in native autostart fallback launching headless `herdr --session <session> server` (via `systemd-run --unit=herdr-session-<session>` on Linux when available, else detached `spawn`), waiting for socket + pane, honoring Herdr `0.9.5` native `session.json` auto-restore (`AUTO_RESTORED`, re-probing on `agent_pane_busy`/`agent_name_taken`), normalizing agent names to `^[a-z][a-z0-9_-]{0,31}$` (prepending `a-` to digit-prefixed names), and falling back to `herdr agent start` on empty shell panes.
  - Enforced fail-closed security gates: triggers autostart only for actionable non-FYI, non-closure messages already passing `dispatchAllowedFrom`, `dispatchRequireTag`, cooldown, hourly cap, and optional `--decision-triage`; never wakes stopped sessions for normal FYI messages (`--herdr-fyi-submit`) or `bootTier: "manual"` (unless `--herdr-autostart-manual` is passed); enforces per-workspace autostart cooldown (`--herdr-autostart-cooldown-ms`, default `120000`) and emits `agent_mail_herdr_autostart_failed` without consuming `seenIds` on boot failure.

## 1.7.0

- **Burst resilience, single-flight MCP session pooling, and timeout propagation (`scripts/mail-rpc.mjs`, `scripts/conv-status.mjs`, `scripts/mail-watcher.mjs`):**
  - Added single-flight `Mcp-Session-Id` caching (`createMcpSessionCache`), zero-dependency bounded async concurrency (`runBoundedPool`, default `4`, configurable via `--max-concurrency 1..16`), and Full Jitter exponential backoff with a process-wide token-bucket retry budget (`createRetryBudget`) on idempotent transient `408`/`429`/`5xx`/timeout failures.
  - Fixed `fetchInbox` dropping caller `opts.timeoutMs`, scaled MCP handshake sub-budgets proportionally instead of fixed `700ms`/`300ms`, prevented `conv-status.mjs` and `mail-watcher.mjs` from inheriting a `1500ms` hook timeout, surfaced structured `mail_error` on failing `conv-status.mjs` JSON rows, and emitted redacted JSON `stderr` diagnostics on `mail-watcher.mjs` `fetch_failed`.
- **Monotonic generation CAS lock fencing & parity (`scripts/watcher-state.mjs`, `scripts/mail-runtime.mjs`, `scripts/mail-format.mjs`, `biome.json`):**
  - Added monotonic generation fencing (`<lock>.gen`, `verifyLockOwnership`) on stale lock reclamation and `saveWatcherState` (`schemaVersion: 1`).
  - Aligned `decision.json` `timeoutMs` lower bound (`300..30000`), aligned `REDACT_PATTERNS` (`AKIA`/`ASIA`, `TYPESAFE_API_KEY`), and enabled Biome VCS ignore + `!!**/.repowise`.

## 1.6.6

- **`oh-my-pi` (`omp`) Herdr busy-detection, RSS telemetry, and recycle support (`scripts/cli-surface.mjs`, `scripts/watcher-modes.mjs`, `scripts/conv-status.mjs`, `scripts/conv-recycle.mjs`):**
  - Added `hasOmpBusyTitle`, `hasOmpBusyScreen`, `probeOmpPaneScreenBusy`, and `resolveHerdrAgentStatus` so `omp` / `pi` Herdr panes whose `herdr` `agent_status` still reports `"idle"` while executing are accurately classified as `HERDR_WORKING` (`pane_busy` / `deferred_busy` / `refused_pane_busy`) via their active Braille spinner title (`π ⠸ ...`) or fallback `herdr pane read --source detection` signals (`╭── <spinner> <elapsed>`, `⚙ N <`, `⏳`, `ⓘ waiting on N job`, `⎋ ...` above composer), without false-blocking truly idle `omp` panes.
  - Extended `probeHerdrPaneProcessInfo` beyond `agy` to match `omp` / `oh-my-pi` (and `bun`/`node` running `omp`/`oh-my-pi`) foreground processes, exposing live `rss_mib`, `swap_mib`, `uptime_s`, `pid`, `agent_kind`, and `rss` column values in `conv-status.mjs` for both `agy` and `omp` Herdr workers.
  - Updated `conv-recycle.mjs` (`isHerdrPaneScreenClean`, `buildRecycleRestartArgs`, `buildRecycleCommands`) to validate rounded `omp` composer boxes (`╭─` .. `╰─`), refuse busy spinners/drafts, and gracefully recycle idle `omp` workers via `/exit` + `herdr agent start --kind omp ... -- -c` (or `--resume <id>`).

## 1.6.5

- **Herdr worker RSS/swap visibility & safe idle-only recycle (`scripts/cli-surface.mjs`, `scripts/conv-recycle.mjs`, `scripts/conv-status.mjs`):**
  - Added `probeHerdrPaneProcessInfo`, `readProcessMetrics`, and `formatRssCell` in `scripts/cli-surface.mjs` (`herdr [--session <name>] pane process-info --pane <paneId>` + Linux `/proc/<pid>/status` + `ps`) so `conv-status.mjs status` surfaces `pid`, `rss_mib`, `swap_mib`, `uptime_s`, `rss_warn` (`--rss-warn-mib`, default `2560` MiB / `2.5 GiB`, env `AGY_AGENT_MAIL_RSS_WARN_MIB`), and an `rss` table column (marking high-RSS workers with `!`).
  - Added opt-in, idle-only `conv-status.mjs recycle --workspace <path|agent> [--apply] [--min-rss-mib <N>] [--force-idle] [--resume-mode <continue|conversation|fresh>]`: defaults to safe preview, strictly refuses `HERDR_WORKING`/`HERDR_BLOCKED` panes or panes with open overlays/running banners/unsent drafts, gracefully sends `/exit` (never `kill -9`), waits for exit, restarts `agy` via `herdr agent start --kind agy ... -- -c`, and reports `before`/`after` RSS.

## 1.6.4

- **Pre-authorized autonomous `[GO]` execution prompts (`scripts/mail-config.mjs`, `scripts/watcher-args.mjs`, `scripts/watcher-modes.mjs`, `skills/agent-mail/SKILL.md`):**
  - Added trusted-only `autonomousExecuteFrom` (default `[]`, env `AGY_AGENT_MAIL_AUTONOMOUS_FROM`, CLI `--autonomous-from`) and `autonomousExecuteTag` (default `"[GO]"`, env `AGY_AGENT_MAIL_AUTONOMOUS_TAG`, CLI `--autonomous-tag`), isolated from untrusted `.agents/agent-mail.json`.
  - When every message in a high-priority or `ack_required` batch comes from `autonomousExecuteFrom`, matches `autonomousExecuteTag`, and is not a closure reply (`[VERIFIED]`/`[DELIVERED]`/`[ACCEPTED]`/`[FYI]`), `buildDispatchPrompt` emits `[Agent Mail AUTONOMOUS GO]` instructing end-to-end execution through repo gates to `[DELIVERED]` without pausing for interactive confirmation (escalating `[BLOCKED]` only on destructive/secret/billing/public-release/ambiguity red lines), while normal non-ACK replies continue using `[Agent Mail FYI - DO NOT REPLY]`.
  - Documented `[GO]` standing authorization and red-line boundaries in `skills/agent-mail/SKILL.md`.

## 1.6.3

- **Lean inbox reads & thin-envelope guidance (`scripts/watcher-args.mjs`, `skills/agent-mail/SKILL.md`):**
  - Updated `buildDispatchPrompt` and `buildHerdrFyiPrompt` to instruct `fetch_inbox(..., unread_only: true, limit: 5, include_bodies: true)` so woken sessions never pull older multi-kilobyte threads into context.
  - Added thin-envelope guidance to `skills/agent-mail/SKILL.md` (short `body_md` + file/line pointers, `~/.agy-mail/` for same-host scratch payloads, `attachment_paths` across hosts).

## 1.6.2

- **Two-tier Herdr FYI delivery (`--herdr-fyi-submit` in `scripts/mail-watcher.mjs`, `scripts/watcher-args.mjs`, `scripts/watcher-modes.mjs`):**
  - Added opt-in `--herdr-fyi-submit` alongside `--herdr-submit` so `normal`/`low` non-`ack_required` peer replies from `dispatchAllowedFrom` senders wake an idle Herdr pane with a loop-proof `[Agent Mail FYI - DO NOT REPLY]` summary prompt (`action: "fyi_submit"`, `event: "agent_mail_herdr_fyi_submitted"`), while `high`/`urgent`/`ack_required` messages continue using full action prompts (`action: "submit"`).

## 1.6.1

- **Multi-session named Herdr discovery (`scripts/cli-surface.mjs`, `scripts/watcher-modes.mjs`, `scripts/conv-dispatch.mjs`, `scripts/mail-config.mjs`):**
  - Added `parseHerdrSessionList` and `buildHerdrSessionArgs` so `probeHerdrSnapshot`, `findHerdrTargetPane`, `mail-watcher.mjs`, and `conv-status.mjs` automatically discover all running named Herdr sessions via `herdr session list` (falling back to the default session when unavailable), prevent `w1:p1` collisions across distinct sessions, and pass `--session <name>` cleanly to `agent list`, `pane list`, `notification show`, `pane send-text`, and `agent prompt` even from external `systemd` timers where `HERDR_SESSION` is unset.
  - Added trusted-only `herdrSession` workspace config (`AGY_AGENT_MAIL_HERDR_SESSION` / `--herdr-session <name>`, isolated from untrusted `.agents/agent-mail.json`).

## 1.6.0

- **Surface-aware routing across IDE, CLI server, Herdr, headless CLI, and remote hosts (`scripts/cli-surface.mjs`, `scripts/watcher-cli-server.mjs`, `scripts/conv-dispatch.mjs`):**
  - Added trusted-only workspace `surface` (`ide-conversation` | `cli-server` | `cli-herdr` | `cli-dispatch` | `remote-mail`) and optional `cliModel` in `scripts/mail-config.mjs` (isolated from untrusted `.agents/agent-mail.json`; backward-compatible auto-inference maps `conversationProjectId` -> `ide-conversation`, else `cli-dispatch`).
  - Added zero-dependency official CLI surface adapters in `scripts/cli-surface.mjs` (`shell: false`, zero undocumented socket probing): `parseAgyServerStatus` / `probeCliServer` (`agy server status`), `parseAgyConversationsList` / `probeAgyConversations` (`agy conversations list --limit 0`), batched `probeHerdrSnapshot` (`herdr agent list` + `herdr pane list`), and `extractHeadlessConversationId`.
  - Extended `scripts/conv-status.mjs` with a `surface` column, batched per-surface probes (`SERVER_RUNNING` / `SERVER_BUSY` / `SERVER_INACTIVE` / `SERVER_UNREACHABLE`, `HERDR_WORKING` / `HERDR_IDLE`, `OPEN` / `IDLE` / `HEADLESS`, `REMOTE_MAIL`), and surface-aware `dispatch` routing (`CreateConversation`, `cli-server` pre-flight + standalone `agy -p --output-format json`, `cli-herdr` stage/submit, `cli-dispatch`, and fail-closed `remote_host_mail_only`).
  - Added `--mode cli-server`, `--mode auto`, `--cli-fallback-dispatch`, and `--cli-model` to `scripts/mail-watcher.mjs` with `remote-mail` local-dispatch refusal and mock-spawn unit tests (`tests/surface-routing.test.mjs`).

## 1.5.0

- **Native Antigravity `ConversationService` channel (`scripts/conv-client.mjs`, `scripts/watcher-conversation.mjs`, `scripts/conv-status.mjs`):**
  - Added zero-dependency Connect HTTP+JSON client `scripts/conv-client.mjs` with a strict 4-method allowlist (`ListConversations`, `GetConversation`, `CreateConversation`, `UpdateConversation`; `DeleteConversation` omitted), loopback-only host validation (`127.0.0.1`, `localhost`, `[::1]`), env-only credential resolution (`ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`), active-CSRF redaction in errors/logs, UTF-16 `.toWellFormed()` sanitization, proto3 empty-field normalization, and sandbox-block (`ls_sandbox_blocked`) classification.
  - Extended `scripts/mail-config.mjs` with optional `conversationProjectId`, `conversationEnvironmentId` (requires `conversationProjectId`), `conversationAnchorId`, `conversationModel` (default `"flash"`), `conversationTags` (default `["agent-mail", "hq-dispatch"]`), and `listConfiguredWorkspaces`, ignoring untrusted repo-local `.agents/agent-mail.json` overrides for project/environment/anchor IDs.
  - Added `--mode conversation` (`--conversation-stage` default, `--conversation-create`, `--conversation-annotate`, `--conversation-fallback-notify`, `--conversation-model`, `--conversation-project-id`, `--conversation-anchor-id`, `--allow-default-project`) to `scripts/mail-watcher.mjs` reusing `dispatchAllowedFrom`, `dispatchRequireTag`, `--decision-triage`, cooldown, `maxPerHour`, and PID locks, with anti-race `deferred_busy` checks and idempotent `annotations.tags` merging.
  - Added coordinator CLI `scripts/conv-status.mjs` (`status` with deduplicated `fetch_inbox` peeks and batched `ListConversations`, plus manual observable `dispatch --workspace <path|agent> --message-id <ID> [--dry-run]`).

## 1.4.0

- **Antigravity `1.6.x` operational guidance (`skills/agent-mail/SKILL.md`, `README.md`):** Documented why `agy-agent-mail` avoids upstream `#2767` cross-process `send_message` ghost-turn races, `agy >= 1.6.0` Auto-mode `readOnlyHint: true` auto-approval for read-only inbox peeks, and `#2614` (`agy mcp remove <name>` over `"disabled": true` in headless `agy -p` dispatch runs).

## 1.3.5

- **Modular decomposition of `scripts/mail-watcher.mjs`:** Split the 1,375-line silent watcher into three focused zero-dependency ESM modules (`scripts/watcher-args.mjs`, `scripts/watcher-state.mjs`, `scripts/watcher-modes.mjs`) with `scripts/mail-watcher.mjs` retained as the thin CLI orchestrator re-exporting all 16 public symbols.

## 1.3.4

- **Modular decomposition of `scripts/mail-lib.mjs`:** Split the 1,546-line shared library into four zero-dependency ESM modules (`scripts/mail-runtime.mjs`, `scripts/mail-config.mjs`, `scripts/mail-rpc.mjs`, `scripts/mail-format.mjs`) while preserving 100% of the 51 re-exported symbols on `scripts/mail-lib.mjs` for full backward compatibility across Antigravity hooks, the OMP extension, and `mail-watcher.mjs`.

## 1.3.3

- **Byte-budgeted inbox line packer (`packMessageLines` in `scripts/mail-lib.mjs`):** `SessionStart`, `PreInvocation`, and `Stop` inbox summaries now pack whole message lines within `MAX_INJECT_BYTES` (accounting for header and footer overhead) and append `- ...and N more` cleanly when either `MAX_DISPLAY_ITEMS` or the byte budget omits remaining messages, preventing mid-line truncation during busy multi-agent bursts.

## 1.3.2

- **`gemini-decision-2 -> gemini-decision-1` fallback cascade (`scripts/mail-decision.mjs`):** Automatically retries once on `gemini-decision-1` within remaining timeout headroom (`>= 500ms`) when `gemini-decision-2` returns HTTP `404` or `429`, reporting `fallbackFrom` in triage results.

## 1.3.1

- **Optional `apiKeyEnvFile` fallback in shared `decision.json` (`scripts/mail-lib.mjs`):** `loadSharedDecisionConfig()` now supports an optional user-global `"apiKeyEnvFile"` path (absolute or `~/...`, rejecting relative paths, safe no-eval `.env`/`export KEY=...` parser) when `env[apiKeyEnv]` is unset in non-login daemon or watcher environments; explicit process environment variables always take precedence and literal `apiKey` fields remain ignored.

## 1.3.0

- **Opt-in `gemini-decision-2` watcher triage (`scripts/mail-decision.mjs`, `scripts/mail-watcher.mjs`):**
  - Added `--decision-triage` / `--no-decision-triage`, `AGY_AGENT_MAIL_DECISION_TRIAGE=on|off`, and shared non-secret config loader `loadSharedDecisionConfig()` (`<GEMINI_HOME>/config/decision.json` with `<OMP_AGENT_DIR>/decision.json` fallback; literal `apiKey` fields are ignored and keys are read strictly from `env[apiKeyEnv]`).
  - Runs strictly **after** deterministic `allowFrom` / `requireTag` execution gates in a single batched `v1beta/decisions` request (`inj_<id>` `noul`, `route_<id>` `choice` via `criteria`, `urg_<id>` `score`).
  - Refuses `herdr`/`dispatch` execution on detected prompt injections (`>= 0.65`, emitting `agent_mail_injection_blocked` and optional webhook alert), safely downgrades high-confidence non-`ack_required` `notify_only`/`ignore` messages without dropping contract ACKs, and fails open to deterministic watcher behavior on API errors, timeouts, or missing keys.

## 1.2.1

- **OMP subagent isolation (`extensions/omp-agent-mail.mjs`):** Guarded all five OMP extension handlers (`session_start`, `before_agent_start`, `session_stop`, `mcp_notification`, `session_switch`) to exit immediately when `ctx?.agent?.kind === "sub"` (or `"subagent"` / `ctx?.isSubagent === true`), preventing spawned OMP subagents (`scout`, `reviewer`, `task`) from triggering redundant `fetch_inbox` polls, clobbering the parent UI status bar, or hitting `session_stop` ACK blocks.

## 1.2.0

- **Native `oh-my-pi` (`omp`) / Pi support in the same repository:**
  - Added zero-dependency in-process extension `extensions/omp-agent-mail.mjs` (`session_start`, `before_agent_start`, `session_stop`, `mcp_notification`, `session_switch`) with OMP status bar (`mail: Xu/Yack`), UI notifications, signature-gated Turn-1/mid-session injections, and one-time `session_stop` ACK reminders.
  - Added `package.json` (`"omp"` / `"pi"` manifests) and `.omp-plugin/marketplace.json` for `omp plugin marketplace add` / `install` while keeping `agy plugin validate --strict` clean.
  - Added `<OMP_AGENT_DIR>/agent-mail.json` (`~/.omp/agent/agent-mail.json`, honoring `PI_CODING_AGENT_DIR` / `PI_CONFIG_DIR`) as a fallback global config when `<GEMINI_HOME>/config/agent-mail.json` is absent, so dual-harness users share one config while OMP-only users need no `.gemini` folder.
  - Added `--harness omp` (`--omp-bin`, `--omp-only-mcp`, `--omp-max-time`, `--omp-auto-approve`) to `scripts/mail-watcher.mjs --mode dispatch`.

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
