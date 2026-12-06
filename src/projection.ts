import { boundedText, canonicalJson, oneLine, safeLabel, sha256Hex } from './canonical.js';
import type {
  AttemptOutcome,
  HostDetail,
  LiveEvent,
  PiEntryMessage,
  PiRpcRecord,
  PiSessionEntry,
  ProjectedEvent,
  RovewireEvent,
  ToolStatus
} from './types.js';

const MAX_EVENT_TEXT = 1024 * 1024;
const MAX_DETAIL_BYTES = 1024 * 1024;
const POSITION_WIDTH = 10_000;

const TERMINAL_STOP_REASONS: ReadonlySet<string> = new Set(['stop', 'length']);
const SKIPPED_MESSAGE_ROLES: ReadonlySet<string> = new Set([
  'system',
  'toolResult',
  'custom',
  'bashExecution',
  'branchSummary',
  'compactionSummary'
]);
const OPTIONAL_ENTRY_TYPES: ReadonlySet<string> = new Set([
  'model_change',
  'thinking_level_change',
  'usage',
  'label',
  'session_info',
  'custom',
  'custom_message',
  'compaction',
  'branch_summary',
  'context_edit'
]);

export interface ProjectionOptions {
  includeUserInput: boolean;
  publishReasoning: boolean;
  settled: boolean;
  outcome?: AttemptOutcome;
  nativeIndex?: ReadonlyMap<string, number>;
}

export interface ProjectionResult {
  events: ProjectedEvent[];
  gaps: string[];
  fatal: boolean;
  leaf_id?: string;
}

interface ToolCall {
  entryIndex: number;
  entryId: string;
  toolCallId: string;
  name: string;
  arguments: unknown;
  stepId: string;
  position: number;
}

interface ToolResult {
  entryIndex: number;
  entryId: string;
  toolCallId: string;
  name: string;
  content: unknown;
  isError: boolean;
}

export function nativeIndexMap(entries: readonly PiSessionEntry[]): Map<string, number> {
  const map = new Map<string, number>();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry && !map.has(entry.id)) map.set(entry.id, index);
  }
  return map;
}

export function selectActiveBranch(
  entries: readonly PiSessionEntry[],
  leafId?: string | null
): PiSessionEntry[] {
  if (entries.length === 0) return [];
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const leaf = (leafId && byId.get(leafId)) || entries[entries.length - 1];
  if (!leaf) return [...entries];
  const chain: PiSessionEntry[] = [];
  const seen = new Set<string>();
  let current: PiSessionEntry | undefined = leaf;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  if (chain.length === 0) return [...entries];
  return chain.reverse();
}

export function projectSession(
  entries: readonly PiSessionEntry[],
  options: Partial<ProjectionOptions> = {}
): ProjectionResult {
  const opts: ProjectionOptions = {
    includeUserInput: true,
    publishReasoning: false,
    settled: true,
    ...options
  };
  const events: ProjectedEvent[] = [];
  const gaps: string[] = [];

  // Durable history is append-only: a later context_edit must never rewrite an
  // already-published entry, so projection keeps the original message content.
  const messageOf = (entry: PiSessionEntry): PiEntryMessage | undefined => entry.message;

  const nativePosition = (entry: PiSessionEntry, index: number): number =>
    (opts.nativeIndex?.get(entry.id) ?? index) * POSITION_WIDTH;

  const push = (position: number, nativeEntryId: string, event: RovewireEvent, detail?: HostDetail) => {
    events.push({
      native_entry_id: nativeEntryId,
      native_position: position,
      event,
      ...(detail ? { detail } : {})
    });
  };

  const toolCalls = new Map<string, ToolCall>();
  const toolResults = new Map<string, ToolResult>();

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry) continue;
    const message = messageOf(entry);
    if (entry.type !== 'message' || !message) continue;
    if (message.role === 'assistant') {
      let sub = 0;
      for (const block of contentBlocks(message)) {
        if (block.type !== 'toolCall' || typeof block.id !== 'string' || !block.id) continue;
        if (toolCalls.has(block.id)) continue;
        toolCalls.set(block.id, {
          entryIndex: index,
          entryId: entry.id,
          toolCallId: block.id,
          name: typeof block.name === 'string' ? block.name : 'unknown',
          arguments: block.arguments,
          stepId: currentStepId(entries, index, messageOf),
          position: nativePosition(entry, index) + 100 + sub
        });
        sub += 1;
      }
    } else if (message.role === 'toolResult') {
      if (!message.toolCallId) {
        gaps.push(`orphan tool result in entry ${entry.id} has no toolCallId`);
        continue;
      }
      if (toolResults.has(message.toolCallId)) continue;
      toolResults.set(message.toolCallId, {
        entryIndex: index,
        entryId: entry.id,
        toolCallId: message.toolCallId,
        name: message.toolName ?? 'unknown',
        content: message.content,
        isError: message.isError === true
      });
    }
  }

  const outcome =
    opts.outcome ?? (opts.settled ? deriveOutcome(entries, messageOf) : undefined);

  let stepId: string | undefined;
  let stepOpen = false;
  let stepHasAssistant = false;
  let stepSucceeded = false;
  let stepMaxPosition = 0;
  let fatal = false;
  const emittedToolCalls = new Set<string>();

  const closeStep = () => {
    if (stepId && stepOpen && stepSucceeded) {
      push(stepMaxPosition + 1, `${stepId}:completed`, {
        type: 'step_state',
        step_id: stepId,
        state: 'completed'
      });
    }
    stepOpen = false;
    stepHasAssistant = false;
    stepSucceeded = false;
    stepMaxPosition = 0;
  };

  for (let index = 0; index < entries.length && !fatal; index += 1) {
    const entry = entries[index];
    if (!entry) continue;
    const position = nativePosition(entry, index);
    const message = messageOf(entry);

    if (entry.type === 'message' && message?.role === 'user') {
      if (stepOpen) closeStep();
      stepId = `pi-step-${safeLabel(entry.id)}`;
      stepOpen = true;
      stepMaxPosition = position + 2;
      if (opts.includeUserInput) {
        const text = messageText(message);
        if (text) {
          if (Buffer.byteLength(text, 'utf8') > MAX_EVENT_TEXT) {
            gaps.push(`user input ${entry.id} exceeds the event text limit and was truncated`);
          }
          push(position + 1, `${entry.id}:user`, {
            type: 'user_input',
            text: boundedText(text, MAX_EVENT_TEXT)
          });
        }
      }
      push(position + 2, `${stepId}:started`, {
        type: 'step_state',
        step_id: stepId,
        state: 'started'
      });
      continue;
    }

    if (entry.type !== 'message') {
      const beforeEvents = events.length;
      if (projectNonMessage(entry, position, push, gaps)) {
        fatal = true;
        push(position + 999, `${entry.id}:gap`, {
          type: 'adaptation_gap',
          reason: gaps.at(-1) ?? 'unknown required native entry'
        });
      }
      if (events.length > beforeEvents && stepOpen) {
        stepMaxPosition = Math.max(stepMaxPosition, position + 999);
      }
      continue;
    }

    if (!message) continue;

    if (message.role === 'assistant' || message.role === 'toolResult') {
      if (stepOpen) stepMaxPosition = Math.max(stepMaxPosition, position + 999);
    }

    if (SKIPPED_MESSAGE_ROLES.has(message.role)) {
      continue;
    }

    if (message.role === 'assistant') {
      stepHasAssistant = true;
      const text = messageText(message);
      if (text) {
        if (Buffer.byteLength(text, 'utf8') > MAX_EVENT_TEXT) {
          gaps.push(`assistant output ${entry.id} exceeds the event text limit and was truncated`);
        }
        push(position + 3, `${entry.id}:output`, {
          type: 'agent_output',
          text: boundedText(text, MAX_EVENT_TEXT)
        });
      }
      if (opts.publishReasoning) {
        const thinking = thinkingText(message);
        if (thinking) {
          if (Buffer.byteLength(thinking, 'utf8') > MAX_EVENT_TEXT) {
            gaps.push(`reasoning in ${entry.id} exceeds the event text limit and was truncated`);
          }
          push(position + 4, `${entry.id}:thinking`, {
            type: 'reasoning_text',
            text: boundedText(thinking, MAX_EVENT_TEXT)
          });
        }
      }
      if (TERMINAL_STOP_REASONS.has(message.stopReason ?? '')) stepSucceeded = true;
      for (const block of contentBlocks(message)) {
        if (block.type !== 'toolCall' || typeof block.id !== 'string' || !block.id) continue;
        if (emittedToolCalls.has(block.id)) continue;
        const call = toolCalls.get(block.id);
        if (!call) {
          gaps.push(`tool call ${safeLabel(block.id)} lacks its call record`);
          continue;
        }
        emittedToolCalls.add(block.id);
        const result = toolResults.get(block.id);
        // While a call is unresolved, only the live tool_started hint exists.
        // Durable history gets exactly one event, at the result entry, so a
        // reader past the call position still receives the terminal state.
        if (!result && !opts.settled) continue;
        const status: ToolStatus = result
          ? result.isError
            ? 'failed'
            : 'completed'
          : outcome === 'cancelled'
            ? 'cancelled'
            : 'failed';
        const name = safeLabel(call.name || 'tool');
        const detail = detailFor(call.arguments, result?.content);
        if (detail.tooLarge) gaps.push(`tool detail for ${name} exceeds the byte limit`);
        const resultEntry = result ? entries[result.entryIndex] : undefined;
        const position =
          result && resultEntry
            ? nativePosition(resultEntry, result.entryIndex) + 100
            : call.position;
        push(
          position,
          `${call.entryId}:tool:${call.toolCallId}`,
          {
            type: 'tool_call',
            tool_call_id: call.toolCallId,
            name: call.name || 'unknown',
            status,
            summary: oneLine(`Tool call ${name}: ${status}`),
            step_id: call.stepId,
            ...(detail.detail ? { detail_ref: detail.detail.reference } : {})
          },
          detail.detail
        );
      }
      continue;
    }

    const reason = `unsupported message role in entry ${entry.id}`;
    gaps.push(reason);
    fatal = true;
    push(position + 999, `${entry.id}:gap`, { type: 'adaptation_gap', reason });
  }

  if (stepOpen && opts.settled && !fatal && stepHasAssistant) closeStep();

  events.sort((left, right) => left.native_position - right.native_position);
  return { events, gaps, fatal };
}

function projectNonMessage(
  entry: PiSessionEntry,
  position: number,
  push: (position: number, id: string, event: RovewireEvent, detail?: HostDetail) => void,
  gaps: string[]
): boolean {
  switch (entry.type) {
    case 'compaction':
      push(position + 5, `${entry.id}:compaction`, {
        type: 'host_event',
        host: 'pi',
        event: 'pi.compaction.v1',
        summary: {
          tokensBefore: typeof entry.tokensBefore === 'number' ? entry.tokensBefore : undefined,
          hasSummary: typeof entry.summary === 'string' && entry.summary.length > 0
        },
        render_hint: 'notice'
      });
      return false;
    case 'branch_summary':
      push(position + 5, `${entry.id}:branch`, {
        type: 'host_event',
        host: 'pi',
        event: 'pi.branch_summary.v1',
        summary: { hasSummary: typeof entry.summary === 'string' && entry.summary.length > 0 },
        render_hint: 'notice'
      });
      return false;
    case 'context_edit': {
      const replacement = entry.replacement as { content?: unknown } | null | undefined;
      push(position + 5, `${entry.id}:context_edit`, {
        type: 'host_event',
        host: 'pi',
        event: 'pi.context_edit.v1',
        summary: {
          target: typeof entry.targetId === 'string' ? safeLabel(entry.targetId) : undefined,
          omitted: replacement === null,
          replaced: replacement !== null && replacement !== undefined
        },
        render_hint: 'notice'
      });
      return false;
    }
    default:
      if (OPTIONAL_ENTRY_TYPES.has(entry.type)) return false;
      gaps.push(`unknown required native entry type: ${safeLabel(entry.type)}`);
      return true;
  }
}

export function inferSettled(
  entries: readonly PiSessionEntry[],
  messageOf: (entry: PiSessionEntry) => PiEntryMessage | undefined = (entry) => entry.message
): boolean {
  let last: PiEntryMessage | undefined;
  const callIds = new Set<string>();
  const resultIds = new Set<string>();
  for (const entry of entries) {
    const message = messageOf(entry);
    if (!message) continue;
    last = message;
    if (message.role === 'assistant') {
      for (const block of contentBlocks(message)) {
        if (block.type === 'toolCall' && typeof block.id === 'string') callIds.add(block.id);
      }
    } else if (message.role === 'toolResult' && message.toolCallId) {
      resultIds.add(message.toolCallId);
    }
  }
  if (!last || last.role !== 'assistant') return false;
  if (!['stop', 'length', 'error', 'aborted'].includes(last.stopReason ?? '')) return false;
  // Aborted/errored runs are terminal even when Pi did not append a result for
  // an in-flight tool. Treating them as unsettled would hide the cancelled tool
  // event from history while submit still reports it.
  if (last.stopReason === 'error' || last.stopReason === 'aborted') return true;
  for (const id of callIds) {
    if (!resultIds.has(id)) return false;
  }
  return true;
}

export function deriveOutcome(  entries: readonly PiSessionEntry[],
  messageOf: (entry: PiSessionEntry) => PiEntryMessage | undefined = (entry) => entry.message
): AttemptOutcome {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry || entry.type !== 'message') continue;
    const message = messageOf(entry);
    if (!message || message.role !== 'assistant') continue;
    return terminalOutcome(false, message.stopReason, message.stopReason === 'error');
  }
  return 'outcome_unknown';
}

function currentStepId(
  entries: readonly PiSessionEntry[],
  index: number,
  messageOf: (entry: PiSessionEntry) => PiEntryMessage | undefined
): string {
  for (let cursor = index; cursor >= 0; cursor -= 1) {
    const candidate = entries[cursor];
    if (candidate?.type === 'message' && messageOf(candidate)?.role === 'user') {
      return `pi-step-${safeLabel(candidate.id)}`;
    }
  }
  return `pi-step-${safeLabel(entries[index]?.id ?? 'root')}`;
}

function contentBlocks(message: PiEntryMessage): Array<Record<string, unknown>> {
  if (!Array.isArray(message.content)) return [];
  return message.content.filter((block): block is Record<string, unknown> =>
    Boolean(block) && typeof block === 'object'
  );
}

function messageText(message: PiEntryMessage): string {
  if (typeof message.content === 'string') return message.content;
  return contentBlocks(message)
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)
    .join('\n');
}

function thinkingText(message: PiEntryMessage): string {
  return contentBlocks(message)
    .filter((block) => block.type === 'thinking' && typeof block.thinking === 'string')
    .map((block) => block.thinking as string)
    .join('\n');
}

function detailFor(
  args: unknown,
  result: unknown
): { detail?: HostDetail; tooLarge: boolean } {
  const content = canonicalJson({ arguments: args, result });
  if (Buffer.byteLength(content, 'utf8') > MAX_DETAIL_BYTES) return { tooLarge: true };
  return {
    detail: { reference: `sha256/${sha256Hex(content)}`, content },
    tooLarge: false
  };
}

export function terminalOutcome(
  aborted: boolean,
  stopReason: string | undefined,
  sawError: boolean
): AttemptOutcome {
  if (aborted || stopReason === 'aborted') return 'cancelled';
  if (sawError || stopReason === 'error') return 'failed';
  if (stopReason === 'stop' || stopReason === 'length') return 'completed';
  return 'outcome_unknown';
}

export function projectLive(
  record: PiRpcRecord,
  at = Date.now(),
  options: { publishReasoning?: boolean } = {}
): LiveEvent | null {
  switch (record.type) {
    case 'message_update': {
      const update = record.assistantMessageEvent as Record<string, unknown> | undefined;
      if (!update) return null;
      if (update.type === 'text_delta' && typeof update.delta === 'string') {
        return { type: 'message_delta', at, text: boundedText(update.delta, MAX_EVENT_TEXT) };
      }
      if (options.publishReasoning && update.type === 'thinking_delta' && typeof update.delta === 'string') {
        return {
          type: 'thinking_delta',
          at,
          text: boundedText(update.delta, MAX_EVENT_TEXT)
        };
      }
      return null;
    }
    case 'tool_execution_start':
      return {
        type: 'tool_started',
        at,
        ...(typeof record.toolCallId === 'string' ? { tool_call_id: record.toolCallId } : {}),
        ...(typeof record.toolName === 'string' ? { name: record.toolName } : {}),
        status: 'running'
      };
    case 'tool_execution_update':
      return {
        type: 'tool_updated',
        at,
        ...(typeof record.toolCallId === 'string' ? { tool_call_id: record.toolCallId } : {}),
        ...(typeof record.toolName === 'string' ? { name: record.toolName } : {}),
        status: 'running'
      };
    case 'tool_execution_end':
      return {
        type: 'tool_finished',
        at,
        ...(typeof record.toolCallId === 'string' ? { tool_call_id: record.toolCallId } : {}),
        ...(typeof record.toolName === 'string' ? { name: record.toolName } : {}),
        status: record.isError === true ? 'failed' : 'completed'
      };
    case 'agent_start':
      return { type: 'run_started', at };
    case 'agent_settled':
      return {
        type: 'run_finished',
        at,
        outcome: record.aborted === true ? 'cancelled' : 'completed'
      };
    case 'compaction_start':
      return { type: 'compaction', at, reason: 'started' };
    case 'compaction_end':
      return {
        type: 'compaction',
        at,
        reason:
          record.aborted === true
            ? 'aborted'
            : typeof record.errorMessage === 'string'
              ? 'failed'
              : 'ended'
      };
    case 'auto_retry_start':
      return { type: 'retry', at, reason: 'started' };
    case 'auto_retry_end':
      return {
        type: 'retry',
        at,
        reason: record.success === false ? 'failed' : 'ended'
      };
    case 'extension_error':
      return { type: 'error', at, text: 'Pi extension reported an error' };
    default:
      return null;
  }
}