#!/usr/bin/env node
import assert from 'assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { pathToFileURL } from 'url';

const repoRoot = process.cwd();
const tempHome = mkdtempSync(join(tmpdir(), 'remotelab-import-codex-'));
const originalIncludeWindowsHomes = process.env.REMOTELAB_IMPORT_INCLUDE_WINDOWS_HOMES;

function writeCodexSessionFile(filePath, { threadId, cwd, createdAt, events }) {
  mkdirSync(dirname(filePath), { recursive: true });
  const lines = [
    JSON.stringify({
      timestamp: createdAt,
      type: 'session_meta',
      payload: {
        id: threadId,
        timestamp: createdAt,
        cwd,
      },
    }),
    ...events.map((event) => JSON.stringify(event)),
  ];
  writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

try {
  process.env.HOME = tempHome;
  process.env.REMOTELAB_IMPORT_INCLUDE_WINDOWS_HOMES = '0';
  const projectNew = join(tempHome, 'workspace-new');
  const projectOld = join(tempHome, 'workspace-old');
  mkdirSync(projectNew, { recursive: true });
  mkdirSync(projectOld, { recursive: true });

  const sessionsRoot = join(tempHome, '.codex', 'sessions', '2026', '03', '17');
  mkdirSync(sessionsRoot, { recursive: true });

  writeCodexSessionFile(
    join(sessionsRoot, 'rollout-new.jsonl'),
    {
      threadId: 'thread-new',
      cwd: projectNew,
      createdAt: '2026-03-17T02:00:00.000Z',
      events: [
        {
          timestamp: '2026-03-17T02:10:00.000Z',
          type: 'event_msg',
          payload: { type: 'task_started' },
        },
        {
          timestamp: '2026-03-17T02:10:05.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'first request for new thread' },
        },
        {
          timestamp: '2026-03-17T02:40:00.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'latest request for new thread' },
        },
        {
          timestamp: '2026-03-17T02:40:10.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'exec_command',
            arguments: '{"cmd":"pwd"}',
            call_id: 'call-test-1',
          },
        },
        {
          timestamp: '2026-03-17T02:40:20.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            call_id: 'call-test-1',
            output: 'Chunk ID: test\nProcess exited with code 0\nOutput:\n/tmp/workspace\n',
          },
        },
        {
          timestamp: '2026-03-17T02:40:25.000Z',
          type: 'event_msg',
          payload: { type: 'agent_reasoning', text: '**Planning import**' },
        },
        {
          timestamp: '2026-03-17T02:40:30.000Z',
          type: 'event_msg',
          payload: { type: 'agent_message', message: 'imported answer' },
        },
        {
          timestamp: '2026-03-17T02:40:35.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 240,
                output_tokens: 35,
              },
              last_token_usage: {
                input_tokens: 120,
              },
              model_context_window: 258400,
            },
          },
        },
        {
          timestamp: '2026-03-17T02:40:40.000Z',
          type: 'event_msg',
          payload: { type: 'task_complete' },
        },
      ],
    },
  );

  writeCodexSessionFile(
    join(sessionsRoot, 'rollout-old.jsonl'),
    {
      threadId: 'thread-old',
      cwd: projectOld,
      createdAt: '2026-03-16T12:00:00.000Z',
      events: [
        {
          timestamp: '2026-03-16T12:05:00.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'older thread request' },
        },
      ],
    },
  );

  writeCodexSessionFile(
    join(sessionsRoot, 'rollout-missing-folder.jsonl'),
    {
      threadId: 'thread-missing',
      cwd: join(tempHome, 'workspace-missing'),
      createdAt: '2026-03-15T12:00:00.000Z',
      events: [
        {
          timestamp: '2026-03-15T12:05:00.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'this folder is gone' },
        },
      ],
    },
  );

  const internalSessionPath = join(sessionsRoot, 'rollout-internal.jsonl');
  writeCodexSessionFile(
    internalSessionPath,
    {
      threadId: 'thread-internal',
      cwd: projectNew,
      createdAt: '2026-03-15T18:00:00.000Z',
      events: [
        {
          timestamp: '2026-03-15T18:00:05.000Z',
          type: 'event_msg',
          payload: {
            type: 'user_message',
            message: 'You are updating RemoteLab workflow state for a developer session.\nChoose the single best durable state after the latest assistant turn.',
          },
        },
      ],
    },
  );

  const hiddenReviewerSessionPath = join(sessionsRoot, 'rollout-hidden-reviewer.jsonl');
  writeCodexSessionFile(
    hiddenReviewerSessionPath,
    {
      threadId: 'thread-hidden-reviewer',
      cwd: projectNew,
      createdAt: '2026-03-15T19:00:00.000Z',
      events: [
        {
          timestamp: '2026-03-15T19:00:05.000Z',
          type: 'event_msg',
          payload: {
            type: 'user_message',
            message: 'You are RemoteLab\'s hidden end-of-turn completion reviewer.\nJudge only whether the latest assistant reply stopped too early for the current user turn.',
          },
        },
      ],
    },
  );

  const sessionsPath = join(tempHome, '.config', 'remotelab', 'chat-sessions.json');
  mkdirSync(dirname(sessionsPath), { recursive: true });
  writeFileSync(sessionsPath, JSON.stringify([
    {
      id: 'preexisting-internal',
      folder: projectNew,
      tool: 'codex',
      appId: 'chat',
      sourceId: 'chat',
      sourceName: 'Imported Codex',
      name: 'You are updating RemoteLab workflow state for a developer session.',
      description: 'Imported existing Codex thread for resume in RemoteLab.',
      created: '2026-03-15T18:00:00.000Z',
      updatedAt: '2026-03-15T18:00:05.000Z',
      importSourceType: 'codex',
      importedFromCodex: true,
      importedExternalPath: internalSessionPath,
      importedExternalHistoryCount: 1,
      importedExternalSourceUpdatedAt: '2026-03-15T18:00:05.000Z',
      importedCodexPath: internalSessionPath,
      importedCodexHistoryCount: 1,
      importedCodexSourceUpdatedAt: '2026-03-15T18:00:05.000Z',
      codexThreadId: 'thread-internal',
    },
    {
      id: 'preexisting-hidden-reviewer',
      folder: projectNew,
      tool: 'codex',
      appId: 'chat',
      sourceId: 'chat',
      sourceName: 'Imported Codex',
      name: 'You are RemoteLab\'s hidden end-of-turn completion reviewer.',
      description: 'Imported existing Codex thread for resume in RemoteLab.',
      created: '2026-03-15T19:00:00.000Z',
      updatedAt: '2026-03-15T19:00:05.000Z',
      importSourceType: 'codex',
      importedFromCodex: true,
      importedExternalPath: hiddenReviewerSessionPath,
      importedExternalHistoryCount: 1,
      importedExternalSourceUpdatedAt: '2026-03-15T19:00:05.000Z',
      importedCodexPath: hiddenReviewerSessionPath,
      importedCodexHistoryCount: 1,
      importedCodexSourceUpdatedAt: '2026-03-15T19:00:05.000Z',
      codexThreadId: 'thread-hidden-reviewer',
    },
  ], null, 2), 'utf8');

  const { importCodexSessionById, importCodexSessions } = await import(
    pathToFileURL(join(repoRoot, 'chat', 'codex-import.mjs')).href
  );
  const history = await import(
    pathToFileURL(join(repoRoot, 'chat', 'history.mjs')).href
  );
  const { appendEvents, loadHistory, getHistorySnapshot } = history;

  await appendEvents('preexisting-internal', [{
    type: 'message',
    role: 'assistant',
    content: 'polluted internal history',
    timestamp: Date.parse('2026-03-15T18:00:05.000Z'),
  }]);
  await appendEvents('preexisting-hidden-reviewer', [{
    type: 'message',
    role: 'assistant',
    content: 'polluted hidden reviewer history',
    timestamp: Date.parse('2026-03-15T19:00:05.000Z'),
  }]);

  const firstRun = await importCodexSessions();
  assert.equal(firstRun.scanned, 3);
  assert.equal(firstRun.imported.length, 2);
  assert.equal(firstRun.removed.length, 2);
  assert.deepEqual(
    firstRun.removed.map((entry) => entry.sessionId).sort(),
    ['preexisting-hidden-reviewer', 'preexisting-internal'],
  );
  assert.equal(firstRun.skipped.length, 1);
  assert.equal(firstRun.skipped[0]?.reason, 'missing-folder');
  assert.equal(firstRun.historyImported.length, 2);
  assert.equal(firstRun.historySkipped.length, 0);

  const importedSessions = JSON.parse(readFileSync(sessionsPath, 'utf8'));
  assert.equal(importedSessions.length, 2);
  assert.equal(importedSessions.some((session) => session.id === 'preexisting-internal'), false);
  assert.equal(importedSessions.some((session) => session.id === 'preexisting-hidden-reviewer'), false);
  assert.equal(existsSync(join(tempHome, '.config', 'remotelab', 'chat-history', 'preexisting-internal')), false);
  assert.equal(existsSync(join(tempHome, '.config', 'remotelab', 'chat-history', 'preexisting-hidden-reviewer')), false);

  const byThreadId = new Map(importedSessions.map((session) => [session.codexThreadId, session]));
  const newest = byThreadId.get('thread-new');
  const oldest = byThreadId.get('thread-old');

  assert.ok(newest, 'new thread should be imported');
  assert.ok(oldest, 'old thread should be imported');

  assert.equal(newest.folder, projectNew);
  assert.equal(newest.name, 'latest request for new thread');
  assert.equal(newest.created, '2026-03-17T02:00:00.000Z');
  assert.equal(newest.updatedAt, '2026-03-17T02:40:40.000Z');
  assert.equal(newest.autoRenamePending, false);
  assert.equal(newest.importedFromCodex, true);
  assert.equal(newest.sourceName, 'Imported Codex');
  assert.equal(newest.importedCodexHistoryCount, 9);

  assert.equal(oldest.folder, projectOld);
  assert.equal(oldest.name, 'older thread request');
  assert.equal(oldest.created, '2026-03-16T12:00:00.000Z');
  assert.equal(oldest.updatedAt, '2026-03-16T12:05:00.000Z');
  assert.equal(oldest.importedCodexHistoryCount, 1);

  const newestHistory = await loadHistory(newest.id);
  assert.deepEqual(
    newestHistory.map((event) => event.type),
    ['status', 'message', 'message', 'tool_use', 'tool_result', 'reasoning', 'message', 'usage', 'status'],
  );
  assert.equal(newestHistory[0]?.content, 'thinking');
  assert.equal(newestHistory[1]?.role, 'user');
  assert.equal(newestHistory[1]?.content, 'first request for new thread');
  assert.equal(newestHistory[2]?.role, 'user');
  assert.equal(newestHistory[2]?.content, 'latest request for new thread');
  assert.equal(newestHistory[3]?.toolName, 'exec_command');
  assert.equal(newestHistory[3]?.toolInput, '{"cmd":"pwd"}');
  assert.match(newestHistory[4]?.output || '', /Process exited with code 0/);
  assert.equal(newestHistory[4]?.exitCode, 0);
  assert.equal(newestHistory[5]?.content, '**Planning import**');
  assert.equal(newestHistory[6]?.role, 'assistant');
  assert.equal(newestHistory[6]?.content, 'imported answer');
  assert.equal(newestHistory[7]?.contextTokens, 120);
  assert.equal(newestHistory[7]?.inputTokens, 240);
  assert.equal(newestHistory[7]?.outputTokens, 35);
  assert.equal(newestHistory[7]?.contextWindowTokens, 258400);
  assert.equal(newestHistory[7]?.contextSource, 'provider_last_token_count');
  assert.equal(newestHistory[8]?.content, 'completed');

  const newestSnapshot = await getHistorySnapshot(newest.id);
  assert.equal(newestSnapshot.size, 9);
  assert.equal(newestSnapshot.messageCount, 3);
  assert.equal(newestSnapshot.userMessageCount, 2);
  assert.equal(
    newestSnapshot.lastEventAt,
    Date.parse('2026-03-17T02:40:40.000Z'),
  );

  const secondRun = await importCodexSessions();
  assert.equal(secondRun.scanned, 3);
  assert.equal(secondRun.imported.length, 0);
  assert.equal(secondRun.skipped.length, 3);
  assert.equal(secondRun.skipped.filter((entry) => entry.reason === 'already-imported').length, 2);
  assert.equal(secondRun.skipped.filter((entry) => entry.reason === 'missing-folder').length, 1);
  assert.equal(secondRun.historyImported.length, 0);
  assert.equal(secondRun.historyBaselined.length, 0);
  assert.equal(secondRun.historySkipped.filter((entry) => entry.reason === 'history-up-to-date').length, 2);

  const importedSessionsAfterSecondRun = JSON.parse(readFileSync(sessionsPath, 'utf8'));
  assert.equal(importedSessionsAfterSecondRun.length, 2, 'second import should not create duplicates');

  const newestHistoryAfterSecondRun = await loadHistory(newest.id);
  assert.equal(newestHistoryAfterSecondRun.length, newestHistory.length, 'second import should not duplicate history');

  writeCodexSessionFile(
    join(sessionsRoot, 'rollout-new.jsonl'),
    {
      threadId: 'thread-new',
      cwd: projectNew,
      createdAt: '2026-03-17T02:00:00.000Z',
      events: [
        {
          timestamp: '2026-03-17T02:10:00.000Z',
          type: 'event_msg',
          payload: { type: 'task_started' },
        },
        {
          timestamp: '2026-03-17T02:10:05.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'first request for new thread' },
        },
        {
          timestamp: '2026-03-17T02:40:00.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'latest request for new thread' },
        },
        {
          timestamp: '2026-03-17T02:40:10.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'exec_command',
            arguments: '{"cmd":"pwd"}',
            call_id: 'call-test-1',
          },
        },
        {
          timestamp: '2026-03-17T02:40:20.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            call_id: 'call-test-1',
            output: 'Chunk ID: test\nProcess exited with code 0\nOutput:\n/tmp/workspace\n',
          },
        },
        {
          timestamp: '2026-03-17T02:40:25.000Z',
          type: 'event_msg',
          payload: { type: 'agent_reasoning', text: '**Planning import**' },
        },
        {
          timestamp: '2026-03-17T02:40:30.000Z',
          type: 'event_msg',
          payload: { type: 'agent_message', message: 'imported answer' },
        },
        {
          timestamp: '2026-03-17T02:40:35.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 240,
                output_tokens: 35,
              },
              last_token_usage: {
                input_tokens: 120,
              },
              model_context_window: 258400,
            },
          },
        },
        {
          timestamp: '2026-03-17T02:40:40.000Z',
          type: 'event_msg',
          payload: { type: 'task_complete' },
        },
        {
          timestamp: '2026-03-17T03:00:00.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'new externally added request' },
        },
        {
          timestamp: '2026-03-17T03:00:05.000Z',
          type: 'event_msg',
          payload: { type: 'agent_message', message: 'new externally added answer' },
        },
      ],
    },
  );

  const thirdRun = await importCodexSessions();
  assert.equal(thirdRun.scanned, 3);
  assert.equal(thirdRun.imported.length, 0);
  assert.equal(thirdRun.historyImported.length, 1);
  assert.equal(thirdRun.historyImported[0]?.sessionId, newest.id);
  assert.equal(thirdRun.historyImported[0]?.appendedEventCount, 2);

  const newestHistoryAfterThirdRun = await loadHistory(newest.id);
  assert.equal(newestHistoryAfterThirdRun.length, newestHistory.length + 2);
  assert.equal(newestHistoryAfterThirdRun.at(-2)?.content, 'new externally added request');
  assert.equal(newestHistoryAfterThirdRun.at(-1)?.content, 'new externally added answer');

  const sessionsAfterThirdRun = JSON.parse(readFileSync(sessionsPath, 'utf8'));
  const newestAfterThirdRun = sessionsAfterThirdRun.find((session) => session.id === newest.id);
  assert.equal(newestAfterThirdRun?.importedCodexHistoryCount, 11);
  assert.equal(newestAfterThirdRun?.updatedAt, '2026-03-17T03:00:05.000Z');

  await appendEvents(newest.id, [
    {
      type: 'status',
      content: 'local-only marker',
      timestamp: Date.parse('2026-03-17T03:10:00.000Z'),
    },
    {
      type: 'message',
      role: 'assistant',
      content: 'local-only mobile continuation',
      timestamp: Date.parse('2026-03-17T03:10:05.000Z'),
    },
  ]);

  writeCodexSessionFile(
    join(sessionsRoot, 'rollout-old.jsonl'),
    {
      threadId: 'thread-old',
      cwd: projectOld,
      createdAt: '2026-03-16T12:00:00.000Z',
      events: [
        {
          timestamp: '2026-03-16T12:05:00.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'older thread request' },
        },
        {
          timestamp: '2026-03-17T03:10:00.000Z',
          type: 'event_msg',
          payload: { type: 'agent_message', message: 'old thread follow-up from external codex' },
        },
      ],
    },
  );

  const singleRun = await importCodexSessionById(oldest.id);
  assert.equal(singleRun.ok, true);
  assert.equal(singleRun.historyImported.length, 1);
  assert.equal(singleRun.historyImported[0]?.sessionId, oldest.id);
  assert.equal(singleRun.historyImported[0]?.appendedEventCount, 1);

  const oldestHistoryAfterSingleRun = await loadHistory(oldest.id);
  assert.equal(oldestHistoryAfterSingleRun.length, 2);
  assert.equal(
    oldestHistoryAfterSingleRun.at(-1)?.content,
    'old thread follow-up from external codex',
  );

  writeCodexSessionFile(
    join(sessionsRoot, 'rollout-new.jsonl'),
    {
      threadId: 'thread-new',
      cwd: projectNew,
      createdAt: '2026-03-17T02:00:00.000Z',
      events: [
        {
          timestamp: '2026-03-17T02:10:00.000Z',
          type: 'event_msg',
          payload: { type: 'task_started' },
        },
        {
          timestamp: '2026-03-17T02:10:05.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'first request for new thread' },
        },
        {
          timestamp: '2026-03-17T02:40:00.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'latest request for new thread' },
        },
        {
          timestamp: '2026-03-17T02:40:10.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'exec_command',
            arguments: '{"cmd":"pwd"}',
            call_id: 'call-test-1',
          },
        },
        {
          timestamp: '2026-03-17T02:40:20.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call_output',
            call_id: 'call-test-1',
            output: 'Chunk ID: test\nProcess exited with code 0\nOutput:\n/tmp/workspace\n',
          },
        },
        {
          timestamp: '2026-03-17T02:40:25.000Z',
          type: 'event_msg',
          payload: { type: 'agent_reasoning', text: '**Planning import**' },
        },
        {
          timestamp: '2026-03-17T02:40:30.000Z',
          type: 'event_msg',
          payload: { type: 'agent_message', message: 'imported answer' },
        },
        {
          timestamp: '2026-03-17T02:40:35.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            info: {
              total_token_usage: {
                input_tokens: 240,
                output_tokens: 35,
              },
              last_token_usage: {
                input_tokens: 120,
              },
              model_context_window: 258400,
            },
          },
        },
        {
          timestamp: '2026-03-17T02:40:40.000Z',
          type: 'event_msg',
          payload: { type: 'task_complete' },
        },
        {
          timestamp: '2026-03-17T03:00:00.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'new externally added request' },
        },
        {
          timestamp: '2026-03-17T03:00:05.000Z',
          type: 'event_msg',
          payload: { type: 'agent_message', message: 'new externally added answer' },
        },
        {
          timestamp: '2026-03-17T03:20:00.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: 'continued from desktop codex' },
        },
        {
          timestamp: '2026-03-17T03:20:05.000Z',
          type: 'event_msg',
          payload: { type: 'agent_message', message: 'desktop codex follow-up answer' },
        },
      ],
    },
  );

  const rebuiltRun = await importCodexSessions();
  assert.equal(rebuiltRun.historyImported.length, 0);
  assert.equal(rebuiltRun.historyRebuilt.length, 1);
  assert.equal(rebuiltRun.historyRebuilt[0]?.sessionId, newest.id);

  const newestHistoryAfterRebuild = await loadHistory(newest.id);
  assert.equal(newestHistoryAfterRebuild.at(-2)?.content, 'continued from desktop codex');
  assert.equal(newestHistoryAfterRebuild.at(-1)?.content, 'desktop codex follow-up answer');
  assert.equal(
    newestHistoryAfterRebuild.some((event) => event?.content === 'local-only mobile continuation'),
    false,
  );

  const sessionsAfterRebuild = JSON.parse(readFileSync(sessionsPath, 'utf8'));
  const newestAfterRebuild = sessionsAfterRebuild.find((session) => session.id === newest.id);
  assert.equal(newestAfterRebuild?.importedCodexHistoryCount, 13);
  assert.equal(newestAfterRebuild?.updatedAt, '2026-03-17T03:20:05.000Z');
} finally {
  if (originalIncludeWindowsHomes === undefined) {
    delete process.env.REMOTELAB_IMPORT_INCLUDE_WINDOWS_HOMES;
  } else {
    process.env.REMOTELAB_IMPORT_INCLUDE_WINDOWS_HOMES = originalIncludeWindowsHomes;
  }
  rmSync(tempHome, { recursive: true, force: true });
}

console.log('test-import-codex-sessions: ok');
