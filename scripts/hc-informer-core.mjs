/**
 * Pure Sans-I/O event-stream cache, deliverability FSM, turn-aware deduplicator,
 * and strict 5-field DLP-safe shadow record builder for `hc-informer.mjs`.
 *
 * Security & DLP invariants:
 * - Drops terminal `status.msg` and `title` on ingest; they never enter the cache.
 * - Shadow records carry ONLY `{ ts, address, message_id, state, decision }`.
 */

import { isHcRecycleLocked } from "./hc-surface.mjs";
import { classifyInbox } from "./mail-format.mjs";
import { isPlainObject, normalizeWorkspacePath } from "./mail-runtime.mjs";
import { applyExecutionGate } from "./watcher-args.mjs";

export const DELIVERABLE_STATES = Object.freeze(new Set(["idle", "done"]));
export const NON_DELIVERABLE_STATES = Object.freeze(new Set(["working", "blocked", "error"]));
export const VIOLATION_STATES = Object.freeze(new Set(["working", "blocked"]));
export const ALLOWED_SHADOW_STATES = Object.freeze(new Set(["idle", "done", "working", "blocked", "error", "unknown"]));
export const ALLOWED_SHADOW_DECISIONS = Object.freeze(new Set(["would_deliver"]));
export const SAFE_HC_ADDRESS_RE = /^[a-z0-9][a-z0-9_./-]{0,63}$/i;
export const MAX_DEDUPE_ENTRIES = 2_048;

function normLower(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase();
}

function parseNonNegInt(raw, fallback = 0) {
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? "").trim(), 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

function parsePositiveInt(raw) {
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? "").trim(), 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function normalizeAddress(raw) {
  const clean = String(raw ?? "").trim();
  return clean && SAFE_HC_ADDRESS_RE.test(clean) ? clean : "";
}

function extractStatusState(raw) {
  if (!isPlainObject(raw)) return "";
  if (typeof raw.state === "string") return normLower(raw.state);
  if (isPlainObject(raw.status) && typeof raw.status.state === "string") return normLower(raw.status.state);
  return "";
}

function extractTerminalList(raw) {
  return Array.isArray(raw) ? raw.filter(isPlainObject) : null;
}

function parseMethodEventFrame(params) {
  const type = normLower(params.type);
  const seq = parseNonNegInt(params.seq, 0);
  if (type === "missed") {
    const dataTerminals = isPlainObject(params.data) ? extractTerminalList(params.data.terminals) : null;
    return { kind: "missed", seq, terminals: dataTerminals };
  }
  return {
    kind: "event",
    type,
    terminal: normalizeAddress(params.terminal),
    seq,
    data: params.data ?? null,
  };
}

function parseMethodFrame(parsed) {
  const method = normLower(parsed.method);
  const params = isPlainObject(parsed.params) ? parsed.params : {};
  if (method === "heartbeat") return { kind: "heartbeat", seq: parseNonNegInt(params.seq, 0) };
  if (method === "missed") {
    return { kind: "missed", seq: parseNonNegInt(params.seq, 0), terminals: extractTerminalList(params.terminals) };
  }
  if (method === "snapshot") {
    const terms = extractTerminalList(params.terminals);
    return terms ? { kind: "snapshot", seq: parseNonNegInt(params.seq, 0), terminals: terms } : { kind: "unknown" };
  }
  if (method === "event") return parseMethodEventFrame(params);
  return { kind: "unknown" };
}

export function parseHcEventLine(rawLine) {
  const text = String(rawLine ?? "").trim();
  if (!text) return { kind: "empty" };
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "invalid" };
  }
  if (!isPlainObject(parsed)) return { kind: "invalid" };
  if (typeof parsed.method === "string") return parseMethodFrame(parsed);
  if (Array.isArray(parsed.terminals)) {
    return { kind: "snapshot", seq: parseNonNegInt(parsed.seq, 0), terminals: parsed.terminals.filter(isPlainObject) };
  }
  return { kind: "unknown" };
}

export function sanitizeCachedTerminal(rawTerm) {
  if (!isPlainObject(rawTerm)) return null;
  const address = normalizeAddress(rawTerm.address);
  if (!address) return null;
  const statusState = rawTerm.reported === true ? extractStatusState(rawTerm.status) : "";
  return {
    address,
    name: typeof rawTerm.name === "string" ? rawTerm.name.trim() : "",
    cwd: typeof rawTerm.cwd === "string" ? rawTerm.cwd.trim() : "",
    fgCwd:
      isPlainObject(rawTerm.foreground) && typeof rawTerm.foreground.cwd === "string"
        ? rawTerm.foreground.cwd.trim()
        : "",
    state: normLower(rawTerm.state) || "live",
    reported: rawTerm.reported === true,
    statusState,
    turn: parseNonNegInt(rawTerm.turn, 0),
    recycleLocked: isHcRecycleLocked(rawTerm),
  };
}

function classifyReportedStatus(statusState) {
  if (DELIVERABLE_STATES.has(statusState)) {
    return { deliverable: true, state: statusState, reason: "deliverable" };
  }
  const safeState = ALLOWED_SHADOW_STATES.has(statusState) ? statusState : "unknown";
  return { deliverable: false, state: safeState, reason: "non_deliverable_state" };
}

function getTerminalBlockReason(term) {
  if (!isPlainObject(term) || !normalizeAddress(term.address)) return "invalid_terminal";
  if (term.state && term.state !== "live") return "exited";
  if (term.recycleLocked === true) return "recycle_locked";
  if (term.reported !== true || !term.statusState) return "missing_status";
  return "";
}

export function classifyHcStreamTerminal(term) {
  const blockReason = getTerminalBlockReason(term);
  if (blockReason) return { deliverable: false, state: "unknown", reason: blockReason };
  return classifyReportedStatus(term.statusState);
}

export function createInformerCache() {
  return {
    lastSeq: 0,
    lastSnapshotSeq: 0,
    awaitingSnapshot: false,
    terminals: new Map(),
  };
}

export function collectDeliverableAddresses(terminalsMap) {
  const out = [];
  for (const [address, term] of terminalsMap.entries()) {
    if (classifyHcStreamTerminal(term).deliverable) out.push(address);
  }
  return out;
}

function isLiveWorkingTerminal(term) {
  if (term.state !== "live" || !term.reported) return false;
  return term.statusState === "working";
}

function collectWorkingAddresses(terminalsMap) {
  const out = [];
  for (const [address, term] of terminalsMap.entries()) {
    if (isLiveWorkingTerminal(term)) out.push(address);
  }
  return out;
}

function rebuildCacheFromSnapshot(cache, seq, rawTerminals) {
  const nextMap = new Map();
  for (const raw of rawTerminals) {
    const clean = sanitizeCachedTerminal(raw);
    if (clean) nextMap.set(clean.address, clean);
  }
  cache.terminals = nextMap;
  cache.lastSnapshotSeq = Math.max(cache.lastSnapshotSeq, seq);
  cache.lastSeq = Math.max(cache.lastSeq, seq);
  cache.awaitingSnapshot = false;
  return {
    kind: "snapshot",
    rebuild: true,
    checkAddresses: collectDeliverableAddresses(nextMap),
    workedAddresses: collectWorkingAddresses(nextMap),
  };
}

function ensureCachedTerminal(cache, address) {
  const existing = cache.terminals.get(address);
  if (existing) return existing;
  const fresh = {
    address,
    name: "",
    cwd: "",
    fgCwd: "",
    state: "live",
    reported: false,
    statusState: "",
    turn: 0,
    recycleLocked: false,
  };
  cache.terminals.set(address, fresh);
  return fresh;
}

function applyStatusEvent(term, data) {
  const nextState = data === null ? "" : extractStatusState(data);
  term.reported = Boolean(nextState);
  term.statusState = nextState;
  const cls = classifyHcStreamTerminal(term);
  return {
    checkAddresses: cls.deliverable ? [term.address] : [],
    workedAddresses: nextState === "working" ? [term.address] : [],
  };
}

function extractTurnValue(data, fallback) {
  if (typeof data === "number") return parseNonNegInt(data, fallback);
  if (isPlainObject(data)) return parseNonNegInt(data.turn ?? data.value, fallback);
  return fallback;
}

function applyTurnEvent(term, data) {
  term.turn = extractTurnValue(data, term.turn);
  const cls = classifyHcStreamTerminal(term);
  return { checkAddresses: cls.deliverable ? [term.address] : [], workedAddresses: [] };
}

function extractLabelsPayload(data) {
  if (!isPlainObject(data)) return null;
  if (isPlainObject(data.labels) || Array.isArray(data.labels)) return data.labels;
  return data;
}

function applyLabelsEvent(term, data) {
  const wasLocked = term.recycleLocked;
  const labels = extractLabelsPayload(data);
  if (labels !== null) term.recycleLocked = isHcRecycleLocked({ labels });
  const unlockedNow = wasLocked && !term.recycleLocked;
  const cls = classifyHcStreamTerminal(term);
  return { checkAddresses: unlockedNow && cls.deliverable ? [term.address] : [], workedAddresses: [] };
}

function applyCreatedEvent(cache, address, data) {
  const clean = sanitizeCachedTerminal(isPlainObject(data) ? { address, ...data } : { address });
  if (!clean) return { checkAddresses: [], workedAddresses: [] };
  cache.terminals.set(clean.address, clean);
  const cls = classifyHcStreamTerminal(clean);
  return {
    checkAddresses: cls.deliverable ? [clean.address] : [],
    workedAddresses: isLiveWorkingTerminal(clean) ? [clean.address] : [],
  };
}

function applyForegroundEvent(term, data) {
  if (isPlainObject(data) && typeof data.cwd === "string") term.fgCwd = data.cwd.trim();
  return { checkAddresses: [], workedAddresses: [] };
}

const EMPTY_MUTATION = Object.freeze({ checkAddresses: [], workedAddresses: [] });
const TERM_EVENT_HANDLERS = {
  status: applyStatusEvent,
  turn: applyTurnEvent,
  labels: applyLabelsEvent,
  foreground: applyForegroundEvent,
};
const IGNORED_FRAME_KINDS = new Set(["empty", "invalid", "unknown"]);

function applyTerminalMutation(cache, frame) {
  const { type, terminal: address, data } = frame;
  if (!address) return EMPTY_MUTATION;
  if (type === "created" || type === "restarted") return applyCreatedEvent(cache, address, data);
  if (type === "removed") {
    cache.terminals.delete(address);
    return EMPTY_MUTATION;
  }
  const term = ensureCachedTerminal(cache, address);
  if (type === "finished" || type === "lost") {
    term.state = "finished";
    return EMPTY_MUTATION;
  }
  const handler = TERM_EVENT_HANDLERS[type];
  return handler ? handler(term, data) : EMPTY_MUTATION;
}

function applyMissedFrame(cache, frame) {
  if (frame.terminals) return rebuildCacheFromSnapshot(cache, frame.seq, frame.terminals);
  cache.awaitingSnapshot = true;
  return { kind: "missed", rebuild: false, ...EMPTY_MUTATION };
}

function applyHeartbeatFrame(cache, frame) {
  cache.lastSeq = Math.max(cache.lastSeq, frame.seq);
  const checkAddresses = cache.awaitingSnapshot ? [] : collectDeliverableAddresses(cache.terminals);
  return { kind: "heartbeat", rebuild: false, checkAddresses, workedAddresses: [] };
}

function isIgnoredFrame(frame) {
  return !frame || IGNORED_FRAME_KINDS.has(frame.kind);
}

export function applyHcEventFrame(cache, frame) {
  if (isIgnoredFrame(frame)) return { kind: frame?.kind || "unknown", rebuild: false, ...EMPTY_MUTATION };
  if (frame.kind === "snapshot") return rebuildCacheFromSnapshot(cache, frame.seq, frame.terminals);
  if (frame.kind === "missed") return applyMissedFrame(cache, frame);
  if (frame.kind === "heartbeat") return applyHeartbeatFrame(cache, frame);
  if (frame.seq > 0 && frame.seq <= cache.lastSnapshotSeq) {
    return { kind: "stale_event", rebuild: false, ...EMPTY_MUTATION };
  }
  cache.lastSeq = Math.max(cache.lastSeq, frame.seq);
  return { kind: "event", rebuild: false, ...applyTerminalMutation(cache, frame) };
}

function isRootWorkspaceDir(wsDir) {
  return wsDir === "/" || /^[a-z]:$/i.test(wsDir);
}

function isNestedUnderDir(termDir, wsDir) {
  if (!termDir || !wsDir) return false;
  if (isRootWorkspaceDir(wsDir)) return false;
  return termDir.startsWith(`${wsDir}/`);
}

function matchWorkspaceByName(term, hcWorkspaces) {
  const name = term.name;
  const addr = term.address;
  return (
    hcWorkspaces.find((ws) => {
      const target = ws.config.hcTerminalName;
      return Boolean(target) && (target === name || target === addr);
    }) || null
  );
}

function collectTermNormDirs(term, platform) {
  return [term.fgCwd, term.cwd].map((d) => normalizeWorkspacePath(d, platform)).filter(Boolean);
}

function canFallbackToDirMatch(term, ws, liveNamedSet) {
  const expectedName = ws.config.hcTerminalName;
  if (!expectedName) return true;
  if (term.name && term.name !== expectedName) return false;
  return !liveNamedSet?.has(expectedName);
}

function matchWorkspaceByDir(term, hcWorkspaces, platform, liveNamedSet) {
  const dirs = collectTermNormDirs(term, platform);
  if (dirs.length === 0) return null;
  let nestedHit = null;
  for (const ws of hcWorkspaces) {
    if (!canFallbackToDirMatch(term, ws, liveNamedSet)) continue;
    const wsNorm = normalizeWorkspacePath(ws.workspaceKey, platform);
    if (!wsNorm) continue;
    if (dirs.includes(wsNorm)) return ws;
    if (!nestedHit && dirs.some((d) => isNestedUnderDir(d, wsNorm))) nestedHit = ws;
  }
  return nestedHit;
}

export function matchWorkspaceForCachedTerminal(term, hcWorkspaces, platform = process.platform, liveNamedSet = null) {
  if (!isPlainObject(term)) return null;
  if (!Array.isArray(hcWorkspaces) || hcWorkspaces.length === 0) return null;
  return matchWorkspaceByName(term, hcWorkspaces) || matchWorkspaceByDir(term, hcWorkspaces, platform, liveNamedSet);
}

function dedupeKey(address, messageId) {
  return `${address}|${messageId}`;
}

function parseStoredDedupeEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const address = normalizeAddress(raw.address);
  const messageId = parsePositiveInt(raw.messageId);
  if (!address || messageId === null) return null;
  return {
    address,
    messageId,
    turn: parseNonNegInt(raw.turn, 0),
    workedSince: raw.workedSince === true,
    recordedAtMs: parseNonNegInt(raw.recordedAtMs, 0),
  };
}

function pruneDedupeMap(entries, maxEntries) {
  if (entries.size <= maxEntries) return;
  const ordered = [...entries.entries()].sort((a, b) => a[1].recordedAtMs - b[1].recordedAtMs);
  const dropCount = entries.size - maxEntries;
  for (let i = 0; i < dropCount; i += 1) entries.delete(ordered[i][0]);
}

function evaluateDedupeEntry(entry, currentTurn) {
  if (!entry) return true;
  if (entry.turn === currentTurn) return false;
  if (!entry.workedSince && currentTurn <= entry.turn + 1) {
    entry.turn = Math.max(entry.turn, currentTurn);
    return false;
  }
  return currentTurn > entry.turn;
}

export function createDedupeStore(initialState = null, maxEntries = MAX_DEDUPE_ENTRIES) {
  const entries = new Map();
  const rawList = Array.isArray(initialState?.entries) ? initialState.entries : [];
  for (const item of rawList) {
    const clean = parseStoredDedupeEntry(item);
    if (clean) entries.set(dedupeKey(clean.address, clean.messageId), clean);
  }
  pruneDedupeMap(entries, maxEntries);

  return {
    markTerminalWorked(address) {
      const cleanAddr = normalizeAddress(address);
      if (!cleanAddr) return;
      for (const entry of entries.values()) {
        if (entry.address === cleanAddr) entry.workedSince = true;
      }
    },
    shouldRecord(address, messageId, currentTurn) {
      const cleanAddr = normalizeAddress(address);
      const id = parsePositiveInt(messageId);
      if (!cleanAddr || id === null) return false;
      return evaluateDedupeEntry(entries.get(dedupeKey(cleanAddr, id)), parseNonNegInt(currentTurn, 0));
    },
    record(address, messageId, currentTurn, nowMs = Date.now()) {
      const cleanAddr = normalizeAddress(address);
      const id = parsePositiveInt(messageId);
      if (!cleanAddr || id === null) return false;
      entries.set(dedupeKey(cleanAddr, id), {
        address: cleanAddr,
        messageId: id,
        turn: parseNonNegInt(currentTurn, 0),
        workedSince: false,
        recordedAtMs: parseNonNegInt(nowMs, 0),
      });
      pruneDedupeMap(entries, maxEntries);
      return true;
    },
    seedBaseline(address, messageIds, currentTurn, recordedAtMs = 0) {
      const cleanAddr = normalizeAddress(address);
      if (!cleanAddr || !Array.isArray(messageIds)) return 0;
      const turn = parseNonNegInt(currentTurn, 0);
      const stamp = parseNonNegInt(recordedAtMs, 0);
      let added = 0;
      for (const rawId of messageIds) {
        const id = parsePositiveInt(rawId);
        if (id === null) continue;
        const key = dedupeKey(cleanAddr, id);
        if (entries.has(key)) continue;
        entries.set(key, { address: cleanAddr, messageId: id, turn, workedSince: false, recordedAtMs: stamp });
        added += 1;
      }
      pruneDedupeMap(entries, maxEntries);
      return added;
    },
    size() {
      return entries.size;
    },
    serialize() {
      return { schemaVersion: 1, entries: [...entries.values()] };
    },
  };
}

function isNonSelfPeerMessage(msg, selfAgentLower) {
  if (parsePositiveInt(msg?.id) === null) return false;
  const from = normLower(msg?.from);
  return !from || from !== selfAgentLower;
}

function shouldUseActionableBucket(enforceGate, opts) {
  if (!enforceGate) return true;
  return Boolean(opts.dispatchAll || opts.herdrFyiSubmit);
}

function resolveAllowedSenders(wsConfig, opts) {
  if (Array.isArray(opts.allowFrom) && opts.allowFrom.length > 0) return opts.allowFrom;
  return wsConfig?.dispatchAllowedFrom;
}

export function selectDeliverableMessages(messages, wsConfig, opts = {}) {
  const classified = classifyInbox(messages);
  const enforceGate = Boolean(opts.herdrSubmit);
  const base = shouldUseActionableBucket(enforceGate, opts) ? classified.sessionActionable : classified.highOrUnacked;
  const selfLower = normLower(wsConfig?.agent);
  const peerOnly = base.filter((m) => isNonSelfPeerMessage(m, selfLower));
  if (!enforceGate) return peerOnly;
  const allowedFrom = resolveAllowedSenders(wsConfig, opts);
  const requireTag = opts.requireTag || wsConfig?.dispatchRequireTag || "";
  return applyExecutionGate(peerOnly, { allowedFrom, requireTag });
}

function parseIsoString(ts) {
  if (typeof ts !== "string") return "";
  const trimmed = ts.trim();
  if (!trimmed) return "";
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
}

function formatIsoTimestamp(ts) {
  const fromStr = parseIsoString(ts);
  if (fromStr) return fromStr;
  if (typeof ts === "number" && Number.isFinite(ts)) return new Date(ts).toISOString();
  return new Date().toISOString();
}

export function buildShadowRecord({ ts, address, messageId, state, decision = "would_deliver" }) {
  const cleanAddr = normalizeAddress(address);
  const id = parsePositiveInt(messageId);
  const cleanState = normLower(state);
  const cleanDecision = normLower(decision);
  if (!cleanAddr || id === null) return null;
  if (!ALLOWED_SHADOW_STATES.has(cleanState) || !ALLOWED_SHADOW_DECISIONS.has(cleanDecision)) return null;
  return {
    ts: formatIsoTimestamp(ts),
    address: cleanAddr,
    message_id: id,
    state: cleanState,
    decision: cleanDecision,
  };
}
