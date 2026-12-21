import { expect, test } from '@playwright/test';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const customer = { id: 'archivist-customer', name: 'Family archivist', email: 'archive@example.com', role: 'Vault Owner' };

test('review a collection, exclude duplicates and recover the original in the standalone viewer', async ({ page, context }) => {
  await page.goto('/#archivist');
  await expect(page.getByRole('heading', { name: 'Build your family archive' })).toBeVisible({ timeout: 15_000 });
  await page.getByLabel('Collection type').selectOption('Family photos and videos');
  await page.getByLabel('Collection name').fill('Birthday archive');
  const original = Buffer.from('An original family note.');
  await expect(page.getByText('Step 1 of 3 · Add files', { exact: true })).toBeVisible();
  const picker = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Choose files', exact: true }).click();
  await (await picker).setFiles([
    { name: 'birthday-20250803.txt', mimeType: 'text/plain', buffer: original },
    { name: 'duplicate.txt', mimeType: 'text/plain', buffer: original }
  ]);
  await expect(page.getByText('Step 2 of 3 · Review files', { exact: true })).toBeVisible();
  await expect(page.getByText('1 exact duplicates detected', { exact: false })).toBeVisible();
  await expect(page.getByLabel('Group for birthday-20250803.txt')).toHaveValue('2025-08');
  await page.getByRole('button', { name: 'Approve collection' }).click();
  const secret = await page.getByRole('textbox', { name: 'Recovery key', exact: true }).inputValue();
  const viewerTab = page.waitForEvent('popup');
  await page.getByRole('link', { name: 'Open recovery viewer' }).click();
  const viewer = await viewerTab;
  await expect(viewer).toHaveURL(/\/aeterna-recovery\.html\?view=gallery#archive=[0-9a-f]{24}$/);
  await expect(viewer.getByRole('heading', { name: 'Aeterna Family Recovery' })).toBeVisible();
  await context.setOffline(true);
  const archiveList = viewer.getByRole('combobox', { name: 'Choose an archive' });
  const savedArchive = archiveList.getByRole('option', { name: /Birthday-archive\.aeterna · Created/ });
  await expect(savedArchive).toHaveJSProperty('selected', true);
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
  await expect(viewer.getByRole('article').getByRole('status')).toContainText('Verified.');
  await page.getByText('I saved the recovery key separately.').click();
  const encryptedDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download encrypted archive' }).click();
  const encrypted = readFileSync(await (await encryptedDownload).path());
  expect(encrypted.includes(original)).toBe(false);
  expect(encrypted.includes(Buffer.from('birthday-20250803.txt'))).toBe(false);
  await viewer.getByRole('button', { name: 'Lock collection' }).click();
  await expect(viewer.getByRole('article')).toHaveCount(0);
  await expect(archiveList.getByRole('option', { name: /Birthday-archive\.aeterna · Created/ })).toHaveCount(1);
  await viewer.getByRole('button', { name: 'Remove browser copy' }).click();
  await expect(savedArchive).toHaveCount(0);
  // A fresh viewer in the same browser sees the updated list after removal.
  await context.setOffline(false);
  await viewer.reload();
  await expect(archiveList.getByRole('option', { name: 'No archives listed yet' })).toBeAttached();
});

test('only queues an opaque encrypted package after explicit approval', async ({ page }) => {
  await page.route('**/api/auth/me', route => route.fulfill({ json: { user: customer } }));
  await page.route('**/api/archivist/orders', route => route.fulfill({ json: { orders: [] } }));
  await page.route('**/api/arweave/archive/price?**', route => route.fulfill({ json: { ar: '0.01', publicationAvailable: true } }));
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
    ? { id: 'one', status: 'confirmed', gatewayUrl: 'https://arweave.net/raw/example-archive', fallbackGatewayUrl: 'https://ardrive.net/example-archive' }
    : { id: 'one', status: 'failed', error: 'ARWEAVE_UPLOAD_FAILED' } }));
  await page.route('**/api/arweave/archive/retry', route => {
    expect(route.request().postDataJSON()).toEqual({ jobId: 'one' });
    retried = true;
    return route.fulfill({ json: { success: true } });
  });

  await page.goto('/#archivist');
  await page.getByLabel('Collection type').selectOption('Family photos and videos');
  await page.getByLabel('Choose archive files').setInputFiles({ name: 'Private name.txt', mimeType: 'text/plain', buffer: Buffer.from('Private story') });
  await page.getByRole('button', { name: 'Approve collection' }).click();
  await expect(page.getByRole('heading', { name: 'Optional permanent copy on Arweave' })).toBeVisible();
  await expect(page.getByText('to save your local copy before this step.')).toBeVisible();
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
  await expect(page.getByRole('link', { name: 'Get encrypted package from Arweave' })).toHaveAttribute('href', 'https://arweave.net/raw/example-archive');
  await expect(page.getByRole('link', { name: 'Get encrypted package from fallback gateway' })).toHaveAttribute('href', 'https://ardrive.net/example-archive');
  expect(uploaded?.subarray(0, 8).toString()).toBe('AETERNA1');
  expect(uploaded?.includes(Buffer.from('Private story'))).toBe(false);
  expect(uploaded?.includes(Buffer.from('Private name.txt'))).toBe(false);
});

function insurancePdf() {
  const contents = 'BT /F1 16 Tf 40 700 Td (Homeowners Insurance Policy) Tj 0 -22 Td (Renewal date: 2030-10-17) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${contents.length} >>\nstream\n${contents}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

test('builds a private emergency binder from PDF and image text and verifies a file recovered offline', async ({ page, browser }, testInfo) => {
  test.setTimeout(60_000);
  await page.goto('/#archivist');
  await expect(page.getByLabel('Collection type')).toHaveValue('Family Emergency Binder');
  await page.getByLabel('Collection name').fill('Synthetic household');
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 800;
    canvas.height = 240;
    const context = canvas.getContext('2d')!;
    context.fillStyle = 'white';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = 'black';
    context.font = 'bold 42px Arial';
    context.fillText('EMERGENCY CONTACTS', 35, 85);
    context.fillText('Example family directory', 35, 155);
    return canvas.toDataURL().split(',')[1];
  });
  const writes: string[] = [];
  page.on('request', request => { if (request.method() === 'POST' || request.method() === 'PUT') writes.push(request.url()); });
  const original = insurancePdf();
  await page.getByLabel('Choose archive files').setInputFiles([
    { name: 'scan-12.pdf', mimeType: 'application/pdf', buffer: original },
    { name: 'scan-13.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') },
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Synthetic notes <script>private</script>') },
  ]);
  await expect(page.getByLabel('Category for scan-12.pdf')).toHaveValue('Insurance', { timeout: 35_000 });
  await expect(page.getByLabel('Renewal or expiry for scan-12.pdf')).toHaveValue('2030-10-17');
  await expect(page.getByLabel('Category for scan-13.png')).toHaveValue('Emergency contacts');
  await expect(page.getByLabel('Binder coverage')).toContainText('Property records · Missing');
  await page.getByLabel('Title for scan-12.pdf').fill('Home policy');
  await page.getByRole('button', { name: 'Approve binder' }).click();

  const printed = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download printable binder' }).click();
  const html = readFileSync(await (await printed).path(), 'utf8');
  for (const text of ['Home policy', 'scan-12.pdf', '2030-10-17', 'Missing from this binder']) expect(html).toContain(text);
  const key = await page.getByRole('textbox', { name: 'Recovery key', exact: true }).inputValue();
  expect(html).not.toContain(key);
  await page.getByText('I saved the recovery key separately.').click();
  const archiveDownload = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download encrypted archive' }).click();
  const archive = readFileSync(await (await archiveDownload).path());
  for (const text of ['Home policy', 'scan-12.pdf', '2030-10-17', 'Synthetic household']) expect(archive.includes(Buffer.from(text))).toBe(false);
  await expect(page.getByText('Optional permanent copy')).toHaveCount(0);

  const viewerDownload = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Download offline viewer' }).click();
  const viewerPath = testInfo.outputPath('offline-viewer.html');
  await (await viewerDownload).saveAs(viewerPath);
  const secondDevice = await browser.newContext({ offline: true });
  try {
    const viewer = await secondDevice.newPage();
    await viewer.goto(pathToFileURL(viewerPath).href);
    await viewer.getByLabel('Recovery key').fill(key);
    await viewer.getByRole('button', { name: 'Open collection' }).click();
    await expect(viewer.getByRole('status')).toContainText('Choose your encrypted .aeterna archive');
    await expect(viewer.getByLabel('Aeterna archive')).toBeFocused();
    await viewer.getByLabel('Aeterna archive').setInputFiles(viewerPath);
    await viewer.getByRole('button', { name: 'Open collection' }).click();
    await expect(viewer.getByRole('status')).toContainText('This file is not an encrypted Aeterna archive');
    const directory = testInfo.outputPath('downloaded-archives');
    mkdirSync(directory, { recursive: true });
    const oldCopy = join(directory, 'old-binder.aeterna');
    const newCopy = join(directory, 'binder.aeterna');
    writeFileSync(oldCopy, archive);
    writeFileSync(newCopy, archive);
    writeFileSync(join(directory, 'notes.txt'), 'Unrelated download');
    const oldDate = new Date('2024-01-10T12:00:00Z');
    const newDate = new Date('2025-06-14T12:00:00Z');
    utimesSync(oldCopy, oldDate, oldDate);
    utimesSync(newCopy, newDate, newDate);
    await viewer.getByLabel('Choose archive folder').setInputFiles(directory);
    const options = viewer.getByRole('combobox', { name: 'Choose an archive' }).getByRole('option');
    await expect(options).toHaveCount(3);
    await expect(options.nth(1)).toContainText(/\/binder\.aeterna · File date .*2025/);
    await expect(options.nth(2)).toContainText(/\/old-binder\.aeterna · File date .*2024/);
    await viewer.getByRole('combobox', { name: 'Choose an archive' }).selectOption({ index: 1 });
    await viewer.getByLabel('Recovery key').fill(key);
    await viewer.getByRole('button', { name: 'Open collection' }).click();
    const photo = viewer.getByRole('button', { name: 'View photo scan-13.png' });
    await expect(photo.getByRole('img')).toHaveJSProperty('naturalWidth', 640);
    await photo.click();
    const preview = viewer.getByRole('dialog');
    await expect(preview.getByRole('img')).toHaveJSProperty('naturalWidth', 800);
    await preview.getByRole('button', { name: 'Close preview' }).click();
    await expect(preview).toBeHidden();
    const recoveredDownload = viewer.waitForEvent('download');
    await viewer.getByRole('article').filter({ hasText: 'Home policy' }).getByRole('button', { name: 'Verify and recover' }).click();
    const recovered = readFileSync(await (await recoveredDownload).path());
    expect(recovered).toEqual(original);

    await page.getByLabel('Check a recovered file').setInputFiles({ name: 'invalid.txt', mimeType: 'text/plain', buffer: Buffer.from('wrong file') });
    await expect(page.getByRole('alert')).toContainText('does not match');
    await page.getByLabel('Check a recovered file').setInputFiles({ name: 'scan-12.pdf', mimeType: 'application/pdf', buffer: recovered });
    await expect(page.getByText('Recovery verified', { exact: true })).toBeVisible();
    await page.getByText('Pilot feedback', { exact: true }).click();
    const reportDownload = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download pilot results' }).click();
    const report = JSON.parse(readFileSync(await (await reportDownload).path(), 'utf8'));
    expect(report).toEqual({ filesReviewed: 3, filesIncluded: 3, recordsCorrected: 1, secondsToArchive: expect.any(Number), recoveredFileVerified: true });
    expect(writes).toEqual([]);
  } finally {
    await secondDevice.close();
  }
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
