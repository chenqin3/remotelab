import { randomBytes } from 'crypto';
import { createReadStream } from 'fs';
import { readdir } from 'fs/promises';
import { basename, join } from 'path';
import { createInterface } from 'readline';
import {
  appendEvents,
  clearHistory,
  getHistorySnapshot,
  replaceHistory,
} from './history.mjs';
import { findCodexSessionLog } from './codex-session-metrics.mjs';
import {
  messageEvent,
  reasoningEvent,
  statusEvent,
  toolResultEvent,
  toolUseEvent,
  usageEvent,
} from './normalizer.mjs';
import { statOrNull } from './fs-utils.mjs';
import {
  findSessionMeta,
  mutateSessionMeta,
  withSessionsMetaMutation,
} from './session-meta-store.mjs';
import {
  detectWorkspacePlatform,
  listClaudeProjectRoots,
  listCodexSessionRoots,
  resolveWorkspacePath,
} from './external-session-roots.mjs';

const IMPORT_SOURCE_ID = 'chat';
const MAX_SESSION_NAME_LENGTH = 96;
const MAX_DESCRIPTION_LENGTH = 280;
const SYNTHETIC_TOOL_RESULT_TEXT = 'Completed without a recorded structured result in the source session log.';
const REMOTELAB_INTERNAL_PROMPT_PREFIXES = [
  'You are naming a developer session. Be concise and literal.',
  'You are updating RemoteLab workflow state for a developer session.',
  'You are updating backend-owned task memory for a RemoteLab session.',
  'You are RemoteLab\'s hidden end-of-turn completion reviewer.',
];
const IMPORT_PROVIDERS = {
  claude: {
    tool: 'claude',
    sourceName: 'Imported Claude Code',
    sourceLabel: 'Claude Code session',
    resumeField: 'claudeSessionId',
    importedFlag: 'importedFromClaude',
    legacyPathField: 'importedClaudePath',
    legacyUpdatedAtField: 'importedClaudeSourceUpdatedAt',
    legacyHistoryCountField: 'importedClaudeHistoryCount',
    legacyLastSyncedAtField: 'importedClaudeLastSyncedAt',
  },
  codex: {
    tool: 'codex',
    sourceName: 'Imported Codex',
    sourceLabel: 'Codex thread',
    resumeField: 'codexThreadId',
    importedFlag: 'importedFromCodex',
    legacyPathField: 'importedCodexPath',
    legacyUpdatedAtField: 'importedCodexSourceUpdatedAt',
    legacyHistoryCountField: 'importedCodexHistoryCount',
    legacyLastSyncedAtField: 'importedCodexLastSyncedAt',
  },
};

function normalizeNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function normalizeInlineText(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim();
}

function normalizeMultilineText(value) {
  return typeof value === 'string' ? value : '';
}

function normalizeIsoTimestamp(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : '';
}

function normalizeTimestampMs(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function clipText(value, maxChars) {
  const normalized = normalizeInlineText(value);
  if (!normalized || normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function isRemoteLabInternalPrompt(value) {
  const normalized = normalizeMultilineText(value).trim();
  if (!normalized) return false;
  return REMOTELAB_INTERNAL_PROMPT_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function compareByRecencyDesc(left, right) {
  const leftTime = Date.parse(left?.updatedAt || left?.createdAt || '') || 0;
  const rightTime = Date.parse(right?.updatedAt || right?.createdAt || '') || 0;
  return rightTime - leftTime;
}

function uniqueTextArray(values = []) {
  const seen = new Set();
  const normalized = [];
  for (const value of values) {
    const next = normalizeInlineText(value);
    if (!next || seen.has(next)) continue;
    seen.add(next);
    normalized.push(next);
  }
  return normalized;
}

function generateSessionId() {
  return randomBytes(16).toString('hex');
}

function withTimestamp(event, timestampMs) {
  if (!event || !Number.isFinite(timestampMs)) return event;
  return { ...event, timestamp: timestampMs };
}

function serializeStructuredValue(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function normalizeHistoryTimestamps(events) {
  let lastTimestampMs = 0;
  return (events || []).map((event) => {
    const currentTimestamp = Number.isFinite(event?.timestamp)
      ? event.timestamp
      : (lastTimestampMs || Date.now());
    const nextTimestamp = currentTimestamp < lastTimestampMs ? lastTimestampMs : currentTimestamp;
    lastTimestampMs = nextTimestamp;
    if (event?.timestamp === nextTimestamp) return event;
    return { ...event, timestamp: nextTimestamp };
  });
}

function extractExecExitCode(output) {
  const text = normalizeMultilineText(output);
  if (!text) return undefined;
  const match = text.match(/Process exited with code (-?\d+)/i);
  if (!match) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isInteger(parsed) ? parsed : undefined;
}

function buildToolPair({
  toolName,
  toolInput,
  output,
  startTimestampMs,
  endTimestampMs,
  exitCode,
  fallbackOutput = '',
} = {}) {
  const normalizedToolName = normalizeInlineText(toolName) || 'tool';
  const normalizedToolInput = serializeStructuredValue(toolInput);
  const normalizedOutput = serializeStructuredValue(output) || fallbackOutput;
  const resolvedExitCode = Number.isInteger(exitCode)
    ? exitCode
    : (normalizedToolName === 'exec_command' ? extractExecExitCode(normalizedOutput) : undefined);

  return [
    withTimestamp(toolUseEvent(normalizedToolName, normalizedToolInput), startTimestampMs),
    withTimestamp(toolResultEvent(normalizedToolName, normalizedOutput, resolvedExitCode), endTimestampMs),
  ];
}

function buildUsageEvent(payload = {}, timestampMs, contextSource = 'provider_last_token_count') {
  const inputTokens = Number.isInteger(payload?.input_tokens) ? payload.input_tokens : null;
  const outputTokens = Number.isInteger(payload?.output_tokens) ? payload.output_tokens : null;
  const contextTokens = Number.isInteger(payload?.last_input_tokens) ? payload.last_input_tokens : null;
  const event = usageEvent({
    ...(Number.isInteger(contextTokens) ? { contextTokens } : {}),
    ...(Number.isInteger(inputTokens) ? { inputTokens } : {}),
    ...(Number.isInteger(outputTokens) ? { outputTokens } : {}),
    contextSource,
  });
  if (
    !Number.isInteger(contextTokens)
    && !Number.isInteger(inputTokens)
    && !Number.isInteger(outputTokens)
  ) {
    return null;
  }
  return withTimestamp(event, timestampMs);
}

function buildUsageEventFromCodexTokenCount(payload, timestampMs) {
  const info = payload?.info || {};
  const lastUsage = info.last_token_usage || {};
  const totalUsage = info.total_token_usage || {};
  return withTimestamp(usageEvent({
    ...(Number.isInteger(lastUsage.input_tokens) ? { contextTokens: lastUsage.input_tokens } : {}),
    ...(Number.isInteger(totalUsage.input_tokens) ? { inputTokens: totalUsage.input_tokens } : {}),
    ...(Number.isInteger(totalUsage.output_tokens) ? { outputTokens: totalUsage.output_tokens } : {}),
    ...(Number.isInteger(info.model_context_window) ? { contextWindowTokens: info.model_context_window } : {}),
    contextSource: 'provider_last_token_count',
  }), timestampMs);
}

function buildMessageHistoryEvent(role, content, timestampMs, extra = {}) {
  const text = normalizeMultilineText(content);
  if (!text) return null;
  return withTimestamp(messageEvent(role, text, undefined, extra), timestampMs);
}

function formatWebSearchAction(action = {}) {
  const actionType = normalizeInlineText(action?.type);
  switch (actionType) {
    case 'search': {
      const directQuery = normalizeMultilineText(action?.query);
      if (directQuery) return directQuery;
      if (Array.isArray(action?.queries)) {
        const queries = action.queries
          .map((query) => normalizeMultilineText(query))
          .filter(Boolean);
        if (queries.length > 0) return queries.join('\n');
      }
      break;
    }
    case 'open_page':
      return normalizeMultilineText(action?.url) || serializeStructuredValue(action);
    case 'find_in_page': {
      const parts = [];
      const url = normalizeMultilineText(action?.url);
      const pattern = normalizeMultilineText(action?.pattern);
      if (url) parts.push(`url: ${url}`);
      if (pattern) parts.push(`pattern: ${pattern}`);
      if (parts.length > 0) return parts.join('\n');
      break;
    }
    default:
      break;
  }
  return serializeStructuredValue(action);
}

function parseCodexEventMsgRecord(payload, timestampMs) {
  const payloadType = normalizeInlineText(payload?.type);
  switch (payloadType) {
    case 'task_started':
      return [withTimestamp(statusEvent('thinking'), timestampMs)];
    case 'task_complete':
      return [withTimestamp(statusEvent('completed'), timestampMs)];
    case 'context_compacted':
      return [withTimestamp(statusEvent('Context compacted — next message will resume from summary'), timestampMs)];
    case 'turn_aborted': {
      const reason = normalizeInlineText(payload?.reason).toLowerCase();
      const statusText = reason && reason !== 'interrupted'
        ? `cancelled: ${reason}`
        : 'cancelled';
      return [withTimestamp(statusEvent(statusText), timestampMs)];
    }
    case 'user_message': {
      const event = buildMessageHistoryEvent('user', payload?.message, timestampMs);
      return event ? [event] : [];
    }
    case 'agent_message': {
      const event = buildMessageHistoryEvent('assistant', payload?.message, timestampMs);
      return event ? [event] : [];
    }
    case 'agent_reasoning': {
      const text = normalizeMultilineText(payload?.text);
      if (!text) return [];
      return [withTimestamp(reasoningEvent(text), timestampMs)];
    }
    case 'token_count': {
      const usage = buildUsageEventFromCodexTokenCount(payload, timestampMs);
      return usage ? [usage] : [];
    }
    default:
      return [];
  }
}

function parseCodexResponseItemRecord(payload, timestampMs, pendingToolCalls) {
  const payloadType = normalizeInlineText(payload?.type);
  switch (payloadType) {
    case 'function_call': {
      const callId = normalizeInlineText(payload?.call_id) || `call_${pendingToolCalls.size + 1}`;
      pendingToolCalls.set(callId, {
        toolName: normalizeInlineText(payload?.name) || 'tool',
        toolInput: serializeStructuredValue(payload?.arguments),
        startTimestampMs: timestampMs,
      });
      return [];
    }

    case 'function_call_output': {
      const callId = normalizeInlineText(payload?.call_id);
      const pending = callId ? pendingToolCalls.get(callId) : null;
      if (callId) {
        pendingToolCalls.delete(callId);
      }
      return buildToolPair({
        toolName: pending?.toolName || callId || 'tool',
        toolInput: pending?.toolInput || '',
        output: payload?.output,
        startTimestampMs: pending?.startTimestampMs ?? timestampMs,
        endTimestampMs: timestampMs,
        fallbackOutput: 'completed',
      });
    }

    case 'web_search_call': {
      const actionType = normalizeInlineText(payload?.action?.type);
      return buildToolPair({
        toolName: actionType ? `web_search/${actionType}` : 'web_search',
        toolInput: formatWebSearchAction(payload?.action),
        output: normalizeInlineText(payload?.status) || 'completed',
        startTimestampMs: timestampMs,
        endTimestampMs: timestampMs,
        exitCode: 0,
      });
    }

    default:
      return [];
  }
}

function extractClaudeTextContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return '';
      if (typeof entry.text === 'string') return entry.text;
      if (typeof entry.thinking === 'string') return entry.thinking;
      return '';
    })
    .filter(Boolean)
    .join('\n\n');
}

function parseClaudeAssistantRecord(record, timestampMs) {
  const contents = Array.isArray(record?.message?.content) ? record.message.content : [];
  const events = [];

  for (const entry of contents) {
    const entryType = normalizeInlineText(entry?.type);
    if (entryType === 'thinking') {
      const text = normalizeMultilineText(entry?.thinking);
      if (text) {
        events.push(withTimestamp(reasoningEvent(text), timestampMs));
      }
      continue;
    }
    if (entryType === 'text') {
      const event = buildMessageHistoryEvent('assistant', entry?.text, timestampMs);
      if (event) events.push(event);
      continue;
    }
    if (entryType === 'tool_use') {
      events.push(...buildToolPair({
        toolName: normalizeInlineText(entry?.name) || 'tool',
        toolInput: entry?.input || '',
        output: '',
        startTimestampMs: timestampMs,
        endTimestampMs: timestampMs,
        fallbackOutput: SYNTHETIC_TOOL_RESULT_TEXT,
      }));
    }
  }

  const usage = buildUsageEvent(record?.message?.usage, timestampMs, 'provider_usage');
  if (usage) events.push(usage);
  return events;
}

function getProviderConfig(provider) {
  return IMPORT_PROVIDERS[provider] || null;
}

function normalizeProvider(provider) {
  const normalized = normalizeInlineText(provider).toLowerCase();
  return getProviderConfig(normalized) ? normalized : '';
}

function selectImportedPromptText(record) {
  for (const candidate of [record?.latestUserMessage, record?.firstUserMessage]) {
    const normalized = normalizeInlineText(candidate);
    if (!normalized || isRemoteLabInternalPrompt(candidate)) continue;
    return normalized;
  }
  return '';
}

function isInternalManagementRecord(record) {
  if (!record || typeof record !== 'object') return false;
  return isRemoteLabInternalPrompt(record?.firstUserMessage) || isRemoteLabInternalPrompt(record?.latestUserMessage);
}

function buildImportedSessionName(record) {
  const preferredText = clipText(selectImportedPromptText(record), MAX_SESSION_NAME_LENGTH);
  if (preferredText) return preferredText;

  const folderBase = normalizeInlineText(basename(record.folder || ''));
  if (folderBase) return `Imported ${folderBase}`;

  const threadBase = normalizeInlineText(record.threadId || '').slice(0, 8);
  return threadBase ? `Imported ${threadBase}` : 'Imported thread';
}

function buildImportedDescription(record) {
  const providerConfig = getProviderConfig(record.provider);
  const providerLabel = providerConfig?.sourceLabel || 'external session';
  const parts = [`Imported existing ${providerLabel} for resume in RemoteLab.`];
  const latestUserMessage = clipText(selectImportedPromptText(record), 180);
  if (latestUserMessage) {
    parts.push(`Latest user message: ${latestUserMessage}`);
  }
  const folder = normalizeInlineText(record.folder);
  if (folder) {
    parts.push(`Folder: ${folder}`);
  }
  return clipText(parts.join(' '), MAX_DESCRIPTION_LENGTH);
}

function normalizeRootList(value) {
  if (Array.isArray(value)) {
    return uniqueTextArray(value);
  }
  const single = normalizeInlineText(value);
  return single ? [single] : [];
}

function hasOwnProperty(object, key) {
  return !!object && Object.prototype.hasOwnProperty.call(object, key);
}

async function walkSessionFiles(rootDir, {
  shouldIncludeFile = null,
  shouldDescend = null,
} = {}) {
  const stats = await statOrNull(rootDir);
  if (!stats?.isDirectory()) return [];

  let entries = [];
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const orderedEntries = [...entries].sort((left, right) => right.name.localeCompare(left.name));
  const files = [];

  for (const entry of orderedEntries) {
    const fullPath = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      if (!shouldDescend || shouldDescend(fullPath, entry)) {
        files.push(...await walkSessionFiles(fullPath, { shouldIncludeFile, shouldDescend }));
      }
      continue;
    }
    if (!entry.isFile()) continue;
    if (!shouldIncludeFile || shouldIncludeFile(fullPath, entry)) {
      files.push(fullPath);
    }
  }

  return files;
}

function reduceNewestByKey(records = [], buildKey) {
  const byKey = new Map();
  for (const record of records) {
    const key = buildKey(record);
    if (!key) continue;
    const existing = byKey.get(key);
    if (!existing || compareByRecencyDesc(record, existing) < 0) {
      byKey.set(key, record);
    }
  }
  return [...byKey.values()].sort(compareByRecencyDesc);
}

export async function parseCodexSessionFile(filePath) {
  const stats = await statOrNull(filePath);
  if (!stats?.isFile()) return null;

  let threadId = '';
  let folder = '';
  let originalFolder = '';
  let createdAt = '';
  let firstTimestamp = '';
  let lastTimestamp = '';
  let firstUserMessage = '';
  let latestUserMessage = '';

  const lines = createInterface({
    input: createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  try {
    for await (const line of lines) {
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }

      const topLevelTimestamp = normalizeIsoTimestamp(parsed?.timestamp);
      if (!firstTimestamp && topLevelTimestamp) {
        firstTimestamp = topLevelTimestamp;
      }
      if (topLevelTimestamp) {
        lastTimestamp = topLevelTimestamp;
      }

      if (parsed?.type === 'session_meta' && parsed.payload && typeof parsed.payload === 'object') {
        const metaId = normalizeInlineText(parsed.payload.id);
        const metaFolder = normalizeInlineText(parsed.payload.cwd);
        const metaTimestamp = normalizeIsoTimestamp(parsed.payload.timestamp);
        if (metaId) threadId = metaId;
        if (metaFolder) {
          originalFolder = metaFolder;
          folder = await resolveWorkspacePath(metaFolder);
        }
        if (!createdAt && metaTimestamp) {
          createdAt = metaTimestamp;
        }
        continue;
      }

      if (parsed?.type === 'event_msg' && parsed.payload?.type === 'user_message') {
        const message = normalizeInlineText(parsed.payload.message);
        if (message && !firstUserMessage) {
          firstUserMessage = message;
        }
        if (message) {
          latestUserMessage = message;
        }
      }
    }
  } finally {
    lines.close();
  }

  if (!threadId || !folder) return null;

  const fallbackTimestamp = Number.isFinite(stats.mtimeMs)
    ? new Date(stats.mtimeMs).toISOString()
    : '';
  const normalizedCreatedAt = createdAt || firstTimestamp || fallbackTimestamp;
  const normalizedUpdatedAt = lastTimestamp || normalizedCreatedAt || fallbackTimestamp;

  return {
    provider: 'codex',
    platform: detectWorkspacePlatform(originalFolder || folder),
    threadId,
    folder,
    originalFolder: originalFolder || folder,
    filePath,
    createdAt: normalizedCreatedAt,
    updatedAt: normalizedUpdatedAt,
    firstUserMessage,
    latestUserMessage,
  };
}

export async function scanCodexSessions(options = {}) {
  const resolvedRoots = hasOwnProperty(options, 'roots')
    ? normalizeRootList(options?.roots)
    : await listCodexSessionRoots();
  const records = [];

  for (const rootDir of resolvedRoots) {
    const files = await walkSessionFiles(rootDir, {
      shouldIncludeFile: (_fullPath, entry) => entry.name.endsWith('.jsonl'),
    });
    for (const filePath of files) {
      const parsed = await parseCodexSessionFile(filePath);
      if (parsed && !isInternalManagementRecord(parsed)) records.push(parsed);
    }
  }

  return reduceNewestByKey(records, (record) => `codex:${record.threadId}`);
}

export async function parseCodexSessionHistory(filePath) {
  const stats = await statOrNull(filePath);
  if (!stats?.isFile()) return [];

  const events = [];
  const pendingToolCalls = new Map();
  const lines = createInterface({
    input: createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  try {
    for await (const line of lines) {
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }

      const timestampMs = normalizeTimestampMs(parsed?.timestamp);

      if (parsed?.type === 'event_msg') {
        events.push(...parseCodexEventMsgRecord(parsed.payload, timestampMs));
        continue;
      }

      if (parsed?.type === 'response_item') {
        events.push(...parseCodexResponseItemRecord(parsed.payload, timestampMs, pendingToolCalls));
      }
    }
  } finally {
    lines.close();
  }

  for (const pending of pendingToolCalls.values()) {
    events.push(...buildToolPair({
      toolName: pending.toolName,
      toolInput: pending.toolInput,
      output: '',
      startTimestampMs: pending.startTimestampMs,
      endTimestampMs: pending.startTimestampMs,
      fallbackOutput: SYNTHETIC_TOOL_RESULT_TEXT,
    }));
  }

  return normalizeHistoryTimestamps(events);
}

function isClaudeSessionJsonl(filePath) {
  const normalized = normalizeInlineText(filePath);
  if (!normalized || !normalized.endsWith('.jsonl')) return false;
  if (normalized.endsWith('.meta.jsonl')) return false;
  if (/[\\/]subagents[\\/]/i.test(normalized)) return false;
  if (/[\\/]sessions-index\.json$/i.test(normalized)) return false;
  if (normalized.endsWith('sessions-index.jsonl')) return false;
  return !normalized.endsWith('.meta.json');
}

export async function parseClaudeSessionFile(filePath) {
  const stats = await statOrNull(filePath);
  if (!stats?.isFile() || !isClaudeSessionJsonl(filePath)) return null;

  let sessionId = '';
  let folder = '';
  let originalFolder = '';
  let firstTimestamp = '';
  let lastTimestamp = '';
  let firstUserMessage = '';
  let latestUserMessage = '';

  const lines = createInterface({
    input: createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  try {
    for await (const line of lines) {
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }

      const topLevelTimestamp = normalizeIsoTimestamp(parsed?.timestamp);
      if (!firstTimestamp && topLevelTimestamp) {
        firstTimestamp = topLevelTimestamp;
      }
      if (topLevelTimestamp) {
        lastTimestamp = topLevelTimestamp;
      }

      const parsedSessionId = normalizeInlineText(parsed?.sessionId);
      if (parsedSessionId) {
        sessionId = parsedSessionId;
      }

      const parsedFolder = normalizeInlineText(parsed?.cwd);
      if (parsedFolder) {
        originalFolder = parsedFolder;
        folder = await resolveWorkspacePath(parsedFolder);
      }

      if (parsed?.type === 'user') {
        const message = normalizeInlineText(extractClaudeTextContent(parsed?.message?.content));
        if (message && !firstUserMessage) {
          firstUserMessage = message;
        }
        if (message) {
          latestUserMessage = message;
        }
      }
    }
  } finally {
    lines.close();
  }

  if (!sessionId || !folder) return null;

  const fallbackTimestamp = Number.isFinite(stats.mtimeMs)
    ? new Date(stats.mtimeMs).toISOString()
    : '';
  const normalizedCreatedAt = firstTimestamp || fallbackTimestamp;
  const normalizedUpdatedAt = lastTimestamp || normalizedCreatedAt || fallbackTimestamp;

  return {
    provider: 'claude',
    platform: detectWorkspacePlatform(originalFolder || folder),
    threadId: sessionId,
    folder,
    originalFolder: originalFolder || folder,
    filePath,
    createdAt: normalizedCreatedAt,
    updatedAt: normalizedUpdatedAt,
    firstUserMessage,
    latestUserMessage,
  };
}

export async function scanClaudeSessions(options = {}) {
  const resolvedRoots = hasOwnProperty(options, 'roots')
    ? normalizeRootList(options?.roots)
    : await listClaudeProjectRoots();
  const records = [];

  for (const rootDir of resolvedRoots) {
    const files = await walkSessionFiles(rootDir, {
      shouldIncludeFile: (fullPath, entry) => entry.name.endsWith('.jsonl') && isClaudeSessionJsonl(fullPath),
      shouldDescend: (fullPath, entry) => {
        if (!entry.isDirectory()) return false;
        return !['subagents', 'tool-results'].includes(entry.name);
      },
    });
    for (const filePath of files) {
      const parsed = await parseClaudeSessionFile(filePath);
      if (parsed && !isInternalManagementRecord(parsed)) records.push(parsed);
    }
  }

  return reduceNewestByKey(records, (record) => `claude:${record.threadId}`);
}

export async function parseClaudeSessionHistory(filePath) {
  const stats = await statOrNull(filePath);
  if (!stats?.isFile()) return [];

  const events = [];
  const lines = createInterface({
    input: createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  try {
    for await (const line of lines) {
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }

      const timestampMs = normalizeTimestampMs(parsed?.timestamp);
      if (parsed?.type === 'user') {
        const event = buildMessageHistoryEvent('user', extractClaudeTextContent(parsed?.message?.content), timestampMs);
        if (event) events.push(event);
        continue;
      }
      if (parsed?.type === 'assistant') {
        events.push(...parseClaudeAssistantRecord(parsed, timestampMs));
      }
    }
  } finally {
    lines.close();
  }

  return normalizeHistoryTimestamps(events);
}

function buildSyncMetadataPatch(record, importedCount) {
  const providerConfig = getProviderConfig(record.provider);
  const patch = {
    importSourceType: record.provider,
    importedExternalPath: record.filePath,
    importedExternalSourceUpdatedAt: record.updatedAt || '',
    importedExternalHistoryCount: importedCount,
    importedExternalPlatform: record.platform || '',
    importedExternalWorkspaceFolder: record.folder || '',
    importedExternalOriginalFolder: record.originalFolder || record.folder || '',
  };
  if (record.updatedAt) {
    patch.importedExternalLastSyncedAt = new Date().toISOString();
  }
  if (providerConfig) {
    patch[providerConfig.importedFlag] = true;
    patch[providerConfig.legacyPathField] = record.filePath;
    patch[providerConfig.legacyUpdatedAtField] = record.updatedAt || '';
    patch[providerConfig.legacyHistoryCountField] = importedCount;
    if (record.updatedAt) {
      patch[providerConfig.legacyLastSyncedAtField] = patch.importedExternalLastSyncedAt;
    }
  }
  return patch;
}

async function saveSyncMetadata(sessionId, record, importedCount, { touchedUpdatedAt = false } = {}) {
  const normalizedImportedCount = normalizeNonNegativeInteger(importedCount) ?? 0;
  const normalizedUpdatedAt = normalizeIsoTimestamp(record?.updatedAt);
  await mutateSessionMeta(sessionId, (session) => {
    let changed = false;
    const patch = buildSyncMetadataPatch(record, normalizedImportedCount);
    for (const [key, value] of Object.entries(patch)) {
      if (session[key] !== value) {
        session[key] = value;
        changed = true;
      }
    }
    if (touchedUpdatedAt && normalizedUpdatedAt && session.updatedAt !== normalizedUpdatedAt) {
      session.updatedAt = normalizedUpdatedAt;
      changed = true;
    }
    return changed;
  });
}

function getImportedHistoryCount(sessionMeta, provider) {
  const providerConfig = getProviderConfig(provider);
  const genericCount = normalizeNonNegativeInteger(sessionMeta?.importedExternalHistoryCount);
  if (genericCount !== null) return genericCount;
  if (!providerConfig) return null;
  return normalizeNonNegativeInteger(sessionMeta?.[providerConfig.legacyHistoryCountField]);
}

function getImportedSourcePath(sessionMeta, provider) {
  const providerConfig = getProviderConfig(provider);
  const genericPath = normalizeInlineText(sessionMeta?.importedExternalPath);
  if (genericPath) return genericPath;
  if (!providerConfig) return '';
  return normalizeInlineText(sessionMeta?.[providerConfig.legacyPathField]);
}

function inferProviderFromSession(sessionMeta) {
  const explicit = normalizeProvider(sessionMeta?.importSourceType);
  if (explicit) return explicit;
  if (sessionMeta?.importedFromClaude === true) return 'claude';
  if (sessionMeta?.importedFromCodex === true) return 'codex';
  if (normalizeInlineText(sessionMeta?.claudeSessionId)) return 'claude';
  if (normalizeInlineText(sessionMeta?.codexThreadId)) return 'codex';
  return '';
}

async function parseHistoryForRecord(record) {
  if (record.provider === 'claude') {
    return parseClaudeSessionHistory(record.filePath);
  }
  return parseCodexSessionHistory(record.filePath);
}

function isImportedCodexSessionMeta(sessionMeta) {
  if (!(sessionMeta && typeof sessionMeta === 'object')) return false;
  if (sessionMeta.importedFromCodex === true) return true;
  return normalizeProvider(sessionMeta.importSourceType) === 'codex'
    && normalizeInlineText(sessionMeta.sourceName) === IMPORT_PROVIDERS.codex.sourceName;
}

function isImportedProviderSessionMeta(sessionMeta) {
  if (!(sessionMeta && typeof sessionMeta === 'object')) return false;
  const provider = inferProviderFromSession(sessionMeta);
  const providerConfig = getProviderConfig(provider);
  if (!providerConfig) return false;
  if (sessionMeta[providerConfig.importedFlag] === true) return true;
  return normalizeInlineText(sessionMeta.sourceName) === providerConfig.sourceName;
}

function isLikelyInternalImportedSessionMeta(sessionMeta) {
  if (!isImportedProviderSessionMeta(sessionMeta)) return false;
  if (isRemoteLabInternalPrompt(sessionMeta?.name)) return true;
  return isRemoteLabInternalPrompt(sessionMeta?.description);
}

async function syncExternalHistoryCandidate(candidate) {
  const providerConfig = getProviderConfig(candidate.provider);
  const sessionMeta = await findSessionMeta(candidate.sessionId);
  if (!sessionMeta || !providerConfig) {
    return {
      status: 'skipped',
      reason: 'session-missing',
      sessionId: candidate.sessionId,
      threadId: candidate.threadId,
      folder: candidate.folder,
      provider: candidate.provider,
    };
  }

  const events = await parseHistoryForRecord(candidate);
  if (events.length === 0) {
    return {
      status: 'skipped',
      reason: 'no-history-events',
      sessionId: candidate.sessionId,
      threadId: candidate.threadId,
      folder: candidate.folder,
      provider: candidate.provider,
    };
  }

  const snapshot = await getHistorySnapshot(candidate.sessionId);
  const currentSize = normalizeNonNegativeInteger(snapshot?.size) ?? 0;
  const knownImportedCount = getImportedHistoryCount(sessionMeta, candidate.provider);

  if (knownImportedCount === null && currentSize > 0) {
    await saveSyncMetadata(candidate.sessionId, candidate, events.length);
    return {
      status: 'baselined',
      sessionId: candidate.sessionId,
      threadId: candidate.threadId,
      folder: candidate.folder,
      provider: candidate.provider,
      createdAt: candidate.createdAt,
      updatedAt: candidate.updatedAt,
      eventCount: events.length,
    };
  }

  const importedCount = knownImportedCount ?? 0;
  if (currentSize > importedCount) {
    if (events.length > importedCount) {
      await replaceHistory(candidate.sessionId, events, {
        clearContext: true,
        clearForkContext: true,
      });
      await saveSyncMetadata(candidate.sessionId, candidate, events.length, {
        touchedUpdatedAt: true,
      });
      return {
        status: 'rebuilt',
        sessionId: candidate.sessionId,
        threadId: candidate.threadId,
        folder: candidate.folder,
        provider: candidate.provider,
        createdAt: candidate.createdAt,
        updatedAt: candidate.updatedAt,
        eventCount: events.length,
        replacedEventCount: currentSize,
        previousImportedCount: importedCount,
      };
    }
    return {
      status: 'skipped',
      reason: 'history-diverged',
      sessionId: candidate.sessionId,
      threadId: candidate.threadId,
      folder: candidate.folder,
      provider: candidate.provider,
    };
  }

  if (events.length < importedCount) {
    return {
      status: 'skipped',
      reason: 'source-rewound',
      sessionId: candidate.sessionId,
      threadId: candidate.threadId,
      folder: candidate.folder,
      provider: candidate.provider,
    };
  }

  const newEvents = events.slice(importedCount);
  if (newEvents.length === 0) {
    await saveSyncMetadata(candidate.sessionId, candidate, events.length);
    return {
      status: 'skipped',
      reason: 'history-up-to-date',
      sessionId: candidate.sessionId,
      threadId: candidate.threadId,
      folder: candidate.folder,
      provider: candidate.provider,
    };
  }

  await appendEvents(candidate.sessionId, newEvents);
  await saveSyncMetadata(candidate.sessionId, candidate, events.length, {
    touchedUpdatedAt: true,
  });
  return {
    status: 'imported',
    sessionId: candidate.sessionId,
    threadId: candidate.threadId,
    folder: candidate.folder,
    provider: candidate.provider,
    createdAt: candidate.createdAt,
    updatedAt: candidate.updatedAt,
    eventCount: events.length,
    appendedEventCount: newEvents.length,
  };
}

async function syncExternalHistoryCandidates(historyCandidates) {
  const historyImported = [];
  const historyBaselined = [];
  const historyRebuilt = [];
  const historySkipped = [];

  for (const candidate of historyCandidates) {
    const result = await syncExternalHistoryCandidate(candidate);
    if (result.status === 'imported') {
      historyImported.push(result);
      continue;
    }
    if (result.status === 'rebuilt') {
      historyRebuilt.push(result);
      continue;
    }
    if (result.status === 'baselined') {
      historyBaselined.push(result);
      continue;
    }
    historySkipped.push(result);
  }

  historyImported.sort(compareByRecencyDesc);
  historyBaselined.sort(compareByRecencyDesc);
  historyRebuilt.sort(compareByRecencyDesc);

  return {
    historyImported,
    historyBaselined,
    historyRebuilt,
    historySkipped,
  };
}

export async function scanExternalSessions(options = {}) {
  const [codexRecords, claudeRecords] = await Promise.all([
    scanCodexSessions(
      hasOwnProperty(options, 'codexRoots')
        ? { roots: options?.codexRoots }
        : {},
    ),
    scanClaudeSessions(
      hasOwnProperty(options, 'claudeRoots')
        ? { roots: options?.claudeRoots }
        : {},
    ),
  ]);
  return [...codexRecords, ...claudeRecords].sort(compareByRecencyDesc);
}

export async function importExternalSessions(options = {}) {
  const discovered = await scanExternalSessions(options);
  const imported = [];
  const removed = [];
  const skipped = [];
  const historyCandidates = [];

  await withSessionsMetaMutation(async (metas, saveSessionsMeta) => {
    const retainedMetas = [];
    let changed = false;
    for (const session of metas) {
      let shouldRemove = isLikelyInternalImportedSessionMeta(session);
      let removalReason = shouldRemove ? 'internal-management-thread' : '';
      let provider = inferProviderFromSession(session);
      let threadId = '';
      if (!shouldRemove && isImportedProviderSessionMeta(session)) {
        const resolvedRecord = await resolveImportedRecordForSession(session, options);
        shouldRemove = isInternalManagementRecord(resolvedRecord);
        removalReason = shouldRemove ? 'internal-management-thread' : '';
      }
      if (shouldRemove) {
        provider = provider || 'codex';
        const providerConfig = getProviderConfig(provider);
        threadId = normalizeInlineText(providerConfig ? session?.[providerConfig.resumeField] : '');
        removed.push({
          sessionId: session.id,
          provider,
          threadId,
          folder: normalizeInlineText(session?.folder),
          name: normalizeInlineText(session?.name),
          reason: removalReason,
          updatedAt: normalizeIsoTimestamp(session?.updatedAt || session?.created || ''),
        });
        changed = true;
        continue;
      }
      retainedMetas.push(session);
    }
    metas.splice(0, metas.length, ...retainedMetas);

    const existingByProviderAndThread = new Map();
    for (const session of metas) {
      const provider = inferProviderFromSession(session);
      if (!provider) continue;
      const providerConfig = getProviderConfig(provider);
      const threadId = normalizeInlineText(session?.[providerConfig.resumeField]);
      if (!threadId) continue;
      existingByProviderAndThread.set(`${provider}:${threadId}`, session);
    }

    for (const record of discovered) {
      const providerConfig = getProviderConfig(record.provider);
      const existingSession = existingByProviderAndThread.get(`${record.provider}:${record.threadId}`);
      if (existingSession?.id) {
        skipped.push({
          provider: record.provider,
          threadId: record.threadId,
          reason: 'already-imported',
          folder: record.folder,
        });
        historyCandidates.push({
          sessionId: existingSession.id,
          provider: record.provider,
          threadId: record.threadId,
          folder: record.folder,
          filePath: record.filePath,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
        });
        continue;
      }

      const folderStats = await statOrNull(record.folder);
      if (!folderStats?.isDirectory()) {
        skipped.push({
          provider: record.provider,
          threadId: record.threadId,
          reason: 'missing-folder',
          folder: record.folder,
        });
        continue;
      }

      const createdAt = record.createdAt || record.updatedAt || new Date().toISOString();
      const updatedAt = record.updatedAt || createdAt;
      const session = {
        id: generateSessionId(),
        folder: record.folder,
        tool: providerConfig.tool,
        appId: IMPORT_SOURCE_ID,
        name: buildImportedSessionName(record),
        autoRenamePending: false,
        created: createdAt,
        updatedAt,
        sourceId: IMPORT_SOURCE_ID,
        sourceName: providerConfig.sourceName,
        description: buildImportedDescription(record),
        importSourceType: record.provider,
        importedExternalPath: record.filePath,
        importedExternalHistoryCount: 0,
        importedExternalSourceUpdatedAt: record.updatedAt,
        importedExternalPlatform: record.platform || '',
        importedExternalWorkspaceFolder: record.folder || '',
        importedExternalOriginalFolder: record.originalFolder || record.folder || '',
        [providerConfig.resumeField]: record.threadId,
        [providerConfig.importedFlag]: true,
        [providerConfig.legacyPathField]: record.filePath,
        [providerConfig.legacyHistoryCountField]: 0,
        [providerConfig.legacyUpdatedAtField]: record.updatedAt,
      };

      metas.push(session);
      changed = true;
      existingByProviderAndThread.set(`${record.provider}:${record.threadId}`, session);
      imported.push({
        sessionId: session.id,
        provider: record.provider,
        threadId: record.threadId,
        folder: record.folder,
        name: session.name,
        createdAt,
        updatedAt,
      });
      historyCandidates.push({
        sessionId: session.id,
        provider: record.provider,
        threadId: record.threadId,
        folder: record.folder,
        filePath: record.filePath,
        createdAt,
        updatedAt,
      });
    }

    if (changed) {
      await saveSessionsMeta(metas);
    }
  });

  for (const entry of removed) {
    await clearHistory(entry.sessionId);
  }

  const historySync = await syncExternalHistoryCandidates(historyCandidates);

  imported.sort(compareByRecencyDesc);
  removed.sort(compareByRecencyDesc);

  return {
    scanned: discovered.length,
    imported,
    removed,
    skipped,
    ...historySync,
  };
}

async function findClaudeSessionRecordById(sessionId, options = {}) {
  const records = await scanClaudeSessions({ roots: options?.claudeRoots });
  return records.find((record) => record.threadId === sessionId) || null;
}

async function resolveImportedRecordForSession(sessionMeta, options = {}) {
  const provider = inferProviderFromSession(sessionMeta);
  const providerConfig = getProviderConfig(provider);
  if (!providerConfig) return null;

  const threadId = normalizeInlineText(sessionMeta?.[providerConfig.resumeField]);
  if (!threadId) return null;

  const importedPath = getImportedSourcePath(sessionMeta, provider);
  if (importedPath) {
    const directRecord = provider === 'claude'
      ? await parseClaudeSessionFile(importedPath)
      : await parseCodexSessionFile(importedPath);
    if (directRecord && directRecord.threadId === threadId) {
      return directRecord;
    }
  }

  if (provider === 'claude') {
    return findClaudeSessionRecordById(threadId, options);
  }

  const discoveredPath = await findCodexSessionLog(threadId);
  if (!discoveredPath) return null;
  return parseCodexSessionFile(discoveredPath);
}

export async function importExternalSessionById(sessionId, options = {}) {
  const sessionMeta = await findSessionMeta(sessionId);
  if (!sessionMeta) {
    return {
      ok: false,
      code: 'SESSION_NOT_FOUND',
      error: 'Session not found',
    };
  }

  const provider = inferProviderFromSession(sessionMeta);
  const providerConfig = getProviderConfig(provider);
  if (!providerConfig) {
    return {
      ok: false,
      code: 'NO_LINKED_THREAD',
      error: 'Session is not linked to an external Codex or Claude thread',
    };
  }

  const record = await resolveImportedRecordForSession(sessionMeta, options);
  if (!record) {
    return {
      ok: false,
      code: 'SOURCE_LOG_NOT_FOUND',
      error: 'Linked session log not found',
    };
  }

  const historySync = await syncExternalHistoryCandidates([{
    sessionId,
    provider: record.provider,
    threadId: record.threadId,
    folder: record.folder,
    filePath: record.filePath,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }]);

  return {
    ok: true,
    scanned: 1,
    imported: [],
    skipped: [],
    ...historySync,
  };
}

export async function importCodexSessions(options = {}) {
  const codexRoots = hasOwnProperty(options, 'codexRoots')
    ? options.codexRoots
    : (hasOwnProperty(options, 'rootDir') ? [options.rootDir] : undefined);
  return importExternalSessions({
    ...options,
    ...(typeof codexRoots !== 'undefined' ? { codexRoots } : {}),
    claudeRoots: [],
  });
}

export async function importCodexSessionById(sessionId, options = {}) {
  const codexRoots = hasOwnProperty(options, 'codexRoots')
    ? options.codexRoots
    : (hasOwnProperty(options, 'rootDir') ? [options.rootDir] : undefined);
  return importExternalSessionById(sessionId, {
    ...options,
    ...(typeof codexRoots !== 'undefined' ? { codexRoots } : {}),
    claudeRoots: [],
  });
}
