import assert from 'node:assert/strict';
import test from 'node:test';
import { FAKE_EVENTS, installFakeClaude } from './helpers/fake-claude';

// MAX_PROCESSES is read once when lib/cc-process.ts loads, and node:test runs each file in its own
// process, so this file sets the cap before importing the module.
process.env.DOCSHELL_MAX_PROCESSES = '1';

test('the process cap never interrupts an active turn, and evicts only idle documents', async () => {
  const { runTurn, warmUp, shutdownAllProcesses } = await import('../lib/cc-process');
  const fake = await installFakeClaude(FAKE_EVENTS + `
    onLine((text) => {
      emit({ type: 'system', session_id: 'sess-' + text });
      const wait = text === 'slow' ? 300 : 10;
      later(wait, () => { say('reply:' + text); done('sess-' + text); });
    });
  `);
  try {
    let slowFinished = false;
    const slow = runTurn({ conversationId: 'doc-a', prompt: 'slow', onChunk: () => {} })
      .then((r) => { slowFinished = true; return r; });
    slow.catch(() => {}); // a failure is asserted below; never leave it unhandled
    await new Promise((r) => setTimeout(r, 100));

    // doc-a is mid-turn: a second document must be refused, not allowed to kill doc-a.
    await assert.rejects(
      runTurn({ conversationId: 'doc-b', prompt: 'fast', onChunk: () => {} }),
      /capacity reached \(1 active conversations\)/,
    );
    // Warm-up never evicts anything either.
    warmUp('doc-c');

    const slowResult = await slow;
    assert.equal(slowFinished, true);
    assert.equal(slowResult.sessionId, 'sess-slow');

    // doc-a is idle now, so a real turn on doc-b may evict it.
    let text = '';
    await runTurn({
      conversationId: 'doc-b',
      prompt: 'fast',
      onChunk: (c) => { if (c.kind === 'text_delta') text += c.text; },
    });
    assert.equal(text, 'reply:fast');
    assert.equal((await fake.invocations()).length, 2, 'refused turn and skipped warm-up spawned nothing');
  } finally {
    shutdownAllProcesses();
    await fake.restore();
    delete process.env.DOCSHELL_MAX_PROCESSES;
  }
});
