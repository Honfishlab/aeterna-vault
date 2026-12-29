'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Archive, Download, Film, Image, Lock, Play } from 'lucide-react';
import { clearArchiveMasterPassphrase, getArchiveMasterPassphrase, setArchiveMasterPassphrase } from '../lib/archiveMasterSession';
import { enableArchiveSignInRecovery } from '../lib/permanentArchive';
import { ArchivePassphraseError, captureVideoThumbnail, openPermanentMedia, type PermanentRecoveryMedia } from '../lib/recoverPermanentMedia';
import LegacyArchiveBatchRecovery from './LegacyArchiveBatchRecovery';

const archiveDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const recoveryKeyLink = '/recover#archive';
const isVideo = (record: PermanentRecoveryMedia) => /^video\//i.test(record.contentType);
const supportedMedia = /^(video\/(mp4|webm|ogg|quicktime)|image\/(jpeg|png|webp|gif|avif|bmp))$/i;

function ArchiveUnlock({ record, close, vaultUnlocked, onManaged }: {
  record: PermanentRecoveryMedia; close: () => void; vaultUnlocked: boolean; onManaged: (id: string) => void;
}) {
  const pending = useRef<AbortController | null>(null);
  const enrolling = useRef<AbortController | null>(null);
  const authenticatedFileKey = useRef<Uint8Array | null>(null);
  const urls = useRef<string[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [askForOriginal, setAskForOriginal] = useState(false);
  const [useOriginalPassphrase, setUseOriginalPassphrase] = useState(false);
  const [media, setMedia] = useState<{ source: string; thumbnail?: string }>();
  const [playing, setPlaying] = useState(false);
  const [playbackVerified, setPlaybackVerified] = useState(false);
  const [enrollment, setEnrollment] = useState<'idle' | 'saving' | 'enabled'>('idle');
  const video = isVideo(record);
  const nativeManaged = record.encryptionMetadata?.keyManagement === 'managed-v1';
  const managed = nativeManaged || (record.hasManagedRecovery === true && !useOriginalPassphrase);
  const canEnable = video && !managed && !record.hasManagedRecovery && record.canEnableManagedRecovery === true &&
    record.encryptionMetadata?.schema === 2 && record.encryptionMetadata.keyManagement === 'envelope-v1';

  useEffect(() => () => {
    pending.current?.abort();
    enrolling.current?.abort();
    authenticatedFileKey.current?.fill(0);
    authenticatedFileKey.current = null;
    urls.current.forEach(url => URL.revokeObjectURL(url));
    urls.current = [];
  }, []);

  function clearFileKey() {
    authenticatedFileKey.current?.fill(0);
    authenticatedFileKey.current = null;
  }

  async function unlock(passphrase: string, useForSession: boolean) {
    if (pending.current || (!managed && !passphrase)) return;
    clearFileKey();
    setError('');
    setProgress(0);
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    try {
      const blob = await openPermanentMedia(record, passphrase, signal, setProgress, {
        useOriginalPassphrase,
        onAuthenticatedFileKey: canEnable ? fileKey => { authenticatedFileKey.current = fileKey.slice(); } : undefined,
      });
      signal.throwIfAborted();
      const source = URL.createObjectURL(blob);
      urls.current.push(source);
      const frame = video ? await captureVideoThumbnail(source, signal) : null;
      if (signal.aborted) return;
      const thumbnail = frame ? URL.createObjectURL(frame) : undefined;
      if (thumbnail) urls.current.push(thumbnail);
      setMedia({ source, thumbnail });
      if (useForSession && !getArchiveMasterPassphrase()) setArchiveMasterPassphrase(passphrase);
    } catch (reason) {
      clearFileKey();
      if (!signal.aborted) {
        if (reason instanceof ArchivePassphraseError) setAskForOriginal(true);
        setError(reason instanceof Error ? reason.message : 'This file could not be opened.');
      }
    } finally {
      if (!signal.aborted) {
        pending.current = null;
        setProgress(null);
      }
    }
  }

  async function enableSignIn() {
    const fileKey = authenticatedFileKey.current;
    if (!canEnable || !playbackVerified || !fileKey || enrolling.current) return;
    authenticatedFileKey.current = null;
    const controller = new AbortController();
    enrolling.current = controller;
    setError('');
    setEnrollment('saving');
    try {
      await enableArchiveSignInRecovery(record.id, record.payloadHash, fileKey, controller.signal);
      controller.signal.throwIfAborted();
      onManaged(record.id);
      setEnrollment('enabled');
    } catch (reason) {
      if (!controller.signal.aborted) {
        setPlaybackVerified(false);
        setEnrollment('idle');
        setError((reason instanceof Error ? reason.message : 'Sign-in recovery could not be enabled.') + ' Reopen this video to try again.');
      }
    } finally {
      enrolling.current = null;
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (managed) { void unlock('', false); return; }
    const field = input.current;
    if (!field?.value) return;
    const passphrase = field.value;
    field.value = '';
    void unlock(passphrase, !vaultUnlocked);
  }

  if (media) return <>
    {!video ? <img className="max-h-96 w-full bg-[#10091b] object-contain" src={media.source} alt={record.name} /> :
      playing ? <video aria-label={record.name} className="aspect-video w-full bg-[#10091b] object-contain" controls playsInline autoPlay src={media.source} poster={media.thumbnail}
        onTimeUpdate={event => {
          const player = event.currentTarget;
          if (!playbackVerified && authenticatedFileKey.current && !player.paused && !player.seeking && player.currentTime > 0) setPlaybackVerified(true);
        }}
        onError={() => {
          clearFileKey();
          setPlaybackVerified(false);
          setError('This browser could not play the video. You can download the verified file.');
        }} />
      : <Cover label={`Play ${record.name}`} video thumbnail={media.thumbnail} name={record.name} onClick={() => setPlaying(true)} />}
    <div className="flex flex-wrap items-center gap-3 p-4">
      <a className="gold-filled-btn inline-flex items-center gap-2 px-3 py-2 text-sm" href={media.source} download={record.name}><Download aria-hidden="true" size={16} />Download {video ? 'video' : 'photo'}</a>
      {canEnable && (playbackVerified || enrollment === 'saving') && <button type="button" className="gold-beveled-btn px-3 py-2 text-sm disabled:opacity-50"
        disabled={enrollment === 'saving'} onClick={() => void enableSignIn()}>{enrollment === 'saving' ? 'Enabling sign-in recovery…' : 'Enable sign-in recovery'}</button>}
      <button type="button" className="gold-beveled-btn px-3 py-2 text-sm" onClick={close}>Close archive</button>
      {enrollment === 'enabled' && <p className="w-full text-sm text-[#fff2a8]" role="status">Sign-in recovery enabled for this video.</p>}
      {error && <p className="w-full text-sm text-rose-200" role="alert">{error}</p>}
    </div>
  </>;

  const useVault = !managed && vaultUnlocked && !askForOriginal && !useOriginalPassphrase;
  return <form onSubmit={submit} className="space-y-3 border-t border-[#dfb260]/25 p-4">
    {!managed && !useVault && <>
      <label className="block text-sm text-[#fff2a8]" htmlFor={`passphrase-${record.id}`}>{vaultUnlocked || useOriginalPassphrase ? 'Original passphrase for this file' : 'Vault passphrase'}</label>
      <input ref={input} id={`passphrase-${record.id}`} autoFocus required autoComplete="off" spellCheck={false} disabled={progress !== null}
        className="w-full rounded-lg border border-[#a181bd] bg-[#120b21] px-3 py-2 text-[#fff2a8]" type="password" />
      {!vaultUnlocked && <a href={recoveryKeyLink} className="inline-block text-sm text-[#f5d77f] underline">Use a saved recovery key</a>}
    </>}
    {progress !== null && <div className="space-y-1" role="status">
      <p className="text-sm">{progress < 100 ? (record.hasCachedArchiveCiphertext ? 'Downloading encrypted archive…' : 'Downloading encrypted copy from Arweave…') : 'Verifying and opening archive…'}</p>
      <progress aria-label="Encrypted archive download" className="w-full" max={100} value={progress} />
    </div>}
    {error && <p className="text-sm text-rose-200" role="alert">{error}</p>}
    <div className="flex flex-wrap gap-3">
      {useVault ? <button type="button" className="gold-filled-btn px-3 py-2 text-sm disabled:opacity-50" disabled={progress !== null}
        onClick={() => void unlock(getArchiveMasterPassphrase(), false)}>Open with vault passphrase</button>
        : <button type="submit" className="gold-filled-btn px-3 py-2 text-sm disabled:opacity-50" disabled={progress !== null}>Open archive</button>}
      {managed && !nativeManaged && error && <button type="button" className="gold-beveled-btn px-3 py-2 text-sm" onClick={() => {
        setUseOriginalPassphrase(true);
        setError('');
      }}>Use original passphrase</button>}
      <button type="button" className="gold-beveled-btn px-3 py-2 text-sm" onClick={close}>Cancel</button>
    </div>
  </form>;
}

function Cover({ label, name, thumbnail, video, locked = false, onClick }: {
  label: string; name: string; thumbnail?: string; video: boolean; locked?: boolean; onClick: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const hasPreview = thumbnail && !failed;
  const Icon = video ? Film : Image;
  return <button type="button" aria-label={label} onClick={onClick}
    className="relative grid aspect-video w-full place-items-center bg-gradient-to-br from-[#352049] to-[#1b112d] text-sm font-semibold text-[#fff2a8] hover:from-[#462c61]">
    {hasPreview && <img className="absolute inset-0 h-full w-full object-cover" src={thumbnail} alt={`Thumbnail for ${name}`} loading="lazy" onError={() => setFailed(true)} />}
    {(!hasPreview || video) && <span className="relative flex items-center gap-2 rounded-full bg-[#10091b]/90 px-4 py-3">
      {hasPreview ? <Play aria-hidden="true" size={23} /> : <><Icon aria-hidden="true" size={20} />{locked ? 'Open archive' : video ? 'Play video' : 'View photo'}</>}
    </span>}
  </button>;
}

function PrivatePreview({ record, mediaUrl, thumbnail, close }: { record: PermanentRecoveryMedia; mediaUrl: string; thumbnail?: string; close: () => void }) {
  const [failed, setFailed] = useState(false);
  return <>
    {failed ? <p className="p-4 text-sm text-rose-200" role="alert">The private vault copy could not be opened. You can try the Arweave copy below.</p> :
      isVideo(record) ? <video aria-label={record.name} className="aspect-video w-full bg-[#10091b] object-contain" controls playsInline autoPlay src={mediaUrl} poster={thumbnail} onError={() => setFailed(true)} /> :
      <img className="max-h-96 w-full bg-[#10091b] object-contain" src={mediaUrl} alt={record.name} onError={() => setFailed(true)} />}
    <button type="button" className="gold-beveled-btn m-4 px-3 py-2 text-sm" onClick={close}>Close preview</button>
  </>;
}

type Library = { media: PermanentRecoveryMedia[] } | 'sign-in' | 'error' | 'loading';

export default function FamilyRecoveryView() {
  const [library, setLibrary] = useState<Library>('loading');
  const [active, setActive] = useState<{ id: string; source: 'private' | 'archive' }>();
  const [vaultUnlocked, setVaultUnlocked] = useState(false);

  function markManagedRecovery(id: string) {
    setLibrary(current => typeof current === 'object'
      ? { media: current.media.map(item => item.id === id
          ? { ...item, hasManagedRecovery: true, hasCachedArchiveCiphertext: true, canEnableManagedRecovery: false }
          : item) }
      : current);
  }

  useEffect(() => {
    const controller = new AbortController();
    const refreshVault = () => setVaultUnlocked(Boolean(getArchiveMasterPassphrase()));
    refreshVault();
    window.addEventListener('aeterna:archive-master-change', refreshVault);
    async function load() {
      try {
        const response = await fetch('/api/arweave/archive/jobs', { cache: 'no-store', signal: controller.signal });
        if (response.status === 401) { clearArchiveMasterPassphrase(); setLibrary('sign-in'); return; }
        if (!response.ok) throw new Error('Could not fetch archive records');
        const { jobs } = await response.json() as { jobs: Array<PermanentRecoveryMedia & { status: string }> };
        if (!controller.signal.aborted) setLibrary({ media: jobs.filter(job => job.status === 'confirmed' && job.transactionId && supportedMedia.test(job.contentType)) });
      } catch {
        if (!controller.signal.aborted) setLibrary('error');
      }
    }
    void load();
    return () => {
      controller.abort();
      window.removeEventListener('aeterna:archive-master-change', refreshVault);
    };
  }, []);

  return <main className="mx-auto max-w-6xl space-y-7 px-4 py-8 text-[#e8ddf5] sm:px-8 sm:py-12">
    <a href="/#immortal" className="inline-flex items-center gap-2 text-sm text-[#f5d77f] hover:underline"><ArrowLeft aria-hidden="true" size={16} />Vault Security</a>
    <header className="overflow-hidden rounded-3xl border border-[#957140]/65 bg-[#291a43] bg-[linear-gradient(90deg,#1b102ff5,#241634cf,#21153470),url('/aeterna-vault-hero.jpg')] bg-cover bg-center p-6 sm:p-10">
      <h1 className="font-cinzel text-3xl font-bold text-[#fff2a8] sm:text-4xl">Aeterna Family Recovery</h1>
      <p className="mt-3 max-w-xl text-sm leading-relaxed sm:text-base">View archived photos and videos, or recover a collection saved on your device.</p>
    </header>
    <section className="space-y-4" aria-labelledby="permanent-media">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="permanent-media" className="font-cinzel text-xl font-bold text-[#fff2a8]">Archived photos and videos</h2>
          <p className="mt-1 text-sm text-[#d0bddf]">Open previews from your private vault. New archives saved with Aeterna recovery open while you’re signed in.</p>
        </div>
        {vaultUnlocked && typeof library === 'object' && <button type="button" className="gold-beveled-btn flex items-center gap-2 px-3 py-2 text-sm" onClick={() => {
          clearArchiveMasterPassphrase();
          setActive(undefined);
        }}><Lock aria-hidden="true" size={15} />Lock Arweave copies</button>}
      </div>
      {library === 'loading' && <p role="status">Checking your vault for photos and videos…</p>}
      {library === 'sign-in' && <p><a href="/" className="text-[#f5d77f] underline">Sign in to Aeterna</a> to see your archived photos and videos.</p>}
      {library === 'error' && <p role="alert">Your archives could not be loaded. Reload this page to try again.</p>}
      {typeof library === 'object' && <LegacyArchiveBatchRecovery vaultUnlocked={vaultUnlocked} onManaged={markManagedRecovery} />}
      {typeof library === 'object' && (library.media.length === 0 ? <p>No confirmed photos or videos are available in your vault.</p> :
        <div className="grid items-start gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {library.media.map(record => {
            const date = new Date(record.createdAt);
            const video = isVideo(record);
            const mediaUrl = record.privateMediaId ? `/api/media/${encodeURIComponent(record.privateMediaId)}` : undefined;
            const thumbnail = mediaUrl && (record.hasPrivateThumbnail ? `${mediaUrl}/thumbnail` : video ? undefined : mediaUrl);
            const source = active?.id === record.id ? active.source : undefined;
            const close = () => setActive(undefined);
            const openArchive = () => setActive({ id: record.id, source: 'archive' });
            return <article key={record.id} className="overflow-hidden rounded-2xl border border-[#957140]/70 bg-[#1b112d]">
              {mediaUrl && source !== 'archive' && (source === 'private' ? <PrivatePreview record={record} mediaUrl={mediaUrl} thumbnail={thumbnail} close={close} /> :
                <Cover name={record.name} label={`${video ? 'Play' : 'View'} ${record.name}`} video={video} thumbnail={thumbnail} onClick={() => setActive({ id: record.id, source: 'private' })} />)}
              {!mediaUrl && !source && <Cover name={record.name} label={`Open archive ${record.name}`} video={video} locked onClick={openArchive} />}
              <div className="space-y-1 p-4">
                <h3 className="break-words font-semibold text-[#fff2a8]">{record.name}</h3>
                {Number.isFinite(date.getTime()) && <p className="text-sm text-[#d0bddf]">Archived <time dateTime={date.toISOString()}>{archiveDate.format(date)}</time></p>}
                {mediaUrl && source !== 'archive' && <button type="button" className="text-sm text-[#f5d77f] underline" onClick={openArchive}>Open Arweave copy</button>}
              </div>
              {source === 'archive' && <ArchiveUnlock record={record} close={close} vaultUnlocked={vaultUnlocked} onManaged={markManagedRecovery} />}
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
