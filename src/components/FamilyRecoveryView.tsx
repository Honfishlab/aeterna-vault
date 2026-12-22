'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Archive, Download, Film, Lock, Play } from 'lucide-react';
import { captureVideoThumbnail, openPermanentVideo, type PermanentRecoveryVideo } from '../lib/recoverPermanentVideo';

const archiveDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

function VideoUnlock({ record, close }: { record: PermanentRecoveryVideo; close: () => void }) {
  const pending = useRef<AbortController | null>(null);
  const urls = useRef<string[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [video, setVideo] = useState<{ source: string; thumbnail?: string }>();
  const [playing, setPlaying] = useState(false);

  useEffect(() => () => {
    pending.current?.abort();
    urls.current.forEach(url => URL.revokeObjectURL(url));
    urls.current = [];
  }, []);

  async function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const field = input.current;
    if (pending.current || !field?.value) return;
    const passphrase = field.value;
    field.value = '';
    setError('');
    setProgress(0);
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    try {
      const blob = await openPermanentVideo(record, passphrase, signal, setProgress);
      const source = URL.createObjectURL(blob);
      urls.current.push(source);
      const frame = await captureVideoThumbnail(source, signal);
      if (signal.aborted) return;
      const thumbnail = frame ? URL.createObjectURL(frame) : undefined;
      if (thumbnail) urls.current.push(thumbnail);
      setVideo({ source, thumbnail });
    } catch (reason) {
      if (!signal.aborted) setError(reason instanceof Error ? reason.message : 'The video could not be opened.');
    } finally {
      if (!signal.aborted) {
        pending.current = null;
        setProgress(null);
      }
    }
  }

  if (video) return <>
    {playing ? <video aria-label={record.name} className="aspect-video w-full bg-[#10091b] object-contain" controls playsInline autoPlay src={video.source} poster={video.thumbnail} />
      : <button type="button" onClick={() => setPlaying(true)} aria-label={`Play ${record.name}`} className="relative grid aspect-video w-full place-items-center bg-[#251735]">
        {video.thumbnail && <img className="absolute inset-0 h-full w-full object-contain" src={video.thumbnail} alt={`Thumbnail for ${record.name}`} />}
        <span className="relative rounded-full bg-[#10091b]/90 p-4 text-[#fff2a8]"><Play aria-hidden="true" size={26} /></span>
      </button>}
    <div className="flex flex-wrap items-center gap-3 p-4">
      <a className="gold-filled-btn inline-flex items-center gap-2 px-3 py-2 text-sm" href={video.source} download={record.name}><Download aria-hidden="true" size={16} />Download video</a>
      <button type="button" className="gold-beveled-btn px-3 py-2 text-sm" onClick={close}>Lock video</button>
    </div>
  </>;

  return <form onSubmit={unlock} className="space-y-3 border-t border-[#dfb260]/25 p-4">
    <label className="block text-sm text-[#fff2a8]" htmlFor={`passphrase-${record.id}`}>Original archival passphrase</label>
    <input ref={input} id={`passphrase-${record.id}`} autoFocus required autoComplete="off" spellCheck={false} disabled={progress !== null}
      className="w-full rounded-lg border border-[#a181bd] bg-[#120b21] px-3 py-2 text-[#fff2a8]" type="password" />
    {progress !== null && <div className="space-y-1" role="status">
      <p className="text-sm">{progress < 100 ? 'Downloading encrypted video from Arweave…' : 'Verifying and opening video…'}</p>
      <progress aria-label="Encrypted video download" className="w-full" max={100} value={progress} />
    </div>}
    {error && <p className="text-sm text-rose-200" role="alert">{error}</p>}
    <div className="flex flex-wrap gap-3">
      <button type="submit" className="gold-filled-btn px-3 py-2 text-sm disabled:opacity-50" disabled={progress !== null}>Open video</button>
      <button type="button" className="gold-beveled-btn px-3 py-2 text-sm" onClick={close}>Cancel</button>
    </div>
  </form>;
}

type Library = { videos: PermanentRecoveryVideo[] } | 'sign-in' | 'error' | 'loading';

export default function FamilyRecoveryView() {
  const [library, setLibrary] = useState<Library>('loading');
  const [activeId, setActiveId] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch('/api/arweave/archive/jobs', { cache: 'no-store', signal: controller.signal });
        if (response.status === 401) { setLibrary('sign-in'); return; }
        if (!response.ok) throw new Error('Could not fetch archive records');
        const { jobs } = await response.json() as { jobs: Array<PermanentRecoveryVideo & { status: string }> };
        if (!controller.signal.aborted) setLibrary({ videos: jobs.filter(job => job.status === 'confirmed' &&
          job.transactionId && /^video\/(mp4|webm|ogg|quicktime)$/i.test(job.contentType)) });
      } catch {
        if (!controller.signal.aborted) setLibrary('error');
      }
    }
    void load();
    return () => controller.abort();
  }, []);

  return <main className="mx-auto max-w-6xl space-y-7 px-4 py-8 text-[#e8ddf5] sm:px-8 sm:py-12">
    <a href="/#immortal" className="inline-flex items-center gap-2 text-sm text-[#f5d77f] hover:underline"><ArrowLeft aria-hidden="true" size={16} />Vault Security</a>
    <header className="overflow-hidden rounded-3xl border border-[#957140]/65 bg-[#291a43] bg-[linear-gradient(90deg,#1b102ff5,#241634cf,#21153470),url('/aeterna-vault-hero.jpg')] bg-cover bg-center p-6 sm:p-10">
      <h1 className="font-cinzel text-3xl font-bold text-[#fff2a8] sm:text-4xl">Aeterna Family Recovery</h1>
      <p className="mt-3 max-w-xl text-sm leading-relaxed sm:text-base">Open permanent videos from your vault or recover a collection saved on your device.</p>
    </header>
    <section className="space-y-4" aria-labelledby="permanent-videos">
      <div>
        <h2 id="permanent-videos" className="font-cinzel text-xl font-bold text-[#fff2a8]">Permanent videos</h2>
        <p className="mt-1 text-sm text-[#d0bddf]">Unlock a video with its original archival passphrase to see its thumbnail and play it.</p>
      </div>
      {library === 'loading' && <p role="status">Checking your vault for videos…</p>}
      {library === 'sign-in' && <p><a href="/" className="text-[#f5d77f] underline">Sign in to Aeterna</a> to see the permanent videos in your vault.</p>}
      {library === 'error' && <p role="alert">Your permanent videos could not be loaded. Reload this page to try again.</p>}
      {typeof library === 'object' && (library.videos.length === 0 ? <p>No confirmed videos are available in your vault.</p> :
        <div className="grid items-start gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {library.videos.map(record => {
            const date = new Date(record.createdAt);
            const selected = activeId === record.id;
            return <article key={record.id} className="overflow-hidden rounded-2xl border border-[#957140]/70 bg-[#1b112d]">
              <div className="space-y-1 p-4">
                <h3 className="break-words font-semibold text-[#fff2a8]">{record.name}</h3>
                {Number.isFinite(date.getTime()) && <p className="text-sm text-[#d0bddf]">Archived <time dateTime={date.toISOString()}>{archiveDate.format(date)}</time></p>}
              </div>
              {selected ? <VideoUnlock record={record} close={() => setActiveId(undefined)} /> :
                <button type="button" aria-label={`Unlock ${record.name}`} onClick={() => setActiveId(record.id)}
                  className="grid aspect-video w-full place-content-center justify-items-center gap-3 bg-gradient-to-br from-[#352049] to-[#1b112d] px-3 text-sm font-semibold text-[#fff2a8] hover:from-[#462c61]">
                  <Film aria-hidden="true" size={34} />
                  <span className="flex items-center gap-2"><Lock aria-hidden="true" size={14} />Unlock video</span>
                </button>}
            </article>;
          })}
        </div>)}
    </section>
    <section aria-labelledby="offline-collections" className="rounded-2xl border border-[#7353a0] bg-[#1b122e] p-5">
      <h2 id="offline-collections" className="flex items-center gap-2 font-cinzel text-lg font-bold text-[#fff2a8]"><Archive aria-hidden="true" size={20} />Offline collections</h2>
      <p className="my-3 text-sm text-[#d0bddf]">Use your saved .aeterna file and its recovery key.</p>
      <a className="gold-beveled-btn inline-flex px-3 py-2 text-sm" href="/aeterna-recovery.html">Open offline viewer</a>
    </section>
  </main>;
}
