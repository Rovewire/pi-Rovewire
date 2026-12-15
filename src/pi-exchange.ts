import { sanitizeTitle } from './pi/discovery.js';
import { projectedUserPrompt } from './attachments.js';
import { randomUUID } from 'node:crypto';
import { alias, gap, record, row, usage, Rejection, type Row } from './session-exchange.js';
import type { PiSessionEntry, PiRpcRecord } from './types.js';

function accounting(key: string, native: Row, time: number, scope: string): Row {
  const sample = usage(key, native, { input: 'input', output: 'output', totalTokens: 'total',
    cacheRead: 'cache_read', cacheWrite: 'cache_write', cacheWrite1h: 'cache_write_1h' }, 'excluded');
  sample.scope = scope;
  if (row(native.cost) && typeof native.cost.total === 'number' && Number.isFinite(native.cost.total)) {
    sample.cost = { amount: String(native.cost.total), currency: 'USD', basis: 'catalog_estimate' };
  }
  const id = String(sample.usage_id);
  return record(id, 'usage.reported', id, sample, time);
}

export function projectPi(scope: string, entry: PiSessionEntry, reasoning: boolean): Row[] {
  const key = alias(scope, entry.id);
  const m = entry.message;
  const time = m?.timestamp ?? Date.parse(entry.timestamp ?? '');
  if (entry.type !== 'message' || !m) {
    if (entry.type === 'model_change' || entry.type === 'thinking_level_change') {
      const value = entry.type === 'model_change' ? { model_id: entry.modelId, provider: entry.provider } : { effort: entry.thinkingLevel };
      return [record(key, 'projection.changed', key, { key: 'model', revision: '1', freshness: 'cached', value }, time)];
    }
    const meta = (value: Row) => record(key, 'projection.changed', key, {
      key: entry.type, revision: '1', freshness: 'cached', value: { id: key, ...value }
    }, time);
    switch (entry.type) {
      case 'compaction':
      case 'branch_summary': {
        const result = [meta({
          phase: 'completed', ...(entry.parentId ? { parent: alias(scope, entry.parentId) } : {}),
          ...(entry.firstKeptEntryId ? { first_kept: alias(scope, entry.firstKeptEntryId) } : {}),
          ...(typeof entry.fromId === 'string' ? { from: alias(scope, entry.fromId) } : {}),
          ...(typeof entry.tokensBefore === 'number' && Number.isSafeInteger(entry.tokensBefore) && entry.tokensBefore >= 0 ?
            { tokens_before: String(entry.tokensBefore) } : {}),
          ...(typeof entry.summary === 'string' ? { summary_availability: 'restricted' } : {})
        })];
        if (row(entry.usage)) result.push(accounting(key, entry.usage, time, 'model_call'));
        return result;
      }
      case 'usage': {
        if (!row(entry.usage)) return [gap(key, '/usage', 'unresolved')];
        const sample = accounting(key, entry.usage, time, 'model_call');
        return [meta({ category: entry.kind === 'cache_warm' ? 'cache_warm' : 'other',
          model: { provider: entry.provider, model_id: entry.model }, usage_id: sample.entity_id }), sample];
      }
      case 'context_edit':
      case 'label': {
        if (typeof entry.targetId !== 'string') return [gap(key, '/target', 'unresolved')];
        const target = alias(scope, entry.targetId);
        if (entry.type === 'label') return [meta({ target, ...(typeof entry.label === 'string' ?
          { label: sanitizeTitle(entry.label) } : { cleared: true }) })];
        if (entry.replacement === null) return [meta({ target, action: 'omit' })];
        if (!row(entry.replacement)) return [gap(key, '/replacement', 'unresolved')];
        return [meta({ target, action: 'replace', availability: ['restricted'] })];
      }
      case 'session_info': return [meta(typeof entry.name === 'string' ? { title: sanitizeTitle(entry.name) } : { cleared: true })];
      case 'custom':
      case 'custom_message': return [gap(key, '', 'restricted')];
      default: return [gap(key, '', 'unresolved')];
    }
  }
  if (!['user', 'assistant', 'toolResult'].includes(m.role)) return [gap(key, '/message')];
  const rows: Row[] = [];
  const content: Row[] = [];
  const parts = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content ?? [];
  parts.forEach((p, i) => {
    const id = alias(key, i);
    if (p.type === 'text' && typeof p.text === 'string') {
      content.push({ id, type: 'text', text: m.role === 'user' ? projectedUserPrompt(p.text) : p.text });
    } else if (p.type === 'thinking') {
      content.push({ id, type: 'reasoning', ...(reasoning && typeof p.thinking === 'string' ?
        { text: p.thinking } : { availability: ['restricted'] }) });
    } else if (p.type === 'image') {
      const resource_id = alias(id, 'image');
      content.push({ id, type: 'image', resource_id, availability: ['restricted'] });
      rows.push(record(resource_id, 'resource.changed', resource_id, { resource_id, kind: 'image',
        media_type: typeof p.mimeType === 'string' ? p.mimeType : 'application/octet-stream', availability: 'restricted' }, time));
    } else if (p.type === 'toolCall' && typeof p.id === 'string' && typeof p.name === 'string') {
      const call_id = alias(scope, 'tool', p.id);
      content.push({ id, type: 'tool_call', call_id });
      rows.push(record(id, 'tool.changed', call_id, { call_id, name: p.name, status: 'proposed', arguments_state: 'withheld' }, time));
    } else rows.push(gap(id, '/content/' + i));
  });
  if (m.role === 'toolResult') {
    if (!m.toolCallId) return [gap(key, '/call_id', 'unresolved')];
    rows.push(record(key, 'tool.result', key, { result_id: key, call_id: alias(scope, 'tool', m.toolCallId),
      status: m.isError ? 'failed' : 'completed', content }, time));
    return rows;
  }
  const message: Row = { message_id: key, revision: '1', role: m.role, source: { kind: m.role === 'user' ? 'user' : 'model' },
    content, status: 'committed', ...(m.stopReason ? { finish: m.stopReason } : {}) };
  const native = m as unknown as Row;
  if (typeof native.model === 'string') message.model = { model_id: native.model,
    ...(typeof native.provider === 'string' ? { provider: native.provider } : {}) };
  if (row(native.usage)) {
    const sample = accounting(key, native.usage, time, 'model_call');
    message.usage_ids = [sample.entity_id];
    rows.push(sample);
  }
  rows.push(record(key, 'message.committed', key, message, time));
  return rows;
}

export class LiveWindow {
  private epoch: string = randomUUID();
  private revision = 0;
  private index = 0;
  private stream: string = randomUUID();
  private bytes = 0;
  private active = false;
  private incomplete = false;
  private blocks = new Map<string, PreviewBlock>();
  private blockBytes = 0;
  private lastRead = Date.now();

  get expired(): boolean { return Date.now() - this.lastRead >= 60000; }

  private capture(event: string, block: string | undefined, payload: Row): void {
    if (event === 'stream.started' || event === 'stream.ended') {
      this.active = event === 'stream.started';
      this.incomplete = false;
      this.blocks.clear();
      this.blockBytes = 0;
      return;
    }
    if (!block || this.incomplete) return;
    const prior = this.blocks.get(block);
    const valid = event === 'content.started' ? !prior : prior && prior.value.type === payload.type;
    if (!this.active || !valid) {
      this.incomplete = true;
      return;
    }
    const next = updateBlock(block, prior, event, payload);
    this.blockBytes += next.bytes - (prior?.bytes ?? 0);
    if (this.blockBytes > MAX_BASELINE_BYTES || (!prior && this.blocks.size >= 1024)) {
      this.blocks.clear();
      this.incomplete = true;
    } else this.blocks.set(block, next);
  }
  private frames: { value: Row; bytes: number }[] = [];

  push(record: PiRpcRecord, allowThinking: boolean): void {
    if (record.type !== 'message_update' || !row(record.assistantMessageEvent)) return;
    const u = record.assistantMessageEvent;
    const kind = String(u.type);
    let payload: Row = {};
    let block: string | undefined;
    let event: string;
    if (kind === 'start') {
      this.stream = randomUUID();
      this.index = 0;
      event = 'stream.started';
    } else if (kind === 'done' || kind === 'error') {
      event = 'stream.ended';
      payload = { state: kind === 'done' ? 'pending_commit' : 'interrupted' };
    } else {
      const match = /^(text|thinking|toolcall)_(start|delta|end)$/.exec(kind);
      if (!match || !Number.isSafeInteger(u.contentIndex)) return;
      block = alias(this.stream, u.contentIndex);
      const type = match[1] === 'thinking' ? 'reasoning' : match[1] === 'toolcall' ? 'tool_call' : 'text';
      if (type === 'reasoning' && !allowThinking) return;
      event = match[2] === 'start' ? 'content.started' : match[2] === 'end' ? 'content.completed' : 'content.delta';
      payload = { type };
      if (type === 'tool_call') {
        payload.arguments_state = 'withheld';
        if (row(u.toolCall) && typeof u.toolCall.name === 'string') payload.name = u.toolCall.name;
      } else if (typeof u.delta === 'string') payload.text = u.delta;
      else if (typeof u.content === 'string') payload.text = u.content;
    }
    const value: Row = { epoch: this.epoch, revision: String(++this.revision), stream_id: this.stream,
      message_id: this.stream, index: this.index++, kind: event, payload, ...(block ? { block_id: block } : {}) };
    let bytes = Buffer.byteLength(JSON.stringify(value)) + 1;
    if (bytes > 250000) {
      this.incomplete = true;
      value.kind = 'stream.gap';
      value.payload = { reason: 'payload_too_large' };
      bytes = Buffer.byteLength(JSON.stringify(value)) + 1;
    }
    if (value.kind !== 'stream.gap') this.capture(event, block, payload);
    this.frames.push({ value, bytes });
    this.bytes += bytes;
    while (this.bytes > 1048576 || this.frames.length > 1024) this.bytes -= this.frames.shift()!.bytes;
  }

  baseline(): Row {
    this.lastRead = Date.now();
    if (this.incomplete) throw new Rejection('stale_cursor');
    const active = this.active ? [{ stream_id: this.stream, message_id: this.stream, next_index: this.index,
      blocks: [...this.blocks.values()].map(block => ({ ...block.value })) }] : [];
    const result = { epoch: this.epoch, revision: String(this.revision), active };
    if (jsonBytes(result) > MAX_BASELINE_BYTES) throw new Rejection('payload_too_large');
    return result;
  }

  pull(body: Row): Row {
    this.lastRead = Date.now();
    if (typeof body.after !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(body.after)) throw new Rejection('invalid_request');
    const after = Number(body.after);
    if (body.epoch !== this.epoch || !Number.isSafeInteger(after) || after < this.revision - this.frames.length ||
        after > this.revision) throw new Rejection('stale_cursor');
    const frames: Row[] = [];
    let bytes = 2;
    const max = Math.min(Number(body.max_bytes ?? 262144), 262144);
    for (let i = after - (this.revision - this.frames.length); i < this.frames.length; i++) {
      const f = this.frames[i]!;
      bytes += f.bytes;
      if (bytes > max || frames.length === Math.min(Number(body.limit ?? 64), 256)) {
        if (!frames.length) throw new Rejection('payload_too_large');
        break;
      }
      frames.push(f.value);
    }
    return { epoch: this.epoch, frames, next: String(after + frames.length), has_more: after + frames.length < this.revision };
  }
}

const MAX_BASELINE_BYTES = 256 * 1024;

interface PreviewBlock {
  value: Row;
  bytes: number;
  lastUnit: string;
}

function jsonBytes(value: Row | string): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function updateBlock(id: string, previous: PreviewBlock | undefined, event: string, payload: Row): PreviewBlock {
  const { text, name } = payload;
  // Withheld tool deltas can advance the stream without changing its visible state.
  if (previous && text === undefined && name === undefined) return previous;
  if (event === 'content.delta' && typeof previous?.value.text === 'string' && typeof text === 'string') {
    if (!text) return previous;
    // A surrogate pair split across frames encodes differently from two lone surrogates.
    // Recount just the join and the new fragment, never the growing prefix.
    const added = jsonBytes(previous.lastUnit + text) - jsonBytes(previous.lastUnit);
    return {
      value: { ...previous.value, text: previous.value.text + text },
      bytes: previous.bytes + added,
      lastUnit: text.slice(-1)
    };
  }
  const value: Row = { ...previous?.value, ...payload, id };
  return { value, bytes: jsonBytes(value), lastUnit: typeof text === 'string' ? text.slice(-1) : '' };
}
