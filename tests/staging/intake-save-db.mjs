import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { S3Client } from '@aws-sdk/client-s3';
import { build } from 'esbuild';
import pg from 'pg';

const root = fileURLToPath(new URL('../..', import.meta.url));
const testDatabase = new URL(process.env.LOCAL_INTAKE_SAVE_DATABASE_URL || 'postgres://postgres@127.0.0.1:45437/intake_save');
assert.ok([ '127.0.0.1', 'localhost' ].includes(testDatabase.hostname) && testDatabase.pathname === '/intake_save',
  'Run this script only against the disposable local intake_save database.');
process.env.DATABASE_URL = testDatabase.href;
Object.assign(process.env, {
  R2_ACCOUNT_ID: 'synthetic-local-account',
  R2_BUCKET_NAME: 'synthetic-local-vault',
  R2_ACCESS_KEY_ID: 'synthetic-local-key',
  R2_SECRET_ACCESS_KEY: 'synthetic-local-secret',
  ARCHIVIST_INTAKE_ENABLED: 'true',
  INTAKE_R2_ACCOUNT_ID: 'synthetic-local-intake-account',
  INTAKE_R2_BUCKET: 'synthetic-local-intake',
  INTAKE_R2_ACCESS_KEY_ID: 'synthetic-intake-key',
  INTAKE_R2_SECRET_ACCESS_KEY: 'synthetic-intake-secret',
});

const temp = await mkdtemp(join(root, '.intake-save-test-'));
const output = join(temp, 'server.mjs');
const pool = new pg.Pool({ connectionString: testDatabase.href });
const createdOwners = [];
const rows = async (sql, params = []) => (await pool.query(sql, params)).rows;

async function account(quota = 100) {
  const id = randomUUID();
  await rows("INSERT INTO users(id,email,name,password_hash,role,storage_quota_bytes) VALUES ($1,$2,'Synthetic','unused','Vault Owner',$3)",
    [id, id + '@example.test', quota]);
  createdOwners.push(id);
  return id;
}

async function project(owner) {
  const id = randomUUID();
  await rows("INSERT INTO archivist_intake_projects(id,user_id,title,state) VALUES ($1,$2,'Synthetic local approval','review')", [id, owner]);
  return id;
}

async function file(projectId, album, size, state = 'done') {
  const id = randomUUID();
  await rows(`
    INSERT INTO archivist_intake_files(id,project_id,source_key,path,size,object_key,state,album,date,title,caption,hash,metadata)
    VALUES ($1,$2,$3,$4,$5,$4,$6,$7,'2021-01-01',$3,'Fixture caption',repeat('a',64),'{"sourceMimeType":"image/png"}'::jsonb)
  `, [id, projectId, id + '.png', album + '/' + id + '.png', size, state, album]);
  return id;
}

async function storedMedia(owner, size, query = rows) {
  const id = randomUUID();
  await query(`
    INSERT INTO media_objects(id,user_id,object_key,original_name,content_type,size_bytes,status)
    VALUES ($1,$2,$1,'fixture.png','image/png',$3,'ready')
  `, [id, owner, size]);
}

const originals = new Map();
const writes = [];
const send = S3Client.prototype.send;
const vault = (path) => process.env.R2_BUCKET_NAME + '/' + path;
const intake = (path) => process.env.INTAKE_R2_BUCKET + '/' + path;
function objectError() {
  return Object.assign(new Error('Missing synthetic R2 object'), { name: 'NoSuchKey' });
}

S3Client.prototype.send = async function(command) {
  const { Bucket, Key, Prefix, Delete, Body, Metadata, ContentType } = command.input;
  const identifier = Bucket + '/' + Key;
  const object = originals.get(identifier);
  switch (command.constructor.name) {
    case 'HeadObjectCommand':
      if (!object) throw objectError();
      return { ContentLength: object.bytes.length, Metadata: object.metadata };
    case 'GetObjectCommand':
      if (!object) throw objectError();
      return {
        ContentType: object.type,
        ContentLength: object.bytes.length,
        Body: Object.assign(Readable.from([object.bytes]), { transformToByteArray: async () => Uint8Array.from(object.bytes) }),
      };
    case 'PutObjectCommand': {
      const chunks = [];
      for await (const chunk of Buffer.isBuffer(Body) ? [Body] : Body) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      originals.set(identifier, { bytes, metadata: Metadata, type: ContentType });
      writes.push(identifier);
      return { ETag: 'synthetic-etag' };
    }
    case 'ListMultipartUploadsCommand': return { Uploads: [] };
    case 'ListObjectsV2Command': return {
      Contents: [...originals.keys()].filter(key => key.startsWith(Bucket + '/' + Prefix))
        .map(key => ({ Key: key.slice(Bucket.length + 1) })),
    };
    case 'DeleteObjectsCommand':
      for (const { Key: deleted } of Delete.Objects) originals.delete(Bucket + '/' + deleted);
      return {};
    default: throw new Error('Unexpected synthetic R2 command ' + command.constructor.name);
  }
};

async function workerFile(source, expected, object, preview) {
  const id = await file(source, 'Worker test', expected.length);
  const key = 'intake/' + source + '/uploads/' + id;
  const thumbnail = preview ? key + '.jpg' : null;
  const hash = createHash('sha256').update(expected).digest('hex');
  await rows('UPDATE archivist_intake_files SET object_key=$1,preview_key=$2,hash=$3 WHERE id=$4', [key, thumbnail, hash, id]);
  if (object) originals.set(intake(key), { bytes: object, type: 'image/png' });
  if (thumbnail) originals.set(intake(thumbnail), { bytes: preview, type: 'image/jpeg' });
  return { id, key, hash };
}

try {
  await build({
    stdin: {
      contents: "export * from './server/intakeSave.ts'; export * from './server/intakeSaveWorker.ts';"
        + " export * from './server/db.ts'; export * from './server/storageReservation.ts';",
      resolveDir: root,
    },
    format: 'esm', platform: 'node', bundle: true, packages: 'external', outfile: output,
  });
  const { changeIntakeSave, intakeSaveStatus, reserveStorage, StorageLimitError, withTransaction, tickIntakeSave } = await import(pathToFileURL(output));
  const worker = await account();
  const workerProject = await project(worker);
  const example = Buffer.from('Synthetic object bytes');
  const thumbnail = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const resumedFile = await workerFile(workerProject, example, null, thumbnail);
  const copiedFile = await workerFile(workerProject, example, example, thumbnail);
  await changeIntakeSave(worker, workerProject, 'save', ['Worker test']);
  const workerSave = await intakeSaveStatus(workerProject);
  const resumedKey = vault('saved-collections/' + workerSave.collectionId + '/' + resumedFile.id + '/original');
  const copiedKey = vault('saved-collections/' + workerSave.collectionId + '/' + copiedFile.id + '/original');
  originals.set(resumedKey, { bytes: example, metadata: { sha256: resumedFile.hash }, type: 'image/png' });
  await tickIntakeSave();
  assert.equal((await intakeSaveStatus(workerProject)).state, 'complete');
  assert.equal((await intakeSaveStatus(workerProject)).copied, 2);
  assert.ok(!writes.includes(resumedKey), 'Reusing the verified copy must not write the object again.');
  assert.equal(writes.filter(key => key === copiedKey).length, 1);
  assert.deepEqual(originals.get(copiedKey).bytes, example);
  assert.deepEqual(originals.get(copiedKey + '.preview.jpg').bytes, thumbnail);
  assert.deepEqual(originals.get(resumedKey + '.preview.jpg').bytes, thumbnail);
  const unrelated = vault('unrelated/synthetic-original');
  originals.set(unrelated, { bytes: example });
  await rows("UPDATE archivist_saved_collections SET state='deleting' WHERE id=$1", [workerSave.collectionId]);
  await tickIntakeSave();
  await tickIntakeSave();
  assert.equal(await intakeSaveStatus(workerProject), null);
  assert.equal(originals.has(copiedKey), false);
  assert.equal(originals.has(copiedKey + '.preview.jpg'), false);
  assert.equal(originals.has(resumedKey), false);
  assert.equal(originals.has(unrelated), true);
  assert.equal((await rows('SELECT id FROM media_objects WHERE user_id=$1', [worker])).length, 0);

  const corruptOwner = await account();
  const corruptProject = await project(corruptOwner);
  await workerFile(corruptProject, example, Buffer.alloc(example.length, 0x63));
  await changeIntakeSave(corruptOwner, corruptProject, 'save', ['Worker test']);
  const corruptSave = await intakeSaveStatus(corruptProject);
  await tickIntakeSave();
  assert.equal((await intakeSaveStatus(corruptProject)).state, 'failed');
  assert.equal((await intakeSaveStatus(corruptProject)).copied, 0);
  assert.ok(!writes.some(key => key.startsWith(vault('saved-collections/' + corruptSave.collectionId + '/'))));

  const owner = await account();
  const other = await account();
  const source = await project(owner);
  const approved = [await file(source, 'Keep', 49), await file(source, 'Keep', 11)];
  await file(source, 'Keep', 499, 'duplicate');
  await file(source, 'Omit', 20);
  await storedMedia(owner, 40);

  const tagged = code => error => error.status === code;
  await assert.rejects(changeIntakeSave(other, source, 'save', ['Keep']), tagged(404));
  await assert.rejects(changeIntakeSave(owner, source, 'save', ['Keep', 'Gone']), tagged(409));
  await assert.rejects(changeIntakeSave(owner, source, 'save', ['Keep', 'Omit']), tagged(413));
  assert.equal(await intakeSaveStatus(source), null);
  assert.deepEqual(await rows('SELECT size_bytes::int AS bytes FROM media_objects WHERE user_id=$1', [owner]), [{ bytes: 40 }]);

  await Promise.all([
    changeIntakeSave(owner, source, 'save', ['Keep']),
    changeIntakeSave(owner, source, 'save', ['Keep', 'Keep']),
  ]);
  const saved = await intakeSaveStatus(source);
  assert.equal(saved.items, 2);
  assert.equal(saved.bytes, 60);
  assert.equal(saved.state, 'queued');
  assert.deepEqual(saved.selectedAlbums, ['Keep']);
  const copies = await rows(`
    SELECT i.source_item_id AS id,m.status,m.size_bytes::int AS bytes,m.object_key AS key
    FROM archivist_saved_collection_items i JOIN media_objects m ON m.id=i.media_id WHERE i.collection_id=$1
  `, [saved.collectionId]);
  assert.deepEqual(copies.map(copy => copy.id).sort(), approved.sort());
  assert.equal(copies.reduce((sum, copy) => sum + copy.bytes, 0), 60);
  assert.ok(copies.every(copy => copy.status === 'pending' && copy.key.startsWith('saved-collections/' + saved.collectionId + '/')));
  await assert.rejects(changeIntakeSave(owner, source, 'save', ['Omit']), tagged(409));

  await rows("UPDATE archivist_saved_collections SET state='failed',error='Synthetic transient problem' WHERE id=$1", [saved.collectionId]);
  await rows('UPDATE archivist_saved_collection_items SET attempts=3,copied=(source_item_id=$2) WHERE collection_id=$1',
    [saved.collectionId, approved[0]]);
  await changeIntakeSave(owner, source, 'retry-save');
  assert.equal((await intakeSaveStatus(source)).collectionId, saved.collectionId);
  assert.equal((await intakeSaveStatus(source)).state, 'queued');
  const retries = await rows('SELECT copied,attempts FROM archivist_saved_collection_items WHERE collection_id=$1 ORDER BY copied', [saved.collectionId]);
  assert.deepEqual(retries, [{ copied: false, attempts: 0 }, { copied: true, attempts: 3 }]);
  await changeIntakeSave(owner, source, 'cancel-save');
  assert.equal((await intakeSaveStatus(source)).state, 'deleting');

  const racer = await account();
  const raceProject = await project(racer);
  await file(raceProject, 'Concurrent save', 60);
  const admission = await Promise.allSettled([
    changeIntakeSave(racer, raceProject, 'save', ['Concurrent save']),
    withTransaction(async query => {
      await reserveStorage(query, racer, 55);
      await storedMedia(racer, 55, query);
    }),
  ]);
  assert.equal(admission.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = admission.find(result => result.status === 'rejected').reason;
  assert.ok(rejected.status === 413 || rejected instanceof StorageLimitError);
  const [usage] = await rows('SELECT SUM(size_bytes)::int AS bytes FROM media_objects WHERE user_id=$1 AND deleted_at IS NULL', [racer]);
  assert.ok([55, 60].includes(usage.bytes));
  const [archives] = await rows('SELECT COUNT(*)::int AS count FROM arweave_storage_jobs WHERE user_id=ANY($1)', [createdOwners]);
  assert.equal(archives.count, 0);
  console.log('Local PostgreSQL verified the quota boundary, concurrent quota locking, ownership, idempotent save, selected files only, retry and cancel. Mocked R2 verified original reuse, a new copy and previews, corruption rejection, and deletion and quota release.');
} finally {
  S3Client.prototype.send = send;
  try {
    if (createdOwners.length) await rows('DELETE FROM users WHERE id=ANY($1)', [createdOwners]);
  } finally {
    await pool.end();
    await unlink(output).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(temp);
  }
}
