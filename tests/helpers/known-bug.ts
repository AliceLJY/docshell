import test from 'node:test';

/**
 * Pin a suspected bug, in the spirit of `it.failing`.
 *
 * The body asserts the behaviour we EXPECT. While the bug exists the body throws, and this wrapper
 * reports a pass. Once someone fixes the bug the body stops throwing and this wrapper turns red, so
 * the fix cannot land without converting the pin back into an ordinary `test`.
 *
 * node:test on Node 22 has no `expectFailure`, so this is a tiny local equivalent.
 */
export function knownBug(name: string, body: () => void | Promise<void>): void {
  test(`[疑似 bug] ${name}`, async () => {
    let threw = false;
    try {
      await body();
    } catch {
      threw = true;
    }
    if (!threw) {
      throw new Error(`疑似 bug 已不再复现：请把这条 knownBug 改回普通 test。${name}`);
    }
  });
}
