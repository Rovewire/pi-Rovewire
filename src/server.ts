import { createServer, type Server, type Socket } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { asHostError, HostError } from './errors.js';
import type { PiHostService } from './host.js';
import type { HostSessionRequest, HostSessionResponse, LocalFrame } from './protocol.js';

const MAX_REQUEST = 256 * 1024;
const MAX_RESPONSE = 8 * 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export interface ServerOptions {
  host: PiHostService;
  token: string;
  port?: number;
  address?: string;
}

export class LocalHostServer {  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();

  constructor(private readonly options: ServerOptions) {
    if (!/^[a-f0-9]{64}$/i.test(options.token)) {
      throw new HostError('invalid_request', 'local adapter token must be 64 hex characters');
    }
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
    if (!isLoopbackAddress(info.address)) {
      await this.close();
      throw new HostError(
        'invalid_request',
        `refusing non-loopback bind ${info.address}; remote exposure is unsupported`
      );
    }
    return { address: info.address, port: info.port };
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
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
        // The idle timer protects incomplete requests; a fully framed request may
        // still need a long cold start (for example the first Pi package import).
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
      let frame: LocalFrame;
      try {
        frame = JSON.parse(payload.toString('utf8')) as LocalFrame;
      } catch {
        throw new HostError('invalid_request', 'local request is not valid JSON');
      }
      if (!frame || typeof frame.token !== 'string' || typeof frame.peer !== 'string' || !frame.request) {
        throw new HostError('invalid_request', 'local request is missing token, peer or request');
      }
      if (!equalToken(frame.token, this.options.token)) {
        throw new HostError('authentication', 'local adapter token mismatch');
      }
      const data = await this.dispatch(frame.peer, frame.request);
      this.write(socket, { ok: true, data } satisfies HostSessionResponse);
    } catch (error) {
      const host = asHostError(error);
      this.write(socket, {
        ok: false,
        error: { code: host.code, message: host.message }
      } satisfies HostSessionResponse);
    }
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
      case 'catalog':
        return this.options.host.catalog(peer);
      case 'open':
        return this.options.host.open(peer, {
          workspace_id: request.workspace_id,
          native_session_id: request.native_session_id,
          ...(request.mode ? { mode: request.mode } : {}),
          ...(request.attestation ? { attestation: request.attestation } : {})
        });
      case 'create':
        return this.options.host.create(peer, {
          workspace_id: request.workspace_id,
          request_id: request.request_id,
          ...(request.profile_json ? { profile_json: request.profile_json } : {}),
          ...(request.attestation ? { attestation: request.attestation } : {})
        });
      case 'read':
        return this.options.host.read(peer, request.session_id, request.after, request.max_entries ?? 64);
      case 'submit':
        return this.options.host.submit(
          peer,
          request.session_id,
          request.request_id,
          request.prompt,
          request.profile_json,
          request.attestation
        );
      case 'cancel':
        return this.options.host.cancel(peer, request.session_id, request.attempt_id, request.request_id);
      case 'detail':
        return this.options.host.detail(peer, request.reference, request.expected_digest);
      case 'lookup':
        return this.options.host.lookup(peer, request.session_id, request.request_id);
      default:
        throw new HostError('unsupported_capability', 'unknown local host-session operation');
    }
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

function isLoopbackAddress(address: string): boolean {
  const normalized = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized.startsWith('127.')
  );
}
