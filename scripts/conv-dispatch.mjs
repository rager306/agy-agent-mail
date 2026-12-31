/**
 * Surface-aware manual dispatch transport handlers for `conv-status.mjs`.
 *
 * Routes `conv-status.mjs dispatch` across:
 * - `ide-conversation`: Antigravity `ConversationService.CreateConversation`
 * - `cli-server`: `agy server status` pre-flight + standalone `agy -p --output-format json`
 * - `cli-herdr`: `herdr pane send-text` (default safe stage) or `herdr agent prompt` (`--herdr-submit`)
 * - `cli-dispatch`: standalone `agy -p --output-format json` or `omp -p`
 * - `remote-mail`: hard fail-closed (`remote_host_mail_only`)
 */

import { spawnSync } from "node:child_process";
import {
  buildHerdrSessionArgs,
  extractHeadlessConversationId,
  formatCliServerRunState,
  isUnsupportedWinCmdShim,
} from "./cli-surface.mjs";
import { createConversation, resolveConversationEnv } from "./conv-client.mjs";
import { normalizeHcLaunchName, runHcCmd } from "./hc-surface.mjs";
import { DEFAULT_HC_BIN, fetchInbox, normalizeSurface, redactSecretsSingleLine } from "./mail-lib.mjs";
import { applyExecutionGate, buildDispatchArgv, buildDispatchPrompt, summarizeMessage } from "./watcher-args.mjs";
import { checkCliServerPreflight } from "./watcher-cli-server.mjs";
import {
  buildConversationTags,
  buildConversationTitle,
  checkConversationBusy,
  resolveEffectiveEnvironmentId,
  validateTargetProjectId,
} from "./watcher-conversation.mjs";
import { findHcTargetTerminal } from "./watcher-hc.mjs";
import { findHerdrTargetPane } from "./watcher-modes.mjs";
import { execSyncSafe } from "./watcher-state.mjs";

export function failDispatch(reason, extra = {}) {
  return { ok: false, exitCode: 1, output: { event: "agent_mail_conv_dispatch_failed", reason, ...extra } };
}

function isRunFailure(run) {
  return Boolean(run?.error || run?.signal) || run?.status !== 0;
}

function formatRunFailureTail(run) {
  const raw = run?.stderr || run?.error?.message || "";
  return redactSecretsSingleLine(raw, 240, { tail: true }) || null;
}

function resolveWorkspaceCwd(ctx) {
  return ctx.wsConfig.workspaceDir || ctx.ws.workspaceKey;
}

function resolveSpawn(ctx) {
  return ctx.deps.spawnImpl ?? spawnSync;
}

function resolvePlatform(ctx) {
  return ctx.deps.platform ?? process.platform;
}

async function fetchTargetInboxMessage(config, messageId, fetchImpl) {
  const inbox = await fetchInbox(config, { limit: 50, includeBodies: false, fetchImpl });
  if (!inbox.ok) return { ok: false, reason: "inbox_fetch_failed", detail: inbox.error };
  const hit = inbox.messages.find((m) => String(m?.id ?? "").trim() === messageId);
  return hit ? { ok: true, message: hit } : { ok: false, reason: "message_not_found", messageId };
}

function buildIdeDispatchPayload(wsConfig, opts, msg, projectId) {
  const environmentId = resolveEffectiveEnvironmentId(wsConfig, projectId);
  const payload = {
    projectId,
    title: buildConversationTitle([msg]),
    model: opts.model || wsConfig.conversationModel,
    tags: buildConversationTags(wsConfig),
    prompt: [{ text: buildDispatchPrompt(wsConfig, [msg]) }],
  };
  if (environmentId) payload.environmentId = environmentId;
  return payload;
}

function buildIdeDryRunResult(ctx, payload, message) {
  return {
    ok: true,
    exitCode: 0,
    output: {
      event: "agent_mail_conv_dispatch_dry_run",
      surface: "ide-conversation",
      workspace: ctx.ws.workspaceKey,
      agent: ctx.wsConfig.agent,
      payload,
      message: summarizeMessage(message),
    },
  };
}

function buildIdeCreatedResult({ ctx, payload, projectId, conv, message }) {
  return {
    ok: true,
    exitCode: 0,
    output: {
      event: "agent_mail_conv_dispatched",
      surface: "ide-conversation",
      workspace: ctx.ws.workspaceKey,
      agent: ctx.wsConfig.agent,
      conversationId: conv.id,
      projectId: conv.metadata.projectId || projectId,
      title: conv.annotations.title || payload.title,
      model: payload.model,
      tags: payload.tags,
      message: summarizeMessage(message),
    },
  };
}

async function prepareIdeTarget(ctx, opts) {
  const projectId = opts.projectId || ctx.wsConfig.conversationProjectId;
  const validProj = validateTargetProjectId(projectId, opts.allowDefaultProject);
  if (!validProj.ok) {
    return { error: failDispatch(validProj.reason, { surface: "ide-conversation", workspace: ctx.ws.workspaceKey }) };
  }
  const convOpts = { env: ctx.env, fetchImpl: ctx.deps.convFetchImpl ?? ctx.deps.fetchImpl, timeoutMs: opts.timeoutMs };
  const lsEnv = resolveConversationEnv(convOpts);
  if (!lsEnv.ok) return { error: failDispatch("ls_unavailable", { surface: "ide-conversation", error: lsEnv.error }) };

  const anchorId = opts.anchorId || ctx.wsConfig.conversationAnchorId;
  const busy = await checkConversationBusy(convOpts, { projectId, anchorId, agent: ctx.wsConfig.agent });
  if (!busy.ok) {
    return {
      error: failDispatch("ls_unavailable", { surface: "ide-conversation", error: busy.error, detail: busy.detail }),
    };
  }
  if (busy.busy) {
    return {
      error: failDispatch("deferred_busy", { surface: "ide-conversation", busyConversation: busy.busyConversation }),
    };
  }
  return { projectId, convOpts };
}

async function dispatchIdeConversation(ctx, opts, message) {
  const target = await prepareIdeTarget(ctx, opts);
  if (target.error) return target.error;

  const payload = buildIdeDispatchPayload(ctx.wsConfig, opts, message, target.projectId);
  if (opts.dryRun) return buildIdeDryRunResult(ctx, payload, message);

  const created = await createConversation(target.convOpts, payload);
  if (!created.ok) {
    return failDispatch(created.error, { surface: "ide-conversation", detail: created.detail || created.error });
  }
  return buildIdeCreatedResult({ ctx, payload, projectId: target.projectId, conv: created.conversation, message });
}

function pickHeadlessHarness(opts, forceAgy) {
  if (forceAgy) return "agy";
  return opts.harness === "omp" ? "omp" : "agy";
}

function pickHeadlessBin(opts, harness) {
  return harness === "omp" ? opts.ompBin || "omp" : opts.agyBin || "agy";
}

function pickCliModel(opts, wsConfig) {
  return opts.cliModel || opts.model || wsConfig.cliModel || "";
}

function buildHeadlessExecSpec(ctx, opts, message, forceAgy) {
  const harness = pickHeadlessHarness(opts, forceAgy);
  const bin = pickHeadlessBin(opts, harness);
  const argv = buildDispatchArgv(ctx.wsConfig, [message], {
    harness,
    agyMode: opts.agyMode || "",
    printTimeout: opts.printTimeout || "",
    cliModel: pickCliModel(opts, ctx.wsConfig),
    cliJsonOutput: harness === "agy",
    ompOnlyMcp: "agent-mail",
  });
  return { harness, bin, argv };
}

function buildHeadlessFailure(surface, spec, run, extra) {
  return failDispatch("cli_dispatch_failed", {
    surface,
    harness: spec.harness,
    bin: spec.bin,
    exitStatus: run?.status ?? null,
    signal: run?.signal ?? null,
    error: formatRunFailureTail(run),
    ...extra,
  });
}

function buildHeadlessSuccess(params) {
  const { ctx, surface, spec, run, message, extra } = params;
  const convId = spec.harness === "agy" ? extractHeadlessConversationId(run?.stdout) : "";
  return {
    ok: true,
    exitCode: 0,
    output: {
      event: "agent_mail_conv_dispatched",
      surface,
      workspace: ctx.ws.workspaceKey,
      agent: ctx.wsConfig.agent,
      harness: spec.harness,
      bin: spec.bin,
      argv: spec.argv,
      conversationId: convId || null,
      ...extra,
      message: summarizeMessage(message),
    },
  };
}

function buildHeadlessDryRun(params) {
  const { ctx, surface, spec, cwd, message, extra } = params;
  return {
    ok: true,
    exitCode: 0,
    output: {
      event: "agent_mail_conv_dispatch_dry_run",
      surface,
      workspace: ctx.ws.workspaceKey,
      agent: ctx.wsConfig.agent,
      harness: spec.harness,
      bin: spec.bin,
      cwd,
      argv: spec.argv,
      ...extra,
      message: summarizeMessage(message),
    },
  };
}

function runHeadlessSurfaceDispatch(params) {
  const { ctx, opts, message, surface, forceAgy, extra = {} } = params;
  const spec = buildHeadlessExecSpec(ctx, opts, message, forceAgy);
  if (isUnsupportedWinCmdShim(resolvePlatform(ctx), spec.bin)) {
    return failDispatch("unsupported_cmd_shim", { surface, harness: spec.harness, bin: spec.bin });
  }
  const cwd = resolveWorkspaceCwd(ctx);
  if (opts.dryRun) return buildHeadlessDryRun({ ctx, surface, spec, cwd, message, extra });

  const run = execSyncSafe(resolveSpawn(ctx), {
    bin: spec.bin,
    args: spec.argv,
    cwd,
    timeout: opts.dispatchTimeoutMs || 180_000,
  });
  if (isRunFailure(run)) return buildHeadlessFailure(surface, spec, run, extra);
  return buildHeadlessSuccess({ ctx, surface, spec, run, message, extra });
}

function summarizeProbeForDispatch(probe) {
  return {
    ok: probe.ok,
    status: probe.status,
    runState: formatCliServerRunState(probe),
    activeTurns: probe.activeTurns ?? 0,
    activeTurnIds: Array.isArray(probe.activeTurnIds) ? probe.activeTurnIds : [],
  };
}

function dispatchCliServer(ctx, opts, message) {
  const agyBin = opts.agyBin || "agy";
  if (isUnsupportedWinCmdShim(resolvePlatform(ctx), agyBin)) {
    return failDispatch("unsupported_cmd_shim", { surface: "cli-server", harness: "agy", bin: agyBin });
  }
  const preflight = checkCliServerPreflight(opts, resolveWorkspaceCwd(ctx), resolveSpawn(ctx));
  const serverInfo = summarizeProbeForDispatch(preflight.probe);

  if (preflight.reason === "deferred_busy") {
    return failDispatch("deferred_busy", { surface: "cli-server", server: serverInfo });
  }
  if (!preflight.ready && !opts.cliFallbackDispatch) {
    return failDispatch(preflight.reason, { surface: "cli-server", server: serverInfo });
  }
  const extra = preflight.ready
    ? { server: serverInfo }
    : { server: serverInfo, cliServerFallbackReason: preflight.reason };
  return runHeadlessSurfaceDispatch({ ctx, opts, message, surface: "cli-server", forceAgy: true, extra });
}

function buildHerdrDryRun({ ctx, herdrBin, herdrSession, paneId, action, argv, message }) {
  const output = {
    event: "agent_mail_conv_dispatch_dry_run",
    surface: "cli-herdr",
    workspace: ctx.ws.workspaceKey,
    agent: ctx.wsConfig.agent,
    action,
    paneId,
    bin: herdrBin,
    argv,
    message: summarizeMessage(message),
  };
  if (herdrSession) output.herdrSession = herdrSession;
  return { ok: true, exitCode: 0, output };
}

function buildHerdrDispatchOutcome(params) {
  const { ctx, herdrBin, herdrSession, message, paneId, action, argv, run } = params;
  if (isRunFailure(run)) {
    const extra = {
      surface: "cli-herdr",
      action,
      paneId,
      exitStatus: run?.status ?? null,
      error: formatRunFailureTail(run),
    };
    if (herdrSession) extra.herdrSession = herdrSession;
    return failDispatch("herdr_dispatch_failed", extra);
  }
  const output = {
    event: "agent_mail_conv_dispatched",
    surface: "cli-herdr",
    workspace: ctx.ws.workspaceKey,
    agent: ctx.wsConfig.agent,
    action,
    paneId,
    bin: herdrBin,
    argv,
    message: summarizeMessage(message),
  };
  if (herdrSession) output.herdrSession = herdrSession;
  return { ok: true, exitCode: 0, output };
}

function buildHerdrDispatchSpec(ctx, opts, message, target) {
  const paneId = target.pane.pane_id;
  const herdrSession = target.herdrSession || opts.herdrSession || ctx.wsConfig.herdrSession || "";
  const action = opts.herdrSubmit ? "submit" : "stage";
  const promptText = buildDispatchPrompt(ctx.wsConfig, [message]);
  const subargs = opts.herdrSubmit
    ? ["agent", "prompt", paneId, promptText]
    : ["pane", "send-text", paneId, promptText];
  return { paneId, herdrSession, action, argv: buildHerdrSessionArgs(herdrSession, subargs) };
}

function dispatchCliHerdr(ctx, opts, message) {
  const herdrBin = opts.herdrBin || "herdr";
  const platform = resolvePlatform(ctx);
  if (isUnsupportedWinCmdShim(platform, herdrBin)) {
    return failDispatch("unsupported_cmd_shim", { surface: "cli-herdr", bin: herdrBin });
  }
  const cwd = resolveWorkspaceCwd(ctx);
  const spawnImpl = resolveSpawn(ctx);
  const target = findHerdrTargetPane({
    herdrBin,
    herdrSession: opts.herdrSession || ctx.wsConfig.herdrSession || "",
    herdrPane: opts.herdrPane || "",
    cwd,
    platform,
    spawnImpl,
  });
  if (!target.ok) {
    const reason = target.reason === "pane_busy" ? "deferred_busy" : target.reason;
    return failDispatch(reason, { surface: "cli-herdr", workspace: ctx.ws.workspaceKey });
  }

  const spec = buildHerdrDispatchSpec(ctx, opts, message, target);
  if (opts.dryRun) return buildHerdrDryRun({ ctx, herdrBin, ...spec, message });
  const run = execSyncSafe(spawnImpl, { bin: herdrBin, args: spec.argv, cwd, timeout: 15_000 });
  return buildHerdrDispatchOutcome({ ctx, herdrBin, ...spec, message, run });
}

function resolveDispatchSurface(opts, wsConfig) {
  return normalizeSurface(opts.surface) || wsConfig.surface || "cli-dispatch";
}

async function verifyGatedMessage(ctx, opts) {
  const msgRes = await fetchTargetInboxMessage(ctx.wsConfig, ctx.msgId, ctx.deps.fetchImpl);
  if (!msgRes.ok) return { error: failDispatch(msgRes.reason, { detail: msgRes.detail, messageId: ctx.msgId }) };

  const allowedFrom = opts.allowFrom.length > 0 ? opts.allowFrom : ctx.wsConfig.dispatchAllowedFrom;
  const requireTag = opts.requireTag || ctx.wsConfig.dispatchRequireTag;
  if (applyExecutionGate([msgRes.message], { allowedFrom, requireTag }).length === 0) {
    return { error: failDispatch("execution_gate_rejected", { message: summarizeMessage(msgRes.message) }) };
  }
  return { message: msgRes.message };
}

function buildHcDispatchOutput(params) {
  const { ctx, hcBin, target, argv, message, dryRun } = params;
  return {
    ok: true,
    exitCode: 0,
    output: {
      event: dryRun ? "agent_mail_conv_dispatch_dry_run" : "agent_mail_conv_dispatched",
      surface: "cli-hc",
      workspace: ctx.ws.workspaceKey,
      agent: ctx.wsConfig.agent,
      action: "submit",
      target,
      bin: hcBin,
      argv,
      message: summarizeMessage(message),
    },
  };
}

function resolveHcBinForDispatch(opts, wsConfig) {
  return opts.hcBin || wsConfig.hcBin || DEFAULT_HC_BIN;
}

function locateCliHcTarget(ctx, opts, hcBin) {
  const found = findHcTargetTerminal({
    hcBin,
    hcTerminalName: opts.hcTerminalName || ctx.wsConfig.hcTerminalName || "",
    fallbackTargetName: normalizeHcLaunchName(ctx.wsConfig.agent, "worker"),
    cwd: resolveWorkspaceCwd(ctx),
    platform: resolvePlatform(ctx),
    spawnImpl: resolveSpawn(ctx),
    agentKind: ctx.wsConfig.herdrAgentKind || "",
  });
  if (found.ok) return { ok: true, target: found.target };
  const reason = found.reason === "pane_busy" ? "deferred_busy" : found.reason;
  const extra = { surface: "cli-hc", workspace: ctx.ws.workspaceKey };
  if (found.status?.recycleLock) extra.recycleLock = found.status.recycleLock;
  return { ok: false, error: failDispatch(reason, extra) };
}

function executeCliHcSend({ ctx, hcBin, target, argv, message }) {
  const run = runHcCmd(resolveSpawn(ctx), { hcBin, args: argv, cwd: resolveWorkspaceCwd(ctx), timeout: 15_000 });
  if (!isRunFailure(run)) return buildHcDispatchOutput({ ctx, hcBin, target, argv, message, dryRun: false });
  return failDispatch("hc_dispatch_failed", {
    surface: "cli-hc",
    target,
    exitStatus: run?.status ?? null,
    error: formatRunFailureTail(run),
  });
}

function dispatchCliHc(ctx, opts, message) {
  const hcBin = resolveHcBinForDispatch(opts, ctx.wsConfig);
  if (isUnsupportedWinCmdShim(resolvePlatform(ctx), hcBin)) {
    return failDispatch("unsupported_cmd_shim", { surface: "cli-hc", bin: hcBin });
  }
  const located = locateCliHcTarget(ctx, opts, hcBin);
  if (!located.ok) return located.error;
  const argv = ["send", located.target, buildDispatchPrompt(ctx.wsConfig, [message])];
  if (opts.dryRun) return buildHcDispatchOutput({ ctx, hcBin, target: located.target, argv, message, dryRun: true });
  return executeCliHcSend({ ctx, hcBin, target: located.target, argv, message });
}

const SURFACE_DISPATCHERS = {
  "ide-conversation": dispatchIdeConversation,
  "cli-server": dispatchCliServer,
  "cli-herdr": dispatchCliHerdr,
  "cli-hc": dispatchCliHc,
  "cli-dispatch": (ctx, opts, message) =>
    runHeadlessSurfaceDispatch({ ctx, opts, message, surface: "cli-dispatch", forceAgy: false }),
};

export async function executeSurfaceDispatch(ctx, opts) {
  const surface = resolveDispatchSurface(opts, ctx.wsConfig);
  if (ctx.wsConfig.surface === "remote-mail" || surface === "remote-mail") {
    return failDispatch("remote_host_mail_only", { surface: "remote-mail", workspace: ctx.ws.workspaceKey });
  }

  const verified = await verifyGatedMessage(ctx, opts);
  if (verified.error) return verified.error;

  const handler = SURFACE_DISPATCHERS[surface] || SURFACE_DISPATCHERS["cli-dispatch"];
  return handler(ctx, opts, verified.message);
}
