import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const MiB = 1024 * 1024;
const TAG_BYTES = 16;
const PART_BYTES = 32 * MiB - TAG_BYTES;
const SOURCE_BYTES = 101 * MiB + 37;
const MOCK_CAP = 350_000_000n;
const MANIFEST_LIMIT = 64 * 1024;
const FORMAT = 'aeterna-large-archive-rehearsal/v1';
const ID = /^[A-Za-z0-9_-]{43}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const HEX_IV = /^[a-f0-9]{24}$/;
const TEMP_PREFIX = 'aeterna-large-video-';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const partAuthentication = (archiveId, { index, offset, originalBytes }) => JSON.stringify([FORMAT, archiveId, index, offset, originalBytes]);
const manifestAuthentication = archiveId => JSON.stringify([FORMAT, archiveId, 'manifest']);
const fee = bytes => 2_000_000n + BigInt(bytes) * 3n;
const sum = amounts => amounts.reduce((total, value) => total + value, 0n);

function archiveKey(recoveryKey, archiveId, usage) {
  return Buffer.from(hkdfSync('sha256', recoveryKey, archiveId, FORMAT + ':' + usage, 32));
}

// Fixed, distinguishable 1 MiB blocks keep this repeatable without a fixture file.
function* syntheticBlocks(start, length) {
  for (let position = start; position < start + length;) {
    const blockStart = Math.floor(position / MiB) * MiB;
    const count = Math.min(blockStart + MiB, start + length) - position;
    const pattern = createHash('sha256').update('synthetic video position ' + blockStart).digest();
    const shift = (position - blockStart) % pattern.length;
    yield Buffer.alloc(count, Buffer.concat([pattern.subarray(shift), pattern.subarray(0, shift)]));
    position += count;
  }
}

async function stageParts(directory, archiveId, key) {
  const sourceDigest = createHash('sha256');
  const parts = [];
  for (let offset = 0; offset < SOURCE_BYTES; offset += PART_BYTES) {
    const index = parts.length;
    const originalBytes = Math.min(PART_BYTES, SOURCE_BYTES - offset);
    const iv = randomBytes(12);
    const filename = 'part-' + index + '.enc';
    const part = { index, offset, originalBytes, encryptedBytes: originalBytes + TAG_BYTES, iv: iv.toString('hex') };
    const digest = createHash('sha256');
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(partAuthentication(archiveId, part)));
    async function* encrypt() {
      for (const block of syntheticBlocks(offset, originalBytes)) {
        sourceDigest.update(block);
        const encrypted = cipher.update(block);
        digest.update(encrypted);
        yield encrypted;
      }
      const tail = Buffer.concat([cipher.final(), cipher.getAuthTag()]);
      digest.update(tail);
      yield tail;
    }
    await pipeline(encrypt(), createWriteStream(join(directory, filename), { flags: 'wx', mode: 0o600 }));
    assert.equal((await stat(join(directory, filename))).size, part.encryptedBytes);
    parts.push({ filename, part: { ...part, ciphertextSha256: digest.digest('hex') } });
  }
  return { parts, sourceSha256: sourceDigest.digest('hex') };
}

function makeManifest(archiveId, { parts, sourceSha256 }, ids) {
  return { format: FORMAT, archiveId, originalBytes: SOURCE_BYTES, sourceSha256,
    parts: parts.map(({ part }, index) => ({ ...part, transactionId: ids[index] })) };
}

function makeQuote(partSizes, manifestSize, cap) {
  const components = [...partSizes, manifestSize].map(bytes => ({ bytes, feeWinston: fee(bytes).toString() }));
  const total = sum(components.map(entry => BigInt(entry.feeWinston)));
  if (total > cap) throw new Error('The logical cap must cover all parts and the manifest.');
  return { components, totalWinston: total.toString(), capWinston: cap.toString() };
}

function verifyApproval(checkpoint, approved) {
  assert.deepEqual(checkpoint.quote, approved, 'The checkpoint must use the original approved quote.');
  assert.deepEqual(checkpoint.components.map(({ bytes, feeWinston }) => ({ bytes, feeWinston })), approved.components,
    'The signed parts and manifest must match the approved quote.');
  const total = sum(checkpoint.components.map(part => BigInt(part.feeWinston)));
  assert.equal(total, BigInt(approved.totalWinston));
  assert.ok(total <= BigInt(approved.capWinston));
}

function authenticate(ciphertext, key, iv, context) {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'hex'));
  decipher.setAAD(Buffer.from(context));
  decipher.setAuthTag(ciphertext.subarray(-TAG_BYTES));
  const plaintext = decipher.update(ciphertext.subarray(0, -TAG_BYTES));
  try { assert.equal(decipher.final().length, 0); }
  catch { plaintext.fill(0); throw new Error('Could not authenticate archive data.'); }
  return plaintext;
}

async function readObject(path) {
  let info;
  try { info = await stat(path); }
  catch (error) { if (error.code === 'ENOENT') throw new Error('An encrypted object is missing.'); throw error; }
  assert.ok(info.isFile(), 'Expected an encrypted object file.');
  return { length: info.size, chunks: createReadStream(path) };
}

async function readVerified(open, id, length, digest) {
  const { length: declared, chunks } = await open(id);
  try {
    assert.equal(declared, length, 'Encrypted object length does not match its receipt.');
    const result = Buffer.allocUnsafe(length);
    let offset = 0;
    for await (const chunk of chunks) {
      assert.ok(offset + chunk.length <= length, 'Encrypted object exceeds its receipt size.');
      result.set(chunk, offset);
      offset += chunk.length;
    }
    assert.equal(offset, length, 'Encrypted object is truncated.');
    assert.equal(hash(result), digest, 'Encrypted object checksum does not match its receipt.');
    return result;
  } finally { chunks.destroy?.(); }
}

function mockTransport(stage, gateway) {
  return async component => {
    const { transactionId, ciphertextSha256, bytes, feeWinston } = component;
    const receipt = { transactionId, ciphertextSha256, bytes, feeWinston };
    const receiptPath = join(gateway, transactionId + '.json');
    const target = join(gateway, transactionId + '.enc');
    const prior = await readFile(receiptPath, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (prior) {
      assert.deepEqual(JSON.parse(prior), receipt, 'A retry must match the previously accepted transaction.');
      return;
    }
    const source = join(stage, component.filename);
    await readVerified(() => readObject(source), transactionId, bytes, ciphertextSha256);
    await copyFile(source, target, constants.COPYFILE_EXCL);
    await writeFile(receiptPath, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
  };
}

async function restore(header, recoveryKey, open) {
  assert.equal(header.format, FORMAT);
  assert.match(header.archiveId, ID);
  assert.match(header.transactionId, ID);
  assert.match(header.iv, HEX_IV);
  assert.match(header.ciphertextSha256, SHA256);
  assert.ok(Number.isSafeInteger(header.encryptedBytes) && header.encryptedBytes > TAG_BYTES && header.encryptedBytes <= MANIFEST_LIMIT);
  const indexKey = archiveKey(recoveryKey, header.archiveId, 'manifest');
  const partKey = archiveKey(recoveryKey, header.archiveId, 'media');
  try {
    const encryptedIndex = await readVerified(open, header.transactionId, header.encryptedBytes, header.ciphertextSha256);
    const json = authenticate(encryptedIndex, indexKey, header.iv, manifestAuthentication(header.archiveId));
    let manifest;
    try { manifest = JSON.parse(json.toString('utf8')); }
    finally { json.fill(0); }
    assert.equal(manifest.format, FORMAT);
    assert.equal(manifest.archiveId, header.archiveId);
    assert.match(manifest.sourceSha256, SHA256);
    assert.ok(Number.isSafeInteger(manifest.originalBytes) && manifest.originalBytes > 0);
    assert.equal(manifest.parts.length, Math.ceil(manifest.originalBytes / PART_BYTES));
    const digest = createHash('sha256');
    const uniqueIds = new Set([header.transactionId]);
    const usedPartIvs = new Set();
    let size = 0;
    for (const [index, part] of manifest.parts.entries()) {
      assert.equal(part.index, index, 'The manifest parts are out of order.');
      assert.equal(part.offset, size, 'The manifest has a gap or overlap.');
      assert.equal(part.originalBytes, Math.min(PART_BYTES, manifest.originalBytes - size));
      assert.equal(part.encryptedBytes, part.originalBytes + TAG_BYTES);
      assert.match(part.transactionId, ID);
      assert.ok(!uniqueIds.has(part.transactionId), 'The manifest repeats a transaction.');
      uniqueIds.add(part.transactionId);
      assert.match(part.iv, HEX_IV);
      assert.ok(!usedPartIvs.has(part.iv), 'The manifest repeats a part IV.');
      usedPartIvs.add(part.iv);
      assert.match(part.ciphertextSha256, SHA256);
      const ciphertext = await readVerified(open, part.transactionId, part.encryptedBytes, part.ciphertextSha256);
      const plaintext = authenticate(ciphertext, partKey, part.iv, partAuthentication(header.archiveId, part));
      try {
        assert.equal(plaintext.length, part.originalBytes);
        digest.update(plaintext);
        size += plaintext.length;
      } finally { plaintext.fill(0); }
    }
    assert.equal(size, manifest.originalBytes);
    const restored = digest.digest('hex');
    assert.equal(restored, manifest.sourceSha256, 'The reconstructed original checksum differs.');
    return { bytes: size, sha256: restored };
  } finally { indexKey.fill(0); partKey.fill(0); }
}

async function run(directory, recoveryKey) {
  const stage = join(directory, 'staged');
  const gateway = join(directory, 'mock-gateway');
  const kit = join(directory, 'second-device');
  await Promise.all([stage, gateway, kit].map(path => mkdir(path)));
  const archiveId = randomBytes(32).toString('base64url');
  const partKey = archiveKey(recoveryKey, archiveId, 'media');
  let source;
  try { source = await stageParts(stage, archiveId, partKey); }
  finally { partKey.fill(0); }

  const placeholder = makeManifest(archiveId, source, source.parts.map(() => '0'.repeat(43)));
  const partSizes = source.parts.map(({ part }) => part.encryptedBytes);
  const indexSize = Buffer.byteLength(JSON.stringify(placeholder)) + TAG_BYTES;
  assert.ok(indexSize <= MANIFEST_LIMIT);
  assert.throws(() => makeQuote(partSizes, indexSize, sum(partSizes.map(fee))), /cap must cover/);
  const quote = makeQuote(partSizes, indexSize, MOCK_CAP);

  // These opaque IDs stand in for signed Arweave transactions. No wallet or SDK is used.
  const sign = (component, index) => ({ ...component, ...quote.components[index], transactionId: randomBytes(32).toString('base64url') });
  const parts = source.parts.map(({ filename, part }, index) => sign({ filename, ciphertextSha256: part.ciphertextSha256 }, index));
  const manifest = Buffer.from(JSON.stringify(makeManifest(archiveId, source, parts.map(part => part.transactionId))));
  assert.equal(manifest.length + TAG_BYTES, indexSize);
  const indexKey = archiveKey(recoveryKey, archiveId, 'manifest');
  const iv = randomBytes(12);
  let encryptedIndex;
  try {
    const cipher = createCipheriv('aes-256-gcm', indexKey, iv);
    cipher.setAAD(Buffer.from(manifestAuthentication(archiveId)));
    encryptedIndex = Buffer.concat([cipher.update(manifest), cipher.final(), cipher.getAuthTag()]);
  } finally { indexKey.fill(0); manifest.fill(0); }
  const index = sign({ filename: 'manifest.enc', ciphertextSha256: hash(encryptedIndex) }, parts.length);
  await writeFile(join(stage, index.filename), encryptedIndex, { flag: 'wx', mode: 0o600 });
  const checkpointPath = join(directory, 'signed-checkpoint.json');
  const signed = { quote, components: [...parts, index] };
  verifyApproval(signed, quote);
  await writeFile(checkpointPath, JSON.stringify(signed), { flag: 'wx', mode: 0o600 });

  await assert.rejects((async () => {
    await mockTransport(stage, gateway)(parts[0]);
    throw new Error('Simulated interruption after acceptance and before its acknowledgment.');
  })(), /Simulated interruption/);
  const firstReceipt = await readFile(join(gateway, parts[0].transactionId + '.json'), 'utf8');
  const checkpoint = JSON.parse(await readFile(checkpointPath, 'utf8'));
  const higherFee = { ...checkpoint, components: [...parts, { ...index, feeWinston: (BigInt(index.feeWinston) + 1n).toString() }] };
  assert.throws(() => verifyApproval(higherFee, quote), /must match the approved quote/);
  verifyApproval(checkpoint, quote);
  const send = mockTransport(stage, gateway);
  for (const component of checkpoint.components) await send(component);
  assert.equal(await readFile(join(gateway, parts[0].transactionId + '.json'), 'utf8'), firstReceipt);
  const receipts = (await readdir(gateway)).filter(name => name.endsWith('.json'));
  assert.equal(receipts.length, checkpoint.components.length);
  const charged = sum(await Promise.all(receipts.map(async name => BigInt(JSON.parse(await readFile(join(gateway, name), 'utf8')).feeWinston))));
  assert.equal(charged, BigInt(quote.totalWinston));

  for (const { transactionId } of checkpoint.components) {
    await copyFile(join(gateway, transactionId + '.enc'), join(kit, transactionId + '.enc'), constants.COPYFILE_EXCL);
  }
  const header = { format: FORMAT, archiveId, transactionId: index.transactionId, iv: iv.toString('hex'),
    encryptedBytes: index.bytes, ciphertextSha256: index.ciphertextSha256 };
  const kitHeader = join(kit, 'manifest.json');
  await writeFile(kitHeader, JSON.stringify(header), { flag: 'wx', mode: 0o600 });
  const consumerHeader = JSON.parse(await readFile(kitHeader, 'utf8'));
  const offline = id => readObject(join(kit, id + '.enc'));
  const restored = await restore(consumerHeader, recoveryKey, offline);
  const expected = createHash('sha256');
  for (const block of syntheticBlocks(0, SOURCE_BYTES)) expected.update(block);
  assert.deepEqual(restored, { bytes: SOURCE_BYTES, sha256: expected.digest('hex') });

  const first = parts[0].transactionId;
  await assert.rejects(restore(consumerHeader, recoveryKey, id => offline(id === first ? parts[1].transactionId : id)), /checksum does not match/);
  await assert.rejects(restore(consumerHeader, recoveryKey, id => id === first ? readObject(join(kit, 'missing.enc')) : offline(id)), /object is missing/);
  await assert.rejects(restore(consumerHeader, recoveryKey, async id => {
    const object = await offline(id);
    return id === first ? { ...object, length: object.length - 1 } : object;
  }), /length does not match/);
  await assert.rejects(restore(consumerHeader, recoveryKey, async id => {
    if (id === first) throw new Error('Simulated gateway unavailable.');
    return offline(id);
  }), /Simulated gateway unavailable/);
  await assert.rejects(restore(consumerHeader, recoveryKey, async id => {
    const object = await offline(id);
    if (id !== first) return object;
    async function* alterFirstByte() {
      let atStart = true;
      for await (const chunk of object.chunks) {
        if (atStart) {
          chunk[0] ^= 1;
          atStart = false;
        }
        yield chunk;
      }
    }
    return { ...object, chunks: alterFirstByte() };
  }), /checksum does not match/);
  await assert.rejects(restore({ ...consumerHeader, ciphertextSha256: '0'.repeat(64) }, recoveryKey, offline), /checksum does not match/);
  const wrongKey = randomBytes(32);
  try { await assert.rejects(restore(consumerHeader, wrongKey, offline), /Could not authenticate/); }
  finally { wrongKey.fill(0); }

  console.log('Local rehearsal passed. Restored ' + restored.bytes + ' bytes with SHA-256 ' + restored.sha256 + '.');
  console.log('Reused the accepted transaction after interruption. ' + receipts.length + ' unique simulated receipts, including the manifest.');
  console.log('Rejected swapped and missing parts, gateway failures, a mismatched manifest checksum, and a wrong recovery key.');
  console.log('No network access, Arweave submissions, or real charges.');
}

const temporary = await realpath(tmpdir());
const directory = await mkdtemp(join(temporary, TEMP_PREFIX));
const recoveryKey = randomBytes(32);
try { await run(directory, recoveryKey); }
finally {
  recoveryKey.fill(0);
  const resolved = await realpath(directory);
  if (dirname(resolved) !== temporary || !basename(resolved).startsWith(TEMP_PREFIX)) {
    throw new Error('Unexpected rehearsal scratch directory. Cleanup skipped.');
  }
  await rm(resolved, { recursive: true, force: true });
}
