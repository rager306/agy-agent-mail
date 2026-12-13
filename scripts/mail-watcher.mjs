#!/usr/bin/env node
/**
 * Cross-platform zero-LLM silent mail watcher for `agy-agent-mail`.
 *
 * Designed for Linux `systemd` user timers and Windows Task Scheduler:
 * - Exits `0` with zero stdout (0 LLM tokens) when no new actionable messages exist.
 * - Deduplicates seen message IDs in `PLUGIN_DATA` / `os.tmpdir()` and ignores
 *   self-authored messages to prevent notification or dispatch loops.
 * - Uses an atomic PID lockfile separate from completion/dispatch state.
 * - `--mode notify` (default): prints compact JSON and optionally posts to a
 *   user-configured webhook URL from an environment variable.
 * - `--mode dispatch` (strictly opt-in): invokes a bounded one-shot `agy` run
 *   via argv (`shell: false`, zero subject interpolation) with cooldown and
 *   hourly rate caps.
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  attachStdoutEpipeHandler,
  classifyInbox,
  DEFAULT_WATCHER_TIMEOUT_MS,
  fetchInbox,
  loadAgentMailConfig,
  normalizeWorkspacePath,
  parseHttpUrl,
  readJsonFileStatus,
  resolveDataDirs,
  sanitizeSingleLine,
  writeFileAtomic,
} from "./mail-lib.mjs";

export const DEFAULT_DISPATCH_COOLDOWN_MS = 300_000;
export const DEFAULT_DISPATCH_MAX_PER_HOUR = 6;
export const DEFAULT_DISPATCH_TIMEOUT_MS = 180_000;
export const MAX_DISPATCH_IDS = 10;
export const MAX_SEEN_IDS = 500;
export const LOCK_STALE_MS = 10 * 60 * 1_000;

const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/i;
const WIN_CMD_SHIM_RE = /\.(?:cmd|bat)$/i;

function parsePositiveInt(raw, fallback, min, max) {
  const n = Number.parseInt(String(raw ?? "").trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Parse CLI arguments for `mail-watcher.mjs` (supports both `--flag value` and `--flag=value`).
 * @param {string[]} argv
 */
export function parseWatcherArgs(argv = process.argv.slice(2)) {
  const opts = {
    cwd: "",
    configPath: "",
    mode: "notify",
    webhookEnv: "",
    agyBin: "agy",
    dispatchAll: false,
    cooldownMs: DEFAULT_DISPATCH_COOLDOWN_MS,
    maxPerHour: DEFAULT_DISPATCH_MAX_PER_HOUR,
    dispatchTimeoutMs: DEFAULT_DISPATCH_TIMEOUT_MS,
    limit: 20,
    dryRun: false,
    help: false,
  };

  const tokens = [];
  for (const raw of argv) {
    if (typeof raw === "string" && raw.startsWith("--") && raw.includes("=")) {
      const idx = raw.indexOf("=");
      tokens.push(raw.slice(0, idx), raw.slice(idx + 1));
    } else {
      tokens.push(raw);
    }
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const arg = tokens[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--dispatch-all") {
      opts.dispatchAll = true;
    } else if (arg === "--cwd" && tokens[i + 1]) {
      opts.cwd = tokens[++i];
    } else if (arg === "--config" && tokens[i + 1]) {
      opts.configPath = tokens[++i];
    } else if (arg === "--mode" && tokens[i + 1]) {
      const m = String(tokens[++i]).trim().toLowerCase();
      opts.mode = m === "dispatch" ? "dispatch" : "notify";
    } else if (arg === "--webhook-env" && tokens[i + 1]) {
      opts.webhookEnv = tokens[++i];
    } else if (arg === "--agy-bin" && tokens[i + 1]) {
      opts.agyBin = tokens[++i];
    } else if (arg === "--cooldown-ms" && tokens[i + 1]) {
      opts.cooldownMs = parsePositiveInt(tokens[++i], DEFAULT_DISPATCH_COOLDOWN_MS, 0, 86_400_000);
    } else if (arg === "--max-per-hour" && tokens[i + 1]) {
      opts.maxPerHour = parsePositiveInt(tokens[++i], DEFAULT_DISPATCH_MAX_PER_HOUR, 1, 60);
    } else if (arg === "--dispatch-timeout-ms" && tokens[i + 1]) {
      opts.dispatchTimeoutMs = parsePositiveInt(tokens[++i], DEFAULT_DISPATCH_TIMEOUT_MS, 5_000, 900_000);
    } else if (arg === "--limit" && tokens[i + 1]) {
      opts.limit = parsePositiveInt(tokens[++i], 20, 1, 50);
    }
  }
  return opts;
}

function watcherKey(config, cwd) {
  const material = `${config.serverUrl}|${config.hubProject}|${config.agent}|${normalizeWorkspacePath(cwd)}`;
  return crypto.createHash("sha256").update(material).digest("hex").slice(0, 16);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * Acquire an exclusive atomic PID lockfile with token ownership and stale-lock recovery.
 * @param {string} lockPath
 * @param {number} [nowMs]
 * @param {number} [staleMs]
 * @returns {{ acquired: boolean, token: string }}
 */
export function acquireLock(lockPath, nowMs = Date.now(), staleMs = LOCK_STALE_MS) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomBytes(8).toString("hex");
  const payload = `${JSON.stringify({ pid: process.pid, token, startedAt: nowMs })}\n`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, payload, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return { acquired: true, token };
    } catch (err) {
      if (err?.code !== "EEXIST") return { acquired: false, token: "" };
      const existing = readJsonFileStatus(lockPath);
      let stale = false;
      if (existing.status === "ok" && existing.value && typeof existing.value === "object") {
        const ownerPid = Number(existing.value.pid);
        const startedAt = Number(existing.value.startedAt || 0);
        if (!isPidAlive(ownerPid) || (startedAt > 0 && nowMs - startedAt > staleMs)) {
          stale = true;
        }
      } else {
        try {
          const st = fs.statSync(lockPath);
          if (nowMs - st.mtimeMs > staleMs) stale = true;
        } catch {
          stale = true;
        }
      }
      if (!stale) return { acquired: false, token: "" };
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {
        return { acquired: false, token: "" };
      }
    }
  }
  return { acquired: false, token: "" };
}

/**
 * Release the lockfile ONLY if the current PID and lock token still match.
 * @param {string} lockPath
 * @param {string} [token]
 */
export function releaseLock(lockPath, token = "") {
  try {
    if (token) {
      const existing = readJsonFileStatus(lockPath);
      if (existing.status === "ok" && existing.value && typeof existing.value === "object") {
        if (Number(existing.value.pid) !== process.pid || existing.value.token !== token) {
          return;
        }
      }
    }
    fs.rmSync(lockPath, { force: true });
  } catch {
    // ignore
  }
}

function normalizeSeenIds(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const key = String(item ?? "").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out.slice(-MAX_SEEN_IDS);
}

function summarizeMessage(m) {
  return {
    id: m.id,
    from: sanitizeSingleLine(m.from || "unknown", 48),
    subject: sanitizeSingleLine(m.subject || "(no subject)", 120),
    importance: sanitizeSingleLine(m.importance || "normal", 16).toLowerCase(),
    ack_required: m.ack_required === true,
    topic: m.topic ? sanitizeSingleLine(m.topic, 48) : null,
    created_ts: typeof m.created_ts === "string" ? m.created_ts : null,
  };
}

/**
 * Build safe non-interpolated argv for `--mode dispatch`.
 * References ONLY numeric message IDs + hubProject + agent — never untrusted subjects or bodies.
 * @param {{ hubProject: string, agent: string }} config
 * @param {Array<Record<string, any>>} messages
 * @returns {string[]}
 */
export function buildDispatchArgv(config, messages) {
  const ids = messages
    .map((m) => String(m?.id ?? "").trim())
    .filter((id) => /^\d+$/.test(id))
    .slice(0, MAX_DISPATCH_IDS);
  const idList = ids.length > 0 ? ids.map((id) => `#${id}`).join(", ") : "unread messages";
  const extra = messages.length > MAX_DISPATCH_IDS ? ` (+${messages.length - MAX_DISPATCH_IDS} more)` : "";
  const prompt = `Check agent-mail inbox (project_key: ${JSON.stringify(config.hubProject)}, agent_name: ${JSON.stringify(config.agent)}) for ${idList}${extra}, acknowledge ack_required messages, and handle according to repository boundaries.`;
  return ["--prompt", prompt];
}

function resolveWebhookUrl(opts, env) {
  const envName = String(opts.webhookEnv || "").trim();
  if (envName && ENV_NAME_RE.test(envName)) {
    return parseHttpUrl(String(env[envName] || ""));
  }
  return parseHttpUrl(String(env.AGY_AGENT_MAIL_WEBHOOK_URL || ""));
}

async function postWebhookSafe(webhookUrl, payload, fetchImpl) {
  if (!webhookUrl || typeof fetchImpl !== "function") return { sent: false };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  timer.unref?.();
  try {
    const res = await fetchImpl(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return { sent: res.ok, status: res.status };
  } catch (err) {
    return { sent: false, error: String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Execute one silent watcher cycle.
 * @param {ReturnType<typeof parseWatcherArgs>} opts
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ homeDir?: string, fetchImpl?: typeof fetch, spawnImpl?: typeof spawnSync, nowMs?: () => number, platform?: string }} [deps]
 */
export async function runWatcherOnce(opts, env = process.env, deps = {}) {
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  const config = loadAgentMailConfig({
    cwd,
    configPath: opts.configPath || undefined,
    env,
    homeDir: deps.homeDir,
    defaultTimeoutMs: DEFAULT_WATCHER_TIMEOUT_MS,
    platform: deps.platform,
  });

  if (!config.configured) {
    return { silent: true, status: "unconfigured", exitCode: 0 };
  }

  const now = typeof deps.nowMs === "function" ? deps.nowMs() : Date.now();
  const platform = deps.platform ?? process.platform;
  const { watcherDir } = resolveDataDirs(env, { homeDir: deps.homeDir });
  const key = watcherKey(config, cwd);
  const lockPath = path.join(watcherDir, `watcher-${key}.lock`);
  const statePath = path.join(watcherDir, `watcher-${key}.json`);
  const staleMs = Math.max(LOCK_STALE_MS, (opts.dispatchTimeoutMs || DEFAULT_DISPATCH_TIMEOUT_MS) + 60_000);

  const lock = acquireLock(lockPath, now, staleMs);
  if (!lock.acquired) {
    return { silent: true, status: "locked", exitCode: 0 };
  }

  try {
    const stateStatus = readJsonFileStatus(statePath);
    if (stateStatus.status === "error") {
      // Fail open without clobbering corrupt/locked state
      return { silent: true, status: "state_read_error", exitCode: 0 };
    }
    const prev =
      stateStatus.status === "ok" && stateStatus.value && typeof stateStatus.value === "object"
        ? stateStatus.value
        : {};
    const seenList = normalizeSeenIds(prev.seenIds);
    const seenSet = new Set(seenList);
    const prevDispatches = Array.isArray(prev.dispatchHistory)
      ? prev.dispatchHistory.filter((ts) => typeof ts === "number" && Number.isFinite(ts) && now - ts < 3_600_000)
      : [];

    const inboxRes = await fetchInbox(config, {
      limit: opts.limit,
      includeBodies: false,
      fetchImpl: deps.fetchImpl,
    });
    if (!inboxRes.ok) {
      return { silent: true, status: "fetch_failed", error: inboxRes.error, exitCode: 0 };
    }

    const classified = classifyInbox(inboxRes.messages);
    const candidates =
      opts.mode === "dispatch" && !opts.dispatchAll ? classified.highOrUnacked : classified.sessionActionable;

    const fresh = candidates.filter((m) => {
      const id = String(m?.id ?? "").trim();
      if (!id || seenSet.has(id)) return false;
      const from = String(m?.from || "").trim();
      if (from && from.toLowerCase() === config.agent.toLowerCase()) return false;
      return true;
    });

    if (fresh.length === 0) {
      return { silent: true, status: "empty", exitCode: 0 };
    }

    if (opts.mode === "notify") {
      const summaries = fresh.map(summarizeMessage);
      const nextSeen = normalizeSeenIds([...seenList, ...fresh.map((m) => String(m.id))]);
      const event = {
        event: "agent_mail_new",
        mode: "notify",
        dryRun: opts.dryRun,
        agent: config.agent,
        hubProject: config.hubProject,
        count: summaries.length,
        webUrl: config.webUrl || null,
        messages: summaries,
      };
      const webhookUrl = resolveWebhookUrl(opts, env);
      let webhookFailed = false;
      if (webhookUrl && !opts.dryRun) {
        event.webhook = await postWebhookSafe(webhookUrl, event, deps.fetchImpl ?? globalThis.fetch);
        if (!event.webhook.sent) webhookFailed = true;
      }
      if (!opts.dryRun && !webhookFailed) {
        writeFileAtomic(
          statePath,
          `${JSON.stringify({ ...prev, seenIds: nextSeen, dispatchHistory: prevDispatches, lastPollTs: now }, null, 2)}\n`,
        );
      }
      return {
        silent: false,
        status: webhookFailed ? "webhook_failed" : "notified",
        output: event,
        exitCode: webhookFailed ? 1 : 0,
      };
    }

    // Opt-in `--mode dispatch` with strict cooldown + hourly rate cap
    const batch = fresh.slice(0, MAX_DISPATCH_IDS);
    const summaries = batch.map(summarizeMessage);
    const nextSeen = normalizeSeenIds([...seenList, ...batch.map((m) => String(m.id))]);

    const lastDispatchTs = prevDispatches.length > 0 ? prevDispatches[prevDispatches.length - 1] : 0;
    if (opts.cooldownMs > 0 && lastDispatchTs > 0 && now - lastDispatchTs < opts.cooldownMs) {
      return {
        silent: false,
        status: "rate_limited",
        output: {
          event: "agent_mail_dispatch_skipped",
          reason: "cooldown",
          nextAllowedInMs: opts.cooldownMs - (now - lastDispatchTs),
          pendingIds: summaries.map((m) => m.id),
        },
        exitCode: 0,
      };
    }
    if (prevDispatches.length >= opts.maxPerHour) {
      return {
        silent: false,
        status: "rate_limited",
        output: {
          event: "agent_mail_dispatch_skipped",
          reason: "max_per_hour",
          dispatchesInLastHour: prevDispatches.length,
          pendingIds: summaries.map((m) => m.id),
        },
        exitCode: 0,
      };
    }

    if (platform === "win32" && WIN_CMD_SHIM_RE.test(opts.agyBin)) {
      return {
        silent: false,
        status: "dispatch_failed",
        output: {
          event: "agent_mail_dispatch_failed",
          reason: "unsupported_cmd_shim",
          bin: opts.agyBin,
          hint: "Pass an .exe binary path to --agy-bin on Windows (cmd/bat shims are blocked under shell: false).",
          messages: summaries,
        },
        exitCode: 1,
      };
    }

    const argv = buildDispatchArgv(config, fresh);
    if (opts.dryRun) {
      return {
        silent: false,
        status: "dry_run_dispatch",
        output: {
          event: "agent_mail_dispatch_dry_run",
          bin: opts.agyBin,
          cwd,
          argv,
          messages: summaries,
        },
        exitCode: 0,
      };
    }

    // Persist dispatched IDs & dispatch history BEFORE invoking child process so crashes cannot loop
    const nextHistory = [...prevDispatches, now];
    writeFileAtomic(
      statePath,
      `${JSON.stringify({ ...prev, seenIds: nextSeen, dispatchHistory: nextHistory, lastPollTs: now, lastDispatchTs: now }, null, 2)}\n`,
    );

    const spawnImpl = deps.spawnImpl ?? spawnSync;
    const run = spawnImpl(opts.agyBin, argv, {
      cwd,
      shell: false,
      encoding: "utf8",
      timeout: opts.dispatchTimeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const failed = Boolean(run.error || run.status !== 0);
    return {
      silent: false,
      status: failed ? "dispatch_failed" : "dispatched",
      output: {
        event: failed ? "agent_mail_dispatch_failed" : "agent_mail_dispatched",
        bin: opts.agyBin,
        cwd,
        exitStatus: run.status ?? null,
        signal: run.signal ?? null,
        error: run.error ? String(run.error.message || run.error) : null,
        messages: summaries,
      },
      exitCode: failed ? 1 : 0,
    };
  } finally {
    releaseLock(lockPath, lock.token);
  }
}

function printHelp() {
  process.stdout.write(
    [
      "Usage: node scripts/mail-watcher.mjs [options]",
      "",
      "Options:",
      "  --cwd <dir>                 Workspace directory for .agents/agent-mail.json",
      "  --config <file>             Explicit agent-mail.json config path",
      "  --mode <notify|dispatch>    notify (default, zero LLM) or opt-in dispatch",
      "  --webhook-env <ENV_VAR>     Env var holding optional HTTP(S) webhook URL",
      "  --agy-bin <bin>             Executable for --mode dispatch (default: agy)",
      "  --dispatch-all              In dispatch mode, include normal-importance unread",
      "  --cooldown-ms <ms>          Minimum ms between dispatches (default: 300000)",
      "  --max-per-hour <n>          Maximum dispatches per hour (default: 6)",
      "  --dispatch-timeout-ms <ms>  Subprocess timeout for dispatch (default: 180000)",
      "  --limit <n>                 Max messages to inspect per poll (default: 20)",
      "  --dry-run                   Preview notify/dispatch without mutating state",
      "  -h, --help                  Show this help",
      "",
    ].join("\n"),
  );
}

export async function runCli(argv = process.argv.slice(2)) {
  attachStdoutEpipeHandler();
  const opts = parseWatcherArgs(argv);
  if (opts.help) {
    printHelp();
    return 0;
  }
  const result = await runWatcherOnce(opts, process.env);
  if (!result.silent && result.output) {
    process.stdout.write(`${JSON.stringify(result.output)}\n`);
  }
  return result.exitCode;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}
