import assert from 'node:assert/strict';
import { createCipheriv, createHash } from 'node:crypto';
import { test } from 'node:test';
import { authenticatesArchiveCiphertext } from '../../server/archiveCiphertextValidation.ts';

const key = Buffer.alloc(32, 36);
const iv = Buffer.alloc(12, 18);
const cipher = createCipheriv('aes-256-gcm', key, iv);
const ciphertext = Buffer.concat([cipher.update('Aeterna synthetic recovery fixture'), cipher.final(), cipher.getAuthTag()]);
const expected = { length: ciphertext.length, hash: sha256(ciphertext), iv };

function sha256(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function* split(bytes: Uint8Array) {
  yield bytes.subarray(0, 5);
  yield bytes.subarray(5, -9);
  yield bytes.subarray(-9);
}

test('authenticates the exact ciphertext when its tag spans chunks', async () => {
  assert.equal(await authenticatesArchiveCiphertext(split(ciphertext), key, expected, new AbortController().signal), true);
});

test('rejects an incorrect key and a forged tag even when the ciphertext digest matches', async () => {
  const signal = new AbortController().signal;
  assert.equal(await authenticatesArchiveCiphertext(split(ciphertext), Buffer.alloc(32, 0), expected, signal), false);

  const forged = Buffer.from(ciphertext);
  forged[forged.length - 1] ^= 1;
  assert.equal(await authenticatesArchiveCiphertext(split(forged), key, { ...expected, hash: sha256(forged) }, signal), false);
});

test('rejects truncated, oversized and different ciphertext before accepting a key', async () => {
  const signal = new AbortController().signal;
  for (const different of [ciphertext.subarray(0, -1), Buffer.concat([ciphertext, Buffer.of(0)])]) {
    await assert.rejects(authenticatesArchiveCiphertext(split(different), key, expected, signal), /ARCHIVE_CIPHERTEXT_MISMATCH/);
  }
  await assert.rejects(authenticatesArchiveCiphertext(split(ciphertext), key, { ...expected, hash: '0'.repeat(64) }, signal),
    /ARCHIVE_CIPHERTEXT_MISMATCH/);
});

test('stops authentication when the caller cancels', async () => {
  const controller = new AbortController();
  controller.abort(new Error('Test request canceled'));
  await assert.rejects(authenticatesArchiveCiphertext(split(ciphertext), key, expected, controller.signal), /Test request canceled/);
});
