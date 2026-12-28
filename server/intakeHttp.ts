import { randomUUID } from 'node:crypto';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { authenticatedUser } from './auth';
import { query, withTransaction } from './db';
import { intakeEnabled, intakeR2 } from './intakeR2';
import { changeIntakeSave, intakeSaveStatus } from './intakeSave';
import { INTAKE_LIMITS, IntakeError, operateIntakeUpload, registerIntakeFiles } from './intakeUploads';
import { isVaultOrigin, securityJson } from './vaultSecurityHttp';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const BASE = '/api/archivist/intake';
const FILE_STATES = new Set(['upload','ready','done','duplicate','excluded','error']);
const MAX_REQUEST = 640 * 1024;
const PROJECT_FIELDS = 'id,title,state,use_ai AS "useAi",expires_at AS "expiresAt",extended,ai_status AS "aiStatus"';
type ProjectRow = {id:string;title:string;state:string;useAi:boolean;expiresAt:Date;extended:boolean;aiStatus:string};

async function readJson(request: Request): Promise<Record<string,unknown>> {
  if (!request.headers.get('content-type')?.startsWith('application/json') || !request.body) {
    throw new IntakeError('Send a JSON request.',415);
  }
  if (Number(request.headers.get('content-length')) > MAX_REQUEST) throw new IntakeError('Selection is too large.',413);
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let result = '';
  let length = 0;
  try {
    while (true) {
      const {value,done} = await reader.read();
      if (done) break;
      length += value.length;
      if (length > MAX_REQUEST) {
        void reader.cancel().catch(() => {});
        throw new IntakeError('Selection is too large.',413);
      }
      result += decoder.decode(value,{stream:true});
    }
    const parsed: unknown = JSON.parse(result + decoder.decode());
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new IntakeError('Request is invalid.');
    return parsed as Record<string,unknown>;
  } catch (error) {
    if (error instanceof IntakeError) throw error;
    throw new IntakeError('Request is invalid.');
  } finally {
    reader.releaseLock();
  }
}

async function present(project: ProjectRow) {
  const rows = await query<{state: string; count: number; files: number; bytes: string}>(
    'SELECT state,count(*)::int AS count,count(*) FILTER (WHERE parent_id IS NULL)::int AS files,'
      + 'coalesce(sum(size) FILTER (WHERE parent_id IS NULL),0)::bigint AS bytes FROM archivist_intake_files WHERE project_id=$1 GROUP BY state',
    [project.id],
  );
  const counts = Object.fromEntries(rows.map(row => [row.state,row.count]));
  return {...project,counts,save:await intakeSaveStatus(project.id),files:rows.reduce((sum,row) => sum+row.files,0),
    bytes:rows.reduce((sum,row) => sum+Number(row.bytes),0),
    processed:(counts.done || 0)+(counts.duplicate || 0)+(counts.excluded || 0)+(counts.error || 0)};
}

async function detail(request: Request, project: ProjectRow) {
  const params = new URL(request.url).searchParams;
  const offset = Math.min(100_000,Math.max(0,Math.trunc(Number(params.get('offset')) || 0)));
  const limit = Math.min(100,Math.max(1,Math.trunc(Number(params.get('limit')) || 48)));
  const album = params.get('album')?.slice(0,180) || '';
  const status = params.get('status') || '';
  if (status && !FILE_STATES.has(status)) throw new IntakeError('Unknown item status.');
  const filter = " WHERE project_id=$1 AND ($2='' OR album=$2) AND ($3='' OR state=$3)";
  const [items, totals, albums, summary] = await Promise.all([
    query('SELECT id,path,size::float8,modified::float8,state,album,date,title,caption,note,date_source AS "dateSource",'
      + '(preview_key IS NOT NULL) AS thumbnail, ai_caption AS "aiCaption"'
      + ' FROM archivist_intake_files' + filter
      + " ORDER BY CASE WHEN state='done' THEN 0 ELSE 1 END, COALESCE(album,''),path,id OFFSET $4 LIMIT $5",
    [project.id,album,status,offset,limit]),
    query<{total:number}>('SELECT count(*)::int AS total FROM archivist_intake_files' + filter,[project.id,album,status]),
    query('SELECT album AS name,count(*)::int AS count,sum(size)::float8 AS bytes FROM archivist_intake_files'
      + " WHERE project_id=$1 AND state='done' AND album IS NOT NULL GROUP BY album ORDER BY album LIMIT 1000",[project.id]),
    present(project),
  ]);
  return securityJson({project:summary,items,total:totals[0].total,albums});
}

async function update(owner: string, id: string, input: Record<string,unknown>) {
  const {action} = input;
  if (action === 'save' || action === 'retry-save' || action === 'cancel-save') {
    await changeIntakeSave(owner,id,action,input.albums);
    const [updated] = await query<ProjectRow>(
      'SELECT ' + PROJECT_FIELDS + ' FROM archivist_intake_projects WHERE id=$1 AND user_id=$2',[id,owner],
    );
    return securityJson({project:await present(updated)});
  }
  const updated = await withTransaction(async q => {
    const [project] = await q<ProjectRow & {expired:boolean; sortStartedAt:Date | null}>(
      'SELECT ' + PROJECT_FIELDS + ',expires_at <= now() AS expired,sort_started_at AS "sortStartedAt"'
        + " FROM archivist_intake_projects WHERE id=$1 AND user_id=$2 AND state <> 'deleted' FOR UPDATE",[id,owner],
    );
    if (!project) throw new IntakeError('Import project not found.',404);
    let change: string;
    if (action === 'delete') {
      const [saving] = await q(
        "SELECT 1 FROM archivist_saved_collections WHERE source_project_id=$1 AND state NOT IN ('complete','deleted') LIMIT 1",
        [id],
      );
      if (saving) throw new IntakeError('Finish or cancel the private save before deleting the import.',409);
      change = "state='deleting'";
    } else if (action === 'extend') {
      if (project.expired || project.state !== 'review' || project.extended) {
        throw new IntakeError('An active review can be extended once.',409);
      }
      change = "extended=true,expires_at=expires_at+interval '14 days'";
    } else if (action === 'sort') {
      if (project.state !== 'upload' || project.expired) throw new IntakeError('This project cannot be started again.',409);
      const [items] = await q<{waiting:number; ready:number}>(
        "SELECT count(*) FILTER (WHERE state='upload')::int AS waiting, count(*) FILTER (WHERE state='ready')::int AS ready"
          + ' FROM archivist_intake_files WHERE project_id=$1',[id],
      );
      if (items.waiting || !items.ready) throw new IntakeError('Finish the selected uploads before preparing albums.',409);
      change = "state='queued',sort_started_at=now(),expires_at=GREATEST(expires_at,now()+interval '14 days')";
    } else {
      throw new IntakeError('Unknown project action.');
    }
    const [row] = await q<ProjectRow>('UPDATE archivist_intake_projects SET ' + change
      + ',updated_at=now() WHERE id=$1 RETURNING ' + PROJECT_FIELDS,[id]);
    return row;
  });
  return securityJson({project:await present(updated)});
}

async function preview(project: ProjectRow,id: string) {
  if (project.state === 'deleting' || project.expiresAt <= new Date()) return securityJson({error:'Preview expired.'},404);
  const [file] = await query<{preview_key:string}>(
    'SELECT preview_key FROM archivist_intake_files WHERE id=$1 AND project_id=$2 AND preview_key IS NOT NULL',[id,project.id],
  );
  if (!file || !file.preview_key.startsWith('intake/' + project.id + '/')) return securityJson({error:'Preview not found.'},404);
  const {client,bucket} = intakeR2();
  const result = await client.send(new GetObjectCommand({Bucket:bucket,Key:file.preview_key,Range:'bytes=0-1048575'}));
  if (!result.Body || !['image/jpeg','image/png','image/webp'].includes(result.ContentType || '')
    || !result.ContentLength || (result.ContentRange && Number(result.ContentRange.split('/').at(-1)) !== result.ContentLength)) {
    void result.Body?.transformToWebStream().cancel();
    return securityJson({error:'Preview unavailable.'},404);
  }
  return new Response(result.Body.transformToWebStream(),{headers:{
    'Content-Type':result.ContentType!,
    'Cache-Control':'private, no-store',
    'X-Content-Type-Options':'nosniff',
    'Content-Security-Policy':"default-src 'none'",
  }});
}

async function handle(request: Request) {
  try {
    let path = new URL(request.url).pathname;
    if (!path.startsWith(BASE) || (path.length > BASE.length && path[BASE.length] !== '/')) throw new IntakeError('Not found.',404);
    path = path.slice(BASE.length).replace(/^\/|\/$/g,'');
    const parts = path ? path.split('/') : [];
    if (parts.length > 3 || (parts.length && !UUID.test(parts[0])) || (parts.length === 3 && !UUID.test(parts[2]))) {
      throw new IntakeError('Import project not found.',404);
    }
    const method = request.method;
    if (!intakeEnabled()) {
      return method === 'GET' && !parts.length
        ? securityJson({enabled:false,projects:[],limits:INTAKE_LIMITS})
        : securityJson({error:'Large imports are unavailable in this environment.'},503);
    }
    if (method !== 'GET' && !isVaultOrigin(request)) throw new IntakeError('Use the signed-in Aeterna page.',403);
    const user = await authenticatedUser(request);
    if (!user) throw new IntakeError('Sign in to open your private import.',401);
    const owner = user.id;
    const [id,section,fileId] = parts;
    if (!id) {
      if (method === 'GET') {
        const projects = await query<ProjectRow>('SELECT ' + PROJECT_FIELDS
          + " FROM archivist_intake_projects WHERE user_id=$1 AND state <> 'deleted' ORDER BY created_at DESC",[owner]);
        return securityJson({enabled:true,projects:await Promise.all(projects.map(present)),limits:INTAKE_LIMITS});
      }
      if (method === 'POST') {
        const body = await readJson(request);
        const title = typeof body.title === 'string' ? body.title.replace(/\s+/g,' ').trim() : '';
        if (!title || title.length > 100) throw new IntakeError('Enter a name up to 100 characters.');
        const [project] = await query<ProjectRow>(
          "INSERT INTO archivist_intake_projects(id,user_id,title,use_ai) VALUES($1,$2,$3,$4)"
          + " ON CONFLICT(user_id) WHERE state <> 'deleted' DO NOTHING RETURNING " + PROJECT_FIELDS,
          [randomUUID(),owner,title,body.useAi === true],
        );
        if (!project) throw new IntakeError('Finish or remove your active import before starting another.',409);
        return securityJson({project:await present(project)},201);
      }
    } else if (method === 'POST' && section === 'files') {
      const body = await readJson(request);
      if (!fileId) return securityJson({files:await registerIntakeFiles(owner,id,body.files)});
      return securityJson(await operateIntakeUpload(owner,id,fileId,body.action,body.number));
    } else if (method === 'PATCH' && !section) {
      return await update(owner,id,await readJson(request));
    } else if (method === 'GET' && (!section || (section === 'preview' && fileId))) {
      const [project] = await query<ProjectRow>('SELECT ' + PROJECT_FIELDS
        + " FROM archivist_intake_projects WHERE id=$1 AND user_id=$2 AND state <> 'deleted'",[id,owner]);
      if (!project) throw new IntakeError('Import project not found.',404);
      if (section) return await preview(project,fileId);
      if (project.state !== 'deleting' && project.expiresAt <= new Date()) throw new IntakeError('This import has expired.',410);
      return await detail(request,project);
    }
    throw new IntakeError('Import action not found.',404);
  } catch (error) {
    if (error instanceof IntakeError) return securityJson({error:error.message},error.status);
    console.error('Archivist intake request failed',error instanceof Error ? error.name : 'UnknownError');
    return securityJson({error:'The import service could not complete this request. Try again.'},503);
  }
}

export const GET = handle;
export const POST = handle;
export const PATCH = handle;
