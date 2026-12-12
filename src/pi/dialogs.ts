import { randomUUID } from 'node:crypto';
import { alias, Rejection, type LocalExchange, type Row } from '../session-exchange.js';

type Dialog = { native: string; attempt: string; until: number; view: Row; options?: string[] };
const string = (s: unknown): s is string => typeof s === 'string' && Buffer.byteLength(s) <= 16384;

/** Native ids stay in this runtime. Only the bound writer gets an answer handle. */
export class PiDialogs {
  private readonly open = new Map<string, Dialog>();

  capture(record: Row, attempt: string | undefined) {
    if (!attempt || record.type !== 'extension_ui_request' || !string(record.id) || !record.id ||
        !string(record.title) || typeof record.method !== 'string' || !['confirm','select','input','editor'].includes(record.method)) return;
    this.prune(attempt);
    if (this.open.size >= 32 || this.open.has(record.id)) return;
    const kind = record.method;
    const options = record.options;
    if (kind === 'select' && (!Array.isArray(options) || !options.length || options.length > 256 || !options.every(string) ||
        new Set(options).size !== options.length)) return;
    const timeout = record.timeout ?? 0;
    if (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout < 0) return;
    const until = Date.now() + Math.min(timeout || 60000, 60000);
    const view = { kind, revision: '1', state: 'open', scope: { duration: 'once', subject: 'extension' },
      attempt_id: attempt, deadline: String(until), title: record.title,
      ...(string(record.message) ? { reason: record.message } : {}),
      ...(string(record.prefill) ? { prefill: record.prefill } : {}),
      ...(string(record.placeholder) ? { placeholder: record.placeholder } : {}),
      ...(kind === 'select' && Array.isArray(options) ? { choices: options.map((label, i) => ({ id: String(i), label })) } : {}) };
    if (Buffer.byteLength(JSON.stringify(view)) > 32768) return;
    this.open.set(record.id, { native: record.id, attempt, until,
      view: { ...view, nonce: randomUUID() }, ...(kind === 'select' ? { options: options as string[] } : {}) });
  }

  private prune(attempt?: string) {
    for (const [key, item] of this.open) if (item.until <= Date.now() || item.attempt !== attempt) this.open.delete(key);
  }

  list(scope: string, attempt?: string) {
    this.prune(attempt);
    return [...this.open.values()].map(d => {
      const { nonce, ...view } = d.view;
      return { ...view, interaction_id: alias(scope, nonce) };
    });
  }

  take(scope: string, attempt: string | undefined, x: LocalExchange): Row {
    this.prune(attempt);
    const d = [...this.open.values()].find(item => alias(scope, item.view.nonce) === x.body.interaction_id);
    if (!d) throw new Rejection('interaction_expired');
    if (d.view.revision !== x.body.revision) throw new Rejection('stale_revision');
    const { decision, value } = x.body;
    if (x.body.answers !== undefined || (decision !== undefined && (value !== undefined || decision !== 'cancel'))) {
      throw new Rejection('invalid_request');
    }
    let input: Row;
    if (decision === 'cancel') input = { cancelled: true };
    else if (d.view.kind === 'confirm' && typeof value === 'boolean') input = { confirmed: value };
    else if (d.options && typeof value === 'string' && d.options.some((_, i) => String(i) === value)) {
      input = { value: d.options[Number(value)] };
    } else if ((d.view.kind === 'editor' || d.view.kind === 'input') && string(value)) input = { value };
    else throw new Rejection('invalid_request');
    this.open.delete(d.native);
    return { type: 'extension_ui_response', id: d.native, ...input };
  }
}
