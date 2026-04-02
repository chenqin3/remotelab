#!/usr/bin/env node
import { importExternalSessions } from '../chat/external-session-import.mjs';

function printHelp() {
  console.log(`Import external Codex and Claude Code sessions into RemoteLab.

Usage:
  node scripts/import-external-sessions.mjs
  remotelab import-external
  remotelab import-codex
`);
}

function summarizeSkipped(skipped = []) {
  const counts = new Map();
  for (const item of skipped) {
    const provider = typeof item?.provider === 'string' && item.provider ? item.provider : 'unknown';
    const reason = typeof item?.reason === 'string' && item.reason ? item.reason : 'unknown';
    const key = `${provider}:${reason}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((left, right) => left[0].localeCompare(right[0]))
    .map(([reason, count]) => `${reason}=${count}`)
    .join(', ');
}

const args = new Set(process.argv.slice(2));
if (args.has('--help') || args.has('-h')) {
  printHelp();
  process.exit(0);
}

const result = await importExternalSessions();
console.log(`Scanned ${result.scanned} external session(s).`);
console.log(`Imported ${result.imported.length} session(s).`);
console.log(`Removed ${result.removed.length} polluted session(s).`);
console.log(`Skipped ${result.skipped.length} session(s).`);
console.log(`Imported transcript history for ${result.historyImported.length} session(s).`);
console.log(`Rebuilt transcript history for ${result.historyRebuilt.length} session(s).`);
console.log(`Baselined transcript tracking for ${result.historyBaselined.length} session(s).`);
console.log(`Skipped transcript history for ${result.historySkipped.length} session(s).`);

const skippedSummary = summarizeSkipped(result.skipped);
if (skippedSummary) {
  console.log(`Skip reasons: ${skippedSummary}`);
}

const historySkippedSummary = summarizeSkipped(result.historySkipped);
if (historySkippedSummary) {
  console.log(`History skip reasons: ${historySkippedSummary}`);
}

if (result.imported.length > 0) {
  console.log('');
  console.log('Most recent imports:');
  for (const entry of result.imported.slice(0, 20)) {
    console.log(`- ${entry.updatedAt || entry.createdAt || 'unknown'}  [${entry.provider}]  ${entry.name}  [${entry.folder}]`);
  }
}

if (result.removed.length > 0) {
  console.log('');
  console.log('Removed polluted imported sessions:');
  for (const entry of result.removed.slice(0, 20)) {
    console.log(`- ${entry.updatedAt || 'unknown'}  [${entry.provider}]  ${entry.name || entry.threadId || entry.sessionId}  [${entry.folder || 'unknown'}]`);
  }
}

if (result.historyImported.length > 0) {
  console.log('');
  console.log('Most recent transcript imports:');
  for (const entry of result.historyImported.slice(0, 20)) {
    console.log(`- ${entry.updatedAt || entry.createdAt || 'unknown'}  [${entry.provider}]  +${entry.appendedEventCount || entry.eventCount} event(s)  [${entry.folder}]`);
  }
}

if (result.historyRebuilt.length > 0) {
  console.log('');
  console.log('Rebuilt transcript histories:');
  for (const entry of result.historyRebuilt.slice(0, 20)) {
    console.log(`- ${entry.updatedAt || entry.createdAt || 'unknown'}  [${entry.provider}]  ${entry.eventCount} total event(s)  [${entry.folder}]`);
  }
}

if (result.historyBaselined.length > 0) {
  console.log('');
  console.log('Transcript baselines established:');
  for (const entry of result.historyBaselined.slice(0, 20)) {
    console.log(`- ${entry.updatedAt || entry.createdAt || 'unknown'}  [${entry.provider}]  ${entry.eventCount} known event(s)  [${entry.folder}]`);
  }
}
