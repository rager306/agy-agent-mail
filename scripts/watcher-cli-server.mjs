/**
 * Surface-aware CLI server mode (`--mode cli-server`) and `remote-mail`
 * fail-closed guard for `mail-watcher.mjs`.
 *
 * Uses documented `agy server status` as read-only health and active-turn
 * anti-race gate, then launches standalone `agy -p --output-format json`
 * (since `agy 1.6.4` rejects `--server` with headless `-p`).
 */

import { formatCliServerRunState, isUnsupportedWinCmdShim, probeCliServer } from "./cli-surface.mjs";
import { runDispatchMode } from "./watcher-modes.mjs";
import { checkRateLimit, emitNotifyResult } from "./watcher-state.mjs";

export function checkCliServerPreflight(opts, cwd, spawnImpl) {
  const probe = probeCliServer({
    agyBin: opts.agyBin || "agy",
    cwd,
    spawnImpl,
    timeoutMs: opts.cliProbeTimeoutMs ?? 5_000,
  });
  if (!probe.ok || probe.status === "unreachable") {
    return { ready: false, reason: "server_unreachable", probe };
  }
  if (probe.status === "inactive") {
    return { ready: false, reason: "deferred_server_inactive", probe };
  }
  if (probe.status === "running") {
    if (probe.activeTurns > 0) return { ready: false, reason: "deferred_busy", probe };
    return { ready: true, probe };
  }
  return { ready: false, reason: "server_status_unknown", probe };
}

export function buildRemoteMailRefusal(ctx) {
  return {
    silent: false,
    status: "remote_host_mail_only",
    output: {
      event: "agent_mail_remote_mail_only",
      reason: "remote_host_mail_only",
      surface: "remote-mail",
      agent: ctx.config.agent,
      hubProject: ctx.config.hubProject,
      count: ctx.summaries.length,
      ...(ctx.triageExtras || {}),
      messages: ctx.summaries,
    },
    exitCode: 1,
  };
}

export async function runRemoteMailSurfaceGuard(ctx) {
  if (ctx.opts.conversationFallbackNotify && ctx.batch.length > 0) {
    const fallback = await emitNotifyResult({ ...ctx, fresh: ctx.batch, seenList: ctx.activeSeenList });
    if (fallback.output) {
      fallback.output.remoteMailFallbackReason = "remote_host_mail_only";
      Object.assign(fallback.output, ctx.triageExtras || {});
    }
    return fallback;
  }
  return buildRemoteMailRefusal(ctx);
}

function summarizeServerProbe(probe) {
  return {
    ok: probe.ok,
    status: probe.status,
    runState: formatCliServerRunState(probe),
    mode: probe.mode || "",
    version: probe.version || "",
    activeTurns: probe.activeTurns ?? 0,
    activeTurnIds: Array.isArray(probe.activeTurnIds) ? probe.activeTurnIds : [],
  };
}

function buildCliServerDeferredResult(ctx, preflight) {
  return {
    silent: false,
    status: preflight.reason,
    output: {
      event: "agent_mail_cli_server_deferred",
      reason: preflight.reason,
      surface: "cli-server",
      agent: ctx.config.agent,
      hubProject: ctx.config.hubProject,
      server: summarizeServerProbe(preflight.probe),
      count: ctx.summaries.length,
      ...ctx.triageExtras,
      messages: ctx.summaries,
    },
    exitCode: 0,
  };
}

function buildCliServerCmdShimError(ctx) {
  return {
    silent: false,
    status: "dispatch_failed",
    output: {
      event: "agent_mail_dispatch_failed",
      reason: "unsupported_cmd_shim",
      surface: "cli-server",
      harness: "agy",
      bin: ctx.opts.agyBin,
      hint: "Pass an .exe binary path to --agy-bin on Windows (cmd/bat shims are blocked under shell: false).",
      messages: ctx.summaries,
    },
    exitCode: 1,
  };
}

async function runCliServerWithDispatch(ctx, preflight, fallbackReason = "") {
  const effectiveOpts = {
    ...ctx.opts,
    harness: "agy",
    cliModel: ctx.opts.cliModel || ctx.config.cliModel || "",
    cliJsonOutput: true,
  };
  const result = await runDispatchMode({ ...ctx, opts: effectiveOpts });
  if (result.output) {
    result.output.surface = "cli-server";
    result.output.server = summarizeServerProbe(preflight.probe);
    if (fallbackReason) result.output.cliServerFallbackReason = fallbackReason;
  }
  return result;
}

async function handleCliServerInactiveOrUnavailable(ctx, preflight) {
  if (ctx.opts.cliFallbackDispatch) {
    return runCliServerWithDispatch(ctx, preflight, preflight.reason);
  }
  if (ctx.opts.conversationFallbackNotify && ctx.batch.length > 0) {
    const fallback = await emitNotifyResult({ ...ctx, fresh: ctx.batch, seenList: ctx.activeSeenList });
    if (fallback.output) {
      fallback.output.cliServerFallbackReason = preflight.reason;
      Object.assign(fallback.output, ctx.triageExtras);
    }
    return fallback;
  }
  return buildCliServerDeferredResult(ctx, preflight);
}

export async function runCliServerMode(ctx) {
  const rl = checkRateLimit({ ...ctx, cooldownMs: ctx.opts.cooldownMs, maxPerHour: ctx.opts.maxPerHour });
  if (rl.limited) return rl.result;
  if (isUnsupportedWinCmdShim(ctx.platform, ctx.opts.agyBin)) return buildCliServerCmdShimError(ctx);

  const preflight = checkCliServerPreflight(ctx.opts, ctx.cwd, ctx.spawnImpl);
  if (preflight.reason === "deferred_busy") return buildCliServerDeferredResult(ctx, preflight);
  if (!preflight.ready) return handleCliServerInactiveOrUnavailable(ctx, preflight);
  return runCliServerWithDispatch(ctx, preflight);
}
