/**
 * Zero-dependency in-process oh-my-pi (`omp`) / Pi extension for `agy-agent-mail`.
 *
 * Mirrors the Antigravity lifecycle hooks using native OMP extension events:
 * - `session_start`: bounded `fetch_inbox` (`mark_read: false`), status bar update,
 *   compact UI notification, and queued Turn-1 context summary.
 * - `before_agent_start`: delivers the queued `session_start` summary once, then
 *   cooldown-gates (`pollIntervalMs`) inbox checks and injects only on signature change.
 * - `session_stop`: reminds once (`{ decision: "block", reason }`) when unacknowledged
 *   `ack_required` messages remain.
 * - `mcp_notification`: throttled best-effort status bar refresh when the `agent-mail`
 *   MCP server pushes notifications.
 * - `session_switch`: resets per-session state cleanly so signatures never bleed across sessions.
 *
 * Always fails open on unconfigured workspaces or transient errors.
 */

import {
  buildActionableSignature,
  buildStopBlockResponse,
  classifyInbox,
  DEFAULT_HOOK_TIMEOUT_MS,
  fetchInbox,
  formatPreInvocationMessage,
  formatSessionStartMessage,
  formatStopAckMessage,
  loadAgentMailConfig,
} from "../scripts/mail-lib.mjs";

const STATUS_KEY = "agent-mail";
const CUSTOM_MSG_TYPE = "agy-agent-mail";
const MIN_NOTIFICATION_REFRESH_MS = 5_000;

function isSubagentContext(ctx) {
  const kind = String(ctx?.agent?.kind || "")
    .trim()
    .toLowerCase();
  return kind === "sub" || kind === "subagent" || ctx?.isSubagent === true;
}

function formatStatusText(classified) {
  const unread = classified?.unread?.length ?? 0;
  const unacked = classified?.unacked?.length ?? 0;
  if (unacked > 0) return `mail: ${unread}u/${unacked}ack`;
  if (unread > 0) return `mail: ${unread}u`;
  return undefined;
}

function updateStatusBar(ctx, classified) {
  try {
    if (typeof ctx?.ui?.setStatus === "function") {
      ctx.ui.setStatus(STATUS_KEY, formatStatusText(classified));
    }
  } catch {
    // ignore UI errors in headless/print mode
  }
}

function notifySafe(ctx, message, level = "info") {
  try {
    if (typeof ctx?.ui?.notify === "function") {
      ctx.ui.notify(message, level);
    }
  } catch {
    // ignore UI errors in headless/print mode
  }
}

/**
 * Create isolated per-extension handlers (exported for deterministic unit testing).
 * @param {{ env?: NodeJS.ProcessEnv, homeDir?: string, fetchImpl?: typeof fetch, nowMs?: () => number, platform?: string }} [deps]
 */
export function createOmpAgentMailHandlers(deps = {}) {
  const env = deps.env ?? process.env;
  const nowFn = typeof deps.nowMs === "function" ? deps.nowMs : () => Date.now();

  const state = {
    epoch: 0,
    lastAttemptTs: 0,
    lastPollTs: 0,
    lastNotifRefreshTs: 0,
    lastPreSignature: "",
    lastStopSignature: "",
    pendingSessionSummary: "",
  };

  function resetState() {
    state.epoch += 1;
    state.lastAttemptTs = 0;
    state.lastPollTs = 0;
    state.lastNotifRefreshTs = 0;
    state.lastPreSignature = "";
    state.lastStopSignature = "";
    state.pendingSessionSummary = "";
  }

  function resolveConfig(ctx) {
    const cwd = typeof ctx?.cwd === "string" && ctx.cwd.trim() ? ctx.cwd.trim() : process.cwd();
    return loadAgentMailConfig({
      cwd,
      env,
      homeDir: deps.homeDir,
      defaultTimeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
      platform: deps.platform,
    });
  }

  async function onSessionStart(_event, ctx) {
    if (isSubagentContext(ctx)) return;
    try {
      resetState();
      const epoch = state.epoch;
      const config = resolveConfig(ctx);
      if (!config.configured) {
        updateStatusBar(ctx, null);
        return;
      }

      const now = nowFn();
      state.lastAttemptTs = now;
      const res = await fetchInbox(config, {
        limit: 10,
        includeBodies: false,
        fetchImpl: deps.fetchImpl,
      });
      if (!res.ok || state.epoch !== epoch) return;

      const classified = classifyInbox(res.messages);
      state.lastPollTs = now;
      state.lastPreSignature = buildActionableSignature(classified.highOrUnacked);
      updateStatusBar(ctx, classified);

      if (classified.sessionActionable.length > 0) {
        state.pendingSessionSummary = formatSessionStartMessage(config, classified);
        const level = classified.unacked.length > 0 ? "warning" : "info";
        notifySafe(
          ctx,
          `Agent Mail (${config.agent}): ${classified.unread.length} unread, ${classified.unacked.length} unacked`,
          level,
        );
      }
    } catch {
      // fail open
    }
  }

  async function onBeforeAgentStart(_event, ctx) {
    if (isSubagentContext(ctx)) return;
    try {
      if (state.pendingSessionSummary) {
        const summary = state.pendingSessionSummary;
        state.pendingSessionSummary = "";
        return {
          message: {
            customType: CUSTOM_MSG_TYPE,
            content: summary,
            display: true,
          },
        };
      }

      const config = resolveConfig(ctx);
      if (!config.configured) {
        updateStatusBar(ctx, null);
        return;
      }

      const now = nowFn();
      if (state.lastAttemptTs > 0 && now - state.lastAttemptTs < config.pollIntervalMs) {
        return;
      }

      const epoch = state.epoch;
      state.lastAttemptTs = now;
      const res = await fetchInbox(config, {
        limit: 10,
        includeBodies: false,
        fetchImpl: deps.fetchImpl,
      });
      if (!res.ok || state.epoch !== epoch) return;

      const classified = classifyInbox(res.messages);
      updateStatusBar(ctx, classified);
      const preSig = buildActionableSignature(classified.highOrUnacked);
      const prevSig = state.lastPreSignature;
      state.lastPollTs = now;
      state.lastPreSignature = preSig;

      if (!preSig || preSig === prevSig) return;
      const content = formatPreInvocationMessage(config, classified.highOrUnacked);
      if (!content) return;
      return {
        message: {
          customType: CUSTOM_MSG_TYPE,
          content,
          display: true,
        },
      };
    } catch {
      // fail open
    }
  }

  async function onSessionStop(_event, ctx) {
    if (isSubagentContext(ctx)) return;
    try {
      const config = resolveConfig(ctx);
      if (!config.configured) return;

      const epoch = state.epoch;
      const now = nowFn();
      const res = await fetchInbox(config, {
        limit: 10,
        includeBodies: false,
        fetchImpl: deps.fetchImpl,
      });
      if (!res.ok || state.epoch !== epoch) return;

      const classified = classifyInbox(res.messages);
      updateStatusBar(ctx, classified);
      const stopSig = buildActionableSignature(classified.unacked);
      const prevStopSig = state.lastStopSignature;
      state.lastPollTs = now;
      state.lastAttemptTs = now;
      state.lastStopSignature = stopSig;

      if (!stopSig || stopSig === prevStopSig) return;
      const reason = formatStopAckMessage(config, classified.unacked);
      if (!reason) return;
      return buildStopBlockResponse(reason);
    } catch {
      // fail open
    }
  }

  async function onMcpNotification(event, ctx) {
    if (isSubagentContext(ctx)) return;
    try {
      const server = String(event?.server || "").toLowerCase();
      if (!server.includes("agent-mail")) return;

      const now = nowFn();
      if (state.lastNotifRefreshTs > 0 && now - state.lastNotifRefreshTs < MIN_NOTIFICATION_REFRESH_MS) {
        return;
      }
      state.lastNotifRefreshTs = now;

      const config = resolveConfig(ctx);
      if (!config.configured) return;

      const epoch = state.epoch;
      const res = await fetchInbox(config, {
        limit: 10,
        includeBodies: false,
        fetchImpl: deps.fetchImpl,
      });
      if (!res.ok || state.epoch !== epoch) return;

      const classified = classifyInbox(res.messages);
      updateStatusBar(ctx, classified);
      if (classified.unacked.length > 0) {
        notifySafe(
          ctx,
          `Agent Mail (${config.agent}): ${classified.unread.length} unread, ${classified.unacked.length} unacked`,
          "warning",
        );
      }
    } catch {
      // fail open
    }
  }

  function onSessionSwitch(_event, ctx) {
    if (isSubagentContext(ctx)) return;
    resetState();
    updateStatusBar(ctx, null);
  }

  return {
    state,
    onSessionStart,
    onBeforeAgentStart,
    onSessionStop,
    onMcpNotification,
    onSessionSwitch,
  };
}

/**
 * Default oh-my-pi / Pi extension entrypoint.
 * @param {{ on?: (event: string, handler: (...args: any[]) => any) => void }} pi
 */
export default function ompAgentMailExtension(pi) {
  if (!pi || typeof pi.on !== "function") return;
  const handlers = createOmpAgentMailHandlers();
  pi.on("session_start", handlers.onSessionStart);
  pi.on("before_agent_start", handlers.onBeforeAgentStart);
  pi.on("session_stop", handlers.onSessionStop);
  pi.on("mcp_notification", handlers.onMcpNotification);
  pi.on("session_switch", handlers.onSessionSwitch);
}
