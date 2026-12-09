import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256Hex } from './canonical.js';
import { deriveOutcome, inferSettled } from './projection.js';
import { createJsonExclusive, ensureDir, readJson } from './store.js';
import type {
  AttemptOutcome,
  HostDetail,
  PiSessionEntry,
  RequestRecord,
  RovewireEvent
} from './types.js';

export const TERMINAL_REQUEST_STATES: ReadonlySet<RequestRecord['state']> = new Set([
  'completed',
  'failed',
  'cancelled',
  'outcome_unknown'
]);

export function isTerminalRequestState(state: RequestRecord['state']): boolean {
  return TERMINAL_REQUEST_STATES.has(state);
}

/**
 * One durable event offered to a replay consumer. The ingress ID is the
 * idempotency key; a sink must deliver each key at most once.
 */
export interface ReplayEntry {
  ingress_id: string;
  attempt_id: string;
  request_id: string;
  requester: string;
  session_id: string;
  native_session_id: string;
  event: RovewireEvent;
  detail?: HostDetail;
  gap?: string;
}

export type ReplayDisposition = 'delivered' | 'duplicated';

/**
 * Adapter-local replay hook. A Gateway/Core driver can pass its own sink to
 * `PiHostService.recover()`; nothing here is a wire contract.
 */
export interface ReplaySink {
  replay(entry: ReplayEntry): Promise<ReplayDisposition>;
}

/**
 * Default local sink: one JSON record per ingress ID under `stateDir/replay`.
 * The exclusive create is the idempotency gate, so a crash between delivery
 * and outbox acknowledgement cannot replay the same ingress ID twice.
 */
export class LocalReplayLog implements ReplaySink {
  constructor(readonly root: string) {}

  private path(ingressId: string): string {
    return join(this.root, `${sha256Hex(ingressId)}.json`);
  }

  async replay(entry: ReplayEntry): Promise<ReplayDisposition> {
    await ensureDir(this.root);
    const created = await createJsonExclusive(this.path(entry.ingress_id), entry);
    return created ? 'delivered' : 'duplicated';
  }

  async list(): Promise<ReplayEntry[]> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch {
      return [];
    }
    const entries: ReplayEntry[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const entry = await readJson<ReplayEntry>(join(this.root, name));
      if (entry && typeof entry.ingress_id === 'string') entries.push(entry);
    }
    return entries;
  }
}

export interface ReceiptInspection {
  receipt: 'absent' | 'proven';
  terminal: boolean;
  user_entry_id?: string;
  terminal_entry_id?: string;
  outcome?: AttemptOutcome;
}

/**
 * Re-read-only receipt proof. A prompt is proven received only when the active
 * native branch holds a user entry with exactly the journal prompt after the
 * recorded baseline. A terminal assistant entry on the same branch then yields
 * the outcome. No Pi runtime is spawned and no prompt is sent.
 */
export function inspectReceipt(
  branch: readonly PiSessionEntry[],
  prompt: string,
  baselineEntryId?: string
): ReceiptInspection {
  let start = 0;
  if (baselineEntryId) {
    const baseline = branch.findIndex((entry) => entry.id === baselineEntryId);
    if (baseline >= 0) start = baseline + 1;
  }
  let userIndex = -1;
  for (let index = start; index < branch.length; index += 1) {
    const entry = branch[index];
    if (!entry || entry.type !== 'message' || entry.message?.role !== 'user') continue;
    if (messageText(entry) === prompt) userIndex = index;
  }
  if (userIndex < 0) return { receipt: 'absent', terminal: false };
  const userEntry = branch[userIndex];
  const after = branch.slice(userIndex + 1);
  if (!inferSettled(after)) {
    return {
      receipt: 'proven',
      terminal: false,
      ...(userEntry ? { user_entry_id: userEntry.id } : {})
    };
  }
  let terminalEntry: PiSessionEntry | undefined;
  for (let index = after.length - 1; index >= 0; index -= 1) {
    const entry = after[index];
    if (entry?.type === 'message' && entry.message?.role === 'assistant') {
      terminalEntry = entry;
      break;
    }
  }
  return {
    receipt: 'proven',
    terminal: true,
    ...(userEntry ? { user_entry_id: userEntry.id } : {}),
    ...(terminalEntry ? { terminal_entry_id: terminalEntry.id } : {}),
    outcome: deriveOutcome(after)
  };
}

export type RecoveryReceipt =
  | 'skipped'
  | 'absent'
  | 'proven'
  | 'unsettled'
  | 'unavailable'
  | 'active';

export interface RecoveryRecord {
  request_id: string;
  requester: string;
  session_id: string;
  attempt_id?: string;
  previous_state: RequestRecord['state'];
  state: RequestRecord['state'];
  receipt: RecoveryReceipt;
  outcome?: AttemptOutcome;
  replayed_ingress_ids: string[];
  duplicated_ingress_ids: string[];
  note?: string;
}

export interface RecoveryReport {
  scanned: number;
  /** Requests already terminal; their journal state was left untouched. */
  terminal_skipped: number;
  /** Non-terminal requests that became terminal during this scan. */
  resolved: number;
  /** Requests resolved specifically to outcome_unknown. */
  outcome_unknown: number;
  replayed: number;
  duplicated: number;
  replay_failures: number;
  records: RecoveryRecord[];
}

export function emptyRecoveryReport(): RecoveryReport {
  return {
    scanned: 0,
    terminal_skipped: 0,
    resolved: 0,
    outcome_unknown: 0,
    replayed: 0,
    duplicated: 0,
    replay_failures: 0,
    records: []
  };
}

function messageText(entry: PiSessionEntry): string {
  const content = entry.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('\n');
}