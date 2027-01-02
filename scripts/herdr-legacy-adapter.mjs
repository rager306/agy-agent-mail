/**
 * Stage 1 lazy-loaded legacy `herdr` 0.9.5 (`cli-herdr` / `--mode herdr`) adapter.
 *
 * Isolates all legacy `herdr` CLI probing, pane matching, staging/submitting,
 * Wake-on-Mail autostart, and idle-only recycle logic in one module loaded only
 * when `surface: "cli-herdr"` or `--mode herdr` is active. Emits one bounded
 * deprecation warning per process while keeping existing `cli-herdr` behavior intact.
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import {
  buildHerdrSessionArgs,
  DEFAULT_RSS_WARN_MIB,
  formatRssCell,
  hasOmpBusyScreen,
  isOmpHerdrAgent,
  isUnsupportedWinCmdShim,
  parseHerdrSessionList,
  readProcessMetrics,
  resolveHerdrAgentStatus,
} from "./cli-surface.mjs";
import {
  normalizeWorkspacePath,
  redactSecretsSingleLine,
  resolveGitWorktreeParent,
  sanitizeSingleLine,
} from "./mail-lib.mjs";
import {
  buildDispatchPrompt,
  buildHerdrFyiPrompt,
  isAutonomousGoBatch,
  isFyiOnlyBatch,
  summarizeMessage,
} from "./watcher-args.mjs";
import { attemptHerdrAutostart } from "./watcher-herdr-autostart.mjs";
import { checkRateLimit, emitNotifyResult, execSyncSafe, saveWatcherState } from "./watcher-state.mjs";

export const HERDR_DEPRECATION_MESSAGE =
  "Deprecation warning: legacy herdr 0.9.5 (surface: cli-herdr / --mode herdr) is deprecated and will be removed in the next major release. Migrate to herdr-core (surface: cli-hc / --mode hc), or pin agy-agent-mail 1.10.x and workflow-hygiene 2.26.x to keep legacy TUI support.";

let deprecationWarned = false;

export function resetHerdrDeprecationWarningForTest() {
  deprecationWarned = false;
}

export function emitHerdrDeprecationWarning(opts = {}) {
  if (deprecationWarned) return "";
  deprecationWarned = true;
  const stream = opts.stderr ?? process.stderr;
  try {
    stream?.write(`${HERDR_DEPRECATION_MESSAGE}\n`);
  } catch {
    // fail open on closed stderr
  }
  return HERDR_DEPRECATION_MESSAGE;
}

const HERDR_IDLE_STATUSES = new Set(["idle", "done"]);
const HERDR_BUSY_STATUSES = new Set(["working", "blocked"]);
const HERDR_STATUS_LABELS = {
  working: "HERDR_WORKING",
  blocked: "HERDR_BLOCKED",
  idle: "HERDR_IDLE",
  done: "HERDR_DONE",
};
const HERDR_SUCCESS_META = {
  stage: { event: "agent_mail_herdr_staged", status: "herdr_staged" },
  submit: { event: "agent_mail_herdr_submitted", status: "herdr_submitted" },
  fyi_submit: { event: "agent_mail_herdr_fyi_submitted", status: "herdr_fyi_submitted" },
};
const AGY_PROC_NAME_RE = /^agy(?:\.exe)?$/i;
const OMP_PROC_NAME_RE = /^(?:omp|oh-my-pi)(?:\.exe)?$/i;
const PI_PROC_NAME_RE = /^pi(?:\.exe)?$/i;
const JS_RUNTIME_PROC_RE = /^(?:bun|node)(?:\.exe)?$/i;
const OMP_CMDLINE_MARKER_RE = /(?:^|[\s/\\])(?:omp|oh-my-pi)(?:\.(?:m?js|cjs|ts|exe))?(?:$|[\s])/i;
const FAILED_PANE_PROC = { ok: false, agentFound: false, agentKind: "", agyFound: false, ompFound: false };

function firstVal(...vals) {
  for (const v of vals) {
    if (v) return v;
  }
  return "";
}

function isSpawnFailure(res) {
  return Boolean(res?.error) || res?.status !== 0;
}

function isRunFailure(run) {
  return Boolean(run?.error || run?.signal) || run?.status !== 0;
}

function formatRunTail(run, maxLen = 240) {
  return redactSecretsSingleLine(run?.stderr || run?.error?.message || "", maxLen, { tail: true });
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(String(raw || "").trim());
  } catch {
    return null;
  }
}

function parsePositiveIntOrNull(raw) {
  const n = Number.parseInt(String(raw ?? "").trim(), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function normalizeLower(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase();
}

function extractResultArray(parsed, key) {
  if (Array.isArray(parsed?.result?.[key])) return parsed.result[key];
  return Array.isArray(parsed?.[key]) ? parsed[key] : [];
}

function readPaneId(item) {
  if (!item || typeof item !== "object") return "";
  return String(item.pane_id || item.paneId || item.id || "").trim();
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
  return isSpawnFailure(res) ? [] : parseHerdrSessionList(res.stdout);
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

function probeNamedSessionResult(spawnImpl, herdrBin, explicitSession, cwd) {
  const single = probeSingleHerdrSession(spawnImpl, herdrBin, explicitSession, cwd);
  return single.ok
    ? { ok: true, panes: single.panes, sessions: [explicitSession] }
    : { ok: false, error: "herdr_unavailable", panes: [] };
}

export function probeHerdrSnapshot(opts = {}) {
  emitHerdrDeprecationWarning({ stderr: opts.stderr });
  const spawnImpl = opts.spawnImpl ?? spawnSync;
  const herdrBin = opts.herdrBin || "herdr";
  const cwd = opts.cwd || process.cwd();
  const explicitSession = String(opts.herdrSession || "").trim();
  if (explicitSession) return probeNamedSessionResult(spawnImpl, herdrBin, explicitSession, cwd);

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

export function probeOmpPaneScreenBusy(opts = {}) {
  const paneId = String(opts.paneId || "").trim();
  if (!paneId) return { ok: false, busy: false, signal: "" };
  const args = buildHerdrSessionArgs(opts.herdrSession || "", [
    "pane",
    "read",
    "--source",
    "detection",
    "--lines",
    "12",
    paneId,
  ]);
  const res = execSyncSafe(opts.spawnImpl ?? spawnSync, {
    bin: opts.herdrBin || "herdr",
    args,
    cwd: opts.cwd || process.cwd(),
    timeout: 3_000,
  });
  return isSpawnFailure(res) ? { ok: false, busy: false, signal: "" } : { ok: true, ...hasOmpBusyScreen(res.stdout) };
}

function scoreHerdrPanePriority(pane) {
  const st = resolveHerdrAgentStatus(pane);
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
  const agentStatus = resolveHerdrAgentStatus(pane);
  return {
    available: true,
    pane,
    paneId: pane.pane_id,
    herdrSession: String(pane.herdr_session || "").trim(),
    agentKind: normalizeLower(pane.agent),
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

function readFirstArgBasename(proc) {
  const firstArg = Array.isArray(proc.argv) ? String(proc.argv[0] || "").trim() : "";
  return firstArg ? path.basename(firstArg) : "";
}

function matchesProcName(proc, re) {
  return re.test(String(proc.name || "").trim()) || re.test(readFirstArgBasename(proc));
}

function readProcCommandLine(proc) {
  const cmdline = String(proc.cmdline || "").trim();
  return cmdline || (Array.isArray(proc.argv) ? proc.argv.join(" ") : "");
}

function isJsRuntimeOmp(proc) {
  return matchesProcName(proc, JS_RUNTIME_PROC_RE) && OMP_CMDLINE_MARKER_RE.test(readProcCommandLine(proc));
}

function isOmpForegroundProc(proc, expectedKind) {
  if (matchesProcName(proc, OMP_PROC_NAME_RE) || isJsRuntimeOmp(proc)) return true;
  return isOmpHerdrAgent(expectedKind) && matchesProcName(proc, PI_PROC_NAME_RE);
}

function classifyHerdrAgentProcess(proc, expectedKind = "") {
  if (!proc || typeof proc !== "object") return "";
  if (matchesProcName(proc, AGY_PROC_NAME_RE)) return "agy";
  return isOmpForegroundProc(proc, expectedKind) ? "omp" : "";
}

function pickHerdrAgentProcess(procs, preferredKind = "") {
  const targetKind = isOmpHerdrAgent(preferredKind) ? "omp" : normalizeLower(preferredKind);
  const candidates = procs
    .map((proc) => ({ proc, kind: classifyHerdrAgentProcess(proc, targetKind) }))
    .filter((entry) => Boolean(entry.kind));
  if (candidates.length === 0) return null;
  return (targetKind ? candidates.find((c) => c.kind === targetKind) : null) || candidates[0];
}

function buildAgentProcessMetrics(proc, opts) {
  const pid = proc ? parsePositiveIntOrNull(proc.pid) : null;
  if (!pid) return { rssMiB: null, swapMiB: null, uptimeSec: null };
  if (typeof opts.procReader === "function") {
    return opts.procReader(pid) || { rssMiB: null, swapMiB: null, uptimeSec: null };
  }
  return readProcessMetrics(pid, { platform: opts.platform, spawnImpl: opts.spawnImpl });
}

function extractAgentProcessInfo(stdout, preferredKind = "") {
  const parsed = parseJsonSafe(stdout);
  const info = parsed && typeof parsed === "object" ? parsed.result?.process_info : null;
  if (!info || typeof info !== "object") return null;
  const procs = Array.isArray(info.foreground_processes) ? info.foreground_processes : [];
  const matched = pickHerdrAgentProcess(procs, preferredKind);
  return { info, proc: matched ? matched.proc : null, kind: matched ? matched.kind : "" };
}

function formatPaneProcessResult(parsed, opts) {
  const mem = buildAgentProcessMetrics(parsed.proc, opts);
  const proc = parsed.proc;
  return {
    ok: true,
    agentFound: Boolean(proc),
    agentKind: parsed.kind,
    agyFound: parsed.kind === "agy",
    ompFound: parsed.kind === "omp",
    pid: parsePositiveIntOrNull(proc?.pid),
    argv: Array.isArray(proc?.argv) ? proc.argv : [],
    cmdline: String(proc?.cmdline || "").trim(),
    shellPid: parsePositiveIntOrNull(parsed.info.shell_pid),
    rssMiB: mem.rssMiB ?? null,
    swapMiB: mem.swapMiB ?? null,
    uptimeSec: mem.uptimeSec ?? null,
  };
}

export function probeHerdrPaneProcessInfo(opts = {}) {
  const paneId = String(opts.paneId || "").trim();
  if (!paneId) return { ...FAILED_PANE_PROC };
  const res = execSyncSafe(opts.spawnImpl ?? spawnSync, {
    bin: opts.herdrBin || "herdr",
    args: buildHerdrSessionArgs(opts.herdrSession || "", ["pane", "process-info", "--pane", paneId]),
    cwd: opts.cwd || process.cwd(),
    timeout: 4_000,
  });
  if (isSpawnFailure(res)) return { ...FAILED_PANE_PROC };
  const parsed = extractAgentProcessInfo(res.stdout, opts.agentKind || "");
  return parsed ? formatPaneProcessResult(parsed, opts) : { ...FAILED_PANE_PROC };
}

function formatHerdrProcFields(proc, warnMiB) {
  const fields = {
    pid: proc.pid,
    rss_mib: proc.rssMiB,
    swap_mib: proc.swapMiB ?? 0,
    uptime_s: proc.uptimeSec ?? null,
    rss_warn: warnMiB > 0 && proc.rssMiB >= warnMiB,
    rss: formatRssCell(proc.rssMiB, warnMiB),
  };
  if (proc.agentKind) fields.agent_kind = proc.agentKind;
  return fields;
}

function needsOmpScreenCheck(hit, probes) {
  if (!hit.pane || hit.busy) return false;
  return Boolean(probes.herdrProcOpts) && isOmpHerdrAgent(hit.agentKind);
}

function resolveRowRunState(hit, ws, probes, dir) {
  if (!needsOmpScreenCheck(hit, probes)) return hit.status;
  const screen = probeOmpPaneScreenBusy({
    ...probes.herdrProcOpts,
    herdrSession: hit.herdrSession || ws.config.herdrSession || "",
    paneId: hit.paneId,
    cwd: dir,
  });
  return screen.busy ? "HERDR_WORKING" : hit.status;
}

function hasUsableProcRss(proc) {
  if (!proc?.ok || proc.rssMiB === null) return false;
  return Boolean(proc.agentFound || proc.agyFound);
}

function buildHerdrBaseCells(hit, runState) {
  return { active_conv: firstVal(hit.conversationId, hit.paneId, "-"), runState, updated: "-" };
}

function resolveHitSession(hit, ws) {
  return firstVal(hit.herdrSession, ws.config.herdrSession);
}

export function buildHerdrSurfaceCells(ws, probes, platform) {
  const dir = firstVal(ws.config.workspaceDir, ws.workspaceKey);
  const hit = matchHerdrWorkspacePane(probes.herdr, dir, platform, ws.config.herdrSession || "");
  const base = buildHerdrBaseCells(hit, resolveRowRunState(hit, ws, probes, dir));
  if (!hit.pane || !probes.herdrProcOpts) return base;
  const proc = probeHerdrPaneProcessInfo({
    ...probes.herdrProcOpts,
    herdrSession: resolveHitSession(hit, ws),
    paneId: hit.paneId,
    agentKind: hit.agentKind,
    cwd: dir,
    platform,
  });
  const warnMiB = probes.rssWarnMiB ?? DEFAULT_RSS_WARN_MIB;
  return hasUsableProcRss(proc) ? { ...base, ...formatHerdrProcFields(proc, warnMiB) } : base;
}

function isOmpScreenBusyForCandidate(pane, probeCtx) {
  if (!isOmpHerdrAgent(pane?.agent)) return false;
  const check = probeOmpPaneScreenBusy({
    herdrBin: probeCtx.herdrBin,
    herdrSession: String(pane.herdr_session || probeCtx.herdrSession || "").trim(),
    paneId: pane.pane_id,
    cwd: probeCtx.cwd,
    spawnImpl: probeCtx.spawnImpl,
  });
  return check.busy === true;
}

function selectIdleOrReportReason(matched, probeCtx) {
  const fallbackSession = probeCtx?.herdrSession || "";
  const idle = matched
    .filter((p) => HERDR_IDLE_STATUSES.has(resolveHerdrAgentStatus(p)))
    .sort((a, b) => Number(Boolean(b.focused)) - Number(Boolean(a.focused)));

  let ompScreenBusy = false;
  for (const pane of idle) {
    if (isOmpScreenBusyForCandidate(pane, probeCtx)) {
      ompScreenBusy = true;
      continue;
    }
    return { ok: true, pane, herdrSession: String(pane.herdr_session || fallbackSession || "").trim() };
  }
  const busy = ompScreenBusy || matched.some((p) => HERDR_BUSY_STATUSES.has(resolveHerdrAgentStatus(p)));
  return {
    ok: false,
    reason: busy ? "pane_busy" : "no_idle_agent_pane",
    matchedPaneIds: matched.map((p) => p.pane_id),
    matchedPanes: matched,
  };
}

export function findHerdrTargetPane({ herdrBin, herdrSession, herdrPane, cwd, platform, spawnImpl, stderr }) {
  const snapshot = probeHerdrSnapshot({ herdrBin, herdrSession, cwd, spawnImpl, stderr });
  if (!snapshot.ok) return { ok: false, reason: "herdr_unavailable" };
  if (snapshot.panes.length === 0) return { ok: false, reason: "no_matching_pane" };

  const targets = buildTargetDirs(cwd, platform);
  const matched = herdrPane
    ? snapshot.panes.filter((p) => p.pane_id === herdrPane)
    : findMatchingHerdrPanes(snapshot.panes, targets, platform);
  if (matched.length === 0) return { ok: false, reason: "no_matching_pane" };
  return selectIdleOrReportReason(matched, { herdrBin, herdrSession, cwd, spawnImpl });
}

function sendHerdrToastSafe({ herdrBin, herdrSession, cwd, title, body, spawnImpl }) {
  try {
    const res = execSyncSafe(spawnImpl, {
      bin: herdrBin,
      args: buildHerdrSessionArgs(herdrSession, ["notification", "show", title, "--body", body]),
      cwd,
      timeout: 3_000,
    });
    return { sent: !res?.error && res?.status === 0 };
  } catch {
    return { sent: false };
  }
}

function buildHerdrDeferredResult(ctx, reason, extra = {}) {
  return {
    silent: false,
    status: "herdr_deferred",
    output: {
      event: "agent_mail_herdr_deferred",
      reason,
      agent: ctx.config.agent,
      hubProject: ctx.config.hubProject,
      count: ctx.summaries.length,
      ...extra,
      ...ctx.triageExtras,
      messages: ctx.summaries,
    },
    exitCode: 0,
  };
}

async function handleMissingHerdrPane(ctx, reason, extra = {}) {
  if (!ctx.opts.herdrFallbackNotify) return buildHerdrDeferredResult(ctx, reason, extra);
  const fallback = await emitNotifyResult({ ...ctx, fresh: ctx.batch, seenList: ctx.activeSeenList });
  if (fallback.output) {
    fallback.output.herdrFallbackReason = reason;
    Object.assign(fallback.output, extra, ctx.triageExtras);
  }
  return fallback;
}

function buildHerdrCommand({ opts, paneId, promptText, herdrSession = "", isFyi = false }) {
  const action = !opts.herdrSubmit ? "stage" : isFyi ? "fyi_submit" : "submit";
  const subargs = opts.herdrSubmit
    ? ["agent", "prompt", paneId, promptText]
    : ["pane", "send-text", paneId, promptText];
  return { action, argv: buildHerdrSessionArgs(herdrSession, subargs) };
}

function buildHerdrFailureResult({ action, paneId, herdrSession, toast, run, summaries }) {
  const output = {
    event: "agent_mail_herdr_failed",
    action,
    paneId,
    toastSent: toast.sent,
    exitStatus: run?.status ?? null,
    error: formatRunTail(run, 240) || null,
    messages: summaries,
  };
  if (herdrSession) output.herdrSession = herdrSession;
  return { silent: false, status: "herdr_failed", output, exitCode: 1 };
}

function buildHerdrDryRunResult(ctx, paneId, cmd, herdrSession = "") {
  const output = {
    event: "agent_mail_herdr_dry_run",
    action: cmd.action,
    paneId,
    bin: ctx.opts.herdrBin,
    argv: cmd.argv,
    ...ctx.triageExtras,
    messages: ctx.summaries,
  };
  if (cmd.autonomous) output.autonomous = true;
  if (herdrSession) output.herdrSession = herdrSession;
  return { silent: false, status: "dry_run_herdr", output, exitCode: 0 };
}

function persistAndBuildHerdrSuccess(params) {
  const { ctx, paneId, action, autonomous = false, toast, herdrSession = "", autostartMeta = null } = params;
  const isSubmit = ctx.opts.herdrSubmit;
  const nextHistory = isSubmit ? [...ctx.prevDispatches, ctx.now] : ctx.prevDispatches;
  const patch = { seenIds: ctx.nextSeen, dispatchHistory: nextHistory, lastPollTs: ctx.now };
  if (isSubmit) patch.lastDispatchTs = ctx.now;
  saveWatcherState(ctx.statePath, ctx.prev, patch, ctx.lockFence || null);
  const meta = HERDR_SUCCESS_META[action] || HERDR_SUCCESS_META.stage;
  const output = {
    event: meta.event,
    action,
    paneId,
    toastSent: toast.sent,
    ...ctx.triageExtras,
    messages: ctx.summaries,
  };
  if (autonomous) output.autonomous = true;
  if (herdrSession) output.herdrSession = herdrSession;
  if (autostartMeta) output.autostart = autostartMeta;
  return { silent: false, status: meta.status, output, exitCode: 0 };
}

function buildHerdrCmdShimError(herdrBin, summaries) {
  return {
    silent: false,
    status: "herdr_failed",
    output: {
      event: "agent_mail_herdr_failed",
      reason: "unsupported_cmd_shim",
      bin: herdrBin,
      hint: "Pass an .exe binary path to --herdr-bin on Windows (cmd/bat shims are blocked under shell: false).",
      messages: summaries,
    },
    exitCode: 1,
  };
}

function checkHerdrPreconditions(ctx) {
  if (ctx.opts.herdrSubmit) {
    const rl = checkRateLimit({ ...ctx, cooldownMs: ctx.opts.cooldownMs, maxPerHour: ctx.opts.maxPerHour });
    if (rl.limited) return rl.result;
  }
  if (isUnsupportedWinCmdShim(ctx.platform, ctx.opts.herdrBin)) {
    return buildHerdrCmdShimError(ctx.opts.herdrBin, ctx.summaries);
  }
  return null;
}

async function resolveOrWakeHerdrTarget(ctx, target, requestedSession) {
  if (target.ok) return { ok: true, target, autostartMeta: null };
  const wake = await attemptHerdrAutostart(ctx, target, requestedSession, findHerdrTargetPane);
  if (wake.outcome === "woken") return { ok: true, target: wake.target, autostartMeta: wake.autostartMeta };
  if (wake.outcome === "result") return { ok: false, result: wake.result };
  if (wake.outcome === "deferred") {
    return {
      ok: false,
      result: await handleMissingHerdrPane(ctx, wake.reason, { nextAllowedInMs: wake.nextAllowedInMs }),
    };
  }
  const extra = ctx.opts.herdrAutostart && wake.skipReason ? { autostartSkippedReason: wake.skipReason } : {};
  return { ok: false, result: await handleMissingHerdrPane(ctx, target.reason, extra) };
}

function resolveHerdrPromptSpec(opts, config, batch) {
  const isFyi = Boolean(opts.herdrSubmit && opts.herdrFyiSubmit && isFyiOnlyBatch(batch));
  const autonomous = !isFyi && isAutonomousGoBatch(batch, config, opts);
  const promptText = isFyi ? buildHerdrFyiPrompt(config, batch) : buildDispatchPrompt(config, batch, opts);
  return { isFyi, autonomous, promptText };
}

function deliverHerdrCommand({ ctx, paneId, herdrSession, cmd, autostartMeta }) {
  const body = `${ctx.summaries.length} new: ${ctx.summaries.map((m) => `#${m.id} (${m.from})`).join(", ")}`;
  const toast = sendHerdrToastSafe({
    herdrBin: ctx.opts.herdrBin,
    herdrSession,
    cwd: ctx.cwd,
    title: `Agent Mail (${ctx.config.agent})`,
    body,
    spawnImpl: ctx.spawnImpl,
  });
  const run = execSyncSafe(ctx.spawnImpl, { bin: ctx.opts.herdrBin, args: cmd.argv, cwd: ctx.cwd, timeout: 15_000 });
  if (isSpawnFailure(run)) {
    return buildHerdrFailureResult({
      action: cmd.action,
      paneId,
      herdrSession,
      toast,
      run,
      summaries: ctx.summaries,
    });
  }
  return persistAndBuildHerdrSuccess({
    ctx,
    paneId,
    action: cmd.action,
    autonomous: cmd.autonomous === true,
    toast,
    herdrSession,
    autostartMeta,
  });
}

function locateWatcherHerdrTarget(ctx, requestedSession) {
  return findHerdrTargetPane({
    herdrBin: ctx.opts.herdrBin,
    herdrSession: requestedSession,
    herdrPane: ctx.opts.herdrPane,
    cwd: ctx.cwd,
    platform: ctx.platform,
    spawnImpl: ctx.spawnImpl,
    stderr: ctx.deps?.stderr,
  });
}

function dispatchResolvedHerdrTarget(ctx, resolved, requestedSession) {
  const paneId = resolved.target.pane.pane_id;
  const herdrSession = firstVal(resolved.target.herdrSession, requestedSession);
  const spec = resolveHerdrPromptSpec(ctx.opts, ctx.config, ctx.batch);
  const cmd = { ...buildHerdrCommand({ opts: ctx.opts, paneId, ...spec, herdrSession }), autonomous: spec.autonomous };
  if (ctx.opts.dryRun) return buildHerdrDryRunResult(ctx, paneId, cmd, herdrSession);
  return deliverHerdrCommand({ ctx, paneId, herdrSession, cmd, autostartMeta: resolved.autostartMeta });
}

export async function runHerdrMode(ctx) {
  emitHerdrDeprecationWarning({ stderr: ctx.deps?.stderr });
  const early = checkHerdrPreconditions(ctx);
  if (early) return early;

  const requestedSession = firstVal(ctx.opts.herdrSession, ctx.config.herdrSession);
  const resolved = await resolveOrWakeHerdrTarget(
    ctx,
    locateWatcherHerdrTarget(ctx, requestedSession),
    requestedSession,
  );
  if (!resolved.ok) return resolved.result;
  return dispatchResolvedHerdrTarget(ctx, resolved, requestedSession);
}

function failDispatchLocal(reason, extra = {}) {
  return { ok: false, exitCode: 1, output: { event: "agent_mail_conv_dispatch_failed", reason, ...extra } };
}

function buildManualHerdrSpec(ctx, opts, message, target) {
  const paneId = target.pane.pane_id;
  const herdrSession = firstVal(target.herdrSession, opts.herdrSession, ctx.wsConfig.herdrSession);
  const action = opts.herdrSubmit ? "submit" : "stage";
  const promptText = buildDispatchPrompt(ctx.wsConfig, [message]);
  const subargs = opts.herdrSubmit
    ? ["agent", "prompt", paneId, promptText]
    : ["pane", "send-text", paneId, promptText];
  return { paneId, herdrSession, action, argv: buildHerdrSessionArgs(herdrSession, subargs) };
}

function buildManualHerdrOutput({ event, ctx, herdrBin, spec, message }) {
  const output = {
    event,
    surface: "cli-herdr",
    workspace: ctx.ws.workspaceKey,
    agent: ctx.wsConfig.agent,
    action: spec.action,
    paneId: spec.paneId,
    bin: herdrBin,
    argv: spec.argv,
    message: summarizeMessage(message),
  };
  if (spec.herdrSession) output.herdrSession = spec.herdrSession;
  return { ok: true, exitCode: 0, output };
}

function buildManualHerdrFailure(spec, run) {
  const extra = {
    surface: "cli-herdr",
    action: spec.action,
    paneId: spec.paneId,
    exitStatus: run?.status ?? null,
    error: formatRunTail(run, 240) || null,
  };
  if (spec.herdrSession) extra.herdrSession = spec.herdrSession;
  return failDispatchLocal("herdr_dispatch_failed", extra);
}

function locateManualHerdrTarget(ctx, opts, envSpec) {
  const target = findHerdrTargetPane({
    herdrBin: envSpec.herdrBin,
    herdrSession: firstVal(opts.herdrSession, ctx.wsConfig.herdrSession),
    herdrPane: opts.herdrPane || "",
    cwd: envSpec.cwd,
    platform: envSpec.platform,
    spawnImpl: envSpec.spawnImpl,
    stderr: ctx.deps?.stderr,
  });
  if (target.ok) return { ok: true, target };
  const reason = target.reason === "pane_busy" ? "deferred_busy" : target.reason;
  return { ok: false, error: failDispatchLocal(reason, { surface: "cli-herdr", workspace: ctx.ws.workspaceKey }) };
}

function resolveManualHerdrEnv(ctx, opts) {
  return {
    herdrBin: opts.herdrBin || "herdr",
    platform: ctx.deps.platform ?? process.platform,
    cwd: firstVal(ctx.wsConfig.workspaceDir, ctx.ws.workspaceKey),
    spawnImpl: ctx.deps.spawnImpl ?? spawnSync,
  };
}

export function dispatchCliHerdr(ctx, opts, message) {
  emitHerdrDeprecationWarning({ stderr: ctx.deps?.stderr });
  const envSpec = resolveManualHerdrEnv(ctx, opts);
  if (isUnsupportedWinCmdShim(envSpec.platform, envSpec.herdrBin)) {
    return failDispatchLocal("unsupported_cmd_shim", { surface: "cli-herdr", bin: envSpec.herdrBin });
  }
  const located = locateManualHerdrTarget(ctx, opts, envSpec);
  if (!located.ok) return located.error;

  const spec = buildManualHerdrSpec(ctx, opts, message, located.target);
  if (opts.dryRun) {
    return buildManualHerdrOutput({
      event: "agent_mail_conv_dispatch_dry_run",
      ctx,
      herdrBin: envSpec.herdrBin,
      spec,
      message,
    });
  }
  const run = execSyncSafe(envSpec.spawnImpl, {
    bin: envSpec.herdrBin,
    args: spec.argv,
    cwd: envSpec.cwd,
    timeout: 15_000,
  });
  if (isRunFailure(run)) return buildManualHerdrFailure(spec, run);
  return buildManualHerdrOutput({
    event: "agent_mail_conv_dispatched",
    ctx,
    herdrBin: envSpec.herdrBin,
    spec,
    message,
  });
}

function failRecycle(reason, extra = {}) {
  return { ok: false, exitCode: 1, output: { event: "agent_mail_conv_recycle_refused", reason, ...extra } };
}

function sleepSyncDefault(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readPaneScreen({ herdrBin, herdrSession, paneId, cwd, spawnImpl }) {
  const args = buildHerdrSessionArgs(herdrSession, ["agent", "read", paneId, "--source", "visible", "--lines", "18"]);
  const res = execSyncSafe(spawnImpl, { bin: herdrBin, args, cwd, timeout: 5_000 });
  return isSpawnFailure(res)
    ? { ok: false, error: formatRunTail(res, 200) }
    : { ok: true, text: String(res.stdout || "") };
}

function summarizeProcState(proc, match) {
  return {
    paneId: match.paneId,
    herdrSession: match.herdrSession || "",
    agentKind: proc.agentKind || match.agentKind || "agy",
    agentStatus: match.agentStatus || "",
    conversationId: match.conversationId || "",
    pid: proc.pid ?? null,
    rssMiB: proc.rssMiB ?? null,
    swapMiB: proc.swapMiB ?? null,
    uptimeSec: proc.uptimeSec ?? null,
  };
}

function probePaneAgent(pre, ctx, target) {
  return probeHerdrPaneProcessInfo({
    herdrBin: pre.herdrBin,
    herdrSession: target.herdrSession,
    paneId: target.paneId,
    agentKind: target.agentKind,
    cwd: pre.cwd,
    spawnImpl: target.spawnImpl,
    procReader: ctx.deps.procReader,
    platform: pre.platform,
  });
}

function locateIdleLegacyPane(pre, ctx, opts, spawnImpl) {
  const preferredSession = opts.herdrSession || ctx.wsConfig.herdrSession || "";
  const snapshot = probeHerdrSnapshot({
    herdrBin: pre.herdrBin,
    herdrSession: preferredSession,
    cwd: pre.cwd,
    spawnImpl,
    stderr: ctx.deps?.stderr,
  });
  if (!snapshot.ok) return { error: failRecycle("herdr_unavailable", { workspace: ctx.ws.workspaceKey }) };
  const match = matchHerdrWorkspacePane(snapshot, pre.cwd, pre.platform, preferredSession);
  if (!match.pane) return { error: failRecycle("no_matching_pane", { workspace: ctx.ws.workspaceKey }) };
  const herdrSession = match.herdrSession || preferredSession;
  if (!HERDR_IDLE_STATUSES.has(match.agentStatus)) {
    return {
      error: failRecycle("refused_pane_busy", {
        workspace: ctx.ws.workspaceKey,
        paneId: match.paneId,
        herdrSession,
        runState: match.status,
      }),
    };
  }
  return { match, herdrSession };
}

function verifyLegacyScreenClean({ pre, ctx, idle, agentKind, spawnImpl, isHerdrPaneScreenClean }) {
  const screen = readPaneScreen({
    herdrBin: pre.herdrBin,
    herdrSession: idle.herdrSession,
    paneId: idle.match.paneId,
    cwd: pre.cwd,
    spawnImpl,
  });
  if (!screen.ok) return failRecycle("pane_read_failed", { paneId: idle.match.paneId, detail: screen.error });
  const cleanRes = isHerdrPaneScreenClean(screen.text, agentKind);
  if (cleanRes.clean) return null;
  return failRecycle("refused_pane_not_clean", {
    workspace: ctx.ws.workspaceKey,
    paneId: idle.match.paneId,
    detail: cleanRes.detail,
  });
}

function inspectLegacyRecycleTarget(pre, ctx, opts, isHerdrPaneScreenClean) {
  const spawnImpl = ctx.deps.spawnImpl ?? spawnSync;
  const idle = locateIdleLegacyPane(pre, ctx, opts, spawnImpl);
  if (idle.error) return idle;

  const agentKind = idle.match.agentKind || "agy";
  const screenErr = verifyLegacyScreenClean({ pre, ctx, idle, agentKind, spawnImpl, isHerdrPaneScreenClean });
  if (screenErr) return { error: screenErr };

  const proc = probePaneAgent(pre, ctx, {
    paneId: idle.match.paneId,
    herdrSession: idle.herdrSession,
    agentKind,
    spawnImpl,
  });
  if (!proc.ok || !proc.agentFound) {
    const reason = isOmpHerdrAgent(agentKind) ? "refused_no_omp_process" : "refused_no_agy_process";
    return { error: failRecycle(reason, { workspace: ctx.ws.workspaceKey, paneId: idle.match.paneId }) };
  }
  return {
    spawnImpl,
    herdrSession: idle.herdrSession,
    match: idle.match,
    proc,
    agentKind: isOmpHerdrAgent(proc.agentKind || agentKind) ? "omp" : "agy",
  };
}

function buildLegacyRecycleCommands(target, ctx, opts, buildRecycleRestartArgs) {
  const startKind = isOmpHerdrAgent(target.agentKind) ? "omp" : "agy";
  const restartArgs = buildRecycleRestartArgs(opts.resumeMode || "continue", target.match.conversationId, startKind);
  const fallback = startKind === "omp" ? "omp-worker" : "agy-worker";
  const agentName = sanitizeSingleLine(ctx.wsConfig.agent || fallback, 48).replace(/\s+/g, "-") || fallback;
  const timeoutMs = Math.max(15_000, Math.min(120_000, Number(opts.timeoutMs || 30_000)));
  const exitArgv = buildHerdrSessionArgs(target.herdrSession, ["agent", "prompt", target.match.paneId, "/exit"]);
  const startSub = [
    "agent",
    "start",
    agentName,
    "--kind",
    startKind,
    "--pane",
    target.match.paneId,
    "--timeout",
    String(timeoutMs),
  ];
  if (restartArgs.length > 0) startSub.push("--", ...restartArgs);
  return { restartArgs, exitArgv, startArgv: buildHerdrSessionArgs(target.herdrSession, startSub) };
}

function waitForLegacyAgentExit({ pre, target, ctx, exitTimeoutMs }) {
  const sleep = typeof ctx.deps.sleepImpl === "function" ? ctx.deps.sleepImpl : sleepSyncDefault;
  const maxPolls = Math.max(2, Math.ceil(exitTimeoutMs / 500));
  const probeSpec = {
    paneId: target.match.paneId,
    herdrSession: target.herdrSession,
    agentKind: target.agentKind,
    spawnImpl: target.spawnImpl,
  };
  for (let i = 0; i < maxPolls; i += 1) {
    sleep(500);
    const cur = probePaneAgent(pre, ctx, probeSpec);
    if (cur.ok && !cur.agentFound) return true;
  }
  return false;
}

function applyLegacyRecycle({ pre, target, cmds, before, ctx, opts }) {
  const exitRun = execSyncSafe(target.spawnImpl, {
    bin: pre.herdrBin,
    args: cmds.exitArgv,
    cwd: pre.cwd,
    timeout: 10_000,
  });
  if (isSpawnFailure(exitRun)) {
    return failRecycle("recycle_exit_failed", { paneId: target.match.paneId, error: formatRunTail(exitRun, 200) });
  }
  const exited = waitForLegacyAgentExit({
    pre,
    target,
    ctx,
    exitTimeoutMs: Math.max(opts.timeoutMs || 15_000, 15_000),
  });
  if (!exited) return failRecycle("recycle_exit_timeout", { paneId: target.match.paneId, before });

  const startRun = execSyncSafe(target.spawnImpl, {
    bin: pre.herdrBin,
    args: cmds.startArgv,
    cwd: pre.cwd,
    timeout: Math.max(35_000, (opts.timeoutMs || 30_000) + 5_000),
  });
  if (isSpawnFailure(startRun)) {
    return failRecycle("recycle_start_failed", {
      paneId: target.match.paneId,
      before,
      error: formatRunTail(startRun, 200),
    });
  }
  const afterProc = probePaneAgent(pre, ctx, {
    paneId: target.match.paneId,
    herdrSession: target.herdrSession,
    agentKind: target.agentKind,
    spawnImpl: target.spawnImpl,
  });
  return {
    ok: true,
    exitCode: 0,
    output: {
      event: "agent_mail_conv_recycled",
      workspace: ctx.ws.workspaceKey,
      agent: ctx.wsConfig.agent,
      restartArgs: cmds.restartArgs,
      before,
      after: { pid: afterProc.pid ?? null, rssMiB: afterProc.rssMiB ?? null, swapMiB: afterProc.swapMiB ?? null },
    },
  };
}

function isBelowLegacyMinRss(before, minRssMiB) {
  if (minRssMiB <= 0 || before.rssMiB === null) return false;
  return before.rssMiB < minRssMiB;
}

function buildLegacySkippedRecycle(ctx, minRssMiB, before) {
  return {
    ok: true,
    exitCode: 0,
    output: {
      event: "agent_mail_conv_recycle_skipped",
      reason: "below_threshold",
      workspace: ctx.ws.workspaceKey,
      agent: ctx.wsConfig.agent,
      minRssMiB,
      before,
    },
  };
}

function buildLegacyPreviewRecycle(ctx, pre, before, cmds) {
  return {
    ok: true,
    exitCode: 0,
    output: {
      event: "agent_mail_conv_recycle_preview",
      workspace: ctx.ws.workspaceKey,
      agent: ctx.wsConfig.agent,
      before,
      restartArgs: cmds.restartArgs,
      commands: { exit: [pre.herdrBin, ...cmds.exitArgv], start: [pre.herdrBin, ...cmds.startArgv] },
      hint: "Re-run with --apply to gracefully recycle this idle Herdr worker.",
    },
  };
}

function resolveLegacyRecyclePre(ctx, opts) {
  const herdrBin = opts.herdrBin || "herdr";
  const platform = ctx.deps.platform ?? process.platform;
  if (isUnsupportedWinCmdShim(platform, herdrBin)) {
    return { error: failDispatchLocal("unsupported_cmd_shim", { surface: "cli-herdr", bin: herdrBin }) };
  }
  return { herdrBin, platform, cwd: firstVal(ctx.wsConfig.workspaceDir, ctx.ws.workspaceKey) };
}

function resolveLegacyMinRss(opts) {
  return opts.forceIdle ? 0 : (opts.minRssMiB ?? DEFAULT_RSS_WARN_MIB);
}

export function executeLegacyHerdrRecycle(ctx, opts, helpers) {
  emitHerdrDeprecationWarning({ stderr: ctx.deps?.stderr });
  const pre = resolveLegacyRecyclePre(ctx, opts);
  if (pre.error) return pre.error;

  const target = inspectLegacyRecycleTarget(pre, ctx, opts, helpers.isHerdrPaneScreenClean);
  if (target.error) return target.error;

  const before = summarizeProcState(target.proc, target.match);
  const minRssMiB = resolveLegacyMinRss(opts);
  if (isBelowLegacyMinRss(before, minRssMiB)) return buildLegacySkippedRecycle(ctx, minRssMiB, before);

  const cmds = buildLegacyRecycleCommands(target, ctx, opts, helpers.buildRecycleRestartArgs);
  if (!opts.apply || opts.dryRun) return buildLegacyPreviewRecycle(ctx, pre, before, cmds);
  return applyLegacyRecycle({ pre, target, cmds, before, ctx, opts });
}
