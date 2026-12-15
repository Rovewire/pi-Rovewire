import { LiveWindow } from './pi-exchange.js';
import { Rejection } from './session-exchange.js';

const MAX_WINDOWS = 16;
const WINDOW_TTL_MS = 60_000;

interface Slot {
  preview: LiveWindow;
  expiresAt: number;
}

/** Keep reader interest separate from the lifetime of a reply's replay data. */
export class LiveWindows {
  // An expired slot retains only its session ID. A new reader may reclaim it.
  private readonly slots = new Map<string, Slot | undefined>();

  acquire(session: string): LiveWindow {
    const now = Date.now();
    let available: string | undefined;
    for (const [id, slot] of this.slots) {
      if (slot && now < slot.expiresAt) continue;
      this.slots.set(id, undefined);
      available ??= id;
    }
    if (!this.slots.has(session) && this.slots.size >= MAX_WINDOWS) {
      if (available === undefined) throw new Rejection('rate_limited');
      this.slots.delete(available);
    }
    const preview = this.slots.get(session)?.preview ?? new LiveWindow();
    this.slots.set(session, { preview, expiresAt: now + WINDOW_TTL_MS });
    return preview;
  }

  beginTurn(session: string): void {
    // A prompt can emit its first block before the reader sees the busy state.
    if (this.slots.has(session)) this.acquire(session);
  }

  current(session: string): LiveWindow | undefined {
    const slot = this.slots.get(session);
    if (!slot || Date.now() < slot.expiresAt) return slot?.preview;
    this.slots.set(session, undefined);
    return undefined;
  }

  delete(session: string): void {
    this.slots.delete(session);
  }

  clear(): void {
    this.slots.clear();
  }
}
