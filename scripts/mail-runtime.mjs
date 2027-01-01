/**
 * Foundational cross-platform runtime, filesystem, stdin/watchdog,
 * shared Decision API config, and transcript-detection helpers for `agy-agent-mail`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN_NAME = "agy-agent-mail";
export const DEFAULT_HOOK_TIMEOUT_MS = 1_500;
export const DEFAULT_WATCHER_TIMEOUT_MS = 5_000;
export const DEFAULT_POLL_INTERVAL_MS = 60_000;
export const DEFAULT_MAX_STDIN_BYTES = 2 * 1024 * 1024;
export const MAX_INJECT_BYTES = 1_536;
export const MAX_DISPLAY_ITEMS = 5;

const MAX_FIRST_LINE_BYTES = 256 * 1024;
const FIRST_LINE_CHUNK_BYTES = 64 * 1024;
const MAX_ENV_FILE_BYTES = 64 * 1024;
const VALID_DECISION_ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const TRUE_STRINGS = new Set(["1", "true", "on", "yes"]);
const FALSE_STRINGS = new Set(["0", "false", "off", "no"]);
const SESSION_ID_KEYS = [
  "rootConversationId",
  "root_conversation_id",
  "parentConversationId",
  "parent_conversation_id",
  "conversationId",
  "conversation_id",
];
const SURFACE_DIRS = ["antigravity-cli", "antigravity-ide", "antigravity"];
const PLUGIN_MANIFEST_CACHE = new Map();

export function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

export function stripBom(text) {
  return typeof text === "string" && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function readJsonFileStatus(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return { status: "missing" };
  try {
    return { status: "ok", value: JSON.parse(stripBom(fs.readFileSync(filePath, "utf8"))) };
  } catch (err) {
    return { status: "error", error: String(err?.message || err) };
  }
}

export function readJsonFileSafe(filePath) {
  const res = readJsonFileStatus(filePath);
  return res.status === "ok" ? res.value : null;
}

function removeQuietly(filePath) {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // ignore cleanup error
  }
}

export function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const nonce = crypto.randomBytes(4).toString("hex");
  const tmpPath = `${filePath}.tmp.${process.pid}.${nonce}`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    removeQuietly(tmpPath);
    throw err;
  }
}

function applyManifestFields(manifest, info) {
  if (typeof manifest.name === "string" && manifest.name.trim()) info.name = manifest.name.trim();
  if (typeof manifest.version === "string" && manifest.version.trim()) info.version = manifest.version.trim();
}

function resolveStartDir(fromMetaUrl) {
  try {
    return path.dirname(fileURLToPath(fromMetaUrl));
  } catch {
    return null;
  }
}

export function readPluginManifest(fromMetaUrl = import.meta.url) {
  const startDir = resolveStartDir(fromMetaUrl);
  if (!startDir) return { name: PLUGIN_NAME, version: "unknown" };
  if (PLUGIN_MANIFEST_CACHE.has(startDir)) return PLUGIN_MANIFEST_CACHE.get(startDir);

  let dir = startDir;
  const info = { name: PLUGIN_NAME, version: "unknown" };
  for (let depth = 0; depth < 5; depth += 1) {
    const manifest = readJsonFileSafe(path.join(dir, "plugin.json"));
    if (isPlainObject(manifest)) {
      applyManifestFields(manifest, info);
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  PLUGIN_MANIFEST_CACHE.set(startDir, info);
  return info;
}

export function readPluginVersion(fromMetaUrl = import.meta.url) {
  return readPluginManifest(fromMetaUrl).version;
}

export function isWslUncPath(p) {
  if (typeof p !== "string" || !p) return false;
  const norm = p.replace(/\//g, "\\").toLowerCase();
  return norm.startsWith("\\\\wsl$\\") || norm.startsWith("\\\\wsl.localhost\\");
}

export function normalizeWorkspacePath(p, platform = process.platform) {
  if (typeof p !== "string") return "";
  const trimmed = p.trim();
  if (!trimmed) return "";
  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  if (platform === "win32" || /^[a-zA-Z]:\//.test(normalized)) {
    return normalized.toLowerCase();
  }
  return normalized || "/";
}

function resolveHomeDir(env, homeDir) {
  return homeDir ?? (env.HOME || env.USERPROFILE || os.homedir());
}

export function resolveGeminiHome(opts = {}) {
  const env = opts.env ?? process.env;
  const home = resolveHomeDir(env, opts.homeDir);
  const override = String(env.GEMINI_HOME || "").trim();
  return override ? path.resolve(override) : path.join(home, ".gemini");
}

export function resolveOmpAgentDir(opts = {}) {
  const env = opts.env ?? process.env;
  const agentDirOverride = String(env.PI_CODING_AGENT_DIR || "").trim();
  if (agentDirOverride) return path.resolve(agentDirOverride);
  const cfgOverride = String(env.PI_CONFIG_DIR || "").trim();
  if (cfgOverride) return path.join(path.resolve(cfgOverride), "agent");
  return path.join(resolveHomeDir(env, opts.homeDir), ".omp", "agent");
}

function isInvalidHomePathToken(trimmed) {
  if (!trimmed || trimmed === "~") return true;
  return trimmed.includes("\0");
}

function resolveHomeFilePath(rawPath, homeDir) {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (isInvalidHomePathToken(trimmed)) return null;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return homeDir ? path.resolve(homeDir, trimmed.slice(2)) : null;
  }
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : null;
}

function parseSingleQuotedEnvValue(trimmed) {
  const end = trimmed.indexOf("'", 1);
  return (end >= 1 ? trimmed.slice(1, end) : trimmed.slice(1)).trim();
}

function parseDoubleQuotedEnvValue(trimmed) {
  let out = "";
  let i = 1;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === "\\" && i + 1 < trimmed.length) {
      out += trimmed[i + 1];
      i += 2;
      continue;
    }
    if (ch === '"') break;
    out += ch;
    i += 1;
  }
  return out.trim();
}

function parseEnvFileValue(rawVal) {
  const trimmed = rawVal.trim();
  if (!trimmed || trimmed.startsWith("#")) return "";
  if (trimmed.startsWith("'")) return parseSingleQuotedEnvValue(trimmed);
  if (trimmed.startsWith('"')) return parseDoubleQuotedEnvValue(trimmed);
  return trimmed.replace(/\s+#.*$/, "").trim();
}

function scanEnvLinesForVar(text, varName) {
  let found = "";
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m && m[1] === varName) found = parseEnvFileValue(m[2]);
  }
  return found;
}

function statReadableFile(resolved) {
  try {
    return { ok: true, st: fs.statSync(resolved) };
  } catch (err) {
    return { ok: false, status: err?.code === "ENOENT" ? "missing" : "unreadable" };
  }
}

function readValidEnvFileText(resolved) {
  const statRes = statReadableFile(resolved);
  if (!statRes.ok) return { ok: false, status: statRes.status, mode: null };
  const { st } = statRes;
  if (!st.isFile() || st.size > MAX_ENV_FILE_BYTES) {
    return { ok: false, status: "unreadable", mode: st.mode };
  }
  try {
    return { ok: true, text: stripBom(fs.readFileSync(resolved, "utf8")), mode: st.mode };
  } catch {
    return { ok: false, status: "unreadable", mode: st.mode };
  }
}

export function readEnvVarFromFile(rawPath, varName, homeDir) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    return { value: "", path: null, status: "unset", mode: null };
  }
  const resolved = resolveHomeFilePath(rawPath, homeDir);
  if (!resolved) return { value: "", path: null, status: "invalid_path", mode: null };
  const fileRes = readValidEnvFileText(resolved);
  if (!fileRes.ok) return { value: "", path: resolved, status: fileRes.status, mode: fileRes.mode };
  const found = scanEnvLinesForVar(fileRes.text, varName);
  return { value: found, path: resolved, status: found ? "loaded" : "not_found_in_file", mode: fileRes.mode };
}

function loadRawDecisionConfigFile(env, home) {
  const geminiPath = path.join(resolveGeminiHome({ env, homeDir: home }), "config", "decision.json");
  const geminiRaw = readJsonFileSafe(geminiPath);
  if (isPlainObject(geminiRaw)) return { sourcePath: geminiPath, raw: geminiRaw };
  const ompPath = path.join(resolveOmpAgentDir({ env, homeDir: home }), "decision.json");
  const ompRaw = readJsonFileSafe(ompPath);
  if (isPlainObject(ompRaw)) return { sourcePath: ompPath, raw: ompRaw };
  return { sourcePath: null, raw: null };
}

function resolveEnvApiKeyResult(apiKeyEnv, rawApiKeyEnvFile, envApiKey, home) {
  const resolvedPath = rawApiKeyEnvFile ? resolveHomeFilePath(rawApiKeyEnvFile, home) : null;
  const status = rawApiKeyEnvFile ? (resolvedPath ? "skipped" : "invalid_path") : "unset";
  return {
    apiKeyEnv,
    rawApiKeyEnvFile,
    apiKeyEnvFile: resolvedPath,
    apiKeyEnvFileStatus: status,
    apiKeySource: "env",
    apiKey: envApiKey,
  };
}

function resolveEmptyApiKeyResult(apiKeyEnv) {
  return {
    apiKeyEnv,
    rawApiKeyEnvFile: "",
    apiKeyEnvFile: null,
    apiKeyEnvFileStatus: "unset",
    apiKeySource: "none",
    apiKey: "",
  };
}

function resolveApiKeyEnvName(raw) {
  const name = typeof raw?.apiKeyEnv === "string" ? raw.apiKeyEnv.trim() : "";
  return VALID_DECISION_ENV_NAME_RE.test(name) ? name : "GEMINI_API_KEY";
}

function resolveDecisionApiKey(raw, env, home) {
  const apiKeyEnv = resolveApiKeyEnvName(raw);
  const rawApiKeyEnvFile = typeof raw?.apiKeyEnvFile === "string" ? raw.apiKeyEnvFile.trim() : "";
  const envApiKey = typeof env?.[apiKeyEnv] === "string" ? env[apiKeyEnv].trim() : "";
  if (envApiKey) return resolveEnvApiKeyResult(apiKeyEnv, rawApiKeyEnvFile, envApiKey, home);
  if (!rawApiKeyEnvFile) return resolveEmptyApiKeyResult(apiKeyEnv);
  const fileRes = readEnvVarFromFile(rawApiKeyEnvFile, apiKeyEnv, home);
  return {
    apiKeyEnv,
    rawApiKeyEnvFile,
    apiKeyEnvFile: fileRes.path,
    apiKeyEnvFileStatus: fileRes.status,
    apiKeySource: fileRes.value ? "env_file" : "none",
    apiKey: fileRes.value,
  };
}

function parseDecisionTimeoutMs(raw) {
  const n = Number(raw?.timeoutMs);
  if (!Number.isFinite(n)) return null;
  return n >= 300 && n <= 30_000 ? Math.floor(n) : null;
}

function resolveDecisionModel(raw, env) {
  const envModel = String(env?.AGY_DECISION_MODEL || env?.GEMINI_DECISION_MODEL || "").trim();
  if (envModel) return envModel;
  const cfgModel = typeof raw?.model === "string" ? raw.model.trim() : "";
  return cfgModel || "gemini-decision-2";
}

function hasLiteralApiKeyField(raw) {
  return Boolean(raw && ("apiKey" in raw || "api_key" in raw));
}

export function loadSharedDecisionConfig(opts = {}) {
  const env = opts.env ?? process.env;
  const home = resolveHomeDir(env, opts.homeDir);
  const { sourcePath, raw } = loadRawDecisionConfigFile(env, home);
  const keyInfo = resolveDecisionApiKey(raw, env, home);

  return {
    sourcePath,
    enabled: typeof raw?.enabled === "boolean" ? raw.enabled : undefined,
    model: resolveDecisionModel(raw, env),
    ...keyInfo,
    hasApiKey: keyInfo.apiKey.length > 0,
    timeoutMs: parseDecisionTimeoutMs(raw),
    literalApiKeyIgnored: hasLiteralApiKeyField(raw),
    mailWatcher: isPlainObject(raw?.mailWatcher) ? raw.mailWatcher : {},
  };
}

function isDirSafe(cand) {
  try {
    return fs.existsSync(cand) && fs.statSync(cand).isDirectory();
  } catch {
    return false;
  }
}

function probeSingleSurfaceDataDir(env, homeDir, pluginName) {
  const home = resolveHomeDir(env, homeDir);
  const geminiRoot = resolveGeminiHome({ env, homeDir: home });
  const existing = SURFACE_DIRS.map((s) => path.join(geminiRoot, s, "plugin_data", pluginName)).filter(isDirSafe);
  return existing.length === 1 ? existing[0] : "";
}

function hasAnyHomeHint(env, homeDir) {
  return Boolean(homeDir || env.GEMINI_HOME || env.HOME || env.USERPROFILE);
}

function resolveFallbackTmpDataDir(pluginName) {
  const uidSuffix = typeof process.getuid === "function" ? `-${process.getuid()}` : "";
  return path.join(os.tmpdir(), `agy-${pluginName}${uidSuffix}`);
}

function resolveDirectEnvDataDir(env) {
  return String(env.AGY_AGENT_MAIL_DATA_DIR || "").trim() || String(env.PLUGIN_DATA || "").trim();
}

function resolveBaseDataDir(env, opts, pluginName) {
  const direct = resolveDirectEnvDataDir(env);
  if (direct) return direct;
  const appDataDir = String(env.ANTIGRAVITY_APP_DATA_DIR || "").trim();
  if (appDataDir) return path.join(path.resolve(appDataDir), "plugin_data", pluginName);
  if (hasAnyHomeHint(env, opts.homeDir)) {
    const probed = probeSingleSurfaceDataDir(env, opts.homeDir, pluginName);
    if (probed) return probed;
  }
  return resolveFallbackTmpDataDir(pluginName);
}

export function resolveDataDirs(env = process.env, opts = {}) {
  const pluginName = readPluginManifest(opts.fromMetaUrl ?? import.meta.url).name;
  const base = resolveBaseDataDir(env, opts, pluginName);
  return {
    baseDir: base,
    stateDir: path.join(base, "state"),
    watcherDir: path.join(base, "watcher"),
    informerDir: path.join(base, "informer"),
  };
}

function hasUnsafePathChars(raw) {
  if (raw === "." || raw === "..") return true;
  return /[/\\]/.test(raw) || raw.includes("..");
}

export function sanitizeId(rawId) {
  const raw = String(rawId || "").trim();
  if (!raw || hasUnsafePathChars(raw)) return "";
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 128);
}

export function resolveSharedSessionId(payload) {
  for (const key of SESSION_ID_KEYS) {
    const val = payload?.[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

export function resolveTranscriptPath(payload) {
  const val = payload?.transcriptPath ?? payload?.transcript_path ?? "";
  return typeof val === "string" ? val.trim() : "";
}

function hasNonEmptyString(val) {
  return typeof val === "string" && val.trim().length > 0;
}

export function isSubagentPayload(payload) {
  if (payload?.isSubagent === true) return true;
  return hasNonEmptyString(payload?.parentConversationId) || hasNonEmptyString(payload?.parent_conversation_id);
}

function readNextLineSlice(fd, total) {
  const toRead = Math.min(FIRST_LINE_CHUNK_BYTES, MAX_FIRST_LINE_BYTES - total);
  const buf = Buffer.alloc(toRead);
  const bytesRead = fs.readSync(fd, buf, 0, toRead, total);
  return bytesRead > 0 ? buf.subarray(0, bytesRead) : null;
}

function decodeLineChunks(chunks, foundNewline, total) {
  if (chunks.length === 0) return "";
  if (!foundNewline && total >= MAX_FIRST_LINE_BYTES) return "";
  return stripBom(Buffer.concat(chunks).toString("utf8")).trim();
}

function readFirstLineBytes(fd) {
  const chunks = [];
  let total = 0;
  let foundNewline = false;
  while (total < MAX_FIRST_LINE_BYTES) {
    const slice = readNextLineSlice(fd, total);
    if (!slice) break;
    const nlIdx = slice.indexOf(0x0a);
    if (nlIdx !== -1) {
      chunks.push(slice.subarray(0, nlIdx));
      foundNewline = true;
      break;
    }
    chunks.push(slice);
    total += slice.length;
  }
  return decodeLineChunks(chunks, foundNewline, total);
}

function isSubagentHeaderEvent(ev) {
  if (ev?.type !== "SYSTEM_MESSAGE") return false;
  if (ev?.source !== "SYSTEM" && ev?.source !== "SYSTEM_SDK") return false;
  return String(ev.content ?? "").includes("not actually sent by the user");
}

export function isSubagentTranscript(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return false;
  try {
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const firstLine = readFirstLineBytes(fd);
      return firstLine ? isSubagentHeaderEvent(JSON.parse(firstLine)) : false;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function pauseAndDestroyStdin() {
  try {
    process.stdin.pause();
    process.stdin.destroy();
  } catch {
    // ignore
  }
}

function toUtf8Buffer(chunk) {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
}

function appendBoundedChunk(state, chunk, maxBytes, finish) {
  if (state.settled) return;
  const buf = toUtf8Buffer(chunk);
  if (state.total + buf.length >= maxBytes) {
    const remain = maxBytes - state.total;
    if (remain > 0) state.chunks.push(buf.subarray(0, remain));
    pauseAndDestroyStdin();
    finish();
    return;
  }
  state.chunks.push(buf);
  state.total += buf.length;
}

export function readBoundedStdinAsync(maxBytes = DEFAULT_MAX_STDIN_BYTES) {
  return new Promise((resolve) => {
    const state = { chunks: [], total: 0, settled: false };
    const finish = () => {
      if (state.settled) return;
      state.settled = true;
      resolve(state.chunks.length > 0 ? stripBom(Buffer.concat(state.chunks).toString("utf8")) : "");
    };
    try {
      process.stdin.on("data", (chunk) => appendBoundedChunk(state, chunk, maxBytes, finish));
      process.stdin.once("end", finish);
      process.stdin.once("error", finish);
      process.stdin.resume();
    } catch {
      finish();
    }
  });
}

function isParentAlive(startPpid) {
  if (process.ppid !== startPpid) return false;
  try {
    process.kill(startPpid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function startWatchdogHardTimer(deadlineMs, fallbackOutput) {
  const timer = setTimeout(
    () => {
      try {
        if (fallbackOutput) process.stdout.write(fallbackOutput);
      } catch {}
      process.exit(0);
    },
    Math.max(250, deadlineMs),
  );
  timer.unref?.();
  return timer;
}

function startParentDeathPoll(startPpid) {
  if (!Number.isInteger(startPpid) || startPpid <= 1) return null;
  const timer = setInterval(() => {
    if (!isParentAlive(startPpid)) process.exit(0);
  }, 2_000);
  timer.unref?.();
  return timer;
}

export function installHookWatchdog(deadlineMs = 1_500, fallbackOutput = "{}\n") {
  const hardTimer = startWatchdogHardTimer(deadlineMs, fallbackOutput);
  const pollTimer = startParentDeathPoll(process.ppid);
  return () => {
    clearTimeout(hardTimer);
    if (pollTimer) clearInterval(pollTimer);
  };
}

export function attachStdoutEpipeHandler() {
  process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE") process.exit(0);
    throw err;
  });
}

export function parseHttpUrl(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    const isHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
    return isHttp ? parsed.toString() : "";
  } catch {
    return "";
  }
}

export function parseOptionalBool(raw) {
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (TRUE_STRINGS.has(s)) return true;
  return FALSE_STRINGS.has(s) ? false : null;
}

export function clampInt(raw, fallback, min, max) {
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw ?? "").trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function resolveSessionStatePath(sessionId, env = process.env, opts = {}) {
  const safe = sanitizeId(sessionId) || "default";
  const { stateDir } = resolveDataDirs(env, opts);
  return path.join(stateDir, `session-${safe}.json`);
}
