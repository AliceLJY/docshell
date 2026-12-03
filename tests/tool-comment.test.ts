import assert from 'node:assert/strict';
import test from 'node:test';
import { toolToDocEvents } from '../lib/tool-comment';
import { knownBug } from './helpers/known-bug';

// Tool calls chosen by the model become document events: Edit/Write show as tracked revisions,
// everything else as a short margin comment. Inputs are model-controlled and may be any shape.

test('Edit and Write become revisions with a shortened path', () => {
  assert.deepEqual(toolToDocEvents('e1', 'Edit', { file_path: '/Users/a/project/src/app.ts', old_string: 'x', new_string: 'y' }),
    [{ type: 'revision_diff', toolId: 'e1', file: '…/src/app.ts', before: 'x', after: 'y' }]);
  assert.deepEqual(toolToDocEvents('w1', 'Write', { file_path: 'notes.md', content: '# hi' }),
    [{ type: 'revision_diff', toolId: 'w1', file: 'notes.md', before: '', after: '# hi' }]);
});

test('an Edit with a malformed input degrades to a comment instead of a broken revision', () => {
  const [event] = toolToDocEvents('e2', 'Edit', { file_path: '/a', old_string: 'x', new_string: 42 });
  assert.equal(event.type, 'comment_tool');
});

test('long commands are truncated in the summary but kept whole in the detail', () => {
  const command = `echo ${'a'.repeat(100)}`;
  const [event] = toolToDocEvents('b1', 'Bash', { command });
  assert.equal(event.type, 'comment_tool');
  if (event.type !== 'comment_tool') return;
  assert.equal(event.summary.length, 61);
  assert.ok(event.summary.endsWith('…'));
  assert.ok(event.detail.includes(command));
});

test('unknown tools and non-string inputs never throw', () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  for (const [name, input] of [
    ['mcp__x__y', { nested: { deep: [1, 2, 3] } }],
    ['Read', { file_path: 123 }],
    ['Grep', {}],
    ['WebFetch', { url: null, query: undefined }],
    ['Odd', circular],
  ] as Array<[string, Record<string, unknown>]>) {
    const [event] = toolToDocEvents('t', name, input);
    assert.equal(event.type, 'comment_tool', name);
  }
});

knownBug('summary truncation does not cut an emoji in half', () => {
  // truncate() slices UTF-16 code units (lib/tool-comment.ts:49); a surrogate pair at the cut leaves
  // a lone surrogate that the browser renders as a replacement character.
  const [event] = toolToDocEvents('b', 'Bash', { command: `${'a'.repeat(59)}😀 tail` });
  const summary = event.type === 'comment_tool' ? event.summary : '';
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(summary), false);
});
