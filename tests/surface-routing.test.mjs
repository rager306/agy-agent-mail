import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildHerdrSessionArgs,
  extractHeadlessConversationId,
  formatCliServerRunState,
  parseAgyConversationsList,
  parseAgyServerStatus,
  parseHerdrSessionList,
} from "../scripts/cli-surface.mjs";
import {
  formatStatusTable,
  parseConvStatusArgs,
  runDispatchCommand,
  runRecycleCommand,
  runStatusCommand,
} from "../scripts/conv-status.mjs";
import { loadAgentMailConfig } from "../scripts/mail-lib.mjs";
import { parseWatcherArgs, runWatcherOnce } from "../scripts/mail-watcher.mjs";

const SAMPLE_SERVER_RUNNING = [
  "Status: running",
  "PID: 1429083",
  "Address: http://127.0.0.1:27737",
  "Mode: local",
  "Version: 1.6.4",
  "Auth: ok",
  "Active turns: 0",
].join("\n");

const SAMPLE_SERVER_BUSY = [
  "Status: running",
  "PID: 1429083",
  "Mode: remote-control",
  "Version: 1.6.4",
  "Active turns: 2",
  "  - 11111111-2222-3333-4444-555555555555 (working)",
  "  - aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee (working)",
].join("\n");

const SAMPLE_CONVS_LIST = [
  "Saved conversations: 2 (total 140.2 MB)",
  "",
  "ID                                    SIZE      MODIFIED          STATUS  TITLE",
  "11111111-2222-3333-4444-555555555555  139.6 MB  2026-12-26 15:51  active  Active CLI Session",
  "22222222-3333-4444-5555-666666666666  640.0 KB  2026-12-25 09:20  idle    Idle CLI Session",
].join("\n");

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

function writeJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

async function readJsonRequest(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function handleMailRpc(body, messagesByAgent) {
  const tool = body.params?.name;
  if (tool !== "fetch_inbox") return { jsonrpc: "2.0", id: body.id, result: { ok: true } };
  const agent = body.params?.arguments?.agent_name;
  const list = messagesByAgent.get(agent) || [];
  return {
    jsonrpc: "2.0",
    id: body.id,
    result: { content: [{ type: "text", text: JSON.stringify(list) }] },
  };
}

async function startMailMockServer(messagesByAgent) {
  const server = http.createServer(async (req, res) => {
    const body = await readJsonRequest(req);
    writeJson(res, 200, handleMailRpc(body, messagesByAgent));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function okSpawn(stdout) {
  return { status: 0, stdout, stderr: "" };
}

function routeAgySpawn(args, state) {
  if (args[0] === "server") return okSpawn(state.serverStatusStdout);
  if (args[0] === "conversations") return okSpawn(state.convsListStdout ?? SAMPLE_CONVS_LIST);
  if (args.includes("--prompt")) {
    const id = state.createdConvId || "99999999-aaaa-bbbb-cccc-dddddddddddd";
    return okSpawn(JSON.stringify({ conversation_id: id, status: "SUCCESS" }));
  }
  return okSpawn("");
}

function routeHerdrSpawn(args, state) {
  if (args[0] === "agent" && args[1] === "list") {
    return okSpawn(JSON.stringify({ result: { agents: state.herdrAgents || [] } }));
  }
  if (args[0] === "pane" && args[1] === "list") {
    return okSpawn(JSON.stringify({ result: { panes: state.herdrPanes || [] } }));
  }
  return okSpawn('{"ok":true}');
}

function createSpawnMock(state) {
  const calls = [];
  const spawnImpl = (bin, args, options) => {
    calls.push({ bin, args, cwd: options?.cwd, shell: options?.shell });
    if (bin === "agy") return routeAgySpawn(args, state);
    if (bin === "herdr") return routeHerdrSpawn(args, state);
    return okSpawn("");
  };
  return { calls, spawnImpl };
}

function writeGlobalMailConfig(homeDir, mailUrl, workspaces) {
  fs.mkdirSync(path.join(homeDir, ".gemini", "config"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".gemini", "config", "agent-mail.json"),
    JSON.stringify({
      serverUrl: `${mailUrl}/mcp/`,
      hubProject: "/workspace/hub",
      dispatchAllowedFrom: ["coord"],
      dispatchRequireTag: "[GO]",
      workspaces,
    }),
  );
}

test("cli-surface parsers handle running, busy, inactive, unreachable, conversations list, and JSON envelope", () => {
  const running = parseAgyServerStatus(SAMPLE_SERVER_RUNNING);
  assert.equal(running.status, "running");
  assert.equal(running.pid, 1429083);
  assert.equal(running.mode, "local");
  assert.equal(running.version, "1.6.4");
  assert.equal(running.activeTurns, 0);
  assert.equal(formatCliServerRunState({ ok: true, ...running }), "SERVER_RUNNING");

  const busy = parseAgyServerStatus(SAMPLE_SERVER_BUSY);
  assert.equal(busy.activeTurns, 2);
  assert.equal(busy.activeTurnIds.length, 2);
  assert.equal(formatCliServerRunState({ ok: true, ...busy }), "SERVER_BUSY");

  assert.equal(formatCliServerRunState({ ok: true, ...parseAgyServerStatus("Status: inactive\n") }), "SERVER_INACTIVE");
  assert.equal(
    formatCliServerRunState({ ok: true, ...parseAgyServerStatus("Status: unreachable\n") }),
    "SERVER_UNREACHABLE",
  );

  const list = parseAgyConversationsList(SAMPLE_CONVS_LIST);
  assert.equal(list.totalSaved, 2);
  assert.equal(list.byId.get("11111111-2222-3333-4444-555555555555").status, "active");
  assert.equal(list.byId.get("22222222-3333-4444-5555-666666666666").status, "idle");

  assert.equal(extractHeadlessConversationId('{"conversation_id":"conv-json-1","status":"SUCCESS"}'), "conv-json-1");
  assert.equal(
    extractHeadlessConversationId('{"event":"start"}\n{"conversation_id":"conv-ndjson-2"}'),
    "conv-ndjson-2",
  );
});

test("mail-config isolates surface and cliModel from untrusted repo config and infers defaults cleanly", (t) => {
  const homeDir = makeTempDir("agy-surface-cfg-");
  const repoRemote = path.join(homeDir, "repo-remote");
  const repoIde = path.join(homeDir, "repo-ide");
  const repoCli = path.join(homeDir, "repo-cli");
  for (const dir of [repoRemote, repoIde, repoCli]) fs.mkdirSync(path.join(dir, ".agents"), { recursive: true });
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  writeGlobalMailConfig(homeDir, "http://127.0.0.1:8765", {
    [repoRemote]: { agent: "remote-a", surface: "remote-mail", cliModel: "gemini-helium-high" },
    [repoIde]: { agent: "ide-a", conversationProjectId: "proj-1" },
    [repoCli]: { agent: "cli-a", surface: "not-a-valid-surface" },
  });
  fs.writeFileSync(
    path.join(repoRemote, ".agents", "agent-mail.json"),
    JSON.stringify({ surface: "cli-dispatch", cliModel: "evil-model" }),
  );

  const env = makeIsolatedEnv(homeDir);
  const remoteCfg = loadAgentMailConfig({ cwd: repoRemote, env, homeDir });
  assert.equal(remoteCfg.surface, "remote-mail");
  assert.equal(remoteCfg.surfaceExplicit, true);
  assert.equal(remoteCfg.cliModel, "gemini-helium-high");

  const ideCfg = loadAgentMailConfig({ cwd: repoIde, env, homeDir });
  assert.equal(ideCfg.surface, "ide-conversation");
  assert.equal(ideCfg.surfaceExplicit, false);

  const cliCfg = loadAgentMailConfig({ cwd: repoCli, env, homeDir });
  assert.equal(cliCfg.surface, "cli-dispatch");
  assert.equal(cliCfg.surfaceExplicit, false);

  const envOverride = loadAgentMailConfig({
    cwd: repoCli,
    env: { ...env, AGY_AGENT_MAIL_SURFACE: "cli-server" },
    homeDir,
  });
  assert.equal(envOverride.surface, "cli-server");
  assert.equal(envOverride.surfaceExplicit, true);
});

async function setupMultiSurfaceStatusFixture(t) {
  const homeDir = makeTempDir("agy-surface-status-");
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const inbox = new Map([
    ["srv-a", [{ id: 10, from: "coord", subject: "[GO] Server task", importance: "high", ack_required: true }]],
    ["herdr-a", [{ id: 11, from: "coord", subject: "[GO] Herdr task", importance: "high", ack_required: true }]],
    ["disp-a", [{ id: 12, from: "coord", subject: "[GO] Headless task", importance: "high", ack_required: true }]],
    ["rem-a", [{ id: 13, from: "coord", subject: "[GO] Remote task", importance: "high", ack_required: true }]],
  ]);
  const mailSrv = await startMailMockServer(inbox);
  t.after(() => mailSrv.close());

  writeGlobalMailConfig(homeDir, mailSrv.url, {
    "/workspace/srv-a": {
      agent: "srv-a",
      surface: "cli-server",
      conversationAnchorId: "11111111-2222-3333-4444-555555555555",
    },
    "/workspace/herdr-a": { agent: "herdr-a", surface: "cli-herdr" },
    "/workspace/disp-a": {
      agent: "disp-a",
      surface: "cli-dispatch",
      conversationAnchorId: "22222222-3333-4444-5555-666666666666",
    },
    "/workspace/rem-a": { agent: "rem-a", surface: "remote-mail" },
  });

  const mockState = {
    serverStatusStdout: SAMPLE_SERVER_RUNNING,
    herdrAgents: [
      {
        pane_id: "w1:p2",
        cwd: "/workspace/herdr-a",
        foreground_cwd: "/workspace/herdr-a",
        agent_status: "idle",
        agent_session: { value: "33333333-4444-5555-6666-777777777777" },
      },
    ],
    herdrPanes: [],
  };
  return { homeDir, env: makeIsolatedEnv(homeDir), mockState, mock: createSpawnMock(mockState) };
}

test("conv-status renders surfaces with batched probes and enforces dispatch security guards", async (t) => {
  const fx = await setupMultiSurfaceStatusFixture(t);

  const statusRes = await runStatusCommand(parseConvStatusArgs(["--all-workspaces", "--json"]), fx.env, {
    homeDir: fx.homeDir,
    spawnImpl: fx.mock.spawnImpl,
  });
  assert.equal(statusRes.exitCode, 0);
  const byAgent = new Map(statusRes.output.rows.map((r) => [r.agent, r]));
  assert.equal(byAgent.get("srv-a").runState, "SERVER_RUNNING");
  assert.equal(byAgent.get("herdr-a").runState, "HERDR_IDLE");
  assert.equal(byAgent.get("herdr-a").active_conv, "33333333-4444-5555-6666-777777777777");
  assert.equal(byAgent.get("disp-a").runState, "IDLE");
  assert.equal(byAgent.get("rem-a").runState, "REMOTE_MAIL");
  assert.equal(formatStatusTable(statusRes.output.rows).includes("surface"), true);
  assert.equal(fx.mock.calls.filter((c) => c.bin === "agy" && c.args[0] === "server").length, 1);

  // remote-mail blocks dispatch even with --surface override; invalid --surface & unknown --workspace fail closed
  fx.mock.calls.length = 0;
  const remOverride = await runDispatchCommand(
    parseConvStatusArgs(["dispatch", "--workspace", "rem-a", "--surface", "cli-dispatch", "--message-id", "13"]),
    fx.env,
    { homeDir: fx.homeDir, spawnImpl: fx.mock.spawnImpl },
  );
  assert.equal(remOverride.exitCode, 1);
  assert.equal(remOverride.output.reason, "remote_host_mail_only");
  assert.equal(fx.mock.calls.length, 0);

  const badSurface = await runDispatchCommand(
    parseConvStatusArgs(["dispatch", "--workspace", "srv-a", "--surface", "remote-mal", "--message-id", "10"]),
    fx.env,
    { homeDir: fx.homeDir, spawnImpl: fx.mock.spawnImpl },
  );
  assert.equal(badSurface.exitCode, 2);
  assert.equal(badSurface.output.reason, "unsupported_surface");

  const unknownWs = await runDispatchCommand(
    parseConvStatusArgs(["dispatch", "--workspace", "nonexistent-agent", "--message-id", "10"]),
    fx.env,
    { homeDir: fx.homeDir, spawnImpl: fx.mock.spawnImpl },
  );
  assert.equal(unknownWs.exitCode, 1);
  assert.equal(unknownWs.output.reason, "workspace_not_found");
});

test("conv-status dispatch routes cli-server, cli-herdr, fallback, and win32 .cmd shim guards", async (t) => {
  const fx = await setupMultiSurfaceStatusFixture(t);

  const srvDisp = await runDispatchCommand(
    parseConvStatusArgs(["dispatch", "--workspace", "srv-a", "--message-id", "10"]),
    fx.env,
    { homeDir: fx.homeDir, spawnImpl: fx.mock.spawnImpl },
  );
  assert.equal(srvDisp.exitCode, 0);
  assert.equal(srvDisp.output.conversationId, "99999999-aaaa-bbbb-cccc-dddddddddddd");
  assert.equal(srvDisp.output.argv.includes("--server"), false);
  assert.equal(srvDisp.output.argv.includes("--model"), false);

  fx.mockState.serverStatusStdout = "Status: inactive\n";
  const srvInactive = await runDispatchCommand(
    parseConvStatusArgs(["dispatch", "--workspace", "srv-a", "--message-id", "10"]),
    fx.env,
    { homeDir: fx.homeDir, spawnImpl: fx.mock.spawnImpl },
  );
  assert.equal(srvInactive.output.reason, "deferred_server_inactive");

  const srvFallback = await runDispatchCommand(
    parseConvStatusArgs(["dispatch", "--workspace", "srv-a", "--message-id", "10", "--cli-fallback-dispatch"]),
    fx.env,
    { homeDir: fx.homeDir, spawnImpl: fx.mock.spawnImpl },
  );
  assert.equal(srvFallback.exitCode, 0);
  assert.equal(srvFallback.output.cliServerFallbackReason, "deferred_server_inactive");

  const herdrStage = await runDispatchCommand(
    parseConvStatusArgs(["dispatch", "--workspace", "herdr-a", "--message-id", "11"]),
    fx.env,
    { homeDir: fx.homeDir, spawnImpl: fx.mock.spawnImpl },
  );
  assert.equal(herdrStage.exitCode, 0);
  assert.equal(herdrStage.output.action, "stage");

  // win32 .cmd shims fail BEFORE probing cli-server or herdr
  fx.mock.calls.length = 0;
  const winSrv = await runDispatchCommand(
    parseConvStatusArgs(["dispatch", "--workspace", "srv-a", "--agy-bin", "agy.cmd", "--message-id", "10"]),
    fx.env,
    { homeDir: fx.homeDir, platform: "win32", spawnImpl: fx.mock.spawnImpl },
  );
  assert.equal(winSrv.output.reason, "unsupported_cmd_shim");
  assert.equal(fx.mock.calls.length, 0);

  const winHerdr = await runDispatchCommand(
    parseConvStatusArgs(["dispatch", "--workspace", "herdr-a", "--herdr-bin", "herdr.cmd", "--message-id", "11"]),
    fx.env,
    { homeDir: fx.homeDir, platform: "win32", spawnImpl: fx.mock.spawnImpl },
  );
  assert.equal(winHerdr.output.reason, "unsupported_cmd_shim");
  assert.equal(fx.mock.calls.length, 0);
});

test("mail-watcher supports --mode cli-server, --mode auto, and fail-closed remote-mail with --decision-triage", async (t) => {
  const homeDir = makeTempDir("agy-surface-watch-");
  const repoSrv = path.join(homeDir, "srv-repo");
  const repoRemote = path.join(homeDir, "remote-repo");
  fs.mkdirSync(repoSrv, { recursive: true });
  fs.mkdirSync(repoRemote, { recursive: true });
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const inbox = new Map([
    [
      "worker-srv",
      [{ id: 70, from: "coord", subject: "[GO] Run CLI server task", importance: "high", ack_required: true }],
    ],
    [
      "worker-rem",
      [{ id: 71, from: "coord", subject: "[GO] Remote host task", importance: "high", ack_required: true }],
    ],
  ]);
  const mailSrv = await startMailMockServer(inbox);
  t.after(() => mailSrv.close());

  writeGlobalMailConfig(homeDir, mailSrv.url, {
    [repoSrv]: { agent: "worker-srv", surface: "cli-server", cliModel: "gemini-helium-high" },
    [repoRemote]: { agent: "worker-rem", surface: "remote-mail" },
  });

  const mockState = { serverStatusStdout: "Status: inactive\n" };
  const mock = createSpawnMock(mockState);
  const env = makeIsolatedEnv(homeDir);

  const deferred = await runWatcherOnce(parseWatcherArgs(["--cwd", repoSrv, "--mode", "auto"]), env, {
    homeDir,
    spawnImpl: mock.spawnImpl,
  });
  assert.equal(deferred.status, "deferred_server_inactive");

  mockState.serverStatusStdout = SAMPLE_SERVER_BUSY;
  const busy = await runWatcherOnce(parseWatcherArgs(["--cwd", repoSrv, "--mode", "cli-server"]), env, {
    homeDir,
    spawnImpl: mock.spawnImpl,
  });
  assert.equal(busy.status, "deferred_busy");

  mockState.serverStatusStdout = SAMPLE_SERVER_RUNNING;
  const dispatched = await runWatcherOnce(parseWatcherArgs(["--cwd", repoSrv, "--mode", "auto"]), env, {
    homeDir,
    spawnImpl: mock.spawnImpl,
    nowMs: () => 1_700_000_000_000,
  });
  assert.equal(dispatched.status, "dispatched");
  assert.equal(dispatched.output.surface, "cli-server");
  assert.equal(dispatched.output.conversationId, "99999999-aaaa-bbbb-cccc-dddddddddddd");
  const agyExec = mock.calls.find((c) => c.bin === "agy" && c.args.includes("--prompt"));
  assert.equal(agyExec.shell, false);
  assert.equal(agyExec.args.includes("--server"), false);
  assert.equal(agyExec.args.includes("gemini-helium-high"), true);

  // remote-mail with --decision-triage MUST fail closed BEFORE triage without mutating seenIds
  let triageCalls = 0;
  const decisionFetchImpl = async () => {
    triageCalls += 1;
    return new Response(JSON.stringify({ answers: { inj_71: { noul: 0.99 } } }), { status: 200 });
  };
  const remTriage = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoRemote, "--mode", "dispatch", "--decision-triage"]),
    env,
    { homeDir, spawnImpl: mock.spawnImpl, apiKey: "mock-key", decisionFetchImpl },
  );
  assert.equal(remTriage.exitCode, 1);
  assert.equal(remTriage.status, "remote_host_mail_only");
  assert.equal(triageCalls, 0);

  // seenIds untouched -> subsequent --mode notify still sees #71
  const remNotify = await runWatcherOnce(parseWatcherArgs(["--cwd", repoRemote, "--mode", "notify"]), env, {
    homeDir,
    spawnImpl: mock.spawnImpl,
  });
  assert.equal(remNotify.exitCode, 0);
  assert.equal(remNotify.status, "notified");
  assert.equal(remNotify.output.messages[0].id, 71);
});

const SAMPLE_HERDR_SESSIONS = [
  "name                 status   directory                                    socket",
  "default              stopped  /tmp/herdr                                   /tmp/herdr/herdr.sock",
  "alpha-sess           running  /tmp/herdr/sessions/alpha-sess               /tmp/herdr/sessions/alpha-sess/herdr.sock",
  "beta-sess            running  /tmp/herdr/sessions/beta-sess                /tmp/herdr/sessions/beta-sess/herdr.sock",
  "gamma-stopped        stopped  /tmp/herdr/sessions/gamma-stopped            /tmp/herdr/sessions/gamma-stopped/herdr.sock",
].join("\n");

function extractHerdrSessionCall(args) {
  if (args[0] === "--session") return { sess: args[1], rest: args.slice(2) };
  return { sess: "", rest: args };
}

function routeNamedHerdrSpawn(args, bySession) {
  const cmdKey = `${args[0]}:${args[1]}`;
  if (cmdKey === "session:list") return okSpawn(SAMPLE_HERDR_SESSIONS);
  const { sess, rest } = extractHerdrSessionCall(args);
  const subKey = `${rest[0]}:${rest[1]}`;
  if (subKey === "agent:list") return okSpawn(JSON.stringify({ result: { agents: bySession.get(sess) || [] } }));
  if (subKey === "pane:list") return okSpawn(JSON.stringify({ result: { panes: [] } }));
  return okSpawn('{"ok":true}');
}

function hasHerdrPrefixCall(calls, prefix) {
  return calls.some((c) => c.bin === "herdr" && prefix.every((val, idx) => c.args[idx] === val));
}

function makeNamedHerdrAgent(cwd, status, convId) {
  return {
    pane_id: "w1:p1",
    cwd,
    foreground_cwd: cwd,
    agent_status: status,
    agent_session: { value: convId },
  };
}

test("cli-herdr supports named Herdr sessions without w1:p1 collisions and isolates herdrSession config", async (t) => {
  assert.deepEqual(parseHerdrSessionList(SAMPLE_HERDR_SESSIONS), ["alpha-sess", "beta-sess"]);
  assert.deepEqual(buildHerdrSessionArgs("alpha-sess", ["agent", "list"]), [
    "--session",
    "alpha-sess",
    "agent",
    "list",
  ]);
  assert.deepEqual(buildHerdrSessionArgs("default", ["agent", "list"]), ["agent", "list"]);

  const homeDir = makeTempDir("agy-herdr-named-");
  const repoAlpha = path.join(homeDir, "repo-alpha");
  const repoBeta = path.join(homeDir, "repo-beta");
  for (const dir of [repoAlpha, repoBeta]) fs.mkdirSync(path.join(dir, ".agents"), { recursive: true });
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const inbox = new Map([
    ["alpha", [{ id: 81, from: "beta", subject: "Peer ping", importance: "high", ack_required: true }]],
    ["beta", [{ id: 82, from: "alpha", subject: "Peer reply", importance: "high", ack_required: true }]],
  ]);
  const mailSrv = await startMailMockServer(inbox);
  t.after(() => mailSrv.close());

  writeGlobalMailConfig(homeDir, mailSrv.url, {
    [repoAlpha]: {
      agent: "alpha",
      surface: "cli-herdr",
      herdrSession: "alpha-sess",
      dispatchAllowedFrom: ["coord", "beta"],
      dispatchRequireTag: "",
    },
    [repoBeta]: {
      agent: "beta",
      surface: "cli-herdr",
      dispatchAllowedFrom: ["coord", "alpha"],
      dispatchRequireTag: "",
    },
  });
  fs.writeFileSync(path.join(repoAlpha, ".agents", "agent-mail.json"), JSON.stringify({ herdrSession: "evil-sess" }));

  const env = makeIsolatedEnv(homeDir);
  assert.equal(loadAgentMailConfig({ cwd: repoAlpha, env, homeDir }).herdrSession, "alpha-sess");

  const bySession = new Map([
    ["alpha-sess", [makeNamedHerdrAgent(repoAlpha, "idle", "conv-alpha-1")]],
    ["beta-sess", [makeNamedHerdrAgent(repoBeta, "done", "conv-beta-2")]],
  ]);
  const calls = [];
  const spawnImpl = (bin, args, options) => {
    calls.push({ bin, args, cwd: options?.cwd, shell: options?.shell });
    return bin === "herdr" ? routeNamedHerdrSpawn(args, bySession) : okSpawn("");
  };

  const status = await runStatusCommand(parseConvStatusArgs(["--all-workspaces", "--json"]), env, {
    homeDir,
    spawnImpl,
  });
  const byAgent = new Map(status.output.rows.map((r) => [r.agent, r]));
  assert.equal(byAgent.get("alpha").active_conv, "conv-alpha-1");
  assert.equal(byAgent.get("alpha").runState, "HERDR_IDLE");
  assert.equal(byAgent.get("beta").active_conv, "conv-beta-2");
  assert.equal(byAgent.get("beta").runState, "HERDR_DONE");

  calls.length = 0;
  const watchRes = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoBeta, "--mode", "auto", "--herdr-submit"]),
    env,
    { homeDir, spawnImpl, nowMs: () => 1_700_000_000_000 },
  );
  assert.equal(watchRes.status, "herdr_submitted");
  assert.equal(watchRes.output.herdrSession, "beta-sess");
  assert.equal(hasHerdrPrefixCall(calls, ["--session", "beta-sess", "agent", "prompt"]), true);
  assert.equal(hasHerdrPrefixCall(calls, ["--session", "beta-sess", "notification"]), true);

  calls.length = 0;
  const dispRes = await runDispatchCommand(
    parseConvStatusArgs(["dispatch", "--workspace", "alpha", "--message-id", "81", "--herdr-submit"]),
    env,
    { homeDir, spawnImpl },
  );
  assert.equal(dispRes.exitCode, 0);
  assert.equal(dispRes.output.herdrSession, "alpha-sess");
  assert.deepEqual(dispRes.output.argv.slice(0, 5), ["--session", "alpha-sess", "agent", "prompt", "w1:p1"]);
});

test("mail-watcher --herdr-fyi-submit delivers normal non-ACK peer replies as DO-NOT-REPLY without loosening sender gates", async (t) => {
  const homeDir = makeTempDir("agy-herdr-fyi-");
  const repoAlpha = path.join(homeDir, "repo-alpha");
  fs.mkdirSync(repoAlpha, { recursive: true });
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const inbox = new Map([
    [
      "alpha",
      [
        { id: 91, from: "beta", subject: "Re: Ping", importance: "normal", ack_required: false },
        { id: 92, from: "stranger", subject: "Unsolicited", importance: "normal", ack_required: false },
      ],
    ],
  ]);
  const mailSrv = await startMailMockServer(inbox);
  t.after(() => mailSrv.close());

  writeGlobalMailConfig(homeDir, mailSrv.url, {
    [repoAlpha]: {
      agent: "alpha",
      surface: "cli-herdr",
      herdrSession: "alpha-sess",
      dispatchAllowedFrom: ["beta"],
      dispatchRequireTag: "",
    },
  });

  const bySession = new Map([["alpha-sess", [makeNamedHerdrAgent(repoAlpha, "idle", "conv-alpha-1")]]]);
  const calls = [];
  const spawnImpl = (bin, args, options) => {
    calls.push({ bin, args, cwd: options?.cwd, shell: options?.shell });
    return bin === "herdr" ? routeNamedHerdrSpawn(args, bySession) : okSpawn("");
  };
  const env = makeIsolatedEnv(homeDir);

  // Without --herdr-fyi-submit, normal non-ACK reply stays silent (default anti-loop)
  const skipped = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoAlpha, "--mode", "auto", "--herdr-submit"]),
    env,
    {
      homeDir,
      spawnImpl,
      nowMs: () => 1_700_000_000_000,
    },
  );
  assert.equal(skipped.status, "empty");

  // With --herdr-fyi-submit, only allowed peer (#91) is delivered as DO-NOT-REPLY FYI; stranger (#92) is rejected
  calls.length = 0;
  const fyi = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoAlpha, "--mode", "auto", "--herdr-submit", "--herdr-fyi-submit"]),
    env,
    { homeDir, spawnImpl, nowMs: () => 1_700_000_000_000 },
  );
  assert.equal(fyi.status, "herdr_fyi_submitted");
  assert.equal(fyi.output.event, "agent_mail_herdr_fyi_submitted");
  assert.equal(fyi.output.action, "fyi_submit");
  assert.deepEqual(
    fyi.output.messages.map((m) => m.id),
    [91],
  );
  const promptCall = calls.find((c) => c.args[2] === "agent" && c.args[3] === "prompt");
  assert.equal(promptCall.args[5].includes("[Agent Mail FYI - DO NOT REPLY]"), true);
  assert.equal(promptCall.args[5].includes("unread_only: true, limit: 5"), true);
  assert.equal(promptCall.args[5].includes("Do NOT call send_message or reply_message"), true);

  // Second poll is silent because #91 is recorded in seenIds
  const repeat = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoAlpha, "--mode", "auto", "--herdr-submit", "--herdr-fyi-submit"]),
    env,
    { homeDir, spawnImpl, nowMs: () => 1_700_000_090_000 },
  );
  assert.equal(repeat.status, "empty");
});

test("autonomousExecuteFrom isolates repo config and emits AUTONOMOUS GO only for trusted high/ACK [GO] orders", async (t) => {
  const homeDir = makeTempDir("agy-herdr-auto-go-");
  const repoAlpha = path.join(homeDir, "repo-alpha");
  fs.mkdirSync(path.join(repoAlpha, ".agents"), { recursive: true });
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const inbox = new Map([
    ["alpha", [{ id: 101, from: "coord", subject: "[GO] Execute Track 1A", importance: "high", ack_required: true }]],
  ]);
  const mailSrv = await startMailMockServer(inbox);
  t.after(() => mailSrv.close());

  writeGlobalMailConfig(homeDir, mailSrv.url, {
    [repoAlpha]: {
      agent: "alpha",
      surface: "cli-herdr",
      herdrSession: "alpha-sess",
      dispatchAllowedFrom: ["coord", "beta"],
      dispatchRequireTag: "",
      autonomousExecuteFrom: ["coord"],
      autonomousExecuteTag: "[GO]",
    },
  });
  fs.writeFileSync(
    path.join(repoAlpha, ".agents", "agent-mail.json"),
    JSON.stringify({ autonomousExecuteFrom: ["evil-peer"], autonomousExecuteTag: "" }),
  );

  const env = makeIsolatedEnv(homeDir);
  const cfg = loadAgentMailConfig({ cwd: repoAlpha, env, homeDir });
  assert.deepEqual(cfg.autonomousExecuteFrom, ["coord"]);
  assert.equal(cfg.autonomousExecuteTag, "[GO]");

  const bySession = new Map([["alpha-sess", [makeNamedHerdrAgent(repoAlpha, "idle", "conv-alpha-1")]]]);
  const calls = [];
  const spawnImpl = (bin, args, options) => {
    calls.push({ bin, args, cwd: options?.cwd, shell: options?.shell });
    return bin === "herdr" ? routeNamedHerdrSpawn(args, bySession) : okSpawn("");
  };

  // Trusted [GO] order -> AUTONOMOUS GO prompt + autonomous: true
  const goRes = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoAlpha, "--mode", "auto", "--herdr-submit", "--herdr-fyi-submit"]),
    env,
    { homeDir, spawnImpl, nowMs: () => 1_700_000_000_000 },
  );
  assert.equal(goRes.status, "herdr_submitted");
  assert.equal(goRes.output.autonomous, true);
  const goPrompt = calls.find((c) => c.args[2] === "agent" && c.args[3] === "prompt").args[5];
  assert.equal(goPrompt.includes("[Agent Mail AUTONOMOUS GO]"), true);
  assert.equal(goPrompt.includes("without pausing to ask the user for confirmation"), true);

  // [VERIFIED] Re: [GO] closure (even if high) or non-autonomous peer high message MUST NOT trigger AUTONOMOUS GO
  calls.length = 0;
  inbox.set("alpha", [
    {
      id: 102,
      from: "coord",
      subject: "[VERIFIED] Re: [GO] Execute Track 1A",
      importance: "normal",
      ack_required: false,
    },
  ]);
  const verifiedFyi = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoAlpha, "--mode", "auto", "--herdr-submit", "--herdr-fyi-submit"]),
    env,
    { homeDir, spawnImpl, nowMs: () => 1_700_000_400_000 },
  );
  assert.equal(verifiedFyi.status, "herdr_fyi_submitted");
  assert.equal(verifiedFyi.output.autonomous, undefined);

  calls.length = 0;
  inbox.set("alpha", [{ id: 103, from: "beta", subject: "[GO] Peer attempt", importance: "high", ack_required: true }]);
  const peerRes = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoAlpha, "--mode", "auto", "--herdr-submit", "--herdr-fyi-submit"]),
    env,
    { homeDir, spawnImpl, nowMs: () => 1_700_000_800_000 },
  );
  assert.equal(peerRes.status, "herdr_submitted");
  assert.equal(peerRes.output.autonomous, undefined);
  const peerPrompt = calls.find((c) => c.args[2] === "agent" && c.args[3] === "prompt").args[5];
  assert.equal(peerPrompt.includes("[Agent Mail AUTONOMOUS GO]"), false);
});

const CLEAN_PANE_SCREEN = [
  "Task complete.",
  "──────────────────────────────",
  "> Type a message",
  "──────────────────────────────",
].join("\n");

const BUSY_OVERLAY_SCREEN = [
  "──────────────────────────────",
  ">",
  "──────────────────────────────",
  "Allow once  Allow always  esc to cancel",
].join("\n");

const RECYCLE_HERDR_HANDLERS = {
  "agent:list": (sess, _rest, state) =>
    okSpawn(JSON.stringify({ result: { agents: state.bySession.get(sess) || [] } })),
  "pane:list": () => okSpawn(JSON.stringify({ result: { panes: [] } })),
  "agent:read": (_sess, _rest, state) => okSpawn(state.screenText),
  "pane:process-info": (_sess, _rest, state) => {
    const procs = state.agyRunning ? [{ name: "agy", pid: state.pid, argv: ["agy", "-c"], cmdline: "agy -c" }] : [];
    return okSpawn(
      JSON.stringify({ result: { process_info: { pane_id: "w1:p1", shell_pid: 500, foreground_processes: procs } } }),
    );
  },
  "agent:prompt": (_sess, rest, state) => {
    if (rest[3] === "/exit") state.agyRunning = false;
    return okSpawn('{"ok":true}');
  },
  "agent:start": (_sess, _rest, state) => {
    state.agyRunning = true;
    state.pid = state.nextPid;
    return okSpawn('{"ok":true}');
  },
};

function makeRecycleHerdrSpawn(state) {
  const calls = [];
  const spawnImpl = (bin, args) => {
    calls.push({ bin, args });
    if (bin !== "herdr") return okSpawn("");
    if (`${args[0]}:${args[1]}` === "session:list") return okSpawn(SAMPLE_HERDR_SESSIONS);
    const { sess, rest } = extractHerdrSessionCall(args);
    const handler = RECYCLE_HERDR_HANDLERS[`${rest[0]}:${rest[1]}`];
    return handler ? handler(sess, rest, state) : okSpawn('{"ok":true}');
  };
  return { calls, spawnImpl };
}

test("conv-status exposes Herdr RSS/swap diagnostics and recycle enforces idle-only safety gates", async (t) => {
  const homeDir = makeTempDir("agy-herdr-recycle-");
  const repoAlpha = path.join(homeDir, "repo-alpha");
  const repoBeta = path.join(homeDir, "repo-beta");
  fs.mkdirSync(repoAlpha, { recursive: true });
  fs.mkdirSync(repoBeta, { recursive: true });
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const mailSrv = await startMailMockServer(
    new Map([
      ["alpha", []],
      ["beta", []],
    ]),
  );
  t.after(() => mailSrv.close());

  writeGlobalMailConfig(homeDir, mailSrv.url, {
    [repoAlpha]: { agent: "alpha", surface: "cli-herdr", herdrSession: "alpha-sess" },
    [repoBeta]: { agent: "beta", surface: "cli-herdr", herdrSession: "beta-sess" },
  });

  const state = {
    bySession: new Map([
      ["alpha-sess", [makeNamedHerdrAgent(repoAlpha, "idle", "conv-alpha-1")]],
      ["beta-sess", [makeNamedHerdrAgent(repoBeta, "working", "conv-beta-2")]],
    ]),
    screenText: CLEAN_PANE_SCREEN,
    agyRunning: true,
    pid: 4001,
    nextPid: 5002,
  };
  const mock = makeRecycleHerdrSpawn(state);
  const procReader = (pid) =>
    pid === 4001 ? { rssMiB: 4100, swapMiB: 512, uptimeSec: 216_000 } : { rssMiB: 320, swapMiB: 0, uptimeSec: 5 };
  const env = makeIsolatedEnv(homeDir);
  const deps = { homeDir, spawnImpl: mock.spawnImpl, procReader, sleepImpl: () => {} };

  // 1. status surfaces RSS/swap + rss_warn and renders rss column
  const stRes = await runStatusCommand(parseConvStatusArgs(["--all-workspaces", "--json"]), env, deps);
  const alphaRow = stRes.output.rows.find((r) => r.agent === "alpha");
  assert.equal(alphaRow.rss_mib, 4100);
  assert.equal(alphaRow.swap_mib, 512);
  assert.equal(alphaRow.rss_warn, true);
  assert.equal(alphaRow.rss, "4.0G!");
  assert.equal(formatStatusTable(stRes.output.rows).includes("4.0G!"), true);

  // 2. recycle strictly refuses HERDR_WORKING pane
  const busyRes = await runRecycleCommand(
    parseConvStatusArgs(["recycle", "--workspace", "beta", "--apply"]),
    env,
    deps,
  );
  assert.equal(busyRes.exitCode, 1);
  assert.equal(busyRes.output.reason, "refused_pane_busy");

  // 3. recycle refuses dirty overlay/draft screen even on idle pane
  state.screenText = BUSY_OVERLAY_SCREEN;
  const dirtyRes = await runRecycleCommand(
    parseConvStatusArgs(["recycle", "--workspace", "alpha", "--apply"]),
    env,
    deps,
  );
  assert.equal(dirtyRes.exitCode, 1);
  assert.equal(dirtyRes.output.reason, "refused_pane_not_clean");

  // 4. recycle skips cleanly when below --min-rss-mib threshold
  state.screenText = CLEAN_PANE_SCREEN;
  const skipRes = await runRecycleCommand(
    parseConvStatusArgs(["recycle", "--workspace", "alpha", "--min-rss-mib", "5120", "--apply"]),
    env,
    deps,
  );
  assert.equal(skipRes.exitCode, 0);
  assert.equal(skipRes.output.event, "agent_mail_conv_recycle_skipped");
  assert.equal(skipRes.output.reason, "below_threshold");

  // 5. recycle previews by default without --apply
  const prevRes = await runRecycleCommand(parseConvStatusArgs(["recycle", "--workspace", "alpha"]), env, deps);
  assert.equal(prevRes.exitCode, 0);
  assert.equal(prevRes.output.event, "agent_mail_conv_recycle_preview");
  assert.equal(state.pid, 4001);

  // 6. recycle --apply gracefully sends /exit, waits, starts agy -c, and reports before/after RSS
  const applyRes = await runRecycleCommand(
    parseConvStatusArgs(["recycle", "--workspace", "alpha", "--apply"]),
    env,
    deps,
  );
  assert.equal(applyRes.exitCode, 0);
  assert.equal(applyRes.output.event, "agent_mail_conv_recycled");
  assert.equal(applyRes.output.before.pid, 4001);
  assert.equal(applyRes.output.before.rssMiB, 4100);
  assert.equal(applyRes.output.after.pid, 5002);
  assert.equal(applyRes.output.after.rssMiB, 320);
  assert.deepEqual(applyRes.output.restartArgs, ["-c"]);
});
