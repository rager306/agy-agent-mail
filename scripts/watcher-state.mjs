/**
 * Atomic lockfile ownership, state persistence, webhook delivery, rate limiting,
 * and notify-mode emission for `mail-watcher.mjs`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizeWorkspacePath, parseHttpUrl, readJsonFileStatus, writeFileAtomic } from "./mail-lib.mjs";
import { isPlainObject } from "./mail-runtime.mjs";
import { LOCK_STALE_MS, normalizeSeenIds, summarizeMessage } from "./watcher-args.mjs";

const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/i;

export function execSyncSafe(spawnImpl, spec) {
  return spawnImpl(spec.bin, spec.args, {
    cwd: spec.cwd,
    shell: false,
    encoding: "utf8",
    timeout: spec.timeout,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

export function saveWatcherState(statePath, prev, patch) {
  writeFileAtomic(statePath, `${JSON.stringify({ ...prev, ...patch }, null, 2)}\n`);
}

export function watcherKey(config, cwd, platform = process.platform) {
  const material = `${config.serverUrl}|${config.hubProject}|${config.agent}|${normalizeWorkspacePath(cwd, platform)}`;
  return crypto.createHash("sha256").update(material).digest("hex").slice(0, 16);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function isParsedLockStale(value, nowMs, staleMs) {
  const ownerPid = Number(value.pid);
  if (!isPidAlive(ownerPid)) return true;
  const startedAt = Number(value.startedAt || 0);
  return startedAt > 0 && nowMs - startedAt > staleMs;
}

function isLockFileStale(lockPath, nowMs, staleMs) {
  const existing = readJsonFileStatus(lockPath);
  if (existing.status === "ok" && isPlainObject(existing.value)) {
    return isParsedLockStale(existing.value, nowMs, staleMs);
  }
  try {
    return nowMs - fs.statSync(lockPath).mtimeMs > staleMs;
  } catch {
    return true;
  }
}

function writeExclusiveLock(lockPath, payload) {
  const fd = fs.openSync(lockPath, "wx", 0o600);
  try {
    fs.writeFileSync(fd, payload, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function removeStaleLock(lockPath) {
  try {
    fs.rmSync(lockPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function acquireLock(lockPath, nowMs = Date.now(), staleMs = LOCK_STALE_MS) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomBytes(8).toString("hex");
  const payload = `${JSON.stringify({ pid: process.pid, token, startedAt: nowMs })}\n`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeExclusiveLock(lockPath, payload);
      return { acquired: true, token };
    } catch (err) {
      if (err?.code !== "EEXIST") return { acquired: false, token: "" };
      if (!isLockFileStale(lockPath, nowMs, staleMs)) return { acquired: false, token: "" };
      if (!removeStaleLock(lockPath)) return { acquired: false, token: "" };
    }
  }
  return { acquired: false, token: "" };
}

function isOwnedByCaller(lockPath, token) {
  const existing = readJsonFileStatus(lockPath);
  if (existing.status !== "ok" || !isPlainObject(existing.value)) return true;
  return Number(existing.value.pid) === process.pid && existing.value.token === token;
}

export function releaseLock(lockPath, token = "") {
  try {
    if (token && !isOwnedByCaller(lockPath, token)) return;
    fs.rmSync(lockPath, { force: true });
  } catch {
    // ignore
  }
}

export function resolveWebhookUrl(opts, env) {
  const envName = String(opts.webhookEnv || "").trim();
  if (envName && ENV_NAME_RE.test(envName)) {
    return parseHttpUrl(String(env[envName] || ""));
  }
  return parseHttpUrl(String(env.AGY_AGENT_MAIL_WEBHOOK_URL || ""));
}

export async function postWebhookSafe(webhookUrl, payload, fetchImpl) {
  if (!webhookUrl || typeof fetchImpl !== "function") return { sent: false };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  timer.unref?.();
  try {
    const res = await fetchImpl(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return { sent: res.ok, status: res.status };
  } catch (err) {
    return { sent: false, error: String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

function buildRateLimitedResult(reason, extra, summaries) {
  return {
    limited: true,
    result: {
      silent: false,
      status: "rate_limited",
      output: {
        event: "agent_mail_dispatch_skipped",
        reason,
        ...extra,
        pendingIds: summaries.map((m) => m.id),
      },
      exitCode: 0,
    },
  };
}

function isCooldownActive(cooldownMs, lastDispatchTs, now) {
  if (cooldownMs <= 0 || lastDispatchTs <= 0) return false;
  return now - lastDispatchTs < cooldownMs;
}

export function checkRateLimit({ prevDispatches, cooldownMs, maxPerHour, now, summaries }) {
  const lastDispatchTs = prevDispatches.length > 0 ? prevDispatches[prevDispatches.length - 1] : 0;
  if (isCooldownActive(cooldownMs, lastDispatchTs, now)) {
    return buildRateLimitedResult("cooldown", { nextAllowedInMs: cooldownMs - (now - lastDispatchTs) }, summaries);
  }
  if (prevDispatches.length >= maxPerHour) {
    return buildRateLimitedResult("max_per_hour", { dispatchesInLastHour: prevDispatches.length }, summaries);
  }
  return { limited: false };
}

export function buildNotifyEvent(config, summaries, dryRun) {
  return {
    event: "agent_mail_new",
    mode: "notify",
    dryRun,
    agent: config.agent,
    hubProject: config.hubProject,
    count: summaries.length,
    webUrl: config.webUrl || null,
    messages: summaries,
  };
}

export async function emitNotifyResult(ctx) {
  const { config, fresh, prev, seenList, prevDispatches, statePath, opts, env, deps, now } = ctx;
  const summaries = fresh.map(summarizeMessage);
  const nextSeen = normalizeSeenIds([...seenList, ...fresh.map((m) => String(m.id))]);
  const event = buildNotifyEvent(config, summaries, opts.dryRun);

  const webhookUrl = resolveWebhookUrl(opts, env);
  let webhookFailed = false;
  if (webhookUrl && !opts.dryRun) {
    event.webhook = await postWebhookSafe(webhookUrl, event, deps.fetchImpl ?? globalThis.fetch);
    webhookFailed = !event.webhook.sent;
  }
  if (!opts.dryRun && !webhookFailed) {
    saveWatcherState(statePath, prev, { seenIds: nextSeen, dispatchHistory: prevDispatches, lastPollTs: now });
  }
  return {
    silent: false,
    status: webhookFailed ? "webhook_failed" : "notified",
    output: event,
    exitCode: webhookFailed ? 1 : 0,
  };
}
