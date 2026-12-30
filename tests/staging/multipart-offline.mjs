import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

assert.ok(process.argv[2], 'Give the synthetic fixture report and put the exported kit, viewer and key beside it.');
const report = resolve(process.argv[2]);
const dir = dirname(report);
const fixture = JSON.parse(await readFile(report, 'utf8'));
const key = (await readFile(join(dir, 'test-key.txt'), 'utf8')).trim();
assert.match(key, /^[a-f0-9]{64}$/);

const browser = await chromium.launch({ channel: process.env.AETERNA_OFFLINE_CHROME_CHANNEL || undefined });
try {
  const context = await browser.newContext({ acceptDownloads: true, offline: true, serviceWorkers: 'block' });
  const attemptedRequests = [];
  await context.route(/^https?:/, route => {
    attemptedRequests.push(route.request().method());
    return route.abort();
  });
  const page = await context.newPage();
  await page.goto(pathToFileURL(join(dir, 'aeterna-recovery.html')).href);
  await page.locator('#archive').setInputFiles(join(dir, 'test.aeterna'));
  await page.locator('#key').fill(key);
  await page.getByRole('button', { name: 'Open collection', exact: true }).click();
  const tile = page.locator('.tile').filter({ hasText: fixture.name });
  await tile.locator('.tile-media').click();
  const video = page.locator('video[controls]');
  await video.evaluate(async media => {
    media.muted = true;
    await media.play();
  }, null, { timeout: 90_000 });
  await page.waitForFunction(() => document.querySelector('video[controls]')?.currentTime >= 0.2);
  await page.keyboard.press('Escape');
  const downloaded = page.waitForEvent('download', { timeout: 120_000 });
  await tile.getByRole('button', { name: 'Verify and recover', exact: true }).click();
  const download = await downloaded;
  const restored = await download.path();
  const digest = createHash('sha256');
  let bytes = 0;
  for await (const block of createReadStream(restored)) {
    digest.update(block);
    bytes += block.length;
  }
  assert.equal(bytes, fixture.originalBytes);
  assert.equal(digest.digest('hex'), fixture.originalHash);
  assert.deepEqual(attemptedRequests, []);
  console.log(JSON.stringify({ playback: true, verifiedBytes: bytes, matchedOriginal: true, httpRequests: 0 }));
} finally {
  await browser.close();
}
