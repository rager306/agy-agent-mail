import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { parseInformerArgs, rotateShadowLogIfNeeded, runHcInformer } from "../scripts/hc-informer.mjs";

function makeTempConfig(homeDir) {
  const cfgPath = path.join(homeDir, ".gemini", "config", "agent-mail.json");
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      serverUrl: "http://127.0.0.1:8765/mcp/",
      hubProject: "/workspace/hub",
      dispatchAllowedFrom: ["coordinator"],
      dispatchRequireTag: "[GO]",
      workspaces: {
        "/workspace/worker-a": {
          agent: "worker-a",
          surface: "cli-hc",
          hcTerminalName: "worker-a",
        },
      },
    }),
  );
  return cfgPath;
}

function createFakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    child.stdout.end();
    child.emit("close", 0, "SIGTERM");
  };
  return child;
}

function makeMcpFetch(getMessages) {
  return async () => {
    const msgs = await getMessages();
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: { messages: msgs } } }),
    };
  };
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

test("off by default: exits 0 without spawning hc when --shadow is omitted", async () => {
  let spawned = false;
  const stderrLines = [];
  const opts = parseInformerArgs([], {});
  const res = await runHcInformer(
    opts,
    {},
    {
      spawnImpl: () => {
        spawned = true;
        return createFakeChild();
      },
      stderrWrite: (s) => stderrLines.push(s),
      registerSignals: false,
    },
  );
  assert.equal(res.exitCode, 0);
  assert.equal(res.reason, "disabled_by_default");
  assert.equal(spawned, false);
  assert.ok(stderrLines.join("").includes("hc_informer_disabled"));
});

function writeFrame(child, obj) {
  child.stdout.write(`${JSON.stringify(obj)}\n`);
}

function makeTerminal(overrides = {}) {
  return {
    address: "t16",
    name: "worker-a",
    state: "live",
    reported: true,
    status: { state: "done" },
    turn: 5,
    cwd: "/workspace/worker-a",
    ...overrides,
  };
}

test("records DLP-safe would_deliver entry on working->done, skips blocked, dedupes across missed snapshot", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "hc-inf-test-"));
  const dataDir = path.join(homeDir, "data");
  const cfgPath = makeTempConfig(homeDir);
  const child = createFakeChild();
  const spawnedArgs = [];
  let inboxCalls = 0;
  let currentMsgs = [
    {
      id: 717,
      from: "coordinator",
      subject: "[GO] Deploy shadow test",
      body_md: "SECRET_BODY",
      importance: "high",
      ack_required: true,
      read_ts: null,
    },
  ];

  const opts = parseInformerArgs([
    "--shadow",
    "--config",
    cfgPath,
    "--hc-bin",
    "fake-hc",
    "--herdr-submit",
    "--herdr-fyi-submit",
    "--heartbeat-timeout-ms",
    "5000",
  ]);
  const runPromise = runHcInformer(
    opts,
    { HOME: homeDir, AGY_AGENT_MAIL_DATA_DIR: dataDir },
    {
      homeDir,
      platform: "linux",
      spawnImpl: (bin, args) => {
        spawnedArgs.push({ bin, args });
        return child;
      },
      fetchImpl: makeMcpFetch(() => {
        inboxCalls += 1;
        return currentMsgs;
      }),
      stderrWrite: () => {},
      registerSignals: false,
    },
  );

  // 1. Initial snapshot: working -> zero inbox fetches.
  writeFrame(child, {
    seq: 10,
    terminals: [makeTerminal({ status: { state: "working", msg: "SENSITIVE_STATUS_TEXT" } })],
  });
  await delay(40);
  assert.equal(inboxCalls, 0);

  // 2. Blocked status event -> zero inbox fetches, zero records.
  writeFrame(child, {
    jsonrpc: "2.0",
    method: "event",
    params: { type: "status", terminal: "t16", seq: 11, data: { state: "blocked" } },
  });
  await delay(40);
  assert.equal(inboxCalls, 0);

  // 3. Done status event -> records #717 once.
  writeFrame(child, {
    jsonrpc: "2.0",
    method: "event",
    params: { type: "status", terminal: "t16", seq: 12, data: { state: "done" } },
  });
  await delay(60);
  assert.equal(inboxCalls, 1);

  // 4. Missed notification + fresh snapshot at same turn 5 -> #717 not duplicated, new #718 recorded once.
  currentMsgs = [
    ...currentMsgs,
    {
      id: 718,
      from: "coordinator",
      subject: "[GO] Second message",
      importance: "high",
      ack_required: true,
      read_ts: null,
    },
  ];
  writeFrame(child, { jsonrpc: "2.0", method: "missed", params: { seq: 15 } });
  writeFrame(child, { seq: 20, terminals: [makeTerminal()] });
  await delay(80);
  child.kill();
  const res = await runPromise;

  assert.deepEqual(spawnedArgs, [{ bin: "fake-hc", args: ["events", "--json"] }]);
  assert.equal(res.recordsWritten, 2);
  const logRaw = fs.readFileSync(path.join(dataDir, "informer", "shadow.ndjson"), "utf8").trim();
  const records = logRaw.split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(
    records.map((r) => r.message_id),
    [717, 718],
  );
  for (const r of records) {
    assert.deepEqual(Object.keys(r).sort(), ["address", "decision", "message_id", "state", "ts"]);
    assert.equal(r.address, "t16");
    assert.equal(r.state, "done");
    assert.equal(r.decision, "would_deliver");
  }
  assert.equal(logRaw.includes("worker-a"), false);
  assert.equal(logRaw.includes("SECRET_BODY"), false);
  assert.equal(logRaw.includes("SENSITIVE_STATUS_TEXT"), false);
  fs.rmSync(homeDir, { recursive: true, force: true });
});

test("in-flight race guard drops record if terminal flips to working while fetchInbox is pending", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "hc-inf-race-"));
  const dataDir = path.join(homeDir, "data");
  const cfgPath = makeTempConfig(homeDir);
  const child = createFakeChild();
  let releaseFetch = null;

  const opts = parseInformerArgs(["--shadow", "--config", cfgPath, "--hc-bin", "fake-hc", "--herdr-submit"]);
  const runPromise = runHcInformer(
    opts,
    { HOME: homeDir, AGY_AGENT_MAIL_DATA_DIR: dataDir },
    {
      homeDir,
      platform: "linux",
      spawnImpl: () => child,
      fetchImpl: makeMcpFetch(
        () =>
          new Promise((resolve) => {
            releaseFetch = () =>
              resolve([
                {
                  id: 801,
                  from: "coordinator",
                  subject: "[GO] Race order",
                  importance: "high",
                  ack_required: true,
                  read_ts: null,
                },
              ]);
          }),
      ),
      stderrWrite: () => {},
      registerSignals: false,
    },
  );

  child.stdout.write(
    `${JSON.stringify({
      seq: 1,
      terminals: [
        { address: "t16", name: "worker-a", state: "live", reported: true, status: { state: "done" }, turn: 1 },
      ],
    })}\n`,
  );
  await delay(40);
  // While fetchInbox is still pending, terminal starts working!
  child.stdout.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: { type: "status", terminal: "t16", seq: 2, data: { state: "working" } },
    })}\n`,
  );
  await delay(20);
  releaseFetch?.();
  await delay(50);
  child.kill();
  const res = await runPromise;

  assert.equal(res.recordsWritten, 0);
  assert.equal(fs.existsSync(path.join(dataDir, "informer", "shadow.ndjson")), false);
  fs.rmSync(homeDir, { recursive: true, force: true });
});

test("heartbeat watchdog exits non-zero and terminates child on missing heartbeat", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "hc-inf-hb-"));
  const dataDir = path.join(homeDir, "data");
  const cfgPath = makeTempConfig(homeDir);
  const child = createFakeChild();
  const stderrLines = [];

  const opts = parseInformerArgs([
    "--shadow",
    "--config",
    cfgPath,
    "--hc-bin",
    "fake-hc",
    "--heartbeat-timeout-ms",
    "120",
  ]);
  const res = await runHcInformer(
    opts,
    { HOME: homeDir, AGY_AGENT_MAIL_DATA_DIR: dataDir },
    {
      homeDir,
      platform: "linux",
      spawnImpl: () => child,
      fetchImpl: makeMcpFetch(() => []),
      stderrWrite: (s) => stderrLines.push(s),
      registerSignals: false,
    },
  );
  assert.equal(res.exitCode, 1);
  assert.equal(res.reason, "heartbeat_timeout");
  assert.equal(child.killed, true);
  assert.ok(stderrLines.join("").includes("hc_informer_heartbeat_timeout"));
  fs.rmSync(homeDir, { recursive: true, force: true });
});

test("rotateShadowLogIfNeeded rotates oversized shadow log and prunes expired archives", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hc-inf-rot-"));
  const logPath = path.join(dir, "shadow.ndjson");
  const nowMs = Date.UTC(2027, 0, 15, 0, 0, 0);
  const oldTs = nowMs - 20 * 86_400_000;
  fs.writeFileSync(path.join(dir, `shadow.${oldTs}.ndjson`), "{}\n");
  fs.writeFileSync(logPath, "x".repeat(2_048));

  const rotated = rotateShadowLogIfNeeded(logPath, 1_024, 14, nowMs);
  assert.equal(rotated, true);
  assert.equal(fs.existsSync(logPath), false);
  assert.equal(fs.existsSync(path.join(dir, `shadow.${nowMs}.ndjson`)), true);
  assert.equal(fs.existsSync(path.join(dir, `shadow.${oldTs}.ndjson`)), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("heartbeat watchdog keeps event loop alive without external ref'd handles", () => {
  const scriptUrl = new URL("../scripts/hc-informer.mjs", import.meta.url).href;
  const probe = [
    'import { EventEmitter } from "node:events";',
    'import { PassThrough } from "node:stream";',
    `import { parseInformerArgs, runHcInformer } from ${JSON.stringify(scriptUrl)};`,
    'const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), killed: false, kill() { this.killed = true; this.stdout.end(); this.emit("close", 0, "SIGTERM"); } });',
    "let resolved = false;",
    'process.on("beforeExit", () => { if (!resolved) process.exit(42); });',
    'const res = await runHcInformer(parseInformerArgs(["--shadow", "--heartbeat-timeout-ms", "120"]), {}, { spawnImpl: () => child, stderrWrite: () => {}, registerSignals: false });',
    "resolved = true;",
    "process.stdout.write(JSON.stringify({ exitCode: res.exitCode, reason: res.reason }));",
  ].join("\n");
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(run.status, 0, `expected clean resolution, got status=${run.status} stderr=${run.stderr}`);
  assert.deepEqual(JSON.parse(run.stdout), { exitCode: 1, reason: "heartbeat_timeout" });
});

test("opt-in --idle-poll-ms discovers newly arrived mail for already-done terminals between heartbeats", async () => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "hc-inf-idle-"));
  const dataDir = path.join(homeDir, "data");
  const cfgPath = makeTempConfig(homeDir);
  const child = createFakeChild();
  let currentMsgs = [];
  let inboxCalls = 0;

  const opts = parseInformerArgs([
    "--shadow",
    "--config",
    cfgPath,
    "--hc-bin",
    "fake-hc",
    "--herdr-submit",
    "--heartbeat-timeout-ms",
    "5000",
    "--idle-poll-ms",
    "80",
  ]);
  const runPromise = runHcInformer(
    opts,
    { HOME: homeDir, AGY_AGENT_MAIL_DATA_DIR: dataDir },
    {
      homeDir,
      platform: "linux",
      spawnImpl: () => child,
      fetchImpl: makeMcpFetch(() => {
        inboxCalls += 1;
        return currentMsgs;
      }),
      stderrWrite: () => {},
      registerSignals: false,
    },
  );

  // Initial snapshot with terminal already done and empty inbox.
  writeFrame(child, { seq: 1, terminals: [makeTerminal({ turn: 9 })] });
  await delay(30);
  assert.equal(inboxCalls, 1);

  // New mail arrives without any hc state transition or heartbeat frame.
  currentMsgs = [
    {
      id: 920,
      from: "coordinator",
      subject: "[GO] Arrive while idle",
      importance: "high",
      ack_required: true,
      read_ts: null,
    },
  ];
  await delay(130);
  child.kill();
  const res = await runPromise;

  assert.ok(inboxCalls >= 2, `expected idle poll sweep, got ${inboxCalls}`);
  assert.equal(res.recordsWritten, 1);
  const records = fs
    .readFileSync(path.join(dataDir, "informer", "shadow.ndjson"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    records.map((r) => r.message_id),
    [920],
  );
  fs.rmSync(homeDir, { recursive: true, force: true });
});
