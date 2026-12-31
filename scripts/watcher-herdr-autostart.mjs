/**
 * Tier-2 Wake-on-Mail (`--herdr-autostart`) for `mail-watcher.mjs`.
 *
 * Security invariants:
 * - Fail-closed: triggers ONLY on actionable (non-FYI, non-closure) messages
 *   that already passed `dispatchAllowedFrom` + `dispatchRequireTag` + rate
 *   limits + optional `decision-triage`.
 * - Never wakes stopped sessions for normal FYI messages (`--herdr-fyi-submit`)
 *   or `bootTier: "manual"` workspaces (unless `--herdr-autostart-manual`).
 * - Strictly invokes `herdrAutostartCmd`, `systemd-run`, and `herdr` with
 *   `shell: false` and rejects Windows `.cmd`/`.bat` shims.
 * - On boot failure, records `lastAutostartAttemptTs` for per-workspace
 *   cooldown WITHOUT consuming `seenIds` and emits
 *   `agent_mail_herdr_autostart_failed`.
 */

import { spawn } from "node:child_process";
import { buildHerdrSessionArgs, isOmpHerdrAgent, isUnsupportedWinCmdShim } from "./cli-surface.mjs";
import { SAFE_HERDR_SESSION_RE } from "./mail-config.mjs";
import { redactSecretsSingleLine } from "./mail-lib.mjs";
import { applyExecutionGate, isActionableOrderMessage, isFyiOnlyBatch } from "./watcher-args.mjs";
import { execSyncSafe, saveWatcherState } from "./watcher-state.mjs";

const AUTO_RESTORE_RACE_RE = /\b(?:agent_pane_busy|agent_name_taken)\b/i;
const DEFAULT_POLL_INTERVAL_MS = 500;
const MAX_AGENT_NAME_LEN = 32;

function toTrimmedStr(val) {
  return String(val ?? "").trim();
}

function firstNonEmpty(...vals) {
  for (const v of vals) {
    if (v) return v;
  }
  return "";
}

export function normalizeHerdrAgentName(raw, fallbackKind = "agy") {
  const fallback = isOmpHerdrAgent(fallbackKind) ? "omp-worker" : "agy-worker";
  const cleaned = toTrimmedStr(raw)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned) return fallback;
  const prefixed = /^[a-z]/.test(cleaned) ? cleaned : `a-${cleaned}`;
  return prefixed.slice(0, MAX_AGENT_NAME_LEN);
}

function buildConversationResumeArgs(conversationId, agentKind) {
  return isOmpHerdrAgent(agentKind) ? ["--resume", conversationId] : ["--conversation", conversationId];
}

export function buildBootStartArgs(bootResumeMode, conversationId = "", agentKind = "agy") {
  const mode = toTrimmedStr(bootResumeMode || "auto").toLowerCase();
  if (mode === "fresh") return [];
  if (mode === "conversation" && conversationId) return buildConversationResumeArgs(conversationId, agentKind);
  return ["-c"];
}

export function isHerdrAutoRestoreRaceError(run) {
  const parts = [run?.stdout, run?.stderr, run?.error?.message].filter(Boolean);
  return AUTO_RESTORE_RACE_RE.test(parts.join("\n"));
}

function defaultSleepAsync(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === "function") t.unref();
  });
}

export function resolveSleepFn(deps) {
  return typeof deps?.sleepImpl === "function" ? deps.sleepImpl : defaultSleepAsync;
}

function resolveAutostartGates(opts, config) {
  const allowedFrom = opts.allowFrom.length > 0 ? opts.allowFrom : config.dispatchAllowedFrom;
  const requireTag = firstNonEmpty(opts.requireTag, config.dispatchRequireTag, config.autonomousExecuteTag, "[GO]");
  return { allowedFrom, requireTag };
}

function hasEligibleActionableMessage(batch, opts, config) {
  if (!Array.isArray(batch) || batch.length === 0) return false;
  if (isFyiOnlyBatch(batch)) return false;
  const { allowedFrom, requireTag } = resolveAutostartGates(opts, config);
  if (!Array.isArray(allowedFrom) || allowedFrom.length === 0) return false;
  const orders = batch.filter(isActionableOrderMessage);
  if (orders.length === 0) return false;
  return applyExecutionGate(orders, { allowedFrom, requireTag }).length > 0;
}

function checkAutostartCooldown(prev, cooldownMs, now) {
  const lastTs = Number(prev?.lastAutostartAttemptTs || 0);
  if (cooldownMs <= 0 || lastTs <= 0) return { active: false, nextAllowedInMs: 0 };
  const elapsed = now - lastTs;
  if (elapsed >= cooldownMs) return { active: false, nextAllowedInMs: 0 };
  return { active: true, nextAllowedInMs: cooldownMs - elapsed };
}

function isAutostartEnabled(opts) {
  return Boolean(opts.herdrAutostart && opts.herdrSubmit);
}

function isManualBootBlocked(opts, config) {
  const bootTier = firstNonEmpty(opts.bootTier, config.bootTier);
  return bootTier === "manual" && !opts.herdrAutostartManual;
}

function checkAutostartPreconditions(ctx, target) {
  if (!isAutostartEnabled(ctx.opts)) return { decision: "skip", reason: "disabled" };
  if (target.reason === "pane_busy") return { decision: "skip", reason: "pane_busy" };
  if (target.reason === "recycle_locked") return { decision: "skip", reason: "recycle_locked" };
  if (isFyiOnlyBatch(ctx.batch)) return { decision: "skip", reason: "fyi_not_actionable" };
  if (!hasEligibleActionableMessage(ctx.batch, ctx.opts, ctx.config)) {
    return { decision: "skip", reason: "not_authorized_actionable" };
  }
  if (isManualBootBlocked(ctx.opts, ctx.config)) return { decision: "skip", reason: "boot_tier_manual" };
  return null;
}

export function evaluateHerdrAutostartEligibility(ctx, target) {
  const blocked = checkAutostartPreconditions(ctx, target);
  if (blocked) return blocked;
  const cd = checkAutostartCooldown(ctx.prev, ctx.opts.herdrAutostartCooldownMs, ctx.now);
  if (cd.active) return { decision: "deferred", reason: "autostart_cooldown", nextAllowedInMs: cd.nextAllowedInMs };
  return { decision: "proceed" };
}

function isValidHerdrSession(name) {
  return Boolean(name) && SAFE_HERDR_SESSION_RE.test(name);
}

function resolveTargetHerdrSession(requestedSession, target) {
  if (isValidHerdrSession(requestedSession)) return requestedSession;
  const paneSess = toTrimmedStr(target?.matchedPanes?.[0]?.herdr_session);
  return isValidHerdrSession(paneSess) ? paneSess : "";
}

export function recordAutostartAttemptTimestamp(ctx) {
  if (ctx.opts.dryRun) return;
  saveWatcherState(
    ctx.statePath,
    ctx.prev,
    {
      seenIds: ctx.activeSeenList,
      dispatchHistory: ctx.prevDispatches,
      lastPollTs: ctx.now,
      lastAutostartAttemptTs: ctx.now,
    },
    ctx.lockFence || null,
  );
  ctx.prev = { ...ctx.prev, lastAutostartAttemptTs: ctx.now };
}

function attachOptionalFailureFields(output, info) {
  if (info.herdrSession) output.herdrSession = info.herdrSession;
  if (typeof info.exitStatus === "number") output.exitStatus = info.exitStatus;
  if (info.launchMethod) output.launchMethod = info.launchMethod;
}

export function buildAutostartFailureResult(ctx, info) {
  const output = {
    event: "agent_mail_herdr_autostart_failed",
    reason: info.reason,
    strategy: info.strategy,
    agent: ctx.config.agent,
    hubProject: ctx.config.hubProject,
    error: info.error || null,
    ...ctx.triageExtras,
    messages: ctx.summaries,
  };
  attachOptionalFailureFields(output, info);
  return { silent: false, status: "herdr_autostart_failed", output, exitCode: 1 };
}

export function buildAutostartDryRunResult(ctx, plan) {
  const output = {
    event: "agent_mail_herdr_autostart_dry_run",
    strategy: plan.strategy,
    herdrSession: plan.herdrSession || null,
    bootTier: firstNonEmpty(ctx.opts.bootTier, ctx.config.bootTier) || null,
    bootResumeMode: firstNonEmpty(ctx.opts.bootResumeMode, ctx.config.bootResumeMode, "auto"),
    herdrAgentKind: plan.agentKind,
    command: plan.command,
    ...ctx.triageExtras,
    messages: ctx.summaries,
  };
  return { silent: false, status: "dry_run_herdr_autostart", output, exitCode: 0 };
}

function extractRunError(run) {
  const raw = firstNonEmpty(run?.stderr, run?.error?.message);
  return redactSecretsSingleLine(raw, 240);
}

function isRunError(run) {
  return Boolean(run?.error) || run?.status !== 0;
}

export function resolveAgentKind(opts, config) {
  const fallback = opts.harness === "omp" ? "omp" : "agy";
  const raw = firstNonEmpty(opts.herdrAgentKind, config.herdrAgentKind, fallback);
  return isOmpHerdrAgent(raw) ? "omp" : "agy";
}

export function resolveExternalCmd(opts, config) {
  return firstNonEmpty(opts.herdrAutostartCmd, config.herdrAutostartCmd);
}

function isRunningAsRoot(deps) {
  if (typeof deps?.getUid === "function") return deps.getUid() === 0;
  return typeof process.getuid === "function" && process.getuid() === 0;
}

function buildSystemdRunArgs({ herdrBin, herdrSession, cwd, serverArgs, isRoot }) {
  const unitName = `herdr-session-${herdrSession || "default"}`;
  const scopeFlags = isRoot ? [] : ["--user"];
  return [
    ...scopeFlags,
    `--unit=${unitName}`,
    "--collect",
    "--no-block",
    "--quiet",
    "--working-directory",
    cwd,
    "--",
    herdrBin,
    ...serverArgs,
  ];
}

function launchServerViaSystemd(ctx, herdrSession, serverArgs) {
  const args = buildSystemdRunArgs({
    herdrBin: ctx.opts.herdrBin,
    herdrSession,
    cwd: ctx.cwd,
    serverArgs,
    isRoot: isRunningAsRoot(ctx.deps),
  });
  const run = execSyncSafe(ctx.spawnImpl, { bin: "systemd-run", args, cwd: ctx.cwd, timeout: 10_000 });
  if (!isRunError(run)) return { ok: true, launchMethod: "systemd-run" };
  return { ok: false, error: extractRunError(run) };
}

function detachChildHandle(child) {
  if (!child) return;
  if (typeof child.on === "function") child.on("error", () => {});
  if (typeof child.unref === "function") child.unref();
}

function resolveDetachedSpawnImpl(deps) {
  return typeof deps?.spawnDetachedImpl === "function" ? deps.spawnDetachedImpl : spawn;
}

function launchServerDetached(ctx, serverArgs) {
  const spawnDetached = resolveDetachedSpawnImpl(ctx.deps);
  try {
    const child = spawnDetached(ctx.opts.herdrBin, serverArgs, {
      cwd: ctx.cwd,
      detached: true,
      shell: false,
      stdio: "ignore",
      windowsHide: true,
    });
    detachChildHandle(child);
    return { ok: true, launchMethod: "detached_spawn" };
  } catch (err) {
    return { ok: false, error: redactSecretsSingleLine(err?.message || err, 240) };
  }
}

function launchHerdrServer(ctx, herdrSession) {
  const serverArgs = buildHerdrSessionArgs(herdrSession, ["server"]);
  if (ctx.platform === "linux") {
    const sysRes = launchServerViaSystemd(ctx, herdrSession, serverArgs);
    if (sysRes.ok) return sysRes;
  }
  return launchServerDetached(ctx, serverArgs);
}

function probeTarget(ctx, herdrSession, findPaneFn) {
  return findPaneFn({
    herdrBin: ctx.opts.herdrBin,
    herdrSession,
    herdrPane: ctx.opts.herdrPane,
    cwd: ctx.cwd,
    platform: ctx.platform,
    spawnImpl: ctx.spawnImpl,
  });
}

async function pollUntilIdlePane(ctx, herdrSession, findPaneFn, maxAttempts) {
  const sleep = resolveSleepFn(ctx.deps);
  let last = { ok: false, reason: "pane_not_ready" };
  for (let i = 0; i < maxAttempts; i += 1) {
    last = probeTarget(ctx, herdrSession, findPaneFn);
    if (last.ok) return { ok: true, target: last };
    if (i + 1 < maxAttempts) await sleep(DEFAULT_POLL_INTERVAL_MS);
  }
  return { ok: false, target: last };
}

async function waitForSocketAndPane(ctx, herdrSession, findPaneFn, maxAttempts) {
  const sleep = resolveSleepFn(ctx.deps);
  let last = { ok: false, reason: "herdr_unavailable" };
  for (let i = 0; i < maxAttempts; i += 1) {
    last = probeTarget(ctx, herdrSession, findPaneFn);
    if (last.ok) return { state: "idle", target: last };
    if (last.reason === "no_idle_agent_pane") return { state: "shell_pane", target: last };
    if (i + 1 < maxAttempts) await sleep(DEFAULT_POLL_INTERVAL_MS);
  }
  return { state: "timeout", target: last };
}

function buildAgentStartArgv(ctx, herdrSession, paneId, agentKind) {
  const agentName = normalizeHerdrAgentName(ctx.config.agent, agentKind);
  const convId = firstNonEmpty(ctx.opts.conversationAnchorId, ctx.config.conversationAnchorId);
  const resumeMode = firstNonEmpty(ctx.opts.bootResumeMode, ctx.config.bootResumeMode, "auto");
  const resumeArgs = buildBootStartArgs(resumeMode, convId, agentKind);
  const startTimeoutMs = Math.max(15_000, Math.min(120_000, ctx.opts.herdrAutostartTimeoutMs));
  const sub = ["agent", "start", agentName, "--kind", agentKind, "--pane", paneId, "--timeout", String(startTimeoutMs)];
  if (resumeArgs.length > 0) sub.push("--", ...resumeArgs);
  return { agentName, argv: buildHerdrSessionArgs(herdrSession, sub), startTimeoutMs };
}

function validateExternalAutostart(ctx, herdrSession, cmdBin) {
  if (isUnsupportedWinCmdShim(ctx.platform, cmdBin)) {
    return buildAutostartFailureResult(ctx, {
      reason: "unsupported_cmd_shim",
      strategy: "external_cmd",
      herdrSession,
      error: "Pass an .exe binary path to --herdr-autostart-cmd on Windows (cmd/bat shims are blocked).",
    });
  }
  if (!herdrSession) {
    return buildAutostartFailureResult(ctx, {
      reason: "missing_herdr_session",
      strategy: "external_cmd",
      error: "herdrSession is required when invoking herdrAutostartCmd.",
    });
  }
  return null;
}

async function awaitExternalPaneReady(ctx, herdrSession, findPaneFn) {
  const ready = await pollUntilIdlePane(ctx, herdrSession, findPaneFn, 10);
  if (ready.ok) {
    return {
      ok: true,
      target: ready.target,
      autostartMeta: { triggered: true, strategy: "external_cmd", outcome: "EXTERNAL_CMD", herdrSession },
    };
  }
  return {
    ok: false,
    failure: buildAutostartFailureResult(ctx, {
      reason: ready.target.reason || "pane_not_ready",
      strategy: "external_cmd",
      herdrSession,
      error: "Herdr pane did not become idle after external autostart command.",
    }),
  };
}

async function runExternalAutostart(ctx, herdrSession, findPaneFn) {
  const cmdBin = resolveExternalCmd(ctx.opts, ctx.config);
  const invalid = validateExternalAutostart(ctx, herdrSession, cmdBin);
  if (invalid) return { ok: false, failure: invalid };

  const run = execSyncSafe(ctx.spawnImpl, {
    bin: cmdBin,
    args: [herdrSession, "--stagger", "0"],
    cwd: ctx.cwd,
    timeout: ctx.opts.herdrAutostartTimeoutMs,
  });
  if (isRunError(run)) {
    return {
      ok: false,
      failure: buildAutostartFailureResult(ctx, {
        reason: "external_cmd_failed",
        strategy: "external_cmd",
        herdrSession,
        exitStatus: run?.status,
        error: extractRunError(run) || "external_cmd_failed",
      }),
    };
  }
  return awaitExternalPaneReady(ctx, herdrSession, findPaneFn);
}

function buildNativeSuccess(target, herdrSession, outcome, launchMethod) {
  const autostartMeta = { triggered: true, strategy: "native", outcome, herdrSession: herdrSession || null };
  if (launchMethod) autostartMeta.launchMethod = launchMethod;
  return { ok: true, target, autostartMeta };
}

async function handleAutoRestoreRace(ctx, herdrSession, findPaneFn, launchMethod) {
  const ready = await pollUntilIdlePane(ctx, herdrSession, findPaneFn, 12);
  if (ready.ok) return buildNativeSuccess(ready.target, herdrSession, "AUTO_RESTORED", launchMethod);
  return {
    ok: false,
    failure: buildAutostartFailureResult(ctx, {
      reason: ready.target.reason || "auto_restore_not_ready",
      strategy: "native",
      herdrSession,
      launchMethod,
      error: "Herdr auto-restored agent did not become idle within timeout.",
    }),
  };
}

function failNativeAgentStart(ctx, paneSpec, run) {
  return {
    ok: false,
    failure: buildAutostartFailureResult(ctx, {
      reason: "agent_start_failed",
      strategy: "native",
      herdrSession: paneSpec.herdrSession,
      launchMethod: paneSpec.launchMethod,
      exitStatus: run?.status,
      error: extractRunError(run) || "agent_start_failed",
    }),
  };
}

async function awaitStartedAgentIdle(ctx, paneSpec) {
  const ready = await pollUntilIdlePane(ctx, paneSpec.herdrSession, paneSpec.findPaneFn, 8);
  if (ready.ok) return buildNativeSuccess(ready.target, paneSpec.herdrSession, "AGENT_STARTED", paneSpec.launchMethod);
  return {
    ok: false,
    failure: buildAutostartFailureResult(ctx, {
      reason: ready.target.reason || "pane_not_ready",
      strategy: "native",
      herdrSession: paneSpec.herdrSession,
      launchMethod: paneSpec.launchMethod,
      error: "Agent started in shell pane but did not report idle status.",
    }),
  };
}

async function startAgentInShellPane(ctx, paneSpec) {
  const startCmd = buildAgentStartArgv(ctx, paneSpec.herdrSession, paneSpec.paneId, paneSpec.agentKind);
  const run = execSyncSafe(ctx.spawnImpl, {
    bin: ctx.opts.herdrBin,
    args: startCmd.argv,
    cwd: ctx.cwd,
    timeout: startCmd.startTimeoutMs + 5_000,
  });
  if (isRunError(run)) {
    if (isHerdrAutoRestoreRaceError(run)) {
      return handleAutoRestoreRace(ctx, paneSpec.herdrSession, paneSpec.findPaneFn, paneSpec.launchMethod);
    }
    return failNativeAgentStart(ctx, paneSpec, run);
  }
  return awaitStartedAgentIdle(ctx, paneSpec);
}

function failServerTimeout(ctx, herdrSession, waited, launchMethod) {
  const reason = waited.target.reason === "pane_busy" ? "pane_busy" : "socket_timeout";
  return {
    ok: false,
    failure: buildAutostartFailureResult(ctx, {
      reason,
      strategy: "native",
      herdrSession,
      launchMethod,
      error: "Timed out waiting for Herdr server socket and workspace pane.",
    }),
  };
}

async function ensureServerAndPane(ctx, target, herdrSession, findPaneFn) {
  if (target.reason === "no_idle_agent_pane") {
    return { ok: true, state: "shell_pane", target, launchMethod: "existing_session" };
  }
  const launch = launchHerdrServer(ctx, herdrSession);
  if (!launch.ok) {
    return {
      ok: false,
      failure: buildAutostartFailureResult(ctx, {
        reason: "server_start_failed",
        strategy: "native",
        herdrSession,
        error: launch.error || "server_start_failed",
      }),
    };
  }
  const pollCount = Math.max(4, Math.min(30, Math.ceil(ctx.opts.herdrAutostartTimeoutMs / 1_000)));
  const waited = await waitForSocketAndPane(ctx, herdrSession, findPaneFn, pollCount);
  if (waited.state === "timeout") return failServerTimeout(ctx, herdrSession, waited, launch.launchMethod);
  return { ok: true, state: waited.state, target: waited.target, launchMethod: launch.launchMethod };
}

function resolveShellPaneId(opts, readyServer) {
  return firstNonEmpty(opts.herdrPane, readyServer.target?.matchedPaneIds?.[0]);
}

async function runNativeAutostart(ctx, target, herdrSession, findPaneFn) {
  const readyServer = await ensureServerAndPane(ctx, target, herdrSession, findPaneFn);
  if (!readyServer.ok) return readyServer;
  if (readyServer.state === "idle") {
    return buildNativeSuccess(readyServer.target, herdrSession, "AUTO_RESTORED", readyServer.launchMethod);
  }
  const paneId = resolveShellPaneId(ctx.opts, readyServer);
  if (!paneId) {
    return {
      ok: false,
      failure: buildAutostartFailureResult(ctx, {
        reason: "no_matching_pane",
        strategy: "native",
        herdrSession,
        launchMethod: readyServer.launchMethod,
        error: "Herdr server started but no matching workspace pane was found.",
      }),
    };
  }
  return startAgentInShellPane(ctx, {
    herdrSession,
    paneId,
    agentKind: resolveAgentKind(ctx.opts, ctx.config),
    launchMethod: readyServer.launchMethod,
    findPaneFn,
  });
}

function buildDryRunPlan(ctx, herdrSession) {
  const externalCmd = resolveExternalCmd(ctx.opts, ctx.config);
  const agentKind = resolveAgentKind(ctx.opts, ctx.config);
  if (externalCmd) {
    return {
      strategy: "external_cmd",
      herdrSession,
      agentKind,
      command: [externalCmd, herdrSession, "--stagger", "0"],
    };
  }
  return {
    strategy: "native",
    herdrSession,
    agentKind,
    command: [ctx.opts.herdrBin, ...buildHerdrSessionArgs(herdrSession, ["server"])],
  };
}

export async function attemptHerdrAutostart(ctx, target, requestedSession, findPaneFn) {
  const eligibility = evaluateHerdrAutostartEligibility(ctx, target);
  if (eligibility.decision === "skip") return { outcome: "skip", skipReason: eligibility.reason };
  if (eligibility.decision === "deferred") {
    return { outcome: "deferred", reason: eligibility.reason, nextAllowedInMs: eligibility.nextAllowedInMs };
  }
  const herdrSession = resolveTargetHerdrSession(requestedSession, target);
  if (ctx.opts.dryRun) {
    return { outcome: "result", result: buildAutostartDryRunResult(ctx, buildDryRunPlan(ctx, herdrSession)) };
  }
  recordAutostartAttemptTimestamp(ctx);
  const externalCmd = resolveExternalCmd(ctx.opts, ctx.config);
  const res = externalCmd
    ? await runExternalAutostart(ctx, herdrSession, findPaneFn)
    : await runNativeAutostart(ctx, target, herdrSession, findPaneFn);
  if (!res.ok) return { outcome: "result", result: res.failure };
  return { outcome: "woken", target: res.target, autostartMeta: res.autostartMeta };
}
