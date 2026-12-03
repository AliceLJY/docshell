import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

/**
 * Put a scripted `claude` executable first on PATH. lib/cc-process.ts spawns plain `claude`, so this
 * replaces the real CLI without network, accounts or model calls.
 *
 * The scenario body runs inside a Node script that already has:
 *   args       – argv after the executable
 *   resumed    – the --resume session id, or ''
 *   emit(obj)  – write one stream-json line to stdout
 *   onLine(fn) – fn(text, index) for every user message written to stdin (text is the prompt)
 *   later(ms, fn)
 * Child env vars named DOCSHELL_* are stripped by buildClaudeEnv, so scenarios use FAKE_* names.
 */
export interface FakeClaude {
  dir: string;
  invocations(): Promise<string[][]>;
  restore(): Promise<void>;
}

export async function installFakeClaude(scenario: string): Promise<FakeClaude> {
  const dir = await mkdtemp(join(tmpdir(), 'docshell-fake-claude-'));
  const log = join(dir, 'invocations.jsonl');
  await writeFile(join(dir, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
const resumeAt = args.indexOf('--resume');
const resumed = resumeAt >= 0 ? args[resumeAt + 1] : '';
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const later = (ms, fn) => setTimeout(fn, ms);
let lineIndex = 0;
const handlers = [];
const onLine = (fn) => handlers.push(fn);
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let text = '';
  try { text = JSON.parse(line).message.content[0].text; } catch {}
  const index = lineIndex++;
  for (const h of handlers) h(text, index);
});
${scenario}
`, { mode: 0o700 });

  const originalPath = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${originalPath || ''}`;
  return {
    dir,
    async invocations() {
      try {
        return (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]);
      } catch {
        return [];
      }
    },
    async restore() {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Text helpers matching the real CLI's stream-json shapes that lib/stream-parser.ts understands. */
export const FAKE_EVENTS = `
const say = (text) => emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { text } } });
const done = (sessionId, result = '') => emit({ type: 'result', session_id: sessionId, result });
const fail = (message) => emit({ type: 'result', is_error: true, result: message });
`;
