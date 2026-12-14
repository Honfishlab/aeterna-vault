import type { BinderDetails } from './familyBinder';

export const MAX_COLLECTION_BYTES = 500 * 1024 * 1024;
export const MAX_COLLECTION_ITEMS = 500;
export const ARCHIVIST_ACCEPT = 'image/*,video/*,audio/*,application/pdf,.heic,.heif,.md,.txt';
const magic = 'AETERNA1';

export interface ArchiveItem {
  file: File;
  id: string;
  hash: string;
  group: string;
  caption: string;
  duplicate: boolean;
  similarTo?: string;
  included: boolean;
  binder?: BinderDetails;
}

export function allowedArchiveFile(file: File) {
  return /^(image|audio|video)\//.test(file.type) || /\.(pdf|heic|heif|txt|md)$/i.test(file.name);
}

export async function fileHash(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function sortCollection(files: File[], onProgress: (count: number) => void) {
  const seen = new Set<string>();
  const fingerprints: { bits: Uint8Array; name: string }[] = [];
  const items: ArchiveItem[] = [];
  for (const file of files) {
    const hash = await fileHash(await file.arrayBuffer());
    const duplicate = seen.has(hash);
    const namedDate = file.name.match(/(?:^|\D)((?:19|20)\d{2})[-_. ]?(0[1-9]|1[0-2])(?:[0-3]\d)?(?!\d)/);
    const parentFolder = file.webkitRelativePath?.split('/').at(-2);
    const group = namedDate ? `${namedDate[1]}-${namedDate[2]}` : parentFolder || 'Date to review';
    const bits = !duplicate && file.type.startsWith('image/') && typeof createImageBitmap === 'function' ? await photoFingerprint(file) : null;
    const similarTo = bits && fingerprints.find(candidate => candidate.bits.reduce((count, bit, i) => count + Number(bit !== bits[i]), 0) <= 5);
    if (bits) fingerprints.push({ bits, name: file.name });
    items.push({ file, id: crypto.randomUUID(), hash, group, caption: '', duplicate, similarTo: similarTo ? similarTo.name : undefined, included: !duplicate });
    seen.add(hash);
    onProgress(items.length);
  }
  return items;
}

async function photoFingerprint(file: File) {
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
      return Uint8Array.from({ length: 64 }, (_, index) => {
        const pixel = index + Math.floor(index / 8);
        return Number(gray(pixel) > gray(pixel + 1));
      });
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

export async function photoPreview(file: File, maxEdge = 768) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const ratio = Math.min(1, maxEdge / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * ratio));
    canvas.height = Math.max(1, Math.round(image.height * ratio));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image previews are unavailable in this browser.');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.78);
  } finally { URL.revokeObjectURL(url); }
}

export async function makeStorybook(items: ArchiveItem[], title: string, story: string) {
  const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const pages = [];
  for (const item of items.filter(item => item.file.type.startsWith('image/')).slice(0, 12)) {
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
