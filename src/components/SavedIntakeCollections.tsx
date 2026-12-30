import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { ArrowLeft, ArrowRight, ChevronLeft, ChevronRight, Download, FileText, Film, FolderHeart, Image, Music2, Trash2, X } from 'lucide-react';
import { formatIntakeBytes } from '../lib/intakeDeviceFiles';
import type { SavedCollectionDetail, SavedCollectionItem, SavedCollectionList, SavedCollectionSummary } from '../lib/savedCollections';
import { CollectionArweaveQuote } from './CollectionArweaveQuote';
import { PermanentDelivery } from './PermanentDelivery';

const BASE = '/api/archivist/saved-collections';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const panel = 'rounded-2xl border border-[#DFB260]/25 bg-[#160C28] p-5 sm:p-7';
const control = 'gold-beveled-btn inline-flex min-h-11 items-center justify-center gap-2 px-3 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F5D77F] disabled:opacity-40';
const formatDate = new Intl.DateTimeFormat(undefined,{dateStyle:'medium',timeZone:'UTC'});
const humanCount = (count: number,singular: string,plural = singular+'s') => count.toLocaleString() + ' ' + (count === 1 ? singular : plural);
const LIST_PAGE = 24;
const ALBUM_PAGE = 18;
const ITEMS_PAGE = 36;
const mediaIcons = {image:Image,video:Film,audio:Music2};

function collectionApi(id: string) {
  return BASE + '/' + encodeURIComponent(id);
}

export function savedCollectionLink(id?: string) {
  return id ? '/?intakeCollection=' + encodeURIComponent(id) + '#collections' : '/#collections';
}

export function selectedSavedCollection() {
  if (typeof window === 'undefined') return null;
  const id = new URLSearchParams(window.location.search).get('intakeCollection');
  return id && UUID.test(id) ? id : null;
}

class SavedCollectionError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function requestSaved<T>(url: string,options?: RequestInit) {
  const result = await fetch(url,{cache:'no-store',...options});
  const body = await result.json().catch(() => null);
  if (!result.ok || body === null) {
    throw new SavedCollectionError(result.status,typeof body?.error === 'string' ? body.error : 'Your saved collection could not be opened. Try again.');
  }
  return body as T;
}

function dateLabel(value: string | null) {
  const date = value && new Date(value);
  return date && Number.isFinite(date.valueOf()) ? formatDate.format(date) : '';
}

function PageNav({ label,offset,limit,total,pending,onChange }: {
  label:string; offset:number; limit:number; total:number; pending:boolean; onChange:(offset:number)=>void;
}) {
  if (total <= limit) return null;
  const end = Math.min(offset+limit,total);
  return (
    <nav aria-label={label} className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[#DFB260]/20 pt-4">
      <button type="button" aria-label={'Previous '+label.toLowerCase()} className={control} disabled={pending || offset===0}
        onClick={() => onChange(Math.max(0,offset-limit))}><ChevronLeft size={17} aria-hidden="true" /> Previous</button>
      <span className="text-sm text-[#D8CCE8]" role="status">{(offset+1).toLocaleString()}–{end.toLocaleString()} of {total.toLocaleString()}</span>
      <button type="button" aria-label={'Next '+label.toLowerCase()} className={control} disabled={pending || end>=total}
        onClick={() => onChange(offset+limit)}>Next <ChevronRight size={17} aria-hidden="true" /></button>
    </nav>
  );
}

function CollectionCard({ collection,onOpen }: { collection:SavedCollectionSummary;onOpen:(event:MouseEvent<HTMLAnchorElement>,id:string)=>void }) {
  return (
      <a href={savedCollectionLink(collection.id)} onClick={event => onOpen(event,collection.id)}
        className="flex h-full gap-3 rounded-2xl border border-[#DFB260]/30 bg-[#160C28] p-5 text-[#FFF2A8] hover:border-[#F5D77F] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F5D77F]">
        <FolderHeart aria-hidden="true" className="mt-0.5 h-6 w-6 shrink-0 text-[#F5D77F]" />
        <span className="min-w-0 grow">
          <span className="block break-words font-semibold">{collection.title}</span>
          <span className="mt-1 block text-sm text-[#D8CCE8]">
            {humanCount(collection.albumCount,'album')} · {humanCount(collection.itemCount,'file')}
          </span>
        </span>
        <ArrowRight aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-[#F5D77F]" />
      </a>
  );
}

export function SavedCollectionCards({ onOpen,onPresence }: {
  onOpen:(event:MouseEvent<HTMLAnchorElement>,id:string)=>void;
  onPresence:(status:'loading'|'empty'|'present'|'failed')=>void;
}) {
  const [page,setPage] = useState(0);
  const [attempt,retry] = useState(0);
  const [result,setResult] = useState<SavedCollectionList>();
  const [error,setError] = useState('');
  const [loading,setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    if (!page) onPresence('loading');
    const url = BASE + '?' + new URLSearchParams({offset:String(page),limit:String(LIST_PAGE)});
    void requestSaved<SavedCollectionList>(url,{signal:controller.signal}).then(list => {
      if (controller.signal.aborted) return;
      if (!list || !Array.isArray(list.collections)) throw new Error('Invalid saved collection response');
      setResult(list);
      onPresence(list.total ? 'present' : 'empty');
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error instanceof SavedCollectionError && (error.status === 401 || error.status === 404)) {
        onPresence('empty');
        return;
      }
      setError('Saved imports could not be listed.');
      onPresence('failed');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  },[page,attempt,onPresence]);

  if (loading && !result) return <p role="status" className="text-[#D8CCE8]">Opening saved imports…</p>;
  if (error) return <div className="flex flex-wrap items-center gap-3">
    <p role="alert" className="text-rose-200">{error}</p>
    <button type="button" className={control} onClick={() => retry(current => current+1)}>Try again</button>
  </div>;
  if (!result?.collections.length) return null;
  return (
    <section aria-label="Saved imports" className="space-y-2">
      <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {result.collections.map(collection => <li key={collection.id}><CollectionCard collection={collection} onOpen={onOpen} /></li>)}
      </ul>
      <PageNav label="Saved collections" offset={result.offset} limit={result.limit} total={result.total} pending={loading} onChange={setPage} />
    </section>
  );
}

function CollectionTile({ item,onOpen }: { item:SavedCollectionItem;onOpen:()=>void }) {
  const [broken,setBroken] = useState(false);
  const category = item.mimeType.split('/')[0] as keyof typeof mediaIcons;
  const Icon = mediaIcons[category] || FileText;
  const date = dateLabel(item.date);
  return (
      <button type="button" aria-label={'View ' + item.title} onClick={onOpen}
        className="block h-full w-full overflow-hidden rounded-xl border border-[#DFB260]/25 bg-[#160C28] text-left hover:border-[#F5D77F] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F5D77F]">
        <div className="flex aspect-[4/3] items-center justify-center bg-[#302541] text-[#D8CCE8]">
          {item.thumbnailUrl && !broken
            ? <img src={item.thumbnailUrl} alt={item.title} loading="lazy" className="h-full w-full object-cover" onError={() => setBroken(true)} />
            : <Icon size={25} aria-hidden="true" />}
        </div>
        <div className="space-y-1 p-3">
          <h4 className="break-words text-sm font-semibold text-[#FFF2CF]">{item.title}</h4>
          {date && <p className="text-xs text-[#D8CCE8]">{date}</p>}
          {item.caption && <p className="line-clamp-2 break-words text-sm text-[#EADDF3]">{item.caption}</p>}
        </div>
      </button>
  );
}

function SavedItemDialog({ item,onClose }: { item:SavedCollectionItem;onClose:()=>void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [broken,setBroken] = useState(false);
  useEffect(() => { dialog.current?.showModal(); },[]);
  const date = dateLabel(item.date);
  const category = item.mimeType.split('/')[0];
  const photo = item.thumbnailUrl || (category==='image' && item.size<20*1024*1024 ? item.mediaUrl : null);
  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="saved-item-title"
      className="m-auto max-h-[90vh] w-[calc(100%-24px)] max-w-3xl overflow-auto rounded-2xl border border-[#DFB260]/40 bg-[#1B122B] text-[#FFF1DA] backdrop:bg-[#0B0714]/85">
      <div className="flex items-start justify-between gap-4 p-5">
        <div className="min-w-0">
          <h3 id="saved-item-title" className="break-words text-xl font-semibold">{item.title}</h3>
          {date && <p className="mt-1 text-sm text-[#D8CCE8]">{date}</p>}
        </div>
        <form method="dialog">
          <button type="submit" autoFocus aria-label="Close preview" className={control}><X size={20} aria-hidden="true" /></button>
        </form>
      </div>
      {category==='video' && item.mediaUrl && !broken
        ? <video className="max-h-[56vh] w-full bg-black" controls playsInline preload="metadata" src={item.mediaUrl}
            poster={item.thumbnailUrl || undefined} onError={() => setBroken(true)} aria-label={item.title} />
        : category==='audio' && item.mediaUrl && !broken
          ? <audio className="m-5 max-w-[calc(100%-40px)]" controls preload="metadata" src={item.mediaUrl} onError={() => setBroken(true)} aria-label={item.title} />
          : photo && !broken && <img className="max-h-[56vh] w-full bg-[#100B1B] object-contain" src={photo} alt={item.title} onError={() => setBroken(true)} />}
      <div className="space-y-3 p-5 text-sm leading-6 text-[#EADDF3]">
        {item.caption && <p className="break-words">{item.caption}</p>}
        <p className="break-words text-[#D8CCE8]">{item.path} · {formatIntakeBytes(item.size)}</p>
        {broken && <p>This format could not be previewed here.</p>}
        {item.mediaUrl
          ? <a href={item.mediaUrl} download className={control}><Download size={17} aria-hidden="true" /> Download original</a>
          : <p>The saved file is unavailable.</p>}
      </div>
    </dialog>
  );
}

export function SavedIntakeCollection({ id,onBack,onDeleted }: {
  id:string; onBack:(event:MouseEvent<HTMLAnchorElement>)=>void; onDeleted:()=>void;
}) {
  const [filter,setFilter] = useState('');
  const [offset,setOffset] = useState(0);
  const [albumOffset,setAlbumOffset] = useState(0);
  const [attempt,retry] = useState(0);
  const [detail,setDetail] = useState<SavedCollectionDetail>();
  const [item,setItem] = useState<SavedCollectionItem>();
  const [loading,setLoading] = useState(true);
  const [error,setError] = useState('');
  const [showDelete,setShowDelete] = useState(false);
  const [deleting,setDeleting] = useState(false);
  const [deleteError,setDeleteError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({offset:String(offset),limit:String(ITEMS_PAGE),albumOffset:String(albumOffset),albumLimit:String(ALBUM_PAGE)});
    if (filter) params.set('album',filter);
    setLoading(true);
    setError('');
    void requestSaved<SavedCollectionDetail>(collectionApi(id)+'?'+params,{signal:controller.signal})
      .then(next => { if (!controller.signal.aborted) setDetail(next); })
      .catch(error => {
        if (!controller.signal.aborted) setError(error instanceof SavedCollectionError ? error.message : 'The collection could not be opened.');
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  },[id,filter,offset,albumOffset,attempt]);

  function selectAlbum(album: string) {
    setOffset(0);
    setFilter(album);
  }

  async function remove() {
    if (deleting) return;
    setDeleting(true);
    setDeleteError('');
    try {
      await requestSaved(collectionApi(id),{
        method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'delete'}),
      });
      onDeleted();
    } catch (error) {
      setDeleteError(error instanceof SavedCollectionError ? error.message : 'The collection could not be deleted.');
      setDeleting(false);
    }
  }

  const heading = filter || 'All files';
  return (
    <div className="space-y-5">
      <a href={savedCollectionLink()} className={control} onClick={onBack}><ArrowLeft size={17} aria-hidden="true" /> All collections</a>
      {error
        ? <div className={panel}><p className="text-rose-200" role="alert">{error}</p>
            <button type="button" className={control + ' mt-3'} onClick={() => retry(current => current+1)}>Try again</button></div>
        : !detail
          ? <p role="status" className="text-[#D8CCE8]">Opening saved collection…</p>
          : <>
            <section aria-labelledby="saved-collection-title" className={panel}>
              <h2 id="saved-collection-title" className="break-words text-2xl font-semibold text-[#FFF2CF]">{detail.collection.title}</h2>
              <p className="mt-2 text-sm text-[#D8CCE8]">
                {humanCount(detail.collection.albumCount,'album')} · {humanCount(detail.collection.itemCount,'file')} · {formatIntakeBytes(detail.collection.bytes)}
              </p>
              {detail.albumTotal>0 && (
                <div className="mt-5" role="group" aria-label="Filter by album">
                  <div className="flex flex-wrap gap-2">
                    <button type="button" aria-pressed={!filter} className={control} onClick={() => selectAlbum('')}>All albums</button>
                    {detail.albums.map(album =>
                      <button key={album.name} type="button" aria-pressed={filter===album.name} onClick={() => selectAlbum(album.name)}
                        className={control + ' max-w-full whitespace-normal text-left'}>
                        <span className="break-words">{album.name}</span>
                        <span className="shrink-0 text-[#D8CCE8]">{album.count.toLocaleString()}</span>
                      </button>)}
                  </div>
                  <PageNav label="Albums" offset={detail.albumOffset} limit={detail.albumLimit} total={detail.albumTotal}
                    pending={loading} onChange={setAlbumOffset} />
                </div>
              )}
            </section>
            {detail.collection.id === id && <div key={'delivery-' + id}><PermanentDelivery collectionId={id} title={detail.collection.title} /></div>}
            <div key={id}><CollectionArweaveQuote collectionApi={collectionApi(id)} /></div>
            <section aria-labelledby="saved-files-heading" className={panel} aria-busy={loading}>
              <h3 id="saved-files-heading" className="mb-4 break-words text-lg font-semibold text-[#FFF2CF]">{heading}</h3>
              {loading ? <p role="status" className="text-[#D8CCE8]">Opening files…</p>
                : detail.items.length > 0
                  ? <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
                      {detail.items.map(item => <li key={item.id} className="h-full"><CollectionTile item={item} onOpen={() => setItem(item)} /></li>)}
                    </ul>
                  : <p className="text-[#D8CCE8]">This view has no saved files.</p>}
              <PageNav label="Files" offset={detail.offset} limit={detail.limit} total={detail.total} pending={loading} onChange={setOffset} />
            </section>
            {showDelete
              ? <section className={panel} aria-label="Confirm collection removal">
                <h3 className="font-semibold text-[#FFF2CF]">Delete this saved collection?</h3>
                <p className="mt-2 text-sm text-[#D8CCE8]">This removes the collection and the private vault copies saved with it.</p>
                <div className="mt-4 flex flex-wrap gap-2">
                  <button type="button" disabled={deleting} className={control} onClick={() => void remove()}>
                    <Trash2 size={17} aria-hidden="true" /> {deleting ? 'Deleting collection…' : 'Delete saved collection'}
                  </button>
                  <button type="button" disabled={deleting} className={control} onClick={() => { setShowDelete(false); setDeleteError(''); }}>Cancel</button>
                </div>
                {deleteError && <p role="alert" className="mt-2 text-rose-200">{deleteError}</p>}
              </section>
              : <button type="button" className={control} onClick={() => setShowDelete(true)}>
                  <Trash2 size={17} aria-hidden="true" /> Delete collection
                </button>}
          </>}
      {item && <SavedItemDialog item={item} onClose={() => setItem(undefined)} />}
    </div>
  );
}
