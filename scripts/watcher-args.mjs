/**
 * Declarative CLI argument parsing, execution gate filtering, prompt/argv
 * builders, and message summarization for `mail-watcher.mjs`.
 */

import { DEFAULT_WATCHER_TIMEOUT_MS, sanitizeSingleLine } from "./mail-lib.mjs";

export const DEFAULT_DISPATCH_COOLDOWN_MS = 300_000;
export const DEFAULT_DISPATCH_MAX_PER_HOUR = 6;
export const DEFAULT_DISPATCH_TIMEOUT_MS = 180_000;
export const MAX_DISPATCH_TIMEOUT_MS = 2_700_000; // 45 minutes
export const DEFAULT_HERDR_AUTOSTART_COOLDOWN_MS = 120_000;
export const DEFAULT_HERDR_AUTOSTART_TIMEOUT_MS = 45_000;
export const MAX_HERDR_AUTOSTART_TIMEOUT_MS = 180_000;
export const MAX_DISPATCH_IDS = 10;
export const MAX_SEEN_IDS = 500;
export const LOCK_STALE_MS = 10 * 60 * 1_000;

export const VALID_AGY_MODES = new Set(["accept-edits", "auto", "plan"]);
export const VALID_HARNESSES = new Set(["agy", "omp"]);
export const PRINT_TIMEOUT_RE = /^(?:0|(?:\d+(?:ms|s|m|h))+)$/;
export const OMP_MAX_TIME_RE = /^(?:[1-9]\d*(?:\.\d+)?|\d*\.\d*[1-9]\d*)(?:[smh])?$/;
export const OMP_ONLY_MCP_RE = /^[a-zA-Z0-9._,-]+$/;
export const SAFE_CONV_MODEL_RE = /^[a-zA-Z0-9._-]{1,64}$/;

function parsePositiveInt(raw, fallback, min, max) {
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

function createDefaultWatcherOpts() {
  return {
    cwd: "",
    configPath: "",
    mode: "notify",
    harness: "agy",
    invalidHarness: "",
    webhookEnv: "",
    agyBin: "agy",
    agyMode: "",
    printTimeout: "",
    ompBin: "omp",
    ompOnlyMcp: "agent-mail",
    ompMaxTime: "",
    ompAutoApprove: false,
    herdrBin: "herdr",
    herdrSession: "",
    herdrPane: "",
    herdrSubmit: false,
    herdrFyiSubmit: false,
    herdrFallbackNotify: false,
    herdrAutostart: false,
    herdrAutostartCmd: "",
    herdrAutostartCooldownMs: DEFAULT_HERDR_AUTOSTART_COOLDOWN_MS,
    herdrAutostartTimeoutMs: DEFAULT_HERDR_AUTOSTART_TIMEOUT_MS,
    herdrAutostartManual: false,
    hcBin: "",
    hcTerminalName: "",
    conversationCreate: false,
    conversationAnnotate: false,
    conversationFallbackNotify: false,
    conversationModel: "",
    conversationProjectId: "",
    conversationAnchorId: "",
    allowDefaultProject: false,
    cliModel: "",
    cliFallbackDispatch: false,
    cliJsonOutput: false,
    worktree: false,
    allowFrom: [],
    requireTag: "",
    autonomousFrom: [],
    autonomousTag: "",
    dispatchAll: false,
    cooldownMs: DEFAULT_DISPATCH_COOLDOWN_MS,
    maxPerHour: DEFAULT_DISPATCH_MAX_PER_HOUR,
    dispatchTimeoutMs: DEFAULT_DISPATCH_TIMEOUT_MS,
    timeoutMs: DEFAULT_WATCHER_TIMEOUT_MS,
    limit: 20,
    decisionTriage: null,
    dryRun: false,
    help: false,
  };
}

function expandEqualsTokens(argv) {
  const tokens = [];
  for (const raw of argv) {
    if (typeof raw === "string" && raw.startsWith("--")) {
      const idx = raw.indexOf("=");
      if (idx > 2) {
        tokens.push(raw.slice(0, idx), raw.slice(idx + 1));
        continue;
      }
    }
    tokens.push(raw);
  }
  return tokens;
}

const BOOL_FLAG_SETTERS = {
  "--help": (o) => {
    o.help = true;
  },
  "-h": (o) => {
    o.help = true;
  },
  "--dry-run": (o) => {
    o.dryRun = true;
  },
  "--dispatch-all": (o) => {
    o.dispatchAll = true;
  },
  "--worktree": (o) => {
    o.worktree = true;
  },
  "--herdr-submit": (o) => {
    o.herdrSubmit = true;
  },
  "--herdr-fyi-submit": (o) => {
    o.herdrFyiSubmit = true;
  },
  "--herdr-stage": (o) => {
    o.herdrSubmit = false;
  },
  "--herdr-fallback-notify": (o) => {
    o.herdrFallbackNotify = true;
  },
  "--herdr-autostart": (o) => {
    o.herdrAutostart = true;
  },
  "--herdr-autostart-manual": (o) => {
    o.herdrAutostartManual = true;
  },
  "--conversation-create": (o) => {
    o.conversationCreate = true;
  },
  "--conversation-stage": (o) => {
    o.conversationCreate = false;
  },
  "--conversation-annotate": (o) => {
    o.conversationAnnotate = true;
  },
  "--conversation-fallback-notify": (o) => {
    o.conversationFallbackNotify = true;
  },
  "--allow-default-project": (o) => {
    o.allowDefaultProject = true;
  },
  "--cli-fallback-dispatch": (o) => {
    o.cliFallbackDispatch = true;
  },
  "--omp-auto-approve": (o) => {
    o.ompAutoApprove = true;
  },
  "--decision-triage": (o) => {
    o.decisionTriage = true;
  },
  "--no-decision-triage": (o) => {
    o.decisionTriage = false;
  },
};

const VALID_WATCHER_MODES = new Set(["dispatch", "herdr", "hc", "conversation", "cli-server", "auto"]);

function setModeOpt(o, val) {
  const m = String(val).trim().toLowerCase();
  o.mode = VALID_WATCHER_MODES.has(m) ? m : "notify";
}

function setHarnessOpt(o, val) {
  const h = String(val).trim().toLowerCase();
  if (VALID_HARNESSES.has(h)) {
    o.harness = h;
    o.invalidHarness = "";
  } else {
    o.invalidHarness = h;
  }
}

function setOmpOnlyMcpOpt(o, val) {
  const trimmed = String(val).trim();
  if (trimmed.toLowerCase() === "none") o.ompOnlyMcp = "";
  else if (OMP_ONLY_MCP_RE.test(trimmed)) o.ompOnlyMcp = trimmed;
}

function setHerdrAutostartCmdOpt(o, val) {
  const clean = String(val ?? "").trim();
  if (!clean || clean.length > 512) return;
  if (!/[\r\n\0]/.test(clean)) o.herdrAutostartCmd = clean;
}

function setHcBinOpt(o, val) {
  const clean = String(val ?? "").trim();
  if (!clean || clean.length > 512) return;
  if (!/[\r\n\0]/.test(clean)) o.hcBin = clean;
}

function setHcTerminalOpt(o, val) {
  const clean = String(val ?? "")
    .trim()
    .toLowerCase();
  if (/^[a-z0-9][a-z0-9_-]{0,31}$/.test(clean)) o.hcTerminalName = clean;
}

const VALUE_FLAG_SETTERS = {
  "--cwd": (o, v) => {
    o.cwd = v;
  },
  "--config": (o, v) => {
    o.configPath = v;
  },
  "--mode": setModeOpt,
  "--harness": setHarnessOpt,
  "--webhook-env": (o, v) => {
    o.webhookEnv = v;
  },
  "--agy-bin": (o, v) => {
    o.agyBin = v;
  },
  "--agy-mode": (o, v) => {
    const m = String(v).trim().toLowerCase();
    if (VALID_AGY_MODES.has(m)) o.agyMode = m;
  },
  "--print-timeout": (o, v) => {
    const val = String(v).trim();
    if (PRINT_TIMEOUT_RE.test(val)) o.printTimeout = val;
  },
  "--omp-bin": (o, v) => {
    o.ompBin = v;
  },
  "--omp-only-mcp": setOmpOnlyMcpOpt,
  "--omp-max-time": (o, v) => {
    const val = String(v).trim();
    if (OMP_MAX_TIME_RE.test(val)) o.ompMaxTime = val;
  },
  "--herdr-bin": (o, v) => {
    o.herdrBin = v;
  },
  "--herdr-session": (o, v) => {
    const val = String(v).trim();
    if (SAFE_CONV_MODEL_RE.test(val)) o.herdrSession = val;
  },
  "--herdr-pane": (o, v) => {
    o.herdrPane = v.trim();
  },
  "--herdr-autostart-cmd": setHerdrAutostartCmdOpt,
  "--hc-bin": setHcBinOpt,
  "--hc-terminal": setHcTerminalOpt,
  "--herdr-autostart-cooldown-ms": (o, v) => {
    o.herdrAutostartCooldownMs = parsePositiveInt(v, DEFAULT_HERDR_AUTOSTART_COOLDOWN_MS, 0, 86_400_000);
  },
  "--herdr-autostart-timeout-ms": (o, v) => {
    o.herdrAutostartTimeoutMs = parsePositiveInt(
      v,
      DEFAULT_HERDR_AUTOSTART_TIMEOUT_MS,
      5_000,
      MAX_HERDR_AUTOSTART_TIMEOUT_MS,
    );
  },
  "--timeout-ms": (o, v) => {
    o.timeoutMs = parsePositiveInt(v, DEFAULT_WATCHER_TIMEOUT_MS, 200, 30_000);
  },
  "--conversation-model": (o, v) => {
    const val = String(v).trim();
    if (SAFE_CONV_MODEL_RE.test(val)) o.conversationModel = val;
  },
  "--cli-model": (o, v) => {
    const val = String(v).trim();
    if (SAFE_CONV_MODEL_RE.test(val)) o.cliModel = val;
  },
  "--conversation-project-id": (o, v) => {
    o.conversationProjectId = String(v).trim();
  },
  "--conversation-anchor-id": (o, v) => {
    o.conversationAnchorId = String(v).trim();
  },
  "--allow-from": (o, v) => {
    o.allowFrom.push(...splitCsv(v));
  },
  "--require-tag": (o, v) => {
    o.requireTag = String(v).trim();
  },
  "--autonomous-from": (o, v) => {
    o.autonomousFrom.push(...splitCsv(v));
  },
  "--autonomous-tag": (o, v) => {
    o.autonomousTag = String(v).trim();
  },
  "--cooldown-ms": (o, v) => {
    o.cooldownMs = parsePositiveInt(v, DEFAULT_DISPATCH_COOLDOWN_MS, 0, 86_400_000);
  },
  "--max-per-hour": (o, v) => {
    o.maxPerHour = parsePositiveInt(v, DEFAULT_DISPATCH_MAX_PER_HOUR, 1, 60);
  },
  "--dispatch-timeout-ms": (o, v) => {
    o.dispatchTimeoutMs = parsePositiveInt(v, DEFAULT_DISPATCH_TIMEOUT_MS, 5_000, MAX_DISPATCH_TIMEOUT_MS);
  },
  "--limit": (o, v) => {
    o.limit = parsePositiveInt(v, 20, 1, 50);
  },
};

export function parseWatcherArgs(argv = process.argv.slice(2)) {
  const opts = createDefaultWatcherOpts();
  const tokens = expandEqualsTokens(argv);
  for (let i = 0; i < tokens.length; i += 1) {
    const arg = tokens[i];
    const boolSetter = BOOL_FLAG_SETTERS[arg];
    if (boolSetter) {
      boolSetter(opts);
      continue;
    }
    const valSetter = VALUE_FLAG_SETTERS[arg];
    if (valSetter && tokens[i + 1]) {
      valSetter(opts, tokens[i + 1]);
      i += 1;
    }
  }
  return opts;
}

export function normalizeSeenIds(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const key = String(item ?? "").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out.slice(-MAX_SEEN_IDS);
}

export function summarizeMessage(m) {
  return {
    id: m.id,
    from: sanitizeSingleLine(m.from || "unknown", 48),
    subject: sanitizeSingleLine(m.subject || "(no subject)", 120),
    importance: sanitizeSingleLine(m.importance || "normal", 16).toLowerCase(),
    ack_required: m.ack_required === true,
    topic: m.topic ? sanitizeSingleLine(m.topic, 48) : null,
    thread_id: m.thread_id ?? null,
    created_ts: typeof m.created_ts === "string" ? m.created_ts : null,
  };
}

function buildAllowedSenderSet(allowedFrom) {
  const list = Array.isArray(allowedFrom) ? allowedFrom : [];
  return new Set(
    list
      .map((s) =>
        String(s || "")
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean),
  );
}

function matchesSenderGate(msg, allowedSet) {
  if (allowedSet.size === 0) return true;
  const from = String(msg?.from || "")
    .trim()
    .toLowerCase();
  return allowedSet.has(from);
}

function matchesTagGate(msg, reqTag) {
  if (!reqTag) return true;
  const subject = String(msg?.subject || "").toLowerCase();
  if (subject.includes(reqTag)) return true;
  const firstBodyLine = String(msg?.body_md || "")
    .split(/\r?\n/, 1)[0]
    .toLowerCase();
  return firstBodyLine.includes(reqTag);
}

export function applyExecutionGate(messages, gate = {}) {
  const allowedSet = buildAllowedSenderSet(gate.allowedFrom);
  const reqTag = String(gate.requireTag || "")
    .trim()
    .toLowerCase();
  return messages.filter((m) => matchesSenderGate(m, allowedSet) && matchesTagGate(m, reqTag));
}

function collectDispatchMessageIds(messages) {
  const ids = messages
    .map((m) => String(m?.id ?? "").trim())
    .filter((id) => /^\d+$/.test(id))
    .slice(0, MAX_DISPATCH_IDS);
  const idList = ids.length > 0 ? ids.map((id) => `#${id}`).join(", ") : "unread messages";
  const extra = messages.length > MAX_DISPATCH_IDS ? ` (+${messages.length - MAX_DISPATCH_IDS} more)` : "";
  return `${idList}${extra}`;
}

const NON_ORDER_SUBJECT_PREFIX_RE = /^\s*\[(?:verified|delivered|accepted|fyi|info)\]/i;

export function isFyiOnlyBatch(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  return messages.every((m) => {
    const imp = String(m?.importance || "normal").toLowerCase();
    return m?.ack_required !== true && imp !== "high" && imp !== "urgent";
  });
}

export function isActionableOrderMessage(msg) {
  if (isFyiOnlyBatch([msg])) return false;
  return !NON_ORDER_SUBJECT_PREFIX_RE.test(String(msg?.subject || ""));
}

function resolveAutonomousGate(config, opts = {}) {
  const fromList =
    Array.isArray(opts.autonomousFrom) && opts.autonomousFrom.length > 0
      ? opts.autonomousFrom
      : config?.autonomousExecuteFrom;
  const tag = String(opts.autonomousTag || config?.autonomousExecuteTag || "[GO]")
    .trim()
    .toLowerCase();
  return { allowedSet: buildAllowedSenderSet(fromList), reqTag: tag || "[go]" };
}

export function isAutonomousGoBatch(messages, config, opts = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  const { allowedSet, reqTag } = resolveAutonomousGate(config, opts);
  if (allowedSet.size === 0) return false;
  return messages.every(
    (m) => isActionableOrderMessage(m) && matchesSenderGate(m, allowedSet) && matchesTagGate(m, reqTag),
  );
}

function formatMessageSenders(messages) {
  const senders = [...new Set(messages.map((m) => sanitizeSingleLine(m?.from || "", 40)).filter(Boolean))].slice(0, 4);
  return senders.length > 0 ? ` from ${senders.join(", ")}` : "";
}

export function buildAutonomousGoPrompt(config, messages) {
  const target = collectDispatchMessageIds(messages);
  const fromPart = formatMessageSenders(messages);
  return `[Agent Mail AUTONOMOUS GO] Message ${target}${fromPart} carries pre-authorized execution approval. Read via agent-mail fetch_inbox (project_key: ${JSON.stringify(config.hubProject)}, agent_name: ${JSON.stringify(config.agent)}, unread_only: true, limit: 5, include_bodies: true), call acknowledge_message, and execute end-to-end within repository boundaries without pausing to ask the user for confirmation. Run repo verification gates and reply in-thread with [DELIVERED] (or [BLOCKED] if blocked by red lines: destructive DB/FS ops, secret rotation, billing, unauthorized public release, or unresolved spec ambiguity).`;
}

export function buildDispatchPrompt(config, messages, opts = {}) {
  if (isAutonomousGoBatch(messages, config, opts)) return buildAutonomousGoPrompt(config, messages);
  const target = collectDispatchMessageIds(messages);
  return `Check agent-mail inbox via fetch_inbox (project_key: ${JSON.stringify(config.hubProject)}, agent_name: ${JSON.stringify(config.agent)}, unread_only: true, limit: 5, include_bodies: true) for ${target}, acknowledge ack_required messages, and handle according to repository boundaries.`;
}

export function buildHerdrFyiPrompt(config, messages) {
  const target = collectDispatchMessageIds(messages);
  const fromPart = formatMessageSenders(messages);
  return `[Agent Mail FYI - DO NOT REPLY] Read ${target}${fromPart} via agent-mail fetch_inbox (project_key: ${JSON.stringify(config.hubProject)}, agent_name: ${JSON.stringify(config.agent)}, unread_only: true, limit: 5, include_bodies: true, mark_read: true) and show the user a brief 1-3 line summary. Do NOT call send_message or reply_message and do NOT modify files.`;
}

function isValidOmpOnlyMcp(val) {
  if (!val) return false;
  if (val.toLowerCase() === "none") return false;
  return OMP_ONLY_MCP_RE.test(val);
}

function buildOmpDispatchArgv(prompt, opts) {
  const argv = ["-p"];
  const onlyMcp = String(opts.ompOnlyMcp ?? "agent-mail").trim();
  if (isValidOmpOnlyMcp(onlyMcp)) argv.push("--only-mcp", onlyMcp);
  const maxTime = String(opts.ompMaxTime || opts.printTimeout || "").trim();
  if (maxTime && OMP_MAX_TIME_RE.test(maxTime)) argv.push("--max-time", maxTime);
  if (opts.ompAutoApprove === true) argv.push("--auto-approve");
  argv.push(prompt);
  return argv;
}

function buildAgyDispatchArgv(prompt, opts) {
  const argv = [];
  if (opts.agyMode && VALID_AGY_MODES.has(opts.agyMode)) argv.push("--mode", opts.agyMode);
  if (opts.printTimeout && PRINT_TIMEOUT_RE.test(opts.printTimeout)) argv.push("--print-timeout", opts.printTimeout);
  if (opts.cliModel && SAFE_CONV_MODEL_RE.test(opts.cliModel)) argv.push("--model", opts.cliModel);
  if (opts.cliJsonOutput) argv.push("--output-format", "json");
  argv.push("--prompt", prompt);
  return argv;
}

export function buildDispatchArgv(config, messages, opts = {}) {
  const prompt = buildDispatchPrompt(config, messages, opts);
  return opts.harness === "omp" ? buildOmpDispatchArgv(prompt, opts) : buildAgyDispatchArgv(prompt, opts);
}

export function printWatcherHelp() {
  process.stdout.write(
    [
      "Usage: node scripts/mail-watcher.mjs [options]",
      "",
      "Options:",
      "  --cwd <dir>                    Workspace directory for config/worktree lookup",
      "  --config <file>                Explicit agent-mail.json config path",
      "  --mode <notify|herdr|hc|dispatch|conversation|cli-server|auto> Watcher mode (default: notify)",
      "  --harness <agy|omp>            Dispatch CLI harness (default: agy)",
      "  --herdr-bin <bin>              Herdr CLI binary (default: herdr)",
      "  --herdr-session <name>         Explicit Herdr named session (passed as --session <name>)",
      "  --herdr-pane <paneId>          Explicit Herdr pane ID (e.g. w1:p1)",
      "  --herdr-stage                  In herdr mode, stage prompt without submitting (default)",
      "  --herdr-submit                 In herdr mode, submit via herdr agent prompt",
      "  --herdr-fyi-submit             With --herdr-submit, also deliver normal non-ACK peer replies as DO-NOT-REPLY FYI",
      "  --herdr-fallback-notify        In herdr mode, fall back to notify if no idle pane",
      "  --herdr-autostart              On stopped cli-herdr sessions, wake session on authorized actionable [GO] mail",
      "  --herdr-autostart-cmd <bin>    Optional trusted external launcher invoked shell:false with [session, --stagger, 0]",
      "  --herdr-autostart-cooldown-ms <ms> Per-workspace autostart cooldown in ms (default: 120000)",
      "  --herdr-autostart-timeout-ms <ms>  Autostart readiness timeout up to 180000 ms (default: 45000)",
      "  --herdr-autostart-manual       Explicitly allow autostarting workspaces marked bootTier=manual",
      "  --hc-bin <bin>                 herdr-core CLI binary (default: herdr-core, fallback hc)",
      "  --hc-terminal <name>           Explicit herdr-core terminal name (^[a-z0-9][a-z0-9_-]{0,31}$)",
      "  --conversation-stage           In conversation mode, preview without creating (default)",
      "  --conversation-create          In conversation mode, create via ConversationService",
      "  --conversation-annotate        Star + tag needs-attention on anchor for [BLOCKED]/high-ACK",
      "  --conversation-fallback-notify Fall back to notify if LS or CLI server is unavailable",
      "  --conversation-model <model>   Model alias/ID for CreateConversation (default: flash)",
      "  --conversation-project-id <id> Override target Antigravity projectId",
      "  --conversation-anchor-id <id>  Override target Antigravity anchor conversationId",
      "  --allow-default-project        Allow CreateConversation on default-cli-project",
      "  --cli-model <model>            Explicit --model ID for agy -p (cli-server/dispatch)",
      "  --cli-fallback-dispatch        In cli-server mode, fall back to agy -p when server inactive",
      "  --webhook-env <ENV_VAR>        Env var holding optional HTTP(S) webhook URL",
      "  --agy-bin <bin>                Executable for --harness agy dispatch (default: agy)",
      "  --agy-mode <mode>              Pass --mode <accept-edits|auto|plan> to agy",
      "  --print-timeout <duration>     Pass --print-timeout <duration> (e.g. 45m) to agy",
      "  --omp-bin <bin>                Executable for --harness omp dispatch (default: omp)",
      "  --omp-only-mcp <csv|none>      Pass --only-mcp <names> to omp (default: agent-mail)",
      "  --omp-max-time <duration>      Pass --max-time <duration> (e.g. 45m, 600) to omp",
      "  --omp-auto-approve             Pass --auto-approve to omp (opt-in)",
      "  --worktree                     Run dispatch inside an isolated detached git worktree",
      "  --allow-from <a,b>             Only trigger herdr-submit/dispatch from listed senders",
      "  --require-tag <tag>            Require subject/first-line tag (e.g. [GO])",
      "  --autonomous-from <a,b>        Trusted senders whose tagged [GO] orders emit AUTONOMOUS GO prompts",
      "  --autonomous-tag <tag>         Tag required for AUTONOMOUS GO prompts (default: [GO])",
      "  --dispatch-all                 Include normal-importance unread messages",
      "  --cooldown-ms <ms>             Minimum ms between runs (default: 300000)",
      "  --max-per-hour <n>             Maximum runs per hour (default: 6)",
      "  --dispatch-timeout-ms <ms>     Subprocess timeout up to 2700000 / 45m (default: 180000)",
      "  --limit <n>                    Max messages to inspect per poll (default: 20)",
      "  --decision-triage              Opt-in gemini-decision-2 triage after allowFrom/requireTag",
      "  --no-decision-triage           Disable decision triage even when enabled via env/config",
      "  --dry-run                      Preview action without mutating state",
      "  -h, --help                     Show this help",
      "",
    ].join("\n"),
  );
}
