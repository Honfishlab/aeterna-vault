import { expect, test } from '@playwright/test';
import type { ArchivistProjectSummary } from '../../src/lib/archivistTypes';
import type { IntakeInventory, IntakeList, IntakeProject } from '../../src/lib/intakeClient';

const user = {
  id: 'vault-owner',
  name: 'Vault Owner',
  email: 'owner@example.com',
  role: 'Vault Owner',
  authMethod: 'Email & Passcode',
  signedInAt: '2026-08-25T12:00:00.000Z',
  securityLevel: 'Quantum-Proof AES-GCM',
};

const oldDraft: ArchivistProjectSummary = {
  id: 'old-draft',
  title: 'Older project plan',
  brief: 'Group existing files by year.',
  useAi: false,
  sourceAlbum: '',
  status: 'draft',
  createdAt: '2026-08-13T12:00:00.000Z',
  updatedAt: '2026-08-13T12:00:00.000Z',
  approvedAt: null,
  albumCount: 0,
  itemCount: 0,
};

const readyImport: IntakeProject = {
  id: 'ready-import',
  title: 'Summer photos',
  state: 'review',
  bytes: 100,
  files: 1,
  expiresAt: null,
  useAi: true,
  counts: { done: 1 },
};

const readyInventory: IntakeInventory = {
  project: readyImport,
  items: [{
    id: 'lake-photo',
    path: 'Summer/IMG_0123.jpg',
    title: 'By the lake',
    caption: 'Blue water and a tree-lined shore.',
    aiCaption: true,
    date: '2019-07-13T12:00:00.000Z',
    state: 'done',
    size: 100,
    thumbnail: true,
    album: 'Summer',
  }],
  total: 1,
  albums: [{ name: 'Summer', count: 1, bytes: 100, previewId: 'lake-photo' }],
};

const limits = { bytes: 100_000_000_000, files: 50_000 };
const preview = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAGCAIAAABxZ0isAAAAGElEQVR4nGMwKZiDFTGQLqEb54wVkS4BAPjfMVFYPdoDAAAAAElFTkSuQmCC', 'base64');

test.beforeEach(async ({ page }) => {
  await page.route('**/api/auth/me', route => route.fulfill({ json: { user } }));
  await page.route('**/api/vault/data', route => route.fulfill({ json: { data: { memories: [], letters: [], memorials: [], heirs: [] }, revision: 1 } }));
  await page.route('**/api/vault/sync', route => route.fulfill({ json: { success: true, revision: 2 } }));
  await page.route('**/api/notifications', route => route.fulfill({ json: { notifications: [], unread: 0 } }));
  await page.route('**/api/archivist/projects', route => route.fulfill({ json: { projects: [oldDraft], sourceCount: 1, aiAvailable: true } }));
  await page.route('**/api/archivist/projects/old-draft', route => route.fulfill({ json: { project: oldDraft } }));
});

test('opens the file picker without a project plan and creates one import on transfer', async ({ page }) => {
  const content = Buffer.from('My first archive file.');
  const operations: string[] = [];
  const createRequests: unknown[] = [];
  let uploadProject: IntakeProject | undefined;

  await page.route('**/api/archivist/intake', async route => {
    if (route.request().method() === 'POST') {
      createRequests.push(route.request().postDataJSON());
      operations.push('create');
      uploadProject = { id: 'new-upload', title: 'My archive', state: 'upload', bytes: 0, files: 0, expiresAt: null, useAi: false, counts: {} };
      return route.fulfill({ status: 201, json: { project: uploadProject } });
    }
    const response: IntakeList = { enabled: true, projects: uploadProject ? [uploadProject] : [], limits };
    return route.fulfill({ json: response });
  });
  await page.route(/\/api\/archivist\/intake\/new-upload(?:\?|$)/, route => {
    return route.fulfill({ json: { project: uploadProject, items: [], total: 0, albums: [] } });
  });
  await page.route('**/api/archivist/intake/new-upload/files', route => {
    operations.push('register');
    expect(route.request().postDataJSON()).toMatchObject({ files: [{ path: 'first-file.txt', size: content.length }] });
    return route.fulfill({ json: { files: [{ id: 'first-file', state: 'upload' }] } });
  });
  await page.route('**/api/archivist/intake/new-upload/files/first-file', route => {
    const { action, number } = route.request().postDataJSON();
    operations.push(action);
    if (action === 'resume') return route.fulfill({ json: { state: 'upload', partSize: content.length, parts: [] } });
    if (action === 'sign') {
      expect(number).toBe(1);
      return route.fulfill({ json: { url: new URL('/test-intake-part', page.url()).href, bytes: content.length } });
    }
    expect(action).toBe('complete');
    uploadProject = { ...uploadProject!, bytes: content.length, files: 1, counts: { ready: 1 } };
    return route.fulfill({ json: { state: 'ready' } });
  });
  await page.route('**/test-intake-part', route => {
    operations.push('upload');
    expect(route.request().method()).toBe('PUT');
    expect(route.request().postDataBuffer()).toEqual(content);
    return route.fulfill({ status: 200, body: '' });
  });

  await page.goto('/#archivist');
  await expect(page.getByRole('heading', { name: 'My Archivist' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Project plan' })).toBeHidden();
  await page.getByRole('button', { name: 'Add files', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Archive name' })).toBeHidden();
  expect(createRequests).toHaveLength(0);

  const picker = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Choose files', exact: true }).click();
  await (await picker).setFiles({ name: 'first-file.txt', mimeType: 'text/plain', buffer: content });
  expect(createRequests).toHaveLength(0);
  await page.getByRole('button', { name: 'Transfer selected files' }).click();

  await expect(page.getByText(/Transfer complete/)).toBeVisible();
  await expect(page).toHaveURL(/intake=new-upload/);
  await expect(page.getByRole('button', { name: 'Prepare for review' })).toBeEnabled();
  expect(operations).toEqual(['create', 'register', 'resume', 'sign', 'upload', 'complete']);
  expect(createRequests).toEqual([{ title: 'My archive', useAi: false }]);
  await page.locator('main').getByRole('button', { name: 'My Archivist', exact: true }).click();
  await page.getByRole('button', { name: 'Add files', exact: true }).click();
  await expect(page).toHaveURL(/intake=new-upload/);
  await expect(page.getByRole('button', { name: 'Prepare for review' })).toBeEnabled();
  expect(createRequests).toHaveLength(1);
});

test('opens an existing thumbnail review from the mobile archivist', async ({ page }) => {
  const response: IntakeList = { enabled: true, projects: [readyImport], limits };
  await page.route('**/api/archivist/intake', route => route.fulfill({ json: response }));
  await page.route(/\/api\/archivist\/intake\/ready-import(?:\?|$)/, route => route.fulfill({ json: readyInventory }));
  await page.route('**/api/archivist/intake/ready-import/preview/lake-photo', route => route.fulfill({ contentType: 'image/png', body: preview }));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/#archivist');
  await expect(page.getByRole('button', { name: 'Add files', exact: true })).toBeDisabled();
  await expect(page.getByRole('heading', { name: 'Project plan' })).toBeHidden();
  await page.getByText('Organize files already in my vault', { exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Project plan' })).toBeVisible();
  await page.getByText('Organize files already in my vault', { exact: true }).click();

  await page.getByRole('button', { name: 'Review your archive', exact: true }).click();
  await expect(page).toHaveURL(/intake=ready-import/);
  const thumbnail = page.getByRole('img', { name: 'By the lake' });
  await expect(thumbnail).toBeVisible();
  await expect(thumbnail).toHaveJSProperty('naturalWidth', 8);
  await expect(page.getByText('Blue water and a tree-lined shore.')).toBeVisible();
});
