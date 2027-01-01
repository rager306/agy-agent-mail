/**
 * Zero-dependency `herdr-core` (`hc`) surface adapter for `agy-agent-mail`.
 *
 * Security invariants:
 * - Strictly invokes `herdr-core` / `hc` with `shell: false` (never probes
 *   undocumented sockets or daemons).
 * - Maps OSC 7501 `status` states (`working`, `blocked`, `idle`, `done`, `error`)
 *   and falls back to `hc read --lines 18` screen checks when `reported === false`.
 * - Reads RSS/swap/uptime from `foreground.pid` / `pid` via `/proc/<pid>/status`.
 */

import { spawnSync } from "node:child_process";
import { hasOmpBusyScreen, hasOmpBusyTitle, isOmpHerdrAgent, readProcessMetrics } from "./cli-surface.mjs";
import { DEFAULT_HC_BIN, normalizeHcLabelValue, SAFE_HC_TERMINAL_NAME_RE } from "./mail-config.mjs";
import { normalizeWorkspacePath, resolveGitWorktreeParent } from "./mail-lib.mjs";
import { execSyncSafe } from "./watcher-state.mjs";

const HC_STATUS_LABELS = {
  working: "HC_WORKING",
  blocked: "HC_BLOCKED",
  idle: "HC_IDLE",
  done: "HC_IDLE",
  error: "HC_ERROR",
  exited: "HC_EXITED",
  recycle_locked: "HC_RECYCLE_LOCKED",
};
const KIND_ALIASES = { agy: "agy", antigravity: "agy", omp: "omp", "oh-my-pi": "omp", pi: "omp" };
const HC_IDLE_STATES = new Set(["idle", "done"]);
const HC_BUSY_STATES = new Set(["working", "blocked"]);
export const HC_PRESERVED_LABEL_KEYS = Object.freeze(["agent", "tier", "factory", "herdr.space", "herdr.tab"]);
export const HC_RECYCLE_LOCK_LABEL = "recycle_lock";
export const HC_CONV_LABEL = "agy.conv";
export const SAFE_HC_CONV_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{7,127}$/;
const HC_PRESERVED_LABEL_SET = new Set(HC_PRESERVED_LABEL_KEYS);
const HC_SPACE_LABEL_KEYS = new Set(["herdr.space", "herdr.tab"]);
const SHELL_PROC_NAMES = new Set(["bash", "sh", "zsh", "fish", "dash", "pwsh", "powershell", "cmd"]);
const JS_RUNTIME_NAMES = new Set(["node", "bun", "deno"]);
const HC_NOT_FOUND_RE = /\bnot[_ ]found\b|\bno\s+(?:such\s+)?terminal\b|\bunknown\s+terminal\b/i;
const OMP_ARGV_RE = /(?:^|[/\\])(?:omp|oh-my-pi)(?:\.exe|\.js|\.mjs|\.cjs)?$/i;
const AGY_ARGV_RE = /(?:^|[/\\])(?:agy|antigravity)(?:\.exe|\.js|\.mjs|\.cjs)?$/i;
const ACTIVE_SCREEN_MARKERS = [
  "esc Close",
  "esc to cancel",
  "Enter to select",
  "Do you want to",
  "Allow once",
  "Allow always",
  "Yes, allow",
  "Running (",
  "Thinking...",
];

function normalizeLower(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase();
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(String(raw || "").trim());
  } catch {
    return null;
  }
}

function isSpawnFail(res) {
  return Boolean(res?.error) || res?.status !== 0;
}

export function normalizeHcLaunchName(raw, fallback = "worker") {
  const cleaned = normalizeLower(raw)
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned && SAFE_HC_TERMINAL_NAME_RE.test(cleaned) ? cleaned : fallback;
}

function runHcOnce(spawnFn, bin, spec) {
  return execSyncSafe(spawnFn, {
    bin,
    args: spec.args,
    cwd: spec.cwd || process.cwd(),
    timeout: spec.timeout ?? 5_000,
  });
}

export function runHcCmd(spawnImpl, spec) {
  const spawnFn = spawnImpl ?? spawnSync;
  const primary = spec.hcBin || DEFAULT_HC_BIN;
  const res = runHcOnce(spawnFn, primary, spec);
  if (primary === DEFAULT_HC_BIN && res?.error?.code === "ENOENT") {
    return runHcOnce(spawnFn, "hc", spec);
  }
  return res;
}

export function parseHcLsJson(stdout) {
  const parsed = parseJsonSafe(stdout);
  if (Array.isArray(parsed)) return parsed;
  return Array.isArray(parsed?.terminals) ? parsed.terminals : [];
}

export function parseHcGetJson(stdout) {
  const parsed = parseJsonSafe(stdout);
  if (!parsed || typeof parsed !== "object") return null;
  return Array.isArray(parsed) ? null : parsed;
}

export function formatHcRunState(agentStatus) {
  return HC_STATUS_LABELS[normalizeLower(agentStatus)] || "HC_OPEN";
}

export function probeHcSnapshot(opts = {}) {
  const res = runHcCmd(opts.spawnImpl, { hcBin: opts.hcBin, args: ["ls", "--json"], cwd: opts.cwd, timeout: 5_000 });
  if (isSpawnFail(res)) return { ok: false, error: "hc_unavailable", terminals: [] };
  return { ok: true, terminals: parseHcLsJson(res.stdout) };
}

function isHcNotFoundFailure(res) {
  const combined = `${String(res?.stdout || "")}\n${String(res?.stderr || "")}`;
  return HC_NOT_FOUND_RE.test(combined);
}

export function probeHcTerminalDetail(opts = {}) {
  const target = String(opts.target || "").trim();
  if (!target) return { ok: false, notFound: false, error: "missing_target", terminal: null };
  const res = runHcCmd(opts.spawnImpl, {
    hcBin: opts.hcBin,
    args: ["get", target, "--json"],
    cwd: opts.cwd,
    timeout: 5_000,
  });
  if (isSpawnFail(res)) {
    const notFound = isHcNotFoundFailure(res);
    return { ok: false, notFound, error: notFound ? "hc_not_found" : "hc_get_failed", terminal: null };
  }
  const terminal = parseHcGetJson(res.stdout);
  return terminal
    ? { ok: true, notFound: false, terminal }
    : { ok: false, notFound: false, error: "hc_invalid_json", terminal: null };
}

function hasGenericActiveMarker(screenText) {
  const tail = String(screenText || "")
    .split(/\r?\n/)
    .map((ln) => ln.trim())
    .filter(Boolean)
    .slice(-10)
    .join("\n");
  return ACTIVE_SCREEN_MARKERS.find((m) => tail.includes(m)) || "";
}

function classifyScreenText(text, agentKind) {
  if (isOmpHerdrAgent(agentKind)) return { ok: true, ...hasOmpBusyScreen(text), text };
  const marker = hasGenericActiveMarker(text);
  return { ok: true, busy: Boolean(marker), signal: marker, text };
}

export function probeHcTerminalScreen(opts = {}) {
  const target = String(opts.target || "").trim();
  if (!target) return { ok: false, busy: false, signal: "", text: "" };
  const res = runHcCmd(opts.spawnImpl, {
    hcBin: opts.hcBin,
    args: ["read", "--lines", String(opts.lines ?? 18), target],
    cwd: opts.cwd,
    timeout: 4_000,
  });
  if (isSpawnFail(res)) return { ok: false, busy: false, signal: "", text: "" };
  return classifyScreenText(String(res.stdout || ""), opts.agentKind);
}

function isRootDir(normPath) {
  return normPath === "/" || /^[a-z]:$/i.test(normPath);
}

function isNestedDir(termDir, workspaceDir) {
  if (isRootDir(termDir) || isRootDir(workspaceDir)) return false;
  return termDir.startsWith(`${workspaceDir}/`);
}

function collectTermDirs(term, platform) {
  const fgCwd = term?.foreground ? term.foreground.cwd : "";
  return [fgCwd, term?.cwd].map((d) => normalizeWorkspacePath(String(d || ""), platform)).filter(Boolean);
}

function buildTargetDirs(workspaceDir, platform) {
  return [workspaceDir, resolveGitWorktreeParent(workspaceDir)]
    .map((d) => normalizeWorkspacePath(String(d || ""), platform))
    .filter(Boolean);
}

function isLiveTerminal(term) {
  const st = normalizeLower(term?.state);
  return !st || st === "live";
}

function matchesTerminalName(term, preferredName) {
  if (!preferredName) return false;
  return String(term?.name || "").trim() === preferredName || String(term?.address || "").trim() === preferredName;
}

function findTerminalsByCwd(liveTerms, workspaceDir, platform) {
  const targets = buildTargetDirs(workspaceDir, platform);
  if (targets.length === 0) return [];
  const exact = [];
  const nested = [];
  for (const term of liveTerms) {
    const dirs = collectTermDirs(term, platform);
    if (dirs.some((d) => targets.includes(d))) exact.push(term);
    else if (dirs.some((d) => targets.some((t) => isNestedDir(d, t)))) nested.push(term);
  }
  return exact.length > 0 ? exact : nested;
}

export function matchHcWorkspaceTerminal(snapshot, workspaceDir, platform = process.platform, preferredName = "") {
  if (!snapshot?.ok) return { available: false, status: "HC_UNAVAILABLE", terminal: null };
  const live = snapshot.terminals.filter(isLiveTerminal);
  const cleanName = String(preferredName || "").trim();
  const byName = cleanName ? live.find((t) => matchesTerminalName(t, cleanName)) : null;
  if (byName) return { available: true, status: "HC_MATCHED", terminal: byName };
  const byDir = findTerminalsByCwd(live, workspaceDir, platform);
  return byDir.length > 0
    ? { available: true, status: "HC_MATCHED", terminal: byDir[0] }
    : { available: true, status: "HC_NONE", terminal: null };
}

function findArrayHcLabelValue(rawLabels, prefix) {
  let found = "";
  for (const item of rawLabels) {
    const text = String(item ?? "");
    if (text.startsWith(prefix)) found = text.slice(prefix.length).trim();
  }
  return found;
}

function findObjectHcLabelValue(rawLabels, targetKey) {
  const raw = rawLabels[targetKey];
  return raw == null ? "" : String(raw).trim();
}

function findRawHcLabelValue(rawLabels, targetKey) {
  if (!rawLabels || typeof rawLabels !== "object") return "";
  return Array.isArray(rawLabels)
    ? findArrayHcLabelValue(rawLabels, `${targetKey}=`)
    : findObjectHcLabelValue(rawLabels, targetKey);
}

export function readHcRecycleLock(detail) {
  return findRawHcLabelValue(detail?.labels, HC_RECYCLE_LOCK_LABEL);
}

/**
 * Strictly validate an `agy.conv` label value before passing it to `agy`/`omp`.
 * Rejects leading dashes, traversal sequences, whitespace, and shell metacharacters.
 * @param {unknown} raw
 * @returns {{ valid: boolean, value: string, malformed: boolean }}
 */
export function validateHcConversationId(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return { valid: false, value: "", malformed: false };
  if (trimmed.includes("..") || !SAFE_HC_CONV_ID_RE.test(trimmed)) {
    return { valid: false, value: "", malformed: true };
  }
  return { valid: true, value: trimmed, malformed: false };
}

/**
 * Read and strictly validate the local `agy.conv` label on an `hc` terminal.
 * Emits a redacted stderr warning when a malformed value is encountered and
 * falls back fail-closed (`valid: false`, `value: ""`).
 * @param {any} detail
 * @param {{ target?: string, stderr?: { write: Function } | null, warn?: boolean }} [opts]
 * @returns {{ valid: boolean, value: string, malformed: boolean }}
 */
export function readHcConversationLabel(detail, opts = {}) {
  const raw = findRawHcLabelValue(detail?.labels, HC_CONV_LABEL);
  const res = validateHcConversationId(raw);
  if (res.malformed && opts.warn !== false) {
    const stream = opts.stderr ?? process.stderr;
    const ref = String(opts.target || getHcTargetRef(detail) || "unknown").slice(0, 64);
    try {
      stream?.write(
        `Warning: ignoring malformed ${HC_CONV_LABEL} label on hc terminal "${ref}" (length=${raw.length}); falling back to configured bootResumeMode.\n`,
      );
    } catch {
      // fail open on closed stderr
    }
  }
  return res;
}

export function isHcRecycleLocked(detail) {
  return readHcRecycleLock(detail).length > 0;
}

export function matchesHcTerminalName(term, preferredName) {
  const cleanName = String(preferredName || "").trim();
  return Boolean(cleanName) && matchesTerminalName(term, cleanName);
}

function buildPreferredLockResult(detail, cleanName) {
  const recycleLock = readHcRecycleLock(detail);
  return recycleLock ? { target: getHcTargetRef(detail) || cleanName, detail, recycleLock } : null;
}

export function probePreferredHcRecycleLock({ hcBin, targetName, cwd, spawnImpl }) {
  const cleanName = String(targetName || "").trim();
  if (!cleanName) return null;
  const detailRes = probeHcTerminalDetail({ hcBin, target: cleanName, cwd, spawnImpl });
  return detailRes.ok ? buildPreferredLockResult(detailRes.terminal, cleanName) : null;
}

function pickLockedTerminal(locked, workspaceDir, platform, preferredName) {
  const byName = locked.find((t) => matchesHcTerminalName(t, preferredName));
  if (byName) return byName;
  const byDir = findTerminalsByCwd(locked, workspaceDir, platform);
  return byDir[0] || null;
}

export function findRecycleLockedHcTerminal(snapshot, workspaceDir, platform = process.platform, preferredName = "") {
  if (!snapshot?.ok || !Array.isArray(snapshot.terminals)) return null;
  const locked = snapshot.terminals.filter(isHcRecycleLocked);
  return locked.length > 0 ? pickLockedTerminal(locked, workspaceDir, platform, preferredName) : null;
}

export function getHcTargetRef(term) {
  const name = String(term?.name || "").trim();
  return name || String(term?.address || "").trim();
}

function stripBinaryName(rawName) {
  return normalizeLower(rawName)
    .replace(/^.*[/\\]/, "")
    .replace(/\.exe$/i, "");
}

function detectKindFromName(rawName) {
  return KIND_ALIASES[stripBinaryName(rawName)] || "";
}

function detectKindFromWrapperArgv(argv) {
  if (!Array.isArray(argv) || argv.length < 2) return "";
  if (!JS_RUNTIME_NAMES.has(stripBinaryName(argv[0]))) return "";
  const rest = argv.slice(1).map((x) => String(x || ""));
  if (rest.some((arg) => OMP_ARGV_RE.test(arg))) return "omp";
  return rest.some((arg) => AGY_ARGV_RE.test(arg)) ? "agy" : "";
}

function collectAgentKindCandidates(detail, fallbackKind) {
  const statusApp = detail?.status ? detail.status.app : "";
  const fgName = detail?.foreground ? detail.foreground.name : "";
  const argv0 = Array.isArray(detail?.argv) ? detail.argv[0] : "";
  return [statusApp, fgName, argv0, detectKindFromWrapperArgv(detail?.argv), fallbackKind];
}

export function detectHcAgentKind(detail, fallbackKind = "") {
  for (const cand of collectAgentKindCandidates(detail, fallbackKind)) {
    const kind = detectKindFromName(cand);
    if (kind) return kind;
  }
  return "";
}

function isPlainShellForeground(detail) {
  const fg = normalizeLower(detail?.foreground ? detail.foreground.name : "");
  return Boolean(fg) && SHELL_PROC_NAMES.has(fg);
}

function buildStatusResult(agentStatus, agentKind, reported, extra = null) {
  const res = {
    agentStatus,
    agentKind,
    reported,
    runState: formatHcRunState(agentStatus),
    idle: HC_IDLE_STATES.has(agentStatus),
    busy: HC_BUSY_STATES.has(agentStatus),
    recycleLocked: agentStatus === "recycle_locked",
  };
  if (extra?.recycleLock) res.recycleLock = extra.recycleLock;
  return res;
}

function resolveUnreportedHcStatus(detail, opts, agentKind) {
  if (isPlainShellForeground(detail)) return buildStatusResult("", "", false);
  const titlePane = { agent: agentKind || "omp", terminal_title_stripped: detail?.title || "" };
  if (isOmpHerdrAgent(agentKind) && hasOmpBusyTitle(titlePane)) {
    return buildStatusResult("working", agentKind, false);
  }
  const screen = probeHcTerminalScreen({
    hcBin: opts.hcBin,
    target: getHcTargetRef(detail),
    lines: 18,
    cwd: opts.cwd,
    spawnImpl: opts.spawnImpl,
    agentKind: agentKind || "omp",
  });
  return buildStatusResult(screen.busy ? "working" : "idle", agentKind, false);
}

function isExitedDetail(detail) {
  const st = normalizeLower(detail?.state);
  return Boolean(st) && st !== "live";
}

function readReportedState(detail) {
  if (detail?.reported !== true || !detail.status) return "";
  return normalizeLower(detail.status.state);
}

export function resolveHcTerminalStatus(detail, opts = {}) {
  const agentKind = detectHcAgentKind(detail, opts.agentKind || "");
  const recycleLock = readHcRecycleLock(detail);
  if (recycleLock) {
    return buildStatusResult("recycle_locked", agentKind, Boolean(detail?.reported), { recycleLock });
  }
  if (isExitedDetail(detail)) return buildStatusResult("exited", agentKind, Boolean(detail?.reported));
  const reportedState = readReportedState(detail);
  if (reportedState) return buildStatusResult(reportedState, agentKind, true);
  return resolveUnreportedHcStatus(detail, opts, agentKind);
}

function readPositivePid(val) {
  const n = Number.parseInt(String(val ?? ""), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function extractTerminalPid(detail) {
  const fgPid = detail?.foreground ? readPositivePid(detail.foreground.pid) : null;
  return fgPid ?? readPositivePid(detail?.pid);
}

export function probeHcProcessMetrics(detail, opts = {}) {
  const pid = extractTerminalPid(detail);
  if (!pid) return { pid: null, rssMiB: null, swapMiB: null, uptimeSec: null };
  const m =
    typeof opts.procReader === "function"
      ? opts.procReader(pid) || {}
      : readProcessMetrics(pid, { platform: opts.platform, spawnImpl: opts.spawnImpl });
  return { pid, rssMiB: m.rssMiB ?? null, swapMiB: m.swapMiB ?? null, uptimeSec: m.uptimeSec ?? null };
}

function addPreservedLabel(out, rawKey, rawVal) {
  const key = String(rawKey ?? "").trim();
  const val = HC_PRESERVED_LABEL_SET.has(key) ? normalizeHcLabelValue(rawVal) : "";
  if (val) out[key] = val;
}

function addLabelPairString(out, item) {
  const text = String(item ?? "");
  const eqIdx = text.indexOf("=");
  if (eqIdx > 0) addPreservedLabel(out, text.slice(0, eqIdx), text.slice(eqIdx + 1));
}

function extractLabelsFromObject(rawLabels, out) {
  for (const [key, val] of Object.entries(rawLabels)) addPreservedLabel(out, key, val);
}

export function extractHcLabels(rawLabels) {
  const out = {};
  if (!rawLabels || typeof rawLabels !== "object") return out;
  if (Array.isArray(rawLabels)) {
    for (const item of rawLabels) addLabelPairString(out, item);
    return out;
  }
  extractLabelsFromObject(rawLabels, out);
  return out;
}

function copyNonSpaceLabel(out, key, val) {
  if (!HC_SPACE_LABEL_KEYS.has(key)) addPreservedLabel(out, key, val);
}

export function stripHcSpaceLabels(labels) {
  const out = {};
  if (!labels || typeof labels !== "object") return out;
  for (const [key, val] of Object.entries(labels)) copyNonSpaceLabel(out, key, val);
  return out;
}

function applySpaceLabels(merged, wsConfig) {
  addPreservedLabel(merged, "herdr.space", wsConfig?.hcSpace);
  addPreservedLabel(merged, "herdr.tab", wsConfig?.hcTab);
  return merged;
}

export function buildHcWorkspaceLabels({
  existingLabels = null,
  wsConfig = null,
  bootTier = "",
  includeSpaceLabels = true,
} = {}) {
  const merged = extractHcLabels(existingLabels);
  addPreservedLabel(merged, "agent", wsConfig?.agent);
  addPreservedLabel(merged, "tier", bootTier || wsConfig?.bootTier);
  addPreservedLabel(merged, "factory", wsConfig?.factoryId);
  return includeSpaceLabels === false ? stripHcSpaceLabels(merged) : applySpaceLabels(merged, wsConfig);
}

function appendPreservedLabelArgs(argv, labels) {
  for (const key of HC_PRESERVED_LABEL_KEYS) {
    const val = normalizeHcLabelValue(labels?.[key]);
    if (val) argv.push("--label", `${key}=${val}`);
  }
}

function appendExtraArgs(argv, extraArgs) {
  if (Array.isArray(extraArgs)) argv.push(...extraArgs);
}

export function buildHcRunArgv({ name, cwd, agentKind, extraArgs = [], keep = false, labels = null }) {
  const argv = ["run", "--bg", "--no-parent", "--outlive-parent"];
  if (keep) argv.push("--keep");
  argv.push("--name", name, "--cwd", cwd);
  appendPreservedLabelArgs(argv, labels);
  argv.push("--", agentKind);
  appendExtraArgs(argv, extraArgs);
  return argv;
}

export function isHcTerminalExited(detailRes) {
  if (detailRes?.notFound === true) return true;
  return Boolean(detailRes?.ok) && isExitedDetail(detailRes.terminal);
}

function hasBusyAgentTitle(detail) {
  return hasOmpBusyTitle({ agent: "omp", terminal_title_stripped: detail?.title || "" });
}

function isUnreportedLiveShell(detail) {
  return isLiveTerminal(detail) && !readReportedState(detail) && isPlainShellForeground(detail);
}

export function isBareShellHcTerminal(detail) {
  if (!detail || typeof detail !== "object") return false;
  if (isHcRecycleLocked(detail)) return false;
  return isUnreportedLiveShell(detail) && !detectHcAgentKind(detail) && !hasBusyAgentTitle(detail);
}
