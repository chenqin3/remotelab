import { randomBytes } from 'crypto';
import { createReadStream } from 'fs';
import { readdir } from 'fs/promises';
import { homedir } from 'os';
import { basename, join } from 'path';
import { createInterface } from 'readline';
import { appendEvents, getHistorySnapshot } from './history.mjs';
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

const DEFAULT_CODEX_SESSIONS_ROOT = join(homedir(), '.codex', 'sessions');
const IMPORT_SOURCE_ID = 'chat';
const IMPORT_SOURCE_NAME = 'Imported Codex';
const MAX_SESSION_NAME_LENGTH = 96;
const MAX_DESCRIPTION_LENGTH = 280;
const SYNTHETIC_TOOL_RESULT_TEXT = 'Completed without a recorded structured result in the Codex session log.';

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

function compareByRecencyDesc(left, right) {
  const leftTime = Date.parse(left?.updatedAt || left?.createdAt || '') || 0;
  const rightTime = Date.parse(right?.updatedAt || right?.createdAt || '') || 0;
  return rightTime - leftTime;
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

function buildUsageEventFromTokenCount(payload, timestampMs) {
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

function parseEventMsgRecord(payload, timestampMs) {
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
      const usage = buildUsageEventFromTokenCount(payload, timestampMs);
      return usage ? [usage] : [];
    }
    default:
      return [];
  }
}

function parseResponseItemRecord(payload, timestampMs, pendingToolCalls) {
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

function buildImportedSessionName(record) {
  const preferredText = clipText(record.latestUserMessage || record.firstUserMessage || '', MAX_SESSION_NAME_LENGTH);
  if (preferredText) return preferredText;

  const folderBase = normalizeInlineText(basename(record.folder || ''));
  if (folderBase) return `Imported ${folderBase}`;

  const threadBase = normalizeInlineText(record.threadId || '').slice(0, 8);
  return threadBase ? `Imported ${threadBase}` : 'Imported Codex thread';
}

function buildImportedDescription(record) {
  const parts = ['Imported existing Codex thread for resume in RemoteLab.'];
  const latestUserMessage = clipText(record.latestUserMessage || record.firstUserMessage || '', 180);
  if (latestUserMessage) {
    parts.push(`Latest user message: ${latestUserMessage}`);
  }
  const folder = normalizeInlineText(record.folder);
  if (folder) {
    parts.push(`Folder: ${folder}`);
  }
  return clipText(parts.join(' '), MAX_DESCRIPTION_LENGTH);
}

async function walkCodexSessionFiles(rootDir) {
  const stats = await statOrNull(rootDir);
  if (!stats?.isDirectory()) return [];

  const entries = await readdir(rootDir, { withFileTypes: true });
  const orderedEntries = [...entries].sort((left, right) => right.name.localeCompare(left.name));
  const files = [];

  for (const entry of orderedEntries) {
    const fullPath = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await walkCodexSessionFiles(fullPath));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      files.push(fullPath);
    }
  }

  return files;
}

export async function parseCodexSessionFile(filePath) {
  const stats = await statOrNull(filePath);
  if (!stats?.isFile()) return null;

  let threadId = '';
  let folder = '';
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
        if (metaFolder) folder = metaFolder;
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
    threadId,
    folder,
    filePath,
    createdAt: normalizedCreatedAt,
    updatedAt: normalizedUpdatedAt,
    firstUserMessage,
    latestUserMessage,
  };
}

export async function scanCodexSessions(rootDir = DEFAULT_CODEX_SESSIONS_ROOT) {
  const files = await walkCodexSessionFiles(rootDir);
  const records = [];

  for (const filePath of files) {
    const parsed = await parseCodexSessionFile(filePath);
    if (parsed) {
      records.push(parsed);
    }
  }

  records.sort(compareByRecencyDesc);
  return records;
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
        events.push(...parseEventMsgRecord(parsed.payload, timestampMs));
        continue;
      }

      if (parsed?.type === 'response_item') {
        events.push(...parseResponseItemRecord(parsed.payload, timestampMs, pendingToolCalls));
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

async function resolveCodexSessionRecord({
  rootDir = DEFAULT_CODEX_SESSIONS_ROOT,
  threadId = '',
  filePath = '',
} = {}) {
  const normalizedThreadId = normalizeInlineText(threadId);
  const normalizedPath = normalizeInlineText(filePath);

  if (normalizedPath) {
    const directRecord = await parseCodexSessionFile(normalizedPath);
    if (directRecord && (!normalizedThreadId || directRecord.threadId === normalizedThreadId)) {
      return directRecord;
    }
  }

  if (!normalizedThreadId) return null;
  const discoveredPath = await findCodexSessionLog(normalizedThreadId);
  if (!discoveredPath) return null;
  return parseCodexSessionFile(discoveredPath);
}

function buildSyncMetadataPatch(record, importedCount) {
  const patch = {
    importedCodexPath: record.filePath,
    importedCodexSourceUpdatedAt: record.updatedAt || '',
    importedCodexHistoryCount: importedCount,
  };
  if (record.updatedAt) {
    patch.importedCodexLastSyncedAt = new Date().toISOString();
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

async function syncCodexHistoryCandidate(candidate) {
  const sessionMeta = await findSessionMeta(candidate.sessionId);
  if (!sessionMeta) {
    return {
      status: 'skipped',
      reason: 'session-missing',
      sessionId: candidate.sessionId,
      threadId: candidate.threadId,
      folder: candidate.folder,
    };
  }

  const events = await parseCodexSessionHistory(candidate.filePath);
  if (events.length === 0) {
    return {
      status: 'skipped',
      reason: 'no-history-events',
      sessionId: candidate.sessionId,
      threadId: candidate.threadId,
      folder: candidate.folder,
    };
  }

  const snapshot = await getHistorySnapshot(candidate.sessionId);
  const currentSize = normalizeNonNegativeInteger(snapshot?.size) ?? 0;
  const knownImportedCount = normalizeNonNegativeInteger(sessionMeta.importedCodexHistoryCount);

  if (knownImportedCount === null && currentSize > 0) {
    await saveSyncMetadata(candidate.sessionId, candidate, events.length);
    return {
      status: 'baselined',
      sessionId: candidate.sessionId,
      threadId: candidate.threadId,
      folder: candidate.folder,
      createdAt: candidate.createdAt,
      updatedAt: candidate.updatedAt,
      eventCount: events.length,
    };
  }

  const importedCount = knownImportedCount ?? 0;
  if (currentSize > importedCount) {
    return {
      status: 'skipped',
      reason: 'history-diverged',
      sessionId: candidate.sessionId,
      threadId: candidate.threadId,
      folder: candidate.folder,
    };
  }

  if (events.length < importedCount) {
    return {
      status: 'skipped',
      reason: 'source-rewound',
      sessionId: candidate.sessionId,
      threadId: candidate.threadId,
      folder: candidate.folder,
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
    createdAt: candidate.createdAt,
    updatedAt: candidate.updatedAt,
    eventCount: events.length,
    appendedEventCount: newEvents.length,
  };
}

async function syncCodexHistoryCandidates(historyCandidates) {
  const historyImported = [];
  const historyBaselined = [];
  const historySkipped = [];

  for (const candidate of historyCandidates) {
    const result = await syncCodexHistoryCandidate(candidate);
    if (result.status === 'imported') {
      historyImported.push(result);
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

  return {
    historyImported,
    historyBaselined,
    historySkipped,
  };
}

export async function importCodexSessions({ rootDir = DEFAULT_CODEX_SESSIONS_ROOT } = {}) {
  const discovered = await scanCodexSessions(rootDir);
  const imported = [];
  const skipped = [];
  const historyCandidates = [];
  await withSessionsMetaMutation(async (metas, saveSessionsMeta) => {
    const existingByThreadId = new Map();
    for (const session of metas) {
      const threadId = normalizeInlineText(session?.codexThreadId);
      if (threadId) {
        existingByThreadId.set(threadId, session);
      }
    }

    let changed = false;
    for (const record of discovered) {
      const existingSession = existingByThreadId.get(record.threadId);
      if (existingSession?.id) {
        skipped.push({ threadId: record.threadId, reason: 'already-imported', folder: record.folder });
        historyCandidates.push({
          sessionId: existingSession.id,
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
        skipped.push({ threadId: record.threadId, reason: 'missing-folder', folder: record.folder });
        continue;
      }

      const createdAt = record.createdAt || record.updatedAt || new Date().toISOString();
      const updatedAt = record.updatedAt || createdAt;
      const session = {
        id: generateSessionId(),
        folder: record.folder,
        tool: 'codex',
        appId: IMPORT_SOURCE_ID,
        name: buildImportedSessionName(record),
        autoRenamePending: false,
        created: createdAt,
        updatedAt,
        sourceId: IMPORT_SOURCE_ID,
        sourceName: IMPORT_SOURCE_NAME,
        description: buildImportedDescription(record),
        codexThreadId: record.threadId,
        importedFromCodex: true,
        importedCodexPath: record.filePath,
        importedCodexHistoryCount: 0,
        importedCodexSourceUpdatedAt: record.updatedAt,
      };

      metas.push(session);
      changed = true;
      existingByThreadId.set(record.threadId, session);
      imported.push({
        sessionId: session.id,
        threadId: record.threadId,
        folder: record.folder,
        name: session.name,
        createdAt,
        updatedAt,
      });
      historyCandidates.push({
        sessionId: session.id,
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

  const historySync = await syncCodexHistoryCandidates(historyCandidates);

  imported.sort(compareByRecencyDesc);

  return {
    scanned: discovered.length,
    imported,
    skipped,
    ...historySync,
  };
}

export async function importCodexSessionById(sessionId, { rootDir = DEFAULT_CODEX_SESSIONS_ROOT } = {}) {
  const sessionMeta = await findSessionMeta(sessionId);
  if (!sessionMeta) {
    return {
      ok: false,
      code: 'SESSION_NOT_FOUND',
      error: 'Session not found',
    };
  }

  const threadId = normalizeInlineText(sessionMeta.codexThreadId);
  if (!threadId) {
    return {
      ok: false,
      code: 'NO_CODEX_THREAD',
      error: 'Session is not linked to a Codex thread',
    };
  }

  const record = await resolveCodexSessionRecord({
    rootDir,
    threadId,
    filePath: sessionMeta.importedCodexPath || '',
  });
  if (!record) {
    return {
      ok: false,
      code: 'CODEX_LOG_NOT_FOUND',
      error: 'Codex session log not found',
    };
  }

  const historySync = await syncCodexHistoryCandidates([{
    sessionId,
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
