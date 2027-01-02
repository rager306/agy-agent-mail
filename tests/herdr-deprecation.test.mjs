import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  parseConvStatusArgs,
  runDispatchCommand,
  runRecycleCommand,
  runStatusCommand,
} from "../scripts/conv-status.mjs";
import { resetHerdrDeprecationWarningForTest } from "../scripts/herdr-legacy-adapter.mjs";
import { parseWatcherArgs, runWatcherOnce } from "../scripts/mail-watcher.mjs";

const CLEAN_SCREEN = [
  "Done.",
  "──────────────────────────────",
  "> Type a message",
  "──────────────────────────────",
].join("\n");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMcpFetch(messages = []) {
  return async (_url, init) => {
    const body = JSON.parse(String(init?.body || "{}"));
    const payload =
      body.method === "initialize"
        ? { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05" } }
        : {
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: JSON.stringify(messages) }] },
          };
    const raw = JSON.stringify(payload);
    return {
      ok: true,
      status: 200,
      headers: new Map([
        ["content-type", "application/json"],
        ["mcp-session-id", "sess-1"],
      ]),
      text: async () => raw,
      json: async () => payload,
    };
  };
}

function setupConfig(tmp, surface, extra = {}) {
  const wsDir = path.join(tmp, `ws-${surface}`);
  const cfgDir = path.join(tmp, ".gemini", "config");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  const cfgPath = path.join(cfgDir, "agent-mail.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      serverUrl: "http://127.0.0.1:8765/mcp/",
      hubProject: "/hub",
      workspaces: {
        [wsDir]: {
          agent: "worker-a",
          surface,
          dispatchAllowedFrom: ["hq"],
          dispatchRequireTag: "[GO]",
          ...extra,
        },
      },
    }),
    "utf8",
  );
  return { wsDir, cfgPath };
}

test("cli-hc paths emit zero cli-herdr deprecation warnings", async (t) => {
  const tmp = makeTempDir("mail-hc-no-warn-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  resetHerdrDeprecationWarningForTest();

  const { wsDir, cfgPath } = setupConfig(tmp, "cli-hc", { hcTerminalName: "worker-a" });
  const warnings = [];
  const stderr = { write: (s) => warnings.push(s) };
  const spawnImpl = (_bin, args) => {
    if (args[0] === "ls") {
      return {
        status: 0,
        stdout: JSON.stringify({ terminals: [{ address: "t1", name: "worker-a", cwd: wsDir, state: "live" }] }),
        stderr: "",
      };
    }
    if (args[0] === "get") {
      return {
        status: 0,
        stdout: JSON.stringify({
          address: "t1",
          name: "worker-a",
          cwd: wsDir,
          state: "live",
          reported: true,
          status: { app: "antigravity", state: "idle" },
        }),
        stderr: "",
      };
    }
    return { status: 0, stdout: "", stderr: "" };
  };

  const statusOpts = parseConvStatusArgs(["status", "--config", cfgPath, "--all-workspaces"]);
  const statusRes = await runStatusCommand(
    statusOpts,
    { HOME: tmp },
    {
      homeDir: tmp,
      spawnImpl,
      stderr,
      fetchImpl: makeMcpFetch([]),
    },
  );
  assert.equal(statusRes.ok, true);
  assert.equal(warnings.length, 0);
});

function createMockHerdrSpawn(wsDir) {
  const responders = {
    "session:list": () => ({ status: 0, stdout: "", stderr: "" }),
    "agent:list": () => ({
      status: 0,
      stdout: JSON.stringify({
        result: { agents: [{ pane_id: "w1:p1", cwd: wsDir, agent: "agy", agent_status: "idle" }] },
      }),
      stderr: "",
    }),
    "pane:list": () => ({
      status: 0,
      stdout: JSON.stringify({ result: { panes: [{ pane_id: "w1:p1", cwd: wsDir }] } }),
      stderr: "",
    }),
    "pane:process-info": () => ({
      status: 0,
      stdout: JSON.stringify({
        result: { process_info: { shell_pid: 100, foreground_processes: [{ pid: 200, name: "agy" }] } },
      }),
      stderr: "",
    }),
    "agent:read": () => ({ status: 0, stdout: CLEAN_SCREEN, stderr: "" }),
  };
  return (_bin, args) => {
    const fn = responders[`${args[0]}:${args[1]}`];
    return fn ? fn() : { status: 0, stdout: "", stderr: "" };
  };
}

test("cli-herdr status, dispatch, recycle, and mail-watcher lazily load legacy adapter and emit one bounded deprecation warning", async (t) => {
  const tmp = makeTempDir("mail-herdr-dep-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { wsDir, cfgPath } = setupConfig(tmp, "cli-herdr");
  const spawnHerdr = createMockHerdrSpawn(wsDir);

  // 1. conv-status status emits 1 bounded warning naming 1.10.x, 2.26.x, cli-hc
  resetHerdrDeprecationWarningForTest();
  const statusWarnings = [];
  const statusRes = await runStatusCommand(
    parseConvStatusArgs(["status", "--config", cfgPath, "--all-workspaces"]),
    { HOME: tmp },
    {
      homeDir: tmp,
      spawnImpl: spawnHerdr,
      stderr: { write: (s) => statusWarnings.push(s) },
      procReader: () => ({ rssMiB: 1024, swapMiB: 0, uptimeSec: 120 }),
      fetchImpl: makeMcpFetch([]),
    },
  );
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.output.rows[0].runState, "HERDR_IDLE");
  assert.equal(statusWarnings.length, 1);
  assert.match(statusWarnings[0], /1\.10\.x/);
  assert.match(statusWarnings[0], /2\.26\.x/);
  assert.match(statusWarnings[0], /cli-hc/);

  // 2. conv-status dispatch works unchanged and emits once after reset
  resetHerdrDeprecationWarningForTest();
  const dispatchWarnings = [];
  const dispatchRes = await runDispatchCommand(
    parseConvStatusArgs(["dispatch", "--config", cfgPath, "--workspace", wsDir, "--message-id", "501", "--dry-run"]),
    { HOME: tmp },
    {
      homeDir: tmp,
      spawnImpl: spawnHerdr,
      stderr: { write: (s) => dispatchWarnings.push(s) },
      fetchImpl: makeMcpFetch([{ id: 501, from: "hq", subject: "[GO] Test", importance: "high", ack_required: true }]),
    },
  );
  assert.equal(dispatchRes.ok, true);
  assert.equal(dispatchRes.output.event, "agent_mail_conv_dispatch_dry_run");
  assert.equal(dispatchWarnings.length, 1);

  // 3. conv-status recycle preview works unchanged and emits once after reset
  resetHerdrDeprecationWarningForTest();
  const recycleWarnings = [];
  const recycleRes = await runRecycleCommand(
    parseConvStatusArgs(["recycle", "--config", cfgPath, "--workspace", wsDir, "--force-idle"]),
    { HOME: tmp },
    {
      homeDir: tmp,
      spawnImpl: spawnHerdr,
      stderr: { write: (s) => recycleWarnings.push(s) },
      procReader: () => ({ rssMiB: 3000, swapMiB: 0, uptimeSec: 3600 }),
    },
  );
  assert.equal(recycleRes.ok, true);
  assert.equal(recycleRes.output.event, "agent_mail_conv_recycle_preview");
  assert.equal(recycleWarnings.length, 1);

  // 4. mail-watcher --mode herdr works unchanged and emits once after reset
  resetHerdrDeprecationWarningForTest();
  const watcherWarnings = [];
  const watchRes = await runWatcherOnce(
    parseWatcherArgs(["--cwd", wsDir, "--mode", "herdr", "--dry-run"]),
    { HOME: tmp, GEMINI_HOME: path.join(tmp, ".gemini"), PLUGIN_DATA: path.join(tmp, "watch-data") },
    {
      homeDir: tmp,
      spawnImpl: spawnHerdr,
      stderr: { write: (s) => watcherWarnings.push(s) },
      fetchImpl: makeMcpFetch([{ id: 502, from: "hq", subject: "[GO] Watch", importance: "high", ack_required: true }]),
    },
  );
  assert.equal(watchRes.status, "dry_run_herdr");
  assert.equal(watcherWarnings.length, 1);
});
