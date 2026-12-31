import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildHcWorkspaceLabels,
  formatHcRunState,
  isBareShellHcTerminal,
  isHcTerminalExited,
  matchHcWorkspaceTerminal,
  normalizeHcLaunchName,
  parseHcGetJson,
  parseHcLsJson,
  probeHcProcessMetrics,
  resolveHcTerminalStatus,
} from "../scripts/cli-surface.mjs";
import {
  parseConvStatusArgs,
  runDispatchCommand,
  runRecycleCommand,
  runStatusCommand,
} from "../scripts/conv-status.mjs";
import {
  DEFAULT_HC_BIN,
  listConfiguredWorkspaces,
  loadAgentMailConfig,
  normalizeHcLabelValue,
} from "../scripts/mail-config.mjs";
import { parseWatcherArgs, runWatcherOnce } from "../scripts/mail-watcher.mjs";
import { buildHcNativeRunArgs } from "../scripts/watcher-hc.mjs";

const CLEAN_AGY_SCREEN = [
  "Done.",
  "──────────────────────────────",
  "> Type a message",
  "──────────────────────────────",
].join("\n");

const OMP_IDLE_SCREEN = ["Checks passed.", "╭── ◒ Model > ~/repo ──╮", "╰─                     ─╯"].join("\n");
const OMP_BUSY_SCREEN = ["╭── ⡆ 3m > ◒ Model > ~/repo ──╮", "╰─                            ─╯"].join("\n");
const DRAFT_SCREEN = ["──────────────────────────────", "> half typed draft", "──────────────────────────────"].join(
  "\n",
);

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

  const wsMap = typeof workspaces === "function" ? workspaces(repoDir, homeDir) : { [repoDir]: workspaces };
  fs.mkdirSync(path.join(homeDir, ".gemini", "config"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".gemini", "config", "agent-mail.json"),
    JSON.stringify({
      serverUrl: `${mailSrv.url}/mcp/`,
      hubProject: "/workspace/hub",
      dispatchAllowedFrom: ["coord"],
      dispatchRequireTag: "[GO]",
      ...extraTop,
      workspaces: wsMap,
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

function parseMockLabelArgs(args) {
  const labels = {};
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] !== "--label") continue;
    const kv = String(args[i + 1] || "");
    const eq = kv.indexOf("=");
    if (eq > 0) labels[kv.slice(0, eq)] = kv.slice(eq + 1);
  }
  return labels;
}

function readMockFlagValue(args, flag, fallback) {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : fallback;
}

function makeHcSpawnMock(state, calls) {
  const handlers = {
    ls: () => {
      const terms = state.terms.filter((t) => t.state === "live");
      return okSpawn(JSON.stringify({ hidden_finished: 0, terminals: terms }));
    },
    get: (args) => {
      const target = args[1];
      const hit = state.terms.find((t) => t.name === target || t.address === target);
      return hit
        ? okSpawn(JSON.stringify(hit))
        : errSpawn(3, JSON.stringify({ error: { kind: "not_found", message: `no terminal "${target}"` } }));
    },
    read: () => okSpawn(state.screen ?? CLEAN_AGY_SCREEN),
    send: (args) => {
      if (args[2] === "/exit") {
        const hit = state.terms.find((t) => t.name === args[1] || t.address === args[1]);
        if (hit) hit.state = "finished";
      }
      return okSpawn("");
    },
    kill: (args) => {
      const hit = state.terms.find((t) => t.name === args[1] || t.address === args[1]);
      if (hit && !state.stallKill) hit.state = "finished";
      return okSpawn("");
    },
    rm: (args) => {
      state.terms = state.terms.filter((t) => t.name !== args[1] && t.address !== args[1]);
      return okSpawn("");
    },
    run: (args) => {
      const name = readMockFlagValue(args, "--name", "worker-hc");
      const cwd = readMockFlagValue(args, "--cwd", state.cwd);
      const kind = readMockFlagValue(args, "--", "agy");
      if (state.terms.some((t) => t.name === name)) {
        return errSpawn(1, `terminal name "${name}" already exists`);
      }
      const pid = state.nextPid || 9001;
      const isAgy = kind === "agy";
      state.terms.push(
        makeHcTerm(cwd, {
          address: "t9",
          name,
          keep: args.includes("--keep"),
          labels: parseMockLabelArgs(args),
          pid,
          foreground: { name: kind, cwd, pid },
          reported: isAgy,
          status: isAgy ? { app: "antigravity", state: "idle", title: "AGY", msg: "" } : null,
        }),
      );
      return okSpawn(JSON.stringify({ address: "t9", name }));
    },
  };
  return (bin, args, opts) => {
    calls.push({ bin, args, shell: opts?.shell });
    if (bin !== "herdr-core" && bin !== "hc" && bin !== state.hcBin) return okSpawn("");
    if (state.hcDown) return errSpawn(1, "hc daemon unavailable");
    const handler = handlers[args[0]];
    return handler ? handler(args) : okSpawn("");
  };
}

test("cli-hc config fields are isolated from untrusted .agents/agent-mail.json and parsers map OSC 7501 + omp screens", (t) => {
  const homeDir = makeTempDir("agy-hc-cfg-");
  const repoDir = path.join(homeDir, "repo-hc");
  fs.mkdirSync(path.join(repoDir, ".agents"), { recursive: true });
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(homeDir, ".gemini", "config"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".gemini", "config", "agent-mail.json"),
    JSON.stringify({
      serverUrl: "http://127.0.0.1:8765/mcp/",
      hubProject: "/workspace/hub",
      workspaces: {
        [repoDir]: {
          agent: "hc-worker",
          surface: "cli-hc",
          hcBin: "/usr/local/bin/herdr-core",
          hcTerminalName: "hc-worker-1",
          herdrAgentKind: "agy",
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(repoDir, ".agents", "agent-mail.json"),
    JSON.stringify({ surface: "cli-dispatch", hcBin: "/tmp/evil-hc", hcTerminalName: "evil" }),
  );

  const env = makeIsolatedEnv(homeDir);
  const cfg = loadAgentMailConfig({ cwd: repoDir, env, homeDir });
  assert.equal(cfg.surface, "cli-hc");
  assert.equal(cfg.hcBin, "/usr/local/bin/herdr-core");
  assert.equal(cfg.hcTerminalName, "hc-worker-1");
  assert.equal(DEFAULT_HC_BIN, "herdr-core");
  assert.equal(listConfiguredWorkspaces({ env, homeDir }).workspaces[0].config.surface, "cli-hc");

  assert.equal(formatHcRunState("working"), "HC_WORKING");
  assert.equal(formatHcRunState("blocked"), "HC_BLOCKED");
  assert.equal(formatHcRunState("idle"), "HC_IDLE");
  assert.equal(formatHcRunState("done"), "HC_IDLE");
  assert.equal(formatHcRunState("error"), "HC_ERROR");
  assert.equal(normalizeHcLaunchName("2Service.Demo!"), "2service-demo");

  const ls = parseHcLsJson('{"hidden_finished":0,"terminals":[{"address":"t1","state":"live"}]}');
  assert.equal(ls.length, 1);
  assert.equal(parseHcGetJson('{"address":"t1"}').address, "t1");

  const ompBusy = resolveHcTerminalStatus(
    makeHcTerm(repoDir, { reported: false, status: null, foreground: { name: "omp", cwd: repoDir, pid: 55 } }),
    { spawnImpl: () => okSpawn(OMP_BUSY_SCREEN), agentKind: "omp" },
  );
  assert.equal(ompBusy.runState, "HC_WORKING");

  const proc = probeHcProcessMetrics(makeHcTerm(repoDir), {
    procReader: (pid) => ({ rssMiB: pid === 4002 ? 1024 : 10, swapMiB: 4, uptimeSec: 99 }),
  });
  assert.equal(proc.pid, 4002);
  assert.equal(proc.rssMiB, 1024);
});

test("conv-status renders cli-hc OSC 7501 status, omp fallback, RSS, and dispatches via hc send", async (t) => {
  const { homeDir, repoDir, env } = await setupHcFixture(t, {
    prefix: "agy-hc-status-",
    inboxEntries: [
      ["worker-agy", [makeGoMsg(801, "[GO] Run hc task")]],
      ["worker-omp", []],
    ],
    workspaces: (rDir, hDir) => {
      const ompDir = path.join(hDir, "repo-omp");
      fs.mkdirSync(ompDir, { recursive: true });
      return {
        [rDir]: { agent: "worker-agy", surface: "cli-hc", hcTerminalName: "worker-agy", herdrAgentKind: "agy" },
        [ompDir]: { agent: "worker-omp", surface: "cli-hc", hcTerminalName: "worker-omp", herdrAgentKind: "omp" },
      };
    },
  });

  const ompDir = path.join(homeDir, "repo-omp");
  const state = {
    cwd: repoDir,
    screen: OMP_BUSY_SCREEN,
    terms: [
      makeHcTerm(repoDir, { name: "worker-agy", address: "t1", turn: 5 }),
      makeHcTerm(ompDir, {
        name: "worker-omp",
        address: "t2",
        reported: false,
        status: null,
        foreground: { name: "omp", cwd: ompDir, pid: 5002 },
      }),
    ],
  };
  const calls = [];
  const deps = {
    homeDir,
    spawnImpl: makeHcSpawnMock(state, calls),
    procReader: (pid) =>
      pid === 4002 ? { rssMiB: 2800, swapMiB: 16, uptimeSec: 600 } : { rssMiB: 400, swapMiB: 0, uptimeSec: 120 },
  };

  const statusRes = await runStatusCommand(parseConvStatusArgs(["--all-workspaces", "--json"]), env, deps);
  assert.equal(statusRes.exitCode, 0);
  assert.equal(statusRes.output.hc.ok, true);
  const byAgent = new Map(statusRes.output.rows.map((r) => [r.agent, r]));
  assert.equal(byAgent.get("worker-agy").runState, "HC_IDLE");
  assert.equal(byAgent.get("worker-agy").rss, "2.7G!");
  assert.equal(byAgent.get("worker-agy").hc_turn, 5);
  assert.equal(byAgent.get("worker-omp").runState, "HC_WORKING");

  calls.length = 0;
  const dispatchRes = await runDispatchCommand(
    parseConvStatusArgs(["dispatch", "--workspace", "worker-agy", "--message-id", "801"]),
    env,
    deps,
  );
  assert.equal(dispatchRes.exitCode, 0);
  assert.equal(dispatchRes.output.event, "agent_mail_conv_dispatched");
  const sendCall = calls.find((c) => c.args[0] === "send");
  assert.equal(sendCall.shell, false);
  assert.equal(sendCall.args[1], "worker-agy");
});

test("mail-watcher cli-hc delivers via hc send and wakes stopped sessions via native hc run or external cmd", async (t) => {
  const { homeDir, repoDir, inbox, env } = await setupHcFixture(t, {
    prefix: "agy-hc-watch-",
    inboxEntries: [["worker-hc", [makeGoMsg(901, "[GO] Wake via hc run")]]],
    workspaces: {
      agent: "worker-hc",
      surface: "cli-hc",
      hcTerminalName: "worker-hc",
      bootTier: "on-demand",
      herdrAgentKind: "agy",
    },
  });

  const state = { cwd: repoDir, terms: [], nextPid: 8801 };
  const calls = [];
  const res = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart"]),
    env,
    { homeDir, spawnImpl: makeHcSpawnMock(state, calls), sleepImpl: async () => {}, nowMs: () => 1_700_000_000_000 },
  );
  assert.equal(res.status, "hc_submitted");
  assert.equal(res.output.autostart.outcome, "HC_STARTED");

  const runCall = calls.find((c) => c.args[0] === "run");
  assert.equal(runCall.shell, false);
  assert.deepEqual(runCall.args, [
    "run",
    "--bg",
    "--no-parent",
    "--outlive-parent",
    "--name",
    "worker-hc",
    "--cwd",
    repoDir,
    "--label",
    "agent=worker-hc",
    "--label",
    "tier=on-demand",
    "--",
    "agy",
  ]);
  assert.equal(
    calls.some((c) => c.args[0] === "send" && c.args[1] === "worker-hc"),
    true,
  );

  // External herdrAutostartCmd invokes [targetName, "--stagger", "0"] with shell:false
  state.terms = [];
  calls.length = 0;
  inbox.set("worker-hc", [makeGoMsg(902, "[GO] External hc boot")]);
  const baseMock = makeHcSpawnMock(state, calls);
  const extSpawn = (bin, args, opts) => {
    if (bin === "/usr/local/bin/hc-boot") {
      calls.push({ bin, args, shell: opts?.shell });
      state.terms.push(makeHcTerm(repoDir, { name: "worker-hc" }));
      return okSpawn("ok");
    }
    return baseMock(bin, args, opts);
  };
  const extRes = await runWatcherOnce(
    parseWatcherArgs([
      "--cwd",
      repoDir,
      "--mode",
      "auto",
      "--herdr-submit",
      "--herdr-autostart",
      "--herdr-autostart-cmd",
      "/usr/local/bin/hc-boot",
    ]),
    env,
    { homeDir, spawnImpl: extSpawn, sleepImpl: async () => {}, nowMs: () => 1_700_000_500_000 },
  );
  assert.equal(extRes.status, "hc_submitted");
  assert.equal(extRes.output.autostart.strategy, "external_cmd");
  const bootCall = calls.find((c) => c.bin === "/usr/local/bin/hc-boot");
  assert.deepEqual(bootCall.args, ["worker-hc", "--stagger", "0"]);
  assert.equal(bootCall.shell, false);
});

test("mail-watcher cli-hc never wakes stopped terminals for normal FYI or manual bootTier", async (t) => {
  const { homeDir, repoDir, inbox, env } = await setupHcFixture(t, {
    prefix: "agy-hc-gates-",
    inboxEntries: [
      ["worker-f", [{ id: 910, from: "coord", subject: "Re: FYI", importance: "normal", ack_required: false }]],
    ],
    workspaces: {
      agent: "worker-f",
      surface: "cli-hc",
      hcTerminalName: "worker-f",
      bootTier: "on-demand",
      dispatchAllowedFrom: ["coord"],
      dispatchRequireTag: "",
    },
    extraTop: { dispatchRequireTag: "" },
  });

  const state = { cwd: repoDir, terms: [] };
  const calls = [];
  const fyiRes = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-fyi-submit", "--herdr-autostart"]),
    env,
    { homeDir, spawnImpl: makeHcSpawnMock(state, calls), sleepImpl: async () => {}, nowMs: () => 1_700_000_000_000 },
  );
  assert.equal(fyiRes.status, "hc_deferred");
  assert.equal(fyiRes.output.autostartSkippedReason, "fyi_not_actionable");
  assert.equal(
    calls.some((c) => c.args[0] === "run"),
    false,
  );

  inbox.set("worker-f", [makeGoMsg(911, "[GO] Manual guard")]);
  const manualRes = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart"]),
    { ...env, AGY_AGENT_MAIL_BOOT_TIER: "manual" },
    { homeDir, spawnImpl: makeHcSpawnMock(state, calls), sleepImpl: async () => {}, nowMs: () => 1_700_000_000_000 },
  );
  assert.equal(manualRes.output.autostartSkippedReason, "boot_tier_manual");
  assert.equal(
    calls.some((c) => c.args[0] === "run"),
    false,
  );
});

test("conv-status recycle on cli-hc refuses busy/draft screens and executes /exit -> rm -> hc run on --apply", async (t) => {
  const { homeDir, repoDir, env } = await setupHcFixture(t, {
    prefix: "agy-hc-recycle-",
    inboxEntries: [["worker-r", []]],
    workspaces: {
      agent: "worker-r",
      surface: "cli-hc",
      hcTerminalName: "worker-r",
      herdrAgentKind: "agy",
    },
  });

  const state = {
    cwd: repoDir,
    screen: DRAFT_SCREEN,
    nextPid: 9500,
    terms: [makeHcTerm(repoDir, { name: "worker-r", status: { app: "antigravity", state: "working" } })],
  };
  const calls = [];
  const deps = {
    homeDir,
    spawnImpl: makeHcSpawnMock(state, calls),
    procReader: (pid) =>
      pid === 9500 ? { rssMiB: 280, swapMiB: 0, uptimeSec: 3 } : { rssMiB: 3100, swapMiB: 50, uptimeSec: 7200 },
    sleepImpl: () => {},
  };

  // Busy terminal is refused
  const busy = await runRecycleCommand(
    parseConvStatusArgs(["recycle", "--workspace", "worker-r", "--apply"]),
    env,
    deps,
  );
  assert.equal(busy.exitCode, 1);
  assert.equal(busy.output.reason, "refused_pane_busy");

  // Unsent user draft is refused
  state.terms[0].status.state = "idle";
  const draft = await runRecycleCommand(
    parseConvStatusArgs(["recycle", "--workspace", "worker-r", "--apply"]),
    env,
    deps,
  );
  assert.equal(draft.exitCode, 1);
  assert.equal(draft.output.reason, "refused_pane_not_clean");

  // Clean idle high-RSS terminal recycles cleanly via send /exit -> rm -> hc run ... -c
  state.screen = CLEAN_AGY_SCREEN;
  calls.length = 0;
  const ok = await runRecycleCommand(parseConvStatusArgs(["recycle", "--workspace", "worker-r", "--apply"]), env, deps);
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.output.event, "agent_mail_conv_recycled");
  assert.equal(ok.output.before.rssMiB, 3100);
  assert.equal(ok.output.after.rssMiB, 280);

  const verbs = calls.map((c) => c.args[0]);
  assert.ok(verbs.includes("send"));
  assert.ok(verbs.includes("rm"));
  assert.ok(verbs.includes("run"));
  const runCall = calls.find((c) => c.args[0] === "run");
  assert.deepEqual(runCall.args, [
    "run",
    "--bg",
    "--no-parent",
    "--outlive-parent",
    "--name",
    "worker-r",
    "--cwd",
    repoDir,
    "--label",
    "agent=worker-r",
    "--",
    "agy",
    "-c",
  ]);
  assert.equal(OMP_IDLE_SCREEN.length > 0, true);
});

test("matchHcWorkspaceTerminal ignores parent-dir shell terminals and matches exact/subdir cwds", async (t) => {
  const parentShell = makeHcTerm("/workspace", {
    address: "t1",
    name: "shell",
    reported: false,
    status: null,
    foreground: { name: "bash", cwd: "/workspace", pid: 1001 },
  });
  const siblingTerm = makeHcTerm("/workspace/repo-a-extra", {
    address: "t2",
    name: "sibling",
    foreground: { name: "agy", cwd: "/workspace/repo-a-extra", pid: 1002 },
  });
  const subdirTerm = makeHcTerm("/workspace/repo-a/packages/app", {
    address: "t3",
    name: "nested-app",
    foreground: { name: "agy", cwd: "/workspace/repo-a/packages/app", pid: 1003 },
  });
  const exactTerm = makeHcTerm("/workspace/repo-a", {
    address: "t4",
    name: "exact-app",
    foreground: { name: "agy", cwd: "/workspace/repo-a", pid: 1004 },
  });

  // Parent directory shell and sibling prefix directory must NEVER match /workspace/repo-a
  const noMatch = matchHcWorkspaceTerminal(
    { ok: true, terminals: [parentShell, siblingTerm] },
    "/workspace/repo-a",
    "linux",
    "worker-repo-a",
  );
  assert.equal(noMatch.available, true);
  assert.equal(noMatch.status, "HC_NONE");
  assert.equal(noMatch.terminal, null);

  // Terminal inside a nested subdirectory still matches /workspace/repo-a even when preferredName misses
  const subdirMatch = matchHcWorkspaceTerminal(
    { ok: true, terminals: [parentShell, subdirTerm] },
    "/workspace/repo-a",
    "linux",
    "worker-repo-a",
  );
  assert.equal(subdirMatch.available, true);
  assert.equal(subdirMatch.status, "HC_MATCHED");
  assert.equal(subdirMatch.terminal.address, "t3");

  // Exact workspace directory match takes precedence over nested subdirectory match
  const exactMatch = matchHcWorkspaceTerminal(
    { ok: true, terminals: [parentShell, subdirTerm, exactTerm] },
    "/workspace/repo-a",
    "linux",
    "worker-repo-a",
  );
  assert.equal(exactMatch.status, "HC_MATCHED");
  assert.equal(exactMatch.terminal.address, "t4");

  // Windows path normalization: parent C:\work does not match C:\work\repo-a, subdir does
  const winParent = makeHcTerm("C:\\work", {
    address: "t10",
    name: "pwsh",
    reported: false,
    status: null,
    foreground: { name: "pwsh", cwd: "C:\\work", pid: 2001 },
  });
  const winSubdir = makeHcTerm("C:\\work\\repo-a\\packages\\app", {
    address: "t11",
    name: "win-app",
    foreground: { name: "agy", cwd: "C:\\work\\repo-a\\packages\\app", pid: 2002 },
  });
  assert.equal(
    matchHcWorkspaceTerminal({ ok: true, terminals: [winParent] }, "C:\\work\\repo-a", "win32", "worker-win").status,
    "HC_NONE",
  );
  const winMatch = matchHcWorkspaceTerminal(
    { ok: true, terminals: [winParent, winSubdir] },
    "C:\\work\\repo-a",
    "win32",
    "worker-win",
  );
  assert.equal(winMatch.status, "HC_MATCHED");
  assert.equal(winMatch.terminal.address, "t11");

  // End-to-end conv-status check: stopped workspace under parent shell reports HC_NONE (not HC_OPEN / t1)
  const { homeDir, repoDir, env } = await setupHcFixture(t, {
    prefix: "agy-hc-parent-",
    inboxEntries: [["worker-stopped", []]],
    workspaces: {
      agent: "worker-stopped",
      surface: "cli-hc",
      hcTerminalName: "worker-stopped",
      herdrAgentKind: "agy",
    },
  });
  const state = {
    cwd: repoDir,
    terms: [
      makeHcTerm(homeDir, {
        address: "t1",
        name: "parent-shell",
        reported: false,
        status: null,
        foreground: { name: "bash", cwd: homeDir, pid: 3001 },
      }),
    ],
  };
  const statusRes = await runStatusCommand(parseConvStatusArgs(["--all-workspaces", "--json"]), env, {
    homeDir,
    spawnImpl: makeHcSpawnMock(state, []),
  });
  assert.equal(statusRes.exitCode, 0);
  assert.equal(statusRes.output.rows[0].runState, "HC_NONE");
});

test("mail-config parses trusted hcKeep/hcSpace/hcTab/factoryId, validates regex, and rejects untrusted .agents overrides", (t) => {
  const homeDir = makeTempDir("agy-hc-labels-cfg-");
  const repoDir = path.join(homeDir, "repo-alpha");
  const badDir = path.join(homeDir, "repo-bad");
  fs.mkdirSync(path.join(repoDir, ".agents"), { recursive: true });
  fs.mkdirSync(path.join(badDir, ".agents"), { recursive: true });
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(homeDir, ".gemini", "config"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".gemini", "config", "agent-mail.json"),
    JSON.stringify({
      serverUrl: "http://127.0.0.1:8765/mcp/",
      hubProject: "/workspace/hub",
      workspaces: {
        [repoDir]: {
          agent: "worker-alpha",
          surface: "cli-hc",
          bootTier: "core",
          hcTerminalName: "worker-alpha",
          hcKeep: true,
          hcSpace: "sp-platform/v1",
          hcTab: "tb-alpha.1",
          factoryId: "factory-platform_01",
        },
        [badDir]: {
          agent: "worker-bad",
          surface: "cli-hc",
          hcSpace: "bad space;rm",
          hcTab: "key=val",
          factoryId: "x".repeat(65),
        },
      },
    }),
  );
  // Untrusted repo-local config attempts to inject hcKeep / hcSpace / hcTab / factoryId
  fs.writeFileSync(
    path.join(repoDir, ".agents", "agent-mail.json"),
    JSON.stringify({
      hcKeep: false,
      hcSpace: "sp-evil",
      hcTab: "tb-evil",
      factoryId: "factory-evil",
    }),
  );
  fs.writeFileSync(
    path.join(badDir, ".agents", "agent-mail.json"),
    JSON.stringify({
      hcKeep: true,
      hcSpace: "sp-injected",
      hcTab: "tb-injected",
      factoryId: "factory-injected",
    }),
  );

  const env = makeIsolatedEnv(homeDir);
  const cfg = loadAgentMailConfig({ cwd: repoDir, env, homeDir });
  assert.equal(cfg.hcKeep, true);
  assert.equal(cfg.hcSpace, "sp-platform/v1");
  assert.equal(cfg.hcTab, "tb-alpha.1");
  assert.equal(cfg.factoryId, "factory-platform_01");

  // Invalid global values normalize to empty; untrusted repo fields are ignored; hcKeep defaults false
  const badCfg = loadAgentMailConfig({ cwd: badDir, env, homeDir });
  assert.equal(badCfg.hcKeep, false);
  assert.equal(badCfg.hcSpace, "");
  assert.equal(badCfg.hcTab, "");
  assert.equal(badCfg.factoryId, "");
  assert.equal(normalizeHcLabelValue("sp-valid_1.0/a"), "sp-valid_1.0/a");
  assert.equal(normalizeHcLabelValue("bad value"), "");
  assert.equal(normalizeHcLabelValue("a=b"), "");

  // Env overrides work for all 4 trusted hc fields and global hcKeep:true can be overridden to false
  const envCfg = loadAgentMailConfig({
    cwd: badDir,
    env: {
      ...env,
      AGY_AGENT_MAIL_HC_KEEP: "true",
      AGY_AGENT_MAIL_HC_SPACE: "sp-env",
      AGY_AGENT_MAIL_HC_TAB: "tb-env",
      AGY_AGENT_MAIL_FACTORY_ID: "factory-env",
    },
    homeDir,
  });
  assert.equal(envCfg.hcKeep, true);
  assert.equal(envCfg.hcSpace, "sp-env");
  assert.equal(envCfg.hcTab, "tb-env");
  assert.equal(envCfg.factoryId, "factory-env");
});

test("hc-recycle preserves --keep and merges detail labels with trusted workspace overrides", async (t) => {
  const { homeDir, repoDir, env } = await setupHcFixture(t, {
    prefix: "agy-hc-recycle-keep-",
    inboxEntries: [["worker-space", []]],
    workspaces: {
      agent: "worker-space",
      surface: "cli-hc",
      bootTier: "core",
      hcTerminalName: "worker-space",
      herdrAgentKind: "agy",
      hcKeep: false,
      hcSpace: "sp-dev",
      hcTab: "tb-worker-space",
      factoryId: "factory-dev",
    },
  });

  const state = {
    cwd: repoDir,
    screen: CLEAN_AGY_SCREEN,
    nextPid: 9700,
    terms: [
      makeHcTerm(repoDir, {
        name: "worker-space",
        keep: true,
        labels: {
          agent: "old-name",
          tier: "on-demand",
          factory: "old-factory",
          "herdr.space": "sp-old",
          "herdr.tab": "tb-old",
          "herdr.seen": "1700000000",
        },
        status: { app: "antigravity", state: "idle" },
      }),
    ],
  };
  const calls = [];
  const deps = {
    homeDir,
    spawnImpl: makeHcSpawnMock(state, calls),
    procReader: (pid) =>
      pid === 9700 ? { rssMiB: 250, swapMiB: 0, uptimeSec: 2 } : { rssMiB: 3200, swapMiB: 20, uptimeSec: 5000 },
    sleepImpl: () => {},
  };

  // Preview surfaces preserved --keep and merged trusted labels (dropping runtime herdr.seen)
  const preview = await runRecycleCommand(parseConvStatusArgs(["recycle", "--workspace", "worker-space"]), env, deps);
  assert.equal(preview.exitCode, 0);
  assert.equal(preview.output.keep, true);
  assert.deepEqual(preview.output.labels, {
    agent: "worker-space",
    tier: "core",
    factory: "factory-dev",
    "herdr.space": "sp-dev",
    "herdr.tab": "tb-worker-space",
  });

  // Apply passes --keep and all 5 --label pairs into hc run
  calls.length = 0;
  const applied = await runRecycleCommand(
    parseConvStatusArgs(["recycle", "--workspace", "worker-space", "--apply"]),
    env,
    deps,
  );
  assert.equal(applied.exitCode, 0);
  const runCall = calls.find((c) => c.args[0] === "run");
  assert.deepEqual(runCall.args, [
    "run",
    "--bg",
    "--no-parent",
    "--outlive-parent",
    "--keep",
    "--name",
    "worker-space",
    "--cwd",
    repoDir,
    "--label",
    "agent=worker-space",
    "--label",
    "tier=core",
    "--label",
    "factory=factory-dev",
    "--label",
    "herdr.space=sp-dev",
    "--label",
    "herdr.tab=tb-worker-space",
    "--",
    "agy",
    "-c",
  ]);
  assert.equal(state.terms[0].keep, true);
  assert.equal(state.terms[0].labels["herdr.space"], "sp-dev");
  assert.equal(state.terms[0].labels["herdr.seen"], undefined);

  // Also preserves existing detail labels when wsConfig leaves space/tab empty, and enables --keep from wsConfig.hcKeep
  const {
    homeDir: h2,
    repoDir: r2,
    env: e2,
  } = await setupHcFixture(t, {
    prefix: "agy-hc-recycle-fallback-",
    inboxEntries: [["worker-fb", []]],
    workspaces: { agent: "worker-fb", surface: "cli-hc", hcTerminalName: "worker-fb", hcKeep: true },
  });
  const st2 = {
    cwd: r2,
    screen: CLEAN_AGY_SCREEN,
    terms: [
      makeHcTerm(r2, {
        name: "worker-fb",
        keep: false,
        labels: { "herdr.space": "sp-live", "herdr.tab": "tb-live", factory: "f-live" },
      }),
    ],
  };
  const fbPreview = await runRecycleCommand(parseConvStatusArgs(["recycle", "--workspace", "worker-fb"]), e2, {
    homeDir: h2,
    spawnImpl: makeHcSpawnMock(st2, []),
    procReader: () => ({ rssMiB: 3000, swapMiB: 0, uptimeSec: 100 }),
  });
  assert.equal(fbPreview.output.keep, true);
  assert.equal(fbPreview.output.labels["herdr.space"], "sp-live");
  assert.equal(fbPreview.output.labels["herdr.tab"], "tb-live");
  assert.equal(fbPreview.output.labels.factory, "f-live");
});

test("watcher-hc strips herdr.space/tab for subagents and detects bare-shell terminals safely", () => {
  const subagentLabels = buildHcWorkspaceLabels({
    wsConfig: {
      agent: "worker-root",
      bootTier: "on-demand",
      factoryId: "factory-dev",
      hcSpace: "sp-dev",
      hcTab: "tb-root",
    },
    includeSpaceLabels: false,
  });
  assert.equal(subagentLabels["herdr.space"], undefined);
  assert.equal(subagentLabels["herdr.tab"], undefined);
  const subagentArgv = buildHcNativeRunArgs({
    name: "helper-1",
    cwd: "/workspace/repo-a",
    agentKind: "agy",
    keep: true,
    isSubagent: true,
    labels: { agent: "worker-root", "herdr.space": "sp-dev", "herdr.tab": "tb-root" },
  });
  assert.equal(subagentArgv.includes("--keep"), false);
  assert.equal(
    subagentArgv.some((a) => a.startsWith("herdr.space=") || a.startsWith("herdr.tab=")),
    false,
  );

  // Bare-shell detection guard: true for live unreported bash, false for reported agy, path-qualified omp, bun wrapper, or busy title
  assert.equal(
    isBareShellHcTerminal({
      state: "live",
      reported: false,
      status: null,
      foreground: { name: "bash", cwd: "/workspace/repo-a", pid: 10 },
    }),
    true,
  );
  assert.equal(
    isBareShellHcTerminal({
      state: "live",
      reported: true,
      status: { app: "antigravity", state: "working" },
      foreground: { name: "bash", cwd: "/workspace/repo-a", pid: 10 },
    }),
    false,
  );
  assert.equal(
    isBareShellHcTerminal({
      state: "live",
      reported: false,
      argv: ["/usr/local/bin/omp", "-c"],
      foreground: { name: "bash", cwd: "/workspace/repo-a", pid: 10 },
    }),
    false,
  );
  assert.equal(
    isBareShellHcTerminal({
      state: "live",
      reported: false,
      argv: ["bun", "/opt/tools/omp.js", "-c"],
      foreground: { name: "bash", cwd: "/workspace/repo-a", pid: 10 },
    }),
    false,
  );
  assert.equal(
    isBareShellHcTerminal({
      state: "live",
      reported: false,
      title: "π ⠸ running tests",
      foreground: { name: "bash", cwd: "/workspace/repo-a", pid: 10 },
    }),
    false,
  );
  // Transient hc get errors must NOT be treated as terminal exit
  assert.equal(isHcTerminalExited({ ok: false, notFound: false, error: "hc_get_failed" }), false);
  assert.equal(isHcTerminalExited({ ok: false, notFound: true, error: "hc_not_found" }), true);
  assert.equal(isHcTerminalExited({ ok: true, terminal: { state: "finished" } }), true);
});

test("watcher-hc reclaims stale bare-shell terminals before native hc run with --keep and labels, and refuses occupied non-shell agents", async (t) => {
  const { homeDir, repoDir, inbox, env } = await setupHcFixture(t, {
    prefix: "agy-hc-reclaim-",
    inboxEntries: [["worker-keep", [makeGoMsg(950, "[GO] Reclaim stale shell and wake")]]],
    workspaces: {
      agent: "worker-keep",
      surface: "cli-hc",
      bootTier: "on-demand",
      hcTerminalName: "worker-keep",
      herdrAgentKind: "agy",
      hcKeep: true,
      hcSpace: "sp-core",
      hcTab: "tb-worker-keep",
      factoryId: "factory-core",
    },
  });

  const state = {
    cwd: repoDir,
    nextPid: 9801,
    terms: [
      makeHcTerm(repoDir, {
        address: "t4",
        name: "worker-keep",
        keep: true,
        state: "live",
        reported: false,
        status: null,
        argv: ["/bin/bash"],
        foreground: { name: "bash", cwd: repoDir, pid: 4100 },
      }),
    ],
  };
  const calls = [];
  const res = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart"]),
    env,
    { homeDir, spawnImpl: makeHcSpawnMock(state, calls), sleepImpl: async () => {}, nowMs: () => 1_700_000_000_000 },
  );
  assert.equal(res.status, "hc_submitted");
  assert.equal(res.output.autostart.outcome, "HC_STARTED");
  assert.equal(res.output.autostart.reclaimedStaleShell, true);

  // Verify exact reclaim order: kill -> rm -> run (with --keep and all 5 labels) -> send
  const verbs = calls.map((c) => c.args[0]);
  const killIdx = verbs.indexOf("kill");
  const rmIdx = verbs.indexOf("rm");
  const runIdx = verbs.indexOf("run");
  const sendIdx = verbs.indexOf("send");
  assert.ok(killIdx >= 0 && rmIdx > killIdx && runIdx > rmIdx && sendIdx > runIdx);
  assert.deepEqual(calls[killIdx].args, ["kill", "worker-keep"]);
  assert.deepEqual(calls[rmIdx].args, ["rm", "worker-keep"]);
  assert.deepEqual(calls[runIdx].args, [
    "run",
    "--bg",
    "--no-parent",
    "--outlive-parent",
    "--keep",
    "--name",
    "worker-keep",
    "--cwd",
    repoDir,
    "--label",
    "agent=worker-keep",
    "--label",
    "tier=on-demand",
    "--label",
    "factory=factory-core",
    "--label",
    "herdr.space=sp-core",
    "--label",
    "herdr.tab=tb-worker-keep",
    "--",
    "agy",
  ]);

  // Fail-closed: if a live non-shell terminal (e.g. error-state agent) occupies targetName, NEVER kill it
  inbox.set("worker-keep", [makeGoMsg(951, "[GO] Do not kill non-shell agent")]);
  state.terms = [
    makeHcTerm(repoDir, {
      address: "t5",
      name: "worker-keep",
      state: "live",
      reported: true,
      status: { app: "antigravity", state: "error" },
      foreground: { name: "agy", cwd: repoDir, pid: 4200 },
    }),
  ];
  calls.length = 0;
  const occupiedRes = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart"]),
    env,
    { homeDir, spawnImpl: makeHcSpawnMock(state, calls), sleepImpl: async () => {}, nowMs: () => 1_700_000_500_000 },
  );
  assert.equal(occupiedRes.status, "herdr_autostart_failed");
  assert.equal(occupiedRes.output.reason, "target_name_occupied");
  assert.equal(
    calls.some((c) => c.args[0] === "kill" || c.args[0] === "rm"),
    false,
  );

  // Leftover exited (state: "finished") terminal holding targetName is cleaned with hc rm (without hc kill) before hc run
  inbox.set("worker-keep", [makeGoMsg(952, "[GO] Clean finished terminal before wake")]);
  state.terms = [makeHcTerm(repoDir, { address: "t6", name: "worker-keep", state: "finished", keep: true })];
  calls.length = 0;
  const finRes = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart"]),
    env,
    { homeDir, spawnImpl: makeHcSpawnMock(state, calls), sleepImpl: async () => {}, nowMs: () => 1_700_001_000_000 },
  );
  assert.equal(finRes.status, "hc_submitted");
  assert.equal(
    calls.some((c) => c.args[0] === "kill"),
    false,
  );
  assert.equal(
    calls.some((c) => c.args[0] === "rm" && c.args[1] === "worker-keep"),
    true,
  );
});
