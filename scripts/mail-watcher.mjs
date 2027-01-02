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
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  attachStdoutEpipeHandler,
  classifyInbox,
  DEFAULT_WATCHER_TIMEOUT_MS,
  fetchInbox,
  loadAgentMailConfig,
  readJsonFileStatus,
  redactSecretsSingleLine,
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
  DEFAULT_HERDR_AUTOSTART_COOLDOWN_MS,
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
import { buildRemoteMailRefusal, runCliServerMode, runRemoteMailSurfaceGuard } from "./watcher-cli-server.mjs";
import { annotateOnEarlyTriage, runConversationMode, selectUnannotatedEscalations } from "./watcher-conversation.mjs";
import { findHcTargetTerminal, runHcMode } from "./watcher-hc.mjs";
import { normalizeHerdrAgentName } from "./watcher-herdr-autostart.mjs";
import { runDecisionTriageStep, runDispatchMode } from "./watcher-modes.mjs";
import { acquireLock, emitNotifyResult, releaseLock, watcherKey } from "./watcher-state.mjs";

function findHerdrTargetPane(spec) {
  const req = createRequire(import.meta.url);
  return req("./herdr-legacy-adapter.mjs").findHerdrTargetPane(spec);
}

async function runHerdrModeLazy(modeCtx) {
  const legacy = await import("./herdr-legacy-adapter.mjs");
  return legacy.runHerdrMode(modeCtx);
}

export {
  acquireLock,
  applyExecutionGate,
  buildDispatchArgv,
  buildDispatchPrompt,
  DEFAULT_DISPATCH_COOLDOWN_MS,
  DEFAULT_DISPATCH_MAX_PER_HOUR,
  DEFAULT_DISPATCH_TIMEOUT_MS,
  DEFAULT_HERDR_AUTOSTART_COOLDOWN_MS,
  findHcTargetTerminal,
  findHerdrTargetPane,
  LOCK_STALE_MS,
  MAX_DISPATCH_IDS,
  MAX_DISPATCH_TIMEOUT_MS,
  MAX_SEEN_IDS,
  normalizeHerdrAgentName,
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

const SURFACE_TO_WATCHER_MODE = {
  "ide-conversation": "conversation",
  "cli-server": "cli-server",
  "cli-herdr": "herdr",
  "cli-hc": "hc",
  "cli-dispatch": "dispatch",
  "remote-mail": "remote-mail",
};

function resolveEffectiveWatcherMode(opts, config) {
  if (opts.mode === "notify") return "notify";
  if (config.surface === "remote-mail") return "remote-mail";
  if (opts.mode === "auto") return SURFACE_TO_WATCHER_MODE[config.surface] || "dispatch";
  return opts.mode;
}

function isTerminalInteractiveMode(effectiveMode) {
  return effectiveMode === "herdr" || effectiveMode === "hc";
}

function isExecGateEnforced(effectiveMode, opts) {
  if (effectiveMode === "dispatch" || effectiveMode === "cli-server") return true;
  if (isTerminalInteractiveMode(effectiveMode) && opts.herdrSubmit) return true;
  return effectiveMode === "conversation" && opts.conversationCreate;
}

function shouldUseSessionActionable(effectiveMode, opts, enforceExecGate) {
  if (!enforceExecGate || opts.dispatchAll) return true;
  return isTerminalInteractiveMode(effectiveMode) && opts.herdrSubmit && opts.herdrFyiSubmit;
}

function selectFreshCandidates(messages, config, opts, seenList) {
  const effectiveMode = resolveEffectiveWatcherMode(opts, config);
  const classified = classifyInbox(messages);
  const enforceExecGate = isExecGateEnforced(effectiveMode, opts);
  const candidates = shouldUseSessionActionable(effectiveMode, opts, enforceExecGate)
    ? classified.sessionActionable
    : classified.highOrUnacked;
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

const MODE_HANDLERS = {
  "remote-mail": runRemoteMailSurfaceGuard,
  herdr: runHerdrModeLazy,
  hc: runHcMode,
  conversation: runConversationMode,
  "cli-server": runCliServerMode,
  dispatch: runDispatchMode,
};

function pickFirstNonEmpty(a, b, fallback = "") {
  if (a) return a;
  return b || fallback;
}

function resolveDefaultAgentKind(harness) {
  return harness === "omp" ? "omp" : "agy";
}

function resolveMergedModeOpts(opts, config, effectiveMode) {
  return {
    ...opts,
    mode: effectiveMode,
    cliModel: pickFirstNonEmpty(opts.cliModel, config.cliModel),
    herdrSession: pickFirstNonEmpty(opts.herdrSession, config.herdrSession),
    herdrAutostartCmd: pickFirstNonEmpty(opts.herdrAutostartCmd, config.herdrAutostartCmd),
    bootTier: pickFirstNonEmpty(config.bootTier, ""),
    bootResumeMode: pickFirstNonEmpty(config.bootResumeMode, "auto"),
    herdrAgentKind: pickFirstNonEmpty(config.herdrAgentKind, resolveDefaultAgentKind(opts.harness)),
    hcBin: pickFirstNonEmpty(opts.hcBin, config.hcBin),
    hcTerminalName: pickFirstNonEmpty(opts.hcTerminalName, config.hcTerminalName),
  };
}

function buildModeContext(ctx, effectiveMode, triage) {
  const batch = triage.fresh.slice(0, MAX_DISPATCH_IDS);
  return {
    ...ctx,
    opts: resolveMergedModeOpts(ctx.opts, ctx.config, effectiveMode),
    spawnImpl: ctx.deps.spawnImpl ?? spawnSync,
    batch,
    summaries: batch.map(summarizeMessage),
    activeSeenList: triage.activeSeenList,
    nextSeen: normalizeSeenIds([...triage.activeSeenList, ...batch.map((m) => String(m.id))]),
    triageExtras: buildTriageExtras(triage),
  };
}

async function dispatchByMode(ctx, triage) {
  const effectiveMode = ctx.opts.mode;
  if (effectiveMode === "notify") {
    const notifyRes = await emitNotifyResult({ ...ctx, fresh: triage.fresh, seenList: triage.activeSeenList });
    if (triage.triageSummary && notifyRes.output) notifyRes.output.decisionTriage = triage.triageSummary;
    return notifyRes;
  }
  const modeCtx = buildModeContext(ctx, effectiveMode, triage);
  const handler = MODE_HANDLERS[effectiveMode] || runDispatchMode;
  return handler(modeCtx);
}

function buildRemoteEarlyRefusal(runCtx) {
  const batch = runCtx.fresh.slice(0, MAX_DISPATCH_IDS);
  return buildRemoteMailRefusal({ ...runCtx, batch, summaries: batch.map(summarizeMessage), triageExtras: {} });
}

function collectConversationEscalations(messages, config, opts, prevAnnotatedIds) {
  if (opts.mode !== "conversation" || !opts.conversationAnnotate) return [];
  if (!(opts.conversationAnchorId || config.conversationAnchorId)) return [];
  const classified = classifyInbox(messages);
  return selectUnannotatedEscalations(classified.sessionActionable, prevAnnotatedIds, config.agent.toLowerCase());
}

async function runEscalationOnlyPass(runCtx, seenList) {
  return runConversationMode({
    ...runCtx,
    batch: [],
    summaries: [],
    activeSeenList: seenList,
    nextSeen: seenList,
    triageExtras: {},
  });
}

async function runTriagedWatcherPass(runCtx, effectiveMode) {
  if (effectiveMode === "remote-mail" && !runCtx.opts.conversationFallbackNotify) {
    return buildRemoteEarlyRefusal(runCtx);
  }
  const triageCtx = effectiveMode === "remote-mail" ? { ...runCtx, opts: { ...runCtx.opts, mode: "notify" } } : runCtx;
  const triage = await runDecisionTriageStep(triageCtx);
  if (triage.earlyResult) return annotateOnEarlyTriage(runCtx, triage.earlyResult);
  return dispatchByMode(runCtx, triage);
}

async function executeWatcherLocked(ctx) {
  const loaded = loadPreviousWatcherState(ctx.statePath, ctx.now);
  if (loaded.error) return { silent: true, status: "state_read_error", exitCode: 0 };

  const inboxRes = await fetchInbox(ctx.config, {
    limit: ctx.opts.limit,
    includeBodies: false,
    timeoutMs: ctx.opts.timeoutMs || DEFAULT_WATCHER_TIMEOUT_MS,
    fetchImpl: ctx.deps.fetchImpl,
    sessionCache: ctx.deps.sessionCache,
    retryBudget: ctx.deps.retryBudget,
    maxRetries: ctx.deps.maxRetries,
    retryBaseMs: ctx.deps.retryBaseMs,
    sleepImpl: ctx.deps.sleepImpl,
    rng: ctx.deps.rng,
  });
  if (!inboxRes.ok) {
    return {
      silent: true,
      status: "fetch_failed",
      error: inboxRes.error,
      stderrDiagnostic: {
        event: "agent_mail_watcher_fetch_failed",
        agent: ctx.config.agent,
        error: redactSecretsSingleLine(inboxRes.error || "fetch_failed", 200),
      },
      exitCode: 0,
    };
  }

  const effectiveMode = resolveEffectiveWatcherMode(ctx.opts, ctx.config);
  const resolvedOpts = { ...ctx.opts, mode: effectiveMode };
  const fresh = selectFreshCandidates(inboxRes.messages, ctx.config, resolvedOpts, loaded.seenList);
  const escalations = collectConversationEscalations(
    inboxRes.messages,
    ctx.config,
    resolvedOpts,
    loaded.prevAnnotatedIds,
  );
  if (fresh.length === 0 && escalations.length === 0) return { silent: true, status: "empty", exitCode: 0 };

  const runCtx = { ...ctx, opts: resolvedOpts, ...loaded, fresh, escalations };
  if (fresh.length === 0) return runEscalationOnlyPass(runCtx, loaded.seenList);
  return runTriagedWatcherPass(runCtx, effectiveMode);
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
  const lockFence = { lockPath, token: lock.token, gen: lock.gen };

  try {
    return await executeWatcherLocked({
      opts,
      env,
      deps,
      cwd,
      platform,
      config,
      now,
      watcherDir,
      key,
      statePath,
      lockFence,
    });
  } finally {
    releaseLock(lockPath, lock.token, lock.gen);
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
  if (result.stderrDiagnostic) {
    process.stderr.write(`${JSON.stringify(result.stderrDiagnostic)}\n`);
  }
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
