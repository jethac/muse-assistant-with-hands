import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseHandsCalls,
  formatHandsResults,
  formatHandsErrors,
  makeAnchorTag,
} from './contracts.js';

test('parseHandsCalls extracts fenced and unfenced blocks cleanly', () => {
  const md = [
    'Checking files first.',
    '',
    '```xml',
    '<hands_call id="c1">',
    '{"tool": "fs_read", "args": {"path": "README.md"}}',
    '</hands_call>',
    '```',
    '',
    '<hands_call id="c2">',
    '```json',
    '{"tool": "fs_grep", "args": {"pattern": "TODO"}}',
    '```',
    '</hands_call>',
  ].join('\n');

  const parsed = parseHandsCalls(md);
  assert.equal(parsed.prose, 'Checking files first.');
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.calls.length, 2);
  assert.deepEqual(parsed.calls[0], {
    id: 'c1',
    tool: 'fs_read',
    args: { path: 'README.md' },
  });
  assert.deepEqual(parsed.calls[1], {
    id: 'c2',
    tool: 'fs_grep',
    args: { pattern: 'TODO' },
  });
});

test('parseHandsCalls reports malformed JSON as repairable errors', () => {
  const parsed = parseHandsCalls('<hands_call id="bad">{not json}</hands_call>');
  assert.equal(parsed.calls.length, 0);
  assert.equal(parsed.errors.length, 1);
  assert.equal(parsed.errors[0].id, 'bad');
  assert.match(formatHandsErrors(parsed.errors), /<hands_error id="bad">/);
});

test('formatHandsResults and makeAnchorTag produce stable framing', () => {
  const xml = formatHandsResults([
    { id: 'c1', tool: 'fs_read', status: 'ok', output: 'hello', truncated: true },
  ]);
  assert.match(xml, /<hands_result id="c1" tool="fs_read" status="ok" truncated="true">/);
  assert.equal(makeAnchorTag('session/abc-1234567890'), '[T3:sessionabc-1]');
});
