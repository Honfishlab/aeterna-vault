import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowRight, CheckCircle2, Download, ExternalLink, FileCheck, FolderArchive, Globe, KeyRound, LayoutDashboard, ListChecks, Loader2, Lock, RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import { Heir, LegacyLetter, MemoryItem } from "../types";
import { MAX_PERMANENT_ARCHIVE_BYTES, queuePermanentArchive, verifyAndDecryptArchive } from "../lib/permanentArchive";
import { getArchiveMasterPassphrase } from "../lib/archiveMasterSession";
import { PassphraseRecoveryVault } from "./PassphraseRecoveryVault";
import { ArchiveMasterSecurity } from "./ArchiveMasterSecurity";
import { getSecurityActivity, recordSecurityActivity, SecurityActivityItem } from "../lib/securityActivity";

interface ImmortalGatewayViewProps {
  memories: MemoryItem[];
  letters: LegacyLetter[];
  heirs: Heir[];
  onSelectView: (view: any) => void;
}

interface ArchiveJob {
  id: string;
  mediaId?: string | null;
  name: string;
  sizeBytes: number;
  payloadHash: string;
  encryptionMetadata: Record<string, unknown>;
  contentType: string;
  status: "staging" | "queued" | "uploading" | "submitted" | "confirmed" | "failed" | "cancelled";
  transactionId?: string | null;
  blockHeight?: number | null;
  confirmations?: number;
  error?: string | null;
  createdAt: string;
  confirmedAt?: string | null;
}

interface Verification {
  verified: boolean;
  hash?: string | null;
  size?: number | null;
  gateways?: Array<{ gateway: string; verified: boolean; status: number | null; hash: string | null; size: number | null; error?: string }>;
}

interface CollectionViewer {
  id: string; title: string; albumName?: string | null; transactionId: string; itemCount: number; schemaVersion?: number;
  status: "submitted" | "confirmed" | "failed"; blockHeight?: number | null; confirmations?: number; submittedAt: string;
}


interface AlbumArchiveItem {
  memoryId: string; mediaId: string; title: string; name: string; contentType: string;
  sizeBytes: number; mediaStatus: string; archiveStatus: string; archiveJobId?: string | null;
  transactionId?: string | null; archiveError?: string | null;
}

interface AlbumReadiness {
  albumName: string; itemCount: number; totalBytes: number; confirmedCount: number;
  pendingCount: number; failedCount: number; eligibleCount: number; ineligibleCount: number;
  items: AlbumArchiveItem[];
}

const bytes = (value: number) => value >= 1024 * 1024 ? `${(value / 1024 / 1024).toFixed(2)} MB` : `${Math.ceil(value / 1024)} KB`;

export const ImmortalGatewayView: React.FC<ImmortalGatewayViewProps> = () => {
  const [activePanel, setActivePanel] = useState<"overview" | "security" | "publish" | "records">("overview");
  const [jobs, setJobs] = useState<ArchiveJob[]>([]);
  const [configured, setConfigured] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [error, setError] = useState("");
  const [verification, setVerification] = useState<Record<string, Verification>>({});
  const [viewers, setViewers] = useState<CollectionViewer[]>([]);
  const [collectionTitle, setCollectionTitle] = useState("My Aeterna Permanent Collection");
  const [acknowledgePermanent, setAcknowledgePermanent] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [publishingAll, setPublishingAll] = useState(false);
  const [rekeying, setRekeying] = useState(false);
  const [rekeyProgress, setRekeyProgress] = useState({current:0,total:0,item:""});
  const [albums, setAlbums] = useState<AlbumReadiness[]>([]);
  const [selectedAlbumName, setSelectedAlbumName] = useState("");
  const [albumPassphrase, setAlbumPassphrase] = useState("");
  const [bulkArchiving, setBulkArchiving] = useState(false);
  const [bulkProgress, setBulkProgress] = useState({current:0,total:0,item:"",percent:0});
  const [estimatedCost, setEstimatedCost] = useState("");
  const [activity,setActivity]=useState<SecurityActivityItem[]>(()=>getSecurityActivity());
  useEffect(()=>{const refresh=()=>setActivity(getSecurityActivity());window.addEventListener('aeterna:security-activity',refresh);return()=>window.removeEventListener('aeterna:security-activity',refresh);},[]);

  const load = useCallback(async () => {
    try {
      const [response,collectionResponse,albumResponse] = await Promise.all([
        fetch("/api/arweave/archive/jobs", { cache: "no-store" }),
        fetch("/api/arweave/collection", { cache: "no-store" }),
        fetch("/api/arweave/albums", { cache: "no-store" }),
      ]);
      const [body,collectionBody,albumBody] = await Promise.all([response.json(),collectionResponse.json(),albumResponse.json()]);
      if (!response.ok) throw new Error(body.error || "Archive records could not be loaded.");
      setJobs(body.jobs || []);
      setConfigured(Boolean(body.configured));
      if (collectionResponse.ok) setViewers(collectionBody.viewers || []);
      if (albumResponse.ok) { setAlbums(albumBody.albums || []); setSelectedAlbumName(current => current || albumBody.albums?.[0]?.albumName || ""); }
      setSelectedId(current => current || body.jobs?.[0]?.id || "");
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Archive records could not be loaded.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(load, 10000);
    return () => window.clearInterval(timer);
  }, [load]);

  const selected = useMemo(() => jobs.find(job => job.id === selectedId) || jobs[0], [jobs, selectedId]);
  const proof = selected ? verification[selected.id] : undefined;
  const verified = Boolean(selected?.transactionId && proof?.verified);

  const check = async () => {
    if (!selected?.transactionId) return;
    setChecking(true);
    setError("");
    try {
      const response = await fetch(`/api/arweave/archive/verify/${encodeURIComponent(selected.id)}`, { cache: "no-store" });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Gateway verification failed.");
      setVerification(current => ({ ...current, [selected.id]: body }));
      if(body.verified)recordSecurityActivity("Permanent copy verified",`${selected.name} passed independent availability checks.`);
      if (!body.verified) setError("The encrypted payload did not pass both gateway checks.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Gateway verification failed.");
    } finally {
      setChecking(false);
    }
  };

  const recover = async () => {
    if (!selected || !verified) return;
    const privatePackage = selected.encryptionMetadata?.format === 'aeterna-package-v1';
    const passphrase = privatePackage ? '' : window.prompt("Enter the archival passphrase. It remains in this browser only:");
    if (passphrase === null || (!privatePackage && !passphrase)) return;
    setRecovering(true);
    setError("");
    try {
      const blob = await verifyAndDecryptArchive(selected, passphrase);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = selected.name;
      anchor.click();
      recordSecurityActivity("Permanent file recovered", privatePackage ? "The encrypted package was verified and downloaded. Open it with the offline viewer." : `${selected.name} was verified, decrypted, and downloaded.`);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "The archive could not be recovered.");
    } finally {
      setRecovering(false);
    }
  };

  const downloadManifest = () => {
    if (!selected || !verified) return;
    const manifest = { application: "Aeterna Vault", schema: 1, verifiedAt: new Date().toISOString(), archive: selected, verification: proof };
    const url = URL.createObjectURL(new Blob([JSON.stringify(manifest, null, 2)], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${selected.name}.arweave-manifest.json`;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const allFilesViewer = useMemo(() => viewers.find(viewer => !viewer.albumName && viewer.status === "confirmed"), [viewers]);
  const pendingAllFilesViewer = useMemo(() => viewers.find(viewer => !viewer.albumName && viewer.status === "submitted"), [viewers]);
  const confirmedArchiveCount = jobs.filter(job=>job.status==="confirmed" && job.encryptionMetadata?.format !== 'aeterna-package-v1').length;
  const allFilesViewerOutdated = Boolean(allFilesViewer && (allFilesViewer.itemCount < confirmedArchiveCount || Number(allFilesViewer.schemaVersion || 1) < 3));

  const downloadImmortalAccessKit = () => {
    if (!allFilesViewer) return;
    const primaryUrl = `https://arweave.net/${allFilesViewer.transactionId}`;
    const accessKit = [
      "AETERNA IMMORTAL VIEWER — INDEPENDENT ACCESS KIT",
      "",
      "This record lets you open your encrypted archive without the Aeterna app, account, API, or website.",
      "Keep it somewhere outside Aeterna together with your recovery instructions.",
      "Do not write your passphrase in this file.",
      "",
      `Collection: ${allFilesViewer.title}`,
      `Items included: ${allFilesViewer.itemCount}`,
      `Arweave transaction: ${allFilesViewer.transactionId}`,
      `Primary viewer: ${primaryUrl}`,
      `Alternate gateway: https://ar-io.dev/${allFilesViewer.transactionId}`,
      "",
      "HOW TO RECOVER",
      "1. Open either viewer URL in a modern browser.",
      "2. Enter the archive master passphrase. It is processed only in that browser.",
      "3. The viewer downloads the encrypted files from Arweave, verifies their hashes, and decrypts them locally.",
      "4. Save the readable photos or documents to your device.",
      "",
      "The Immortal Viewer is a self-contained web page stored on Arweave. It does not load code or files from Aeterna.",
    ].join("\n");
    const url = URL.createObjectURL(new Blob([accessKit], { type: "text/plain;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "aeterna-immortal-viewer-access-kit.txt";
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    recordSecurityActivity("Immortal access kit saved", "Independent viewer links and recovery instructions were downloaded.");
  };

  const publishAllFilesViewer = async () => {
    const confirmedCount=confirmedArchiveCount;
    if(!confirmedCount)return;
    if(!window.confirm(`Publish an independent Arweave viewer containing all ${confirmedCount} confirmed permanent archives? The viewer and its public metadata cannot be removed.`))return;
    setPublishingAll(true);setError("");
    try{
      const response=await fetch("/api/arweave/collection/publish",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({title:"Aeterna — All Permanent Archives",scope:"all",acknowledgePermanent:true})});
      const body=await response.json();if(!response.ok)throw new Error(body.error||"All-files viewer publication failed.");
      await load();
    }catch(reason){setError(reason instanceof Error?reason.message:"All-files viewer publication failed.");}
    finally{setPublishingAll(false);}
  };

  const legacyArchiveJobs = useMemo(() => {
    const modernMedia=new Set(jobs.filter(job=>job.mediaId && job.encryptionMetadata?.keyManagement==="envelope-v1" && !["failed","cancelled"].includes(job.status)).map(job=>job.mediaId));
    const seen=new Set<string>();
    return jobs.filter(job=>{const mediaId=String(job.mediaId||"");if(!mediaId||seen.has(mediaId)||modernMedia.has(mediaId)||job.status!=="confirmed")return false;seen.add(mediaId);return true;});
  },[jobs]);

  const migrateLegacyArchives = async () => {
    const master=getArchiveMasterPassphrase();
    if(master.length<12){setError("Unlock Permanent Vault Master Security before migrating legacy archives.");return;}
    if(!legacyArchiveJobs.length||!window.confirm(`Create ${legacyArchiveJobs.length} new master-secured Arweave archives from the private originals? Existing permanent transactions remain unchanged and network fees apply.`))return;
    setRekeying(true);setError("");setRekeyProgress({current:0,total:legacyArchiveJobs.length,item:""});
    try{
      for(let index=0;index<legacyArchiveJobs.length;index+=1){
        const job=legacyArchiveJobs[index];setRekeyProgress({current:index+1,total:legacyArchiveJobs.length,item:job.name});
        const response=await fetch(`/api/media/${encodeURIComponent(String(job.mediaId))}`,{cache:"no-store"});if(!response.ok)throw new Error(`Could not load ${job.name} from private storage.`);
        const blob=await response.blob(),file=new File([blob],job.name,{type:job.contentType||blob.type||"application/octet-stream"});
        await queuePermanentArchive(file,master,undefined,String(job.mediaId),job.albumName);
      }
      await load();
    }catch(reason){setError(reason instanceof Error?reason.message:"Legacy archive migration failed.");await load();}finally{setRekeying(false);}
  };

  const selectedAlbum = useMemo(() => albums.find(album => album.albumName === selectedAlbumName), [albums, selectedAlbumName]);
  const albumReady = Boolean(selectedAlbum && selectedAlbum.itemCount > 0 && selectedAlbum.confirmedCount === selectedAlbum.itemCount);

  useEffect(() => {
    if (!selectedAlbum?.totalBytes) { setEstimatedCost(""); return; }
    let active=true;
    fetch(`/api/arweave/archive/price?bytes=${Math.max(1,selectedAlbum.totalBytes)}`, { cache:"no-store" })
      .then(response=>response.json()).then(body=>{if(active)setEstimatedCost(body.ar ? `≈ ${body.ar} AR` : "Unavailable");})
      .catch(()=>{if(active)setEstimatedCost("Unavailable");});
    return ()=>{active=false;};
  }, [selectedAlbum?.albumName, selectedAlbum?.totalBytes]);

  const archiveEligibleAlbumItems = async () => {
    if (!selectedAlbum) return;
    if (albumPassphrase.length < 12) { setError("Use an archival passphrase of at least 12 characters."); return; }
    const eligible=selectedAlbum.items.filter(item=>item.archiveStatus==="r2_only"&&item.mediaStatus==="ready"&&item.sizeBytes>0&&item.sizeBytes<=MAX_PERMANENT_ARCHIVE_BYTES);
    if (!eligible.length) { setError("This album has no eligible R2-only items to queue."); return; }
    if (!window.confirm(`Permanently archive ${eligible.length} eligible items from “${selectedAlbum.albumName}” to Arweave? This cannot be undone.`)) return;
    setBulkArchiving(true); setError(""); setBulkProgress({current:0,total:eligible.length,item:"",percent:0});
    try {
      for (let index=0; index<eligible.length; index+=1) {
        const item=eligible[index];
        setBulkProgress({current:index+1,total:eligible.length,item:item.name,percent:0});
        const response=await fetch(`/api/media/${encodeURIComponent(item.mediaId)}`, { cache:"no-store" });
        if(!response.ok)throw new Error(`Could not load ${item.name} from private storage.`);
        const blob=await response.blob();
        const file=new File([blob],item.name,{type:item.contentType||blob.type||"application/octet-stream"});
        await queuePermanentArchive(file,albumPassphrase,value=>setBulkProgress({current:index+1,total:eligible.length,item:item.name,percent:value}),item.mediaId,selectedAlbum.albumName);
      }
      setAlbumPassphrase("");
      await load();
    } catch(reason) {
      setError(reason instanceof Error?reason.message:"Album archive queueing failed.");
      await load();
    } finally {
      setBulkArchiving(false);
    }
  };

  const publishCollection = async () => {
    if (!acknowledgePermanent || !collectionTitle.trim()) return;
    setPublishing(true); setError("");
    try {
      const response=await fetch("/api/arweave/collection/publish",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({title:collectionTitle,albumName:selectedAlbumName,acknowledgePermanent})});
      const body=await response.json(); if(!response.ok)throw new Error(body.error||"Collection publication failed.");
      recordSecurityActivity("Public album submitted",`“${collectionTitle.trim()}” was submitted for permanent publication.`);
      await load();
    } catch(reason) { setError(reason instanceof Error?reason.message:"Collection publication failed."); }
    finally { setPublishing(false); }
  };

  return <div className="min-h-screen px-4 py-8 text-[#E8DDF5]">
    <div className="mx-auto max-w-6xl space-y-5">
      <section className="cosmic-card-gold rounded-3xl p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div><p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#F5D77F]">Vault protection and permanent storage</p><h1 className="mt-2 font-cinzel text-3xl font-bold text-[#FFF2A8]">Vault Security</h1><p className="mt-2 max-w-3xl text-sm leading-6 text-[#D8CCE8]">Protect access to your permanent files, keep a recovery method, and choose what—if anything—you want to publish publicly. Your everyday memories remain private unless you deliberately archive or publish them.</p></div>
          <div className="flex flex-wrap gap-2">
            <button onClick={() => void load()} disabled={loading} className="gold-beveled-btn flex min-h-11 items-center gap-2 px-4 py-2 text-xs disabled:opacity-40"><RefreshCw className={loading ? "h-4 w-4 animate-spin" : "h-4 w-4"}/>Check status</button>
          </div>
        </div>
        <nav aria-label="Vault security sections" className="mt-6 grid gap-2 rounded-2xl border border-[#DFB260]/25 bg-[#120B21]/70 p-2 sm:grid-cols-4">
          {([{id:"overview",label:"Overview",icon:LayoutDashboard},{id:"security",label:"Access & recovery",icon:KeyRound},{id:"publish",label:"Immortal Viewer",icon:Globe},{id:"records",label:"Archive records",icon:ListChecks}] as const).map(item=>{const Icon=item.icon;return <button key={item.id} onClick={()=>setActivePanel(item.id)} aria-current={activePanel===item.id?"page":undefined} className={`flex min-h-12 items-center justify-center gap-2 rounded-xl px-3 text-sm font-semibold transition ${activePanel===item.id?"bg-[#DFB260] text-[#120B21]":"text-[#D8CCE8] hover:bg-white/5 hover:text-[#FFF2A8]"}`}><Icon className="h-4 w-4"/>{item.label}</button>;})}
        </nav>
      </section>

      {activePanel==="overview"&&<>
        <section className="grid gap-4 md:grid-cols-[1.25fr_1fr]">
          <div className="cosmic-card-gold rounded-3xl p-6"><div className="flex items-center gap-3"><div className={`flex h-12 w-12 items-center justify-center rounded-2xl ${configured?"bg-emerald-500/15 text-emerald-300":"bg-amber-500/15 text-amber-200"}`}><ShieldCheck className="h-6 w-6"/></div><div><p className="text-xs font-semibold text-[#C8B1E4]">Overall status</p><h2 className="font-cinzel text-2xl text-[#FFF2A8]">{configured?"Archive service is ready":"Archive setup needs attention"}</h2></div></div><p className="mt-4 text-sm leading-6 text-[#D8CCE8]">{configured?`${confirmedArchiveCount} permanent ${confirmedArchiveCount===1?"copy is":"copies are"} confirmed. Review access and recovery before publishing more.`:"Permanent archiving is unavailable until the service wallet is configured. Your private vault files are not affected."}</p></div>
          <div className="grid grid-cols-2 gap-3"><div className="rounded-2xl border border-[#DFB260]/25 bg-[#160D27]/90 p-4"><p className="text-xs text-[#C8B1E4]">Permanent copies</p><p className="mt-2 text-3xl font-bold text-[#FFF2A8]">{confirmedArchiveCount}</p></div><div className="rounded-2xl border border-[#DFB260]/25 bg-[#160D27]/90 p-4"><p className="text-xs text-[#C8B1E4]">Needs migration</p><p className={`mt-2 text-3xl font-bold ${legacyArchiveJobs.length?"text-amber-200":"text-emerald-300"}`}>{legacyArchiveJobs.length}</p></div><div className="col-span-2 rounded-2xl border border-[#DFB260]/25 bg-[#160D27]/90 p-4"><p className="text-xs text-[#C8B1E4]">Public collection</p><p className="mt-2 font-semibold text-[#FFF2A8]">{pendingAllFilesViewer?"Publication pending":allFilesViewer?`${allFilesViewer.itemCount} items published`:"Not published"}</p></div></div>
        </section>

        <section className="cosmic-card-gold rounded-3xl p-6">
          <div className="flex flex-wrap items-start justify-between gap-5">
            <div className="max-w-3xl"><p className="text-xs font-semibold uppercase tracking-widest text-[#F5D77F]">Independent forever access</p><h2 className="mt-2 font-cinzel text-2xl text-[#FFF2A8]">Immortal Viewer</h2><p className="mt-2 text-sm leading-6 text-[#D8CCE8]">A self-contained viewer stored on Arweave lets you and your family open, verify, decrypt, and download archived photos and documents even if Aeterna, this domain, and your account no longer exist.</p><p className="mt-3 text-xs leading-5 text-[#C8B1E4]">The viewer needs only a modern browser, an Arweave gateway, and your passphrase. It never calls an Aeterna server.</p></div>
            <div className="flex min-w-56 flex-col gap-2">{allFilesViewer?<><a href={`https://arweave.net/${allFilesViewer.transactionId}`} target="_blank" rel="noreferrer" className="gold-filled-btn flex min-h-11 items-center justify-center gap-2 px-4 py-2 text-xs"><ExternalLink className="h-4 w-4"/>Open Immortal Viewer</a><button onClick={downloadImmortalAccessKit} className="gold-beveled-btn flex min-h-11 items-center justify-center gap-2 px-4 py-2 text-xs"><Download className="h-4 w-4"/>Save independent access kit</button></>:<button onClick={()=>setActivePanel("publish")} className="gold-filled-btn flex min-h-11 items-center justify-center gap-2 px-4 py-2 text-xs"><Globe className="h-4 w-4"/>Create Immortal Viewer</button>}</div>
          </div>
          <div className="mt-5 grid gap-2 text-xs sm:grid-cols-3"><div className="rounded-xl bg-[#120B21] p-3"><strong className="text-emerald-300">No Aeterna login</strong><p className="mt-1 text-[#C8B1E4]">The permanent viewer is opened directly by URL.</p></div><div className="rounded-xl bg-[#120B21] p-3"><strong className="text-emerald-300">No Aeterna servers</strong><p className="mt-1 text-[#C8B1E4]">Viewer code and encrypted files live on Arweave.</p></div><div className="rounded-xl bg-[#120B21] p-3"><strong className="text-emerald-300">Local decryption</strong><p className="mt-1 text-[#C8B1E4]">Your passphrase stays inside the browser.</p></div></div>
        </section>

        <section aria-labelledby="recommended-actions" className="cosmic-card rounded-3xl p-6"><div><p className="text-xs font-semibold uppercase tracking-widest text-[#F5D77F]">Recommended next steps</p><h2 id="recommended-actions" className="mt-1 font-cinzel text-2xl text-[#FFF2A8]">Keep your vault recoverable</h2></div><div className="mt-5 grid gap-3 md:grid-cols-3">
          <button onClick={()=>setActivePanel("security")} className="group min-h-40 rounded-2xl border border-[#DFB260]/25 bg-[#120B21] p-5 text-left hover:border-[#F5D77F]"><KeyRound className="h-6 w-6 text-[#F5D77F]"/><h3 className="mt-4 font-bold text-[#FFF2A8]">1. Protect access</h3><p className="mt-2 text-sm leading-5 text-[#C8B1E4]">Set one master passphrase and save a separate recovery method.</p><span className="mt-4 flex items-center gap-1 text-xs font-bold text-[#F5D77F]">Review security <ArrowRight className="h-4 w-4 transition group-hover:translate-x-1"/></span></button>
          <button onClick={()=>setActivePanel("records")} className="group min-h-40 rounded-2xl border border-[#DFB260]/25 bg-[#120B21] p-5 text-left hover:border-[#F5D77F]"><ListChecks className="h-6 w-6 text-[#F5D77F]"/><h3 className="mt-4 font-bold text-[#FFF2A8]">2. Verify a copy</h3><p className="mt-2 text-sm leading-5 text-[#C8B1E4]">Confirm a permanent file can still be found and downloaded.</p><span className="mt-4 flex items-center gap-1 text-xs font-bold text-[#F5D77F]">View records <ArrowRight className="h-4 w-4 transition group-hover:translate-x-1"/></span></button>
          <button onClick={()=>setActivePanel("publish")} className="group min-h-40 rounded-2xl border border-[#DFB260]/25 bg-[#120B21] p-5 text-left hover:border-[#F5D77F]"><Globe className="h-6 w-6 text-[#F5D77F]"/><h3 className="mt-4 font-bold text-[#FFF2A8]">3. Preserve independent access</h3><p className="mt-2 text-sm leading-5 text-[#C8B1E4]">Create the Immortal Viewer and save its access kit outside Aeterna.</p><span className="mt-4 flex items-center gap-1 text-xs font-bold text-[#F5D77F]">Open Immortal Viewer <ArrowRight className="h-4 w-4 transition group-hover:translate-x-1"/></span></button>
        </div></section>
        <section className="cosmic-card rounded-3xl p-6"><div className="flex flex-wrap items-end justify-between gap-2"><div><p className="text-xs font-semibold uppercase tracking-widest text-[#F5D77F]">Security history</p><h2 className="mt-1 font-cinzel text-2xl text-[#FFF2A8]">Recent protection activity</h2></div><p className="text-xs text-[#C8B1E4]">Stored on this device</p></div>{activity.length?<div className="mt-4 divide-y divide-[#DFB260]/15 rounded-2xl border border-[#DFB260]/20 bg-[#120B21]/70">{activity.slice(0,8).map(item=><div key={item.id} className="flex flex-wrap items-start justify-between gap-3 p-4"><div><strong className="text-sm text-[#FFF2A8]">{item.action}</strong><p className="mt-1 text-xs text-[#C8B1E4]">{item.detail}</p></div><time className="text-xs text-[#C8B1E4]">{new Date(item.createdAt).toLocaleString()}</time></div>)}</div>:<p className="mt-4 rounded-xl bg-black/20 p-4 text-sm text-[#C8B1E4]">Security changes, recovery tests, verification checks, downloads, and publishing will appear here.</p>}</section>
      </>}

      {activePanel==="security"&&<>
      <section className="rounded-3xl border border-[#DFB260]/30 bg-[#160D27]/92 p-6"><p className="text-xs font-semibold uppercase tracking-widest text-[#F5D77F]">Access and recovery</p><h2 className="mt-2 font-cinzel text-2xl text-[#FFF2A8]">Two things protect your permanent files</h2><div className="mt-4 grid gap-3 sm:grid-cols-2"><div className="rounded-2xl bg-[#120B21] p-4"><strong className="text-[#FFF2A8]">1. Master passphrase</strong><p className="mt-2 text-sm leading-5 text-[#C8B1E4]">Used in this browser to unlock encrypted permanent copies. It is never sent to Aeterna.</p></div><div className="rounded-2xl bg-[#120B21] p-4"><strong className="text-[#FFF2A8]">2. Recovery key</strong><p className="mt-2 text-sm leading-5 text-[#C8B1E4]">A separate key you keep somewhere safe. You need it if you forget the master passphrase.</p></div></div><p className="mt-4 rounded-xl border border-amber-300/25 bg-amber-500/10 p-3 text-xs leading-5 text-amber-100"><strong>Important:</strong> Aeterna cannot reset either secret or decrypt your permanent files. Store the recovery key outside this vault.</p></section>
      <ArchiveMasterSecurity/>

      {legacyArchiveJobs.length>0&&<section className="rounded-3xl border border-amber-300/30 bg-amber-500/10 p-6"><div className="flex flex-wrap items-center justify-between gap-4"><div><h2 className="font-cinzel text-xl text-[#FFF2A8]">Unify legacy archive security</h2><p className="mt-2 max-w-3xl text-xs text-amber-100">{legacyArchiveJobs.length} confirmed legacy archives still use older per-upload passphrases. Create new envelope-encrypted transactions from their private originals so one master passphrase unlocks the current collection.</p></div><button onClick={migrateLegacyArchives} disabled={rekeying} className="gold-filled-btn px-5 py-3 text-xs disabled:opacity-40">{rekeying?<Loader2 className="mr-2 inline h-4 w-4 animate-spin"/>:<Lock className="mr-2 inline h-4 w-4"/>}Migrate {legacyArchiveJobs.length} legacy archives</button></div>{rekeying&&<div className="mt-4 rounded-xl bg-black/20 p-3 text-xs text-[#FFF2A8]">Re-keying {rekeyProgress.current} of {rekeyProgress.total}: {rekeyProgress.item}. Keep this page open during browser encryption.</div>}</section>}

      <PassphraseRecoveryVault/>
      </>}

      {activePanel==="publish"&&<>
      <section className="cosmic-card rounded-3xl p-6"><p className="text-xs font-semibold uppercase tracking-widest text-[#F5D77F]">Independent archive access</p><h2 className="mt-2 font-cinzel text-2xl text-[#FFF2A8]">Your Immortal Viewer</h2><p className="mt-2 max-w-3xl text-sm leading-6 text-[#D8CCE8]">This self-contained page and its encrypted files live on Arweave—not on Aeterna. It remains usable through independent gateways if this app disappears. Titles and file information are public; readable files still require your passphrase.</p><div className="mt-5 flex flex-wrap gap-3">{allFilesViewer&&<><a href={`https://arweave.net/${allFilesViewer.transactionId}`} target="_blank" rel="noreferrer" className="gold-beveled-btn flex min-h-11 items-center gap-2 px-4 py-2 text-xs"><ExternalLink className="h-4 w-4"/>Open Immortal Viewer ({allFilesViewer.itemCount})</a><button onClick={downloadImmortalAccessKit} className="gold-beveled-btn flex min-h-11 items-center gap-2 px-4 py-2 text-xs"><Download className="h-4 w-4"/>Download access kit</button></>}{(!allFilesViewer||allFilesViewerOutdated)&&!pendingAllFilesViewer&&<button onClick={publishAllFilesViewer} disabled={publishingAll||confirmedArchiveCount===0} className="gold-filled-btn flex min-h-11 items-center gap-2 px-4 py-2 text-xs disabled:opacity-30">{publishingAll?<Loader2 className="h-4 w-4 animate-spin"/>:<Globe className="h-4 w-4"/>}{allFilesViewerOutdated?`Update Immortal Viewer (${confirmedArchiveCount} files)`:"Create Immortal Viewer"}</button>}</div>{pendingAllFilesViewer&&<p className="mt-4 rounded-xl bg-amber-500/10 p-3 text-xs text-amber-100">Your Immortal Viewer is being published. It will become available after permanent storage confirms it.</p>}{allFilesViewerOutdated&&!pendingAllFilesViewer&&<p className="mt-4 rounded-xl bg-amber-500/10 p-3 text-xs text-amber-100">Your current Immortal Viewer does not include every confirmed file. Updating it creates a new permanent version; the previous version remains available.</p>}</section>
      <section className="cosmic-card-gold rounded-3xl p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div><p className="text-[10px] font-semibold uppercase tracking-[0.2em] text-[#F5D77F]">Publish one album</p><h2 className="mt-2 font-cinzel text-2xl text-[#FFF2A8]">Create a permanent album viewer</h2><p className="mt-2 max-w-3xl text-sm leading-6 text-[#C8B1E4]">Choose an album, make permanent encrypted copies of any remaining files, then review and publish its public viewer.</p></div>
          <FolderArchive className="h-8 w-8 text-[#F5D77F]"/>
        </div>

        <div className="mt-5 grid gap-3 lg:grid-cols-[1fr_auto]">
          <label className="grid gap-1 text-xs text-[#C8B1E4]"><span>Vault album</span><select aria-label="Vault album" value={selectedAlbumName} onChange={event=>{setSelectedAlbumName(event.target.value);setCollectionTitle(`${event.target.value} — Permanent Album`);setError("");}} className="rounded-xl border border-[#DFB260]/40 bg-[#120B21] p-3 text-sm text-[#FFF2A8]"><option value="">Select an album</option>{albums.map(album=><option key={album.albumName} value={album.albumName}>{album.albumName} ({album.confirmedCount}/{album.itemCount} confirmed)</option>)}</select></label>
          <button onClick={()=>void load()} className="gold-beveled-btn self-end px-4 py-3 text-xs"><RefreshCw className="mr-2 inline h-4 w-4"/>Refresh readiness</button>
        </div>

        {selectedAlbum && <div className="mt-4 space-y-4">
          <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
            {[["Items",selectedAlbum.itemCount],["Confirmed",selectedAlbum.confirmedCount],["Processing",selectedAlbum.pendingCount],["Ready to queue",selectedAlbum.eligibleCount],["Ineligible",selectedAlbum.ineligibleCount],["Estimated cost",estimatedCost||"Loading…"]].map(([label,value])=><div key={String(label)} className="rounded-xl bg-[#120B21] p-3"><p className="text-[10px] text-[#C8B1E4]">{label}</p><p className="mt-1 text-sm text-[#FFF2A8]">{value}</p></div>)}
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-black/40"><div className="h-full bg-gradient-to-r from-[#B77A2D] to-[#FFF2A8] transition-all" style={{width:`${selectedAlbum.itemCount?Math.round(selectedAlbum.confirmedCount/selectedAlbum.itemCount*100):0}%`}}/></div>
          <p className="text-[10px] text-[#C8B1E4]">{selectedAlbum.confirmedCount} of {selectedAlbum.itemCount} items permanently confirmed · {bytes(selectedAlbum.totalBytes)} source media. Cost is an approximate aggregate network quote; actual per-transaction cost may differ.</p>

          {selectedAlbum.eligibleCount>0&&<div className="rounded-2xl border border-[#DFB260]/30 bg-[#120B21]/70 p-4">
            <h3 className="font-cinzel text-sm text-[#FFF2A8]">Queue eligible album items</h3>
            <p className="mt-1 text-xs text-[#C8B1E4]">Legacy R2-only files up to 100 MB are fetched privately, encrypted locally one at a time, and staged for the Arweave worker. New uploads enter this flow automatically. Aeterna never stores this passphrase.</p>
            <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_auto]"><input type="password" value={albumPassphrase} onChange={event=>setAlbumPassphrase(event.target.value)} disabled={bulkArchiving} placeholder="Album archival passphrase (12+ characters)" className="rounded-xl border border-[#DFB260]/40 bg-[#0B0712] p-3 text-sm text-[#FFF2A8]"/><button onClick={archiveEligibleAlbumItems} disabled={bulkArchiving||albumPassphrase.length<12} className="gold-filled-btn flex items-center justify-center gap-2 px-5 py-3 text-xs disabled:opacity-30">{bulkArchiving?<Loader2 className="h-4 w-4 animate-spin"/>:<Lock className="h-4 w-4"/>}Encrypt & queue {selectedAlbum.eligibleCount} items</button></div>
          </div>}

          {bulkArchiving&&<div className="rounded-2xl border border-amber-300/30 bg-amber-500/10 p-4"><div className="flex justify-between gap-3 text-xs text-[#FFF2A8]"><span className="truncate">Item {bulkProgress.current} of {bulkProgress.total}: {bulkProgress.item}</span><span>{bulkProgress.percent}%</span></div><div className="mt-2 h-2 overflow-hidden rounded-full bg-black/40"><div className="h-full bg-[#F5D77F] transition-all" style={{width:`${bulkProgress.percent}%`}}/></div><p className="mt-2 text-[10px] text-[#C8B1E4]">Keep this page open while browser encryption and staging are in progress. Arweave submission continues in the background afterward.</p></div>}

          <div className="max-h-52 space-y-2 overflow-y-auto rounded-2xl border border-[#DFB260]/20 p-3">{selectedAlbum.items.map(item=><div key={item.mediaId} className="flex items-center justify-between gap-3 rounded-xl bg-[#120B21] p-3 text-xs"><span className="min-w-0"><strong className="block truncate text-[#FFF2A8]">{item.name}</strong><span className="text-[10px] text-[#C8B1E4]">{bytes(item.sizeBytes)}</span></span><span className={item.archiveStatus==="confirmed"?"text-emerald-300":item.archiveStatus==="failed"?"text-rose-300":item.archiveStatus==="r2_only"?"text-[#C8B1E4]":"text-amber-200"}>{item.archiveStatus==="r2_only"&&item.sizeBytes>=100*1024*1024-32?"over 100 MB":item.archiveStatus.replace("_"," ")}</span></div>)}</div>

          <div className="border-t border-[#DFB260]/20 pt-4">
            <div className="mb-4 rounded-2xl border border-amber-300/30 bg-amber-500/10 p-4"><h3 className="font-bold text-amber-100">Review what becomes public and permanent</h3><div className="mt-3 grid gap-2 text-xs text-amber-50 sm:grid-cols-2"><p><CheckCircle2 className="mr-1 inline h-4 w-4"/>Album title and filenames</p><p><CheckCircle2 className="mr-1 inline h-4 w-4"/>File types and transaction identifiers</p><p><CheckCircle2 className="mr-1 inline h-4 w-4"/>Encrypted payload metadata</p><p className="text-emerald-200"><Lock className="mr-1 inline h-4 w-4"/>Passphrases and original readable files stay private</p></div><p className="mt-3 text-xs text-amber-100">This album contains {selectedAlbum.itemCount} items. Publishing cannot be undone; future updates create another permanent version.</p></div>
            <div className="grid gap-3 sm:grid-cols-[1fr_auto]"><input value={collectionTitle} onChange={event=>setCollectionTitle(event.target.value)} maxLength={100} className="rounded-xl border border-[#DFB260]/40 bg-[#120B21] p-3 text-sm text-[#FFF2A8]" placeholder="Permanent collection title"/><button onClick={publishCollection} disabled={publishing||!acknowledgePermanent||!albumReady} className="gold-filled-btn flex items-center justify-center gap-2 px-5 py-3 text-xs disabled:opacity-30">{publishing?<Loader2 className="h-4 w-4 animate-spin"/>:<Globe className="h-4 w-4"/>}Publish album viewer to Arweave</button></div>
            <label className="mt-3 flex items-start gap-2 rounded-xl bg-amber-500/10 p-3 text-xs text-amber-100"><input aria-label="I understand the collection title" type="checkbox" checked={acknowledgePermanent} onChange={event=>setAcknowledgePermanent(event.target.checked)} className="mt-0.5"/><span>I understand the album title, filenames, transaction IDs, MIME types, and encrypted payload metadata will become public and permanent. Passphrases and plaintext are never published.</span></label>
            {!albumReady&&<p className="mt-3 text-xs text-amber-200">Publishing unlocks when every album item is confirmed on Arweave. Legacy items larger than 100 MB require a future segmented archive migration.</p>}
          </div>
        </div>}
        {!selectedAlbum&&<p className="mt-4 rounded-xl bg-amber-500/10 p-4 text-xs text-amber-100">No linked vault album is selected. Albums require media stored in the vault.</p>}
        {viewers.length>0&&<div className="mt-4 grid gap-2">{viewers.map(viewer=>viewer.status==="confirmed"?<a key={viewer.id} href={`https://arweave.net/${viewer.transactionId}`} target="_blank" rel="noreferrer" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#DFB260]/30 bg-[#120B21] p-3"><span><strong className="text-[#FFF2A8]">{viewer.title}</strong><span className="ml-2 text-[10px] text-[#C8B1E4]">{viewer.albumName?`${viewer.albumName} · `:""}{viewer.itemCount} items</span></span><span className="flex items-center gap-2 text-xs uppercase text-emerald-300">confirmed<ExternalLink className="h-4 w-4"/></span></a>:<div key={viewer.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#DFB260]/20 bg-[#120B21] p-3"><span><strong className="text-[#FFF2A8]">{viewer.title}</strong><span className="ml-2 text-[10px] text-[#C8B1E4]">{viewer.albumName?`${viewer.albumName} · `:""}{viewer.itemCount} items</span></span><span className={viewer.status==="failed"?"text-xs uppercase text-rose-300":"flex items-center gap-2 text-xs uppercase text-amber-200"}>{viewer.status==="submitted"&&<Loader2 className="h-3.5 w-3.5 animate-spin"/>}{viewer.status}</span></div>)}</div>}
      </section>
      </>}


      {error && <div className="flex items-center gap-2 rounded-xl border border-rose-400/40 bg-rose-500/10 p-3 text-sm text-rose-200"><ShieldAlert className="h-4 w-4"/>{error}</div>}

      {activePanel==="records"&&<section className="rounded-3xl border border-[#DFB260]/30 bg-[#160D27]/92 p-5"><p className="text-xs font-semibold uppercase tracking-widest text-[#F5D77F]">Permanent copies</p><h2 className="mt-1 font-cinzel text-2xl text-[#FFF2A8]">Verify and recover archived files</h2><p className="mt-2 text-sm text-[#C8B1E4]">Select a file to check that its encrypted copy is still available. Technical proof details are shown only for the selected record.</p></section>}
      {activePanel==="records"&&(!loading && jobs.length === 0 ? <section className="cosmic-card rounded-2xl p-10 text-center"><Lock className="mx-auto h-8 w-8 text-[#F5D77F]"/><h2 className="mt-3 font-cinzel text-xl text-[#FFF2A8]">No permanent copies yet</h2><p className="mt-2 text-sm text-[#C8B1E4]">Your private vault is still available. Permanent copies appear here only after you deliberately archive a file.</p></section> :
      <div className="grid gap-5 lg:grid-cols-[340px_1fr]">
        <aside className="cosmic-card rounded-2xl p-3"><h2 className="px-2 py-2 font-cinzel text-sm text-[#FFF2A8]">Archive records</h2><div className="max-h-[65vh] space-y-2 overflow-y-auto">{jobs.map(job => <button key={job.id} onClick={() => { setSelectedId(job.id); setError(""); }} className={`w-full rounded-xl border p-3 text-left ${selected?.id === job.id ? "border-[#F5D77F] bg-[#DFB260]/15" : "border-[#DFB260]/20 bg-[#120B21]"}`}><p className="truncate text-xs font-semibold text-[#FFF2A8]">{job.name}</p><div className="mt-2 flex justify-between text-[10px]"><span className="uppercase text-[#F5D77F]">{job.status}</span><span className="text-[#C8B1E4]">{bytes(Number(job.sizeBytes || 0))}</span></div></button>)}</div></aside>

        {selected && <main className="cosmic-card-gold rounded-2xl p-6">
          <div className="flex flex-wrap items-start justify-between gap-3"><div><p className="text-[10px] uppercase text-[#F5D77F]">Selected archive</p><h2 className="mt-1 break-all font-cinzel text-2xl text-[#FFF2A8]">{selected.name}</h2></div><span className={`rounded-full px-3 py-1 text-xs uppercase ${selected.status === "confirmed" ? "bg-emerald-500/20 text-emerald-200" : selected.status === "failed" ? "bg-rose-500/20 text-rose-200" : "bg-amber-500/20 text-amber-100"}`}>{selected.status}</span></div>
          <dl className="mt-5 grid gap-3 text-xs sm:grid-cols-2">
            <div className="rounded-xl bg-[#120B21] p-3"><dt className="text-[#C8B1E4]">Ciphertext SHA-256</dt><dd className="mt-1 break-all font-mono text-[#FFF2A8]">{selected.payloadHash}</dd></div>
            <div className="rounded-xl bg-[#120B21] p-3"><dt className="text-[#C8B1E4]">Encryption</dt><dd className="mt-1 text-[#FFF2A8]">AES-256-GCM · browser encrypted</dd></div>
            <div className="rounded-xl bg-[#120B21] p-3"><dt className="text-[#C8B1E4]">Block height</dt><dd className="mt-1 text-[#FFF2A8]">{selected.blockHeight || "Awaiting confirmation"}</dd></div>
            <div className="rounded-xl bg-[#120B21] p-3"><dt className="text-[#C8B1E4]">Confirmations</dt><dd className="mt-1 text-[#FFF2A8]">{selected.confirmations || 0}</dd></div>
          </dl>
          {selected.transactionId ? <div className="mt-4 rounded-xl border border-[#DFB260]/30 bg-[#120B21] p-4"><p className="text-[10px] uppercase text-[#C8B1E4]">Real transaction ID</p><p className="mt-2 break-all font-mono text-xs text-[#F5D77F]">{selected.transactionId}</p></div> : <div className="mt-4 rounded-xl bg-amber-500/10 p-4 text-xs text-amber-100">No Arweave transaction has been submitted. Gateway, recovery, and download controls are disabled.</div>}
          {selected.error && <p className="mt-3 rounded-xl bg-rose-500/10 p-3 text-xs text-rose-200">{selected.error}</p>}

          <section className="mt-5 rounded-2xl border border-[#DFB260]/30 p-4">
            <div className="flex flex-wrap items-center justify-between gap-3"><div><h3 className="flex items-center gap-2 font-cinzel text-[#FFF2A8]"><ShieldCheck className="h-4 w-4"/>Independent gateway verification</h3><p className="mt-1 text-xs text-[#C8B1E4]">Both configured gateways must return ciphertext matching the recorded SHA-256 hash.</p></div><button onClick={check} disabled={!selected.transactionId || checking} className="gold-filled-btn flex items-center gap-2 px-4 py-2 text-xs disabled:opacity-30">{checking ? <Loader2 className="h-4 w-4 animate-spin"/> : <Globe className="h-4 w-4"/>}Verify gateways</button></div>
            {proof?.gateways && <div className="mt-4 space-y-2">{proof.gateways.map(gateway => <div key={gateway.gateway} className="flex flex-wrap justify-between gap-2 rounded-xl bg-[#120B21] p-3 text-xs"><span>{gateway.gateway}</span><span className={gateway.verified ? "text-emerald-300" : "text-rose-300"}>{gateway.verified ? `Verified · HTTP ${gateway.status}` : gateway.error || `Failed · HTTP ${gateway.status || "network"}`}</span></div>)}</div>}
            {verified && <p className="mt-3 flex items-center gap-2 text-xs text-emerald-300"><CheckCircle2 className="h-4 w-4"/>Ciphertext independently verified.</p>}
          </section>

          <div className="mt-5 grid gap-3 sm:grid-cols-3">
            <a href={verified ? `https://arweave.net/${selected.transactionId}` : undefined} target="_blank" rel="noreferrer" aria-disabled={!verified} className={`gold-beveled-btn flex items-center justify-center gap-2 px-3 py-3 text-xs ${verified ? "" : "pointer-events-none opacity-30"}`}><ExternalLink className="h-4 w-4"/>Open gateway</a>
            <button onClick={recover} disabled={!verified || recovering} className="gold-filled-btn flex items-center justify-center gap-2 px-3 py-3 text-xs disabled:opacity-30">{recovering ? <Loader2 className="h-4 w-4 animate-spin"/> : <Download className="h-4 w-4"/>}{selected.encryptionMetadata?.format === 'aeterna-package-v1' ? 'Download verified encrypted package' : 'Verify, decrypt and download'}</button>
            <button onClick={downloadManifest} disabled={!verified} className="gold-beveled-btn flex items-center justify-center gap-2 px-3 py-3 text-xs disabled:opacity-30"><FileCheck className="h-4 w-4"/>Download proof manifest</button>
          </div>
        </main>}
      </div>)}
    </div>
  </div>;
};
