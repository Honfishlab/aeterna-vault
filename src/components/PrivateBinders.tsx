import { useCallback, useEffect, useState } from 'react';
import { BINDER_MIME, PRIVATE_BINDER_LIMIT, PRIVATE_BINDER_NAME } from '../lib/familyBinder';

interface BinderCopy { id: string; savedAt: string; sizeBytes: number }
const button = 'inline-flex min-h-11 items-center rounded-xl border border-[#DFB260]/40 px-4 py-2 text-[#FFF2A8] hover:bg-[#DFB260]/15 disabled:opacity-50';

async function post(endpoint: string, data: object) {
  const response = await fetch(`/api/media/${endpoint}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'The private vault could not be updated.');
  return result;
}

export function PrivateBinders({ archive, signedIn, onSignIn }: { archive?: Blob; signedIn: boolean; onSignIn: () => void }) {
  const [copies, setCopies] = useState<BinderCopy[]>([]);
  const [mediaId, setMediaId] = useState('');
  const [saved, setSaved] = useState(false);
  const [inTrash, setInTrash] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch('/api/archivist/binders', { cache: 'no-store', signal });
    if (!response.ok) throw new Error('Private vault copies could not be loaded.');
    const result = await response.json();
    if (!signal?.aborted) setCopies(result.binders);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    if (signedIn && !archive) refresh(controller.signal).catch(error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [archive, refresh, signedIn]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'The private vault could not be updated.'); }
    finally { setBusy(false); }
  }

  async function save() {
    if (!archive) return;
    let id = mediaId;
    if (!id) {
      const upload = await post('presign', { name: PRIVATE_BINDER_NAME, contentType: BINDER_MIME, size: archive.size });
      const response = await fetch(upload.uploadUrl, { method: 'PUT', headers: { 'Content-Type': BINDER_MIME }, body: archive });
      if (!response.ok) throw new Error('The encrypted copy could not be uploaded. Try again.');
      id = upload.mediaId;
      setMediaId(id);
    }
    await post('complete', { mediaId: id });
    setSaved(true);
  }

  if (archive) return <div className="space-y-2 border-t border-[#DFB260]/25 pt-4">
    <h3 className="font-semibold text-[#FFF2A8]">Private vault backup</h3>
    <p className="text-sm text-[#D8CCE8]">Save a second copy of your encrypted binder in your account. Keep the key with your recovery kit.</p>
    {archive.size > PRIVATE_BINDER_LIMIT ? <p>Private vault copies are limited to 100 MB. Keep your downloaded archive.</p>
      : saved ? <p role="status">Encrypted copy saved. <a className="underline" href={`/api/media/${encodeURIComponent(mediaId)}`} download>Download the vault copy</a></p>
      : <button className={button} disabled={busy} onClick={signedIn ? () => void run(save) : onSignIn}>{signedIn ? 'Save encrypted copy to private vault' : 'Sign in to save a private vault copy'}</button>}
    {error && <p role="alert">{error}</p>}
  </div>;

  if (!signedIn || !copies.length && !error && !inTrash) return null;
  return <section className="cosmic-card space-y-3 rounded-3xl p-6">
    <h2 className="text-xl font-bold text-[#FFF2A8]">Saved family binders</h2>
    {copies.length > 0 && <ul className="divide-y divide-[#DFB260]/25">{copies.map(copy => <li key={copy.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
      <span>Saved {new Date(copy.savedAt).toLocaleString()} · {Math.max(1, Math.ceil(Number(copy.sizeBytes) / 1024)).toLocaleString()} KB</span>
      <a className="text-[#FFF2A8] underline" href={`/api/media/${encodeURIComponent(copy.id)}`} download>Download encrypted binder</a>
      <button className={button} disabled={busy} onClick={() => run(async () => {
        await post('trash', { mediaIds: [copy.id] });
        setInTrash(copy.id);
        await refresh();
      })}>Move to trash</button>
    </li>)}</ul>}
    {inTrash && <p>Binder moved to trash. <button className="underline" disabled={busy} onClick={() => run(async () => {
      await post('restore', { mediaIds: [inTrash] });
      setInTrash('');
      await refresh();
    })}>Undo</button></p>}
    {error && <p role="alert">{error} <button className="underline" disabled={busy} onClick={() => run(() => refresh())}>Refresh copies</button></p>}
  </section>;
}
