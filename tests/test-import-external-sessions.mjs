#!/usr/bin/env node
import assert from 'assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { pathToFileURL } from 'url';

const repoRoot = process.cwd();
const tempHome = mkdtempSync(join(tmpdir(), 'remotelab-import-external-'));

function writeClaudeSessionFile(filePath, events = []) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(
    filePath,
    `${events.map((event) => JSON.stringify(event)).join('\n')}\n`,
    'utf8',
  );
}

try {
  process.env.HOME = tempHome;
  const projectDir = join(tempHome, 'claude-project');
  mkdirSync(projectDir, { recursive: true });

  const claudeProjectsRoot = join(tempHome, '.claude', 'projects', 'demo-project');
  const claudeSessionPath = join(claudeProjectsRoot, 'claude-session-1.jsonl');
  const hiddenClaudeSessionPath = join(claudeProjectsRoot, 'claude-session-hidden.jsonl');

  writeClaudeSessionFile(claudeSessionPath, [
    {
      type: 'user',
      timestamp: '2026-03-20T01:00:00.000Z',
      cwd: projectDir,
      sessionId: 'claude-session-1',
      message: {
        role: 'user',
        content: 'Read the project and summarize the current work.',
      },
    },
    {
      type: 'assistant',
      timestamp: '2026-03-20T01:00:05.000Z',
      cwd: projectDir,
      sessionId: 'claude-session-1',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Inspecting the repository structure.' },
          { type: 'tool_use', id: 'toolu_test_1', name: 'Read', input: { file: 'README.md' } },
          { type: 'text', text: 'Initial summary ready.' },
        ],
        usage: {
          input_tokens: 120,
          output_tokens: 18,
        },
      },
    },
  ]);
  writeClaudeSessionFile(hiddenClaudeSessionPath, [
    {
      type: 'user',
      timestamp: '2026-03-20T01:01:00.000Z',
      cwd: projectDir,
      sessionId: 'claude-session-hidden',
      message: {
        role: 'user',
        content: 'You are RemoteLab\'s hidden end-of-turn completion reviewer.\nJudge only whether the latest assistant reply stopped too early for the current user turn.',
      },
    },
  ]);

  const { importExternalSessionById, importExternalSessions } = await import(
    pathToFileURL(join(repoRoot, 'chat', 'external-session-import.mjs')).href
  );
  const history = await import(
    pathToFileURL(join(repoRoot, 'chat', 'history.mjs')).href
  );
  const { loadHistory } = history;

  const firstRun = await importExternalSessions({
    codexRoots: [],
    claudeRoots: [join(tempHome, '.claude', 'projects')],
  });

  assert.equal(firstRun.scanned, 1);
  assert.equal(firstRun.imported.length, 1);
  assert.equal(firstRun.skipped.length, 0);
  assert.equal(firstRun.historyImported.length, 1);

  const sessionsPath = join(tempHome, '.config', 'remotelab', 'chat-sessions.json');
  const importedSessions = JSON.parse(readFileSync(sessionsPath, 'utf8'));
  assert.equal(importedSessions.length, 1);
  const session = importedSessions[0];
  assert.equal(session.tool, 'claude');
  assert.equal(session.claudeSessionId, 'claude-session-1');
  assert.equal(session.importSourceType, 'claude');
  assert.equal(session.importedFromClaude, true);
  assert.equal(session.sourceName, 'Imported Claude Code');
  assert.equal(session.folder, projectDir);
  assert.equal(session.importedExternalWorkspaceFolder, projectDir);
  assert.equal(session.importedExternalOriginalFolder, projectDir);

  const importedHistory = await loadHistory(session.id);
  assert.deepEqual(
    importedHistory.map((event) => event.type),
    ['message', 'reasoning', 'tool_use', 'tool_result', 'message', 'usage'],
  );
  assert.equal(importedHistory[0]?.content, 'Read the project and summarize the current work.');
  assert.equal(importedHistory[1]?.content, 'Inspecting the repository structure.');
  assert.equal(importedHistory[2]?.toolName, 'Read');
  assert.equal(importedHistory[3]?.output, 'Completed without a recorded structured result in the source session log.');
  assert.equal(importedHistory[4]?.content, 'Initial summary ready.');
  assert.equal(importedHistory[5]?.inputTokens, 120);
  assert.equal(importedHistory[5]?.outputTokens, 18);

  writeClaudeSessionFile(claudeSessionPath, [
    {
      type: 'user',
      timestamp: '2026-03-20T01:00:00.000Z',
      cwd: projectDir,
      sessionId: 'claude-session-1',
      message: {
        role: 'user',
        content: 'Read the project and summarize the current work.',
      },
    },
    {
      type: 'assistant',
      timestamp: '2026-03-20T01:00:05.000Z',
      cwd: projectDir,
      sessionId: 'claude-session-1',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Inspecting the repository structure.' },
          { type: 'tool_use', id: 'toolu_test_1', name: 'Read', input: { file: 'README.md' } },
          { type: 'text', text: 'Initial summary ready.' },
        ],
        usage: {
          input_tokens: 120,
          output_tokens: 18,
        },
      },
    },
    {
      type: 'assistant',
      timestamp: '2026-03-20T01:05:00.000Z',
      cwd: projectDir,
      sessionId: 'claude-session-1',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Follow-up external summary.' },
        ],
      },
    },
  ]);

  const secondRun = await importExternalSessionById(session.id, {
    codexRoots: [],
    claudeRoots: [join(tempHome, '.claude', 'projects')],
  });

  assert.equal(secondRun.ok, true);
  assert.equal(secondRun.historyImported.length, 1);
  assert.equal(secondRun.historyImported[0]?.appendedEventCount, 1);

  const updatedHistory = await loadHistory(session.id);
  assert.equal(updatedHistory.at(-1)?.content, 'Follow-up external summary.');
} finally {
  rmSync(tempHome, { recursive: true, force: true });
}

console.log('test-import-external-sessions: ok');
