import type { BinderDetails } from './familyBinder';
import { captureDate, isArchivePhoto } from './photoMetadata.ts';

export { isArchivePhoto, localPhotoCaption } from './photoMetadata.ts';

export const MAX_COLLECTION_BYTES = 500 * 1024 * 1024;
export const MAX_COLLECTION_ITEMS = 500;
export const ARCHIVIST_ACCEPT = 'image/*,video/*,audio/*,application/pdf,.heic,.heif,.md,.txt';
const magic = 'AETERNA1';

export interface ArchiveItem {
  file: File;
  id: string;
  hash: string;
  group: string;
  photoDate?: string;
  caption: string;
  duplicate: boolean;
  similarTo?: string;
  similarToId?: string;
  included: boolean;
  binder?: BinderDetails;
}

export function allowedArchiveFile(file: File) {
  return isArchivePhoto(file) || /^(audio|video)\//.test(file.type) || /\.(pdf|txt|md)$/i.test(file.name);
}

export function splitPhotoCollection(files: File[]): File[][] {
  const groups: File[][] = [];
  let current: File[] = [];
  let bytes = 0;
  for (const file of files) {
    if (file.size > MAX_COLLECTION_BYTES) throw new Error('A single file exceeds 500 MB. Choose smaller files.');
    if (current.length === MAX_COLLECTION_ITEMS || bytes + file.size > MAX_COLLECTION_BYTES) {
      groups.push(current);
      current = [];
      bytes = 0;
    }
    current.push(file);
    bytes += file.size;
  }
  if (current.length) groups.push(current);
  return groups;
}

export async function fileHash(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function sortCollection(files: File[], onProgress: (count: number) => void) {
  const seen = new Set<string>();
  const fingerprints: { fingerprint: Fingerprint; id: string; name: string }[] = [];
  const items: ArchiveItem[] = [];
  for (const file of files) {
    const bytes = await file.arrayBuffer();
    const hash = await fileHash(bytes);
    const duplicate = seen.has(hash);
    const photo = isArchivePhoto(file);
    const date = captureDate(file, photo ? bytes : undefined);
    const parentFolder = file.webkitRelativePath?.split('/').at(-2);
    const group = date?.slice(0, 7) || parentFolder || 'Date to review';
    const id = crypto.randomUUID();
    const fingerprint = !duplicate && photo && typeof createImageBitmap === 'function' ? await photoFingerprint(file) : null;
    const match = fingerprint && fingerprints.find(candidate => looksSimilar(candidate.fingerprint, fingerprint));
    if (fingerprint && !match) fingerprints.push({ fingerprint, name: file.name, id });
    items.push({ file, id, hash, group, photoDate: photo ? date : undefined, caption: '', duplicate,
      similarTo: match?.name, similarToId: match?.id, included: !duplicate });
    seen.add(hash);
    onProgress(items.length);
  }
  return items;
}

interface Fingerprint { bits: Uint8Array; pixels: Uint8ClampedArray }

function looksSimilar(a: Fingerprint, b: Fingerprint) {
  let differences = 0;
  for (let i = 0; i < a.bits.length; i++) {
    if (a.bits[i] !== b.bits[i] && ++differences > 5) return false;
  }
  // A matching edge pattern alone can flag unrelated photos with different colors.
  let distance = 0;
  for (let i = 0; i < a.pixels.length; i += 4) {
    for (let channel = i; channel < i + 3; channel++) distance += Math.abs(a.pixels[channel] - b.pixels[channel]);
  }
  return distance <= 9 * 8 * 3 * 20;
}

async function photoFingerprint(file: File): Promise<Fingerprint | null> {
  try {
    const image = await createImageBitmap(file, { resizeWidth: 9, resizeHeight: 8 });
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 9;
      canvas.height = 8;
      const context = canvas.getContext('2d');
      if (!context) return null;
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, 9, 8).data;
      const gray = (pixel: number) => pixels[pixel * 4] * 0.299 + pixels[pixel * 4 + 1] * 0.587 + pixels[pixel * 4 + 2] * 0.114;
      const bits = Uint8Array.from({ length: 64 }, (_, index) => {
        const pixel = index + Math.floor(index / 8);
        return Number(gray(pixel) > gray(pixel + 1));
      });
      return { bits, pixels };
    } finally { image.close(); }
  } catch { return null; }
}

export function newRecoveryKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function downloadBlob(filename: string, data: Blob) {
  const url = URL.createObjectURL(data);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

const thumbnailEdge = 640;
const thumbnails = new WeakMap<File, Promise<Blob>>();
const waitingDecoders: Array<() => void> = [];
let activeDecoders = 0;

async function reducedPhoto(file: File, maxEdge: number): Promise<Blob> {
  // Tile loading and caption requests share two decode slots to bound peak memory.
  if (activeDecoders < 2) activeDecoders++;
  else await new Promise<void>(resolve => waitingDecoders.push(resolve));
  try {
    return await encodePhoto(file, maxEdge);
  } finally {
    const next = waitingDecoders.shift();
    if (next) next();
    else activeDecoders--;
  }
}

async function encodePhoto(file: File, maxEdge: number): Promise<Blob> {
  const url = URL.createObjectURL(file);
  try {
    // The browser applies the original EXIF orientation before drawing to a
    // clean canvas. Only the resized pixels are encoded in the new JPEG.
    const image = new Image();
    image.src = url;
    await image.decode();
    const ratio = Math.min(1, maxEdge / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image previews are unavailable in this browser.');
    context.fillStyle = 'white';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => {
        if (blob?.type === 'image/jpeg') resolve(blob);
        else reject(new Error('This photo could not be previewed.'));
      }, 'image/jpeg', 0.78);
    });
  } finally { URL.revokeObjectURL(url); }
}

export function photoThumbnail(file: File): Promise<Blob> {
  const cached = thumbnails.get(file);
  if (cached) return cached;
  const thumbnail = reducedPhoto(file, thumbnailEdge).catch(error => {
    thumbnails.delete(file);
    throw error;
  });
  thumbnails.set(file, thumbnail);
  return thumbnail;
}

export async function photoPreview(file: File, maxEdge = 768) {
  const jpeg = await (maxEdge === thumbnailEdge ? photoThumbnail(file) : reducedPhoto(file, maxEdge));
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('The photo preview could not be read.'));
    reader.readAsDataURL(jpeg);
  });
}

export async function makeStorybook(items: ArchiveItem[], title: string, story: string) {
  const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const pages = [];
  for (const item of items.filter(item => isArchivePhoto(item.file)).slice(0, 12)) {
    const image = await photoPreview(item.file, 1200).catch(() => '');
    if (!image) continue;
    pages.push(`<figure><img src="${escape(image)}" alt="${escape(item.file.name)}"><figcaption>${escape(item.caption || item.file.name)}<br><small>${escape(item.group)}</small></figcaption></figure>`);
  }
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><title>${escape(title)}</title><style>body{max-width:64rem;padding:3vw;margin:auto;background:#faf6eb;color:#261d2b;font:1.1rem/1.55 Georgia,serif}h1{font-size:clamp(2rem,6vw,4rem);line-height:1.05}p{white-space:pre-wrap}section{display:grid;grid-template-columns:repeat(auto-fit,minmax(15rem,1fr));gap:1rem}figure{margin:0;background:white;border:1px solid #ddcfb7;break-inside:avoid}img{display:block;width:100%;height:15rem;object-fit:contain;background:#261d2b}figcaption{padding:.75rem}@media print{body{margin:0}img{height:auto;max-height:18rem}}</style><main><h1>${escape(title)}</h1><p>${escape(story)}</p><section>${pages.join('')}</section></main></html>`;
  return new Blob([html], { type: 'text/html;charset=utf-8' });
}

// Each file has its own nonce. The encrypted index authenticates the hashes,
// descriptive metadata and lengths before the viewer opens any file.
export async function makeRecoveryPackage(items: ArchiveItem[], title: string, story: string, recoveryKey: string, onProgress: (count: number) => void) {
  if (!/^[0-9a-f]{64}$/.test(recoveryKey)) throw new Error('Generate a recovery key before exporting.');
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(recoveryKey.match(/../g)!, byte => parseInt(byte, 16)), 'AES-GCM', false, ['encrypt']);
  const attachments: BlobPart[] = [];
  const index = [];
  for (const { file, group, caption, hash, binder } of items) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, await file.arrayBuffer());
    index.push({ name: file.name, type: file.type, group, caption, binder, hash, size: encrypted.byteLength, iv: Array.from(iv) });
    attachments.push(new Blob([encrypted]));
    onProgress(index.length);
  }
  const metadata = JSON.stringify({ title, story, files: index });
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encryptedIndex = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(metadata));
  const size = new DataView(new ArrayBuffer(4));
  size.setUint32(0, encryptedIndex.byteLength);
  return new Blob([magic, iv, size.buffer, encryptedIndex, ...attachments], { type: 'application/octet-stream' });
}

export async function queueRecoveryPackage(archive: Blob) {
  async function post(endpoint: string, body: object) {
    const response = await fetch(`/api/arweave/archive/${endpoint}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Permanent archive request failed.');
    return result;
  }
  const payloadHash = await fileHash(await archive.arrayBuffer());
  const { jobId, uploadUrl } = await post('presign', {
    name: `Family archive ${crypto.randomUUID()}.aeterna`, contentType: 'application/octet-stream',
    size: archive.size, payloadHash, encryptionMetadata: { schema: 3, algorithm: 'AES-256-GCM', format: 'aeterna-package-v1' }
  });
  const uploaded = await fetch(uploadUrl, { method: 'PUT', body: archive, headers: { 'Content-Type': 'application/octet-stream' } });
  if (!uploaded.ok) throw new Error('Could not upload the encrypted package.');
  const { receipt } = await post('complete', { jobId });
  return receipt.receiptUrl as string;
}
