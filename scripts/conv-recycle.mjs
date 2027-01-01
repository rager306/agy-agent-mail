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

import { DEFAULT_RSS_WARN_MIB, hasOmpBusyScreen, isOmpHerdrAgent } from "./cli-surface.mjs";
import { executeHcRecycle } from "./hc-recycle.mjs";

export const DEFAULT_RECYCLE_MIN_RSS_MIB = DEFAULT_RSS_WARN_MIB;
export const VALID_RESUME_MODES = new Set(["continue", "conversation", "fresh"]);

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

export async function executeHerdrRecycle(ctx, opts) {
  const surface = ctx.wsConfig.surface || "cli-dispatch";
  if (surface === "cli-hc") {
    return executeHcRecycle(ctx, opts, { isHerdrPaneScreenClean, buildRecycleRestartArgs });
  }
  if (surface !== "cli-herdr") {
    return failRecycle("unsupported_recycle_surface", { surface, workspace: ctx.ws.workspaceKey });
  }
  const legacy = await import("./herdr-legacy-adapter.mjs");
  return legacy.executeLegacyHerdrRecycle(ctx, opts, { isHerdrPaneScreenClean, buildRecycleRestartArgs });
}
