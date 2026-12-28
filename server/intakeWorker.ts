import { timingSafeEqual } from 'node:crypto';
import { AbortMultipartUploadCommand, DeleteObjectsCommand, ListMultipartUploadsCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { execute, query, withTransaction } from './db';
import { intakeEnabled, intakeR2 } from './intakeR2';
import { tickCollectionArchivePreparation } from './collectionArchivePreparation';
import { tickIntakeSave } from './intakeSaveWorker';
import { tickIntakeProcessing } from './intakeProcessing';
import { securityJson } from './vaultSecurityHttp';

let busy = false;

async function cleanIntake() {
  await execute("UPDATE archivist_intake_projects p SET state='deleting',updated_at=now()"
    + " WHERE p.state NOT IN ('deleting','deleted') AND p.expires_at <= now()"
    + " AND NOT EXISTS(SELECT 1 FROM archivist_saved_collections c"
    + " WHERE c.source_project_id=p.id AND c.state NOT IN ('complete','deleted'))");
  const [project] = await query<{id:string}>(
    "SELECT id FROM archivist_intake_projects WHERE state='deleting'"
    + ' AND (sort_lease_until IS NULL OR sort_lease_until <= now()) ORDER BY updated_at LIMIT 1',
  );
  if (!project) return false;
  const {client,bucket} = intakeR2();
  const prefix = 'intake/' + project.id + '/';
  const unfinished = await client.send(new ListMultipartUploadsCommand({Bucket:bucket,Prefix:prefix,MaxUploads:50}));
  if (unfinished.Uploads?.length) {
    for (const upload of unfinished.Uploads) {
      await client.send(new AbortMultipartUploadCommand({Bucket:bucket,Key:upload.Key,UploadId:upload.UploadId}))
        .catch(error => { if (error.name !== 'NoSuchUpload') throw error; });
    }
    return true;
  }
  const contents = await client.send(new ListObjectsV2Command({Bucket:bucket,Prefix:prefix,MaxKeys:500}));
  if (contents.Contents?.length) {
    const removed = await client.send(new DeleteObjectsCommand({
      Bucket:bucket,Delete:{Objects:contents.Contents.map(item => ({Key:item.Key})),Quiet:true},
    }));
    if (removed.Errors?.length) throw new Error('INTAKE_DELETE_INCOMPLETE');
    return true;
  }
  await withTransaction(async q => {
    await q('DELETE FROM archivist_intake_sidecars WHERE project_id=$1',[project.id]);
    await q('DELETE FROM archivist_intake_files WHERE project_id=$1',[project.id]);
    await q("UPDATE archivist_intake_projects SET state='deleted',title='',use_ai=false,updated_at=now()"
      + " WHERE id=$1 AND state='deleting'",[project.id]);
  });
  return true;
}

async function work() {
  try {
    await tickCollectionArchivePreparation();
    if (intakeEnabled()) await cleanIntake();
    await tickIntakeSave();
    if (intakeEnabled()) await tickIntakeProcessing();
  } catch (error) {
    console.error('Intake worker tick failed',error instanceof Error ? error.name : 'UnknownError');
  } finally {
    busy = false;
  }
}

export async function POST(request: Request) {
  const secret = process.env.INTAKE_WORKER_SECRET?.trim();
  const auth = Buffer.from(request.headers.get('authorization') || '');
  const expected = Buffer.from('Bearer ' + (secret || ''));
  if (!secret || auth.length !== expected.length || !timingSafeEqual(auth,expected)) {
    return securityJson({error:'Unauthorized.'},401);
  }
  if (busy) return securityJson({enabled:true,busy:true});
  busy = true;
  void work();
  return securityJson({enabled:true,started:true},202);
}
