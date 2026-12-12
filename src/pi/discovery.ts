import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { boundedText, oneLine, safeLabel } from '../canonical.js';
import { HostError } from '../errors.js';
import type { PiSessionEntry, PiSessionFile, PiSessionSummary } from '../types.js';

export interface SessionManagerInfo {
  path: string;
  id: string;
  cwd: string;
  name?: string;
  created: Date;
  modified: Date;
  messageCount: number;
  firstMessage?: string;
}

export interface SessionManagerLike {
  list(cwd: string, sessionDir?: string): Promise<SessionManagerInfo[]>;
  listAll(sessionDir?: string): Promise<SessionManagerInfo[]>;
  findById(cwd: string, id: string, sessionDir?: string): Promise<string>;
}

interface SessionManagerModule {
  SessionManager: SessionManagerLike;
}

let cached: { key: string; manager: SessionManagerLike } | undefined;

// Loading the entire interactive CLI on the first catalog call can consume
// the bridge deadline. Use only the exact module re-exported by pinned builds.
async function managerEntry(entry: string): Promise<string> {
  const dist = dirname(entry);
  if (basename(entry) !== 'index.js' || basename(dist) !== 'dist') return entry;
  try {
    const manifest = JSON.parse(await readFile(join(dist, '..', 'package.json'), 'utf8'));
    if (manifest.name !== '@earendil-works/pi-coding-agent' ||
        !['1.8.0', '1.10.0'].includes(manifest.version)) return entry;
    const source = await readFile(entry, 'utf8');
    const exported = /export\s*\{[^}]*\bSessionManager\b[^}]*\}\s*from\s*["']\.\/core\/session-manager\.js["']/;
    const manager = join(dist, 'core', 'session-manager.js');
    if (exported.test(source) && (await stat(manager)).isFile()) return manager;
  } catch {
    // Other distributions and custom package entries use the public entry.
  }
  return entry;
}

export async function loadSessionManager(packageEntry?: string): Promise<SessionManagerLike> {
  const key = packageEntry ?? 'auto';
  if (cached?.key === key) return cached.manager;
  const entry = packageEntry ?? resolvePiPackageEntry();
  const module = (await import(pathToFileURL(await managerEntry(entry)).href)) as unknown as SessionManagerModule;
  if (!module.SessionManager) {
    throw new HostError('gateway_unavailable', 'Pi package does not export SessionManager');
  }
  cached = { key, manager: module.SessionManager };
  return module.SessionManager;
}

export function resolvePiPackageEntry(): string {
  try {
    return fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'));
  } catch {
    throw new HostError(
      'gateway_unavailable',
      'Set piPackageEntry to the installed @earendil-works/pi-coding-agent dist/index.js'
    );
  }
}

export async function canonicalWorkspace(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new HostError('invalid_request', 'workspace path must be absolute');
  // Pi compares resolved paths without resolving symlinks; use the same rule so
  // junctions and short paths match the session header.
  return resolve(path);
}

export function samePath(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export async function listSessions(
  workspace: string,
  sessionDir: string,
  packageEntry?: string
): Promise<SessionManagerInfo[]> {
  const manager = await loadSessionManager(packageEntry);
  const canonical = await canonicalWorkspace(workspace);
  const list = await manager.list(canonical, sessionDir);
  return list.filter((item) => samePath(item.cwd, canonical));
}

export async function findSessionPath(
  nativeSessionId: string,
  workspace: string,
  sessionDir: string,
  packageEntry?: string
): Promise<string> {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/.test(nativeSessionId)) {
    throw new HostError('invalid_request', 'invalid native session ID');
  }
  const manager = await loadSessionManager(packageEntry);
  const canonical = await canonicalWorkspace(workspace);
  try {
    const path = await manager.findById(canonical, nativeSessionId, sessionDir);
    if (path) return path;
  } catch (error) {
    if (error instanceof HostError) throw error;
  }
  // Pi's findById returns undefined (or swallows readdir errors) instead of
  // throwing, so a header scan is the portable fallback.
  const fallback = await findByHeader(sessionDir, nativeSessionId, canonical);
  if (fallback) return fallback;
  throw new HostError('not_found', 'session not found in this workspace');
}

async function findByHeader(
  sessionDir: string,
  nativeSessionId: string,
  workspace: string
): Promise<string | undefined> {
  let names: string[];
  try {
    names = await readdir(sessionDir);
  } catch {
    return undefined;
  }
  for (const name of names.sort().reverse()) {
    if (!name.endsWith('.jsonl')) continue;
    const path = join(sessionDir, name);
    try {
      const file = await readSessionFile(path);
      if (file.header.id === nativeSessionId && samePath(file.header.cwd, workspace)) return path;
    } catch {
      // Keep scanning; a damaged unrelated session is not a lookup failure.
    }
  }
  return undefined;
}

export async function readSessionFile(path: string): Promise<PiSessionFile> {
  const content = await readFile(path, 'utf8');
  const lines = content.split('\n');
  // Pi appends whole JSON lines, so an unterminated final line is a torn write
  // in progress. Ignore it until the writer finishes instead of failing history.
  if (lines.length > 0 && !content.endsWith('\n') && lines[lines.length - 1]?.trim()) {
    lines.pop();
  }
  let header: PiSessionFile['header'] | undefined;
  const entries: PiSessionEntry[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line || !line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new HostError('adaptation_gap', `session file has malformed JSON at line ${index + 1}`);
    }
    if (!value || typeof value !== 'object') {
      throw new HostError('adaptation_gap', `session file has a non-object entry at line ${index + 1}`);
    }
    const record = value as Record<string, unknown>;
    if (!header) {
      if (record.type !== 'session' || typeof record.id !== 'string' || typeof record.cwd !== 'string') {
        throw new HostError('adaptation_gap', 'session file has no valid session header');
      }
      header = {
        type: 'session',
        version: typeof record.version === 'number' ? record.version : 0,
        id: record.id,
        timestamp: typeof record.timestamp === 'string' ? record.timestamp : new Date(0).toISOString(),
        cwd: record.cwd,
        ...(typeof record.parentSession === 'string' ? { parentSession: record.parentSession } : {})
      };
      continue;
    }
    if (typeof record.id !== 'string' || typeof record.type !== 'string') {
      throw new HostError('adaptation_gap', `session entry ${index + 1} lacks a stable id or type`);
    }
    entries.push(record as PiSessionEntry);
  }
  if (!header) throw new HostError('not_found', 'empty session file');
  return { header, entries };
}

export function toSummary(
  info: SessionManagerInfo,
  workspaceId: string,
  busy = false
): PiSessionSummary {
  return {
    native_session_id: info.id,
    workspace_id: workspaceId,
    title: sanitizeTitle(info.name || info.firstMessage || info.id),
    busy,
    created_at: info.created.toISOString(),
    modified_at: info.modified.toISOString(),
    message_count: info.messageCount
  };
}

export function sanitizeTitle(value: string): string {
  const cleaned = value
    .replace(
      /(?:(?<![A-Za-z0-9])[A-Za-z]:[\\/]|(?<![:/])\\\\[^\s\\/"'`]+[\\/]|(?<![:/])\/(?:home|Users|root|etc|var|opt|usr|tmp|srv|mnt|data|workspace)\b|(?<![:/])\/(?:[^\s\/"'`]+\/)+|(?<![:/])~\/)[^\s"'`]*/g,
      '<path>'
    )
    .replace(/[\u0000-\u001f\u007f]/g, ' ');
  return boundedText(oneLine(cleaned, 160), 160);
}

export function entryKey(entry: PiSessionEntry): string {
  return `${safeLabel(entry.id)}:${safeLabel(entry.type)}`;
}

export async function isSessionFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}