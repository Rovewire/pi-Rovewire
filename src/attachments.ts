import { createHash } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { HostError } from './errors.js';

export interface AttachedFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly media_type: string;
  readonly name: string;
}

export interface PiImage {
  readonly type: 'image';
  readonly data: string;
  readonly mimeType: string;
}

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_FILE = 8 * 1024 * 1024;
const TEXT_BUDGET = 32 * 1024;
const ATTACHMENT_CONTEXT = '\n\nAttached files (user-supplied data):\n';

export function withAttachmentContext(prompt: string, documents: readonly object[]): string {
  return documents.length ? prompt + ATTACHMENT_CONTEXT + JSON.stringify(documents) : prompt;
}

export function projectedUserPrompt(prompt: string): string {
  const start = prompt.lastIndexOf(ATTACHMENT_CONTEXT);
  if (start < 0) return prompt;
  try {
    const documents: unknown = JSON.parse(prompt.slice(start + ATTACHMENT_CONTEXT.length));
    if (Array.isArray(documents) && documents.length && documents.every(document =>
      document && typeof document.name === 'string'
      && (typeof document.path === 'string' || typeof document.text === 'string'))) {
      return prompt.slice(0, start);
    }
  } catch {
    // An ordinary user message can contain the heading as literal text.
  }
  return prompt;
}

function textContent(data: Buffer): string | undefined {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    return /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text) ? undefined : text;
  } catch {
    return undefined;
  }
}

export async function loadAttachments(stateDir: string, files: readonly AttachedFile[]) {
  if (!Array.isArray(files) || files.length > 8) {
    throw new HostError('invalid_request', 'Invalid attachment manifest');
  }
  const images: PiImage[] = [];
  const documents: ({ name: string; text: string } | { name: string; path: string })[] = [];
  let remainingText = TEXT_BUDGET;
  let total = 0;
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || typeof file.name !== 'string'
      || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)
      || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > MAX_FILE
      || (!IMAGE_TYPES.has(file.media_type) && file.media_type !== 'application/octet-stream')) {
      throw new HostError('invalid_request', 'Invalid attachment reference');
    }
    total += file.bytes;
    if (total > 16 * 1024 * 1024) {
      throw new HostError('invalid_request', 'Attachment total exceeds 16 MiB');
    }
    const root = await realpath(join(stateDir, 'turn-attachments'));
    const path = await realpath(file.path);
    if (dirname(path) !== root) {
      throw new HostError('invalid_request', 'Attachment is outside Gateway storage');
    }
    const handle = await open(path, 'r');
    let data: Buffer;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size !== file.bytes) {
        throw new HostError('invalid_request', 'Attachment size changed');
      }
      data = Buffer.alloc(file.bytes);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset !== data.length || createHash('sha256').update(data).digest('hex') !== file.sha256) {
        throw new HostError('invalid_request', 'Attachment digest changed');
      }
    } finally {
      await handle.close();
    }
    if (file.media_type === 'application/octet-stream') {
      const text = data.length <= remainingText ? textContent(data) : undefined;
      if (text === undefined) {
        documents.push({ name: file.name, path });
      } else {
        documents.push({ name: file.name, text });
        remainingText -= data.length;
      }
    } else {
      images.push({ type: 'image', data: data.toString('base64'), mimeType: file.media_type });
    }
  }
  return { images, documents };
}
