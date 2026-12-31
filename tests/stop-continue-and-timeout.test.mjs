import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { handleStop } from "../scripts/inbox-guard.mjs";
import { buildStopBlockResponse, buildStopContinueResponse } from "../scripts/mail-lib.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("Stop hook emits canonical decision:'continue', skips continuationActive/executionNum>0 and /compact turns, and hooks.json uses >=10s timeout", async () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "hooks.json"), "utf8"));
  for (const ev of ["SessionStart", "PreInvocation", "Stop"]) {
    assert.ok(hooks["agy-agent-mail-lifecycle"][ev][0].timeout >= 10, `expected ${ev} timeout >= 10s`);
  }

  assert.deepEqual(buildStopContinueResponse("Ack pending message"), {
    decision: "continue",
    reason: "Ack pending message",
  });
  assert.deepEqual(buildStopBlockResponse("OMP session_stop block"), {
    decision: "block",
    reason: "OMP session_stop block",
  });

  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    throw new Error("should not fetch when Stop is skipped");
  };
  const baseEnv = {
    AGY_AGENT_MAIL_SERVER_URL: "http://127.0.0.1:8765/mcp/",
    AGY_AGENT_MAIL_HUB_PROJECT: "/workspace/hub",
    AGY_AGENT_MAIL_AGENT: "worker-a",
  };

  assert.deepEqual(
    await handleStop({ continuationActive: true, workspacePaths: [REPO_ROOT] }, baseEnv, { fetchImpl }),
    {},
  );
  assert.deepEqual(await handleStop({ executionNum: 1, workspacePaths: [REPO_ROOT] }, baseEnv, { fetchImpl }), {});
  assert.deepEqual(
    await handleStop(
      { lastUserInput: "/compact [auto-resume] Continue active task", workspacePaths: [REPO_ROOT] },
      baseEnv,
      { fetchImpl },
    ),
    {},
  );
  assert.equal(fetchCalls, 0);
});
