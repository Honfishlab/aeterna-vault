import type { IntakeDeviceFile } from './intakeDeviceFiles';

export type IntakeItemState = 'upload' | 'ready' | 'done' | 'duplicate' | 'excluded' | 'error';
export type IntakeProjectState = 'upload' | 'queued' | 'processing' | 'review' | 'deleting' | 'deleted';

export interface IntakeSave {
  state: 'queued' | 'copying' | 'failed' | 'complete' | 'deleting';
  copied: number;
  items: number;
  bytes: number;
  collectionId: string;
  error?: string | null;
}

export interface IntakeProject {
  id: string;
  title: string;
  state: IntakeProjectState;
  bytes: number;
  files: number;
  expiresAt: string | null;
  useAi: boolean;
  extended?: boolean;
  aiStatus?: 'pending' | 'running' | 'disabled' | 'unavailable' | 'complete' | 'partial';
  counts: Partial<Record<IntakeItemState, number>>;
  processed?: number;
  save?: IntakeSave | null;
}

export interface IntakeItem {
  id: string;
  path: string;
  size: number;
  state: IntakeItemState;
  album?: string | null;
  date?: string | null;
  dateSource?: string | null;
  title?: string | null;
  caption?: string | null;
  aiCaption?: boolean;
  thumbnail: boolean;
  note?: string | null;
}

export interface IntakeList {
  enabled: boolean;
  projects: IntakeProject[];
  limits: { bytes: number; files: number };
}

export interface IntakeAlbum {
  name: string;
  count: number;
  bytes: number;
  previewId?: string | null;
}

export interface IntakeInventory {
  project: IntakeProject;
  items: IntakeItem[];
  total: number;
  albums: IntakeAlbum[];
}

interface IntakeUpload {
  id: string;
  state: IntakeItemState;
}

export const intakeRoute = '/api/archivist/intake';
export const archiveIntakeRouteEvent = 'aeterna:archive-intake-route-change';
export const intakeProjectRoute = (id: string) => intakeRoute + '/' + encodeURIComponent(id);

export class IntakeRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function intakeRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', ...init });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const message = typeof data?.error === 'string' ? data.error : 'The Archivist could not complete that request. Try again.';
    throw new IntakeRequestError(message, response.status);
  }
  return data;
}

export function intakeWrite<T>(url: string, method: 'POST' | 'PATCH', value: unknown, signal?: AbortSignal) {
  return intakeRequest<T>(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value),
    signal,
  });
}

async function fingerprint(file: File) {
  const sample = 64 * 1024;
  const bytes = file.size <= sample * 2
    ? file
    : new Blob([file.slice(0, sample), file.slice(-sample)]);
  const digest = await crypto.subtle.digest('SHA-256', await bytes.arrayBuffer());
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function putPart(url: string, body: Blob, onProgress: (bytes: number) => void, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open('PUT', url);
    xhr.timeout = 300_000;
    xhr.upload.onprogress = event => onProgress(event.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error('Temporary storage rejected a part of this file.'));
    };
    xhr.onerror = xhr.ontimeout = () => reject(new Error('The connection dropped while transferring a file.'));
    xhr.onabort = () => reject(new DOMException('Upload paused.', 'AbortError'));
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    xhr.send(body);
  });
}

async function transferFile(url: string, item: IntakeUpload, file: File, onProgress: (bytes: number) => void, signal: AbortSignal) {
  if (item.state !== 'upload') {
    onProgress(file.size);
    return;
  }
  const action = <T>(name: string, number?: number) => intakeWrite<T>(url, 'POST', { action: name, number }, signal);
  const { state, partSize, parts } = await action<{ state: IntakeItemState; partSize: number; parts: { number: number; size: number }[] }>('resume');
  if (state !== 'upload') {
    onProgress(file.size);
    return;
  }
  if (!Number.isSafeInteger(partSize) || partSize <= 0) throw new Error('The transfer did not return a valid part size.');
  const uploaded = new Map(parts.map(part => [part.number, part.size]));
  let written = Array.from(uploaded.values()).reduce((sum, bytes) => sum + bytes, 0);
  onProgress(written);
  for (let offset = 0, number = 1; offset < file.size; offset += partSize, number++) {
    const blob = file.slice(offset, Math.min(file.size, offset + partSize));
    if (uploaded.get(number) === blob.size) continue;
    if (uploaded.has(number)) written -= uploaded.get(number)!;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const part = await action<{ url: string; bytes: number }>('sign', number);
      if (part.bytes !== blob.size) throw new Error('The file does not match its saved transfer. Choose the original file again.');
      try {
        await putPart(part.url, blob, bytes => onProgress(written + bytes), signal);
        break;
      } catch (error) {
        signal.throwIfAborted();
        if (attempt >= 1) throw error;
        onProgress(written);
      }
    }
    written += blob.size;
    onProgress(written);
  }
  await action('complete');
}

export async function uploadIntakeFiles(
  project: string,
  selected: IntakeDeviceFile[],
  signal: AbortSignal,
  onProgress: (bytes: number, finished: number) => void,
) {
  const filesUrl = intakeProjectRoute(project) + '/files';
  const failed: { input: IntakeDeviceFile; reason: string }[] = [];
  let finished = 0;
  let uploadedBytes = 0;
  const activeBytes = new Map<IntakeDeviceFile, number>();
  function report() {
    onProgress(uploadedBytes + Array.from(activeBytes.values()).reduce((sum, bytes) => sum + bytes, 0), finished);
  }
  for (let start = 0; start < selected.length; start += 200) {
    const batch = selected.slice(start, start + 200);
    const files: { path: string; size: number; modified: number; fingerprint: string }[] = [];
    for (const { file, path } of batch) {
      signal.throwIfAborted();
      files.push({ path, size: file.size, modified: file.lastModified, fingerprint: await fingerprint(file) });
    }
    const registered = await intakeWrite<{ files: IntakeUpload[] }>(filesUrl, 'POST', {
      files,
    }, signal);
    if (registered.files.length !== batch.length) throw new Error('Some files did not receive an upload slot. Recheck the project and try again.');
    let next = 0;
    async function upload() {
      for (;;) {
        if (signal.aborted) return;
        const index = next++;
        if (index >= batch.length) return;
        const input = batch[index];
        const item = registered.files[index];
        try {
          await transferFile(filesUrl + '/' + encodeURIComponent(item.id), item, input.file, bytes => {
            activeBytes.set(input, bytes);
            report();
          }, signal);
          uploadedBytes += input.file.size;
          finished++;
        } catch (error) {
          if (!signal.aborted) failed.push({ input, reason: error instanceof Error ? error.message : 'Transfer interrupted.' });
        } finally {
          activeBytes.delete(input);
          report();
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(batch.length, 4) }, upload));
    signal.throwIfAborted();
  }
  return failed;
}
