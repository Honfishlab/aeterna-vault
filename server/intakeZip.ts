import { GetObjectCommand } from '@aws-sdk/client-s3';
import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Entry, fromRandomAccessReaderPromise, getFileNameLowLevel, RandomAccessReader, validateFileName, type ZipFile } from 'yauzl';
import { intakeR2 } from './intakeR2';

const ZIP_READ_CACHE = 256 * 1024;

export async function intakeObjectStream(key: string, signal: AbortSignal, start?: number, end?: number) {
  const { client, bucket } = intakeR2();
  const range = start !== undefined && end !== undefined ? 'bytes=' + start + '-' + (end - 1) : undefined;
  const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: range }), { abortSignal: signal });
  if (!(result.Body instanceof Readable)) throw new Error('Missing object body');
  if (range && (result.ContentLength !== end! - start! || !result.ContentRange?.startsWith('bytes ' + start + '-' + (end! - 1) + '/'))) {
    result.Body.destroy();
    throw new Error('Unexpected object range');
  }
  return result.Body;
}

class IntakeZipReader extends RandomAccessReader {
  private cachedOffset = 0;
  private cached = Buffer.alloc(0);

  constructor(private key: string, private total: number, private signal: AbortSignal) { super(); }

  override _readStreamForRange(start: number, end: number) {
    const output = new PassThrough();
    void intakeObjectStream(this.key, this.signal, start, end).then(async source => {
      if (output.destroyed) {
        source.destroy();
        return;
      }
      await pipeline(source, output, { signal: this.signal });
    }).catch(error => output.destroy(error));
    return output;
  }

  // yauzl requests a fixed-size header followed by its name and extra data for
  // each central directory entry. A small read-ahead avoids multiple R2 requests per entry.
  override read(buffer: Buffer, offset: number, length: number, position: number, callback: (err: Error | null) => void) {
    void (async () => {
      if (length === 0) return;
      if (position < 0 || position + length > this.total) throw new Error('Invalid ZIP directory offset');
      if (position < this.cachedOffset || position + length > this.cachedOffset + this.cached.length) {
        const end = Math.min(position + Math.max(length, ZIP_READ_CACHE), this.total);
        const input = await intakeObjectStream(this.key, this.signal, position, end);
        this.cached = Buffer.concat(await input.toArray() as Buffer[]);
        this.cachedOffset = position;
      }
      this.cached.copy(buffer, offset, position - this.cachedOffset, position - this.cachedOffset + length);
    })().then(() => callback(null), callback);
  }
}

// The library exposes these fields on ZipFile. We store both as the index
// checkpoint, so retries need only the archive footer and remaining entries.
type IntakeZip = Omit<ZipFile, 'readEntryCursor'> & { readEntryCursor: number };
const safeZipOptions = { autoClose: false, lazyEntries: true, decodeStrings: false, validateEntrySizes: true };

export async function openIntakeZip(key: string, size: number, signal: AbortSignal) {
  const zip = await fromRandomAccessReaderPromise(new IntakeZipReader(key, size, signal), size, safeZipOptions) as unknown as IntakeZip;
  zip.on('error', () => {});
  return zip;
}

export function zipPath(entry: Entry) {
  const decoded = getFileNameLowLevel(entry.generalPurposeBitFlag, entry.fileNameRaw, entry.extraFields, true);
  if (decoded.length > 1024 || /[\u0000-\u001f\u007f]/.test(decoded) || validateFileName(decoded)) return null;
  return decoded.normalize('NFC');
}

export type ZipMember = Pick<Entry, 'compressedSize' | 'uncompressedSize' | 'compressionMethod' | 'crc32' | 'generalPurposeBitFlag' | 'relativeOffsetOfLocalHeader'>;

export function memberInfo(entry: Entry): ZipMember {
  const { compressedSize, uncompressedSize, compressionMethod, crc32, generalPurposeBitFlag, relativeOffsetOfLocalHeader } = entry;
  return { compressedSize, uncompressedSize, compressionMethod, crc32, generalPurposeBitFlag, relativeOffsetOfLocalHeader };
}

export function openZipMember(zip: IntakeZip, member: ZipMember) {
  return zip.openReadStreamPromise(Object.assign(new Entry(), member));
}
