#!/usr/bin/env node
import assert from 'assert/strict';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import vm from 'vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(__dirname);
const source = readFileSync(join(repoRoot, 'static', 'chat', 'session-list-ui.js'), 'utf8');

function extractFunctionSource(code, functionName) {
  const marker = `function ${functionName}`;
  const start = code.indexOf(marker);
  assert.notEqual(start, -1, `${functionName} should exist`);
  const paramsStart = code.indexOf('(', start);
  assert.notEqual(paramsStart, -1, `${functionName} should have parameters`);
  let paramsDepth = 0;
  let braceStart = -1;
  for (let index = paramsStart; index < code.length; index += 1) {
    const char = code[index];
    if (char === '(') paramsDepth += 1;
    if (char === ')') {
      paramsDepth -= 1;
      if (paramsDepth === 0) {
        braceStart = code.indexOf('{', index);
        break;
      }
    }
  }
  assert.notEqual(braceStart, -1, `${functionName} should have a body`);
  let depth = 0;
  for (let index = braceStart; index < code.length; index += 1) {
    const char = code[index];
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return code.slice(start, index + 1);
      }
    }
  }
  throw new Error(`Unable to extract ${functionName}`);
}

const functionSources = [
  'getGroupSessionSortTime',
  'getSessionGroupLatestSortTime',
  'compareSessionGroupEntries',
  'buildVisibleSessionGroups',
].map((name) => extractFunctionSource(source, name)).join('\n');

const context = {
  console,
  Date,
  getSessionSortTime(session) {
    return Date.parse(session.lastEventAt || session.updatedAt || session.created || '') || 0;
  },
  compareClientSessions(a, b) {
    return (b.rank || 0) - (a.rank || 0)
      || (Date.parse(b.lastEventAt || b.updatedAt || b.created || '') || 0)
        - (Date.parse(a.lastEventAt || a.updatedAt || a.created || '') || 0);
  },
  getSessionGroupInfo(session) {
    return {
      key: session.group,
      label: session.group,
      title: session.group,
    };
  },
};
context.globalThis = context;

vm.runInNewContext(
  `${functionSources}\nglobalThis.buildVisibleSessionGroups = buildVisibleSessionGroups;`,
  context,
  { filename: 'static/chat/session-list-ui.js' },
);

const groups = context.buildVisibleSessionGroups([
  {
    id: 'b-top',
    group: 'Group B',
    rank: 10,
    updatedAt: '2026-04-02T09:00:00.000Z',
  },
  {
    id: 'a-older',
    group: 'Group A',
    rank: 5,
    updatedAt: '2026-04-02T08:30:00.000Z',
  },
  {
    id: 'a-newest',
    group: 'Group A',
    rank: 1,
    updatedAt: '2026-04-02T10:30:00.000Z',
  },
]);

assert.equal(
  JSON.stringify(groups.map((entry) => entry.label)),
  JSON.stringify(['Group A', 'Group B']),
  'session groups should sort by the most recent session update within each group, not by the first session encountered',
);

assert.equal(
  JSON.stringify(groups[0]?.sessions?.map((session) => session.id)),
  JSON.stringify(['a-older', 'a-newest']),
  'group ordering should not reorder the sessions already collected inside each group',
);

console.log('test-chat-session-group-order: ok');
