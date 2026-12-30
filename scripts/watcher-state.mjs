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

export function saveWatcherState(statePath, prev, patch, lockFence = null) {
  if (lockFence && !verifyLockOwnership(lockFence.lockPath, lockFence.token, lockFence.gen)) {
    return false;
  }
  writeFileAtomic(statePath, `${JSON.stringify({ schemaVersion: 1, ...prev, ...patch }, null, 2)}\n`);
  return true;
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

function readLockGeneration(genPath) {
  try {
    const raw = fs.readFileSync(genPath, "utf8").trim();
    const n = Number.parseInt(raw, 10);
    return Number.isInteger(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

function nextLockGeneration(lockPath) {
  const genPath = `${lockPath}.gen`;
  const next = readLockGeneration(genPath) + 1;
  try {
    writeFileAtomic(genPath, `${next}\n`);
  } catch {
    // fail open with incremented in-memory gen
  }
  return next;
}

function readExistingLockValue(lockPath) {
  const existing = readJsonFileStatus(lockPath);
  return existing.status === "ok" && isPlainObject(existing.value) ? existing.value : null;
}

function isSameLockRecord(a, b) {
  if (!a || !b) return !a && !b;
  return a.pid === b.pid && a.token === b.token && a.gen === b.gen;
}

function removeStaleLockIfUnchanged(lockPath, staleSnapshot) {
  const current = readExistingLockValue(lockPath);
  if (!isSameLockRecord(current, staleSnapshot)) return false;
  return removeStaleLock(lockPath);
}

export function verifyLockOwnership(lockPath, token, gen = null) {
  if (!lockPath || !token) return true;
  const existing = readExistingLockValue(lockPath);
  if (!existing) return false;
  if (Number(existing.pid) !== process.pid || existing.token !== token) return false;
  if (gen !== null && existing.gen !== undefined) return Number(existing.gen) === Number(gen);
  return true;
}

export function acquireLock(lockPath, nowMs = Date.now(), staleMs = LOCK_STALE_MS) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomBytes(8).toString("hex");
  const gen = nextLockGeneration(lockPath);
  const payload = `${JSON.stringify({ pid: process.pid, token, gen, startedAt: nowMs })}\n`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeExclusiveLock(lockPath, payload);
      return verifyLockOwnership(lockPath, token, gen)
        ? { acquired: true, token, gen }
        : { acquired: false, token: "", gen: 0 };
    } catch (err) {
      if (err?.code !== "EEXIST") return { acquired: false, token: "", gen: 0 };
      const snapshot = readExistingLockValue(lockPath);
      if (!isLockFileStale(lockPath, nowMs, staleMs)) return { acquired: false, token: "", gen: 0 };
      if (!removeStaleLockIfUnchanged(lockPath, snapshot)) return { acquired: false, token: "", gen: 0 };
    }
  }
  return { acquired: false, token: "", gen: 0 };
}

function isOwnedByCaller(lockPath, token, gen = null) {
  const existing = readJsonFileStatus(lockPath);
  if (existing.status !== "ok" || !isPlainObject(existing.value)) return true;
  if (Number(existing.value.pid) !== process.pid || existing.value.token !== token) return false;
  if (gen !== null && existing.value.gen !== undefined) return Number(existing.value.gen) === Number(gen);
  return true;
}

export function releaseLock(lockPath, token = "", gen = null) {
  try {
    if (token && !isOwnedByCaller(lockPath, token, gen)) return;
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
    saveWatcherState(
      statePath,
      prev,
      { seenIds: nextSeen, dispatchHistory: prevDispatches, lastPollTs: now },
      ctx.lockFence || null,
    );
  }
  return {
    silent: false,
    status: webhookFailed ? "webhook_failed" : "notified",
    output: event,
    exitCode: webhookFailed ? 1 : 0,
  };
}
