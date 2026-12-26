#!/usr/bin/env node
/**
 * Coordinator CLI for Antigravity `ConversationService` + `Agent Mail` visibility
 * and observable manual dispatch (`status` and `dispatch`).
 *
 * Uses `mark_read: false` on all inbox peeks and enforces loopback-only LS access,
 * anti-race `RUN_STATE_IDLE` checks, and `dispatchAllowedFrom` / `dispatchRequireTag` gates.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createConversation,
  getConversation,
  isConversationBusy,
  listConversations,
  resolveConversationEnv,
} from "./conv-client.mjs";
import {
  attachStdoutEpipeHandler,
  classifyInbox,
  DEFAULT_WATCHER_TIMEOUT_MS,
  fetchInbox,
  listConfiguredWorkspaces,
  loadAgentMailConfig,
  normalizeWorkspacePath,
  sanitizeSingleLine,
} from "./mail-lib.mjs";
import { applyExecutionGate, buildDispatchPrompt, SAFE_CONV_MODEL_RE, summarizeMessage } from "./watcher-args.mjs";
import {
  buildConversationTags,
  buildConversationTitle,
  checkConversationBusy,
  DEFAULT_CLI_PROJECT_ID,
  resolveEffectiveEnvironmentId,
  validateTargetProjectId,
} from "./watcher-conversation.mjs";

const TABLE_COLUMNS = [
  { key: "workspace", label: "workspace", max: 28 },
  { key: "agent", label: "agent", max: 18 },
  { key: "projectId", label: "projectId", max: 20 },
  { key: "active_conv", label: "active_conv", max: 14 },
  { key: "runState", label: "runState", max: 18 },
  { key: "updated", label: "updated", max: 19 },
  { key: "mail_unread", label: "mail_unread", max: 11 },
  { key: "mail_unacked", label: "mail_unacked", max: 12 },
];

function createDefaultStatusOpts() {
  return {
    command: "status",
    configPath: "",
    allWorkspaces: false,
    workspace: "",
    messageId: "",
    model: "",
    projectId: "",
    anchorId: "",
    allowFrom: [],
    requireTag: "",
    allowDefaultProject: false,
    timeoutMs: DEFAULT_WATCHER_TIMEOUT_MS,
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
  return n >= 200 && n <= 15_000 ? n : fallback;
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
};

const VALUE_SETTERS = {
  "--config": (o, v) => {
    o.configPath = String(v).trim();
  },
  "--workspace": (o, v) => {
    o.workspace = String(v).trim();
  },
  "--message-id": (o, v) => {
    o.messageId = String(v).trim();
  },
  "--model": (o, v) => {
    const val = String(v).trim();
    if (SAFE_CONV_MODEL_RE.test(val)) o.model = val;
  },
  "--project-id": (o, v) => {
    o.projectId = String(v).trim();
  },
  "--anchor-id": (o, v) => {
    o.anchorId = String(v).trim();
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
};

export function parseConvStatusArgs(argv = process.argv.slice(2)) {
  const opts = createDefaultStatusOpts();
  const tokens = expandEqualsTokens(argv);
  const hasSubcmd = tokens[0] === "dispatch" || tokens[0] === "status";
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

function resolveTargetWorkspaces(opts, env, deps) {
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
  return loadSingleWorkspaceEntry(opts.workspace || deps.cwd || process.cwd(), opts, env, deps);
}

function buildInboxKey(config) {
  return `${config.serverUrl}|${config.hubProject}|${config.agent}`;
}

async function fetchOneInboxSummary(cfg, fetchImpl) {
  const res = await fetchInbox(cfg, { limit: 25, includeBodies: false, fetchImpl });
  if (!res.ok) return { ok: false, error: res.error };
  const classified = classifyInbox(res.messages);
  return { ok: true, unread: classified.unread.length, unacked: classified.unacked.length };
}

async function fetchDeduplicatedInboxes(workspaces, fetchImpl) {
  const unique = new Map();
  for (const ws of workspaces) {
    if (ws.config.configured) unique.set(buildInboxKey(ws.config), ws.config);
  }
  const results = new Map();
  await Promise.all(
    [...unique.entries()].map(async ([key, cfg]) => {
      results.set(key, await fetchOneInboxSummary(cfg, fetchImpl));
    }),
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

function buildStatusRow(params) {
  const { ws, inboxMap, lsOk, lsError, lsData } = params;
  const { workspaceKey, config } = ws;
  const mail = config.configured ? inboxMap.get(buildInboxKey(config)) : null;
  const conv = lsOk && lsData ? selectWorkspaceConversation(config, lsData) : null;
  return {
    workspace: workspaceKey,
    agent: config.agent || "-",
    projectId: config.conversationProjectId || "-",
    active_conv: conv ? conv.id : "-",
    runState: resolveRowRunState(lsOk, lsError, conv),
    updated: conv ? shortTimestamp(conv.state.updateTime) : "-",
    mail_unread: formatMailCount(mail, "unread"),
    mail_unacked: formatMailCount(mail, "unacked"),
  };
}

function truncateCell(val, max) {
  const s = sanitizeSingleLine(val, max + 4);
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 3))}...`;
}

export function formatStatusTable(rows) {
  const widths = TABLE_COLUMNS.map((col) => {
    const contentMax = rows.reduce((m, r) => Math.max(m, truncateCell(r[col.key], col.max).length), col.label.length);
    return Math.min(col.max, contentMax);
  });
  const renderLine = (vals) => vals.map((v, i) => v.padEnd(widths[i])).join(" | ");
  const header = renderLine(TABLE_COLUMNS.map((c) => c.label));
  const sep = widths.map((w) => "-".repeat(w)).join("-+-");
  const body = rows.map((row) => renderLine(TABLE_COLUMNS.map((c, i) => truncateCell(row[c.key], widths[i]))));
  return [header, sep, ...body].join("\n");
}

export async function runStatusCommand(opts, env = process.env, deps = {}) {
  const { sourcePath, workspaces } = resolveTargetWorkspaces(opts, env, deps);
  const convOpts = { env, fetchImpl: deps.convFetchImpl ?? deps.fetchImpl, timeoutMs: opts.timeoutMs };
  const lsEnv = resolveConversationEnv(convOpts);

  const [inboxMap, lsData] = await Promise.all([
    fetchDeduplicatedInboxes(workspaces, deps.fetchImpl),
    lsEnv.ok ? fetchProjectConversationBuckets(convOpts, workspaces) : Promise.resolve(null),
  ]);

  const lsOk = Boolean(lsEnv.ok && !lsData?.firstError);
  const lsError = lsEnv.ok ? lsData?.firstError || "" : lsEnv.error;
  const rows = workspaces.map((ws) => buildStatusRow({ ws, inboxMap, lsOk, lsError, lsData }));
  return {
    ok: true,
    exitCode: 0,
    output: {
      event: "agent_mail_conv_status",
      sourcePath,
      ls: lsOk ? { ok: true } : { ok: false, error: lsError },
      count: rows.length,
      rows,
    },
  };
}

function failDispatch(reason, extra = {}) {
  return { ok: false, exitCode: 1, output: { event: "agent_mail_conv_dispatch_failed", reason, ...extra } };
}

function resolveSingleDispatchWorkspace(opts, env, deps) {
  if (!opts.workspace) return { ok: false, reason: "missing_workspace" };
  const { workspaces } = resolveTargetWorkspaces(opts, env, deps);
  if (workspaces.length > 0 && workspaces[0].config.configured) return { ok: true, ws: workspaces[0] };
  return { ok: false, reason: "workspace_not_found" };
}

async function fetchTargetInboxMessage(config, messageId, fetchImpl) {
  const inbox = await fetchInbox(config, { limit: 50, includeBodies: false, fetchImpl });
  if (!inbox.ok) return { ok: false, reason: "inbox_fetch_failed", detail: inbox.error };
  const hit = inbox.messages.find((m) => String(m?.id ?? "").trim() === messageId);
  return hit ? { ok: true, message: hit } : { ok: false, reason: "message_not_found", messageId };
}

function buildManualDispatchPayload(wsConfig, opts, msg, projectId) {
  const model = opts.model || wsConfig.conversationModel;
  const environmentId = resolveEffectiveEnvironmentId(wsConfig, projectId);
  const payload = {
    projectId,
    title: buildConversationTitle([msg]),
    model,
    tags: buildConversationTags(wsConfig),
    prompt: [{ text: buildDispatchPrompt(wsConfig, [msg]) }],
  };
  if (environmentId) payload.environmentId = environmentId;
  return payload;
}

function prepareDispatchContext(opts, env, deps) {
  const msgId = String(opts.messageId || "").trim();
  if (!/^\d+$/.test(msgId)) return { error: failDispatch("invalid_message_id", { messageId: msgId }) };

  const resolved = resolveSingleDispatchWorkspace(opts, env, deps);
  if (!resolved.ok) return { error: failDispatch(resolved.reason, { workspace: opts.workspace }) };

  const wsConfig = resolved.ws.config;
  const projectId = opts.projectId || wsConfig.conversationProjectId;
  const validProj = validateTargetProjectId(projectId, opts.allowDefaultProject);
  if (!validProj.ok) return { error: failDispatch(validProj.reason, { workspace: resolved.ws.workspaceKey }) };

  const convOpts = { env, fetchImpl: deps.convFetchImpl ?? deps.fetchImpl, timeoutMs: opts.timeoutMs };
  const lsEnv = resolveConversationEnv(convOpts);
  if (!lsEnv.ok) return { error: failDispatch("ls_unavailable", { error: lsEnv.error }) };

  return {
    msgId,
    ws: resolved.ws,
    wsConfig,
    projectId,
    anchorId: opts.anchorId || wsConfig.conversationAnchorId,
    convOpts,
  };
}

async function verifyDispatchMessageAndIdle(ctx, opts, deps) {
  const msgRes = await fetchTargetInboxMessage(ctx.wsConfig, ctx.msgId, deps.fetchImpl);
  if (!msgRes.ok) return { error: failDispatch(msgRes.reason, { detail: msgRes.detail, messageId: ctx.msgId }) };

  const allowedFrom = opts.allowFrom.length > 0 ? opts.allowFrom : ctx.wsConfig.dispatchAllowedFrom;
  const requireTag = opts.requireTag || ctx.wsConfig.dispatchRequireTag;
  if (applyExecutionGate([msgRes.message], { allowedFrom, requireTag }).length === 0) {
    return { error: failDispatch("execution_gate_rejected", { message: summarizeMessage(msgRes.message) }) };
  }

  const busy = await checkConversationBusy(ctx.convOpts, {
    projectId: ctx.projectId,
    anchorId: ctx.anchorId,
    agent: ctx.wsConfig.agent,
  });
  if (!busy.ok) return { error: failDispatch("ls_unavailable", { error: busy.error, detail: busy.detail }) };
  if (busy.busy) return { error: failDispatch("deferred_busy", { busyConversation: busy.busyConversation }) };
  return { message: msgRes.message };
}

async function executeManualCreate(ctx, opts, message) {
  const payload = buildManualDispatchPayload(ctx.wsConfig, opts, message, ctx.projectId);
  if (opts.dryRun) {
    return {
      ok: true,
      exitCode: 0,
      output: {
        event: "agent_mail_conv_dispatch_dry_run",
        workspace: ctx.ws.workspaceKey,
        agent: ctx.wsConfig.agent,
        payload,
        message: summarizeMessage(message),
      },
    };
  }

  const created = await createConversation(ctx.convOpts, payload);
  if (!created.ok) return failDispatch(created.error, { detail: created.detail || created.error });
  return {
    ok: true,
    exitCode: 0,
    output: {
      event: "agent_mail_conv_dispatched",
      workspace: ctx.ws.workspaceKey,
      agent: ctx.wsConfig.agent,
      conversationId: created.conversation.id,
      projectId: created.conversation.metadata.projectId || ctx.projectId,
      title: created.conversation.annotations.title || payload.title,
      model: payload.model,
      tags: payload.tags,
      message: summarizeMessage(message),
    },
  };
}

export async function runDispatchCommand(opts, env = process.env, deps = {}) {
  const ctx = prepareDispatchContext(opts, env, deps);
  if (ctx.error) return ctx.error;
  const verified = await verifyDispatchMessageAndIdle(ctx, opts, deps);
  if (verified.error) return verified.error;
  return executeManualCreate(ctx, opts, verified.message);
}

export function printConvStatusHelp() {
  process.stdout.write(
    [
      "Usage:",
      "  node scripts/conv-status.mjs [status] [--config <file>] [--all-workspaces] [--workspace <path|agent>] [--json]",
      "  node scripts/conv-status.mjs dispatch --workspace <path|agent> --message-id <ID> [--model <model>] [--dry-run]",
      "",
      "Options:",
      "  --config <file>           Explicit agent-mail.json config path",
      "  --all-workspaces          Show all workspaces declared in the global config (default: current cwd)",
      "  --workspace <path|agent>  Target workspace path, basename, or agent name",
      "  --message-id <ID>         Message ID to dispatch (required for dispatch)",
      "  --model <model>           Model alias/ID for CreateConversation (default: flash)",
      "  --project-id <id>         Override target Antigravity projectId",
      "  --anchor-id <id>          Override target Antigravity anchor conversationId",
      "  --allow-from <a,b>        Override allowed sender list for dispatch gate",
      "  --require-tag <tag>       Override required tag (e.g. [GO]) for dispatch gate",
      "  --allow-default-project   Allow CreateConversation on default-cli-project",
      "  --timeout-ms <ms>         Per-request timeout 200..15000 (default: 5000)",
      "  --dry-run                 Preview CreateConversation payload without calling LS",
      "  --json                    Emit machine-readable JSON",
      "  -h, --help                Show this help",
      "",
    ].join("\n"),
  );
}

export async function runConvStatusCli(argv = process.argv.slice(2)) {
  attachStdoutEpipeHandler();
  const opts = parseConvStatusArgs(argv);
  if (opts.help) {
    printConvStatusHelp();
    return 0;
  }
  const result =
    opts.command === "dispatch"
      ? await runDispatchCommand(opts, process.env)
      : await runStatusCommand(opts, process.env);

  if (opts.command === "status" && !opts.json) {
    if (!result.output.ls.ok) {
      process.stderr.write(`Note: Antigravity LS unavailable (${result.output.ls.error}); showing mail state only.\n`);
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
