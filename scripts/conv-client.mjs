/**
 * Zero-dependency Connect HTTP+JSON client for Antigravity's local `ConversationService`.
 *
 * Security invariants:
 * - Strict 4-method allowlist (`ListConversations`, `GetConversation`, `CreateConversation`,
 *   `UpdateConversation`); `DeleteConversation` is never implemented or callable.
 * - Loopback-only host validation (`127.0.0.1`, `localhost`, `[::1]`) to prevent CSRF token leaks.
 * - Credentials (`ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`) are resolved strictly from
 *   process environment variables, never from JSON config files.
 * - Active CSRF token values are scrubbed from all returned error messages and diagnostics.
 */

import { redactSecretsSingleLine } from "./mail-format.mjs";
import { clampInt, isPlainObject } from "./mail-runtime.mjs";

export const DEFAULT_CONV_TIMEOUT_MS = 4_000;
export const DEFAULT_LS_ADDRESS_ENV = "ANTIGRAVITY_LS_ADDRESS";
export const DEFAULT_CSRF_TOKEN_ENV = "ANTIGRAVITY_CSRF_TOKEN";
export const BUSY_RUN_STATES = new Set(["RUN_STATE_RUNNING", "RUN_STATE_CANCELLING"]);
export const ALLOWED_CONV_METHODS = new Set([
  "ListConversations",
  "GetConversation",
  "CreateConversation",
  "UpdateConversation",
]);

const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/i;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const UNSAFE_ADDR_CHARS_RE = /[\s@/?#\\]/;
const SANDBOX_PORT_ERR_RE = /port\s+\d+\s+not\s+allowed/i;
const STRING_ANNOTATION_KEYS = new Set(["title", "conversationGroupId"]);
const BOOL_ANNOTATION_KEYS = new Set(["archived", "pinned", "starred"]);

function asString(val, fallback = "") {
  return typeof val === "string" ? val : fallback;
}

function asTrimmedString(val) {
  return typeof val === "string" ? val.trim() : "";
}

export function toWellFormedString(raw) {
  const str = String(raw ?? "");
  return typeof str.toWellFormed === "function" ? str.toWellFormed() : str;
}

export function redactCsrfText(raw, csrfToken = "", maxLen = 240) {
  let text = String(raw ?? "");
  const token = String(csrfToken || "");
  if (token.length >= 4) text = text.split(token).join("[REDACTED]");
  return redactSecretsSingleLine(text, maxLen);
}

function stripOptionalHttpScheme(raw) {
  if (/^https:\/\//i.test(raw)) return "";
  return raw.replace(/^http:\/\//i, "");
}

function hasUnsafeHostPort(hostPort) {
  if (!hostPort) return true;
  if (hostPort.includes("://")) return true;
  return UNSAFE_ADDR_CHARS_RE.test(hostPort);
}

function extractExplicitPort(hostPort, parsed) {
  if (parsed.port) return Number.parseInt(parsed.port, 10);
  return hostPort.endsWith(":80") ? 80 : Number.NaN;
}

function isValidPortNumber(port) {
  if (!Number.isInteger(port)) return false;
  return port >= 1 && port <= 65_535;
}

function hasCleanOriginUrl(parsed) {
  if (parsed.username || parsed.password) return false;
  if (parsed.pathname !== "/") return false;
  return !parsed.search && !parsed.hash;
}

function tryParseHttpUrl(hostPort) {
  try {
    return new URL(`http://${hostPort}`);
  } catch {
    return null;
  }
}

export function parseLoopbackLsAddress(rawAddress) {
  if (typeof rawAddress !== "string") return { ok: false, error: "invalid_ls_address" };
  const trimmed = rawAddress.trim();
  if (!trimmed) return { ok: false, error: "ls_address_unset" };
  const hostPort = stripOptionalHttpScheme(trimmed);
  if (hasUnsafeHostPort(hostPort)) return { ok: false, error: "invalid_ls_address" };

  const parsed = tryParseHttpUrl(hostPort);
  if (!parsed) return { ok: false, error: "invalid_ls_address" };

  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) return { ok: false, error: "non_loopback_ls_address" };
  const port = extractExplicitPort(hostPort, parsed);
  if (!isValidPortNumber(port) || !hasCleanOriginUrl(parsed)) return { ok: false, error: "invalid_ls_address" };
  return { ok: true, baseUrl: `http://${hostPort}`, host, port };
}

function resolveEnvVarName(override, fallback) {
  const name = asTrimmedString(override);
  return ENV_NAME_RE.test(name) ? name : fallback;
}

function readEnvTrimmed(env, name) {
  return env ? asTrimmedString(env[name]) : "";
}

export function resolveConversationEnv(opts = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return { ok: false, error: "fetch_unavailable" };

  const env = opts.env ?? process.env;
  const rawAddress = readEnvTrimmed(env, resolveEnvVarName(opts.lsAddressEnv, DEFAULT_LS_ADDRESS_ENV));
  if (!rawAddress) return { ok: false, error: "ls_address_unset" };

  const addr = parseLoopbackLsAddress(rawAddress);
  if (!addr.ok) return addr;

  const csrfToken = readEnvTrimmed(env, resolveEnvVarName(opts.csrfTokenEnv, DEFAULT_CSRF_TOKEN_ENV));
  if (!csrfToken) return { ok: false, error: "csrf_token_unset" };

  return {
    ok: true,
    baseUrl: addr.baseUrl,
    csrfToken,
    timeoutMs: clampInt(opts.timeoutMs, DEFAULT_CONV_TIMEOUT_MS, 200, 15_000),
    fetchImpl,
  };
}

function normalizeStringArray(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => toWellFormedString(item).trim()).filter(Boolean);
}

function normalizeMetadata(raw) {
  const meta = isPlainObject(raw) ? raw : {};
  return {
    createTime: asString(meta.createTime),
    projectId: asString(meta.projectId),
    environmentId: asString(meta.environmentId),
    parentConversationId: asString(meta.parentConversationId),
    rootConversationId: asString(meta.rootConversationId),
    tags: normalizeStringArray(meta.tags),
  };
}

function normalizeAnnotations(raw) {
  const ann = isPlainObject(raw) ? raw : {};
  return {
    title: asString(ann.title),
    tags: normalizeStringArray(ann.tags),
    archived: ann.archived === true,
    pinned: ann.pinned === true,
    starred: ann.starred === true,
    conversationGroupId: asString(ann.conversationGroupId),
  };
}

function normalizeState(raw) {
  const st = isPlainObject(raw) ? raw : {};
  return {
    summary: asString(st.summary),
    runState: asString(st.runState, "RUN_STATE_UNSPECIFIED"),
    updateTime: asString(st.updateTime),
  };
}

export function normalizeConversation(raw) {
  const obj = isPlainObject(raw) ? raw : {};
  return {
    id: asString(obj.id),
    metadata: normalizeMetadata(obj.metadata),
    annotations: normalizeAnnotations(obj.annotations),
    state: normalizeState(obj.state),
  };
}

export function isConversationBusy(conv) {
  return BUSY_RUN_STATES.has(asString(conv?.state?.runState));
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function pickErrorCode(status, connectCode, rawMessage) {
  if (status === 403 && SANDBOX_PORT_ERR_RE.test(rawMessage)) return "ls_sandbox_blocked";
  return connectCode ? `connect_${connectCode}` : `http_${status}`;
}

function classifyHttpError(status, parsed, rawText, csrfToken) {
  const connectCode = asString(parsed?.code);
  const rawMessage = asString(parsed?.message, rawText);
  return {
    ok: false,
    status,
    error: pickErrorCode(status, connectCode, rawMessage),
    connectCode,
    detail: redactCsrfText(rawMessage, csrfToken, 200),
  };
}

function formatFetchException(err, csrfToken) {
  if (err?.name === "AbortError") return { ok: false, status: 0, error: "timeout", detail: "timeout" };
  return {
    ok: false,
    status: 0,
    error: "ls_unreachable",
    detail: redactCsrfText(err?.message ?? err, csrfToken, 200),
  };
}

function buildConnectHeaders(csrfToken) {
  return {
    "Content-Type": "application/json",
    "Connect-Protocol-Version": "1",
    "x-antigravity-csrf-token": csrfToken,
  };
}

async function postConnectJson(conn, method, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), conn.timeoutMs);
  timer.unref?.();
  try {
    const res = await conn.fetchImpl(`${conn.baseUrl}/product.v1.ConversationService/${method}`, {
      method: "POST",
      headers: buildConnectHeaders(conn.csrfToken),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    return { ok: true, status: res.status, httpOk: res.ok, text };
  } catch (err) {
    return { ok: false, failure: formatFetchException(err, conn.csrfToken) };
  } finally {
    clearTimeout(timer);
  }
}

async function callConversationRpc(opts, method, body) {
  if (!ALLOWED_CONV_METHODS.has(method)) return { ok: false, status: 0, error: "method_not_allowed" };
  const conn = resolveConversationEnv(opts);
  if (!conn.ok) return { ok: false, status: 0, error: conn.error };

  const res = await postConnectJson(conn, method, body);
  if (!res.ok) return res.failure;

  const parsed = parseJsonSafe(res.text);
  if (!res.httpOk) return classifyHttpError(res.status, parsed, res.text, conn.csrfToken);
  if (!isPlainObject(parsed)) return { ok: false, status: res.status, error: "invalid_json" };
  return { ok: true, status: res.status, data: parsed };
}

function assignTrimmedField(target, key, raw) {
  const val = asTrimmedString(raw);
  if (val) target[key] = toWellFormedString(val);
}

function buildListBody(params) {
  const body = {};
  if (params.pageSize !== undefined) body.pageSize = clampInt(params.pageSize, 20, 1, 100);
  assignTrimmedField(body, "pageToken", params.pageToken);
  assignTrimmedField(body, "projectId", params.projectId);
  if (typeof params.parentConversationId === "string") body.parentConversationId = params.parentConversationId;
  const tags = normalizeStringArray(params.tags);
  if (tags.length > 0) body.tags = tags;
  if (typeof params.includeArchived === "boolean") body.includeArchived = params.includeArchived;
  return body;
}

export async function listConversations(opts = {}, params = {}) {
  const res = await callConversationRpc(opts, "ListConversations", buildListBody(params));
  if (!res.ok) return res;
  const rawList = Array.isArray(res.data.conversations) ? res.data.conversations : [];
  return {
    ok: true,
    conversations: rawList.map(normalizeConversation),
    nextPageToken: asString(res.data.nextPageToken),
  };
}

export async function getConversation(opts = {}, conversationId = "") {
  const id = asTrimmedString(conversationId);
  if (!id) return { ok: false, status: 0, error: "missing_conversation_id" };
  const res = await callConversationRpc(opts, "GetConversation", { conversationId: id });
  if (!res.ok) return res;
  return { ok: true, conversation: normalizeConversation(res.data) };
}

function extractPromptText(entry) {
  return typeof entry === "string" ? entry.trim() : asTrimmedString(entry?.text);
}

function normalizePromptItems(prompt) {
  if (typeof prompt === "string") {
    const trimmed = prompt.trim();
    return trimmed ? [{ text: toWellFormedString(trimmed) }] : [];
  }
  if (!Array.isArray(prompt)) return [];
  const items = [];
  for (const entry of prompt) {
    const text = extractPromptText(entry);
    if (text) items.push({ text: toWellFormedString(text) });
  }
  return items;
}

function buildCreateBody(params) {
  const projectId = asTrimmedString(params.projectId);
  const environmentId = asTrimmedString(params.environmentId);
  if (environmentId && !projectId) return { ok: false, error: "environment_requires_project_id" };

  const body = {};
  assignTrimmedField(body, "projectId", projectId);
  assignTrimmedField(body, "environmentId", environmentId);
  assignTrimmedField(body, "title", params.title);
  assignTrimmedField(body, "model", params.model);
  const tags = normalizeStringArray(params.tags);
  if (tags.length > 0) body.tags = tags;
  const promptItems = normalizePromptItems(params.prompt);
  if (promptItems.length > 0) body.prompt = promptItems;
  return { ok: true, body };
}

export async function createConversation(opts = {}, params = {}) {
  const built = buildCreateBody(params);
  if (!built.ok) return { ok: false, status: 0, error: built.error };
  const res = await callConversationRpc(opts, "CreateConversation", built.body);
  if (!res.ok) return res;
  const rawConv = isPlainObject(res.data.conversation) ? res.data.conversation : res.data;
  return { ok: true, conversation: normalizeConversation(rawConv) };
}

function assignAnnotationEntry(clean, key, val) {
  if (STRING_ANNOTATION_KEYS.has(key) && typeof val === "string") clean[key] = toWellFormedString(val);
  else if (key === "tags" && val !== undefined) clean.tags = normalizeStringArray(val);
  else if (BOOL_ANNOTATION_KEYS.has(key) && typeof val === "boolean") clean[key] = val;
}

function sanitizeAnnotationsPatch(annotations) {
  if (!isPlainObject(annotations)) return null;
  const clean = {};
  for (const [key, val] of Object.entries(annotations)) {
    assignAnnotationEntry(clean, key, val);
  }
  return Object.keys(clean).length > 0 ? clean : null;
}

export async function updateConversation(opts = {}, conversationId = "", annotations = {}) {
  const id = asTrimmedString(conversationId);
  if (!id) return { ok: false, status: 0, error: "missing_conversation_id" };
  const clean = sanitizeAnnotationsPatch(annotations);
  if (!clean) return { ok: false, status: 0, error: "empty_annotations" };
  const res = await callConversationRpc(opts, "UpdateConversation", { conversationId: id, annotations: clean });
  if (!res.ok) return res;
  return { ok: true, conversation: normalizeConversation(res.data) };
}
