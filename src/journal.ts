import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson } from './canonical.js';
import { HostError } from './errors.js';
import { atomicWrite, createJsonExclusive, ensureDir, readJson, readJsonSettled, removeIfExists } from './store.js';
import type { RequestRecord } from './types.js';

const TERMINAL_STATES: ReadonlySet<RequestRecord['state']> = new Set([
  'completed',
  'failed',
  'cancelled',
  'outcome_unknown'
]);

export interface BeginRequest {
  request_id: string;
  requester: string;
  session_id: string;
  native_session_id: string;
  prompt: string;
  profile_digest?: string;
  attachment_manifest?: string;
}

export class RequestJournal {
  constructor(private readonly root: string) {}

  private dir(requester: string, sessionId: string): string {
    const key = createHash('sha256').update(`${requester}\n${sessionId}`).digest('hex');
    return join(this.root, key);
  }

  private path(requester: string, sessionId: string, requestId: string): string {
    const key = createHash('sha256').update(requestId).digest('hex');
    return join(this.dir(requester, sessionId), `${key}.json`);
  }

  fingerprint(request: BeginRequest): string {
    return createHash('sha256')
      .update(canonicalJson({
        request_id: request.request_id,
        requester: request.requester,
        session_id: request.session_id,
        native_session_id: request.native_session_id,
        prompt: request.prompt,
        profile_digest: request.profile_digest ?? null,
        ...(request.attachment_manifest ? { attachment_manifest: request.attachment_manifest } : {})
      }))
      .digest('hex');
  }

  async begin(request: BeginRequest): Promise<{ record: RequestRecord; created: boolean }> {
    await ensureDir(this.dir(request.requester, request.session_id));
    const path = this.path(request.requester, request.session_id, request.request_id);
    const fingerprint = this.fingerprint(request);
    const now = new Date().toISOString();
    const record: RequestRecord = {
      request_id: request.request_id,
      requester: request.requester,
      session_id: request.session_id,
      native_session_id: request.native_session_id,
      fingerprint,
      prompt: request.prompt,
      ...(request.profile_digest ? { profile_digest: request.profile_digest } : {}),
      state: 'accepted',
      created_at: now,
      updated_at: now
    };
    // Exclusive create is the single-writer gate for a request ID: concurrent
    // duplicates lose the race and observe the winner's record instead of
    // executing the prompt twice.
    if (await createJsonExclusive(path, record)) return { record, created: true };
    let existing: RequestRecord | undefined;
    try {
      existing = await readJsonSettled<RequestRecord>(path);
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new HostError(
          'outcome_unknown',
          'request record was left incomplete by an interrupted writer; refusing to execute'
        );
      }
      throw error;
    }
    if (!existing) {
      throw new HostError('execution_failed', 'request record vanished during exclusive create');
    }
    if (existing.fingerprint !== fingerprint) {
      throw new HostError('conflict', 'request ID was reused with a different fingerprint');
    }
    return { record: existing, created: false };
  }

  async update(record: RequestRecord, patch: Partial<RequestRecord>): Promise<RequestRecord> {
    const path = this.path(record.requester, record.session_id, record.request_id);
    // Re-read inside the caller's per-request serialization so a stale snapshot
    // cannot overwrite a newer terminal state written by submit or cancel.
    const current = (await readJsonSettled<RequestRecord>(path)) ?? record;
    if (TERMINAL_STATES.has(current.state) && patch.state !== undefined && patch.state !== current.state) {
      return current;
    }
    const next: RequestRecord = {
      ...current,
      ...patch,
      updated_at: new Date().toISOString()
    };
    await atomicWrite(path, JSON.stringify(next));
    return next;
  }

  async lookup(requester: string, sessionId: string, requestId: string): Promise<RequestRecord | undefined> {
    try {
      return await readJson<RequestRecord>(this.path(requester, sessionId, requestId));
    } catch (error) {
      // The no-hardlink exclusive-create fallback publishes the path before
      // its JSON is complete; a concurrent lookup must not crash.
      if (error instanceof SyntaxError) return undefined;
      throw error;
    }
  }

  async list(): Promise<RequestRecord[]> {
    let groups: Dirent[];
    try {
      groups = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const records: RequestRecord[] = [];
    for (const group of groups) {
      if (!group.isDirectory()) continue;
      const dir = join(this.root, group.name);
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        let record: RequestRecord | undefined;
        try {
          record = await readJsonSettled<RequestRecord>(join(dir, name));
        } catch {
          // A torn record was already surfaced by begin(); recovery cannot
          // reconstruct which request it belonged to.
          continue;
        }
        if (
          record &&
          typeof record.request_id === 'string' &&
          typeof record.requester === 'string' &&
          typeof record.session_id === 'string' &&
          typeof record.state === 'string'
        ) {
          records.push(record);
        }
      }
    }
    return records.sort(
      (left, right) =>
        left.created_at.localeCompare(right.created_at) ||
        left.request_id.localeCompare(right.request_id)
    );
  }

  async remove(requester: string, sessionId: string, requestId: string): Promise<void> {
    await removeIfExists(this.path(requester, sessionId, requestId));
  }
}
