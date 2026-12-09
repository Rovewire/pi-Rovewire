import { join } from 'node:path';
import { atomicWrite, ensureDir, readJson } from './store.js';
import type { HostDetail, RovewireEvent } from './types.js';

export interface PendingEvent {
  position: number;
  ingress_id: string;
  event: RovewireEvent;
  detail?: HostDetail;
  gap?: string;
}

export interface OutboxState {
  attempt_id: string;
  started: boolean;
  position: number;
  terminal?: 'completed' | 'failed' | 'cancelled' | 'outcome_unknown';
  pending?: PendingEvent;
}

export class Outbox {
  constructor(private readonly root: string) {}

  private path(attemptId: string): string {
    return join(this.root, `${attemptId.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);
  }

  async load(attemptId: string): Promise<OutboxState> {
    return (
      (await readJson<OutboxState>(this.path(attemptId))) ?? {
        attempt_id: attemptId,
        started: false,
        position: 0
      }
    );
  }

  async reserve(attemptId: string): Promise<boolean> {
    const state = await this.load(attemptId);
    if (state.started) return false;
    state.started = true;
    await atomicWrite(this.path(attemptId), JSON.stringify(state));
    return true;
  }

  async stage(attemptId: string, pending: PendingEvent): Promise<OutboxState> {
    const state = await this.load(attemptId);
    state.pending = pending;
    await atomicWrite(this.path(attemptId), JSON.stringify(state));
    return state;
  }

  async acknowledge(
    attemptId: string,
    pending: PendingEvent,
    terminal?: OutboxState['terminal']
  ): Promise<OutboxState> {
    const state = await this.load(attemptId);
    if (state.pending?.ingress_id !== pending.ingress_id) {
      throw new Error('outbox acknowledgement does not match the staged event');
    }
    state.position = pending.position;
    delete state.pending;
    // A recovered terminal outcome is sticky; a late writer must not replace it.
    if (terminal && !state.terminal) state.terminal = terminal;
    await atomicWrite(this.path(attemptId), JSON.stringify(state));
    return state;
  }

  async markTerminal(
    attemptId: string,
    terminal: NonNullable<OutboxState['terminal']>
  ): Promise<OutboxState> {
    const state = await this.load(attemptId);
    if (state.terminal) return state;
    state.terminal = terminal;
    await atomicWrite(this.path(attemptId), JSON.stringify(state));
    return state;
  }

  nextPosition(state: OutboxState): number {
    return state.position + 1;
  }

  ingressId(attemptId: string, position: number): string {
    return `${attemptId}/${position}`;
  }

  async ensure(): Promise<void> {
    await ensureDir(this.root);
  }
}
