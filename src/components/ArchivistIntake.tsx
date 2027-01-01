import { useEffect, useRef, useState, type DragEvent } from 'react';
import { ArrowLeft, ArrowRight, Check, ChevronLeft, ChevronRight, CloudUpload, FileText, FolderOpen, Image, Loader2, LockKeyhole, Trash2 } from 'lucide-react';
import { formatIntakeBytes, fromDrop, fromFilePicker, intakeFileKey, type IntakeDeviceFile } from '../lib/intakeDeviceFiles';
import { IntakeRequestError, intakeProjectRoute, intakeRequest, intakeRoute, intakeWrite, uploadIntakeFiles, type IntakeInventory, type IntakeItem, type IntakeItemState, type IntakeList, type IntakeProject, type IntakeSave } from '../lib/intakeClient';

const panel = 'rounded-2xl border border-[#d6ad70]/30 bg-[#1b122b]/95 p-5 sm:p-7';
const primary = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-[#f1d188] px-4 py-2.5 text-sm font-bold text-[#201326] hover:bg-[#f8dfa3] focus-visible:outline-offset-4 disabled:cursor-not-allowed disabled:opacity-55';
const secondary = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-lg border border-[#e2bd7d]/40 bg-[#211731] px-4 py-2.5 text-sm font-semibold text-[#fae4ba] hover:bg-[#312041] focus-visible:outline-offset-4 disabled:cursor-not-allowed disabled:opacity-55';
const field = 'min-h-11 min-w-0 rounded-lg border border-[#d6ad70]/35 bg-[#100b1b] px-3 py-2.5 text-sm leading-6 text-[#fcf1e8] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#f1d188]';
const lighter = 'text-sm leading-6 text-[#e1d2eb]';
const heading = 'text-2xl font-semibold break-words text-[#f7e3b7]';
const pageSize = 12;
const projectLabels = { upload: 'Adding files', queued: 'Waiting to sort', processing: 'Sorting files', review: 'Ready for review', deleting: 'Deleting', deleted: 'Deleted' };
const itemLabels: Record<IntakeItemState, string> = { upload: 'Needs upload', ready: 'Received', done: 'Ready for review', duplicate: 'Exact duplicate', excluded: 'Excluded', error: 'Needs attention' };
const reviewIssues = [
  { state: 'duplicate', label: 'Exact duplicates' },
  { state: 'excluded', label: 'Excluded files' },
  { state: 'error', label: 'Needs attention' },
] as const;
const dateSources: Record<string, string> = { takeout: 'Google Takeout metadata', exif: 'Original photo metadata', filename: 'Date in the file name' };
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
const formatDate = (date?: string | null) => date && Number.isFinite(Date.parse(date)) ? dateFormat.format(new Date(date)) : '';
const formatCount = (value: number) => value.toLocaleString();
const running = (project?: IntakeProject) => project?.state === 'queued' || project?.state === 'processing' || project?.state === 'deleting';
const saving = (save?: IntakeSave | null) => save?.state === 'queued' || save?.state === 'copying' || save?.state === 'deleting';
const findError = (error: unknown) => error instanceof Error ? error.message : 'This step could not be completed. Try again.';
type SaveChange = { action: 'save'; albums: string[] } | { action: 'retry-save' | 'cancel-save' };

function IntakeUploadPanel({ project, limits, busy, create, refresh, sort, onSending }: {
  project?: IntakeProject;
  limits: IntakeList['limits'];
  busy: boolean;
  create: (title: string, useAi: boolean, signal: AbortSignal) => Promise<IntakeProject>;
  refresh: () => void;
  sort: () => void;
  onSending: (sending: boolean) => void;
}) {
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const zipInput = useRef<HTMLInputElement>(null);
  const transfer = useRef<AbortController | null>(null);
  const [title, setTitle] = useState('');
  const [useAi, setUseAi] = useState(false);
  const [listening, setListening] = useState(false);
  const [over, setOver] = useState(false);
  const [selected, setSelected] = useState<IntakeDeviceFile[]>([]);
  const [progress, setProgress] = useState<{ bytes: number; files: number }>();
  const [failure, setFailure] = useState('');
  const [failures, setFailures] = useState<{ input: IntakeDeviceFile; reason: string }[]>([]);
  const [notice, setNotice] = useState('');
  const selectedBytes = selected.reduce((total, { file }) => total + file.size, 0);
  const pending = project?.counts.upload || 0;
  const locked = busy || listening || Boolean(progress);

  useEffect(() => {
    folderInput.current?.setAttribute('webkitdirectory', '');
    return () => transfer.current?.abort();
  }, []);

  function add(files: IntakeDeviceFile[]) {
    setNotice('');
    setFailure('');
    setFailures([]);
    setSelected(previous => Array.from(new Map([...previous, ...files.filter(({ file }) => file.size > 0)].map(file => [intakeFileKey(file), file])).values()));
    const empty = files.filter(({ file }) => file.size === 0).length;
    if (empty) setFailure(formatCount(empty) + (empty === 1 ? ' empty file was skipped.' : ' empty files were skipped.'));
  }

  async function drop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setOver(false);
    if (locked) return;
    setListening(true);
    try { add(await fromDrop(event.dataTransfer)); }
    catch (error) { setFailure(findError(error)); }
    finally { setListening(false); }
  }

  async function upload() {
    if (locked || !selected.length || transfer.current) return;
    setFailure('');
    setFailures([]);
    setNotice('');
    const control = new AbortController();
    transfer.current = control;
    setProgress({ bytes: 0, files: 0 });
    onSending(true);
    try {
      const destination = project ?? await create(title.trim() || 'My archive', useAi, control.signal);
      const failed = await uploadIntakeFiles(destination.id, selected, control.signal, (bytes, files) => {
        if (!control.signal.aborted) setProgress({ bytes, files });
      });
      setFailures(failed);
      setSelected(failed.map(entry => entry.input));
      if (!failed.length) setNotice('Transfer complete. Add more files or prepare your archive for review.');
    } catch (reason) {
      setFailure(control.signal.aborted ? 'Upload paused. Choose Resume transfer to continue.' : findError(reason));
    } finally {
      transfer.current = null;
      setProgress(undefined);
      onSending(false);
      refresh();
    }
  }

  return <section className={panel} aria-labelledby="intake-upload-title">
    <div onDragOver={event => { event.preventDefault(); if (!locked) setOver(true); }} onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false); }} onDrop={event => void drop(event)} className={'rounded-xl border border-dashed px-4 py-7 text-center sm:px-6 sm:py-9 ' + (over ? 'border-[#f5d68f] bg-[#342543]' : 'border-[#dfb260]/55 bg-[#120b21]')}>
      <CloudUpload size={30} aria-hidden="true" className="mx-auto mb-3 text-[#f1d188]" />
      <h2 id="intake-upload-title" className={heading}>Drop files and folders here</h2>
      <p className={lighter + ' mt-2'}>Photos, videos, documents, and Google Takeout ZIPs</p>
      <div className="mt-5 flex flex-wrap justify-center gap-2">
        <button className={selected.length || project?.counts.ready ? secondary : primary} type="button" disabled={locked} onClick={() => fileInput.current?.click()}>Choose files</button>
        <button className={secondary} type="button" disabled={locked} onClick={() => folderInput.current?.click()}><FolderOpen size={17} aria-hidden="true" /> Choose a folder</button>
      </div>
      {([['Choose intake files', fileInput], ['Choose intake folder', folderInput], ['Choose Google Takeout ZIP files', zipInput]] as const).map(([label, ref]) =>
        <input key={label} aria-label={label} hidden type="file" multiple ref={ref} accept={ref === zipInput ? '.zip,application/zip' : undefined} onChange={event => {
          if (event.currentTarget.files) add(fromFilePicker(event.currentTarget.files));
          event.currentTarget.value = '';
        }} />)}
      <details className={lighter + ' mx-auto mt-4 max-w-lg'}>
        <summary className="cursor-pointer font-semibold text-[#f4d592]">Import from Google Photos</summary>
        <p className="mt-2">Download your Google Photos export and add all its ZIP parts together. Leave them zipped so the Archivist can read dates and album details.</p>
        <div className="mt-3 flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
          <button className={secondary} type="button" disabled={locked} onClick={() => zipInput.current?.click()}>Choose Takeout ZIPs</button>
          <a href="https://takeout.google.com/" target="_blank" rel="noreferrer" className="inline-block text-[#f4d592] underline underline-offset-4">Open Google Takeout</a>
        </div>
      </details>
    </div>
    {!project && <details className={lighter + ' mt-4'}>
      <summary className="cursor-pointer font-semibold text-[#f4d592]">Archive options</summary>
      <div className="mt-3 grid max-w-lg gap-4">
        <label className="grid gap-2 font-semibold text-[#fff0d7]">Archive name<input className={field} value={title} onChange={event => setTitle(event.target.value)} maxLength={100} placeholder="My archive" disabled={locked} /></label>
        <label className="flex items-start gap-3 text-[#fff0d7]">
          <input className="mt-1 size-4 shrink-0 accent-[#f1d188]" type="checkbox" checked={useAi} onChange={event => setUseAi(event.target.checked)} disabled={locked} />
          <span>Suggest photo captions with Gemini<span className="mt-1 block text-[#e1d2eb]">Optional. Aeterna shares selected small photo previews with Google.</span></span>
        </label>
      </div>
    </details>}
    <p className={lighter + ' mt-3'}>Up to {formatIntakeBytes(limits.bytes)} and {formatCount(limits.files)} files per archive.</p>
    {listening && <p className={lighter + ' mt-3'} role="status">Reading the selected folder…</p>}
    {pending > 0 && <p className={lighter + ' mt-4'}>{formatCount(pending)} {pending === 1 ? 'file needs' : 'files need'} to finish transferring. If you reopened this project, select the same files or folder to resume from the saved parts.</p>}
    {project && pending > 0 && !progress && <UnfinishedTransfers project={project} busy={locked} refresh={refresh} />}
    {progress && <div className="mt-4 space-y-2">
      <label htmlFor="intake-transfer" className={lighter}>Transferring {formatCount(progress.files)} of {formatCount(selected.length)} files</label>
      <progress id="intake-transfer" className="block h-3 w-full accent-[#f1d188]" value={Math.min(progress.bytes, selectedBytes)} max={selectedBytes || 1} />
      <p className={lighter}>Keep this tab open while your device is sending files.</p>
    </div>}
    {failure && <p className="mt-4 break-words text-sm text-[#ffccd9]" role="alert">{failure}</p>}
    {failures.length > 0 && <div className="mt-4 space-y-2 text-sm text-[#ffccd9]" role="alert">
      <p>{formatCount(failures.length)} {failures.length === 1 ? 'file needs' : 'files need'} another try.</p>
      <ul className="list-disc space-y-1 pl-5">{failures.slice(0, 6).map(({ input, reason }) => <li className="break-words" key={intakeFileKey(input)}>{input.path} · {reason}</li>)}</ul>
    </div>}
    {notice && <p className={lighter + ' mt-4'} role="status">{notice}</p>}
    {(selected.length > 0 || !!project?.counts.ready) && <div className="mt-5 flex flex-wrap items-center gap-2.5">
      {selected.length > 0 && <span className={lighter}>{formatCount(selected.length)} selected · {formatIntakeBytes(selectedBytes)}</span>}
      {progress
        ? <button className={secondary} type="button" onClick={() => transfer.current?.abort()}>Pause transfer</button>
        : selected.length > 0
          ? <><button className={primary} disabled={locked} type="button" onClick={() => void upload()}>{pending > 0 ? 'Resume transfer' : 'Transfer selected files'}</button>
            <button className={secondary} disabled={locked} type="button" onClick={() => { setSelected([]); setFailures([]); setFailure(''); }}>Clear selection</button></>
          : null}
      {project && !!project.counts.ready && <button className={selected.length ? secondary : primary} type="button" disabled={locked || selected.length > 0 || pending > 0} onClick={sort}>Prepare for review <ArrowRight size={16} aria-hidden="true" /></button>}
    </div>}
  </section>;
}

function UnfinishedTransfers({ project, busy, refresh }: { project: IntakeProject; busy: boolean; refresh: () => void }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<IntakeItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [version, setVersion] = useState(0);
  const [working, setWorking] = useState('');
  const [error, setError] = useState('');
  const base = intakeProjectRoute(project.id);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    intakeRequest<IntakeInventory>(base + '?status=upload&limit=12&offset=' + String(page * 12), { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        if (!result.items.length && page > 0) setPage(page - 1);
        setItems(result.items);
        setTotal(result.total);
      })
      .catch(reason => { if (!controller.signal.aborted) setError(findError(reason)); });
    return () => controller.abort();
  }, [base, open, page, version]);

  async function remove(item: IntakeItem) {
    setWorking(item.id);
    setError('');
    try {
      await intakeWrite(base + '/files/' + encodeURIComponent(item.id), 'POST', { action: 'discard' });
      setVersion(number => number + 1);
      refresh();
    } catch (reason) {
      setError(findError(reason));
    } finally {
      setWorking('');
    }
  }

  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)} className={lighter + ' mt-2'}>
    <summary className="cursor-pointer font-semibold text-[#f4d592]">See unfinished transfers</summary>
    {error && <p className="mt-2 text-[#ffccd9]" role="alert">{error}</p>}
    <ul className="mt-2 space-y-2">{items.map(item => <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#d6ad70]/25 p-2.5">
      <span className="min-w-0 break-all">{item.path} · {formatIntakeBytes(item.size)}</span>
      <button type="button" className={secondary} disabled={busy || Boolean(working)} onClick={() => void remove(item)} aria-label={`Remove unfinished transfer for ${item.path}`}>Remove</button>
    </li>)}</ul>
    {total > 12 && <div className="mt-2 flex flex-wrap items-center gap-2">
      <button className={secondary} type="button" disabled={page === 0 || Boolean(working)} onClick={() => setPage(page - 1)}>Previous transfers</button>
      <button className={secondary} type="button" disabled={(page + 1) * 12 >= total || Boolean(working)} onClick={() => setPage(page + 1)}>Next transfers</button>
    </div>}
  </details>;
}

function ItemTile({ project, item }: { project: string; item: IntakeItem }) {
  const [loadFailed, setLoadFailed] = useState(false);
  const title = item.title || item.path.split('/').at(-1) || item.path;
  return <article className="h-full min-w-0 overflow-hidden rounded-xl border border-[#d6ad70]/30 bg-[#160f23]">
    <div className="flex aspect-[4/3] items-center justify-center bg-[#302541] text-[#d9c2eb]">
      {item.thumbnail && !loadFailed ? <img src={intakeProjectRoute(project) + '/preview/' + encodeURIComponent(item.id)} className="size-full object-cover" loading="lazy" alt={title} onError={() => setLoadFailed(true)} /> : item.state === 'done' ? <Image size={25} aria-hidden="true" /> : <FileText size={25} aria-hidden="true" />}
    </div>
    <div className="space-y-2 px-3 py-3 sm:px-4">
      {item.aiCaption && item.caption && <p className="text-xs font-semibold text-[#f9dea8]">Suggested caption</p>}
      <p className="break-words text-sm font-medium leading-6 text-[#fff0d7]">{item.caption || title}</p>
      {item.state !== 'done' && <p className="text-xs text-[#f9dea8]">{itemLabels[item.state]}</p>}
      {item.date && <p className="text-xs text-[#d4c2e2]">{formatDate(item.date) || item.date}</p>}
      {item.note && <p className="break-words text-xs leading-5 text-[#ead0e2]">{item.note}</p>}
      <details className="text-xs text-[#d4c2e2]"><summary className="cursor-pointer">Source file</summary><p className="mt-1 break-all">{item.path}</p><p>{formatIntakeBytes(item.size)}</p>{item.dateSource && dateSources[item.dateSource] && <p>{dateSources[item.dateSource]}</p>}</details>
    </div>
  </article>;
}

function AlbumSaveStatus({ save, busy, error, change }: {
  save: IntakeSave;
  busy: boolean;
  error: string;
  change: (input: SaveChange) => void;
}) {
  if (save.state === 'complete') {
    return <section className="mt-4 rounded-xl border border-[#92cbb6]/40 bg-[#18243a] p-4 sm:p-5" aria-labelledby="intake-save-heading">
      <h3 id="intake-save-heading" className="flex items-center gap-2 font-semibold text-[#e8fff1]"><Check size={18} aria-hidden="true" className="text-[#9ddac6]" /> Collection saved</h3>
      <p className={lighter + ' mt-2'}>{formatCount(save.items)} {save.items === 1 ? 'file is' : 'files are'} in My Collections.</p>
      <a href={'/?intakeCollection=' + encodeURIComponent(save.collectionId) + '#collections'} className={secondary + ' mt-3'}>Open saved collection <ArrowRight size={16} aria-hidden="true" /></a>
    </section>;
  }

  const removing = save.state === 'deleting';
  const failed = save.state === 'failed';
  return <section className="mt-4 rounded-xl border border-[#d6ad70]/35 bg-[#160f23] p-4 sm:p-5" aria-labelledby="intake-save-heading">
    <h3 id="intake-save-heading" className="font-semibold text-[#fff0d7]">{removing ? 'Canceling save' : failed ? 'Save needs attention' : 'Saving your collection'}</h3>
    {error && <p className="mt-2 text-sm text-[#ffccd9]" role="alert">{error}</p>}
    {removing ? <p className={lighter + ' mt-2'} role="status">Removing the copies created by this save. Your temporary import is still available.</p> : <>
      <div className="mt-2">
        <label htmlFor="intake-save-progress" className={lighter}>{formatCount(save.copied)} of {formatCount(save.items)} files saved</label>
        <progress id="intake-save-progress" className="mt-2 block h-3 w-full accent-[#f1d188]" value={save.copied} max={save.items || 1} />
      </div>
      {failed && <p className={lighter + ' mt-3'} role="status">{save.error || 'The save paused. Retry with the same albums or cancel to change the selection.'}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        {failed && <button type="button" className={primary} disabled={busy} onClick={() => change({ action: 'retry-save' })}>Retry save</button>}
        <button type="button" className={secondary} disabled={busy} onClick={() => change({ action: 'cancel-save' })}>Cancel save</button>
      </div>
    </>}
  </section>;
}

function IntakeReview({ project, inventory, album, status, page, update, loading, busy, saveError, saveChange, clearSaveError }: {
  project: IntakeProject;
  inventory?: IntakeInventory;
  album: string;
  status: string;
  page: number;
  update: (album: string, state: string, page: number) => void;
  loading: boolean;
  busy: boolean;
  saveError: string;
  saveChange: (input: SaveChange) => void;
  clearSaveError: () => void;
}) {
  const [approved, setApproved] = useState<Set<string>>(() => new Set());
  const albums = inventory?.albums || [];
  const albumView = status === 'done';
  const current = albums.find(group => group.name === album) ?? albums[0];
  const shownIssue = reviewIssues.find(issue => issue.state === status);
  const issues = reviewIssues.filter(issue => project.counts[issue.state]);
  const selected = albums.filter(group => approved.has(group.name));
  const approvedFiles = selected.reduce((total, group) => total + group.count, 0);
  const canApprove = project.save === null && Boolean(albums.length);
  const pages = Math.ceil((inventory?.total || 0) / pageSize);
  const currentApproved = Boolean(current && approved.has(current.name));

  function toggleAlbum(name: string) {
    clearSaveError();
    setApproved(previous => {
      const next = new Set(previous);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  return <section className={panel} aria-labelledby="intake-review-title">
    <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
      <div>
        <h2 className={heading} id="intake-review-title">Your albums</h2>
        {!!albums.length && <p className={lighter + ' mt-1'}>{formatCount(albums.length)} {albums.length === 1 ? 'album' : 'albums'} to review</p>}
      </div>
      {canApprove && <div className="flex flex-wrap items-center gap-2 max-sm:w-full">
        {albums.length > 1 && <button type="button" className={secondary + ' max-sm:px-2'} disabled={busy || selected.length === albums.length} onClick={() => {
          setApproved(new Set(albums.map(group => group.name)));
          clearSaveError();
        }}>Approve all albums</button>}
        <button type="button" className={primary + ' max-sm:px-2'} disabled={busy || !selected.length} onClick={() => saveChange({ action: 'save', albums: selected.map(group => group.name) })}>Save approved albums <ArrowRight size={16} className="hidden sm:block" aria-hidden="true" /></button>
      </div>}
    </div>
    {canApprove && <p className={lighter + ' mt-2'} role="status">{selected.length
      ? formatCount(selected.length) + (selected.length === 1 ? ' album' : ' albums') + ' approved · ' + formatCount(approvedFiles) + (approvedFiles === 1 ? ' file' : ' files') + ' to save'
      : 'Approve the albums you want to save to My Collections.'}</p>}
    {!project.save && saveError && <p className="mt-3 text-sm text-[#ffccd9]" role="alert">{saveError}</p>}
    {project.save && <AlbumSaveStatus save={project.save} busy={busy} error={saveError} change={saveChange} />}
    {project.aiStatus === 'unavailable' && <p className="mt-3 text-sm text-[#f9dea8]">AI captions were unavailable. Captions from your files are shown where available.</p>}
    {project.aiStatus === 'partial' && <p className="mt-3 text-sm text-[#f9dea8]">The Archivist suggested captions for some of the photos.</p>}
    {(albums.length > 1 || issues.length > 0) && <div className={'mt-4 grid items-end gap-3 border-t border-[#d6ad70]/25 pt-4 sm:flex sm:flex-wrap ' + (albums.length > 1 && issues.length > 0 ? 'grid-cols-2' : '')}>
      {albums.length > 1 && <label className="grid w-full max-w-xs min-w-0 gap-1 text-sm text-[#fff0d7]">Album
        <select className={field} value={current?.name || ''} onChange={event => update(event.target.value, 'done', 0)}>
          {albums.map(group => <option key={group.name} value={group.name}>{approved.has(group.name) ? '✓ ' : ''}{group.name} · {formatCount(group.count)}</option>)}
        </select>
      </label>}
      {issues.length > 0 && <label className="grid w-full max-w-xs min-w-0 gap-1 text-sm text-[#fff0d7]">Show
        <select className={field} value={status} onChange={event => update(current?.name || '', event.target.value, 0)}>
          <option value="done">Album files</option>
          {issues.map(issue => <option key={issue.state} value={issue.state}>{issue.label} · {formatCount(project.counts[issue.state] || 0)}</option>)}
        </select>
      </label>}
    </div>}
    {(albumView ? current : shownIssue) && <div className="mt-4 flex items-center justify-between gap-3">
      <div className="min-w-0 flex-1">
        <h3 className="break-words text-xl font-semibold text-[#fff0d7]">{albumView ? current?.name : shownIssue?.label}</h3>
        {albumView && current && <p className={lighter}>{formatCount(current.count)} {current.count === 1 ? 'file' : 'files'}</p>}
      </div>
      {albumView && current && canApprove && <button type="button" className={secondary + ' shrink-0 max-sm:px-2 aria-pressed:border-[#9ddac6] aria-pressed:text-[#b7eedc]'} disabled={busy} aria-pressed={currentApproved} title={currentApproved ? 'Remove approval for this album' : undefined} onClick={() => toggleAlbum(current.name)}>
        <Check size={17} aria-hidden="true" /> {currentApproved ? 'Album approved' : 'Approve album'}
      </button>}
    </div>}
    {loading ? <p className={lighter + ' mt-4'} role="status">Loading your files…</p> : inventory?.items.length ? <ul className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
      {inventory.items.map(item => <li className="min-w-0" key={item.id}><ItemTile project={project.id} item={item} /></li>)}
    </ul> : <p className={lighter + ' mt-4'}>{albumView ? 'No album files are ready for review.' : 'No files in this category.'}</p>}
    {pages > 1 && <div className="mt-5 flex flex-wrap items-center justify-between gap-2" aria-label="File pages" role="group">
      <button className={secondary} type="button" disabled={page === 0 || loading} onClick={() => update(album, status, page - 1)}><ChevronLeft size={16} aria-hidden="true" /> Previous</button>
      <span role="status" className={lighter}>Page {page + 1} of {pages}</span>
      <button className={secondary} type="button" disabled={page + 1 >= pages || loading} onClick={() => update(album, status, page + 1)}>Next <ChevronRight size={16} aria-hidden="true" /></button>
    </div>}
  </section>;
}

function ProjectSummary({ project, busy, action }: { project: IntakeProject; busy: boolean; action: (action: 'delete' | 'extend') => void }) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const expire = formatDate(project.expiresAt);
  return <aside className={panel} aria-label="Import summary">
    <h2 className={heading}>Import summary</h2>
    <p className="mt-2 text-sm text-[#f5d594]">{projectLabels[project.state]}</p>
    <dl className="mt-3 space-y-2 text-sm">
      <div className="flex justify-between gap-3"><dt className="text-[#dbcce5]">Source files</dt><dd className="text-[#fff0d7]">{formatCount(project.files)}</dd></div>
      <div className="flex justify-between gap-3"><dt className="text-[#dbcce5]">Source size</dt><dd className="text-[#fff0d7]">{formatIntakeBytes(project.bytes)}</dd></div>
      {Object.entries(itemLabels).map(([state, label]) => {
        const count = project.counts[state as IntakeItemState];
        if (!count) return null;
        return <div key={state} className="flex justify-between gap-3"><dt className="text-[#dbcce5]">{label}</dt><dd className="text-[#fff0d7]">{formatCount(count)}</dd></div>;
      })}
    </dl>
    {expire && <p className={lighter + ' mt-4'}>Temporary copies are available until {expire}.</p>}
    <p className={lighter + ' mt-4 flex items-start gap-2'}><LockKeyhole size={16} aria-hidden="true" className="mt-1 shrink-0 text-[#9ddac6]" /> This private import is for review. Files remain outside permanent storage.</p>
    {project.state !== 'deleting' && project.state !== 'deleted' && <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-[#d6ad70]/25 pt-4">
      {project.state === 'review' && !project.extended && <button className={secondary} type="button" disabled={busy} onClick={() => action('extend')}>Extend review</button>}
      {!confirmDelete
        ? <button className={secondary} type="button" disabled={busy} onClick={() => setConfirmDelete(true)}><Trash2 size={15} aria-hidden="true" /> Delete import</button>
        : <div className="w-full">
          <p className={lighter}>{project.save?.state === 'complete' ? 'Delete this import and its temporary copies? Your saved collection will stay in My Collections.' : 'Delete this project and its temporary copies?'}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button className={secondary} type="button" disabled={busy} onClick={() => action('delete')}>Delete temporary copies</button>
            <button className={secondary} type="button" disabled={busy} onClick={() => setConfirmDelete(false)}>Cancel</button>
          </div>
        </div>}
    </div>}
  </aside>;
}

function selectedFromLocation() {
  return new URLSearchParams(window.location.search).get('intake');
}

export function ArchivistIntake({ options, onBack }: { options: IntakeList; onBack: () => void }) {
  const [list, setList] = useState(options.projects);
  const [selected, setSelected] = useState(() => {
    const requested = selectedFromLocation();
    if (requested && requested !== 'new') return requested;
    return options.projects.find(project => project.state !== 'deleted')?.id || '';
  });
  const [inventory, setInventory] = useState<IntakeInventory>();
  const [album, setAlbum] = useState('');
  const [status, setStatus] = useState('done');
  const [page, setPage] = useState(0);
  const [version, setVersion] = useState(0);
  const [uploadVersion, setUploadVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(Boolean(selected));
  const [error, setError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [notice, setNotice] = useState('');
  const project = inventory?.project.id === selected ? inventory.project : list.find(item => item.id === selected);
  const state = project?.state;
  const adding = !selected || state === 'upload';
  const liveImports = list.filter(item => item.state !== 'deleted');

  useEffect(() => {
    if (!selected) return;
    const control = new AbortController();
    let timer = 0;
    const query = new URLSearchParams({ offset: String(page * pageSize), limit: String(pageSize) });
    if (album && status === 'done') query.set('album', album);
    if (status && state === 'review') query.set('status', status);
    async function fetchInventory() {
      try {
        const result = await intakeRequest<IntakeInventory>(intakeProjectRoute(selected) + '?' + query.toString(), { signal: control.signal });
        if (control.signal.aborted) return;
        setInventory(result);
        setList(previous => [result.project, ...previous.filter(item => item.id !== result.project.id)]);
        if (result.project.state === 'review') {
          if (status === 'done' && !album && result.albums.length > 1) {
            setAlbum(result.albums[0].name);
            setLoading(true);
            return;
          }
          if (state !== 'review') {
            setLoading(true);
            return;
          }
        }
        setLoading(false);
        if (running(result.project) || saving(result.project.save)) timer = window.setTimeout(() => void fetchInventory(), 2500);
      } catch (error) {
        if (control.signal.aborted) return;
        if (error instanceof IntakeRequestError && error.status === 404 && state === 'deleting') {
          setList(previous => previous.filter(item => item.id !== selected));
          choose('');
          setNotice('Temporary import deleted.');
          return;
        }
        setError(findError(error));
        setLoading(false);
      }
    }
    void fetchInventory();
    return () => { control.abort(); window.clearTimeout(timer); };
  }, [album, page, selected, state, status, version]);

  function choose(id: string) {
    setSelected(id);
    setInventory(undefined);
    setAlbum('');
    setStatus('done');
    setPage(0);
    setNotice('');
    setError('');
    setSaveError('');
    setLoading(Boolean(id));
    const url = new URL(window.location.href);
    url.searchParams.set('intake', id || 'new');
    window.history.replaceState(window.history.state, '', url);
  }

  useEffect(() => {
    if (!selected) return;
    const url = new URL(window.location.href);
    if (url.searchParams.get('intake') === selected) return;
    url.searchParams.set('intake', selected);
    window.history.replaceState(window.history.state, '', url);
  }, [selected]);

  function switchImport(id: string) {
    if (id === selected) return;
    setUploadVersion(current => current + 1);
    choose(id);
  }

  async function create(title: string, useAi: boolean, signal: AbortSignal) {
    const { project } = await intakeWrite<{ project: IntakeProject }>(intakeRoute, 'POST', { title, useAi }, signal);
    signal.throwIfAborted();
    setList(previous => [project, ...previous.filter(item => item.id !== project.id)]);
    choose(project.id);
    return project;
  }

  async function act(operation: () => Promise<void>, report = setError) {
    if (busy) return;
    setBusy(true);
    report('');
    setNotice('');
    try { await operation(); }
    catch (error) { report(findError(error)); }
    finally { setBusy(false); }
  }

  function update(album: string, status: string, page: number) {
    setAlbum(album);
    setStatus(status);
    setPage(page);
    setLoading(true);
  }

  async function change(action: 'sort' | 'delete' | 'extend') {
    if (!project) return;
    await act(async () => {
      const { project: changed } = await intakeWrite<{ project: IntakeProject }>(intakeProjectRoute(project.id), 'PATCH', { action });
      setList(previous => previous.map(item => item.id === changed.id ? changed : item));
      setInventory(current => current ? { ...current, project: changed } : undefined);
      setVersion(value => value + 1);
      if (action === 'extend') setNotice('Review period extended.');
      if (changed.state === 'deleted') { choose(''); setNotice('Temporary import deleted.'); }
    });
  }

  async function changeSave(input: SaveChange) {
    if (!project) return;
    await act(async () => {
      const { project: changed } = await intakeWrite<{ project: IntakeProject }>(intakeProjectRoute(project.id), 'PATCH', input);
      setList(previous => previous.map(item => item.id === changed.id ? changed : item));
      setInventory(current => current ? { ...current, project: changed } : undefined);
      setVersion(value => value + 1);
    }, setSaveError);
  }

  return <div className={`mx-auto ${adding ? 'max-w-4xl' : 'max-w-6xl'} space-y-5 pb-12`}>
    <header className="rounded-2xl border border-[#dbbd87]/35 bg-[#171025] bg-[linear-gradient(90deg,#171025_0%,#171025ed_46%,#17102555_100%),url('/aeterna-vault-hero-export.jpg')] bg-cover bg-center p-5 sm:px-8 sm:py-6">
      <button type="button" disabled={sending} className="inline-flex min-h-10 items-center gap-2 text-sm font-semibold text-[#fae4ba] hover:underline disabled:opacity-55" onClick={onBack}><ArrowLeft size={16} aria-hidden="true" /> My Archivist</button>
      <h1 className={'mt-2 break-words font-semibold text-[#fce9bf] sm:text-4xl ' + (adding ? 'text-3xl' : 'text-2xl')}>{adding ? 'Add files' : 'Review your archive'}</h1>
      {project && <p className="mt-2 max-w-xl break-words text-sm leading-6 text-[#f2e4f6]">{project.title}</p>}
    </header>
    {error && <div className={panel + ' flex flex-wrap justify-between gap-3 text-sm text-[#ffccd9]'} role="alert">
      <p className="break-words">{error}</p><button type="button" className={secondary} onClick={() => { setError(''); setVersion(value => value + 1); }}>Refresh</button>
    </div>}
    {notice && <p className={lighter} role="status">{notice}</p>}
    {adding && <div key={uploadVersion}><IntakeUploadPanel project={project} limits={options.limits} busy={busy} create={create} refresh={() => setVersion(value => value + 1)} sort={() => void change('sort')} onSending={setSending} /></div>}
    {selected && !project && loading && <p role="status" className={lighter}>Loading the project…</p>}
    {!adding && project && <div key={project.id} className="min-w-0 space-y-5">
      {running(project) && <section className={panel}>
        <h2 className={heading}><Loader2 size={21} aria-hidden="true" className="mr-2 inline animate-spin align-[-3px]" />{projectLabels[project.state]}</h2>
        <p className={lighter + ' mt-3'} role="status">{project.state === 'deleting' ? 'Your temporary copies are being removed.' : 'You can leave this page while the Archivist prepares your review.'}</p>
      </section>}
      {project.state === 'review' && <IntakeReview project={project} inventory={inventory} album={album} status={status} page={page} update={update} loading={loading} busy={busy} saveError={saveError} saveChange={input => void changeSave(input)} clearSaveError={() => setSaveError('')} />}
      {project.state === 'deleted' && <p className={panel + ' ' + lighter} role="status">This temporary import has been deleted.</p>}
      {project.state !== 'deleted' && <details className="rounded-xl border border-[#d6ad70]/25 bg-[#1b122b]/95 px-4 py-3 text-sm text-[#fff0d7]">
        <summary className="cursor-pointer font-semibold text-[#f4d592]">Import details</summary>
        <div className="mt-4"><ProjectSummary project={project} busy={busy || saving(project.save)} action={action => void change(action)} /></div>
      </details>}
    </div>}
    {(liveImports.length > 1 || (adding && project)) && <details className="rounded-xl border border-[#d6ad70]/25 bg-[#1b122b]/95 px-4 py-3 text-sm text-[#fff0d7]">
      <summary className="cursor-pointer font-semibold text-[#f4d592]">Manage imports</summary>
      {liveImports.length > 1 && <label className="mt-3 grid min-w-0 max-w-full gap-1">Your imports
        <select className={field} value={selected} disabled={busy || sending} onChange={event => switchImport(event.target.value)}>
          {liveImports.map(item => <option key={item.id} value={item.id}>{item.title} · {projectLabels[item.state]}</option>)}
        </select>
      </label>}
      {adding && project && <div className="mt-4"><ProjectSummary project={project} busy={busy || sending} action={action => void change(action)} /></div>}
    </details>}
  </div>;
}
