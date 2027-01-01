/**
 * Safe, opt-in, idle-only `herdr-core` (`cli-hc`) worker recycle helper for `conv-status.mjs`.
 *
 * Enforces the same fail-closed gates as `conv-recycle.mjs`:
 * - Refuses busy (`HC_WORKING` / `HC_BLOCKED` / `HC_ERROR`), overlays, or unsent drafts.
 * - Previews by default; mutates only with `--apply` (without `--dry-run`).
 * - Sequence: `hc send <target> "/exit"` -> wait exit -> `hc rm <target>` ->
 *   `hc run --bg --no-parent --outlive-parent --name <name> --cwd <cwd> -- <agy|omp> [-c]`.
 */

import { spawnSync } from "node:child_process";
import { DEFAULT_RSS_WARN_MIB, isOmpHerdrAgent, isUnsupportedWinCmdShim } from "./cli-surface.mjs";
import { failDispatch } from "./conv-dispatch.mjs";
import {
  buildHcRunArgv,
  buildHcWorkspaceLabels,
  findRecycleLockedHcTerminal,
  getHcTargetRef,
  isHcTerminalExited,
  matchesHcTerminalName,
  matchHcWorkspaceTerminal,
  normalizeHcLaunchName,
  probeHcProcessMetrics,
  probeHcSnapshot,
  probeHcTerminalDetail,
  probeHcTerminalScreen,
  probePreferredHcRecycleLock,
  readHcConversationLabel,
  readHcRecycleLock,
  resolveHcTerminalStatus,
  runHcCmd,
} from "./hc-surface.mjs";
import { DEFAULT_HC_BIN } from "./mail-config.mjs";
import { redactSecretsSingleLine } from "./mail-lib.mjs";

function firstNonEmpty(...vals) {
  for (const v of vals) {
    if (v) return v;
  }
  return "";
}

function failRecycle(reason, extra = {}) {
  return { ok: false, exitCode: 1, output: { event: "agent_mail_conv_recycle_refused", reason, ...extra } };
}

function isRunErr(run) {
  return Boolean(run?.error) || run?.status !== 0;
}

function formatRunErr(run) {
  return redactSecretsSingleLine(firstNonEmpty(run?.stderr, run?.error?.message), 200);
}

function sleepSyncDefault(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function resolveStartKind(kind) {
  return isOmpHerdrAgent(kind) ? "omp" : "agy";
}

function resolveHcRecyclePreconditions(ctx, opts) {
  const hcBin = firstNonEmpty(opts.hcBin, ctx.wsConfig.hcBin, DEFAULT_HC_BIN);
  const platform = ctx.deps.platform ?? process.platform;
  if (isUnsupportedWinCmdShim(platform, hcBin)) {
    return { error: failDispatch("unsupported_cmd_shim", { surface: "cli-hc", bin: hcBin }) };
  }
  return {
    hcBin,
    platform,
    cwd: firstNonEmpty(ctx.wsConfig.workspaceDir, ctx.ws.workspaceKey),
    spawnImpl: ctx.deps.spawnImpl ?? spawnSync,
  };
}

function refuseRecycleLocked(ctx, target, recycleLock) {
  return failRecycle("refused_recycle_locked", {
    workspace: ctx.ws.workspaceKey,
    target,
    runState: "HC_RECYCLE_LOCKED",
    recycleLock,
  });
}

function checkExitedRecycleLock(pre, ctx, snapshot, preferredName) {
  const locked = findRecycleLockedHcTerminal(snapshot, pre.cwd, pre.platform, preferredName);
  if (locked) {
    return { error: refuseRecycleLocked(ctx, getHcTargetRef(locked) || preferredName, readHcRecycleLock(locked)) };
  }
  const candidate = preferredName || normalizeHcLaunchName(ctx.wsConfig.agent);
  const probed = probePreferredHcRecycleLock({
    hcBin: pre.hcBin,
    targetName: candidate,
    cwd: pre.cwd,
    spawnImpl: pre.spawnImpl,
  });
  return probed ? { error: refuseRecycleLocked(ctx, probed.target, probed.recycleLock) } : null;
}

function locateLiveHcTarget(pre, ctx, opts) {
  const preferredName = firstNonEmpty(opts.hcTerminalName, ctx.wsConfig.hcTerminalName);
  const snapshot = probeHcSnapshot({ hcBin: pre.hcBin, cwd: pre.cwd, spawnImpl: pre.spawnImpl });
  if (!snapshot.ok) return { error: failRecycle("hc_unavailable", { workspace: ctx.ws.workspaceKey }) };
  const match = matchHcWorkspaceTerminal(snapshot, pre.cwd, pre.platform, preferredName);
  const missedPreferred =
    Boolean(preferredName) && (!match.terminal || !matchesHcTerminalName(match.terminal, preferredName));
  if (!match.terminal || missedPreferred) {
    const lockedErr = checkExitedRecycleLock(pre, ctx, snapshot, preferredName);
    if (lockedErr) return lockedErr;
    if (!match.terminal) return { error: failRecycle("no_matching_terminal", { workspace: ctx.ws.workspaceKey }) };
  }
  const target = getHcTargetRef(match.terminal);
  const detailRes = probeHcTerminalDetail({ hcBin: pre.hcBin, target, cwd: pre.cwd, spawnImpl: pre.spawnImpl });
  if (!detailRes.ok) return { error: failRecycle("hc_get_failed", { workspace: ctx.ws.workspaceKey, target }) };
  return { target, detail: detailRes.terminal };
}

function verifyHcTargetIdle(pre, ctx, opts, located) {
  const recycleLock = readHcRecycleLock(located.detail);
  if (recycleLock) return { error: refuseRecycleLocked(ctx, located.target, recycleLock) };
  const fallbackKind = firstNonEmpty(ctx.wsConfig.herdrAgentKind, opts.harness === "omp" ? "omp" : "agy");
  const status = resolveHcTerminalStatus(located.detail, {
    hcBin: pre.hcBin,
    cwd: pre.cwd,
    spawnImpl: pre.spawnImpl,
    agentKind: fallbackKind,
  });
  if (status.idle) return { status, agentKind: resolveStartKind(status.agentKind || fallbackKind) };
  return {
    error: failRecycle("refused_pane_busy", {
      workspace: ctx.ws.workspaceKey,
      target: located.target,
      runState: status.runState,
    }),
  };
}

function verifyHcScreenClean({ pre, ctx, target, agentKind, isCleanFn }) {
  const screen = probeHcTerminalScreen({
    hcBin: pre.hcBin,
    target,
    lines: 18,
    cwd: pre.cwd,
    spawnImpl: pre.spawnImpl,
    agentKind,
  });
  if (!screen.ok) return failRecycle("pane_read_failed", { target });
  const cleanRes = isCleanFn(screen.text, agentKind);
  if (cleanRes.clean) return null;
  return failRecycle("refused_pane_not_clean", {
    workspace: ctx.ws.workspaceKey,
    target,
    detail: cleanRes.detail,
  });
}

function inspectIdleHcTarget(pre, ctx, opts, isCleanFn) {
  const located = locateLiveHcTarget(pre, ctx, opts);
  if (located.error) return located;
  const idle = verifyHcTargetIdle(pre, ctx, opts, located);
  if (idle.error) return idle;
  const screenErr = verifyHcScreenClean({ pre, ctx, target: located.target, agentKind: idle.agentKind, isCleanFn });
  if (screenErr) return { error: screenErr };
  const proc = probeHcProcessMetrics(located.detail, {
    procReader: ctx.deps.procReader,
    platform: pre.platform,
    spawnImpl: pre.spawnImpl,
  });
  return { target: located.target, detail: located.detail, status: idle.status, agentKind: idle.agentKind, proc };
}

function buildHcRecycleBefore(info) {
  return {
    target: info.target,
    agentKind: info.agentKind,
    agentStatus: info.status.agentStatus,
    pid: info.proc.pid,
    rssMiB: info.proc.rssMiB,
    swapMiB: info.proc.swapMiB,
    uptimeSec: info.proc.uptimeSec,
  };
}

function resolveLaunchName(ctx, opts, info) {
  const explicit = firstNonEmpty(opts.hcTerminalName, ctx.wsConfig.hcTerminalName);
  return explicit || normalizeHcLaunchName(info.detail?.name || ctx.wsConfig.agent);
}

function resolveHcRestartArgs({ info, ctx, opts, buildRestartArgsFn }) {
  const resumeMode = opts.resumeMode || "continue";
  if (resumeMode === "fresh") {
    return buildRestartArgsFn("fresh", "", info.agentKind);
  }
  const convLabel = readHcConversationLabel(info.detail, { target: info.target, stderr: ctx.deps?.stderr });
  if (convLabel.valid) {
    return buildRestartArgsFn("conversation", convLabel.value, info.agentKind);
  }
  return buildRestartArgsFn(resumeMode, ctx.wsConfig.conversationAnchorId || "", info.agentKind);
}

function buildHcRecycleCommands({ info, ctx, opts, pre, buildRestartArgsFn }) {
  const launchName = resolveLaunchName(ctx, opts, info);
  const restartArgs = resolveHcRestartArgs({ info, ctx, opts, buildRestartArgsFn });
  const keep = info.detail?.keep === true || ctx.wsConfig.hcKeep === true;
  const labels = buildHcWorkspaceLabels({
    existingLabels: info.detail?.labels,
    wsConfig: ctx.wsConfig,
    bootTier: opts.bootTier || ctx.wsConfig.bootTier,
    includeSpaceLabels: true,
  });
  return {
    launchName,
    restartArgs,
    keep,
    labels,
    exitArgv: ["send", info.target, "/exit"],
    rmArgv: ["rm", info.target],
    runArgv: buildHcRunArgv({
      name: launchName,
      cwd: pre.cwd,
      agentKind: info.agentKind,
      extraArgs: restartArgs,
      keep,
      labels,
    }),
  };
}

function waitForHcExit(pre, target, ctx, exitTimeoutMs) {
  const sleep = typeof ctx.deps.sleepImpl === "function" ? ctx.deps.sleepImpl : sleepSyncDefault;
  const maxPolls = Math.max(2, Math.ceil(exitTimeoutMs / 500));
  for (let i = 0; i < maxPolls; i += 1) {
    sleep(500);
    const cur = probeHcTerminalDetail({ hcBin: pre.hcBin, target, cwd: pre.cwd, spawnImpl: pre.spawnImpl });
    if (isHcTerminalExited(cur)) return true;
  }
  return false;
}

function probeAfterRecycleMetrics(pre, ctx, launchName) {
  const afterRes = probeHcTerminalDetail({
    hcBin: pre.hcBin,
    target: launchName,
    cwd: pre.cwd,
    spawnImpl: pre.spawnImpl,
  });
  if (!afterRes.ok) return { pid: null, rssMiB: null, swapMiB: null };
  const m = probeHcProcessMetrics(afterRes.terminal, {
    procReader: ctx.deps.procReader,
    platform: pre.platform,
    spawnImpl: pre.spawnImpl,
  });
  return { pid: m.pid, rssMiB: m.rssMiB, swapMiB: m.swapMiB };
}

function applyHcRecycleSteps({ pre, info, cmds, before, ctx, opts }) {
  const exitRun = runHcCmd(pre.spawnImpl, { hcBin: pre.hcBin, args: cmds.exitArgv, cwd: pre.cwd, timeout: 10_000 });
  if (isRunErr(exitRun))
    return failRecycle("recycle_exit_failed", { target: info.target, error: formatRunErr(exitRun) });
  if (!waitForHcExit(pre, info.target, ctx, Math.max(opts.timeoutMs || 15_000, 15_000))) {
    return failRecycle("recycle_exit_timeout", { target: info.target, before });
  }
  const rmRun = runHcCmd(pre.spawnImpl, { hcBin: pre.hcBin, args: cmds.rmArgv, cwd: pre.cwd, timeout: 10_000 });
  if (isRunErr(rmRun))
    return failRecycle("recycle_rm_failed", { target: info.target, before, error: formatRunErr(rmRun) });
  const startRun = runHcCmd(pre.spawnImpl, { hcBin: pre.hcBin, args: cmds.runArgv, cwd: pre.cwd, timeout: 30_000 });
  if (isRunErr(startRun)) {
    return failRecycle("recycle_start_failed", { target: cmds.launchName, before, error: formatRunErr(startRun) });
  }
  return {
    ok: true,
    exitCode: 0,
    output: {
      event: "agent_mail_conv_recycled",
      surface: "cli-hc",
      workspace: ctx.ws.workspaceKey,
      agent: ctx.wsConfig.agent,
      keep: cmds.keep,
      labels: cmds.labels,
      restartArgs: cmds.restartArgs,
      before,
      after: probeAfterRecycleMetrics(pre, ctx, cmds.launchName),
    },
  };
}

function isBelowRssThreshold(before, minRssMiB) {
  if (minRssMiB <= 0 || before.rssMiB === null) return false;
  return before.rssMiB < minRssMiB;
}

function buildSkippedHcRecycle(ctx, minRssMiB, before) {
  return {
    ok: true,
    exitCode: 0,
    output: {
      event: "agent_mail_conv_recycle_skipped",
      reason: "below_threshold",
      surface: "cli-hc",
      workspace: ctx.ws.workspaceKey,
      agent: ctx.wsConfig.agent,
      minRssMiB,
      before,
    },
  };
}

function buildPreviewHcRecycle(ctx, pre, before, cmds) {
  return {
    ok: true,
    exitCode: 0,
    output: {
      event: "agent_mail_conv_recycle_preview",
      surface: "cli-hc",
      workspace: ctx.ws.workspaceKey,
      agent: ctx.wsConfig.agent,
      keep: cmds.keep,
      labels: cmds.labels,
      before,
      restartArgs: cmds.restartArgs,
      commands: {
        exit: [pre.hcBin, ...cmds.exitArgv],
        rm: [pre.hcBin, ...cmds.rmArgv],
        start: [pre.hcBin, ...cmds.runArgv],
      },
      hint: "Re-run with --apply to gracefully recycle this idle herdr-core worker.",
    },
  };
}

export function executeHcRecycle(ctx, opts, helpers) {
  const pre = resolveHcRecyclePreconditions(ctx, opts);
  if (pre.error) return pre.error;

  const info = inspectIdleHcTarget(pre, ctx, opts, helpers.isHerdrPaneScreenClean);
  if (info.error) return info.error;

  const before = buildHcRecycleBefore(info);
  const minRssMiB = opts.forceIdle ? 0 : (opts.minRssMiB ?? DEFAULT_RSS_WARN_MIB);
  if (isBelowRssThreshold(before, minRssMiB)) return buildSkippedHcRecycle(ctx, minRssMiB, before);

  const cmds = buildHcRecycleCommands({ info, ctx, opts, pre, buildRestartArgsFn: helpers.buildRecycleRestartArgs });
  if (!opts.apply || opts.dryRun) return buildPreviewHcRecycle(ctx, pre, before, cmds);
  return applyHcRecycleSteps({ pre, info, cmds, before, ctx, opts });
}
