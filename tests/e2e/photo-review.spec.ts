import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

const captionApi = '**/api/ai/archivist-captions';

async function samplePhotos(page: Page, count: number) {
  const pngs = await page.evaluate(total => {
    const canvas = document.createElement('canvas');
    canvas.width = 960;
    canvas.height = 480;
    const context = canvas.getContext('2d')!;
    return Array.from({ length: total }, (_, index) => {
      context.fillStyle = `hsl(${index * 13}, 70%, 50%)`;
      context.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/png').split(',')[1];
    });
  }, count);
  return pngs.map((png, index) => ({
    name: `202507${String(index + 1).padStart(2, '0')}_130000.png`,
    mimeType: 'image/png',
    buffer: Buffer.from(png, 'base64'),
  }));
}

test.beforeEach(async ({ page }) => {
  await page.goto('/#archivist');
  await page.getByLabel('Collection type').selectOption('Family photos and videos');
});

test('shows local thumbnails and keeps edits across pages without sending photos before consent', async ({ page }) => {
  const batches: string[][] = [];
  await page.route(captionApi, route => {
    const { images } = route.request().postDataJSON();
    batches.push(images);
    return route.fulfill({ json: { captions: images.map(() => 'A suggested caption') } });
  });
  const photos = await samplePhotos(page, 25);
  await page.getByLabel('Choose archive files').setInputFiles(photos);
  await expect(page.getByRole('img', { name: photos[0].name })).toBeVisible();
  await expect(page.getByLabel(`Caption for ${photos[0].name}`)).toHaveValue('July 1, 2025');
  await page.getByRole('button', { name: `Preview ${photos[0].name}` }).click();
  const dialog = page.getByRole('dialog', { name: 'Photo preview' });
  await expect(dialog.getByRole('img')).toHaveJSProperty('naturalWidth', 960);
  await dialog.getByLabel(`Caption for ${photos[0].name}`).fill('Our family picnic');
  await dialog.getByRole('button', { name: 'Close preview' }).click();
  await expect(dialog).not.toBeVisible();
  await page.getByRole('button', { name: 'Next page' }).click();
  await page.getByLabel(`Include ${photos[24].name}`).uncheck();
  await page.getByRole('button', { name: 'Previous page' }).click();
  await expect(page.getByLabel(`Caption for ${photos[0].name}`)).toHaveValue('Our family picnic');
  expect(batches).toHaveLength(0);
  await page.getByRole('button', { name: 'Caption 23 photos', exact: true }).click();
  await expect(page.getByLabel(`Caption for ${photos[23].name}`)).toHaveValue('A suggested caption');
  expect(batches.map(batch => batch.length)).toEqual([6, 6, 6, 5]);
  await expect(page.getByLabel(`Caption for ${photos[0].name}`)).toHaveValue('Our family picnic');
});

test('automatically captions approved previews, protects live edits and retries only missing suggestions', async ({ page }) => {
  const batches: string[][] = [];
  const firstResponse = Promise.withResolvers<void>();
  await page.route(captionApi, async route => {
    const body = route.request().postDataJSON();
    expect(Object.keys(body)).toEqual(['images']);
    batches.push(body.images);
    if (batches.length === 1) await firstResponse.promise;
    const captions = body.images.map((_: string, index: number) =>
      batches.length === 1 && index === 1 ? null : `Batch ${batches.length} photo ${index + 1}`);
    await route.fulfill({ json: { captions } });
  });
  const photos = await samplePhotos(page, 9);
  await page.getByLabel('Automatically caption my photos').check();
  await page.getByLabel('Choose archive files').setInputFiles([
    ...photos,
    { ...photos[0], name: 'copy.png' },
    { name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('Private note') },
  ]);
  const approve = page.getByRole('button', { name: 'Approve collection' });
  try {
    await expect.poll(() => batches.length).toBe(1);
    await expect(approve).toBeDisabled();
    await expect(page.getByLabel('Include copy.png')).not.toBeChecked();
    await page.getByLabel(`Caption for ${photos[0].name}`).fill('My favorite photo');
    await page.getByLabel(`Include ${photos[8].name}`).uncheck();
  } finally {
    firstResponse.resolve();
  }
  await expect(page.getByLabel(`Caption for ${photos[7].name}`)).toHaveValue('Batch 2 photo 2');
  await page.getByRole('button', { name: 'Retry 1 photo', exact: true }).click();
  await expect(page.getByLabel(`Caption for ${photos[1].name}`)).toHaveValue('Batch 3 photo 1');
  expect(batches.map(batch => batch.length)).toEqual([6, 2, 1]);
  expect(batches[2][0]).toEqual(batches[0][1]);
  for (const image of batches.flat()) expect(image).toMatch(/^data:image\/jpeg;base64,\/9j\//);
  const width = await page.evaluate(async src => {
    const image = new Image();
    image.src = src;
    await image.decode();
    return image.naturalWidth;
  }, batches[0][0]);
  expect(width).toBeLessThanOrEqual(640);
  await approve.click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download private inventory' }).click();
  const inventory = JSON.parse(readFileSync(await (await download).path(), 'utf8'));
  expect(inventory.files).toHaveLength(9);
  expect(inventory.files[0].caption).toBe('My favorite photo');
  expect(inventory.files[1].caption).toBe('Batch 3 photo 1');
  expect(inventory.files.at(-1).name).toBe('note.txt');
});

test('stopping a batch leaves local captions intact and resuming sends each image only once', async ({ page }) => {
  const batches: number[] = [];
  const paused = Promise.withResolvers<void>();
  await page.route(captionApi, async route => {
    const { images } = route.request().postDataJSON();
    batches.push(images.length);
    const cancelled = batches.length === 1;
    if (cancelled) await paused.promise;
    const captions = images.map((_: string, index: number) => cancelled ? 'Cancelled' : `New caption ${index + 1}`);
    await route.fulfill({ json: { captions } });
  });
  const photos = await samplePhotos(page, 7);
  await page.getByLabel('Choose archive files').setInputFiles([...photos, { ...photos[0], name: 'copy.png' }]);
  await page.getByLabel('Include copy.png').check();
  const start = page.getByRole('button', { name: 'Caption 8 photos', exact: true });
  await start.click();
  try {
    await expect.poll(() => batches).toEqual([6]);
    await page.getByRole('button', { name: 'Stop captioning' }).click();
  } finally {
    paused.resolve();
  }
  const original = page.getByLabel(`Caption for ${photos[0].name}`);
  await expect(original).toHaveValue('July 1, 2025');
  await start.click();
  await expect(page.getByLabel(`Caption for ${photos[6].name}`)).toHaveValue('New caption 1');
  await expect(original).toHaveValue('New caption 1');
  await expect(page.getByLabel('Caption for copy.png')).toHaveValue('New caption 1');
  expect(batches).toEqual([6, 6, 1]);
});

test('opens large local selections in separate parts and remembers approved captions for identical photos', async ({ page }) => {
  const batches: number[] = [];
  await page.route(captionApi, route => {
    const { images } = route.request().postDataJSON();
    batches.push(images.length);
    return route.fulfill({ json: { captions: images.map(() => 'A new photo') } });
  });
  const [first, second] = await samplePhotos(page, 2);
  const filler = Array.from({ length: 499 }, (_, i) => ({
    name: `note-${i}.txt`, mimeType: 'text/plain', buffer: Buffer.from('Note ' + i),
  }));
  await page.getByLabel('Choose archive files').setInputFiles([first, ...filler, { ...first, name: 'same.png' }, second]);
  await expect(page.getByRole('heading', { name: /Part 1 of 2/ })).toBeVisible({ timeout: 15_000 });
  await page.getByLabel(`Caption for ${first.name}`).fill('My favorite beach');
  await page.getByRole('button', { name: 'Approve collection' }).click();
  const firstKey = await page.getByRole('textbox', { name: 'Recovery key' }).inputValue();
  const next = page.getByRole('button', { name: /Review part 2/ });
  await expect(next).toBeDisabled();
  await page.getByText('I saved the recovery key separately.').click();
  await expect(next).toBeDisabled();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download encrypted archive' }).click();
  expect((await download).suggestedFilename()).toMatch(/^Part-1-of-2.*\.aeterna$/);
  await page.getByLabel(/Send small photo previews from the next part/).check();
  await next.click();
  await expect(page.getByRole('heading', { name: /Part 2 of 2/ })).toBeVisible();
  await expect(page.getByLabel('Caption for same.png')).toHaveValue('My favorite beach');
  await expect(page.getByLabel(`Caption for ${second.name}`)).toHaveValue('A new photo');
  expect(batches).toEqual([1]);
  await page.getByRole('button', { name: 'Approve collection' }).click();
  expect(await page.getByRole('textbox', { name: 'Recovery key' }).inputValue()).not.toBe(firstKey);
  await expect(page.getByRole('button', { name: 'Download encrypted archive' })).toBeDisabled();
});
