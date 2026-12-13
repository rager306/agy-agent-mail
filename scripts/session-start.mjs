#!/usr/bin/env node
/**
 * Cross-platform Antigravity `SessionStart` hook for `agy-agent-mail`.
 *
 * Calls `fetch_inbox` (`mark_read: false`, `include_bodies: false`, `limit: 10`)
 * within a strict 1500 ms budget, injects a compact summary of unread or
 * unacknowledged messages (without `metadata`), and fails open with `{}`.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildActionableSignature,
  buildInjectStepsResponse,
  classifyInbox,
  DEFAULT_HOOK_TIMEOUT_MS,
  fetchInbox,
  formatSessionStartMessage,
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

/**
 * Handle an Antigravity `SessionStart` payload.
 * @param {any} payload
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ homeDir?: string, fetchImpl?: typeof fetch, nowMs?: () => number, platform?: string }} [opts]
 */
export async function handleSessionStart(payload, env = process.env, opts = {}) {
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

  const res = await fetchInbox(config, {
    limit: 10,
    includeBodies: false,
    fetchImpl: opts.fetchImpl,
  });
  if (!res.ok) return {};

  const classified = classifyInbox(res.messages);
  const preSig = buildActionableSignature(classified.highOrUnacked);
  const now = typeof opts.nowMs === "function" ? opts.nowMs() : Date.now();
  const sessionId = resolveSharedSessionId(payload);

  if (sessionId) {
    const statePath = resolveSessionStatePath(sessionId, env, { homeDir: opts.homeDir });
    const existing = readJsonFileStatus(statePath);
    if (existing.status !== "error") {
      const prev =
        existing.status === "ok" && existing.value && typeof existing.value === "object" ? existing.value : {};
      const next = {
        ...prev,
        sessionId,
        agent: config.agent,
        hubProject: config.hubProject,
        lastPollTs: now,
        lastAttemptTs: now,
        lastPreSignature: preSig,
        lastStopSignature: typeof prev.lastStopSignature === "string" ? prev.lastStopSignature : "",
      };
      try {
        writeFileAtomic(statePath, `${JSON.stringify(next, null, 2)}\n`);
      } catch {
        // fail open on state write errors
      }
    }
  }

  if (classified.sessionActionable.length === 0) return {};
  return buildInjectStepsResponse(formatSessionStartMessage(config, classified));
}

export async function runCli() {
  const stopWatchdog = installHookWatchdog(4_500);
  try {
    const raw = (await readBoundedStdinAsync()).trim();
    const payload = raw ? JSON.parse(raw) : {};
    const out = await handleSessionStart(payload && typeof payload === "object" ? payload : {}, process.env);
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
  runCli().then((code) => {
    process.exitCode = code;
  });
}
