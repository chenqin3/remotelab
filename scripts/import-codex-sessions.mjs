#!/usr/bin/env node
import { importCodexSessions } from '../chat/codex-import.mjs';

function printHelp() {
  console.log(`Import external Codex threads into RemoteLab sessions.

Usage:
  node scripts/import-codex-sessions.mjs
  remotelab import-codex
`);
}

function summarizeSkipped(skipped = []) {
  const counts = new Map();
  for (const item of skipped) {
    const reason = typeof item?.reason === 'string' && item.reason ? item.reason : 'unknown';
    counts.set(reason, (counts.get(reason) || 0) + 1);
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

const result = await importCodexSessions();
console.log(`Scanned ${result.scanned} Codex thread(s).`);
console.log(`Imported ${result.imported.length} session(s).`);
console.log(`Skipped ${result.skipped.length} session(s).`);
console.log(`Imported transcript history for ${result.historyImported.length} session(s).`);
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
    console.log(`- ${entry.updatedAt || entry.createdAt || 'unknown'}  ${entry.name}  [${entry.folder}]`);
  }
}

if (result.historyImported.length > 0) {
  console.log('');
  console.log('Most recent transcript imports:');
  for (const entry of result.historyImported.slice(0, 20)) {
    console.log(`- ${entry.updatedAt || entry.createdAt || 'unknown'}  +${entry.appendedEventCount || entry.eventCount} event(s)  [${entry.folder}]`);
  }
}

if (result.historyBaselined.length > 0) {
  console.log('');
  console.log('Transcript baselines established:');
  for (const entry of result.historyBaselined.slice(0, 20)) {
    console.log(`- ${entry.updatedAt || entry.createdAt || 'unknown'}  ${entry.eventCount} known event(s)  [${entry.folder}]`);
  }
}
