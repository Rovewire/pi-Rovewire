import type { LeaseAttestation } from './lease.js';
import type { AttemptOutcome, LiveEvent, ProjectedEvent, RequestRecord } from './types.js';

export type HostSessionRequest =
  | { op: 'catalog' }
  | {
      op: 'open';
      workspace_id: string;
      native_session_id: string;
      mode?: 'read' | 'write';
      attestation?: LeaseAttestation;
    }
  | {
      op: 'create';
      workspace_id: string;
      request_id: string;
      profile_json?: string;
      attestation?: LeaseAttestation;
    }
  | { op: 'read'; session_id: string; after: number; max_entries?: number }
  | {
      op: 'submit';
      session_id: string;
      request_id: string;
      prompt: string;
      profile_json?: string;
      attestation?: LeaseAttestation;
    }
  | { op: 'cancel'; session_id: string; attempt_id: string; request_id: string }
  | { op: 'detail'; reference: string; expected_digest?: string }
  | { op: 'lookup'; session_id: string; request_id: string };

export interface HostSessionError {
  code: string;
  message: string;
}

export interface HostSessionResponseMap {
  catalog: {
    workspaces: Array<{ workspace_id: string; title: string; can_create: boolean }>;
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
  open: {
    session_id: string;
    workspace_id: string;
    native_session_id: string;
    created_at: string;
    busy: boolean;
    cursor: number;
  };
  create: {
    session_id: string;
    workspace_id: string;
    native_session_id: string;
    created_at: string;
    busy: boolean;
    cursor: number;
  };
  read: {
    events: ProjectedEvent[];
    live: LiveEvent[];
    gaps: string[];
    next_cursor: number;
    latest_cursor: number;
    has_more: boolean;
    busy: boolean;
    adaptation_complete: boolean;
    native_session_id: string;
    workspace_id: string;
  };
  submit: {
    task_id: string;
    attempt_id: string;
    state: RequestRecord['state'];
    cursor: number;
    events: ProjectedEvent[];
    gaps: string[];
    outcome?: AttemptOutcome;
  };
  cancel: {
    cancelled: true;
    evidence: { agent_settled_aborted: true; attempt_id: string };
  };
  detail: { reference: string; content: string };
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
