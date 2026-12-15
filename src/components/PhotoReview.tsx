import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { CalendarDays, Check, ChevronLeft, ChevronRight, Expand, FileText, ImageOff, Music, Pencil, Sparkles, Video, X } from 'lucide-react';
import { isArchivePhoto, photoThumbnail } from '../lib/archivist';
import { captionSelection, needsCaption, type CaptionProgress, type ReviewItem } from '../lib/photoCaptions';

interface PhotoReviewProps {
  name: string;
  items: ReviewItem[];
  setItems: Dispatch<SetStateAction<ReviewItem[]>>;
  automatic: boolean;
  multipart: boolean;
  story: string;
  setStory: (story: string) => void;
  onChangeFiles: () => void;
  onApprove: () => void;
}

const action = 'inline-flex items-center justify-center gap-2 min-h-10 cursor-pointer rounded-xl border border-[#DFB260]/40 px-4 py-2 text-sm font-semibold text-[#FFF2A8] hover:bg-[#DFB260]/15 disabled:opacity-50';
const primary = 'inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl bg-[#f5d77f] px-4 py-2 text-sm font-bold text-[#120b21] hover:bg-[#fff2a8] disabled:cursor-default disabled:opacity-55';
const pageSize = 24;

function similarPhotos(items: ReviewItem[]) {
  const matches = new Map<string, ReviewItem[]>();
  for (const item of items) {
    if (!item.similarToId) continue;
    const siblings = matches.get(item.similarToId);
    if (siblings) siblings.push(item);
    else matches.set(item.similarToId, [item]);
  }
  return items.flatMap(item => matches.has(item.id) ? [item, ...matches.get(item.id)!] : []);
}

function PhotoImage({ file, expanded = false }: { file: File; expanded?: boolean }) {
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let disposed = false;
    let objectUrl: string;
    const source = expanded ? Promise.resolve(file) : photoThumbnail(file);
    source.then(blob => {
      if (disposed) return;
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    }).catch(() => { if (!disposed) setFailed(true); });
    return () => {
      disposed = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [file, expanded]);
  if (failed) return <span className="grid place-items-center gap-2 break-all p-3 text-center text-xs text-[#D8CCE8]">
    <ImageOff size={26} />Preview unavailable · {file.name}
  </span>;
  if (!url) return <span className="h-full w-full animate-pulse bg-[#31214c] motion-reduce:animate-none" />;
  return <img alt={file.name} src={url} onError={() => setFailed(true)}
    className={expanded ? 'max-h-[55dvh] w-full object-contain' : 'absolute inset-0 h-full w-full object-cover transition-transform group-hover:scale-105 motion-reduce:transition-none'} />;
}

function Attachment({ file }: { file: File }) {
  const Icon = file.type.startsWith('video/') ? Video : file.type.startsWith('audio/') ? Music : FileText;
  return <div className="grid h-full place-content-center justify-items-center gap-2 bg-[#302044] p-4 text-center text-sm">
    <Icon className="text-[#E6C886]" size={28} /><span className="line-clamp-2 break-all">{file.name}</span>
  </div>;
}

function EditCaption({ item, update }: { item: ReviewItem; update: (patch: Partial<ReviewItem>) => void }) {
  const generated = item.captionSource === 'ai';
  return <div className="flex flex-1 flex-col justify-between gap-1 p-2.5 sm:p-3">
    <label className="flex items-start gap-1.5 rounded-md focus-within:bg-white/5">
      <textarea aria-label={`Caption for ${item.file.name}`} value={item.caption} rows={3} maxLength={400} placeholder="Add a caption"
        className="max-h-40 min-h-10 min-w-0 flex-1 resize-none rounded bg-transparent px-1 text-sm leading-5 text-[#fff6de] placeholder:text-[#bcaad2] [field-sizing:content] focus:min-h-16"
        onChange={event => update({ caption: event.target.value, captionSource: 'edited' })} />
      {generated ? <Sparkles size={15} className="mt-1 shrink-0 text-[#f6ce73]" aria-label="AI caption" />
        : <Pencil size={13} className="mt-1 shrink-0 text-[#b9a8cc]" aria-hidden="true" />}
    </label>
    <label className="flex items-center gap-1.5 px-1 text-xs text-[#ccbcde]">
      <CalendarDays size={14} className="shrink-0" aria-hidden="true" />
      <input aria-label={`Group for ${item.file.name}`} value={item.group} placeholder="Date or event" maxLength={120}
        className="h-6 min-w-0 flex-1 rounded bg-transparent focus:bg-white/5" onChange={event => update({ group: event.target.value })} />
    </label>
  </div>;
}

export function PhotoReview({ name, items, setItems, automatic, multipart, story, setStory, onChangeFiles, onApprove }: PhotoReviewProps) {
  const [progress, setProgress] = useState<CaptionProgress>();
  const [filter, setFilter] = useState<'All' | 'Similar' | 'Duplicates' | 'Excluded'>('All');
  const [page, setPage] = useState(0);
  const [previewId, setPreviewId] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  const gallery = useRef<HTMLDivElement>(null);
  const current = useRef(items);
  const active = useRef<AbortController | null>(null);
  useEffect(() => { current.current = items; }, [items]);

  const start = useCallback(() => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    void captionSelection(() => current.current, updates => {
      setItems(previous => previous.map(item => {
        const caption = updates.get(item.id);
        return caption && needsCaption(item) ? { ...item, caption, captionSource: 'ai' } : item;
      }));
    }, setProgress, controller.signal).finally(() => {
      if (active.current === controller) active.current = null;
    });
  }, [setItems]);

  useEffect(() => {
    if (automatic) start();
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [automatic, start]);

  function stop() {
    active.current?.abort();
    active.current = null;
    setProgress(undefined);
  }

  function update(id: string, patch: Partial<ReviewItem>) {
    setItems(previous => previous.map(item => item.id === id ? { ...item, ...patch } : item));
  }

  const included = items.filter(item => item.included);
  const pending = included.filter(needsCaption).length;
  const captioned = included.filter(item => item.captionSource === 'ai').length;
  const groups = {
    All: items,
    Similar: similarPhotos(items),
    Duplicates: items.filter(item => item.duplicate),
    Excluded: items.filter(item => !item.included),
  };
  const filtered = groups[filter];
  const lastPage = Math.max(0, Math.ceil(filtered.length / pageSize) - 1);
  const pageIndex = Math.min(page, lastPage);
  const visible = filtered.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize);
  const allSelected = filtered.every(item => item.included);
  const preview = items.find(item => item.id === previewId);
  const previewPhotos = preview ? filtered.filter(item => isArchivePhoto(item.file)) : [];
  const previewIndex = previewPhotos.findIndex(item => item.id === previewId);

  function movePreview(direction: number) {
    const next = previewPhotos[previewIndex + direction];
    if (next) setPreviewId(next.id);
  }

  function toggleGroup() {
    const matching = new Set(filtered.map(item => item.id));
    setItems(previous => previous.map(item => matching.has(item.id) ? { ...item, included: !allSelected } : item));
  }

  function changePage(index: number) {
    setPage(index);
    gallery.current?.scrollIntoView({ block: 'start' });
  }

  return <section className="cosmic-card-gold overflow-hidden">
    <header className="relative isolate flex flex-wrap items-center justify-between gap-4 border-b border-[#DFB260]/20 p-5 sm:px-7 sm:py-6">
      <img src="/aeterna-vault-hero-export.jpg" alt="" className="absolute inset-0 -z-20 h-full w-full object-cover opacity-55" />
      <div className="absolute inset-0 -z-10 bg-gradient-to-r from-[#170e2b] via-[#170e2b]/70 to-[#170e2b]/40" />
      <div className="min-w-0 space-y-1">
        <p className="text-sm font-medium text-[#efd293]">Step 2 of 3 · Review files</p>
        <h1 className="break-words text-2xl font-bold text-[#fff2bb] sm:text-3xl">{name}</h1>
        {multipart && <p className="text-sm text-[#fff2bb]">Review and save each part separately. Keep this tab open to continue.</p>}
        <p className="text-sm text-[#eee6f6]">{included.length} of {items.length} selected{groups.Duplicates.length > 0 && ` · ${groups.Duplicates.length} exact ${groups.Duplicates.length === 1 ? 'duplicate' : 'duplicates'} detected`}</p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={onChangeFiles} className={`${action} bg-[#160e28]/80`}>Change files</button>
        <button type="button" disabled={!included.length || progress?.running} onClick={onApprove} className={primary}>
          <Check size={17} aria-hidden="true" />Approve collection
        </button>
      </div>
    </header>
    <div className="space-y-4 p-3 sm:p-6">
      {(pending > 0 || captioned > 0 || progress?.running) && <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#bca1ff]/25 bg-[#392656]/60 p-3 sm:px-4">
        <div className="flex min-w-0 flex-1 basis-64 items-center gap-3">
          <Sparkles size={23} className="shrink-0 text-[#f8d87d]" aria-hidden="true" />
          <div className="min-w-0 space-y-1 text-sm">
            <p role="status" className="font-semibold text-[#fff2bb]">{progress?.running
              ? `Captioning photos · ${progress.processed} of ${progress.total} checked`
              : captioned ? `${captioned} AI ${captioned === 1 ? 'caption' : 'captions'} ready to review` : 'AI photo captions'}</p>
            {progress?.running ? <progress value={progress.processed} max={progress.total} className="block h-1.5 w-full max-w-sm accent-[#f5d77f]" />
              : <p className="text-[#e0d6ed]">{pending ? 'Send small previews of selected photos to Gemini for short captions. Your edits stay in place.' : 'Tap any caption to edit it before approving.'}</p>}
            {pending > 0 && progress?.notice && <p role="alert" className="text-[#ffdda3]">{progress.notice}</p>}
          </div>
        </div>
        {progress?.running ? <button className={action} onClick={stop}>Stop captioning</button>
          : pending > 0 && <button className={action} onClick={start}>{progress?.notice ? 'Retry' : 'Caption'} {pending} {pending === 1 ? 'photo' : 'photos'}</button>}
      </div>}
      <div ref={gallery} className="flex scroll-mt-24 flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label="Filter photos" className="flex flex-wrap gap-1">
          {(Object.keys(groups) as Array<keyof typeof groups>).map(key => (groups[key].length > 0 || filter === key) && <button key={key} type="button"
            onClick={() => { setFilter(key); setPage(0); }} aria-pressed={filter === key}
            className="min-h-9 cursor-pointer rounded-lg px-3 text-sm text-[#dacde7] hover:bg-white/10 aria-pressed:bg-[#f5d77f]/15 aria-pressed:font-semibold aria-pressed:text-[#ffe3a2]">
            {key} <span className="text-xs">{groups[key].length}</span>
          </button>)}
        </div>
        {filtered.length > 0 && <button className="min-h-9 cursor-pointer px-1 text-sm text-[#f6db8f] hover:underline" onClick={toggleGroup}>
          {allSelected ? 'Deselect' : 'Select'} {filter === 'All' ? 'all' : filter.toLowerCase()}
        </button>}
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4">
        {visible.map(item => <article key={item.id} className={`flex min-w-0 flex-col overflow-hidden rounded-2xl border bg-[#170f29] ${item.included ? 'border-[#e5c581]/45' : 'border-white/10'}`}>
          <div className="relative aspect-[4/3] bg-[#0d0718]">
            {isArchivePhoto(item.file) ? <button type="button" className={`group grid h-full w-full cursor-zoom-in place-items-center overflow-hidden focus-visible:-outline-offset-2 ${item.included ? '' : 'opacity-40'}`}
              aria-label={`Preview ${item.file.name}`} onClick={() => { setPreviewId(item.id); dialog.current?.showModal(); }}>
              <PhotoImage file={item.file} />
              <Expand className="absolute right-2 top-2 rounded-lg bg-black/60 p-1.5 text-white opacity-80 group-hover:opacity-100" size={28} aria-hidden="true" />
            </button> : <Attachment file={item.file} />}
            <label className="absolute left-0 top-0 grid h-11 w-11 cursor-pointer place-items-center">
              <input type="checkbox" aria-label={`Include ${item.file.name}`} checked={item.included} onChange={event => update(item.id, { included: event.target.checked })}
                className="peer absolute h-6 w-6 cursor-pointer opacity-0" />
              <span className="pointer-events-none grid h-6 w-6 place-items-center rounded-full border-2 border-white bg-[#100923]/65 text-transparent shadow peer-checked:border-[#ffe5a3] peer-checked:bg-[#ffe5a3] peer-checked:text-[#180e2c] peer-focus-visible:ring-2 peer-focus-visible:ring-white">
                <Check size={16} strokeWidth={3} aria-hidden="true" />
              </span>
            </label>
            {(item.duplicate || item.similarTo) && <span className="absolute bottom-2 left-2 rounded-md bg-[#100923]/90 px-2 py-1 text-xs text-[#ffe3a2]">{item.duplicate ? 'Exact duplicate' : 'Similar photo'}</span>}
          </div>
          <EditCaption item={item} update={patch => update(item.id, patch)} />
        </article>)}
      </div>
      {!visible.length && <p className="py-4 text-center text-[#ccbcde]">No photos in this view. <button className="underline" onClick={() => { setFilter('All'); setPage(0); }}>Show all</button></p>}
      {lastPage > 0 && <nav className="flex items-center justify-center gap-3 text-sm" aria-label="Gallery pages">
        <button className={action} aria-label="Previous page" disabled={!pageIndex} onClick={() => changePage(pageIndex - 1)}><ChevronLeft size={18} /></button>
        Page {pageIndex + 1} of {lastPage + 1}
        <button className={action} aria-label="Next page" disabled={pageIndex >= lastPage} onClick={() => changePage(pageIndex + 1)}><ChevronRight size={18} /></button>
      </nav>}
      <details className="border-t border-[#DFB260]/20 pt-4">
        <summary className="cursor-pointer text-sm font-semibold text-[#f5d77f]">Story or notes</summary>
        <textarea aria-label="Story or notes" rows={3} maxLength={12_000} value={story} onChange={event => setStory(event.target.value)}
          className="mt-3 w-full rounded-xl border border-[#DFB260]/35 bg-[#120B21] p-3 text-[#FFF2A8]" />
      </details>
      {visible.length > 4 && <div className="flex flex-wrap items-center justify-end gap-3">
        <p className="text-sm text-[#e0d6ed]">{progress?.running ? 'Captioning in progress' : `${included.length} selected across all pages`}</p>
        <button className={primary} disabled={!included.length || progress?.running} onClick={onApprove}>
          <Check size={17} aria-hidden="true" />Approve selected files
        </button>
      </div>}
    </div>
    <dialog ref={dialog} onClose={() => setPreviewId(undefined)} aria-label="Photo preview" onKeyDown={event => {
      if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) return;
      if (event.key === 'ArrowLeft') movePreview(-1);
      if (event.key === 'ArrowRight') movePreview(1);
    }}
      className="m-auto max-h-[90dvh] w-[min(92vw,48rem)] rounded-2xl border border-[#DFB260]/50 bg-[#170f29] text-[#eee6f6] shadow-xl backdrop:bg-black/85">
      <div className="flex items-center justify-between gap-3 p-3">
        <span className="break-all text-sm">{preview?.file.name}</span>
        <button className={action} onClick={() => dialog.current?.close()} aria-label="Close preview"><X size={18} /></button>
      </div>
      {preview && <>
        <div key={preview.id} className="grid min-h-32 place-items-center bg-black"><PhotoImage file={preview.file} expanded /></div>
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3 text-sm">
          <label className="flex cursor-pointer items-center gap-2">
            <input type="checkbox" className="h-5 w-5 accent-[#f5d77f]" checked={preview.included}
              onChange={event => update(preview.id, { included: event.target.checked })} />Include photo
          </label>
          {previewIndex >= 0 && previewPhotos.length > 1 && <div className="flex items-center gap-2">
            <button className={action} aria-label="Previous photo" disabled={previewIndex === 0} onClick={() => movePreview(-1)}><ChevronLeft size={18} /></button>
            {previewIndex + 1} / {previewPhotos.length}
            <button className={action} aria-label="Next photo" disabled={previewIndex === previewPhotos.length - 1} onClick={() => movePreview(1)}><ChevronRight size={18} /></button>
          </div>}
        </div>
        {preview.similarTo && <p className="break-all px-4 pt-3 text-sm text-[#f5d77f]">Similar to {preview.similarTo}</p>}
        <EditCaption item={preview} update={patch => update(preview.id, patch)} />
      </>}
    </dialog>
  </section>;
}
