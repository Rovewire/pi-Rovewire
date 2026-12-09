import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeTitle } from '../src/pi/discovery.js';

test('sanitizes absolute paths from catalog titles', () => {
  const cases = [
    '/data/customer-secrets/dump.txt',
    '/etc/passwd',
    '/workspace/acme/payroll.csv',
    'C:\\Users\\alice\\secret.txt',
    'C:/Users/alice/secret.txt',
    '~/private/notes.md',
    '\\\\server\\share\\secret.txt'
  ];
  for (const value of cases) {
    assert.equal(sanitizeTitle(`see ${value}`).includes(value), false, value);
  }
});

test('keeps ordinary text and URLs readable', () => {
  assert.equal(sanitizeTitle('fix the parser bug'), 'fix the parser bug');
  assert.equal(sanitizeTitle('https://example.com/docs'), 'https://example.com/docs');
});
