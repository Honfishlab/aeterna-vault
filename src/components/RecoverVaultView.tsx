'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { ArrowLeft, KeyRound } from 'lucide-react';
import { accountAction, accountActionMessage, passkeysSupported, signInWithPasskey } from '../lib/accountAccess';
import { clearArchiveMasterPassphrase, setArchiveMasterPassphrase } from '../lib/archiveMasterSession';
import { decryptRecoveredPassphrase, type PassphraseEnvelope } from '../lib/passphraseRecovery';

type LinkAction = 'vault' | 'legacy' | 'approve' | 'contact';
type Entry = { action: LinkAction; token: string } | { action: 'start' | 'archive' };
type SavedRecord = PassphraseEnvelope & { id: string; label: string };
const field = 'mt-2 block min-h-12 w-full rounded-lg border border-[#9376b8] bg-[#120b21] px-3 text-[#fff2a8]';
const primary = 'gold-filled-btn min-h-11 px-4 py-2 text-sm disabled:opacity-50';

function SavedArchiveRecovery() {
  const [records,setRecords] = useState<SavedRecord[] | null>(null);
  const [id,setId] = useState('');
  const [key,setKey] = useState('');
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [unlocked,setUnlocked] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/arweave/passphrases',{cache:'no-store',signal:controller.signal}).then(async response => {
      if(!response.ok) throw new Error(response.status === 401 ? 'Sign in to see your saved recovery methods.' : 'Saved recovery methods could not be loaded.');
      const result = await response.json() as {records: SavedRecord[]};
      setRecords(result.records);
      setId(result.records[0]?.id || '');
    }).catch(reason => { if (!controller.signal.aborted) setError(reason.message); });
    return () => controller.abort();
  }, []);

  async function open(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const record = records?.find(item => item.id === id);
    if (!record || !key) return;
    setBusy(true); setError('');
    try {
      setArchiveMasterPassphrase(await decryptRecoveredPassphrase(record,key));
      setKey(''); setUnlocked(true);
      void accountAction('/api/arweave/passphrases/retrieved', { id }).catch(() => {});
    } catch { setError('This recovery key did not open the selected backup.'); }
    finally { setBusy(false); }
  }

  if (unlocked) return <div className="space-y-3"><p role="status">Vault passphrase unlocked for this tab.</p><a className="gold-filled-btn inline-flex min-h-11 items-center px-4 text-sm" href="/family-recovery">Open Family Recovery</a></div>;
  return <div className="space-y-3">
    <p>Use the separate recovery key you saved with an older vault passphrase.</p>
    {error && <p className="text-rose-200" role="alert">{error}</p>}
    {!records && !error && <p role="status">Looking for saved recovery methods…</p>}
    {records?.length === 0 && <p>You have no saved passphrase backups in this vault.</p>}
    {Boolean(records?.length) && <form className="space-y-4" onSubmit={open}>
      <label className="block">Saved passphrase<select className={field} value={id} onChange={event=>setId(event.target.value)}>{records!.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
      <label className="block">Recovery key<input className={field} autoComplete="off" required spellCheck={false} type="password" value={key} onChange={event => setKey(event.target.value)} /></label>
      <button className={primary} disabled={busy}>Recover &amp; unlock</button>
    </form>}
  </div>;
}

export default function RecoverVaultView() {
  const [entry,setEntry] = useState<Entry>({action:'start'});
  const [email,setEmail] = useState('');
  const [password,setPassword] = useState('');
  const [message,setMessage] = useState('');
  const [error,setError] = useState('');
  const [completed,setCompleted] = useState(false);
  const [busy,setBusy] = useState(false);
  const [canUsePasskey,setCanUsePasskey] = useState(false);
  useEffect(() => {
    setCanUsePasskey(passkeysSupported());
    const parseLink = () => {
      const hash = window.location.hash.slice(1);
      if (hash === 'archive') { setEntry({action:'archive'}); return; }
      const parts = /^(vault|legacy|approve|contact)=([A-Za-z0-9_-]{43})$/.exec(hash);
      if (parts) {
        setEntry({action:parts[1] as LinkAction,token:parts[2]});
        setCompleted(false); setMessage(''); setError(''); setPassword('');
        window.history.replaceState(null,'',window.location.pathname);
      }
    };
    parseLink();
    window.addEventListener('hashchange', parseLink);
    return () => window.removeEventListener('hashchange', parseLink);
  }, []);

  async function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (entry.action === 'archive') return;
    const routes = { start:'request', vault:'complete', approve:'approve', contact:'accept-contact' } as const;
    const path = entry.action === 'legacy' ? '/api/auth/reset-password' : `/api/auth/recovery/${routes[entry.action]}`;
    setBusy(true); setError('');
    try {
      const result = await accountAction<{message:string}>(path,entry.action === 'start' ? {email} : {token:entry.token,password});
      if (entry.action === 'vault' || entry.action === 'legacy') clearArchiveMasterPassphrase();
      setPassword(''); setMessage(result.message); setCompleted(true);
    } catch(reason) { setError(accountActionMessage(reason)); }
    finally { setBusy(false); }
  }

  async function usePasskey() {
    setBusy(true); setError('');
    try { await signInWithPasskey(); window.location.assign('/#dashboard'); }
    catch(reason) { setError(accountActionMessage(reason)); setBusy(false); }
  }

  return <main className="mx-auto max-w-2xl space-y-5 px-4 py-8 text-[#e8ddf5] sm:px-8 sm:py-12">
    <a href="/#login" className="inline-flex items-center gap-2 text-sm text-[#F5D77F] underline"><ArrowLeft aria-hidden="true" size={16} />Back to sign-in</a>
    <section className="space-y-5 rounded-3xl border border-[#957140]/70 bg-[#1b122e] p-6 sm:p-8">
      <h1 className="flex items-center gap-3 font-cinzel text-2xl font-bold text-[#fff2a8] sm:text-3xl"><KeyRound aria-hidden="true" size={25} />Recover my vault</h1>
      {entry.action==='archive' ? <SavedArchiveRecovery/> : completed ? <p role="status">{message}</p> : <>
        {entry.action==='start' && <>
          <p>Use a passkey from another device, or get a recovery link at your account email.</p>
          {canUsePasskey && <button type="button" className={primary} disabled={busy} onClick={usePasskey}>Use a passkey</button>}
        </>}
        {error && <p className="rounded-lg bg-rose-950/50 p-3 text-rose-100" role="alert">{error}</p>}
        <form className="space-y-4" onSubmit={run}>
          {entry.action==='start' && <label className="block">Vault email<input type="email" className={field} autoComplete="email" required value={email} onChange={event=>setEmail(event.target.value)}/></label>}
          {(entry.action==='vault'||entry.action==='legacy') && <label className="block">Choose a new account password<input type="password" className={field} autoComplete="new-password" required minLength={12} value={password} onChange={event=>setPassword(event.target.value)}/></label>}
          {entry.action==='approve' && <p>Approve this request only after the vault owner confirms they asked for your help.</p>}
          {entry.action==='contact' && <p>A trusted recovery contact can approve requests from the vault owner. This gives you no access to their files.</p>}
          <button className={entry.action==='start' && canUsePasskey ? 'gold-beveled-btn min-h-11 px-4 py-2 text-sm disabled:opacity-50' : primary} disabled={busy}>
            {entry.action==='start'?'Email me a recovery link':entry.action==='approve'?'Approve recovery':entry.action==='contact'?'Accept invitation':'Set new password'}
          </button>
        </form>
      </>}
    </section>
    <a href="/aeterna-recovery.html" className="text-sm text-[#F5D77F] underline">Open an offline recovery kit</a>
  </main>;
}
