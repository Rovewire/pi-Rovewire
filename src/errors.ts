export type HostErrorCode =
  | 'authentication'
  | 'revoked'
  | 'grant_denied'
  | 'not_found'
  | 'conflict'
  | 'invalid_request'
  | 'invalid_profile'
  | 'unsupported_capability'
  | 'busy'
  | 'session_busy'
  | 'session_not_exclusive'
  | 'adaptation_gap'
  | 'execution_failed'
  | 'not_accepted'
  | 'outcome_unknown'
  | 'stale_cursor'
  | 'timeout'
  | 'disconnected'
  | 'backpressure'
  | 'payload_too_large'
  | 'gateway_unavailable';

export type WireErrorCode =
  | 'invalid_request'
  | 'authentication'
  | 'grant_denied'
  | 'not_found'
  | 'conflict'
  | 'session_busy'
  | 'stale_cursor'
  | 'unsupported_capability'
  | 'payload_too_large'
  | 'gateway_unavailable'
  | 'execution_failed'
  | 'outcome_unknown';

const WIRE_CODES: ReadonlySet<WireErrorCode> = new Set([
  'invalid_request',
  'authentication',
  'grant_denied',
  'not_found',
  'conflict',
  'session_busy',
  'stale_cursor',
  'unsupported_capability',
  'payload_too_large',
  'gateway_unavailable',
  'execution_failed',
  'outcome_unknown'
]);

export function toWireCode(code: HostErrorCode): WireErrorCode {
  if (WIRE_CODES.has(code as WireErrorCode)) return code as WireErrorCode;
  switch (code) {
    case 'revoked':
      return 'grant_denied';
    case 'not_accepted':
      return 'execution_failed';
    case 'invalid_profile':
      return 'invalid_request';
    case 'busy':
    case 'session_not_exclusive':
    case 'backpressure':
      return 'session_busy';
    case 'adaptation_gap':
      return 'outcome_unknown';
    case 'timeout':
      return 'execution_failed';
    case 'disconnected':
      return 'gateway_unavailable';
    default:
      return 'execution_failed';
  }
}

export class HostError extends Error {
  readonly code: HostErrorCode;

  constructor(code: HostErrorCode, message: string) {
    super(message);
    this.name = 'HostError';
    this.code = code;
  }
}

export function invalid(message: string): HostError {
  return new HostError('invalid_request', message);
}

export function unsupported(message: string): HostError {
  return new HostError('unsupported_capability', message);
}

export function asHostError(error: unknown): HostError {
  if (error instanceof HostError) return error;
  if (error instanceof Error) return new HostError('execution_failed', error.message);
  return new HostError('execution_failed', String(error));
}
