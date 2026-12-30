/**
 * Safe, opt-in, idle-only Herdr (`agy` / `omp`) CLI worker recycle helper for `conv-status.mjs`.
 *
 * Enforces strict fail-closed safety gates:
 * - Only targets `cli-herdr` workspaces (never touches `remote-mail` or non-Herdr surfaces).
 * - Refuses to recycle `HERDR_WORKING`, `HERDR_BLOCKED`, active `omp` spinners, or unknown pane statuses.
 * - Refuses to recycle when approval overlays, active running indicators, or unsent drafts appear.
 * - Previews by default; mutates only when `--apply` is explicitly passed without `--dry-run`.
 * - Gracefully exits `agy`/`omp` via `/exit` (never `kill -9`) and restarts via `herdr agent start`.
 */

import { spawnSync } from "node:child_process";
import {
  buildHerdrSessionArgs,
  DEFAULT_RSS_WARN_MIB,
  hasOmpBusyScreen,
  isOmpHerdrAgent,
  isUnsupportedWinCmdShim,
  matchHerdrWorkspacePane,
  probeHerdrPaneProcessInfo,
  probeHerdrSnapshot,
} from "./cli-surface.mjs";
import { failDispatch } from "./conv-dispatch.mjs";
import { executeHcRecycle } from "./hc-recycle.mjs";
import { redactSecretsSingleLine, sanitizeSingleLine } from "./mail-lib.mjs";
import { execSyncSafe } from "./watcher-state.mjs";

export const DEFAULT_RECYCLE_MIN_RSS_MIB = DEFAULT_RSS_WARN_MIB;
export const VALID_RESUME_MODES = new Set(["continue", "conversation", "fresh"]);

const IDLE_AGENT_STATUSES = new Set(["idle", "done"]);
const RULE_LINE_RE = /^─{20,}$/;
const STATUS_BANNER_RE = /^●\s+(?:Swarm\(|Agent\(|Running|Background|Thinking|Waiting)/i;
const ACTIVE_SCREEN_MARKERS = [
  "esc Close",
  "esc to cancel",
  "Enter to select",
  "Do you want to",
  "Allow once",
  "Allow always",
  "Yes, allow",
  "Running (",
  "Thinking...",
];
const EMPTY_PROMPT_PREFIXES = [
  "Auto mode:",
  "Default mode:",
  "Plan mode:",
  "Accept-edits mode:",
  "Ask before",
  "Type a message",
  "Send a message",
  "Context compacted",
  "Nothing to compact yet.",
];

function failRecycle(reason, extra = {}) {
  return { ok: false, exitCode: 1, output: { event: "agent_mail_conv_recycle_refused", reason, ...extra } };
}

function isSpawnErr(run) {
  return Boolean(run?.error) || run?.status !== 0;
}

function formatRunErr(run) {
  return redactSecretsSingleLine(run?.stderr || run?.error?.message || "", 200);
}

function findActiveScreenMarker(lines) {
  const tail = lines
    .filter((ln) => ln.trim().length > 0)
    .slice(-10)
    .join("\n");
  return ACTIVE_SCREEN_MARKERS.find((m) => tail.includes(m)) || null;
}

function collectRuleIndices(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (RULE_LINE_RE.test(lines[i].trim())) out.push(i);
  }
  return out;
}

function extractPromptBody(lines, ruleIndices) {
  for (let k = ruleIndices.length - 1; k >= 1; k -= 1) {
    const raw = lines
      .slice(ruleIndices[k - 1] + 1, ruleIndices[k])
      .map((ln) => ln.trim())
      .filter(Boolean);
    if (raw.length > 0 && raw.every((ln) => STATUS_BANNER_RE.test(ln))) continue;
    return raw.filter((ln) => !STATUS_BANNER_RE.test(ln));
  }
  return null;
}

function checkPromptLineEmpty(rawLine) {
  const text = rawLine.startsWith(">") ? rawLine.slice(1).trim() : rawLine;
  if (!text) return { clean: true, detail: "empty_prompt" };
  const placeholder = EMPTY_PROMPT_PREFIXES.find((p) => text.startsWith(p));
  return placeholder ? { clean: true, detail: "placeholder" } : { clean: false, detail: "user_draft" };
}

function checkPromptBodyEmpty(body) {
  if (body === null) return { clean: false, detail: "prompt_box_not_found" };
  if (body.length === 0) return { clean: true, detail: "empty_box" };
  if (body.length > 1) return { clean: false, detail: `multiline_draft(${body.length})` };
  return checkPromptLineEmpty(body[0]);
}

function findLastPrefixedLine(lines, prefix) {
  return lines.findLastIndex((ln) => ln.trim().startsWith(prefix));
}

function findOmpComposerBounds(lines) {
  const bottomIdx = findLastPrefixedLine(lines, "╰─");
  if (bottomIdx < 1) return null;
  const topIdx = findLastPrefixedLine(lines.slice(0, bottomIdx), "╭─");
  return topIdx >= 0 ? { topIdx, bottomIdx } : null;
}

function stripOmpBoxFrame(line) {
  return line.trim().replace(/^│\s*/, "").replace(/\s*│$/, "").trim();
}

function extractOmpBoxBody(lines, bounds) {
  return lines
    .slice(bounds.topIdx + 1, bounds.bottomIdx)
    .map(stripOmpBoxFrame)
    .filter(Boolean);
}

function hasOmpBottomDraft(line) {
  return line.replace(/[╰╯─\s]/gu, "").length > 0;
}

function isOmpPaneScreenClean(lines, screenText) {
  const busy = hasOmpBusyScreen(screenText);
  if (busy.busy) return { clean: false, detail: busy.signal };

  const bounds = findOmpComposerBounds(lines);
  if (!bounds) return { clean: false, detail: "omp_prompt_box_not_found" };
  if (hasOmpBottomDraft(lines[bounds.bottomIdx])) return { clean: false, detail: "user_draft" };

  const body = extractOmpBoxBody(lines, bounds);
  return body.length === 0 ? { clean: true, detail: "omp_empty_prompt" } : checkPromptBodyEmpty(body);
}

export function isHerdrPaneScreenClean(screenText, agentKind = "agy") {
  const lines = String(screenText ?? "")
    .split(/\r?\n/)
    .map((ln) => ln.replace(/\s+$/, ""));
  const marker = findActiveScreenMarker(lines);
  if (marker) return { clean: false, detail: `active_marker(${marker})` };
  if (isOmpHerdrAgent(agentKind)) return isOmpPaneScreenClean(lines, screenText);
  const rules = collectRuleIndices(lines);
  return rules.length < 2
    ? { clean: false, detail: "prompt_box_not_found" }
    : checkPromptBodyEmpty(extractPromptBody(lines, rules));
}

function buildConversationResumeArg(conversationId, agentKind) {
  return isOmpHerdrAgent(agentKind) ? ["--resume", conversationId] : ["--conversation", conversationId];
}

export function buildRecycleRestartArgs(resumeMode, conversationId, agentKind = "agy") {
  const mode = VALID_RESUME_MODES.has(resumeMode) ? resumeMode : "continue";
  if (mode === "fresh") return [];
  if (mode === "conversation" && conversationId) return buildConversationResumeArg(conversationId, agentKind);
  return ["-c"];
}

function sleepSyncDefault(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readPaneScreen({ herdrBin, herdrSession, paneId, cwd, spawnImpl }) {
  const args = buildHerdrSessionArgs(herdrSession, ["agent", "read", paneId, "--source", "visible", "--lines", "18"]);
  const res = execSyncSafe(spawnImpl, { bin: herdrBin, args, cwd, timeout: 5_000 });
  if (isSpawnErr(res)) return { ok: false, error: formatRunErr(res) };
  return { ok: true, text: String(res.stdout || "") };
}

function summarizeProcState(proc, match) {
  return {
    paneId: match.paneId,
    herdrSession: match.herdrSession || "",
    agentKind: proc.agentKind || match.agentKind || "agy",
    agentStatus: match.agentStatus || "",
    conversationId: match.conversationId || "",
    pid: proc.pid ?? null,
    rssMiB: proc.rssMiB ?? null,
    swapMiB: proc.swapMiB ?? null,
    uptimeSec: proc.uptimeSec ?? null,
  };
}

function validateRecyclePreconditions(ctx, opts) {
  const surface = ctx.wsConfig.surface || "cli-dispatch";
  if (surface !== "cli-herdr") {
    return { error: failRecycle("unsupported_recycle_surface", { surface, workspace: ctx.ws.workspaceKey }) };
  }
  const herdrBin = opts.herdrBin || "herdr";
  const platform = ctx.deps.platform ?? process.platform;
  if (isUnsupportedWinCmdShim(platform, herdrBin)) {
    return { error: failDispatch("unsupported_cmd_shim", { surface: "cli-herdr", bin: herdrBin }) };
  }
  return { herdrBin, platform, cwd: ctx.wsConfig.workspaceDir || ctx.ws.workspaceKey };
}

function verifyIdleMatchedPane(pre, ctx, opts, spawnImpl) {
  const preferredSession = opts.herdrSession || ctx.wsConfig.herdrSession || "";
  const snapshot = probeHerdrSnapshot({
    herdrBin: pre.herdrBin,
    herdrSession: preferredSession,
    cwd: pre.cwd,
    spawnImpl,
  });
  if (!snapshot.ok) return { error: failRecycle("herdr_unavailable", { workspace: ctx.ws.workspaceKey }) };

  const match = matchHerdrWorkspacePane(snapshot, pre.cwd, pre.platform, preferredSession);
  if (!match.pane) return { error: failRecycle("no_matching_pane", { workspace: ctx.ws.workspaceKey }) };
  const herdrSession = match.herdrSession || preferredSession;
  if (!IDLE_AGENT_STATUSES.has(match.agentStatus)) {
    return {
      error: failRecycle("refused_pane_busy", {
        workspace: ctx.ws.workspaceKey,
        paneId: match.paneId,
        herdrSession,
        runState: match.status,
      }),
    };
  }
  return { match, herdrSession };
}

function verifyCleanPaneScreen({ pre, ctx, paneId, herdrSession, agentKind, spawnImpl }) {
  const screen = readPaneScreen({ herdrBin: pre.herdrBin, herdrSession, paneId, cwd: pre.cwd, spawnImpl });
  if (!screen.ok) return failRecycle("pane_read_failed", { paneId, detail: screen.error });
  const cleanRes = isHerdrPaneScreenClean(screen.text, agentKind);
  if (cleanRes.clean) return null;
  return failRecycle("refused_pane_not_clean", {
    workspace: ctx.ws.workspaceKey,
    paneId,
    detail: cleanRes.detail,
  });
}

function probePaneAgent(pre, ctx, target) {
  return probeHerdrPaneProcessInfo({
    herdrBin: pre.herdrBin,
    herdrSession: target.herdrSession,
    paneId: target.paneId,
    agentKind: target.agentKind,
    cwd: pre.cwd,
    spawnImpl: target.spawnImpl,
    procReader: ctx.deps.procReader,
    platform: pre.platform,
  });
}

function inspectRecycleTarget(pre, ctx, opts) {
  const spawnImpl = ctx.deps.spawnImpl ?? spawnSync;
  const idle = verifyIdleMatchedPane(pre, ctx, opts, spawnImpl);
  if (idle.error) return idle;

  const agentKind = idle.match.agentKind || "agy";
  const screenErr = verifyCleanPaneScreen({
    pre,
    ctx,
    paneId: idle.match.paneId,
    herdrSession: idle.herdrSession,
    agentKind,
    spawnImpl,
  });
  if (screenErr) return { error: screenErr };

  const proc = probePaneAgent(pre, ctx, {
    paneId: idle.match.paneId,
    herdrSession: idle.herdrSession,
    agentKind,
    spawnImpl,
  });
  if (!proc.ok || !proc.agentFound) {
    const reason = isOmpHerdrAgent(agentKind) ? "refused_no_omp_process" : "refused_no_agy_process";
    return { error: failRecycle(reason, { workspace: ctx.ws.workspaceKey, paneId: idle.match.paneId }) };
  }
  const effectiveKind = isOmpHerdrAgent(proc.agentKind || agentKind) ? "omp" : "agy";
  return { spawnImpl, herdrSession: idle.herdrSession, match: idle.match, proc, agentKind: effectiveKind };
}

function resolveStartKind(kind) {
  return isOmpHerdrAgent(kind) ? "omp" : "agy";
}

function formatStartAgentName(rawAgent, startKind) {
  const fallback = startKind === "omp" ? "omp-worker" : "agy-worker";
  return sanitizeSingleLine(rawAgent || fallback, 48).replace(/\s+/g, "-") || fallback;
}

function clampStartTimeoutMs(rawTimeout) {
  return Math.max(15_000, Math.min(120_000, Number(rawTimeout || 30_000)));
}

function buildRecycleCommands(target, ctx, opts) {
  const { herdrSession, match, agentKind } = target;
  const startKind = resolveStartKind(agentKind);
  const restartArgs = buildRecycleRestartArgs(opts.resumeMode || "continue", match.conversationId, startKind);
  const agentName = formatStartAgentName(ctx.wsConfig.agent, startKind);
  const exitArgv = buildHerdrSessionArgs(herdrSession, ["agent", "prompt", match.paneId, "/exit"]);
  const startSub = [
    "agent",
    "start",
    agentName,
    "--kind",
    startKind,
    "--pane",
    match.paneId,
    "--timeout",
    String(clampStartTimeoutMs(opts.timeoutMs)),
  ];
  if (restartArgs.length > 0) startSub.push("--", ...restartArgs);
  return { restartArgs, exitArgv, startArgv: buildHerdrSessionArgs(herdrSession, startSub) };
}

function waitForAgentExit({ pre, target, ctx, exitTimeoutMs }) {
  const sleep = typeof ctx.deps.sleepImpl === "function" ? ctx.deps.sleepImpl : sleepSyncDefault;
  const maxPolls = Math.max(2, Math.ceil(exitTimeoutMs / 500));
  const probeSpec = {
    paneId: target.match.paneId,
    herdrSession: target.herdrSession,
    agentKind: target.agentKind,
    spawnImpl: target.spawnImpl,
  };
  for (let i = 0; i < maxPolls; i += 1) {
    sleep(500);
    const cur = probePaneAgent(pre, ctx, probeSpec);
    if (cur.ok && !cur.agentFound) return true;
  }
  return false;
}

function runGracefulExitStep({ pre, target, cmds, before, ctx, opts }) {
  const exitRun = execSyncSafe(target.spawnImpl, {
    bin: pre.herdrBin,
    args: cmds.exitArgv,
    cwd: pre.cwd,
    timeout: 10_000,
  });
  if (isSpawnErr(exitRun)) {
    return failRecycle("recycle_exit_failed", { paneId: target.match.paneId, error: formatRunErr(exitRun) });
  }
  const exited = waitForAgentExit({ pre, target, ctx, exitTimeoutMs: Math.max(opts.timeoutMs || 15_000, 15_000) });
  return exited ? null : failRecycle("recycle_exit_timeout", { paneId: target.match.paneId, before });
}

function runStartFreshAgentStep({ pre, target, cmds, before, opts }) {
  const startRun = execSyncSafe(target.spawnImpl, {
    bin: pre.herdrBin,
    args: cmds.startArgv,
    cwd: pre.cwd,
    timeout: Math.max(35_000, (opts.timeoutMs || 30_000) + 5_000),
  });
  if (!isSpawnErr(startRun)) return null;
  return failRecycle("recycle_start_failed", { paneId: target.match.paneId, before, error: formatRunErr(startRun) });
}

function runRecycleApply({ pre, target, cmds, before, ctx, opts }) {
  const exitErr = runGracefulExitStep({ pre, target, cmds, before, ctx, opts });
  if (exitErr) return exitErr;

  const startErr = runStartFreshAgentStep({ pre, target, cmds, before, opts });
  if (startErr) return startErr;

  const afterProc = probePaneAgent(pre, ctx, {
    paneId: target.match.paneId,
    herdrSession: target.herdrSession,
    agentKind: target.agentKind,
    spawnImpl: target.spawnImpl,
  });
  return {
    ok: true,
    exitCode: 0,
    output: {
      event: "agent_mail_conv_recycled",
      workspace: ctx.ws.workspaceKey,
      agent: ctx.wsConfig.agent,
      restartArgs: cmds.restartArgs,
      before,
      after: { pid: afterProc.pid ?? null, rssMiB: afterProc.rssMiB ?? null, swapMiB: afterProc.swapMiB ?? null },
    },
  };
}

function isBelowMinRss(before, minRssMiB) {
  return minRssMiB > 0 && before.rssMiB !== null && before.rssMiB < minRssMiB;
}

function buildSkippedRecycleResult(ctx, minRssMiB, before) {
  return {
    ok: true,
    exitCode: 0,
    output: {
      event: "agent_mail_conv_recycle_skipped",
      reason: "below_threshold",
      workspace: ctx.ws.workspaceKey,
      agent: ctx.wsConfig.agent,
      minRssMiB,
      before,
    },
  };
}

function buildPreviewRecycleResult(ctx, pre, before, cmds) {
  return {
    ok: true,
    exitCode: 0,
    output: {
      event: "agent_mail_conv_recycle_preview",
      workspace: ctx.ws.workspaceKey,
      agent: ctx.wsConfig.agent,
      before,
      restartArgs: cmds.restartArgs,
      commands: { exit: [pre.herdrBin, ...cmds.exitArgv], start: [pre.herdrBin, ...cmds.startArgv] },
      hint: "Re-run with --apply to gracefully recycle this idle Herdr worker.",
    },
  };
}

export function executeHerdrRecycle(ctx, opts) {
  if ((ctx.wsConfig.surface || "cli-dispatch") === "cli-hc") {
    return executeHcRecycle(ctx, opts, { isHerdrPaneScreenClean, buildRecycleRestartArgs });
  }
  const pre = validateRecyclePreconditions(ctx, opts);
  if (pre.error) return pre.error;

  const target = inspectRecycleTarget(pre, ctx, opts);
  if (target.error) return target.error;

  const before = summarizeProcState(target.proc, target.match);
  const minRssMiB = opts.forceIdle ? 0 : (opts.minRssMiB ?? DEFAULT_RECYCLE_MIN_RSS_MIB);
  if (isBelowMinRss(before, minRssMiB)) return buildSkippedRecycleResult(ctx, minRssMiB, before);

  const cmds = buildRecycleCommands(target, ctx, opts);
  if (!opts.apply || opts.dryRun) return buildPreviewRecycleResult(ctx, pre, before, cmds);
  return runRecycleApply({ pre, target, cmds, before, ctx, opts });
}
