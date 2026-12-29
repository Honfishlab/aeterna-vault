'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { getArchiveMasterPassphrase } from '../lib/archiveMasterSession';
import {
  enableLegacyArchiveWithPassphrase, LegacyArchivePassphraseMismatch, type ArchiveEncryptionMetadata,
} from '../lib/permanentArchive';
import { downloadVerifiedArchiveCiphertext } from '../lib/recoverPermanentMedia';

type Candidate = {
  id: string;
  name: string;
  payloadHash: string;
  encryptionMetadata: ArchiveEncryptionMetadata;
  transactionId: string;
  sizeBytes: number | string;
  contentType: string;
  hasCachedArchiveCiphertext?: boolean;
};

type Result = 'enabled' | 'mismatch' | 'failed';
type Phase = 'closed' | 'review' | 'working' | 'summary';

const candidateRoute = '/api/arweave/archive/legacy-recovery-candidates';
const primary = 'gold-filled-btn min-h-11 px-4 py-2 text-sm';
const secondary = 'gold-beveled-btn min-h-11 px-4 py-2 text-sm';

async function loadCandidates(signal: AbortSignal) {
  const all = new Map<string, Candidate>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const path = cursor === null ? candidateRoute : `${candidateRoute}?after=${encodeURIComponent(cursor)}`;
    const response = await fetch(path, { credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal });
    if ([401, 403, 404].includes(response.status)) return [];
    if (!response.ok) throw new Error('The list of older archives could not be loaded.');
    const page = await response.json() as { candidates: Candidate[]; nextCursor: string | null };
    if (!Array.isArray(page.candidates) || (page.nextCursor !== null && typeof page.nextCursor !== 'string')) {
      throw new Error('The list of older archives could not be loaded.');
    }
    for (const item of page.candidates) all.set(item.id, item);
    cursor = page.nextCursor;
    if (cursor !== null) {
      if (cursors.has(cursor)) throw new Error('The list of older archives could not be loaded.');
      cursors.add(cursor);
    }
  } while (cursor !== null);
  return [...all.values()];
}

export default function LegacyArchiveBatchRecovery({ vaultUnlocked, onManaged }: {
  vaultUnlocked: boolean;
  onManaged: (id: string) => void;
}) {
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [reload, setReload] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [phase, setPhase] = useState<Phase>('closed');
  const [target, setTarget] = useState<Candidate[]>([]);
  const [outcomes, setOutcomes] = useState<Record<string, Result>>({});
  const [entryError, setEntryError] = useState('');
  const [canceled, setCanceled] = useState(false);
  const [checking, setChecking] = useState('');
  const [completed, setCompleted] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const operation = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void loadCandidates(controller.signal).then(items => {
      if (!controller.signal.aborted) setCandidates(items);
    }).catch(() => {
      if (!controller.signal.aborted) setLoadError(true);
    });
    return () => controller.abort();
  }, [reload]);

  useEffect(() => {
    function stopOnVaultLock(event: Event) {
      if ((event as CustomEvent<{ active: boolean }>).detail?.active === false) operation.current?.abort();
    }
    window.addEventListener('aeterna:archive-master-change', stopOnVaultLock);
    return () => {
      window.removeEventListener('aeterna:archive-master-change', stopOnVaultLock);
      operation.current?.abort();
      operation.current = null;
    };
  }, []);

  const remaining = candidates.filter(item => !(item.id in outcomes));
  const failed = candidates.filter(item => outcomes[item.id] === 'failed');
  const counts = { enabled: 0, mismatch: 0, failed: 0 };
  for (const outcome of Object.values<Result>(outcomes)) counts[outcome]++;

  function review(items: Candidate[]) {
    setTarget(items);
    setEntryError('');
    setPhase('review');
  }

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (operation.current || !target.length) return;
    const input = field.current;
    const passphrase = input ? input.value : getArchiveMasterPassphrase();
    if (!passphrase) {
      setEntryError('Enter or unlock your vault passphrase to continue.');
      return;
    }
    if (input) input.value = '';
    const controller = new AbortController();
    const { signal } = controller;
    operation.current = controller;
    setCanceled(false);
    setCompleted(0);
    setPhase('working');
    for (const item of target) {
      if (signal.aborted) break;
      setChecking(item.name);
      let result: Result;
      try {
        await enableLegacyArchiveWithPassphrase(item, passphrase, signal, () => downloadVerifiedArchiveCiphertext(item, signal));
        signal.throwIfAborted();
        result = 'enabled';
        onManaged(item.id);
      } catch (error) {
        if (signal.aborted) break;
        result = error instanceof LegacyArchivePassphraseMismatch ? 'mismatch' : 'failed';
      }
      setOutcomes(previous => ({ ...previous, [item.id]: result }));
      setCompleted(count => count + 1);
    }
    if (operation.current !== controller) return;
    operation.current = null;
    setChecking('');
    setCanceled(signal.aborted);
    setPhase('summary');
  }

  if (!loadError && phase === 'closed' && !remaining.length && !failed.length) return null;

  return <section aria-label="Older archive recovery" className="space-y-3 rounded-2xl border border-[#7353a0] bg-[#1b122e] p-5">
    {loadError && <div className="flex flex-wrap items-center gap-3">
      <p role="alert" className="text-sm">The list of older archives could not be loaded.</p>
      <button type="button" className={secondary} onClick={() => { setLoadError(false); setReload(value => value + 1); }}>Retry loading older archives</button>
    </div>}
    {phase === 'closed' && (remaining.length > 0 || failed.length > 0) && <button type="button" className={secondary}
      onClick={() => review(remaining.length ? remaining : failed)}>Enable sign-in recovery for older files</button>}
    {phase === 'review' && <form className="space-y-3" onSubmit={event => void start(event)}>
      <h3 className="font-semibold text-[#fff2a8]">Enable sign-in recovery for older files</h3>
      <p className="text-sm">Aeterna will check {target.length} older {target.length === 1 ? 'archive' : 'archives'} with {vaultUnlocked ? 'your unlocked vault passphrase' : 'the passphrase you enter here'}. Files that verify will open while you’re signed in.</p>
      {!vaultUnlocked && <div>
        <label htmlFor="older-archive-passphrase" className="block text-sm text-[#fff2a8]">Vault passphrase</label>
        <input ref={field} id="older-archive-passphrase" required autoComplete="off" spellCheck={false} type="password"
          className="mt-2 min-h-11 w-full max-w-md rounded-lg border border-[#a181bd] bg-[#120b21] px-3 text-[#fff2a8]" />
      </div>}
      {entryError && <p role="alert" className="text-sm text-rose-200">{entryError}</p>}
      <div className="flex flex-wrap gap-3">
        <button type="submit" className={primary}>Enable recovery for these files</button>
        <button type="button" className={secondary} onClick={() => setPhase('closed')}>Back</button>
      </div>
    </form>}
    {phase === 'working' && <>
      <div role="status" className="space-y-2 text-sm">
        <p>{completed} of {target.length} archives checked</p>
        {checking && <p className="break-all">Checking {checking}</p>}
        <progress aria-label="Older archive recovery progress" className="w-full" max={target.length} value={completed} />
      </div>
      <button type="button" className={secondary} onClick={() => operation.current?.abort()}>Cancel batch</button>
    </>}
    {phase === 'summary' && <>
      <div role="status" className="space-y-2 text-sm">
        <h3 className="font-semibold text-[#fff2a8]">{canceled ? 'Batch canceled' : 'Batch results'}</h3>
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          <p>{counts.enabled} enabled</p>
          <p>{counts.mismatch} passphrase did not match</p>
          <p>{counts.failed} could not be verified</p>
          {remaining.length > 0 && <p>{remaining.length} left to check</p>}
        </div>
      </div>
      <div className="flex flex-wrap gap-3">
        {failed.length > 0 && <button type="button" className={secondary} onClick={() => review(failed)}>Retry failed files</button>}
        {remaining.length > 0 && <button type="button" className={secondary} onClick={() => review(remaining)}>Continue with remaining files</button>}
        <button type="button" className={secondary} onClick={() => setPhase('closed')}>Close batch results</button>
      </div>
    </>}
  </section>;
}
