/**
 * Declarative multi-workspace and security-bounded configuration loader for `agy-agent-mail`.
 */

import fs from "node:fs";
import path from "node:path";
import {
  clampInt,
  DEFAULT_HOOK_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  isPlainObject,
  isWslUncPath,
  normalizeWorkspacePath,
  parseHttpUrl,
  parseOptionalBool,
  readJsonFileSafe,
  resolveGeminiHome,
  resolveOmpAgentDir,
  stripBom,
} from "./mail-runtime.mjs";

const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/i;
const REPO_ALLOWED_TOKEN_ENV_RE = /^(?:AGY_AGENT_MAIL_|AGENT_MAIL_)[A-Z0-9_]*$/i;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
export const SAFE_HERDR_SESSION_RE = /^[a-zA-Z0-9._-]{1,64}$/;
export const SAFE_HC_TERMINAL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const SAFE_HC_LABEL_VALUE_RE = /^[a-zA-Z0-9._/-]{1,64}$/;
export const DEFAULT_HC_BIN = "herdr-core";
export const VALID_BOOT_TIERS = Object.freeze(["core", "on-demand", "manual"]);
export const VALID_BOOT_RESUME_MODES = Object.freeze(["auto", "fresh", "continue", "conversation"]);
export const VALID_HERDR_AGENT_KINDS = Object.freeze(["agy", "omp"]);
export const DEFAULT_BOOT_RESUME_MODE = "auto";
const VALID_BOOT_TIER_SET = new Set(VALID_BOOT_TIERS);
const VALID_BOOT_RESUME_MODE_SET = new Set(VALID_BOOT_RESUME_MODES);
const VALID_HERDR_AGENT_KIND_SET = new Set(VALID_HERDR_AGENT_KINDS);
const UNSAFE_CMD_CHARS_RE = /[\r\n\0]/;
export const DEFAULT_AUTONOMOUS_TAG = "[GO]";
export const DEFAULT_CONVERSATION_MODEL = "flash";
export const DEFAULT_CONVERSATION_TAGS = Object.freeze(["agent-mail", "hq-dispatch"]);
export const VALID_SURFACES = Object.freeze([
  "ide-conversation",
  "cli-server",
  "cli-herdr",
  "cli-hc",
  "cli-dispatch",
  "remote-mail",
]);
const VALID_SURFACE_SET = new Set(VALID_SURFACES);

export function normalizeSurface(raw) {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  return VALID_SURFACE_SET.has(s) ? s : "";
}

export function inferWorkspaceSurface(rawSurface, conversationProjectId) {
  const explicit = normalizeSurface(rawSurface);
  if (explicit) return { surface: explicit, surfaceExplicit: true };
  return {
    surface: conversationProjectId ? "ide-conversation" : "cli-dispatch",
    surfaceExplicit: false,
  };
}

function pushTrimmedString(out, value) {
  if (typeof value === "string" && value.trim()) out.push(value.trim());
}

function collectRawCandidateDirs(payload, opts) {
  const raw = [];
  pushTrimmedString(raw, opts.cwd);
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) pushTrimmedString(raw, p);
  }
  pushTrimmedString(raw, payload?.cwd);
  return raw;
}

export function collectWorkspaceCandidates(payload, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const out = [];
  const seen = new Set();
  for (const item of collectRawCandidateDirs(payload, opts)) {
    if (platform === "win32" && isWslUncPath(item)) continue;
    const key = normalizeWorkspacePath(item, platform);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function isLoopbackUrl(urlStr) {
  try {
    return LOOPBACK_HOSTS.has(new URL(urlStr).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function getUrlOrigin(urlStr) {
  try {
    return new URL(urlStr).origin;
  } catch {
    return "";
  }
}

function normalizeStringList(raw) {
  if (Array.isArray(raw)) return raw.map((x) => String(x ?? "").trim()).filter(Boolean);
  if (typeof raw === "string" && raw.trim()) {
    return raw
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  }
  return [];
}

function resolveNonWeakeningPolicy(policyCtx) {
  const { envVal, globalVal, repoVal, explicitConfig, hasValue } = policyCtx;
  if (hasValue(envVal)) return envVal;
  if (hasValue(globalVal) && !explicitConfig) return globalVal;
  return hasValue(repoVal) ? repoVal : globalVal;
}

function isSmallGitPointerFile(st) {
  return !st.isDirectory() && st.isFile() && st.size <= 4096;
}

function extractWorktreeRootFromGitdir(gitDir) {
  const idx = gitDir.replace(/\\/g, "/").toLowerCase().lastIndexOf("/.git/worktrees/");
  return idx > 0 ? gitDir.slice(0, idx) : "";
}

function extractWorktreeParentFromGitFile(cur, dotGit) {
  const st = fs.statSync(dotGit);
  if (!isSmallGitPointerFile(st)) return "";
  const content = stripBom(fs.readFileSync(dotGit, "utf8")).trim();
  const m = content.match(/^gitdir:\s*(.+)$/im);
  return m ? extractWorktreeRootFromGitdir(path.resolve(cur, m[1].trim())) : "";
}

export function resolveGitWorktreeParent(dir) {
  if (!dir || typeof dir !== "string") return "";
  let cur = path.resolve(dir);
  for (let depth = 0; depth < 16; depth += 1) {
    try {
      const dotGit = path.join(cur, ".git");
      if (fs.existsSync(dotGit)) return extractWorktreeParentFromGitFile(cur, dotGit);
    } catch {
      return "";
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return "";
}

function hasPathSeparator(key) {
  return key.includes("/") || key.includes("\\");
}

function addWorkspaceEntry(rawKey, entry, platform, out) {
  if (!isPlainObject(entry)) return;
  const trimmedKey = String(rawKey || "").trim();
  if (!trimmedKey) return;
  if (!hasPathSeparator(trimmedKey)) {
    const normBase = platform === "win32" ? trimmedKey.toLowerCase() : trimmedKey;
    out.baseEntries.push({ rawKey: trimmedKey, normBase, entry });
    return;
  }
  const normKey = normalizeWorkspacePath(trimmedKey, platform);
  if (normKey) out.pathEntries.push({ rawKey: trimmedKey, normKey, entry });
}

function partitionWorkspaceMap(workspacesMap, platform) {
  const out = { pathEntries: [], baseEntries: [] };
  for (const [rawKey, entry] of Object.entries(workspacesMap)) {
    addWorkspaceEntry(rawKey, entry, platform, out);
  }
  return out;
}

function buildExpandedProbes(candidates, platform) {
  const probes = [];
  const seen = new Set();
  const pushProbe = (raw) => {
    const norm = normalizeWorkspacePath(raw, platform);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    probes.push({ raw, norm });
  };
  for (const cand of candidates) {
    pushProbe(cand);
    const wtParent = resolveGitWorktreeParent(cand);
    if (wtParent) pushProbe(wtParent);
  }
  return probes;
}

function findExactPathMatch(probes, pathEntries) {
  for (const probe of probes) {
    const hit = pathEntries.find((pe) => probe.norm === pe.normKey);
    if (hit) return { key: hit.rawKey, entry: hit.entry, matchedPath: probe.raw };
  }
  return null;
}

function pickDeepestForProbe(probe, pathEntries, best) {
  let current = best;
  for (const pe of pathEntries) {
    const prefix = pe.normKey === "/" ? "/" : `${pe.normKey}/`;
    if (!probe.norm.startsWith(prefix)) continue;
    if (!current || pe.normKey.length > current.normKey.length) {
      current = { key: pe.rawKey, normKey: pe.normKey, entry: pe.entry, matchedPath: probe.raw };
    }
  }
  return current;
}

function findDeepestParentMatch(probes, pathEntries) {
  let best = null;
  for (const probe of probes) {
    best = pickDeepestForProbe(probe, pathEntries, best);
  }
  return best ? { key: best.key, entry: best.entry, matchedPath: best.matchedPath } : null;
}

function extractPathBasename(normPath, platform) {
  const parts = normPath.split("/").filter(Boolean);
  const base = parts.length > 0 ? parts[parts.length - 1] : "";
  return platform === "win32" ? base.toLowerCase() : base;
}

function findBasenameMatch(probes, baseEntries, platform) {
  for (const probe of probes) {
    const cmpBase = extractPathBasename(probe.norm, platform);
    if (!cmpBase) continue;
    const hit = baseEntries.find((be) => cmpBase === be.normBase);
    if (hit) return { key: hit.rawKey, entry: hit.entry, matchedPath: probe.raw };
  }
  return null;
}

export function matchGlobalWorkspaceEntry(workspacesMap, candidates, platform = process.platform) {
  if (!isPlainObject(workspacesMap)) return null;
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const { pathEntries, baseEntries } = partitionWorkspaceMap(workspacesMap, platform);
  const probes = buildExpandedProbes(candidates, platform);
  return (
    findExactPathMatch(probes, pathEntries) ||
    findDeepestParentMatch(probes, pathEntries) ||
    findBasenameMatch(probes, baseEntries, platform)
  );
}

function loadGlobalConfigFile(env, homeDir) {
  const geminiPath = path.join(resolveGeminiHome({ env, homeDir }), "config", "agent-mail.json");
  const geminiRaw = readJsonFileSafe(geminiPath);
  if (isPlainObject(geminiRaw)) return { globalConfigPath: geminiPath, globalObj: geminiRaw };

  const ompPath = path.join(resolveOmpAgentDir({ env, homeDir }), "agent-mail.json");
  const ompRaw = readJsonFileSafe(ompPath);
  if (isPlainObject(ompRaw)) return { globalConfigPath: ompPath, globalObj: ompRaw };

  return { globalConfigPath: geminiPath, globalObj: null };
}

function loadExplicitRepoConfig(configPath, cwd) {
  const repoConfigPath = path.resolve(configPath.trim());
  const parsed = readJsonFileSafe(repoConfigPath);
  const repoRaw = isPlainObject(parsed) ? parsed : null;
  const workspaceDir = cwd ? path.resolve(cwd) : path.dirname(repoConfigPath);
  return { explicitConfig: true, repoConfigPath, repoRaw, workspaceDir };
}

function findCandidateRepoConfig(candidates) {
  for (const dir of candidates) {
    const cand = path.join(dir, ".agents", "agent-mail.json");
    const parsed = readJsonFileSafe(cand);
    if (isPlainObject(parsed)) {
      return { explicitConfig: false, repoConfigPath: cand, repoRaw: parsed, workspaceDir: dir };
    }
  }
  return { explicitConfig: false, repoConfigPath: "", repoRaw: null, workspaceDir: candidates[0] || "" };
}

function loadRepoConfigFile(opts, candidates) {
  if (typeof opts.configPath === "string" && opts.configPath.trim()) {
    return loadExplicitRepoConfig(opts.configPath, opts.cwd);
  }
  return findCandidateRepoConfig(candidates);
}

function mergeConfigLayers(globalObj, globalWorkspaceRaw, repoRaw) {
  const merged = {};
  if (globalObj) {
    for (const [k, v] of Object.entries(globalObj)) {
      if (k !== "workspaces") merged[k] = v;
    }
  }
  if (globalWorkspaceRaw) Object.assign(merged, globalWorkspaceRaw);
  if (repoRaw) Object.assign(merged, repoRaw);
  return merged;
}

function isRepoOriginTrusted(ctx) {
  if (!ctx.serverUrlFromRepo) return true;
  if (ctx.trustRepoServer || isLoopbackUrl(ctx.serverUrl)) return true;
  return Boolean(ctx.globalServerUrl && getUrlOrigin(ctx.serverUrl) === getUrlOrigin(ctx.globalServerUrl));
}

function readTokenFromEnvName(env, varName, pattern) {
  if (!varName || !pattern.test(varName)) return "";
  return String(env[varName] ?? "").trim();
}

function resolveTokenFromFileConfigs(ctx) {
  const { env, repoRaw, globalWorkspaceRaw, globalObj, explicitConfig } = ctx;
  const repoPattern = explicitConfig ? ENV_NAME_RE : REPO_ALLOWED_TOKEN_ENV_RE;
  const fromRepo = readTokenFromEnvName(env, String(repoRaw?.tokenEnv ?? "").trim(), repoPattern);
  if (fromRepo) return fromRepo;
  const globalVar = String(globalWorkspaceRaw?.tokenEnv ?? globalObj?.tokenEnv ?? "").trim();
  return readTokenFromEnvName(env, globalVar, ENV_NAME_RE);
}

function resolveBearerAuthToken(ctx) {
  if (!isRepoOriginTrusted(ctx)) return "";
  const direct = String(ctx.env.AGY_AGENT_MAIL_TOKEN ?? "").trim();
  if (direct) return direct;
  const fromEnvName = readTokenFromEnvName(ctx.env, String(ctx.env.AGY_AGENT_MAIL_TOKEN_ENV ?? "").trim(), ENV_NAME_RE);
  return fromEnvName || resolveTokenFromFileConfigs(ctx);
}

function resolveEnabledFlag(env, merged) {
  const envEnabled = parseOptionalBool(env.AGY_AGENT_MAIL_ENABLED);
  if (envEnabled !== null) return envEnabled;
  const fileEnabled = parseOptionalBool(merged.enabled);
  return fileEnabled !== null ? fileEnabled : true;
}

function pickGlobalLayerField(globalWorkspaceRaw, globalObj, field) {
  return globalWorkspaceRaw?.[field] ?? globalObj?.[field];
}

function hasNonEmptyValue(v) {
  return v.length > 0;
}

function readTrimmedObjField(obj, field) {
  return typeof obj?.[field] === "string" ? obj[field].trim() : "";
}

function resolveTrustedConversationField(ctx, envKey, field) {
  const fromEnv = readTrimmedObjField(ctx.env, envKey);
  if (fromEnv) return fromEnv;
  if (ctx.explicitConfig) {
    const fromExplicit = readTrimmedObjField(ctx.repoRaw, field);
    if (fromExplicit) return fromExplicit;
  }
  return readTrimmedObjField(ctx.globalWorkspaceRaw, field) || readTrimmedObjField(ctx.globalObj, field);
}

function resolveTrustedConversationRaw(ctx, envKey, field) {
  if (ctx.env[envKey] !== undefined && String(ctx.env[envKey]).trim()) return ctx.env[envKey];
  if (ctx.explicitConfig && ctx.repoRaw?.[field] !== undefined) return ctx.repoRaw[field];
  return pickGlobalLayerField(ctx.globalWorkspaceRaw, ctx.globalObj, field);
}

function normalizeConversationModel(raw) {
  const candidate = String(raw ?? "").trim();
  return candidate && SAFE_MODEL_ID_RE.test(candidate) ? candidate : DEFAULT_CONVERSATION_MODEL;
}

function normalizeConversationTags(raw) {
  const list = normalizeStringList(raw);
  if (list.length === 0) return [...DEFAULT_CONVERSATION_TAGS];
  const out = [];
  const seen = new Set();
  for (const tag of list) {
    const clean = tag.slice(0, 64);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 16) break;
  }
  return out.length > 0 ? out : [...DEFAULT_CONVERSATION_TAGS];
}

function normalizeOptionalCliModel(raw) {
  const candidate = String(raw ?? "").trim();
  return candidate && SAFE_MODEL_ID_RE.test(candidate) ? candidate : "";
}

function normalizeOptionalHerdrSession(raw) {
  const candidate = String(raw ?? "").trim();
  return candidate && SAFE_HERDR_SESSION_RE.test(candidate) ? candidate : "";
}

export function normalizeBootTier(raw) {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  return VALID_BOOT_TIER_SET.has(s) ? s : "";
}

export function normalizeBootResumeMode(raw) {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  return VALID_BOOT_RESUME_MODE_SET.has(s) ? s : DEFAULT_BOOT_RESUME_MODE;
}

export function normalizeHerdrAgentKind(raw) {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  return VALID_HERDR_AGENT_KIND_SET.has(s) ? s : "";
}

export function normalizeHcTerminalName(raw) {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  return SAFE_HC_TERMINAL_NAME_RE.test(s) ? s : "";
}

export function normalizeHcLabelValue(raw) {
  const s = String(raw ?? "").trim();
  return SAFE_HC_LABEL_VALUE_RE.test(s) ? s : "";
}

export function normalizeOptionalCommandPath(raw) {
  const candidate = String(raw ?? "").trim();
  if (!candidate || candidate.length > 512) return "";
  return UNSAFE_CMD_CHARS_RE.test(candidate) ? "" : candidate;
}

function resolveHcConfigFields(ctx) {
  const rawHcBin = resolveTrustedConversationField(ctx, "AGY_AGENT_MAIL_HC_BIN", "hcBin");
  const rawHcName = resolveTrustedConversationField(ctx, "AGY_AGENT_MAIL_HC_TERMINAL_NAME", "hcTerminalName");
  const rawHcKeep = resolveTrustedConversationRaw(ctx, "AGY_AGENT_MAIL_HC_KEEP", "hcKeep");
  const rawHcSpace = resolveTrustedConversationField(ctx, "AGY_AGENT_MAIL_HC_SPACE", "hcSpace");
  const rawHcTab = resolveTrustedConversationField(ctx, "AGY_AGENT_MAIL_HC_TAB", "hcTab");
  const rawFactoryId = resolveTrustedConversationField(ctx, "AGY_AGENT_MAIL_FACTORY_ID", "factoryId");
  return {
    hcBin: normalizeOptionalCommandPath(rawHcBin) || DEFAULT_HC_BIN,
    hcTerminalName: normalizeHcTerminalName(rawHcName),
    hcKeep: parseOptionalBool(rawHcKeep) === true,
    hcSpace: normalizeHcLabelValue(rawHcSpace),
    hcTab: normalizeHcLabelValue(rawHcTab),
    factoryId: normalizeHcLabelValue(rawFactoryId),
  };
}

function resolveHerdrBootFields(ctx) {
  const rawAutostartCmd = resolveTrustedConversationField(
    ctx,
    "AGY_AGENT_MAIL_HERDR_AUTOSTART_CMD",
    "herdrAutostartCmd",
  );
  const rawBootTier = resolveTrustedConversationField(ctx, "AGY_AGENT_MAIL_BOOT_TIER", "bootTier");
  const rawBootResumeMode = resolveTrustedConversationField(ctx, "AGY_AGENT_MAIL_BOOT_RESUME_MODE", "bootResumeMode");
  const rawAgentKind = resolveTrustedConversationField(ctx, "AGY_AGENT_MAIL_HERDR_AGENT_KIND", "herdrAgentKind");
  return {
    herdrAutostartCmd: normalizeOptionalCommandPath(rawAutostartCmd),
    bootTier: normalizeBootTier(rawBootTier),
    bootResumeMode: normalizeBootResumeMode(rawBootResumeMode),
    herdrAgentKind: normalizeHerdrAgentKind(rawAgentKind),
    ...resolveHcConfigFields(ctx),
  };
}

function resolveConversationFields(ctx) {
  const conversationProjectId = resolveTrustedConversationField(
    ctx,
    "AGY_AGENT_MAIL_CONVERSATION_PROJECT_ID",
    "conversationProjectId",
  );
  const rawEnvId = resolveTrustedConversationField(
    ctx,
    "AGY_AGENT_MAIL_CONVERSATION_ENVIRONMENT_ID",
    "conversationEnvironmentId",
  );
  const conversationAnchorId = resolveTrustedConversationField(
    ctx,
    "AGY_AGENT_MAIL_CONVERSATION_ANCHOR_ID",
    "conversationAnchorId",
  );
  const rawModel = resolveTrustedConversationRaw(ctx, "AGY_AGENT_MAIL_CONVERSATION_MODEL", "conversationModel");
  const rawTags = resolveTrustedConversationRaw(ctx, "AGY_AGENT_MAIL_CONVERSATION_TAGS", "conversationTags");
  const rawSurface = resolveTrustedConversationField(ctx, "AGY_AGENT_MAIL_SURFACE", "surface");
  const rawCliModel = resolveTrustedConversationField(ctx, "AGY_AGENT_MAIL_CLI_MODEL", "cliModel");
  const rawHerdrSession = resolveTrustedConversationField(ctx, "AGY_AGENT_MAIL_HERDR_SESSION", "herdrSession");
  const { surface, surfaceExplicit } = inferWorkspaceSurface(rawSurface, conversationProjectId);
  return {
    surface,
    surfaceExplicit,
    cliModel: normalizeOptionalCliModel(rawCliModel),
    herdrSession: normalizeOptionalHerdrSession(rawHerdrSession),
    conversationProjectId,
    conversationEnvironmentId: conversationProjectId ? rawEnvId : "",
    conversationAnchorId,
    conversationModel: normalizeConversationModel(rawModel),
    conversationTags: normalizeConversationTags(rawTags),
    ...resolveHerdrBootFields(ctx),
  };
}

function resolveAutonomousPolicy(ctx) {
  const rawFrom = resolveTrustedConversationRaw(ctx, "AGY_AGENT_MAIL_AUTONOMOUS_FROM", "autonomousExecuteFrom");
  const rawTag = resolveTrustedConversationField(ctx, "AGY_AGENT_MAIL_AUTONOMOUS_TAG", "autonomousExecuteTag");
  return {
    autonomousExecuteFrom: normalizeStringList(rawFrom),
    autonomousExecuteTag: rawTag || DEFAULT_AUTONOMOUS_TAG,
  };
}

function resolveDispatchSecurity(ctx) {
  const { env, globalWorkspaceRaw, globalObj, repoRaw, explicitConfig } = ctx;
  const dispatchAllowedFrom = resolveNonWeakeningPolicy({
    envVal: normalizeStringList(env.AGY_AGENT_MAIL_DISPATCH_ALLOWED_FROM),
    globalVal: normalizeStringList(pickGlobalLayerField(globalWorkspaceRaw, globalObj, "dispatchAllowedFrom")),
    repoVal: normalizeStringList(repoRaw?.dispatchAllowedFrom),
    explicitConfig,
    hasValue: hasNonEmptyValue,
  });
  const dispatchRequireTag = resolveNonWeakeningPolicy({
    envVal: String(env.AGY_AGENT_MAIL_DISPATCH_REQUIRE_TAG ?? "").trim(),
    globalVal: String(pickGlobalLayerField(globalWorkspaceRaw, globalObj, "dispatchRequireTag") ?? "").trim(),
    repoVal: String(repoRaw?.dispatchRequireTag ?? "").trim(),
    explicitConfig,
    hasValue: hasNonEmptyValue,
  });
  return { dispatchAllowedFrom, dispatchRequireTag, ...resolveAutonomousPolicy(ctx) };
}

function resolveServerUrls(env, repoRaw, globalWorkspaceRaw, globalObj) {
  const envServerUrl = parseHttpUrl(String(env.AGY_AGENT_MAIL_SERVER_URL ?? ""));
  const repoServerUrl = parseHttpUrl(String(repoRaw?.serverUrl ?? ""));
  const globalServerUrl = parseHttpUrl(String(pickGlobalLayerField(globalWorkspaceRaw, globalObj, "serverUrl") ?? ""));
  return {
    envServerUrl,
    repoServerUrl,
    globalServerUrl,
    serverUrl: envServerUrl || repoServerUrl || globalServerUrl,
  };
}

function pickTrimmedField(primary, fallback) {
  return String(primary ?? fallback ?? "").trim();
}

function resolveCoreFields(env, merged, defaultTimeoutMs) {
  return {
    hubProject: pickTrimmedField(env.AGY_AGENT_MAIL_HUB_PROJECT, merged.hubProject),
    agent: pickTrimmedField(env.AGY_AGENT_MAIL_AGENT, merged.agent),
    role: pickTrimmedField(env.AGY_AGENT_MAIL_ROLE, merged.role),
    webUrl: parseHttpUrl(pickTrimmedField(env.AGY_AGENT_MAIL_WEB_URL, merged.webUrl)),
    timeoutMs: clampInt(env.AGY_AGENT_MAIL_TIMEOUT_MS ?? merged.timeoutMs, defaultTimeoutMs, 200, 10_000),
    pollIntervalMs: clampInt(
      env.AGY_AGENT_MAIL_POLL_INTERVAL_MS ?? merged.pollIntervalMs,
      DEFAULT_POLL_INTERVAL_MS,
      5_000,
      3_600_000,
    ),
  };
}

function resolveConfigSourcePath(repoConfigPath, globalObj, globalConfigPath) {
  if (repoConfigPath) return repoConfigPath;
  return globalObj ? globalConfigPath : "";
}

function resolveLoadOptions(opts) {
  return {
    env: opts.env ?? process.env,
    platform: opts.platform ?? process.platform,
    defaultTimeoutMs: opts.defaultTimeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
  };
}

function isServerUrlFromRepo(urls, explicitConfig) {
  return Boolean(!urls.envServerUrl && !explicitConfig && urls.repoServerUrl);
}

function isMailConfigComplete(enabled, serverUrl, core) {
  return Boolean(enabled && serverUrl && core.hubProject && core.agent);
}

function prependWorkspaceDir(workspaceDir, candidates) {
  return workspaceDir ? [workspaceDir, ...candidates] : candidates;
}

export function loadAgentMailConfig(opts = {}) {
  const { env, platform, defaultTimeoutMs } = resolveLoadOptions(opts);
  const { globalConfigPath, globalObj } = loadGlobalConfigFile(env, opts.homeDir);
  const candidates = collectWorkspaceCandidates(opts.payload, { cwd: opts.cwd, platform });
  const repoInfo = loadRepoConfigFile(opts, candidates);

  const wsMatch = matchGlobalWorkspaceEntry(
    globalObj?.workspaces,
    prependWorkspaceDir(repoInfo.workspaceDir, candidates),
    platform,
  );
  const globalWorkspaceRaw = wsMatch?.entry ?? null;
  const merged = mergeConfigLayers(globalObj, globalWorkspaceRaw, repoInfo.repoRaw);

  const enabled = resolveEnabledFlag(env, merged);
  const urls = resolveServerUrls(env, repoInfo.repoRaw, globalWorkspaceRaw, globalObj);
  const core = resolveCoreFields(env, merged, defaultTimeoutMs);
  const security = resolveDispatchSecurity({
    env,
    globalWorkspaceRaw,
    globalObj,
    repoRaw: repoInfo.repoRaw,
    explicitConfig: repoInfo.explicitConfig,
  });
  const conversation = resolveConversationFields({
    env,
    globalWorkspaceRaw,
    globalObj,
    repoRaw: repoInfo.repoRaw,
    merged,
    explicitConfig: repoInfo.explicitConfig,
  });
  const authToken = resolveBearerAuthToken({
    env,
    repoRaw: repoInfo.repoRaw,
    globalWorkspaceRaw,
    globalObj,
    explicitConfig: repoInfo.explicitConfig,
    serverUrl: urls.serverUrl,
    globalServerUrl: urls.globalServerUrl,
    serverUrlFromRepo: isServerUrlFromRepo(urls, repoInfo.explicitConfig),
    trustRepoServer: parseOptionalBool(env.AGY_AGENT_MAIL_TRUST_REPO_SERVER_URL) === true,
  });

  return {
    configured: isMailConfigComplete(enabled, urls.serverUrl, core),
    enabled,
    hasFileConfig: Boolean(repoInfo.repoRaw || globalObj),
    sourcePath: resolveConfigSourcePath(repoInfo.repoConfigPath, globalObj, globalConfigPath),
    matchedWorkspaceKey: wsMatch?.key || "",
    workspaceDir: repoInfo.workspaceDir,
    serverUrl: urls.serverUrl,
    ...core,
    authToken,
    ...security,
    ...conversation,
  };
}

function loadGlobalMapSource(opts, env) {
  if (typeof opts.configPath === "string" && opts.configPath.trim()) {
    const resolved = path.resolve(opts.configPath.trim());
    const parsed = readJsonFileSafe(resolved);
    return { sourcePath: resolved, rootObj: isPlainObject(parsed) ? parsed : null };
  }
  const { globalConfigPath, globalObj } = loadGlobalConfigFile(env, opts.homeDir);
  return { sourcePath: globalObj ? globalConfigPath : "", rootObj: globalObj };
}

function buildWorkspaceEntryConfig(workspaceKey, entry, rootObj, opts, env) {
  const merged = mergeConfigLayers(rootObj, entry, null);
  const enabled = resolveEnabledFlag(env, merged);
  const urls = resolveServerUrls(env, null, entry, rootObj);
  const core = resolveCoreFields(env, merged, opts.defaultTimeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS);
  const security = resolveDispatchSecurity({
    env,
    globalWorkspaceRaw: entry,
    globalObj: rootObj,
    repoRaw: null,
    explicitConfig: false,
  });
  const conversation = resolveConversationFields({
    env,
    globalWorkspaceRaw: entry,
    globalObj: rootObj,
    repoRaw: null,
    merged,
    explicitConfig: false,
  });
  const authToken = resolveBearerAuthToken({
    env,
    repoRaw: null,
    globalWorkspaceRaw: entry,
    globalObj: rootObj,
    explicitConfig: false,
    serverUrl: urls.serverUrl,
    globalServerUrl: urls.globalServerUrl,
    serverUrlFromRepo: false,
    trustRepoServer: false,
  });
  return {
    configured: isMailConfigComplete(enabled, urls.serverUrl, core),
    enabled,
    hasFileConfig: true,
    sourcePath: opts.sourcePath || "",
    matchedWorkspaceKey: workspaceKey,
    workspaceDir: workspaceKey,
    serverUrl: urls.serverUrl,
    ...core,
    authToken,
    ...security,
    ...conversation,
  };
}

export function listConfiguredWorkspaces(opts = {}) {
  const { env } = resolveLoadOptions(opts);
  const { sourcePath, rootObj } = loadGlobalMapSource(opts, env);
  if (!rootObj || !isPlainObject(rootObj.workspaces)) {
    return { sourcePath, hasGlobalConfig: Boolean(rootObj), workspaces: [] };
  }
  const workspaces = [];
  for (const [workspaceKey, entry] of Object.entries(rootObj.workspaces)) {
    if (!isPlainObject(entry)) continue;
    workspaces.push({
      workspaceKey,
      config: buildWorkspaceEntryConfig(workspaceKey, entry, rootObj, { ...opts, sourcePath }, env),
    });
  }
  return { sourcePath, hasGlobalConfig: true, workspaces };
}
