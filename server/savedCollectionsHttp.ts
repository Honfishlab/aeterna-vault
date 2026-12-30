import type { SavedCollectionItem, SavedCollectionSummary } from '../src/lib/savedCollections';
import { authenticatedUser } from './auth';
import {
  approveCollectionArchive, canApproveCollectionArchive, canApproveMultipartCollectionArchive, collectionArchiveApprovalStatus, CollectionApprovalError,
  collectionClaimHashes, saveCollectionArchiveQuote, type ApprovedQuoteItem,
} from './collectionArchiveApproval';
import { configuredQuoteFeeCap, planCollectionQuote, liveQuotePriceLookup, QuotePriceError, type QuoteFile } from './collectionQuote';
import { classifyCollectionQuoteReceipt, loadCollectionQuoteReceiptIndex } from './collectionQuoteReceipts';
import { configuredMultipartFeeCap, multipartVideo } from './multipartPlan';
import { permanentDelivery } from './permanentDelivery';
import { query, withTransaction } from './db';
import { r2Bucket, r2Configured, r2Modules } from './r2';
import { rateLimit } from './security';
import { isVaultOrigin, securityJson } from './vaultSecurityHttp';

const URL_PREFIX = '/api/archivist/saved-collections';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SUMMARY = 'id,title,bytes::float8 AS bytes,item_count AS "itemCount",album_count AS "albumCount",saved_at AS "savedAt"';
const MAX_THUMBNAIL_BYTES = 1024 * 1024;
const THUMBNAIL_TYPES = new Set(['image/jpeg','image/png','image/webp']);
const SAFE_INLINE_TYPES = new Set([
  'image/jpeg','image/png','image/gif','image/webp','image/avif','image/heic','image/heif','image/bmp',
  'video/mp4','video/quicktime','video/webm','video/mpeg',
  'audio/mpeg','audio/mp4','audio/webm','audio/ogg','audio/wav','audio/flac',
]);
const visibleMedia = "m.user_id=$2 AND m.status='ready' AND m.deleted_at IS NULL";

function route(request: Request) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/,'');
  if (path === URL_PREFIX) return { url, id: null, item: null, thumbnail: false, quote: false, approval: false };
  if (!path.startsWith(URL_PREFIX + '/')) return null;
  const [id, section, item, type, ...extra] = path.slice(URL_PREFIX.length+1).split('/');
  if (!UUID.test(id) || extra.length) return null;
  if (!section && !item && !type) return { url, id, item: null, thumbnail: false, quote: false, approval: false };
  if (section === 'arweave-quote' && !item && !type) return { url, id, item: null, thumbnail: false, quote: true, approval: false };
  if (section === 'arweave-approval' && !item && !type) return { url, id, item: null, thumbnail: false, quote: false, approval: true };
  if (section !== 'items' || !UUID.test(item || '') || (type && type !== 'thumbnail')) return null;
  return { url, id, item, thumbnail: type === 'thumbnail', quote: false, approval: false };
}

const notFound = () => securityJson({error:'This saved collection or file is unavailable.'},404);

function pageValue(value: string | null, fallback: number, min: number, max: number) {
  if (!value || !/^\d{1,7}$/.test(value)) return fallback;
  return Math.min(max,Math.max(min,Number(value)));
}

async function list(owner: string, url: URL) {
  const offset = pageValue(url.searchParams.get('offset'),0,0,1_000_000);
  const limit = pageValue(url.searchParams.get('limit'),24,1,60);
  const [collections, counts] = await Promise.all([
    query<SavedCollectionSummary>(
      'SELECT ' + SUMMARY + " FROM archivist_saved_collections WHERE user_id=$1 AND state='complete'"
        + ' ORDER BY saved_at DESC,id LIMIT $2 OFFSET $3',[owner,limit,offset],
    ),
    query<{total:number}>("SELECT COUNT(*)::int AS total FROM archivist_saved_collections WHERE user_id=$1 AND state='complete'",[owner]),
  ]);
  return securityJson({collections,total:counts[0].total,offset,limit});
}

type ItemRow = Omit<SavedCollectionItem,'mediaUrl'|'thumbnailUrl'> & { available:boolean; thumbnail:boolean };

type QuoteRow = {id:string;mediaId:string|null;sourceHash:string;path:string;size:number;available:boolean;mimeType:string;mediaType:string|null};
const QUOTE_PRIORITY: Record<QuoteFile['status'],number> = {
  alreadyPreserved:5,inProgress:4,needsReview:3,eligible:2,unavailable:1,tooLarge:0,duplicates:0,
};

async function collectionQuote(request: Request,user: {id:string;email:string;role:string},id: string) {
  const owner = user.id;
  const [collection] = await query<{id:string}>(
    "SELECT id FROM archivist_saved_collections WHERE id=$1 AND user_id=$2 AND state='complete'",[id,owner],
  );
  if (!collection) return notFound();
  if (!await rateLimit(request,'saved-collection-quote:' + owner,15,1)) {
    return securityJson({error:'Too many quote requests. Wait a minute and try again.'},429);
  }
  const [rows,receipts,claimed] = await Promise.all([
    query<QuoteRow>(
      'SELECT i.id,i.media_id AS "mediaId",i.source_hash AS "sourceHash",i.path,i.size::float8 AS size,'
        + '(m.id IS NOT NULL AND m.size_bytes=i.size) AS available,i.mime_type AS "mimeType",m.content_type AS "mediaType"'
        + ' FROM archivist_saved_collection_items i JOIN archivist_saved_collections c ON c.id=i.collection_id'
        + ' LEFT JOIN media_objects m ON m.id=i.media_id AND ' + visibleMedia
        + " WHERE i.collection_id=$1 AND c.user_id=$2 AND c.state='complete' AND i.copied",
      [id,owner],
    ),
    loadCollectionQuoteReceiptIndex(owner),
    collectionClaimHashes(owner),
  ]);
  const unique = new Map<string,QuoteRow & QuoteFile>();
  let duplicates = 0;
  for (const row of rows) {
    const digest = /^[a-f0-9]{64}$/i.test(row.sourceHash) ? row.sourceHash.toLowerCase() : null;
    const key = digest ? digest + ':' + row.size : row.id;
    const receipt = classifyCollectionQuoteReceipt(receipts,{...row,sourceHash:digest});
    const status = receipt === 'preserved' ? 'alreadyPreserved'
      : receipt === 'receiptReview' ? 'needsReview'
      : receipt === 'inProgress' || (digest && claimed.has(digest)) ? 'inProgress'
      : !row.available ? 'unavailable' : !digest ? 'needsReview' : 'eligible';
    const prior = unique.get(key);
    if (prior) duplicates++;
    if (!prior || QUOTE_PRIORITY[status] > QUOTE_PRIORITY[prior.status]) {
      const contentType = multipartVideo(row.mimeType) && multipartVideo(row.mediaType) ? row.mimeType : undefined;
      unique.set(key,{...row,status,contentType});
    }
  }
  const signal = AbortSignal.any([request.signal,AbortSignal.timeout(18_000)]);
  const multipartCap = canApproveMultipartCollectionArchive(user.email,user.role) ? configuredMultipartFeeCap() : undefined;
  const {quote,maximumFeeBySize,multipartBySize} = await planCollectionQuote([...unique.values()],liveQuotePriceLookup(signal),
    configuredQuoteFeeCap(),multipartCap);
  quote.counts.duplicates = duplicates;
  const [latest] = await query(
    "SELECT 1 FROM archivist_saved_collections WHERE id=$1 AND user_id=$2 AND state='complete'",[id,owner],
  );
  if (!latest) return notFound();
  let quoteId: string | undefined;
  if (quote.counts.eligible && canApproveCollectionArchive(user.email,user.role)
    && (!process.env.ARWEAVE_COLLECTION_APPROVAL_TEST_EMAIL?.trim() || quote.counts.eligible === 1)) {
    const eligible: ApprovedQuoteItem[] = [];
    for (const original of unique.values()) {
      if (original.status !== 'eligible' || !original.mediaId) continue;
      const source = {id:original.id,mediaId:original.mediaId,sourceHash:original.sourceHash.toLowerCase(),size:original.size};
      const fee = maximumFeeBySize.get(original.size);
      const multipart = multipartVideo(original.contentType) ? multipartBySize.get(original.size) : undefined;
      if (fee) eligible.push({...source,fee:fee.toString()});
      else if (multipart) {
        eligible.push({...source,fee:multipart.fee.toString(),archiveKind:'multipart',components:multipart.components});
      }
    }
    if (eligible.length === quote.counts.eligible) {
      quoteId = await saveCollectionArchiveQuote(owner,id,quote.totalWinston,quote.expiresAt,eligible);
    }
  }
  return securityJson({quote:{...quote,quoteId,approvalAvailable:Boolean(quoteId)}});
}

async function detail(owner: string,id: string,url: URL) {
  const [collection] = await query<SavedCollectionSummary>(
    'SELECT ' + SUMMARY + " FROM archivist_saved_collections WHERE id=$1 AND user_id=$2 AND state='complete'",[id,owner],
  );
  if (!collection) return notFound();

  const offset = pageValue(url.searchParams.get('offset'),0,0,1_000_000);
  const limit = pageValue(url.searchParams.get('limit'),36,1,60);
  const albumOffset = pageValue(url.searchParams.get('albumOffset'),0,0,1_000_000);
  const albumLimit = pageValue(url.searchParams.get('albumLimit'),24,1,60);
  const album = url.searchParams.get('album');
  if (album && album.length > 240) return securityJson({error:'Choose an album from this collection.'},400);
  const matchingAlbum = album ? ' AND i.album=$5' : '';
  const itemParams = album ? [id,owner,limit,offset,album] : [id,owner,limit,offset];
  const queryCounts = album
    ? query<{total:number}>('SELECT COUNT(*)::int AS total FROM archivist_saved_collection_items WHERE collection_id=$1 AND album=$2 AND copied',[id,album])
    : Promise.resolve([{total:collection.itemCount}]);
  const [rawItems, albums, counts] = await Promise.all([
    query<ItemRow>(
      'SELECT i.id,i.album,i.title,i.caption,i.date,i.path,i.mime_type AS "mimeType",i.size::float8 AS size,'
        + '(m.id IS NOT NULL) AS available,(m.thumbnail_object_key IS NOT NULL) AS thumbnail'
        + ' FROM archivist_saved_collection_items i LEFT JOIN media_objects m ON m.id=i.media_id AND ' + visibleMedia
        + ' WHERE i.collection_id=$1 AND i.copied' + matchingAlbum
        + ' ORDER BY i.album,i.id LIMIT $3 OFFSET $4',
      itemParams,
    ),
    query<{name:string;count:number}>(
      'SELECT album AS name,COUNT(*)::int AS count FROM archivist_saved_collection_items'
        + ' WHERE collection_id=$1 AND copied GROUP BY album ORDER BY album LIMIT $2 OFFSET $3',[id,albumLimit,albumOffset],
    ),
    queryCounts,
  ]);
  const items: SavedCollectionItem[] = rawItems.map(({available,thumbnail,...item}) => {
    const itemUrl = URL_PREFIX + '/' + id + '/items/' + item.id;
    return {...item,mediaUrl:available ? itemUrl : null,thumbnailUrl:available && thumbnail ? itemUrl+'/thumbnail' : null};
  });
  return securityJson({collection,albums,albumTotal:collection.albumCount,albumOffset,albumLimit,items,total:counts[0].total,offset,limit});
}

type FileRow = {object_key:string;thumbnail_object_key:string|null;mime_type:string;path:string;size:string};
function fileName(path: string) {
  const leaf = path.split(/[\\/]/).at(-1) || 'aeterna-file';
  return encodeURIComponent(leaf.replace(/[\x00-\x1f\x7f]/g,'').slice(0,180).replace(/[\uD800-\uDFFF]/gu,'\uFFFD'))
    .replace(/['()*]/g,letter => '%' + letter.charCodeAt(0).toString(16).toUpperCase());
}

function rangeError(size: string) {
  return new Response(null,{status:416,headers:{
    'Cache-Control':'private, no-store', 'Content-Range':'bytes */' + size, 'X-Content-Type-Options':'nosniff',
  }});
}

async function file(request: Request, owner: string, id: string, item: string, thumbnail: boolean) {
  const [record] = await query<FileRow>(
    'SELECT m.object_key,m.thumbnail_object_key,i.mime_type,i.path,i.size'
      + ' FROM archivist_saved_collections c JOIN archivist_saved_collection_items i ON i.collection_id=c.id'
      + ' JOIN media_objects m ON m.id=i.media_id AND ' + visibleMedia
      + " WHERE c.id=$1 AND c.user_id=$2 AND c.state='complete' AND i.id=$3 AND i.copied",
    [id,owner,item],
  );
  const key = thumbnail ? record?.thumbnail_object_key : record?.object_key;
  if (!record || !key) return notFound();
  if (!r2Configured()) return securityJson({error:'Private vault storage is unavailable.'},503);

  const range = thumbnail ? null : request.headers.get('range');
  if (range && !/^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/.test(range)) return rangeError(record.size);
  const { client, GetObjectCommand } = await r2Modules();
  let object;
  try {
    object = await client.send(new GetObjectCommand({Bucket:r2Bucket(),Key:key,Range:range || undefined}),{abortSignal:request.signal});
  } catch (error) {
    if (error instanceof Error && error.name === 'InvalidRange') return rangeError(record.size);
    if (error instanceof Error && ['NoSuchKey','NotFound'].includes(error.name)) return notFound();
    throw error;
  }
  const body = object.Body?.transformToWebStream();
  if (!body) return notFound();
  if (thumbnail && (!THUMBNAIL_TYPES.has(object.ContentType || '')
      || !object.ContentLength || object.ContentLength > MAX_THUMBNAIL_BYTES)) {
    await body.cancel().catch(() => {});
    return notFound();
  }
  const inline = !thumbnail && SAFE_INLINE_TYPES.has(record.mime_type);
  const disposition = (thumbnail || inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + fileName(record.path);
  const headers = new Headers({
    'Content-Type': thumbnail ? object.ContentType : inline ? record.mime_type : 'application/octet-stream',
    'Content-Disposition':disposition, 'Cache-Control':'private, no-store',
    'X-Content-Type-Options':'nosniff', 'Content-Security-Policy':"default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy':'same-origin', 'Referrer-Policy':'no-referrer',
  });
  if (!thumbnail) headers.set('Accept-Ranges','bytes');
  if (object.ContentLength != null) headers.set('Content-Length',String(object.ContentLength));
  if (object.ContentRange) headers.set('Content-Range',object.ContentRange);
  return new Response(body,{status:object.ContentRange ? 206 : 200,headers});
}

async function readInput(request: Request) {
  if (!request.headers.get('content-type')?.startsWith('application/json') || !request.body) return null;
  if (Number(request.headers.get('content-length')) > 1024) return null;
  const stream = request.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  try {
    while (true) {
      const {done,value} = await stream.read();
      if (done) break;
      size += value.length;
      if (size > 1024) {
        void stream.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value,{stream:true});
    }
    const result: unknown = JSON.parse(text + decoder.decode());
    return result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string,unknown> : null;
  } catch {
    return null;
  } finally {
    stream.releaseLock();
  }
}

export async function GET(request: Request) {
  const delivery = await permanentDelivery(request);
  if (delivery) return delivery;
  const path = route(request);
  if (!path) return notFound();
  try {
    const user = await authenticatedUser(request);
    if (!user) return securityJson({error:'Sign in to open your saved collections.'},401);
    if (!path.id) return await list(user.id,path.url);
    if (path.quote) return await collectionQuote(request,user,path.id);
    if (path.approval) {
      const [owner] = await query("SELECT 1 FROM archivist_saved_collections WHERE id=$1 AND user_id=$2 AND state='complete'",[path.id,user.id]);
      if (!owner) return notFound();
      return securityJson({batch:await collectionArchiveApprovalStatus(user.id,path.id)});
    }
    if (path.item) return await file(request,user.id,path.id,path.item,path.thumbnail);
    return await detail(user.id,path.id,path.url);
  } catch (error) {
    if (error instanceof QuotePriceError) return securityJson({error:'Arweave pricing is temporarily unavailable. No quote was created. Try again.'},502);
    console.error('Saved collection read failed',error instanceof Error ? error.name : 'UnknownError');
    return securityJson({error:'Your saved collection could not be opened. Try again.'},503);
  }
}

export async function PATCH(request: Request) {
  const path = route(request);
  if (!path?.id || path.item || path.quote || path.approval) return notFound();
  if (!isVaultOrigin(request)) return securityJson({error:'Open the collection from your Aeterna vault.'},403);
  try {
    const user = await authenticatedUser(request);
    if (!user) return securityJson({error:'Sign in to remove a saved collection.'},401);
    if ((await readInput(request))?.action !== 'delete') return securityJson({error:'Choose a collection action.'},400);
    const result = await withTransaction(async q => {
      const [owned] = await q(
        "SELECT 1 FROM archivist_saved_collections WHERE id=$1 AND user_id=$2 AND state='complete' FOR UPDATE",
        [path.id,user.id],
      );
      if (!owned) return null;
      const [pending] = await q(`
        SELECT 1 FROM archivist_collection_archive_approvals b JOIN archivist_collection_archive_items i ON i.batch_id=b.id
        LEFT JOIN arweave_storage_jobs a ON a.id=i.job_id AND a.user_id=i.user_id
        WHERE b.collection_id=$1 AND b.user_id=$2
          AND (i.state IN ('reserved','preparing') OR a.status IN ('queued','staging','uploading','submitted')
            OR (i.archive_kind='multipart' AND i.state='queued')
            OR (i.archive_kind='multipart' AND i.state IN ('held','failed') AND EXISTS (
              SELECT 1 FROM archivist_multipart_parts p WHERE p.parent_job_id=i.job_id
                AND (p.signed_transaction IS NOT NULL OR p.transaction_id IS NOT NULL)
            ))) LIMIT 1
      `,[path.id,user.id]);
      if (pending) throw new CollectionApprovalError('Wait for permanent storage to finish before deleting this collection.');
      const [deleted] = await q<{state:string}>(
        "UPDATE archivist_saved_collections SET state='deleting',updated_at=now() WHERE id=$1 AND user_id=$2 RETURNING state",
        [path.id,user.id],
      );
      return deleted;
    });
    if (!result) return notFound();
    return securityJson(result,202);
  } catch (error) {
    if (error instanceof CollectionApprovalError) return securityJson({error:error.message},error.status);
    console.error('Saved collection deletion failed',error instanceof Error ? error.name : 'UnknownError');
    return securityJson({error:'This collection could not be removed. Try again.'},503);
  }
}

export async function POST(request: Request) {
  const delivery = await permanentDelivery(request);
  if (delivery) return delivery;
  const path = route(request);
  if (!path?.approval || !path.id) return notFound();
  if (!isVaultOrigin(request)) return securityJson({error:'Approve an archive only from your Aeterna vault.'},403);
  try {
    const user = await authenticatedUser(request);
    if (!user) return securityJson({error:'Sign in to approve permanent storage.'},401);
    const input = await readInput(request);
    if (!input) return securityJson({error:'Get a quote and confirm the maximum fee to continue.'},400);
    const batch = await approveCollectionArchive(user,path.id,input.quoteId,input.totalWinston);
    return securityJson({batch},202);
  } catch (error) {
    if (error instanceof CollectionApprovalError) return securityJson({error:error.message},error.status);
    console.error('Collection archive approval failed',error instanceof Error ? error.name : 'UnknownError');
    return securityJson({error:'The approval could not be saved. Check the collection status before trying again.'},503);
  }
}
