import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  compareShadowAndTimer,
  computeLatencyStats,
  parseShadowRecordsText,
  parseShadowReportArgs,
  parseSinceCutoffMs,
  parseTimerDeliveriesText,
  runShadowReport,
} from "../scripts/hc-shadow-report.mjs";

test("pairs shadow record with subsequent timer delivery and computes positive latency gap", () => {
  const shadowRecords = parseShadowRecordsText(
    JSON.stringify({
      ts: "2027-01-01T08:00:00.000Z",
      address: "t16",
      message_id: 717,
      state: "done",
      decision: "would_deliver",
    }),
  );
  const timerDeliveries = parseTimerDeliveriesText(
    JSON.stringify({
      __REALTIME_TIMESTAMP: String(Date.parse("2027-01-01T08:00:22.000Z") * 1_000),
      MESSAGE: JSON.stringify({
        event: "agent_mail_hc_submitted",
        action: "submit",
        target: "worker-a",
        messages: [{ id: 717, from: "coordinator", subject: "SECRET_SUBJECT" }],
      }),
    }),
  );
  const addressMap = new Map([["worker-a", "t16"]]);
  const report = compareShadowAndTimer({ shadowRecords, timerDeliveries, addressMap });

  assert.equal(report.summary.paired_count, 1);
  assert.equal(report.summary.timer_only_count, 0);
  assert.equal(report.summary.informer_only_count, 0);
  assert.equal(report.summary.state_violation_count, 0);
  assert.equal(report.summary.median_lead_ms, 22_000);
  assert.equal(report.paired[0].latency_gap_ms, 22_000);
  assert.equal(report.paired[0].address, "t16");
  // Report must not leak raw subject or agent/target name.
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes("SECRET_SUBJECT"), false);
  assert.equal(serialized.includes("worker-a"), false);
});

test("lists timer_only, informer_only, and working/blocked state_violations", () => {
  const shadowRecords = parseShadowRecordsText(
    [
      JSON.stringify({
        ts: "2027-01-01T08:00:00.000Z",
        address: "t16",
        message_id: 800,
        state: "working",
        decision: "would_deliver",
      }),
      JSON.stringify({
        ts: "2027-01-01T08:01:00.000Z",
        address: "t17",
        message_id: 801,
        state: "blocked",
        decision: "would_deliver",
      }),
      JSON.stringify({
        ts: "2027-01-01T08:05:00.000Z",
        address: "t18",
        message_id: 802,
        state: "idle",
        decision: "would_deliver",
      }),
    ].join("\n"),
  );
  const timerDeliveries = parseTimerDeliveriesText(
    JSON.stringify({
      ts: "2027-01-01T08:02:00.000Z",
      event: "agent_mail_hc_fyi_submitted",
      target: "t19",
      messages: [{ id: 899 }],
    }),
  );

  const report = compareShadowAndTimer({ shadowRecords, timerDeliveries });
  assert.equal(report.summary.paired_count, 0);
  assert.equal(report.summary.timer_only_count, 1);
  assert.equal(report.timer_only[0].message_id, 899);
  assert.equal(report.summary.informer_only_count, 3);
  assert.equal(report.summary.state_violation_count, 2);
  assert.deepEqual(
    report.state_violations.map((v) => v.state),
    ["working", "blocked"],
  );
});

test("computes median and p90 across multiple pairs including negative lag within tolerance", () => {
  const stats = computeLatencyStats([-5_000, 10_000, 20_000, 30_000, 40_000]);
  assert.deepEqual(stats, {
    count: 5,
    min_ms: -5_000,
    median_ms: 20_000,
    p90_ms: 36_000,
    max_ms: 40_000,
  });
  assert.deepEqual(computeLatencyStats([]), {
    count: 0,
    min_ms: null,
    median_ms: null,
    p90_ms: null,
    max_ms: null,
  });
});

test("runShadowReport reads disk shadow log and timer log and writes optional report file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hc-rpt-test-"));
  const shadowLog = path.join(dir, "shadow.ndjson");
  const timerLog = path.join(dir, "timer.jsonl");
  const outPath = path.join(dir, "report.json");
  fs.writeFileSync(
    shadowLog,
    `${JSON.stringify({
      ts: "2027-01-01T08:10:00.000Z",
      address: "t5",
      message_id: 905,
      state: "idle",
      decision: "would_deliver",
    })}\n`,
  );
  fs.writeFileSync(
    timerLog,
    `${JSON.stringify({
      ts: "2027-01-01T08:10:18.000Z",
      event: "agent_mail_hc_submitted",
      target: "t5",
      messages: [{ id: 905 }],
    })}\n`,
  );

  const opts = parseShadowReportArgs([
    "--shadow-log",
    shadowLog,
    "--timer-log",
    timerLog,
    "--no-hc-map",
    "--out",
    outPath,
  ]);
  const res = runShadowReport(opts, {}, { homeDir: dir });
  assert.equal(res.exitCode, 0);
  assert.equal(res.report.summary.paired_count, 1);
  assert.equal(res.report.summary.median_lead_ms, 18_000);
  assert.equal(fs.existsSync(outPath), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("parseSinceCutoffMs handles relative durations and resolveTimerAddress never leaks t-prefixed agent names", () => {
  const now = Date.UTC(2027, 0, 4, 0, 0, 0);
  assert.equal(parseSinceCutoffMs("72 hours ago", now), now - 72 * 3_600_000);
  assert.equal(parseSinceCutoffMs("15m", now), now - 15 * 60_000);
  assert.equal(parseSinceCutoffMs("2027-01-01T00:00:00Z", now), Date.UTC(2027, 0, 1, 0, 0, 0));

  const timerDeliveries = parseTimerDeliveriesText(
    JSON.stringify({
      ts: "2027-01-04T00:00:00.000Z",
      event: "agent_mail_hc_submitted",
      target: "testbot",
      messages: [{ id: 910 }],
    }),
  );
  const report = compareShadowAndTimer({ shadowRecords: [], timerDeliveries });
  assert.equal(report.timer_only[0].address, "unmapped");
  assert.equal(JSON.stringify(report).includes("testbot"), false);
});

test("coalesces multi-turn shadow re-checks within a single timer delivery window and records timer_only delivery_age_ms", () => {
  const shadowRecords = parseShadowRecordsText(
    [
      JSON.stringify({
        ts: "2027-01-01T10:01:56.603Z",
        address: "t5",
        message_id: 740,
        state: "done",
        decision: "would_deliver",
      }),
      JSON.stringify({
        ts: "2027-01-01T10:02:38.898Z",
        address: "t5",
        message_id: 740,
        state: "done",
        decision: "would_deliver",
      }),
    ].join("\n"),
  );
  const timerDeliveries = parseTimerDeliveriesText(
    [
      JSON.stringify({
        ts: "2027-01-01T10:02:44.712Z",
        event: "agent_mail_hc_fyi_submitted",
        target: "t5",
        messages: [{ id: 740, created_ts: "2027-01-01T09:09:11.862Z", subject: "SECRET_740" }],
      }),
      JSON.stringify({
        ts: "2027-01-01T10:30:46.324Z",
        event: "agent_mail_hc_submitted",
        target: "t5",
        messages: [{ id: 744, created_ts: "2027-01-01T10:30:42.052Z", subject: "SECRET_744" }],
      }),
    ].join("\n"),
  );

  const report = compareShadowAndTimer({ shadowRecords, timerDeliveries });
  assert.equal(report.summary.paired_count, 1);
  assert.equal(report.summary.shadow_recheck_count, 1);
  assert.equal(report.summary.informer_only_count, 0);
  assert.equal(report.summary.timer_only_count, 1);
  assert.equal(report.paired[0].latency_gap_ms, 48_109);
  assert.equal(report.shadow_rechecks.length, 1);
  assert.equal(report.shadow_rechecks[0].message_id, 740);
  assert.equal(report.shadow_rechecks[0].ts, "2027-01-01T10:02:38.898Z");
  assert.equal(report.timer_only[0].message_id, 744);
  assert.equal(report.timer_only[0].delivery_age_ms, 4_272);
  assert.equal(JSON.stringify(report).includes("SECRET_"), false);
});
