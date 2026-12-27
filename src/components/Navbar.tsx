import { useEffect, useRef } from 'react';
import type { LucideIcon } from 'lucide-react';
import {
  Archive, BookOpen, ChevronDown, FileText, HardDrive, House, Images, KeyRound,
  Lock, Settings, Sparkles, Trash2, Users, Wallet,
} from 'lucide-react';
import type { UserProfile, ViewMode } from '../types';
import { AeternaLogo } from './AeternaLogo';
import { GlobalImportIndicator } from './GlobalImportIndicator';

interface NavbarProps {
  currentView: ViewMode;
  onSelectView: (view: ViewMode) => void;
  onOpenWallet: () => void;
  currentUser: UserProfile | null;
  onOpenAuth: () => void;
}

const destinations: { id: ViewMode; label: string; icon: LucideIcon }[] = [
  { id: 'archivist', label: 'My Archivist', icon: Sparkles },
  { id: 'collections', label: 'My Collections', icon: Images },
  { id: 'family', label: 'Family', icon: Users },
  { id: 'account', label: 'My Account', icon: Settings },
];

const relatedViews: Partial<Record<ViewMode, ViewMode>> = {
  search: 'collections', empty: 'collections',
  inheritance: 'family', legacy: 'family', memorials: 'family', locker: 'family',
  immortal: 'account', storage: 'account', recycle: 'account', audit: 'account',
};

const vaultTools: { id: ViewMode; label: string; icon: LucideIcon }[] = [
  { id: 'dashboard', label: 'Vault overview', icon: House },
  { id: 'immortal', label: 'Vault Security', icon: Archive },
  { id: 'imports', label: 'Import activity', icon: FileText },
  { id: 'storage', label: 'Storage', icon: HardDrive },
  { id: 'recycle', label: 'Recycle bin', icon: Trash2 },
  { id: 'audit', label: 'Activity log', icon: BookOpen },
  { id: 'pricing', label: 'Plans', icon: Lock },
];

const utilityClass = 'flex min-h-10 w-full items-center gap-3 rounded-lg px-3 text-left text-sm text-[#E8DDF5] hover:bg-[#DFB260]/15 focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#FFF2A8]';

export function Navbar({ currentView, onSelectView, onOpenWallet, currentUser, onOpenAuth }: NavbarProps) {
  const moreMenu = useRef<HTMLDetailsElement>(null);
  const activeView = relatedViews[currentView] ?? currentView;

  useEffect(() => {
    function closeOutside(event: PointerEvent) {
      if (event.target instanceof Node && !moreMenu.current?.contains(event.target)) closeMore();
    }
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || !moreMenu.current?.open) return;
      closeMore();
      moreMenu.current.querySelector('summary')?.focus();
    }

    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, []);

  function closeMore() {
    if (moreMenu.current) moreMenu.current.open = false;
  }

  function select(view: ViewMode) {
    closeMore();
    onSelectView(view);
    if (view === 'account' && !currentUser) onOpenAuth();
  }

  function renderDestinations(mobile: boolean) {
    return destinations.map(({ id, label, icon: Icon }) => {
      const active = activeView === id;
      const layout = mobile
        ? 'flex-col justify-center gap-1 px-1 text-[11px] sm:text-xs'
        : 'items-center gap-2 whitespace-nowrap px-2.5 text-[13px] lg:px-3.5 lg:text-sm';
      const state = active ? 'bg-[#DFB260]/15 text-[#FFF2A8]' : 'text-[#D8CCE8] hover:bg-white/5 hover:text-white';
      return (
        <button
          key={id}
          type="button"
          id={mobile ? undefined : `nav-link-${id}`}
          onClick={() => select(id)}
          aria-current={active ? 'page' : undefined}
          className={`flex min-h-12 rounded-xl font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#FFF2A8] ${layout} ${state}`}
        >
          <Icon aria-hidden="true" className={mobile ? 'h-5 w-5' : 'h-4 w-4'} />
          <span>{label}</span>
        </button>
      );
    });
  }

  return (
    <>
      <header id="main-header" className="sticky top-0 z-40 border-b border-[#DFB260]/25 bg-[#120B21]/95 text-[#E8DDF5] backdrop-blur-xl">
        <div className="mx-auto flex h-16 max-w-[1500px] items-center justify-between gap-2 px-4 sm:px-6 md:h-[72px]">
          <button type="button" onClick={() => select(currentUser ? 'archivist' : 'landing')} aria-label="Aeterna home" className="rounded-xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#FFF2A8]">
            <AeternaLogo size="sm" showTitle={false} />
          </button>
          <nav aria-label="Primary navigation" className="hidden grow items-center justify-center gap-0.5 md:flex lg:gap-1">
            {renderDestinations(false)}
          </nav>
          <div className="flex shrink-0 items-center gap-2">
            <GlobalImportIndicator enabled={Boolean(currentUser)} onOpen={() => select('imports')} />
            <details ref={moreMenu} className="relative">
              <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1.5 rounded-xl px-2 text-sm font-semibold text-[#D8CCE8] hover:bg-white/5 hover:text-white [&::-webkit-details-marker]:hidden">
                More <ChevronDown className="h-4 w-4" aria-hidden="true" />
              </summary>
              <div className="absolute right-0 top-full mt-2 max-h-[calc(100dvh-6rem)] w-60 overflow-auto rounded-2xl border border-[#DFB260]/35 bg-[#120B21] p-2 shadow-2xl">
                <a className={utilityClass} href="/family-recovery">
                  <KeyRound className="h-4 w-4 text-[#F5D77F]" aria-hidden="true" /> Family Recovery
                </a>
                <div className="my-1 border-t border-[#DFB260]/20" />
                {vaultTools.map(({ id, label, icon: Icon }) => (
                  <button key={id} type="button" onClick={() => select(id)} className={utilityClass}>
                    <Icon className="h-4 w-4 text-[#F5D77F]" aria-hidden="true" /> {label}
                  </button>
                ))}
                <button type="button" onClick={() => { closeMore(); onOpenWallet(); }} className={utilityClass}>
                  <Wallet className="h-4 w-4 text-[#F5D77F]" aria-hidden="true" /> Archive wallet
                </button>
              </div>
            </details>
            {!currentUser && (
              <button id="btn-user-profile" type="button" onClick={onOpenAuth} className="min-h-11 whitespace-nowrap rounded-xl border border-[#DFB260]/35 px-3 text-sm font-semibold text-[#FFF2A8] hover:bg-white/5">
                Sign in
              </button>
            )}
          </div>
        </div>
      </header>

      <nav aria-label="Mobile navigation" className="fixed inset-x-0 bottom-0 z-50 grid grid-cols-4 border-t border-[#DFB260]/30 bg-[#120B21] px-1 pb-[max(env(safe-area-inset-bottom),0.25rem)] pt-1 md:hidden">
        {renderDestinations(true)}
      </nav>
    </>
  );
}
