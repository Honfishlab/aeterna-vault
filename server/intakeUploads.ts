import { createHash, randomUUID } from 'node:crypto';
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, HeadObjectCommand,
  ListPartsCommand, UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { type query, withTransaction } from './db';
import { intakeR2 } from './intakeR2';

export const INTAKE_LIMITS = { bytes: 100_000_000_000, files: 25_000 };
const PART_BYTES = 32 * 1024 * 1024;
const MAX_PATH_CHARS = 640;

export class IntakeError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

type SelectedFile = { path: string; size: number; modified: number; source: string };
type IntakeUpload = {
  id: string; path: string; size: string; modified: string; state: string; object_key: string; upload_id: string | null;
};

function checkSelected(input: unknown): SelectedFile {
  if (!input || typeof input !== 'object') throw new IntakeError('Provide a valid file selection.');
  const { path, size, modified, fingerprint } = input as Record<string, unknown>;
  if (typeof path !== 'string' || !path.length || path.length > MAX_PATH_CHARS
    || /[\x00-\x1f\x7f\\:]/u.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new IntakeError('Choose files with ordinary filenames and folder paths.');
  }
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > INTAKE_LIMITS.bytes
    || typeof modified !== 'number' || !Number.isSafeInteger(modified) || modified < 0 || modified > 8.64e15) {
    throw new IntakeError('The selected file size or date is outside the supported range.');
  }
  if (fingerprint !== undefined && (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint))) {
    throw new IntakeError('The file fingerprint is invalid.');
  }
  return {path,size,modified,source:createHash('sha256').update(JSON.stringify([path,size,modified,fingerprint])).digest('hex')};
}

async function requireUploadProject(q: typeof query, owner: string, project: string, exclusive: boolean) {
  const [row] = await q<{state: string; expired: boolean}>(
    'SELECT state, expires_at <= now() AS expired FROM archivist_intake_projects WHERE id=$1 AND user_id=$2 '
      + (exclusive ? 'FOR UPDATE' : 'FOR SHARE'), [project,owner],
  );
  if (!row) throw new IntakeError('Import project not found.',404);
  if (row.expired || row.state !== 'upload') throw new IntakeError('This project is closed to new uploads.',409);
}

function present(file: IntakeUpload) {
  return {id:file.id,path:file.path,size:Number(file.size),modified:Number(file.modified),state:file.state};
}

export async function registerIntakeFiles(owner: string, project: string, selection: unknown) {
  if (!Array.isArray(selection) || selection.length < 1 || selection.length > 200) {
    throw new IntakeError('Register between 1 and 200 files at a time.');
  }
  const files = selection.map(checkSelected);
  return withTransaction(async q => {
    await requireUploadProject(q,owner,project,true);
    const unique = new Map(files.map(file => [file.source,file]));
    const rows = await q<IntakeUpload & {source_key: string}>(
      'SELECT * FROM archivist_intake_files WHERE project_id=$1 AND source_key=ANY($2::text[])',
      [project,[...unique.keys()]],
    );
    const existing = new Map(rows.map(row => [row.source_key,row]));
    const newFiles = [...unique.values()].filter(file => !existing.has(file.source));
    if (newFiles.length) {
      const [usage] = await q<{files: number; bytes: string}>(
        'SELECT count(*)::int AS files, coalesce(sum(size),0)::bigint AS bytes FROM archivist_intake_files WHERE project_id=$1 AND parent_id IS NULL',
        [project],
      );
      if (usage.files + newFiles.length > INTAKE_LIMITS.files
        || Number(usage.bytes) + newFiles.reduce((total,file) => total + file.size,0) > INTAKE_LIMITS.bytes) {
        throw new IntakeError('This selection exceeds the 100 GB or 25,000 file project limit.',413);
      }
      const records = newFiles.map(file => {
        const id = randomUUID();
        return {...file,id,key:'intake/' + project + '/uploads/' + id};
      });
      const inserted = await q<IntakeUpload & {source_key:string}>(
        "INSERT INTO archivist_intake_files(id,project_id,source_key,path,size,modified,object_key)"
        + " SELECT id,$1,source,path,size,modified,key FROM jsonb_to_recordset($2::jsonb)"
        + " AS x(id uuid,source text,path text,size bigint,modified bigint,key text) RETURNING *",
        [project, JSON.stringify(records)],
      );
      for (const row of inserted) existing.set(row.source_key,row);
    }
    return files.map(file => present(existing.get(file.source)!));
  });
}

type UploadPart = { number: number; size: number; tag: string };
async function listParts(file: IntakeUpload) {
  const {client,bucket} = intakeR2();
  const parts: UploadPart[] = [];
  let marker: string | undefined;
  do {
    const response = await client.send(new ListPartsCommand({
      Bucket:bucket,Key:file.object_key,UploadId:file.upload_id!,PartNumberMarker:marker,
    }));
    for (const part of response.Parts || []) {
      if (part.PartNumber && part.ETag && part.Size !== undefined) {
        parts.push({number:part.PartNumber,size:part.Size,tag:part.ETag});
      }
    }
    marker = response.IsTruncated ? response.NextPartNumberMarker : undefined;
    if (response.IsTruncated && !marker) throw new Error('INTAKE_MISSING_PART_MARKER');
  } while (marker);
  return parts.sort((a,b) => a.number-b.number);
}

function partLength(total: number, number: number) {
  if (!Number.isInteger(number) || number < 1 || number > Math.ceil(total/PART_BYTES)) return 0;
  return Math.min(PART_BYTES,total-(number-1)*PART_BYTES);
}

function missingUpload(error: unknown) {
  return error instanceof Error && (error.name === 'NoSuchUpload' || error.name === 'NotFound');
}

async function completedObject(file: IntakeUpload) {
  const {client,bucket} = intakeR2();
  const result = await client.send(new HeadObjectCommand({Bucket:bucket,Key:file.object_key})).catch(error => {
    if (missingUpload(error)) return null;
    throw error;
  });
  return result?.ContentLength === Number(file.size) && result?.Metadata?.['intake-file'] === file.id;
}

export async function operateIntakeUpload(owner: string, project: string, id: string, action: unknown, part: unknown) {
  if (action !== 'resume' && action !== 'sign' && action !== 'complete' && action !== 'discard') {
    throw new IntakeError('Unknown upload action.');
  }
  const {client,bucket} = intakeR2();
  return withTransaction(async q => {
    await requireUploadProject(q,owner,project,false);
    const [file] = await q<IntakeUpload>(
      'SELECT * FROM archivist_intake_files WHERE id=$1 AND project_id=$2 AND parent_id IS NULL FOR UPDATE',[id,project],
    );
    if (!file) throw new IntakeError('Upload not found.',404);
    if (action === 'discard') {
      if (file.state !== 'upload') throw new IntakeError('Only an unfinished upload can be removed.',409);
      if (file.upload_id) await client.send(new AbortMultipartUploadCommand({
        Bucket:bucket,Key:file.object_key,UploadId:file.upload_id,
      })).catch(error => { if (!missingUpload(error)) throw error; });
      if (await completedObject(file)) throw new IntakeError('This upload finished. Resume it to restore its status.',409);
      await q('DELETE FROM archivist_intake_files WHERE id=$1',[id]);
      return {state:'removed'};
    }
    if (file.state !== 'upload') return {state:file.state,partSize:PART_BYTES,parts:[]};
    if (action === 'sign') {
      const bytes = partLength(Number(file.size),typeof part === 'number' ? part : 0);
      if (!file.upload_id || !bytes) throw new IntakeError('Resume this file before requesting a valid part.',409);
      const url = await getSignedUrl(client,new UploadPartCommand({
        Bucket:bucket,Key:file.object_key,UploadId:file.upload_id,PartNumber:part as number,ContentLength:bytes,
      }),{expiresIn:900,signableHeaders:new Set(['content-length'])});
      return {url,bytes};
    }
    const markReady = async () => {
      await q("UPDATE archivist_intake_files SET state='ready',upload_id=NULL WHERE id=$1",[id]);
      return {state:'ready',partSize:PART_BYTES,parts:[]};
    };
    let uploaded: UploadPart[] = [];
    if (file.upload_id) {
      try {
        uploaded = await listParts(file);
      } catch (error) {
        if (!missingUpload(error)) throw error;
        if (await completedObject(file)) return markReady();
        file.upload_id = null;
      }
    }
    if (action === 'resume') {
      if (!file.upload_id) {
        const result = await client.send(new CreateMultipartUploadCommand({
          Bucket:bucket,Key:file.object_key,ContentType:'application/octet-stream',Metadata:{'intake-file':file.id},
        }));
        if (!result.UploadId) throw new Error('INTAKE_MISSING_UPLOAD_ID');
        await q('UPDATE archivist_intake_files SET upload_id=$2 WHERE id=$1',[id,result.UploadId]);
      }
      return {state:'upload',partSize:PART_BYTES,parts:uploaded
        .filter(item => item.size === partLength(Number(file.size),item.number))
        .map(({number,size}) => ({number,size}))};
    }
    if (!file.upload_id || uploaded.length !== Math.ceil(Number(file.size)/PART_BYTES)
      || uploaded.some((item,index) => item.number !== index+1 || item.size !== partLength(Number(file.size),item.number))) {
      throw new IntakeError('Some parts are missing or incomplete. Resume the upload.',409);
    }
    await client.send(new CompleteMultipartUploadCommand({
      Bucket:bucket,Key:file.object_key,UploadId:file.upload_id,
      MultipartUpload:{Parts:uploaded.map(item => ({PartNumber:item.number,ETag:item.tag}))},
    }));
    if (!await completedObject(file)) throw new Error('INTAKE_OBJECT_MISMATCH');
    return markReady();
  });
}
