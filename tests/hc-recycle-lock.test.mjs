import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  formatHcRunState,
  isBareShellHcTerminal,
  isHcRecycleLocked,
  readHcRecycleLock,
  resolveHcTerminalStatus,
} from "../scripts/cli-surface.mjs";
import {
  parseConvStatusArgs,
  runDispatchCommand,
  runRecycleCommand,
  runStatusCommand,
} from "../scripts/conv-status.mjs";
import { parseWatcherArgs, runWatcherOnce } from "../scripts/mail-watcher.mjs";

const CLEAN_AGY_SCREEN = [
  "Done.",
  "──────────────────────────────",
  "> Type a message",
  "──────────────────────────────",
].join("\n");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeIsolatedEnv(homeDir) {
  return {
    HOME: homeDir,
    USERPROFILE: homeDir,
    GEMINI_HOME: path.join(homeDir, ".gemini"),
    PI_CODING_AGENT_DIR: path.join(homeDir, ".omp", "agent"),
    AGY_AGENT_MAIL_DATA_DIR: path.join(homeDir, "data"),
  };
}

function okSpawn(stdout = "") {
  return { status: 0, stdout, stderr: "" };
}

function errSpawn(status, stderr = "") {
  return { status, stdout: "", stderr };
}

function makeGoMsg(id, subject, from = "coord") {
  return { id, from, subject, importance: "high", ack_required: true };
}

async function startMailMockServer(messagesByAgent) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const agent = body.params?.arguments?.agent_name;
    const list = messagesByAgent.get(agent) || [];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { content: [{ type: "text", text: JSON.stringify(list) }] },
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function setupHcFixture(t, { prefix, inboxEntries, workspaces, extraTop = {} }) {
  const homeDir = makeTempDir(prefix);
  const repoDir = path.join(homeDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const inbox = new Map(inboxEntries);
  const mailSrv = await startMailMockServer(inbox);
  t.after(() => mailSrv.close());

  fs.mkdirSync(path.join(homeDir, ".gemini", "config"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".gemini", "config", "agent-mail.json"),
    JSON.stringify({
      serverUrl: `${mailSrv.url}/mcp/`,
      hubProject: "/workspace/hub",
      dispatchAllowedFrom: ["coord"],
      dispatchRequireTag: "[GO]",
      ...extraTop,
      workspaces: { [repoDir]: workspaces },
    }),
  );
  return { homeDir, repoDir, inbox, env: makeIsolatedEnv(homeDir) };
}

function makeHcTerm(repoDir, overrides = {}) {
  return {
    address: "t7",
    name: "worker-hc",
    cwd: repoDir,
    state: "live",
    reported: true,
    status: { app: "antigravity", state: "idle", title: "AGY", msg: "" },
    turn: 3,
    pid: 4001,
    foreground: { name: "agy", cwd: repoDir, pid: 4002 },
    ...overrides,
  };
}

function readMockFlagValue(args, flag, fallback) {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : fallback;
}

function findMockTerm(terms, target) {
  return terms.find((t) => t.name === target || t.address === target) || null;
}

function handleMockGet(state, target) {
  const hit = findMockTerm(state.terms, target);
  if (hit) return okSpawn(JSON.stringify(hit));
  return errSpawn(3, JSON.stringify({ error: { kind: "not_found", message: `no terminal "${target}"` } }));
}

function handleMockSend(state, args) {
  if (args[2] === "/exit") {
    const hit = findMockTerm(state.terms, args[1]);
    if (hit) hit.state = "finished";
  }
  return okSpawn("");
}

function handleMockRun(state, args) {
  const name = readMockFlagValue(args, "--name", "worker-hc");
  const cwd = readMockFlagValue(args, "--cwd", state.cwd);
  const kind = readMockFlagValue(args, "--", "agy");
  const pid = state.nextPid || 9001;
  state.terms.push(makeHcTerm(cwd, { address: "t9", name, pid, foreground: { name: kind, cwd, pid } }));
  return okSpawn(JSON.stringify({ address: "t9", name }));
}

function makeHcSpawnMock(state, calls) {
  const handlers = {
    ls: () => okSpawn(JSON.stringify({ hidden_finished: 0, terminals: state.terms.filter((t) => t.state === "live") })),
    get: (args) => handleMockGet(state, args[1]),
    read: () => okSpawn(state.screen ?? CLEAN_AGY_SCREEN),
    send: (args) => handleMockSend(state, args),
    rm: (args) => {
      state.terms = state.terms.filter((t) => t.name !== args[1] && t.address !== args[1]);
      return okSpawn("");
    },
    run: (args) => handleMockRun(state, args),
  };
  return (bin, args, opts) => {
    calls.push({ bin, args, shell: opts?.shell });
    if (bin !== "herdr-core" && bin !== "hc") return okSpawn("");
    const handler = handlers[args[0]];
    return handler ? handler(args) : okSpawn("");
  };
}

test("hc-surface detects non-empty labels.recycle_lock (object and array) and clears cleanly on empty value", () => {
  const lockedObj = makeHcTerm("/workspace/repo-a", {
    labels: { agent: "worker-hc", recycle_lock: "run-42" },
    status: { app: "antigravity", state: "idle" },
  });
  assert.equal(readHcRecycleLock(lockedObj), "run-42");
  assert.equal(isHcRecycleLocked(lockedObj), true);
  assert.equal(formatHcRunState("recycle_locked"), "HC_RECYCLE_LOCKED");

  const lockedStatus = resolveHcTerminalStatus(lockedObj);
  assert.equal(lockedStatus.agentStatus, "recycle_locked");
  assert.equal(lockedStatus.runState, "HC_RECYCLE_LOCKED");
  assert.equal(lockedStatus.idle, false);
  assert.equal(lockedStatus.busy, false);
  assert.equal(lockedStatus.recycleLocked, true);
  assert.equal(lockedStatus.recycleLock, "run-42");

  const lockedArr = makeHcTerm("/workspace/repo-a", { labels: ["agent=worker-hc", "recycle_lock=run-99"] });
  assert.equal(readHcRecycleLock(lockedArr), "run-99");
  assert.equal(isHcRecycleLocked(lockedArr), true);

  for (const labels of [{ recycle_lock: "" }, { recycle_lock: "   " }, ["agent=worker-hc", "recycle_lock="], {}]) {
    const unlocked = makeHcTerm("/workspace/repo-a", { labels });
    assert.equal(isHcRecycleLocked(unlocked), false);
    const st = resolveHcTerminalStatus(unlocked);
    assert.equal(st.runState, "HC_IDLE");
    assert.equal(st.idle, true);
    assert.equal(st.recycleLocked, false);
    assert.equal(st.recycleLock, undefined);
  }

  assert.equal(
    isBareShellHcTerminal({
      state: "live",
      reported: false,
      status: null,
      labels: { recycle_lock: "run-42" },
      foreground: { name: "bash", cwd: "/workspace/repo-a", pid: 10 },
    }),
    false,
  );
});

test("mail-watcher cli-hc honors recycle_lock on live/exited terminals without consuming seenIds and resumes once cleared", async (t) => {
  const { homeDir, repoDir, inbox, env } = await setupHcFixture(t, {
    prefix: "agy-hc-recycle-lock-",
    inboxEntries: [["worker-lock", [makeGoMsg(960, "[GO] Wait for recycle_lock release")]]],
    workspaces: {
      agent: "worker-lock",
      surface: "cli-hc",
      bootTier: "on-demand",
      hcTerminalName: "worker-lock",
      herdrAgentKind: "agy",
    },
  });

  const state = {
    cwd: repoDir,
    terms: [
      makeHcTerm(repoDir, {
        address: "t12",
        name: "worker-lock",
        state: "live",
        labels: { agent: "worker-lock", recycle_lock: "run-2026-01" },
        status: { app: "antigravity", state: "idle" },
      }),
    ],
  };
  const calls = [];
  const baseArgs = [
    "--cwd",
    repoDir,
    "--mode",
    "auto",
    "--herdr-submit",
    "--herdr-fyi-submit",
    "--herdr-autostart",
    "--herdr-fallback-notify",
  ];

  // 1. Live terminal with non-empty recycle_lock -> deferred, no hc send/run/kill/rm, seenIds untouched
  const lockedLive = await runWatcherOnce(parseWatcherArgs(baseArgs), env, {
    homeDir,
    spawnImpl: makeHcSpawnMock(state, calls),
    sleepImpl: async () => {},
    nowMs: () => 1_700_000_000_000,
  });
  assert.equal(lockedLive.status, "hc_deferred");
  assert.equal(lockedLive.exitCode, 0);
  assert.equal(lockedLive.output.reason, "recycle_locked");
  assert.equal(lockedLive.output.recycleLock, "run-2026-01");
  assert.equal(lockedLive.output.autostartSkippedReason, "recycle_locked");
  assert.equal(
    calls.some((c) => ["send", "run", "kill", "rm"].includes(c.args[0])),
    false,
  );

  // 2. Exited terminal still holding recycle_lock (even when another live helper shares the workspace) -> deferred
  state.terms[0].state = "finished";
  state.terms.push(
    makeHcTerm(path.join(repoDir, "sub"), {
      address: "t13",
      name: "helper-sub",
      state: "live",
      labels: { agent: "worker-lock" },
      status: { app: "antigravity", state: "idle" },
    }),
  );
  calls.length = 0;
  const lockedExited = await runWatcherOnce(parseWatcherArgs(baseArgs), env, {
    homeDir,
    spawnImpl: makeHcSpawnMock(state, calls),
    sleepImpl: async () => {},
    nowMs: () => 1_700_000_030_000,
  });
  assert.equal(lockedExited.status, "hc_deferred");
  assert.equal(lockedExited.output.reason, "recycle_locked");
  assert.equal(lockedExited.output.recycleLock, "run-2026-01");
  assert.equal(
    calls.some((c) => ["send", "run", "kill", "rm"].includes(c.args[0])),
    false,
  );

  // 3. Normal FYI reply on recycle_locked terminal is also deferred without hc send
  state.terms.pop();
  state.terms[0].state = "live";
  inbox.set("worker-lock", [
    { id: 961, from: "coord", subject: "Re: [GO] FYI update", importance: "normal", ack_required: false },
  ]);
  calls.length = 0;
  const lockedFyi = await runWatcherOnce(parseWatcherArgs(baseArgs), env, {
    homeDir,
    spawnImpl: makeHcSpawnMock(state, calls),
    sleepImpl: async () => {},
    nowMs: () => 1_700_000_045_000,
  });
  assert.equal(lockedFyi.status, "hc_deferred");
  assert.equal(lockedFyi.output.reason, "recycle_locked");
  assert.equal(
    calls.some((c) => c.args[0] === "send"),
    false,
  );

  // 4. After recycle_lock is cleared to "" (hc label <addr> recycle_lock=), original [GO] #960 delivers cleanly
  inbox.set("worker-lock", [makeGoMsg(960, "[GO] Wait for recycle_lock release")]);
  state.terms[0].labels.recycle_lock = "";
  calls.length = 0;
  const unlockedRes = await runWatcherOnce(parseWatcherArgs(baseArgs), env, {
    homeDir,
    spawnImpl: makeHcSpawnMock(state, calls),
    sleepImpl: async () => {},
    nowMs: () => 1_700_000_060_000,
  });
  assert.equal(unlockedRes.status, "hc_submitted");
  assert.equal(unlockedRes.exitCode, 0);
  assert.equal(unlockedRes.output.messages[0].id, 960);
  assert.equal(
    calls.some((c) => c.args[0] === "send" && c.args[1] === "worker-lock"),
    true,
  );
});

test("conv-status status, dispatch, and recycle respect hc labels.recycle_lock", async (t) => {
  const { homeDir, repoDir, env } = await setupHcFixture(t, {
    prefix: "agy-hc-conv-lock-",
    inboxEntries: [["worker-conv-lock", [makeGoMsg(970, "[GO] Respect recycle lock")]]],
    workspaces: {
      agent: "worker-conv-lock",
      surface: "cli-hc",
      hcTerminalName: "worker-conv-lock",
      herdrAgentKind: "agy",
    },
  });

  const state = {
    cwd: repoDir,
    screen: CLEAN_AGY_SCREEN,
    nextPid: 9910,
    terms: [
      makeHcTerm(repoDir, {
        address: "t15",
        name: "worker-conv-lock",
        state: "live",
        labels: { agent: "worker-conv-lock", recycle_lock: "run-777" },
        status: { app: "antigravity", state: "idle" },
      }),
    ],
  };
  const calls = [];
  const deps = {
    homeDir,
    spawnImpl: makeHcSpawnMock(state, calls),
    procReader: (pid) =>
      pid === 9910 ? { rssMiB: 240, swapMiB: 0, uptimeSec: 2 } : { rssMiB: 3200, swapMiB: 10, uptimeSec: 4000 },
    sleepImpl: () => {},
  };

  // status surfaces HC_RECYCLE_LOCKED and recycle_lock
  const statusRes = await runStatusCommand(parseConvStatusArgs(["--all-workspaces", "--json"]), env, deps);
  assert.equal(statusRes.exitCode, 0);
  assert.equal(statusRes.output.rows[0].runState, "HC_RECYCLE_LOCKED");
  assert.equal(statusRes.output.rows[0].recycle_lock, "run-777");

  // dispatch refuses locked terminal
  calls.length = 0;
  const dispatchRes = await runDispatchCommand(
    parseConvStatusArgs(["dispatch", "--workspace", "worker-conv-lock", "--message-id", "970"]),
    env,
    deps,
  );
  assert.equal(dispatchRes.exitCode, 1);
  assert.equal(dispatchRes.output.reason, "recycle_locked");
  assert.equal(dispatchRes.output.recycleLock, "run-777");
  assert.equal(
    calls.some((c) => c.args[0] === "send"),
    false,
  );

  // recycle refuses live terminal with non-empty recycle_lock
  calls.length = 0;
  const recycleLive = await runRecycleCommand(
    parseConvStatusArgs(["recycle", "--workspace", "worker-conv-lock", "--apply"]),
    env,
    deps,
  );
  assert.equal(recycleLive.exitCode, 1);
  assert.equal(recycleLive.output.event, "agent_mail_conv_recycle_refused");
  assert.equal(recycleLive.output.reason, "refused_recycle_locked");
  assert.equal(recycleLive.output.runState, "HC_RECYCLE_LOCKED");
  assert.equal(recycleLive.output.recycleLock, "run-777");
  assert.equal(
    calls.some((c) => ["send", "rm", "run"].includes(c.args[0])),
    false,
  );

  // recycle also refuses exited preferred terminal carrying recycle_lock even when a secondary live terminal exists
  state.terms[0].state = "finished";
  state.terms.push(makeHcTerm(repoDir, { address: "t16", name: "secondary-live", state: "live" }));
  calls.length = 0;
  const recycleExited = await runRecycleCommand(
    parseConvStatusArgs(["recycle", "--workspace", "worker-conv-lock", "--apply"]),
    env,
    deps,
  );
  assert.equal(recycleExited.exitCode, 1);
  assert.equal(recycleExited.output.reason, "refused_recycle_locked");
  assert.equal(recycleExited.output.recycleLock, "run-777");
  assert.equal(
    calls.some((c) => ["send", "rm", "run"].includes(c.args[0])),
    false,
  );

  // Once recycle_lock is cleared to "" on live idle terminal, recycle succeeds normally
  state.terms.pop();
  state.terms[0].state = "live";
  state.terms[0].labels.recycle_lock = "";
  calls.length = 0;
  const recycleOk = await runRecycleCommand(
    parseConvStatusArgs(["recycle", "--workspace", "worker-conv-lock", "--apply"]),
    env,
    deps,
  );
  assert.equal(recycleOk.exitCode, 0);
  assert.equal(recycleOk.output.event, "agent_mail_conv_recycled");
});
