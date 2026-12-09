import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { HostError } from './errors.js';
import { createJsonExclusive, ensureDir, readJsonSettled } from './store.js';

export type LeaseAttestation = 'adapter_created' | 'operator_closed';

interface LeaseRecord {
  session_id: string;
  owner: string;
  pid: number;
  attestation: LeaseAttestation;
  acquired_at: string;
  heartbeat_at: string;
}

export class SessionLease {
  constructor(private readonly root: string) {}

  private path(sessionId: string): string {
    const key = createHash('sha256').update(sessionId).digest('hex');
    return join(this.root, `${key}.json`);
  }

  async acquire(
    sessionId: string,
    owner: string,
    attestation: LeaseAttestation,
    ttlMs = 120_000
  ): Promise<LeaseRecord> {
    if (!attestation) {
      throw new HostError(
        'session_not_exclusive',
        'session write access requires adapter_created or operator_closed attestation'
      );
    }
    await ensureDir(this.root);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const now = new Date().toISOString();
      const record: LeaseRecord = {
        session_id: sessionId,
        owner,
        pid: process.pid,
        attestation,
        acquired_at: now,
        heartbeat_at: now
      };
      if (await createJsonExclusive(this.path(sessionId), record)) return record;

      const current = await this.read(sessionId);
      if (!current) continue;
      if (current.owner !== owner && isAlive(current.pid)) {
        throw new HostError('busy', 'session is already leased by another adapter process');
      }
      // Takeover is a rename, not rm-then-create: exactly one process can move
      // the stale record, so two contenders cannot both remove a fresh lease.
      const tombstone = `${this.path(sessionId)}.${randomUUID()}.stale`;
      try {
        await rename(this.path(sessionId), tombstone);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      let moved: LeaseRecord | undefined;
      try {
        moved = JSON.parse(await readFile(tombstone, 'utf8')) as LeaseRecord;
      } catch {
        moved = undefined;
      }
      const sameStale =
        moved?.owner === current.owner &&
        moved?.pid === current.pid &&
        moved?.acquired_at === current.acquired_at;
      if (!sameStale) {
        // A fresh lease was renamed by mistake; put it back when possible.
        await rename(tombstone, this.path(sessionId)).catch(() => undefined);
        throw new HostError('busy', 'session lease changed during takeover');
      }
      await rm(tombstone, { force: true });
    }
    throw new HostError('busy', 'could not acquire the session lease');
  }

  async heartbeat(sessionId: string, owner: string): Promise<void> {
    const current = await this.read(sessionId);
    if (!current || current.owner !== owner) {
      throw new HostError('busy', 'session lease is not owned by this adapter');
    }
    current.heartbeat_at = new Date().toISOString();
    await ensureDir(this.root);
    const handle = await open(this.path(sessionId), 'w');
    try {
      await handle.writeFile(JSON.stringify(current), 'utf8');
    } finally {
      await handle.close();
    }
  }

  async release(sessionId: string, owner: string): Promise<void> {
    const current = await this.read(sessionId);
    if (current?.owner === owner) await rm(this.path(sessionId), { force: true });
  }

  async read(sessionId: string): Promise<LeaseRecord | undefined> {
    try {
      return await readJsonSettled<LeaseRecord>(this.path(sessionId), 5);
    } catch (error) {
      // A torn or partially written lease is stale by definition: no writer can
      // hold a valid claim on it. Treat it as absent so takeover can proceed.
      if (error instanceof SyntaxError) return undefined;
      throw error;
    }
  }

  async assertOwned(sessionId: string, owner: string): Promise<void> {
    const current = await this.read(sessionId);
    if (!current || current.owner !== owner) {
      throw new HostError(
        'session_not_exclusive',
        'submit requires an adapter-owned exclusive lease; adopt a closed session explicitly'
      );
    }
  }
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isStale(heartbeat: string, ttlMs: number): boolean {
  const at = Date.parse(heartbeat);
  return !Number.isFinite(at) || Date.now() - at > ttlMs;
}
