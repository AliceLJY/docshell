import assert from 'node:assert/strict';
import test from 'node:test';
import { parseStreamLine } from '../lib/stream-parser';
import { knownBug } from './helpers/known-bug';

// Every stdout line of the claude CLI goes through parseStreamLine inside a stream 'data' handler in
// lib/cc-process.ts, so anything it throws escapes as an uncaught exception in the server process.

const line = (obj: unknown) => JSON.stringify(obj);

test('blank, non-JSON and non-object lines produce no chunks', () => {
  for (const input of ['', '   ', 'not json', '{"type":', '42', '"text"', '[]', 'true']) {
    assert.deepEqual(parseStreamLine(input), [], input);
  }
});

test('text deltas and session ids are extracted from stream events', () => {
  assert.deepEqual(parseStreamLine(line({
    type: 'stream_event', event: { type: 'content_block_delta', delta: { text: '你好' } },
  })), [{ kind: 'text_delta', text: '你好' }]);
  assert.deepEqual(parseStreamLine(line({
    type: 'stream_event', session_id: 's1', event: { type: 'message_start' },
  })), [{ kind: 'session_id', sessionId: 's1' }]);
  // Non-text deltas (e.g. tool input JSON) are not document text.
  assert.deepEqual(parseStreamLine(line({
    type: 'stream_event', event: { type: 'content_block_delta', delta: { partial_json: '{"a"' } },
  })), []);
});

test('one assistant message can yield several tool calls with defaults for missing fields', () => {
  const chunks = parseStreamLine(line({
    type: 'assistant',
    message: { content: [
      { type: 'text', text: 'ignored here' },
      { type: 'tool_use', id: 'a', name: 'Read', input: { file_path: '/x' } },
      { type: 'tool_use' },
    ] },
  }));
  assert.deepEqual(chunks, [
    { kind: 'tool_use', toolId: 'a', name: 'Read', input: { file_path: '/x' } },
    { kind: 'tool_use', toolId: '', name: '', input: {} },
  ]);
});

test('tool results accept string and block-array content', () => {
  const chunks = parseStreamLine(line({
    type: 'user',
    message: { content: [
      { type: 'tool_result', tool_use_id: 'a', content: 'plain' },
      { type: 'tool_result', tool_use_id: 'b', content: [{ type: 'text', text: 'one ' }, { type: 'image' }, { type: 'text', text: 'two' }] },
      { type: 'tool_result', tool_use_id: 'c' },
    ] },
  }));
  assert.deepEqual(chunks, [
    { kind: 'tool_result', toolId: 'a', content: 'plain' },
    { kind: 'tool_result', toolId: 'b', content: 'one two' },
    { kind: 'tool_result', toolId: 'c', content: '' },
  ]);
});

test('results distinguish success from error, with a fallback message', () => {
  assert.deepEqual(parseStreamLine(line({ type: 'result', session_id: 's', result: 'ok' })),
    [{ kind: 'result', sessionId: 's', text: 'ok' }]);
  assert.deepEqual(parseStreamLine(line({ type: 'result', is_error: true, result: 'API Error: 529' })),
    [{ kind: 'error', error: 'API Error: 529' }]);
  assert.deepEqual(parseStreamLine(line({ type: 'result', is_error: true })),
    [{ kind: 'error', error: 'Unknown error' }]);
});

knownBug('a JSON null line is ignored like other malformed lines', () => {
  // JSON.parse('null') succeeds, then `data.type` throws TypeError (lib/stream-parser.ts:42).
  assert.deepEqual(parseStreamLine('null'), []);
});

knownBug('a null entry inside tool_result content does not throw', () => {
  // raw.map((x) => x.text) dereferences null (lib/stream-parser.ts:79).
  const chunks = parseStreamLine(line({
    type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: [null, { text: 'ok' }] }] },
  }));
  assert.deepEqual(chunks, [{ kind: 'tool_result', toolId: 'a', content: 'ok' }]);
});
