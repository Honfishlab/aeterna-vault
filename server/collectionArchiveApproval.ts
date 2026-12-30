import { randomUUID } from 'node:crypto';
import type { MultipartApprovalProgress } from '../src/lib/savedCollections';
import { query, withTransaction } from './db';
import { configuredQuoteFeeCap, formatWinstonAsAr, MAX_QUOTED_ORIGINAL_BYTES, type PricedMultipartComponent } from './collectionQuote';
import { classifyCollectionQuoteReceipt, loadCollectionQuoteReceiptIndex } from './collectionQuoteReceipts';
import { managedRecoveryAvailable } from './managedArchiveRecovery';
import { configuredMultipartFeeCap, isMultipartProductionApprover, isMultipartStaging, multipartEnabled, multipartLayout, multipartVideo } from './multipartPlan';
import { r2Configured } from './r2';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAXIMUM_TEXT = /^[1-9][0-9]{0,39}$/;
const SHA = /^[a-f0-9]{64}$/;

export type ApprovedQuoteItem = {
  id: string;
  mediaId: string;
  sourceHash: string;
  size: number;
  fee: string;
} & ({ archiveKind?: 'direct'; components?: never } | { archiveKind: 'multipart'; components: PricedMultipartComponent[] });

export class CollectionApprovalError extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

function trialEmail() {
  return process.env.ARWEAVE_COLLECTION_APPROVAL_TEST_EMAIL?.trim().toLowerCase() || '';
}

export function canApproveCollectionArchive(email: string,role: string) {
  if (process.env.ARWEAVE_COLLECTION_APPROVAL_ENABLED !== 'true' || !configuredQuoteFeeCap()
    || !managedRecoveryAvailable() || !r2Configured() || role !== 'Vault Owner') return false;
  const normalized = email.trim().toLowerCase();
  const access = trialEmail();
  if (access) return normalized === access;
  const configuredOwners = (process.env.ARWEAVE_COLLECTION_APPROVAL_OWNER_EMAILS || '')
    .split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
  const allowed = configuredOwners.includes(normalized) || process.env.ARWEAVE_COLLECTION_APPROVAL_ALLOW_ALL_OWNERS === 'true';
  return allowed && Boolean(process.env.ARWEAVE_ARCHIVE_SIGNER_JWK?.trim() || process.env.ARWEAVE_WALLET_JWK?.trim());
}

export function canApproveMultipartCollectionArchive(account: {id:string;email:string;role:string}) {
  if (!multipartEnabled() || !configuredMultipartFeeCap() || !canApproveCollectionArchive(account.email,account.role)) return false;
  return trialEmail() ? isMultipartStaging() : isMultipartProductionApprover(account.id);
}

export async function collectionClaimHashes(owner: string, q: typeof query = query) {
  const entries = await q<{source_sha256:string}>(
    "SELECT source_sha256 FROM archivist_collection_archive_items WHERE user_id=$1 AND (archive_kind='multipart' OR state IN ('reserved','preparing','queued'))",
    [owner],
  );
  return new Set(entries.map(entry => entry.source_sha256));
}

// Legacy uploads share the owner lock with collection approval. Reject only an
// overlap with a collection claim, and never rely on a ciphertext hash here.
export async function assertLegacyArchiveIsSeparate(q: typeof query,owner: string,mediaId: string | null,encryptedBytes?: number) {
  const [active] = await q("SELECT 1 FROM users WHERE id=$1 AND status='active' FOR UPDATE",[owner]);
  if (!active) throw new CollectionApprovalError('Sign in as the archive owner.',403);
  if (mediaId) {
    const [media] = await q('SELECT id FROM media_objects WHERE id=$1 AND user_id=$2',[mediaId,owner]);
    if (!media) throw new CollectionApprovalError('This private media item was not found.',404);
  }
  const [claim] = await q(`
    SELECT 1 FROM archivist_collection_archive_items i
    LEFT JOIN arweave_storage_jobs a ON a.id=i.job_id AND a.user_id=i.user_id
    WHERE i.user_id=$1 AND (i.archive_kind='multipart' OR i.state IN ('reserved','preparing','queued')) AND (
      ($2::text IS NOT NULL AND (
        i.media_id=$2 OR EXISTS (
          SELECT 1 FROM archivist_saved_collection_items s JOIN archivist_saved_collections c ON c.id=s.collection_id
          WHERE s.media_id=$2 AND c.user_id=$1 AND s.copied AND lower(s.source_hash)=i.source_sha256
        )
      )) OR ($2 IS NULL AND $3::bigint IS NOT NULL AND i.original_size+16=$3
        AND (i.state IN ('reserved','preparing') OR a.status IN ('queued','uploading','submitted')))
    ) LIMIT 1
  `,[owner,mediaId,encryptedBytes ?? null]);
  if (claim) throw new CollectionApprovalError('An approved collection already has a matching archive. Check its status in My Collections.');
}

export async function saveCollectionArchiveQuote(
  owner: string, collection: string, total: string, expiresAt: string, plan: ApprovedQuoteItem[],
) {
  const id = randomUUID();
  const [row] = await query<{id:string}>(
    "INSERT INTO archivist_collection_archive_approvals(id,user_id,collection_id,total_winston,plan,expires_at)"
    + " SELECT $1,$2,id,$4,$5::jsonb,$6 FROM archivist_saved_collections WHERE id=$3 AND user_id=$2 AND state='complete'"
    + " ON CONFLICT(collection_id) WHERE state='quoted' DO UPDATE SET"
    + " id=EXCLUDED.id,total_winston=EXCLUDED.total_winston,plan=EXCLUDED.plan,expires_at=EXCLUDED.expires_at,created_at=now() RETURNING id",
    [id,owner,collection,total,JSON.stringify(plan),expiresAt],
  );
  return row?.id;
}

type BatchRow = {
  id: string;
  totalWinston: string;
  approvedAt: Date;
  total: number;
  preparing: number;
  queued: number;
  submitted: number;
  confirmed: number;
  held: number;
  failed: number;
  transactionIds: string[] | null;
  multipartOriginals: number;
  multipartParentJobId: string | null;
  multipartParts: number;
  multipartManifests: number;
  confirmedParts: number;
  confirmedManifests: number;
  heldComponents: number;
};

export async function collectionArchiveApprovalStatus(owner: string, collection: string, batchId?: string) {
  const [row] = await query<BatchRow>(`
    WITH current_batch AS (
      SELECT b.id,b.total_winston,b.approved_at FROM archivist_collection_archive_approvals b
      WHERE b.user_id=$1 AND b.collection_id=$2 AND b.state='approved' AND ($3::uuid IS NULL OR b.id=$3)
      ORDER BY b.approved_at DESC,b.id DESC LIMIT 1
    ), item_status AS (
      SELECT b.id,b.total_winston,b.approved_at,i.job_id,i.archive_kind,
        CASE
          WHEN i.archive_kind='multipart' THEN CASE
            WHEN i.state='confirmed' AND parts.manifest_tx IS NOT NULL AND parts.confirmed=parts.total THEN 'confirmed'
            WHEN i.state='held' OR parts.held>0 THEN 'held'
            WHEN i.state IN ('reserved','preparing') THEN 'preparing'
            WHEN i.state='queued' THEN CASE WHEN parts.sent>0 THEN 'submitted' ELSE 'queued' END
            ELSE 'failed' END
          WHEN i.state='held' THEN 'held'
          WHEN i.state IN ('reserved','preparing') THEN 'preparing'
          WHEN i.state='queued' AND a.status IN ('queued','uploading','staging') THEN 'queued'
          WHEN a.status IN ('confirmed','submitted') THEN a.status
          ELSE 'failed' END AS state,
        coalesce(a.transaction_id,parts.manifest_tx) AS transaction_id,
        parts.parts,parts.manifests,parts.confirmed_parts,parts.confirmed_manifests,parts.held
      FROM current_batch b JOIN archivist_collection_archive_items i ON i.batch_id=b.id AND i.user_id=$1
      LEFT JOIN arweave_storage_jobs a ON i.archive_kind='direct' AND a.id=i.job_id AND a.user_id=$1 AND a.collection_batch_id=b.id
      LEFT JOIN LATERAL (
        SELECT count(*) AS total,count(*) FILTER (WHERE p.verified) AS confirmed,
          count(*) FILTER (WHERE p.state IN ('submitted','confirmed')) AS sent,
          count(*) FILTER (WHERE p.state='held') AS held,
          count(*) FILTER (WHERE p.kind='part') AS parts,
          count(*) FILTER (WHERE p.kind='manifest') AS manifests,
          count(*) FILTER (WHERE p.kind='part' AND p.verified) AS confirmed_parts,
          count(*) FILTER (WHERE p.kind='manifest' AND p.verified) AS confirmed_manifests,
          max(p.transaction_id) FILTER (WHERE p.kind='manifest' AND p.verified AND i.state='confirmed') AS manifest_tx
        FROM (SELECT component.*, (component.state='confirmed' AND component.transaction_id IS NOT NULL
            AND component.payload_sha256 IS NOT NULL AND component.confirmed_at IS NOT NULL) AS verified
          FROM archivist_multipart_parts component WHERE i.archive_kind='multipart' AND component.parent_job_id=i.job_id) p
      ) parts ON i.archive_kind='multipart'
    )
    SELECT b.id,b.total_winston::text AS "totalWinston",b.approved_at AS "approvedAt",
      count(*)::int AS total,
      count(*) FILTER (WHERE b.state='preparing')::int AS preparing,
      count(*) FILTER (WHERE b.state='queued')::int AS queued,
      count(*) FILTER (WHERE b.state='submitted')::int AS submitted,
      count(*) FILTER (WHERE b.state='confirmed')::int AS confirmed,
      count(*) FILTER (WHERE b.state='held')::int AS held,
      count(*) FILTER (WHERE b.state='failed')::int AS failed,
      array_agg(b.transaction_id ORDER BY b.job_id) FILTER (WHERE b.transaction_id IS NOT NULL AND (b.archive_kind='direct' OR b.state='confirmed')) AS "transactionIds",
      count(*) FILTER (WHERE b.archive_kind='multipart')::int AS "multipartOriginals",
      max(b.job_id) FILTER (WHERE b.archive_kind='multipart') AS "multipartParentJobId",
      coalesce(sum(b.parts),0)::int AS "multipartParts",coalesce(sum(b.manifests),0)::int AS "multipartManifests",
      coalesce(sum(b.confirmed_parts),0)::int AS "confirmedParts",coalesce(sum(b.confirmed_manifests),0)::int AS "confirmedManifests",
      coalesce(sum(b.held),0)::int AS "heldComponents"
    FROM item_status b GROUP BY b.id,b.total_winston,b.approved_at
  `,[owner,collection,batchId ?? null]);
  if (!row) return null;
  const state = row.confirmed === row.total ? 'confirmed' : row.preparing+row.queued > 0 ? 'approved'
    : row.submitted > 0 ? 'sent' : 'needsAttention';
  const {multipartOriginals,multipartParentJobId,multipartParts,multipartManifests,confirmedParts,confirmedManifests,heldComponents,...batch}=row;
  const multipart: MultipartApprovalProgress | undefined = multipartOriginals ? {
    originals:multipartOriginals,parts:multipartParts,manifests:multipartManifests,confirmedParts,confirmedManifests,heldComponents,
    ...(multipartOriginals===1 && multipartParentJobId ? {parentJobId:multipartParentJobId} : {}),
  } : undefined;
  return {...batch,state,totalAr:formatWinstonAsAr(BigInt(row.totalWinston)),transactionIds:row.transactionIds?.slice(0,25) || [],
    ...(multipart ? {multipart} : {})};
}

function validQuoteItem(item: ApprovedQuoteItem, cap: bigint, multipartCap?: bigint) {
  if (!item || !UUID.test(item.id) || !item.mediaId || !SHA.test(item.sourceHash) || !Number.isSafeInteger(item.size) ||
      item.size < 1 || typeof item.fee !== 'string' || !MAXIMUM_TEXT.test(item.fee)) return false;
  if (item.archiveKind !== 'multipart') {
    return (!item.archiveKind || item.archiveKind === 'direct') && !item.components &&
      item.size <= MAX_QUOTED_ORIGINAL_BYTES && BigInt(item.fee) <= cap;
  }
  const layout = multipartLayout(item.size);
  if (!layout || !multipartCap || BigInt(item.fee) > multipartCap || !Array.isArray(item.components) ||
      item.components.length !== layout.length) return false;
  let total = 0n;
  for (const [index, expected] of layout.entries()) {
    const part = item.components[index];
    if (!part || part.partIndex !== expected.partIndex || part.kind !== expected.kind || part.byteOffset !== expected.byteOffset ||
        part.plainBytes !== expected.plainBytes || part.encryptedBytes !== expected.encryptedBytes ||
        typeof part.fee !== 'string' || !MAXIMUM_TEXT.test(part.fee) || BigInt(part.fee) > cap) return false;
    total += BigInt(part.fee);
  }
  return total === BigInt(item.fee);
}

export async function approveCollectionArchive(owner: {id:string;email:string}, collection: string, quoteId: unknown, totalWinston: unknown) {
  if (typeof quoteId !== 'string' || !UUID.test(quoteId) || typeof totalWinston !== 'string' || !MAXIMUM_TEXT.test(totalWinston)) {
    throw new CollectionApprovalError('Get a current quote before approving permanent storage.',400);
  }

  await withTransaction(async q => {
    const [account] = await q<{email:string;role:string}>("SELECT email,role FROM users WHERE id=$1 AND status='active' FOR UPDATE",[owner.id]);
    if (!account) throw new CollectionApprovalError('Sign in as the collection owner.',403);
    const [batch] = await q<{state:string;total:string;plan:ApprovedQuoteItem[];expired:boolean}>(
      "SELECT b.state,b.total_winston::text AS total,b.plan,b.expires_at<=now() AS expired"
      + " FROM archivist_collection_archive_approvals b JOIN archivist_saved_collections c ON c.id=b.collection_id"
      + " WHERE b.id=$1 AND b.user_id=$2 AND c.id=$3 AND c.user_id=$2 AND c.state='complete' FOR UPDATE OF b,c",
      [quoteId,owner.id,collection],
    );
    if (!batch || batch.total !== totalWinston) throw new CollectionApprovalError('The quote changed. Get a new total and review it before approving.');
    if (batch.state === 'approved') return;
    if (!canApproveCollectionArchive(account.email,account.role)) throw new CollectionApprovalError('Permanent storage approval is unavailable for this account in this environment.',403);
    if (batch.expired) throw new CollectionApprovalError('The quote expired. Get a new total and review it before approving.');
    const cap = configuredQuoteFeeCap()!;
    const multipartCap = canApproveMultipartCollectionArchive({...account,id:owner.id}) ? configuredMultipartFeeCap() : undefined;
    if (!multipartCap && Array.isArray(batch.plan) && batch.plan.some(item => item?.archiveKind === 'multipart')) {
      throw new CollectionApprovalError('Large video archive approval is unavailable for this account in this environment.',403);
    }
    if (!Array.isArray(batch.plan) || !batch.plan.length
      || batch.plan.some(item => !validQuoteItem(item,cap,multipartCap))
      || batch.plan.reduce((total,item) => total+BigInt(item.fee),0n) !== BigInt(batch.total)) {
      throw new CollectionApprovalError('The current quote exceeded an archive limit. Refresh the quote to continue.');
    }
    if (trialEmail()) {
      const [used] = await q("SELECT 1 FROM archivist_collection_archive_approvals WHERE user_id=$1 AND state='approved' LIMIT 1",[owner.id]);
      if (used || batch.plan.length !== 1) throw new CollectionApprovalError('This staging trial allows one synthetic archive.');
    }
    const available = await q<{id:string;mediaId:string;sourceHash:string;path:string;size:number;mimeType:string;mediaType:string}>(
      'SELECT i.id,i.media_id AS "mediaId",i.source_hash AS "sourceHash",i.path,i.size::float8 AS size,'
      + ' i.mime_type AS "mimeType",m.content_type AS "mediaType"'
      + ' FROM archivist_saved_collection_items i JOIN media_objects m ON m.id=i.media_id AND m.user_id=$2'
      + " WHERE i.collection_id=$1 AND i.id=ANY($3::uuid[]) AND i.copied AND m.status='ready'"
      + ' AND m.deleted_at IS NULL AND m.size_bytes=i.size',
      [collection,owner.id,batch.plan.map(item => item.id)],
    );
    const rows = new Map(available.map(item => [item.id,item]));
    const receiptIndex = await loadCollectionQuoteReceiptIndex(owner.id,{query:q});
    const claimed = await collectionClaimHashes(owner.id,q);
    for (const item of batch.plan) {
      const row = rows.get(item.id);
      if (!row || row.mediaId !== item.mediaId || row.sourceHash.toLowerCase() !== item.sourceHash || row.size !== item.size
        || (item.archiveKind === 'multipart' && (!multipartVideo(row.mimeType) || !multipartVideo(row.mediaType)))
        || claimed.has(item.sourceHash) || classifyCollectionQuoteReceipt(receiptIndex,row)) {
        throw new CollectionApprovalError('The eligible files changed. Refresh the quote to check for existing copies before approving.');
      }
    }
    const reservations = batch.plan.map(item => ({...item,jobId:randomUUID(),archiveKind:item.archiveKind || 'direct'}));
    const components = reservations.flatMap(item => (item.components || []).map(part => ({...part,id:randomUUID(),parentJobId:item.jobId})));
    try {
      await q(
        "INSERT INTO archivist_collection_archive_items(batch_id,user_id,saved_item_id,media_id,source_sha256,fee_winston,original_size,job_id,state,archive_kind)"
        + " SELECT $1,$2,x.id,x.\"mediaId\",x.\"sourceHash\",x.fee,x.size,x.\"jobId\",'reserved',x.\"archiveKind\""
        + ' FROM jsonb_to_recordset($3::jsonb) AS x(id uuid,"mediaId" text,"sourceHash" text,fee numeric,size bigint,"jobId" text,"archiveKind" text)',
        [quoteId,owner.id,JSON.stringify(reservations)],
      );
      if (components.length) await q(`INSERT INTO archivist_multipart_parts
        (id,parent_job_id,part_index,kind,byte_offset,plain_bytes,encrypted_bytes,fee_winston)
        SELECT x.id,x."parentJobId",x."partIndex",x.kind,x."byteOffset",x."plainBytes",x."encryptedBytes",x.fee
        FROM jsonb_to_recordset($1::jsonb) AS x(id text,"parentJobId" text,"partIndex" integer,kind text,
          "byteOffset" bigint,"plainBytes" bigint,"encryptedBytes" bigint,fee numeric)`,[JSON.stringify(components)]);
    } catch (error) {
      if ((error as {code?:string})?.code === '23505') throw new CollectionApprovalError('Some originals already have a pending archive. Refresh the quote.');
      throw error;
    }
    await q("UPDATE archivist_collection_archive_approvals SET state='approved',approved_at=now(),plan='[]'::jsonb WHERE id=$1",[quoteId]);
  });

  return collectionArchiveApprovalStatus(owner.id,collection,quoteId);
}
