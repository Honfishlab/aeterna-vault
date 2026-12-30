import { downloadVerifiedArchiveCiphertext } from './recoverPermanentMedia';

type KitComponent = {
  jobId: string;
  sourceHash: string;
  payloadHash: string;
  transactionId: string;
  sizeBytes: number;
  iv: string;
  fileKey: string;
};

type KitPart = KitComponent & { index: number; offset: number; plainBytes: number };
type KitFile = KitComponent & {
  name: string;
  title: string;
  album: string;
  caption: string;
  date: string | null;
  mimeType: string;
  confirmedAt: string;
  multipart?: { originalBytes: number; parts: KitPart[] };
};

type FilePicker = (options: {
  suggestedName: string;
  types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<{ createWritable(): Promise<FileSystemWritableFileStream> }>;

const maxBufferedKit = 128 * 1024 * 1024;
const maxEncryptedIndex = 32 * 1024 * 1024;
const maxMultipartBytes = 512 * 1024 * 1024;
const maxPartBytes = 32 * 1024 * 1024;
const manifestBytes = 32_768;
const manifestPartFields = ['index', 'offset', 'plainBytes', 'sizeBytes', 'payloadHash', 'sourceHash', 'iv', 'fileKey', 'transactionId'] as const;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const hash = /^[a-f0-9]{64}$/;
const token = /^[A-Za-z0-9_-]{43}$/;
const toHex = (buffer: ArrayBuffer) => Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2,'0')).join('');
const safeName = (input: string) => input.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').trim().slice(0, 150) || 'Aeterna archive';

function decode(value: string) {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}

function validComponent(value: KitComponent, limit: number) {
  return !!value && uuid.test(value.jobId) && token.test(value.transactionId) && token.test(value.fileKey)
    && hash.test(value.sourceHash) && hash.test(value.payloadHash) && /^[A-Za-z0-9+/]{16}$/.test(value.iv)
    && Number.isSafeInteger(value.sizeBytes) && value.sizeBytes >= 17 && value.sizeBytes <= limit;
}

function checkedMultipart(value: KitFile) {
  if (!value.multipart) return undefined;
  const { originalBytes, parts } = value.multipart;
  const ids = new Set([value.jobId]);
  const transactions = new Set([value.transactionId]);
  let offset = 0;
  if (value.sizeBytes !== manifestBytes + 16 || !Number.isSafeInteger(originalBytes) || originalBytes < 1
      || originalBytes > maxMultipartBytes || !Array.isArray(parts) || parts.length < 2 || parts.length > 64) {
    throw new Error('A multipart archive receipt is incomplete.');
  }
  for (const [index, part] of parts.entries()) {
    if (!validComponent(part, maxPartBytes) || part.index !== index || part.offset !== offset
        || !Number.isSafeInteger(part.plainBytes) || part.plainBytes < 1 || part.sizeBytes !== part.plainBytes + 16
        || ids.has(part.jobId) || transactions.has(part.transactionId)) {
      throw new Error('A multipart archive receipt is incomplete.');
    }
    offset += part.plainBytes;
    ids.add(part.jobId);
    transactions.add(part.transactionId);
  }
  if (offset !== originalBytes) throw new Error('The multipart archive length does not match its receipt.');
  return { originalBytes, parts };
}

function checkedFile(value: KitFile) {
  if (!validComponent(value, 104_857_600) || typeof value.name !== 'string' || typeof value.mimeType !== 'string'
    || !Number.isFinite(Date.parse(value.confirmedAt))) {
    throw new Error('A permanent receipt is incomplete. Refresh the collection before exporting.');
  }
  const multipart = checkedMultipart(value);
  return {
    name: safeName(value.name.split(/[\\/]/).at(-1) || value.title),
    type: value.mimeType,
    caption: value.caption || value.title,
    group: value.album,
    date: value.date,
    size: value.sizeBytes,
    hash: value.sourceHash,
    iv: Array.from(decode(value.iv)),
    permanent: {
      transactionId: value.transactionId, payloadHash: value.payloadHash, fileKey: value.fileKey, confirmedAt: value.confirmedAt,
    },
    ...(multipart ? { multipart } : {}),
  };
}

async function protectIndex(key: CryptoKey, title: string, files: ReturnType<typeof checkedFile>[], mode: 'offline' | 'arweave') {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const index = new TextEncoder().encode(JSON.stringify({ title, mode, files }));
  let encrypted: ArrayBuffer;
  try {
    if (index.byteLength + 16 > maxEncryptedIndex) throw new Error('This recovery kit contains too much file information.');
    encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, index);
  } finally {
    index.fill(0);
  }
  const header = new Uint8Array(24);
  header.set(new TextEncoder().encode(files.some(file => file.multipart) ? 'AETERNA3' : 'AETERNA2'));
  header.set(iv, 8);
  new DataView(header.buffer).setUint32(20, encrypted.byteLength);
  return [header, encrypted] as const;
}

async function decryptComponent(ciphertext: ArrayBuffer, file: KitComponent) {
  const raw = decode(file.fileKey.replace(/-/g, '+').replace(/_/g, '/') + '=');
  try {
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    return await crypto.subtle.decrypt({ name: 'AES-GCM', iv: decode(file.iv) }, key, ciphertext);
  } finally { raw.fill(0); }
}

async function verifyOriginal(ciphertext: ArrayBuffer, file: KitComponent) {
  const plain = await decryptComponent(ciphertext, file);
  try {
    if (plain.byteLength + 16 !== file.sizeBytes || toHex(await crypto.subtle.digest('SHA-256', plain)) !== file.sourceHash) {
      throw new Error('A recovered file did not match its original. Your recovery kit was not saved.');
    }
  } finally { new Uint8Array(plain).fill(0); }
}

async function verifyManifest(ciphertext: ArrayBuffer, file: KitFile, multipart: NonNullable<KitFile['multipart']>) {
  const plain = await decryptComponent(ciphertext, file);
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(plain);
    const end = text.lastIndexOf('}') + 1;
    const actual = plain.byteLength === manifestBytes && end > 0 && /^ *$/.test(text.slice(end))
      ? JSON.parse(text.slice(0, end)) : null;
    if (actual?.version !== 'aeterna-multipart-v1' || actual.originalBytes !== multipart.originalBytes
        || actual.originalHash !== file.sourceHash || !Array.isArray(actual.parts) || actual.parts.length !== multipart.parts.length
        || !multipart.parts.every((part, index) => manifestPartFields.every(field => actual.parts[index]?.[field] === part[field]))) {
      throw new Error('The Arweave manifest did not match the multipart archive receipt.');
    }
  } finally { new Uint8Array(plain).fill(0); }
}

function download(parts: BlobPart[], filename: string) {
  const url = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export async function buildPermanentRecoveryKit(
  id: string, title: string, onProgress: (completed: number, total: number) => void, signal: AbortSignal,
): Promise<{ key: string; recoveryFile: Blob }> {
  if (!uuid.test(id)) throw new Error('This collection is unavailable.');
  signal.throwIfAborted();

  const filename = safeName(title) + '.aeterna';
  const picker = (window as Window & { showSaveFilePicker?: FilePicker }).showSaveFilePicker;
  // Chrome requires this call during the click that started the export.
  const handle = picker && await picker.call(window, {
    suggestedName: filename,
    types: [{ description: 'Aeterna offline recovery kit', accept: { 'application/octet-stream': ['.aeterna'] } }],
  });
  signal.throwIfAborted();

  const base = '/api/archivist/saved-collections/' + encodeURIComponent(id) + '/permanent-delivery';
  const response = await fetch(base + '/kit', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(body?.files) || !body.files.length || body.files.length > 25_000) {
    throw new Error(typeof body?.error === 'string' ? body.error : 'The verified recovery files could not be loaded.');
  }
  const files = body.files as KitFile[];
  const entries = files.map(checkedFile);
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const exported = await crypto.subtle.exportKey('raw', key);
  const recoveryKey = toHex(exported);
  new Uint8Array(exported).fill(0);
  const offline = await protectIndex(key, title, entries, 'offline');
  const online = await protectIndex(key, title, entries, 'arweave');
  const recoveryFile = new Blob([...online], { type: 'application/octet-stream' });
  const offlineSize = files.reduce((bytes, file) => bytes + file.sizeBytes
    + (file.multipart?.parts.reduce((partBytes, part) => partBytes + part.sizeBytes, 0) || 0), offline[0].byteLength + offline[1].byteLength);
  if (!handle && offlineSize > maxBufferedKit) throw new Error('Use desktop Chrome or Edge to save a recovery kit this large.');

  const writer = await handle?.createWritable();
  const buffered: BlobPart[] = [];
  const write = (bytes: Uint8Array<ArrayBuffer> | ArrayBuffer) => writer ? writer.write(bytes) : Promise.resolve(void buffered.push(bytes));
  let completed = 0;
  onProgress(0, files.length);
  const read = (file: KitComponent) => downloadVerifiedArchiveCiphertext({
    id: file.jobId, transactionId: file.transactionId, payloadHash: file.payloadHash, sizeBytes: file.sizeBytes,
  }, signal, undefined, base + '/ciphertext/' + encodeURIComponent(file.jobId));
  try {
    for (const bytes of offline) await write(bytes);
    for (const file of files) {
      signal.throwIfAborted();
      const ciphertext = await read(file);
      if (file.multipart) await verifyManifest(ciphertext, file, file.multipart);
      else await verifyOriginal(ciphertext, file);
      signal.throwIfAborted();
      await write(ciphertext);
      for (const part of file.multipart?.parts || []) {
        signal.throwIfAborted();
        const bytes = await read(part);
        await verifyOriginal(bytes, part);
        signal.throwIfAborted();
        await write(bytes);
      }
      onProgress(++completed, files.length);
    }
    signal.throwIfAborted();
    if (writer) await writer.close();
    else download(buffered, filename);
  } catch (error) {
    await writer?.abort().catch(() => {});
    throw error;
  }

  return { key: recoveryKey, recoveryFile };
}
