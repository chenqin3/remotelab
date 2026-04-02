import { readdir } from 'fs/promises';
import { homedir } from 'os';
import { join } from 'path';
import { statOrNull } from './fs-utils.mjs';

const WINDOWS_USERS_ROOT = '/mnt/c/Users';
const IGNORED_WINDOWS_USER_DIRS = new Set([
  'All Users',
  'Default',
  'Default User',
  'Public',
]);

function normalizeText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function envFlagEnabled(name, defaultValue) {
  const raw = normalizeText(process.env[name]).toLowerCase();
  if (!raw) return defaultValue;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  return defaultValue;
}

function uniqueStrings(values = []) {
  const normalized = [];
  const seen = new Set();
  for (const value of values) {
    const next = normalizeText(value);
    if (!next || seen.has(next)) continue;
    seen.add(next);
    normalized.push(next);
  }
  return normalized;
}

function getPrimaryHomeDir() {
  const envHome = normalizeText(process.env.HOME);
  return envHome || normalizeText(homedir());
}

async function listWindowsUserHomes() {
  const rootStats = await statOrNull(WINDOWS_USERS_ROOT);
  if (!rootStats?.isDirectory()) return [];

  let entries = [];
  try {
    entries = await readdir(WINDOWS_USERS_ROOT, { withFileTypes: true });
  } catch {
    return [];
  }

  return entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !IGNORED_WINDOWS_USER_DIRS.has(entry.name))
    .map((entry) => join(WINDOWS_USERS_ROOT, entry.name));
}

export async function listCandidateHomeDirs({ includeWindows = true } = {}) {
  const resolvedIncludeWindows = includeWindows
    && envFlagEnabled('REMOTELAB_IMPORT_INCLUDE_WINDOWS_HOMES', true);
  const homes = [getPrimaryHomeDir()];
  if (resolvedIncludeWindows) {
    homes.push(...await listWindowsUserHomes());
  }
  return uniqueStrings(homes);
}

async function listExistingRoots(relativeSegments = []) {
  const homes = await listCandidateHomeDirs();
  const roots = [];
  for (const home of homes) {
    const candidate = join(home, ...relativeSegments);
    if ((await statOrNull(candidate))?.isDirectory()) {
      roots.push(candidate);
    }
  }
  return uniqueStrings(roots);
}

export async function listCodexSessionRoots() {
  return listExistingRoots(['.codex', 'sessions']);
}

export async function listClaudeProjectRoots() {
  return listExistingRoots(['.claude', 'projects']);
}

export function convertWindowsPathToWsl(value) {
  const trimmed = normalizeText(value);
  const match = /^([a-zA-Z]):[\\/](.*)$/.exec(trimmed);
  if (!match) return '';
  const drive = match[1].toLowerCase();
  const rest = match[2].replace(/\\/g, '/').replace(/^\/+/, '');
  return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
}

export function detectWorkspacePlatform(value) {
  return convertWindowsPathToWsl(value) ? 'windows' : 'wsl';
}

export async function resolveWorkspacePath(value) {
  const trimmed = normalizeText(value);
  if (!trimmed) return '';
  const mapped = convertWindowsPathToWsl(trimmed);
  if (!mapped) return trimmed;
  const stats = await statOrNull(mapped);
  return stats ? mapped : mapped;
}
