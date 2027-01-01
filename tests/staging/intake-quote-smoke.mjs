import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { png, zip } from './intake-fixtures.mjs';

const STAGING = 'https://aeterna-archivist-staging.onrender.com';
const INTAKE = '/api/archivist/intake';
const COLLECTIONS = '/api/archivist/saved-collections';
const ARCHIVE_JOBS = '/api/arweave/archive/jobs';
const STORAGE = '/api/media/storage-summary';
const RECOVERY_HASH = '8363ce75a7d3e84305d8f9d285037977ec24172107524a5aae61458c8ca2e4cf';
const TOKEN = randomUUID().slice(0, 12);
const TITLE = 'Read-only Arweave quote ' + TOKEN;
const ALBUMS = ['Family celebrations', 'Weekends outdoors'];
const STATE_CHANGE = [200, 202];

async function request(client, method, url, expected = 200, data) {
  const response = await client.fetch(url, {
    method,
    data,
    headers: { Origin: STAGING },
    timeout: 45_000,
  });
  if (![expected].flat().includes(response.status())) {
    const body = await response.json().catch(() => ({}));
    assert.fail(method + ' ' + url + ' returned ' + response.status() + (body.error ? ' ' + body.error : ''));
  }
  return response;
}

async function json(client, method, url, expected = 200, data) {
  return (await request(client, method, url, expected, data)).json();
}

async function until(check, message, timeout = 90_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(1500);
  }
  assert.fail(message);
}

async function recoveryChecksum(client) {
  const response = await request(client, 'GET', '/aeterna-recovery.html');
  return createHash('sha256').update(await response.body()).digest('hex');
}

async function register(context, role) {
  const password = 'Staging-Quote-' + randomUUID();
  await request(context.request, 'POST', '/api/auth/register', 201, {
    email: 'intake-quote-' + role + '-' + TOKEN + '@example.test',
    name: 'Synthetic staging ' + role,
    password,
  });
  return password;
}

async function testAccount(context, role) {
  const prefix = 'AETERNA_QUOTE_TEST_' + role.toUpperCase();
  const email = process.env[prefix + '_EMAIL'];
  const password = process.env[prefix + '_PASSWORD'];
  if (!email && !password) return register(context, role);
  assert.match(email ?? '', new RegExp('^intake-quote-' + role + '-[a-f0-9-]+@example\\.test$'));
  assert.ok(password && password.length >= 20,'Expected a disposable staging fixture password.');
  await request(context.request, 'POST', '/api/auth/login', 200, { email, password });
  return password;
}

function blockArchiveWrites(context, writes) {
  return context.route(url => url.pathname.startsWith('/api/arweave/')
    || url.hostname === 'arweave.net' || url.hostname.endsWith('.arweave.net'), async route => {
    if (route.request().method() !== 'GET') {
      writes.push(new URL(route.request().url()).pathname);
      await route.abort();
    } else {
      await route.continue();
    }
  });
}

function assertLiveQuote(quote) {
  assert.equal(quote.currency, 'AR');
  assert.match(quote.totalAr, /^\d+(?:\.\d{1,12})?$/);
  assert.match(quote.totalWinston, /^\d+$/);
  const [whole, decimals = ''] = quote.totalAr.split('.');
  const fromAr = BigInt(whole) * 1_000_000_000_000n + BigInt(decimals.padEnd(12, '0'));
  assert.equal(fromAr, BigInt(quote.totalWinston));
  assert.ok(fromAr > 0n, 'Expected a positive live storage estimate for the synthetic photos.');
  assert.equal(quote.usesSizeBands, false, 'Two small photo sizes should use exact data sizes.');
  assert.equal(quote.counts.eligible, 2);
  for (const name of ['alreadyPreserved', 'inProgress', 'needsReview', 'duplicates', 'tooLarge', 'unavailable', 'overFeeCap']) {
    assert.equal(quote.counts[name], 0, 'The clean synthetic fixture should have no ' + name + ' files.');
  }
  const estimatedAt = Date.parse(quote.estimatedAt);
  const expiresAt = Date.parse(quote.expiresAt);
  assert.ok(Number.isFinite(estimatedAt) && estimatedAt <= Date.now() + 15_000 && estimatedAt >= Date.now() - 600_000);
  assert.ok(Number.isFinite(expiresAt) && expiresAt > estimatedAt && expiresAt > Date.now());
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const owner = await browser.newContext({ baseURL: STAGING });
const outsider = await browser.newContext({ baseURL: STAGING });
const anonymous = await browser.newContext({ baseURL: STAGING });
const archiveWrites = [];
let ownerPassword;
let outsiderPassword;
let projectPath;
let collectionPath;
let intakeDeleted = false;

try {
  const expectedViewer = process.env.STAGING_RECOVERY_BASELINE_SHA || RECOVERY_HASH;
  assert.equal(await recoveryChecksum(anonymous.request), expectedViewer);
  ownerPassword = await testAccount(owner, 'owner');
  outsiderPassword = await testAccount(outsider, 'outsider');
  await blockArchiveWrites(owner, archiveWrites);
  await blockArchiveWrites(outsider, archiveWrites);
  assert.deepEqual((await json(owner.request, 'GET', ARCHIVE_JOBS)).jobs, []);

  const { project } = await json(owner.request, 'POST', INTAKE, 201, { title: TITLE, useAi: false });
  projectPath = INTAKE + '/' + project.id;
  const images = [png(), png(true)];
  const bytes = zip(ALBUMS.map((album, index) => ['Takeout/Google Photos/' + album + '/photo.png', images[index]]));
  const page = await owner.newPage();
  await page.goto('/?intake=#archivist', { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Choose Google Takeout ZIP files').setInputFiles({
    name: 'quote-test-' + TOKEN + '.zip',
    mimeType: 'application/zip',
    buffer: bytes,
  });
  await page.getByRole('button', { name: 'Transfer selected files' }).click();
  await page.getByText(/Transfer complete/).waitFor({ timeout: 90_000 });
  await page.getByRole('button', { name: 'Prepare for review' }).click();
  const review = await until(async () => {
    const intake = await json(owner.request, 'GET', projectPath);
    return intake.project.state === 'review' && intake;
  }, 'The staging intake did not finish sorting.');
  assert.deepEqual(review.albums.map(album => album.name).sort(), [...ALBUMS].sort());

  const approval = await json(owner.request, 'PATCH', projectPath, STATE_CHANGE, { action: 'save', albums: ALBUMS });
  const { collectionId } = approval.project.save;
  collectionPath = COLLECTIONS + '/' + collectionId;
  const quotePath = collectionPath + '/arweave-quote';
  await until(async () => {
    const intake = await json(owner.request, 'GET', projectPath);
    assert.notEqual(intake.project.save?.state, 'failed', intake.project.save?.error || 'The staging collection failed to save.');
    return intake.project.save?.state === 'complete';
  }, 'The staging collection did not finish saving.');
  await request(owner.request, 'PATCH', projectPath, STATE_CHANGE, { action: 'delete' });
  await until(async () => {
    const intake = await json(owner.request, 'GET', INTAKE);
    return intake.projects.every(entry => entry.id !== project.id);
  }, 'The temporary import was not cleared.');
  intakeDeleted = true;
  await request(outsider.request, 'GET', quotePath, 404);
  await request(anonymous.request, 'GET', quotePath, 401);
  const stored = await json(owner.request, 'GET', collectionPath);
  assert.equal(stored.collection.albumCount, 2);
  assert.equal(stored.collection.itemCount, 2);
  const before = await json(owner.request, 'GET', STORAGE);
  console.log('Both synthetic albums were saved, and the quote remained private after intake cleanup.');

  await page.goto('/?intakeCollection=' + collectionId + '#collections', { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: TITLE, exact: true }).waitFor();
  const filteredAlbum = page.getByRole('group', { name: 'Filter by album' }).getByRole('button', { name: ALBUMS[0] });
  const filteredResponse = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === collectionPath && url.searchParams.get('album') === ALBUMS[0];
  });
  await filteredAlbum.click();
  assert.equal((await (await filteredResponse).json()).total, 1);
  const quoteResponse = page.waitForResponse(response => new URL(response.url()).pathname === quotePath
    && response.request().method() === 'GET', { timeout: 60_000 });
  await page.getByRole('button', { name: 'Get Arweave quote', exact: true }).click();
  const browserResponse = await quoteResponse;
  assert.equal(browserResponse.status(), 200);
  assert.match(browserResponse.headers()['cache-control'] ?? '', /no-store/i);
  const { quote } = await browserResponse.json();
  assertLiveQuote(quote);
  assert.equal(quote.eligibleBytes, images.reduce((sum, image) => sum + image.length, 0),
    'Quote summary must count both original files in the saved collection.');
  const total = page.getByLabel('Estimated total', { exact: true });
  await total.waitFor();
  assert.equal((await total.innerText()).replace(/,/g, ''), quote.totalAr + ' AR');

  const repeat = (await json(owner.request, 'GET', quotePath)).quote;
  assertLiveQuote(repeat);
  assert.deepEqual(repeat.counts, quote.counts);
  const after = await json(owner.request, 'GET', STORAGE);
  assert.deepEqual(after.totals, before.totals);
  assert.deepEqual(archiveWrites, []);
  assert.deepEqual((await json(owner.request, 'GET', ARCHIVE_JOBS)).jobs, []);
  assert.equal(await recoveryChecksum(anonymous.request), expectedViewer);
  console.log('Staging quoted both saved albums in one read-only ' + quote.totalAr + ' AR estimate, excluded other accounts, left storage unchanged, and created zero Arweave jobs or browser write requests.');
} finally {
  try {
    if (projectPath && !intakeDeleted) {
      const probe = await owner.request.get(projectPath);
      if (probe.ok()) {
        const save = (await probe.json()).project.save;
        if (save?.state === 'complete') collectionPath = COLLECTIONS + '/' + save.collectionId;
        else if (save) await request(owner.request, 'PATCH', projectPath, STATE_CHANGE, { action: 'cancel-save' });
      }
    }
    if (collectionPath) {
      const result = await owner.request.patch(collectionPath, { data: { action: 'delete' }, headers: { Origin: STAGING } });
      if (result.ok()) {
        await until(async () => {
          const storage = await json(owner.request, 'GET', STORAGE);
          return storage.totals.activeCount === 0 && storage.totals.trashCount === 0;
        }, 'Synthetic collection did not release its vault storage.', 40_000);
        await request(owner.request, 'GET', collectionPath + '/arweave-quote', 404);
      } else {
        assert.equal(result.status(), 404, 'Synthetic collection could not be removed.');
      }
    }
    if (projectPath && !intakeDeleted) {
      await until(async () => {
        const result = await owner.request.patch(projectPath, { data: { action: 'delete' }, headers: { Origin: STAGING } });
        return result.ok() || result.status() === 404;
      }, 'Synthetic intake could not be cleaned up.', 45_000);
    }
  } finally {
    try {
      await Promise.all([[owner, ownerPassword], [outsider, outsiderPassword]].filter(([, password]) => password)
        .map(([context, password]) => request(context.request, 'POST', '/api/account/delete', 200, { password })));
    } finally {
      await browser.close();
    }
  }
}
