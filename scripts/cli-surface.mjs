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
import { normalizeWorkspacePath, redactSecretsSingleLine, resolveGitWorktreeParent } from "./mail-lib.mjs";
import { execSyncSafe } from "./watcher-state.mjs";

const UUID_GLOBAL_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const CONV_LIST_ROW_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+(\S+(?:\s+[A-Z]+)?)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)(?:\s+(.*))?$/i;
const SAVED_TOTAL_RE = /^Saved conversations:\s*(\d+)/i;
const WIN_CMD_SHIM_RE = /\.(?:cmd|bat)$/i;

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

function mergeHerdrItems(rawPanes, rawAgents) {
  const byId = new Map();
  for (const item of [...rawPanes, ...rawAgents]) {
    const pid = readPaneId(item);
    if (!pid) continue;
    byId.set(pid, { ...(byId.get(pid) || {}), ...item, pane_id: pid });
  }
  return [...byId.values()];
}

function runHerdrSublist(spawnImpl, herdrBin, subcmd, cwd) {
  const res = execSyncSafe(spawnImpl, { bin: herdrBin, args: [subcmd, "list"], cwd, timeout: 5_000 });
  const ok = !isSpawnFailure(res);
  return { ok, parsed: ok ? parseJsonSafe(res.stdout) : null };
}

export function probeHerdrSnapshot(opts = {}) {
  const spawnImpl = opts.spawnImpl ?? spawnSync;
  const herdrBin = opts.herdrBin || "herdr";
  const cwd = opts.cwd || process.cwd();
  const agents = runHerdrSublist(spawnImpl, herdrBin, "agent", cwd);
  const panes = runHerdrSublist(spawnImpl, herdrBin, "pane", cwd);
  if (!agents.ok && !panes.ok) return { ok: false, error: "herdr_unavailable", panes: [] };
  const merged = mergeHerdrItems(
    extractResultArray(panes.parsed, "panes"),
    extractResultArray(agents.parsed, "agents"),
  );
  return { ok: true, panes: merged };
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
    agentStatus,
    busy: HERDR_BUSY_STATUSES.has(agentStatus),
    conversationId: String(pane.agent_session?.value || "").trim(),
    status: formatHerdrRunState(agentStatus),
  };
}

export function matchHerdrWorkspacePane(snapshot, workspaceDir, platform = process.platform) {
  if (!snapshot?.ok) return { available: false, status: "HERDR_UNAVAILABLE", pane: null };
  const targets = buildTargetDirs(workspaceDir, platform);
  const matched = targets.length > 0 ? findMatchingHerdrPanes(snapshot.panes, targets, platform) : [];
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
