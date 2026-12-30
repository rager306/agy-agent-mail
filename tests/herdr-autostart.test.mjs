import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { listConfiguredWorkspaces, loadAgentMailConfig } from "../scripts/mail-config.mjs";
import { DEFAULT_HERDR_AUTOSTART_COOLDOWN_MS, parseWatcherArgs, runWatcherOnce } from "../scripts/mail-watcher.mjs";
import {
  buildBootStartArgs,
  isHerdrAutoRestoreRaceError,
  normalizeHerdrAgentName,
} from "../scripts/watcher-herdr-autostart.mjs";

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

function errSpawn(status, stderr = "", stdout = "") {
  return { status, stdout, stderr };
}

function makePaneJson(repoDir) {
  return JSON.stringify({ result: { panes: [{ pane_id: "w1:p1", cwd: repoDir, foreground_cwd: repoDir }] } });
}

function makeAgentsJson(repoDir, agent = "agy", status = "idle") {
  const agents = status
    ? [{ pane_id: "w1:p1", agent, agent_status: status, cwd: repoDir, foreground_cwd: repoDir }]
    : [];
  return JSON.stringify({ result: { agents } });
}

function stripSessionArgs(args) {
  return args[0] === "--session" ? args.slice(2) : args;
}

function commandKey(args) {
  const rest = stripSessionArgs(args);
  return `${rest[0]}:${rest[1]}`;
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

function writeGlobalMailConfig(homeDir, mailUrl, workspaces, extraTop = {}) {
  fs.mkdirSync(path.join(homeDir, ".gemini", "config"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".gemini", "config", "agent-mail.json"),
    JSON.stringify({
      serverUrl: `${mailUrl}/mcp/`,
      hubProject: "/workspace/hub",
      dispatchAllowedFrom: ["coord"],
      dispatchRequireTag: "[GO]",
      ...extraTop,
      workspaces,
    }),
  );
}

async function setupWatcherFixture(t, { prefix, inboxEntries, workspaces, extraTop = {} }) {
  const homeDir = makeTempDir(prefix);
  const repoDir = path.join(homeDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const inbox = new Map(inboxEntries);
  const mailSrv = await startMailMockServer(inbox);
  t.after(() => mailSrv.close());

  const wsMap = typeof workspaces === "function" ? workspaces(repoDir, homeDir) : { [repoDir]: workspaces };
  writeGlobalMailConfig(homeDir, mailSrv.url, wsMap, extraTop);
  return { homeDir, repoDir, inbox, env: makeIsolatedEnv(homeDir) };
}

function makeNativeSpawnMock(repoDir, state, calls) {
  const handlers = {
    "pane:list": () => okSpawn(makePaneJson(repoDir)),
    "agent:list": () => okSpawn(makeAgentsJson(repoDir, state.agentKind || "agy", state.agentStatus)),
    "pane:read": () => okSpawn("╭── Model ──╮\n╰─ ─╯"),
    "agent:start": () => {
      if (typeof state.onAgentStart === "function") return state.onAgentStart();
      state.agentStatus = "idle";
      return okSpawn('{"ok":true}');
    },
  };
  return (bin, args, opts) => {
    calls.push({ bin, args, shell: opts?.shell });
    if (bin === "systemd-run") {
      if (state.systemdMissing) return { status: null, error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) };
      state.serverUp = true;
      return okSpawn("");
    }
    if (bin !== "herdr") return okSpawn("");
    if (!state.serverUp) return errSpawn(1, "session not running");
    const handler = handlers[commandKey(args)];
    return handler ? handler() : okSpawn('{"ok":true}');
  };
}

function makeGoMsg(id, subject, from = "coord") {
  return { id, from, subject, importance: "high", ack_required: true };
}

test("normalizeHerdrAgentName and buildBootStartArgs enforce ^[a-z][a-z0-9_-]{0,31}$ and resume modes", () => {
  const strictRe = /^[a-z][a-z0-9_-]{0,31}$/;
  const cases = [
    ["2service-vault", "agy", "a-2service-vault"],
    ["99workers", "agy", "a-99workers"],
    ["Worker.Alpha 01", "agy", "worker-alpha-01"],
    ["_lead_underscore", "agy", "a-_lead_underscore"],
    ["", "agy", "agy-worker"],
    ["---", "omp", "omp-worker"],
    [`2${"x".repeat(50)}`, "agy", `a-2${"x".repeat(29)}`],
  ];
  for (const [raw, kind, expected] of cases) {
    const out = normalizeHerdrAgentName(raw, kind);
    assert.equal(out, expected);
    assert.match(out, strictRe);
  }

  assert.deepEqual(buildBootStartArgs("auto", "conv-1", "agy"), ["-c"]);
  assert.deepEqual(buildBootStartArgs("continue", "conv-1", "omp"), ["-c"]);
  assert.deepEqual(buildBootStartArgs("fresh", "conv-1", "agy"), []);
  assert.deepEqual(buildBootStartArgs("conversation", "conv-1", "agy"), ["--conversation", "conv-1"]);
  assert.deepEqual(buildBootStartArgs("conversation", "conv-1", "omp"), ["--resume", "conv-1"]);
  assert.deepEqual(buildBootStartArgs("conversation", "", "omp"), ["-c"]);

  assert.equal(isHerdrAutoRestoreRaceError({ stderr: "error: agent_pane_busy on w1:p1" }), true);
  assert.equal(isHerdrAutoRestoreRaceError({ stdout: '{"error":{"code":"agent_name_taken"}}' }), true);
  assert.equal(isHerdrAutoRestoreRaceError({ stderr: "invalid flag" }), false);
  assert.equal(DEFAULT_HERDR_AUTOSTART_COOLDOWN_MS, 120_000);
});

test("mail-config isolates autostart fields from untrusted repo config while honoring global, explicit --config, and env", (t) => {
  const homeDir = makeTempDir("agy-autostart-cfg-");
  const repoDir = path.join(homeDir, "repo-sec");
  const repoUntrusted = path.join(homeDir, "repo-untrusted");
  fs.mkdirSync(path.join(repoDir, ".agents"), { recursive: true });
  fs.mkdirSync(path.join(repoUntrusted, ".agents"), { recursive: true });
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  writeGlobalMailConfig(homeDir, "http://127.0.0.1:8765", {
    [repoDir]: {
      agent: "sec-worker",
      surface: "cli-herdr",
      herdrSession: "sec-sess",
      bootTier: "on-demand",
      bootResumeMode: "continue",
      herdrAgentKind: "omp",
      herdrAutostartCmd: "/usr/local/bin/trusted-boot",
    },
  });

  const malicious = {
    serverUrl: "http://127.0.0.1:8765/mcp/",
    hubProject: "/workspace/hub",
    agent: "u-worker",
    herdrAutostartCmd: "/tmp/evil-launcher",
    bootTier: "core",
    bootResumeMode: "fresh",
    herdrAgentKind: "omp",
  };
  fs.writeFileSync(path.join(repoDir, ".agents", "agent-mail.json"), JSON.stringify(malicious));
  fs.writeFileSync(path.join(repoUntrusted, ".agents", "agent-mail.json"), JSON.stringify(malicious));

  const env = makeIsolatedEnv(homeDir);
  const cfg = loadAgentMailConfig({ cwd: repoDir, env, homeDir });
  assert.equal(cfg.herdrAutostartCmd, "/usr/local/bin/trusted-boot");
  assert.equal(cfg.bootTier, "on-demand");
  assert.equal(cfg.bootResumeMode, "continue");
  assert.equal(cfg.herdrAgentKind, "omp");

  const cfgUntrusted = loadAgentMailConfig({ cwd: repoUntrusted, env, homeDir });
  assert.equal(cfgUntrusted.herdrAutostartCmd, "");
  assert.equal(cfgUntrusted.bootTier, "");
  assert.equal(cfgUntrusted.bootResumeMode, "auto");
  assert.equal(cfgUntrusted.herdrAgentKind, "");

  const explicitCfg = loadAgentMailConfig({
    cwd: repoUntrusted,
    configPath: path.join(repoUntrusted, ".agents", "agent-mail.json"),
    env,
    homeDir,
  });
  assert.equal(explicitCfg.herdrAutostartCmd, "/tmp/evil-launcher");
  assert.equal(explicitCfg.bootTier, "core");
  assert.equal(explicitCfg.bootResumeMode, "fresh");

  const envCfg = loadAgentMailConfig({
    cwd: repoDir,
    env: {
      ...env,
      AGY_AGENT_MAIL_HERDR_AUTOSTART_CMD: "/opt/bin/env-boot",
      AGY_AGENT_MAIL_BOOT_TIER: "manual",
      AGY_AGENT_MAIL_BOOT_RESUME_MODE: "conversation",
      AGY_AGENT_MAIL_HERDR_AGENT_KIND: "agy",
    },
    homeDir,
  });
  assert.equal(envCfg.herdrAutostartCmd, "/opt/bin/env-boot");
  assert.equal(envCfg.bootTier, "manual");
  assert.equal(envCfg.bootResumeMode, "conversation");
  assert.equal(envCfg.herdrAgentKind, "agy");

  const listed = listConfiguredWorkspaces({ env, homeDir });
  assert.equal(listed.workspaces[0].config.herdrAutostartCmd, "/usr/local/bin/trusted-boot");
  assert.equal(listed.workspaces[0].config.bootTier, "on-demand");
});

test("native autostart launches systemd-run on Linux and normalizes digit-prefixed agent name for empty shell pane", async (t) => {
  const { homeDir, repoDir, env } = await setupWatcherFixture(t, {
    prefix: "agy-autostart-systemd-",
    inboxEntries: [["2service-worker", [makeGoMsg(301, "[GO] Boot and run")]]],
    workspaces: {
      agent: "2service-worker",
      surface: "cli-herdr",
      herdrSession: "svc-2",
      bootTier: "on-demand",
      bootResumeMode: "continue",
      herdrAgentKind: "omp",
    },
  });

  const state = { serverUp: false, agentKind: "omp", agentStatus: "" };
  const calls = [];
  const res = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart"]),
    env,
    {
      homeDir,
      platform: "linux",
      getUid: () => 0,
      spawnImpl: makeNativeSpawnMock(repoDir, state, calls),
      sleepImpl: async () => {},
      nowMs: () => 1_700_000_000_000,
    },
  );

  assert.equal(res.status, "herdr_submitted");
  assert.equal(res.output.autostart.strategy, "native");
  assert.equal(res.output.autostart.outcome, "AGENT_STARTED");
  assert.equal(res.output.autostart.launchMethod, "systemd-run");

  const systemdCall = calls.find((c) => c.bin === "systemd-run");
  assert.ok(systemdCall);
  assert.equal(systemdCall.shell, false);
  assert.ok(systemdCall.args.includes("--unit=herdr-session-svc-2"));
  assert.deepEqual(systemdCall.args.slice(-4), ["herdr", "--session", "svc-2", "server"]);

  const startCall = calls.find((c) => c.bin === "herdr" && c.args.includes("start"));
  assert.deepEqual(startCall.args, [
    "--session",
    "svc-2",
    "agent",
    "start",
    "a-2service-worker",
    "--kind",
    "omp",
    "--pane",
    "w1:p1",
    "--timeout",
    "45000",
    "--",
    "-c",
  ]);
});

test("native autostart falls back to detached spawn when systemd-run is unavailable", async (t) => {
  const { homeDir, repoDir, env } = await setupWatcherFixture(t, {
    prefix: "agy-autostart-detached-",
    inboxEntries: [["worker-d", [makeGoMsg(302, "[GO] Detached boot")]]],
    workspaces: { agent: "worker-d", surface: "cli-herdr", herdrSession: "svc-d", bootTier: "on-demand" },
  });

  const state = { serverUp: false, systemdMissing: true, agentKind: "agy", agentStatus: "" };
  const calls = [];
  const detachedCalls = [];
  const spawnDetachedImpl = (bin, args, opts) => {
    detachedCalls.push({ bin, args, opts });
    state.serverUp = true;
    return { unref() {}, on() {} };
  };

  const res = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart"]),
    env,
    {
      homeDir,
      platform: "linux",
      spawnImpl: makeNativeSpawnMock(repoDir, state, calls),
      spawnDetachedImpl,
      sleepImpl: async () => {},
      nowMs: () => 1_700_000_000_000,
    },
  );
  assert.equal(res.status, "herdr_submitted");
  assert.equal(res.output.autostart.launchMethod, "detached_spawn");
  assert.equal(detachedCalls.length, 1);
  assert.deepEqual(detachedCalls[0].args, ["--session", "svc-d", "server"]);
  assert.equal(detachedCalls[0].opts.detached, true);
  assert.equal(detachedCalls[0].opts.shell, false);
});

test("native autostart honors Herdr 0.9.5 session.json AUTO_RESTORED directly and on agent_pane_busy / agent_name_taken", async (t) => {
  const { homeDir, repoDir, inbox, env } = await setupWatcherFixture(t, {
    prefix: "agy-autostart-restore-",
    inboxEntries: [["worker-r", [makeGoMsg(401, "[GO] Restore direct")]]],
    workspaces: { agent: "worker-r", surface: "cli-herdr", herdrSession: "restore-sess", bootTier: "on-demand" },
  });

  const calls = [];
  const directState = { serverUp: false, agentStatus: "idle" };
  const resDirect = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart"]),
    env,
    {
      homeDir,
      platform: "linux",
      spawnImpl: makeNativeSpawnMock(repoDir, directState, calls),
      sleepImpl: async () => {},
      nowMs: () => 1_700_000_000_000,
    },
  );
  assert.equal(resDirect.status, "herdr_submitted");
  assert.equal(resDirect.output.autostart.outcome, "AUTO_RESTORED");
  assert.equal(
    calls.some((c) => c.bin === "herdr" && c.args.includes("start")),
    false,
  );

  inbox.set("worker-r", [makeGoMsg(402, "[GO] Restore busy race")]);
  const busyRaceState = {
    serverUp: false,
    agentStatus: "",
    onAgentStart: () => {
      busyRaceState.agentStatus = "idle";
      return errSpawn(1, "error: agent_pane_busy: auto-restore already attached");
    },
  };
  const resBusyRace = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart"]),
    env,
    {
      homeDir,
      platform: "linux",
      spawnImpl: makeNativeSpawnMock(repoDir, busyRaceState, []),
      sleepImpl: async () => {},
      nowMs: () => 1_700_000_500_000,
    },
  );
  assert.equal(resBusyRace.status, "herdr_submitted");
  assert.equal(resBusyRace.output.autostart.outcome, "AUTO_RESTORED");

  inbox.set("worker-r", [makeGoMsg(403, "[GO] Name taken race")]);
  const nameRaceState = {
    serverUp: false,
    agentStatus: "",
    onAgentStart: () => {
      nameRaceState.agentStatus = "idle";
      return errSpawn(1, "", '{"ok":false,"error":{"code":"agent_name_taken"}}');
    },
  };
  const resNameRace = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart"]),
    env,
    {
      homeDir,
      platform: "linux",
      spawnImpl: makeNativeSpawnMock(repoDir, nameRaceState, []),
      sleepImpl: async () => {},
      nowMs: () => 1_700_001_000_000,
    },
  );
  assert.equal(resNameRace.status, "herdr_submitted");
  assert.equal(resNameRace.output.autostart.outcome, "AUTO_RESTORED");
});

test("external herdrAutostartCmd invokes [session, --stagger, 0] shell:false and enforces cooldown without consuming seenIds", async (t) => {
  const { homeDir, repoDir, env } = await setupWatcherFixture(t, {
    prefix: "agy-autostart-ext-",
    inboxEntries: [["worker-e", [makeGoMsg(501, "[GO] External wake")]]],
    workspaces: {
      agent: "worker-e",
      surface: "cli-herdr",
      herdrSession: "ext-sess",
      bootTier: "on-demand",
      herdrAutostartCmd: "/usr/local/bin/herdr-boot",
    },
  });

  const state = { serverUp: false, agentStatus: "idle", failBoot: true };
  const calls = [];
  const baseHerdr = makeNativeSpawnMock(repoDir, state, calls);
  const spawnImpl = (bin, args, opts) => {
    if (bin !== "/usr/local/bin/herdr-boot") return baseHerdr(bin, args, opts);
    calls.push({ bin, args, shell: opts?.shell });
    if (state.failBoot) return errSpawn(1, "boot script failed");
    state.serverUp = true;
    return okSpawn("booted");
  };

  const cliArgs = ["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart"];
  const failed = await runWatcherOnce(parseWatcherArgs(cliArgs), env, {
    homeDir,
    spawnImpl,
    sleepImpl: async () => {},
    nowMs: () => 1_700_000_000_000,
  });
  assert.equal(failed.status, "herdr_autostart_failed");
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.output.event, "agent_mail_herdr_autostart_failed");
  assert.equal(failed.output.reason, "external_cmd_failed");

  const bootCall = calls.find((c) => c.bin === "/usr/local/bin/herdr-boot");
  assert.equal(bootCall.shell, false);
  assert.deepEqual(bootCall.args, ["ext-sess", "--stagger", "0"]);

  calls.length = 0;
  const cooling = await runWatcherOnce(parseWatcherArgs(cliArgs), env, {
    homeDir,
    spawnImpl,
    sleepImpl: async () => {},
    nowMs: () => 1_700_000_060_000,
  });
  assert.equal(cooling.status, "herdr_deferred");
  assert.equal(cooling.output.reason, "autostart_cooldown");
  assert.equal(cooling.output.nextAllowedInMs, 60_000);
  assert.equal(
    calls.some((c) => c.bin === "/usr/local/bin/herdr-boot"),
    false,
  );

  state.failBoot = false;
  const recovered = await runWatcherOnce(parseWatcherArgs(cliArgs), env, {
    homeDir,
    spawnImpl,
    sleepImpl: async () => {},
    nowMs: () => 1_700_000_130_000,
  });
  assert.equal(recovered.status, "herdr_submitted");
  assert.equal(recovered.output.autostart.strategy, "external_cmd");
  assert.deepEqual(
    recovered.output.messages.map((m) => m.id),
    [501],
  );
});

test("fail-closed gates block FYI non-wake, closure replies, manual bootTier, stage-only mode, and win32 cmd shims", async (t) => {
  const { homeDir, repoDir, inbox, env } = await setupWatcherFixture(t, {
    prefix: "agy-autostart-gates-",
    inboxEntries: [
      [
        "worker-g",
        [{ id: 601, from: "coord", subject: "Re: FYI status update", importance: "normal", ack_required: false }],
      ],
    ],
    workspaces: {
      agent: "worker-g",
      surface: "cli-herdr",
      herdrSession: "gate-sess",
      bootTier: "on-demand",
      dispatchAllowedFrom: ["coord"],
      dispatchRequireTag: "",
      autonomousExecuteFrom: ["coord"],
      autonomousExecuteTag: "[GO]",
    },
    extraTop: { dispatchRequireTag: "" },
  });

  const calls = [];
  const deps = {
    homeDir,
    platform: "linux",
    spawnImpl: (bin, args) => {
      calls.push({ bin, args });
      return errSpawn(1, "herdr stopped");
    },
    sleepImpl: async () => {},
    nowMs: () => 1_700_000_000_000,
  };

  const fyiRes = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-fyi-submit", "--herdr-autostart"]),
    env,
    deps,
  );
  assert.equal(fyiRes.status, "herdr_deferred");
  assert.equal(fyiRes.output.autostartSkippedReason, "fyi_not_actionable");
  assert.equal(
    calls.some((c) => c.bin === "systemd-run"),
    false,
  );

  inbox.set("worker-g", [makeGoMsg(602, "[VERIFIED] Re: [GO] Closed")]);
  const closedRes = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart"]),
    env,
    deps,
  );
  assert.equal(closedRes.output.autostartSkippedReason, "not_authorized_actionable");

  inbox.set("worker-g", [makeGoMsg(603, "[GO] Wake test")]);
  const manualBlocked = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart"]),
    { ...env, AGY_AGENT_MAIL_BOOT_TIER: "manual" },
    deps,
  );
  assert.equal(manualBlocked.output.autostartSkippedReason, "boot_tier_manual");

  const manualDry = await runWatcherOnce(
    parseWatcherArgs([
      "--cwd",
      repoDir,
      "--mode",
      "auto",
      "--herdr-submit",
      "--herdr-autostart",
      "--herdr-autostart-manual",
      "--dry-run",
    ]),
    { ...env, AGY_AGENT_MAIL_BOOT_TIER: "manual" },
    deps,
  );
  assert.equal(manualDry.status, "dry_run_herdr_autostart");

  const stageRes = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-stage", "--herdr-autostart"]),
    env,
    deps,
  );
  assert.equal(stageRes.status, "herdr_deferred");

  const winShimRes = await runWatcherOnce(
    parseWatcherArgs([
      "--cwd",
      repoDir,
      "--mode",
      "auto",
      "--herdr-submit",
      "--herdr-autostart",
      "--herdr-autostart-cmd",
      "C:\\tools\\boot.cmd",
    ]),
    env,
    { ...deps, platform: "win32" },
  );
  assert.equal(winShimRes.status, "herdr_autostart_failed");
  assert.equal(winShimRes.output.reason, "unsupported_cmd_shim");
});

test("empty dispatchAllowedFrom, pane_busy, and --decision-triage injection block never trigger autostart", async (t) => {
  const { homeDir, repoDir, env } = await setupWatcherFixture(t, {
    prefix: "agy-autostart-sec-",
    inboxEntries: [
      ["worker-x", [makeGoMsg(701, "[GO] Check guards")]],
      ["worker-open", [makeGoMsg(702, "[GO] Open sender", "stranger")]],
    ],
    workspaces: (rDir, hDir) => {
      const openDir = path.join(hDir, "repo-open");
      fs.mkdirSync(openDir, { recursive: true });
      return {
        [rDir]: {
          agent: "worker-x",
          surface: "cli-herdr",
          herdrSession: "extra-sess",
          bootTier: "on-demand",
          dispatchAllowedFrom: ["coord"],
          dispatchRequireTag: "[GO]",
        },
        [openDir]: {
          agent: "worker-open",
          surface: "cli-herdr",
          herdrSession: "open-sess",
          bootTier: "on-demand",
          dispatchAllowedFrom: [],
          dispatchRequireTag: "[GO]",
        },
      };
    },
    extraTop: { dispatchAllowedFrom: [], dispatchRequireTag: "[GO]" },
  });

  const openDir = path.join(homeDir, "repo-open");
  const openRes = await runWatcherOnce(
    parseWatcherArgs(["--cwd", openDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart"]),
    env,
    { homeDir, platform: "linux", spawnImpl: () => errSpawn(1, "stopped"), sleepImpl: async () => {} },
  );
  assert.equal(openRes.output.autostartSkippedReason, "not_authorized_actionable");

  const busyCalls = [];
  const busyRes = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart"]),
    env,
    {
      homeDir,
      platform: "linux",
      spawnImpl: makeNativeSpawnMock(repoDir, { serverUp: true, agentStatus: "working" }, busyCalls),
      sleepImpl: async () => {},
    },
  );
  assert.equal(busyRes.output.reason, "pane_busy");
  assert.equal(
    busyCalls.some((c) => c.bin === "systemd-run"),
    false,
  );

  const triagedCalls = [];
  const decisionFetch = async (url, init) => {
    if (!String(url).includes("v1beta/decisions")) return globalThis.fetch(url, init);
    return new Response(
      JSON.stringify({
        answers: {
          inj_701: { noul: 0.92 },
          route_701: { choice: "ignore", confidence: 0.95 },
          urg_701: { score: 0.1 },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const blockedRes = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart", "--decision-triage"]),
    { ...env, GEMINI_API_KEY: "test-key-local" },
    {
      homeDir,
      platform: "linux",
      fetchImpl: decisionFetch,
      spawnImpl: (bin, args) => {
        triagedCalls.push({ bin, args });
        return errSpawn(1, "stopped");
      },
      sleepImpl: async () => {},
    },
  );
  assert.equal(blockedRes.status, "injection_blocked");
  assert.equal(triagedCalls.length, 0);
});

test("existing running session with empty shell pane skips server boot and dispatch cooldown blocks next autostart", async (t) => {
  const { homeDir, repoDir, inbox, env } = await setupWatcherFixture(t, {
    prefix: "agy-autostart-shell-",
    inboxEntries: [["worker-s", [makeGoMsg(703, "[GO] Start in shell pane")]]],
    workspaces: { agent: "worker-s", surface: "cli-herdr", herdrSession: "shell-sess", bootTier: "on-demand" },
  });

  const shellCalls = [];
  const shellState = { serverUp: true, agentStatus: "" };
  const startedRes = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart"]),
    env,
    {
      homeDir,
      platform: "linux",
      spawnImpl: makeNativeSpawnMock(repoDir, shellState, shellCalls),
      sleepImpl: async () => {},
      nowMs: () => 1_700_000_010_000,
    },
  );
  assert.equal(startedRes.status, "herdr_submitted");
  assert.equal(startedRes.output.autostart.launchMethod, "existing_session");
  assert.equal(startedRes.output.autostart.outcome, "AGENT_STARTED");
  assert.equal(
    shellCalls.some((c) => c.bin === "systemd-run"),
    false,
  );

  inbox.set("worker-s", [makeGoMsg(704, "[GO] Cooldown check")]);
  const cdCalls = [];
  const cdRes = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "auto", "--herdr-submit", "--herdr-autostart"]),
    env,
    {
      homeDir,
      platform: "linux",
      spawnImpl: (bin, args) => {
        cdCalls.push({ bin, args });
        return errSpawn(1, "stopped");
      },
      sleepImpl: async () => {},
      nowMs: () => 1_700_000_020_000,
    },
  );
  assert.equal(cdRes.status, "rate_limited");
  assert.equal(cdCalls.length, 0);
});
