/**
 * Herdr pane discovery/staging, headless worktree dispatch + failure reporting,
 * and opt-in Decision 2 triage execution for `mail-watcher.mjs`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { extractHeadlessConversationId, isUnsupportedWinCmdShim } from "./cli-surface.mjs";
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
  MAX_DISPATCH_IDS,
  normalizeSeenIds,
  summarizeMessage,
} from "./watcher-args.mjs";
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

function mergePanesById(rawPanes, rawAgents) {
  const byPaneId = new Map();
  for (const item of [...rawPanes, ...rawAgents]) {
    if (!item || typeof item !== "object") continue;
    const pid = String(item.pane_id || item.paneId || item.id || "").trim();
    if (!pid) continue;
    byPaneId.set(pid, { ...(byPaneId.get(pid) || {}), ...item, pane_id: pid });
  }
  return [...byPaneId.values()];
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

function selectIdleOrReportReason(matched) {
  const idle = matched.filter((p) => HERDR_IDLE_STATUSES.has(String(p.agent_status || "").toLowerCase()));
  if (idle.length > 0) {
    idle.sort((a, b) => Number(Boolean(b.focused)) - Number(Boolean(a.focused)));
    return { ok: true, pane: idle[0] };
  }
  const busy = matched.some((p) => HERDR_BUSY_STATUSES.has(String(p.agent_status || "").toLowerCase()));
  return {
    ok: false,
    reason: busy ? "pane_busy" : "no_idle_agent_pane",
    matchedPaneIds: matched.map((p) => p.pane_id),
  };
}

function runHerdrList(spawnImpl, herdrBin, subcmd, cwd) {
  const res = execSyncSafe(spawnImpl, { bin: herdrBin, args: [subcmd, "list"], cwd, timeout: 5_000 });
  const ok = !res?.error && res?.status === 0;
  return { ok, parsed: ok ? parseJsonSafe(res.stdout) : null };
}

export function findHerdrTargetPane({ herdrBin, herdrPane, cwd, platform, spawnImpl }) {
  const agents = runHerdrList(spawnImpl, herdrBin, "agent", cwd);
  const panes = runHerdrList(spawnImpl, herdrBin, "pane", cwd);
  if (!agents.ok && !panes.ok) return { ok: false, reason: "herdr_unavailable" };

  const allPanes = mergePanesById(
    extractResultArray(panes.parsed, "panes"),
    extractResultArray(agents.parsed, "agents"),
  );
  if (allPanes.length === 0) return { ok: false, reason: "no_matching_pane" };

  const matched = herdrPane
    ? allPanes.filter((p) => p.pane_id === herdrPane)
    : matchPanesByWorkspace(allPanes, cwd, platform);
  if (matched.length === 0) return { ok: false, reason: "no_matching_pane" };
  return selectIdleOrReportReason(matched);
}

function sendHerdrToastSafe({ herdrBin, cwd, title, body, spawnImpl }) {
  try {
    const res = execSyncSafe(spawnImpl, {
      bin: herdrBin,
      args: ["notification", "show", title, "--body", body],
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
  saveWatcherState(ctx.statePath, ctx.prev, {
    seenIds: nextSeen,
    dispatchHistory: ctx.prevDispatches,
    lastPollTs: ctx.now,
  });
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

function buildHerdrDeferredResult(ctx, reason) {
  return {
    silent: false,
    status: "herdr_deferred",
    output: {
      event: "agent_mail_herdr_deferred",
      reason,
      agent: ctx.config.agent,
      hubProject: ctx.config.hubProject,
      count: ctx.summaries.length,
      ...ctx.triageExtras,
      messages: ctx.summaries,
    },
    exitCode: 0,
  };
}

async function handleMissingHerdrPane(ctx, reason) {
  if (!ctx.opts.herdrFallbackNotify) return buildHerdrDeferredResult(ctx, reason);
  const fallback = await emitNotifyResult({ ...ctx, fresh: ctx.batch, seenList: ctx.activeSeenList });
  if (fallback.output) {
    fallback.output.herdrFallbackReason = reason;
    Object.assign(fallback.output, ctx.triageExtras);
  }
  return fallback;
}

function buildHerdrCommand(opts, paneId, promptText) {
  const action = opts.herdrSubmit ? "submit" : "stage";
  const argv = opts.herdrSubmit ? ["agent", "prompt", paneId, promptText] : ["pane", "send-text", paneId, promptText];
  return { action, argv };
}

function buildHerdrFailureResult(info) {
  const { action, paneId, toast, run, summaries } = info;
  return {
    silent: false,
    status: "herdr_failed",
    output: {
      event: "agent_mail_herdr_failed",
      action,
      paneId,
      toastSent: toast.sent,
      exitStatus: run?.status ?? null,
      error: extractRedactedRunTail(run, 240) || null,
      messages: summaries,
    },
    exitCode: 1,
  };
}

function buildHerdrDryRunResult(ctx, paneId, cmd) {
  return {
    silent: false,
    status: "dry_run_herdr",
    output: {
      event: "agent_mail_herdr_dry_run",
      action: cmd.action,
      paneId,
      bin: ctx.opts.herdrBin,
      argv: cmd.argv,
      ...ctx.triageExtras,
      messages: ctx.summaries,
    },
    exitCode: 0,
  };
}

function persistAndBuildHerdrSuccess(ctx, paneId, action, toast) {
  const isSubmit = ctx.opts.herdrSubmit;
  const nextHistory = isSubmit ? [...ctx.prevDispatches, ctx.now] : ctx.prevDispatches;
  const patch = { seenIds: ctx.nextSeen, dispatchHistory: nextHistory, lastPollTs: ctx.now };
  if (isSubmit) patch.lastDispatchTs = ctx.now;
  saveWatcherState(ctx.statePath, ctx.prev, patch);
  return {
    silent: false,
    status: isSubmit ? "herdr_submitted" : "herdr_staged",
    output: {
      event: isSubmit ? "agent_mail_herdr_submitted" : "agent_mail_herdr_staged",
      action,
      paneId,
      toastSent: toast.sent,
      ...ctx.triageExtras,
      messages: ctx.summaries,
    },
    exitCode: 0,
  };
}

function sendHerdrSummaryToast(ctx) {
  const { opts, config, cwd, summaries, spawnImpl } = ctx;
  const body = `${summaries.length} new: ${summaries.map((m) => `#${m.id} (${m.from})`).join(", ")}`;
  return sendHerdrToastSafe({ herdrBin: opts.herdrBin, cwd, title: `Agent Mail (${config.agent})`, body, spawnImpl });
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

export async function runHerdrMode(ctx) {
  const early = checkHerdrPreconditions(ctx);
  if (early) return early;

  const { opts, config, cwd, platform, spawnImpl, batch, summaries } = ctx;
  const target = findHerdrTargetPane({ herdrBin: opts.herdrBin, herdrPane: opts.herdrPane, cwd, platform, spawnImpl });
  if (!target.ok) return handleMissingHerdrPane(ctx, target.reason);

  const paneId = target.pane.pane_id;
  const cmd = buildHerdrCommand(opts, paneId, buildDispatchPrompt(config, batch));
  if (opts.dryRun) return buildHerdrDryRunResult(ctx, paneId, cmd);

  const toast = sendHerdrSummaryToast(ctx);
  const run = execSyncSafe(spawnImpl, { bin: opts.herdrBin, args: cmd.argv, cwd, timeout: 15_000 });
  if (run?.error || run?.status !== 0) {
    return buildHerdrFailureResult({ action: cmd.action, paneId, toast, run, summaries });
  }
  return persistAndBuildHerdrSuccess(ctx, paneId, cmd.action, toast);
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
  saveWatcherState(ctx.statePath, ctx.prev, {
    seenIds: ctx.nextSeen,
    dispatchHistory: [...ctx.prevDispatches, ctx.now],
    lastPollTs: ctx.now,
    lastDispatchTs: ctx.now,
  });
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
