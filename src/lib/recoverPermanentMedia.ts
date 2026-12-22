import { decryptArchiveCipher, decryptManagedArchiveCipher, MAX_PERMANENT_ARCHIVE_BYTES } from './permanentArchive';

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
  encryptionMetadata: {
    salt: string;
    iv: string;
    iterations?: number;
    keyManagement?: string;
    keyWrap?: { iv: string; ciphertext: string };
  };
}

async function verifiedCipher(url: string, size: number, hash: string, signal: AbortSignal, onProgress: (percent: number) => void) {
  const response = await fetch(url, {
    credentials: 'omit', referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
  });
  if (!response.ok || !response.body) throw new Error('The gateway could not serve this video.');
  const bytes = new Uint8Array(size);
  const reader = response.body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > size) throw new Error('The video size does not match its receipt.');
      bytes.set(value, offset);
      offset += value.byteLength;
      onProgress(Math.floor(offset / size * 100));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (offset !== size) throw new Error('The video download was incomplete.');
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const actual = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  if (actual !== hash.toLowerCase()) throw new Error('The video did not match its archive receipt.');
  return bytes.buffer;
}

export class ArchivePassphraseError extends Error {
  constructor() { super('Enter the original passphrase for this archive.'); }
}

export async function openPermanentMedia(record: PermanentRecoveryMedia, passphrase: string, signal: AbortSignal, onProgress: (percent: number) => void) {
  const size = Number(record.sizeBytes);
  if (!/^[A-Za-z0-9_-]{43}$/.test(record.transactionId) || !/^[a-f\d]{64}$/i.test(record.payloadHash) ||
      !Number.isSafeInteger(size) || size <= 16 || size > MAX_PERMANENT_ARCHIVE_BYTES + 32) {
    throw new Error('The archive receipt is incomplete.');
  }
  const gateways = [`https://arweave.net/raw/${record.transactionId}`, `https://ardrive.net/${record.transactionId}`];
  let cipher: ArrayBuffer | undefined;
  for (const url of gateways) {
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
  if (record.encryptionMetadata?.keyManagement === 'managed-v1') {
    const plain = await decryptManagedArchiveCipher(cipher, record.id, record.encryptionMetadata.iv, signal);
    signal.throwIfAborted();
    return new Blob([plain], { type: record.contentType });
  }
  try {
    const plain = await decryptArchiveCipher(cipher, record.encryptionMetadata, passphrase);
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
