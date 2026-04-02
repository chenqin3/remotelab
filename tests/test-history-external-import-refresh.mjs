#!/usr/bin/env node
import assert from 'assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const home = mkdtempSync(join(tmpdir(), 'remotelab-history-refresh-'));
process.env.HOME = home;

const { readEventsAfter } = await import('./chat/history.mjs');

try {
  const sessionId = 'externally-imported-session';
  const initialEvents = await readEventsAfter(sessionId, 0);
  assert.deepEqual(initialEvents, [], 'missing session history should initially read as empty');

  const sessionRoot = join(home, '.config', 'remotelab', 'chat-history', sessionId);
  mkdirSync(join(sessionRoot, 'events'), { recursive: true });
  mkdirSync(join(sessionRoot, 'bodies'), { recursive: true });

  writeFileSync(join(sessionRoot, 'meta.json'), JSON.stringify({
    latestSeq: 1,
    lastEventAt: 1710000000000,
    size: 1,
    counts: {
      status: 1,
    },
  }, null, 2));

  writeFileSync(join(sessionRoot, 'events', '000000001.json'), JSON.stringify({
    seq: 1,
    type: 'status',
    role: 'system',
    content: 'imported later',
    timestamp: 1710000000000,
  }, null, 2));

  const refreshedEvents = await readEventsAfter(sessionId, 0);
  assert.equal(refreshedEvents.length, 1, 'history reader should notice externally imported history after an initial empty read');
  assert.equal(refreshedEvents[0]?.type, 'status');
  assert.equal(refreshedEvents[0]?.content, 'imported later');

  console.log('history-external-import-refresh: ok');
} finally {
  rmSync(home, { recursive: true, force: true });
}
