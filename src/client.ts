import { connect, type Socket } from 'node:net';
import { HostError } from './errors.js';
import {
  ADAPTER_LIFECYCLE_V1,
  type AdapterLifecycleAck,
  type AdapterLifecycleEvent,
  type HostSessionRequest,
  type HostSessionResponse,
  type HostSessionResponseMap
} from './protocol.js';

export interface HostClientOptions {
  host?: string;
  port: number;
  token: string;
  peer: string;
  timeoutMs?: number;
}

export class PiHostClient {
  private readonly options: Required<Omit<HostClientOptions, 'host'>> & { host: string };

  constructor(options: HostClientOptions) {
    this.options = {
      host: options.host ?? '127.0.0.1',
      port: options.port,
      token: options.token,
      peer: options.peer,
      timeoutMs: options.timeoutMs ?? 90_000
    };
  }

  describe(): Promise<HostSessionResponseMap['describe']> {
    return this.call({ op: 'describe' });
  }

  catalog(): Promise<HostSessionResponseMap['catalog']> {
    return this.call({ op: 'catalog' });
  }

  open(request: Extract<HostSessionRequest, { op: 'open' }>): Promise<HostSessionResponseMap['open']> {
    return this.call(request);
  }

  create(request: Extract<HostSessionRequest, { op: 'create' }>): Promise<HostSessionResponseMap['create']> {
    return this.call(request);
  }

  read(
    sessionId: string,
    afterNativePosition: number,
    maxEntries = 64
  ): Promise<HostSessionResponseMap['read']> {
    return this.call({
      op: 'read',
      session_id: sessionId,
      after_native_position: afterNativePosition,
      max_entries: maxEntries
    });
  }

  submit(
    request: Extract<HostSessionRequest, { op: 'submit' }>
  ): Promise<HostSessionResponseMap['submit']> {
    return this.call(request);
  }

  live(
    sessionId: string,
    afterLiveCheckpoint?: string,
    maxFrames?: number
  ): Promise<HostSessionResponseMap['live']> {
    return this.call({
      op: 'live',
      session_id: sessionId,
      ...(afterLiveCheckpoint !== undefined ? { after_live_checkpoint: afterLiveCheckpoint } : {}),
      ...(maxFrames !== undefined ? { max_frames: maxFrames } : {})
    });
  }

  cancel(
    request: Extract<HostSessionRequest, { op: 'cancel' }>
  ): Promise<HostSessionResponseMap['cancel']> {
    return this.call(request);
  }

  detail(reference: string, expectedDigest?: string): Promise<HostSessionResponseMap['detail']> {
    return this.call({
      op: 'detail',
      reference,
      ...(expectedDigest ? { expected_digest: expectedDigest } : {})
    });
  }

  lookup(sessionId: string, requestId: string): Promise<HostSessionResponseMap['lookup']> {
    return this.call({ op: 'lookup', session_id: sessionId, request_id: requestId });
  }

  /** Read-only adapter diagnostics: Gateway link state and Pi runtime. */
  status(): Promise<HostSessionResponseMap['status']> {
    return this.call({ op: 'status' });
  }

  /**
   * Send one `adapter_lifecycle_v1` frame to a local adapter.
   *
   * This is the Gateway side of the contract: informational only, never an
   * authentication or execution request. The reply is the adapter's ack; a
   * link that does not implement the contract answers with an ordinary RPC
   * error frame, which is reported as `unsupported`.
   */
  lifecycle(
    event: AdapterLifecycleEvent,
    details: { gatewayInstance: string; gatewayEndpoint?: string; now?: number }
  ): Promise<AdapterLifecycleAck | 'unsupported'> {
    return this.exchange(
      {
        token: this.options.token,
        peer: this.options.peer,
        lifecycle: {
          version: ADAPTER_LIFECYCLE_V1,
          event,
          gateway_instance: details.gatewayInstance,
          ...(details.gatewayEndpoint !== undefined
            ? { gateway_endpoint: details.gatewayEndpoint }
            : {}),
          sent_at_unix_ms: details.now ?? Date.now()
        }
      },
      (body) => {
        const parsed = JSON.parse(body.toString('utf8')) as
          | AdapterLifecycleAck
          | { ok: false; error: unknown };
        return parsed.ok === false && 'error' in parsed ? 'unsupported' : (parsed as AdapterLifecycleAck);
      }
    );
  }

  private call<T>(request: HostSessionRequest): Promise<T> {
    return this.exchange(
      { token: this.options.token, peer: this.options.peer, request },
      (body) => this.parseResponse<T>(body)
    );
  }

  private exchange<T>(payload: unknown, resolveBody: (body: Buffer) => T): Promise<T> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: this.options.host, port: this.options.port });
      const chunks: Buffer[] = [];
      let expected: number | undefined;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new HostError('execution_failed', 'local host adapter timed out'));
      }, this.options.timeoutMs);

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        fn();
      };

      socket.on('connect', () => {
        socket.write(frame(payload));
      });
      socket.on('data', (chunk) => {
        chunks.push(chunk);
        if (expected === undefined && total(chunks) >= 4) {
          const all = Buffer.concat(chunks);
          expected = all.readUInt32BE(0);
          chunks.length = 0;
          chunks.push(all.subarray(4));
        }
        if (expected !== undefined && total(chunks) >= expected) {
          const body = Buffer.concat(chunks).subarray(0, expected);
          finish(() => {
            try {
              resolve(resolveBody(body));
            } catch (error) {
              reject(error);
            }
          });
        }
      });
      socket.on('error', (error) => finish(() => reject(error)));
      socket.on('end', () => {
        if (!settled) finish(() => reject(new HostError('gateway_unavailable', 'local adapter closed the link')));
      });
    });
  }

  private parseResponse<T>(body: Buffer): T {
    let response: HostSessionResponse;
    try {
      response = JSON.parse(body.toString('utf8')) as HostSessionResponse;
    } catch {
      throw new HostError('gateway_unavailable', 'local adapter returned invalid JSON');
    }
    if (!response.ok) {
      throw new HostError(response.error.code as HostError['code'], response.error.message);
    }
    return response.data as T;
  }
}

function frame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

function total(chunks: readonly Buffer[]): number {
  return chunks.reduce((sum, chunk) => sum + chunk.length, 0);
}