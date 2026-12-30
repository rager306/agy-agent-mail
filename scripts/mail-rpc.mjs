/**
 * Zero-dependency HTTP JSON-RPC + SSE MCP client for `mcp_agent_mail_rust`.
 */

import {
  clampInt,
  DEFAULT_HOOK_TIMEOUT_MS,
  isPlainObject,
  PLUGIN_NAME,
  parseHttpUrl,
  readPluginVersion,
  stripBom,
} from "./mail-runtime.mjs";

const HANDSHAKE_HTTP_CODES = new Set([400, 404, 406]);
const TRANSIENT_HTTP_CODES = new Set([408, 429, 500, 502, 503, 504]);
const DEFAULT_RETRY_BASE_MS = 150;
const DEFAULT_RETRY_CAP_MS = 1_200;

export function createMcpSessionCache() {
  return { sessions: new Map(), inflight: new Map() };
}

const DEFAULT_SESSION_CACHE = createMcpSessionCache();

export function createRetryBudget(opts = {}) {
  const maxTokens = clampInt(opts.maxTokens, 10, 2, 100);
  const retryCost = clampInt(opts.retryCost, 2, 1, maxTokens);
  const successCredit = clampInt(opts.successCredit, 1, 1, maxTokens);
  let tokens = maxTokens;
  return {
    consume() {
      if (tokens < retryCost) return false;
      tokens -= retryCost;
      return true;
    },
    credit() {
      tokens = Math.min(maxTokens, tokens + successCredit);
    },
    remaining() {
      return tokens;
    },
  };
}

export async function runBoundedPool(items, maxConcurrency, workerFn) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(16, Math.trunc(Number(maxConcurrency) || 4), list.length));
  const results = new Array(list.length);
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < list.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await workerFn(list[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: limit }, runWorker));
  return results;
}

function looksLikeSseResponse(clean, contentType) {
  if (
    String(contentType || "")
      .toLowerCase()
      .includes("text/event-stream")
  )
    return true;
  return /^data:/m.test(clean) || /^event:/m.test(clean);
}

function parseSseBlock(block) {
  const dataLines = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  }
  const joined = dataLines.join("\n").trim();
  if (!joined || joined === "[DONE]") return null;
  try {
    return JSON.parse(joined);
  } catch {
    return null;
  }
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function selectSsePayload(parsedPayloads, expectedId) {
  if (parsedPayloads.length === 0) return null;
  if (expectedId !== undefined) {
    const matched = parsedPayloads.find((p) => isPlainObject(p) && p.id === expectedId);
    if (matched) return matched;
  }
  return parsedPayloads[parsedPayloads.length - 1];
}

export function parseMcpHttpResponse(bodyText, contentType = "", expectedId = undefined) {
  const clean = stripBom(String(bodyText || "")).trim();
  if (!clean) return null;
  if (!looksLikeSseResponse(clean, contentType)) return parseJsonSafe(clean);
  const parsedPayloads = clean
    .split(/\r?\n\r?\n/)
    .map(parseSseBlock)
    .filter(Boolean);
  return selectSsePayload(parsedPayloads, expectedId);
}

function extractArrayFromEnvelope(val) {
  if (Array.isArray(val)) return val;
  if (!isPlainObject(val)) return null;
  if (Array.isArray(val.messages)) return val.messages;
  return Array.isArray(val.result) ? val.result : null;
}

function tryExtractFromTextItem(item) {
  if (item?.type !== "text" || typeof item.text !== "string") return null;
  const trimmed = item.text.trim();
  if (!trimmed) return null;
  const parsed = parseJsonSafe(trimmed);
  return parsed !== null ? extractArrayFromEnvelope(parsed) : null;
}

function extractMessagesFromTextContent(contentList) {
  if (contentList.length === 0) return [];
  for (const item of contentList) {
    const hit = tryExtractFromTextItem(item);
    if (hit !== null) return hit;
  }
  return null;
}

function extractFromResultObject(result) {
  const fromStructured = extractArrayFromEnvelope(result.structuredContent);
  if (fromStructured !== null) return fromStructured;
  return Array.isArray(result.content) ? extractMessagesFromTextContent(result.content) : null;
}

export function extractInboxMessages(rpcPayload) {
  if (!isPlainObject(rpcPayload) || rpcPayload.error) return null;
  const { result } = rpcPayload;
  if (Array.isArray(result)) return result;
  if (!isPlainObject(result) || result.isError === true) return null;
  return extractFromResultObject(result);
}

function needsSessionHandshake(httpStatus, rpcPayload) {
  if (HANDSHAKE_HTTP_CODES.has(httpStatus)) return true;
  const msg = String(rpcPayload?.error?.message || "").toLowerCase();
  return msg.includes("session") || msg.includes("initialize") || msg.includes("mcp-session-id");
}

function isRpcCallSuccess(res) {
  if (!res.ok || !res.rpc) return false;
  if (res.rpc.error) return false;
  return res.rpc.result?.isError !== true;
}

function readHeaderCaseInsensitive(headers, primary, fallback) {
  return headers?.get?.(primary) || headers?.get?.(fallback) || "";
}

function formatRpcError(rpc, fallbackCode) {
  return rpc?.error?.message || fallbackCode;
}

function createAbortSignal(timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  timer.unref?.();
  return { controller, timer };
}

function buildRpcOutcome(res, text, bodyId) {
  const contentType = res.headers?.get?.("content-type") || "";
  const sessionId = readHeaderCaseInsensitive(res.headers, "mcp-session-id", "Mcp-Session-Id");
  return {
    status: res.status,
    ok: res.ok,
    contentType,
    sessionId,
    rpc: parseMcpHttpResponse(text, contentType, bodyId),
  };
}

async function postJsonRpc(req) {
  const { url, body, headers, timeoutMs, fetchImpl } = req;
  const { controller, timer } = createAbortSignal(timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return buildRpcOutcome(res, await res.text(), body.id);
  } finally {
    clearTimeout(timer);
  }
}

function buildInitializeBody() {
  return {
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: PLUGIN_NAME, version: readPluginVersion(import.meta.url) },
    },
  };
}

async function sendBestEffortInitialized(ctx, sessionHeaders) {
  const remNotif = ctx.deadline - Date.now();
  if (remNotif <= 200) return;
  try {
    await postJsonRpc({
      url: ctx.serverUrl,
      body: { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      headers: sessionHeaders,
      timeoutMs: Math.min(remNotif, 500),
      fetchImpl: ctx.fetchImpl,
    });
  } catch {
    // best-effort notification
  }
}

function buildSessionHeaders(baseHeaders, sessionId) {
  return sessionId ? { ...baseHeaders, "Mcp-Session-Id": sessionId } : { ...baseHeaders };
}

function computeInitTimeoutMs(ctx, remInit) {
  const scaled = Math.max(700, Math.floor(ctx.totalTimeoutMs * 0.4));
  return Math.min(remInit, scaled);
}

async function initializeMcpSession(ctx) {
  const remInit = ctx.deadline - Date.now();
  if (remInit <= 200) return { ok: false, error: "timeout_before_initialize", retryable: true };
  const initRes = await postJsonRpc({
    url: ctx.serverUrl,
    body: buildInitializeBody(),
    headers: ctx.baseHeaders,
    timeoutMs: computeInitTimeoutMs(ctx, remInit),
    fetchImpl: ctx.fetchImpl,
  });
  if (!initRes.ok || initRes.rpc?.error) {
    return {
      ok: false,
      error: formatRpcError(initRes.rpc, `initialize_http_${initRes.status}`),
      httpStatus: initRes.status,
      retryable: TRANSIENT_HTTP_CODES.has(initRes.status),
    };
  }
  return {
    ok: true,
    sessionId: initRes.sessionId,
    sessionHeaders: buildSessionHeaders(ctx.baseHeaders, initRes.sessionId),
  };
}

async function runSingleHandshake(ctx) {
  const init = await initializeMcpSession(ctx);
  if (!init.ok) return init;
  await sendBestEffortInitialized(ctx, init.sessionHeaders);
  if (ctx.sessionCache && init.sessionId) ctx.sessionCache.sessions.set(ctx.serverUrl, init.sessionId);
  return init;
}

async function acquireMcpSessionSingleFlight(ctx) {
  const cache = ctx.sessionCache;
  if (!cache) return runSingleHandshake(ctx);
  const existing = cache.inflight.get(ctx.serverUrl);
  if (existing) return existing;
  const promise = runSingleHandshake(ctx).finally(() => {
    cache.inflight.delete(ctx.serverUrl);
  });
  cache.inflight.set(ctx.serverUrl, promise);
  return promise;
}

function buildToolCallBody(toolName, toolArgs) {
  return { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: toolArgs } };
}

function resolveSessionCacheOpt(opts) {
  if (opts.sessionCache === null) return null;
  return opts.sessionCache || DEFAULT_SESSION_CACHE;
}

function buildMcpCallContext(config, serverUrl, opts, fetchImpl) {
  const totalTimeoutMs = clampInt(opts.timeoutMs ?? config.timeoutMs, DEFAULT_HOOK_TIMEOUT_MS, 200, 30_000);
  return {
    serverUrl,
    baseHeaders: buildRpcHeaders(config),
    totalTimeoutMs,
    deadline: Date.now() + totalTimeoutMs,
    fetchImpl,
    sessionCache: resolveSessionCacheOpt(opts),
    retryBudget: opts.retryBudget || null,
    maxRetries: clampInt(opts.maxRetries, 0, 0, 3),
    retryBaseMs: clampInt(opts.retryBaseMs, DEFAULT_RETRY_BASE_MS, 10, 2_000),
    sleepImpl: typeof opts.sleepImpl === "function" ? opts.sleepImpl : sleepAsync,
    rng: typeof opts.rng === "function" ? opts.rng : Math.random,
  };
}

function sleepAsync(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function buildHttpFailOutcome(res, prefix) {
  return {
    ok: false,
    error: formatRpcError(res.rpc, `${prefix}_${res.status}`),
    httpStatus: res.status,
    retryable: TRANSIENT_HTTP_CODES.has(res.status),
  };
}

async function retryAfterSessionHandshake(ctx, callBody) {
  const init = await acquireMcpSessionSingleFlight(ctx);
  if (!init.ok) return init;

  const remRetry = ctx.deadline - Date.now();
  if (remRetry <= 100) return { ok: false, error: "timeout_before_retry", retryable: true };
  const headers = buildSessionHeaders(ctx.baseHeaders, init.sessionId);
  const retry = await postJsonRpc({
    url: ctx.serverUrl,
    body: { ...callBody, id: 2 },
    headers,
    timeoutMs: remRetry,
    fetchImpl: ctx.fetchImpl,
  });
  return isRpcCallSuccess(retry) ? { ok: true, rpc: retry.rpc } : buildHttpFailOutcome(retry, "retry_http");
}

function buildRpcHeaders(config) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (config.authToken) headers.Authorization = `Bearer ${config.authToken}`;
  return headers;
}

function formatThrownError(err) {
  return String(err?.name === "AbortError" ? "timeout" : err?.message || err);
}

function readCachedSessionId(ctx) {
  return ctx.sessionCache?.sessions.get(ctx.serverUrl) || "";
}

function invalidateCachedSession(ctx, usedSessionId) {
  if (!ctx.sessionCache || !usedSessionId) return;
  if (ctx.sessionCache.sessions.get(ctx.serverUrl) === usedSessionId) {
    ctx.sessionCache.sessions.delete(ctx.serverUrl);
  }
}

async function executeSingleAttempt(ctx, callBody) {
  const rem1 = ctx.deadline - Date.now();
  if (rem1 <= 50) return { ok: false, error: "timeout", retryable: true };
  const cachedSid = readCachedSessionId(ctx);
  const first = await postJsonRpc({
    url: ctx.serverUrl,
    body: callBody,
    headers: buildSessionHeaders(ctx.baseHeaders, cachedSid),
    timeoutMs: rem1,
    fetchImpl: ctx.fetchImpl,
  });
  if (isRpcCallSuccess(first)) return { ok: true, rpc: first.rpc };
  if (!needsSessionHandshake(first.status, first.rpc)) return buildHttpFailOutcome(first, "http");
  invalidateCachedSession(ctx, cachedSid);
  return retryAfterSessionHandshake(ctx, callBody);
}

function computeJitterDelayMs(ctx, attempt) {
  const ceiling = Math.min(DEFAULT_RETRY_CAP_MS, ctx.retryBaseMs * 2 ** attempt);
  const remaining = ctx.deadline - Date.now() - 250;
  if (remaining <= 0) return -1;
  return Math.min(remaining, Math.floor(ctx.rng() * ceiling));
}

function canRetryFailure(ctx, outcome, attempt) {
  if (!outcome.retryable || attempt >= ctx.maxRetries) return false;
  if (ctx.retryBudget && !ctx.retryBudget.consume()) return false;
  return true;
}

async function runAttemptSafe(ctx, callBody) {
  try {
    return await executeSingleAttempt(ctx, callBody);
  } catch (err) {
    return { ok: false, error: formatThrownError(err), retryable: true };
  }
}

async function executeMcpCallWithRetries(ctx, callBody) {
  let lastOutcome = { ok: false, error: "timeout", retryable: true };
  for (let attempt = 0; attempt <= ctx.maxRetries; attempt += 1) {
    lastOutcome = await runAttemptSafe(ctx, callBody);
    if (lastOutcome.ok) {
      ctx.retryBudget?.credit();
      return { ...lastOutcome, attempts: attempt + 1 };
    }
    if (!canRetryFailure(ctx, lastOutcome, attempt)) return { ...lastOutcome, attempts: attempt + 1 };
    const delayMs = computeJitterDelayMs(ctx, attempt);
    if (delayMs < 0) return { ...lastOutcome, attempts: attempt + 1 };
    if (delayMs > 0) await ctx.sleepImpl(delayMs);
  }
  return lastOutcome;
}

export async function callMcpTool(config, toolName, toolArgs, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return { ok: false, error: "fetch_unavailable" };
  const serverUrl = parseHttpUrl(config?.serverUrl);
  if (!serverUrl || !toolName) return { ok: false, error: "incomplete_config" };
  const ctx = buildMcpCallContext(config, serverUrl, opts, fetchImpl);
  return executeMcpCallWithRetries(ctx, buildToolCallBody(toolName, toolArgs));
}

function hasCompleteMailConfig(config) {
  return Boolean(config?.serverUrl && config?.hubProject && config?.agent);
}

function buildFetchInboxArgs(config, opts) {
  const args = {
    project_key: config.hubProject,
    agent_name: config.agent,
    include_bodies: Boolean(opts.includeBodies),
    mark_read: false,
    limit: clampInt(opts.limit, 10, 1, 50),
  };
  if (opts.unreadOnly === true) args.unread_only = true;
  if (opts.urgentOnly === true) args.urgent_only = true;
  return args;
}

function resolveFetchInboxRetries(config, opts) {
  if (opts.maxRetries !== undefined) return clampInt(opts.maxRetries, 0, 0, 3);
  const effTimeout = clampInt(opts.timeoutMs ?? config.timeoutMs, DEFAULT_HOOK_TIMEOUT_MS, 200, 30_000);
  return effTimeout > DEFAULT_HOOK_TIMEOUT_MS ? 2 : 0;
}

export async function fetchInbox(config, opts = {}) {
  if (!hasCompleteMailConfig(config)) return { ok: false, error: "incomplete_config" };
  const call = await callMcpTool(config, "fetch_inbox", buildFetchInboxArgs(config, opts), {
    fetchImpl: opts.fetchImpl,
    timeoutMs: opts.timeoutMs,
    sessionCache: opts.sessionCache,
    retryBudget: opts.retryBudget,
    maxRetries: resolveFetchInboxRetries(config, opts),
    retryBaseMs: opts.retryBaseMs,
    sleepImpl: opts.sleepImpl,
    rng: opts.rng,
  });
  if (!call.ok) return call;
  const messages = extractInboxMessages(call.rpc);
  return messages === null ? { ok: false, error: "malformed_inbox_payload" } : { ok: true, messages };
}

function applyOptionalMessageFields(args, params) {
  if (params.importance) args.importance = params.importance;
  if (typeof params.ackRequired === "boolean") args.ack_required = params.ackRequired;
}

function hasValidReplyParams(config, msgId, params) {
  if (!hasCompleteMailConfig(config)) return false;
  return Number.isInteger(msgId) && Boolean(params?.bodyMd);
}

function buildReplyArgs(config, msgId, params) {
  const args = {
    project_key: config.hubProject,
    message_id: msgId,
    sender_name: config.agent,
    body_md: String(params.bodyMd),
  };
  applyOptionalMessageFields(args, params);
  if (params.subjectPrefix) args.subject_prefix = params.subjectPrefix;
  if (Array.isArray(params.to) && params.to.length > 0) args.to = params.to;
  return args;
}

export async function replyMessage(config, params, opts = {}) {
  const msgId = Number(params?.messageId);
  if (!hasValidReplyParams(config, msgId, params)) {
    return { ok: false, error: "incomplete_reply_params" };
  }
  return callMcpTool(config, "reply_message", buildReplyArgs(config, msgId, params), opts);
}

function normalizeRecipients(rawTo) {
  return Array.isArray(rawTo) ? rawTo.map((x) => String(x || "").trim()).filter(Boolean) : [];
}

function hasValidSendParams(config, recipients, params) {
  if (!hasCompleteMailConfig(config) || recipients.length === 0) return false;
  return Boolean(params?.subject && params?.bodyMd);
}

function buildSendArgs(config, recipients, params) {
  const args = {
    project_key: config.hubProject,
    sender_name: config.agent,
    to: recipients,
    subject: String(params.subject),
    body_md: String(params.bodyMd),
  };
  if (params.threadId) args.thread_id = String(params.threadId);
  applyOptionalMessageFields(args, params);
  return args;
}

export async function sendMessage(config, params, opts = {}) {
  const recipients = normalizeRecipients(params?.to);
  if (!hasValidSendParams(config, recipients, params)) {
    return { ok: false, error: "incomplete_send_params" };
  }
  return callMcpTool(config, "send_message", buildSendArgs(config, recipients, params), opts);
}
