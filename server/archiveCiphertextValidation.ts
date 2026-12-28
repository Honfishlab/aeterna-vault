import { createDecipheriv, createHash } from 'node:crypto';

const TAG_BYTES = 16;

export async function authenticatesArchiveCiphertext(
  chunks: AsyncIterable<Uint8Array>,
  candidate: Uint8Array,
  expected: { length: number; hash: string; iv: Uint8Array },
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const digest = createHash('sha256');
  const decipher = createDecipheriv('aes-256-gcm', candidate, expected.iv, { authTagLength: TAG_BYTES });
  let bytes = 0;
  let tail = Buffer.alloc(0);
  try {
    for await (const chunk of chunks) {
      signal.throwIfAborted();
      bytes += chunk.byteLength;
      if (bytes > expected.length) throw new Error('ARCHIVE_CIPHERTEXT_MISMATCH');
      digest.update(chunk);

      // Web Crypto appends the tag to the ciphertext. Hold the last 16 bytes until EOF.
      const pending = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      if (pending.length > TAG_BYTES) decipher.update(pending.subarray(0, -TAG_BYTES)).fill(0);
      tail = Buffer.from(pending.subarray(-TAG_BYTES));
    }
    if (bytes !== expected.length || tail.length !== TAG_BYTES || digest.digest('hex') !== expected.hash) {
      throw new Error('ARCHIVE_CIPHERTEXT_MISMATCH');
    }
    signal.throwIfAborted();
    decipher.setAuthTag(tail);
    try {
      decipher.final().fill(0);
      return true;
    } catch {
      return false;
    }
  } finally {
    decipher.destroy();
  }
}
