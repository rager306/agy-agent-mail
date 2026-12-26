#!/usr/bin/env node
/**
 * Cross-platform zero-LLM silent mail watcher for `agy-agent-mail`.
 *
 * Thin CLI entrypoint and poll-cycle orchestrator delegating to:
 * - `./watcher-args.mjs`  — declarative CLI parsing, execution gate, prompt/argv builders
 * - `./watcher-state.mjs` — lockfile ownership, state I/O, webhook delivery, rate limiting
 * - `./watcher-modes.mjs` — Decision 2 triage, Herdr staging/submit, headless worktree dispatch
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  attachStdoutEpipeHandler,
  classifyInbox,
  DEFAULT_WATCHER_TIMEOUT_MS,
  fetchInbox,
  loadAgentMailConfig,
  readJsonFileStatus,
  resolveDataDirs,
} from "./mail-lib.mjs";
import { isPlainObject } from "./mail-runtime.mjs";
import {
  applyExecutionGate,
  buildDispatchArgv,
  buildDispatchPrompt,
  DEFAULT_DISPATCH_COOLDOWN_MS,
  DEFAULT_DISPATCH_MAX_PER_HOUR,
  DEFAULT_DISPATCH_TIMEOUT_MS,
  LOCK_STALE_MS,
  MAX_DISPATCH_IDS,
  MAX_DISPATCH_TIMEOUT_MS,
  MAX_SEEN_IDS,
  normalizeSeenIds,
  parseWatcherArgs,
  printWatcherHelp,
  summarizeMessage,
  VALID_HARNESSES,
} from "./watcher-args.mjs";
import { annotateOnEarlyTriage, runConversationMode, selectUnannotatedEscalations } from "./watcher-conversation.mjs";
import { findHerdrTargetPane, runDecisionTriageStep, runDispatchMode, runHerdrMode } from "./watcher-modes.mjs";
import { acquireLock, emitNotifyResult, releaseLock, watcherKey } from "./watcher-state.mjs";

export {
  acquireLock,
  applyExecutionGate,
  buildDispatchArgv,
  buildDispatchPrompt,
  DEFAULT_DISPATCH_COOLDOWN_MS,
  DEFAULT_DISPATCH_MAX_PER_HOUR,
  DEFAULT_DISPATCH_TIMEOUT_MS,
  findHerdrTargetPane,
  LOCK_STALE_MS,
  MAX_DISPATCH_IDS,
  MAX_DISPATCH_TIMEOUT_MS,
  MAX_SEEN_IDS,
  parseWatcherArgs,
  releaseLock,
};

function buildInvalidHarnessResult(invalidHarness) {
  return {
    silent: false,
    status: "invalid_args",
    output: {
      event: "agent_mail_invalid_args",
      reason: "unsupported_harness",
      harness: invalidHarness,
      supported: [...VALID_HARNESSES],
    },
    exitCode: 2,
  };
}

function isRecentDispatchTs(ts, now) {
  return typeof ts === "number" && Number.isFinite(ts) && now - ts < 3_600_000;
}

function loadPreviousWatcherState(statePath, now) {
  const status = readJsonFileStatus(statePath);
  if (status.status === "error") return { error: true };
  const prev = status.status === "ok" && isPlainObject(status.value) ? status.value : {};
  const seenList = normalizeSeenIds(prev.seenIds);
  const prevAnnotatedIds = normalizeSeenIds(prev.annotatedIds);
  const rawHist = Array.isArray(prev.dispatchHistory) ? prev.dispatchHistory : [];
  return {
    error: false,
    prev,
    seenList,
    prevAnnotatedIds,
    prevDispatches: rawHist.filter((ts) => isRecentDispatchTs(ts, now)),
  };
}

function isUnseenPeerMessage(msg, seenSet, selfAgentLower) {
  const id = String(msg?.id ?? "").trim();
  if (!id || seenSet.has(id)) return false;
  const from = String(msg?.from || "")
    .trim()
    .toLowerCase();
  return !from || from !== selfAgentLower;
}

function isExecGateEnforced(opts) {
  if (opts.mode === "dispatch") return true;
  if (opts.mode === "herdr" && opts.herdrSubmit) return true;
  return opts.mode === "conversation" && opts.conversationCreate;
}

function selectFreshCandidates(messages, config, opts, seenList) {
  const classified = classifyInbox(messages);
  const enforceExecGate = isExecGateEnforced(opts);
  const candidates = enforceExecGate && !opts.dispatchAll ? classified.highOrUnacked : classified.sessionActionable;
  const seenSet = new Set(seenList);
  const selfLower = config.agent.toLowerCase();
  const unseen = candidates.filter((m) => isUnseenPeerMessage(m, seenSet, selfLower));
  if (!enforceExecGate) return unseen;
  const allowedFrom = opts.allowFrom.length > 0 ? opts.allowFrom : config.dispatchAllowedFrom;
  const requireTag = opts.requireTag || config.dispatchRequireTag;
  return applyExecutionGate(unseen, { allowedFrom, requireTag });
}

function buildTriageExtras(triage) {
  const extras = {};
  if (triage.triageSummary) extras.decisionTriage = triage.triageSummary;
  if (triage.blockedSummaries.length > 0) extras.blockedInjectionMessages = triage.blockedSummaries;
  if (triage.mixedNotifySummaries.length > 0) extras.triagedNotifyOnly = triage.mixedNotifySummaries;
  return extras;
}

async function dispatchByMode(ctx, triage) {
  if (ctx.opts.mode === "notify") {
    const notifyRes = await emitNotifyResult({ ...ctx, fresh: triage.fresh, seenList: triage.activeSeenList });
    if (triage.triageSummary && notifyRes.output) notifyRes.output.decisionTriage = triage.triageSummary;
    return notifyRes;
  }

  const batch = triage.fresh.slice(0, MAX_DISPATCH_IDS);
  const modeCtx = {
    ...ctx,
    spawnImpl: ctx.deps.spawnImpl ?? spawnSync,
    batch,
    summaries: batch.map(summarizeMessage),
    activeSeenList: triage.activeSeenList,
    nextSeen: normalizeSeenIds([...triage.activeSeenList, ...batch.map((m) => String(m.id))]),
    triageExtras: buildTriageExtras(triage),
  };
  if (ctx.opts.mode === "herdr") return runHerdrMode(modeCtx);
  if (ctx.opts.mode === "conversation") return runConversationMode(modeCtx);
  return runDispatchMode(modeCtx);
}

function collectConversationEscalations(messages, config, opts, prevAnnotatedIds) {
  if (opts.mode !== "conversation" || !opts.conversationAnnotate) return [];
  if (!(opts.conversationAnchorId || config.conversationAnchorId)) return [];
  const classified = classifyInbox(messages);
  return selectUnannotatedEscalations(classified.sessionActionable, prevAnnotatedIds, config.agent.toLowerCase());
}

async function executeWatcherLocked(ctx) {
  const loaded = loadPreviousWatcherState(ctx.statePath, ctx.now);
  if (loaded.error) return { silent: true, status: "state_read_error", exitCode: 0 };

  const inboxRes = await fetchInbox(ctx.config, {
    limit: ctx.opts.limit,
    includeBodies: false,
    fetchImpl: ctx.deps.fetchImpl,
  });
  if (!inboxRes.ok) return { silent: true, status: "fetch_failed", error: inboxRes.error, exitCode: 0 };

  const fresh = selectFreshCandidates(inboxRes.messages, ctx.config, ctx.opts, loaded.seenList);
  const escalations = collectConversationEscalations(inboxRes.messages, ctx.config, ctx.opts, loaded.prevAnnotatedIds);
  if (fresh.length === 0 && escalations.length === 0) return { silent: true, status: "empty", exitCode: 0 };

  const runCtx = { ...ctx, ...loaded, fresh, escalations };
  if (fresh.length === 0) {
    return runConversationMode({
      ...runCtx,
      batch: [],
      summaries: [],
      activeSeenList: loaded.seenList,
      nextSeen: loaded.seenList,
      triageExtras: {},
    });
  }
  const triage = await runDecisionTriageStep(runCtx);
  if (triage.earlyResult) return annotateOnEarlyTriage(runCtx, triage.earlyResult);
  return dispatchByMode(runCtx, triage);
}

export async function runWatcherOnce(opts, env = process.env, deps = {}) {
  if (opts.invalidHarness) return buildInvalidHarnessResult(opts.invalidHarness);
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  const platform = deps.platform ?? process.platform;
  const config = loadAgentMailConfig({
    cwd,
    configPath: opts.configPath || undefined,
    env,
    homeDir: deps.homeDir,
    defaultTimeoutMs: DEFAULT_WATCHER_TIMEOUT_MS,
    platform,
  });
  if (!config.configured) return { silent: true, status: "unconfigured", exitCode: 0 };

  const now = typeof deps.nowMs === "function" ? deps.nowMs() : Date.now();
  const { watcherDir } = resolveDataDirs(env, { homeDir: deps.homeDir });
  const key = watcherKey(config, cwd, platform);
  const lockPath = path.join(watcherDir, `watcher-${key}.lock`);
  const statePath = path.join(watcherDir, `watcher-${key}.json`);
  const staleMs = Math.max(LOCK_STALE_MS, (opts.dispatchTimeoutMs || DEFAULT_DISPATCH_TIMEOUT_MS) + 60_000);

  const lock = acquireLock(lockPath, now, staleMs);
  if (!lock.acquired) return { silent: true, status: "locked", exitCode: 0 };

  try {
    return await executeWatcherLocked({ opts, env, deps, cwd, platform, config, now, watcherDir, key, statePath });
  } finally {
    releaseLock(lockPath, lock.token);
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  attachStdoutEpipeHandler();
  const opts = parseWatcherArgs(argv);
  if (opts.help) {
    printWatcherHelp();
    return 0;
  }
  const result = await runWatcherOnce(opts, process.env);
  if (!result.silent && result.output) {
    process.stdout.write(`${JSON.stringify(result.output)}\n`);
  }
  return result.exitCode;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}
