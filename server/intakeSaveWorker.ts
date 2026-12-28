import { createHash, randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  AbortMultipartUploadCommand, DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand,
  ListMultipartUploadsCommand, ListObjectsV2Command, PutObjectCommand, type S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { query, withTransaction } from './db';
import { intakeEnabled, intakeR2 } from './intakeR2';
import { r2Bucket, r2Configured, r2Modules } from './r2';

type Job = { id: string; user_id: string; source_project_id: string; lease_token: string; state: 'copying' | 'deleting' };
type Item = {
  id: string; media_id: string | null; size: string; source_hash: string; mime_type: string;
  source_key: string | null; source_preview: string | null; destination: string | null; attempts: number;
};

const FENCE = "id=$1 AND lease_token=$2 AND state=$3 AND lease_until>now()";
class LeaseLost extends Error {}
class SourceChanged extends Error {}

async function claim() {
  const [job] = await query<Job>(
    "WITH candidate AS (SELECT c.id FROM archivist_saved_collections c"
      + " JOIN users u ON u.id=c.user_id WHERE c.state IN ('queued','copying','deleting')"
      + " AND (c.state='deleting' OR ($2::boolean AND u.status='active')) AND (lease_until IS NULL OR lease_until <= now())"
      + " ORDER BY c.updated_at,c.id FOR UPDATE OF c SKIP LOCKED LIMIT 1)"
      + " UPDATE archivist_saved_collections c SET state=CASE WHEN c.state='queued' THEN 'copying' ELSE c.state END,"
      + " lease_token=$1,lease_until=now()+interval '2 minutes',updated_at=now()"
      + " FROM candidate WHERE c.id=candidate.id RETURNING c.id,c.user_id,c.source_project_id,c.lease_token,c.state",
    [randomUUID(),intakeEnabled()],
  );
  return job;
}

async function nextItem(job: Job) {
  const [item] = await query<Item>(
    "SELECT i.id,i.media_id,i.size,i.source_hash,i.mime_type,i.attempts,m.object_key AS destination,"
      + " f.object_key AS source_key,f.preview_key AS source_preview"
      + " FROM archivist_saved_collection_items i LEFT JOIN media_objects m"
      + " ON m.id=i.media_id AND m.user_id=$2 AND m.deleted_at IS NULL"
      + " LEFT JOIN archivist_intake_files f ON f.id=i.source_item_id AND f.project_id=$3"
      + " WHERE i.collection_id=$1 AND NOT i.copied ORDER BY i.id LIMIT 1",
    [job.id,job.user_id,job.source_project_id],
  );
  return item;
}

function missing(error: unknown) {
  return error instanceof Error && ['NoSuchKey','NotFound','NoSuchUpload'].includes(error.name);
}

async function checkOriginal(client: S3Client,bucket: string,key: string,size: number,hash: string,signal: AbortSignal) {
  const result = await client.send(new GetObjectCommand({Bucket:bucket,Key:key}),{abortSignal:signal})
    .catch(error => { if (missing(error)) return null; throw error; });
  if (!result) return false;
  if (!(result.Body instanceof Readable)) return false;
  if (result.ContentLength !== size) {
    result.Body.destroy();
    return false;
  }
  let seen = 0;
  const checksum = createHash('sha256');
  for await (const bytes of result.Body) {
    signal.throwIfAborted();
    seen += bytes.length;
    checksum.update(bytes);
  }
  return seen === size && checksum.digest('hex') === hash;
}

async function writeOriginal(item: Item, destination: string, client: S3Client, bucket: string, signal: AbortSignal) {
  if (!item.source_key) throw new SourceChanged();
  const source = intakeR2();
  const content = await source.client.send(new GetObjectCommand({Bucket:source.bucket,Key:item.source_key}),{abortSignal:signal});
  const size = Number(item.size);
  if (!(content.Body instanceof Readable) || content.ContentLength !== size) {
    if (content.Body instanceof Readable) content.Body.destroy();
    throw new SourceChanged();
  }
  let seen = 0;
  const hash = createHash('sha256');
  const checked = new Transform({
    transform(chunk: Buffer,_encoding,callback) {
      seen += chunk.length;
      if (seen > size) return callback(new SourceChanged());
      hash.update(chunk);
      callback(null,chunk);
    },
    flush(callback) {
      callback(seen === size && hash.digest('hex') === item.source_hash ? undefined : new SourceChanged());
    },
  });
  const controller = new AbortController();
  const cancel = () => controller.abort(signal.reason);
  signal.addEventListener('abort',cancel,{once:true});
  const transfer = new Upload({client,params:{
    Bucket:bucket,Key:destination,ContentLength:size,ContentType:item.mime_type,Body:checked,
    Metadata:{sha256:item.source_hash},
  },queueSize:1,partSize:32*1024*1024,abortController:controller});
  try {
    signal.throwIfAborted();
    const saving = transfer.done().catch(error => { checked.destroy(error); throw error; });
    const reading = pipeline(content.Body,checked,{signal}).catch(error => { controller.abort(error); throw error; });
    const [read,save] = await Promise.allSettled([reading,saving]);
    if (read.status === 'rejected') throw read.reason;
    if (save.status === 'rejected') throw save.reason;
  } finally {
    signal.removeEventListener('abort',cancel);
    content.Body.destroy();
  }
}

async function copyPreview(sourceKey: string,client: S3Client,bucket: string,destination: string,signal: AbortSignal) {
  const source = intakeR2();
  const result = await source.client.send(new GetObjectCommand({Bucket:source.bucket,Key:sourceKey}),{abortSignal:signal});
  if (!result.Body || result.ContentType !== 'image/jpeg' || !result.ContentLength || result.ContentLength > 192*1024) {
    if (result.Body instanceof Readable) result.Body.destroy();
    throw new SourceChanged();
  }
  const bytes = Buffer.from(await result.Body.transformToByteArray());
  if (bytes.length !== result.ContentLength || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new SourceChanged();
  await client.send(new PutObjectCommand({Bucket:bucket,Key:destination,Body:bytes,ContentType:'image/jpeg'}),{abortSignal:signal});
}

async function copyItem(job: Job,item: Item,signal: AbortSignal) {
  if (!item.media_id || !item.destination?.startsWith('saved-collections/' + job.id + '/')
    || !item.source_key?.startsWith('intake/' + job.source_project_id + '/')
    || (item.source_preview && !item.source_preview.startsWith('intake/' + job.source_project_id + '/'))) throw new SourceChanged();

  const {client} = await r2Modules() as {client:S3Client};
  const bucket = r2Bucket();
  // A completed R2 transfer can outlive a process restart. Verify it before deciding to send it again.
  const alreadyPresent = await client.send(new HeadObjectCommand({Bucket:bucket,Key:item.destination}),{abortSignal:signal})
    .catch(error => { if (missing(error)) return null; throw error; });
  let verified = alreadyPresent?.Metadata?.sha256 === item.source_hash
    && await checkOriginal(client,bucket,item.destination,Number(item.size),item.source_hash,signal);
  if (!verified) {
    await writeOriginal(item,item.destination,client,bucket,signal);
    verified = await checkOriginal(client,bucket,item.destination,Number(item.size),item.source_hash,signal);
  }
  if (!verified) throw new SourceChanged();
  const thumbnail = item.source_preview ? item.destination + '.preview.jpg' : null;
  if (thumbnail) await copyPreview(item.source_preview!,client,bucket,thumbnail,signal);

  await withTransaction(async q => {
    const [active] = await q('SELECT id FROM archivist_saved_collections WHERE ' + FENCE + ' FOR UPDATE',[job.id,job.lease_token,job.state]);
    if (!active) throw new LeaseLost();
    const [media] = await q(
      "UPDATE media_objects SET thumbnail_object_key=$1 WHERE id=$2 AND user_id=$3 AND status='pending' AND deleted_at IS NULL RETURNING id",
      [thumbnail,item.media_id,job.user_id],
    );
    if (!media) throw new SourceChanged();
    const [saved] = await q(
      'UPDATE archivist_saved_collection_items SET copied=true,attempts=0 WHERE id=$1 AND collection_id=$2 AND NOT copied RETURNING id',
      [item.id,job.id],
    );
    if (!saved) throw new LeaseLost();
    await q('UPDATE archivist_saved_collections SET copied_count=copied_count+1,updated_at=now() WHERE id=$1',[job.id]);
  });
}

async function publish(job: Job) {
  await withTransaction(async q => {
    const [active] = await q<{item_count:number}>(
      'SELECT item_count FROM archivist_saved_collections WHERE ' + FENCE + ' AND item_count=copied_count FOR UPDATE',
      [job.id,job.lease_token,job.state],
    );
    if (!active) throw new LeaseLost();
    const [updated] = await q<{count:number}>(
      "WITH ready AS (UPDATE media_objects m SET status='ready',completed_at=now()"
        + " FROM archivist_saved_collection_items i WHERE i.collection_id=$1 AND i.media_id=m.id AND i.copied"
        + " AND m.user_id=$2 AND m.status='pending' AND m.deleted_at IS NULL RETURNING m.id)"
        + " SELECT count(*)::int AS count FROM ready",[job.id,job.user_id],
    );
    if (updated.count !== active.item_count) throw new SourceChanged();
    await q("UPDATE archivist_saved_collections SET state='complete',saved_at=now(),updated_at=now(),error=NULL WHERE id=$1",[job.id]);
  });
}

async function removeCopies(job: Job,signal: AbortSignal) {
  const {client} = await r2Modules() as {client:S3Client};
  const bucket = r2Bucket();
  const prefix = 'saved-collections/' + job.id + '/';
  const incomplete = await client.send(new ListMultipartUploadsCommand({Bucket:bucket,Prefix:prefix,MaxUploads:30}),{abortSignal:signal});
  if (incomplete.Uploads?.length) {
    for (const upload of incomplete.Uploads) {
      if (!upload.Key?.startsWith(prefix) || !upload.UploadId) continue;
      await client.send(new AbortMultipartUploadCommand({Bucket:bucket,Key:upload.Key,UploadId:upload.UploadId}),{abortSignal:signal})
        .catch(error => { if (!missing(error)) throw error; });
    }
    return;
  }
  const objects = await client.send(new ListObjectsV2Command({Bucket:bucket,Prefix:prefix,MaxKeys:500}),{abortSignal:signal});
  const identified = (objects.Contents || []).filter(entry => entry.Key?.startsWith(prefix));
  if (identified.length) {
    const result = await client.send(new DeleteObjectsCommand({
      Bucket:bucket,Delete:{Objects:identified.map(entry => ({Key:entry.Key})),Quiet:true},
    }),{abortSignal:signal});
    if (result.Errors?.length) throw new Error('SAVED_OBJECT_DELETE_FAILED');
    return;
  }
  await withTransaction(async q => {
    const [active] = await q('SELECT id FROM archivist_saved_collections WHERE ' + FENCE + ' FOR UPDATE',[job.id,job.lease_token,job.state]);
    if (!active) throw new LeaseLost();
    await q('DELETE FROM media_objects m USING archivist_saved_collection_items i WHERE i.collection_id=$1 AND i.media_id=m.id AND m.user_id=$2',[job.id,job.user_id]);
    await q('DELETE FROM archivist_saved_collection_items WHERE collection_id=$1',[job.id]);
    await q("UPDATE archivist_saved_collections SET state='deleted',title='',selected_albums='{}',source_project_id=NULL,error=NULL,updated_at=now() WHERE id=$1",[job.id]);
  });
}

async function handleFailure(job: Job,item: Item | undefined,error: unknown) {
  await withTransaction(async q => {
    const [active] = await q('SELECT id FROM archivist_saved_collections WHERE ' + FENCE + ' FOR UPDATE',[job.id,job.lease_token,job.state]);
    if (!active) return;
    if (item) await q('UPDATE archivist_saved_collection_items SET attempts=attempts+1 WHERE id=$1 AND collection_id=$2',[item.id,job.id]);
    if (!item || item.attempts >= 2 || error instanceof SourceChanged) {
      const message = error instanceof SourceChanged
        ? 'An original or preview could not be verified. Retry the save or cancel it to review your selection.'
        : 'Private storage could not finish the save. You can retry from the verified copies.';
      await q("UPDATE archivist_saved_collections SET state='failed',error=$2,updated_at=now() WHERE id=$1",[job.id,message]);
    }
  });
}

export async function tickIntakeSave() {
  if (!r2Configured()) return false;
  await query("UPDATE archivist_saved_collections c SET state='deleting',updated_at=now()"
    + " WHERE c.state IN ('queued','copying','failed') AND ("
    + " EXISTS(SELECT 1 FROM users u WHERE u.id=c.user_id AND u.status <> 'active')"
    + " OR (c.state='failed' AND EXISTS(SELECT 1 FROM archivist_intake_projects p"
    + " WHERE p.id=c.source_project_id AND p.expires_at<=now())))");
  const job = await claim();
  if (!job) return false;

  const lease = new AbortController();
  const heartbeat = setInterval(() => {
    void query("UPDATE archivist_saved_collections SET lease_until=now()+interval '2 minutes' WHERE " + FENCE
      + ' RETURNING id',[job.id,job.lease_token,job.state]).then(rows => {
        if (!rows.length) lease.abort(new LeaseLost());
      }, () => lease.abort(new LeaseLost()));
  },10_000);
  heartbeat.unref();
  let item: Item | undefined;
  try {
    if (job.state === 'deleting') {
      await removeCopies(job,AbortSignal.any([lease.signal,AbortSignal.timeout(55_000)]));
    } else {
      const started = Date.now();
      for (let i=0; i<30 && Date.now()-started < 30_000; i++) {
        lease.signal.throwIfAborted();
        item = await nextItem(job);
        if (!item) {
          await publish(job);
          break;
        }
        const budget = Number(item.size) > 128*1024*1024 ? 20*60_000 : 70_000;
        await copyItem(job,item,AbortSignal.any([lease.signal,AbortSignal.timeout(budget)]));
      }
    }
  } catch (error) {
    if (!(error instanceof LeaseLost) && !lease.signal.aborted) {
      if (job.state === 'deleting') throw error;
      await handleFailure(job,item,error);
    }
  } finally {
    clearInterval(heartbeat);
    await query("UPDATE archivist_saved_collections SET lease_until=NULL,lease_token=NULL,updated_at=now() WHERE id=$1 AND lease_token=$2",
      [job.id,job.lease_token]);
  }
  return true;
}
