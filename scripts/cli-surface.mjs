/**
 * Zero-dependency official CLI surface adapters (`agy server status`,
 * `agy conversations list --limit 0`, and batched `herdr` status snapshots).
 *
 * Security invariants:
 * - Strictly invokes documented CLI binaries with `shell: false` (never probes
 *   undocumented local sockets, daemons, or processes).
 * - Scrubs secrets from any stderr/error diagnostic via `redactSecretsSingleLine`.
 * - Pure parser functions accept mocked stdout for deterministic unit testing.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { normalizeWorkspacePath, redactSecretsSingleLine, resolveGitWorktreeParent } from "./mail-lib.mjs";
import { execSyncSafe } from "./watcher-state.mjs";

export const DEFAULT_RSS_WARN_MIB = 2560; // 2.5 GiB

const UUID_GLOBAL_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const CONV_LIST_ROW_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+(\S+(?:\s+[A-Z]+)?)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)(?:\s+(.*))?$/i;
const SAVED_TOTAL_RE = /^Saved conversations:\s*(\d+)/i;
const WIN_CMD_SHIM_RE = /\.(?:cmd|bat)$/i;
const SAFE_HERDR_SESSION_RE = /^[a-zA-Z0-9._-]{1,64}$/;

const HERDR_BUSY_STATUSES = new Set(["working", "blocked"]);
const HERDR_STATUS_LABELS = {
  working: "HERDR_WORKING",
  blocked: "HERDR_BLOCKED",
  idle: "HERDR_IDLE",
  done: "HERDR_DONE",
};
const SERVER_STATE_ALIASES = {
  running: "running",
  active: "running",
  inactive: "inactive",
  stopped: "inactive",
  unreachable: "unreachable",
};
const SERVER_RUN_LABELS = {
  inactive: "SERVER_INACTIVE",
  unreachable: "SERVER_UNREACHABLE",
};

export function isUnsupportedWinCmdShim(platform, bin) {
  return platform === "win32" && WIN_CMD_SHIM_RE.test(String(bin || ""));
}

function normalizeServerState(raw) {
  const key = String(raw || "")
    .trim()
    .toLowerCase();
  return SERVER_STATE_ALIASES[key] || "unknown";
}

function parsePositiveIntOrNull(raw) {
  const n = Number.parseInt(String(raw ?? "").trim(), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseNonNegativeIntOrNull(raw) {
  const n = Number.parseInt(String(raw ?? "").trim(), 10);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

function collectUniqueUuids(text, targetSet) {
  const matches = String(text || "").match(UUID_GLOBAL_RE);
  if (!matches) return;
  for (const id of matches) targetSet.add(id.toLowerCase());
}

const SERVER_FIELD_SETTERS = {
  status: (state, val) => {
    state.status = normalizeServerState(val);
  },
  pid: (state, val) => {
    state.pid = parsePositiveIntOrNull(val);
  },
  mode: (state, val) => {
    state.mode = val.toLowerCase();
  },
  version: (state, val) => {
    state.version = val;
  },
  auth: (state, val) => {
    state.auth = val.toLowerCase();
  },
};

function parseKeyValueLine(line) {
  const idx = line.indexOf(":");
  if (idx <= 0) return null;
  const key = line.slice(0, idx).trim().toLowerCase();
  return key ? { key, val: line.slice(idx + 1).trim() } : null;
}

function isTurnContinuationLine(line, trimmed) {
  return /^\s/.test(line) || /^[-*]/.test(trimmed);
}

function handleServerStatusLine(line, state, seenTurnIds) {
  const trimmed = line.trim();
  if (!trimmed) return;
  if (state.inActiveTurns && isTurnContinuationLine(line, trimmed)) {
    collectUniqueUuids(trimmed, seenTurnIds);
    return;
  }
  state.inActiveTurns = false;
  const kv = parseKeyValueLine(trimmed);
  if (!kv) return;
  if (kv.key === "active turns") {
    state.parsedActiveTurns = parseNonNegativeIntOrNull(kv.val);
    state.inActiveTurns = true;
    collectUniqueUuids(kv.val, seenTurnIds);
    return;
  }
  SERVER_FIELD_SETTERS[kv.key]?.(state, kv.val);
}

function createInitialServerState() {
  return {
    status: "unknown",
    pid: null,
    mode: "",
    version: "",
    auth: "",
    parsedActiveTurns: null,
    inActiveTurns: false,
  };
}

export function parseAgyServerStatus(stdout) {
  const state = createInitialServerState();
  const seenTurnIds = new Set();
  for (const line of String(stdout || "").split(/\r?\n/)) {
    handleServerStatusLine(line, state, seenTurnIds);
  }
  const activeTurnIds = [...seenTurnIds];
  const parsed = state.parsedActiveTurns ?? 0;
  return {
    status: state.status,
    pid: state.pid,
    mode: state.mode,
    version: state.version,
    auth: state.auth,
    activeTurns: Math.max(parsed, activeTurnIds.length),
    activeTurnIds,
  };
}

export function formatCliServerRunState(probe) {
  if (!probe?.ok) return probe?.error || "SERVER_UNAVAILABLE";
  if (probe.status === "running") return probe.activeTurns > 0 ? "SERVER_BUSY" : "SERVER_RUNNING";
  return SERVER_RUN_LABELS[probe.status] || "SERVER_UNKNOWN";
}

function parseConversationRow(line) {
  const match = line.trim().match(CONV_LIST_ROW_RE);
  if (!match) return null;
  return {
    id: match[1].toLowerCase(),
    size: match[2].trim(),
    modified: match[3].trim(),
    status: match[4].trim().toLowerCase(),
    title: String(match[5] || "").trim(),
  };
}

export function parseAgyConversationsList(stdout) {
  let totalSaved = null;
  const conversations = [];
  const byId = new Map();

  for (const line of String(stdout || "").split(/\r?\n/)) {
    const totalMatch = line.trim().match(SAVED_TOTAL_RE);
    if (totalMatch) {
      totalSaved = Number.parseInt(totalMatch[1], 10);
      continue;
    }
    const row = parseConversationRow(line);
    if (!row) continue;
    conversations.push(row);
    byId.set(row.id, row);
  }
  return { totalSaved: totalSaved ?? conversations.length, conversations, byId };
}

function isSpawnFailure(res) {
  return Boolean(res?.error) || res?.status !== 0;
}

function extractSpawnErrorDetail(res) {
  const raw = res?.stderr || res?.error?.message || "";
  return redactSecretsSingleLine(raw, 200);
}

function buildProbeErrorResult(res, fallbackErr) {
  const detail = extractSpawnErrorDetail(res);
  const code = res?.error?.code === "ENOENT" ? "agy_not_found" : fallbackErr;
  return { ok: false, error: code, detail: detail || code };
}

function runAgyProbeCommand(opts, args, defaultTimeout) {
  const spawnImpl = opts.spawnImpl ?? spawnSync;
  return execSyncSafe(spawnImpl, {
    bin: opts.agyBin || "agy",
    args,
    cwd: opts.cwd || process.cwd(),
    timeout: opts.timeoutMs ?? defaultTimeout,
  });
}

export function probeCliServer(opts = {}) {
  const res = runAgyProbeCommand(opts, ["server", "status"], 5_000);
  const parsed = parseAgyServerStatus(res?.stdout);
  if (parsed.status !== "unknown") return { ok: true, ...parsed };
  if (isSpawnFailure(res)) {
    const err = buildProbeErrorResult(res, "server_status_failed");
    return { ...err, status: "unreachable", activeTurns: 0, activeTurnIds: [] };
  }
  return { ok: true, ...parsed };
}

export function probeAgyConversations(opts = {}) {
  const res = runAgyProbeCommand(opts, ["conversations", "list", "--limit", "0"], 8_000);
  if (isSpawnFailure(res)) {
    const err = buildProbeErrorResult(res, "conversations_list_failed");
    return { ...err, totalSaved: 0, conversations: [], byId: new Map() };
  }
  return { ok: true, ...parseAgyConversationsList(res.stdout) };
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(String(raw || "").trim());
  } catch {
    return null;
  }
}

function extractResultArray(parsed, key) {
  if (Array.isArray(parsed?.result?.[key])) return parsed.result[key];
  return Array.isArray(parsed?.[key]) ? parsed[key] : [];
}

function readPaneId(item) {
  if (!item || typeof item !== "object") return "";
  return String(item.pane_id || item.paneId || item.id || "").trim();
}

function isNamedHerdrSession(clean) {
  if (!clean || clean === "default") return false;
  return SAFE_HERDR_SESSION_RE.test(clean);
}

export function buildHerdrSessionArgs(sessionName, subargs) {
  const clean = String(sessionName || "").trim();
  return isNamedHerdrSession(clean) ? ["--session", clean, ...subargs] : [...subargs];
}

function parseHerdrSessionRow(line) {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 2) return null;
  const name = parts[0];
  const status = parts[1].toLowerCase();
  if (name.toLowerCase() === "name" && status === "status") return null;
  if (!SAFE_HERDR_SESSION_RE.test(name)) return null;
  return { name, status };
}

export function parseHerdrSessionList(stdout) {
  const running = [];
  const seen = new Set();
  for (const line of String(stdout || "").split(/\r?\n/)) {
    const row = parseHerdrSessionRow(line);
    if (row?.status !== "running") continue;
    if (seen.has(row.name)) continue;
    seen.add(row.name);
    running.push(row.name);
  }
  return running;
}

function mergeHerdrItems(rawPanes, rawAgents, sessionTag = "") {
  const byId = new Map();
  for (const item of [...rawPanes, ...rawAgents]) {
    const pid = readPaneId(item);
    if (!pid) continue;
    const prev = byId.get(pid) || {};
    const merged = { ...prev, ...item, pane_id: pid };
    if (sessionTag) merged.herdr_session = sessionTag;
    byId.set(pid, merged);
  }
  return [...byId.values()];
}

function runHerdrSublist({ spawnImpl, herdrBin, sessionName, subcmd, cwd }) {
  const args = buildHerdrSessionArgs(sessionName, [subcmd, "list"]);
  const res = execSyncSafe(spawnImpl, { bin: herdrBin, args, cwd, timeout: 5_000 });
  const ok = !isSpawnFailure(res);
  return { ok, parsed: ok ? parseJsonSafe(res.stdout) : null };
}

function probeSingleHerdrSession(spawnImpl, herdrBin, sessionName, cwd) {
  const agents = runHerdrSublist({ spawnImpl, herdrBin, sessionName, subcmd: "agent", cwd });
  const panes = runHerdrSublist({ spawnImpl, herdrBin, sessionName, subcmd: "pane", cwd });
  if (!agents.ok && !panes.ok) return { ok: false, panes: [] };
  const sessionTag = sessionName && sessionName !== "default" ? sessionName : "";
  const merged = mergeHerdrItems(
    extractResultArray(panes.parsed, "panes"),
    extractResultArray(agents.parsed, "agents"),
    sessionTag,
  );
  return { ok: true, panes: merged };
}

function discoverRunningHerdrSessions(spawnImpl, herdrBin, cwd) {
  const res = execSyncSafe(spawnImpl, { bin: herdrBin, args: ["session", "list"], cwd, timeout: 5_000 });
  if (isSpawnFailure(res)) return [];
  return parseHerdrSessionList(res.stdout);
}

function probeMultiHerdrSessions(spawnImpl, herdrBin, sessions, cwd) {
  const allPanes = [];
  let anyOk = false;
  for (const name of sessions) {
    const single = probeSingleHerdrSession(spawnImpl, herdrBin, name, cwd);
    if (!single.ok) continue;
    anyOk = true;
    allPanes.push(...single.panes);
  }
  return anyOk ? { ok: true, panes: allPanes, sessions } : { ok: false, error: "herdr_unavailable", panes: [] };
}

export function probeHerdrSnapshot(opts = {}) {
  const spawnImpl = opts.spawnImpl ?? spawnSync;
  const herdrBin = opts.herdrBin || "herdr";
  const cwd = opts.cwd || process.cwd();
  const explicitSession = String(opts.herdrSession || "").trim();
  if (explicitSession) {
    const single = probeSingleHerdrSession(spawnImpl, herdrBin, explicitSession, cwd);
    return single.ok
      ? { ok: true, panes: single.panes, sessions: [explicitSession] }
      : { ok: false, error: "herdr_unavailable", panes: [] };
  }
  const running = discoverRunningHerdrSessions(spawnImpl, herdrBin, cwd);
  if (running.length > 0) return probeMultiHerdrSessions(spawnImpl, herdrBin, running, cwd);
  const fallback = probeSingleHerdrSession(spawnImpl, herdrBin, "", cwd);
  return fallback.ok ? { ok: true, panes: fallback.panes } : { ok: false, error: "herdr_unavailable", panes: [] };
}

function isRootDir(normPath) {
  return normPath === "/" || /^[a-z]:$/i.test(normPath);
}

function isNestedDir(paneDir, targetDir) {
  if (isRootDir(paneDir) || isRootDir(targetDir)) return false;
  return paneDir.startsWith(`${targetDir}/`) || targetDir.startsWith(`${paneDir}/`);
}

function collectPaneDirs(pane, platform) {
  return [pane.foreground_cwd, pane.cwd].map((d) => normalizeWorkspacePath(String(d || ""), platform)).filter(Boolean);
}

function buildTargetDirs(workspaceDir, platform) {
  return [
    normalizeWorkspacePath(workspaceDir, platform),
    normalizeWorkspacePath(resolveGitWorktreeParent(workspaceDir), platform),
  ].filter(Boolean);
}

function scoreHerdrPanePriority(pane) {
  const st = String(pane.agent_status || "").toLowerCase();
  return (HERDR_BUSY_STATUSES.has(st) ? 4 : 0) + (st ? 2 : 0) + (pane.focused ? 1 : 0);
}

function findMatchingHerdrPanes(panes, targets, platform) {
  const exact = [];
  const nested = [];
  for (const pane of panes) {
    const dirs = collectPaneDirs(pane, platform);
    if (dirs.some((d) => targets.includes(d))) exact.push(pane);
    else if (dirs.some((d) => targets.some((t) => isNestedDir(d, t)))) nested.push(pane);
  }
  return exact.length > 0 ? exact : nested;
}

export function formatHerdrRunState(agentStatus) {
  const key = String(agentStatus || "").toLowerCase();
  return HERDR_STATUS_LABELS[key] || (key ? `HERDR_${key.toUpperCase()}` : "HERDR_OPEN");
}

function buildMatchedHerdrRecord(pane) {
  const agentStatus = String(pane.agent_status || "").toLowerCase();
  return {
    available: true,
    pane,
    paneId: pane.pane_id,
    herdrSession: String(pane.herdr_session || "").trim(),
    agentStatus,
    busy: HERDR_BUSY_STATUSES.has(agentStatus),
    conversationId: String(pane.agent_session?.value || "").trim(),
    status: formatHerdrRunState(agentStatus),
  };
}

function selectSessionScopedPanes(panes, preferredSession) {
  const clean = String(preferredSession || "").trim();
  if (!clean) return panes;
  const scoped = panes.filter((p) => String(p.herdr_session || "").trim() === clean);
  return scoped.length > 0 ? scoped : panes;
}

export function matchHerdrWorkspacePane(snapshot, workspaceDir, platform = process.platform, preferredSession = "") {
  if (!snapshot?.ok) return { available: false, status: "HERDR_UNAVAILABLE", pane: null };
  const targets = buildTargetDirs(workspaceDir, platform);
  const pool = selectSessionScopedPanes(snapshot.panes, preferredSession);
  const matched = targets.length > 0 ? findMatchingHerdrPanes(pool, targets, platform) : [];
  if (matched.length === 0) return { available: true, status: "HERDR_NONE", pane: null };
  const sorted = [...matched].sort((a, b) => scoreHerdrPanePriority(b) - scoreHerdrPanePriority(a));
  return buildMatchedHerdrRecord(sorted[0]);
}

function readConvIdFromObj(obj) {
  return typeof obj?.conversation_id === "string" ? obj.conversation_id.trim() : "";
}

export function extractHeadlessConversationId(stdout) {
  const text = String(stdout || "").trim();
  if (!text) return "";
  const direct = readConvIdFromObj(parseJsonSafe(text));
  if (direct) return direct;
  for (const line of text.split(/\r?\n/).reverse()) {
    const id = readConvIdFromObj(parseJsonSafe(line));
    if (id) return id;
  }
  return "";
}

const AGY_PROC_NAME_RE = /^agy(?:\.exe)?$/i;

function isAgyForegroundProcess(proc) {
  if (!proc || typeof proc !== "object") return false;
  if (AGY_PROC_NAME_RE.test(String(proc.name || "").trim())) return true;
  const firstArg = Array.isArray(proc.argv) ? String(proc.argv[0] || "").trim() : "";
  return Boolean(firstArg) && AGY_PROC_NAME_RE.test(path.basename(firstArg));
}

function parseProcStatusKiB(text, fieldName) {
  const re = new RegExp(`^${fieldName}:\\s*(\\d+)\\s*kB`, "im");
  const m = re.exec(text);
  return m ? Math.round(Number.parseInt(m[1], 10) / 1024) : null;
}

function readLinuxStatusMem(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    return { rssMiB: parseProcStatusKiB(raw, "VmRSS"), swapMiB: parseProcStatusKiB(raw, "VmSwap") ?? 0 };
  } catch {
    return { rssMiB: null, swapMiB: null };
  }
}

function readPsMetricsForPid(pid, spawnImpl) {
  const res = execSyncSafe(spawnImpl, { bin: "ps", args: ["-o", "etimes=,rss=", "-p", String(pid)], timeout: 2_000 });
  if (isSpawnFailure(res)) return { uptimeSec: null, rssMiB: null };
  const parts = String(res.stdout || "")
    .trim()
    .split(/\s+/);
  const uptimeSec = parseNonNegativeIntOrNull(parts[0]);
  const rssKiB = parseNonNegativeIntOrNull(parts[1]);
  return { uptimeSec, rssMiB: rssKiB !== null ? Math.round(rssKiB / 1024) : null };
}

export function readProcessMetrics(pid, opts = {}) {
  const numPid = parsePositiveIntOrNull(pid);
  const platform = opts.platform ?? process.platform;
  if (!numPid || platform === "win32") return { rssMiB: null, swapMiB: null, uptimeSec: null };
  const psRes = readPsMetricsForPid(numPid, opts.spawnImpl ?? spawnSync);
  const linuxMem = platform === "linux" ? readLinuxStatusMem(numPid) : { rssMiB: null, swapMiB: null };
  return {
    rssMiB: linuxMem.rssMiB ?? psRes.rssMiB,
    swapMiB: linuxMem.swapMiB,
    uptimeSec: psRes.uptimeSec,
  };
}

function buildAgyProcessMetrics(agy, opts) {
  if (!agy) return { rssMiB: null, swapMiB: null, uptimeSec: null };
  const pid = parsePositiveIntOrNull(agy.pid);
  if (!pid) return { rssMiB: null, swapMiB: null, uptimeSec: null };
  if (typeof opts.procReader === "function") {
    return opts.procReader(pid) || { rssMiB: null, swapMiB: null, uptimeSec: null };
  }
  return readProcessMetrics(pid, { platform: opts.platform, spawnImpl: opts.spawnImpl });
}

function extractAgyProcessInfo(stdout) {
  const info = parseJsonSafe(stdout)?.result?.process_info;
  if (!info || typeof info !== "object") return null;
  const procs = Array.isArray(info.foreground_processes) ? info.foreground_processes : [];
  return { info, agy: procs.find(isAgyForegroundProcess) || null };
}

function buildPaneProcessResult(parsed, opts) {
  const mem = buildAgyProcessMetrics(parsed.agy, opts);
  return {
    ok: true,
    agyFound: Boolean(parsed.agy),
    pid: parsePositiveIntOrNull(parsed.agy?.pid),
    argv: Array.isArray(parsed.agy?.argv) ? parsed.agy.argv : [],
    cmdline: String(parsed.agy?.cmdline || "").trim(),
    shellPid: parsePositiveIntOrNull(parsed.info.shell_pid),
    rssMiB: mem.rssMiB ?? null,
    swapMiB: mem.swapMiB ?? null,
    uptimeSec: mem.uptimeSec ?? null,
  };
}

export function probeHerdrPaneProcessInfo(opts = {}) {
  const paneId = String(opts.paneId || "").trim();
  if (!paneId) return { ok: false, agyFound: false };
  const res = execSyncSafe(opts.spawnImpl ?? spawnSync, {
    bin: opts.herdrBin || "herdr",
    args: buildHerdrSessionArgs(opts.herdrSession || "", ["pane", "process-info", "--pane", paneId]),
    cwd: opts.cwd || process.cwd(),
    timeout: 4_000,
  });
  if (isSpawnFailure(res)) return { ok: false, agyFound: false };
  const parsed = extractAgyProcessInfo(res.stdout);
  return parsed ? buildPaneProcessResult(parsed, opts) : { ok: false, agyFound: false };
}

function isValidRssMiB(val) {
  return typeof val === "number" && Number.isFinite(val) && val >= 0;
}

export function formatRssCell(rssMiB, warnMiB = DEFAULT_RSS_WARN_MIB) {
  if (!isValidRssMiB(rssMiB)) return "-";
  const base = rssMiB >= 1024 ? `${(rssMiB / 1024).toFixed(1)}G` : `${Math.round(rssMiB)}M`;
  return warnMiB > 0 && rssMiB >= warnMiB ? `${base}!` : base;
}
