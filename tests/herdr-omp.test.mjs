import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  hasOmpBusyScreen,
  hasOmpBusyTitle,
  probeHerdrPaneProcessInfo,
  resolveHerdrAgentStatus,
} from "../scripts/cli-surface.mjs";
import { buildRecycleRestartArgs, isHerdrPaneScreenClean } from "../scripts/conv-recycle.mjs";
import {
  formatStatusTable,
  parseConvStatusArgs,
  runRecycleCommand,
  runStatusCommand,
} from "../scripts/conv-status.mjs";
import { parseWatcherArgs, runWatcherOnce } from "../scripts/mail-watcher.mjs";

const OMP_IDLE_SCREEN = [
  "Checks passed.",
  "╭── ◒ Model > 📁 ~/repo > ⑂ main > $1.20 ──╮",
  "╰─                                        ─╯",
  "mail: 0u",
].join("\n");

const OMP_BUSY_SPINNER_SCREEN = [
  "  ⎋ Waiting for build completion",
  "╭── ⡆ 4m > ◒ Model > 📁 ~/repo > ⑂ main > $1.20 ──╮",
  "╰─                                               ─╯",
  "mail: 1u",
].join("\n");

const OMP_BUSY_JOBS_SCREEN = [
  "ⓘ waiting on 1 job",
  "╭── ◒ Model > 📁 ~/repo > ⚙ 1 < Task ──╮",
  "╰─                                   ─╯",
].join("\n");

const OMP_BUSY_EXEC_SCREEN = [
  "╰─── ⏱ 45.0s · execute · ⏳ 6m ────────────╯",
  "╭── ◒ Model > 📁 ~/repo ──╮",
  "╰─                       ─╯",
].join("\n");

const OMP_DRAFT_SCREEN = ["╭── ◒ Model > 📁 ~/repo ──╮", "╰─ unsent draft text     ─╯"].join("\n");

const SAMPLE_OMP_SESSIONS = [
  "name      status   directory                socket",
  "omp-sess  running  /tmp/herdr/sessions/omp  /tmp/herdr/sessions/omp/herdr.sock",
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

function okSpawn(stdout) {
  return { status: 0, stdout, stderr: "" };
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
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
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

test("omp busy-title, busy-screen, clean-screen, process-info, and restart-args helpers handle edge cases", () => {
  assert.equal(hasOmpBusyTitle({ agent: "omp", terminal_title_stripped: "π ⠸ Running tests" }), true);
  assert.equal(hasOmpBusyTitle({ agent: "pi", terminal_title_stripped: "π ⣠ Task" }), true);
  assert.equal(hasOmpBusyTitle({ agent: "omp", terminal_title_stripped: "π Idle task title" }), false);
  assert.equal(hasOmpBusyTitle({ agent: "omp", terminal_title_stripped: "π \u2800 Blank braille" }), false);
  assert.equal(hasOmpBusyTitle({ agent: "agy", terminal_title_stripped: "π ⠸ Not omp" }), false);

  assert.equal(
    resolveHerdrAgentStatus({ agent: "omp", agent_status: "idle", terminal_title_stripped: "π ⢰ Task" }),
    "working",
  );
  assert.equal(
    resolveHerdrAgentStatus({ agent: "omp", agent_status: "idle", terminal_title_stripped: "π Task" }),
    "idle",
  );
  assert.equal(resolveHerdrAgentStatus({ agent: "omp", agent_status: "blocked" }), "blocked");

  assert.equal(hasOmpBusyScreen(OMP_IDLE_SCREEN).busy, false);
  assert.equal(hasOmpBusyScreen(OMP_BUSY_SPINNER_SCREEN).signal, "omp_composer_spinner");
  assert.equal(hasOmpBusyScreen(OMP_BUSY_JOBS_SCREEN).signal, "omp_active_job");
  assert.equal(hasOmpBusyScreen(OMP_BUSY_EXEC_SCREEN).signal, "omp_active_exec");
  assert.equal(hasOmpBusyScreen("  ⎋ Running step\n╭── ◒ Model > ~/repo ──╮\n╰─ ─╯").signal, "omp_interrupt_status");

  assert.equal(isHerdrPaneScreenClean(OMP_IDLE_SCREEN, "omp").clean, true);
  assert.equal(isHerdrPaneScreenClean(OMP_BUSY_SPINNER_SCREEN, "omp").clean, false);
  assert.equal(isHerdrPaneScreenClean(OMP_DRAFT_SCREEN, "omp").detail, "user_draft");
  assert.equal(isHerdrPaneScreenClean("╭── ◒ Model ──╮\n│ draft │\n╰─ ─╯", "omp").detail, "user_draft");

  assert.deepEqual(buildRecycleRestartArgs("continue", "sess-1", "omp"), ["-c"]);
  assert.deepEqual(buildRecycleRestartArgs("conversation", "sess-1", "omp"), ["--resume", "sess-1"]);
  assert.deepEqual(buildRecycleRestartArgs("fresh", "sess-1", "omp"), []);

  const mockProcSpawn = (procs) => () =>
    okSpawn(
      JSON.stringify({ result: { process_info: { pane_id: "w1:p1", shell_pid: 100, foreground_processes: procs } } }),
    );
  const reader = () => ({ rssMiB: 750, swapMiB: 12, uptimeSec: 3600 });

  const nativeOmp = probeHerdrPaneProcessInfo({
    paneId: "w1:p1",
    agentKind: "omp",
    spawnImpl: mockProcSpawn([{ name: "omp", pid: 201, argv: ["omp"], cmdline: "omp" }]),
    procReader: reader,
  });
  assert.equal(nativeOmp.agentFound, true);
  assert.equal(nativeOmp.agentKind, "omp");
  assert.equal(nativeOmp.ompFound, true);
  assert.equal(nativeOmp.agyFound, false);
  assert.equal(nativeOmp.rssMiB, 750);

  const bunOmp = probeHerdrPaneProcessInfo({
    paneId: "w1:p1",
    agentKind: "omp",
    spawnImpl: mockProcSpawn([
      { name: "bun", pid: 202, argv: ["bun", "/opt/bin/oh-my-pi"], cmdline: "bun /opt/bin/oh-my-pi" },
    ]),
    procReader: reader,
  });
  assert.equal(bunOmp.agentFound, true);
  assert.equal(bunOmp.agentKind, "omp");

  const unrelatedNode = probeHerdrPaneProcessInfo({
    paneId: "w1:p1",
    agentKind: "omp",
    spawnImpl: mockProcSpawn([{ name: "node", pid: 203, argv: ["node", "server.js"], cmdline: "node server.js" }]),
    procReader: reader,
  });
  assert.equal(unrelatedNode.agentFound, false);
});

const OMP_HERDR_HANDLERS = {
  "agent:list": (_rest, state) => okSpawn(JSON.stringify({ result: { agents: [state.pane] } })),
  "pane:list": (_rest, state) => okSpawn(JSON.stringify({ result: { panes: [state.pane] } })),
  "pane:read": (_rest, state) => okSpawn(state.screenText),
  "agent:read": (_rest, state) => okSpawn(state.screenText),
  "pane:process-info": (_rest, state) => {
    const procs = state.ompRunning ? [{ name: "omp", pid: state.pid, argv: ["omp"], cmdline: "omp" }] : [];
    return okSpawn(
      JSON.stringify({ result: { process_info: { pane_id: "w1:p1", shell_pid: 500, foreground_processes: procs } } }),
    );
  },
  "agent:prompt": (rest, state) => {
    if (rest[3] === "/exit") state.ompRunning = false;
    return okSpawn('{"ok":true}');
  },
  "agent:start": (_rest, state) => {
    state.ompRunning = true;
    state.pid = state.nextPid;
    return okSpawn('{"ok":true}');
  },
};

function makeOmpHerdrSpawn(state) {
  const calls = [];
  const spawnImpl = (bin, args) => {
    calls.push({ bin, args });
    if (bin !== "herdr") return okSpawn("");
    if (`${args[0]}:${args[1]}` === "session:list") return okSpawn(SAMPLE_OMP_SESSIONS);
    const rest = args[0] === "--session" ? args.slice(2) : args;
    const handler = OMP_HERDR_HANDLERS[`${rest[0]}:${rest[1]}`];
    return handler ? handler(rest, state) : okSpawn('{"ok":true}');
  };
  return { calls, spawnImpl };
}

test("mail-watcher, conv-status, and conv-recycle enforce omp busy detection, RSS telemetry, and --kind omp recycle", async (t) => {
  const homeDir = makeTempDir("agy-herdr-omp-e2e-");
  const repoOmp = path.join(homeDir, "repo-omp");
  fs.mkdirSync(repoOmp, { recursive: true });
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const inbox = new Map([
    ["omp-worker", [{ id: 246, from: "coord", subject: "[GO] Run task", importance: "high", ack_required: true }]],
  ]);
  const mailSrv = await startMailMockServer(inbox);
  t.after(() => mailSrv.close());

  writeGlobalMailConfig(homeDir, mailSrv.url, {
    [repoOmp]: { agent: "omp-worker", surface: "cli-herdr", herdrSession: "omp-sess" },
  });

  const state = {
    pane: {
      pane_id: "w1:p1",
      agent: "omp",
      agent_status: "idle",
      cwd: repoOmp,
      foreground_cwd: repoOmp,
      focused: true,
      terminal_title_stripped: "π ⠸ Running full checks",
    },
    screenText: OMP_IDLE_SCREEN,
    ompRunning: true,
    pid: 6001,
    nextPid: 7002,
  };
  const mock = makeOmpHerdrSpawn(state);
  const procReader = (pid) =>
    pid === 6001 ? { rssMiB: 3072, swapMiB: 64, uptimeSec: 86_400 } : { rssMiB: 310, swapMiB: 0, uptimeSec: 4 };
  const env = makeIsolatedEnv(homeDir);
  const deps = { homeDir, spawnImpl: mock.spawnImpl, procReader, sleepImpl: () => {}, nowMs: () => 1_700_000_000_000 };

  // 1. Busy omp title spinner defers mail-watcher without consuming seenIds, marks status HERDR_WORKING, exposes RSS, refuses recycle
  const busyWatch = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoOmp, "--mode", "auto", "--herdr-submit"]),
    env,
    deps,
  );
  assert.equal(busyWatch.status, "herdr_deferred");
  assert.equal(busyWatch.output.reason, "pane_busy");

  const busyStatus = await runStatusCommand(parseConvStatusArgs(["--all-workspaces", "--json"]), env, deps);
  const busyRow = busyStatus.output.rows[0];
  assert.equal(busyRow.runState, "HERDR_WORKING");
  assert.equal(busyRow.agent_kind, "omp");
  assert.equal(busyRow.rss_mib, 3072);
  assert.equal(busyRow.rss, "3.0G!");
  assert.equal(formatStatusTable(busyStatus.output.rows).includes("3.0G!"), true);

  const busyRecycle = await runRecycleCommand(
    parseConvStatusArgs(["recycle", "--workspace", "omp-worker", "--apply"]),
    env,
    deps,
  );
  assert.equal(busyRecycle.exitCode, 1);
  assert.equal(busyRecycle.output.reason, "refused_pane_busy");

  // 2. Even without title spinner, busy omp screen (pane read --source detection) still defers mail-watcher & marks HERDR_WORKING
  state.pane.terminal_title_stripped = "π Plain title";
  state.screenText = OMP_BUSY_SPINNER_SCREEN;
  const screenBusyWatch = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoOmp, "--mode", "auto", "--herdr-submit"]),
    env,
    deps,
  );
  assert.equal(screenBusyWatch.status, "herdr_deferred");
  assert.equal(screenBusyWatch.output.reason, "pane_busy");

  const screenBusyStatus = await runStatusCommand(parseConvStatusArgs(["--all-workspaces", "--json"]), env, deps);
  assert.equal(screenBusyStatus.output.rows[0].runState, "HERDR_WORKING");

  // 3. Truly idle omp pane receives deferred [GO] prompt cleanly and recycles with --kind omp
  state.screenText = OMP_IDLE_SCREEN;
  const idleWatch = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoOmp, "--mode", "auto", "--herdr-submit"]),
    env,
    deps,
  );
  assert.equal(idleWatch.status, "herdr_submitted");

  mock.calls.length = 0;
  const recycleRes = await runRecycleCommand(
    parseConvStatusArgs(["recycle", "--workspace", "omp-worker", "--apply"]),
    env,
    deps,
  );
  assert.equal(recycleRes.exitCode, 0);
  assert.equal(recycleRes.output.event, "agent_mail_conv_recycled");
  assert.equal(recycleRes.output.before.agentKind, "omp");
  assert.equal(recycleRes.output.before.rssMiB, 3072);
  assert.equal(recycleRes.output.after.pid, 7002);
  assert.equal(recycleRes.output.after.rssMiB, 310);
  const startCall = mock.calls.find((c) => c.args.includes("start"));
  assert.equal(startCall.args.includes("--kind"), true);
  assert.equal(startCall.args[startCall.args.indexOf("--kind") + 1], "omp");
});
