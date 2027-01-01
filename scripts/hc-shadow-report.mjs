#!/usr/bin/env node
/**
 * Shadow informer vs. timer delivery comparison report CLI.
 *
 * Pairs timer delivery records (`agent_mail_hc_submitted` /
 * `agent_mail_hc_fyi_submitted`) with DLP-safe shadow informer records,
 * reporting paired latency gaps, unmatched timer deliveries, unmatched informer
 * records, and any shadow record made while a terminal was `working` or `blocked`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ALLOWED_SHADOW_STATES, VIOLATION_STATES } from "./hc-informer-core.mjs";
import { probeHcSnapshot } from "./hc-surface.mjs";
import { attachStdoutEpipeHandler, DEFAULT_HC_BIN, resolveDataDirs, writeFileAtomic } from "./mail-lib.mjs";
import { isPlainObject } from "./mail-runtime.mjs";

export const DEFAULT_LEAD_WINDOW_MS = 120_000;
export const DEFAULT_LAG_WINDOW_MS = 30_000;
export const DEFAULT_JOURNAL_UNIT = "agy-agent-mail-herdr-watch.service";

const SHADOW_ARCHIVE_RE = /^shadow\.(\d+)\.ndjson$/;
const TIMER_DELIVERY_EVENTS = new Set(["agent_mail_hc_submitted", "agent_mail_hc_fyi_submitted"]);

function parseIntClamped(raw, fallback, min, max) {
  const n = Number.parseInt(String(raw ?? "").trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function expandEqualsTokens(argv) {
  const out = [];
  for (const raw of argv) {
    if (typeof raw === "string" && raw.startsWith("--")) {
      const idx = raw.indexOf("=");
      if (idx > 2) {
        out.push(raw.slice(0, idx), raw.slice(idx + 1));
        continue;
      }
    }
    out.push(raw);
  }
  return out;
}

function createDefaultReportOpts() {
  return {
    shadowLog: "",
    timerLog: "",
    journalUnit: DEFAULT_JOURNAL_UNIT,
    since: "",
    addressMap: "",
    hcBin: DEFAULT_HC_BIN,
    noHcMap: false,
    leadWindowMs: DEFAULT_LEAD_WINDOW_MS,
    lagWindowMs: DEFAULT_LAG_WINDOW_MS,
    format: "json",
    outPath: "",
    help: false,
  };
}

const REPORT_BOOL_SETTERS = {
  "-h": (o) => {
    o.help = true;
  },
  "--help": (o) => {
    o.help = true;
  },
  "--no-hc-map": (o) => {
    o.noHcMap = true;
  },
  "--json": (o) => {
    o.format = "json";
  },
  "--text": (o) => {
    o.format = "text";
  },
};

const REPORT_VAL_SETTERS = {
  "--shadow-log": (o, v) => {
    o.shadowLog = String(v).trim();
  },
  "--timer-log": (o, v) => {
    o.timerLog = String(v).trim();
  },
  "--journal-unit": (o, v) => {
    o.journalUnit = String(v).trim();
  },
  "--since": (o, v) => {
    o.since = String(v).trim();
  },
  "--address-map": (o, v) => {
    o.addressMap = String(v).trim();
  },
  "--hc-bin": (o, v) => {
    o.hcBin = String(v).trim();
  },
  "--lead-window-ms": (o, v) => {
    o.leadWindowMs = parseIntClamped(v, DEFAULT_LEAD_WINDOW_MS, 0, 3_600_000);
  },
  "--lag-window-ms": (o, v) => {
    o.lagWindowMs = parseIntClamped(v, DEFAULT_LAG_WINDOW_MS, 0, 3_600_000);
  },
  "--format": (o, v) => {
    const f = String(v).trim().toLowerCase();
    if (f === "json" || f === "text") o.format = f;
  },
  "--out": (o, v) => {
    o.outPath = String(v).trim();
  },
};

export function parseShadowReportArgs(argv = process.argv.slice(2)) {
  const opts = createDefaultReportOpts();
  const tokens = expandEqualsTokens(argv);
  for (let i = 0; i < tokens.length; i += 1) {
    const arg = tokens[i];
    if (REPORT_BOOL_SETTERS[arg]) {
      REPORT_BOOL_SETTERS[arg](opts);
    } else if (REPORT_VAL_SETTERS[arg] && tokens[i + 1] !== undefined) {
      REPORT_VAL_SETTERS[arg](opts, tokens[i + 1]);
      i += 1;
    }
  }
  return opts;
}

export function printShadowReportHelp(writeFn = (s) => process.stdout.write(s)) {
  writeFn(
    [
      "Usage: node scripts/hc-shadow-report.mjs [options]",
      "",
      "Compare shadow informer NDJSON records with timer delivery logs.",
      "",
      "Options:",
      "  --shadow-log <path>        Shadow NDJSON path (default: <informerDir>/shadow.ndjson)",
      "  --timer-log <path>         JSONL/journal-JSON file of timer deliveries (overrides journalctl)",
      "  --journal-unit <unit>      Systemd unit for timer deliveries (default: agy-agent-mail-herdr-watch.service)",
      "  --since <spec>             Optional timestamp/window filter (e.g. '72 hours ago' or ISO-8601)",
      "  --address-map <path|json>  Optional JSON mapping terminal target names to hc addresses",
      "  --hc-bin <bin>             herdr-core CLI binary for live target->address resolution",
      "  --no-hc-map                Skip live `hc ls --json` target->address lookup",
      "  --lead-window-ms <ms>      Max positive lead timerTs - informerTs (default: 120000)",
      "  --lag-window-ms <ms>       Max negative lag tolerance (default: 30000)",
      "  --format <json|text>       Output format (default: json)",
      "  --out <path>               Write report atomically to file instead of stdout only",
      "  -h, --help                 Show this help",
      "",
    ].join("\n"),
  );
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(String(raw ?? ""));
  } catch {
    return null;
  }
}

function parsePositiveSafeInt(raw) {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function normalizeLowerTrim(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase();
}

function parseShadowLine(line) {
  const rec = parseJsonSafe(line);
  if (!isPlainObject(rec)) return null;
  const tsMs = Date.parse(String(rec.ts || ""));
  const messageId = parsePositiveSafeInt(rec.message_id);
  const address = String(rec.address || "").trim();
  const state = normalizeLowerTrim(rec.state);
  if (!Number.isFinite(tsMs) || messageId === null) return null;
  if (!address || !ALLOWED_SHADOW_STATES.has(state)) return null;
  return {
    ts: new Date(tsMs).toISOString(),
    tsMs,
    address,
    message_id: messageId,
    state,
    decision: normalizeLowerTrim(rec.decision),
  };
}

export function parseShadowRecordsText(rawText, sinceMs = null) {
  const out = [];
  for (const line of String(rawText || "").split(/\r?\n/)) {
    const rec = parseShadowLine(line.trim());
    if (!rec) continue;
    if (sinceMs !== null && rec.tsMs < sinceMs) continue;
    out.push(rec);
  }
  out.sort((a, b) => a.tsMs - b.tsMs);
  return out;
}

function collectShadowLogPaths(shadowLogPath) {
  const paths = [];
  const dir = path.dirname(shadowLogPath);
  if (fs.existsSync(dir)) {
    const archives = fs
      .readdirSync(dir)
      .map((name) => {
        const m = SHADOW_ARCHIVE_RE.exec(name);
        return m ? { filePath: path.join(dir, name), ts: Number(m[1]) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => a.ts - b.ts);
    for (const a of archives) paths.push(a.filePath);
  }
  if (fs.existsSync(shadowLogPath)) paths.push(shadowLogPath);
  return paths;
}

export function loadShadowRecordsFromDisk(shadowLogPath, sinceMs = null) {
  const chunks = [];
  for (const fp of collectShadowLogPaths(shadowLogPath)) {
    try {
      chunks.push(fs.readFileSync(fp, "utf8"));
    } catch {
      // ignore missing/unreadable archive
    }
  }
  return parseShadowRecordsText(chunks.join("\n"), sinceMs);
}

function parseMicrosTimestamp(raw) {
  if (!raw) return null;
  const us = Number(raw);
  return Number.isFinite(us) && us > 0 ? Math.floor(us / 1_000) : null;
}

function parseFlexibleTimestamp(tsVal) {
  if (typeof tsVal === "number" && Number.isFinite(tsVal)) return tsVal;
  const parsed = Date.parse(String(tsVal || ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveTimerLineTimestampMs(outer, inner) {
  const fromMicros = parseMicrosTimestamp(outer?.__REALTIME_TIMESTAMP);
  if (fromMicros !== null) return fromMicros;
  return parseFlexibleTimestamp(inner?.ts ?? outer?.ts ?? inner?.timestamp ?? outer?.timestamp);
}

function extractTimerPayload(outer) {
  if (!isPlainObject(outer)) return null;
  if (typeof outer.MESSAGE === "string") return parseJsonSafe(outer.MESSAGE.trim());
  return outer;
}

function isTimerDeliveryPayload(payload) {
  if (!isPlainObject(payload)) return false;
  return TIMER_DELIVERY_EVENTS.has(String(payload.event || ""));
}

function appendExpandedDeliveries(out, payload, tsMs) {
  if (!isTimerDeliveryPayload(payload)) return;
  const target = String(payload.target || "").trim();
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  for (const m of messages) {
    const id = parsePositiveSafeInt(m?.id);
    if (id === null) continue;
    const createdTsMs = parseFlexibleTimestamp(m?.created_ts);
    out.push({ ts: new Date(tsMs).toISOString(), tsMs, target, message_id: id, createdTsMs });
  }
}

function isExcludedByCutoff(tsMs, sinceMs) {
  if (tsMs === null) return true;
  return sinceMs !== null && tsMs < sinceMs;
}

export function parseTimerDeliveriesText(rawText, sinceMs = null) {
  const out = [];
  for (const line of String(rawText || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const outer = parseJsonSafe(trimmed);
    const payload = extractTimerPayload(outer);
    const tsMs = resolveTimerLineTimestampMs(outer, payload);
    if (!isExcludedByCutoff(tsMs, sinceMs)) appendExpandedDeliveries(out, payload, tsMs);
  }
  out.sort((a, b) => a.tsMs - b.tsMs);
  return out;
}

function loadTimerDeliveriesFromJournal(unit, since, spawnImpl) {
  const args = ["-u", unit, "--output=json", "--no-pager"];
  if (since) args.push("--since", since);
  const run = spawnImpl("journalctl", args, {
    shell: false,
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (run?.error || run?.status !== 0) return [];
  return parseTimerDeliveriesText(run.stdout || "");
}

function parseRawAddressMapObject(rawSpec) {
  if (!rawSpec) return null;
  if (rawSpec.startsWith("{")) return parseJsonSafe(rawSpec);
  return fs.existsSync(rawSpec) ? parseJsonSafe(fs.readFileSync(rawSpec, "utf8")) : null;
}

function loadAddressMapInput(rawSpec) {
  const out = new Map();
  const obj = parseRawAddressMapObject(rawSpec);
  if (!isPlainObject(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    const key = String(k || "").trim();
    const val = String(v || "").trim();
    if (key && val) out.set(key, val);
  }
  return out;
}

function mergeLiveHcAddressMap(map, hcBin, spawnImpl) {
  const snap = probeHcSnapshot({ hcBin, spawnImpl });
  if (!snap.ok) return map;
  for (const term of snap.terminals) {
    const addr = String(term?.address || "").trim();
    const name = String(term?.name || "").trim();
    if (addr) {
      map.set(addr, addr);
      if (name) map.set(name, addr);
    }
  }
  return map;
}

function resolveTimerAddress(delivery, addressMap) {
  if (!delivery.target) return "";
  if (addressMap?.has(delivery.target)) return addressMap.get(delivery.target);
  return /^t[0-9][0-9a-f]*$/i.test(delivery.target) ? delivery.target : "";
}

function isCandidateShadowMatch({ shadow, delivery, timerAddr, windows }) {
  if (shadow.message_id !== delivery.message_id) return false;
  if (timerAddr && shadow.address !== timerAddr) return false;
  const gapMs = delivery.tsMs - shadow.tsMs;
  return gapMs >= -windows.lagWindowMs && gapMs <= windows.leadWindowMs;
}

function computePercentile(sorted, p) {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo));
}

export function computeLatencyStats(gapsMs) {
  if (!Array.isArray(gapsMs) || gapsMs.length === 0) {
    return { count: 0, min_ms: null, median_ms: null, p90_ms: null, max_ms: null };
  }
  const sorted = [...gapsMs].sort((a, b) => a - b);
  return {
    count: sorted.length,
    min_ms: sorted[0],
    median_ms: computePercentile(sorted, 0.5),
    p90_ms: computePercentile(sorted, 0.9),
    max_ms: sorted[sorted.length - 1],
  };
}

function collectStateViolations(shadowRecords) {
  const out = [];
  for (const r of shadowRecords) {
    if (VIOLATION_STATES.has(r.state)) {
      out.push({ ts: r.ts, address: r.address, message_id: r.message_id, state: r.state, decision: r.decision });
    }
  }
  return out;
}

function findMatchingShadowIndices({ shadowRecords, usedIndices, delivery, timerAddr, windows }) {
  const matched = [];
  for (let i = 0; i < shadowRecords.length; i += 1) {
    if (usedIndices.has(i)) continue;
    if (isCandidateShadowMatch({ shadow: shadowRecords[i], delivery, timerAddr, windows })) matched.push(i);
  }
  return matched;
}

function collectInformerOnly(shadowRecords, usedShadow) {
  const out = [];
  for (let i = 0; i < shadowRecords.length; i += 1) {
    if (usedShadow.has(i)) continue;
    const s = shadowRecords[i];
    out.push({ ts: s.ts, address: s.address, message_id: s.message_id, state: s.state });
  }
  return out;
}

function buildPairedEntry(shadow, delivery) {
  return {
    address: shadow.address,
    message_id: shadow.message_id,
    informer_ts: shadow.ts,
    timer_ts: delivery.ts,
    latency_gap_ms: delivery.tsMs - shadow.tsMs,
    state: shadow.state,
  };
}

function buildTimerOnlyEntry(delivery, timerAddr) {
  const entry = { ts: delivery.ts, address: timerAddr || "unmapped", message_id: delivery.message_id };
  if (Number.isFinite(delivery.createdTsMs)) entry.delivery_age_ms = delivery.tsMs - delivery.createdTsMs;
  return entry;
}

function buildShadowRecheckEntry(shadow, delivery) {
  return {
    ts: shadow.ts,
    address: shadow.address,
    message_id: shadow.message_id,
    timer_ts: delivery.ts,
    state: shadow.state,
  };
}

function pairTimerDeliveries({ shadowRecords, timerDeliveries, addressMap, windows }) {
  const usedShadow = new Set();
  const paired = [];
  const shadowRechecks = [];
  const timerOnly = [];
  for (const delivery of timerDeliveries) {
    const timerAddr = resolveTimerAddress(delivery, addressMap);
    const indices = findMatchingShadowIndices({ shadowRecords, usedIndices: usedShadow, delivery, timerAddr, windows });
    if (indices.length === 0) {
      timerOnly.push(buildTimerOnlyEntry(delivery, timerAddr));
      continue;
    }
    for (const idx of indices) usedShadow.add(idx);
    paired.push(buildPairedEntry(shadowRecords[indices[0]], delivery));
    for (const extraIdx of indices.slice(1)) {
      shadowRechecks.push(buildShadowRecheckEntry(shadowRecords[extraIdx], delivery));
    }
  }
  return { paired, shadowRechecks, timerOnly, informerOnly: collectInformerOnly(shadowRecords, usedShadow) };
}

export function compareShadowAndTimer({
  shadowRecords = [],
  timerDeliveries = [],
  addressMap = null,
  leadWindowMs = DEFAULT_LEAD_WINDOW_MS,
  lagWindowMs = DEFAULT_LAG_WINDOW_MS,
}) {
  const windows = { leadWindowMs, lagWindowMs };
  const stateViolations = collectStateViolations(shadowRecords);
  const { paired, shadowRechecks, timerOnly, informerOnly } = pairTimerDeliveries({
    shadowRecords,
    timerDeliveries,
    addressMap,
    windows,
  });
  const latencyStats = computeLatencyStats(paired.map((p) => p.latency_gap_ms));
  return {
    summary: {
      shadow_records: shadowRecords.length,
      timer_deliveries: timerDeliveries.length,
      paired_count: paired.length,
      shadow_recheck_count: shadowRechecks.length,
      timer_only_count: timerOnly.length,
      informer_only_count: informerOnly.length,
      state_violation_count: stateViolations.length,
      median_lead_ms: latencyStats.median_ms,
      p90_lead_ms: latencyStats.p90_ms,
    },
    latency_stats: latencyStats,
    paired,
    shadow_rechecks: shadowRechecks,
    timer_only: timerOnly,
    informer_only: informerOnly,
    state_violations: stateViolations,
  };
}

export function formatShadowReportText(report) {
  const s = report.summary;
  const l = report.latency_stats;
  const lines = [
    "hc Shadow Informer Comparison Report",
    `  shadow_records:        ${s.shadow_records}`,
    `  timer_deliveries:      ${s.timer_deliveries}`,
    `  paired_count:          ${s.paired_count}`,
    `  shadow_recheck_count:  ${s.shadow_recheck_count ?? 0}`,
    `  timer_only_count:      ${s.timer_only_count}`,
    `  informer_only_count:   ${s.informer_only_count}`,
    `  state_violation_count: ${s.state_violation_count}`,
    `  latency_gap_ms:        min=${l.min_ms ?? "-"} median=${l.median_ms ?? "-"} p90=${l.p90_ms ?? "-"} max=${l.max_ms ?? "-"}`,
  ];
  return `${lines.join("\n")}\n`;
}

const RELATIVE_UNIT_MS = {
  s: 1_000,
  sec: 1_000,
  second: 1_000,
  m: 60_000,
  min: 60_000,
  minute: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hour: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  w: 604_800_000,
  week: 604_800_000,
};
const RELATIVE_SINCE_RE = /^(\d+)\s*(s|sec|second|m|min|minute|h|hr|hour|d|day|w|week)s?(?:\s+ago)?$/i;

export function parseSinceCutoffMs(since, nowMs = Date.now()) {
  const trimmed = String(since || "").trim();
  if (!trimmed) return null;
  const rel = RELATIVE_SINCE_RE.exec(trimmed);
  if (rel) {
    const qty = Number.parseInt(rel[1], 10);
    const unitMs = RELATIVE_UNIT_MS[rel[2].toLowerCase()];
    return Number.isFinite(qty) && unitMs ? nowMs - qty * unitMs : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

export function runShadowReport(opts, env = process.env, deps = {}) {
  const spawnImpl = deps.spawnImpl ?? spawnSync;
  const nowMs = typeof deps.nowMs === "function" ? deps.nowMs() : Date.now();
  const { informerDir } = resolveDataDirs(env, { homeDir: deps.homeDir });
  const shadowLogPath = opts.shadowLog ? path.resolve(opts.shadowLog) : path.join(informerDir, "shadow.ndjson");
  const sinceMs = parseSinceCutoffMs(opts.since, nowMs);
  const shadowRecords = loadShadowRecordsFromDisk(shadowLogPath, sinceMs);

  let timerDeliveries = [];
  if (opts.timerLog) {
    const resolvedTimer = path.resolve(opts.timerLog);
    const raw = fs.existsSync(resolvedTimer) ? fs.readFileSync(resolvedTimer, "utf8") : "";
    timerDeliveries = parseTimerDeliveriesText(raw, sinceMs);
  } else {
    timerDeliveries = loadTimerDeliveriesFromJournal(opts.journalUnit, opts.since, spawnImpl);
  }

  const addressMap = loadAddressMapInput(opts.addressMap);
  if (!opts.noHcMap) mergeLiveHcAddressMap(addressMap, opts.hcBin, spawnImpl);

  const report = compareShadowAndTimer({
    shadowRecords,
    timerDeliveries,
    addressMap,
    leadWindowMs: opts.leadWindowMs,
    lagWindowMs: opts.lagWindowMs,
  });

  const formatted = opts.format === "text" ? formatShadowReportText(report) : `${JSON.stringify(report, null, 2)}\n`;
  if (opts.outPath) writeFileAtomic(path.resolve(opts.outPath), formatted);
  return { exitCode: 0, report, formatted };
}

export function runCli(argv = process.argv.slice(2)) {
  attachStdoutEpipeHandler();
  const opts = parseShadowReportArgs(argv);
  if (opts.help) {
    printShadowReportHelp();
    return 0;
  }
  const { exitCode, formatted } = runShadowReport(opts, process.env);
  process.stdout.write(formatted);
  return exitCode;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = runCli();
}
