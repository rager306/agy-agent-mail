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
      timeoutMs: Math.min(remNotif, 300),
      fetchImpl: ctx.fetchImpl,
    });
  } catch {
    // best-effort notification
  }
}

function buildSessionHeaders(baseHeaders, sessionId) {
  return sessionId ? { ...baseHeaders, "Mcp-Session-Id": sessionId } : { ...baseHeaders };
}

async function initializeMcpSession(ctx) {
  const remInit = ctx.deadline - Date.now();
  if (remInit <= 200) return { ok: false, error: "timeout_before_initialize" };
  const initRes = await postJsonRpc({
    url: ctx.serverUrl,
    body: buildInitializeBody(),
    headers: ctx.baseHeaders,
    timeoutMs: Math.min(remInit, 700),
    fetchImpl: ctx.fetchImpl,
  });
  if (!initRes.ok || initRes.rpc?.error) {
    return { ok: false, error: formatRpcError(initRes.rpc, `initialize_http_${initRes.status}`) };
  }
  return { ok: true, sessionHeaders: buildSessionHeaders(ctx.baseHeaders, initRes.sessionId) };
}

function buildToolCallBody(toolName, toolArgs) {
  return { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: toolArgs } };
}

function buildMcpCallContext(config, serverUrl, opts, fetchImpl) {
  const totalTimeoutMs = clampInt(opts.timeoutMs ?? config.timeoutMs, DEFAULT_HOOK_TIMEOUT_MS, 200, 10_000);
  return { serverUrl, baseHeaders: buildRpcHeaders(config), deadline: Date.now() + totalTimeoutMs, fetchImpl };
}

async function retryAfterSessionHandshake(ctx, callBody) {
  const init = await initializeMcpSession(ctx);
  if (!init.ok) return init;
  await sendBestEffortInitialized(ctx, init.sessionHeaders);

  const remRetry = ctx.deadline - Date.now();
  if (remRetry <= 100) return { ok: false, error: "timeout_before_retry" };
  const retry = await postJsonRpc({
    url: ctx.serverUrl,
    body: { ...callBody, id: 2 },
    headers: init.sessionHeaders,
    timeoutMs: remRetry,
    fetchImpl: ctx.fetchImpl,
  });
  if (isRpcCallSuccess(retry)) return { ok: true, rpc: retry.rpc };
  return { ok: false, error: formatRpcError(retry.rpc, `retry_http_${retry.status}`) };
}

function buildRpcHeaders(config) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (config.authToken) headers.Authorization = `Bearer ${config.authToken}`;
  return headers;
}

function formatThrownError(err) {
  return String(err?.name === "AbortError" ? "timeout" : err?.message || err);
}

async function executeMcpCallWithFallback(ctx, callBody) {
  const rem1 = ctx.deadline - Date.now();
  if (rem1 <= 50) return { ok: false, error: "timeout" };
  const first = await postJsonRpc({
    url: ctx.serverUrl,
    body: callBody,
    headers: ctx.baseHeaders,
    timeoutMs: rem1,
    fetchImpl: ctx.fetchImpl,
  });
  if (isRpcCallSuccess(first)) return { ok: true, rpc: first.rpc };
  if (!needsSessionHandshake(first.status, first.rpc)) {
    return { ok: false, error: formatRpcError(first.rpc, `http_${first.status}`) };
  }
  return retryAfterSessionHandshake(ctx, callBody);
}

export async function callMcpTool(config, toolName, toolArgs, opts = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return { ok: false, error: "fetch_unavailable" };
  const serverUrl = parseHttpUrl(config?.serverUrl);
  if (!serverUrl || !toolName) return { ok: false, error: "incomplete_config" };
  const ctx = buildMcpCallContext(config, serverUrl, opts, fetchImpl);
  try {
    return await executeMcpCallWithFallback(ctx, buildToolCallBody(toolName, toolArgs));
  } catch (err) {
    return { ok: false, error: formatThrownError(err) };
  }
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

export async function fetchInbox(config, opts = {}) {
  if (!hasCompleteMailConfig(config)) return { ok: false, error: "incomplete_config" };
  const call = await callMcpTool(config, "fetch_inbox", buildFetchInboxArgs(config, opts), {
    fetchImpl: opts.fetchImpl,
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
