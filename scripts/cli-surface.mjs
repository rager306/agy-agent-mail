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
import { createRequire } from "node:module";
import { redactSecretsSingleLine } from "./mail-lib.mjs";
import { execSyncSafe } from "./watcher-state.mjs";

let legacyHerdrCache = null;

function loadLegacyHerdrSync() {
  if (!legacyHerdrCache) {
    const req = createRequire(import.meta.url);
    legacyHerdrCache = req("./herdr-legacy-adapter.mjs");
  }
  return legacyHerdrCache;
}

export const DEFAULT_RSS_WARN_MIB = 2560; // 2.5 GiB

const UUID_GLOBAL_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const CONV_LIST_ROW_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+(\S+(?:\s+[A-Z]+)?)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)(?:\s+(.*))?$/i;
const SAVED_TOTAL_RE = /^Saved conversations:\s*(\d+)/i;
const WIN_CMD_SHIM_RE = /\.(?:cmd|bat)$/i;
const SAFE_HERDR_SESSION_RE = /^[a-zA-Z0-9._-]{1,64}$/;

const HERDR_BUSY_STATUSES = new Set(["working", "blocked"]);
const OMP_AGENT_KINDS = new Set(["omp", "pi"]);
const OMP_TITLE_SPINNER_RE = /^(?:π\s+[\u2801-\u28ff]|[\u2801-\u28ff]\s+π)(?:\s|$)/u;
const OMP_COMPOSER_SPINNER_RE = /^╭─+\s*[\u2801-\u28ff]\s+\d+[smhd]/u;
const OMP_ACTIVE_JOB_BORDER_RE = /^╭─+.*⚙\s*[1-9]\d*(?:\s|<)/u;
const OMP_EXEC_CARD_ACTIVE_RE = /^╰─+\s*⏱\s*[\d.]+[smh]\s*·\s*execute\s*·\s*⏳/u;
const OMP_WAITING_JOBS_RE = /^\s*ⓘ\s+waiting on [1-9]\d*\s+jobs?\b/i;
const OMP_INTERRUPT_STATUS_RE = /^\s*⎋\s+\S/u;
const OMP_SCREEN_BUSY_RULES = [
  ["omp_composer_spinner", OMP_COMPOSER_SPINNER_RE],
  ["omp_active_job", OMP_ACTIVE_JOB_BORDER_RE],
  ["omp_active_exec", OMP_EXEC_CARD_ACTIVE_RE],
  ["omp_waiting_jobs", OMP_WAITING_JOBS_RE],
];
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

export function probeHerdrSnapshot(opts = {}) {
  return loadLegacyHerdrSync().probeHerdrSnapshot(opts);
}

function normalizeLower(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase();
}

export function isOmpHerdrAgent(agentKind) {
  return OMP_AGENT_KINDS.has(normalizeLower(agentKind));
}

function readPaneTitle(pane) {
  return String(pane?.terminal_title_stripped || pane?.terminal_title || "").trim();
}

export function hasOmpBusyTitle(pane) {
  if (!isOmpHerdrAgent(pane?.agent)) return false;
  return OMP_TITLE_SPINNER_RE.test(readPaneTitle(pane));
}

export function resolveHerdrAgentStatus(pane) {
  const raw = normalizeLower(pane?.agent_status);
  if (HERDR_BUSY_STATUSES.has(raw)) return raw;
  return hasOmpBusyTitle(pane) ? "working" : raw;
}

function findLastComposerStart(tailLines) {
  return tailLines.findLastIndex((ln) => ln.startsWith("╭─"));
}

function hasInterruptAboveOmpComposer(tailLines) {
  const topIdx = findLastComposerStart(tailLines);
  if (topIdx <= 0) return false;
  const start = Math.max(0, topIdx - 3);
  return tailLines.slice(start, topIdx).some((ln) => OMP_INTERRUPT_STATUS_RE.test(ln));
}

function extractScreenTail(screenText) {
  return String(screenText || "")
    .split(/\r?\n/)
    .map((ln) => ln.trim())
    .filter(Boolean)
    .slice(-12);
}

function matchBusyScreenRule(tail) {
  const hit = OMP_SCREEN_BUSY_RULES.find(([, re]) => tail.some((ln) => re.test(ln)));
  return hit ? hit[0] : "";
}

export function hasOmpBusyScreen(screenText) {
  const tail = extractScreenTail(screenText);
  const signal = matchBusyScreenRule(tail);
  if (signal) return { busy: true, signal };
  if (hasInterruptAboveOmpComposer(tail)) return { busy: true, signal: "omp_interrupt_status" };
  return { busy: false, signal: "" };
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

export function probeOmpPaneScreenBusy(opts = {}) {
  return loadLegacyHerdrSync().probeOmpPaneScreenBusy(opts);
}

export function formatHerdrRunState(agentStatus) {
  const key = String(agentStatus || "").toLowerCase();
  return HERDR_STATUS_LABELS[key] || (key ? `HERDR_${key.toUpperCase()}` : "HERDR_OPEN");
}

export function matchHerdrWorkspacePane(snapshot, workspaceDir, platform = process.platform, preferredSession = "") {
  return loadLegacyHerdrSync().matchHerdrWorkspacePane(snapshot, workspaceDir, platform, preferredSession);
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

export function probeHerdrPaneProcessInfo(opts = {}) {
  return loadLegacyHerdrSync().probeHerdrPaneProcessInfo(opts);
}

function isValidRssMiB(val) {
  return typeof val === "number" && Number.isFinite(val) && val >= 0;
}

export function formatRssCell(rssMiB, warnMiB = DEFAULT_RSS_WARN_MIB) {
  if (!isValidRssMiB(rssMiB)) return "-";
  const base = rssMiB >= 1024 ? `${(rssMiB / 1024).toFixed(1)}G` : `${Math.round(rssMiB)}M`;
  return warnMiB > 0 && rssMiB >= warnMiB ? `${base}!` : base;
}

export {
  buildHcRunArgv,
  buildHcWorkspaceLabels,
  detectHcAgentKind,
  extractHcLabels,
  findRecycleLockedHcTerminal,
  formatHcRunState,
  getHcTargetRef,
  HC_CONV_LABEL,
  HC_PRESERVED_LABEL_KEYS,
  HC_RECYCLE_LOCK_LABEL,
  isBareShellHcTerminal,
  isHcRecycleLocked,
  isHcTerminalExited,
  matchesHcTerminalName,
  matchHcWorkspaceTerminal,
  normalizeHcLaunchName,
  parseHcGetJson,
  parseHcLsJson,
  probeHcProcessMetrics,
  probeHcSnapshot,
  probeHcTerminalDetail,
  probeHcTerminalScreen,
  probePreferredHcRecycleLock,
  readHcConversationLabel,
  readHcRecycleLock,
  resolveHcTerminalStatus,
  runHcCmd,
  SAFE_HC_CONV_ID_RE,
  stripHcSpaceLabels,
  validateHcConversationId,
} from "./hc-surface.mjs";
