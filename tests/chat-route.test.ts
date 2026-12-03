import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import type { DocEvent } from '../lib/types';
import { FAKE_EVENTS, installFakeClaude } from './helpers/fake-claude';

// End-to-end through POST /api/chat with a scripted `claude`: auth and validation happen before any
// process or temp file is created, and the SSE stream turns raw CLI output into clean document events.

// lib/temp-files.ts resolves its upload directory from os.tmpdir() when it loads, so point TMPDIR at a
// private directory first and import the route afterwards.
const privateTmp = mkdtempSync(join(tmpdir(), 'docshell-route-test-'));
process.env.TMPDIR = privateTmp;
const TOKEN = 'route-test-token-with-more-than-32-characters';
process.env.DOCSHELL_TOKEN = TOKEN;
after(() => {
  rmSync(privateTmp, { recursive: true, force: true });
  delete process.env.DOCSHELL_TOKEN;
});

type Post = (req: Request) => Promise<Response>;
let cachedPost: Post | null = null;
async function loadPost(): Promise<Post> {
  if (!cachedPost) cachedPost = (await import('../app/api/chat/route')).POST as Post;
  return cachedPost;
}
async function shutdown() {
  (await import('../lib/cc-process')).shutdownAllProcesses();
}

function chatRequest(body: unknown, token: string | null = TOKEN): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token !== null) headers['x-docshell-token'] = token;
  return new Request('http://127.0.0.1:3010/api/chat', {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function readEvents(res: Response): Promise<DocEvent[]> {
  const raw = await res.text();
  return raw.split('\n\n').filter(Boolean).map((block) => {
    assert.ok(block.startsWith('data: '), block);
    return JSON.parse(block.slice('data: '.length)) as DocEvent;
  });
}

const uploadDir = () => readdirSync(privateTmp).filter((n) => n.startsWith('docshell-uploads-'));
const uploadedFiles = () => uploadDir().flatMap((d) => readdirSync(join(privateTmp, d)));

test('requests are rejected before any claude process or temp file exists', async () => {
  const POST = await loadPost();
  const fake = await installFakeClaude(FAKE_EVENTS + `onLine(() => done('x'));`);
  const originalError = console.error;
  console.error = () => {}; // the route logs each rejected upload
  try {
    const image = { mediaType: 'text/plain', base64: Buffer.from('secret').toString('base64') };
    const cases: Array<[Request, number]> = [
      [chatRequest({ conversationId: 'doc-1', message: 'hi', images: [image] }, null), 401],
      [chatRequest({ conversationId: 'doc-1', message: 'hi', images: [image] }, 'wrong-token'), 401],
      [chatRequest('{not json'), 400],
      [chatRequest({ conversationId: '../../etc', message: 'hi' }), 400],
      [chatRequest({ conversationId: 'doc-1', model: 'sonnet', message: 'hi' }), 400],
      [chatRequest({ conversationId: 'doc-1', message: '' }), 400],
      [chatRequest({ conversationId: 'doc-1', message: 'hi', images: [image, { mediaType: 'application/x-sh', base64: 'YQ==' }] }), 400],
    ];
    for (const [req, status] of cases) {
      const res = await POST(req);
      assert.equal(res.status, status, await res.clone().text());
    }
    assert.deepEqual(await fake.invocations(), []);
    assert.deepEqual(uploadedFiles(), [], 'the valid first upload was rolled back');
  } finally {
    console.error = originalError;
    await shutdown();
    await fake.restore();
  }
});

test('a turn streams clean document events and removes uploads afterwards', async () => {
  const POST = await loadPost();
  const fake = await installFakeClaude(FAKE_EVENTS + `
    onLine((text) => {
      emit({ type: 'system', session_id: 'route-sess' });
      say('Hello <!-- mcp st');
      say('atus: ok --> world.');
      const tool = { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls -la' } };
      emit({ type: 'assistant', message: { content: [tool] } });
      emit({ type: 'assistant', message: { content: [tool] } }); // partial snapshot repeats the same id
      emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'r'.repeat(3000) }] } });
      const m = /\\[Attached file: ([^\\]]+)\\]/.exec(text);
      if (m) say(' FILE=' + require('node:fs').readFileSync(m[1], 'utf8'));
      done('route-sess');
    });
  `);
  try {
    const res = await POST(chatRequest({
      conversationId: 'doc-stream',
      message: 'summarize',
      images: [{ mediaType: 'text/plain', base64: Buffer.from('attached text').toString('base64') }],
    }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const events = await readEvents(res);

    const text = events.filter((e) => e.type === 'paragraph_delta').map((e) => e.type === 'paragraph_delta' ? e.text : '').join('');
    assert.equal(text, 'Hello  world. FILE=attached text');
    assert.equal(events.filter((e) => e.type === 'comment_tool').length, 1, 'duplicate tool snapshots are deduplicated');
    const result = events.find((e) => e.type === 'comment_result');
    assert.equal(result?.type === 'comment_result' ? result.content.length : -1, 2000);
    assert.deepEqual(events.filter((e) => e.type === 'session'), [{ type: 'session', sessionId: 'route-sess' }]);
    assert.deepEqual(events.at(-1), { type: 'done' });
    assert.deepEqual(uploadedFiles(), [], 'temporary upload removed after the turn');
  } finally {
    await shutdown();
    await fake.restore();
  }
});

test('raw CLI errors are replaced with neutral text and never leak into the document', async () => {
  const POST = await loadPost();
  const fake = await installFakeClaude(FAKE_EVENTS + `
    onLine(() => { fail('API Error: 401 {"type":"authentication_error"} · Please run /login · https://claude.com/x'); });
  `);
  const originalError = console.error;
  console.error = () => {};
  try {
    const res = await POST(chatRequest({ conversationId: 'doc-error', message: 'hi' }));
    const raw = await res.clone().text();
    const events = await readEvents(res);
    assert.deepEqual(events, [{ type: 'footnote_error', error: '暂时连不上，请稍后再试' }, { type: 'done' }]);
    assert.equal(/API Error|claude\.com|login/i.test(raw), false);
  } finally {
    console.error = originalError;
    await shutdown();
    await fake.restore();
  }
});

test('uploaded files are created privately while the turn is running', async () => {
  const POST = await loadPost();
  const fake = await installFakeClaude(FAKE_EVENTS + `
    onLine((text) => {
      const path = /\\[Attached file: ([^\\]]+)\\]/.exec(text)[1];
      const mode = (require('node:fs').statSync(path).mode & 0o777).toString(8);
      say(require('node:path').basename(path) + ' ' + mode);
      done('s');
    });
  `);
  try {
    const res = await POST(chatRequest({
      conversationId: 'doc-upload',
      message: '',
      images: [{ mediaType: 'image/png', name: '../../evil.sh', base64: Buffer.from('png').toString('base64') }],
    }));
    const events = await readEvents(res);
    const text = events.map((e) => e.type === 'paragraph_delta' ? e.text : '').join('');
    // The user-supplied name never reaches the filesystem; the extension comes from the media type.
    assert.match(text, /^upload-[0-9a-f-]{36}\.png 600$/);
    assert.equal(existsSync(join(privateTmp, 'evil.sh')), false);
  } finally {
    await shutdown();
    await fake.restore();
  }
});
