/**
 * Opaque checkpoint encoding for the local RPC v1 wire. Checkpoints are strings
 * on the wire but carry a small integer adapter-side progress value. The Gateway
 * treats them as opaque and echoes them back.
 */
export interface CheckpointValue {
  v: 1;
  c: number;
}

export function encodeCheckpoint(value: number): string {
  const payload: CheckpointValue = { v: 1, c: value };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeCheckpoint(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object') return undefined;
    const candidate = parsed as Record<string, unknown>;
    if (
      candidate.v !== 1 ||
      typeof candidate.c !== 'number' ||
      !Number.isInteger(candidate.c) ||
      candidate.c < 0
    ) {
      return undefined;
    }
    return candidate.c;
  } catch {
    return undefined;
  }
}