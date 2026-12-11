export type ThinkingLevel =
  | 'off'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export type ToolStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export type AttemptOutcome =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'outcome_unknown';

export interface PiModelProfile {
  provider: string;
  id: string;
}

export interface PiAgentProfile {
  schema: 'rovewire.agent-profile.v1';
  workspace_id: string;
  model?: PiModelProfile;
  thinking?: ThinkingLevel;
  tools?: string[];
  mcp?: 'disabled';
  approval_policy?: 'never';
  streaming?: 'final_only';
  extensions?: Record<string, unknown>;
}

export interface PiSessionSummary {
  native_session_id: string;
  workspace_id: string;
  title: string;
  busy: boolean;
  created_at: string;
  modified_at: string;
  message_count: number;
}

export interface PiWorkspaceSummary {
  workspace_id: string;
  title: string;
  can_read: boolean;
  can_continue: boolean;
  can_create: boolean;
}

export interface Catalog {
  workspaces: PiWorkspaceSummary[];
  sessions: PiSessionSummary[];
}

export interface HostDetail {
  reference: string;
  content: string;
}

export type RovewireEvent =
  | { type: 'user_input'; text: string }
  | { type: 'agent_output'; text: string }
  | { type: 'reasoning_text'; text: string }
  | { type: 'step_state'; step_id: string; state: 'started' | 'completed' }
  | {
      type: 'tool_call';
      tool_call_id: string;
      step_id: string;
      name: string;
      status: ToolStatus;
      summary: string;
      arguments?: unknown;
      result?: unknown;
      detail_ref?: string;
    }
  | {
      type: 'host_event';
      host: 'pi';
      event: string;
      summary?: unknown;
      detail_ref?: string;
      render_hint?: 'notice' | 'omit';
    }
  | { type: 'adaptation_gap'; reason: string }
  | { type: 'terminal'; outcome: AttemptOutcome };

export interface ProjectedEvent {
  native_entry_id: string;
  native_position: number;
  event: RovewireEvent;
  detail?: HostDetail;
}

export interface LiveEvent {
  type:
    | 'message_delta'
    | 'thinking_delta'
    | 'tool_started'
    | 'tool_updated'
    | 'tool_finished'
    | 'run_started'
    | 'run_finished'
    | 'compaction'
    | 'retry'
    | 'abort'
    | 'error';
  at: number;
  text?: string;
  tool_call_id?: string;
  name?: string;
  status?: ToolStatus;
  reason?: string;
  outcome?: AttemptOutcome;
}

export interface PiSessionState {
  session_id: string;
  session_file?: string;
  session_name?: string;
  is_streaming: boolean;
  is_compacting: boolean;
  message_count: number;
  pending_message_count: number;
  provider?: string;
  model?: string;
  thinking_level?: ThinkingLevel;
}

export interface PiEntryMessage {
  role:
    | 'system'
    | 'user'
    | 'assistant'
    | 'toolResult'
    | 'custom'
    | 'bashExecution'
    | 'branchSummary'
    | 'compactionSummary';
  content?: string | Array<Record<string, unknown>>;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  stopReason?: string;
  timestamp?: number;
  command?: string;
  output?: string;
  exitCode?: number | null;
  cancelled?: boolean;
  truncated?: boolean;
  summary?: string;
}

export interface PiSessionEntry {
  type: string;
  id: string;
  parentId?: string | null;
  timestamp?: string;
  message?: PiEntryMessage;
  summary?: string;
  firstKeptEntryId?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: ThinkingLevel;
  name?: string;
  customType?: string;
  display?: boolean;
  [key: string]: unknown;
}

export interface PiSessionFile {
  header: {
    type: 'session';
    version: number;
    id: string;
    timestamp: string;
    cwd: string;
    parentSession?: string;
  };
  entries: PiSessionEntry[];
}

export interface PiRpcRecord {
  type: string;
  id?: string;
  [key: string]: unknown;
}

export interface PiRpcResponse extends PiRpcRecord {
  type: 'response';
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface RequestRecord {
  request_id: string;
  requester: string;
  session_id: string;
  native_session_id: string;
  fingerprint: string;
  prompt: string;
  profile_digest?: string;
  state: 'accepted' | 'running' | 'completed' | 'failed' | 'cancelled' | 'outcome_unknown';
  task_id?: string;
  attempt_id?: string;
  // Native entry ID that was the active leaf before the prompt was accepted.
  // Local recovery narrows its receipt scan to entries after this position.
  baseline_entry_id?: string;
  command_result?: ProjectedEvent;
  // Native position the attempt reached, so a Gateway can resume reading without
  // re-prompting after a crash.
  cursor?: number;
  created_at: string;
  updated_at: string;
}
