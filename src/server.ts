import { createServer, type Server, type Socket } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { encodeCheckpoint } from './checkpoints.js';
import { asHostError, HostError, toWireCode } from './errors.js';
import type { PiHostService } from './host.js';
import { GatewayLinkMonitor } from './lifecycle.js';
import {
  isAdapterLifecycleFrame,
  type AdapterLifecycleAck,
  type AdapterLifecycleFrame,
  type AdapterStatus,
  type HostLive,
  type HostOpen,
  type HostSessionRequest,
  type HostSessionResponse,
  type LocalFrame
} from './protocol.js';

const MAX_REQUEST = 256 * 1024;
const MAX_RESPONSE = 8 * 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export interface ServerOptions {
  host: PiHostService;
  token: string;
  port?: number;
  address?: string;
  /** Optional override for tests; defaults to a fresh monitor. */
  links?: GatewayLinkMonitor;
}

export class LocalHostServer {
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();
  readonly links: GatewayLinkMonitor;

  constructor(private readonly options: ServerOptions) {
    if (!/^[a-f0-9]{64}$/i.test(options.token)) {
      throw new HostError('invalid_request', 'local adapter token must be 64 hex characters');
    }
    this.links = options.links ?? new GatewayLinkMonitor();
  }

  async listen(): Promise<{ address: string; port: number }> {
    const address = this.options.address ?? '127.0.0.1';
    if (!LOOPBACK.has(address)) {
      throw new HostError(
        'invalid_request',
        'the local adapter only binds loopback addresses; remote exposure is unsupported'
      );
    }
    this.server = createServer((socket) => this.onSocket(socket));
    this.server.maxConnections = 32;
    await new Promise<void>((resolve, reject) => {
      this.server?.once('error', reject);
      this.server?.listen(this.options.port ?? 0, address, () => resolve());
    });
    const info = this.server.address();
    if (!info || typeof info === 'string') throw new HostError('gateway_unavailable', 'server did not bind');
    if (!isLoopback(info.address)) {
      await this.close();
      throw new HostError('invalid_request', `refusing non-loopback bind ${info.address}`);
    }
    return { address: info.address, port: info.port };
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.links.close();
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
    this.server = undefined;
  }

  private onSocket(socket: Socket): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.setTimeout(15_000, () => socket.destroy());
    socket.on('error', () => undefined);
    const chunks: Buffer[] = [];
    let size = 0;
    let expected: number | undefined;
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      size += chunk.length;
      if (expected === undefined && size >= 4) {
        const buffer = Buffer.concat(chunks);
        expected = buffer.readUInt32BE(0);
        if (expected > MAX_REQUEST) {
          socket.destroy();
          return;
        }
        chunks.length = 0;
        chunks.push(buffer.subarray(4));
        size = buffer.length - 4;
      }
      if (expected !== undefined && size > MAX_REQUEST) {
        socket.destroy();
        return;
      }
      if (expected !== undefined && size >= expected) {
        const buffer = Buffer.concat(chunks);
        const payload = buffer.subarray(0, expected);
        socket.removeAllListeners('data');
        socket.setTimeout(0);
        void this.handle(socket, payload);
      }
    });
  }

  private async handle(socket: Socket, payload: Buffer): Promise<void> {
    try {
      if (payload.length === 0 || payload.length > MAX_REQUEST) {
        throw new HostError('payload_too_large', 'local request is out of bounds');
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload.toString('utf8'));
      } catch {
        throw new HostError('invalid_request', 'local request is not valid JSON');
      }
      if (isAdapterLifecycleFrame(parsed)) {
        this.handleLifecycle(socket, parsed);
        return;
      }
      const frame = parsed as LocalFrame;
      if (!frame || typeof frame.token !== 'string' || typeof frame.peer !== 'string' || !frame.request) {
        throw new HostError('invalid_request', 'local request is missing token, peer or request');
      }
      if (!equalToken(frame.token, this.options.token)) {
        this.links.authenticationFailed();
        throw new HostError('authentication', 'local adapter token mismatch');
      }
      // `status` is a read-only diagnostic: it stays readable while the link is
      // offline and never changes the link state. Every other operation is the
      // handshake, so it is refused on a link that received `gateway_stopped`.
      if (frame.request.op !== 'status' && !this.links.admit(frame.peer)) {
        throw new HostError('gateway_unavailable', 'the Gateway link is offline');
      }
      const data = await this.dispatch(frame.peer, frame.request);
      this.write(socket, { ok: true, data } satisfies HostSessionResponse);
    } catch (error) {
      const host = asHostError(error);
      this.write(socket, {
        ok: false,
        error: { code: toWireCode(host.code), message: host.message }
      } satisfies HostSessionResponse);
    }
  }

  /**
   * Lifecycle frames are informational and never authenticate the link by
   * themselves. A valid token only proves the sender may report Gateway state;
   * `gateway_recovered` leaves the link in `handshaking` until a later
   * token-authenticated exchange completes the handshake.
   */
  private handleLifecycle(socket: Socket, frame: AdapterLifecycleFrame): void {
    let ack: AdapterLifecycleAck;
    if (!equalToken(frame.token, this.options.token)) {
      ack = this.links.reject(frame.lifecycle.event);
    } else {
      ack = this.links.observe(frame);
    }
    this.writeLifecycleAck(socket, ack);
  }

  private writeLifecycleAck(socket: Socket, ack: AdapterLifecycleAck): void {
    socket.end(frame(Buffer.from(JSON.stringify(ack), 'utf8')));
  }

  adapterStatus(): AdapterStatus {
    return {
      gateway: this.links.status(),
      pi: this.options.host.runtimeStatus()
    };
  }

  private write(socket: Socket, response: HostSessionResponse): void {
    const body = Buffer.from(JSON.stringify(response), 'utf8');
    if (body.length > MAX_RESPONSE) {
      const fallback = Buffer.from(
        JSON.stringify({
          ok: false,
          error: { code: 'payload_too_large', message: 'local response is too large' }
        } satisfies HostSessionResponse),
        'utf8'
      );
      socket.end(frame(fallback));
      return;
    }
    socket.end(frame(body));
  }

  private async dispatch(peer: string, request: HostSessionRequest): Promise<unknown> {
    switch (request.op) {
      case 'host_exchange':
        return this.options.host.exchange(peer, request.exchange);
      case 'describe':
        return this.options.host.describe();
      case 'input_candidates':
        return this.options.host.inputCandidates(peer, request.session_id, request.kind, request.query);
      case 'catalog':
        return this.options.host.catalog(peer);
      case 'open':
        return this.open(peer, request);
      case 'create':
        return this.create(peer, request);
      case 'read':
        return this.read(peer, request);
      case 'submit_attached':
        if (!Array.isArray(request.attachments) || request.attachments.length === 0) {
          throw new HostError('invalid_request', 'An attachment manifest is required');
        }
        return this.submit(peer, request);
      case 'submit':
        if ('attachments' in request) throw new HostError('invalid_request', 'Use submit_attached for attachments');
        return this.submit(peer, request);
      case 'live':
        return this.live(peer, request);
      case 'cancel':
        return this.options.host.cancel(peer, request.session_id, request.attempt_id, request.request_id);
      case 'detail':
        return this.options.host.detail(peer, request.reference, request.expected_digest);
      case 'lookup':
        return this.options.host.lookup(peer, request.session_id, request.request_id);
      case 'status':
        return this.adapterStatus();
      default:
        throw new HostError('unsupported_capability', 'unknown local host-session operation');
    }
  }

  private async open(peer: string, request: Extract<HostSessionRequest, { op: 'open' }>): Promise<HostOpen> {
    const opened = await this.options.host.open(peer, {
      ...(request.workspace_id !== undefined ? { workspace_id: request.workspace_id } : {}),
      native_session_id: request.native_session_id,
      ...(request.mode ? { mode: request.mode } : {}),
      ...(request.import_after ? { import_after: request.import_after } : {}),
      ...(request.max_entries !== undefined ? { max_entries: request.max_entries } : {})
    });
    return {
      binding_id: opened.session_id,
      workspace_id: opened.workspace_id,
      native_session_id: opened.native_session_id,
      ...(opened.native_head ? { native_head: opened.native_head } : {}),
      imported_through: encodeCheckpoint(opened.imported_through),
      has_more: opened.has_more,
      ...(opened.next_import_after ? { next_import_after: opened.next_import_after } : {}),
      adaptation_complete: opened.adaptation_complete,
      gaps: opened.gaps,
      entries: opened.entries
    };
  }

  private async create(peer: string, request: Extract<HostSessionRequest, { op: 'create' }>): Promise<HostOpen> {
    const opened = await this.options.host.create(peer, {
      workspace_id: request.workspace_id,
      request_id: request.request_id,
      ...(request.profile_json ? { profile_json: request.profile_json } : {})
    });
    return {
      binding_id: opened.session_id,
      workspace_id: opened.workspace_id,
      native_session_id: opened.native_session_id,
      ...(opened.native_head ? { native_head: opened.native_head } : {}),
      imported_through: encodeCheckpoint(opened.imported_through),
      has_more: opened.has_more,
      ...(opened.next_import_after ? { next_import_after: opened.next_import_after } : {}),
      adaptation_complete: opened.adaptation_complete,
      gaps: opened.gaps,
      entries: opened.entries
    };
  }

  private async read(peer: string, request: Extract<HostSessionRequest, { op: 'read' }>): Promise<unknown> {
    const read = await this.options.host.read(
      peer,
      request.session_id,
      request.after_native_position ?? 0,
      request.max_entries ?? 64
    );
    return {
      events: read.events,
      next_native_position: read.next_cursor,
      has_more: read.has_more,
      adaptation_complete: read.adaptation_complete,
      gaps: read.gaps
    };
  }

  private async submit(peer: string, request: Extract<HostSessionRequest, { op: 'submit' | 'submit_attached' }>): Promise<import('./protocol.js').HostSessionResponseMap['submit']> {
    const result = await this.options.host.submit(
      peer,
      request.session_id,
      request.request_id,
      request.prompt,
      request.op === 'submit' ? request.profile_json : undefined,
      request.op === 'submit_attached' ? request.attachments : undefined
    );
    return {
      state: result.state,
      cursor: result.cursor,
      events: result.events,
      gaps: result.gaps,
      ...(result.outcome ? { outcome: result.outcome } : {})
    };
  }

  private async live(peer: string, request: Extract<HostSessionRequest, { op: 'live' }>): Promise<HostLive> {
    return this.options.host.live(
      peer,
      request.session_id,
      request.after_live_checkpoint,
      request.max_frames ?? 64
    );
  }
}

function frame(body: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

function equalToken(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function isLoopback(address: string): boolean {
  const normalized = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
  return normalized === '127.0.0.1' || normalized === '::1' || normalized.startsWith('127.');
}
