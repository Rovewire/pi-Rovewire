import {
  ADAPTER_LIFECYCLE_V1,
  type AdapterLifecycleAck,
  type AdapterLifecycleEvent,
  type AdapterLifecycleFrame,
  type GatewayLinkStatus
} from './protocol.js';

export interface GatewayLinkMonitorOptions {
  now?: () => Date;
  /**
   * How long a recovered link may stay in `handshaking` before it is reported
   * offline again. A recovery notification is not authentication, so a link
   * that never completes the token handshake must not look healthy forever.
   */
  handshakeTimeoutMs?: number;
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000;

/**
 * Tracks the single logical Gateway link.
 *
 * The local adapter protocol handles one request per TCP connection, so there
 * is no socket to hold open. "The connection" is therefore the link state:
 * `gateway_stopped` marks it offline and refuses further requests; it must not
 * reconnect on its own. A `gateway_recovered` notification moves the link to
 * `handshaking`, and only a later request that passes the existing 64-hex
 * token check completes the handshake and reports `online`.
 *
 * An old Gateway never sends either message. Its first authenticated request
 * creates an `online` link, so behavior is unchanged. Nothing here touches a
 * Pi runtime, the journal, or the outbox.
 */
export class GatewayLinkMonitor {
  private state: GatewayLinkStatus['state'] = 'offline';
  /** True only after `gateway_stopped` or a failed recovered handshake. */
  private stopped = false;
  private gatewayInstance: string | undefined;
  private gatewayEndpoint: string | undefined;
  private peer: string | undefined;
  private changedAt: string;
  private lastAuthenticatedAt: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly now: () => Date;
  private readonly handshakeTimeoutMs: number;
  private closed = false;

  constructor(options: GatewayLinkMonitorOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.changedAt = this.now().toISOString();
  }

  /** Apply one token-checked lifecycle frame and build the ack. */
  observe(frame: AdapterLifecycleFrame): AdapterLifecycleAck {
    const message = frame.lifecycle;
    this.peer = frame.peer;
    this.gatewayInstance = message.gateway_instance;
    this.gatewayEndpoint = message.gateway_endpoint;
    if (message.event === 'gateway_stopped') {
      // The old connection is gone. Refuse requests; do not reconnect.
      this.stopped = true;
      this.transition('offline');
    } else {
      // Recovery is informational. The link only becomes online after a
      // token-authenticated exchange, never because this frame arrived.
      this.stopped = false;
      this.transition('handshaking');
      this.armHandshakeTimeout();
    }
    return {
      ok: true,
      version: ADAPTER_LIFECYCLE_V1,
      event: message.event,
      // The adapter re-handshakes on the next authenticated exchange. This
      // flag is not an authentication result.
      rehandshake: message.event === 'gateway_recovered'
    };
  }

  /** Reject a lifecycle frame whose token failed validation. */
  reject(event: AdapterLifecycleEvent): AdapterLifecycleAck {
    // A rejected notification must never lift an existing offline state.
    return { ok: false, version: ADAPTER_LIFECYCLE_V1, event, rehandshake: false };
  }

  /**
   * Admit one non-status request after its token has been checked. Returns
   * false only on a link that received `gateway_stopped` or whose recovery
   * handshake failed. A valid token completes a pending handshake.
   */
  admit(peer: string): boolean {
    if (this.state === 'offline' && this.stopped) return false;
    if (this.state !== 'online') {
      this.peer = peer;
      this.transition('online');
      this.lastAuthenticatedAt = this.changedAt;
    }
    return true;
  }

  /** An authentication failure during a recovered handshake keeps it offline. */
  authenticationFailed(): void {
    if (this.state !== 'handshaking') return;
    this.stopped = true;
    this.transition('offline');
  }

  status(): GatewayLinkStatus {
    return {
      peer: this.peer ?? '',
      state: this.state,
      ...(this.gatewayInstance !== undefined
        ? { gateway_instance: this.gatewayInstance }
        : {}),
      ...(this.gatewayEndpoint !== undefined
        ? { gateway_endpoint: this.gatewayEndpoint }
        : {}),
      changed_at: this.changedAt,
      ...(this.lastAuthenticatedAt !== undefined
        ? { last_authenticated_at: this.lastAuthenticatedAt }
        : {})
    };
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private transition(state: GatewayLinkStatus['state']): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.state = state;
    this.changedAt = this.now().toISOString();
  }

  private armHandshakeTimeout(): void {
    if (this.handshakeTimeoutMs <= 0 || this.closed) return;
    this.timer = setTimeout(() => {
      if (this.state === 'handshaking') {
        // A recovery that never completed a token handshake is not online, but
        // an idle adapter must stay reachable: the next legitimate
        // token-authenticated exchange still completes the handshake. Only an
        // explicit `gateway_stopped` or a failed authentication keeps the link
        // closed.
        this.state = 'offline';
        this.changedAt = this.now().toISOString();
      }
      this.timer = undefined;
    }, this.handshakeTimeoutMs);
    this.timer.unref?.();
  }
}
