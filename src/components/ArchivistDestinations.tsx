import { useEffect, useState, type MouseEvent } from 'react';
import { ArrowRight, BookOpen, FileLock2, FolderHeart, Images, KeyRound, Users } from 'lucide-react';
import type { ViewMode } from '../types';
import type { ArchivistProjectSummary } from '../lib/archivistTypes';
import { collectionRouteEvent } from '../lib/savedCollections';
import { SavedCollectionCards, SavedIntakeCollection, savedCollectionLink, selectedSavedCollection } from './SavedIntakeCollections';

function CollectionProjects({ userId, onOpenArchivist, showEmpty }: { userId: string; onOpenArchivist: () => void; showEmpty:boolean }) {
  const [projects, setProjects] = useState<ArchivistProjectSummary[]>([]);
  const [requestStatus, setRequestStatus] = useState<'loading' | 'done' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setRequestStatus('loading');

    async function load() {
      try {
        const response = await fetch('/api/archivist/projects', { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) throw new Error('Could not load archiving projects.');
        const body: { projects: ArchivistProjectSummary[] } = await response.json();
        if (controller.signal.aborted) return;
        setProjects(body.projects.filter(project => project.status === 'approved'));
        setRequestStatus('done');
      } catch {
        if (!controller.signal.aborted) setRequestStatus('failed');
      }
    }

    void load();
    return () => controller.abort();
  }, [userId, attempt]);

  if (requestStatus === 'loading') return <p className="text-[#D8CCE8]" role="status">Opening collections…</p>;
  if (requestStatus === 'failed') return (
    <div>
      <p className="text-rose-200" role="alert">Your collections could not be loaded.</p>
      <button type="button" onClick={() => setAttempt(current => current + 1)} className="gold-beveled-btn mt-3 min-h-11 px-4 text-sm">Try again</button>
    </div>
  );
  if (!projects.length && !showEmpty) return null;
  if (!projects.length) return (
    <div className="rounded-2xl border border-[#DFB260]/25 bg-[#160C28] p-5 sm:p-7">
      <FolderHeart aria-hidden="true" className="mb-4 h-7 w-7 text-[#F5D77F]" />
      <h2 className="text-lg font-semibold text-[#FFF2A8]">Start your first collection</h2>
      <p className="mt-2 text-sm text-[#D8CCE8]">Your collections appear here after you save them from archive review.</p>
      <button type="button" onClick={onOpenArchivist} className="gold-filled-btn mt-5 min-h-11 px-4 text-sm">Open My Permanent Archive</button>
    </div>
  );
  return (
    <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {projects.map(project => (
        <li key={project.id}>
          <a href={`/?archivistProject=${encodeURIComponent(project.id)}#archivist`} className="flex h-full gap-3 rounded-2xl border border-[#DFB260]/30 bg-[#160C28] p-5 text-[#FFF2A8] hover:border-[#F5D77F]">
            <FolderHeart aria-hidden="true" className="mt-0.5 h-6 w-6 shrink-0 text-[#F5D77F]" />
            <span className="min-w-0 grow">
              <span className="block break-words font-semibold">{project.title}</span>
              <span className="mt-1 block text-sm text-[#D8CCE8]">
                {project.albumCount} {project.albumCount === 1 ? 'album' : 'albums'} · {project.itemCount} {project.itemCount === 1 ? 'memory' : 'memories'}
              </span>
            </span>
            <ArrowRight aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-[#F5D77F]" />
          </a>
        </li>
      ))}
    </ul>
  );
}

function useCollectionNavigation() {
  const [selected,setSelected] = useState(selectedSavedCollection);
  useEffect(() => {
    const sync = () => setSelected(selectedSavedCollection());
    sync();
    window.addEventListener('popstate',sync);
    window.addEventListener(collectionRouteEvent,sync);
    return () => {
      window.removeEventListener('popstate',sync);
      window.removeEventListener(collectionRouteEvent,sync);
    };
  },[]);
  function navigate(id?: string, event?: MouseEvent<HTMLAnchorElement>) {
    if (event && (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)) return;
    event?.preventDefault();
    const url = new URL(savedCollectionLink(id),window.location.href);
    if (window.location.href !== url.href) window.history.pushState(window.history.state,'',url);
    setSelected(id || null);
    window.scrollTo({top:0,behavior:'instant'});
  }
  return { selected,navigate };
}

function CollectionsWorkspace({userId,onOpenArchivist}: {userId:string;onOpenArchivist:()=>void}) {
  const {selected,navigate} = useCollectionNavigation();
  const [savedPresence,setSavedPresence] = useState<'loading'|'empty'|'present'|'failed'>('loading');
  const [notice,setNotice] = useState('');

  if (selected) return <div key={selected}><SavedIntakeCollection id={selected} onBack={event => navigate(undefined,event)} onDeleted={() => {
    setNotice('Collection removed. Its private copies are being deleted.');
    navigate();
  }} /></div>;

  return (
    <div className="space-y-4">
      {notice && <p role="status" className="text-[#D8CCE8]">{notice}</p>}
      <SavedCollectionCards onPresence={setSavedPresence} onOpen={(event,id) => { setNotice(''); navigate(id,event); }} />
      <CollectionProjects userId={userId} onOpenArchivist={onOpenArchivist} showEmpty={savedPresence==='empty' || savedPresence==='failed'} />
    </div>
  );
}

export function ArchivistCollections({ userId, onOpenArchivist, onOpenMemories, onSignIn }: {
  userId: string | null;
  onOpenArchivist: () => void;
  onOpenMemories: () => void;
  onSignIn: () => void;
}) {
  return (
    <section className="space-y-6 pb-8" aria-labelledby="collections-heading">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 id="collections-heading" className="font-cinzel text-3xl font-bold text-[#FFF2A8] sm:text-4xl">My Collections</h1>
          <p className="mt-2 text-[#D8CCE8]">Open a saved collection to review its private copies or check its permanent archive.</p>
        </div>
        {userId && (
          <button type="button" onClick={onOpenMemories} className="gold-beveled-btn flex min-h-11 items-center gap-2 px-4 text-sm">
            <Images aria-hidden="true" className="h-4 w-4" /> Browse vault memories
          </button>
        )}
      </div>
      {userId
        ? <div key={userId}><CollectionsWorkspace userId={userId} onOpenArchivist={onOpenArchivist} /></div>
        : <button type="button" onClick={onSignIn} className="gold-filled-btn min-h-11 px-4 text-sm">Sign in to see your collections</button>}
    </section>
  );
}

const familyTools = [
  { view: 'inheritance', label: 'Family Access', description: 'Manage the people you trust and who can access your vault.', icon: Users },
  { view: 'legacy', label: 'Letters', description: 'Write personal messages for the people you love.', icon: BookOpen },
  { view: 'memorials', label: 'Memorials', description: 'Remember loved ones through stories and photos.', icon: FolderHeart },
  { view: 'locker', label: 'Important Documents', description: 'Open the vault for family records.', icon: FileLock2 },
] as const;

export function ArchivistFamily({ signedIn, onSelectView, onSignIn }: {
  signedIn: boolean;
  onSelectView: (view: ViewMode) => void;
  onSignIn: () => void;
}) {
  return (
    <section className="space-y-6 pb-8" aria-labelledby="family-heading">
      <div>
        <h1 id="family-heading" className="font-cinzel text-3xl font-bold text-[#FFF2A8] sm:text-4xl">Family</h1>
        <p className="mt-2 text-[#D8CCE8]">Keep family connections, letters and important records together.</p>
      </div>
      <a href="/family-recovery" className="flex w-fit min-h-11 items-center gap-2 rounded-xl border border-[#DFB260]/35 bg-[#1C102E] px-4 text-sm font-semibold text-[#FFF2A8] hover:border-[#F5D77F]">
        <KeyRound aria-hidden="true" className="h-4 w-4" /> Open Family Recovery
      </a>
      {signedIn ? (
        <div className="grid gap-3 sm:grid-cols-2">
          {familyTools.map(({ view, label, description, icon: Icon }) => (
            <button key={view} type="button" onClick={() => onSelectView(view)} className="flex gap-3 rounded-2xl border border-[#DFB260]/30 bg-[#160C28] p-5 text-left hover:border-[#F5D77F]">
              <Icon aria-hidden="true" className="mt-0.5 h-5 w-5 shrink-0 text-[#F5D77F]" />
              <span>
                <span className="block font-semibold text-[#FFF2A8]">{label}</span>
                <span className="mt-1 block text-sm text-[#D8CCE8]">{description}</span>
              </span>
            </button>
          ))}
        </div>
      ) : <button type="button" onClick={onSignIn} className="gold-filled-btn min-h-11 px-4 text-sm">Sign in to manage Family Access</button>}
    </section>
  );
}
