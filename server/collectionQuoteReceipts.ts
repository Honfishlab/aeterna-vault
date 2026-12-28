import { query } from './db';
import { UNSUBMITTED_COLLECTION_PRICE_ERRORS } from './approvedArchivePolicy';

export type CollectionReceiptDisposition = 'preserved' | 'inProgress' | 'receiptReview';

type ReceiptRow = {
  mediaId: string | null;
  status: string;
  transactionId: string | null;
  originalName: string;
  encryptedBytes: string;
  linkedBytes: string | null;
  encryptionAlgorithm: string;
  originalHashes: string[];
};

type ReceiptSizeIndex = Map<number, CollectionReceiptDisposition>;

export type CollectionQuoteReceiptIndex = {
  media: Map<string, ReceiptSizeIndex>;
  hashes: Map<string, ReceiptSizeIndex>;
  uncertainNames: Set<string>;
  uncertainSizes: Set<number>;
};

export type CollectionQuoteReceiptCandidate = {
  mediaId?: string | null;
  sourceHash?: string | null;
  size: number;
  path: string;
};

const SOURCE_HASH = /^[a-f0-9]{64}$/i;
const TRANSACTION_ID = /^[a-zA-Z0-9_-]{43}$/;
const ACTIVE = new Set(['staging', 'queued', 'uploading', 'submitted']);
const PRIORITY: CollectionReceiptDisposition[] = ['preserved', 'inProgress', 'receiptReview'];

function basename(path: string) {
  return (path.replace(/\\/g, '/').split('/').at(-1) ?? '').normalize('NFKC').trim().toLowerCase();
}

function positiveSize(value: string | null) {
  if (!value) return null;
  const amount = Number(value);
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

function originalSizes(row: ReceiptRow) {
  const possible = new Set<number>();
  const linked = positiveSize(row.linkedBytes);
  const encrypted = positiveSize(row.encryptedBytes);
  if (linked) possible.add(linked);
  if (encrypted) {
    // AES-GCM adds a 16-byte tag in the current archive format. Historical
    // records can also contain the encoded payload size or a small envelope.
    possible.add(encrypted);
    if (/AES/i.test(row.encryptionAlgorithm)) {
      if (encrypted > 16) possible.add(encrypted - 16);
      if (encrypted > 32) possible.add(encrypted - 32);
    }
  }
  return possible;
}

function add(
  map: Map<string, ReceiptSizeIndex>,
  key: string,
  sizes: Set<number>,
  disposition: CollectionReceiptDisposition,
) {
  let entries = map.get(key);
  if (!entries) {
    entries = new Map();
    map.set(key, entries);
  }
  for (const size of sizes) {
    const previous = entries.get(size);
    if (!previous || PRIORITY.indexOf(disposition) < PRIORITY.indexOf(previous)) entries.set(size, disposition);
  }
}

export function indexCollectionQuoteReceipts(rows: ReceiptRow[]): CollectionQuoteReceiptIndex {
  const index: CollectionQuoteReceiptIndex = {media: new Map(), hashes: new Map(), uncertainNames: new Set(), uncertainSizes: new Set()};
  for (const row of rows) {
    const disposition = row.status === 'confirmed' && TRANSACTION_ID.test(row.transactionId || '')
      ? 'preserved' : ACTIVE.has(row.status) ? 'inProgress' : 'receiptReview';
    const sizes = originalSizes(row);
    const hash = row.originalHashes.length === 1 && SOURCE_HASH.test(row.originalHashes[0])
      ? row.originalHashes[0].toLowerCase() : null;
    if (row.mediaId) add(index.media, row.mediaId, sizes, disposition);
    if (hash) {
      add(index.hashes, hash, sizes, disposition);
    } else {
      const name = basename(row.originalName);
      if (name) index.uncertainNames.add(name);
      for (const size of sizes) index.uncertainSizes.add(size);
    }
  }
  return index;
}

export async function loadCollectionQuoteReceiptIndex(
  owner: string,
  options: { excludeJobId?: string; query?: typeof query } = {},
): Promise<CollectionQuoteReceiptIndex> {
  // For approved collections, the original digest is persisted on the job
  // independently of the media link. Older receipts may inherit the original
  // digest from a verified private save. The payload digest is ciphertext.
  const read = options.query ?? query;
  const rows = await read<ReceiptRow>(`
    WITH original_hashes AS (
      SELECT i.media_id, array_agg(DISTINCT i.source_hash) AS hashes
      FROM archivist_saved_collection_items i
      JOIN archivist_saved_collections c ON c.id=i.collection_id
      WHERE c.user_id=$1 AND c.saved_at IS NOT NULL AND c.state IN ('complete','deleting')
        AND i.media_id IS NOT NULL AND i.copied
      GROUP BY i.media_id
    )
    SELECT m.id AS "mediaId", a.status, a.transaction_id AS "transactionId",
      a.original_name AS "originalName", a.encrypted_size_bytes::text AS "encryptedBytes",
      m.size_bytes::text AS "linkedBytes", a.encryption_algorithm AS "encryptionAlgorithm",
      CASE
        WHEN a.collection_batch_id IS NOT NULL AND a.source_sha256 ~ '^[a-f0-9]{64}$'
          THEN ARRAY[a.source_sha256]
        ELSE coalesce(o.hashes, ARRAY[]::text[])
      END AS "originalHashes"
    FROM arweave_storage_jobs a
    LEFT JOIN media_objects m ON m.id=a.media_object_id AND m.user_id=a.user_id
    LEFT JOIN original_hashes o ON o.media_id=m.id
    WHERE a.user_id=$1 AND ($2::text IS NULL OR a.id<>$2)
      AND NOT (
        a.collection_batch_id IS NOT NULL AND a.status='failed'
        AND a.signed_transaction IS NULL AND a.transaction_id IS NULL
        AND coalesce(a.error_message=ANY($3::text[]),false)
      )
      AND (
      a.status IN ('staging','queued','uploading','submitted','confirmed')
      OR nullif(btrim(a.transaction_id),'') IS NOT NULL
      OR jsonb_typeof(a.signed_transaction)='object'
      OR a.attempts>0
      OR a.error_message='LEGACY_ARCHIVE_RECONCILIATION_REQUIRED'
    )
  `, [owner, options.excludeJobId ?? null, UNSUBMITTED_COLLECTION_PRICE_ERRORS]);
  return indexCollectionQuoteReceipts(rows);
}

export function classifyCollectionQuoteReceipt(
  index: CollectionQuoteReceiptIndex,
  candidate: CollectionQuoteReceiptCandidate,
): CollectionReceiptDisposition | null {
  const media = candidate.mediaId ? index.media.get(candidate.mediaId) : undefined;
  const hash = candidate.sourceHash ? index.hashes.get(candidate.sourceHash.toLowerCase()) : undefined;
  const byMedia = media?.get(candidate.size);
  const byHash = hash?.get(candidate.size);
  const status = PRIORITY.find(value => value === byMedia || value === byHash);
  if (status) return status;
  if (media || hash || index.uncertainNames.has(basename(candidate.path)) || index.uncertainSizes.has(candidate.size)) {
    return 'receiptReview';
  }
  return null;
}
