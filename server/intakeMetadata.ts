import { execFile } from 'node:child_process';
import { join, posix } from 'node:path';

const MONTH = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const ffmpeg = process.env.FFMPEG_BIN || join(process.cwd(), 'node_modules', 'ffmpeg-static', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
const exifModule = 'exifr';

const types: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  heic: 'image/heic', heif: 'image/heic', avif: 'image/avif', tif: 'image/tiff', tiff: 'image/tiff', bmp: 'image/bmp',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4v: 'video/mp4', mts: 'video/mp2t',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', flac: 'audio/flac',
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
export const intakeType = (name: string) => types[posix.extname(name).slice(1).toLowerCase()] || '';
export const shortText = (value: unknown, limit: number) =>
  typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit) : '';

const imageDecoders: Record<string, string> = {
  'image/jpeg': 'mjpeg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'image/tiff': 'tiff', 'image/bmp': 'bmp',
};
const videoFormats: Record<string, string> = {
  'video/mp4': 'mov', 'video/quicktime': 'mov', 'video/webm': 'matroska', 'video/mp2t': 'mpegts',
};

export type TakeoutMetadata = {
  title?: string;
  description?: string;
  date?: string;
  createdDate?: string;
};

function validDate(date: string) {
  const value = new Date(date + 'T00:00:00Z');
  return /^\d{4}-\d\d-\d\d$/.test(date) && Number.isFinite(value.valueOf()) && value.toISOString().slice(0, 10) === date ? date : '';
}

function timestamp(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const seconds = Number(value);
  if (!Number.isSafeInteger(seconds) || seconds === 0 || Math.abs(seconds) > 4e9) return '';
  return validDate(new Date(seconds * 1000).toISOString().slice(0, 10));
}

export function takeoutMetadata(bytes: Buffer) {
  const payload = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const title = shortText(payload.title, 260);
  const description = shortText(payload.description, 360);
  const date = timestamp(payload.photoTakenTime?.timestamp);
  const createdDate = timestamp(payload.creationTime?.timestamp);
  // Google also includes album settings and account JSON. Do not index those as photo sidecars.
  if (!date && !createdDate && !intakeType(title)) return null;
  return { title, description, date, createdDate } satisfies TakeoutMetadata;
}

export function sidecarTargets(path: string, metadata: TakeoutMetadata) {
  const exact = path.replace(/\.supplemental-metadata\.json$/i, '').replace(/\.json$/i, '');
  const hasSafeTitle = metadata.title && !/[\\/]/.test(metadata.title) && Boolean(intakeType(metadata.title));
  const directory = posix.dirname(path);
  const inferred = hasSafeTitle ? posix.join(directory, metadata.title!).normalize('NFC') : '';
  const duplicateVariant = exact.replace(/(\.[a-z0-9]{2,8})(\(\d+\))$/i, '$2$1');
  return [...new Set([exact, duplicateVariant, inferred].filter(Boolean))];
}

export function isPrivateTakeoutContent(path: string) {
  const afterTakeout = /^takeout\/([^/]+)\//i.exec(path)?.[1]?.toLowerCase();
  return Boolean(afterTakeout && afterTakeout !== 'google photos')
    || /(^|\/)(?:__MACOSX|direct[_ -]?messages|messages|credentials|passwords|account[_ -]?access|cookies)(\/|$)/i.test(path)
    || /\.(?:key|pem|p12|pfx)$/i.test(path);
}

function cameraDate(path: string) {
  const match = /(?:^|\D)((?:18|19|20)\d{2})[-_]?(\d\d)[-_]?(\d\d)(?:\D|$)/.exec(posix.basename(path));
  return match ? validDate(match.slice(1, 4).join('-')) : '';
}

export async function describeIntakeAsset(path: string, mimeType: string, prefix: Buffer, sidecar?: TakeoutMetadata) {
  let exifDate = '';
  if (mimeType.startsWith('image/')) {
    // Use the Node package at runtime so Buffer and compressed metadata use the native readers.
    const exif = await import(/* @vite-ignore */ exifModule)
      .then(({ default: exifr }: typeof import('exifr')) => exifr.parse(prefix, {
        pick: ['DateTimeOriginal', 'CreateDate'], gps: false, xmp: false,
      })).catch(() => null);
    const value = exif?.DateTimeOriginal || exif?.CreateDate;
    if (value instanceof Date && !Number.isNaN(value.valueOf())) {
      exifDate = validDate([value.getFullYear(), value.getMonth() + 1, value.getDate()].map(n => String(n).padStart(2, '0')).join('-'));
    }
  }
  const capture = sidecar?.date || exifDate || cameraDate(path);
  const dateSource = sidecar?.date ? 'takeout' : exifDate ? 'exif' : capture ? 'filename' : '';
  const rawTitle = shortText(sidecar?.title || posix.basename(path), 175).replace(/\.[a-z0-9]{2,8}$/i, '');
  const type = mimeType.startsWith('image/') ? 'Family photo' : mimeType.startsWith('video/') ? 'Family video' : mimeType.startsWith('audio/') ? 'Family audio' : 'Family record';
  const title = /^(?:(?:img|pxl|dsc|dscn?|mvi|vid|image|photo)[\s_-]*)?[\d_-]+$/i.test(rawTitle) ? type : rawTitle || type;
  const directory = shortText(posix.basename(posix.dirname(path)), 95);
  const explicitAlbum = directory && directory !== '.' && !/^(?:takeout|google photos|photos from \d{4}|photos|dcim|\d{3}[a-z]+)$/i.test(directory);
  const album = explicitAlbum ? directory : capture ? MONTH.format(new Date(capture + 'T00:00:00Z')) : 'Undated memories';
  return {
    title,
    album,
    caption: sidecar?.description || '',
    date: capture,
    dateSource,
    metadata: { sourceCaption: sidecar?.description || '', takeoutCreatedDate: sidecar?.createdDate || '', exifDate },
    note: sidecar?.date && exifDate && sidecar.date !== exifDate ? 'The Takeout date and the original photo date differ.' : '',
  };
}

export function intakePreview(buffer: Buffer, type: string, signal: AbortSignal) {
  const decoder = imageDecoders[type];
  const format = videoFormats[type] || (type === 'image/heic' || type === 'image/avif' ? 'mov' : '');
  if (!decoder && !format) return Promise.resolve(null);
  const input = decoder ? ['-f', 'image2pipe', '-c:v', decoder] : ['-f', format];
  return new Promise<Buffer | null>(resolve => {
    const child = execFile(ffmpeg, [
      '-nostdin', '-loglevel', 'error', '-max_alloc', '50331648', '-protocol_whitelist', 'pipe',
      '-threads', '1', ...input, '-i', 'pipe:0', '-frames:v', '1', '-an', '-sn', '-dn',
      '-filter_threads', '1', '-vf', "scale='min(420,iw)':'min(420,ih)':force_original_aspect_ratio=decrease",
      '-threads', '1', '-c:v', 'mjpeg', '-q:v', '5', '-f', 'image2pipe', 'pipe:1',
    ], { encoding: 'buffer', timeout: 3500, signal, maxBuffer: 192 * 1024, windowsHide: true }, (error, stdout) => {
      resolve(!error && stdout.length ? stdout : null);
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(buffer);
  });
}
