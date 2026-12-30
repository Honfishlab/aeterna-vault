import assert from 'node:assert/strict';
import { createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { S3Client } from '@aws-sdk/client-s3';
import { build } from 'esbuild';
import pg from 'pg';

const database = new URL(process.env.AETERNA_MULTIPART_TEST_DB ?? '');
assert.ok(['localhost', '127.0.0.1'].includes(database.hostname) && database.pathname === '/multipart_worker',
  'Use a migrated local multipart_worker database only.');
const production = process.argv.includes('--production');
const productionDrill = process.argv.includes('--retry-drill');
assert.ok(!productionDrill || production, 'Use --retry-drill with --production only.');
const root = await realpath(fileURLToPath(new URL('../..', import.meta.url)));
const scratch = await mkdtemp(join(root, '.multipart-worker-check-'));
const output = join(scratch, 'mocked.mjs');
const owner = randomUUID();
const job = randomUUID();
const originalKey = 'synthetic/' + owner + '/source.mp4';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const original = Buffer.alloc(101 * 1024 * 1024 + 37, Buffer.from('synthetic multipart source'));
for (let i = 0; i < original.length; i += 1024 * 1024) original.writeUInt32LE(i, i);
const objects = new Map([[originalKey, original]]);
const accepted = new Map();
const submitted = [];
const statusReads = new Map();
const signatureIds = new Set();
let balance = '0.1';
let priceAboveApproval = false;
let receiptUnavailable = false;
const pool = new pg.Pool({ connectionString: database.href });
const query = async (statement, params = []) => (await pool.query(statement, params)).rows;

Object.assign(process.env, {
  DATABASE_URL: database.href, APP_BASE_URL: production ? 'https://aeterna-vault-zawj.onrender.com' : 'https://aeterna-archivist-staging.onrender.com',
  ARWEAVE_COLLECTION_APPROVAL_ENABLED: 'true', ARWEAVE_MULTIPART_ENABLED: 'true',
  ARWEAVE_MULTIPART_MAX_FEE_WINSTON: '10000', ARWEAVE_MULTIPART_WORKER_PARENT_ID: production ? '' : job,
  ARWEAVE_MULTIPART_APPROVER_USER_ID: production ? owner : '', ARWEAVE_COLLECTION_APPROVAL_TEST_EMAIL: '',
  ARWEAVE_MULTIPART_SUBMIT_ENABLED: 'true', ARWEAVE_MULTIPART_TEST_LOST_ACK: production ? 'false' : 'true',
  ARWEAVE_MULTIPART_PRODUCTION_RETRY_DRILL: '',
  ARWEAVE_WORKER_JOB_ID: '',
  R2_ACCOUNT_ID: 'fixture', R2_BUCKET_NAME: 'fixture', R2_ACCESS_KEY_ID: 'fixture', R2_SECRET_ACCESS_KEY: 'fixture',
  AETERNA_ARCHIVE_RECOVERY_KEYS: JSON.stringify({ active: 'fixture', keys: { fixture: randomBytes(32).toString('base64url') } }),
});

const rawFetch = globalThis.fetch;
globalThis.fetch = async url => {
  const parsed = new URL(url);
  assert.ok(['primary.example.test', 'secondary.example.test'].includes(parsed.hostname), 'Unexpected network attempt');
  const bytes = accepted.get(parsed.pathname.slice(1));
  return bytes ? new Response(bytes) : new Response('', { status: 404 });
};
globalThis.fixtureMultipartNetwork = {
  sha256Hex: sha,
  arweaveWalletInfo: async () => ({ balanceAr: balance }),
  archiveGatewayLinks: id => ({ gatewayUrl: 'https://primary.example.test/' + id,
    fallbackGatewayUrl: 'https://secondary.example.test/' + id }),
  arweaveTransactionStatus: async id => {
    if (receiptUnavailable || !accepted.has(id)) return { status: 404, confirmed: false };
    const number = (statusReads.get(id) ?? 0) + 1;
    statusReads.set(id, number);
    return { status: number === 1 ? 202 : 200, confirmed: number > 1 };
  },
  signEncryptedArchive: async ({ data, payloadHash, approvedFeeWinston }) => {
    assert.equal(sha(data), payloadHash);
    if (priceAboveApproval) throw new Error('ARWEAVE_APPROVED_FEE_EXCEEDED');
    const id = randomBytes(32).toString('base64url');
    signatureIds.add(id);
    return { id, data_size: String(data.length), reward: approvedFeeWinston };
  },
  submitSignedArchive: async (signed, bytes, guard) => {
    guard();
    submitted.push(signed.id);
    if (accepted.has(signed.id)) assert.equal(sha(accepted.get(signed.id)), sha(bytes));
    else accepted.set(signed.id, Buffer.from(bytes));
    if (production && !productionDrill && submitted.length === 1) throw new Error('Synthetic transport disconnect');
  },
};
const originalSend = S3Client.prototype.send;
S3Client.prototype.send = async function (command) {
  const { Key, Body, ContentLength } = command.input;
  const bytes = objects.get(Key);
  if (command.constructor.name === 'GetObjectCommand') {
    assert.ok(bytes, 'Missing synthetic R2 object');
    const stream = Readable.from((function* () {
      for (let i = 0; i < bytes.length; i += 437_217) yield bytes.subarray(i, i + 437_217);
    })(), { objectMode: false });
    return { Body: stream, ContentLength: bytes.length };
  }
  if (command.constructor.name === 'PutObjectCommand') {
    assert.equal(ContentLength, Body.length);
    assert.ok(!objects.has(Key), 'Checkpointed ciphertext must not be overwritten');
    objects.set(Key, Buffer.from(Body));
    return {};
  }
  if (command.constructor.name === 'HeadObjectCommand') return { ContentLength: bytes?.length };
  if (command.constructor.name === 'DeleteObjectCommand') { objects.delete(Key); return {}; }
  throw new Error('Unexpected synthetic R2 command');
};

async function run() {
  await build({ stdin: { contents: 'export * from "./server/multipartArchiveWorker.ts";'
    + 'export {multipartLayout} from "./server/multipartPlan.ts";'
    + 'export {openProtectedArchiveKey} from "./server/managedArchiveRecovery.ts";', resolveDir: root, loader: 'ts' },
  bundle: true, packages: 'external', platform: 'node', format: 'esm', outfile: output,
  plugins: [{ name: 'no-network', setup(builder) {
    builder.onResolve({ filter: /^\.\/arweaveStorage$/ }, () => ({ path: 'arweave', namespace: 'mock' }));
    builder.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents:
      'export const {sha256Hex,arweaveWalletInfo,archiveGatewayLinks,arweaveTransactionStatus,signEncryptedArchive,submitSignedArchive}=globalThis.fixtureMultipartNetwork;' }));
  } }] });
  const worker = await import(pathToFileURL(output));
  const ids = { batch: randomUUID(), collection: randomUUID(), item: randomUUID(), media: randomUUID() };
  if (production) {
    process.env.ARWEAVE_MULTIPART_PRODUCTION_RETRY_DRILL = `${productionDrill ? ids.collection : randomUUID()}:${sha(original)}`;
  }
  const layout = worker.multipartLayout(original.length);
  const quoted = String(layout.length * 100);
  await query(`INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,'Local multipart fixture','unused','Vault Owner')`,
    [owner, owner + '@example.test']);
  await query(`INSERT INTO media_objects(id,user_id,object_key,original_name,content_type,size_bytes,status)
    VALUES($1,$2,$3,'source.mp4','video/mp4',$4,'ready')`, [ids.media, owner, originalKey, original.length]);
  await query(`INSERT INTO archivist_saved_collections(id,user_id,title,selected_albums,state,item_count,album_count,bytes,copied_count,saved_at)
    VALUES($1,$2,'Synthetic',ARRAY['Test'],'complete',1,1,$3,1,now())`, [ids.collection, owner, original.length]);
  await query(`INSERT INTO archivist_saved_collection_items(id,collection_id,media_id,source_item_id,album,title,path,mime_type,size,source_hash,copied)
    VALUES($1,$2,$3,$1,'Test','Synthetic','source.mp4','video/mp4',$4,$5,true)`,
  [ids.item, ids.collection, ids.media, original.length, sha(original)]);
  await query(`INSERT INTO archivist_collection_archive_approvals(id,user_id,collection_id,state,total_winston,plan,expires_at,approved_at)
    VALUES($1,$2,$3,'approved',$4,'[]'::jsonb,now()+interval '5 minutes',now())`, [ids.batch, owner, ids.collection, quoted]);
  await query(`INSERT INTO archivist_collection_archive_items(batch_id,user_id,saved_item_id,media_id,source_sha256,job_id,fee_winston,original_size,state,archive_kind)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'reserved','multipart')`, [ids.batch, owner, ids.item, ids.media, sha(original), job, quoted, original.length]);
  for (const part of layout) {
    await query(`INSERT INTO archivist_multipart_parts(id,parent_job_id,part_index,kind,byte_offset,plain_bytes,encrypted_bytes,fee_winston)
      VALUES($1,$2,$3,$4,$5,$6,$7,100)`, [randomUUID(), job, part.partIndex, part.kind, part.byteOffset, part.plainBytes, part.encryptedBytes]);
  }
  const tickPreparation = () => worker.tickMultipartPreparation(production ? undefined : job);
  const tickUpload = () => worker.processNextMultipartArchive(production ? undefined : job);
  const makeReady = () => query(`UPDATE archivist_multipart_parts SET next_attempt_at=now()
    WHERE parent_job_id=$1 AND worker_lease_id IS NULL`, [job]);
  if (production) {
    process.env.ARWEAVE_MULTIPART_APPROVER_USER_ID = randomUUID();
    assert.equal(await tickPreparation(), false);
    process.env.ARWEAVE_MULTIPART_APPROVER_USER_ID = owner;
  } else {
    assert.equal(await worker.tickMultipartPreparation(randomUUID()), false);
  }
  assert.equal(await tickPreparation(), true);
  const parts = () => query('SELECT * FROM archivist_multipart_parts WHERE parent_job_id=$1 ORDER BY part_index', [job]);
  const initiallyStaged = await parts();
  assert.equal(initiallyStaged.at(-1).state, 'reserved');
  assert.ok(initiallyStaged.slice(0, -1).every(part => part.state === 'ready' && !part.signed_transaction));
  assert.equal(submitted.length, 0);
  if (production) {
    await query("UPDATE users SET role='Trustee' WHERE id=$1", [owner]);
    assert.equal(await tickUpload(), null);
    await query("UPDATE users SET role='Vault Owner' WHERE id=$1", [owner]);
    balance = '0';
    await tickUpload();
    const [deferred] = await parts();
    assert.equal(deferred.error_message, 'ARWEAVE_MULTIPART_INSUFFICIENT_BALANCE');
    assert.equal(deferred.attempts, 0);
    assert.equal(deferred.signed_transaction, null);
    assert.equal(deferred.worker_lease_id, null);
    assert.ok(deferred.next_attempt_at > new Date());
    assert.equal(signatureIds.size, 0);
    balance = '0.1';
    await makeReady();
    priceAboveApproval = true;
    await tickUpload();
    const [waitingForPrice] = await parts();
    assert.equal(waitingForPrice.error_message, 'ARWEAVE_APPROVED_FEE_EXCEEDED');
    assert.equal(waitingForPrice.attempts, 0);
    assert.equal(waitingForPrice.signed_transaction, null);
    assert.equal(signatureIds.size, 0);
    priceAboveApproval = false;
    await makeReady();
  }
  await tickUpload();
  const [first] = await parts();
  assert.equal(first.attempts, 1);
  assert.equal(first.error_message, productionDrill ? 'ARWEAVE_MULTIPART_PRODUCTION_ACK_LOST'
    : production ? 'ARWEAVE_MULTIPART_TRANSPORT_FAILED' : 'ARWEAVE_MULTIPART_STAGING_ACK_LOST');
  assert.equal(first.transaction_id, null);
  assert.equal(submitted[0], first.signed_transaction.id);
  assert.equal(accepted.size, 1);
  if (production) {
    balance = '0';
    receiptUnavailable = true;
    await makeReady();
    await tickUpload();
    const [waitingOnCheckpoint] = await parts();
    assert.deepEqual(waitingOnCheckpoint.signed_transaction, first.signed_transaction);
    assert.equal(waitingOnCheckpoint.attempts, first.attempts);
    assert.equal(waitingOnCheckpoint.error_message, 'ARWEAVE_MULTIPART_INSUFFICIENT_BALANCE');
    assert.equal(submitted.length, 1);
    balance = '0.1';
    receiptUnavailable = false;
  }

  let parent;
  for (let attempt = 0; attempt < 22; attempt++) {
    await makeReady();
    await tickUpload();
    [parent] = await query('SELECT state FROM archivist_collection_archive_items WHERE job_id=$1', [job]);
    if (['held', 'confirmed'].includes(parent.state)) break;
  }
  assert.equal(parent.state, 'confirmed');
  assert.equal(submitted[1], submitted[0]);
  assert.equal(submitted.length, layout.length + 1);
  assert.equal(signatureIds.size, layout.length);
  assert.equal(accepted.size, layout.length);
  const finished = await parts();
  assert.ok(finished.every(part => part.state === 'confirmed' && part.signed_transaction.id === part.transaction_id && part.reward_winston === '100'));
  assert.equal(finished[0].attempts, 2);
  assert.equal(finished[0].r2_object_key, initiallyStaged[0].r2_object_key);
  const [audit] = await query(`SELECT count(*)::int AS count FROM audit_events WHERE user_id=$1 AND event_type='archive.multipart_staging_ack_lost'`, [owner]);
  assert.equal(audit.count, production ? 0 : 1);
  const drillAudit = await query(`SELECT entity_id,metadata->>'transactionId' AS "checkpointId" FROM audit_events
    WHERE user_id=$1 AND entity_type='archive_component' AND event_type='archive.multipart_production_ack_lost'`, [owner]);
  assert.deepEqual(drillAudit, productionDrill ? [{ entity_id: finished[0].id, checkpointId: finished[0].transaction_id }] : []);

  function recover(component, fileKey) {
    const data = accepted.get(component.transaction_id);
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(fileKey, 'base64url'), Buffer.from(component.iv, 'base64'));
    decipher.setAuthTag(data.subarray(-16));
    return Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]);
  }
  const manifest = finished.at(-1);
  const manifestKey = worker.openProtectedArchiveKey(manifest.wrapped_key,
    { userId: owner, jobId: manifest.id, payloadHash: manifest.payload_sha256 });
  const manifestBytes = recover(manifest, manifestKey);
  assert.equal(manifestBytes.byteLength, 32_768);
  const parsed = JSON.parse(manifestBytes.toString('utf8'));
  assert.equal(parsed.version, 'aeterna-multipart-v1');
  assert.equal(parsed.originalHash, sha(original));
  assert.equal(parsed.originalBytes, original.length);
  const reconstructed = createHash('sha256');
  for (const [i, part] of parsed.parts.entries()) {
    assert.equal(part.transactionId, finished[i].transaction_id);
    const bytes = recover(finished[i], part.fileKey);
    assert.equal(sha(bytes), part.sourceHash);
    reconstructed.update(bytes);
  }
  assert.equal(reconstructed.digest('hex'), parsed.originalHash);
  console.log(`Local ${production ? 'production' : 'staging'} worker fixture: 101 MiB input, one accepted fee per exact signed component, one lost-ack retry, verified encrypted manifest, and identical recovered bytes.`);
}

let status = 0;
try { await run(); }
catch (error) { console.error(error); status = 1; }
finally {
  globalThis.fetch = rawFetch;
  S3Client.prototype.send = originalSend;
  try {
    await query('DELETE FROM audit_events WHERE user_id=$1', [owner]);
    await query('DELETE FROM archivist_collection_archive_items WHERE user_id=$1', [owner]);
    await query('DELETE FROM archivist_collection_archive_approvals WHERE user_id=$1', [owner]);
    await query('DELETE FROM users WHERE id=$1', [owner]);
  } catch (error) { console.error(error); status = 1; }
  await pool.end();
  const resolved = await realpath(scratch);
  if (dirname(resolved) !== root || !basename(resolved).startsWith('.multipart-worker-check-')) throw new Error('Unexpected fixture directory');
  await rm(resolved, { recursive: true, force: true });
}
process.exit(status);
