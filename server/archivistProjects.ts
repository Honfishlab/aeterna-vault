import type { ArchivistGroup, ArchivistProject, ArchivistProjectSummary, ArchivistProposal } from '../src/lib/archivistTypes';
import { authenticatedUser } from './auth';
import { analyzeArchivistSources, archivistAiAvailable } from './archivistAnalysis';
import { archivistSourceOverview, archivistSources, textField } from './archivistSources';
import { databaseError, query } from './db';
import { rateLimit } from './security';
import { isVaultOrigin, securityJson } from './vaultSecurityHttp';

type Input = Record<string, unknown>;
type ProjectRow = Omit<ArchivistProjectSummary, 'createdAt'|'updatedAt'|'approvedAt'> & {
  createdAt: Date;
  updatedAt: Date;
  approvedAt: Date | null;
  proposal?: ArchivistProposal | null;
  approvedGroups?: ArchivistGroup[] | null;
  version: number;
};

const ANALYSIS_EXPIRED = "analysis_started_at < now() - interval '2 minutes'";
const SUMMARY = "id, title, brief, use_ai AS \"useAi\", source_album AS \"sourceAlbum\", CASE WHEN status = 'analyzing' AND " + ANALYSIS_EXPIRED
  + " THEN CASE WHEN proposal IS NULL THEN 'draft' ELSE 'review' END ELSE status END AS status,"
  + ' created_at AS "createdAt", updated_at AS "updatedAt", approved_at AS "approvedAt", album_count AS "albumCount", item_count AS "itemCount", version';
const DETAIL = SUMMARY + ', proposal, approved_groups AS "approvedGroups"';
const MAX_PROJECT_BODY = 5 * 1024 * 1024;

function present(row: ProjectRow): ArchivistProject {
  const { proposal, approvedGroups, createdAt, updatedAt, approvedAt, version: _version, ...rest } = row;
  return {
    ...rest,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    approvedAt: approvedAt?.toISOString() || null,
    proposal: row.status !== 'approved' && proposal ? proposal : undefined,
    approvedGroups: approvedGroups || undefined,
  };
}

function projectSettings(body: Input) {
  const title = textField(body.title, 100);
  if (!title) return null;
  return { title, brief: textField(body.brief, 2400), useAi: body.useAi === true, sourceAlbum: textField(body.sourceAlbum,100) };
}

async function readInput(request: Request): Promise<Input | Response> {
  if (!request.headers.get('content-type')?.startsWith('application/json')) return securityJson({error:'Send a JSON project request.'},415);
  if (Number(request.headers.get('content-length')) > MAX_PROJECT_BODY) return securityJson({error:'The project request is too large.'},413);
  const reader = request.body?.getReader();
  if (!reader) return securityJson({error:'Project details are required.'},400);
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_PROJECT_BODY) {
        void reader.cancel().catch(() => {});
        return securityJson({error:'The project request is too large.'},413);
      }
      text += decoder.decode(value,{stream:true});
    }
    const input: unknown = JSON.parse(text + decoder.decode());
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid project input');
    return input as Input;
  } catch {
    return securityJson({error:'Project details are invalid.'},400);
  } finally {
    reader.releaseLock();
  }
}

function classifyProjectId(request: Request) {
  const pathname = new URL(request.url).pathname.replace(/\/$/, '');
  const match = /^\/api\/archivist\/projects(?:\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))?$/i.exec(pathname);
  return match ? match[1] || null : undefined;
}

async function detail(owner: string, id: string) {
  const [row] = await query<ProjectRow>('SELECT ' + DETAIL + ' FROM archivist_projects WHERE id = $1 AND user_id = $2', [id, owner]);
  return row;
}

function saved(row?: ProjectRow) {
  return row ? securityJson({project: present(row)}) : securityJson({error:'This project changed. Reload it before continuing.'},409);
}

async function analyze(request: Request, user: { id: string; email: string }, project: ProjectRow) {
  const owner = user.id;
  if (project.status === 'analyzing') return securityJson({error:'The Archivist is already preparing this project.'},409);
  if (project.status === 'approved') return securityJson({error:'This collection has already been approved.'},409);
  if (!await rateLimit(request,'archivist-analysis:' + owner,10,60)) {
    return securityJson({error:'This account has prepared several collections recently. Try again later.'},429);
  }
  const [lease] = await query<{version: number}>(
    "UPDATE archivist_projects SET status = 'analyzing', analysis_started_at = now(), updated_at = now(), version = version + 1"
      + " WHERE id = $1 AND user_id = $2 AND version = $3 AND (status IN ('draft', 'review') OR (status = 'analyzing' AND " + ANALYSIS_EXPIRED + ')) RETURNING version',
    [project.id, owner, project.version],
  );
  if (!lease) return saved();
  let completed = false;
  try {
    const {items,total} = await archivistSources(owner,project.sourceAlbum);
    if (!items.length) return securityJson({error:project.sourceAlbum
      ? 'This album is empty. Choose another album or add memories before preparing this project.'
      : 'Add photos, videos or notes to your private vault before preparing this project.'},400);
    const proposal = await analyzeArchivistSources(items, total, project.brief, {
      ownerEmail: user.email,
      useAi: project.useAi,
      singleAlbum: Boolean(project.sourceAlbum),
    });
    const [row] = await query<ProjectRow>(
      "UPDATE archivist_projects SET status = 'review', proposal = $4::jsonb, album_count = $5, item_count = $6,"
        + " analysis_started_at = NULL, updated_at = now(), version = version + 1 WHERE id = $1 AND user_id = $2 AND version = $3 AND status = 'analyzing' RETURNING " + DETAIL,
      [project.id, owner, lease.version, JSON.stringify(proposal), proposal.groups.length, proposal.sourceCount],
    );
    completed = Boolean(row);
    return saved(row);
  } finally {
    if (!completed) {
      await query(
        "UPDATE archivist_projects SET status = CASE WHEN proposal IS NULL THEN 'draft' ELSE 'review' END, analysis_started_at = NULL, updated_at = now(), version = version + 1"
          + " WHERE id = $1 AND user_id = $2 AND version = $3 AND status = 'analyzing'",
        [project.id, owner, lease.version],
      ).catch(error => databaseError(error));
    }
  }
}

function approvedCollection(groups: ArchivistGroup[], rawGroupChanges: unknown): ArchivistGroup[] | null {
  if (!Array.isArray(rawGroupChanges)) return null;
  const groupIds = new Set(groups.map(group => group.id));
  const changes = new Map<string, Input>();
  for (const change of rawGroupChanges) {
    if (!change || typeof change.id !== 'string' || !groupIds.has(change.id) || changes.has(change.id)) return null;
    changes.set(change.id, change);
  }
  const collection = [];
  for (const group of groups) {
    const change = changes.get(group.id);
    if (change?.approved === false) continue;
    const title = change?.title === undefined ? group.title : textField(change.title, 100);
    if (!title) return null;
    const description = change?.description === undefined ? group.description : textField(change.description, 240);
    const captions = new Map<string, string>();
    if (Array.isArray(change?.items)) {
      const allowed = new Set(group.items.map(item => item.id));
      for (const item of change.items) {
        if (!item || typeof item.id !== 'string' || !allowed.has(item.id)) return null;
        if (typeof item.caption === 'string') captions.set(item.id, textField(item.caption, 360));
      }
    }
    collection.push({
      ...group, title, description, needsReview: false,
      items: group.items.map(item => ({...item, caption: captions.get(item.id) ?? item.caption})),
    });
  }
  return collection;
}

async function approve(owner: string, project: ProjectRow, body: Input) {
  if (project.status === 'approved') return saved(project);
  if (project.status !== 'review' || !project.proposal) return securityJson({error:'Prepare this project before approving a collection.'},409);
  const groups = approvedCollection(project.proposal.groups, body.groups);
  if (!groups?.length) return securityJson({error:'Choose at least one album and give every selected album a title.'},400);
  const itemCount = groups.reduce((count, group) => count + group.items.length, 0);
  const [row] = await query<ProjectRow>(
    "UPDATE archivist_projects SET status = 'approved', approved_groups = $4::jsonb, album_count = $5, item_count = $6,"
      + " updated_at = now(), approved_at = now(), version = version + 1 WHERE id = $1 AND user_id = $2 AND version = $3 AND status = 'review' RETURNING " + DETAIL,
    [project.id, owner, project.version, JSON.stringify(groups), groups.length, itemCount],
  );
  return saved(row);
}

async function update(owner: string, project: ProjectRow, body: Input) {
  if (project.status !== 'draft' && project.status !== 'review') {
    return securityJson({error:'Project details can only be edited while planning or reviewing.'},409);
  }
  const settings = projectSettings(body);
  if (!settings) return securityJson({error:'Give your project a name.'},400);
  if (settings.title === project.title && settings.brief === project.brief && settings.useAi === project.useAi && settings.sourceAlbum === project.sourceAlbum) return saved(project);
  const [row] = await query<ProjectRow>(
    "UPDATE archivist_projects SET title=$4, brief=$5, use_ai=$6, source_album=$7, status='draft', proposal=NULL, album_count=0, item_count=0,"
      + ' analysis_started_at=NULL, updated_at=now(), version=version+1 WHERE id=$1 AND user_id=$2 AND version=$3 RETURNING ' + DETAIL,
    [project.id, owner, project.version, settings.title, settings.brief, settings.useAi, settings.sourceAlbum],
  );
  return saved(row);
}

export async function GET(request: Request) {
  const id = classifyProjectId(request);
  if (id === undefined) return securityJson({error:'Project was not found.'},404);
  try {
    const user = await authenticatedUser(request);
    if (!user) return securityJson({error:'Sign in to open your Archivist projects.'},401);
    if (id) {
      const row = await detail(user.id,id);
      return row ? securityJson({project:present(row)}) : securityJson({error:'Project was not found.'},404);
    }
    const [rows,source] = await Promise.all([
      query<ProjectRow>('SELECT ' + SUMMARY + ' FROM archivist_projects WHERE user_id = $1 ORDER BY updated_at DESC, id',[user.id]),
      archivistSourceOverview(user.id),
    ]);
    return securityJson({projects:rows.map(present),...source, aiAvailable:archivistAiAvailable(user.email)});
  } catch (error) {
    return securityJson(databaseError(error),503);
  }
}

export async function POST(request: Request) {
  const id = classifyProjectId(request);
  if (id === undefined) return securityJson({error:'Project was not found.'},404);
  if (!isVaultOrigin(request)) return securityJson({error:'Open the project from your Aeterna vault.'},403);
  try {
    const user = await authenticatedUser(request);
    if (!user) return securityJson({error:'Sign in to open your Archivist projects.'},401);
    const body = await readInput(request);
    if (body instanceof Response) return body;
    if (!id) {
      const settings = projectSettings(body);
      if (!settings) return securityJson({error:'Give your project a name.'},400);
      if (!await rateLimit(request,'archivist-create:' + user.id,20,60)) return securityJson({error:'You can start another project later.'},429);
      const [row] = await query<ProjectRow>(
        'INSERT INTO archivist_projects (id,user_id,title,brief,use_ai,source_album) VALUES ($1,$2,$3,$4,$5,$6) RETURNING ' + DETAIL,
        [crypto.randomUUID(),user.id,settings.title,settings.brief,settings.useAi,settings.sourceAlbum],
      );
      return securityJson({project:present(row)},201);
    }
    const project = await detail(user.id,id);
    if (!project) return securityJson({error:'Project was not found.'},404);
    if (body.action === 'update') return await update(user.id,project,body);
    if (body.action === 'analyze') return await analyze(request,user,project);
    if (body.action === 'approve') return await approve(user.id,project,body);
    return securityJson({error:'Choose a valid project action.'},400);
  } catch (error) {
    return securityJson(databaseError(error),503);
  }
}
