import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { png, zip } from '../staging/intake-fixtures.mjs';

const PRODUCTION = 'https://aeterna-vault-zawj.onrender.com';
const INTAKE = '/api/archivist/intake';
const COLLECTIONS = '/api/archivist/saved-collections';
const ARCHIVE_JOBS = '/api/arweave/archive/jobs';
const STORAGE = '/api/media/storage-summary';
const RECOVERY_HASH = '8363ce75a7d3e84305d8f9d285037977ec24172107524a5aae61458c8ca2e4cf';
const BUCKET = 'aeterna-intake-production';
const TOKEN = randomUUID().slice(0, 12);
const TITLE = 'Production smoke ' + TOKEN;
const ALBUMS = ['Synthetic family celebrations', 'Synthetic weekends outdoors'];
const FILENAMES = ['celebration.png', 'weekend.png'];
const IMAGES = [png(), png(true)];
const CHANGES = [200, 202];
const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];
const IDENTIFIER = '[0-9a-f-]{36}';
const PROJECT = new RegExp('^' + INTAKE + '/' + IDENTIFIER + '$');
const UPLOAD = new RegExp('^' + INTAKE + '/' + IDENTIFIER + '/files(?:/' + IDENTIFIER + ')?$');
const COLLECTION = new RegExp('^' + COLLECTIONS + '/' + IDENTIFIER + '$');
const TEMPORARY_OBJECT = new RegExp('^/intake/' + IDENTIFIER + '/uploads/' + IDENTIFIER + '$');
const disposableEmail = /^intake-prod-(owner|outsider)-[a-f0-9-]+@example\.test$/;

function permits(url, method, body) {
  if (SAFE_METHODS.includes(method)) return true;
  if (url.origin !== PRODUCTION) {
    if (method !== 'PUT' || url.protocol !== 'https:' || !url.hostname.endsWith('.r2.cloudflarestorage.com')) return false;
    if (url.hostname.startsWith(BUCKET + '.')) return TEMPORARY_OBJECT.test(url.pathname);
    return url.pathname.startsWith('/' + BUCKET + '/') && TEMPORARY_OBJECT.test(url.pathname.slice(BUCKET.length + 1));
  }
  if (method === 'PATCH') {
    return (PROJECT.test(url.pathname) && ['sort', 'save', 'cancel-save', 'delete'].includes(body?.action))
      || (COLLECTION.test(url.pathname) && body?.action === 'delete');
  }
  if (method !== 'POST') return false;
  if (url.pathname === INTAKE) return body?.title === TITLE && body?.useAi === false;
  if (UPLOAD.test(url.pathname)) return Array.isArray(body?.files) || ['resume', 'sign', 'complete'].includes(body?.action);
  if (['/api/auth/register', '/api/auth/login'].includes(url.pathname)) return disposableEmail.test(body?.email ?? '');
  return ['/api/account/delete', '/api/vault/sync'].includes(url.pathname);
}

if (process.argv.includes('--check-write-guard')) {
  const testId = '3c5d2514-0668-4a5f-bc8d-f8c96ae56ed0';
  const object = '/intake/' + testId + '/uploads/' + testId;
  const approval = new URL(COLLECTIONS + '/' + testId + '/arweave-approval', PRODUCTION);
  assert.ok(permits(approval, 'GET'));
  assert.equal(permits(approval, 'POST', { quoteId: testId, maxFee: '1' }), false);
  const archive = new URL('/api/arweave/archive/retry', PRODUCTION);
  assert.equal(permits(archive, 'POST'), false);
  assert.equal(permits(new URL('https://arweave.net/tx'), 'POST'), false);
  assert.equal(permits(new URL('https://arweave.net/tx'), 'PUT'), false);
  assert.equal(permits(new URL('https://vault.account.r2.cloudflarestorage.com' + object), 'PUT'), false);
  assert.equal(permits(new URL('https://' + BUCKET + '.account.r2.cloudflarestorage.com/key'), 'PUT'), false);
  assert.ok(permits(new URL('https://' + BUCKET + '.account.r2.cloudflarestorage.com' + object), 'PUT'));
  assert.ok(permits(new URL('https://account.r2.cloudflarestorage.com/' + BUCKET + object), 'PUT'));
  assert.ok(permits(new URL(INTAKE + '/' + testId, PRODUCTION), 'PATCH', { action: 'save' }));
  assert.equal(permits(new URL(INTAKE + '/' + testId, PRODUCTION), 'PATCH', { action: 'publish' }), false);
  console.log('The write guard allows synthetic intake storage and blocks archive approvals, Arweave writes, and other R2 buckets.');
  process.exit(0);
}

assert.equal(process.env.AETERNA_PROD_INTAKE_SMOKE, 'synthetic-before-approval',
  'Run explicitly with AETERNA_PROD_INTAKE_SMOKE=synthetic-before-approval. This creates and disables synthetic vaults.');

const blocked = [];
async function protect(context) {
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    let body;
    if (!SAFE_METHODS.includes(method) && url.origin === PRODUCTION) {
      try { body = request.postDataJSON(); } catch { /* Malformed requests fail the allowlist. */ }
    }
    if (!permits(url, method, body)) {
      blocked.push(method + ' ' + url.pathname);
      return route.abort();
    }
    return route.continue();
  });
}

async function call(context, method, path, expected = 200, data) {
  const url = new URL(path, PRODUCTION);
  assert.equal(url.origin, PRODUCTION);
  assert.ok(permits(url, method, data), 'Blocked production API request ' + method + ' ' + url.pathname);
  const response = await context.request.fetch(url.toString(), {
    method, data, headers: { Origin: PRODUCTION }, maxRedirects: 0, timeout: 45_000,
  });
  if (![expected].flat().includes(response.status())) {
    const body = await response.json().catch(() => ({}));
    assert.fail(method + ' ' + url.pathname + ' returned ' + response.status() + (body.error ? ' ' + body.error : ''));
  }
  return response;
}

async function json(context, method, path, expected = 200, data) {
  return (await call(context, method, path, expected, data)).json();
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

async function checkViewer(context) {
  const response = await call(context, 'GET', '/aeterna-recovery.html');
  assert.equal(createHash('sha256').update(await response.body()).digest('hex'), RECOVERY_HASH);
}

async function emptyArchives(context) {
  assert.deepEqual((await json(context, 'GET', ARCHIVE_JOBS)).jobs, [], 'Unexpected archive jobs in a synthetic vault.');
}

async function emptyStorage(context) {
  const { totals } = await json(context, 'GET', STORAGE);
  return totals.activeCount === 0 && totals.trashCount === 0;
}

async function decodedThumbnail(page, title) {
  const image = page.getByAltText(title, { exact: true });
  await image.scrollIntoViewIfNeeded();
  await until(() => image.evaluate(element => element.complete && element.naturalWidth > 0), 'A thumbnail could not decode.');
}

async function enroll(context, role, enrolled) {
  const prefix = 'AETERNA_PROD_SMOKE_' + role.toUpperCase();
  const savedEmail = process.env[prefix + '_EMAIL'];
  const savedPassword = process.env[prefix + '_PASSWORD'];
  const reusing = Boolean(savedEmail || savedPassword);
  const email = reusing ? savedEmail : 'intake-prod-' + role + '-' + TOKEN + '@example.test';
  const password = reusing ? savedPassword : 'Synthetic-Production-' + randomUUID();
  assert.match(email ?? '', new RegExp('^intake-prod-' + role + '-[a-f0-9-]+@example\\.test$'));
  assert.ok(password && password.length >= 20, 'Use a dedicated disposable fixture credential.');
  const auth = reusing
    ? await json(context, 'POST', '/api/auth/login', 200, { email, password })
    : await json(context, 'POST', '/api/auth/register', 201, { email, password, name: 'Synthetic intake ' + role, role: 'Vault Owner' });
  assert.equal(auth.user.email, email);
  assert.equal(auth.user.role, 'Vault Owner');
  const account = { context, password, id: auth.user.id };
  if (!reusing) enrolled.push(account);
  const snapshot = (await json(context, 'GET', '/api/vault/data')).data;
  for (const key of ['memories', 'letters', 'memorials', 'heirs']) assert.deepEqual(snapshot[key], []);
  assert.deepEqual((await json(context, 'GET', INTAKE)).projects, []);
  assert.deepEqual((await json(context, 'GET', COLLECTIONS)).collections, []);
  assert.ok(await emptyStorage(context), 'A smoke vault must have empty media storage.');
  await emptyArchives(context);
  if (reusing) enrolled.push(account);
  return account;
}

function assertQuote(quote) {
  assert.equal(quote.currency, 'AR');
  assert.match(quote.totalAr, /^\d+(?:\.\d{1,12})?$/);
  assert.match(quote.totalWinston, /^\d+$/);
  const [whole, decimals = ''] = quote.totalAr.split('.');
  const amount = BigInt(whole) * 1_000_000_000_000n + BigInt(decimals.padEnd(12, '0'));
  assert.equal(amount, BigInt(quote.totalWinston));
  assert.ok(amount > 0n, 'Expected a positive network quote.');
  assert.equal(quote.counts.eligible, ALBUMS.length);
  assert.equal(quote.eligibleBytes, IMAGES.reduce((total, image) => total + image.length, 0));
  for (const name of ['alreadyPreserved', 'inProgress', 'needsReview', 'duplicates', 'tooLarge', 'unavailable', 'overFeeCap']) {
    assert.equal(quote.counts[name], 0, 'Unexpected quote exclusion ' + name);
  }
  assert.ok(Date.parse(quote.expiresAt) > Date.now(), 'The quote expired before review.');
  assert.ok(quote.quoteId && quote.approvalAvailable, 'Production approval is unavailable to the synthetic Vault Owner.');
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const owner = await browser.newContext({ baseURL: PRODUCTION, serviceWorkers: 'block' });
const outsider = await browser.newContext({ baseURL: PRODUCTION, serviceWorkers: 'block' });
const anonymous = await browser.newContext({ baseURL: PRODUCTION, serviceWorkers: 'block' });
const enrolled = [];
let projectPath;
let collectionPath;
let intakeDeleted = false;

async function clearImport() {
  await call(owner, 'PATCH', projectPath, [...CHANGES, 404], { action: 'delete' });
  await until(async () => (await json(owner, 'GET', INTAKE)).projects.every(entry => INTAKE + '/' + entry.id !== projectPath),
    'The synthetic import did not finish deleting.');
  intakeDeleted = true;
}

try {
  await Promise.all([protect(owner), protect(outsider), protect(anonymous)]);
  await checkViewer(anonymous);
  const ownerAccount = await enroll(owner, 'owner', enrolled);
  const outsiderAccount = await enroll(outsider, 'outsider', enrolled);
  assert.notEqual(ownerAccount.id, outsiderAccount.id);

  const { project } = await json(owner, 'POST', INTAKE, 201, { title: TITLE, useAi: false });
  projectPath = INTAKE + '/' + project.id;
  const bytes = zip(ALBUMS.map((album, index) => ['Takeout/Google Photos/' + album + '/' + FILENAMES[index], IMAGES[index]]));
  const page = await owner.newPage();
  await page.goto('/?intake=#archivist', { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Choose Google Takeout ZIP files').setInputFiles({
    name: 'synthetic-takeout-' + TOKEN + '.zip', mimeType: 'application/zip', buffer: bytes,
  });
  await page.getByRole('button', { name: 'Transfer selected files', exact: true }).click();
  await page.getByText(/Transfer complete/).waitFor({ timeout: 90_000 });
  await page.getByRole('button', { name: 'Prepare for review', exact: true }).click();
  const review = await until(async () => {
    const current = await json(owner, 'GET', projectPath);
    return current.project.state === 'review' && current;
  }, 'The synthetic import did not finish sorting.');
  assert.deepEqual(review.albums.map(album => album.name).sort(), [...ALBUMS].sort());
  const reviewedPhotos = review.items.filter(item => item.state === 'done');
  assert.equal(reviewedPhotos.length, IMAGES.length);
  for (const item of reviewedPhotos) {
    assert.ok(item.thumbnail);
    await decodedThumbnail(page, item.title || item.path.split('/').at(-1) || item.path);
    const previewPath = projectPath + '/preview/' + item.id;
    await call(outsider, 'GET', previewPath, 404);
    await call(anonymous, 'GET', previewPath, 401);
  }
  for (const album of ALBUMS) {
    const checkbox = page.getByRole('checkbox', { name: album, exact: true });
    await checkbox.waitFor();
    assert.ok(await checkbox.isChecked());
  }
  await page.getByRole('button', { name: 'Save to My Collections', exact: true }).click();
  const save = await until(async () => {
    const { project: current } = await json(owner, 'GET', projectPath);
    assert.notEqual(current.save?.state, 'failed', current.save?.error || 'The synthetic save failed.');
    return current.save?.state === 'complete' && current.save;
  }, 'The synthetic collection did not finish saving.');
  collectionPath = COLLECTIONS + '/' + save.collectionId;
  const quotePath = collectionPath + '/arweave-quote';
  const approvalPath = collectionPath + '/arweave-approval';
  await clearImport();

  const stored = await json(owner, 'GET', collectionPath);
  assert.equal(stored.collection.albumCount, ALBUMS.length);
  assert.equal(stored.collection.itemCount, IMAGES.length);
  assert.equal(stored.items.length, IMAGES.length);
  const privatePaths = [collectionPath, quotePath, approvalPath];
  for (const item of stored.items) {
    const index = ALBUMS.indexOf(item.album);
    assert.ok(index !== -1 && item.thumbnailUrl && item.mediaUrl, 'The saved photo is missing its image links.');
    assert.match((await call(owner, 'GET', item.thumbnailUrl)).headers()['content-type'] ?? '', /^image\//);
    assert.deepEqual(await (await call(owner, 'GET', item.mediaUrl)).body(), IMAGES[index]);
    privatePaths.push(item.thumbnailUrl, item.mediaUrl);
  }
  for (const path of privatePaths) {
    await call(outsider, 'GET', path, 404);
    await call(anonymous, 'GET', path, 401);
  }
  const storageBeforeQuote = (await json(owner, 'GET', STORAGE)).totals;

  await page.goto('/?intakeCollection=' + save.collectionId + '#collections', { waitUntil: 'domcontentloaded' });
  await page.getByRole('heading', { name: TITLE, exact: true }).waitFor();
  for (const item of stored.items) await decodedThumbnail(page, item.title);
  const filteredResponse = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === collectionPath && url.searchParams.get('album') === ALBUMS[0];
  });
  await page.getByRole('group', { name: 'Filter by album' }).getByRole('button', { name: ALBUMS[0] }).click();
  assert.equal((await (await filteredResponse).json()).total, 1);
  const quoteResponse = page.waitForResponse(response => new URL(response.url()).pathname === quotePath
    && response.request().method() === 'GET', { timeout: 60_000 });
  await page.getByRole('button', { name: 'Get Arweave quote', exact: true }).click();
  const response = await quoteResponse;
  assert.equal(response.status(), 200);
  assert.match(response.headers()['cache-control'] ?? '', /no-store/i);
  const { quote } = await response.json();
  assertQuote(quote);
  const total = page.getByLabel('Estimated total', { exact: true });
  await total.waitFor();
  assert.equal((await total.innerText()).replace(/,/g, ''), quote.totalAr + ' AR');
  assert.equal((await json(owner, 'GET', approvalPath)).batch, null);
  await page.getByRole('button', { name: 'Review approval', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Approve permanent storage' });
  assert.ok((await dialog.innerText()).replace(/,/g, '').includes(quote.totalAr + ' AR'));
  assert.ok(await dialog.getByRole('button', { name: 'Approve and send to Arweave', exact: true }).isEnabled());
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
  await page.close();
  assert.equal((await json(owner, 'GET', approvalPath)).batch, null);
  await emptyArchives(owner);
  await emptyArchives(outsider);
  assert.deepEqual((await json(owner, 'GET', STORAGE)).totals, storageBeforeQuote);
  assert.deepEqual(blocked, [], 'The browser attempted a request outside the synthetic test allowlist.');
  await checkViewer(anonymous);
  console.log('Production imported two synthetic Takeout albums, decoded both thumbnails in review and My Collections, and enforced owner-only access.');
  console.log('The production approval dialog displayed the combined ' + quote.totalAr + ' AR maximum. Cancel left zero approval batches and archive jobs. The offline viewer matched its baseline.');
} finally {
  const cleanup = [];
  async function attempt(action) {
    try { await action(); } catch (error) { cleanup.push(error); }
  }
  if (projectPath && !intakeDeleted) {
    await attempt(async () => {
      const response = await call(owner, 'GET', projectPath, [200, 404]);
      if (!response.ok()) return;
      const save = (await response.json()).project.save;
      if (save?.state === 'complete') collectionPath = COLLECTIONS + '/' + save.collectionId;
      else if (save) await call(owner, 'PATCH', projectPath, CHANGES, { action: 'cancel-save' });
    });
  }
  if (collectionPath) {
    await attempt(async () => {
      await call(owner, 'PATCH', collectionPath, [...CHANGES, 404], { action: 'delete' });
      await call(owner, 'GET', collectionPath, 404);
      await until(() => emptyStorage(owner), 'Synthetic photo storage did not clear.', 45_000);
    });
  }
  if (projectPath && !intakeDeleted) await attempt(clearImport);
  for (const { context, password } of enrolled) {
    await attempt(async () => {
      await emptyArchives(context);
      await call(context, 'POST', '/api/account/delete', 200, { password });
      assert.equal((await json(context, 'GET', '/api/auth/me')).user, null);
    });
  }
  await browser.close();
  for (const error of cleanup) console.error('Synthetic cleanup failed.', error.message);
  if (cleanup.length) process.exitCode = 1;
  else if (enrolled.length) console.log('Synthetic imports and saved photos were removed, and the test accounts were disabled.');
}
