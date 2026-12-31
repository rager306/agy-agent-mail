#!/usr/bin/env node
/**
 * Cross-platform Antigravity `PreInvocation` and `Stop` state-gated inbox guard.
 *
 * - Binds state to `rootConversationId || parentConversationId || conversationId`
 *   under `PLUGIN_DATA` or `os.tmpdir()`.
 * - Skips subagents (`isSubagentPayload` + `SYSTEM`/`SYSTEM_SDK` transcript check).
 * - `PreInvocation`: cooldown-gated (`pollIntervalMs`, default 60 s) so steady turns
 *   emit `{}` in <1 ms with zero network calls; injects once only when the actionable
 *   (`high`/`urgent` unread or unacknowledged `ack_required`) signature changes.
 * - `Stop`: checks unacknowledged `ack_required` messages (`mark_read: false`) and
 *   emits a one-time reminder only when the unacked signature changes.
 * - Never resets persisted signatures on transient read or network failures.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildActionableSignature,
  buildInjectStepsResponse,
  buildStopContinueResponse,
  classifyInbox,
  DEFAULT_HOOK_TIMEOUT_MS,
  fetchInbox,
  formatPreInvocationMessage,
  formatStopAckMessage,
  installHookWatchdog,
  isSubagentPayload,
  isSubagentTranscript,
  loadAgentMailConfig,
  readBoundedStdinAsync,
  readJsonFileStatus,
  resolveSessionStatePath,
  resolveSharedSessionId,
  resolveTranscriptPath,
  writeFileAtomic,
} from "./mail-lib.mjs";

const COMPACT_CMD_RE = /^\/compact(?:\s|$)/i;

function isCompactUserInput(raw) {
  let text = String(raw ?? "").trim();
  if (text.startsWith("<USER_REQUEST>")) text = text.slice("<USER_REQUEST>".length).trim();
  if (text.endsWith("</USER_REQUEST>")) text = text.slice(0, -"</USER_REQUEST>".length).trim();
  return COMPACT_CMD_RE.test(text);
}

function isStopContinuationOrCompact(payload) {
  if (payload?.continuationActive === true) return true;
  if (Number(payload?.executionNum) > 0) return true;
  return isCompactUserInput(payload?.lastUserInput);
}

function saveStateSafe(statePath, next) {
  if (!statePath) return;
  try {
    writeFileAtomic(statePath, `${JSON.stringify(next, null, 2)}\n`);
  } catch {
    // fail open on transient lock errors
  }
}

/**
 * Handle an Antigravity `PreInvocation` payload.
 * @param {any} payload
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ homeDir?: string, fetchImpl?: typeof fetch, nowMs?: () => number, platform?: string }} [opts]
 */
export async function handlePreInvocation(payload, env = process.env, opts = {}) {
  if (isSubagentPayload(payload)) return {};
  const transcriptPath = resolveTranscriptPath(payload);
  if (transcriptPath && isSubagentTranscript(transcriptPath)) {
    return {};
  }

  const config = loadAgentMailConfig({
    payload,
    env,
    homeDir: opts.homeDir,
    defaultTimeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
    platform: opts.platform,
  });
  if (!config.configured) return {};

  const now = typeof opts.nowMs === "function" ? opts.nowMs() : Date.now();
  const sessionId = resolveSharedSessionId(payload);
  const statePath = sessionId ? resolveSessionStatePath(sessionId, env, { homeDir: opts.homeDir }) : "";

  let prev = {};
  let canWriteState = Boolean(statePath);
  if (statePath) {
    const loaded = readJsonFileStatus(statePath);
    if (loaded.status === "error") {
      // Never overwrite unreadable/locked persisted state on transient read failure
      canWriteState = false;
    } else if (loaded.status === "ok" && loaded.value && typeof loaded.value === "object") {
      prev = loaded.value;
    }
  }

  const lastAttemptTs = Number(prev.lastAttemptTs ?? prev.lastPollTs ?? 0);
  if (Number.isFinite(lastAttemptTs) && lastAttemptTs > 0 && now - lastAttemptTs < config.pollIntervalMs) {
    return {};
  }

  const res = await fetchInbox(config, {
    limit: 10,
    includeBodies: false,
    fetchImpl: opts.fetchImpl,
  });

  if (!res.ok) {
    if (canWriteState) {
      saveStateSafe(statePath, {
        ...prev,
        sessionId,
        agent: config.agent,
        hubProject: config.hubProject,
        lastAttemptTs: now,
      });
    }
    return {};
  }

  const classified = classifyInbox(res.messages);
  const preSig = buildActionableSignature(classified.highOrUnacked);
  const prevSig = typeof prev.lastPreSignature === "string" ? prev.lastPreSignature : "";

  if (canWriteState) {
    saveStateSafe(statePath, {
      ...prev,
      sessionId,
      agent: config.agent,
      hubProject: config.hubProject,
      lastPollTs: now,
      lastAttemptTs: now,
      lastPreSignature: preSig,
    });
  }

  if (!preSig || preSig === prevSig) return {};
  return buildInjectStepsResponse(formatPreInvocationMessage(config, classified.highOrUnacked));
}

/**
 * Handle an Antigravity `Stop` payload.
 * @param {any} payload
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ homeDir?: string, fetchImpl?: typeof fetch, nowMs?: () => number, platform?: string }} [opts]
 */
export async function handleStop(payload, env = process.env, opts = {}) {
  if (isSubagentPayload(payload)) return {};
  if (isStopContinuationOrCompact(payload)) return {};
  const transcriptPath = resolveTranscriptPath(payload);
  if (transcriptPath && isSubagentTranscript(transcriptPath)) {
    return {};
  }

  const config = loadAgentMailConfig({
    payload,
    env,
    homeDir: opts.homeDir,
    defaultTimeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
    platform: opts.platform,
  });
  if (!config.configured) return {};

  const now = typeof opts.nowMs === "function" ? opts.nowMs() : Date.now();
  const sessionId = resolveSharedSessionId(payload);
  const statePath = sessionId ? resolveSessionStatePath(sessionId, env, { homeDir: opts.homeDir }) : "";

  let prev = {};
  let canWriteState = Boolean(statePath);
  if (statePath) {
    const loaded = readJsonFileStatus(statePath);
    if (loaded.status === "error") {
      canWriteState = false;
    } else if (loaded.status === "ok" && loaded.value && typeof loaded.value === "object") {
      prev = loaded.value;
    }
  }

  const res = await fetchInbox(config, {
    limit: 10,
    includeBodies: false,
    fetchImpl: opts.fetchImpl,
  });
  if (!res.ok) return {};

  const classified = classifyInbox(res.messages);
  const stopSig = buildActionableSignature(classified.unacked);
  const prevStopSig = typeof prev.lastStopSignature === "string" ? prev.lastStopSignature : "";

  if (canWriteState) {
    saveStateSafe(statePath, {
      ...prev,
      sessionId,
      agent: config.agent,
      hubProject: config.hubProject,
      lastPollTs: now,
      lastAttemptTs: now,
      lastStopSignature: stopSig,
    });
  }

  if (!stopSig || stopSig === prevStopSig) return {};
  return buildStopContinueResponse(formatStopAckMessage(config, classified.unacked));
}

export async function runCli(modeArg = process.argv[2] || "pre-invocation") {
  const stopWatchdog = installHookWatchdog(4_500);
  try {
    const raw = (await readBoundedStdinAsync()).trim();
    const payload = raw ? JSON.parse(raw) : {};
    const safePayload = payload && typeof payload === "object" ? payload : {};
    const mode = String(modeArg || "")
      .trim()
      .toLowerCase();
    const out =
      mode === "stop"
        ? await handleStop(safePayload, process.env)
        : await handlePreInvocation(safePayload, process.env);
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return 0;
  } catch {
    process.stdout.write("{}\n");
    return 0;
  } finally {
    stopWatchdog();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli(process.argv[2]).then((code) => {
    process.exitCode = code;
  });
}
