/**
 * Public entrypoint barrel for `agy-agent-mail` shared helpers.
 * Re-exports 100% of the runtime, config, JSON-RPC client, and formatter APIs.
 */

export {
  collectWorkspaceCandidates,
  DEFAULT_CONVERSATION_MODEL,
  DEFAULT_CONVERSATION_TAGS,
  listConfiguredWorkspaces,
  loadAgentMailConfig,
  matchGlobalWorkspaceEntry,
  resolveGitWorktreeParent,
} from "./mail-config.mjs";
export {
  buildActionableSignature,
  buildInjectStepsResponse,
  buildStopBlockResponse,
  classifyInbox,
  formatPreInvocationMessage,
  formatSessionStartMessage,
  formatStopAckMessage,
  packMessageLines,
  redactSecretsSingleLine,
  sanitizeSingleLine,
  truncateUtf8,
} from "./mail-format.mjs";
export {
  callMcpTool,
  extractInboxMessages,
  fetchInbox,
  parseMcpHttpResponse,
  replyMessage,
  sendMessage,
} from "./mail-rpc.mjs";
export {
  attachStdoutEpipeHandler,
  DEFAULT_HOOK_TIMEOUT_MS,
  DEFAULT_MAX_STDIN_BYTES,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_WATCHER_TIMEOUT_MS,
  installHookWatchdog,
  isSubagentPayload,
  isSubagentTranscript,
  isWslUncPath,
  loadSharedDecisionConfig,
  MAX_DISPLAY_ITEMS,
  MAX_INJECT_BYTES,
  normalizeWorkspacePath,
  PLUGIN_NAME,
  parseHttpUrl,
  readBoundedStdinAsync,
  readEnvVarFromFile,
  readJsonFileSafe,
  readJsonFileStatus,
  readPluginManifest,
  readPluginVersion,
  resolveDataDirs,
  resolveGeminiHome,
  resolveOmpAgentDir,
  resolveSessionStatePath,
  resolveSharedSessionId,
  resolveTranscriptPath,
  sanitizeId,
  stripBom,
  writeFileAtomic,
} from "./mail-runtime.mjs";
