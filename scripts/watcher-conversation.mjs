/**
 * Native Antigravity `ConversationService` mode (`--mode conversation`) for `mail-watcher.mjs`.
 *
 * Enforces anti-race pre-flight checks (`RUN_STATE_RUNNING` / `RUN_STATE_CANCELLING`),
 * stage-vs-create separation, idempotent anchor annotations (`needs-attention`),
 * rate limits, and fail-safe `ls_unavailable` / `--conversation-fallback-notify` behavior.
 */

import {
  createConversation,
  getConversation,
  isConversationBusy,
  listConversations,
  resolveConversationEnv,
  toWellFormedString,
  updateConversation,
} from "./conv-client.mjs";
import { sanitizeSingleLine } from "./mail-format.mjs";
import { buildDispatchPrompt, normalizeSeenIds, summarizeMessage } from "./watcher-args.mjs";
import { checkRateLimit, emitNotifyResult, saveWatcherState } from "./watcher-state.mjs";

export const DEFAULT_CLI_PROJECT_ID = "default-cli-project";
export const ATTENTION_TAG = "needs-attention";

const HIGH_IMPORTANCES = new Set(["high", "urgent"]);

function pushUniqueCapped(list, maxLen) {
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const clean = toWellFormedString(item).trim().slice(0, 64);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxLen) break;
  }
  return out;
}

export function buildConversationTitle(messages) {
  const first = Array.isArray(messages) ? messages[0] : null;
  const id = sanitizeSingleLine(first?.id ?? "?", 16);
  const subj = sanitizeSingleLine(first?.subject || "(no subject)", 64);
  const raw = `[#${id}] ${subj}`;
  return toWellFormedString(raw.length > 80 ? `${raw.slice(0, 77)}...` : raw);
}

export function buildConversationTags(config) {
  const base = Array.isArray(config?.conversationTags) ? config.conversationTags : [];
  const agent = typeof config?.agent === "string" ? config.agent : "";
  return pushUniqueCapped(["agent-mail", agent, ...base], 16);
}

export function validateTargetProjectId(projectId, allowDefaultProject = false) {
  const trimmed = String(projectId || "").trim();
  if (!trimmed) return { ok: false, reason: "missing_conversation_project_id" };
  if (trimmed === DEFAULT_CLI_PROJECT_ID && !allowDefaultProject) {
    return { ok: false, reason: "default_project_requires_opt_in" };
  }
  return { ok: true, projectId: trimmed };
}

function isUnackedHighPriority(msg) {
  const imp = String(msg?.importance || "").toLowerCase();
  if (!HIGH_IMPORTANCES.has(imp)) return false;
  return msg?.ack_required === true && !msg?.ack_ts;
}

export function isEscalationMessage(msg) {
  if (/\[blocked\]/i.test(String(msg?.subject || ""))) return true;
  return isUnackedHighPriority(msg);
}

function isSelfAuthored(msg, selfAgentLower) {
  const from = String(msg?.from || "")
    .trim()
    .toLowerCase();
  return Boolean(from) && from === selfAgentLower;
}

function isEligibleEscalation(msg, seen, selfAgentLower) {
  const id = String(msg?.id ?? "").trim();
  if (!id || seen.has(id)) return false;
  if (isSelfAuthored(msg, selfAgentLower)) return false;
  return isEscalationMessage(msg);
}

export function selectUnannotatedEscalations(messages, annotatedIds, selfAgentLower) {
  const seen = new Set(normalizeSeenIds(annotatedIds));
  const list = Array.isArray(messages) ? messages : [];
  return list.filter((msg) => isEligibleEscalation(msg, seen, selfAgentLower));
}

function buildBusyInfo(source, conv) {
  return {
    id: conv.id,
    source,
    runState: conv.state.runState,
    title: conv.annotations.title || conv.state.summary || "",
  };
}

function isNotFoundResponse(res) {
  return res.status === 404 || res.connectCode === "not_found";
}

async function inspectAnchorState(convOpts, anchorId) {
  if (!anchorId) return { ok: true, anchorConv: null, busy: null };
  const res = await getConversation(convOpts, anchorId);
  if (!res.ok) {
    if (isNotFoundResponse(res)) return { ok: true, anchorConv: null, anchorMissing: true, busy: null };
    return { ok: false, error: res.error, detail: res.detail || res.error };
  }
  const busy = isConversationBusy(res.conversation) ? buildBusyInfo("anchor", res.conversation) : null;
  return { ok: true, anchorConv: res.conversation, busy };
}

async function inspectProjectState(convOpts, projectId, agent) {
  if (!projectId) return { ok: true, busy: null };
  const tags = agent ? ["agent-mail", agent] : ["agent-mail"];
  const res = await listConversations(convOpts, { projectId, tags, pageSize: 50, includeArchived: false });
  if (!res.ok) return { ok: false, error: res.error, detail: res.detail || res.error };
  const active = res.conversations.find(isConversationBusy);
  return { ok: true, busy: active ? buildBusyInfo("project", active) : null };
}

export async function checkConversationBusy(convOpts, target) {
  const anchor = await inspectAnchorState(convOpts, target.anchorId);
  if (!anchor.ok) return anchor;
  if (anchor.busy) return { ok: true, busy: true, busyConversation: anchor.busy, anchorConv: anchor.anchorConv };

  const project = await inspectProjectState(convOpts, target.projectId, target.agent);
  if (!project.ok) return project;
  if (project.busy) return { ok: true, busy: true, busyConversation: project.busy, anchorConv: anchor.anchorConv };
  return { ok: true, busy: false, anchorConv: anchor.anchorConv, anchorMissing: anchor.anchorMissing === true };
}

function mergeAnnotationTags(existingTags, tagToAdd) {
  return pushUniqueCapped([...existingTags, tagToAdd], 32);
}

async function loadAnchorConv(convOpts, anchorId, existingConv) {
  if (existingConv) return { ok: true, conv: existingConv };
  const fetched = await getConversation(convOpts, anchorId);
  return fetched.ok ? { ok: true, conv: fetched.conversation } : { ok: false, error: fetched.error };
}

function isAlreadyAnnotated(conv) {
  return conv.annotations.starred && conv.annotations.tags.includes(ATTENTION_TAG);
}

export async function annotateAnchorConversation(convOpts, params) {
  const { anchorId, existingConv, dryRun } = params;
  if (!anchorId) return { attempted: false, status: "no_anchor" };

  const loaded = await loadAnchorConv(convOpts, anchorId, existingConv);
  if (!loaded.ok) return { attempted: true, ok: false, status: "anchor_fetch_failed", error: loaded.error };

  const mergedTags = mergeAnnotationTags(loaded.conv.annotations.tags, ATTENTION_TAG);
  if (isAlreadyAnnotated(loaded.conv)) {
    return { attempted: true, ok: true, status: "already_annotated", conversationId: anchorId, tags: mergedTags };
  }
  if (dryRun) {
    return {
      attempted: true,
      ok: true,
      status: "dry_run",
      conversationId: anchorId,
      patch: { starred: true, tags: mergedTags },
    };
  }

  const updated = await updateConversation(convOpts, anchorId, { starred: true, tags: mergedTags });
  if (!updated.ok) return { attempted: true, ok: false, status: "annotate_failed", error: updated.error };
  return {
    attempted: true,
    ok: true,
    status: "annotated",
    conversationId: anchorId,
    tags: updated.conversation.annotations.tags,
  };
}

export function resolveEffectiveEnvironmentId(config, effectiveProjectId) {
  if (!effectiveProjectId || !config.conversationEnvironmentId) return "";
  return effectiveProjectId === config.conversationProjectId ? config.conversationEnvironmentId : "";
}

function buildCreatePayload(config, opts, batch, projectId) {
  const model = opts.conversationModel || config.conversationModel;
  const environmentId = resolveEffectiveEnvironmentId(config, projectId);
  const payload = {
    title: buildConversationTitle(batch),
    model,
    tags: buildConversationTags(config),
    prompt: [{ text: buildDispatchPrompt(config, batch, opts) }],
  };
  if (projectId) payload.projectId = projectId;
  if (environmentId) payload.environmentId = environmentId;
  return payload;
}

function resolveConversationTargets(ctx) {
  return {
    projectId: ctx.opts.conversationProjectId || ctx.config.conversationProjectId,
    anchorId: ctx.opts.conversationAnchorId || ctx.config.conversationAnchorId,
    convOpts: {
      env: ctx.env,
      fetchImpl: ctx.deps.convFetchImpl ?? ctx.deps.fetchImpl,
      timeoutMs: ctx.opts.conversationTimeoutMs,
    },
  };
}

function buildDeferredResult(ctx, status, reason, extra = {}) {
  return {
    silent: false,
    status,
    output: {
      event: "agent_mail_conversation_deferred",
      reason,
      agent: ctx.config.agent,
      hubProject: ctx.config.hubProject,
      count: ctx.summaries.length,
      ...ctx.triageExtras,
      ...extra,
      messages: ctx.summaries,
    },
    exitCode: 0,
  };
}

async function handleLsUnavailable(ctx, error, detail) {
  if (ctx.opts.conversationFallbackNotify && ctx.batch.length > 0) {
    const fallback = await emitNotifyResult({ ...ctx, fresh: ctx.batch, seenList: ctx.activeSeenList });
    if (fallback.output) {
      fallback.output.conversationFallbackReason = error;
      Object.assign(fallback.output, ctx.triageExtras);
    }
    return fallback;
  }
  return buildDeferredResult(ctx, "conversation_deferred", "ls_unavailable", { error, detail: detail || error });
}

function shouldPersistAnnotation(ctx, annotation, escalations) {
  if (ctx.opts.dryRun || !annotation?.ok) return false;
  return escalations.length > 0;
}

function persistAnnotatedIdsIfNeeded(ctx, annotation, escalations) {
  if (!shouldPersistAnnotation(ctx, annotation, escalations)) return ctx.prevAnnotatedIds;
  const nextAnnotated = normalizeSeenIds([...ctx.prevAnnotatedIds, ...escalations.map((m) => String(m.id))]);
  saveWatcherState(ctx.statePath, ctx.prev, {
    seenIds: ctx.activeSeenList,
    annotatedIds: nextAnnotated,
    dispatchHistory: ctx.prevDispatches,
    lastPollTs: ctx.now,
  });
  return nextAnnotated;
}

async function maybeRunAnnotation(ctx, convOpts, anchorId, anchorConv) {
  const escalations = Array.isArray(ctx.escalations) ? ctx.escalations : [];
  if (!ctx.opts.conversationAnnotate || escalations.length === 0) {
    return { annotation: null, nextAnnotatedIds: ctx.prevAnnotatedIds };
  }
  const annotation = await annotateAnchorConversation(convOpts, {
    anchorId,
    existingConv: anchorConv,
    dryRun: ctx.opts.dryRun,
  });
  return { annotation, nextAnnotatedIds: persistAnnotatedIdsIfNeeded(ctx, annotation, escalations) };
}

export async function annotateOnEarlyTriage(ctx, earlyResult) {
  if (ctx.opts.mode !== "conversation" || !ctx.opts.conversationAnnotate) return earlyResult;
  if (!Array.isArray(ctx.escalations) || ctx.escalations.length === 0) return earlyResult;
  const { anchorId, convOpts } = resolveConversationTargets(ctx);
  if (!anchorId || !resolveConversationEnv(convOpts).ok) return earlyResult;

  const { annotation } = await maybeRunAnnotation({ ...ctx, activeSeenList: ctx.seenList }, convOpts, anchorId, null);
  if (annotation && earlyResult.output) earlyResult.output.annotation = annotation;
  return earlyResult;
}

function attachOptionalAnnotation(output, annotation) {
  if (annotation) output.annotation = annotation;
  return output;
}

function buildProjectConfigError(ctx, reason, annotation) {
  const output = attachOptionalAnnotation(
    {
      event: "agent_mail_conversation_failed",
      reason,
      agent: ctx.config.agent,
      hubProject: ctx.config.hubProject,
      messages: ctx.summaries,
    },
    annotation,
  );
  return { silent: false, status: "conversation_failed", output, exitCode: 1 };
}

function buildStagedResult(ctx, payload, annotation, busyInfo) {
  const output = attachOptionalAnnotation(
    {
      event: "agent_mail_conversation_staged",
      action: "stage",
      dryRun: ctx.opts.dryRun,
      agent: ctx.config.agent,
      hubProject: ctx.config.hubProject,
      preview: payload,
      ...ctx.triageExtras,
      messages: ctx.summaries,
    },
    annotation,
  );
  if (busyInfo) output.busyConversation = busyInfo;
  return { silent: false, status: "conversation_staged", output, exitCode: 0 };
}

function buildAnnotateOnlyResult(ctx, annotation) {
  const failed = Boolean(annotation?.attempted && !annotation?.ok);
  return {
    silent: false,
    status: failed ? "conversation_annotate_failed" : "conversation_annotated",
    output: {
      event: failed ? "agent_mail_conversation_annotate_failed" : "agent_mail_conversation_annotated",
      dryRun: ctx.opts.dryRun,
      agent: ctx.config.agent,
      hubProject: ctx.config.hubProject,
      annotation,
      messages: (ctx.escalations || []).map(summarizeMessage),
    },
    exitCode: failed ? 1 : 0,
  };
}

function buildDryRunCreateResult(ctx, payload, annotation) {
  const output = attachOptionalAnnotation(
    {
      event: "agent_mail_conversation_dry_run",
      action: "create",
      agent: ctx.config.agent,
      hubProject: ctx.config.hubProject,
      payload,
      ...ctx.triageExtras,
      messages: ctx.summaries,
    },
    annotation,
  );
  return { silent: false, status: "dry_run_conversation", output, exitCode: 0 };
}

function buildCreateFailureResult(ctx, created, annotation) {
  const output = attachOptionalAnnotation(
    {
      event: "agent_mail_conversation_failed",
      reason: created.error,
      detail: created.detail || created.error,
      agent: ctx.config.agent,
      hubProject: ctx.config.hubProject,
      ...ctx.triageExtras,
      messages: ctx.summaries,
    },
    annotation,
  );
  return { silent: false, status: "conversation_failed", output, exitCode: 1 };
}

function buildCreatedResult(ctx, payload, conv, annotation) {
  const output = attachOptionalAnnotation(
    {
      event: "agent_mail_conversation_created",
      action: "create",
      agent: ctx.config.agent,
      hubProject: ctx.config.hubProject,
      conversationId: conv.id,
      projectId: conv.metadata.projectId || payload.projectId || "",
      title: conv.annotations.title || payload.title,
      model: payload.model,
      tags: payload.tags,
      ...ctx.triageExtras,
      messages: ctx.summaries,
    },
    annotation,
  );
  return { silent: false, status: "conversation_created", output, exitCode: 0 };
}

async function executeCreateConversation(params) {
  const { ctx, convOpts, payload, annotation, nextAnnotatedIds } = params;
  if (ctx.opts.dryRun) return buildDryRunCreateResult(ctx, payload, annotation);

  const created = await createConversation(convOpts, payload);
  if (!created.ok) return buildCreateFailureResult(ctx, created, annotation);

  saveWatcherState(ctx.statePath, ctx.prev, {
    seenIds: ctx.nextSeen,
    annotatedIds: nextAnnotatedIds,
    dispatchHistory: [...ctx.prevDispatches, ctx.now],
    lastPollTs: ctx.now,
    lastDispatchTs: ctx.now,
  });
  return buildCreatedResult(ctx, payload, created.conversation, annotation);
}

function checkCreateGuards(ctx, projectId, annotation) {
  const rl = checkRateLimit({ ...ctx, cooldownMs: ctx.opts.cooldownMs, maxPerHour: ctx.opts.maxPerHour });
  if (rl.limited) {
    attachOptionalAnnotation(rl.result.output, annotation);
    return rl.result;
  }
  const validProj = validateTargetProjectId(projectId, ctx.opts.allowDefaultProject);
  return validProj.ok ? null : buildProjectConfigError(ctx, validProj.reason, annotation);
}

async function finalizeConversationAction(params) {
  const { ctx, convOpts, projectId, preflight, annotation, nextAnnotatedIds } = params;
  if (ctx.batch.length === 0) return buildAnnotateOnlyResult(ctx, annotation);

  const payload = buildCreatePayload(ctx.config, ctx.opts, ctx.batch, projectId);
  if (!ctx.opts.conversationCreate) {
    return buildStagedResult(ctx, payload, annotation, preflight.busy ? preflight.busyConversation : null);
  }

  const guardErr = checkCreateGuards(ctx, projectId, annotation);
  if (guardErr) return guardErr;
  if (preflight.busy) {
    const extra = attachOptionalAnnotation({ busyConversation: preflight.busyConversation }, annotation);
    return buildDeferredResult(ctx, "deferred_busy", "deferred_busy", extra);
  }
  return executeCreateConversation({ ctx, convOpts, payload, annotation, nextAnnotatedIds });
}

export async function runConversationMode(ctx) {
  const { projectId, anchorId, convOpts } = resolveConversationTargets(ctx);
  const envCheck = resolveConversationEnv(convOpts);
  if (!envCheck.ok) return handleLsUnavailable(ctx, envCheck.error, envCheck.error);

  const preflight = await checkConversationBusy(convOpts, { projectId, anchorId, agent: ctx.config.agent });
  if (!preflight.ok) return handleLsUnavailable(ctx, preflight.error, preflight.detail);

  const { annotation, nextAnnotatedIds } = await maybeRunAnnotation(ctx, convOpts, anchorId, preflight.anchorConv);
  return finalizeConversationAction({ ctx, convOpts, projectId, preflight, annotation, nextAnnotatedIds });
}
