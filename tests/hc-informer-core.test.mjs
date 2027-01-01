import assert from "node:assert/strict";
import test from "node:test";
import {
  applyHcEventFrame,
  buildShadowRecord,
  classifyHcStreamTerminal,
  createDedupeStore,
  createInformerCache,
  matchWorkspaceForCachedTerminal,
  parseHcEventLine,
  selectDeliverableMessages,
} from "../scripts/hc-informer-core.mjs";

const SAMPLE_WORKSPACES = [
  {
    workspaceKey: "/workspace/worker-a",
    config: {
      configured: true,
      surface: "cli-hc",
      agent: "worker-a",
      hcTerminalName: "worker-a",
      dispatchAllowedFrom: ["coordinator"],
      dispatchRequireTag: "[GO]",
    },
  },
  {
    workspaceKey: "/workspace/worker-b",
    config: {
      configured: true,
      surface: "cli-hc",
      agent: "worker-b",
      hcTerminalName: "worker-b",
      dispatchAllowedFrom: ["coordinator"],
      dispatchRequireTag: "[GO]",
    },
  },
];

test("working -> done transition triggers deliverable check and builds strict 5-key DLP-safe record", () => {
  const cache = createInformerCache();
  const snap = parseHcEventLine(
    JSON.stringify({
      channel: null,
      seq: 100,
      terminals: [
        {
          address: "t16",
          name: "worker-a",
          state: "live",
          reported: true,
          status: { state: "working", msg: "SECRET_BODY_TEXT", title: "SECRET_TITLE" },
          turn: 30,
          cwd: "/workspace/worker-a",
          labels: { agent: "worker-a" },
        },
      ],
    }),
  );
  const snapRes = applyHcEventFrame(cache, snap);
  assert.equal(snapRes.kind, "snapshot");
  assert.deepEqual(snapRes.checkAddresses, []);
  // Ensure sensitive status.msg/title are stripped at ingest.
  assert.equal("msg" in cache.terminals.get("t16"), false);
  assert.equal("title" in cache.terminals.get("t16"), false);

  const doneFrame = parseHcEventLine(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: { type: "status", terminal: "t16", seq: 101, data: { state: "done", msg: "PRIVATE_MAIL_SUBJECT" } },
    }),
  );
  const doneRes = applyHcEventFrame(cache, doneFrame);
  assert.deepEqual(doneRes.checkAddresses, ["t16"]);

  const matched = matchWorkspaceForCachedTerminal(cache.terminals.get("t16"), SAMPLE_WORKSPACES, "linux");
  assert.equal(matched?.workspaceKey, "/workspace/worker-a");

  const msgs = selectDeliverableMessages(
    [
      {
        id: 717,
        from: "coordinator",
        subject: "[GO] Sensitive subject line",
        body_md: "Sensitive body with conversation_id=abc-123",
        importance: "high",
        ack_required: true,
        read_ts: null,
        ack_ts: null,
      },
    ],
    matched.config,
    { herdrSubmit: true, herdrFyiSubmit: true },
  );
  assert.equal(msgs.length, 1);

  const rec = buildShadowRecord({
    ts: "2027-01-01T08:00:00.000Z",
    address: "t16",
    messageId: msgs[0].id,
    state: classifyHcStreamTerminal(cache.terminals.get("t16")).state,
    decision: "would_deliver",
    // Adversarial extra fields must never survive.
    subject: msgs[0].subject,
    agent: matched.config.agent,
    conversation_id: "conv-secret-uuid",
  });
  assert.deepEqual(Object.keys(rec).sort(), ["address", "decision", "message_id", "state", "ts"]);
  const serialized = JSON.stringify(rec);
  assert.equal(serialized.includes("worker-a"), false);
  assert.equal(serialized.includes("Sensitive"), false);
  assert.equal(serialized.includes("conv-secret"), false);
  assert.deepEqual(rec, {
    ts: "2027-01-01T08:00:00.000Z",
    address: "t16",
    message_id: 717,
    state: "done",
    decision: "would_deliver",
  });
});

test("blocked, working, error, missing status, unreported, and recycle_locked terminals are never deliverable", () => {
  const cases = [
    { address: "t1", state: "live", reported: true, status: { state: "blocked" }, turn: 1 },
    { address: "t2", state: "live", reported: true, status: { state: "working" }, turn: 1 },
    { address: "t3", state: "live", reported: true, status: { state: "error" }, turn: 1 },
    { address: "t4", state: "live", reported: false, status: null, turn: 1 },
    { address: "t5", state: "live", reported: true, status: null, turn: 1 },
    {
      address: "t6",
      state: "live",
      reported: true,
      status: { state: "idle" },
      turn: 1,
      labels: { recycle_lock: "run-123" },
    },
    { address: "t7", state: "finished", reported: true, status: { state: "done" }, turn: 1 },
  ];
  const cache = createInformerCache();
  const res = applyHcEventFrame(cache, parseHcEventLine(JSON.stringify({ seq: 10, terminals: cases })));
  assert.deepEqual(res.checkAddresses, []);

  // Sending a blocked status event or heartbeat must not emit deliverable triggers.
  const blockedEv = applyHcEventFrame(
    cache,
    parseHcEventLine(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { type: "status", terminal: "t1", seq: 11, data: { state: "blocked", kind: "permission" } },
      }),
    ),
  );
  assert.deepEqual(blockedEv.checkAddresses, []);

  const hb = applyHcEventFrame(
    cache,
    parseHcEventLine(JSON.stringify({ jsonrpc: "2.0", method: "heartbeat", params: { seq: 12 } })),
  );
  assert.deepEqual(hb.checkAddresses, []);

  // Unlocking recycle_lock on an idle terminal makes it deliverable.
  const unlock = applyHcEventFrame(
    cache,
    parseHcEventLine(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { type: "labels", terminal: "t6", seq: 13, data: { labels: {} } },
      }),
    ),
  );
  assert.deepEqual(unlock.checkAddresses, ["t6"]);
});

test("missed gap snapshot rebuild suppresses duplicates for same message and turn, and ignores stale seq", () => {
  const cache = createInformerCache();
  const dedupe = createDedupeStore();

  applyHcEventFrame(
    cache,
    parseHcEventLine(
      JSON.stringify({
        seq: 50,
        terminals: [
          { address: "t16", name: "worker-a", state: "live", reported: true, status: { state: "done" }, turn: 7 },
        ],
      }),
    ),
  );
  assert.equal(dedupe.shouldRecord("t16", 900, 7), true);
  dedupe.record("t16", 900, 7, 1_000);
  assert.equal(dedupe.shouldRecord("t16", 900, 7), false);

  // Missed notification followed by fresh snapshot at seq 80 with same turn 7.
  const missedRes = applyHcEventFrame(
    cache,
    parseHcEventLine(JSON.stringify({ jsonrpc: "2.0", method: "missed", params: { seq: 75 } })),
  );
  assert.equal(cache.awaitingSnapshot, true);
  assert.deepEqual(missedRes.checkAddresses, []);

  const freshSnap = applyHcEventFrame(
    cache,
    parseHcEventLine(
      JSON.stringify({
        seq: 80,
        terminals: [
          { address: "t16", name: "worker-a", state: "live", reported: true, status: { state: "done" }, turn: 7 },
        ],
      }),
    ),
  );
  assert.equal(freshSnap.rebuild, true);
  assert.equal(cache.awaitingSnapshot, false);
  assert.deepEqual(freshSnap.checkAddresses, ["t16"]);

  // Message 900 already recorded for turn 7 is suppressed; brand-new message 901 is allowed.
  assert.equal(dedupe.shouldRecord("t16", 900, 7), false);
  assert.equal(dedupe.shouldRecord("t16", 901, 7), true);

  // Stale event with seq <= snapshot seq (80) is ignored.
  const stale = applyHcEventFrame(
    cache,
    parseHcEventLine(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: { type: "status", terminal: "t16", seq: 79, data: { state: "working" } },
      }),
    ),
  );
  assert.equal(stale.kind, "stale_event");
  assert.equal(cache.terminals.get("t16").statusState, "done");
});

test("status-before-turn and turn-before-status coalesce into one record, while new turn after working re-enables", () => {
  const dedupe = createDedupeStore();

  // Case 1: status: done arrives at turn=10, then turn=11 arrives 1ms later with no working in between.
  assert.equal(dedupe.shouldRecord("t16", 501, 10), true);
  dedupe.record("t16", 501, 10, 1_000);
  assert.equal(dedupe.shouldRecord("t16", 501, 11), false);
  // Persisted turn advanced to 11; heartbeat at turn 11 still suppressed.
  assert.equal(dedupe.shouldRecord("t16", 501, 11), false);

  // Case 2: terminal works and finishes turn 12 -> message 501 still unread is eligible once for turn 12.
  dedupe.markTerminalWorked("t16");
  assert.equal(dedupe.shouldRecord("t16", 501, 12), true);
  dedupe.record("t16", 501, 12, 2_000);
  assert.equal(dedupe.shouldRecord("t16", 501, 12), false);

  // Serialization round-trip preserves dedupe state across restarts.
  const reloaded = createDedupeStore(dedupe.serialize());
  assert.equal(reloaded.shouldRecord("t16", 501, 12), false);
});

test("selectDeliverableMessages excludes self-authored messages and honors execution gate", () => {
  const wsConfig = SAMPLE_WORKSPACES[0].config;
  const msgs = [
    { id: 1, from: "worker-a", subject: "[GO] self", importance: "high", ack_required: true, read_ts: null },
    { id: 2, from: "stranger", subject: "[GO] unauth", importance: "high", ack_required: true, read_ts: null },
    { id: 3, from: "coordinator", subject: "Missing tag", importance: "high", ack_required: true, read_ts: null },
    { id: 4, from: "coordinator", subject: "[GO] Valid order", importance: "high", ack_required: true, read_ts: null },
    {
      id: 5,
      from: "coordinator",
      subject: "[GO] Normal FYI",
      importance: "normal",
      ack_required: false,
      read_ts: null,
    },
    {
      id: 6,
      from: "coordinator",
      subject: "[GO] Already read",
      importance: "normal",
      ack_required: false,
      read_ts: "2027-01-01T00:00:00Z",
    },
  ];
  const strictIds = selectDeliverableMessages(msgs, wsConfig, { herdrSubmit: true, herdrFyiSubmit: false }).map(
    (m) => m.id,
  );
  assert.deepEqual(strictIds, [4]);

  const withFyiIds = selectDeliverableMessages(msgs, wsConfig, { herdrSubmit: true, herdrFyiSubmit: true }).map(
    (m) => m.id,
  );
  assert.deepEqual(withFyiIds, [4, 5]);
});

test("snapshot and created frames mark working terminals in workedAddresses so next turn is not suppressed", () => {
  const cache = createInformerCache();
  const dedupe = createDedupeStore();
  dedupe.record("t16", 717, 10, 1_000);

  // Missed snapshot arrives while terminal is working at turn 10.
  const snapRes = applyHcEventFrame(
    cache,
    parseHcEventLine(
      JSON.stringify({
        seq: 50,
        terminals: [
          { address: "t16", name: "worker-a", state: "live", reported: true, status: { state: "working" }, turn: 10 },
        ],
      }),
    ),
  );
  assert.deepEqual(snapRes.workedAddresses, ["t16"]);
  for (const addr of snapRes.workedAddresses) dedupe.markTerminalWorked(addr);

  // When turn advances to 11 on completion, message 717 is eligible once for turn 11.
  assert.equal(dedupe.shouldRecord("t16", 717, 10), false);
  assert.equal(dedupe.shouldRecord("t16", 717, 11), true);
});

test("matchWorkspaceForCachedTerminal does not steal auxiliary terminal in same cwd when hcTerminalName is live", () => {
  const auxNamed = { address: "t99", name: "helper-shell", cwd: "/workspace/worker-a", fgCwd: "/workspace/worker-a" };
  const auxUnnamed = { address: "t98", name: "", cwd: "/workspace/worker-a", fgCwd: "/workspace/worker-a" };
  const liveNames = new Set(["worker-a"]);

  assert.equal(matchWorkspaceForCachedTerminal(auxNamed, SAMPLE_WORKSPACES, "linux", liveNames), null);
  assert.equal(matchWorkspaceForCachedTerminal(auxUnnamed, SAMPLE_WORKSPACES, "linux", liveNames), null);
  // Without a live named terminal, an unnamed terminal in that cwd still matches.
  assert.equal(
    matchWorkspaceForCachedTerminal(auxUnnamed, SAMPLE_WORKSPACES, "linux", new Set())?.workspaceKey,
    "/workspace/worker-a",
  );
});

test("seedBaseline uses recordedAtMs=0 so historical seeds never evict live records under ring cap", () => {
  const dedupe = createDedupeStore(null, 5);
  dedupe.record("t16", 999, 1, 10_000);
  dedupe.seedBaseline("t17", [1, 2, 3, 4, 5, 6], 1, 0);
  // Live entry #999 must survive pruning of historical seeded entries.
  assert.equal(dedupe.shouldRecord("t16", 999, 1), false);
});
