import type { ArchiveItem } from './archivist';

export function isArchivePhoto(file: File) {
  return file.type.startsWith('image/') || /\.(?:jpe?g|png|webp|gif|avif|heic|heif|bmp|tiff?)$/i.test(file.name);
}

const filenameDate = /(?<!\d)((?:19|20)\d{2})[-. ]?(\d{2})(?:[-. ]?(\d{2}))?(?!\d)/;
const fullDate = new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const monthDate = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

function validDate(value: string) {
  const date = value.length === 7 ? `${value}-01` : value;
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date);
}

// Read only DateTimeOriginal from the JPEG's EXIF directory. All offsets and
// lengths are relative to this APP1 segment, even when the file is malformed.
function exifDate(bytes: ArrayBuffer) {
  const jpeg = new DataView(bytes);
  if (jpeg.byteLength < 4 || jpeg.getUint16(0) !== 0xffd8) return;
  for (let offset = 2; offset + 4 <= jpeg.byteLength;) {
    const marker = jpeg.getUint16(offset);
    const length = jpeg.getUint16(offset + 2);
    if (marker === 0xffda || marker === 0xffd9 || length < 2 || offset + 2 + length > jpeg.byteLength) return;
    const start = offset + 4;
    offset += length + 2;
    if (marker !== 0xffe1 || length < 16 || jpeg.getUint32(start) !== 0x45786966 || jpeg.getUint16(start + 4) !== 0) continue;
    const tiff = new DataView(bytes, start + 6, length - 8);
    const little = tiff.getUint16(0) === 0x4949;
    if ((!little && tiff.getUint16(0) !== 0x4d4d) || tiff.getUint16(2, little) !== 42) return;
    function findTag(directory: number, tag: number) {
      if (directory + 2 > tiff.byteLength) return;
      const count = tiff.getUint16(directory, little);
      if (directory + 2 + count * 12 > tiff.byteLength) return;
      for (let i = 0; i < count; i++) {
        const entry = directory + 2 + i * 12;
        if (tiff.getUint16(entry, little) === tag) return tiff.getUint32(entry + 8, little);
      }
    }
    const exif = findTag(tiff.getUint32(4, little), 0x8769);
    if (exif === undefined) return;
    const date = findTag(exif, 0x9003);
    if (date === undefined || date + 10 > tiff.byteLength) return;
    const value = new TextDecoder().decode(new Uint8Array(bytes, tiff.byteOffset + date, 10)).replaceAll(':', '-');
    if (/^\d{4}-\d{2}-\d{2}$/.test(value) && validDate(value)) return value;
  }
}

function fileStem(file: File) {
  return file.name.replace(/\.[^.]+$/, '').replaceAll('_', ' ');
}

export function captureDate(file: File, bytes?: ArrayBuffer) {
  const taken = bytes && exifDate(bytes);
  if (taken) return taken;
  const match = fileStem(file).match(filenameDate);
  if (!match) return;
  const date = match.slice(1).filter(Boolean).join('-');
  return validDate(date) ? date : undefined;
}

function descriptiveName(source: string) {
  const name = source.replace(/[_.-]+/g, ' ').replace(/\(\d+\)$/, '').replace(/\s+/g, ' ').trim();
  if (!/\p{L}/u.test(name) || /^[a-f0-9 ]{20,}$/i.test(name)) return '';
  if (/^(?:img|pxl|dscf?|dcim|camera(?: roll)?|wa|image|photos?|pictures?|downloads?|screenshot|scan|untitled)(?: *\d+)?(?: +(?:wa\d+|edited|burst\d*|hdr|copy|\d+))*$/i.test(name)) return '';
  const title = name.replace(/^(?:img|pxl|dscf?) *\d+ +/i, '');
  return title.slice(0, 1).toUpperCase() + title.slice(1);
}

export function localPhotoCaption(item: ArchiveItem) {
  if (!isArchivePhoto(item.file)) return '';
  const date = item.photoDate || captureDate(item.file);
  const month = /^\d{4}-\d{2}$/.test(item.group) && validDate(item.group) ? item.group : undefined;
  const stem = fileStem(item.file).replace(filenameDate, '').replace(/[ T]\d{6,9}\b/, '');
  const folder = item.file.webkitRelativePath?.split('/').at(-2);
  const group = month || item.group === 'Date to review' ? '' : item.group;
  const title = descriptiveName(stem) || descriptiveName(folder || group);
  const when = date || month;
  const label = when ? (when.length === 7 ? monthDate : fullDate).format(new Date(when)) : '';
  return [title, label].filter(Boolean).join(' · ').slice(0, 400);
}
