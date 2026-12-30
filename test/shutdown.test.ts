/**
 * @module test/shutdown
 * Verifies that a termination signal leaves Chromium running until the process owner closes it.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, it } from 'node:test';

// The delay is real time on purpose: the failure is another process being killed, and its
// absence has no event to await.
const CHILD_SOURCE = `
  import { setTimeout as delay } from 'node:timers/promises';
  import { DoorKingSession } from './src/sdk/session.ts';
  const browser = await DoorKingSession.launchBrowser({ baseUrl: 'http://127.0.0.1' });
  const page = await browser.newPage();
  process.on(process.env.TEST_SIGNAL, async () => {
    await delay(300);
    console.log('RESULT:' + (await page.evaluate(() => 6 * 7)));
    await browser.close();
    process.exit(0);
  });
  setInterval(() => undefined, 1_000);
  console.log('READY');
`;

describe('Browser lifetime across termination signals', () => {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    it(`keeps the browser usable after ${signal} so running writes can settle`, async () => {
      const child = spawn(process.execPath, ['--input-type=module', '--eval', CHILD_SOURCE], {
        env: { ...process.env, TEST_SIGNAL: signal },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      let output = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        output += chunk;
        if (chunk.includes('READY')) child.kill(signal);
      });

      await once(child, 'close');

      assert.match(output, /RESULT:42/);
      assert.equal(child.exitCode, 0);
    });
  }
});
