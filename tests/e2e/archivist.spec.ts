import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';

const customer = { id: 'archivist-customer', name: 'Family archivist', email: 'archive@example.com', role: 'Vault Owner' };

test('review a collection, exclude duplicates and recover the original in the standalone viewer', async ({ page, browser }) => {
  await page.goto('/#archivist');
  await expect(page.getByRole('heading', { name: 'Build your family archive' })).toBeVisible({ timeout: 15_000 });
  await page.getByLabel('Collection name').fill('Birthday archive');
  const original = Buffer.from('An original family note.');
  await page.getByLabel('Choose archive files').setInputFiles([
    { name: 'birthday-20250803.txt', mimeType: 'text/plain', buffer: original },
    { name: 'duplicate.txt', mimeType: 'text/plain', buffer: original }
  ]);
  await expect(page.getByText('1 exact duplicates detected', { exact: false })).toBeVisible();
  await expect(page.getByLabel('Group for birthday-20250803.txt')).toHaveValue('2025-08');
  await page.getByRole('button', { name: 'Approve collection' }).click();
  const secret = await page.getByRole('textbox', { name: 'Recovery key', exact: true }).inputValue();
  await page.getByText('I saved the recovery key separately.').click();
  const encryptedDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download encrypted archive' }).click();
  const encrypted = readFileSync(await (await encryptedDownload).path());
  expect(encrypted.includes(original)).toBe(false);
  expect(encrypted.includes(Buffer.from('birthday-20250803.txt'))).toBe(false);

  const independent = await browser.newContext();
  const viewer = await independent.newPage();
  await viewer.goto('/aeterna-recovery.html');
  await independent.setOffline(true);
  await viewer.getByLabel('Aeterna archive').setInputFiles({ name: 'family.aeterna', mimeType: 'application/octet-stream', buffer: encrypted });
  await viewer.getByLabel('Recovery key').fill('0'.repeat(64));
  await viewer.getByRole('button', { name: 'Open collection' }).click();
  await expect(viewer.getByRole('status')).toContainText('recovery key is incorrect');
  await viewer.getByLabel('Recovery key').fill(secret);
  await viewer.getByRole('button', { name: 'Open collection' }).click();
  await expect(viewer.getByRole('heading', { name: 'Birthday archive' })).toBeVisible();
  await expect(viewer.getByRole('heading', { name: 'duplicate.txt' })).toHaveCount(0);
  const recoveredDownload = viewer.waitForEvent('download');
  await viewer.getByRole('button', { name: 'Verify and recover' }).click();
  const recovered = await recoveredDownload;
  expect(recovered.suggestedFilename()).toBe('birthday-20250803.txt');
  expect(readFileSync(await recovered.path())).toEqual(original);
  await independent.close();
});

test('only queues an opaque encrypted package after explicit approval', async ({ page }) => {
  await page.route('**/api/auth/me', route => route.fulfill({ json: { user: customer } }));
  await page.route('**/api/archivist/orders', route => route.fulfill({ json: { orders: [] } }));
  await page.route('**/api/arweave/archive/price?**', route => route.fulfill({ json: { ar: '0.01' } }));
  let uploaded: Buffer | null = null;
  await page.route('**/api/arweave/archive/presign', route => {
    const request = route.request().postDataJSON();
    expect(request.name).toMatch(/^Family archive [\da-f-]+\.aeterna$/);
    expect(request.encryptionMetadata.format).toBe('aeterna-package-v1');
    expect(request).not.toHaveProperty('albumName');
    return route.fulfill({ json: { jobId: 'one', uploadUrl: '/fake-archive-storage' } });
  });
  await page.route('**/fake-archive-storage', route => {
    uploaded = route.request().postDataBuffer();
    return route.fulfill({ status: 200 });
  });
  await page.route('**/api/arweave/archive/complete', route => route.fulfill({ json: { receipt: { receiptUrl: '/api/arweave/archive/receipt/one' } } }));
  let retried = false;
  await page.route('**/api/arweave/archive/receipt/one?format=json', route => route.fulfill({ json: retried
    ? { id: 'one', status: 'confirmed', gatewayUrl: 'https://arweave.net/example-archive' }
    : { id: 'one', status: 'failed', error: 'ARWEAVE_UPLOAD_FAILED' } }));
  await page.route('**/api/arweave/archive/retry', route => {
    expect(route.request().postDataJSON()).toEqual({ jobId: 'one' });
    retried = true;
    return route.fulfill({ json: { success: true } });
  });

  await page.goto('/#archivist');
  await page.getByLabel('Choose archive files').setInputFiles({ name: 'Private name.txt', mimeType: 'text/plain', buffer: Buffer.from('Private story') });
  await page.getByRole('button', { name: 'Approve collection' }).click();
  await page.getByText('I saved the recovery key separately.').click();
  await page.getByRole('button', { name: 'Download encrypted archive' }).click();
  const queue = page.getByRole('button', { name: 'Queue permanent copy' });
  await expect(queue).toBeDisabled();
  expect(uploaded).toBeNull();
  await page.getByText('I approve placing the encrypted package', { exact: false }).click();
  await queue.click();
  await expect(page.getByRole('link', { name: 'Open live archive receipt' })).toBeVisible();
  await expect(page.getByText('The archive needs attention', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Retry permanent copy' }).click();
  await expect(page.getByText('Confirmed and ready to recover', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Get encrypted package from Arweave' })).toHaveAttribute('href', 'https://arweave.net/example-archive');
  expect(uploaded?.subarray(0, 8).toString()).toBe('AETERNA1');
  expect(uploaded?.includes(Buffer.from('Private story'))).toBe(false);
  expect(uploaded?.includes(Buffer.from('Private name.txt'))).toBe(false);
});

test('requests a quote using only the chosen service and exposes progress', async ({ page }) => {
  await page.route('**/api/auth/me', route => route.fulfill({ json: { user: customer } }));
  let requested = false;
  await page.route('**/api/archivist/orders', route => {
    if (route.request().method() === 'POST') {
      expect(route.request().postDataJSON()).toEqual({ action: 'request', package: 'care' });
      requested = true;
      return route.fulfill({ status: 201, json: { ok: true } });
    }
    return route.fulfill({ json: { orders: requested ? [{ id: 'one', package: 'care', status: 'requested' }] : [] } });
  });
  await page.goto('/#archivist');
  await page.getByRole('combobox', { name: 'Service', exact: true }).selectOption('care');
  await page.getByRole('button', { name: 'Request quote' }).click();
  await expect(page.getByText('requested', { exact: true })).toBeVisible();
});
