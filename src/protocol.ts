import type { AttemptOutcome, LiveEvent, ProjectedEvent, RequestRecord } from './types.js';

export type HostInputKind = 'command' | 'file' | 'session';

export interface HostInputCandidate {
  id: string;
  label: string;
  description?: string;
}

export type HostSessionRequest =
  | { op: 'host_exchange'; exchange: import('./session-exchange.js').LocalExchange }
  | { op: 'describe' }
  | { op: 'catalog' }
  | { op: 'input_candidates'; session_id: string; kind: HostInputKind; query: string }
  | { op: 'status' }
  | {
      op: 'open';
      workspace_id?: string;
      native_session_id: string;
      mode?: 'read' | 'continue';
      import_after?: string;
      max_entries?: number;
    }
  | {
      op: 'create';
      workspace_id: string;
      request_id: string;
      profile_json?: string;
    }
  | {
      op: 'read';
      session_id: string;
      after_native_position?: number;
      max_entries?: number;
    }
  | {
      op: 'submit';
      session_id: string;
      request_id: string;
      prompt: string;
      profile_json?: string;
    }
  | {
      op: 'submit_attached';
      session_id: string;
      request_id: string;
      prompt: string;
      attachments: readonly import('./attachments.js').AttachedFile[];
    }
  | {
      op: 'live';
      session_id: string;
      after_live_checkpoint?: string;
      max_frames?: number;
    }
  | { op: 'cancel'; session_id: string; attempt_id: string; request_id: string }
  | { op: 'detail'; reference: string; expected_digest?: string }
  | { op: 'lookup'; session_id: string; request_id: string };

export interface HostSessionError {
  code: string;
  message: string;
}

export interface HostDescribeConstraints {
  import: {
    max_entries: number;
    max_bytes: number;
    max_partial_ms: number;
  };
  live: { supported: boolean; mode: 'ephemeral' };
  busy: { behavior: 'reject' };
  cancel: { supported: boolean };
  create_session: { routing: 'explicit_required' };
}

export interface HostDescribe {
  instance_id: string;
  host_ref: string;
  display_name: string;
  operations: string[];
  constraints: HostDescribeConstraints;
}

export interface HostOpen {
  binding_id: string;
  workspace_id: string;
  native_session_id: string;
  native_head?: string;
  imported_through: string;
  has_more: boolean;
  next_import_after?: string;
  adaptation_complete: boolean;
  gaps: string[];
  entries: ProjectedEvent[];
}

export interface HostLiveFrame {
  kind: string;
  attempt_id: string;
  tool_call_id?: string;
  // Opaque checkpoint string on the wire; the numeric sequence stays internal.
  native_checkpoint: string;
  transient: true;
  text?: string;
  status?: string;
  outcome?: AttemptOutcome;
}

export interface HostLive {
  frames: HostLiveFrame[];
  next_live_checkpoint?: string;
  has_more: boolean;
}

export interface HostSessionResponseMap {
  host_exchange: object;
  describe: HostDescribe;
  input_candidates: HostInputCandidate[];
  catalog: {
    workspaces: Array<{
      workspace_id: string;
      title: string;
      can_read: boolean;
      can_continue: boolean;
      can_create: boolean;
    }>;
    sessions: Array<{
      native_session_id: string;
      workspace_id: string;
      title: string;
      busy: boolean;
      created_at: string;
      modified_at: string;
      message_count: number;
    }>;
  };
  open: HostOpen;
  create: HostOpen;
  read: {
    events: ProjectedEvent[];
    next_native_position: number;
    has_more: boolean;
    adaptation_complete: boolean;
    gaps: string[];
  };
  submit: {
    state: RequestRecord['state'];
    cursor: number;
    events: ProjectedEvent[];
    gaps: string[];
    outcome?: AttemptOutcome;
  };
  submit_attached: HostSessionResponseMap['submit'];
  live: HostLive;
  cancel: {
    cancelled: true;
    evidence: { agent_settled_aborted: true; attempt_id: string };
  };
  detail: { reference: string; content: string; digest: string };
  lookup: RequestRecord | null;
  status: AdapterStatus;
}

export type HostSessionResponse =
  | { ok: true; data: unknown }
  | { ok: false; error: HostSessionError };

export interface LocalFrame {
  token: string;
  peer: string;
  request: HostSessionRequest;
}

/**
 * `adapter_lifecycle_v1`: the local Gateway-to-adapter lifecycle contract.
 *
 * A lifecycle frame is informational: it never authenticates either side and
 * never carries a prompt or an attempt. Delivery of `gateway_recovered` is not
 * proof that the Gateway link is usable; the adapter must complete its own
 * token-authenticated handshake before reporting `online`.
 */
export const ADAPTER_LIFECYCLE_V1 = 'adapter_lifecycle_v1';

export const ADAPTER_LIFECYCLE_EVENTS = ['gateway_stopped', 'gateway_recovered'] as const;

export type AdapterLifecycleEvent = (typeof ADAPTER_LIFECYCLE_EVENTS)[number];

export type GatewayLinkState = 'offline' | 'handshaking' | 'online';

export interface AdapterLifecycleMessage {
  /** Contract name; always {@link ADAPTER_LIFECYCLE_V1}. */
  version: string;
  event: AdapterLifecycleEvent;
  gateway_instance: string;
  gateway_endpoint?: string;
  sent_at_unix_ms: number;
}

/** One local lifecycle frame: the existing adapter credential plus one message. */
export interface AdapterLifecycleFrame {
  token: string;
  peer: string;
  lifecycle: AdapterLifecycleMessage;
}

/** Reply to one lifecycle frame. `rehandshake` never means "authenticated". */
export interface AdapterLifecycleAck {
  ok: boolean;
  version: string;
  event: AdapterLifecycleEvent;
  rehandshake: boolean;
}

export interface GatewayLinkStatus {
  /** Peer label of the Gateway that owns this link. */
  peer: string;
  state: GatewayLinkState;
  gateway_instance?: string;
  gateway_endpoint?: string;
  changed_at?: string;
  /** Set only by a token-authenticated exchange, never by a notification. */
  last_authenticated_at?: string;
}

export interface PiRuntimeStatus {
  /** `unavailable` only while the adapter is shutting down. */
  runtime: 'available' | 'unavailable';
  open_sessions: number;
  closing: boolean;
}

/** Read-only adapter diagnostics, served by the local `status` operation. */
export interface AdapterStatus {
  gateway: GatewayLinkStatus;
  pi: PiRuntimeStatus;
}

export function isAdapterLifecycleFrame(value: unknown): value is AdapterLifecycleFrame {
  if (!value || typeof value !== 'object') return false;
  const frame = value as Record<string, unknown>;
  if (typeof frame.token !== 'string' || typeof frame.peer !== 'string') return false;
  const lifecycle = frame.lifecycle;
  if (!lifecycle || typeof lifecycle !== 'object') return false;
  const message = lifecycle as Record<string, unknown>;
  return (
    message.version === ADAPTER_LIFECYCLE_V1 &&
    typeof message.event === 'string' &&
    (ADAPTER_LIFECYCLE_EVENTS as readonly string[]).includes(message.event) &&
    typeof message.gateway_instance === 'string' &&
    typeof message.sent_at_unix_ms === 'number'
  );
}

export type { AttemptOutcome, LiveEvent, ProjectedEvent, RequestRecord };
