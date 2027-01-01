import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, ChevronLeft, ChevronRight, CloudUpload, Download, FileText, Film, FolderOpen, Image, Images, Loader2, Plus, Sparkles, Upload, X } from 'lucide-react';
import type { ArchivistProject, ArchivistProjectSummary } from '../lib/archivistTypes';
import type { UserProfile } from '../types';
import { ArchivistIntake } from './ArchivistIntake';
import { intakeRequest, intakeRoute, type IntakeList } from '../lib/intakeClient';

type Props = {
  user: UserProfile | null;
  onSignIn: () => void;
  onOpenCollections: () => void;
  onOpenImports: () => void;
  onAddFiles: () => void;
  sourcesVersion?: number;
};
type Album = NonNullable<ArchivistProject['proposal']>['groups'][number];
type Item = Album['items'][number];
type Plan = { title: string; brief: string; useAi: boolean; sourceAlbum?: string };
type SourceAlbum = { name: string; count: number };
type AlbumEdit = { title: string; description: string; keep: boolean; captions: Record<string, string> };

const panel = 'rounded-2xl border border-[#d6ad70]/25 bg-[#1b122b]/95';
const primary = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-[#f1d188] px-4 py-2.5 text-sm font-bold text-[#201326] hover:bg-[#f8dfa3] focus-visible:outline-offset-4 disabled:cursor-not-allowed disabled:opacity-55';
const secondary = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-[#e2bd7d]/40 bg-[#211731] px-4 py-2.5 text-sm font-semibold text-[#fae4ba] hover:bg-[#312041] focus-visible:outline-offset-4 disabled:cursor-not-allowed disabled:opacity-55';
const field = 'w-full rounded-lg border border-[#d6ad70]/35 bg-[#100b1b] px-3 py-2.5 text-sm leading-6 text-[#fcf1e8] placeholder:text-[#bbacc6] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#f1d188]';
const emptyPlan = { title: '', brief: '', useAi: false };
const statusLabels = { draft: 'Getting started', analyzing: 'Preparing albums', review: 'Ready for review', approved: 'Collection ready' };
const shortDate = new Intl.DateTimeFormat('en', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const formatDate = (value: string) => Number.isFinite(Date.parse(value)) ? shortDate.format(new Date(value)) : '';

async function archivistRequest<T>(url = '/api/archivist/projects', body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    cache: 'no-store',
    signal,
    ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || 'The Archivist could not complete that request. Try again.');
  return result as T;
}

function projectUrl(id: string) {
  return `/api/archivist/projects/${encodeURIComponent(id)}`;
}

function previewUrl(value: string | undefined) {
  if (!value || !/^\/api\/media\/[\w%-]+(?:\/thumbnail(?:\?size=small)?)?$/.test(value)) return undefined;
  return value;
}

function csvField(value: string) {
  const protectedValue = /^(?:[\t\r\n]|\s*[=+\-@＝＋－＠])/u.test(value) ? "'" + value : value;
  return '"' + protectedValue.replaceAll('"', '""') + '"';
}

function downloadInventory(projectTitle: string, albums: Album[]) {
  const headings = ['Album', 'Item title', 'Date', 'Caption', 'Media type'];
  const rows = albums.flatMap(album => album.items.map(item => [album.title, item.title, item.date, item.caption, item.kind]));
  const contents = [headings, ...rows].map(row => row.map(csvField).join(',')).join('\r\n');
  const file = new Blob(['\uFEFF', contents], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  const name = projectTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-+|-+$)/g, '').slice(0, 72);
  link.download = (name || 'aeterna-collection') + '-inventory.csv';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Photo({ item, className = '' }: { item?: Item; className?: string }) {
  const url = previewUrl(item?.thumbnailUrl);
  const [failedUrl, setFailedUrl] = useState<string>();
  const Icon = item?.kind === 'video' ? Film : item?.kind === 'document' ? FileText : Image;
  return <span className={`relative flex h-full w-full items-center justify-center overflow-hidden bg-gradient-to-br from-[#392650] to-[#181127] text-[#c3addb] ${className}`}>
    {url && failedUrl !== url
      ? <img alt="" src={url} loading="lazy" className="h-full w-full object-cover" onError={() => setFailedUrl(url)} />
      : <Icon size={28} aria-hidden="true" />}
  </span>;
}

function MediaPreview({ item, onClose }: { item: Item; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const source = previewUrl(item.mediaUrl);
  const cover = previewUrl(item.thumbnailUrl);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} aria-label={item.title} onClose={onClose} className="m-auto max-h-[90vh] w-[calc(100%-24px)] max-w-3xl overflow-auto rounded-2xl border border-[#d6ad70]/40 bg-[#1b122b] text-[#fff1da] backdrop:bg-[#0b0714]/85">
    <div className="flex items-start justify-between gap-4 p-5">
      <div className="min-w-0"><h3 className="break-words text-xl">{item.title}</h3>{item.date && <p className="mt-1 text-sm text-[#d9c8e9]">{formatDate(item.date)}</p>}</div>
      <form method="dialog"><button aria-label="Close preview" autoFocus type="submit" className="inline-flex h-11 w-11 items-center justify-center rounded-full border border-[#e2bd7d]/30 text-[#fae4ba]"><X size={20} /></button></form>
    </div>
    {item.kind === 'video' && source
      ? <video className="max-h-[60vh] w-full bg-black" controls playsInline src={source} poster={cover} aria-label={item.title} />
      : (source || cover) && item.kind !== 'document' && <img alt={item.title} src={source || cover} className="max-h-[60vh] w-full bg-[#100b1b] object-contain" />}
    <div className="space-y-3 p-5 text-sm leading-6 text-[#e9d9f1]">
      {item.caption && <p>{item.caption}</p>}
      {source && item.kind === 'document' && <a className={secondary} href={source} target="_blank" rel="noopener noreferrer">Open document <ArrowRight size={16} /></a>}
      {!source && !cover && !item.caption && <p>A preview is unavailable for this item.</p>}
    </div>
  </dialog>;
}

function ProjectBriefForm({ plan, sourceCount, sourceAlbums, aiAvailable, busy, onSave, onAnalyze, onOpenImports, onAddFiles, onRefresh }: {
  plan?: Plan;
  sourceCount: number;
  sourceAlbums: SourceAlbum[];
  aiAvailable: boolean | null;
  busy: boolean;
  onSave: (plan: Plan) => Promise<void>;
  onAnalyze: (plan: Plan) => Promise<void>;
  onOpenImports: () => void;
  onAddFiles: () => void;
  onRefresh: () => void;
}) {
  const [form, setForm] = useState(() => plan ? { title: plan.title, brief: plan.brief, useAi: plan.useAi, sourceAlbum: plan.sourceAlbum } : emptyPlan);
  const readyCount = form.sourceAlbum ? sourceAlbums.find(album => album.name === form.sourceAlbum)?.count ?? 0 : sourceCount;
  return <form className={`${panel} p-5 sm:p-7`} onSubmit={event => {
    event.preventDefault();
    if (!form.title.trim() || !form.brief.trim()) return;
    const action = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
    if (action === 'analyze' && readyCount === 0) return;
    void (action === 'analyze' ? onAnalyze(form) : onSave(form));
  }}>
    <h2 className="text-2xl font-semibold text-[#f7e3b7]">{plan ? 'Project plan' : 'Tell the Archivist what to organize'}</h2>
    <div className="mt-5 grid gap-4">
      <label className="grid gap-2 text-sm font-semibold text-[#f7e5d3]">Project name
        <input value={form.title} onChange={event => setForm({ ...form, title: event.target.value })} placeholder="Our family photo collection" required maxLength={100} className={field} />
      </label>
      <label className="grid gap-2 text-sm font-semibold text-[#f7e5d3]">What would you like the Archivist to do?
        <textarea value={form.brief} onChange={event => setForm({ ...form, brief: event.target.value })} placeholder="Group our family photos into albums, with short captions and titles we can review." required maxLength={2400} rows={3} className={field} />
      </label>
      {aiAvailable && <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-[#d6ad70]/20 bg-[#110b1e] px-4 py-3 text-sm">
        <input className="mt-1 h-4 w-4 accent-[#f1d188]" type="checkbox" checked={form.useAi} onChange={event => setForm({ ...form, useAi: event.target.checked })} />
        <span><strong className="text-[#f7e5d3]">Use AI to suggest titles and captions</strong><span className="mt-1 block text-[#dbcae7]">Gemini may receive the project brief, selected titles, captions, dates and small representative previews. Your original files stay in your vault.</span></span>
      </label>}
      {aiAvailable === false && <p className="text-sm text-[#dbcae7]">AI captions are currently unavailable. The Archivist can still group items using dates and existing albums.</p>}
    </div>
    {plan && <div className="mt-5 grid gap-3 rounded-xl border border-[#d6ad70]/25 p-4">
      <div>
        <h3 className="text-base text-[#f7e3b7]">Project sources</h3>
        <p className="mt-1 text-sm text-[#dbcae7]">{readyCount ? `${readyCount.toLocaleString()} ready ${readyCount === 1 ? 'item' : 'items'}` : 'Add photos, videos, or documents to your private vault to get started.'}</p>
      </div>
      {(sourceAlbums.length > 0 || form.sourceAlbum) && <label className="grid gap-2 text-sm font-semibold text-[#f7e5d3]">Organize items from
        <select value={form.sourceAlbum || ''} onChange={event => setForm({ ...form, sourceAlbum: event.target.value })} className={field}>
          <option value="">All ready items in my vault</option>
          {form.sourceAlbum && !sourceAlbums.some(album => album.name === form.sourceAlbum) && <option value={form.sourceAlbum}>{form.sourceAlbum} (empty)</option>}
          {sourceAlbums.map(album => <option key={album.name} value={album.name}>{album.name} ({album.count.toLocaleString()})</option>)}
        </select>
      </label>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={secondary} onClick={onAddFiles} disabled={busy}><Upload size={16} aria-hidden="true" /> Add files</button>
        <button type="button" className={secondary} onClick={onOpenImports} disabled={busy}><CloudUpload size={16} aria-hidden="true" /> Cloud imports</button>
        <button type="button" className="min-h-11 px-2 text-sm text-[#f3d797] underline underline-offset-4" onClick={onRefresh} disabled={busy}>Refresh count</button>
      </div>
    </div>}
    <div className="mt-5 flex flex-wrap gap-3">
      {plan && <button type="submit" value="analyze" className={primary} disabled={busy || readyCount === 0 || !form.title.trim() || !form.brief.trim()}>
        {busy ? <Loader2 className="animate-spin" size={16} aria-hidden="true" /> : <Sparkles size={16} aria-hidden="true" />} Prepare album suggestions
      </button>}
      <button type="submit" value="save" className={plan ? secondary : primary} disabled={busy || !form.title.trim() || !form.brief.trim()}>{plan ? 'Save plan' : 'Create project'}</button>
    </div>
  </form>;
}

function AlbumCollection({ groups, review, busy, onApprove }: {
  groups: Album[];
  review: boolean;
  busy: boolean;
  onApprove: (groups: { id: string; title: string; description: string; approved: boolean; items: { id: string; caption: string }[] }[]) => Promise<void>;
}) {
  const ordered = review ? [...groups.filter(group => group.needsReview), ...groups.filter(group => !group.needsReview)] : groups;
  const [activeId, setActiveId] = useState(() => ordered[0]?.id);
  const [edits, setEdits] = useState<Record<string, AlbumEdit>>({});
  const [page, setPage] = useState(0);
  const albumPageSize = 6;
  const [albumPage, setAlbumPage] = useState(0);
  const [activeItem, setActiveItem] = useState<string>();
  const [preview, setPreview] = useState<Item>();
  const albumDetail = useRef<HTMLDivElement>(null);
  const detail = groups.find(group => group.id === activeId) || groups[0];
  const reviewCount = groups.filter(group => group.needsReview).length;
  const editsFor = (group: Album) => edits[group.id] || { title: group.title, description: group.description, keep: true, captions: {} };
  const canApprove = groups.some(group => editsFor(group).keep) && groups.every(group => !editsFor(group).keep || editsFor(group).title.trim());
  const setDraft = (group: Album, values: Partial<AlbumEdit>) => setEdits(current => ({ ...current, [group.id]: { ...editsFor(group), ...values } }));
  const displayed = detail && editsFor(detail);
  const pageSize = 12;
  const albumPageCount = Math.max(Math.ceil(groups.length / albumPageSize), 1);
  const detailPageCount = detail ? Math.max(Math.ceil(detail.items.length / pageSize), 1) : 1;
  const itemForEditing = detail?.items.find(item => item.id === activeItem);
  function selectAlbum(id: string) {
    setActiveId(id);
    setPage(0);
    setActiveItem(undefined);
    if (window.matchMedia('(max-width: 639px)').matches) albumDetail.current?.scrollIntoView({ block: 'start' });
  }
  return <>
    <p className="mt-2 max-w-2xl text-sm leading-6 text-[#decce9]">{review
      ? (reviewCount ? `${reviewCount} ${reviewCount === 1 ? 'album is' : 'albums are'} marked for review. Select a cover to check its title or captions before saving your collection.` : 'Select an album to adjust its title or captions, then save your collection.')
      : 'Select an album to browse your collection.'}</p>
    {groups.length > 0 && <div role="group" aria-label="Albums" className="mt-5 grid grid-cols-2 gap-3 md:grid-cols-3">
      {ordered.slice(albumPage * albumPageSize, (albumPage + 1) * albumPageSize).map(group => {
        const cover = group.items.find(item => previewUrl(item.thumbnailUrl)) || group.items[0];
        const draft = editsFor(group);
        return <button key={group.id} type="button" aria-pressed={group.id === detail?.id} onClick={() => selectAlbum(group.id)} className="min-w-0 overflow-hidden rounded-xl border border-[#d6ad70]/25 bg-[#201630] text-left hover:border-[#e1bf85] focus-visible:outline-offset-4 aria-pressed:border-[#f1d188] aria-pressed:ring-1 aria-pressed:ring-[#f1d188]">
          <span className="block aspect-[8/5]"><Photo item={cover} /></span>
          <span className="block space-y-1 px-3 py-3">
            <span className="block break-words text-sm font-semibold text-[#fff3e2]">{draft.title || group.title}</span>
            <span className="block text-xs text-[#d6c3e1]">{group.items.length.toLocaleString()} {group.items.length === 1 ? 'item' : 'items'}{!draft.keep ? ' · Excluded' : review && group.needsReview ? ' · Check title' : ''}</span>
          </span>
        </button>;
      })}
    </div>}
    {albumPageCount > 1 && <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-sm text-[#e6d2ee]" aria-label="Album pages">
      <button type="button" className={secondary} disabled={albumPage === 0} onClick={() => setAlbumPage(albumPage - 1)}><ChevronLeft size={16} aria-hidden="true" /> Previous albums</button>
      <span role="status">Page {albumPage + 1} of {albumPageCount}</span>
      <button type="button" className={secondary} disabled={albumPage + 1 >= albumPageCount} onClick={() => setAlbumPage(albumPage + 1)}>Next albums <ChevronRight size={16} aria-hidden="true" /></button>
    </div>}
    {detail && displayed && <div ref={albumDetail} className="mt-7 scroll-mt-24 border-t border-[#d6ad70]/25 pt-5">
      {review ? <div className="mb-4 grid gap-3">
        <label className="grid gap-2 text-sm font-semibold text-[#f7e5d3]">Album title
          <input value={displayed.title} onChange={event => setDraft(detail, { title: event.target.value })} maxLength={100} className={field} />
        </label>
        <label className="grid gap-2 text-sm font-semibold text-[#f7e5d3]">Album description
          <textarea value={displayed.description} onChange={event => setDraft(detail, { description: event.target.value })} maxLength={240} rows={2} className={field} />
        </label>
        <label className="flex items-center gap-2 text-sm text-[#ecd8ee]"><input type="checkbox" checked={displayed.keep} onChange={event => setDraft(detail, { keep: event.target.checked })} className="h-4 w-4 accent-[#f1d188]" /> Include this album in the collection</label>
      </div> : <div className="mb-4"><h3 className="break-words text-xl font-semibold text-[#f7e3b7]">{detail.title}</h3>{detail.description && <p className="mt-1 text-sm leading-6 text-[#decce9]">{detail.description}</p>}</div>}
      <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4" aria-label={`Items in ${detail.title}`}>
        {detail.items.slice(page * pageSize, (page + 1) * pageSize).map(item => <li key={item.id} className="min-w-0">
          <button type="button" onClick={() => review ? setActiveItem(item.id) : setPreview(item)} className="flex h-full w-full min-w-0 flex-col overflow-hidden rounded-lg border border-[#d6ad70]/20 bg-[#171022] text-left hover:border-[#e1bf85] focus-visible:outline-offset-4" aria-pressed={review ? item.id === itemForEditing?.id : undefined}>
            <span className="block aspect-[5/4] w-full"><Photo item={item} /></span>
            <span className="block w-full break-words px-2 py-2 text-xs leading-5 text-[#fff3e2]">{item.title}{review && item.possibleDuplicate && <span className="block text-[#f3d797]">Possible duplicate</span>}</span>
          </button>
        </li>)}
      </ul>
      {itemForEditing && review && <label className="mt-3 grid gap-2 text-sm font-semibold text-[#f7e5d3]">Caption for {itemForEditing.title}
        <input value={displayed.captions[itemForEditing.id] ?? itemForEditing.caption} onChange={event => setDraft(detail, { captions: { ...displayed.captions, [itemForEditing.id]: event.target.value } })} maxLength={360} className={field} />
      </label>}
      {detailPageCount > 1 && <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-sm text-[#e6d2ee]">
        <button type="button" className={secondary} disabled={page === 0} onClick={() => { setPage(page - 1); setActiveItem(undefined); }}><ChevronLeft size={16} aria-hidden="true" /> Previous</button>
        <span role="status">Page {page + 1} of {detailPageCount}</span>
        <button type="button" className={secondary} disabled={page + 1 >= detailPageCount} onClick={() => { setPage(page + 1); setActiveItem(undefined); }}>Next <ChevronRight size={16} aria-hidden="true" /></button>
      </div>}
    </div>}
    {review && <div className="mt-6 flex flex-wrap items-center gap-3 border-t border-[#d6ad70]/25 pt-5">
      <button type="button" className={primary} disabled={!canApprove || busy} onClick={() => void onApprove(groups.map(group => {
        const draft = editsFor(group);
        return { id: group.id, title: draft.title.trim(), description: draft.description.trim(), approved: draft.keep, items: Object.entries<string>(draft.captions).map(([id, caption]) => ({ id, caption: caption.trim() })) };
      }))}><Check size={16} aria-hidden="true" /> Save collection</button>
      <p className="text-xs text-[#decce9]">The collection stays private in your vault.</p>
    </div>}
    {preview && <MediaPreview item={preview} onClose={() => setPreview(undefined)} />}
  </>;
}

export function ArchivistServiceView(props: Props) {
  const { user, onSignIn } = props;
  if (user) return <div key={user.id}><ArchivistSignedIn {...props} /></div>;
  return <div className="mx-auto max-w-5xl space-y-6 pb-12">
    <section className="overflow-hidden rounded-3xl border border-[#dbbd87]/35 bg-[#171025] bg-[linear-gradient(90deg,#171025_0%,#171025ed_50%,#17102547_100%),url('/aeterna-vault-hero-export.jpg')] bg-cover bg-center px-6 py-14 sm:px-10 sm:py-16">
      <p className="flex items-center gap-2 text-sm font-semibold text-[#f5d78b]"><Sparkles size={17} aria-hidden="true" /> Aeterna AI Archivist</p>
      <h1 className="mt-4 max-w-xl text-4xl font-semibold leading-tight text-[#fce9bf] sm:text-5xl">My Archivist</h1>
      <p className="mt-4 max-w-xl text-base leading-7 text-[#f0e2f4]">Add your photos, videos, and documents. Your Archivist groups them into albums for you to review.</p>
      <button type="button" onClick={onSignIn} className={`${primary} mt-6`}>Sign in to add files <ArrowRight size={17} aria-hidden="true" /></button>
    </section>
  </div>;
}

function intentIsOpen() {
  return typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('intake');
}

function ArchivistSignedIn(props: Props) {
  const [intake, setIntake] = useState<IntakeList>();
  const [open, setOpen] = useState(intentIsOpen);
  const [checked, setChecked] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const checkLocation = () => {
      const nextOpen = intentIsOpen();
      if (open && !nextOpen) {
        setChecked(false);
        setIntake(undefined);
      }
      setOpen(nextOpen);
    };
    window.addEventListener('popstate', checkLocation);
    intakeRequest<IntakeList>(intakeRoute, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setIntake(result); })
      .catch(() => undefined)
      .finally(() => { if (!controller.signal.aborted) setChecked(true); });
    return () => { controller.abort(); window.removeEventListener('popstate', checkLocation); };
  }, [open]);

  function navigate(target?: string) {
    const url = new URL(window.location.href);
    if (target !== undefined) url.searchParams.set('intake', target);
    else {
      url.searchParams.delete('intake');
      setChecked(false);
      setIntake(undefined);
    }
    window.history.pushState(window.history.state, '', url);
    setOpen(target !== undefined);
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  if (open && intake?.enabled) return <ArchivistIntake options={intake} onBack={() => navigate()} />;
  if (open && !checked) return <p className="mx-auto max-w-6xl text-[#eadcf1]" role="status">Loading private imports…</p>;
  const activeUpload = intake?.projects.find(item => item.state === 'upload');
  const activeImport = intake?.projects.some(item => item.state !== 'deleted');
  const review = intake?.projects.find(item => item.state === 'review') ?? intake?.projects.find(item => item.state === 'queued' || item.state === 'processing');
  const existingProject = new URLSearchParams(window.location.search).has('archivistProject');
  const canAdd = intake?.enabled && (Boolean(activeUpload) || !activeImport);
  const addStatus = !checked ? 'Checking upload availability…'
    : !intake?.enabled ? 'Private uploads are temporarily unavailable.'
    : activeUpload ? 'Continue adding to your current archive.'
    : review ? 'Finish reviewing and clear the temporary import before adding a new one.'
    : activeImport ? 'Your previous import is being removed.'
    : 'Choose files, a folder, or a Google Takeout export.';
  return <div className="mx-auto max-w-5xl space-y-5 pb-12">
    <header className="rounded-3xl border border-[#dbbd87]/35 bg-[#171025] bg-[linear-gradient(90deg,#171025_0%,#171025ec_50%,#17102542_100%),url('/aeterna-vault-hero-export.jpg')] bg-cover bg-center px-6 py-9 sm:px-10 sm:py-12">
      <h1 className="text-4xl font-semibold text-[#fce9bf] sm:text-5xl">My Archivist</h1>
      <p className="mt-3 max-w-md text-base leading-7 text-[#f2e4f6]">Add your photos, videos, and documents. Your Archivist groups them into albums for you to review.</p>
    </header>
    <section className={`${panel} grid gap-5 px-6 py-5 sm:grid-cols-2 sm:gap-8 sm:px-8 sm:py-7`} aria-label="Archive actions">
      <div>
        <button type="button" className={`${primary} min-h-12 w-full px-5 text-base sm:w-auto`} disabled={!canAdd} onClick={() => navigate(activeUpload?.id ?? 'new')}><Upload size={19} aria-hidden="true" /> Add files</button>
        <p className="mt-2 text-sm leading-6 text-[#decce9]">{addStatus}</p>
      </div>
      <div className="border-t border-[#d6ad70]/25 pt-5 sm:border-l sm:border-t-0 sm:pl-8 sm:pt-0">
        <button type="button" className={`${secondary} min-h-12 w-full px-5 text-base sm:w-auto`} disabled={!intake?.enabled || !review} onClick={() => { if (review) navigate(review.id); }}><Images size={19} aria-hidden="true" /> Review your archive</button>
        <p className="mt-2 text-sm leading-6 text-[#decce9]">{review ? (review.state === 'review' ? 'See your suggested albums.' : 'Check the progress of your archive.') : 'Available after the Archivist sorts your files.'}</p>
      </div>
    </section>
    <details open={existingProject || undefined} className={`${panel} px-5 py-3.5`}>
      <summary className="cursor-pointer text-sm font-semibold text-[#fae4ba]">Organize files already in my vault</summary>
      <div className="mt-4"><ArchivistWorkspace {...props} /></div>
    </details>
  </div>;
}

function ArchivistWorkspace({ onAddFiles, onOpenCollections, onOpenImports, sourcesVersion }: Props) {
  const [projects, setProjects] = useState<ArchivistProjectSummary[]>([]);
  const [sourceCount, setSourceCount] = useState(0);
  const [sourceAlbums, setSourceAlbums] = useState<SourceAlbum[]>([]);
  const [aiAvailable, setAiAvailable] = useState<boolean | null>(null);
  const [selected, setSelected] = useState<string | null | undefined>();
  const [project, setProject] = useState<ArchivistProject>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [listVersion, setListVersion] = useState(0);
  const [detailVersion, setDetailVersion] = useState(0);
  const [listLoading, setListLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const matching = project?.id === selected ? project : undefined;
  const status = matching?.status;

  useEffect(() => {
    const controller = new AbortController();
    archivistRequest<{ projects: ArchivistProjectSummary[]; sourceCount: number; sourceAlbums?: SourceAlbum[]; aiAvailable?: boolean }>(undefined, undefined, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setProjects(result.projects);
      setSourceCount(result.sourceCount);
      setSourceAlbums(result.sourceAlbums || []);
      setAiAvailable(result.aiAvailable === true);
      const requested = new URLSearchParams(window.location.search).get('archivistProject');
      setSelected(current => current === undefined ? (result.projects.find(item => item.id === requested) || result.projects[0])?.id ?? null : current);
    }).catch(reason => { if (!controller.signal.aborted) setError(reason.message); }).finally(() => {
      if (!controller.signal.aborted) setListLoading(false);
    });
    return () => controller.abort();
  }, [listVersion, sourcesVersion]);

  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    setDetailLoading(true);
    archivistRequest<{ project: ArchivistProject }>(projectUrl(selected), undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) setProject(result.project);
    }).catch(reason => { if (!controller.signal.aborted) setError(reason.message); }).finally(() => {
      if (!controller.signal.aborted) setDetailLoading(false);
    });
    return () => controller.abort();
  }, [selected, detailVersion]);

  useEffect(() => {
    if (status !== 'analyzing' || !selected) return;
    const controller = new AbortController();
    const poll = window.setInterval(() => {
      archivistRequest<{ project: ArchivistProject }>(projectUrl(selected), undefined, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        setProject(result.project);
        if (result.project.status !== 'analyzing') {
          setListVersion(version => version + 1);
          if (result.project.status === 'draft') setNotice('Album preparation was interrupted. You can try again.');
        }
      }).catch(reason => { if (!controller.signal.aborted) setError(reason.message); });
    }, 3000);
    return () => { controller.abort(); window.clearInterval(poll); };
  }, [selected, status]);

  function choose(id: string | null) {
    setSelected(id);
    setNotice('');
    setError('');
    const url = new URL(window.location.href);
    if (id) url.searchParams.set('archivistProject', id);
    else url.searchParams.delete('archivistProject');
    window.history.replaceState(window.history.state, '', url);
  }

  async function act(operation: () => Promise<void>) {
    setBusy(true);
    setNotice('');
    setError('');
    try { await operation(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Something went wrong. Try again.'); }
    finally { setBusy(false); }
  }

  async function savePlan(plan: Plan) {
    await act(async () => {
      const { project: saved } = await archivistRequest<{ project: ArchivistProject }>(selected ? projectUrl(selected) : undefined, selected ? { ...plan, action: 'update' } : plan);
      setProject(saved);
      choose(saved.id);
      setListVersion(version => version + 1);
      setNotice('Project plan saved.');
    });
  }

  async function analyze(plan: Plan) {
    if (!matching || !selected) return;
    await act(async () => {
      const url = projectUrl(selected);
      if (matching.title !== plan.title || matching.brief !== plan.brief || matching.useAi !== plan.useAi || (matching.sourceAlbum || '') !== (plan.sourceAlbum || '')) {
        const { project: saved } = await archivistRequest<{ project: ArchivistProject }>(url, { ...plan, action: 'update' });
        setProject(saved);
      }
      try {
        const { project: analyzed } = await archivistRequest<{ project: ArchivistProject }>(url, { action: 'analyze' });
        setProject(analyzed);
      } catch (reason) {
        setDetailVersion(version => version + 1);
        throw reason;
      } finally {
        setListVersion(version => version + 1);
      }
    });
  }

  return <div className="space-y-4">
    {projects.length > 0 && <button type="button" className={secondary} disabled={busy} onClick={() => choose(null)}><Plus size={16} aria-hidden="true" /> New project</button>}
    {error && <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#d3819f] bg-[#43162c] px-4 py-3 text-sm text-[#ffebf2]">{error}<button type="button" className="underline underline-offset-4" onClick={() => { setError(''); setListVersion(version => version + 1); setDetailVersion(version => version + 1); }}>Refresh projects</button></div>}
    {notice && <p role="status" className="rounded-xl border border-[#e2bd7d]/30 bg-[#201631] px-4 py-3 text-sm text-[#f9e7c4]">{notice}</p>}
    <div className={`grid items-start gap-5 ${projects.length > 0 ? 'lg:grid-cols-[225px_minmax(0,1fr)]' : ''}`}>
      {projects.length > 0 && <nav aria-label="Saved projects" className={`${panel} p-3 sm:p-4`}>
        <h2 className="px-2 py-1.5 text-base font-semibold text-[#f7e3b7]">Projects</h2>
        <ul className="mt-1 space-y-1">
          {projects.map(item => <li key={item.id}><button type="button" aria-current={item.id === selected ? 'true' : undefined} onClick={() => choose(item.id)} disabled={busy} className="block min-h-11 w-full rounded-lg border border-transparent px-3 py-2 text-left hover:bg-[#302341] aria-[current=true]:border-[#e2bd7d]/50 aria-[current=true]:bg-[#302341]">
            <span className="block break-words text-sm font-semibold text-[#fff0d7]">{item.title}</span><span className="mt-1 block text-xs text-[#d4c1e3]">{statusLabels[item.status]}</span>
          </button></li>)}
        </ul>
      </nav>}
      <div className="min-w-0">
        {(listLoading && selected === undefined) || (selected && !matching && detailLoading) ? <p className={`${panel} p-6 text-[#eadcf1]`} role="status"><Loader2 size={17} className="mr-2 inline animate-spin" aria-hidden="true" /> Loading your projects…</p> : null}
        {selected === null && <ProjectBriefForm busy={busy} sourceCount={sourceCount} sourceAlbums={sourceAlbums} aiAvailable={aiAvailable} onSave={savePlan} onAnalyze={analyze} onAddFiles={onAddFiles} onOpenImports={onOpenImports} onRefresh={() => setListVersion(version => version + 1)} />}
        {status === 'draft' && matching && <div key={matching.id}><ProjectBriefForm plan={matching} busy={busy} sourceCount={sourceCount} sourceAlbums={sourceAlbums} aiAvailable={aiAvailable} onSave={savePlan} onAnalyze={analyze} onAddFiles={onAddFiles} onOpenImports={onOpenImports} onRefresh={() => setListVersion(version => version + 1)} /></div>}
        {(status === 'analyzing' || (status === 'draft' && busy)) && <div className={`${panel} mt-3 flex items-center gap-3 p-5 text-sm text-[#f3e1f5]`} role="status"><Loader2 size={18} className="shrink-0 animate-spin text-[#f3d797]" aria-hidden="true" />{status === 'analyzing' ? 'The Archivist is preparing your album suggestions.' : 'Working on your project…'}</div>}
        {status === 'review' && matching?.proposal && <section className={`${panel} p-5 sm:p-7`}>
          <h2 className="break-words text-2xl font-semibold text-[#f7e3b7]">Review {matching.title}</h2>
          <p className="mt-2 text-sm leading-6 text-[#decce9]">{matching.proposal.sourceCount.toLocaleString()} items grouped into {matching.proposal.groups.length} {matching.proposal.groups.length === 1 ? 'album' : 'albums'}{matching.proposal.method === 'ai' ? ' with AI suggestions.' : ' using dates and existing album information.'}</p>
          {matching.useAi && matching.proposal.method === 'rules' && <p className="mt-1 text-sm text-[#f3d797]">AI suggestions weren’t available for this run.</p>}
          {matching.proposal.sourceTotal > matching.proposal.sourceCount && <p className="mt-1 text-sm text-[#f3d797]">This project covers {matching.proposal.sourceCount.toLocaleString()} of {matching.proposal.sourceTotal.toLocaleString()} items. Start a project for a smaller source album to review additional items.</p>}
          {matching.proposal.possibleDuplicateCount > 0 && <p className="mt-1 text-sm text-[#f3d797]">{matching.proposal.possibleDuplicateCount} possible {matching.proposal.possibleDuplicateCount === 1 ? 'duplicate' : 'duplicates'} kept for review.</p>}
          <div key={matching.id + '-review'}><AlbumCollection groups={matching.proposal.groups} review busy={busy} onApprove={groups => act(async () => {
            const { project: approved } = await archivistRequest<{ project: ArchivistProject }>(projectUrl(matching.id), { action: 'approve', groups });
            setProject(approved);
            setListVersion(version => version + 1);
            setNotice('Your collection is saved in My Collections.');
          })} /></div>
        </section>}
        {status === 'approved' && matching?.approvedGroups && <section className={`${panel} p-5 sm:p-7`}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0"><p className="flex items-center gap-2 text-sm font-semibold text-[#f4d99b]"><Check size={16} aria-hidden="true" /> Collection ready</p><h2 className="mt-2 break-words text-2xl font-semibold text-[#fff0d7]">{matching.title}</h2></div>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => downloadInventory(matching.title, matching.approvedGroups ?? [])} className={secondary}><Download size={16} aria-hidden="true" /> Download inventory (CSV)</button>
              <button type="button" onClick={onOpenCollections} className={secondary}><FolderOpen size={16} aria-hidden="true" /> My Collections</button>
            </div>
          </div>
          <div key={matching.id + '-approved'}><AlbumCollection groups={matching.approvedGroups} review={false} busy={false} onApprove={async () => {}} /></div>
        </section>}
        {selected && !matching && !detailLoading && <button type="button" onClick={() => choose(null)} className={secondary}><ArrowLeft size={16} aria-hidden="true" /> Start another project</button>}
      </div>
    </div>
  </div>;
}
