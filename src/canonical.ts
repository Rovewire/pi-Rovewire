import { createHash } from 'node:crypto';

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) result[key] = sortValue(source[key]);
    return result;
  }
  return value;
}

export function safeLabel(value: string, max = 80): string {
  return Array.from(value)
    .slice(0, max)
    .map((ch) => (/[A-Za-z0-9_.-]/.test(ch) ? ch : '_'))
    .join('');
}

export function boundedText(value: string, maxBytes = 1024): string {
  const buffer = Buffer.from(value, 'utf8');
  if (buffer.length <= maxBytes) return value;
  let end = Math.min(value.length, maxBytes);
  while (end > 0 && Buffer.byteLength(value.slice(0, end), 'utf8') > maxBytes - 3) end -= 1;
  return value.slice(0, end) + '...';
}

export function oneLine(value: string, maxBytes = 1024): string {
  return boundedText(value.replace(/\s+/g, ' ').trim(), maxBytes);
}

export function isSafeId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
}
