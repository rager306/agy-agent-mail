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
import { DEFAULT_HC_BIN, SAFE_HC_TERMINAL_NAME_RE } from "./mail-config.mjs";
import { normalizeWorkspacePath, resolveGitWorktreeParent } from "./mail-lib.mjs";
import { execSyncSafe } from "./watcher-state.mjs";

const HC_STATUS_LABELS = {
  working: "HC_WORKING",
  blocked: "HC_BLOCKED",
  idle: "HC_IDLE",
  done: "HC_IDLE",
  error: "HC_ERROR",
  exited: "HC_EXITED",
};
const KIND_ALIASES = { agy: "agy", antigravity: "agy", omp: "omp", "oh-my-pi": "omp", pi: "omp" };
const HC_IDLE_STATES = new Set(["idle", "done"]);
const HC_BUSY_STATES = new Set(["working", "blocked"]);
const SHELL_PROC_NAMES = new Set(["bash", "sh", "zsh", "fish", "dash", "pwsh", "powershell", "cmd"]);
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

export function probeHcTerminalDetail(opts = {}) {
  const target = String(opts.target || "").trim();
  if (!target) return { ok: false, error: "missing_target", terminal: null };
  const res = runHcCmd(opts.spawnImpl, {
    hcBin: opts.hcBin,
    args: ["get", target, "--json"],
    cwd: opts.cwd,
    timeout: 5_000,
  });
  if (isSpawnFail(res)) return { ok: false, error: "hc_get_failed", terminal: null };
  const terminal = parseHcGetJson(res.stdout);
  return terminal ? { ok: true, terminal } : { ok: false, error: "hc_invalid_json", terminal: null };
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

export function getHcTargetRef(term) {
  const name = String(term?.name || "").trim();
  return name || String(term?.address || "").trim();
}

function detectKindFromName(rawName) {
  return KIND_ALIASES[normalizeLower(rawName)] || "";
}

function collectAgentKindCandidates(detail, fallbackKind) {
  const statusApp = detail?.status ? detail.status.app : "";
  const fgName = detail?.foreground ? detail.foreground.name : "";
  const argv0 = Array.isArray(detail?.argv) ? detail.argv[0] : "";
  return [statusApp, fgName, argv0, fallbackKind];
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

function buildStatusResult(agentStatus, agentKind, reported) {
  return {
    agentStatus,
    agentKind,
    reported,
    runState: formatHcRunState(agentStatus),
    idle: HC_IDLE_STATES.has(agentStatus),
    busy: HC_BUSY_STATES.has(agentStatus),
  };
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
