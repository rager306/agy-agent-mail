#!/usr/bin/env node
/**
 * Coordinator CLI for Antigravity `ConversationService` + `Agent Mail` visibility
 * and observable manual dispatch (`status` and `dispatch`).
 *
 * Uses `mark_read: false` on all inbox peeks and enforces loopback-only LS access,
 * anti-race `RUN_STATE_IDLE` checks, and `dispatchAllowedFrom` / `dispatchRequireTag` gates.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_RSS_WARN_MIB,
  formatCliServerRunState,
  formatRssCell,
  isOmpHerdrAgent,
  matchHerdrWorkspacePane,
  probeAgyConversations,
  probeCliServer,
  probeHerdrPaneProcessInfo,
  probeHerdrSnapshot,
  probeOmpPaneScreenBusy,
} from "./cli-surface.mjs";
import { getConversation, isConversationBusy, listConversations, resolveConversationEnv } from "./conv-client.mjs";
import { executeSurfaceDispatch, failDispatch } from "./conv-dispatch.mjs";
import { DEFAULT_RECYCLE_MIN_RSS_MIB, executeHerdrRecycle, VALID_RESUME_MODES } from "./conv-recycle.mjs";
import {
  findRecycleLockedHcTerminal,
  getHcTargetRef,
  matchHcWorkspaceTerminal,
  probeHcProcessMetrics,
  probeHcSnapshot,
  probeHcTerminalDetail,
  readHcRecycleLock,
  resolveHcTerminalStatus,
} from "./hc-surface.mjs";
import {
  attachStdoutEpipeHandler,
  classifyInbox,
  createMcpSessionCache,
  createRetryBudget,
  DEFAULT_HC_BIN,
  DEFAULT_WATCHER_TIMEOUT_MS,
  fetchInbox,
  listConfiguredWorkspaces,
  loadAgentMailConfig,
  normalizeHcTerminalName,
  normalizeSurface,
  normalizeWorkspacePath,
  runBoundedPool,
  sanitizeSingleLine,
  VALID_SURFACES,
} from "./mail-lib.mjs";
import { PRINT_TIMEOUT_RE, SAFE_CONV_MODEL_RE, VALID_AGY_MODES, VALID_HARNESSES } from "./watcher-args.mjs";
import { DEFAULT_CLI_PROJECT_ID } from "./watcher-conversation.mjs";

const TABLE_COLUMNS = [
  { key: "workspace", label: "workspace", max: 28 },
  { key: "agent", label: "agent", max: 18 },
  { key: "surface", label: "surface", max: 16 },
  { key: "projectId", label: "projectId", max: 20 },
  { key: "active_conv", label: "active_conv", max: 14 },
  { key: "runState", label: "runState", max: 18 },
  { key: "updated", label: "updated", max: 19 },
  { key: "mail_unread", label: "mail_unread", max: 11 },
  { key: "mail_unacked", label: "mail_unacked", max: 12 },
];

const DEFAULT_MAX_INBOX_CONCURRENCY = 4;

function createDefaultStatusOpts() {
  return {
    command: "status",
    configPath: "",
    allWorkspaces: false,
    workspace: "",
    surface: "",
    invalidSurface: "",
    messageId: "",
    model: "",
    cliModel: "",
    projectId: "",
    anchorId: "",
    agyBin: "agy",
    agyMode: "",
    printTimeout: "",
    harness: "agy",
    ompBin: "omp",
    herdrBin: "herdr",
    herdrSession: "",
    herdrPane: "",
    herdrSubmit: false,
    hcBin: "",
    hcTerminalName: "",
    cliFallbackDispatch: false,
    allowFrom: [],
    requireTag: "",
    allowDefaultProject: false,
    timeoutMs: DEFAULT_WATCHER_TIMEOUT_MS,
    maxConcurrency: DEFAULT_MAX_INBOX_CONCURRENCY,
    rssWarnMiB: null,
    minRssMiB: null,
    resumeMode: "continue",
    apply: false,
    forceIdle: false,
    json: false,
    dryRun: false,
    help: false,
  };
}

function expandEqualsTokens(argv) {
  const out = [];
  for (const raw of argv) {
    const idx = typeof raw === "string" && raw.startsWith("--") ? raw.indexOf("=") : -1;
    if (idx > 2) out.push(raw.slice(0, idx), raw.slice(idx + 1));
    else out.push(raw);
  }
  return out;
}

function splitCsv(raw) {
  return String(raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseTimeoutMs(raw, fallback) {
  const n = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return n >= 200 && n <= 120_000 ? n : fallback;
}

function parseRssMiB(raw, fallback) {
  const n = Number.parseInt(String(raw ?? "").trim(), 10);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(65_536, n);
}

function parseMaxConcurrency(raw, fallback) {
  const n = Number.parseInt(String(raw ?? "").trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return n >= 1 && n <= 16 ? n : fallback;
}

const BOOL_SETTERS = {
  "-h": (o) => {
    o.help = true;
  },
  "--help": (o) => {
    o.help = true;
  },
  "--all-workspaces": (o) => {
    o.allWorkspaces = true;
  },
  "--json": (o) => {
    o.json = true;
  },
  "--dry-run": (o) => {
    o.dryRun = true;
  },
  "--allow-default-project": (o) => {
    o.allowDefaultProject = true;
  },
  "--cli-fallback-dispatch": (o) => {
    o.cliFallbackDispatch = true;
  },
  "--herdr-submit": (o) => {
    o.herdrSubmit = true;
  },
  "--herdr-stage": (o) => {
    o.herdrSubmit = false;
  },
  "--apply": (o) => {
    o.apply = true;
  },
  "--force-idle": (o) => {
    o.forceIdle = true;
  },
};

const VALUE_SETTERS = {
  "--config": (o, v) => {
    o.configPath = String(v).trim();
  },
  "--workspace": (o, v) => {
    o.workspace = String(v).trim();
  },
  "--surface": (o, v) => {
    const raw = String(v).trim();
    const s = normalizeSurface(raw);
    if (s) {
      o.surface = s;
      o.invalidSurface = "";
    } else {
      o.invalidSurface = raw;
    }
  },
  "--message-id": (o, v) => {
    o.messageId = String(v).trim();
  },
  "--model": (o, v) => {
    const val = String(v).trim();
    if (SAFE_CONV_MODEL_RE.test(val)) o.model = val;
  },
  "--cli-model": (o, v) => {
    const val = String(v).trim();
    if (SAFE_CONV_MODEL_RE.test(val)) o.cliModel = val;
  },
  "--project-id": (o, v) => {
    o.projectId = String(v).trim();
  },
  "--anchor-id": (o, v) => {
    o.anchorId = String(v).trim();
  },
  "--agy-bin": (o, v) => {
    o.agyBin = String(v).trim();
  },
  "--agy-mode": (o, v) => {
    const m = String(v).trim().toLowerCase();
    if (VALID_AGY_MODES.has(m)) o.agyMode = m;
  },
  "--print-timeout": (o, v) => {
    const val = String(v).trim();
    if (PRINT_TIMEOUT_RE.test(val)) o.printTimeout = val;
  },
  "--harness": (o, v) => {
    const h = String(v).trim().toLowerCase();
    if (VALID_HARNESSES.has(h)) o.harness = h;
  },
  "--omp-bin": (o, v) => {
    o.ompBin = String(v).trim();
  },
  "--herdr-bin": (o, v) => {
    o.herdrBin = String(v).trim();
  },
  "--herdr-session": (o, v) => {
    const val = String(v).trim();
    if (SAFE_CONV_MODEL_RE.test(val)) o.herdrSession = val;
  },
  "--herdr-pane": (o, v) => {
    o.herdrPane = String(v).trim();
  },
  "--hc-bin": (o, v) => {
    const val = String(v).trim();
    if (val && val.length <= 512) o.hcBin = val;
  },
  "--hc-terminal": (o, v) => {
    const name = normalizeHcTerminalName(v);
    if (name) o.hcTerminalName = name;
  },
  "--allow-from": (o, v) => {
    o.allowFrom.push(...splitCsv(v));
  },
  "--require-tag": (o, v) => {
    o.requireTag = String(v).trim();
  },
  "--timeout-ms": (o, v) => {
    o.timeoutMs = parseTimeoutMs(v, o.timeoutMs);
  },
  "--max-concurrency": (o, v) => {
    o.maxConcurrency = parseMaxConcurrency(v, o.maxConcurrency);
  },
  "--rss-warn-mib": (o, v) => {
    o.rssWarnMiB = parseRssMiB(v, DEFAULT_RSS_WARN_MIB);
  },
  "--min-rss-mib": (o, v) => {
    o.minRssMiB = parseRssMiB(v, DEFAULT_RECYCLE_MIN_RSS_MIB);
  },
  "--resume-mode": (o, v) => {
    const m = String(v).trim().toLowerCase();
    if (VALID_RESUME_MODES.has(m)) o.resumeMode = m;
  },
};

export function parseConvStatusArgs(argv = process.argv.slice(2)) {
  const opts = createDefaultStatusOpts();
  const tokens = expandEqualsTokens(argv);
  const hasSubcmd = tokens[0] === "dispatch" || tokens[0] === "status" || tokens[0] === "recycle";
  if (hasSubcmd) opts.command = tokens[0];
  for (let i = hasSubcmd ? 1 : 0; i < tokens.length; i += 1) {
    const arg = tokens[i];
    if (BOOL_SETTERS[arg]) {
      BOOL_SETTERS[arg](opts);
    } else if (VALUE_SETTERS[arg] && tokens[i + 1] !== undefined) {
      VALUE_SETTERS[arg](opts, tokens[i + 1]);
      i += 1;
    }
  }
  return opts;
}

function getNormalizedBasename(normPath) {
  const parts = normPath.split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1].toLowerCase() : "";
}

function matchesAgentName(entry, lowerSelector) {
  return String(entry.config.agent || "").toLowerCase() === lowerSelector;
}

function matchesWorkspacePath(entry, selector, platform) {
  const normSel = normalizeWorkspacePath(selector, platform);
  const normKey = normalizeWorkspacePath(entry.workspaceKey, platform);
  if (normSel && normSel === normKey) return true;
  return getNormalizedBasename(normKey) === selector.toLowerCase();
}

function matchesWorkspaceSelector(entry, selector, platform) {
  const raw = String(selector || "").trim();
  if (!raw) return true;
  if (matchesAgentName(entry, raw.toLowerCase())) return true;
  return matchesWorkspacePath(entry, raw, platform);
}

function loadSingleWorkspaceEntry(cwd, opts, env, deps) {
  const single = loadAgentMailConfig({
    cwd,
    configPath: opts.configPath || undefined,
    env,
    homeDir: deps.homeDir,
    defaultTimeoutMs: opts.timeoutMs,
    platform: deps.platform,
  });
  const key = single.matchedWorkspaceKey || single.workspaceDir || cwd;
  return {
    sourcePath: single.sourcePath,
    workspaces: single.configured ? [{ workspaceKey: key, config: single }] : [],
  };
}

function filterListedWorkspaces(listed, opts, platform) {
  if (listed.workspaces.length === 0) return null;
  if (opts.allWorkspaces && !opts.workspace) return { sourcePath: listed.sourcePath, workspaces: listed.workspaces };
  if (!opts.workspace) return null;
  const filtered = listed.workspaces.filter((w) => matchesWorkspaceSelector(w, opts.workspace, platform));
  return filtered.length > 0 ? { sourcePath: listed.sourcePath, workspaces: filtered } : null;
}

function buildInvalidSurfaceResult(invalidSurface) {
  return {
    ok: false,
    exitCode: 2,
    output: {
      event: "agent_mail_conv_invalid_args",
      reason: "unsupported_surface",
      surface: invalidSurface,
      supported: [...VALID_SURFACES],
    },
  };
}

function isExistingWorkspaceDir(selector) {
  try {
    return fs.statSync(path.resolve(selector)).isDirectory();
  } catch {
    return false;
  }
}

function shouldRejectUnknownWorkspace(requireExisting, workspace, listedCount) {
  if (!requireExisting || !workspace) return false;
  if (listedCount === 0) return false;
  return !isExistingWorkspaceDir(workspace);
}

function resolveTargetWorkspaces(opts, env, deps, requireExistingOnUnmatched = false) {
  const platform = deps.platform ?? process.platform;
  const listed = listConfiguredWorkspaces({
    configPath: opts.configPath || undefined,
    env,
    homeDir: deps.homeDir,
    defaultTimeoutMs: opts.timeoutMs,
    platform,
  });
  const matched = filterListedWorkspaces(listed, opts, platform);
  if (matched) return matched;
  if (shouldRejectUnknownWorkspace(requireExistingOnUnmatched, opts.workspace, listed.workspaces.length)) {
    return { sourcePath: listed.sourcePath, workspaces: [] };
  }
  return loadSingleWorkspaceEntry(opts.workspace || deps.cwd || process.cwd(), opts, env, deps);
}

function buildInboxKey(config) {
  return `${config.serverUrl}|${config.hubProject}|${config.agent}`;
}

async function fetchOneInboxSummary(cfg, fetchOpts) {
  const res = await fetchInbox(cfg, {
    limit: 25,
    includeBodies: false,
    timeoutMs: fetchOpts.timeoutMs,
    fetchImpl: fetchOpts.fetchImpl,
    sessionCache: fetchOpts.sessionCache,
    retryBudget: fetchOpts.retryBudget,
    maxRetries: fetchOpts.maxRetries,
    retryBaseMs: fetchOpts.retryBaseMs,
    sleepImpl: fetchOpts.sleepImpl,
    rng: fetchOpts.rng,
  });
  if (!res.ok) return { ok: false, error: res.error };
  const classified = classifyInbox(res.messages);
  return { ok: true, unread: classified.unread.length, unacked: classified.unacked.length };
}

async function fetchDeduplicatedInboxes(workspaces, fetchOpts) {
  const unique = new Map();
  for (const ws of workspaces) {
    if (ws.config.configured) unique.set(buildInboxKey(ws.config), ws.config);
  }
  const results = new Map();
  const sharedOpts = {
    ...fetchOpts,
    sessionCache: fetchOpts.sessionCache ?? createMcpSessionCache(),
    retryBudget: fetchOpts.retryBudget ?? createRetryBudget(),
  };
  await runBoundedPool(
    [...unique.entries()],
    fetchOpts.maxConcurrency ?? DEFAULT_MAX_INBOX_CONCURRENCY,
    async ([key, cfg]) => {
      results.set(key, await fetchOneInboxSummary(cfg, sharedOpts));
    },
  );
  return results;
}

function collectDistinctConversationTargets(workspaces) {
  const projects = new Set();
  const anchors = new Set();
  let needsUnfiltered = false;
  for (const ws of workspaces) {
    if (ws.config.conversationProjectId) projects.add(ws.config.conversationProjectId);
    else needsUnfiltered = true;
    if (ws.config.conversationAnchorId) anchors.add(ws.config.conversationAnchorId);
  }
  return { projects: [...projects], anchors: [...anchors], needsUnfiltered };
}

function collectProjectResults(projectEntries, initialError) {
  const byProject = new Map();
  let firstError = initialError;
  for (const [projectId, res] of projectEntries) {
    if (res.ok) byProject.set(projectId, res.conversations);
    else if (!firstError) firstError = res.error;
  }
  return { byProject, firstError };
}

function collectAnchorResults(anchorEntries) {
  const byAnchor = new Map();
  for (const [anchorId, res] of anchorEntries) {
    if (res.ok) byAnchor.set(anchorId, res.conversation);
  }
  return byAnchor;
}

async function fetchProjectConversationBuckets(convOpts, workspaces) {
  const targets = collectDistinctConversationTargets(workspaces);
  const globalPromise = targets.needsUnfiltered
    ? listConversations(convOpts, { pageSize: 100, includeArchived: false })
    : Promise.resolve({ ok: true, conversations: [] });
  const projectPromises = targets.projects.map(async (projectId) => [
    projectId,
    await listConversations(convOpts, { projectId, pageSize: 50, includeArchived: false }),
  ]);
  const anchorPromises = targets.anchors.map(async (anchorId) => [anchorId, await getConversation(convOpts, anchorId)]);

  const [globalRes, projectEntries, anchorEntries] = await Promise.all([
    globalPromise,
    Promise.all(projectPromises),
    Promise.all(anchorPromises),
  ]);

  const { byProject, firstError } = collectProjectResults(projectEntries, globalRes.ok ? "" : globalRes.error);
  const byAnchor = collectAnchorResults(anchorEntries);
  return { byProject, byAnchor, globalList: globalRes.ok ? globalRes.conversations : [], firstError };
}

function compareConversationPriority(a, b) {
  const busyDiff = Number(isConversationBusy(b)) - Number(isConversationBusy(a));
  if (busyDiff !== 0) return busyDiff;
  return String(b.state.updateTime || "").localeCompare(String(a.state.updateTime || ""));
}

function pickTopConversation(list) {
  return list.length > 0 ? [...list].sort(compareConversationPriority)[0] : null;
}

function getConversationPool(config, lsData) {
  return config.conversationProjectId ? lsData.byProject.get(config.conversationProjectId) || [] : lsData.globalList;
}

function hasDedicatedProjectId(config) {
  const pid = config.conversationProjectId;
  return Boolean(pid) && pid !== DEFAULT_CLI_PROJECT_ID;
}

function selectWorkspaceConversation(config, lsData) {
  const anchor = config.conversationAnchorId ? lsData.byAnchor.get(config.conversationAnchorId) : null;
  if (anchor && isConversationBusy(anchor)) return anchor;

  const pool = getConversationPool(config, lsData);
  const agentTag = String(config.agent || "").trim();
  const tagged = agentTag ? pool.filter((c) => c.metadata.tags.includes(agentTag)) : [];
  const topTagged = pickTopConversation(tagged);
  if (topTagged) return topTagged;
  if (anchor) return anchor;
  return hasDedicatedProjectId(config) ? pickTopConversation(pool) : null;
}

function shortTimestamp(iso) {
  return typeof iso === "string" && iso ? iso.replace("T", " ").slice(0, 19) : "-";
}

function formatRunStateShort(raw) {
  const s = String(raw || "");
  if (!s) return "-";
  return s.startsWith("RUN_STATE_") ? s.slice("RUN_STATE_".length) : s;
}

function resolveRowRunState(lsOk, lsError, conv) {
  if (!lsOk) return lsError || "ls_unavailable";
  return conv ? formatRunStateShort(conv.state.runState) : "NONE";
}

function formatMailCount(mail, field) {
  if (!mail) return "-";
  return mail.ok ? mail[field] : "err";
}

function lookupAnchorRow(cliConvs, anchorId) {
  if (!cliConvs?.ok || !anchorId) return null;
  return cliConvs.byId.get(anchorId.toLowerCase()) || null;
}

function buildIdeSurfaceCells(config, probes) {
  const conv = probes.lsOk && probes.lsData ? selectWorkspaceConversation(config, probes.lsData) : null;
  return {
    active_conv: conv ? conv.id : "-",
    runState: resolveRowRunState(probes.lsOk, probes.lsError, conv),
    updated: conv ? shortTimestamp(conv.state.updateTime) : "-",
  };
}

const ANCHOR_CLI_SURFACES = new Set(["cli-server", "cli-dispatch"]);

function resolveCliServerConvId(cliServer, anchorRow, anchorId) {
  const turnId = cliServer?.activeTurnIds?.[0];
  if (turnId) return turnId;
  if (anchorRow?.id) return anchorRow.id;
  return anchorId || "-";
}

function buildCliServerCells(config, probes) {
  const anchorRow = lookupAnchorRow(probes.cliConvs, config.conversationAnchorId);
  return {
    active_conv: resolveCliServerConvId(probes.cliServer, anchorRow, config.conversationAnchorId),
    runState: formatCliServerRunState(probes.cliServer),
    updated: anchorRow?.modified || "-",
  };
}

function resolveEffectiveRssWarnMiB(opts, env) {
  if (typeof opts.rssWarnMiB === "number") return opts.rssWarnMiB;
  const envRaw = env?.AGY_AGENT_MAIL_RSS_WARN_MIB;
  return envRaw != null && String(envRaw).trim() !== ""
    ? parseRssMiB(envRaw, DEFAULT_RSS_WARN_MIB)
    : DEFAULT_RSS_WARN_MIB;
}

function hasValidProcRss(proc) {
  return Boolean(proc?.ok && (proc.agentFound || proc.agyFound) && proc.rssMiB !== null);
}

function formatHerdrProcFields(proc, warnMiB) {
  const fields = {
    pid: proc.pid,
    rss_mib: proc.rssMiB,
    swap_mib: proc.swapMiB ?? 0,
    uptime_s: proc.uptimeSec ?? null,
    rss_warn: warnMiB > 0 && proc.rssMiB >= warnMiB,
    rss: formatRssCell(proc.rssMiB, warnMiB),
  };
  if (proc.agentKind) fields.agent_kind = proc.agentKind;
  return fields;
}

function probeHerdrRowProcess({ hit, ws, probes, dir, platform }) {
  return probeHerdrPaneProcessInfo({
    ...probes.herdrProcOpts,
    herdrSession: hit.herdrSession || ws.config.herdrSession || "",
    paneId: hit.paneId,
    agentKind: hit.agentKind,
    cwd: dir,
    platform,
  });
}

function needsOmpScreenProbe(hit, probes) {
  if (!hit.pane || hit.busy) return false;
  return Boolean(probes.herdrProcOpts) && isOmpHerdrAgent(hit.agentKind);
}

function resolveHerdrRowRunState({ hit, ws, probes, dir }) {
  if (!needsOmpScreenProbe(hit, probes)) return hit.status;
  const screen = probeOmpPaneScreenBusy({
    ...probes.herdrProcOpts,
    herdrSession: hit.herdrSession || ws.config.herdrSession || "",
    paneId: hit.paneId,
    cwd: dir,
  });
  return screen.busy ? "HERDR_WORKING" : hit.status;
}

function buildHerdrSurfaceCells(ws, probes, platform) {
  const dir = ws.config.workspaceDir || ws.workspaceKey;
  const hit = matchHerdrWorkspacePane(probes.herdr, dir, platform, ws.config.herdrSession || "");
  const runState = resolveHerdrRowRunState({ hit, ws, probes, dir });
  const base = { active_conv: hit.conversationId || hit.paneId || "-", runState, updated: "-" };
  if (!hit.pane || !probes.herdrProcOpts) return base;
  const proc = probeHerdrRowProcess({ hit, ws, probes, dir, platform });
  if (!hasValidProcRss(proc)) return base;
  return { ...base, ...formatHerdrProcFields(proc, probes.rssWarnMiB ?? DEFAULT_RSS_WARN_MIB) };
}

function buildCliDispatchCells(config, probes) {
  const anchorRow = lookupAnchorRow(probes.cliConvs, config.conversationAnchorId);
  const runState = anchorRow ? (anchorRow.status === "active" ? "OPEN" : "IDLE") : "HEADLESS";
  return {
    active_conv: anchorRow?.id || config.conversationAnchorId || "-",
    runState,
    updated: anchorRow?.modified || "-",
  };
}

function formatHcRowProcFields(proc, agentKind, warnMiB) {
  const fields = {
    pid: proc.pid,
    rss_mib: proc.rssMiB,
    swap_mib: proc.swapMiB ?? 0,
    uptime_s: proc.uptimeSec ?? null,
    rss_warn: warnMiB > 0 && proc.rssMiB >= warnMiB,
    rss: formatRssCell(proc.rssMiB, warnMiB),
  };
  if (agentKind) fields.agent_kind = agentKind;
  return fields;
}

function resolveHcRowBin(ws, hcProcOpts) {
  if (hcProcOpts?.hcBin) return hcProcOpts.hcBin;
  return ws.config.hcBin || DEFAULT_HC_BIN;
}

function attachHcRowMetrics(base, status, proc, warnMiB) {
  if (proc.rssMiB === null) return status.agentKind ? { ...base, agent_kind: status.agentKind } : base;
  return { ...base, ...formatHcRowProcFields(proc, status.agentKind, warnMiB) };
}

function buildHcBaseCells(target, status, detail) {
  const base = { active_conv: target || "-", runState: status.runState, updated: "-" };
  if (typeof detail?.turn === "number") base.hc_turn = detail.turn;
  if (status.recycleLock) base.recycle_lock = status.recycleLock;
  return base;
}

function buildHcSurfaceCells(ws, probes, platform) {
  const dir = ws.config.workspaceDir || ws.workspaceKey;
  const preferredName = ws.config.hcTerminalName || "";
  const match = matchHcWorkspaceTerminal(probes.hc, dir, platform, preferredName);
  if (!match.terminal) {
    const locked = findRecycleLockedHcTerminal(probes.hc, dir, platform, preferredName);
    if (!locked) return { active_conv: "-", runState: match.status, updated: "-" };
    return {
      active_conv: getHcTargetRef(locked) || "-",
      runState: "HC_RECYCLE_LOCKED",
      updated: "-",
      recycle_lock: readHcRecycleLock(locked),
    };
  }

  const target = getHcTargetRef(match.terminal);
  const hcOpts = probes.hcProcOpts || {};
  const hcBin = resolveHcRowBin(ws, hcOpts);
  const detailRes = probeHcTerminalDetail({ hcBin, target, cwd: dir, spawnImpl: hcOpts.spawnImpl });
  const detail = detailRes.ok ? detailRes.terminal : match.terminal;
  const status = resolveHcTerminalStatus(detail, {
    hcBin,
    cwd: dir,
    spawnImpl: hcOpts.spawnImpl,
    agentKind: ws.config.herdrAgentKind || "",
  });
  const base = buildHcBaseCells(target, status, detail);
  const proc = probeHcProcessMetrics(detail, { procReader: hcOpts.procReader, platform, spawnImpl: hcOpts.spawnImpl });
  return attachHcRowMetrics(base, status, proc, probes.rssWarnMiB ?? DEFAULT_RSS_WARN_MIB);
}

function resolveSurfaceCells(ws, surface, probes, platform) {
  if (surface === "remote-mail") return { active_conv: "-", runState: "REMOTE_MAIL", updated: "-" };
  if (surface === "ide-conversation") return buildIdeSurfaceCells(ws.config, probes);
  if (surface === "cli-server") return buildCliServerCells(ws.config, probes);
  if (surface === "cli-herdr") return buildHerdrSurfaceCells(ws, probes, platform);
  if (surface === "cli-hc") return buildHcSurfaceCells(ws, probes, platform);
  return buildCliDispatchCells(ws.config, probes);
}

function attachMailErrorIfFailed(row, mail) {
  if (!mail || mail.ok) return row;
  if (mail.error) row.mail_error = mail.error;
  return row;
}

function buildStatusRow(params) {
  const { ws, inboxMap, probes, platform } = params;
  const { workspaceKey, config } = ws;
  const surface = config.surface || "cli-dispatch";
  const mail = config.configured ? inboxMap.get(buildInboxKey(config)) : null;
  const cells = resolveSurfaceCells(ws, surface, probes, platform);
  return attachMailErrorIfFailed(
    {
      workspace: workspaceKey,
      agent: config.agent || "-",
      surface,
      projectId: config.conversationProjectId || "-",
      ...cells,
      mail_unread: formatMailCount(mail, "unread"),
      mail_unacked: formatMailCount(mail, "unacked"),
    },
    mail,
  );
}

function truncateCell(val, max) {
  const s = sanitizeSingleLine(val, max + 4);
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 3))}...`;
}

export function formatStatusTable(rows) {
  const hasRss = rows.some((r) => typeof r.rss === "string" && r.rss && r.rss !== "-");
  const cols = hasRss ? [...TABLE_COLUMNS, { key: "rss", label: "rss", max: 8 }] : TABLE_COLUMNS;
  const widths = cols.map((col) => {
    const contentMax = rows.reduce(
      (m, r) => Math.max(m, truncateCell(r[col.key] ?? "-", col.max).length),
      col.label.length,
    );
    return Math.min(col.max, contentMax);
  });
  const renderLine = (vals) => vals.map((v, i) => v.padEnd(widths[i])).join(" | ");
  const header = renderLine(cols.map((c) => c.label));
  const sep = widths.map((w) => "-".repeat(w)).join("-+-");
  const body = rows.map((row) => renderLine(cols.map((c, i) => truncateCell(row[c.key] ?? "-", widths[i]))));
  return [header, sep, ...body].join("\n");
}

function needsAnchorProbe(surface, config) {
  return ANCHOR_CLI_SURFACES.has(surface) && Boolean(config.conversationAnchorId);
}

function recordHcSurfaceNeed(ws, req) {
  req.needsHc = true;
  if (!req.firstHcBin && ws.config.hcBin) req.firstHcBin = ws.config.hcBin;
}

function recordWorkspaceProbeNeed(ws, req) {
  const surface = ws.config.surface || "cli-dispatch";
  if (surface === "ide-conversation") req.ideWorkspaces.push(ws);
  else if (surface === "cli-server") req.needsCliServer = true;
  else if (surface === "cli-herdr") req.needsHerdr = true;
  else if (surface === "cli-hc") recordHcSurfaceNeed(ws, req);
  if (needsAnchorProbe(surface, ws.config)) req.needsCliConvs = true;
}

function inspectRequiredSurfaceProbes(workspaces) {
  const req = {
    ideWorkspaces: [],
    needsCliServer: false,
    needsCliConvs: false,
    needsHerdr: false,
    needsHc: false,
    firstHcBin: "",
  };
  for (const ws of workspaces) recordWorkspaceProbeNeed(ws, req);
  return req;
}

function buildCliServerSummary(probe) {
  if (!probe) return null;
  return {
    ok: probe.ok,
    status: probe.status,
    runState: formatCliServerRunState(probe),
    mode: probe.mode || "",
    version: probe.version || "",
    activeTurns: probe.activeTurns ?? 0,
    activeTurnIds: probe.activeTurnIds || [],
  };
}

function runNonIdeSurfaceProbes(req, opts, deps, probeCwd) {
  const agySpec = { agyBin: opts.agyBin, cwd: probeCwd, spawnImpl: deps.spawnImpl, timeoutMs: opts.timeoutMs };
  const effectiveHcBin = opts.hcBin || req.firstHcBin || DEFAULT_HC_BIN;
  return {
    cliServer: req.needsCliServer ? probeCliServer(agySpec) : null,
    cliConvs: req.needsCliConvs ? probeAgyConversations(agySpec) : null,
    herdr: req.needsHerdr
      ? probeHerdrSnapshot({
          herdrBin: opts.herdrBin,
          herdrSession: opts.herdrSession || "",
          cwd: probeCwd,
          spawnImpl: deps.spawnImpl,
        })
      : null,
    hc: req.needsHc ? probeHcSnapshot({ hcBin: effectiveHcBin, cwd: probeCwd, spawnImpl: deps.spawnImpl }) : null,
  };
}

function buildLsStatusMeta(lsEnv, lsData) {
  const lsOk = Boolean(lsEnv.ok && !lsData?.firstError);
  const lsError = lsEnv.ok ? lsData?.firstError || "" : lsEnv.error;
  return { lsOk, lsError };
}

function attachOptionalProbeSummaries(output, nonIde) {
  if (nonIde.cliServer) output.cliServer = buildCliServerSummary(nonIde.cliServer);
  if (nonIde.herdr) output.herdr = { ok: nonIde.herdr.ok, paneCount: nonIde.herdr.panes.length };
  if (nonIde.hc) output.hc = { ok: nonIde.hc.ok, terminalCount: nonIde.hc.terminals.length };
  return output;
}

function buildStatusProbes({ req, opts, env, deps, nonIde, lsMeta, lsData }) {
  return {
    ...lsMeta,
    lsData,
    ...nonIde,
    rssWarnMiB: resolveEffectiveRssWarnMiB(opts, env),
    herdrProcOpts: req.needsHerdr
      ? { herdrBin: opts.herdrBin, spawnImpl: deps.spawnImpl, procReader: deps.procReader }
      : null,
    hcProcOpts: req.needsHc
      ? {
          hcBin: opts.hcBin || req.firstHcBin || DEFAULT_HC_BIN,
          spawnImpl: deps.spawnImpl,
          procReader: deps.procReader,
        }
      : null,
  };
}

export async function runStatusCommand(opts, env = process.env, deps = {}) {
  if (opts.invalidSurface) return buildInvalidSurfaceResult(opts.invalidSurface);
  const platform = deps.platform ?? process.platform;
  const { sourcePath, workspaces } = resolveTargetWorkspaces(opts, env, deps);
  const req = inspectRequiredSurfaceProbes(workspaces);
  const convOpts = { env, fetchImpl: deps.convFetchImpl ?? deps.fetchImpl, timeoutMs: opts.timeoutMs };
  const lsEnv = resolveConversationEnv(convOpts);
  const needsLsFetch = req.ideWorkspaces.length > 0 && lsEnv.ok;

  const inboxFetchOpts = {
    fetchImpl: deps.fetchImpl,
    timeoutMs: opts.timeoutMs,
    maxConcurrency: opts.maxConcurrency,
    sessionCache: deps.sessionCache,
    retryBudget: deps.retryBudget,
    maxRetries: deps.maxRetries,
    retryBaseMs: deps.retryBaseMs,
    sleepImpl: deps.sleepImpl,
    rng: deps.rng,
  };
  const [inboxMap, lsData] = await Promise.all([
    fetchDeduplicatedInboxes(workspaces, inboxFetchOpts),
    needsLsFetch ? fetchProjectConversationBuckets(convOpts, req.ideWorkspaces) : Promise.resolve(null),
  ]);

  const nonIde = runNonIdeSurfaceProbes(req, opts, deps, deps.cwd || process.cwd());
  const lsMeta = buildLsStatusMeta(lsEnv, lsData);
  const probes = buildStatusProbes({ req, opts, env, deps, nonIde, lsMeta, lsData });
  const rows = workspaces.map((ws) => buildStatusRow({ ws, inboxMap, probes, platform }));
  const output = attachOptionalProbeSummaries(
    {
      event: "agent_mail_conv_status",
      sourcePath,
      ls: lsMeta.lsOk ? { ok: true } : { ok: false, error: lsMeta.lsError },
      count: rows.length,
      rows,
    },
    nonIde,
  );
  return { ok: true, exitCode: 0, output };
}

function resolveSingleDispatchWorkspace(opts, env, deps) {
  if (!opts.workspace) return { ok: false, reason: "missing_workspace" };
  const { workspaces } = resolveTargetWorkspaces(opts, env, deps, true);
  if (workspaces.length > 0 && workspaces[0].config.configured) return { ok: true, ws: workspaces[0] };
  return { ok: false, reason: "workspace_not_found" };
}

export async function runDispatchCommand(opts, env = process.env, deps = {}) {
  if (opts.invalidSurface) return buildInvalidSurfaceResult(opts.invalidSurface);
  const msgId = String(opts.messageId || "").trim();
  if (!/^\d+$/.test(msgId)) return failDispatch("invalid_message_id", { messageId: msgId });

  const resolved = resolveSingleDispatchWorkspace(opts, env, deps);
  if (!resolved.ok) return failDispatch(resolved.reason, { workspace: opts.workspace });

  return executeSurfaceDispatch({ msgId, ws: resolved.ws, wsConfig: resolved.ws.config, env, deps }, opts);
}

export async function runRecycleCommand(opts, env = process.env, deps = {}) {
  if (opts.invalidSurface) return buildInvalidSurfaceResult(opts.invalidSurface);
  const resolved = resolveSingleDispatchWorkspace(opts, env, deps);
  if (!resolved.ok) return failDispatch(resolved.reason, { workspace: opts.workspace });
  return executeHerdrRecycle({ ws: resolved.ws, wsConfig: resolved.ws.config, env, deps }, opts);
}

export function printConvStatusHelp() {
  process.stdout.write(
    [
      "Usage:",
      "  node scripts/conv-status.mjs [status] [--config <file>] [--all-workspaces] [--workspace <path|agent>] [--rss-warn-mib <N>] [--json]",
      "  node scripts/conv-status.mjs dispatch --workspace <path|agent> --message-id <ID> [--surface <surface>] [--dry-run]",
      "  node scripts/conv-status.mjs recycle --workspace <path|agent> [--apply] [--min-rss-mib <N>] [--force-idle] [--resume-mode <continue|conversation|fresh>]",
      "",
      "Options:",
      "  --config <file>           Explicit agent-mail.json config path",
      "  --all-workspaces          Show all workspaces declared in the global config (default: current cwd)",
      "  --workspace <path|agent>  Target workspace path, basename, or agent name",
      "  --surface <surface>       Override surface (ide-conversation|cli-server|cli-herdr|cli-dispatch|remote-mail)",
      "  --message-id <ID>         Message ID to dispatch (required for dispatch)",
      "  --model <model>           Model alias/ID (CreateConversation default: flash; explicit override for CLI)",
      "  --cli-model <model>       Explicit --model ID for agy -p (cli-server/cli-dispatch)",
      "  --cli-fallback-dispatch   In cli-server dispatch, fall back to agy -p when server inactive",
      "  --agy-bin <bin>           Antigravity CLI binary (default: agy)",
      "  --agy-mode <mode>         Pass --mode <accept-edits|auto|plan> to agy -p",
      "  --print-timeout <dur>     Pass --print-timeout <duration> to agy -p",
      "  --harness <agy|omp>       Headless harness for cli-dispatch (default: agy)",
      "  --omp-bin <bin>           oh-my-pi CLI binary (default: omp)",
      "  --herdr-bin <bin>         Herdr CLI binary (default: herdr)",
      "  --herdr-session <name>    Explicit Herdr named session (passed as --session <name>)",
      "  --herdr-pane <paneId>     Explicit Herdr pane ID for cli-herdr dispatch",
      "  --herdr-stage             Stage prompt in Herdr pane without submitting (default)",
      "  --herdr-submit            Submit prompt via herdr agent prompt",
      "  --rss-warn-mib <N>        RSS warning threshold in MiB for Herdr status rows (default: 2560)",
      "  --min-rss-mib <N>         Minimum RSS in MiB required for recycle (default: 2560)",
      "  --force-idle              Allow recycle regardless of RSS threshold (still refuses busy/dirty panes)",
      "  --resume-mode <mode>      Restart mode for recycle: continue (-c, default), conversation, or fresh",
      "  --apply                   Execute graceful idle-only recycle (default is safe preview)",
      "  --project-id <id>         Override target Antigravity projectId (ide-conversation)",
      "  --anchor-id <id>          Override target Antigravity anchor conversationId",
      "  --allow-from <a,b>        Override allowed sender list for dispatch gate",
      "  --require-tag <tag>       Override required tag (e.g. [GO]) for dispatch gate",
      "  --allow-default-project   Allow CreateConversation on default-cli-project",
      "  --timeout-ms <ms>         Per-request timeout 200..120000 (default: 5000)",
      "  --dry-run                 Preview dispatch/recycle command without executing",
      "  --json                    Emit machine-readable JSON",
      "  -h, --help                Show this help",
      "",
    ].join("\n"),
  );
}

function shouldPrintStatusTable(opts, result) {
  if (!result.ok || opts.json) return false;
  return opts.command === "status";
}

function executeSelectedConvCommand(opts) {
  if (opts.command === "dispatch") return runDispatchCommand(opts, process.env);
  if (opts.command === "recycle") return runRecycleCommand(opts, process.env);
  return runStatusCommand(opts, process.env);
}

export async function runConvStatusCli(argv = process.argv.slice(2)) {
  attachStdoutEpipeHandler();
  const opts = parseConvStatusArgs(argv);
  if (opts.help) {
    printConvStatusHelp();
    return 0;
  }
  const result = await executeSelectedConvCommand(opts);

  if (shouldPrintStatusTable(opts, result)) {
    const hasIdeRows = result.output.rows.some((r) => r.surface === "ide-conversation");
    if (hasIdeRows && !result.output.ls.ok) {
      process.stderr.write(
        `Note: Antigravity LS unavailable (${result.output.ls.error}); showing mail state for IDE rows.\n`,
      );
    }
    process.stdout.write(`${formatStatusTable(result.output.rows)}\n`);
    return result.exitCode;
  }

  process.stdout.write(`${JSON.stringify(result.output)}\n`);
  return result.exitCode;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runConvStatusCli().then((code) => {
    process.exitCode = code;
  });
}
