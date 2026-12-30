import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseConvStatusArgs, runStatusCommand } from "../scripts/conv-status.mjs";
import { createMcpSessionCache, createRetryBudget, fetchInbox, runBoundedPool } from "../scripts/mail-rpc.mjs";
import { parseWatcherArgs, runWatcherOnce } from "../scripts/mail-watcher.mjs";
import { acquireLock, releaseLock, saveWatcherState, verifyLockOwnership } from "../scripts/watcher-state.mjs";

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

function makeJsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("runBoundedPool caps in-flight concurrency and preserves result order", async () => {
  let active = 0;
  let peak = 0;
  const items = Array.from({ length: 15 }, (_, i) => i + 1);
  const results = await runBoundedPool(items, 4, async (n) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 8));
    active -= 1;
    return n * 10;
  });
  assert.ok(peak <= 4, `peak concurrency ${peak} exceeded cap 4`);
  assert.equal(peak, 4);
  assert.deepEqual(
    results,
    items.map((n) => n * 10),
  );
});

function respondJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
  res.end(JSON.stringify(payload));
}

function handleBurstToolCall(body, state, res) {
  const agent = body.params?.arguments?.agent_name || "";
  if (agent === "ws-15") {
    return respondJson(res, 503, { jsonrpc: "2.0", id: body.id, error: { message: "persistent_overload" } });
  }
  if (agent === "ws-3" && state.transient503Count === 0) {
    state.transient503Count += 1;
    return respondJson(res, 429, { jsonrpc: "2.0", id: body.id, error: { message: "rate_limited" } });
  }
  return respondJson(res, 200, {
    jsonrpc: "2.0",
    id: body.id,
    result: { content: [{ type: "text", text: JSON.stringify([]) }] },
  });
}

function handleBurstRpcRequest(req, res, body, state) {
  if (body.method === "initialize") {
    state.initCalls += 1;
    return respondJson(
      res,
      200,
      { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } },
      { "mcp-session-id": state.sessionId },
    );
  }
  if (body.method === "notifications/initialized") return respondJson(res, 202, {});
  if (req.headers["mcp-session-id"] !== state.sessionId) {
    return respondJson(res, 400, { jsonrpc: "2.0", id: body.id, error: { message: "session required" } });
  }
  return handleBurstToolCall(body, state, res);
}

test("conv-status bounds 15-workspace burst, shares single-flight Mcp-Session-Id, retries 429/503, and surfaces mail_error", async (t) => {
  const homeDir = makeTempDir("agy-mail-burst-");
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));

  const state = { inFlight: 0, peakInFlight: 0, initCalls: 0, transient503Count: 0, sessionId: "sess-shared-1" };
  const server = http.createServer(async (req, res) => {
    state.inFlight += 1;
    state.peakInFlight = Math.max(state.peakInFlight, state.inFlight);
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      await new Promise((r) => setTimeout(r, 12));
      handleBurstRpcRequest(req, res, body, state);
    } finally {
      state.inFlight -= 1;
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const workspaces = {};
  for (let i = 1; i <= 15; i += 1) {
    workspaces[`/workspace/ws-${i}`] = { agent: `ws-${i}`, surface: "remote-mail" };
  }
  fs.mkdirSync(path.join(homeDir, ".gemini", "config"), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, ".gemini", "config", "agent-mail.json"),
    JSON.stringify({
      serverUrl: `http://127.0.0.1:${server.address().port}/mcp/`,
      hubProject: "/workspace/hub",
      timeoutMs: 1500, // hook timeout in global config must NOT starve conv-status default 5000ms
      workspaces,
    }),
  );

  const res = await runStatusCommand(parseConvStatusArgs(["--all-workspaces", "--json"]), makeIsolatedEnv(homeDir), {
    homeDir,
    retryBaseMs: 20,
    sleepImpl: async () => {},
    rng: () => 0.5,
  });

  assert.equal(res.exitCode, 0);
  assert.ok(state.peakInFlight <= 4, `peak HTTP concurrency ${state.peakInFlight} exceeded 4`);
  assert.equal(state.initCalls, 1, `expected single-flight initialize (1), got ${state.initCalls}`);

  const byAgent = new Map(res.output.rows.map((r) => [r.agent, r]));
  assert.equal(byAgent.get("ws-1").mail_unread, 0);
  assert.equal(byAgent.get("ws-3").mail_unread, 0, "transient 429 on ws-3 should recover on retry");
  assert.equal(byAgent.get("ws-15").mail_unread, "err");
  assert.equal(byAgent.get("ws-15").mail_error, "persistent_overload");
});

test("fetchInbox forwards opts.timeoutMs and respects retry budget depletion", async () => {
  let calls = 0;
  const slowFetch = async (_url, init) => {
    calls += 1;
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, 400);
      init.signal?.addEventListener("abort", () => {
        clearTimeout(t);
        const err = new Error("aborted");
        err.name = "AbortError";
        reject(err);
      });
    });
    return makeJsonResponse(200, { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "[]" }] } });
  };

  // Config timeoutMs=250 would abort a 400ms call, but explicit opts.timeoutMs=2000 succeeds
  const cfg = { serverUrl: "http://127.0.0.1:9999/mcp/", hubProject: "/workspace/hub", agent: "a", timeoutMs: 250 };
  const okRes = await fetchInbox(cfg, {
    timeoutMs: 2000,
    fetchImpl: slowFetch,
    sessionCache: createMcpSessionCache(),
    maxRetries: 0,
  });
  assert.equal(okRes.ok, true);
  assert.equal(calls, 1);

  // Depleted retry budget stops retries immediately on 503
  let failCalls = 0;
  const budget = createRetryBudget({ maxTokens: 2, retryCost: 2, successCredit: 1 });
  assert.equal(budget.consume(), true);
  assert.equal(budget.remaining(), 0);
  const failRes = await fetchInbox(cfg, {
    timeoutMs: 3000,
    fetchImpl: async () => {
      failCalls += 1;
      return makeJsonResponse(503, { jsonrpc: "2.0", id: 1, error: { message: "overloaded" } });
    },
    sessionCache: createMcpSessionCache(),
    retryBudget: budget,
    maxRetries: 2,
    sleepImpl: async () => {},
  });
  assert.equal(failRes.ok, false);
  assert.equal(failCalls, 1, "depleted retry budget should prevent extra retries");
});

test("mail-watcher emits redacted stderrDiagnostic on fetch_failed and watcher-state enforces generation CAS fencing", async (t) => {
  const tmp = makeTempDir("agy-mail-lock-cas-");
  const repoDir = path.join(tmp, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  fs.mkdirSync(path.join(tmp, ".gemini", "config"), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, ".gemini", "config", "agent-mail.json"),
    JSON.stringify({
      serverUrl: "http://127.0.0.1:9999/mcp/",
      hubProject: "/workspace/hub",
      workspaces: { [repoDir]: { agent: "worker-a", surface: "cli-dispatch" } },
    }),
  );

  const fakeTok = "ghp_1234567890abcdef123456"; // leak-check-ignore
  const watchFail = await runWatcherOnce(
    parseWatcherArgs(["--cwd", repoDir, "--mode", "notify"]),
    makeIsolatedEnv(tmp),
    {
      homeDir: tmp,
      maxRetries: 0,
      fetchImpl: async () => makeJsonResponse(503, { error: { message: `Bearer ${fakeTok} failed` } }),
    },
  );
  assert.equal(watchFail.status, "fetch_failed");
  assert.equal(watchFail.exitCode, 0);
  assert.equal(watchFail.stderrDiagnostic.event, "agent_mail_watcher_fetch_failed");
  assert.equal(watchFail.stderrDiagnostic.error.includes(fakeTok), false);

  // Generation CAS lock fencing prevents stale owner from overwriting watcher state
  const lockPath = path.join(tmp, "watcher.lock");
  const statePath = path.join(tmp, "watcher.json");
  const lock1 = acquireLock(lockPath, 1_000, 100);
  assert.equal(lock1.acquired, true);
  assert.equal(lock1.gen, 1);
  assert.equal(verifyLockOwnership(lockPath, lock1.token, lock1.gen), true);

  // Simulate stale takeover by another generation
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "other-tok", gen: 2, startedAt: 2_000 }));
  assert.equal(verifyLockOwnership(lockPath, lock1.token, lock1.gen), false);
  const wrote = saveWatcherState(statePath, {}, { seenIds: ["1"] }, { lockPath, token: lock1.token, gen: lock1.gen });
  assert.equal(wrote, false);
  assert.equal(fs.existsSync(statePath), false);

  releaseLock(lockPath, "other-tok", 2);
  const lock2 = acquireLock(lockPath, 3_000, 100);
  assert.equal(lock2.acquired, true);
  assert.equal(lock2.gen, 2);
  assert.equal(
    saveWatcherState(statePath, {}, { seenIds: ["2"] }, { lockPath, token: lock2.token, gen: lock2.gen }),
    true,
  );
  const persisted = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(persisted.schemaVersion, 1);
  assert.deepEqual(persisted.seenIds, ["2"]);
  releaseLock(lockPath, lock2.token, lock2.gen);
});
