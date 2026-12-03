import assert from 'node:assert/strict';
import test from 'node:test';
import { runTurn, shutdownAllProcesses } from '../lib/cc-process';
import type { ParsedChunk } from '../lib/stream-parser';
import { FAKE_EVENTS, installFakeClaude } from './helpers/fake-claude';
import { knownBug } from './helpers/known-bug';

// The resume protocol is the riskiest state machine in DocShell: after a server restart claude first
// runs a synthetic "Continue from where you left off" turn that must be swallowed whole, and only the
// real reply may reach the document. These tests drive lib/cc-process.ts against a scripted `claude`.

function collect() {
  const chunks: ParsedChunk[] = [];
  return {
    chunks,
    onChunk: (c: ParsedChunk) => { chunks.push(c); },
    text: () => chunks.filter((c) => c.kind === 'text_delta').map((c) => c.text).join(''),
  };
}

async function withFake(scenario: string, run: (fake: Awaited<ReturnType<typeof installFakeClaude>>) => Promise<void>) {
  const fake = await installFakeClaude(FAKE_EVENTS + scenario);
  try {
    await run(fake);
  } finally {
    shutdownAllProcesses();
    await fake.restore();
  }
}

test('resume swallows the synthetic turn and only forwards the real reply', async () => {
  await withFake(`
    onLine((text, i) => {
      const sid = resumed || 'fresh';
      if (resumed && i === 0) {
        say('SYNTHETIC-LEAK');
        emit({ type: 'system', session_id: sid });
        done(sid, 'synthetic');
      }
      say('reply:' + text);
      done(sid, 'real');
    });
  `, async (fake) => {
    const sink = collect();
    const result = await runTurn({
      conversationId: 'resume-swallow',
      prompt: 'hello',
      resumeSessionId: 'sess-1',
      onChunk: sink.onChunk,
    });
    assert.equal(result.sessionId, 'sess-1');
    assert.equal(sink.text(), 'reply:hello');
    assert.equal(sink.text().includes('SYNTHETIC'), false);
    const invocations = await fake.invocations();
    assert.equal(invocations.length, 1);
    assert.deepEqual(invocations[0].slice(0, 2), ['--resume', 'sess-1']);
  });
});

test('a fatal resume error falls back to a fresh session and says so before the reply', async () => {
  await withFake(`
    onLine((text, i) => {
      if (resumed) { fail('No conversation found with session ID: ' + resumed); return; }
      emit({ type: 'system', session_id: 'fresh-2' });
      say('reply:' + text);
      done('fresh-2');
    });
  `, async (fake) => {
    const sink = collect();
    const result = await runTurn({
      conversationId: 'resume-fatal',
      prompt: 'hello',
      resumeSessionId: 'gone-session',
      onChunk: sink.onChunk,
    });
    assert.equal(result.sessionId, 'fresh-2');
    assert.match(sink.text(), /^（上次会话已过期，已为你重新开始；之前的上下文我看不到了）\n\nreply:hello$/);
    assert.equal(sink.chunks.some((c) => c.kind === 'error'), false, 'the fatal synthetic error itself is not shown');
    const invocations = await fake.invocations();
    assert.equal(invocations.length, 2);
    assert.equal(invocations[1].includes('--resume'), false);
  });
});

test('a transient error during the synthetic turn is surfaced and keeps the session', async () => {
  await withFake(`
    onLine((text, i) => {
      if (resumed && i === 0) { fail('API Error: 529 overloaded_error'); return; }
      say('reply:' + text);
      done(resumed || 'fresh');
    });
  `, async (fake) => {
    const sink = collect();
    const result = await runTurn({
      conversationId: 'resume-transient',
      prompt: 'hello',
      resumeSessionId: 'keep-me',
      onChunk: sink.onChunk,
    });
    assert.equal(result.sessionId, 'keep-me');
    assert.deepEqual(sink.chunks.map((c) => c.kind), ['error']);
    assert.equal((await fake.invocations()).length, 1, 'no fresh session was spawned');
  });
});

test('a synthetic turn that tries to use a tool is treated as a failed resume', async () => {
  await withFake(`
    onLine((text, i) => {
      if (resumed && i === 0) {
        emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } });
        return;
      }
      emit({ type: 'system', session_id: 'fresh-3' });
      say('reply:' + text);
      done('fresh-3');
    });
  `, async (fake) => {
    const sink = collect();
    const result = await runTurn({
      conversationId: 'resume-tool-use',
      prompt: 'hello',
      resumeSessionId: 'weird',
      onChunk: sink.onChunk,
    });
    assert.equal(result.sessionId, 'fresh-3');
    assert.equal(sink.chunks.some((c) => c.kind === 'tool_use'), false, 'the synthetic tool call never reaches the document');
    assert.match(sink.text(), /reply:hello$/);
    assert.equal((await fake.invocations()).length, 2);
  });
});

test('two concurrent turns on one document run strictly one after the other', async () => {
  await withFake(`
    onLine((text) => {
      emit({ type: 'system', session_id: 's' });
      later(80, () => { say('A:' + text); later(40, () => { say('B:' + text); done('s'); }); });
    });
  `, async (fake) => {
    const order: string[] = [];
    const tag = (name: string) => (c: ParsedChunk) => { if (c.kind === 'text_delta') order.push(`${name}:${c.text}`); };
    await Promise.all([
      runTurn({ conversationId: 'serial', prompt: 'one', onChunk: tag('t1') }),
      runTurn({ conversationId: 'serial', prompt: 'two', onChunk: tag('t2') }),
    ]);
    assert.deepEqual(order, ['t1:A:one', 't1:B:one', 't2:A:two', 't2:B:two']);
    assert.equal((await fake.invocations()).length, 1, 'the second turn reuses the live process');
  });
});

test('a process that dies mid-turn rejects the turn instead of hanging', async () => {
  await withFake(`
    onLine(() => { say('partial'); later(20, () => { process.stderr.write('boom'); process.exit(3); }); });
  `, async () => {
    const sink = collect();
    await assert.rejects(
      runTurn({ conversationId: 'dies', prompt: 'x', onChunk: sink.onChunk }),
      /boom/,
    );
    assert.equal(sink.text(), 'partial');
  });
});

test('aborting a turn kills the process and rejects', async () => {
  await withFake(`
    onLine(() => { say('working'); /* never finishes */ });
  `, async () => {
    const controller = new AbortController();
    const sink = collect();
    const turn = runTurn({
      conversationId: 'abort',
      prompt: 'x',
      onChunk: (c) => { sink.onChunk(c); if (c.kind === 'text_delta') controller.abort(); },
      signal: controller.signal,
    });
    await assert.rejects(turn);
    assert.equal(sink.text(), 'working');
  });
});

knownBug('after a transient synthetic-turn error, the late real reply is attributed to the next turn', async () => {
  // If claude goes on to answer the real message after the synthetic turn errored (529 etc.),
  // consumeTurn has already resolved, so that late reply lands in whichever turn runs next.
  await withFake(`
    onLine((text, i) => {
      if (resumed && i === 0) {
        fail('API Error: 529 overloaded_error');
        later(150, () => { say('reply:' + text); done(resumed); });
        return;
      }
      later(300, () => { say('reply:' + text); done(resumed || 'fresh'); });
    });
  `, async () => {
    await runTurn({ conversationId: 'desync', prompt: 'first', resumeSessionId: 'keep', onChunk: () => {} });
    const sink = collect();
    await runTurn({ conversationId: 'desync', prompt: 'second', onChunk: sink.onChunk });
    assert.equal(sink.text(), 'reply:second');
  });
});
