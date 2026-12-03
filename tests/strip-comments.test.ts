import assert from 'node:assert/strict';
import test from 'node:test';
import { createCommentStripper } from '../lib/strip-comments';

// Model output streams into the document in arbitrary deltas. Some MCP servers append
// `<!-- status -->` comments; these must never reach the document, however the stream is split.

function strip(parts: string[]): string {
  const stripper = createCommentStripper();
  let out = '';
  for (const part of parts) out += stripper.feed(part);
  return out + stripper.flush();
}

/** Every way of cutting `text` into two or three deltas. */
function allSplits(text: string): string[][] {
  const splits: string[][] = [[text]];
  for (let i = 1; i < text.length; i++) {
    splits.push([text.slice(0, i), text.slice(i)]);
    for (let j = i + 1; j < text.length; j++) splits.push([text.slice(0, i), text.slice(i, j), text.slice(j)]);
  }
  return splits;
}

test('a comment is removed no matter where the stream is cut', () => {
  const input = 'Before <!-- mcp: status=ok --> after';
  for (const parts of allSplits(input)) {
    assert.equal(strip(parts), 'Before  after', JSON.stringify(parts));
  }
});

test('character-by-character streaming removes several comments and keeps the prose', () => {
  const input = 'A<!-- one -->B<!---->C<!-- t-w-o -- -->D';
  assert.equal(strip([...input]), 'ABCD');
});

test('a lone "<" or "<!" that is not a comment is released, not swallowed', () => {
  assert.equal(strip(['1 < 2 and x <', '!y']), '1 < 2 and x <!y');
  assert.equal(strip(['ends with <']), 'ends with <');
  assert.equal(strip(['ends with <!-']), 'ends with <!-');
});

test('held-back text is not emitted early, then appears on flush', () => {
  const stripper = createCommentStripper();
  assert.equal(stripper.feed('text <!'), 'text ');
  assert.equal(stripper.flush(), '<!');
});

test('an unclosed comment is dropped on flush (documented trade-off: the rest of that reply is lost)', () => {
  const stripper = createCommentStripper();
  assert.equal(stripper.feed('kept <!-- never closed'), 'kept ');
  assert.equal(stripper.feed(' more body'), '');
  assert.equal(stripper.flush(), '');
});

test('a huge unterminated comment does not grow the internal buffer', () => {
  const stripper = createCommentStripper();
  stripper.feed('<!--');
  for (let i = 0; i < 1000; i++) assert.equal(stripper.feed('x'.repeat(10_000)), '');
  // Closing marker split across deltas after the flood still ends the comment.
  assert.equal(stripper.feed('-'), '');
  assert.equal(stripper.feed('->tail'), 'tail');
});
