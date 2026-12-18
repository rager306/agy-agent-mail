#!/usr/bin/env node
/**
 * Cross-platform zero-LLM silent mail watcher for `agy-agent-mail`.
 *
 * Modes:
 * - `--mode notify` (default, 0 LLM tokens): prints compact JSON and optionally
 *   POSTs to a user-configured HTTP(S) webhook env var.
 * - `--mode herdr` (observable supervised mode): finds an idle Herdr pane/agent
 *   matching `--cwd` (or `--herdr-pane`), emits a best-effort toast notification,
 *   and stages the prompt without submitting (`--herdr-stage`, default) or submits
 *   via `herdr agent prompt` (`--herdr-submit`). Does NOT consume `seenIds` if no
 *   idle pane is available (unless `--herdr-fallback-notify` is explicitly set).
 * - `--mode dispatch` (opt-in headless mode): enforces sender/tag gates, cooldown,
 *   hourly rate cap, optional `--worktree` git worktree isolation, `shell: false`
 *   non-interpolated argv, and automatic `[FAILED]`/`[STALLED]` Agent Mail reply
 *   + webhook alerting on non-zero exit or timeout.
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateWatcherTriage, resolveWatcherDecisionEnabled } from "./mail-decision.mjs";
import {
  attachStdoutEpipeHandler,
  classifyInbox,
  DEFAULT_WATCHER_TIMEOUT_MS,
  fetchInbox,
  loadAgentMailConfig,
  normalizeWorkspacePath,
  parseHttpUrl,
  readJsonFileStatus,
  redactSecretsSingleLine,
  replyMessage,
  resolveDataDirs,
  resolveGitWorktreeParent,
  sanitizeId,
  sanitizeSingleLine,
  sendMessage,
  writeFileAtomic,
} from "./mail-lib.mjs";

export const DEFAULT_DISPATCH_COOLDOWN_MS = 300_000;
export const DEFAULT_DISPATCH_MAX_PER_HOUR = 6;
export const DEFAULT_DISPATCH_TIMEOUT_MS = 180_000;
export const MAX_DISPATCH_TIMEOUT_MS = 2_700_000; // 45 minutes
export const MAX_DISPATCH_IDS = 10;
export const MAX_SEEN_IDS = 500;
export const LOCK_STALE_MS = 10 * 60 * 1_000;

const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/i;
const WIN_CMD_SHIM_RE = /\.(?:cmd|bat)$/i;
const VALID_AGY_MODES = new Set(["accept-edits", "auto", "plan"]);
const VALID_HARNESSES = new Set(["agy", "omp"]);
const PRINT_TIMEOUT_RE = /^(?:0|(?:\d+(?:ms|s|m|h))+)$/;
const OMP_MAX_TIME_RE = /^(?:[1-9]\d*(?:\.\d+)?|\d*\.\d*[1-9]\d*)(?:[smh])?$/;
const OMP_ONLY_MCP_RE = /^[a-zA-Z0-9._,-]+$/;
const HERDR_IDLE_STATUSES = new Set(["idle", "done"]);
const HERDR_BUSY_STATUSES = new Set(["working", "blocked"]);

function execSyncSafe(spawnImpl, bin, args, cwd, timeout) {
  return spawnImpl(bin, args, {
    cwd,
    shell: false,
    encoding: "utf8",
    timeout,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function saveWatcherState(statePath, prev, patch) {
  writeFileAtomic(statePath, `${JSON.stringify({ ...prev, ...patch }, null, 2)}\n`);
}

function isRootDirectory(normPath) {
  return normPath === "/" || /^[a-z]:$/i.test(normPath);
}

function parsePositiveInt(raw, fallback, min, max) {
  const n = Number.parseInt(String(raw ?? "").trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function splitCsv(raw) {
  return String(raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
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
    harness: "agy",
    invalidHarness: "",
    webhookEnv: "",
    agyBin: "agy",
    agyMode: "",
    printTimeout: "",
    ompBin: "omp",
    ompOnlyMcp: "agent-mail",
    ompMaxTime: "",
    ompAutoApprove: false,
    herdrBin: "herdr",
    herdrPane: "",
    herdrSubmit: false,
    herdrFallbackNotify: false,
    worktree: false,
    allowFrom: [],
    requireTag: "",
    dispatchAll: false,
    cooldownMs: DEFAULT_DISPATCH_COOLDOWN_MS,
    maxPerHour: DEFAULT_DISPATCH_MAX_PER_HOUR,
    dispatchTimeoutMs: DEFAULT_DISPATCH_TIMEOUT_MS,
    limit: 20,
    decisionTriage: null,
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
    } else if (arg === "--worktree") {
      opts.worktree = true;
    } else if (arg === "--herdr-submit") {
      opts.herdrSubmit = true;
    } else if (arg === "--herdr-stage") {
      opts.herdrSubmit = false;
    } else if (arg === "--herdr-fallback-notify") {
      opts.herdrFallbackNotify = true;
    } else if (arg === "--omp-auto-approve") {
      opts.ompAutoApprove = true;
    } else if (arg === "--decision-triage") {
      opts.decisionTriage = true;
    } else if (arg === "--no-decision-triage") {
      opts.decisionTriage = false;
    } else if (arg === "--cwd" && tokens[i + 1]) {
      opts.cwd = tokens[++i];
    } else if (arg === "--config" && tokens[i + 1]) {
      opts.configPath = tokens[++i];
    } else if (arg === "--mode" && tokens[i + 1]) {
      const m = String(tokens[++i]).trim().toLowerCase();
      opts.mode = m === "dispatch" ? "dispatch" : m === "herdr" ? "herdr" : "notify";
    } else if (arg === "--harness" && tokens[i + 1]) {
      const h = String(tokens[++i]).trim().toLowerCase();
      if (VALID_HARNESSES.has(h)) {
        opts.harness = h;
        opts.invalidHarness = "";
      } else {
        opts.invalidHarness = h;
      }
    } else if (arg === "--webhook-env" && tokens[i + 1]) {
      opts.webhookEnv = tokens[++i];
    } else if (arg === "--agy-bin" && tokens[i + 1]) {
      opts.agyBin = tokens[++i];
    } else if (arg === "--agy-mode" && tokens[i + 1]) {
      const m = String(tokens[++i]).trim().toLowerCase();
      if (VALID_AGY_MODES.has(m)) opts.agyMode = m;
    } else if (arg === "--print-timeout" && tokens[i + 1]) {
      const val = String(tokens[++i]).trim();
      if (PRINT_TIMEOUT_RE.test(val)) opts.printTimeout = val;
    } else if (arg === "--omp-bin" && tokens[i + 1]) {
      opts.ompBin = tokens[++i];
    } else if (arg === "--omp-only-mcp" && tokens[i + 1]) {
      const val = String(tokens[++i]).trim();
      if (val.toLowerCase() === "none") {
        opts.ompOnlyMcp = "";
      } else if (OMP_ONLY_MCP_RE.test(val)) {
        opts.ompOnlyMcp = val;
      }
    } else if (arg === "--omp-max-time" && tokens[i + 1]) {
      const val = String(tokens[++i]).trim();
      if (OMP_MAX_TIME_RE.test(val)) opts.ompMaxTime = val;
    } else if (arg === "--herdr-bin" && tokens[i + 1]) {
      opts.herdrBin = tokens[++i];
    } else if (arg === "--herdr-pane" && tokens[i + 1]) {
      opts.herdrPane = tokens[++i].trim();
    } else if (arg === "--allow-from" && tokens[i + 1]) {
      opts.allowFrom.push(...splitCsv(tokens[++i]));
    } else if (arg === "--require-tag" && tokens[i + 1]) {
      opts.requireTag = String(tokens[++i]).trim();
    } else if (arg === "--cooldown-ms" && tokens[i + 1]) {
      opts.cooldownMs = parsePositiveInt(tokens[++i], DEFAULT_DISPATCH_COOLDOWN_MS, 0, 86_400_000);
    } else if (arg === "--max-per-hour" && tokens[i + 1]) {
      opts.maxPerHour = parsePositiveInt(tokens[++i], DEFAULT_DISPATCH_MAX_PER_HOUR, 1, 60);
    } else if (arg === "--dispatch-timeout-ms" && tokens[i + 1]) {
      opts.dispatchTimeoutMs = parsePositiveInt(
        tokens[++i],
        DEFAULT_DISPATCH_TIMEOUT_MS,
        5_000,
        MAX_DISPATCH_TIMEOUT_MS,
      );
    } else if (arg === "--limit" && tokens[i + 1]) {
      opts.limit = parsePositiveInt(tokens[++i], 20, 1, 50);
    }
  }
  return opts;
}

function watcherKey(config, cwd, platform = process.platform) {
  const material = `${config.serverUrl}|${config.hubProject}|${config.agent}|${normalizeWorkspacePath(cwd, platform)}`;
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
    thread_id: m.thread_id ?? null,
    created_ts: typeof m.created_ts === "string" ? m.created_ts : null,
  };
}

/**
 * Filter messages by optional `allowedFrom` sender allowlist and `requireTag` subject/first-line tag.
 * @param {Array<Record<string, any>>} messages
 * @param {{ allowedFrom?: string[], requireTag?: string }} gate
 */
export function applyExecutionGate(messages, gate = {}) {
  const allowedSet = new Set(
    (Array.isArray(gate.allowedFrom) ? gate.allowedFrom : [])
      .map((s) =>
        String(s || "")
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean),
  );
  const reqTag = String(gate.requireTag || "")
    .trim()
    .toLowerCase();

  return messages.filter((m) => {
    if (allowedSet.size > 0) {
      const from = String(m?.from || "")
        .trim()
        .toLowerCase();
      if (!allowedSet.has(from)) return false;
    }
    if (reqTag) {
      const subject = String(m?.subject || "").toLowerCase();
      const firstBodyLine = String(m?.body_md || "")
        .split(/\r?\n/, 1)[0]
        .toLowerCase();
      if (!subject.includes(reqTag) && !firstBodyLine.includes(reqTag)) return false;
    }
    return true;
  });
}

/**
 * Build safe non-interpolated prompt referencing ONLY numeric message IDs + hubProject + agent.
 * Never embeds untrusted message subjects or bodies.
 * @param {{ hubProject: string, agent: string }} config
 * @param {Array<Record<string, any>>} messages
 * @returns {string}
 */
export function buildDispatchPrompt(config, messages) {
  const ids = messages
    .map((m) => String(m?.id ?? "").trim())
    .filter((id) => /^\d+$/.test(id))
    .slice(0, MAX_DISPATCH_IDS);
  const idList = ids.length > 0 ? ids.map((id) => `#${id}`).join(", ") : "unread messages";
  const extra = messages.length > MAX_DISPATCH_IDS ? ` (+${messages.length - MAX_DISPATCH_IDS} more)` : "";
  return `Check agent-mail inbox (project_key: ${JSON.stringify(config.hubProject)}, agent_name: ${JSON.stringify(config.agent)}) for ${idList}${extra}, acknowledge ack_required messages, and handle according to repository boundaries.`;
}

/**
 * Build safe non-interpolated argv for `--mode dispatch` across `agy` and `omp` harnesses.
 * @param {{ hubProject: string, agent: string }} config
 * @param {Array<Record<string, any>>} messages
 * @param {{ harness?: string, agyMode?: string, printTimeout?: string, ompOnlyMcp?: string, ompMaxTime?: string, ompAutoApprove?: boolean }} [opts]
 * @returns {string[]}
 */
export function buildDispatchArgv(config, messages, opts = {}) {
  const prompt = buildDispatchPrompt(config, messages);
  if (opts.harness === "omp") {
    const argv = ["-p"];
    const onlyMcp = String(opts.ompOnlyMcp ?? "agent-mail").trim();
    if (onlyMcp && onlyMcp.toLowerCase() !== "none" && OMP_ONLY_MCP_RE.test(onlyMcp)) {
      argv.push("--only-mcp", onlyMcp);
    }
    const maxTime = String(opts.ompMaxTime || opts.printTimeout || "").trim();
    if (maxTime && OMP_MAX_TIME_RE.test(maxTime)) {
      argv.push("--max-time", maxTime);
    }
    if (opts.ompAutoApprove === true) {
      argv.push("--auto-approve");
    }
    argv.push(prompt);
    return argv;
  }

  const argv = [];
  if (opts.agyMode && VALID_AGY_MODES.has(opts.agyMode)) {
    argv.push("--mode", opts.agyMode);
  }
  if (opts.printTimeout && PRINT_TIMEOUT_RE.test(opts.printTimeout)) {
    argv.push("--print-timeout", opts.printTimeout);
  }
  argv.push("--prompt", prompt);
  return argv;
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

function parseJsonSafe(raw) {
  try {
    return JSON.parse(String(raw || "").trim());
  } catch {
    return null;
  }
}

/**
 * Inspect live Herdr agents/panes via `herdr agent list` / `herdr pane list` (`shell: false`)
 * and pick the best matching idle pane for `cwd` or explicit `paneId`.
 * @param {{ herdrBin: string, herdrPane?: string, cwd: string, platform: string, spawnImpl: typeof spawnSync }} params
 */
export function findHerdrTargetPane({ herdrBin, herdrPane, cwd, platform, spawnImpl }) {
  const agentRun = execSyncSafe(spawnImpl, herdrBin, ["agent", "list"], cwd, 5_000);
  const paneRun = execSyncSafe(spawnImpl, herdrBin, ["pane", "list"], cwd, 5_000);

  const agentOk = !agentRun?.error && agentRun?.status === 0;
  const paneOk = !paneRun?.error && paneRun?.status === 0;
  if (!agentOk && !paneOk) {
    return { ok: false, reason: "herdr_unavailable" };
  }

  const parsedAgents = agentOk ? parseJsonSafe(agentRun.stdout) : null;
  const parsedPanes = paneOk ? parseJsonSafe(paneRun.stdout) : null;
  const rawAgents = Array.isArray(parsedAgents?.result?.agents)
    ? parsedAgents.result.agents
    : Array.isArray(parsedAgents?.agents)
      ? parsedAgents.agents
      : [];
  const rawPanes = Array.isArray(parsedPanes?.result?.panes)
    ? parsedPanes.result.panes
    : Array.isArray(parsedPanes?.panes)
      ? parsedPanes.panes
      : [];

  // Deduplicate by pane_id, preferring richer entries from `agent list`
  const byPaneId = new Map();
  for (const item of [...rawPanes, ...rawAgents]) {
    if (!item || typeof item !== "object") continue;
    const pid = String(item.pane_id || item.paneId || item.id || "").trim();
    if (!pid) continue;
    const prev = byPaneId.get(pid) || {};
    byPaneId.set(pid, { ...prev, ...item, pane_id: pid });
  }
  const allPanes = [...byPaneId.values()];
  if (allPanes.length === 0) {
    return { ok: false, reason: "no_matching_pane" };
  }

  let matched = [];
  if (herdrPane) {
    matched = allPanes.filter((p) => p.pane_id === herdrPane);
  } else {
    const targetNorm = normalizeWorkspacePath(cwd, platform);
    const targetParent = normalizeWorkspacePath(resolveGitWorktreeParent(cwd), platform);
    const targets = [targetNorm, targetParent].filter(Boolean);

    const exact = [];
    const nested = [];
    for (const p of allPanes) {
      const paneDirs = [p.foreground_cwd, p.cwd]
        .map((d) => normalizeWorkspacePath(String(d || ""), platform))
        .filter(Boolean);
      if (paneDirs.some((d) => targets.includes(d))) {
        exact.push(p);
      } else if (
        paneDirs.some(
          (d) =>
            !isRootDirectory(d) &&
            targets.some((t) => !isRootDirectory(t) && (d.startsWith(`${t}/`) || t.startsWith(`${d}/`))),
        )
      ) {
        nested.push(p);
      }
    }
    matched = exact.length > 0 ? exact : nested;
  }

  if (matched.length === 0) {
    return { ok: false, reason: "no_matching_pane" };
  }

  const idle = matched.filter((p) => {
    const status = String(p.agent_status || "").toLowerCase();
    return HERDR_IDLE_STATUSES.has(status);
  });

  if (idle.length > 0) {
    idle.sort((a, b) => Number(Boolean(b.focused)) - Number(Boolean(a.focused)));
    return { ok: true, pane: idle[0] };
  }

  const busy = matched.some((p) => HERDR_BUSY_STATUSES.has(String(p.agent_status || "").toLowerCase()));
  return {
    ok: false,
    reason: busy ? "pane_busy" : "no_idle_agent_pane",
    matchedPaneIds: matched.map((p) => p.pane_id),
  };
}

function sendHerdrToastSafe({ herdrBin, cwd, title, body, spawnImpl }) {
  try {
    const res = execSyncSafe(spawnImpl, herdrBin, ["notification", "show", title, "--body", body], cwd, 3_000);
    return { sent: !res?.error && res?.status === 0 };
  } catch {
    return { sent: false };
  }
}

function createIsolatedWorktree({ cwd, watcherDir, key, primaryMsgId, spawnImpl }) {
  const git = (args, runCwd = cwd) => execSyncSafe(spawnImpl, "git", args, runCwd, 15_000);

  const top = git(["-C", cwd, "rev-parse", "--show-toplevel"]);
  if (top?.error || top?.status !== 0 || !String(top.stdout || "").trim()) {
    return {
      ok: false,
      reason: "not_a_git_repo",
      error: redactSecretsSingleLine(top?.stderr || top?.error?.message || "", 200),
    };
  }
  const repoRoot = String(top.stdout).trim();

  const headRes = git(["-C", repoRoot, "rev-parse", "HEAD"]);
  if (headRes?.error || headRes?.status !== 0 || !String(headRes.stdout || "").trim()) {
    return { ok: false, reason: "git_head_unavailable", error: redactSecretsSingleLine(headRes?.stderr || "", 200) };
  }
  const baseHead = String(headRes.stdout).trim();

  const safeMsg = sanitizeId(String(primaryMsgId ?? "msg")) || "msg";
  const nonce = crypto.randomBytes(3).toString("hex");
  const worktreesDir = path.join(watcherDir, "worktrees");
  fs.mkdirSync(worktreesDir, { recursive: true });
  const wtPath = path.join(worktreesDir, `${key}-${safeMsg}-${nonce}`);

  const addRes = git(["-C", repoRoot, "worktree", "add", "--detach", wtPath, "HEAD"]);
  if (addRes?.error || addRes?.status !== 0) {
    return {
      ok: false,
      reason: "git_worktree_add_failed",
      error: redactSecretsSingleLine(addRes?.stderr || addRes?.error?.message || "", 200),
    };
  }
  return { ok: true, repoRoot, baseHead, wtPath };
}

function cleanupWorktreeIfClean({ repoRoot, baseHead, wtPath, spawnImpl }) {
  const git = (args) => execSyncSafe(spawnImpl, "git", args, repoRoot, 15_000);

  const statusRes = git(["-C", wtPath, "status", "--porcelain"]);
  const headRes = git(["-C", wtPath, "rev-parse", "HEAD"]);
  const isClean =
    !statusRes?.error &&
    statusRes?.status === 0 &&
    String(statusRes.stdout || "").trim() === "" &&
    !headRes?.error &&
    headRes?.status === 0 &&
    String(headRes.stdout || "").trim() === baseHead;

  if (!isClean) return { cleaned: false, preservedReason: "dirty_or_committed" };
  const rmRes = git(["-C", repoRoot, "worktree", "remove", wtPath]);
  return {
    cleaned: !rmRes?.error && rmRes?.status === 0,
    preservedReason: rmRes?.status === 0 ? null : "remove_failed",
  };
}

async function reportDispatchFailure({ config, primaryMsg, run, worktreePath, fetchImpl }) {
  const isStalled = run?.error?.code === "ETIMEDOUT" || run?.signal === "SIGTERM" || run?.signal === "SIGKILL";
  const tag = isStalled ? "[STALLED]" : "[FAILED]";
  const stderrTail = redactSecretsSingleLine(run?.stderr || run?.error?.message || "", 400, { tail: true });
  const lines = [
    `## ${tag} Automated Dispatch for #${sanitizeSingleLine(primaryMsg?.id ?? "?", 24)}`,
    "",
    `- **Exit status:** ${run?.status ?? "null"}`,
    `- **Signal:** ${run?.signal ?? "none"}`,
  ];
  if (run?.error?.code) {
    lines.push(`- **Error code:** ${sanitizeSingleLine(run.error.code, 40)}`);
  }
  if (worktreePath) {
    lines.push(`- **Preserved worktree:** \`${sanitizeSingleLine(worktreePath, 240)}\``);
  }
  if (stderrTail) {
    lines.push(`- **Stderr tail (redacted):** ${stderrTail}`);
  }
  const bodyMd = lines.join("\n");

  const replyRes = await replyMessage(
    config,
    {
      messageId: Number(primaryMsg?.id),
      bodyMd,
      importance: "high",
      ackRequired: false,
    },
    { fetchImpl, timeoutMs: 5_000 },
  );
  if (replyRes.ok) {
    return { delivered: true, method: "reply_message", tag };
  }

  const from = String(primaryMsg?.from || "").trim();
  if (from) {
    const sendRes = await sendMessage(
      config,
      {
        to: [from],
        subject: `${tag} Dispatch failed for #${sanitizeSingleLine(primaryMsg?.id ?? "?", 24)}`,
        bodyMd,
        threadId: primaryMsg?.thread_id ? String(primaryMsg.thread_id) : String(primaryMsg?.id ?? ""),
        importance: "high",
        ackRequired: false,
      },
      { fetchImpl, timeoutMs: 5_000 },
    );
    if (sendRes.ok) {
      return { delivered: true, method: "send_message", tag };
    }
    return { delivered: false, method: "send_message", tag, error: sendRes.error };
  }
  return { delivered: false, method: "reply_message", tag, error: replyRes.error };
}

function checkRateLimit({ prevDispatches, cooldownMs, maxPerHour, now, summaries }) {
  const lastDispatchTs = prevDispatches.length > 0 ? prevDispatches[prevDispatches.length - 1] : 0;
  if (cooldownMs > 0 && lastDispatchTs > 0 && now - lastDispatchTs < cooldownMs) {
    return {
      limited: true,
      result: {
        silent: false,
        status: "rate_limited",
        output: {
          event: "agent_mail_dispatch_skipped",
          reason: "cooldown",
          nextAllowedInMs: cooldownMs - (now - lastDispatchTs),
          pendingIds: summaries.map((m) => m.id),
        },
        exitCode: 0,
      },
    };
  }
  if (prevDispatches.length >= maxPerHour) {
    return {
      limited: true,
      result: {
        silent: false,
        status: "rate_limited",
        output: {
          event: "agent_mail_dispatch_skipped",
          reason: "max_per_hour",
          dispatchesInLastHour: prevDispatches.length,
          pendingIds: summaries.map((m) => m.id),
        },
        exitCode: 0,
      },
    };
  }
  return { limited: false };
}

async function emitNotifyResult({ config, fresh, prev, seenList, prevDispatches, statePath, opts, env, deps, now }) {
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
    saveWatcherState(statePath, prev, { seenIds: nextSeen, dispatchHistory: prevDispatches, lastPollTs: now });
  }
  return {
    silent: false,
    status: webhookFailed ? "webhook_failed" : "notified",
    output: event,
    exitCode: webhookFailed ? 1 : 0,
  };
}

/**
 * Execute one silent watcher cycle.
 * @param {ReturnType<typeof parseWatcherArgs>} opts
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ homeDir?: string, fetchImpl?: typeof fetch, spawnImpl?: typeof spawnSync, nowMs?: () => number, platform?: string }} [deps]
 */
export async function runWatcherOnce(opts, env = process.env, deps = {}) {
  if (opts.invalidHarness) {
    return {
      silent: false,
      status: "invalid_args",
      output: {
        event: "agent_mail_invalid_args",
        reason: "unsupported_harness",
        harness: opts.invalidHarness,
        supported: [...VALID_HARNESSES],
      },
      exitCode: 2,
    };
  }
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  const platform = deps.platform ?? process.platform;
  const config = loadAgentMailConfig({
    cwd,
    configPath: opts.configPath || undefined,
    env,
    homeDir: deps.homeDir,
    defaultTimeoutMs: DEFAULT_WATCHER_TIMEOUT_MS,
    platform,
  });

  if (!config.configured) {
    return { silent: true, status: "unconfigured", exitCode: 0 };
  }

  const now = typeof deps.nowMs === "function" ? deps.nowMs() : Date.now();
  const { watcherDir } = resolveDataDirs(env, { homeDir: deps.homeDir });
  const key = watcherKey(config, cwd, platform);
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
    const useHighOnly = (opts.mode === "dispatch" || (opts.mode === "herdr" && opts.herdrSubmit)) && !opts.dispatchAll;
    const candidates = useHighOnly ? classified.highOrUnacked : classified.sessionActionable;

    let fresh = candidates.filter((m) => {
      const id = String(m?.id ?? "").trim();
      if (!id || seenSet.has(id)) return false;
      const from = String(m?.from || "").trim();
      if (from && from.toLowerCase() === config.agent.toLowerCase()) return false;
      return true;
    });

    const enforceExecGate = opts.mode === "dispatch" || (opts.mode === "herdr" && opts.herdrSubmit);
    if (enforceExecGate) {
      const allowedFrom = opts.allowFrom.length > 0 ? opts.allowFrom : config.dispatchAllowedFrom;
      const requireTag = opts.requireTag || config.dispatchRequireTag;
      fresh = applyExecutionGate(fresh, { allowedFrom, requireTag });
    }

    if (fresh.length === 0) {
      return { silent: true, status: "empty", exitCode: 0 };
    }

    // Opt-in `gemini-decision-2` semantic triage — strictly AFTER hard `allowFrom`/`requireTag` floor.
    let triageSummary = null;
    let activeSeenList = seenList;
    let blockedSummaries = [];
    let mixedNotifySummaries = [];
    if (resolveWatcherDecisionEnabled(opts, env, deps)) {
      const triageSlice = fresh.slice(0, MAX_DISPATCH_IDS);
      const triage = await evaluateWatcherTriage(triageSlice, opts, env, deps);
      if (triage.ok) {
        triageSummary = {
          status: triage.status,
          model: triage.model,
          latencyMs: triage.latencyMs,
          blockedIds: triage.blockedIds,
          routes: triage.routes,
          fallback: false,
        };
        const blocked = [];
        const ignored = [];
        const notifyOnly = [];
        const proceed = [];
        for (const m of triageSlice) {
          const r = triage.resultsById.get(String(m.id));
          if (r?.verdict === "blocked_injection") blocked.push(m);
          else if (r?.verdict === "ignore") ignored.push(m);
          else if (r?.verdict === "notify_only") notifyOnly.push(m);
          else proceed.push(m);
        }
        const triageBlockedIds = blocked.map((m) => String(m.id));
        const triageIgnoredIds = ignored.map((m) => String(m.id));
        blockedSummaries = blocked.map(summarizeMessage);

        // Always refuse execution on prompt-injection messages in herdr/dispatch modes.
        // Never backfill un-triaged `fresh.slice(MAX_DISPATCH_IDS)` into execution — leave tail
        // unconsumed in `seenIds` so the next poll cycle triages it safely.
        if (opts.mode !== "notify") {
          const webhookUrl = resolveWebhookUrl(opts, env);

          // Persist blocked/ignored IDs immediately (unless dry-run) so busy panes, herdr failures,
          // or rate limits never cause infinite re-billing of already-screened messages.
          if (triageBlockedIds.length > 0 || triageIgnoredIds.length > 0) {
            activeSeenList = normalizeSeenIds([...activeSeenList, ...triageBlockedIds, ...triageIgnoredIds]);
            if (!opts.dryRun) {
              saveWatcherState(statePath, prev, {
                seenIds: activeSeenList,
                dispatchHistory: prevDispatches,
                lastPollTs: now,
              });
            }
          }

          if (proceed.length === 0 && notifyOnly.length === 0) {
            if (blocked.length > 0) {
              const event = {
                event: "agent_mail_injection_blocked",
                mode: opts.mode,
                dryRun: opts.dryRun,
                agent: config.agent,
                hubProject: config.hubProject,
                blockedCount: blocked.length,
                messages: blockedSummaries,
                decisionTriage: triageSummary,
              };
              if (webhookUrl && !opts.dryRun) {
                event.webhook = await postWebhookSafe(webhookUrl, event, deps.fetchImpl ?? globalThis.fetch);
              }
              return { silent: false, status: "injection_blocked", output: event, exitCode: 0 };
            }
            return {
              silent: false,
              status: "triaged_ignored",
              output: {
                event: "agent_mail_triaged_ignored",
                mode: opts.mode,
                dryRun: opts.dryRun,
                agent: config.agent,
                hubProject: config.hubProject,
                messages: ignored.map(summarizeMessage),
                decisionTriage: triageSummary,
              },
              exitCode: 0,
            };
          }

          // Mixed batch with blocked injections: always emit dedicated injection webhook alert
          if (blocked.length > 0 && webhookUrl && !opts.dryRun) {
            await postWebhookSafe(
              webhookUrl,
              {
                event: "agent_mail_injection_blocked",
                mode: opts.mode,
                dryRun: false,
                agent: config.agent,
                hubProject: config.hubProject,
                blockedCount: blocked.length,
                messages: blockedSummaries,
                decisionTriage: triageSummary,
              },
              deps.fetchImpl ?? globalThis.fetch,
            );
          }

          if (proceed.length === 0 && notifyOnly.length > 0) {
            const notifyRes = await emitNotifyResult({
              config,
              fresh: notifyOnly,
              prev,
              seenList: activeSeenList,
              prevDispatches,
              statePath,
              opts,
              env,
              deps,
              now,
            });
            if (notifyRes.output) {
              notifyRes.output.decisionTriage = triageSummary;
              if (blockedSummaries.length > 0) notifyRes.output.blockedInjectionMessages = blockedSummaries;
            }
            return { ...notifyRes, status: notifyRes.status === "notified" ? "triaged_notify_only" : notifyRes.status };
          }

          // Mixed batch with both `proceed` and `notifyOnly`: deliver notify webhook + mark notifyOnly seen
          if (notifyOnly.length > 0) {
            mixedNotifySummaries = notifyOnly.map(summarizeMessage);
            let notifyWebhookOk = true;
            if (webhookUrl && !opts.dryRun) {
              const whRes = await postWebhookSafe(
                webhookUrl,
                {
                  event: "agent_mail_new",
                  mode: "notify",
                  dryRun: false,
                  agent: config.agent,
                  hubProject: config.hubProject,
                  count: mixedNotifySummaries.length,
                  webUrl: config.webUrl || null,
                  messages: mixedNotifySummaries,
                  decisionTriage: triageSummary,
                },
                deps.fetchImpl ?? globalThis.fetch,
              );
              notifyWebhookOk = whRes.sent;
            }
            if (notifyWebhookOk) {
              activeSeenList = normalizeSeenIds([...activeSeenList, ...notifyOnly.map((m) => String(m.id))]);
              if (!opts.dryRun) {
                saveWatcherState(statePath, prev, {
                  seenIds: activeSeenList,
                  dispatchHistory: prevDispatches,
                  lastPollTs: now,
                });
              }
            }
          }

          // Execute strictly on verified `proceed` messages only (never un-triaged tail)
          fresh = proceed;
        }
      } else {
        triageSummary = {
          status: triage.status,
          ...(triage.model ? { model: triage.model } : {}),
          ...(typeof triage.latencyMs === "number" ? { latencyMs: triage.latencyMs } : {}),
          fallback: true,
        };
      }
    }

    if (opts.mode === "notify") {
      const notifyRes = await emitNotifyResult({
        config,
        fresh,
        prev,
        seenList: activeSeenList,
        prevDispatches,
        statePath,
        opts,
        env,
        deps,
        now,
      });
      if (triageSummary && notifyRes.output) notifyRes.output.decisionTriage = triageSummary;
      return notifyRes;
    }

    const spawnImpl = deps.spawnImpl ?? spawnSync;
    const batch = fresh.slice(0, MAX_DISPATCH_IDS);
    const summaries = batch.map(summarizeMessage);
    const nextSeen = normalizeSeenIds([...activeSeenList, ...batch.map((m) => String(m.id))]);
    const triageExtras = {
      ...(triageSummary ? { decisionTriage: triageSummary } : {}),
      ...(blockedSummaries.length > 0 ? { blockedInjectionMessages: blockedSummaries } : {}),
      ...(mixedNotifySummaries.length > 0 ? { triagedNotifyOnly: mixedNotifySummaries } : {}),
    };

    // Observable supervised mode: `--mode herdr`
    if (opts.mode === "herdr") {
      if (opts.herdrSubmit) {
        const rl = checkRateLimit({
          prevDispatches,
          cooldownMs: opts.cooldownMs,
          maxPerHour: opts.maxPerHour,
          now,
          summaries,
        });
        if (rl.limited) return rl.result;
      }

      const target = findHerdrTargetPane({
        herdrBin: opts.herdrBin,
        herdrPane: opts.herdrPane,
        cwd,
        platform,
        spawnImpl,
      });

      if (!target.ok) {
        if (opts.herdrFallbackNotify) {
          const fallback = await emitNotifyResult({
            config,
            fresh: batch,
            prev,
            seenList: activeSeenList,
            prevDispatches,
            statePath,
            opts,
            env,
            deps,
            now,
          });
          if (fallback.output) {
            fallback.output.herdrFallbackReason = target.reason;
            Object.assign(fallback.output, triageExtras);
          }
          return fallback;
        }
        // Do NOT consume `batch` seenIds when no idle pane was available
        return {
          silent: false,
          status: "herdr_deferred",
          output: {
            event: "agent_mail_herdr_deferred",
            reason: target.reason,
            agent: config.agent,
            hubProject: config.hubProject,
            count: summaries.length,
            ...triageExtras,
            messages: summaries,
          },
          exitCode: 0,
        };
      }

      const paneId = target.pane.pane_id;
      const promptText = buildDispatchPrompt(config, batch);
      const herdrAction = opts.herdrSubmit ? "submit" : "stage";
      const herdrArgv = opts.herdrSubmit
        ? ["agent", "prompt", paneId, promptText]
        : ["pane", "send-text", paneId, promptText];

      if (opts.dryRun) {
        return {
          silent: false,
          status: "dry_run_herdr",
          output: {
            event: "agent_mail_herdr_dry_run",
            action: herdrAction,
            paneId,
            bin: opts.herdrBin,
            argv: herdrArgv,
            ...triageExtras,
            messages: summaries,
          },
          exitCode: 0,
        };
      }

      const toastBody = summaries.map((m) => `#${m.id} (${m.from})`).join(", ");
      const toast = sendHerdrToastSafe({
        herdrBin: opts.herdrBin,
        cwd,
        title: `Agent Mail (${config.agent})`,
        body: `${summaries.length} new: ${toastBody}`,
        spawnImpl,
      });

      const run = execSyncSafe(spawnImpl, opts.herdrBin, herdrArgv, cwd, 15_000);
      const failed = Boolean(run?.error || run?.status !== 0);
      if (failed) {
        // Do NOT mark seenIds if staging/submitting failed so the next tick can retry
        return {
          silent: false,
          status: "herdr_failed",
          output: {
            event: "agent_mail_herdr_failed",
            action: herdrAction,
            paneId,
            toastSent: toast.sent,
            exitStatus: run?.status ?? null,
            error: redactSecretsSingleLine(run?.stderr || run?.error?.message || "", 240, { tail: true }) || null,
            messages: summaries,
          },
          exitCode: 1,
        };
      }

      const nextHistory = opts.herdrSubmit ? [...prevDispatches, now] : prevDispatches;
      saveWatcherState(statePath, prev, {
        seenIds: nextSeen,
        dispatchHistory: nextHistory,
        lastPollTs: now,
        ...(opts.herdrSubmit ? { lastDispatchTs: now } : {}),
      });

      return {
        silent: false,
        status: opts.herdrSubmit ? "herdr_submitted" : "herdr_staged",
        output: {
          event: opts.herdrSubmit ? "agent_mail_herdr_submitted" : "agent_mail_herdr_staged",
          action: herdrAction,
          paneId,
          toastSent: toast.sent,
          ...triageExtras,
          messages: summaries,
        },
        exitCode: 0,
      };
    }

    // Opt-in headless `--mode dispatch`
    const rl = checkRateLimit({
      prevDispatches,
      cooldownMs: opts.cooldownMs,
      maxPerHour: opts.maxPerHour,
      now,
      summaries,
    });
    if (rl.limited) return rl.result;

    const dispatchBin = opts.harness === "omp" ? opts.ompBin : opts.agyBin;
    if (platform === "win32" && WIN_CMD_SHIM_RE.test(dispatchBin)) {
      return {
        silent: false,
        status: "dispatch_failed",
        output: {
          event: "agent_mail_dispatch_failed",
          reason: "unsupported_cmd_shim",
          harness: opts.harness,
          bin: dispatchBin,
          hint: "Pass an .exe binary path to --agy-bin/--omp-bin on Windows (cmd/bat shims are blocked under shell: false).",
          messages: summaries,
        },
        exitCode: 1,
      };
    }

    const argv = buildDispatchArgv(config, batch, {
      harness: opts.harness,
      agyMode: opts.agyMode,
      printTimeout: opts.printTimeout,
      ompOnlyMcp: opts.ompOnlyMcp,
      ompMaxTime: opts.ompMaxTime,
      ompAutoApprove: opts.ompAutoApprove,
    });
    if (opts.dryRun) {
      return {
        silent: false,
        status: "dry_run_dispatch",
        output: {
          event: "agent_mail_dispatch_dry_run",
          harness: opts.harness,
          bin: dispatchBin,
          cwd,
          worktree: opts.worktree,
          argv,
          ...triageExtras,
          messages: summaries,
        },
        exitCode: 0,
      };
    }

    let execCwd = cwd;
    let wtInfo = null;
    if (opts.worktree) {
      const wt = createIsolatedWorktree({
        cwd,
        watcherDir,
        key,
        primaryMsgId: batch[0]?.id,
        spawnImpl,
      });
      if (!wt.ok) {
        return {
          silent: false,
          status: "dispatch_failed",
          output: {
            event: "agent_mail_dispatch_failed",
            reason: wt.reason,
            error: wt.error || null,
            messages: summaries,
          },
          exitCode: 1,
        };
      }
      wtInfo = wt;
      execCwd = wt.wtPath;
    }

    // Persist dispatched IDs & dispatch history BEFORE invoking child process so crashes cannot loop
    const nextHistory = [...prevDispatches, now];
    saveWatcherState(statePath, prev, {
      seenIds: nextSeen,
      dispatchHistory: nextHistory,
      lastPollTs: now,
      lastDispatchTs: now,
    });

    const run = execSyncSafe(spawnImpl, dispatchBin, argv, execCwd, opts.dispatchTimeoutMs);

    const failed = Boolean(run.error || run.status !== 0 || run.signal);
    let worktreeCleaned = null;
    if (wtInfo) {
      if (failed) {
        worktreeCleaned = false;
      } else {
        const cleanRes = cleanupWorktreeIfClean({
          repoRoot: wtInfo.repoRoot,
          baseHead: wtInfo.baseHead,
          wtPath: wtInfo.wtPath,
          spawnImpl,
        });
        worktreeCleaned = cleanRes.cleaned;
      }
    }

    const output = {
      event: failed ? "agent_mail_dispatch_failed" : "agent_mail_dispatched",
      harness: opts.harness,
      bin: dispatchBin,
      cwd: execCwd,
      exitStatus: run.status ?? null,
      signal: run.signal ?? null,
      error: run.error ? redactSecretsSingleLine(run.error.message || run.error, 240, { tail: true }) : null,
      ...(wtInfo ? { worktreePath: wtInfo.wtPath, worktreeCleaned } : {}),
      ...triageExtras,
      messages: summaries,
    };

    if (failed) {
      output.failureReply = await reportDispatchFailure({
        config,
        primaryMsg: batch[0],
        run,
        worktreePath: wtInfo?.wtPath || "",
        fetchImpl: deps.fetchImpl,
      });
      const webhookUrl = resolveWebhookUrl(opts, env);
      if (webhookUrl) {
        output.webhook = await postWebhookSafe(webhookUrl, output, deps.fetchImpl ?? globalThis.fetch);
      }
    }

    return {
      silent: false,
      status: failed ? "dispatch_failed" : "dispatched",
      output,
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
      "  --cwd <dir>                    Workspace directory for config/worktree lookup",
      "  --config <file>                Explicit agent-mail.json config path",
      "  --mode <notify|herdr|dispatch> notify (default), herdr (supervised), or dispatch",
      "  --harness <agy|omp>            Dispatch CLI harness (default: agy)",
      "  --herdr-bin <bin>              Herdr CLI binary (default: herdr)",
      "  --herdr-pane <paneId>          Explicit Herdr pane ID (e.g. w1:p1)",
      "  --herdr-stage                  In herdr mode, stage prompt without submitting (default)",
      "  --herdr-submit                 In herdr mode, submit via herdr agent prompt",
      "  --herdr-fallback-notify        In herdr mode, fall back to notify if no idle pane",
      "  --webhook-env <ENV_VAR>        Env var holding optional HTTP(S) webhook URL",
      "  --agy-bin <bin>                Executable for --harness agy dispatch (default: agy)",
      "  --agy-mode <mode>              Pass --mode <accept-edits|auto|plan> to agy",
      "  --print-timeout <duration>     Pass --print-timeout <duration> (e.g. 45m) to agy",
      "  --omp-bin <bin>                Executable for --harness omp dispatch (default: omp)",
      "  --omp-only-mcp <csv|none>      Pass --only-mcp <names> to omp (default: agent-mail)",
      "  --omp-max-time <duration>      Pass --max-time <duration> (e.g. 45m, 600) to omp",
      "  --omp-auto-approve             Pass --auto-approve to omp (opt-in)",
      "  --worktree                     Run dispatch inside an isolated detached git worktree",
      "  --allow-from <a,b>             Only trigger herdr-submit/dispatch from listed senders",
      "  --require-tag <tag>            Require subject/first-line tag (e.g. [GO])",
      "  --dispatch-all                 Include normal-importance unread messages",
      "  --cooldown-ms <ms>             Minimum ms between runs (default: 300000)",
      "  --max-per-hour <n>             Maximum runs per hour (default: 6)",
      "  --dispatch-timeout-ms <ms>     Subprocess timeout up to 2700000 / 45m (default: 180000)",
      "  --limit <n>                    Max messages to inspect per poll (default: 20)",
      "  --decision-triage              Opt-in gemini-decision-2 triage after allowFrom/requireTag",
      "  --no-decision-triage           Disable decision triage even when enabled via env/config",
      "  --dry-run                      Preview action without mutating state",
      "  -h, --help                     Show this help",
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
