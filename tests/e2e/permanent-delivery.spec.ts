import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, type Download, type Page } from '@playwright/test';
import { png } from '../staging/intake-fixtures.mjs';

const collectionId = '8b9a09c2-0e95-4e54-80be-5bbbba7d4fd9';
const itemId = '7911d00b-5701-4b53-b3c5-04efc6506030';
const jobId = '1722a9e2-2729-4b38-80cf-5b0284acf666';
const transaction = 'P'.repeat(43);
const collectionTitle = 'Synthetic delivery collection';
const photoName = 'fixture-photo.png';
const photoTitle = 'A synthetic family photo';
const confirmedAt = '2026-10-22T15:00:00.000Z';
const captureDate = '2017-04-28';
const fileKey = Buffer.alloc(32, 31);
const mediaIv = Buffer.alloc(12, 18);
const original = png();
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const originalHash = digest(original);
const collectionApi = '/api/archivist/saved-collections/' + collectionId;
const deliveryApi = collectionApi + '/permanent-delivery';
const gateway = 'https://arweave.net/raw/' + transaction;

function seal(plain: Buffer, key: Buffer, iv: Buffer) {
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

const ciphertext = seal(original, fileKey, mediaIv);
const payloadHash = digest(ciphertext);
const receipt = { jobId, title: photoTitle, transactionId: transaction, confirmedAt, payloadHash, sizeBytes: ciphertext.length, exportable: true };
const manifestFile = {
  ...receipt, name: photoName, album: 'Family photos', caption: photoTitle, date: captureDate, mimeType: 'image/png',
  sourceHash: originalHash, iv: mediaIv.toString('base64'), fileKey: fileKey.toString('base64url'),
};
const summary = { id: collectionId, title: collectionTitle, bytes: original.length, albumCount: 1, savedAt: confirmedAt, itemCount: 2 };

async function downloadFrom(page: Page, action: () => Promise<void>): Promise<Download> {
  const wait = page.waitForEvent('download');
  await action();
  const file = await wait;
  expect(await file.failure()).toBeNull();
  return file;
}

async function unlock(page: Page, file: string | { name: string; mimeType: string; buffer: Buffer }, key: string) {
  await page.locator('#archive').setInputFiles(file);
  await page.getByLabel('Recovery key', { exact: true }).fill(key);
  await page.getByRole('button', { name: 'Open collection', exact: true }).click();
}

async function verifyOriginalPhoto(page: Page) {
  await page.getByRole('button', { name: 'View photo ' + photoName, exact: true }).click();
  const preview = page.getByRole('dialog').getByRole('img', { name: photoTitle });
  await expect(preview).toBeVisible();
  const decoded = await preview.evaluate(async (image: HTMLImageElement) => {
    await image.decode();
    return { width: image.naturalWidth, height: image.naturalHeight };
  });
  expect(decoded).toEqual({ width: 480, height: 320 });
  await page.getByRole('button', { name: 'Close preview', exact: true }).click();
}

function readIndex(archive: Buffer, secret: string) {
  expect(archive.subarray(0, 8).toString()).toBe('AETERNA2');
  const end = 24 + archive.readUInt32BE(20);
  const encrypted = archive.subarray(24, end);
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(secret, 'hex'), archive.subarray(8, 20));
  decipher.setAuthTag(encrypted.subarray(-16));
  return {
    index: JSON.parse(Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]).toString('utf8')),
    body: archive.subarray(end),
  };
}

test('delivers verified receipts and independently opens both recovery formats', async ({ page, browser, baseURL }, testInfo) => {
  test.setTimeout(60_000);
  const appOrigin = new URL(baseURL!).origin;
  const localReads: string[] = [];
  const unapprovedWrites: string[] = [];
  const blockedThirdParties: string[] = [];
  await page.addInitScript(() => Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true }));
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (!['http:', 'https:'].includes(url.protocol)) return route.continue();
    if (url.origin !== appOrigin) {
      blockedThirdParties.push(url.hostname);
      if (request.method() !== 'GET') unapprovedWrites.push(request.method() + ' ' + url.href);
      return route.abort();
    }

    const path = url.pathname;
    if (request.method() !== 'GET') {
      // The kit endpoint is a read of the already confirmed fixture keys, and stays mocked.
      if (request.method() === 'POST' && path === deliveryApi + '/kit') {
        expect(request.postData()).toBeNull();
        localReads.push('kit');
        return route.fulfill({ json: { files: [manifestFile] } });
      }
      if (request.method() === 'POST' && path === '/api/vault/sync') return route.fulfill({ json: { success: true } });
      unapprovedWrites.push(request.method() + ' ' + path);
      return route.abort();
    }

    if (path === '/api/auth/me') return route.fulfill({ json: { user: { id: 'synthetic-owner', name: 'Synthetic owner', email: 'owner@example.test', role: 'Vault Owner' } } });
    if (path === '/api/vault/data') return route.fulfill({ json: { data: { memories: [], letters: [], memorials: [], heirs: [] }, revision: 1 } });
    if (path === '/api/notifications') return route.fulfill({ json: { notifications: [], unread: 0 } });
    if (path === '/api/archivist/projects') return route.fulfill({ json: { projects: [], sourceCount: 0 } });
    if (path === '/api/archivist/saved-collections') return route.fulfill({ json: { collections: [summary], total: 1, offset: 0, limit: 24 } });
    if (path === collectionApi) return route.fulfill({ json: {
      collection: summary, albums: [{ name: 'Family photos', count: 1 }], albumTotal: 1, albumOffset: 0, albumLimit: 24,
      items: [{ id: itemId, album: 'Family photos', title: photoTitle, path: photoName, caption: photoTitle,
        date: captureDate, size: original.length, mimeType: 'image/png', thumbnailUrl: collectionApi + '/items/' + itemId + '/thumbnail', mediaUrl: null }],
      total: 1, offset: 0, limit: 24,
    } });
    if (path === collectionApi + '/items/' + itemId + '/thumbnail') return route.fulfill({ contentType: 'image/png', body: original });
    if (path === collectionApi + '/arweave-approval') return route.fulfill({ json: { batch: null } });
    if (path === deliveryApi) {
      expect(url.searchParams.get('offset')).toBe('0');
      expect(url.searchParams.get('limit')).toBe('24');
      return route.fulfill({ json: { total: 2, confirmed: 1, exportable: 1, offset: 0, limit: 24, receipts: [receipt] } });
    }
    if (path === deliveryApi + '/ciphertext/' + jobId) {
      localReads.push('ciphertext');
      return route.fulfill({ contentType: 'application/octet-stream', body: ciphertext });
    }
    if (path === '/api/arweave/archive/verify/' + jobId) {
      localReads.push('verify');
      return route.fulfill({ json: { verified: true, hash: payloadHash, size: ciphertext.length } });
    }
    if (path === '/api/arweave/archive/receipt/' + jobId) {
      localReads.push('receipt');
      return route.fulfill({
        headers: { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="synthetic-receipt.json"' },
        body: JSON.stringify({ id: jobId, status: 'confirmed', name: photoName, transactionId: transaction, payloadHash, encryptedBytes: ciphertext.length, confirmedAt }),
      });
    }
    if (path.startsWith('/api/')) return route.fulfill({ status: 404, json: { error: 'Unmocked local endpoint.' } });
    return route.continue();
  });

  await page.goto('/?intakeCollection=' + collectionId + '#collections');
  const delivery = page.getByRole('region', { name: 'Permanent delivery', exact: true });
  await expect(delivery.getByText('1 of 2 saved files confirmed on Arweave')).toBeVisible();
  await expect(delivery.getByText('1 saved file is outside this kit.')).toBeVisible();
  await expect(delivery.getByRole('link', { name: 'Open signed-in recovery' })).toHaveAttribute('href', '/family-recovery');
  await expect(delivery.getByText(transaction, { exact: true })).toBeVisible();
  await expect(delivery.locator('time')).toHaveAttribute('datetime', confirmedAt);
  expect(localReads).toEqual([]);
  await delivery.getByRole('button', { name: 'Verify encrypted copy' }).click();
  await expect(delivery.getByText('Both gateways matched the encrypted file’s receipt.')).toBeVisible();
  const receiptLink = delivery.getByRole('link', { name: 'Download receipt' });
  await expect(receiptLink).toHaveAttribute('href', '/api/arweave/archive/receipt/' + jobId);
  await expect(receiptLink).toHaveAttribute('download', '');
  const receiptBytes = await receiptLink.evaluate(async (link: HTMLAnchorElement) => {
    const response = await fetch(link.href, { cache: 'no-store' });
    if (!response.ok || !response.headers.get('Content-Disposition')?.startsWith('attachment;')) {
      throw new Error('Expected a downloadable archive receipt.');
    }
    return response.text();
  });
  expect(JSON.parse(receiptBytes)).toMatchObject({ id: jobId, status: 'confirmed', transactionId: transaction, payloadHash, encryptedBytes: ciphertext.length, confirmedAt });
  expect(receiptBytes).not.toContain(manifestFile.fileKey);

  const offline = await downloadFrom(page, () => delivery.getByRole('button', { name: 'Download recovery kit', exact: true }).click());
  const key = await downloadFrom(page, () => delivery.getByRole('button', { name: 'Save recovery key', exact: true }).click());
  const remote = await downloadFrom(page, () => delivery.getByRole('button', { name: 'Save Arweave recovery file', exact: true }).click());
  const standalone = await downloadFrom(page, () => delivery.getByRole('link', { name: 'Download offline viewer', exact: true }).click());
  const offlinePath = testInfo.outputPath(offline.suggestedFilename());
  const remotePath = testInfo.outputPath(remote.suggestedFilename());
  const viewerPath = testInfo.outputPath('downloaded-aeterna-recovery.html');
  await Promise.all([offline.saveAs(offlinePath), remote.saveAs(remotePath), standalone.saveAs(viewerPath)]);
  const secret = (await readFile((await key.path())!, 'utf8')).trim();
  expect(secret).toMatch(/^[0-9a-f]{64}$/);
  expect(remote.suggestedFilename()).toMatch(/-arweave\.aeterna$/);
  const packed = readIndex(await readFile(offlinePath), secret);
  const portable = readIndex(await readFile(remotePath), secret);
  expect(packed.index).toMatchObject({ title: collectionTitle, mode: 'offline', files: [{ name: photoName, size: ciphertext.length, hash: originalHash,
    permanent: { transactionId: transaction, payloadHash } }] });
  expect(packed.body).toEqual(ciphertext);
  expect(portable.index).toEqual({ ...packed.index, mode: 'arweave' });
  expect(portable.body).toHaveLength(0);
  expect(localReads).toEqual(['verify', 'receipt', 'kit', 'ciphertext']);
  expect(unapprovedWrites).toEqual([]);
  expect(blockedThirdParties).not.toContain('arweave.net');

  const offlineContext = await browser.newContext({ acceptDownloads: true, serviceWorkers: 'block' });
  try {
    const offlineNetwork: string[] = [];
    await offlineContext.route(/^https?:/, route => {
      offlineNetwork.push(route.request().url());
      return route.abort();
    });
    const local = await offlineContext.newPage();
    await local.goto(pathToFileURL(viewerPath).href);
    const wrong = (secret[0] === '0' ? '1' : '0') + secret.slice(1);
    await unlock(local, offlinePath, wrong);
    await expect(local.locator('#status')).toContainText('The recovery key is incorrect or the archive is damaged.');
    await expect(local.getByRole('heading', { name: collectionTitle })).not.toBeVisible();
    await unlock(local, offlinePath, secret);
    await expect(local.getByRole('heading', { name: collectionTitle })).toBeVisible();
    await verifyOriginalPhoto(local);
    const recovered = await downloadFrom(local, () => local.getByRole('button', { name: 'Verify and recover', exact: true }).click());
    const restored = await readFile((await recovered.path())!);
    expect(restored).toEqual(original);
    expect(digest(restored)).toBe(originalHash);
    expect(offlineNetwork).toEqual([]);
  } finally {
    await offlineContext.close();
  }

  const portableContext = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const portableNetwork: { url: string; method: string }[] = [];
    await portableContext.route(/^https?:/, route => {
      const request = route.request();
      portableNetwork.push({ url: request.url(), method: request.method() });
      if (request.url() !== gateway || request.method() !== 'GET') return route.abort();
      expect(request.headers().cookie).toBeUndefined();
      expect(request.headers().authorization).toBeUndefined();
      return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/octet-stream' }, body: ciphertext });
    });
    const local = await portableContext.newPage();
    await local.goto(pathToFileURL(viewerPath).href);
    await unlock(local, remotePath, secret);
    await expect(local.getByText(/Files come directly from Arweave/)).toBeVisible();
    expect(portableNetwork).toEqual([]);
    await verifyOriginalPhoto(local);
    expect(portableNetwork).toEqual([{ url: gateway, method: 'GET' }]);
    expect(await portableContext.cookies()).toEqual([]);
  } finally {
    await portableContext.close();
  }
});

test('opens a genuine AETERNA1 archive with the standalone viewer offline', async ({ browser }) => {
  const title = 'Legacy synthetic collection';
  const key = Buffer.alloc(32, 67);
  const legacyIv = Buffer.alloc(12, 45);
  const indexIv = Buffer.alloc(12, 29);
  const body = seal(original, key, legacyIv);
  const index = seal(Buffer.from(JSON.stringify({ title, story: 'An existing archive.', files: [{
    name: photoName, type: 'image/png', caption: photoTitle, group: 'Family photos', date: captureDate,
    size: body.length, hash: originalHash, iv: Array.from(legacyIv),
  }] })), key, indexIv);
  const header = Buffer.alloc(24);
  header.write('AETERNA1');
  indexIv.copy(header, 8);
  header.writeUInt32BE(index.length, 20);
  const archive = { name: 'legacy.aeterna', mimeType: 'application/octet-stream', buffer: Buffer.concat([header, index, body]) };
  const context = await browser.newContext({ serviceWorkers: 'block' });
  try {
    const network: string[] = [];
    await context.route(/^https?:/, route => { network.push(route.request().url()); return route.abort(); });
    const local = await context.newPage();
    await local.goto(pathToFileURL(resolve('public', 'aeterna-recovery.html')).href);
    await unlock(local, archive, key.toString('hex'));
    await expect(local.getByRole('heading', { name: title })).toBeVisible();
    await verifyOriginalPhoto(local);
    const recovered = await downloadFrom(local, () => local.getByRole('button', { name: 'Verify and recover', exact: true }).click());
    expect(await readFile((await recovered.path())!)).toEqual(original);
    expect(network).toEqual([]);
  } finally {
    await context.close();
  }
});
