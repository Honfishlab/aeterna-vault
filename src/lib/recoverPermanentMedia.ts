import { decryptArchiveCipher, decryptManagedArchiveCipher, MAX_PERMANENT_ARCHIVE_BYTES, type ArchiveEncryptionMetadata } from './permanentArchive';

const RANGE_BYTES = 2 * 1024 * 1024;
const RANGED_DOWNLOAD_THRESHOLD = 8 * 1024 * 1024;
const RANGE_CONCURRENCY = 4;
const RANGE_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;

export interface PermanentRecoveryMedia {
  id: string;
  name: string;
  createdAt: string;
  contentType: string;
  sizeBytes: number | string;
  transactionId: string;
  payloadHash: string;
  privateMediaId?: string | null;
  hasPrivateThumbnail?: boolean;
  hasCachedArchiveCiphertext?: boolean;
  canEnableManagedRecovery?: boolean;
  hasManagedRecovery?: boolean;
  encryptionMetadata: ArchiveEncryptionMetadata;
}

async function readCipherBytes(response: Response, bytes: Uint8Array, signal: AbortSignal, onBytesRead?: (offset: number) => void) {
  if (!response.body) throw new Error('The gateway could not serve this archive.');
  const reader = response.body.getReader();
  let offset = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (offset + value.byteLength > bytes.byteLength) throw new Error('The archive download exceeded its expected size.');
      bytes.set(value, offset);
      offset += value.byteLength;
      onBytesRead?.(offset);
    }
    if (offset !== bytes.byteLength) throw new Error('The archive download was incomplete.');
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function verifyCipherHash(bytes: ArrayBuffer, hash: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  signal.throwIfAborted();
  const actual = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  if (actual !== hash.toLowerCase()) throw new Error('The download did not match its archive receipt.');
}

async function verifiedCipher(url: string, size: number, hash: string, signal: AbortSignal, onProgress: (percent: number) => void, privateCache = false) {
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
  const response = await fetch(url, {
    credentials: privateCache ? 'same-origin' : 'omit', referrerPolicy: 'no-referrer', signal: requestSignal,
    cache: privateCache ? 'no-store' : 'default', redirect: privateCache ? 'error' : 'follow',
  });
  if (!response.ok || (privateCache && response.status !== 200)) {
    await response.body?.cancel().catch(() => {});
    throw new Error('The gateway could not serve this archive.');
  }
  const bytes = new Uint8Array(size);
  await readCipherBytes(response, bytes, requestSignal, offset => onProgress(Math.floor(offset / size * 100)));
  await verifyCipherHash(bytes.buffer, hash, signal);
  return bytes.buffer;
}

async function readCipherRange(gateways: string[], bytes: Uint8Array, start: number, total: number, signal: AbortSignal) {
  const end = start + bytes.byteLength - 1;
  for (const url of gateways) {
    signal.throwIfAborted();
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(RANGE_TIMEOUT_MS)]);
    try {
      const response = await fetch(url, {
        credentials: 'omit', referrerPolicy: 'no-referrer', signal: requestSignal,
        headers: { Range: `bytes=${start}-${end}` },
      });
      const contentRange = response.headers.get('Content-Range')?.trim().toLowerCase();
      const contentLength = response.headers.get('Content-Length');
      if (response.status !== 206 || contentRange !== `bytes ${start}-${end}/${total}` ||
          (contentLength !== null && contentLength !== String(bytes.byteLength))) {
        await response.body?.cancel().catch(() => {});
        throw new Error('The gateway returned a different archive range.');
      }
      await readCipherBytes(response, bytes, requestSignal);
      return;
    } catch {
      signal.throwIfAborted();
    }
  }
  throw new Error('The gateway could not serve this archive range.');
}

async function verifiedRangedCipher(gateways: string[], size: number, hash: string, signal: AbortSignal, onProgress: (percent: number) => void) {
  const bytes = new Uint8Array(size);
  const cancel = new AbortController();
  const downloadSignal = AbortSignal.any([signal, cancel.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
  let nextOffset = 0;
  let downloaded = 0;

  async function readRanges() {
    while (nextOffset < size) {
      downloadSignal.throwIfAborted();
      const start = nextOffset;
      nextOffset += RANGE_BYTES;
      const range = bytes.subarray(start, nextOffset);
      await readCipherRange(gateways, range, start, size, downloadSignal);
      downloadSignal.throwIfAborted();
      downloaded += range.byteLength;
      onProgress(Math.floor(downloaded / size * 100));
    }
  }

  try {
    await Promise.all(Array.from({ length: RANGE_CONCURRENCY }, readRanges));
  } finally {
    cancel.abort();
  }
  await verifyCipherHash(bytes.buffer, hash, signal);
  return bytes.buffer;
}

export class ArchivePassphraseError extends Error {
  constructor() { super('Enter the original passphrase for this archive.'); }
}

export async function downloadVerifiedArchiveCiphertext(
  record: Pick<PermanentRecoveryMedia, 'id' | 'transactionId' | 'payloadHash' | 'sizeBytes' | 'hasCachedArchiveCiphertext'>,
  signal: AbortSignal, onProgress: (percent: number) => void = () => {}, privateReadPath?: string,
) {
  const size = Number(record.sizeBytes);
  if (!/^[A-Za-z0-9_-]{43}$/.test(record.transactionId) || !/^[a-f\d]{64}$/i.test(record.payloadHash) ||
      !Number.isSafeInteger(size) || size <= 16 || size > MAX_PERMANENT_ARCHIVE_BYTES + 32) {
    throw new Error('The archive receipt is incomplete.');
  }
  const gateways = [`https://arweave.net/raw/${record.transactionId}`, `https://ardrive.net/${record.transactionId}`];
  let cipher: ArrayBuffer | undefined;
  if (privateReadPath || record.hasCachedArchiveCiphertext === true) {
    signal.throwIfAborted();
    onProgress(0);
    try {
      const cached = privateReadPath || `/api/arweave/archive/cached-ciphertext/${encodeURIComponent(record.id)}`;
      cipher = await verifiedCipher(cached, size, record.payloadHash, signal, onProgress, true);
    } catch {
      signal.throwIfAborted();
    }
  }
  if (!cipher && size > RANGED_DOWNLOAD_THRESHOLD) {
    signal.throwIfAborted();
    onProgress(0);
    try {
      cipher = await verifiedRangedCipher(gateways, size, record.payloadHash, signal, onProgress);
    } catch {
      signal.throwIfAborted();
    }
  }
  for (const url of gateways) {
    if (cipher) break;
    signal.throwIfAborted();
    onProgress(0);
    try {
      cipher = await verifiedCipher(url, size, record.payloadHash, signal, onProgress);
      break;
    } catch {
      signal.throwIfAborted();
    }
  }
  if (!cipher) throw new Error('This file could not be verified from Arweave. Try again in a moment.');
  signal.throwIfAborted();
  return cipher;
}

export async function openPermanentMedia(
  record: PermanentRecoveryMedia, passphrase: string, signal: AbortSignal, onProgress: (percent: number) => void,
  options: { useOriginalPassphrase?: boolean; onAuthenticatedFileKey?: (fileKey: Uint8Array) => void } = {},
) {
  const cipher = await downloadVerifiedArchiveCiphertext(record, signal, onProgress);
  if (record.encryptionMetadata?.keyManagement === 'managed-v1' ||
      (record.hasManagedRecovery === true && !options.useOriginalPassphrase)) {
    const plain = await decryptManagedArchiveCipher(cipher, record.id, record.encryptionMetadata.iv, signal);
    signal.throwIfAborted();
    return new Blob([plain], { type: record.contentType });
  }
  try {
    const fileKeyCallback = options.onAuthenticatedFileKey;
    const captureKey = record.canEnableManagedRecovery === true && !record.hasManagedRecovery && fileKeyCallback
      ? (fileKey: Uint8Array) => {
          signal.throwIfAborted();
          fileKeyCallback(fileKey);
        }
      : undefined;
    const plain = await decryptArchiveCipher(cipher, record.encryptionMetadata, passphrase, captureKey);
    signal.throwIfAborted();
    return new Blob([plain], { type: record.contentType });
  } catch {
    signal.throwIfAborted();
    throw new ArchivePassphraseError();
  }
}

export function captureVideoThumbnail(url: string, signal: AbortSignal): Promise<Blob | null> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(null); return; }
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    let finished = false;
    let capturing = false;
    const finish = (thumbnail: Blob | null) => {
      if (finished) return;
      finished = true;
      window.clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      video.removeAttribute('src');
      video.load();
      resolve(thumbnail);
    };
    const abort = () => finish(null);
    const capture = () => {
      if (finished || capturing || video.readyState < 2 || !video.videoWidth) return;
      capturing = true;
      try {
        const scale = Math.min(1, 480 / Math.max(video.videoWidth, video.videoHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        const context = canvas.getContext('2d');
        if (!context) { finish(null); return; }
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(finish, 'image/jpeg', 0.82);
      } catch {
        finish(null);
      }
    };
    const timeout = window.setTimeout(finish, 8000, null);
    signal.addEventListener('abort', abort, { once: true });
    video.addEventListener('error', abort, { once: true });
    video.addEventListener('loadeddata', () => {
      if (Number.isFinite(video.duration) && video.duration > 1) {
        video.addEventListener('seeked', capture, { once: true });
        try { video.currentTime = Math.min(1, video.duration / 4); }
        catch { capture(); }
      } else {
        capture();
      }
    }, { once: true });
    video.src = url;
  });
}
