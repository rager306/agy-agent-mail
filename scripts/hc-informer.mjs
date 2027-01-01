#!/usr/bin/env node
/**
 * Opt-in long-lived `herdr-core` (`hc events --json`) shadow mail informer.
 *
 * Off by default: exits cleanly with code 0 unless `--shadow` (or
 * `AGY_AGENT_MAIL_HC_INFORMER=shadow`) is supplied. Never invokes `hc ls`,
 * `hc get`, or `hc send` in shadow mode; writes only strict 5-field DLP-safe
 * NDJSON records (`ts`, `address`, `message_id`, `state`, `decision`).
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  applyHcEventFrame,
  buildShadowRecord,
  classifyHcStreamTerminal,
  collectDeliverableAddresses,
  createDedupeStore,
  createInformerCache,
  matchWorkspaceForCachedTerminal,
  parseHcEventLine,
  selectDeliverableMessages,
} from "./hc-informer-core.mjs";
import {
  attachStdoutEpipeHandler,
  createMcpSessionCache,
  createRetryBudget,
  DEFAULT_HC_BIN,
  DEFAULT_WATCHER_TIMEOUT_MS,
  fetchInbox,
  listConfiguredWorkspaces,
  readJsonFileSafe,
  redactSecretsSingleLine,
  resolveDataDirs,
  runBoundedPool,
  writeFileAtomic,
} from "./mail-lib.mjs";
import { normalizeSeenIds } from "./watcher-args.mjs";
import { watcherKey } from "./watcher-state.mjs";

export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45_000;
export const DEFAULT_IDLE_POLL_MS = 0;
export const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024;
export const DEFAULT_RETENTION_DAYS = 14;
export const DEFAULT_MAX_ARCHIVES = 4;

const SHADOW_ARCHIVE_RE = /^shadow\.(\d+)\.ndjson$/;

function parseIntClamped(raw, fallback, min, max) {
  const n = Number.parseInt(String(raw ?? "").trim(), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function splitCsv(raw) {
  return String(raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseIdlePollMs(raw) {
  const n = Number.parseInt(String(raw ?? "").trim(), 10);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(60_000, Math.max(50, n));
}

function createDefaultInformerOpts() {
  return {
    shadow: false,
    configPath: "",
    hcBin: "",
    logFile: "",
    stateFile: "",
    heartbeatTimeoutMs: DEFAULT_HEARTBEAT_TIMEOUT_MS,
    idlePollMs: DEFAULT_IDLE_POLL_MS,
    maxConcurrency: 4,
    timeoutMs: DEFAULT_WATCHER_TIMEOUT_MS,
    limit: 20,
    maxLogBytes: DEFAULT_MAX_LOG_BYTES,
    retentionDays: DEFAULT_RETENTION_DAYS,
    herdrSubmit: false,
    herdrFyiSubmit: false,
    dispatchAll: false,
    seedWatcherSeen: false,
    allowFrom: [],
    requireTag: "",
    help: false,
  };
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

const BOOL_SETTERS = {
  "-h": (o) => {
    o.help = true;
  },
  "--help": (o) => {
    o.help = true;
  },
  "--shadow": (o) => {
    o.shadow = true;
  },
  "--herdr-submit": (o) => {
    o.herdrSubmit = true;
  },
  "--herdr-fyi-submit": (o) => {
    o.herdrFyiSubmit = true;
  },
  "--dispatch-all": (o) => {
    o.dispatchAll = true;
  },
  "--seed-watcher-seen": (o) => {
    o.seedWatcherSeen = true;
  },
};

const VAL_SETTERS = {
  "--config": (o, v) => {
    o.configPath = String(v).trim();
  },
  "--hc-bin": (o, v) => {
    const clean = String(v).trim();
    if (clean && !/[\r\n\0]/.test(clean)) o.hcBin = clean;
  },
  "--log-file": (o, v) => {
    o.logFile = String(v).trim();
  },
  "--state-file": (o, v) => {
    o.stateFile = String(v).trim();
  },
  "--heartbeat-timeout-ms": (o, v) => {
    o.heartbeatTimeoutMs = parseIntClamped(v, DEFAULT_HEARTBEAT_TIMEOUT_MS, 100, 300_000);
  },
  "--idle-poll-ms": (o, v) => {
    o.idlePollMs = parseIdlePollMs(v);
  },
  "--max-concurrency": (o, v) => {
    o.maxConcurrency = parseIntClamped(v, 4, 1, 16);
  },
  "--timeout-ms": (o, v) => {
    o.timeoutMs = parseIntClamped(v, DEFAULT_WATCHER_TIMEOUT_MS, 200, 30_000);
  },
  "--limit": (o, v) => {
    o.limit = parseIntClamped(v, 20, 1, 50);
  },
  "--max-log-bytes": (o, v) => {
    o.maxLogBytes = parseIntClamped(v, DEFAULT_MAX_LOG_BYTES, 1_024, 100 * 1024 * 1024);
  },
  "--retention-days": (o, v) => {
    o.retentionDays = parseIntClamped(v, DEFAULT_RETENTION_DAYS, 1, 90);
  },
  "--allow-from": (o, v) => {
    o.allowFrom.push(...splitCsv(v));
  },
  "--require-tag": (o, v) => {
    o.requireTag = String(v).trim();
  },
};

export function parseInformerArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = createDefaultInformerOpts();
  if (
    String(env?.AGY_AGENT_MAIL_HC_INFORMER || "")
      .trim()
      .toLowerCase() === "shadow"
  ) {
    opts.shadow = true;
  }
  const tokens = expandEqualsTokens(argv);
  for (let i = 0; i < tokens.length; i += 1) {
    const arg = tokens[i];
    if (BOOL_SETTERS[arg]) {
      BOOL_SETTERS[arg](opts);
    } else if (VAL_SETTERS[arg] && tokens[i + 1] !== undefined) {
      VAL_SETTERS[arg](opts, tokens[i + 1]);
      i += 1;
    }
  }
  return opts;
}

export function printInformerHelp(writeFn = (s) => process.stdout.write(s)) {
  writeFn(
    [
      "Usage: node scripts/hc-informer.mjs --shadow [options]",
      "",
      "Opt-in shadow-mode subscriber to `hc events --json` (off by default).",
      "Records DLP-safe would-deliver entries without sending anything to terminals.",
      "",
      "Options:",
      "  --shadow                       Enable shadow mode (required; or AGY_AGENT_MAIL_HC_INFORMER=shadow)",
      "  --config <file>                Explicit agent-mail.json multi-workspace config path",
      "  --hc-bin <bin>                 herdr-core CLI binary (default: herdr-core, fallback hc)",
      "  --log-file <path>              Shadow NDJSON log path (default: <informerDir>/shadow.ndjson)",
      "  --state-file <path>            Persisted dedupe state path (default: <informerDir>/state.json)",
      "  --heartbeat-timeout-ms <ms>    Liveness timeout before non-zero exit (default: 45000)",
      "  --idle-poll-ms <ms>            Optional extra inbox sweep cadence for cached idle/done terminals (default: 0 = heartbeat-only)",
      "  --max-concurrency <n>          Max parallel fetch_inbox calls (default: 4)",
      "  --timeout-ms <ms>              Per-request fetch_inbox timeout in ms (default: 5000)",
      "  --limit <n>                    Max messages inspected per inbox check (default: 20)",
      "  --max-log-bytes <bytes>        Rotate shadow.ndjson above this size (default: 10485760)",
      "  --retention-days <days>        Prune rotated archives older than N days (default: 14)",
      "  --herdr-submit                 Apply submit execution gate (allowFrom/requireTag)",
      "  --herdr-fyi-submit             Include normal non-ACK peer replies with --herdr-submit",
      "  --dispatch-all                 Include normal-importance unread messages",
      "  --allow-from <a,b>             Override allowed senders for execution gate",
      "  --require-tag <tag>            Override required subject/first-line tag",
      "  --seed-watcher-seen            Seed cold-start dedupe read-only from watcher seenIds",
      "  -h, --help                     Show this help",
      "",
    ].join("\n"),
  );
}

function chmodQuiet(filePath, mode) {
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // ignore on platforms without POSIX chmod
  }
}

function pruneOldShadowArchives(logDir, retentionDays, nowMs) {
  const cutoffMs = nowMs - retentionDays * 86_400_000;
  let names = [];
  try {
    names = fs.readdirSync(logDir);
  } catch {
    return;
  }
  const archives = names
    .map((name) => {
      const m = SHADOW_ARCHIVE_RE.exec(name);
      return m ? { name, ts: Number(m[1]) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.ts - a.ts);

  for (let i = 0; i < archives.length; i += 1) {
    const item = archives[i];
    if (i >= DEFAULT_MAX_ARCHIVES || item.ts < cutoffMs) {
      try {
        fs.rmSync(path.join(logDir, item.name), { force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }
}

export function rotateShadowLogIfNeeded(logPath, maxLogBytes, retentionDays, nowMs) {
  try {
    const st = fs.statSync(logPath);
    if (!st.isFile() || st.size < maxLogBytes) return false;
    const dir = path.dirname(logPath);
    const archivePath = path.join(dir, `shadow.${nowMs}.ndjson`);
    fs.renameSync(logPath, archivePath);
    chmodQuiet(archivePath, 0o600);
    pruneOldShadowArchives(dir, retentionDays, nowMs);
    return true;
  } catch {
    return false;
  }
}

function appendShadowRecord(logPath, record, opts, nowMs) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  rotateShadowLogIfNeeded(logPath, opts.maxLogBytes, opts.retentionDays, nowMs);
  fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodQuiet(logPath, 0o600);
}

function persistDedupeState(statePath, dedupe) {
  writeFileAtomic(statePath, `${JSON.stringify(dedupe.serialize(), null, 2)}\n`);
  chmodQuiet(statePath, 0o600);
}

function loadHcWorkspaces(opts, env, homeDir) {
  const listed = listConfiguredWorkspaces({
    configPath: opts.configPath || undefined,
    env,
    homeDir,
    defaultTimeoutMs: opts.timeoutMs,
  });
  return listed.workspaces.filter((ws) => ws.config.configured && ws.config.surface === "cli-hc");
}

function resolveHcBinFromWorkspaces(opts, hcWorkspaces) {
  if (opts.hcBin) return opts.hcBin;
  const first = hcWorkspaces.find((ws) => ws.config.hcBin);
  return first?.config.hcBin || DEFAULT_HC_BIN;
}

const MAX_BASELINE_SEED_PER_WORKSPACE = 100;

function seedBaselineFromWatcherFile(ctx, term, ws) {
  if (!ctx.opts.seedWatcherSeen || ctx.seededAddresses.has(term.address)) return;
  ctx.seededAddresses.add(term.address);
  const key = watcherKey(ws.config, ws.workspaceKey, ctx.platform);
  const watcherStatePath = path.join(ctx.watcherDir, `watcher-${key}.json`);
  const parsed = readJsonFileSafe(watcherStatePath);
  const seenIds = normalizeSeenIds(parsed?.seenIds).slice(-MAX_BASELINE_SEED_PER_WORKSPACE);
  if (seenIds.length > 0) {
    const added = ctx.dedupe.seedBaseline(term.address, seenIds, term.turn, 0);
    if (added > 0) persistDedupeState(ctx.statePath, ctx.dedupe);
  }
}

function collectLiveTerminalNames(terminalsMap) {
  const names = new Set();
  for (const term of terminalsMap.values()) {
    if (term.state === "live" && term.name) names.add(term.name);
  }
  return names;
}

function emitDiag(writeFn, payload) {
  try {
    writeFn(`${JSON.stringify(payload)}\n`);
  } catch {
    // ignore stderr write errors
  }
}

function recordEligibleMessages(ctx, { address, latestTerm, latestCls, candidates }) {
  let mutated = false;
  for (const msg of candidates) {
    if (!ctx.dedupe.shouldRecord(address, msg.id, latestTerm.turn)) continue;
    const now = ctx.nowMs();
    const record = buildShadowRecord({
      ts: now,
      address,
      messageId: msg.id,
      state: latestCls.state,
      decision: "would_deliver",
    });
    if (!record) continue;
    appendShadowRecord(ctx.logPath, record, ctx.opts, now);
    ctx.dedupe.record(address, msg.id, latestTerm.turn, now);
    ctx.recordsWritten += 1;
    mutated = true;
  }
  if (mutated) persistDedupeState(ctx.statePath, ctx.dedupe);
}

async function inspectTerminalInbox(ctx, address) {
  const initialTerm = ctx.cache.terminals.get(address);
  if (!classifyHcStreamTerminal(initialTerm).deliverable) return;
  const liveNames = collectLiveTerminalNames(ctx.cache.terminals);
  const ws = matchWorkspaceForCachedTerminal(initialTerm, ctx.hcWorkspaces, ctx.platform, liveNames);
  if (!ws) return;
  seedBaselineFromWatcherFile(ctx, initialTerm, ws);

  const inboxRes = await fetchInbox(ws.config, {
    limit: ctx.opts.limit,
    includeBodies: false,
    timeoutMs: ctx.opts.timeoutMs,
    fetchImpl: ctx.fetchImpl,
    sessionCache: ctx.sessionCache,
    retryBudget: ctx.retryBudget,
    maxRetries: 1,
  });
  if (!inboxRes.ok) {
    emitDiag(ctx.stderrWrite, {
      event: "hc_informer_fetch_failed",
      address,
      error: redactSecretsSingleLine(inboxRes.error || "fetch_failed", 160),
    });
    return;
  }

  // Re-verify live cached terminal state after async fetch completes.
  const latestTerm = ctx.cache.terminals.get(address);
  const latestCls = classifyHcStreamTerminal(latestTerm);
  if (!latestCls.deliverable) return;

  const candidates = selectDeliverableMessages(inboxRes.messages, ws.config, ctx.opts);
  recordEligibleMessages(ctx, { address, latestTerm, latestCls, candidates });
}

function createCheckScheduler(ctx) {
  const pending = new Set();
  let running = false;
  let drainWaiters = [];

  const notifyDrain = () => {
    const waiters = drainWaiters;
    drainWaiters = [];
    for (const resolve of waiters) resolve();
  };

  const pump = async () => {
    if (running) return;
    running = true;
    try {
      while (pending.size > 0 && !ctx.stopped) {
        const batch = [...pending];
        pending.clear();
        await runBoundedPool(batch, ctx.opts.maxConcurrency, (addr) => inspectTerminalInbox(ctx, addr));
      }
    } finally {
      running = false;
      notifyDrain();
    }
  };

  return {
    enqueue(addresses) {
      if (ctx.stopped || !Array.isArray(addresses)) return;
      if (addresses.length === 0) return;
      for (const addr of addresses) pending.add(addr);
      void pump();
    },
    waitForIdle() {
      if (!running && pending.size === 0) return Promise.resolve();
      return new Promise((resolve) => {
        drainWaiters.push(resolve);
      });
    },
  };
}

function killChildQuietly(child) {
  if (!child || child.killed) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const hard = setTimeout(() => {
    try {
      if (!child.killed) child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, 1_000);
  hard.unref?.();
}

function spawnHcEventsChild(spawnFn, bin) {
  return spawnFn(bin, ["events", "--json"], {
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
}

function buildRuntimeContext(opts, env, deps) {
  const homeDir = deps.homeDir;
  const platform = deps.platform ?? process.platform;
  const { informerDir, watcherDir } = resolveDataDirs(env, { homeDir });
  const logPath = opts.logFile ? path.resolve(opts.logFile) : path.join(informerDir, "shadow.ndjson");
  const statePath = opts.stateFile ? path.resolve(opts.stateFile) : path.join(informerDir, "state.json");
  const hcWorkspaces = loadHcWorkspaces(opts, env, homeDir);
  return {
    opts,
    platform,
    informerDir,
    watcherDir,
    logPath,
    statePath,
    hcWorkspaces,
    hcBin: resolveHcBinFromWorkspaces(opts, hcWorkspaces),
    cache: createInformerCache(),
    dedupe: createDedupeStore(readJsonFileSafe(statePath)),
    seededAddresses: new Set(),
    sessionCache: createMcpSessionCache(),
    retryBudget: createRetryBudget(),
    fetchImpl: deps.fetchImpl ?? globalThis.fetch,
    spawnImpl: deps.spawnImpl ?? spawn,
    nowMs: typeof deps.nowMs === "function" ? deps.nowMs : () => Date.now(),
    stderrWrite: deps.stderrWrite ?? ((s) => process.stderr.write(s)),
    stopped: false,
    recordsWritten: 0,
  };
}

function createIdlePoller(ctx, scheduler) {
  if (!ctx.opts.idlePollMs) return { reset() {}, stop() {} };
  let idleTimer = null;
  const clear = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  };
  const schedule = () => {
    clear();
    if (ctx.stopped) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (ctx.stopped) return;
      if (!ctx.cache.awaitingSnapshot) scheduler.enqueue(collectDeliverableAddresses(ctx.cache.terminals));
      schedule();
    }, ctx.opts.idlePollMs);
    idleTimer.unref?.();
  };
  return { reset: schedule, stop: clear };
}

function attachStreamLifecycle(ctx, child, scheduler, finish) {
  let hbTimer = null;
  const idlePoller = createIdlePoller(ctx, scheduler);
  const resetHeartbeat = () => {
    if (hbTimer) clearTimeout(hbTimer);
    hbTimer = setTimeout(() => {
      emitDiag(ctx.stderrWrite, { event: "hc_informer_heartbeat_timeout", timeoutMs: ctx.opts.heartbeatTimeoutMs });
      finish(1, "heartbeat_timeout");
    }, ctx.opts.heartbeatTimeoutMs);
  };

  resetHeartbeat();
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
  rl.on("line", (line) => {
    if (ctx.stopped) return;
    const frame = parseHcEventLine(line);
    if (frame.kind === "empty" || frame.kind === "invalid") return;
    resetHeartbeat();
    const res = applyHcEventFrame(ctx.cache, frame);
    for (const addr of res.workedAddresses) ctx.dedupe.markTerminalWorked(addr);
    scheduler.enqueue(res.checkAddresses);
    if (res.kind === "snapshot" || res.kind === "heartbeat") idlePoller.reset();
  });

  return () => {
    if (hbTimer) clearTimeout(hbTimer);
    idlePoller.stop();
    rl.close();
  };
}

function shouldFallbackToHcBin(retriedFallback, bin, err) {
  if (retriedFallback || bin !== DEFAULT_HC_BIN) return false;
  return err?.code === "ENOENT";
}

function resolveCloseExitCode(code, stopped) {
  return code === 0 && stopped ? 0 : 1;
}

export function runHcInformer(opts, env = process.env, deps = {}) {
  const stderrWrite = deps.stderrWrite ?? ((s) => process.stderr.write(s));
  if (!opts.shadow) {
    emitDiag(stderrWrite, {
      event: "hc_informer_disabled",
      hint: "Off by default. Pass --shadow (or set AGY_AGENT_MAIL_HC_INFORMER=shadow) to run.",
    });
    return Promise.resolve({ exitCode: 0, reason: "disabled_by_default", recordsWritten: 0 });
  }

  const ctx = buildRuntimeContext(opts, env, deps);
  const scheduler = createCheckScheduler(ctx);

  return new Promise((resolve) => {
    let settled = false;
    let activeChild = null;
    let cleanupStream = null;
    let retriedFallback = false;

    const cleanupSignals =
      deps.registerSignals === false ? () => {} : registerShutdownSignals(() => finish(0, "signal_shutdown"));

    const finish = (exitCode, reason) => {
      if (settled) return;
      settled = true;
      ctx.stopped = true;
      cleanupSignals();
      cleanupStream?.();
      killChildQuietly(activeChild);
      scheduler.waitForIdle().finally(() => {
        try {
          if (ctx.dedupe.size() > 0) persistDedupeState(ctx.statePath, ctx.dedupe);
        } catch {
          // best-effort flush
        }
        resolve({ exitCode, reason, recordsWritten: ctx.recordsWritten, logPath: ctx.logPath });
      });
    };

    const handleChildError = (bin, err) => {
      if (shouldFallbackToHcBin(retriedFallback, bin, err)) {
        retriedFallback = true;
        cleanupStream?.();
        startChild("hc");
        return;
      }
      emitDiag(ctx.stderrWrite, {
        event: "hc_informer_spawn_error",
        error: redactSecretsSingleLine(err?.message || "spawn_failed", 160),
      });
      finish(1, "spawn_error");
    };

    const handleChildClose = (code, signal) => {
      if (settled) return;
      emitDiag(ctx.stderrWrite, { event: "hc_informer_stream_closed", code: code ?? null, signal: signal ?? null });
      finish(resolveCloseExitCode(code, ctx.stopped), "stream_closed");
    };

    const startChild = (bin) => {
      activeChild = spawnHcEventsChild(ctx.spawnImpl, bin);
      cleanupStream = attachStreamLifecycle(ctx, activeChild, scheduler, finish);
      activeChild.on("error", (err) => handleChildError(bin, err));
      activeChild.on("close", handleChildClose);
    };

    startChild(ctx.hcBin);
  });
}

function registerShutdownSignals(onStop) {
  const onSigInt = () => onStop();
  const onSigTerm = () => onStop();
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);
  return () => {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
  };
}

export async function runCli(argv = process.argv.slice(2)) {
  attachStdoutEpipeHandler();
  const opts = parseInformerArgs(argv, process.env);
  if (opts.help) {
    printInformerHelp();
    return 0;
  }
  const res = await runHcInformer(opts, process.env);
  return res.exitCode;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}
