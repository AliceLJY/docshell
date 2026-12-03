import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';
import { knownBug } from './helpers/known-bug';

// scripts/guard-destructive-bash.sh is the PreToolUse hook that still blocks catastrophic Bash commands
// while claude runs with --permission-mode bypassPermissions. Its input is whatever command the model
// decides to run, so it is the one place where model output meets the user's disk.

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const guard = join(repoRoot, 'scripts', 'guard-destructive-bash.sh');
const FAKE_HOME = '/home/docshell-guard-test';

// A PATH with the tools the script needs but without jq, to exercise its grep/sed fallback.
const noJqBin = mkdtempSync(join(tmpdir(), 'docshell-nojq-'));
for (const tool of ['bash', 'cat', 'tr', 'grep', 'sed', 'head']) {
  const found = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
  symlinkSync(found, join(noJqBin, tool));
}
after(() => rmSync(noJqBin, { recursive: true, force: true }));
const hasJq = spawnSync('bash', ['-c', 'command -v jq'], { encoding: 'utf8' }).status === 0;

function runGuard(command: string, opts: { withJq: boolean }) {
  const input = JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
  const env = { HOME: FAKE_HOME, PATH: opts.withJq ? process.env.PATH : noJqBin } as unknown as NodeJS.ProcessEnv;
  return spawnSync(opts.withJq ? 'bash' : join(noJqBin, 'bash'), [guard], { input, env, encoding: 'utf8' });
}

const modes = [
  ...(hasJq ? [{ name: 'jq', withJq: true }] : []),
  { name: 'grep fallback', withJq: false },
];

const BLOCKED = [
  'rm -rf /',
  'rm -rf /*',
  'rm -rf ~',
  'rm -rf ~/',
  'rm -rf $HOME',
  `rm -rf ${FAKE_HOME}`,
  'rm -r -f /usr',
  'rm --recursive /etc',
  'sudo rm -rf /',
  'cd /tmp && rm -rf ~',
  'mkfs.ext4 /dev/sda1',
  'dd if=/dev/zero of=/dev/sda bs=1M',
  'echo x > /dev/nvme0n1',
  ':(){ :|:& };:',
  'shred -n 3 /dev/sda',
];

const ALLOWED = [
  'ls -la',
  'rm -rf ./build',
  'rm -rf node_modules dist',
  'rm -rf /tmp/project/cache',
  'rm -rf /etc/nginx/sites-old',
  `rm -rf ${FAKE_HOME}/projects/old`,
  'rm file.txt /',
  'echo "rm -rf is dangerous"',
  'dd if=in.img of=out.img',
  'cat /dev/sda | head -c 10',
];

for (const mode of modes) {
  test(`[${mode.name}] catastrophic commands are blocked with exit 2 and a reason`, () => {
    for (const command of BLOCKED) {
      const result = runGuard(command, mode);
      assert.equal(result.status, 2, `${command} should be blocked`);
      assert.match(result.stderr, /DocShell 安全护栏已拦截/, command);
    }
  });

  test(`[${mode.name}] ordinary project commands pass through with exit 0`, () => {
    for (const command of ALLOWED) {
      const result = runGuard(command, mode);
      assert.equal(result.status, 0, `${command} should be allowed: ${result.stderr}`);
    }
  });
}

test('unparseable or command-less input is allowed rather than crashing the hook', () => {
  for (const input of ['', 'not json', '{}', '{"tool_input":{}}']) {
    const result = spawnSync('bash', [guard], { input, env: { HOME: FAKE_HOME, PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv, encoding: 'utf8' });
    assert.equal(result.status, 0, JSON.stringify(input));
  }
});

if (hasJq) {
  test('[jq] a dangerous command on a later line of a multi-line command is still blocked', () => {
    assert.equal(runGuard('echo start\nrm -rf /', { withJq: true }).status, 2);
  });
}

knownBug('[grep fallback] a dangerous command on a later line of a multi-line command is still blocked', () => {
  // Without jq the JSON "\n" escape stays as the two characters backslash-n, so "rm" is preceded by
  // "n" and the rm rule never matches. With jq the same input is blocked (test above).
  assert.equal(runGuard('echo start\nrm -rf /', { withJq: false }).status, 2);
});

knownBug('quoted or braced forms of the home directory are blocked like the bare forms', () => {
  // The README and the script header promise to block rm of the home directory and of /. The
  // regex requires the target to start right after a space, so the idiomatic quoted forms slip by.
  for (const command of ['rm -rf "$HOME"', 'rm -rf ${HOME}', 'rm -rf "/"', `rm -rf "${FAKE_HOME}"`]) {
    assert.equal(runGuard(command, { withJq: hasJq }).status, 2, command);
  }
});
