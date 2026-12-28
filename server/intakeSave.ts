import { randomUUID } from 'node:crypto';
import { query, withTransaction } from './db';
import { IntakeError } from './intakeUploads';
import { r2Configured } from './r2';
import { reserveStorage, StorageLimitError } from './storageReservation';

export const SAVED_SOURCE_PROVIDER = 'archivist-intake-save';

type SavedStatus = {
  collectionId: string;
  state: 'queued' | 'copying' | 'failed' | 'complete' | 'deleting';
  items: number;
  copied: number;
  bytes: number;
  error: string | null;
  selectedAlbums: string[];
};

const SAVED_FIELDS = 'id AS "collectionId",state,item_count AS items,copied_count AS copied,bytes::float8,'
  + 'error,selected_albums AS "selectedAlbums"';

export async function intakeSaveStatus(projectId: string) {
  const [save] = await query<SavedStatus>(
    "SELECT " + SAVED_FIELDS + " FROM archivist_saved_collections WHERE source_project_id=$1 AND state <> 'deleted'",
    [projectId],
  );
  return save ?? null;
}

function requestedAlbums(value: unknown) {
  if (!Array.isArray(value) || !value.length || value.length > 25_000
    || value.some(album => typeof album !== 'string' || !album || album.length > 180)) {
    throw new IntakeError('Select at least one suggested album to save.');
  }
  return [...new Set(value as string[])].sort();
}

export async function changeIntakeSave(owner: string, projectId: string, action: 'save' | 'retry-save' | 'cancel-save', albums?: unknown) {
  if (!r2Configured()) throw new IntakeError('Private vault storage is temporarily unavailable.',503);
  try {
    await withTransaction(async q => {
      const [project] = await q<{title:string;state:string;expired:boolean}>(
        "SELECT title,state,expires_at<=now() AS expired FROM archivist_intake_projects"
          + " WHERE id=$1 AND user_id=$2 AND state<>'deleted' FOR UPDATE",[projectId,owner],
      );
      if (!project) throw new IntakeError('Import project not found.',404);
      const [active] = await q<SavedStatus>(
        "SELECT " + SAVED_FIELDS + " FROM archivist_saved_collections"
          + " WHERE source_project_id=$1 AND user_id=$2 AND state<>'deleted' FOR UPDATE",[projectId,owner],
      );
      if (action === 'cancel-save') {
        if (!active || active.state === 'complete') throw new IntakeError('There is no unfinished save to cancel.',409);
        await q("UPDATE archivist_saved_collections SET state='deleting',updated_at=now() WHERE id=$1",[active.collectionId]);
        return;
      }
      if (project.state !== 'review' || project.expired) throw new IntakeError('Open an active review before saving albums.',409);
      if (action === 'retry-save') {
        if (!active || active.state !== 'failed') throw new IntakeError('There is no failed save to retry.',409);
        await q('UPDATE archivist_saved_collection_items SET attempts=0 WHERE collection_id=$1 AND NOT copied',[active.collectionId]);
        await q("UPDATE archivist_saved_collections SET state='queued',error=NULL,updated_at=now() WHERE id=$1",[active.collectionId]);
        return;
      }
      const selected = requestedAlbums(albums);
      if (active) {
        if (active.state !== 'deleting' && JSON.stringify([...active.selectedAlbums].sort()) === JSON.stringify(selected)) return;
        throw new IntakeError('This import already has a saved collection or an active save.',409);
      }

      const [estimate] = await q<{items:number;albums:number;bytes:string}>(
        "SELECT count(*)::int AS items,count(DISTINCT album)::int AS albums,coalesce(sum(size),0)::bigint AS bytes"
          + " FROM archivist_intake_files WHERE project_id=$1 AND state='done' AND album=ANY($2::text[])",
        [projectId,selected],
      );
      if (!estimate.items || estimate.albums !== selected.length) {
        throw new IntakeError('One or more selected albums are no longer available. Refresh the review and try again.',409);
      }
      await reserveStorage(q,owner,Number(estimate.bytes));
      const collection = randomUUID();
      await q(
        "INSERT INTO archivist_saved_collections(id,user_id,source_project_id,title,selected_albums,item_count,album_count,bytes)"
          + " VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
        [collection,owner,projectId,project.title,selected,estimate.items,estimate.albums,estimate.bytes],
      );
      await q("UPDATE archivist_intake_projects SET expires_at=GREATEST(expires_at,now()+interval '1 hour'),updated_at=now() WHERE id=$1",[projectId]);
      const inserted = await q<{count:number}>(
        "WITH picked AS MATERIALIZED ("
          + " SELECT 'saved-' || id::text AS media_id,id,album,title,caption,date,path,size,hash,metadata->>'sourceMimeType' AS mime"
          + " FROM archivist_intake_files WHERE project_id=$1 AND state='done' AND album=ANY($2::text[])"
          + "), media AS ("
          + " INSERT INTO media_objects(id,user_id,object_key,original_name,content_type,size_bytes,album_name,source_provider,source_id,captured_at)"
          + " SELECT media_id,$3,'saved-collections/' || $4::uuid::text || '/' || id::text || '/original',"
          + " left(regexp_replace(path,'^.*/',''),255),mime,size,left(album,200),$5,id::text,date::date"
          + " FROM picked RETURNING id"
          + "), items AS ("
          + " INSERT INTO archivist_saved_collection_items(id,collection_id,media_id,source_item_id,album,title,caption,date,path,mime_type,size,source_hash)"
          + " SELECT picked.id,$4,media.id,picked.id,album,title,caption,date,path,mime,size,hash"
          + " FROM picked JOIN media ON media.id=picked.media_id RETURNING id"
          + ") SELECT count(*)::int AS count FROM items",
        [projectId,selected,owner,collection,SAVED_SOURCE_PROVIDER],
      );
      if (inserted[0].count !== estimate.items) throw new Error('INTAKE_SELECTION_CHANGED');
    });
  } catch (error) {
    if (error instanceof StorageLimitError) {
      const free = Math.max(0,error.quotaBytes-error.usedBytes);
      const [unit, divisor] = free >= 1_000_000_000 ? ['GB', 1_000_000_000] as const
        : free >= 1_000_000 ? ['MB', 1_000_000] as const : ['bytes', 1] as const;
      const label = new Intl.NumberFormat('en',{maximumFractionDigits:1}).format(free / divisor);
      throw new IntakeError('These albums exceed your private vault allowance. You have ' + label + ' ' + unit
        + ' available. Choose fewer albums or free up vault space.',413);
    }
    throw error;
  }
}
