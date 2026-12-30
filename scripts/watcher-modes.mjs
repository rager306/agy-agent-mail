/**
 * Herdr pane discovery/staging, headless worktree dispatch + failure reporting,
 * and opt-in Decision 2 triage execution for `mail-watcher.mjs`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  buildHerdrSessionArgs,
  extractHeadlessConversationId,
  isOmpHerdrAgent,
  isUnsupportedWinCmdShim,
  probeHerdrSnapshot,
  probeOmpPaneScreenBusy,
  resolveHerdrAgentStatus,
} from "./cli-surface.mjs";
import { evaluateWatcherTriage, resolveWatcherDecisionEnabled } from "./mail-decision.mjs";
import {
  normalizeWorkspacePath,
  redactSecretsSingleLine,
  replyMessage,
  resolveGitWorktreeParent,
  sanitizeId,
  sanitizeSingleLine,
  sendMessage,
} from "./mail-lib.mjs";
import {
  buildDispatchArgv,
  buildDispatchPrompt,
  buildHerdrFyiPrompt,
  isAutonomousGoBatch,
  isFyiOnlyBatch,
  MAX_DISPATCH_IDS,
  normalizeSeenIds,
  summarizeMessage,
} from "./watcher-args.mjs";
import { attemptHerdrAutostart } from "./watcher-herdr-autostart.mjs";
import {
  buildNotifyEvent,
  checkRateLimit,
  emitNotifyResult,
  execSyncSafe,
  postWebhookSafe,
  resolveWebhookUrl,
  saveWatcherState,
} from "./watcher-state.mjs";

const WIN_CMD_SHIM_RE = /\.(?:cmd|bat)$/i;
const HERDR_IDLE_STATUSES = new Set(["idle", "done"]);
const HERDR_BUSY_STATUSES = new Set(["working", "blocked"]);

function isRootDirectory(normPath) {
  return normPath === "/" || /^[a-z]:$/i.test(normPath);
}

function isNestedWorkspaceDir(paneDir, targetDir) {
  if (isRootDirectory(paneDir) || isRootDirectory(targetDir)) return false;
  return paneDir.startsWith(`${targetDir}/`) || targetDir.startsWith(`${paneDir}/`);
}

function getPaneDirs(pane, platform) {
  return [pane.foreground_cwd, pane.cwd].map((d) => normalizeWorkspacePath(String(d || ""), platform)).filter(Boolean);
}

function matchPanesByWorkspace(allPanes, cwd, platform) {
  const targets = [
    normalizeWorkspacePath(cwd, platform),
    normalizeWorkspacePath(resolveGitWorktreeParent(cwd), platform),
  ].filter(Boolean);

  const exact = [];
  const nested = [];
  for (const pane of allPanes) {
    const paneDirs = getPaneDirs(pane, platform);
    if (paneDirs.some((d) => targets.includes(d))) exact.push(pane);
    else if (paneDirs.some((d) => targets.some((t) => isNestedWorkspaceDir(d, t)))) nested.push(pane);
  }
  return exact.length > 0 ? exact : nested;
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

export function findHerdrTargetPane({ herdrBin, herdrSession, herdrPane, cwd, platform, spawnImpl }) {
  const snapshot = probeHerdrSnapshot({ herdrBin, herdrSession, cwd, spawnImpl });
  if (!snapshot.ok) return { ok: false, reason: "herdr_unavailable" };
  if (snapshot.panes.length === 0) return { ok: false, reason: "no_matching_pane" };

  const matched = herdrPane
    ? snapshot.panes.filter((p) => p.pane_id === herdrPane)
    : matchPanesByWorkspace(snapshot.panes, cwd, platform);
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

function runGitSafe(spawnImpl, args, cwd) {
  return execSyncSafe(spawnImpl, { bin: "git", args, cwd, timeout: 15_000 });
}

function formatGitErr(res) {
  return redactSecretsSingleLine(res?.stderr || res?.error?.message || "", 200);
}

function isOkWithStdout(res) {
  if (res?.error || res?.status !== 0) return false;
  return String(res.stdout || "").trim().length > 0;
}

function buildWorktreePath(watcherDir, key, primaryMsgId) {
  const safeMsg = sanitizeId(String(primaryMsgId ?? "msg")) || "msg";
  const wtPath = path.join(watcherDir, "worktrees", `${key}-${safeMsg}-${crypto.randomBytes(3).toString("hex")}`);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  return wtPath;
}

function createIsolatedWorktree({ cwd, watcherDir, key, primaryMsgId, spawnImpl }) {
  const top = runGitSafe(spawnImpl, ["-C", cwd, "rev-parse", "--show-toplevel"], cwd);
  if (!isOkWithStdout(top)) return { ok: false, reason: "not_a_git_repo", error: formatGitErr(top) };
  const repoRoot = String(top.stdout).trim();

  const headRes = runGitSafe(spawnImpl, ["-C", repoRoot, "rev-parse", "HEAD"], cwd);
  if (!isOkWithStdout(headRes)) return { ok: false, reason: "git_head_unavailable", error: formatGitErr(headRes) };
  const baseHead = String(headRes.stdout).trim();

  const wtPath = buildWorktreePath(watcherDir, key, primaryMsgId);
  const addRes = runGitSafe(spawnImpl, ["-C", repoRoot, "worktree", "add", "--detach", wtPath, "HEAD"], cwd);
  if (addRes?.error || addRes?.status !== 0) {
    return { ok: false, reason: "git_worktree_add_failed", error: formatGitErr(addRes) };
  }
  return { ok: true, repoRoot, baseHead, wtPath };
}

function isCmdOkWithOutput(res, expected) {
  if (res?.error || res?.status !== 0) return false;
  return String(res.stdout || "").trim() === expected;
}

function isWorktreeUntouched(statusRes, headRes, baseHead) {
  if (!isCmdOkWithOutput(statusRes, "")) return false;
  return isCmdOkWithOutput(headRes, baseHead);
}

function cleanupWorktreeIfClean({ repoRoot, baseHead, wtPath, spawnImpl }) {
  const statusRes = runGitSafe(spawnImpl, ["-C", wtPath, "status", "--porcelain"], repoRoot);
  const headRes = runGitSafe(spawnImpl, ["-C", wtPath, "rev-parse", "HEAD"], repoRoot);
  if (!isWorktreeUntouched(statusRes, headRes, baseHead)) {
    return { cleaned: false, preservedReason: "dirty_or_committed" };
  }
  const rmRes = runGitSafe(spawnImpl, ["-C", repoRoot, "worktree", "remove", wtPath], repoRoot);
  const cleaned = !rmRes?.error && rmRes?.status === 0;
  return { cleaned, preservedReason: cleaned ? null : "remove_failed" };
}

function isRunStalled(run) {
  if (run?.error?.code === "ETIMEDOUT") return true;
  return run?.signal === "SIGTERM" || run?.signal === "SIGKILL";
}

function extractRedactedRunTail(run, maxLen = 400) {
  return redactSecretsSingleLine(run?.stderr || run?.error?.message || "", maxLen, { tail: true });
}

function appendOptionalFailureDetails(lines, run, worktreePath) {
  if (run?.error?.code) lines.push(`- **Error code:** ${sanitizeSingleLine(run.error.code, 40)}`);
  if (worktreePath) lines.push(`- **Preserved worktree:** \`${sanitizeSingleLine(worktreePath, 240)}\``);
  const stderrTail = extractRedactedRunTail(run, 400);
  if (stderrTail) lines.push(`- **Stderr tail (redacted):** ${stderrTail}`);
}

function buildFailureMarkdown(tag, primaryMsg, run, worktreePath) {
  const lines = [
    `## ${tag} Automated Dispatch for #${sanitizeSingleLine(primaryMsg?.id ?? "?", 24)}`,
    "",
    `- **Exit status:** ${run?.status ?? "null"}`,
    `- **Signal:** ${run?.signal ?? "none"}`,
  ];
  appendOptionalFailureDetails(lines, run, worktreePath);
  return lines.join("\n");
}

async function sendFallbackFailureMessage(ctx, tag, bodyMd) {
  const { config, primaryMsg, fetchImpl } = ctx;
  const from = String(primaryMsg?.from || "").trim();
  if (!from) return null;
  const sendRes = await sendMessage(
    config,
    {
      to: [from],
      subject: `${tag} Dispatch failed for #${sanitizeSingleLine(primaryMsg?.id ?? "?", 24)}`,
      bodyMd,
      threadId: primaryMsg?.thread_id ? String(primaryMsg.thread_id) : String(primaryMsg?.id ?? ""),
      importance: "high",
      ackRequired: false,
    },
    { fetchImpl, timeoutMs: 5_000 },
  );
  if (sendRes.ok) return { delivered: true, method: "send_message", tag };
  return { delivered: false, method: "send_message", tag, error: sendRes.error };
}

async function reportDispatchFailure(ctx) {
  const { config, primaryMsg, run, worktreePath, fetchImpl } = ctx;
  const tag = isRunStalled(run) ? "[STALLED]" : "[FAILED]";
  const bodyMd = buildFailureMarkdown(tag, primaryMsg, run, worktreePath);

  const replyRes = await replyMessage(
    config,
    { messageId: Number(primaryMsg?.id), bodyMd, importance: "high", ackRequired: false },
    { fetchImpl, timeoutMs: 5_000 },
  );
  if (replyRes.ok) return { delivered: true, method: "reply_message", tag };
  const fallback = await sendFallbackFailureMessage(ctx, tag, bodyMd);
  return fallback || { delivered: false, method: "reply_message", tag, error: replyRes.error };
}

function partitionTriagedMessages(triageSlice, resultsById) {
  const buckets = { blocked: [], ignored: [], notifyOnly: [], proceed: [] };
  for (const m of triageSlice) {
    const verdict = resultsById.get(String(m.id))?.verdict;
    if (verdict === "blocked_injection") buckets.blocked.push(m);
    else if (verdict === "ignore") buckets.ignored.push(m);
    else if (verdict === "notify_only") buckets.notifyOnly.push(m);
    else buckets.proceed.push(m);
  }
  return buckets;
}

function buildTriageSummary(triage) {
  if (triage.ok) {
    return {
      status: triage.status,
      model: triage.model,
      latencyMs: triage.latencyMs,
      blockedIds: triage.blockedIds,
      routes: triage.routes,
      fallback: false,
    };
  }
  const summary = { status: triage.status, fallback: true };
  if (triage.model) summary.model = triage.model;
  if (typeof triage.latencyMs === "number") summary.latencyMs = triage.latencyMs;
  return summary;
}

function buildInjectionEvent(ctx, blockedSummaries, triageSummary, dryRun) {
  return {
    event: "agent_mail_injection_blocked",
    mode: ctx.opts.mode,
    dryRun,
    agent: ctx.config.agent,
    hubProject: ctx.config.hubProject,
    blockedCount: blockedSummaries.length,
    messages: blockedSummaries,
    decisionTriage: triageSummary,
  };
}

function persistSeenIdsIfLive(ctx, nextSeen) {
  if (ctx.opts.dryRun) return;
  saveWatcherState(
    ctx.statePath,
    ctx.prev,
    {
      seenIds: nextSeen,
      dispatchHistory: ctx.prevDispatches,
      lastPollTs: ctx.now,
    },
    ctx.lockFence || null,
  );
}

function buildTriagedIgnoredResult(ctx, ignored, triageSummary) {
  return {
    silent: false,
    status: "triaged_ignored",
    output: {
      event: "agent_mail_triaged_ignored",
      mode: ctx.opts.mode,
      dryRun: ctx.opts.dryRun,
      agent: ctx.config.agent,
      hubProject: ctx.config.hubProject,
      messages: ignored.map(summarizeMessage),
      decisionTriage: triageSummary,
    },
    exitCode: 0,
  };
}

async function handleAllDroppedTriage(ctx, buckets, blockedSummaries, triageSummary) {
  if (buckets.blocked.length === 0) return buildTriagedIgnoredResult(ctx, buckets.ignored, triageSummary);
  const webhookUrl = resolveWebhookUrl(ctx.opts, ctx.env);
  const event = buildInjectionEvent(ctx, blockedSummaries, triageSummary, ctx.opts.dryRun);
  if (webhookUrl && !ctx.opts.dryRun) {
    event.webhook = await postWebhookSafe(webhookUrl, event, ctx.deps.fetchImpl ?? globalThis.fetch);
  }
  return { silent: false, status: "injection_blocked", output: event, exitCode: 0 };
}

async function handleNotifyOnlyTriage(ctx, payload) {
  const { notifyOnly, activeSeenList, blockedSummaries, triageSummary } = payload;
  const notifyRes = await emitNotifyResult({ ...ctx, fresh: notifyOnly, seenList: activeSeenList });
  if (notifyRes.output) {
    notifyRes.output.decisionTriage = triageSummary;
    if (blockedSummaries.length > 0) notifyRes.output.blockedInjectionMessages = blockedSummaries;
  }
  return { ...notifyRes, status: notifyRes.status === "notified" ? "triaged_notify_only" : notifyRes.status };
}

async function deliverMixedNotifySubset(ctx, notifyOnly, activeSeenList, triageSummary) {
  const summaries = notifyOnly.map(summarizeMessage);
  const webhookUrl = resolveWebhookUrl(ctx.opts, ctx.env);
  let webhookOk = true;
  if (webhookUrl && !ctx.opts.dryRun) {
    const payload = { ...buildNotifyEvent(ctx.config, summaries, false), decisionTriage: triageSummary };
    const whRes = await postWebhookSafe(webhookUrl, payload, ctx.deps.fetchImpl ?? globalThis.fetch);
    webhookOk = whRes.sent;
  }
  let nextSeen = activeSeenList;
  if (webhookOk) {
    nextSeen = normalizeSeenIds([...activeSeenList, ...notifyOnly.map((m) => String(m.id))]);
    persistSeenIdsIfLive(ctx, nextSeen);
  }
  return { mixedNotifySummaries: summaries, activeSeenList: nextSeen };
}

async function emitMixedInjectionAlertIfEnabled(ctx, blockedSummaries, triageSummary) {
  if (blockedSummaries.length === 0 || ctx.opts.dryRun) return;
  const webhookUrl = resolveWebhookUrl(ctx.opts, ctx.env);
  if (!webhookUrl) return;
  const alert = buildInjectionEvent(ctx, blockedSummaries, triageSummary, false);
  await postWebhookSafe(webhookUrl, alert, ctx.deps.fetchImpl ?? globalThis.fetch);
}

function recordDroppedTriageIds(ctx, buckets) {
  const droppedIds = [...buckets.blocked, ...buckets.ignored].map((m) => String(m.id));
  if (droppedIds.length === 0) return ctx.seenList;
  const activeSeenList = normalizeSeenIds([...ctx.seenList, ...droppedIds]);
  persistSeenIdsIfLive(ctx, activeSeenList);
  return activeSeenList;
}

async function applyExecModeTriageBuckets(ctx, buckets, triageSummary) {
  const blockedSummaries = buckets.blocked.map(summarizeMessage);
  let activeSeenList = recordDroppedTriageIds(ctx, buckets);

  if (buckets.proceed.length === 0 && buckets.notifyOnly.length === 0) {
    return { earlyResult: await handleAllDroppedTriage(ctx, buckets, blockedSummaries, triageSummary) };
  }
  await emitMixedInjectionAlertIfEnabled(ctx, blockedSummaries, triageSummary);

  if (buckets.proceed.length === 0) {
    const early = await handleNotifyOnlyTriage(ctx, {
      notifyOnly: buckets.notifyOnly,
      activeSeenList,
      blockedSummaries,
      triageSummary,
    });
    return { earlyResult: early };
  }

  let mixedNotifySummaries = [];
  if (buckets.notifyOnly.length > 0) {
    const mixed = await deliverMixedNotifySubset(ctx, buckets.notifyOnly, activeSeenList, triageSummary);
    mixedNotifySummaries = mixed.mixedNotifySummaries;
    activeSeenList = mixed.activeSeenList;
  }

  return {
    earlyResult: null,
    fresh: buckets.proceed,
    activeSeenList,
    triageSummary,
    blockedSummaries,
    mixedNotifySummaries,
  };
}

export async function runDecisionTriageStep(ctx) {
  const passthrough = {
    earlyResult: null,
    fresh: ctx.fresh,
    activeSeenList: ctx.seenList,
    triageSummary: null,
    blockedSummaries: [],
    mixedNotifySummaries: [],
  };
  if (!resolveWatcherDecisionEnabled(ctx.opts, ctx.env, ctx.deps)) return passthrough;

  const triageSlice = ctx.fresh.slice(0, MAX_DISPATCH_IDS);
  const triage = await evaluateWatcherTriage(triageSlice, ctx.opts, ctx.env, ctx.deps);
  const triageSummary = buildTriageSummary(triage);
  if (!triage.ok || ctx.opts.mode === "notify") return { ...passthrough, triageSummary };

  const buckets = partitionTriagedMessages(triageSlice, triage.resultsById);
  return applyExecModeTriageBuckets(ctx, buckets, triageSummary);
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

function resolveHerdrAction(opts, isFyi) {
  if (!opts.herdrSubmit) return "stage";
  return isFyi ? "fyi_submit" : "submit";
}

function buildHerdrCommand({ opts, paneId, promptText, herdrSession = "", isFyi = false }) {
  const action = resolveHerdrAction(opts, isFyi);
  const subargs = opts.herdrSubmit
    ? ["agent", "prompt", paneId, promptText]
    : ["pane", "send-text", paneId, promptText];
  return { action, argv: buildHerdrSessionArgs(herdrSession, subargs) };
}

function buildHerdrFailureResult(info) {
  const { action, paneId, herdrSession, toast, run, summaries } = info;
  const output = {
    event: "agent_mail_herdr_failed",
    action,
    paneId,
    toastSent: toast.sent,
    exitStatus: run?.status ?? null,
    error: extractRedactedRunTail(run, 240) || null,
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

const HERDR_SUCCESS_META = {
  stage: { event: "agent_mail_herdr_staged", status: "herdr_staged" },
  submit: { event: "agent_mail_herdr_submitted", status: "herdr_submitted" },
  fyi_submit: { event: "agent_mail_herdr_fyi_submitted", status: "herdr_fyi_submitted" },
};

function persistAndBuildHerdrSuccess({
  ctx,
  paneId,
  action,
  autonomous = false,
  toast,
  herdrSession = "",
  autostartMeta = null,
}) {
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

function sendHerdrSummaryToast(ctx, herdrSession = "") {
  const { opts, config, cwd, summaries, spawnImpl } = ctx;
  const body = `${summaries.length} new: ${summaries.map((m) => `#${m.id} (${m.from})`).join(", ")}`;
  return sendHerdrToastSafe({
    herdrBin: opts.herdrBin,
    herdrSession,
    cwd,
    title: `Agent Mail (${config.agent})`,
    body,
    spawnImpl,
  });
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
  const { opts, platform, summaries } = ctx;
  if (opts.herdrSubmit) {
    const rl = checkRateLimit({ ...ctx, cooldownMs: opts.cooldownMs, maxPerHour: opts.maxPerHour });
    if (rl.limited) return rl.result;
  }
  if (isUnsupportedWinCmdShim(platform, opts.herdrBin)) return buildHerdrCmdShimError(opts.herdrBin, summaries);
  return null;
}

function resolvePreferredSession(primary, fallback) {
  return primary || fallback || "";
}

function executeHerdrDelivery({ ctx, paneId, herdrSession, cmd, autostartMeta = null }) {
  const toast = sendHerdrSummaryToast(ctx, herdrSession);
  const run = execSyncSafe(ctx.spawnImpl, { bin: ctx.opts.herdrBin, args: cmd.argv, cwd: ctx.cwd, timeout: 15_000 });
  if (run?.error || run?.status !== 0) {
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

function resolveHerdrPromptSpec(opts, config, batch) {
  const isFyi = Boolean(opts.herdrSubmit && opts.herdrFyiSubmit && isFyiOnlyBatch(batch));
  const autonomous = !isFyi && isAutonomousGoBatch(batch, config, opts);
  const promptText = isFyi ? buildHerdrFyiPrompt(config, batch) : buildDispatchPrompt(config, batch, opts);
  return { isFyi, autonomous, promptText };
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

export async function runHerdrMode(ctx) {
  const early = checkHerdrPreconditions(ctx);
  if (early) return early;

  const { opts, config, cwd, platform, spawnImpl, batch } = ctx;
  const requestedSession = resolvePreferredSession(opts.herdrSession, config.herdrSession);
  const initialTarget = findHerdrTargetPane({
    herdrBin: opts.herdrBin,
    herdrSession: requestedSession,
    herdrPane: opts.herdrPane,
    cwd,
    platform,
    spawnImpl,
  });
  const resolved = await resolveOrWakeHerdrTarget(ctx, initialTarget, requestedSession);
  if (!resolved.ok) return resolved.result;

  const paneId = resolved.target.pane.pane_id;
  const herdrSession = resolvePreferredSession(resolved.target.herdrSession, requestedSession);
  const { isFyi, autonomous, promptText } = resolveHerdrPromptSpec(opts, config, batch);
  const cmd = { ...buildHerdrCommand({ opts, paneId, promptText, herdrSession, isFyi }), autonomous };
  if (opts.dryRun) return buildHerdrDryRunResult(ctx, paneId, cmd, herdrSession);
  return executeHerdrDelivery({ ctx, paneId, herdrSession, cmd, autostartMeta: resolved.autostartMeta });
}

function resolveDispatchWorktree(ctx) {
  if (!ctx.opts.worktree) return { ok: true, execCwd: ctx.cwd, wtInfo: null };
  const wt = createIsolatedWorktree({
    cwd: ctx.cwd,
    watcherDir: ctx.watcherDir,
    key: ctx.key,
    primaryMsgId: ctx.batch[0]?.id,
    spawnImpl: ctx.spawnImpl,
  });
  if (!wt.ok) {
    return {
      ok: false,
      result: {
        silent: false,
        status: "dispatch_failed",
        output: {
          event: "agent_mail_dispatch_failed",
          reason: wt.reason,
          error: wt.error || null,
          messages: ctx.summaries,
        },
        exitCode: 1,
      },
    };
  }
  return { ok: true, execCwd: wt.wtPath, wtInfo: wt };
}

function finalizeDispatchWorktree(wtInfo, failed, spawnImpl) {
  if (!wtInfo) return null;
  if (failed) return false;
  return cleanupWorktreeIfClean({ ...wtInfo, spawnImpl }).cleaned;
}

function formatDispatchError(run) {
  return run.error ? redactSecretsSingleLine(run.error.message || run.error, 240, { tail: true }) : null;
}

function attachOptionalHeadlessConvId(output, cliJsonOutput, failed, stdout) {
  if (!cliJsonOutput || failed) return;
  const convId = extractHeadlessConversationId(stdout);
  if (convId) output.conversationId = convId;
}

function buildDispatchOutput(ctx, runState) {
  const { failed, dispatchBin, execCwd, run, wtInfo, worktreeCleaned } = runState;
  const output = {
    event: failed ? "agent_mail_dispatch_failed" : "agent_mail_dispatched",
    harness: ctx.opts.harness,
    bin: dispatchBin,
    cwd: execCwd,
    exitStatus: run.status ?? null,
    signal: run.signal ?? null,
    error: formatDispatchError(run),
    ...ctx.triageExtras,
    messages: ctx.summaries,
  };
  attachOptionalHeadlessConvId(output, ctx.opts.cliJsonOutput, failed, run.stdout);
  if (wtInfo) {
    output.worktreePath = wtInfo.wtPath;
    output.worktreeCleaned = worktreeCleaned;
  }
  return output;
}

function buildCmdShimError(opts, dispatchBin, summaries) {
  return {
    silent: false,
    status: "dispatch_failed",
    output: {
      event: "agent_mail_dispatch_failed",
      reason: "unsupported_cmd_shim",
      harness: opts.harness,
      bin: dispatchBin,
      hint: "Pass an .exe binary path to --agy-bin/--omp-bin on Windows (cmd/bat shims are blocked under shell: false).",
      messages: summaries,
    },
    exitCode: 1,
  };
}

function buildDispatchDryRunResult(ctx, dispatchBin, argv) {
  return {
    silent: false,
    status: "dry_run_dispatch",
    output: {
      event: "agent_mail_dispatch_dry_run",
      harness: ctx.opts.harness,
      bin: dispatchBin,
      cwd: ctx.cwd,
      worktree: ctx.opts.worktree,
      argv,
      ...ctx.triageExtras,
      messages: ctx.summaries,
    },
    exitCode: 0,
  };
}

function isDispatchRunFailed(run) {
  return Boolean(run.error || run.status !== 0 || run.signal);
}

async function attachDispatchFailureAlerts(ctx, output, run, worktreePath) {
  output.failureReply = await reportDispatchFailure({
    config: ctx.config,
    primaryMsg: ctx.batch[0],
    run,
    worktreePath,
    fetchImpl: ctx.deps.fetchImpl,
  });
  const webhookUrl = resolveWebhookUrl(ctx.opts, ctx.env);
  if (webhookUrl) {
    output.webhook = await postWebhookSafe(webhookUrl, output, ctx.deps.fetchImpl ?? globalThis.fetch);
  }
}

function resolveDispatchPreconditions(ctx) {
  const { opts, config, platform, batch, summaries } = ctx;
  const rl = checkRateLimit({ ...ctx, cooldownMs: opts.cooldownMs, maxPerHour: opts.maxPerHour });
  if (rl.limited) return { early: rl.result };

  const dispatchBin = opts.harness === "omp" ? opts.ompBin : opts.agyBin;
  if (platform === "win32" && WIN_CMD_SHIM_RE.test(dispatchBin)) {
    return { early: buildCmdShimError(opts, dispatchBin, summaries) };
  }

  const argv = buildDispatchArgv(config, batch, opts);
  if (opts.dryRun) return { early: buildDispatchDryRunResult(ctx, dispatchBin, argv) };

  const wtSetup = resolveDispatchWorktree(ctx);
  if (!wtSetup.ok) return { early: wtSetup.result };
  return { early: null, dispatchBin, argv, wtSetup };
}

function persistDispatchStateBeforeExec(ctx) {
  saveWatcherState(
    ctx.statePath,
    ctx.prev,
    {
      seenIds: ctx.nextSeen,
      dispatchHistory: [...ctx.prevDispatches, ctx.now],
      lastPollTs: ctx.now,
      lastDispatchTs: ctx.now,
    },
    ctx.lockFence || null,
  );
}

function buildDispatchReturn(failed, output) {
  return { silent: false, status: failed ? "dispatch_failed" : "dispatched", output, exitCode: failed ? 1 : 0 };
}

export async function runDispatchMode(ctx) {
  const prep = resolveDispatchPreconditions(ctx);
  if (prep.early) return prep.early;

  persistDispatchStateBeforeExec(ctx);
  const run = execSyncSafe(ctx.spawnImpl, {
    bin: prep.dispatchBin,
    args: prep.argv,
    cwd: prep.wtSetup.execCwd,
    timeout: ctx.opts.dispatchTimeoutMs,
  });
  const failed = isDispatchRunFailed(run);
  const worktreeCleaned = finalizeDispatchWorktree(prep.wtSetup.wtInfo, failed, ctx.spawnImpl);
  const output = buildDispatchOutput(ctx, {
    failed,
    dispatchBin: prep.dispatchBin,
    execCwd: prep.wtSetup.execCwd,
    run,
    wtInfo: prep.wtSetup.wtInfo,
    worktreeCleaned,
  });

  if (failed) await attachDispatchFailureAlerts(ctx, output, run, prep.wtSetup.wtInfo?.wtPath || "");
  return buildDispatchReturn(failed, output);
}
