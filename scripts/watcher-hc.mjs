/**
 * `cli-hc` (`herdr-core`) watcher delivery and Tier-2 Wake-on-Mail handler
 * for `mail-watcher.mjs`.
 *
 * Reuses all fail-closed security gates from `watcher-herdr-autostart.mjs`
 * and `watcher-state.mjs` (never wakes for FYI or `bootTier: "manual"`,
 * preserves `dispatchAllowedFrom`, `dispatchRequireTag`, cooldown, hourly cap,
 * and `decision-triage`).
 */

import { isUnsupportedWinCmdShim } from "./cli-surface.mjs";
import {
  buildHcRunArgv,
  buildHcWorkspaceLabels,
  findRecycleLockedHcTerminal,
  getHcTargetRef,
  isBareShellHcTerminal,
  isHcRecycleLocked,
  isHcTerminalExited,
  matchesHcTerminalName,
  matchHcWorkspaceTerminal,
  normalizeHcLaunchName,
  probeHcSnapshot,
  probeHcTerminalDetail,
  probePreferredHcRecycleLock,
  readHcConversationLabel,
  readHcRecycleLock,
  resolveHcTerminalStatus,
  runHcCmd,
  stripHcSpaceLabels,
} from "./hc-surface.mjs";
import { DEFAULT_HC_BIN } from "./mail-config.mjs";
import { redactSecretsSingleLine } from "./mail-lib.mjs";
import { buildDispatchPrompt, buildHerdrFyiPrompt, isAutonomousGoBatch, isFyiOnlyBatch } from "./watcher-args.mjs";
import {
  buildAutostartDryRunResult,
  buildAutostartFailureResult,
  buildBootStartArgs,
  evaluateHerdrAutostartEligibility,
  recordAutostartAttemptTimestamp,
  resolveAgentKind,
  resolveExternalCmd,
  resolveSleepFn,
} from "./watcher-herdr-autostart.mjs";
import { checkRateLimit, emitNotifyResult, execSyncSafe, saveWatcherState } from "./watcher-state.mjs";

const HC_POLL_INTERVAL_MS = 500;

function firstNonEmpty(...vals) {
  for (const v of vals) {
    if (v) return v;
  }
  return "";
}

function isRunFail(run) {
  return Boolean(run?.error) || run?.status !== 0;
}

function formatRunErr(run) {
  return redactSecretsSingleLine(firstNonEmpty(run?.stderr, run?.error?.message), 240);
}

function resolveHcBin(opts, config) {
  return firstNonEmpty(opts.hcBin, config.hcBin, DEFAULT_HC_BIN);
}

function resolvePreferredHcName(opts, config) {
  return firstNonEmpty(opts.hcTerminalName, config.hcTerminalName);
}

function resolveLaunchHcName(opts, config) {
  return resolvePreferredHcName(opts, config) || normalizeHcLaunchName(config.agent, "worker");
}

function mapNonIdleReason(status) {
  if (status.recycleLocked || status.agentStatus === "recycle_locked") return "recycle_locked";
  if (status.busy) return "pane_busy";
  return status.agentStatus === "error" ? "terminal_error" : "no_idle_agent_terminal";
}

function buildRecycleLockedTarget(detail, fallbackTarget, statusOpts) {
  const status = resolveHcTerminalStatus(detail, statusOpts);
  return {
    ok: false,
    reason: "recycle_locked",
    target: getHcTargetRef(detail) || fallbackTarget,
    detail,
    status,
  };
}

function findLockedWorkspaceTerminal(snapshot, spec) {
  const statusOpts = { hcBin: spec.hcBin, cwd: spec.cwd, spawnImpl: spec.spawnImpl, agentKind: spec.agentKind };
  const lockedSnap = findRecycleLockedHcTerminal(snapshot, spec.cwd, spec.platform, spec.hcTerminalName);
  if (lockedSnap) return buildRecycleLockedTarget(lockedSnap, spec.hcTerminalName || "", statusOpts);
  const probeName = spec.hcTerminalName || spec.fallbackTargetName || "";
  const lockedDetail = probePreferredHcRecycleLock({
    hcBin: spec.hcBin,
    targetName: probeName,
    cwd: spec.cwd,
    spawnImpl: spec.spawnImpl,
  });
  return lockedDetail ? buildRecycleLockedTarget(lockedDetail.detail, lockedDetail.target, statusOpts) : null;
}

function resolveMatchedHcTerminal(term, spec) {
  const targetRef = getHcTargetRef(term);
  const statusOpts = { hcBin: spec.hcBin, cwd: spec.cwd, spawnImpl: spec.spawnImpl, agentKind: spec.agentKind };
  const detailRes = probeHcTerminalDetail({
    hcBin: spec.hcBin,
    target: targetRef,
    cwd: spec.cwd,
    spawnImpl: spec.spawnImpl,
  });
  if (!detailRes.ok) {
    return isHcRecycleLocked(term)
      ? buildRecycleLockedTarget(term, targetRef, statusOpts)
      : { ok: false, reason: "hc_get_failed", target: targetRef };
  }
  const status = resolveHcTerminalStatus(detailRes.terminal, statusOpts);
  if (status.idle) return { ok: true, target: targetRef, detail: detailRes.terminal, status };
  return { ok: false, reason: mapNonIdleReason(status), target: targetRef, detail: detailRes.terminal, status };
}

function isDirectPreferredMatch(match, preferredName) {
  if (!match.terminal) return false;
  return !preferredName || matchesHcTerminalName(match.terminal, preferredName);
}

export function findHcTargetTerminal(spec) {
  const snapshot = probeHcSnapshot({ hcBin: spec.hcBin, cwd: spec.cwd, spawnImpl: spec.spawnImpl });
  if (!snapshot.ok) return { ok: false, reason: "hc_unavailable" };

  const match = matchHcWorkspaceTerminal(snapshot, spec.cwd, spec.platform, spec.hcTerminalName);
  if (isDirectPreferredMatch(match, spec.hcTerminalName)) return resolveMatchedHcTerminal(match.terminal, spec);
  const locked = findLockedWorkspaceTerminal(snapshot, spec);
  if (locked) return locked;
  return match.terminal
    ? resolveMatchedHcTerminal(match.terminal, spec)
    : { ok: false, reason: "no_matching_terminal" };
}

export function buildHcNativeRunArgs(spec) {
  const mode = String(spec.bootResumeMode || "auto")
    .trim()
    .toLowerCase();
  const extraArgs =
    mode === "continue" || mode === "conversation" ? buildBootStartArgs(mode, spec.convId, spec.agentKind) : [];
  const omitSpace = spec.includeSpaceLabels === false || spec.isSubagent === true;
  const labels = omitSpace ? stripHcSpaceLabels(spec.labels) : spec.labels;
  return buildHcRunArgv({
    name: spec.name,
    cwd: spec.cwd,
    agentKind: spec.agentKind,
    extraArgs,
    keep: Boolean(spec.keep) && spec.isSubagent !== true,
    labels,
  });
}

function resolveResumeSpec(ctx, observedConvId) {
  const configuredMode = firstNonEmpty(ctx.opts.bootResumeMode, ctx.config.bootResumeMode, "auto");
  if (configuredMode !== "fresh" && observedConvId) {
    return { bootResumeMode: "conversation", convId: observedConvId };
  }
  return {
    bootResumeMode: configuredMode,
    convId: firstNonEmpty(ctx.opts.conversationAnchorId, ctx.config.conversationAnchorId),
  };
}

function buildNativeArgsForCtx(ctx, targetName, agentKind, observedConvId = "") {
  const bootTier = firstNonEmpty(ctx.opts.bootTier, ctx.config.bootTier);
  const labels = buildHcWorkspaceLabels({ wsConfig: ctx.config, bootTier, includeSpaceLabels: true });
  const resume = resolveResumeSpec(ctx, observedConvId);
  return buildHcNativeRunArgs({
    name: targetName,
    cwd: ctx.cwd,
    agentKind,
    bootResumeMode: resume.bootResumeMode,
    convId: resume.convId,
    keep: ctx.config.hcKeep === true,
    labels,
  });
}

function probeSingleHcReady(ctx, hcBin, targetName, agentKind) {
  const detailRes = probeHcTerminalDetail({ hcBin, target: targetName, cwd: ctx.cwd, spawnImpl: ctx.spawnImpl });
  if (!detailRes.ok) return { ok: false, reason: "terminal_not_ready" };
  const status = resolveHcTerminalStatus(detailRes.terminal, {
    hcBin,
    cwd: ctx.cwd,
    spawnImpl: ctx.spawnImpl,
    agentKind,
  });
  if (status.idle) return { ok: true, target: targetName, detail: detailRes.terminal, status };
  return { ok: false, reason: mapNonIdleReason(status) };
}

async function pollHcGetUntilIdle(ctx, hcBin, targetName, agentKind) {
  const sleep = resolveSleepFn(ctx.deps);
  const maxAttempts = Math.max(4, Math.min(30, Math.ceil(ctx.opts.herdrAutostartTimeoutMs / 1_000)));
  let lastReason = "terminal_not_ready";
  for (let i = 0; i < maxAttempts; i += 1) {
    const check = probeSingleHcReady(ctx, hcBin, targetName, agentKind);
    if (check.ok) return check;
    lastReason = check.reason;
    if (i + 1 < maxAttempts) await sleep(HC_POLL_INTERVAL_MS);
  }
  return { ok: false, reason: lastReason };
}

function failHcAutostart(ctx, info) {
  return { ok: false, failure: buildAutostartFailureResult(ctx, info) };
}

async function runHcExternalAutostart(ctx, hcBin, targetName, agentKind) {
  const cmdBin = resolveExternalCmd(ctx.opts, ctx.config);
  if (isUnsupportedWinCmdShim(ctx.platform, cmdBin)) {
    return failHcAutostart(ctx, {
      reason: "unsupported_cmd_shim",
      strategy: "external_cmd",
      error: "Pass an .exe binary path to --herdr-autostart-cmd on Windows (cmd/bat shims are blocked).",
    });
  }
  const run = execSyncSafe(ctx.spawnImpl, {
    bin: cmdBin,
    args: [targetName, "--stagger", "0"],
    cwd: ctx.cwd,
    timeout: ctx.opts.herdrAutostartTimeoutMs,
  });
  if (isRunFail(run)) {
    return failHcAutostart(ctx, {
      reason: "external_cmd_failed",
      strategy: "external_cmd",
      exitStatus: run?.status,
      error: formatRunErr(run) || "external_cmd_failed",
    });
  }
  const ready = await pollHcGetUntilIdle(ctx, hcBin, targetName, agentKind);
  if (ready.ok) {
    return {
      ok: true,
      target: ready,
      autostartMeta: { triggered: true, strategy: "external_cmd", outcome: "EXTERNAL_CMD", hcTarget: targetName },
    };
  }
  return failHcAutostart(ctx, {
    reason: ready.reason,
    strategy: "external_cmd",
    error: "herdr-core terminal did not become idle after external autostart command.",
  });
}

async function waitForHcReclaimExit(ctx, hcBin, targetName) {
  const sleep = resolveSleepFn(ctx.deps);
  const maxPolls = 20;
  for (let i = 0; i < maxPolls; i += 1) {
    const cur = probeHcTerminalDetail({ hcBin, target: targetName, cwd: ctx.cwd, spawnImpl: ctx.spawnImpl });
    if (isHcTerminalExited(cur)) return true;
    if (i + 1 < maxPolls) await sleep(HC_POLL_INTERVAL_MS);
  }
  return false;
}

function removeStaleTerminal(ctx, hcBin, targetName, observedConvId = "") {
  const rmRun = runHcCmd(ctx.spawnImpl, { hcBin, args: ["rm", targetName], cwd: ctx.cwd, timeout: 10_000 });
  if (!isRunFail(rmRun)) return { ok: true, reclaimed: true, observedConvId };
  return failHcAutostart(ctx, {
    reason: "hc_reclaim_rm_failed",
    strategy: "native",
    launchMethod: "hc_run",
    exitStatus: rmRun?.status,
    error: formatRunErr(rmRun) || "hc_reclaim_rm_failed",
  });
}

async function killAndRemoveStaleShell(ctx, hcBin, targetName, observedConvId = "") {
  const killRun = runHcCmd(ctx.spawnImpl, { hcBin, args: ["kill", targetName], cwd: ctx.cwd, timeout: 10_000 });
  if (isRunFail(killRun)) {
    return failHcAutostart(ctx, {
      reason: "hc_reclaim_kill_failed",
      strategy: "native",
      launchMethod: "hc_run",
      exitStatus: killRun?.status,
      error: formatRunErr(killRun) || "hc_reclaim_kill_failed",
    });
  }
  if (!(await waitForHcReclaimExit(ctx, hcBin, targetName))) {
    return failHcAutostart(ctx, {
      reason: "hc_reclaim_exit_timeout",
      strategy: "native",
      launchMethod: "hc_run",
      error: `Timed out waiting for stale shell terminal "${targetName}" to exit after hc kill.`,
    });
  }
  return removeStaleTerminal(ctx, hcBin, targetName, observedConvId);
}

function readObservedConvForReclaim(detail, targetName, ctx) {
  const convLabel = readHcConversationLabel(detail, { target: targetName, stderr: ctx.deps?.stderr });
  return convLabel.valid ? convLabel.value : "";
}

function buildTargetOccupiedFailure(ctx, targetName) {
  return failHcAutostart(ctx, {
    reason: "target_name_occupied",
    strategy: "native",
    launchMethod: "hc_run",
    error: `Live non-shell terminal already occupies target name "${targetName}".`,
  });
}

async function reclaimExistingTerminal(ctx, hcBin, targetName, detailRes) {
  const recycleLock = readHcRecycleLock(detailRes.terminal);
  if (recycleLock) return { ok: false, deferred: true, reason: "recycle_locked", recycleLock };
  const observedConvId = readObservedConvForReclaim(detailRes.terminal, targetName, ctx);
  if (isHcTerminalExited(detailRes)) return removeStaleTerminal(ctx, hcBin, targetName, observedConvId);
  if (!isBareShellHcTerminal(detailRes.terminal)) return buildTargetOccupiedFailure(ctx, targetName);
  return killAndRemoveStaleShell(ctx, hcBin, targetName, observedConvId);
}

async function reclaimStaleShellIfPresent(ctx, hcBin, targetName) {
  const detailRes = probeHcTerminalDetail({ hcBin, target: targetName, cwd: ctx.cwd, spawnImpl: ctx.spawnImpl });
  if (detailRes.notFound) return { ok: true, reclaimed: false, observedConvId: "" };
  if (!detailRes.ok) {
    return failHcAutostart(ctx, {
      reason: "hc_get_failed",
      strategy: "native",
      launchMethod: "hc_run",
      error: `Failed to inspect existing herdr-core terminal "${targetName}" before launch.`,
    });
  }
  return reclaimExistingTerminal(ctx, hcBin, targetName, detailRes);
}

async function runHcNativeAutostart(ctx, hcBin, targetName, agentKind) {
  const reclaim = await reclaimStaleShellIfPresent(ctx, hcBin, targetName);
  if (!reclaim.ok) return reclaim;
  const run = runHcCmd(ctx.spawnImpl, {
    hcBin,
    args: buildNativeArgsForCtx(ctx, targetName, agentKind, reclaim.observedConvId || ""),
    cwd: ctx.cwd,
    timeout: Math.min(30_000, ctx.opts.herdrAutostartTimeoutMs),
  });
  if (isRunFail(run)) {
    return failHcAutostart(ctx, {
      reason: "hc_run_failed",
      strategy: "native",
      exitStatus: run?.status,
      error: formatRunErr(run) || "hc_run_failed",
    });
  }
  const ready = await pollHcGetUntilIdle(ctx, hcBin, targetName, agentKind);
  if (ready.ok) {
    const autostartMeta = {
      triggered: true,
      strategy: "native",
      outcome: "HC_STARTED",
      hcTarget: targetName,
      launchMethod: "hc_run",
    };
    if (reclaim.reclaimed) autostartMeta.reclaimedStaleShell = true;
    return { ok: true, target: ready, autostartMeta };
  }
  return failHcAutostart(ctx, {
    reason: ready.reason,
    strategy: "native",
    launchMethod: "hc_run",
    error: "Timed out waiting for herdr-core terminal to report idle status.",
  });
}

function buildHcDryRunAutostartPlan(ctx, hcBin, targetName, agentKind) {
  const extCmd = resolveExternalCmd(ctx.opts, ctx.config);
  if (extCmd) {
    return {
      strategy: "external_cmd",
      herdrSession: targetName,
      agentKind,
      command: [extCmd, targetName, "--stagger", "0"],
    };
  }
  return {
    strategy: "native",
    herdrSession: targetName,
    agentKind,
    command: [hcBin, ...buildNativeArgsForCtx(ctx, targetName, agentKind)],
  };
}

async function attemptHcAutostart(ctx, initialTarget, hcBin) {
  const eligibility = evaluateHerdrAutostartEligibility(ctx, initialTarget);
  if (eligibility.decision === "skip") return { outcome: "skip", skipReason: eligibility.reason };
  if (eligibility.decision === "deferred") {
    return { outcome: "deferred", reason: eligibility.reason, nextAllowedInMs: eligibility.nextAllowedInMs };
  }
  const targetName = resolveLaunchHcName(ctx.opts, ctx.config);
  const agentKind = resolveAgentKind(ctx.opts, ctx.config);
  if (ctx.opts.dryRun) {
    return {
      outcome: "result",
      result: buildAutostartDryRunResult(ctx, buildHcDryRunAutostartPlan(ctx, hcBin, targetName, agentKind)),
    };
  }
  const preLocked = probePreferredHcRecycleLock({ hcBin, targetName, cwd: ctx.cwd, spawnImpl: ctx.spawnImpl });
  if (preLocked)
    return { outcome: "deferred", reason: "recycle_locked", extra: { recycleLock: preLocked.recycleLock } };
  recordAutostartAttemptTimestamp(ctx);
  const extCmd = resolveExternalCmd(ctx.opts, ctx.config);
  const res = extCmd
    ? await runHcExternalAutostart(ctx, hcBin, targetName, agentKind)
    : await runHcNativeAutostart(ctx, hcBin, targetName, agentKind);
  if (res.ok) return { outcome: "woken", target: res.target, autostartMeta: res.autostartMeta };
  if (res.deferred) {
    return {
      outcome: "deferred",
      reason: res.reason,
      extra: res.recycleLock ? { recycleLock: res.recycleLock } : {},
    };
  }
  return { outcome: "result", result: res.failure };
}

function buildHcDeferredOutput(ctx, reason, extra) {
  return {
    silent: false,
    status: "hc_deferred",
    output: {
      event: "agent_mail_hc_deferred",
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

async function handleMissingHcTerminal(ctx, reason, extra = {}) {
  if (reason === "recycle_locked" || !ctx.opts.herdrFallbackNotify) {
    return buildHcDeferredOutput(ctx, reason, extra);
  }
  const fallback = await emitNotifyResult({ ...ctx, fresh: ctx.batch, seenList: ctx.activeSeenList });
  if (fallback.output) {
    fallback.output.hcFallbackReason = reason;
    Object.assign(fallback.output, extra, ctx.triageExtras);
  }
  return fallback;
}

function buildHcCmdShimError(hcBin, summaries) {
  return {
    silent: false,
    status: "hc_failed",
    output: {
      event: "agent_mail_hc_failed",
      reason: "unsupported_cmd_shim",
      bin: hcBin,
      hint: "Pass an .exe binary path to --hc-bin on Windows (cmd/bat shims are blocked under shell: false).",
      messages: summaries,
    },
    exitCode: 1,
  };
}

function checkHcPreconditions(ctx, hcBin) {
  if (ctx.opts.herdrSubmit) {
    const rl = checkRateLimit({ ...ctx, cooldownMs: ctx.opts.cooldownMs, maxPerHour: ctx.opts.maxPerHour });
    if (rl.limited) return rl.result;
  }
  if (isUnsupportedWinCmdShim(ctx.platform, hcBin)) return buildHcCmdShimError(hcBin, ctx.summaries);
  return null;
}

function resolveHcPromptSpec(opts, config, batch) {
  const isFyi = Boolean(opts.herdrSubmit && opts.herdrFyiSubmit && isFyiOnlyBatch(batch));
  const autonomous = !isFyi && isAutonomousGoBatch(batch, config, opts);
  const promptText = isFyi ? buildHerdrFyiPrompt(config, batch) : buildDispatchPrompt(config, batch, opts);
  return { isFyi, autonomous, promptText };
}

function resolveHcActionName(isSubmit, isFyi) {
  if (!isSubmit) return "stage";
  return isFyi ? "fyi_submit" : "submit";
}

function buildHcStagePreview(ctx, hcBin, target, promptSpec) {
  const output = {
    event: ctx.opts.dryRun ? "agent_mail_hc_dry_run" : "agent_mail_hc_staged",
    action: resolveHcActionName(ctx.opts.herdrSubmit, promptSpec.isFyi),
    target,
    bin: hcBin,
    argv: ["send", target, promptSpec.promptText],
    ...ctx.triageExtras,
    messages: ctx.summaries,
  };
  if (promptSpec.autonomous) output.autonomous = true;
  return { silent: false, status: ctx.opts.dryRun ? "dry_run_hc" : "hc_staged", output, exitCode: 0 };
}

function buildHcSendFailure(ctx, target, action, run) {
  return {
    silent: false,
    status: "hc_failed",
    output: {
      event: "agent_mail_hc_failed",
      action,
      target,
      exitStatus: run?.status ?? null,
      error: formatRunErr(run) || null,
      messages: ctx.summaries,
    },
    exitCode: 1,
  };
}

function persistAndBuildHcSuccess({ ctx, target, promptSpec, autostartMeta }) {
  const patch = {
    seenIds: ctx.nextSeen,
    dispatchHistory: [...ctx.prevDispatches, ctx.now],
    lastPollTs: ctx.now,
    lastDispatchTs: ctx.now,
  };
  saveWatcherState(ctx.statePath, ctx.prev, patch, ctx.lockFence || null);
  const isFyi = promptSpec.isFyi;
  const output = {
    event: isFyi ? "agent_mail_hc_fyi_submitted" : "agent_mail_hc_submitted",
    action: isFyi ? "fyi_submit" : "submit",
    target,
    ...ctx.triageExtras,
    messages: ctx.summaries,
  };
  if (promptSpec.autonomous) output.autonomous = true;
  if (autostartMeta) output.autostart = autostartMeta;
  return { silent: false, status: isFyi ? "hc_fyi_submitted" : "hc_submitted", output, exitCode: 0 };
}

function executeHcSend({ ctx, hcBin, target, promptSpec, autostartMeta }) {
  const run = runHcCmd(ctx.spawnImpl, {
    hcBin,
    args: ["send", target, promptSpec.promptText],
    cwd: ctx.cwd,
    timeout: 15_000,
  });
  if (isRunFail(run)) return buildHcSendFailure(ctx, target, resolveHcActionName(true, promptSpec.isFyi), run);
  return persistAndBuildHcSuccess({ ctx, target, promptSpec, autostartMeta });
}

function buildDeferredExtra(ctx, initialTarget, wake) {
  const extra = {};
  if (initialTarget.status?.recycleLock) extra.recycleLock = initialTarget.status.recycleLock;
  if (ctx.opts.herdrAutostart && wake.skipReason) extra.autostartSkippedReason = wake.skipReason;
  return extra;
}

async function resolveOrWakeHcTerminal(ctx, hcBin, initialTarget) {
  if (initialTarget.ok) return { ok: true, target: initialTarget, autostartMeta: null };
  const wake = await attemptHcAutostart(ctx, initialTarget, hcBin);
  if (wake.outcome === "woken") return { ok: true, target: wake.target, autostartMeta: wake.autostartMeta };
  if (wake.outcome === "result") return { ok: false, result: wake.result };
  if (wake.outcome === "deferred") {
    const deferredExtra = wake.extra || { nextAllowedInMs: wake.nextAllowedInMs };
    return { ok: false, result: await handleMissingHcTerminal(ctx, wake.reason, deferredExtra) };
  }
  return {
    ok: false,
    result: await handleMissingHcTerminal(ctx, initialTarget.reason, buildDeferredExtra(ctx, initialTarget, wake)),
  };
}

export async function runHcMode(ctx) {
  const hcBin = resolveHcBin(ctx.opts, ctx.config);
  const early = checkHcPreconditions(ctx, hcBin);
  if (early) return early;

  const initialTarget = findHcTargetTerminal({
    hcBin,
    hcTerminalName: resolvePreferredHcName(ctx.opts, ctx.config),
    fallbackTargetName: resolveLaunchHcName(ctx.opts, ctx.config),
    cwd: ctx.cwd,
    platform: ctx.platform,
    spawnImpl: ctx.spawnImpl,
    agentKind: resolveAgentKind(ctx.opts, ctx.config),
  });
  const resolved = await resolveOrWakeHcTerminal(ctx, hcBin, initialTarget);
  if (!resolved.ok) return resolved.result;

  const promptSpec = resolveHcPromptSpec(ctx.opts, ctx.config, ctx.batch);
  if (ctx.opts.dryRun || !ctx.opts.herdrSubmit) {
    return buildHcStagePreview(ctx, hcBin, resolved.target.target, promptSpec);
  }
  return executeHcSend({
    ctx,
    hcBin,
    target: resolved.target.target,
    promptSpec,
    autostartMeta: resolved.autostartMeta,
  });
}
