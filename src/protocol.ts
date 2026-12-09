import type { AttemptOutcome, LiveEvent, ProjectedEvent, RequestRecord } from './types.js';

export type HostSessionRequest =
  | { op: 'describe' }
  | { op: 'catalog' }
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
  native_head: string;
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
  describe: HostDescribe;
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
  live: HostLive;
  cancel: {
    cancelled: true;
    evidence: { agent_settled_aborted: true; attempt_id: string };
  };
  detail: { reference: string; content: string; digest: string };
  lookup: RequestRecord | null;
}

export type HostSessionResponse =
  | { ok: true; data: unknown }
  | { ok: false; error: HostSessionError };

export interface LocalFrame {
  token: string;
  peer: string;
  request: HostSessionRequest;
}

export type { AttemptOutcome, LiveEvent, ProjectedEvent, RequestRecord };