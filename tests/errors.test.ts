import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toWireCode, type HostErrorCode, type WireErrorCode } from '../src/errors.js';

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

const INTERNAL_CODES: readonly HostErrorCode[] = [
  'authentication',
  'revoked',
  'grant_denied',
  'not_found',
  'conflict',
  'invalid_request',
  'invalid_profile',
  'unsupported_capability',
  'busy',
  'session_busy',
  'session_not_exclusive',
  'adaptation_gap',
  'execution_failed',
  'not_accepted',
  'outcome_unknown',
  'stale_cursor',
  'timeout',
  'disconnected',
  'backpressure',
  'payload_too_large',
  'gateway_unavailable'
];

test('every internal error code maps onto the wire code set', () => {
  for (const code of INTERNAL_CODES) {
    assert.ok(WIRE_CODES.has(toWireCode(code)), `unmapped internal code: ${code}`);
  }
});

test('internal codes collapse onto the frozen wire spellings', () => {
  assert.equal(toWireCode('busy'), 'session_busy');
  assert.equal(toWireCode('session_not_exclusive'), 'session_busy');
  assert.equal(toWireCode('backpressure'), 'session_busy');
  assert.equal(toWireCode('revoked'), 'grant_denied');
  assert.equal(toWireCode('not_accepted'), 'execution_failed');
  assert.equal(toWireCode('invalid_profile'), 'invalid_request');
  assert.equal(toWireCode('adaptation_gap'), 'outcome_unknown');
  assert.equal(toWireCode('timeout'), 'execution_failed');
  assert.equal(toWireCode('disconnected'), 'gateway_unavailable');
});
