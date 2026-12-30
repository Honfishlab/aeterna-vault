import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { S3Client } from '@aws-sdk/client-s3';
import { build } from 'esbuild';
import pg from 'pg';

const clean = new URL(process.env.LOCAL_COLLECTION_APPROVAL_DB || 'postgres://intake:consent-local-only@127.0.0.1:55429/collection_consent');
assert.ok(['localhost','127.0.0.1'].includes(clean.hostname) && clean.pathname === '/collection_consent');
const pool = new pg.Pool({connectionString:clean.href});
const temp = await mkdtemp(join(fileURLToPath(new URL('../..',import.meta.url)),'.collection-approval-check-'));
const modulePath = join(temp,'fixture.mjs');
const fixtureObjects = new Map();
const originalSend = S3Client.prototype.send;
const owners = [];
const sql = async (statement,args = []) => (await pool.query(statement,args)).rows;
const mime = 'application/octet-stream';
const sha = data => createHash('sha256').update(data).digest('hex');

Object.assign(process.env,{
  DATABASE_URL:clean.href,
  ARWEAVE_COLLECTION_APPROVAL_ENABLED:'true',
  ARWEAVE_COLLECTION_APPROVAL_TEST_EMAIL:'',
  ARWEAVE_COLLECTION_APPROVAL_ALLOW_ALL_OWNERS:'false',
  ARWEAVE_MULTIPART_ENABLED:'false',
  ARWEAVE_MULTIPART_SUBMIT_ENABLED:'false',
  ARWEAVE_MULTIPART_WORKER_PARENT_ID:'',
  ARWEAVE_MULTIPART_TEST_LOST_ACK:'',
  ARWEAVE_WORKER_JOB_ID:'',
  ARWEAVE_ARCHIVE_SIGNER_JWK:'fixture-only-never-used',
  ARWEAVE_MAX_FEE_WINSTON:'500',
  R2_BUCKET_NAME:'synthetic-vault',
  R2_ACCOUNT_ID:'local-fixture',
  R2_ACCESS_KEY_ID:'fixture',
  R2_SECRET_ACCESS_KEY:'fixture',
  AETERNA_ARCHIVE_RECOVERY_KEYS:JSON.stringify({active:'fixture',keys:{fixture:randomBytes(32).toString('base64url')}}),
});

S3Client.prototype.send = async function(command) {
  const {Key,Body,ContentType} = command.input;
  switch (command.constructor.name) {
    case 'GetObjectCommand': {
      const object = fixtureObjects.get(Key);
      if (!object) throw Object.assign(new Error('missing'),{name:'NoSuchKey'});
      const stream = Readable.from([object.bytes],{objectMode:false});
      return {Body:stream,ContentLength:object.bytes.length,ContentType:object.mime};
    }
    case 'PutObjectCommand': {
      const chunks = [];
      if (Body instanceof Uint8Array) chunks.push(Buffer.from(Body));
      else for await (const chunk of Body) chunks.push(Buffer.from(chunk));
      fixtureObjects.set(Key,{bytes:Buffer.concat(chunks),mime:ContentType});
      return {$metadata:{httpStatusCode:200},ETag:'fixture'};
    }
    case 'HeadObjectCommand': {
      const object = fixtureObjects.get(Key);
      if (!object) throw Object.assign(new Error('missing'),{name:'NoSuchKey'});
      return {ContentLength:object.bytes.length,ContentType:object.mime};
    }
    case 'DeleteObjectCommand':
      fixtureObjects.delete(Key);
      return {$metadata:{httpStatusCode:204}};
    default:
      assert.fail('No external requests allowed. Unexpected fixture command ' + command.constructor.name);
  }
};

async function createOwner() {
  const id = randomUUID();
  const email = id + '@example.test';
  owners.push(id);
  await sql("INSERT INTO users(id,email,name,password_hash,role) VALUES($1,$2,'Synthetic','unused','Vault Owner')",[id,email]);
  return {id,email};
}

async function storeFile(owner,bytes,{contentType=mime,size=bytes.length}={}) {
  const collection = randomUUID(),id = randomUUID(),mediaId = randomUUID();
  const path = 'Fixture album/file-' + id + (contentType === 'video/mp4' ? '.mp4' : '.png');
  const key = 'synthetic/' + mediaId;
  const sourceHash = sha(bytes);
  fixtureObjects.set(key,{bytes,mime:contentType});
  await sql("INSERT INTO archivist_saved_collections(id,user_id,title,selected_albums,state,item_count,album_count,bytes,copied_count,saved_at)"
    +" VALUES($1,$2,'Fixture',ARRAY['Fixture album'],'complete',1,1,$3,1,now())",[collection,owner.id,size]);
  await sql("INSERT INTO media_objects(id,user_id,object_key,original_name,content_type,size_bytes,status)"
    +" VALUES($1,$2,$3,$4,$5,$6,'ready')",[mediaId,owner.id,key,path.split('/')[1],contentType,size]);
  await sql("INSERT INTO archivist_saved_collection_items(id,collection_id,media_id,source_item_id,album,title,path,mime_type,size,source_hash,copied)"
    +" VALUES($1,$2,$3,$1,'Fixture album','Fixture original',$4,$5,$6,$7,true)",[id,collection,mediaId,path,contentType,size,sourceHash]);
  return {collection,key,plan:{id,mediaId,sourceHash,size,fee:'100'}};
}

try {
  await build({stdin:{contents:
    'export * from "./server/collectionArchiveApproval.ts"; export * from "./server/collectionArchivePreparation.ts";'
    +' export * from "./server/multipartPlan.ts";'
    +' export {openProtectedArchiveKey} from "./server/managedArchiveRecovery.ts";',
  resolveDir:fileURLToPath(new URL('../..',import.meta.url)),loader:'ts'},bundle:true,packages:'external',platform:'node',format:'esm',outfile:modulePath});
  const app = await import(pathToFileURL(modulePath));
  const owner = await createOwner();
  const outsider = await createOwner();
  delete process.env.ARWEAVE_COLLECTION_APPROVAL_OWNER_EMAILS;
  assert.equal(app.canApproveCollectionArchive(owner.email,'Vault Owner'),false);
  process.env.ARWEAVE_COLLECTION_APPROVAL_OWNER_EMAILS = owner.email;
  assert.equal(app.canApproveCollectionArchive(owner.email.toUpperCase(),'Vault Owner'),true);
  assert.equal(app.canApproveCollectionArchive(owner.email,'Trustee'),false);
  assert.equal(app.canApproveCollectionArchive(outsider.email,'Vault Owner'),false);
  process.env.ARWEAVE_COLLECTION_APPROVAL_ALLOW_ALL_OWNERS = 'true';
  assert.equal(app.canApproveCollectionArchive(outsider.email,'Vault Owner'),true);
  assert.equal(app.canApproveCollectionArchive(outsider.email,'Heir / Beneficiary'),false);
  process.env.ARWEAVE_COLLECTION_APPROVAL_ALLOW_ALL_OWNERS = 'false';
  const original = randomBytes(1400);
  const fixture = await storeFile(owner,original);
  async function quote(file, expiresAt = new Date(Date.now()+300_000)) {
    return app.saveCollectionArchiveQuote(owner.id,file.collection,file.plan.fee,expiresAt.toISOString(),[file.plan]);
  }

  const expired = await quote(fixture,new Date(Date.now()-3000));
  await assert.rejects(() => app.approveCollectionArchive(owner,fixture.collection,expired,'100'),/expired/);
  const current = await quote(fixture);
  await assert.rejects(() => app.approveCollectionArchive(outsider,fixture.collection,current,'100'));
  await assert.rejects(() => app.approveCollectionArchive(owner,fixture.collection,current,'101'),/quote changed/);
  assert.equal((await sql('SELECT count(*)::int AS count FROM arweave_storage_jobs WHERE user_id=$1',[owner.id]))[0].count,0);
  assert.equal(await app.collectionArchiveApprovalStatus(owner.id,fixture.collection),null);

  const outcomes = await Promise.all([1,2].map(() => app.approveCollectionArchive(owner,fixture.collection,current,'100')));
  for (const outcome of outcomes) {
    assert.equal(outcome.id,current);
    assert.equal(outcome.preparing,1);
    assert.equal(outcome.totalWinston,'100');
  }
  const sameBytesDifferentCollection = await storeFile(owner,original);
  const competing = await quote(sameBytesDifferentCollection);
  await assert.rejects(() => app.approveCollectionArchive(owner,sameBytesDifferentCollection.collection,competing,'100'),/eligible files changed/);
  assert.equal((await sql('SELECT count(*)::int AS count FROM arweave_storage_jobs WHERE user_id=$1',[owner.id]))[0].count,0);
  assert.equal(await app.tickCollectionArchivePreparation(),true);

  const [job] = await sql("SELECT * FROM arweave_storage_jobs WHERE user_id=$1",[owner.id]);
  assert.equal(job.status,'queued');
  assert.equal(job.collection_batch_id,current);
  assert.equal(job.approved_fee_winston,'100');
  assert.equal(job.source_sha256,sha(original));
  const ciphertext = fixtureObjects.get(job.r2_object_key).bytes;
  assert.equal(ciphertext.length,original.length+16);
  assert.equal(sha(ciphertext),job.payload_sha256);
  const key = app.openProtectedArchiveKey(job.managed_recovery_key,{userId:owner.id,jobId:job.id,payloadHash:job.payload_sha256});
  const imported = await crypto.subtle.importKey('raw',Buffer.from(key,'base64url'),'AES-GCM',false,['decrypt']);
  const recovered = await crypto.subtle.decrypt({
    name:'AES-GCM',iv:Buffer.from(job.encryption_metadata.iv,'base64'),
  },imported,ciphertext);
  assert.deepEqual(Buffer.from(recovered),original);
  assert.equal(await app.tickCollectionArchivePreparation(),false);
  const ready = await app.collectionArchiveApprovalStatus(owner.id,fixture.collection);
  assert.equal(ready.queued,1);
  assert.equal(ready.total,1);
  assert.deepEqual(ready.transactionIds,[]);

  await sql("UPDATE arweave_storage_jobs SET status='confirmed',transaction_id=$2 WHERE id=$1",[job.id,'x'.repeat(43)]);
  const fresh = await quote(sameBytesDifferentCollection);
  await assert.rejects(() => app.approveCollectionArchive(owner,sameBytesDifferentCollection.collection,fresh,'100'),/eligible files changed/);
  const tampered = await storeFile(owner,randomBytes(1400));
  const q = await quote(tampered);
  await app.approveCollectionArchive(owner,tampered.collection,q,'100');
  fixtureObjects.set(tampered.key,{bytes:randomBytes(1400),mime});
  assert.equal(await app.tickCollectionArchivePreparation(),true);
  assert.equal((await app.collectionArchiveApprovalStatus(owner.id,tampered.collection)).held,1);
  assert.equal((await sql('SELECT count(*)::int AS count FROM arweave_storage_jobs WHERE user_id=$1',[owner.id]))[0].count,1);

  const ownerAccount = {...owner,role:'Vault Owner'};
  const otherAccount = {...outsider,role:'Vault Owner'};
  Object.assign(process.env,{
    APP_BASE_URL:'https://aeterna-vault-zawj.onrender.com',
    ARWEAVE_COLLECTION_APPROVAL_ALLOW_ALL_OWNERS:'true',
    ARWEAVE_MULTIPART_ENABLED:'true',
    ARWEAVE_MULTIPART_SUBMIT_ENABLED:'true',
    ARWEAVE_MULTIPART_MAX_FEE_WINSTON:'1000',
    ARWEAVE_MULTIPART_APPROVER_USER_ID:'',
  });
  assert.equal(app.canApproveMultipartCollectionArchive(ownerAccount),false);
  process.env.ARWEAVE_MULTIPART_APPROVER_USER_ID = owner.id;
  assert.deepEqual(app.multipartWorkerScope(),{kind:'production',ownerId:owner.id});
  assert.equal(app.canApproveMultipartCollectionArchive(ownerAccount),true);
  assert.equal(app.canApproveCollectionArchive(outsider.email,'Vault Owner'),true);
  assert.equal(app.canApproveMultipartCollectionArchive(otherAccount),false);
  assert.equal(app.canApproveMultipartCollectionArchive({...ownerAccount,role:'Trustee'}),false);
  for (const [setting,disabled] of [
    ['APP_BASE_URL','https://local.example.test'],['ARWEAVE_WORKER_JOB_ID',randomUUID()],
    ['ARWEAVE_MULTIPART_WORKER_PARENT_ID',randomUUID()],['ARWEAVE_MULTIPART_TEST_LOST_ACK','true'],
    ['ARWEAVE_MULTIPART_SUBMIT_ENABLED','false'],['ARWEAVE_COLLECTION_APPROVAL_TEST_EMAIL',owner.email],
  ]) {
    const originalValue = process.env[setting];
    process.env[setting] = disabled;
    assert.equal(app.multipartWorkerScope(),null);
    assert.equal(app.canApproveMultipartCollectionArchive(ownerAccount),false);
    process.env[setting] = originalValue;
  }
  process.env.APP_BASE_URL = 'https://aeterna-archivist-staging.onrender.com';
  process.env.ARWEAVE_COLLECTION_APPROVAL_TEST_EMAIL = owner.email;
  process.env.ARWEAVE_MULTIPART_SUBMIT_ENABLED = 'false';
  assert.equal(app.multipartWorkerScope(),null);
  assert.equal(app.canApproveMultipartCollectionArchive(ownerAccount),true);
  assert.equal(app.canApproveMultipartCollectionArchive(otherAccount),false);
  process.env.APP_BASE_URL = 'https://aeterna-vault-zawj.onrender.com';
  process.env.ARWEAVE_COLLECTION_APPROVAL_TEST_EMAIL = '';
  process.env.ARWEAVE_MULTIPART_SUBMIT_ENABLED = 'true';

  const videoMetadata = {contentType:'video/mp4',size:101*1024*1024+37};
  const videoContent = randomBytes(256);
  const video = await storeFile(owner,videoContent,videoMetadata);
  const outsiderVideo = await storeFile(outsider,randomBytes(256),videoMetadata);
  for (const file of [video,outsiderVideo]) {
    const components = app.multipartLayout(file.plan.size).map(part => ({...part,fee:'100'}));
    file.plan = {...file.plan,archiveKind:'multipart',fee:String(components.length*100),components};
  }
  const outsiderQuote = await app.saveCollectionArchiveQuote(outsider.id,outsiderVideo.collection,outsiderVideo.plan.fee,
    new Date(Date.now()+300_000).toISOString(),[outsiderVideo.plan]);
  await assert.rejects(() => app.approveCollectionArchive(outsider,outsiderVideo.collection,outsiderQuote,outsiderVideo.plan.fee),{status:403});
  const videoQuote = await quote(video);
  await assert.rejects(() => app.approveCollectionArchive(owner,video.collection,videoQuote,'501'),/quote changed/);
  const [unreserved] = await sql('SELECT count(*)::int AS count FROM archivist_multipart_parts p'
    + ' JOIN archivist_collection_archive_items i ON i.job_id=p.parent_job_id WHERE i.user_id=ANY($1::text[])',[[owner.id,outsider.id]]);
  assert.equal(unreserved.count,0);
  const multipart = await app.approveCollectionArchive(owner,video.collection,videoQuote,'500');
  assert.equal(multipart.totalWinston,'500');
  assert.equal(multipart.multipart.parts,4);
  assert.equal(multipart.multipart.manifests,1);
  assert.equal((await app.approveCollectionArchive(owner,video.collection,videoQuote,'500')).id,videoQuote);
  const [reserved] = await sql('SELECT count(*)::int AS count FROM archivist_multipart_parts WHERE parent_job_id=$1',[multipart.multipart.parentJobId]);
  assert.equal(reserved.count,5);
  const sameVideo = await storeFile(owner,videoContent,videoMetadata);
  sameVideo.plan = {...sameVideo.plan,archiveKind:'multipart',fee:video.plan.fee,components:video.plan.components};
  const sameVideoQuote = await quote(sameVideo);
  await assert.rejects(() => app.approveCollectionArchive(owner,sameVideo.collection,sameVideoQuote,'500'),/eligible files changed/);
  console.log('Verified the sole production multipart approver, exact fee, existing direct access, staged quote compatibility, replay, and duplicate blocking. No network requests.');
  console.log('Verified expired/changed quotes, owner scope, replay, pending and confirmed duplicates, exact budget, managed encrypted round-trip and tampered bytes on disposable local PostgreSQL. No network requests.');
} finally {
  S3Client.prototype.send = originalSend;
  for (const owner of owners) {
    await sql('DELETE FROM arweave_storage_jobs WHERE user_id=$1',[owner]);
    await sql('DELETE FROM archivist_collection_archive_approvals WHERE user_id=$1',[owner]);
    await sql('DELETE FROM users WHERE id=$1',[owner]);
  }
  await pool.end();
  await rm(temp,{recursive:true,force:true});
}
