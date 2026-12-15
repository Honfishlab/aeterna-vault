import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { ArchivistOrders } from './ArchivistOrders';
import { ArchiveProgress } from './ArchiveProgress';
import { PrivateBinders } from './PrivateBinders';
import type { MemoryItem } from '../types';
import { Archive, BookOpen, Download, KeyRound, Sparkles, Upload } from 'lucide-react';
import { ARCHIVIST_ACCEPT, MAX_COLLECTION_BYTES, MAX_COLLECTION_ITEMS, allowedArchiveFile, downloadBlob, fileHash, makeRecoveryPackage, makeStorybook, newRecoveryKey, photoPreview, queueRecoveryPackage, sortCollection, type ArchiveItem } from '../lib/archivist';
import { BINDER_ACCEPT, BINDER_CATEGORIES, BINDER_PROJECT, makeFamilyBinder, type BinderDetails } from '../lib/familyBinder';

const field = 'w-full rounded-xl border border-[#DFB260]/35 bg-[#120B21] p-3 text-[#FFF2A8]';
const primary = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-[#F5D77F] px-5 py-2 font-bold text-[#120B21] hover:bg-[#FFF2A8] disabled:opacity-50';
const secondary = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-[#DFB260]/40 px-4 py-2 text-[#FFF2A8] hover:bg-[#DFB260]/15 disabled:opacity-50';
const projects = [BINDER_PROJECT, 'Family photos and videos', 'My life story', 'Remembering someone'];

function archiveName(title: string) {
  return title.normalize('NFKD').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 80) || 'family-archive';
}

export function ArchivistView({ signedIn, onSignIn, memories }: { signedIn: boolean; onSignIn: () => void; memories: MemoryItem[] }) {
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const [project, setProject] = useState(projects[0]);
  const [title, setTitle] = useState('');
  const [story, setStory] = useState('');
  const [items, setItems] = useState<ArchiveItem[]>([]);
  const [phase, setPhase] = useState<'intake' | 'review' | 'delivery'>('intake');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [useAi, setUseAi] = useState(false);
  const [recoveryKey, setRecoveryKey] = useState('');
  const [keySaved, setKeySaved] = useState(false);
  const [downloaded, setDownloaded] = useState<Blob | null>(null);
  const [approvePermanent, setApprovePermanent] = useState(false);
  const [receipt, setReceipt] = useState('');
  const [restored, setRestored] = useState(false);
  const [suggestions, setSuggestions] = useState<Map<string, BinderDetails>>(new Map());
  const [intakeStarted, setIntakeStarted] = useState(0);
  const [deliverySeconds, setDeliverySeconds] = useState(0);
  const [networkPrice, setNetworkPrice] = useState('');
  const [publicationAvailable, setPublicationAvailable] = useState<boolean | null>(null);
  const [selectedAlbum, setSelectedAlbum] = useState('');
  const albums = [...new Set(memories.flatMap(memory => memory.mediaId && memory.albumName ? [memory.albumName] : []))].sort();
  const selected = items.filter(item => item.included);
  const duplicates = items.filter(item => item.duplicate).length;
  const name = title.trim() || project;
  const binder = project === BINDER_PROJECT;

  useEffect(() => {
    setNetworkPrice('');
    setPublicationAvailable(null);
    if (!signedIn || !downloaded || downloaded.size > 100 * 1024 * 1024 || binder) return;
    const controller = new AbortController();
    fetch(`/api/arweave/archive/price?bytes=${downloaded.size}`, { signal: controller.signal })
      .then(response => response.json())
      .then(result => {
        if (controller.signal.aborted) return;
        setPublicationAvailable(result?.publicationAvailable === true);
        if (result?.ar) setNetworkPrice(String(result.ar));
      })
      .catch(() => { if (!controller.signal.aborted) setPublicationAvailable(false); });
    return () => controller.abort();
  }, [binder, downloaded, signedIn]);

  async function run(task: () => Promise<void>) {
    setBusy(true);
    setError('');
    setMessage('');
    try { await task(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Something went wrong. Please try again.'); }
    finally { setBusy(false); }
  }

  function updateItem(id: string, patch: Partial<ArchiveItem>) {
    setItems(current => current.map(item => item.id === id ? { ...item, ...patch } : item));
  }

  function updateBinder(item: ArchiveItem, patch: Partial<BinderDetails>) {
    if (item.binder) updateItem(item.id, { binder: { ...item.binder, ...patch } });
  }

  async function intake(files: File[]) {
    if (!files.length || busy) return;
    const started = performance.now();
    await run(async () => {
      if (files.length > MAX_COLLECTION_ITEMS || files.reduce((sum, file) => sum + file.size, 0) > MAX_COLLECTION_BYTES) throw new Error('Choose up to 500 files and 500 MB total per collection.');
      const usable = files.filter(file => allowedArchiveFile(file) && file.size > 0 && (!binder || !/^(audio|video)\//.test(file.type)));
      if (!usable.length) throw new Error(binder ? 'Choose PDFs, document photos, or text files.' : 'Choose images, audio, video, PDFs, or text files.');
      const next = await sortCollection(usable, count => setMessage(`Checking ${count} of ${usable.length} files…`));
      let unread = 0;
      if (binder) {
        const { suggestBinderItems } = await import('../lib/binderDocumentText');
        const result = await suggestBinderItems(next, count => setMessage(`Reading ${count} of ${usable.length} files on this device…`));
        setItems(result.items);
        setSuggestions(new Map(result.items.flatMap(item => item.binder ? [[item.id, item.binder]] : [])));
        setIntakeStarted(started);
        unread = result.unread;
      } else {
        setItems(next);
      }
      setPhase('review');
      const skipped = files.length - next.length;
      setMessage(`${next.length} files checked on this device.${unread ? ` Text could not be read in ${unread} ${unread === 1 ? 'file' : 'files'}. Check the filenames and suggestions.` : ''}${skipped ? ` ${skipped} empty or unsupported files skipped.` : ''}`);
    });
  }

  function chooseFiles(event: ChangeEvent<HTMLInputElement>) {
    const fileList: FileList | null = event.currentTarget.files;
    const files = fileList ? Array.from(fileList) : [];
    event.currentTarget.value = '';
    void intake(files);
  }

  async function caption(item: ArchiveItem) {
    await run(async () => {
      const imageData = await photoPreview(item.file);
      const response = await fetch('/api/ai/auto-tag', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ imageData, category: 'Family archive' })
      });
      const result = await response.json();
      if (!response.ok || !result.aiConfigured || typeof result.description !== 'string' || !result.description.trim()) throw new Error('AI captions are unavailable. You can add a caption yourself.');
      updateItem(item.id, { caption: result.description.trim().slice(0, 400) });
      setMessage('Caption suggested. Check it before approving the collection.');
    });
  }

  async function exportPackage() {
    await run(async () => {
      const blob = downloaded ?? await makeRecoveryPackage(selected, name, story, recoveryKey, count => setMessage(`Encrypting ${count} of ${selected.length} files…`));
      setDownloaded(blob);
      if (binder && !downloaded) setDeliverySeconds(Math.round((performance.now() - intakeStarted) / 1000));
      downloadBlob(`${archiveName(name)}.aeterna`, blob);
      setMessage('Archive prepared. Save the viewer and test recovery on another device.');
    });
  }

  function verifyRecoveredFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    void run(async () => {
      const candidates = selected.filter(item => item.file.size === file.size);
      const hash = candidates.length ? await fileHash(await file.arrayBuffer()) : '';
      if (!candidates.some(item => item.hash === hash)) throw new Error('This file does not match an original in your binder. Choose a file recovered using the offline viewer.');
      setRestored(true);
      setMessage('Recovered file verified. Its contents match the original.');
    });
  }

  function exportPilotSummary() {
    const corrections = selected.filter(item => {
      const initial = suggestions.get(item.id);
      return item.binder && initial && (item.binder.title !== initial.title || item.binder.category !== initial.category || item.binder.renewalDate !== initial.renewalDate);
    }).length;
    const summary = { filesReviewed: items.length, filesIncluded: selected.length, recordsCorrected: corrections, secondsToArchive: deliverySeconds, recoveredFileVerified: restored };
    downloadBlob('aeterna-pilot-results.json', new Blob([JSON.stringify(summary, null, 2)], { type: 'application/json' }));
  }

  async function useVaultAlbum() {
    await run(async () => {
      const source = memories.filter(memory => memory.albumName === selectedAlbum && memory.mediaId);
      if (!source.length || source.length > MAX_COLLECTION_ITEMS) throw new Error('Select an album with up to 500 stored originals.');
      const files: File[] = [];
      const metadata: MemoryItem[] = [];
      let size = 0;
      for (const memory of source) {
        const response = await fetch(`/api/media/${encodeURIComponent(memory.mediaId!)}?quality=original`, { cache: 'no-store' });
        if (!response.ok) continue;
        const contentLength = Number(response.headers.get('Content-Length')) || 0;
        if (size + contentLength > MAX_COLLECTION_BYTES) throw new Error('Choose an album under 500 MB.');
        const blob = await response.blob();
        size += blob.size;
        if (size > MAX_COLLECTION_BYTES) throw new Error('Choose an album under 500 MB.');
        const original = response.headers.get('Content-Disposition')?.split("filename*=UTF-8''")[1];
        files.push(new File([blob], original ? decodeURIComponent(original) : memory.title, { type: blob.type }));
        metadata.push(memory);
        setMessage(`Reading ${files.length} of ${source.length} vault originals…`);
      }
      if (!files.length) throw new Error('No stored originals in this album could be read.');
      const next = await sortCollection(files, count => setMessage(`Checking ${count} of ${files.length} files…`));
      setItems(next.map((item, i) => ({ ...item, group: metadata[i].sourceCreatedAt?.slice(0, 7) || selectedAlbum, caption: metadata[i].description.slice(0, 400) })));
      if (!title.trim()) setTitle(selectedAlbum);
      setPhase('review');
      setMessage(`${next.length} vault originals checked locally. ${source.length - next.length} could not be read.`);
    });
  }

  function exportReport() {
    const report = { collection: name, reviewed: items.length, included: selected.length, duplicates, excluded: items.length - selected.length,
      recovery: restored ? 'Customer reported a successful restore' : 'Recovery test pending', permanentArchive: receipt ? 'Queued. Check the archive receipt for confirmation.' : 'No permanent copy requested',
      files: selected.map(item => ({ name: item.file.name, group: item.group, caption: item.caption, bytes: item.file.size, sha256: item.hash })) };
    downloadBlob(`${archiveName(name)}-inventory.json`, new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
  }

  return <div className="mx-auto max-w-5xl space-y-7 pb-16">
    <section className="relative overflow-hidden rounded-3xl border border-[#DFB260]/30 bg-[#1a0c33] p-6 sm:p-10">
      <img src="/aeterna-vault-hero-export.jpg" alt="" className="absolute inset-0 h-full w-full object-cover object-center opacity-35" />
      <div className="relative max-w-2xl space-y-3">
        <p className="text-sm font-semibold text-[#F5D77F]">Aeterna AI Archivist</p>
        <h1 className="font-serif text-4xl font-bold text-[#FFF2A8] sm:text-5xl">Build your family archive</h1>
        <p className="text-base text-[#E8DDF5]">Gather your family’s records and take home a printable emergency binder and an encrypted archive you can recover offline.</p>
      </div>
    </section>
    <p aria-live="polite" className="pl-1 text-sm font-semibold text-[#FFF2A8] drop-shadow-md">
      {phase === 'intake' ? 'Step 1 of 3 · Add files' : phase === 'review' ? 'Step 2 of 3 · Review files' : `Step 3 of 3 · ${binder ? 'Receive your binder' : 'Receive your archive'}`}
    </p>
    {phase === 'intake' && <section className="cosmic-card-gold space-y-5 rounded-3xl p-6">
      <h2 className="text-2xl font-bold text-[#FFF2A8]">What are you preserving?</h2>
      <label className="block space-y-2">Collection type<select className={field} value={project} disabled={busy} onChange={event => setProject(event.target.value)}>{projects.map(value => <option key={value}>{value}</option>)}</select></label>
      <label className="block space-y-2">Collection name <span className="text-[#C8B1E4]">(optional)</span><input className={field} value={title} onChange={event => setTitle(event.target.value)} maxLength={120} placeholder={binder ? 'Our household records' : 'Our family stories'} /></label>
      <div className="space-y-3 rounded-2xl border border-dashed border-[#DFB260]/40 p-4" onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); void intake(Array.from(event.dataTransfer.files)); }}>
        <p className="text-sm text-[#D8CCE8]">{binder ? 'Drop PDFs, document photos, or text files here. Filing suggestions are prepared on this device.' : 'Drop photos, videos, recordings, PDFs or text files here.'} Up to 500 files and 500 MB.</p>
        <div className="flex flex-wrap gap-3">
          <button type="button" className={primary} disabled={busy} onClick={() => filesInput.current?.click()}><Upload size={18} aria-hidden="true" />Choose files</button>
          <button type="button" className={secondary} disabled={busy} onClick={() => folderInput.current?.click()}>Choose a folder</button>
          <input ref={filesInput} aria-label="Choose archive files" type="file" multiple accept={binder ? BINDER_ACCEPT : ARCHIVIST_ACCEPT} hidden disabled={busy} onChange={chooseFiles} />
          <input ref={input => { folderInput.current = input; input?.setAttribute('webkitdirectory', ''); }} aria-label="Choose an archive folder" type="file" hidden disabled={busy} onChange={chooseFiles} />
        </div>
      </div>
      {!binder && signedIn && albums.length > 0 && <div className="flex flex-wrap items-end gap-3"><label className="grid flex-1 gap-2 text-sm">Or use a vault album<select className={field} value={selectedAlbum} disabled={busy} onChange={event => setSelectedAlbum(event.target.value)}><option value="">Choose an album</option>{albums.map(album => <option key={album}>{album}</option>)}</select></label><button className={secondary} disabled={busy || !selectedAlbum} onClick={useVaultAlbum}>Review stored originals</button></div>}
    </section>}
    {phase === 'review' && <section className="cosmic-card space-y-5 rounded-3xl p-6">
      <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-2xl font-bold text-[#FFF2A8]">Review {name}</h2><button className={secondary} disabled={busy} onClick={() => setPhase('intake')}>Change files</button></div>
      <p>{selected.length} selected · {duplicates} exact duplicates detected{binder ? '' : ` · ${selected.filter(item => item.group === 'Date to review').length} dates to review`}</p>
      {binder ? <>
        <p className="text-sm text-[#D8CCE8]">Check each included title, category, and suggested renewal or expiry date before approving your binder.</p>
        <ul className="flex flex-wrap gap-2 text-sm" aria-label="Binder coverage">{BINDER_CATEGORIES.slice(0, 3).map(category => {
          const count = selected.filter(item => item.binder?.category === category).length;
          return <li className="rounded-full border border-[#DFB260]/30 px-3 py-1" key={category}>{category} · {count || 'Missing'}</li>;
        })}</ul>
      </> : <label className="flex items-start gap-3 text-sm"><input className="mt-1" type="checkbox" checked={useAi} onChange={event => setUseAi(event.target.checked)} /> Enable AI caption suggestions. Only photos you request are sent as reduced previews to the configured AI provider.</label>}
      <div className="max-h-[32rem] space-y-3 overflow-auto pr-2">
        {[...items].sort((a, b) => binder ? 0 : a.group.localeCompare(b.group)).map(item => <article key={item.id} className="space-y-3 rounded-2xl border border-[#DFB260]/20 p-4">
          <label className="flex items-start gap-3 break-all font-semibold"><input className="mt-1" type="checkbox" checked={item.included} disabled={busy} onChange={event => updateItem(item.id, { included: event.target.checked })} />{item.file.name}{item.duplicate && <span className="text-xs text-[#F5D77F]">Exact duplicate</span>}</label>
          {item.similarTo && <p className="break-all text-sm text-[#F5D77F]">Possible similar photo · {item.similarTo}</p>}
          {item.binder ? <div className="grid gap-3 sm:grid-cols-3">
            <label className="text-sm">Title<input aria-label={`Title for ${item.file.name}`} className={field} maxLength={120} value={item.binder.title} disabled={busy} onChange={event => updateBinder(item, { title: event.target.value })} /></label>
            <label className="text-sm">Category<select aria-label={`Category for ${item.file.name}`} className={field} value={item.binder.category} disabled={busy} onChange={event => updateBinder(item, { category: event.target.value as BinderDetails['category'] })}>{BINDER_CATEGORIES.map(category => <option key={category}>{category}</option>)}</select></label>
            <label className="text-sm">Renewal or expiry<input aria-label={`Renewal or expiry for ${item.file.name}`} className={field} type="date" value={item.binder.renewalDate} disabled={busy} onChange={event => updateBinder(item, { renewalDate: event.target.value })} /></label>
          </div> : <div className="grid gap-3 sm:grid-cols-2"><label className="text-sm">Date or event<input className={field} aria-label={`Group for ${item.file.name}`} value={item.group} maxLength={120} disabled={busy} onChange={event => updateItem(item.id, { group: event.target.value })} /></label><label className="text-sm">Caption<input className={field} aria-label={`Caption for ${item.file.name}`} value={item.caption} maxLength={400} disabled={busy} onChange={event => updateItem(item.id, { caption: event.target.value })} /></label></div>}
          {useAi && !binder && item.included && item.file.type.startsWith('image/') && <button className={secondary} disabled={busy} onClick={() => caption(item)}><Sparkles size={16} />Suggest caption</button>}
        </article>)}
      </div>
      <label className="block space-y-2">Story or notes<textarea className={field} rows={3} value={story} maxLength={12_000} onChange={event => setStory(event.target.value)} placeholder="What should your family know about this collection?" /></label>
      <button className={primary} disabled={busy || !selected.length} onClick={() => { setRecoveryKey(newRecoveryKey()); setKeySaved(false); setDownloaded(null); setApprovePermanent(false); setReceipt(''); setRestored(false); setMessage(''); setPhase('delivery'); }}>{binder ? 'Approve binder' : 'Approve collection'}</button>
    </section>}
    {phase === 'delivery' && <section className="cosmic-card-gold space-y-5 rounded-3xl p-6">
      <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-2xl font-bold text-[#FFF2A8]">{binder ? 'Your Family Emergency Binder' : 'Your recovery kit'}</h2>{!busy && !receipt && <button className={secondary} onClick={() => setPhase('review')}>Return to review</button>}</div>
      <p>Download both the encrypted .aeterna archive and the offline viewer. When you open the viewer, select the .aeterna file and enter its recovery key. Save the key separately in a place your intended recipient can access.</p>
      <label className="block space-y-2"><span className="inline-flex items-center gap-2"><KeyRound size={18} />Recovery key</span><input className={`${field} font-mono`} value={recoveryKey} readOnly onFocus={event => event.currentTarget.select()} /></label>
      <label className="flex gap-3"><input type="checkbox" checked={keySaved} onChange={event => setKeySaved(event.target.checked)} />I saved the recovery key separately.</label>
      <div className="flex flex-wrap gap-3"><button className={primary} disabled={busy || !keySaved} onClick={exportPackage}><Download size={18} />Download encrypted archive</button><a className={secondary} href="/aeterna-recovery.html" download><BookOpen size={18} />Download offline viewer</a>{binder
        ? <button className={secondary} onClick={() => downloadBlob(`${archiveName(name)}-emergency-binder.html`, makeFamilyBinder(selected, name, story))}>Download printable binder</button>
        : <button className={secondary} onClick={exportReport}>Download private inventory</button>}</div>
      {!binder && <button className={secondary} disabled={busy} onClick={() => run(async () => downloadBlob(`${archiveName(name)}-storybook.html`, await makeStorybook(selected, name, story)))}>Download printable storybook</button>}
      {binder && <p className="text-sm text-[#D8CCE8]">Open the printable binder in a browser to print it or save it as a PDF. Keep it private.</p>}
      {!binder && <section className="space-y-3 rounded-2xl border border-[#DFB260]/25 p-4" aria-labelledby="permanent-copy-title">
        <h3 id="permanent-copy-title" className="font-semibold text-[#FFF2A8]">Optional permanent copy on Arweave</h3>
        {receipt ? <ArchiveProgress receiptUrl={receipt} /> : !downloaded ? <p>Click <strong>Download encrypted archive</strong> to prepare the .aeterna file for this step.</p>
          : downloaded.size > 100 * 1024 * 1024 ? <p>Arweave copies are limited to 100 MB. Your encrypted archive is available for offline recovery.</p>
            : !signedIn ? <button className={secondary} onClick={onSignIn}>Sign in to preserve a permanent copy</button>
              : publicationAvailable === null ? <p role="status">Checking Arweave publishing availability…</p>
                : !publicationAvailable ? <p>Arweave publishing is unavailable here right now. You can still recover from your downloaded archive.</p>
                  : <>
                    {networkPrice && <p className="text-sm text-[#D8CCE8]">Estimated Arweave network cost {networkPrice} AR.</p>}
                    <label className="flex gap-3"><input type="checkbox" checked={approvePermanent} onChange={event => setApprovePermanent(event.target.checked)} />I approve placing the encrypted package on Arweave, where it cannot be removed.</label>
                    <button className={secondary} disabled={busy || !approvePermanent || !keySaved} onClick={() => run(async () => setReceipt(await queueRecoveryPackage(downloaded)))}><Archive size={18} />Queue permanent copy</button>
                  </>}
      </section>}
      {downloaded && <div className="space-y-4 rounded-2xl border border-[#DFB260]/25 p-4">
        <p>On another device, open the viewer, choose the package, enter the key and verify and recover a file.</p>
        {binder ? <>
          <label className={`relative cursor-pointer ${secondary}`}>Check a recovered file<input type="file" aria-label="Check a recovered file" className="absolute inset-0 cursor-pointer opacity-0" disabled={busy} onChange={verifyRecoveredFile} /></label>
          <p className="text-sm text-[#D8CCE8]">Bring the recovered file back here to check that it matches the original. The check runs on this device.</p>
          {restored && <p className="font-semibold text-[#FFF2A8]">Recovery verified</p>}
          <PrivateBinders archive={downloaded} signedIn={signedIn} onSignIn={onSignIn} />
          <details className="text-sm"><summary className="cursor-pointer">Pilot feedback</summary><p className="my-2">Share only the file count, number of corrections, time to download, and recovery result with your archivist.</p><button className={secondary} onClick={exportPilotSummary}>Download pilot results</button></details>
        </> : <label className="flex gap-3"><input type="checkbox" checked={restored} onChange={event => setRestored(event.target.checked)} />I opened a recovered file on another device.</label>}
      </div>}
    </section>}
    {message && <p role="status" className="text-[#FFF2A8]">{message}</p>}
    {error && <p role="alert" className="rounded-xl border border-rose-300/40 bg-rose-950/40 p-3 text-rose-100">{error}</p>}
    {phase === 'intake' && <><PrivateBinders signedIn={signedIn} onSignIn={onSignIn} /><ArchivistOrders signedIn={signedIn} onSignIn={onSignIn} /></>}
  </div>;
}
