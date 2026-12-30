import React, { lazy, Suspense, useState, useEffect } from 'react';
import { ViewMode, MemoryItem, LegacyLetter, MemorialShrine, WalletState, Heir, InheritanceTriggerConfig, UserProfile } from './types';
import { INITIAL_MEMORIES, INITIAL_LETTERS, INITIAL_MEMORIALS, INITIAL_HEIRS, INITIAL_TRIGGER_CONFIG } from './data/mockData';
import { setVaultItem, getVaultItem, removeVaultItem, safeSetLocalStorage } from './lib/storage';
import { clearArchiveMasterPassphrase } from './lib/archiveMasterSession';
import { archiveIntakeRouteEvent } from './lib/intakeClient';
import { collectionRouteEvent } from './lib/savedCollections';
import { Navbar } from './components/Navbar';
import { ArchivistUploadModal } from './components/ArchivistUploadModal';
import { BackgroundImportProgress } from './components/BackgroundImportProgress';
import { CloudImportModal, type ImportedCloudMedia } from './components/CloudImportModal';
import { UploadModal } from './components/UploadModal';
import { VideoRecorderModal } from './components/VideoRecorderModal';
import { WalletModal } from './components/WalletModal';
import { ConciergeChatModal } from './components/ConciergeChatModal';
import { AuthModal } from './components/AuthModal';
import { VaultExportModal } from './components/VaultExportModal';
import { NotificationProvider } from './components/NotificationSystem';

const lazyNamed = <T extends Record<string, unknown>, K extends keyof T>(loader: () => Promise<T>, name: K) =>
  lazy(async () => ({ default: (await loader())[name] as React.ComponentType<any> }));

const DashboardView = lazyNamed(() => import('./components/DashboardView'), 'DashboardView');
const LandingView = lazyNamed(() => import('./components/LandingView'), 'LandingView');
const PricingView = lazyNamed(() => import('./components/PricingView'), 'PricingView');
const LegacyView = lazyNamed(() => import('./components/LegacyView'), 'LegacyView');
const SearchView = lazyNamed(() => import('./components/SearchView'), 'SearchView');
const EmptyView = lazyNamed(() => import('./components/EmptyView'), 'EmptyView');
const MemorialsView = lazyNamed(() => import('./components/MemorialsView'), 'MemorialsView');
const LockerView = lazyNamed(() => import('./components/LockerView'), 'LockerView');
const InheritanceView = lazyNamed(() => import('./components/InheritanceView'), 'InheritanceView');
const ImmortalGatewayView = lazyNamed(() => import('./components/ImmortalGatewayView'), 'ImmortalGatewayView');
const AuditView = lazyNamed(() => import('./components/AuditView'), 'AuditView');
const ImportHistoryView = lazyNamed(() => import('./components/ImportHistoryView'), 'ImportHistoryView');
const RecycleBinView = lazyNamed(() => import('./components/RecycleBinView'), 'RecycleBinView');
const StorageManagementView = lazyNamed(() => import('./components/StorageManagementView'), 'StorageManagementView');
const AccountManagementView = lazyNamed(() => import('./components/AccountManagementView'), 'AccountManagementView');
const ArchivistServiceView = lazyNamed(() => import('./components/ArchivistServiceView'), 'ArchivistServiceView');
const ArchivistCollections = lazyNamed(() => import('./components/ArchivistDestinations'), 'ArchivistCollections');
const ArchivistFamily = lazyNamed(() => import('./components/ArchivistDestinations'), 'ArchivistFamily');

const viewRoutes: ReadonlySet<string> = new Set<ViewMode>([
  'landing', 'archivist', 'collections', 'family', 'dashboard', 'imports', 'account',
  'storage', 'recycle', 'search', 'audit', 'immortal', 'inheritance', 'legacy',
  'memorials', 'locker', 'pricing', 'empty',
]);

export default function App() {
  const [currentView, setCurrentView] = useState<ViewMode>('landing');
  const [searchQuery, setSearchQuery] = useState('');
  
  // User Authentication State
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(() => {
    if (typeof window === 'undefined') return null;
    try {
      const saved = localStorage.getItem('aeterna_user_profile');
      if (saved) return JSON.parse(saved);
    } catch (e) {
      console.error('Failed to parse saved user profile', e);
    }
    return null;
  });

  useEffect(() => {
    fetch("/api/auth/me")
      .then(async response => response.ok ? response.json() : null)
      .then(result => {
        if (!result) return;
        setCurrentUser(result.user || null);
        if (result.user) {
          localStorage.setItem("aeterna_user_profile", JSON.stringify(result.user));
          if (!window.location.hash && window.location.pathname === '/') {
            const url = new URL(window.location.href);
            url.hash = 'archivist';
            window.history.replaceState(window.history.state, '', url);
            setCurrentView('archivist');
          }
        } else localStorage.removeItem("aeterna_user_profile");
      })
      .catch(() => undefined);
  }, []);

  // App State collections initialized with persistent localStorage support
  const [memories, setMemories] = useState<MemoryItem[]>(() => {
    if (typeof window === 'undefined') return INITIAL_MEMORIES;
    try {
      if (localStorage.getItem('aeterna_demo_cleared') === 'true') {
        const saved = localStorage.getItem('aeterna_memories');
        return saved ? JSON.parse(saved) : [];
      }
      const saved = localStorage.getItem('aeterna_memories');
      return saved ? JSON.parse(saved) : INITIAL_MEMORIES;
    } catch {
      return INITIAL_MEMORIES;
    }
  });

  const [letters, setLetters] = useState<LegacyLetter[]>(() => {
    if (typeof window === 'undefined') return INITIAL_LETTERS;
    try {
      if (localStorage.getItem('aeterna_demo_cleared') === 'true') {
        const saved = localStorage.getItem('aeterna_letters');
        return saved ? JSON.parse(saved) : [];
      }
      const saved = localStorage.getItem('aeterna_letters');
      return saved ? JSON.parse(saved) : INITIAL_LETTERS;
    } catch {
      return INITIAL_LETTERS;
    }
  });

  const [memorials, setMemorials] = useState<MemorialShrine[]>(() => {
    if (typeof window === 'undefined') return INITIAL_MEMORIALS;
    try {
      if (localStorage.getItem('aeterna_demo_cleared') === 'true') {
        return [];
      }
      const saved = localStorage.getItem('aeterna_memorials');
      return saved ? JSON.parse(saved) : INITIAL_MEMORIALS;
    } catch {
      return INITIAL_MEMORIALS;
    }
  });

  const [heirs, setHeirs] = useState<Heir[]>(() => {
    if (typeof window === 'undefined') return INITIAL_HEIRS;
    try {
      if (localStorage.getItem('aeterna_demo_cleared') === 'true') {
        return [];
      }
      const saved = localStorage.getItem('aeterna_heirs');
      return saved ? JSON.parse(saved) : INITIAL_HEIRS;
    } catch {
      return INITIAL_HEIRS;
    }
  });

  const [triggerConfig, setTriggerConfig] = useState<InheritanceTriggerConfig>(INITIAL_TRIGGER_CONFIG);
  const [vaultHydrated, setVaultHydrated] = useState(false);

  // Prefer the authenticated server vault, with IndexedDB as an offline fallback.
  useEffect(() => {
    async function hydrateFromVault() {
      setVaultHydrated(false);
      const isDemoCleared = localStorage.getItem('aeterna_demo_cleared') === 'true';

      // 1. Try loading from server persistent storage first
      try {
        const res = await fetch('/api/vault/data');
        if (res.ok) {
          const body = await res.json();
          if (body.data) {
            if (Array.isArray(body.data.memories)) setMemories(body.data.memories);
            if (Array.isArray(body.data.letters)) setLetters(body.data.letters);
            if (Array.isArray(body.data.heirs)) setHeirs(body.data.heirs);
            if (Array.isArray(body.data.memorials)) setMemorials(body.data.memorials);
            setVaultHydrated(true);
            return;
          }
        }
      } catch (err) {
        console.warn('Server vault fetch notice, using IndexedDB fallback:', err);
      }

      // 2. Fallback to IndexedDB / local storage
      const dbMemories = await getVaultItem<MemoryItem[]>('aeterna_memories');
      if (dbMemories !== null) {
        setMemories(dbMemories);
      } else if (isDemoCleared) {
        setMemories([]);
      }

      const dbLetters = await getVaultItem<LegacyLetter[]>('aeterna_letters');
      if (dbLetters !== null) {
        setLetters(dbLetters);
      } else if (isDemoCleared) {
        setLetters([]);
      }

      const dbMemorials = await getVaultItem<MemorialShrine[]>('aeterna_memorials');
      if (dbMemorials !== null) {
        setMemorials(dbMemorials);
      }

      const dbHeirs = await getVaultItem<Heir[]>('aeterna_heirs');
      if (dbHeirs !== null) {
        setHeirs(dbHeirs);
      }
      setVaultHydrated(true);
    }
    hydrateFromVault();
  }, [currentUser?.id]);

  // Sync authenticated vault state to server whenever vault items are updated
  useEffect(() => {
    if (!currentUser || !vaultHydrated) return;
    const timer = setTimeout(() => {
      fetch('/api/vault/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ memories, letters, heirs, memorials })
      }).catch(err => console.warn('Vault server sync notice:', err));
    }, 1000);
    return () => clearTimeout(timer);
  }, [memories, letters, heirs, memorials, currentUser?.id, vaultHydrated]);

  // Clear demo content handler
  const handleClearDemoContent = () => {
    setMemories([]);
    setLetters([]);
    setMemorials([]);
    setHeirs([]);
    try {
      safeSetLocalStorage('aeterna_demo_cleared', 'true');
      setVaultItem('aeterna_memories', []);
      setVaultItem('aeterna_letters', []);
      setVaultItem('aeterna_memorials', []);
      setVaultItem('aeterna_heirs', []);
    } catch (e) {
      console.error('Failed to clear demo state', e);
    }
  };

  // Restore demo content handler
  const handleRestoreDemoContent = () => {
    setMemories(INITIAL_MEMORIES);
    setLetters(INITIAL_LETTERS);
    setMemorials(INITIAL_MEMORIALS);
    setHeirs(INITIAL_HEIRS);
    try {
      localStorage.removeItem('aeterna_demo_cleared');
      removeVaultItem('aeterna_memories');
      removeVaultItem('aeterna_letters');
      removeVaultItem('aeterna_memorials');
      removeVaultItem('aeterna_heirs');
    } catch (e) {
      console.error('Failed to restore demo state', e);
    }
  };

  // Wallet State
  const [walletState, setWalletState] = useState<WalletState>({
    isConnected: true,
    address: '0x71C92a4f9a',
    balanceAr: 2450,
    nodeLatencyMs: 14,
    encryptionKeyStatus: 'Verified'
  });

  // Modal Visibility
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [archivistUploadOpen, setArchivistUploadOpen] = useState(false);
  const [archivistCloudOpen, setArchivistCloudOpen] = useState(false);
  const [monitorArchivistImports, setMonitorArchivistImports] = useState(false);
  const [archivistSourcesVersion, setArchivistSourcesVersion] = useState(0);
  const [videoRecorderOpen, setVideoRecorderOpen] = useState(false);
  const [walletModalOpen, setWalletModalOpen] = useState(false);
  const [conciergeModalOpen, setConciergeModalOpen] = useState(false);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authModalMode, setAuthModalMode] = useState<'signin' | 'signup'>('signin');
  const [exportModalOpen, setExportModalOpen] = useState(false);

  // Restore backup handler
  const handleRestoreBackup = (backupData: {
    memories: MemoryItem[];
    letters: LegacyLetter[];
    memorials: MemorialShrine[];
    heirs: Heir[];
  }) => {
    if (backupData.memories) setMemories(backupData.memories);
    if (backupData.letters) setLetters(backupData.letters);
    if (backupData.memorials) setMemorials(backupData.memorials);
    if (backupData.heirs) setHeirs(backupData.heirs);

    try {
      if (backupData.memories) setVaultItem('aeterna_memories', backupData.memories);
      if (backupData.letters) setVaultItem('aeterna_letters', backupData.letters);
      if (backupData.memorials) setVaultItem('aeterna_memorials', backupData.memorials);
      if (backupData.heirs) setVaultItem('aeterna_heirs', backupData.heirs);
      localStorage.removeItem('aeterna_demo_cleared');
    } catch (e) {
      console.error('Failed to save restored backup to vault storage', e);
    }
  };

  function selectView(view: ViewMode) {
    const url = new URL(window.location.href);
    const selectedCollection = url.searchParams.has('intakeCollection');
    const selectedIntake = url.searchParams.has('intake');
    url.searchParams.delete('archivistProject');
    url.searchParams.delete('intake');
    url.searchParams.delete('intakeCollection');
    url.hash = view;
    if (url.href !== window.location.href) window.history.pushState(window.history.state, '', url);
    setCurrentView(view);
    if (view === 'collections' && selectedCollection) window.dispatchEvent(new Event(collectionRouteEvent));
    if (view === 'archivist' && selectedIntake) window.dispatchEvent(new Event(archiveIntakeRouteEvent));
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  function openAuth(mode: 'signin' | 'signup' = 'signin') {
    setAuthModalMode(mode);
    setAuthModalOpen(true);
  }

  useEffect(() => {
    const oldResetToken = new URLSearchParams(window.location.search).get('resetToken');
    if (oldResetToken && /^[A-Za-z0-9_-]{43}$/.test(oldResetToken)) {
      window.location.replace(`/recover#legacy=${oldResetToken}`);
      return;
    }
    const handleUrlRoute = () => {
      const route = window.location.hash.slice(1).toLowerCase() || window.location.pathname.slice(1).toLowerCase();
      if (route === 'login' || route === 'signup') {
        openAuth(route === 'login' ? 'signin' : 'signup');
      } else if (viewRoutes.has(route)) {
        setAuthModalOpen(false);
        setCurrentView(route as ViewMode);
      } else if (!route) {
        setAuthModalOpen(false);
        setCurrentView('landing');
      }
    };

    handleUrlRoute();
    window.addEventListener('popstate', handleUrlRoute);
    window.addEventListener('hashchange', handleUrlRoute);
    return () => {
      window.removeEventListener('popstate', handleUrlRoute);
      window.removeEventListener('hashchange', handleUrlRoute);
    };
  }, []);

  // Sync user profile to localStorage
  const handleSignIn = (user: UserProfile) => {
    setCurrentUser(user);
    if (currentView === 'landing' || ['#login', '#signup'].includes(window.location.hash)) {
      const url = new URL(window.location.href);
      url.hash = 'archivist';
      window.history.replaceState(window.history.state, '', url);
      setCurrentView('archivist');
    }
    try {
      localStorage.setItem('aeterna_user_profile', JSON.stringify(user));
    } catch (e) {
      console.error('Failed to save user session', e);
    }
  };

  const handleSignOut = () => {
    clearArchiveMasterPassphrase();
    setCurrentUser(null);
    setArchivistUploadOpen(false);
    setArchivistCloudOpen(false);
    setMonitorArchivistImports(false);
    selectView('landing');
    try {
      localStorage.removeItem('aeterna_user_profile');
    } catch (e) {
      console.error('Failed to clear user session', e);
    }
  };

  function openArchivistImport() {
    if (!currentUser) {
      openAuth();
      return;
    }
    setMonitorArchivistImports(true);
    setArchivistCloudOpen(true);
  }

  function refreshArchivistSources() {
    setArchivistSourcesVersion(version => version + 1);
  }

  function addImportedMemories(incoming: MemoryItem[]) {
    if (!incoming.length) return;
    setMemories(previous => {
      const mediaIds = new Set(previous.map(item => item.mediaId));
      const updated = [
        ...incoming.filter(item => !(item.mediaId && mediaIds.has(item.mediaId))),
        ...previous,
      ];
      void setVaultItem('aeterna_memories', updated);
      return updated;
    });
  }

  function handleArchivistCloudMedia(items: ImportedCloudMedia[]) {
    if (!items.length) return;
    const imported: MemoryItem[] = items.map(item => {
      const isVideo = item.mimeType.startsWith('video/');
      const isPhoto = item.mimeType.startsWith('image/');
      return {
        id: `cloud-${item.mediaId}`,
        mediaId: item.mediaId,
        title: item.name,
        date: item.createdTime?.slice(0, 10) || new Date().toISOString().slice(0, 10),
        sourceCreatedAt: item.createdTime || undefined,
        sourceProvider: item.sourceProvider || undefined,
        description: '',
        category: 'Family',
        imageUrl: isPhoto ? item.mediaUrl : undefined,
        videoUrl: isVideo ? item.mediaUrl : undefined,
        thumbnailUrl: item.thumbnailUrl || undefined,
        mediaType: isPhoto ? 'photo' : isVideo ? 'video' : 'document',
        albumName: item.albumName || undefined,
        fileSizeBytes: item.size,
        encryptionLevel: 'Standard',
        visibility: 'private',
        tags: [],
      };
    });
    addImportedMemories(imported);
    refreshArchivistSources();
  }

  const handleAddMemory = (newMemories: MemoryItem | MemoryItem[]) => {
    const itemsToAdd = Array.isArray(newMemories) ? newMemories : [newMemories];
    setMemories(prev => {
      const updated = [...itemsToAdd, ...prev];
      setVaultItem('aeterna_memories', updated);
      return updated;
    });
  };

  const handleUpdateMemoriesList = (updatedMemories: MemoryItem[]) => {
    setMemories(updatedMemories);
    setVaultItem('aeterna_memories', updatedMemories);
  };

  const handleAddLetter = (newLetter: LegacyLetter) => {
    setLetters(prev => {
      const updated = [newLetter, ...prev];
      setVaultItem('aeterna_letters', updated);
      return updated;
    });
  };

  const handleDeleteLetter = (id: string) => {
    setLetters(prev => {
      const updated = prev.filter(l => l.id !== id);
      setVaultItem('aeterna_letters', updated);
      return updated;
    });
  };

  const handleDeleteMemory = (id: string) => {
    setMemories(prev => {
      const updated = prev.filter(m => m.id !== id);
      setVaultItem('aeterna_memories', updated);
      return updated;
    });
  };

  const handleDeleteMemorial = (id: string) => {
    setMemorials(prev => {
      const updated = prev.filter(m => m.id !== id);
      setVaultItem('aeterna_memorials', updated);
      return updated;
    });
  };

  const handleToggleCandle = (id: string) => {
    setMemorials(prev => {
      const updated = prev.map(m => {
        if (m.id === id) {
          const isNowLit = !m.candleLitToday;
          const currentCount = m.candlesLitCount || 100;
          return {
            ...m,
            candleLitToday: isNowLit,
            candlesLitCount: isNowLit ? currentCount + 1 : Math.max(0, currentCount - 1),
            tributesCount: isNowLit ? m.tributesCount + 1 : m.tributesCount
          };
        }
        return m;
      });
      setVaultItem('aeterna_memorials', updated);
      return updated;
    });
  };

  const handleOfferFlowers = (id: string) => {
    setMemorials(prev => {
      const updated = prev.map(m => {
        if (m.id === id) {
          return {
            ...m,
            flowersOfferedCount: (m.flowersOfferedCount || 0) + 1,
            tributesCount: m.tributesCount + 1
          };
        }
        return m;
      });
      setVaultItem('aeterna_memorials', updated);
      return updated;
    });
  };

  const handleAddTribute = (shrineId: string, tribute: import('./types').TributeNote) => {
    setMemorials(prev => {
      const updated = prev.map(m => {
        if (m.id === shrineId) {
          const existingTributes = m.tributes || [];
          return {
            ...m,
            tributes: [tribute, ...existingTributes],
            tributesCount: m.tributesCount + 1
          };
        }
        return m;
      });
      setVaultItem('aeterna_memorials', updated);
      return updated;
    });
  };

  const handleAddMemorial = (newShrine: MemorialShrine) => {
    setMemorials(prev => {
      const updated = [newShrine, ...prev];
      setVaultItem('aeterna_memorials', updated);
      return updated;
    });
  };

  const handleEditMemorial = (updatedShrine: MemorialShrine) => {
    setMemorials(prev => {
      const updated = prev.map(m => m.id === updatedShrine.id ? updatedShrine : m);
      setVaultItem('aeterna_memorials', updated);
      return updated;
    });
  };

  const handleToggleWalletConnect = () => {
    setWalletState(prev => ({
      ...prev,
      isConnected: !prev.isConnected
    }));
  };

  const handleAddHeir = (newHeir: Heir) => {
    setHeirs(prev => [...prev, newHeir]);
  };

  const handleRemoveHeir = (heirId: string) => {
    setHeirs(prev => prev.filter(h => h.id !== heirId));
  };

  const handleUpdateHeirRole = (heirId: string, role: Heir['accessRole']) => {
    setHeirs(prev => prev.map(h => h.id === heirId ? { ...h, accessRole: role } : h));
  };

  return (
    <NotificationProvider onViewAuditLog={() => selectView('audit')}>
      <div className="relative min-h-screen pb-24 font-sans text-[#E8DDF5] antialiased selection:bg-[#DFB260] selection:text-[#120B21] md:pb-12">
      
      {/* Top Header Navigation (hidden on landing page for clean full-screen experience) */}
      {currentView !== 'landing' && (
        <Navbar
          currentView={currentView}
          onSelectView={selectView}
          onOpenWallet={() => setWalletModalOpen(true)}
          currentUser={currentUser}
          onOpenAuth={() => openAuth()}
        />
      )}

      {/* Main View Container */}
      <Suspense fallback={<div role="status" className="min-h-[40vh] px-6 py-16 text-center text-sm text-[#C8B1E4]">Opening vault…</div>}>
      {currentView === 'landing' ? (
        <div className="w-full min-h-screen">
          <LandingView currentUser={currentUser} />
        </div>
      ) : (
        <main className="mx-auto max-w-7xl px-4 pt-6 sm:px-6 lg:px-8 lg:pt-8">
          {currentUser && monitorArchivistImports && (
            <div hidden={currentView !== 'archivist'}>
              <BackgroundImportProgress onImported={handleArchivistCloudMedia} />
            </div>
          )}
          {currentView === 'archivist' && (
            <ArchivistServiceView
              user={currentUser}
              onSignIn={() => openAuth()}
              onOpenCollections={() => selectView('collections')}
              onOpenImports={openArchivistImport}
              onAddFiles={() => currentUser ? setArchivistUploadOpen(true) : openAuth()}
              sourcesVersion={archivistSourcesVersion}
            />
          )}
          {currentView === 'collections' && (
            <ArchivistCollections
              userId={currentUser?.id ?? null}
              onOpenArchivist={() => selectView('archivist')}
              onOpenMemories={() => { setSearchQuery(''); selectView('search'); }}
              onSignIn={() => openAuth()}
            />
          )}
          {currentView === 'family' && (
            <ArchivistFamily signedIn={Boolean(currentUser)} onSelectView={selectView} onSignIn={() => openAuth()} />
          )}
          {currentView === 'dashboard' && (
            <DashboardView
              onSelectView={selectView}
              onOpenUpload={() => setUploadModalOpen(true)}
              onOpenVideoRecorder={() => setVideoRecorderOpen(true)}
              onOpenConcierge={() => setConciergeModalOpen(true)}
              memories={memories}
              memorials={memorials}
              heirs={heirs}
              currentUser={currentUser}
              onClearDemoContent={handleClearDemoContent}
              onRestoreDemoContent={handleRestoreDemoContent}
            />
          )}

        {currentView === 'pricing' && (
          <PricingView onSelectView={selectView} />
        )}

        {currentView === 'legacy' && (
          <LegacyView
            onSelectView={selectView}
            letters={letters}
            onAddLetter={handleAddLetter}
            onDeleteLetter={handleDeleteLetter}
            onOpenConcierge={() => setConciergeModalOpen(true)}
            onOpenVideoRecorder={() => setVideoRecorderOpen(true)}
          />
        )}

        {currentView === 'search' && (
          <SearchView
            onSelectView={selectView}
            memories={memories}
            searchQuery={searchQuery}
            onSearchChange={setSearchQuery}
            onOpenUpload={() => setUploadModalOpen(true)}
            onUpdateMemories={handleUpdateMemoriesList}
            onDeleteMemory={handleDeleteMemory}
            onRestoreDemoContent={handleRestoreDemoContent}
          />
        )}

        {currentView === 'empty' && (
          <EmptyView
            onSelectView={selectView}
            onOpenUpload={() => setUploadModalOpen(true)}
          />
        )}

        {currentView === 'memorials' && (
          <MemorialsView
            onSelectView={selectView}
            memorials={memorials}
            memories={memories}
            onToggleCandle={handleToggleCandle}
            onOfferFlowers={handleOfferFlowers}
            onAddTribute={handleAddTribute}
            onAddMemorial={handleAddMemorial}
            onEditMemorial={handleEditMemorial}
            onDeleteMemorial={handleDeleteMemorial}
          />
        )}

        {currentView === 'locker' && (
          <LockerView
            onSelectView={selectView}
            onOpenGlobalUpload={() => setUploadModalOpen(true)}
            onOpenExportModal={() => setExportModalOpen(true)}
          />
        )}

        {currentView === 'inheritance' && (
          <InheritanceView
            heirs={heirs}
            onAddHeir={handleAddHeir}
            onRemoveHeir={handleRemoveHeir}
            onUpdateHeirRole={handleUpdateHeirRole}
            triggerConfig={triggerConfig}
            onUpdateTriggerConfig={setTriggerConfig}
            memories={memories}
            letters={letters}
            onSelectView={selectView}
          />
        )}

        {currentView === 'immortal' && (
          <ImmortalGatewayView
            memories={memories}
            letters={letters}
            heirs={heirs}
            onSelectView={selectView}
          />
        )}

        {currentView === 'imports' && <ImportHistoryView onOpenAlbum={(album) => { setSearchQuery(album); selectView('search'); }} />}

        {currentView === 'recycle' && <RecycleBinView onRestore={(items) => handleUpdateMemoriesList([...memories, ...items.filter(item => !memories.some(existing => existing.id === item.id))])} />}

        {currentView === 'storage' && <StorageManagementView onOpenRecycle={() => selectView('recycle')} />}

        {currentView === 'account' && (currentUser
          ? <AccountManagementView onSignedOut={handleSignOut} />
          : <section className="space-y-4">
              <h1 className="font-cinzel text-3xl font-bold text-[#FFF2A8]">My Account</h1>
              <button type="button" onClick={() => openAuth()} className="gold-filled-btn min-h-11 px-4 text-sm">Sign in to manage your account</button>
            </section>)}

        {currentView === 'audit' && (
          <AuditView
            memories={memories}
            letters={letters}
            onSelectView={selectView}
            onOpenUpload={() => setUploadModalOpen(true)}
            onOpenExportModal={() => setExportModalOpen(true)}
          />
        )}
      </main>
      )}
      </Suspense>

      {/* Global Modals */}
      {archivistUploadOpen && <ArchivistUploadModal
        onClose={() => { setArchivistUploadOpen(false); refreshArchivistSources(); }}
        onImported={addImportedMemories}
      />}
      <CloudImportModal
        isOpen={archivistCloudOpen}
        onClose={() => setArchivistCloudOpen(false)}
        onImported={handleArchivistCloudMedia}
        onGooglePhotosQueued={() => setArchivistCloudOpen(false)}
      />
      <UploadModal
        isOpen={uploadModalOpen}
        onClose={() => setUploadModalOpen(false)}
        onAddMemory={handleAddMemory}
        onOpenVideoRecorder={() => setVideoRecorderOpen(true)}
        onViewFiles={(albumName) => {
          setSearchQuery(albumName || '');
          selectView('search');
        }}
      />

      <VideoRecorderModal
        isOpen={videoRecorderOpen}
        onClose={() => setVideoRecorderOpen(false)}
        onAddMemory={handleAddMemory}
      />

      <WalletModal
        isOpen={walletModalOpen}
        onClose={() => setWalletModalOpen(false)}
        walletState={walletState}
        onToggleConnect={handleToggleWalletConnect}
      />

      <ConciergeChatModal
        isOpen={conciergeModalOpen}
        onClose={() => setConciergeModalOpen(false)}
        currentUser={currentUser}
        onSelectView={selectView}
        onOpenUpload={() => setUploadModalOpen(true)}
        onOpenWallet={() => setWalletModalOpen(true)}
        onClearDemoContent={handleClearDemoContent}
        onRestoreDemoContent={handleRestoreDemoContent}
      />

      <AuthModal
        isOpen={authModalOpen}
        onClose={() => setAuthModalOpen(false)}
        currentUser={currentUser}
        onSignIn={handleSignIn}
        onSignOut={handleSignOut}
        authMode={authModalMode}
        onClearDemoContent={handleClearDemoContent}
        onRestoreDemoContent={handleRestoreDemoContent}
      />

      <VaultExportModal
        isOpen={exportModalOpen}
        onClose={() => setExportModalOpen(false)}
        memories={memories}
        letters={letters}
        memorials={memorials}
        heirs={heirs}
        triggerConfig={triggerConfig}
        userProfile={currentUser}
        onRestoreBackup={handleRestoreBackup}
      />

      </div>
    </NotificationProvider>
  );
}
