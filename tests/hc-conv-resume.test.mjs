import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseConvStatusArgs, runRecycleCommand } from "../scripts/conv-status.mjs";
import {
  buildHcWorkspaceLabels,
  HC_CONV_LABEL,
  readHcConversationLabel,
  validateHcConversationId,
} from "../scripts/hc-surface.mjs";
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

function makeMcpFetch(messages) {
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

function setupHcWorkspace(tmp, extraWs = {}) {
  const wsDir = path.join(tmp, "worker-repo");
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
          surface: "cli-hc",
          hcTerminalName: "worker-a",
          hcKeep: true,
          bootTier: "core",
          bootResumeMode: "continue",
          dispatchAllowedFrom: ["hq"],
          dispatchRequireTag: "[GO]",
          ...extraWs,
        },
      },
    }),
    "utf8",
  );
  return { wsDir, cfgPath };
}

test("validateHcConversationId and readHcConversationLabel enforce strict syntax, redact warnings, and exclude agy.conv from preserved labels", () => {
  const goodId = "abc12345-1234-4abc-8def-1234567890ab";
  assert.deepEqual(validateHcConversationId(goodId), { valid: true, value: goodId, malformed: false });
  assert.deepEqual(validateHcConversationId(""), { valid: false, value: "", malformed: false });
  assert.equal(validateHcConversationId("abc; rm -rf /").malformed, true);
  assert.equal(validateHcConversationId("--dangerously-skip-permissions").malformed, true);
  assert.equal(validateHcConversationId("../etc/passwd").malformed, true);
  assert.equal(validateHcConversationId("short").malformed, true);

  const stderrLines = [];
  const badPayload = "evil;rm -rf /tmp/x";
  const res = readHcConversationLabel(
    { name: "t17", labels: { [HC_CONV_LABEL]: badPayload } },
    { stderr: { write: (s) => stderrLines.push(s) } },
  );
  assert.deepEqual(res, { valid: false, value: "", malformed: true });
  assert.equal(stderrLines.length, 1);
  assert.match(stderrLines[0], /ignoring malformed agy\.conv/);
  assert.equal(stderrLines[0].includes(badPayload), false, "Malformed value must be redacted from warning");

  const preserved = buildHcWorkspaceLabels({
    existingLabels: { agent: "worker-a", [HC_CONV_LABEL]: goodId },
    wsConfig: { agent: "worker-a" },
  });
  assert.equal(HC_CONV_LABEL in preserved, false, "agy.conv must not be persisted into HC_PRESERVED_LABEL_KEYS");
});

test("conv-status recycle resumes valid agy.conv via --conversation, respects --fresh, and fails closed on malformed agy.conv", async (t) => {
  const tmp = makeTempDir("mail-hc-conv-recycle-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { wsDir, cfgPath } = setupHcWorkspace(tmp);
  const validConv = "abc12345-1234-4abc-8def-1234567890ab";

  const makeSpawn = (convValue) => (_bin, args) => {
    if (args[0] === "ls") {
      return {
        status: 0,
        stdout: JSON.stringify({ terminals: [{ address: "t17", name: "worker-a", cwd: wsDir, state: "live" }] }),
        stderr: "",
      };
    }
    if (args[0] === "get") {
      return {
        status: 0,
        stdout: JSON.stringify({
          address: "t17",
          name: "worker-a",
          cwd: wsDir,
          state: "live",
          keep: true,
          reported: true,
          pid: 9999,
          status: { app: "antigravity", state: "idle" },
          labels: { agent: "worker-a", ...(convValue !== undefined ? { "agy.conv": convValue } : {}) },
        }),
        stderr: "",
      };
    }
    if (args[0] === "read") return { status: 0, stdout: CLEAN_AGY_SCREEN, stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };

  // Valid agy.conv automatically takes precedence over -c
  const optsDefault = parseConvStatusArgs(["recycle", "--config", cfgPath, "--workspace", wsDir, "--force-idle"]);
  const resValid = await runRecycleCommand(
    optsDefault,
    { HOME: tmp },
    {
      homeDir: tmp,
      spawnImpl: makeSpawn(validConv),
      procReader: () => ({ rssMiB: 3200, swapMiB: 0, uptimeSec: 3600 }),
    },
  );
  assert.equal(resValid.ok, true);
  assert.deepEqual(resValid.output.restartArgs, ["--conversation", validConv]);
  assert.equal("agy.conv" in resValid.output.labels, false);

  // --fresh overrides agy.conv and starts bare agy
  const optsFresh = parseConvStatusArgs([
    "recycle",
    "--config",
    cfgPath,
    "--workspace",
    wsDir,
    "--force-idle",
    "--fresh",
  ]);
  const resFresh = await runRecycleCommand(
    optsFresh,
    { HOME: tmp },
    {
      homeDir: tmp,
      spawnImpl: makeSpawn(validConv),
      procReader: () => ({ rssMiB: 3200, swapMiB: 0, uptimeSec: 3600 }),
    },
  );
  assert.equal(resFresh.ok, true);
  assert.deepEqual(resFresh.output.restartArgs, []);

  // Malformed agy.conv fails closed to -c and logs redacted warning
  const warnings = [];
  const resBad = await runRecycleCommand(
    optsDefault,
    { HOME: tmp },
    {
      homeDir: tmp,
      spawnImpl: makeSpawn("bad; rm -rf /"),
      stderr: { write: (s) => warnings.push(s) },
      procReader: () => ({ rssMiB: 3200, swapMiB: 0, uptimeSec: 3600 }),
    },
  );
  assert.equal(resBad.ok, true);
  assert.deepEqual(resBad.output.restartArgs, ["-c"]);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].includes("rm -rf"), false);
});

test("watcher-hc stale-shell reclaim captures valid agy.conv before hc rm and rejects malformed agy.conv fail-closed", async (t) => {
  const tmp = makeTempDir("mail-hc-conv-reclaim-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { wsDir } = setupHcWorkspace(tmp);
  const validConv = "def67890-1234-4abc-8def-1234567890ab";

  async function runReclaimCase(convValue) {
    const runCalls = [];
    const warnings = [];
    let stage = "shell";
    const spawnImpl = (_bin, args) => {
      runCalls.push(args);
      if (args[0] === "ls") return { status: 0, stdout: JSON.stringify({ terminals: [] }), stderr: "" };
      if (args[0] === "get") {
        if (stage === "shell") {
          return {
            status: 0,
            stdout: JSON.stringify({
              address: "t17",
              name: "worker-a",
              cwd: wsDir,
              state: "live",
              reported: false,
              foreground: { name: "bash", pid: 4444, cwd: wsDir },
              labels: { agent: "worker-a", "agy.conv": convValue },
            }),
            stderr: "",
          };
        }
        if (stage === "exited") {
          return {
            status: 0,
            stdout: JSON.stringify({ address: "t17", name: "worker-a", state: "exited" }),
            stderr: "",
          };
        }
        return {
          status: 0,
          stdout: JSON.stringify({
            address: "t18",
            name: "worker-a",
            cwd: wsDir,
            state: "live",
            reported: true,
            status: { app: "antigravity", state: "idle" },
          }),
          stderr: "",
        };
      }
      if (args[0] === "kill") {
        stage = "exited";
        return { status: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "rm") return { status: 0, stdout: "", stderr: "" };
      if (args[0] === "run") {
        stage = "started";
        return { status: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "send") return { status: 0, stdout: "", stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };

    const dataDir = path.join(tmp, `data-${Math.random().toString(36).slice(2, 8)}`);
    const opts = parseWatcherArgs(["--cwd", wsDir, "--mode", "hc", "--herdr-submit", "--herdr-autostart"]);
    const res = await runWatcherOnce(
      opts,
      { HOME: tmp, GEMINI_HOME: path.join(tmp, ".gemini"), PLUGIN_DATA: dataDir },
      {
        homeDir: tmp,
        spawnImpl,
        sleepImpl: async () => {},
        stderr: { write: (s) => warnings.push(s) },
        fetchImpl: makeMcpFetch([
          { id: 901, from: "hq", subject: "[GO] Run slice", importance: "high", ack_required: true, read_ts: null },
        ]),
      },
    );
    const runCall = runCalls.find((a) => a[0] === "run");
    return { res, runCall, warnings };
  }

  const good = await runReclaimCase(validConv);
  assert.equal(good.res.status, "hc_submitted");
  assert.ok(good.runCall);
  assert.deepEqual(good.runCall.slice(-3), ["agy", "--conversation", validConv]);
  assert.equal(good.warnings.length, 0);

  const bad = await runReclaimCase("--bad-flag;id");
  assert.equal(bad.res.status, "hc_submitted");
  assert.ok(bad.runCall);
  assert.deepEqual(bad.runCall.slice(-2), ["agy", "-c"]);
  assert.equal(bad.warnings.length, 1);
  assert.equal(bad.warnings[0].includes("--bad-flag"), false);
});
