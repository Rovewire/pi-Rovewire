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
