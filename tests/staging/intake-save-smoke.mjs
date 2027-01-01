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
const OFFLINE_RECOVERY_SHA256 = '8363ce75a7d3e84305d8f9d285037977ec24172107524a5aae61458c8ca2e4cf';
const SUCCESS = [200, 202];
const RUN = randomUUID().slice(0, 12);
const TITLE = 'Private album smoke ' + RUN;
const KEEP = 'Kept family album';
const OMIT = 'Unselected family album';
const PHOTO_TITLE = 'Green rectangle';
const CAPTION = 'A green rectangle on a purple field.';
const DATE = '2018-08-01';
const KEEP_PATH = 'Takeout/Google Photos/' + KEEP + '/photo.png';
const OMIT_PATH = 'Takeout/Google Photos/' + OMIT + '/other.png';

async function request(client, method, url, data, expected = 200, headers = {}) {
  const result = await client.fetch(url, { method, data, headers: { Origin: STAGING, ...headers }, timeout: 45_000 });
  if (![expected].flat().includes(result.status())) {
    const body = await result.json().catch(() => ({}));
    assert.fail(method + ' ' + url + ' returned ' + result.status() + (body?.error ? ' ' + body.error : ''));
  }
  return result;
}

async function json(client, method, url, data, expected) {
  return (await request(client, method, url, data, expected)).json();
}

async function until(check, message, timeout = 120_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(1750);
  }
  assert.fail(message);
}

async function register(context, role) {
  const password = 'Staging-Intake-' + randomUUID();
  await request(context.request, 'POST', '/api/auth/register', {
    email: 'intake-save-' + role + '-' + RUN + '@example.test',
    name: 'Synthetic staging ' + role,
    password,
  }, 201);
  return password;
}

async function stagePackage(page, project, bytes) {
  await page.goto('/?intake=#archivist', { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Choose Google Takeout ZIP files').setInputFiles({
    name: 'takeout-' + RUN + '.zip', mimeType: 'application/zip', buffer: bytes,
  });
  await page.getByRole('button', { name: 'Transfer selected files' }).click();
  await page.getByText(/Transfer complete/).waitFor({ timeout: 90_000 });
  await page.getByRole('button', { name: 'Prepare for review' }).click();
  return until(async () => {
    const state = await json(page.request, 'GET', project);
    return state.project.state === 'review' && state;
  }, 'The synthetic import did not finish sorting.');
}

function blockArchiveWrites(context, writes) {
  return context.route(url => url.pathname.startsWith('/api/arweave/'), route => {
    if (route.request().method() !== 'GET') {
      writes.push(new URL(route.request().url()).pathname);
      return route.abort();
    }
    return route.continue();
  });
}

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const owner = await browser.newContext({ baseURL: STAGING });
const outsider = await browser.newContext({ baseURL: STAGING });
const anonymous = await browser.newContext({ baseURL: STAGING });
const archiveWrites = [];
let ownerPassword;
let outsiderPassword;
let project;
let savedPath;
let removedIntake = false;

try {
  const recovery = await request(anonymous.request, 'GET', '/aeterna-recovery.html');
  const baseline = process.env.STAGING_RECOVERY_BASELINE_SHA || OFFLINE_RECOVERY_SHA256;
  assert.equal(createHash('sha256').update(await recovery.body()).digest('hex'), baseline);
  await request(anonymous.request, 'GET', COLLECTIONS, undefined, 401);

  ownerPassword = await register(owner, 'owner');
  outsiderPassword = await register(outsider, 'outsider');
  await blockArchiveWrites(owner, archiveWrites);
  await blockArchiveWrites(outsider, archiveWrites);
  assert.deepEqual((await json(owner.request, 'GET', ARCHIVE_JOBS)).jobs, []);

  const opened = await json(owner.request, 'POST', INTAKE, { title: TITLE, useAi: false }, 201);
  assert.match(opened.project.id, /^[a-f\d-]{36}$/i);
  project = INTAKE + '/' + opened.project.id;
  await request(owner.request, 'PATCH', project, { action: 'save', albums: [KEEP] }, 409);
  await request(outsider.request, 'PATCH', project, { action: 'save', albums: [KEEP] }, 404);

  const original = png();
  const takeout = zip([
    [KEEP_PATH, original],
    [KEEP_PATH + '.supplemental-metadata.json', JSON.stringify({
      title: PHOTO_TITLE + '.png',
      description: CAPTION,
      photoTakenTime: { timestamp: '1533081600' },
    })],
    [OMIT_PATH, png(true)],
  ]);
  const page = await owner.newPage();
  const review = await stagePackage(page, project, takeout);
  assert.deepEqual(review.albums.map(album => album.name).sort(), [KEEP, OMIT].sort());
  const keptPreview = review.items.find(item => item.album === KEEP);
  assert.equal(keptPreview?.title, PHOTO_TITLE);
  assert.equal(keptPreview?.caption, CAPTION);
  assert.equal(keptPreview?.date, DATE);
  assert.ok(keptPreview?.thumbnail);

  const offered = page.getByRole('group', { name: 'Albums to keep' });
  await offered.getByRole('checkbox', { name: KEEP, exact: true }).check();
  await offered.getByRole('checkbox', { name: OMIT, exact: true }).uncheck();
  const approvalRequest = page.waitForResponse(response =>
    new URL(response.url()).pathname === project && response.request().method() === 'PATCH'
    && response.request().postDataJSON()?.action === 'save');
  await page.getByRole('button', { name: 'Save to My Collections', exact: true }).click();
  const response = await approvalRequest;
  assert.ok(SUCCESS.includes(response.status()), 'The browser save request was rejected.');
  assert.deepEqual(response.request().postDataJSON().albums, [KEEP]);

  const replays = await Promise.all([
    json(owner.request, 'PATCH', project, { action: 'save', albums: [KEEP] }, SUCCESS),
    json(owner.request, 'PATCH', project, { action: 'save', albums: [KEEP] }, SUCCESS),
  ]);
  const collectionId = replays[0]?.project?.save?.collectionId;
  assert.match(collectionId, /^[a-f\d-]{36}$/i);
  for (const replay of replays) assert.equal(replay.project.save.collectionId, collectionId);
  savedPath = COLLECTIONS + '/' + collectionId;
  await request(owner.request, 'PATCH', project, { action: 'save', albums: [OMIT] }, 409);

  await page.close();
  const saved = await until(async () => {
    const intake = await json(owner.request, 'GET', project);
    assert.notEqual(intake.project.save?.state, 'failed', intake.project.save?.error || 'The save worker failed.');
    return intake.project.save?.state === 'complete' && intake.project.save;
  }, 'The save worker did not finish.');
  assert.equal(saved.collectionId, collectionId);
  assert.equal(saved.items, 1);
  assert.equal(saved.copied, 1);
  const storage = await json(owner.request, 'GET', STORAGE);
  assert.equal(Number(storage.totals.activeBytes), original.length);
  assert.equal(storage.totals.activeCount, 1);

  const inventory = await json(owner.request, 'GET', COLLECTIONS);
  assert.deepEqual(inventory.collections.map(collection => collection.id), [collectionId]);
  await request(outsider.request, 'GET', savedPath, undefined, 404);
  await request(anonymous.request, 'GET', savedPath, undefined, 401);
  assert.equal((await json(outsider.request, 'GET', COLLECTIONS)).collections.length, 0);

  await request(owner.request, 'PATCH', project, { action: 'delete' }, SUCCESS);
  await until(async () => {
    const intake = await json(owner.request, 'GET', INTAKE);
    return intake.projects.every(entry => entry.id !== opened.project.id);
  }, 'Temporary intake copies did not clear.');
  removedIntake = true;
  await request(owner.request, 'GET', project + '/preview/' + keptPreview.id, undefined, 404);

  const reopened = await json(owner.request, 'GET', savedPath);
  assert.equal(reopened.collection.title, TITLE);
  assert.deepEqual(reopened.albums.map(album => album.name), [KEEP]);
  assert.equal(reopened.total, 1);
  assert.equal(reopened.items.length, 1);
  const photo = reopened.items[0];
  assert.equal(photo.album, KEEP);
  assert.equal(photo.date, DATE);
  assert.equal(photo.caption, CAPTION);
  assert.equal(photo.title, PHOTO_TITLE);
  assert.equal(photo.path, KEEP_PATH);
  assert.ok(photo.thumbnailUrl && photo.mediaUrl);
  await request(outsider.request, 'GET', photo.mediaUrl, undefined, 404);
  await request(outsider.request, 'GET', photo.thumbnailUrl, undefined, 404);
  await request(anonymous.request, 'GET', photo.mediaUrl, undefined, 401);
  await request(anonymous.request, 'GET', photo.thumbnailUrl, undefined, 401);
  assert.deepEqual(await (await request(owner.request, 'GET', photo.mediaUrl)).body(), original);
  const range = await request(owner.request, 'GET', photo.mediaUrl, undefined, 206, { Range: 'bytes=0-7' });
  assert.deepEqual(await range.body(), original.subarray(0, 8));
  const thumbnail = await request(owner.request, 'GET', photo.thumbnailUrl);
  assert.match(thumbnail.headers()['content-type'], /^image\/(?:webp|jpeg|png)/);
  assert.ok((await thumbnail.body()).length > 50);

  const collectionPage = await owner.newPage();
  await collectionPage.goto('/?intakeCollection=' + collectionId + '#collections', { waitUntil: 'domcontentloaded' });
  await collectionPage.getByRole('heading', { name: TITLE, exact: true }).waitFor();
  await collectionPage.getByRole('img', { name: PHOTO_TITLE, exact: true }).waitFor();
  assert.deepEqual(archiveWrites, []);
  assert.deepEqual((await json(owner.request, 'GET', ARCHIVE_JOBS)).jobs, []);
  console.log('Staging saved one approved album, reopened verified originals and thumbnails after intake cleanup, rejected other viewers, and created zero Arweave jobs.');
} finally {
  try {
    if (!savedPath && project) {
      const current = await owner.request.get(project);
      const save = current.ok() && (await current.json()).project.save;
      if (save?.state === 'complete') savedPath = COLLECTIONS + '/' + save.collectionId;
      else if (save) await request(owner.request, 'PATCH', project, { action: 'cancel-save' }, SUCCESS);
    }
    if (savedPath) {
      const result = await owner.request.patch(savedPath, { data: { action: 'delete' }, headers: { Origin: STAGING } });
      if (result.ok()) {
        await until(async () => {
          const storage = await json(owner.request, 'GET', STORAGE);
          return storage.totals.activeCount === 0 && storage.totals.trashCount === 0;
        }, 'The synthetic saved collection did not release its vault storage.', 45_000);
        await request(owner.request, 'GET', savedPath, undefined, 404);
      } else {
        assert.equal(result.status(), 404, 'The synthetic saved collection could not be cleaned up.');
      }
    }
    if (project && !removedIntake) {
      await until(async () => {
        const status = await owner.request.patch(project, { data: { action: 'delete' }, headers: { Origin: STAGING } });
        return status.ok() || status.status() === 404;
      }, 'The failed test import could not be cleaned up.', 45_000);
    }
  } finally {
    try {
      await Promise.all([[owner, ownerPassword], [outsider, outsiderPassword]].filter(([, password]) => password)
        .map(([context, password]) => request(context.request, 'POST', '/api/account/delete', { password })));
    } finally {
      await browser.close();
    }
  }
}
