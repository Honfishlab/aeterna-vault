import { useEffect, useState, type ChangeEvent } from 'react';
import { ArchivistOrders } from './ArchivistOrders';
import type { MemoryItem } from '../types';
import { Archive, BookOpen, Download, KeyRound, Sparkles, Upload } from 'lucide-react';
import { ARCHIVIST_ACCEPT, MAX_COLLECTION_BYTES, MAX_COLLECTION_ITEMS, allowedArchiveFile, downloadBlob, makeRecoveryPackage, makeStorybook, newRecoveryKey, photoPreview, queueRecoveryPackage, sortCollection, type ArchiveItem } from '../lib/archivist';

const field = 'w-full rounded-xl border border-[#DFB260]/35 bg-[#120B21] p-3 text-[#FFF2A8]';
const primary = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-[#F5D77F] px-5 py-2 font-bold text-[#120B21] hover:bg-[#FFF2A8] disabled:opacity-50';
const secondary = 'inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-[#DFB260]/40 px-4 py-2 text-[#FFF2A8] hover:bg-[#DFB260]/15 disabled:opacity-50';
const projects = ['Family photos and videos', 'My life story', 'Remembering someone', 'Important family documents'];

function archiveName(title: string) {
  return title.normalize('NFKD').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 80) || 'family-archive';
}

export function ArchivistView({ signedIn, onSignIn, memories }: { signedIn: boolean; onSignIn: () => void; memories: MemoryItem[] }) {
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
  const [networkPrice, setNetworkPrice] = useState('');
  const [selectedAlbum, setSelectedAlbum] = useState('');
  const albums = [...new Set(memories.flatMap(memory => memory.mediaId && memory.albumName ? [memory.albumName] : []))].sort();
  const selected = items.filter(item => item.included);
  const duplicates = items.filter(item => item.duplicate).length;
  const name = title.trim() || project;

  useEffect(() => {
    setNetworkPrice('');
    if (!signedIn || !downloaded || downloaded.size > 100 * 1024 * 1024 || project === 'Important family documents') return;
    const controller = new AbortController();
    fetch(`/api/arweave/archive/price?bytes=${downloaded.size}`, { signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(result => { if (result?.ar && !controller.signal.aborted) setNetworkPrice(String(result.ar)); })
      .catch(() => undefined);
    return () => controller.abort();
  }, [downloaded, project, signedIn]);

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

  async function intake(event: ChangeEvent<HTMLInputElement>) {
    const fileList: FileList | null = event.currentTarget.files;
    const files = fileList ? Array.from(fileList) : [];
    event.currentTarget.value = '';
    if (!files.length) return;
    await run(async () => {
      if (files.length > MAX_COLLECTION_ITEMS || files.reduce((sum, file) => sum + file.size, 0) > MAX_COLLECTION_BYTES) throw new Error('Choose up to 500 files and 500 MB total per collection.');
      const usable = files.filter(file => allowedArchiveFile(file) && file.size > 0);
      if (!usable.length) throw new Error('Choose images, audio, video, PDFs, or text files.');
      const next = await sortCollection(usable, count => setMessage(`Checking ${count} of ${usable.length} files…`));
      setItems(next);
      setPhase('review');
      setMessage(`${next.length} files checked locally. ${files.length - next.length} empty or unsupported files skipped.`);
    });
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
      downloadBlob(`${archiveName(name)}.aeterna`, blob);
      setMessage('Archive prepared. Save the viewer and test recovery on another device.');
    });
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
        <p className="text-base text-[#E8DDF5]">Bring a collection of files. Review the organized result and take home an encrypted archive your family can open independently.</p>
      </div>
    </section>
    <ol aria-label="Archive progress" className="grid grid-cols-3 gap-2 text-center text-sm">
      {(['intake', 'review', 'delivery'] as const).map((step, i) => <li key={step} aria-current={phase === step ? 'step' : undefined} className={`rounded-full border border-[#DFB260]/30 p-2 ${phase === step ? 'bg-[#F5D77F] font-bold text-[#120B21]' : 'text-[#D8CCE8]'}`}>{i + 1}. {['Gather', 'Review', 'Recover'][i]}</li>)}
    </ol>
    {phase === 'intake' && <section className="cosmic-card-gold space-y-5 rounded-3xl p-6">
      <h2 className="text-2xl font-bold text-[#FFF2A8]">What are you preserving?</h2>
      <label className="block space-y-2">Collection type<select className={field} value={project} onChange={event => setProject(event.target.value)}>{projects.map(value => <option key={value}>{value}</option>)}</select></label>
      <label className="block space-y-2">Collection name <span className="text-[#C8B1E4]">(optional)</span><input className={field} value={title} onChange={event => setTitle(event.target.value)} maxLength={120} placeholder="Our family stories" /></label>
      <p className="text-sm text-[#D8CCE8]">Choose photos, videos, recordings, PDFs or text files from your device. Up to 500 files and 500 MB.</p>
      <div className="flex flex-wrap gap-3"><label className={`relative cursor-pointer ${primary}`}><Upload size={18} />Choose files<input aria-label="Choose archive files" className="absolute inset-0 cursor-pointer opacity-0" type="file" multiple accept={ARCHIVIST_ACCEPT} disabled={busy} onChange={intake} /></label><label className={`relative cursor-pointer ${secondary}`}>Choose a folder<input ref={input => { input?.setAttribute('webkitdirectory', ''); }} aria-label="Choose an archive folder" className="absolute inset-0 cursor-pointer opacity-0" type="file" disabled={busy} onChange={intake} /></label></div>
      {signedIn && albums.length > 0 && <div className="flex flex-wrap items-end gap-3"><label className="grid flex-1 gap-2 text-sm">Or use a vault album<select className={field} value={selectedAlbum} disabled={busy} onChange={event => setSelectedAlbum(event.target.value)}><option value="">Choose an album</option>{albums.map(album => <option key={album}>{album}</option>)}</select></label><button className={secondary} disabled={busy || !selectedAlbum} onClick={useVaultAlbum}>Review stored originals</button></div>}
    </section>}
    {phase === 'review' && <section className="cosmic-card space-y-5 rounded-3xl p-6">
      <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-2xl font-bold text-[#FFF2A8]">Review {name}</h2><button className={secondary} disabled={busy} onClick={() => setPhase('intake')}>Change files</button></div>
      <p>{selected.length} selected · {duplicates} exact duplicates detected · {selected.filter(item => item.group === 'Date to review').length} dates to review</p>
      {project !== 'Important family documents' && <label className="flex items-start gap-3 text-sm"><input className="mt-1" type="checkbox" checked={useAi} onChange={event => setUseAi(event.target.checked)} /> Enable AI caption suggestions. Only photos you request are sent as reduced previews to the configured AI provider.</label>}
      <div className="max-h-[32rem] space-y-3 overflow-auto pr-2">
        {[...items].sort((a, b) => a.group.localeCompare(b.group)).map(item => <article key={item.id} className="space-y-3 rounded-2xl border border-[#DFB260]/20 p-4">
          <label className="flex items-start gap-3 break-all font-semibold"><input className="mt-1" type="checkbox" checked={item.included} disabled={busy} onChange={event => updateItem(item.id, { included: event.target.checked })} />{item.file.name}{item.duplicate && <span className="text-xs text-[#F5D77F]">Exact duplicate</span>}</label>
          {item.similarTo && <p className="break-all text-sm text-[#F5D77F]">Possible similar photo · {item.similarTo}</p>}
          <div className="grid gap-3 sm:grid-cols-2"><label className="text-sm">Date or event<input className={field} aria-label={`Group for ${item.file.name}`} value={item.group} maxLength={120} disabled={busy} onChange={event => updateItem(item.id, { group: event.target.value })} /></label><label className="text-sm">Caption<input className={field} aria-label={`Caption for ${item.file.name}`} value={item.caption} maxLength={400} disabled={busy} onChange={event => updateItem(item.id, { caption: event.target.value })} /></label></div>
          {useAi && project !== 'Important family documents' && item.included && item.file.type.startsWith('image/') && <button className={secondary} disabled={busy} onClick={() => caption(item)}><Sparkles size={16} />Suggest caption</button>}
        </article>)}
      </div>
      <label className="block space-y-2">Story or notes<textarea className={field} rows={3} value={story} maxLength={12_000} onChange={event => setStory(event.target.value)} placeholder="What should your family know about this collection?" /></label>
      <button className={primary} disabled={busy || !selected.length} onClick={() => { setRecoveryKey(newRecoveryKey()); setKeySaved(false); setDownloaded(null); setApprovePermanent(false); setReceipt(''); setRestored(false); setMessage(''); setPhase('delivery'); }}>Approve collection</button>
    </section>}
    {phase === 'delivery' && <section className="cosmic-card-gold space-y-5 rounded-3xl p-6">
      <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-2xl font-bold text-[#FFF2A8]">Your recovery kit</h2>{!busy && !receipt && <button className={secondary} onClick={() => setPhase('review')}>Return to review</button>}</div>
      <p>Keep the encrypted package and offline viewer together. Save the recovery key separately in a place your intended recipient can access.</p>
      <label className="block space-y-2"><span className="inline-flex items-center gap-2"><KeyRound size={18} />Recovery key</span><input className={`${field} font-mono`} value={recoveryKey} readOnly onFocus={event => event.currentTarget.select()} /></label>
      <label className="flex gap-3"><input type="checkbox" checked={keySaved} onChange={event => setKeySaved(event.target.checked)} />I saved the recovery key separately.</label>
      <div className="flex flex-wrap gap-3"><button className={primary} disabled={busy || !keySaved} onClick={exportPackage}><Download size={18} />Download encrypted archive</button><a className={secondary} href="/aeterna-recovery.html" download><BookOpen size={18} />Download offline viewer</a><button className={secondary} onClick={exportReport}>Download private inventory</button></div>
      {project !== 'Important family documents' && <button className={secondary} disabled={busy} onClick={() => run(async () => downloadBlob(`${archiveName(name)}-storybook.html`, await makeStorybook(selected, name, story)))}>Download printable storybook</button>}
      {downloaded && <div className="space-y-4 rounded-2xl border border-[#DFB260]/25 p-4">
        <p>On another device, open the viewer, choose the package, enter the key and verify and recover a file.</p>
        <label className="flex gap-3"><input type="checkbox" checked={restored} onChange={event => setRestored(event.target.checked)} />I opened a recovered file on another device.</label>
        {project !== 'Important family documents' && downloaded.size <= 100 * 1024 * 1024 && <div className="space-y-3 border-t border-[#DFB260]/25 pt-4">
          <h3 className="font-semibold text-[#FFF2A8]">Optional permanent copy</h3>
          {networkPrice && <p className="text-sm text-[#D8CCE8]">Estimated Arweave network cost {networkPrice} AR.</p>}
          {receipt ? <p>Encrypted copy queued. <a href={receipt} target="_blank" rel="noreferrer" className="text-[#FFF2A8] underline">Open live archive receipt</a></p> : <><label className="flex gap-3"><input type="checkbox" checked={approvePermanent} onChange={event => setApprovePermanent(event.target.checked)} />I approve placing the encrypted package on Arweave, where it cannot be removed.</label>
          {signedIn ? <button className={secondary} disabled={busy || !approvePermanent || !keySaved} onClick={() => run(async () => setReceipt(await queueRecoveryPackage(downloaded)))}><Archive size={18} />Queue permanent copy</button> : <button className={secondary} onClick={onSignIn}>Sign in to preserve a permanent copy</button>}</>}
        </div>}
      </div>}
    </section>}
    {message && <p role="status" className="text-[#FFF2A8]">{message}</p>}
    {error && <p role="alert" className="rounded-xl border border-rose-300/40 bg-rose-950/40 p-3 text-rose-100">{error}</p>}
    {phase === 'intake' && <ArchivistOrders signedIn={signedIn} onSignIn={onSignIn} />}
  </div>;
}
