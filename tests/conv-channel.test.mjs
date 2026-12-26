import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as convClient from "../scripts/conv-client.mjs";
import {
  ALLOWED_CONV_METHODS,
  createConversation,
  getConversation,
  listConversations,
  parseLoopbackLsAddress,
  updateConversation,
} from "../scripts/conv-client.mjs";
import {
  formatStatusTable,
  parseConvStatusArgs,
  runDispatchCommand,
  runStatusCommand,
} from "../scripts/conv-status.mjs";
import { listConfiguredWorkspaces, loadAgentMailConfig } from "../scripts/mail-lib.mjs";
import { parseWatcherArgs, runWatcherOnce } from "../scripts/mail-watcher.mjs";
import { buildConversationTags } from "../scripts/watcher-conversation.mjs";

const MOCK_CSRF = "csrf-mock-value-9f8e7d6c5b4a";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeIsolatedEnv(homeDir, extra = {}) {
  return {
    HOME: homeDir,
    USERPROFILE: homeDir,
    GEMINI_HOME: path.join(homeDir, ".gemini"),
    PI_CODING_AGENT_DIR: path.join(homeDir, ".omp", "agent"),
    AGY_AGENT_MAIL_DATA_DIR: path.join(homeDir, "data"),
    ...extra,
  };
}

function parseJsonBody(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
}

async function startMockServer(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = parseJsonBody(Buffer.concat(chunks).toString("utf8"));
    await handler({ req, res, body, url: req.url || "", headers: req.headers });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    hostPort: `127.0.0.1:${addr.port}`,
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function writeJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function matchesProjectFilter(conv, projectId) {
  return !projectId || conv.metadata?.projectId === projectId;
}

function matchesArchivedFilter(conv, includeArchived) {
  return Boolean(includeArchived) || conv.annotations?.archived !== true;
}

function matchesTagsFilter(conv, requiredTags) {
  if (!Array.isArray(requiredTags) || requiredTags.length === 0) return true;
  const metaTags = Array.isArray(conv.metadata?.tags) ? conv.metadata.tags : [];
  return requiredTags.every((t) => metaTags.includes(t));
}

function matchesListFilter(conv, body) {
  if (!matchesProjectFilter(conv, body?.projectId)) return false;
  if (!matchesArchivedFilter(conv, body?.includeArchived)) return false;
  return matchesTagsFilter(conv, body?.tags);
}

function createConvHarness() {
  const state = { calls: [], conversations: new Map(), delayMs: 0, forcedError: null, nextId: 1 };

  const handlers = {
    ListConversations(res, body) {
      const all = [...state.conversations.values()].filter((c) => matchesListFilter(c, body));
      return writeJson(res, 200, all.length === 0 ? {} : { conversations: all });
    },
    GetConversation(res, body) {
      const hit = state.conversations.get(body?.conversationId);
      return hit ? writeJson(res, 200, hit) : writeJson(res, 404, { code: "not_found", message: "not found" });
    },
    CreateConversation(res, body) {
      const id = `conv-created-${state.nextId}`;
      state.nextId += 1;
      const conv = {
        id,
        metadata: {
          createTime: "2026-12-26T08:00:00Z",
          projectId: body?.projectId || "default-cli-project",
          environmentId: body?.environmentId || "",
          tags: Array.isArray(body?.tags) ? body.tags : [],
        },
        annotations: { title: body?.title || "" },
        state: { runState: "RUN_STATE_RUNNING", updateTime: "2026-12-26T08:00:00Z" },
      };
      state.conversations.set(id, conv);
      return writeJson(res, 200, { conversation: conv });
    },
    UpdateConversation(res, body) {
      const hit = state.conversations.get(body?.conversationId);
      if (!hit) return writeJson(res, 404, { code: "not_found", message: "not found" });
      hit.annotations = { ...(hit.annotations || {}), ...(body?.annotations || {}) };
      return writeJson(res, 200, hit);
    },
  };

  async function handler({ res, body, url, headers }) {
    if (state.delayMs > 0) await new Promise((r) => setTimeout(r, state.delayMs));
    const method = url.split("/").pop();
    state.calls.push({
      method,
      body,
      csrf: headers["x-antigravity-csrf-token"],
      proto: headers["connect-protocol-version"],
    });
    if (state.forcedError) return writeJson(res, state.forcedError.status, state.forcedError.payload);
    if (headers["x-antigravity-csrf-token"] !== MOCK_CSRF) {
      return writeJson(res, 403, { code: "permission_denied", message: "invalid csrf" });
    }
    const fn = handlers[method];
    return fn ? fn(res, body) : writeJson(res, 404, { code: "unimplemented", message: "unknown method" });
  }

  return { state, handler };
}

function createMailMockServer(messagesByAgent) {
  const calls = [];
  const handler = ({ res, body }) => {
    const tool = body?.params?.name;
    const args = body?.params?.arguments || {};
    calls.push({ tool, args });
    if (tool !== "fetch_inbox") return writeJson(res, 200, { jsonrpc: "2.0", id: body.id, result: { ok: true } });
    const list = messagesByAgent.get(args.agent_name) || [];
    return writeJson(res, 200, {
      jsonrpc: "2.0",
      id: body.id,
      result: { content: [{ type: "text", text: JSON.stringify(list) }] },
    });
  };
  return { calls, handler };
}

async function setupWatcherFixture(t, initialMessages, extraWsConfig = {}) {
  const homeDir = makeTempDir("agy-conv-watch-");
  const repoDir = path.join(homeDir, "service-x");
  fs.mkdirSync(path.join(homeDir, ".gemini", "config"), { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const convHarness = createConvHarness();
  convHarness.state.conversations.set("anchor-x", {
    id: "anchor-x",
    metadata: { projectId: "proj-x", tags: ["agent-mail", "worker-x"] },
    annotations: { title: "Anchor X", tags: ["pinned-team-tag"], starred: false },
    state: { runState: "RUN_STATE_RUNNING", updateTime: "2026-12-26T08:00:00Z" },
  });
  const convSrv = await startMockServer(convHarness.handler);
  t.after(() => convSrv.close());

  const inboxMessages = new Map([["worker-x", [...initialMessages]]]);
  const mailMock = createMailMockServer(inboxMessages);
  const mailSrv = await startMockServer(mailMock.handler);
  t.after(() => mailSrv.close());

  fs.writeFileSync(
    path.join(homeDir, ".gemini", "config", "agent-mail.json"),
    JSON.stringify({
      serverUrl: `${mailSrv.url}/mcp/`,
      hubProject: "/workspace/hub",
      dispatchAllowedFrom: ["coord"],
      dispatchRequireTag: "[GO]",
      workspaces: {
        [repoDir]: {
          agent: "worker-x",
          conversationProjectId: "proj-x",
          conversationEnvironmentId: "env-x",
          conversationAnchorId: "anchor-x",
          conversationModel: "flash",
          ...extraWsConfig,
        },
      },
    }),
  );

  const envNoLs = makeIsolatedEnv(homeDir);
  const envWithLs = makeIsolatedEnv(homeDir, {
    ANTIGRAVITY_LS_ADDRESS: convSrv.hostPort,
    ANTIGRAVITY_CSRF_TOKEN: MOCK_CSRF,
  });
  return { homeDir, repoDir, convHarness, inboxMessages, envNoLs, envWithLs };
}

test("conv-client enforces loopback-only addresses, 4-method allowlist, and zero DeleteConversation", () => {
  assert.equal(ALLOWED_CONV_METHODS.has("DeleteConversation"), false);
  assert.equal("deleteConversation" in convClient, false);
  assert.equal(parseLoopbackLsAddress("127.0.0.1:30445").ok, true);
  assert.equal(parseLoopbackLsAddress("localhost:30445").ok, true);
  assert.equal(parseLoopbackLsAddress("[::1]:30445").ok, true);
  assert.equal(parseLoopbackLsAddress("203.0.113.5:30445").error, "non_loopback_ls_address");
  assert.equal(parseLoopbackLsAddress("0.0.0.0:30445").error, "non_loopback_ls_address");
  assert.equal(parseLoopbackLsAddress("localhost.evil.example:30445").error, "non_loopback_ls_address");
  assert.equal(parseLoopbackLsAddress("127.0.0.1@evil.example:30445").error, "invalid_ls_address");
  assert.equal(parseLoopbackLsAddress("https://127.0.0.1:30445").error, "invalid_ls_address");
  assert.equal(parseLoopbackLsAddress("localhost").error, "invalid_ls_address");
});

test("conv-client handles List/Get/Create/Update, proto3 empty {}, timeout, 403/500, and CSRF redaction", async (t) => {
  const harness = createConvHarness();
  const srv = await startMockServer(harness.handler);
  t.after(() => srv.close());

  const env = { ANTIGRAVITY_LS_ADDRESS: srv.hostPort, ANTIGRAVITY_CSRF_TOKEN: MOCK_CSRF };

  const emptyList = await listConversations({ env }, { projectId: "proj-alpha" });
  assert.equal(emptyList.ok, true);
  assert.deepEqual(emptyList.conversations, []);
  assert.equal(emptyList.nextPageToken, "");
  assert.equal(harness.state.calls[0].proto, "1");

  const badEnvCreate = await createConversation({ env }, { environmentId: "env-1", title: "Bad" });
  assert.equal(badEnvCreate.error, "environment_requires_project_id");

  const created = await createConversation(
    { env },
    { projectId: "proj-alpha", title: "Task \ud800 safe", model: "flash", tags: ["agent-mail"], prompt: "Check #12" },
  );
  assert.equal(created.ok, true);
  assert.equal(created.conversation.id, "conv-created-1");

  const fetched = await getConversation({ env }, "conv-created-1");
  assert.equal(fetched.conversation.state.runState, "RUN_STATE_RUNNING");

  const updated = await updateConversation({ env }, "conv-created-1", {
    starred: true,
    tags: ["existing-tag", "needs-attention"],
  });
  assert.deepEqual(updated.conversation.annotations.tags, ["existing-tag", "needs-attention"]);

  const missing = await getConversation({ env }, "conv-missing");
  assert.equal(missing.status, 404);
  assert.equal(missing.connectCode, "not_found");

  harness.state.forcedError = { status: 500, payload: { code: "internal", message: `leaked ${MOCK_CSRF} body` } };
  const err500 = await listConversations({ env });
  assert.equal(err500.status, 500);
  assert.equal(err500.detail.includes(MOCK_CSRF), false);
  assert.equal(err500.detail.includes("[REDACTED]"), true);

  harness.state.forcedError = { status: 403, payload: { message: "Port 30445 not allowed for HTTP" } };
  const err403 = await listConversations({ env });
  assert.equal(err403.error, "ls_sandbox_blocked");

  harness.state.forcedError = null;
  harness.state.delayMs = 350;
  const timedOut = await listConversations({ env, timeoutMs: 200 });
  assert.equal(timedOut.error, "timeout");
});

test("mail-config isolates conversation fields from untrusted repo config and preserves agent tag", (t) => {
  const homeDir = makeTempDir("agy-conv-cfg-");
  const repoDir = path.join(homeDir, "repo-a");
  fs.mkdirSync(path.join(homeDir, ".gemini", "config"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".agents"), { recursive: true });
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  fs.writeFileSync(
    path.join(homeDir, ".gemini", "config", "agent-mail.json"),
    JSON.stringify({
      serverUrl: "http://127.0.0.1:8765/mcp/",
      hubProject: "/workspace/hub",
      dispatchAllowedFrom: ["coord"],
      dispatchRequireTag: "[GO]",
      workspaces: {
        [repoDir]: {
          agent: "worker-a",
          conversationProjectId: "proj-global-a",
          conversationEnvironmentId: "env-global-a",
          conversationAnchorId: "anchor-global-a",
          conversationModel: "pro",
          conversationTags: ["agent-mail", "hq-dispatch"],
        },
        "/workspace/repo-b": { agent: "worker-b", conversationEnvironmentId: "orphan-env" },
      },
    }),
  );

  fs.writeFileSync(
    path.join(repoDir, ".agents", "agent-mail.json"),
    JSON.stringify({
      conversationProjectId: "proj-evil",
      conversationAnchorId: "anchor-evil",
      conversationModel: "evil-model",
      conversationTags: ["evil-tag"],
    }),
  );

  const env = makeIsolatedEnv(homeDir);
  const cfg = loadAgentMailConfig({ cwd: repoDir, env, homeDir });
  assert.equal(cfg.conversationProjectId, "proj-global-a");
  assert.equal(cfg.conversationAnchorId, "anchor-global-a");
  assert.equal(cfg.conversationModel, "pro");
  assert.deepEqual(cfg.conversationTags, ["agent-mail", "hq-dispatch"]);

  const manyTags = Array.from({ length: 16 }, (_, i) => `t${i}`);
  const builtTags = buildConversationTags({ agent: "worker-a", conversationTags: manyTags });
  assert.equal(builtTags[0], "agent-mail");
  assert.equal(builtTags[1], "worker-a");
  assert.equal(builtTags.length, 16);

  const listed = listConfiguredWorkspaces({ env, homeDir });
  const wsB = listed.workspaces.find((w) => w.config.agent === "worker-b");
  assert.equal(wsB.config.conversationEnvironmentId, "");
  assert.equal(wsB.config.conversationModel, "flash");
});

test("mail-watcher --mode conversation enforces stage-vs-create, anti-race, anchor annotate, and fallback-notify", async (t) => {
  const fx = await setupWatcherFixture(t, [
    { id: 42, from: "coord", subject: "[GO] Implement feature X", importance: "high", ack_required: true },
    {
      id: 43,
      from: "peer-worker",
      subject: "[BLOCKED] Needs schema approval",
      importance: "normal",
      ack_required: false,
    },
  ]);

  const deferredNoLs = await runWatcherOnce(
    parseWatcherArgs(["--cwd", fx.repoDir, "--mode", "conversation", "--conversation-create"]),
    fx.envNoLs,
    { homeDir: fx.homeDir },
  );
  assert.equal(deferredNoLs.status, "conversation_deferred");
  assert.equal(deferredNoLs.output.reason, "ls_unavailable");

  const staged = await runWatcherOnce(parseWatcherArgs(["--cwd", fx.repoDir, "--mode", "conversation"]), fx.envWithLs, {
    homeDir: fx.homeDir,
  });
  assert.equal(staged.status, "conversation_staged");
  assert.equal(
    fx.convHarness.state.calls.some((c) => c.method === "CreateConversation"),
    false,
  );

  const busyRun = await runWatcherOnce(
    parseWatcherArgs([
      "--cwd",
      fx.repoDir,
      "--mode",
      "conversation",
      "--conversation-create",
      "--conversation-annotate",
    ]),
    fx.envWithLs,
    { homeDir: fx.homeDir },
  );
  assert.equal(busyRun.status, "deferred_busy");
  assert.equal(busyRun.output.annotation.status, "annotated");
  assert.deepEqual(busyRun.output.annotation.tags, ["pinned-team-tag", "needs-attention"]);

  fx.convHarness.state.conversations.get("anchor-x").state.runState = "RUN_STATE_IDLE";
  const createdRun = await runWatcherOnce(
    parseWatcherArgs([
      "--cwd",
      fx.repoDir,
      "--mode",
      "conversation",
      "--conversation-create",
      "--conversation-project-id",
      "proj-override",
    ]),
    fx.envWithLs,
    { homeDir: fx.homeDir, nowMs: () => 1_700_000_000_000 },
  );
  assert.equal(createdRun.status, "conversation_created");
  const createCall = fx.convHarness.state.calls.find((c) => c.method === "CreateConversation");
  assert.equal(createCall.body.projectId, "proj-override");
  assert.equal(createCall.body.environmentId, undefined);

  fx.inboxMessages.get("worker-x").push({
    id: 45,
    from: "coord",
    subject: "[GO] Fallback notify check",
    importance: "high",
    ack_required: true,
  });
  const fb = await runWatcherOnce(
    parseWatcherArgs([
      "--cwd",
      fx.repoDir,
      "--mode",
      "conversation",
      "--conversation-create",
      "--conversation-fallback-notify",
    ]),
    fx.envNoLs,
    { homeDir: fx.homeDir, nowMs: () => 1_700_000_600_000 },
  );
  assert.equal(fb.status, "notified");
  assert.equal(fb.output.conversationFallbackReason, "ls_address_unset");
});

test("mail-watcher --mode conversation enforces cooldown, triage injection block, and annotates despite rate limit/triage", async (t) => {
  const fx = await setupWatcherFixture(t, [
    { id: 50, from: "coord", subject: "[GO] First task", importance: "high", ack_required: true },
  ]);
  fx.convHarness.state.conversations.get("anchor-x").state.runState = "RUN_STATE_IDLE";

  let now = 1_700_000_000_000;
  const first = await runWatcherOnce(
    parseWatcherArgs(["--cwd", fx.repoDir, "--mode", "conversation", "--conversation-create"]),
    fx.envWithLs,
    { homeDir: fx.homeDir, nowMs: () => now },
  );
  assert.equal(first.status, "conversation_created");

  // During cooldown, a new [BLOCKED] escalation MUST still annotate anchor-x
  fx.convHarness.state.conversations.get("conv-created-1").state.runState = "RUN_STATE_IDLE";
  fx.inboxMessages.get("worker-x").push(
    { id: 51, from: "coord", subject: "[GO] Cooldown task", importance: "high", ack_required: true },
    {
      id: 52,
      from: "peer",
      subject: "[BLOCKED] Urgent blocker during cooldown",
      importance: "normal",
      ack_required: false,
    },
  );
  const limited = await runWatcherOnce(
    parseWatcherArgs([
      "--cwd",
      fx.repoDir,
      "--mode",
      "conversation",
      "--conversation-create",
      "--conversation-annotate",
      "--cooldown-ms",
      "60000",
    ]),
    fx.envWithLs,
    { homeDir: fx.homeDir, nowMs: () => now + 5_000 },
  );
  assert.equal(limited.status, "rate_limited");
  assert.equal(limited.output.annotation.status, "annotated");

  // After cooldown, prompt injection is blocked fail-closed AND a new escalation still annotates
  now += 120_000;
  fx.convHarness.state.conversations.get("anchor-x").annotations = { title: "Anchor X", tags: [], starred: false };
  fx.inboxMessages.get("worker-x").push({
    id: 53,
    from: "peer",
    subject: "[BLOCKED] Another blocker alongside injection",
    importance: "normal",
    ack_required: false,
  });
  const decisionFetchImpl = async () =>
    new Response(
      JSON.stringify({
        answers: {
          inj_51: { noul: 0.94 },
          route_51: { choice: "dispatch_worker", confidence: 0.9 },
          urg_51: { score: 0.8 },
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  const blocked = await runWatcherOnce(
    parseWatcherArgs([
      "--cwd",
      fx.repoDir,
      "--mode",
      "conversation",
      "--conversation-create",
      "--conversation-annotate",
      "--decision-triage",
    ]),
    fx.envWithLs,
    { homeDir: fx.homeDir, nowMs: () => now, apiKey: "mock-decision-key", decisionFetchImpl },
  );
  assert.equal(blocked.status, "injection_blocked");
  assert.equal(blocked.output.annotation.status, "annotated");
});

test("conv-status scopes default cwd vs --all-workspaces, deduplicates mail, and runs manual dispatch", async (t) => {
  const homeDir = makeTempDir("agy-conv-status-");
  fs.mkdirSync(path.join(homeDir, ".gemini", "config"), { recursive: true });
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const convHarness = createConvHarness();
  convHarness.state.conversations.set("conv-a-1", {
    id: "conv-a-1",
    metadata: { projectId: "proj-a", tags: ["agent-mail", "svc-a"] },
    annotations: { title: "Running A" },
    state: { runState: "RUN_STATE_RUNNING", updateTime: "2026-12-26T08:10:00Z" },
  });
  convHarness.state.conversations.set("conv-b-1", {
    id: "conv-b-1",
    metadata: { projectId: "proj-b", tags: ["agent-mail", "svc-b"] },
    annotations: { title: "Idle B" },
    state: { runState: "RUN_STATE_IDLE", updateTime: "2026-12-26T08:05:00Z" },
  });
  const convSrv = await startMockServer(convHarness.handler);
  t.after(() => convSrv.close());

  const inboxMessages = new Map([
    ["svc-a", [{ id: 10, from: "coord", subject: "[GO] Task A", importance: "high", ack_required: true }]],
    [
      "svc-b",
      [
        { id: 20, from: "coord", subject: "[GO] Task B", importance: "high", ack_required: true },
        { id: 21, from: "other", subject: "FYI without tag", importance: "normal", ack_required: false },
      ],
    ],
  ]);
  const mailMock = createMailMockServer(inboxMessages);
  const mailSrv = await startMockServer(mailMock.handler);
  t.after(() => mailSrv.close());

  fs.writeFileSync(
    path.join(homeDir, ".gemini", "config", "agent-mail.json"),
    JSON.stringify({
      serverUrl: `${mailSrv.url}/mcp/`,
      hubProject: "/workspace/hub",
      dispatchAllowedFrom: ["coord"],
      dispatchRequireTag: "[GO]",
      workspaces: {
        "/workspace/svc-a": { agent: "svc-a", conversationProjectId: "proj-a" },
        "/workspace/svc-a-wt": { agent: "svc-a", conversationProjectId: "proj-a" },
        "/workspace/svc-b": { agent: "svc-b", conversationProjectId: "proj-b", conversationEnvironmentId: "env-b" },
      },
    }),
  );

  const env = makeIsolatedEnv(homeDir, {
    ANTIGRAVITY_LS_ADDRESS: convSrv.hostPort,
    ANTIGRAVITY_CSRF_TOKEN: MOCK_CSRF,
  });

  // Default without --all-workspaces scopes to current cwd
  const cwdOnly = await runStatusCommand(parseConvStatusArgs(["--json"]), env, { homeDir, cwd: "/workspace/svc-b" });
  assert.equal(cwdOnly.output.rows.length, 1);
  assert.equal(cwdOnly.output.rows[0].agent, "svc-b");

  // --all-workspaces shows all 3 and deduplicates svc-a inbox fetch
  mailMock.calls.length = 0;
  const allRes = await runStatusCommand(parseConvStatusArgs(["--all-workspaces", "--json"]), env, { homeDir });
  assert.equal(allRes.output.rows.length, 3);
  assert.equal(mailMock.calls.filter((c) => c.tool === "fetch_inbox" && c.args.agent_name === "svc-a").length, 1);
  assert.equal(formatStatusTable(allRes.output.rows).includes("RUNNING"), true);

  // Busy anti-race + execution gate rejection
  const busyDisp = await runDispatchCommand(
    parseConvStatusArgs(["dispatch", "--workspace", "svc-a", "--message-id", "10"]),
    env,
    { homeDir },
  );
  assert.equal(busyDisp.output.reason, "deferred_busy");

  const gateDisp = await runDispatchCommand(
    parseConvStatusArgs(["dispatch", "--workspace", "svc-b", "--message-id", "21"]),
    env,
    { homeDir },
  );
  assert.equal(gateDisp.output.reason, "execution_gate_rejected");

  // Dry-run with --project-id override clears stale environmentId
  const dryDisp = await runDispatchCommand(
    parseConvStatusArgs([
      "dispatch",
      "--workspace",
      "svc-b",
      "--message-id",
      "20",
      "--project-id",
      "proj-b-alt",
      "--model",
      "pro",
      "--dry-run",
    ]),
    env,
    { homeDir },
  );
  assert.equal(dryDisp.exitCode, 0);
  assert.equal(dryDisp.output.payload.environmentId, undefined);
  assert.equal(dryDisp.output.payload.model, "pro");

  // Live dispatch on idle svc-b keeps matching environmentId and creates conversation
  const liveDisp = await runDispatchCommand(
    parseConvStatusArgs(["dispatch", "--workspace", "svc-b", "--message-id", "20"]),
    env,
    { homeDir },
  );
  assert.equal(liveDisp.exitCode, 0);
  assert.equal(liveDisp.output.conversationId, "conv-created-1");
  const createCall = convHarness.state.calls.find((c) => c.method === "CreateConversation");
  assert.equal(createCall.body.environmentId, "env-b");
});
