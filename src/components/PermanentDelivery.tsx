import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, ChevronLeft, ChevronRight, Download, KeyRound, ShieldCheck } from 'lucide-react';
import { formatIntakeBytes } from '../lib/intakeDeviceFiles';
import { buildPermanentRecoveryKit } from '../lib/permanentRecoveryKit';

type Receipt = {
  jobId: string;
  title: string;
  transactionId: string;
  confirmedAt: string | null;
  payloadHash: string;
  sizeBytes: number;
  exportable: boolean;
  multipart?: { parts: number; sourceBytes: number } | null;
};

type Delivery = {
  total: number;
  confirmed: number;
  exportable: number;
  offset: number;
  limit: number;
  receipts: Receipt[];
};

const pageSize = 24;
const control = 'gold-beveled-btn inline-flex min-h-11 items-center justify-center gap-2 px-3 py-2 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F5D77F] disabled:opacity-50';
const primary = control.replace('gold-beveled-btn', 'gold-filled-btn');
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const readFailed = 'Permanent delivery details could not be loaded.';
const sha256 = /^[a-f\d]{64}$/i;

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isReceipt(value: unknown): value is Receipt {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<Receipt>;
  return typeof item.jobId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(item.jobId)
    && typeof item.title === 'string' && typeof item.transactionId === 'string' && /^[A-Za-z0-9_-]{43}$/.test(item.transactionId)
    && typeof item.payloadHash === 'string' && sha256.test(item.payloadHash) && count(item.sizeBytes) && item.sizeBytes > 0
    && (item.confirmedAt === null || (typeof item.confirmedAt === 'string' && Number.isFinite(Date.parse(item.confirmedAt))))
    && typeof item.exportable === 'boolean'
    && (!item.multipart || (count(item.multipart.parts) && item.multipart.parts > 0 && count(item.multipart.sourceBytes)));
}

function isDelivery(value: unknown): value is Delivery {
  if (!value || typeof value !== 'object') return false;
  const data = value as Partial<Delivery>;
  return count(data.total) && count(data.confirmed) && data.confirmed <= data.total && count(data.exportable) && data.exportable <= data.confirmed
    && count(data.offset) && count(data.limit) && data.limit > 0 && Array.isArray(data.receipts) && data.receipts.every(isReceipt);
}

function saveFile(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ReceiptCard({ receipt, deliveryApi }: { receipt: Receipt; deliveryApi: string }) {
  const request = useRef<AbortController | null>(null);
  const [status, setStatus] = useState<'idle' | 'checking' | 'verified' | 'failed'>('idle');
  const archiveApi = receipt.multipart ? deliveryApi + '/' : '/api/arweave/archive/';
  useEffect(() => () => request.current?.abort(), []);

  async function verify() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setStatus('checking');
    try {
      const response = await fetch(archiveApi + 'verify/' + encodeURIComponent(receipt.jobId), {
        credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: controller.signal,
      });
      if (!response.ok) throw new Error('Receipt verification failed.');
      const result = await response.json();
      if (!controller.signal.aborted) setStatus(result.verified === true && result.size === receipt.sizeBytes && typeof result.hash === 'string'
        && result.hash.toLowerCase() === receipt.payloadHash.toLowerCase() ? 'verified' : 'failed');
    } catch {
      if (!controller.signal.aborted) setStatus('failed');
    } finally {
      request.current = null;
    }
  }

  return <div className="h-full rounded-xl border border-[#DFB260]/25 bg-[#160F25] p-4">
    <h5 className="break-words font-semibold text-[#FFF2CF]">{receipt.title}</h5>
    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[#D8CCE8]">
      <span className="inline-flex items-center gap-1.5 text-[#F5D77F]"><CheckCircle2 size={14} aria-hidden="true" /> Confirmed</span>
      {receipt.confirmedAt && <time dateTime={receipt.confirmedAt}>{dateFormat.format(new Date(receipt.confirmedAt))}</time>}
      {receipt.multipart
        ? <span>{formatIntakeBytes(receipt.multipart.sourceBytes)} · {receipt.multipart.parts.toLocaleString()} video parts</span>
        : <span>{formatIntakeBytes(receipt.sizeBytes)}</span>}
      {!receipt.exportable && <span>Unavailable for offline kit</span>}
    </div>
    <p className="mt-3 text-xs text-[#D8CCE8]">{receipt.multipart ? 'Arweave manifest transaction' : 'Arweave transaction'}
      <code className="block break-all text-[#F7E8CC]">{receipt.transactionId}</code></p>
    <div className="mt-3 flex flex-wrap gap-2">
      <a href={archiveApi + 'receipt/' + encodeURIComponent(receipt.jobId)} download className={control}><Download size={15} aria-hidden="true" /> Download receipt</a>
      <button type="button" className={control} disabled={status === 'checking'} onClick={() => void verify()}>
        {status === 'checking' ? 'Verifying…' : receipt.multipart ? 'Verify manifest' : 'Verify encrypted copy'}
      </button>
    </div>
    {status === 'verified' && <p role="status" className="mt-2 text-sm text-[#FFF2A8]">{receipt.multipart
      ? 'Both gateways matched the manifest receipt.' : 'Both gateways matched the encrypted file’s receipt.'}</p>}
    {status === 'failed' && <p role="status" className="mt-2 text-sm text-rose-200">This receipt couldn’t be verified on both gateways. Try again later.</p>}
  </div>;
}

export function PermanentDelivery({ collectionId, title }: { collectionId: string; title: string }) {
  const [delivery, setDelivery] = useState<Delivery>();
  const [offset, setOffset] = useState(0);
  const [attempt, retry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState(false);
  const kitRequest = useRef<AbortController | null>(null);
  const [kitProgress, setKitProgress] = useState<{ completed: number; total: number }>();
  const [kit, setKit] = useState<{ key: string; recoveryFile: Blob }>();
  const [kitError, setKitError] = useState('');
  const [keyNotice, setKeyNotice] = useState('');
  const deliveryApi = '/api/archivist/saved-collections/' + encodeURIComponent(collectionId) + '/permanent-delivery';

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ offset: String(offset), limit: String(pageSize) });
    const url = deliveryApi + '?' + params;
    setReadError(false);
    setLoading(true);
    void fetch(url, { credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error(readFailed);
        const data = await response.json();
        if (!isDelivery(data)) throw new Error(readFailed);
        if (!controller.signal.aborted) setDelivery(data);
      })
      .catch(() => { if (!controller.signal.aborted) setReadError(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [deliveryApi, offset, attempt]);

  useEffect(() => () => {
    const active = kitRequest.current;
    kitRequest.current = null;
    active?.abort();
  }, []);

  async function downloadKit() {
    if (kitRequest.current || kit || !delivery?.exportable) return;
    const controller = new AbortController();
    kitRequest.current = controller;
    setKitError('');
    setKeyNotice('');
    setKitProgress({ completed: 0, total: delivery.exportable });
    try {
      const result = await buildPermanentRecoveryKit(collectionId, title, (completed, total) => {
        if (!controller.signal.aborted) setKitProgress({ completed, total });
      }, controller.signal);
      if (kitRequest.current === controller) {
        if (!sha256.test(result.key)) throw new Error('The recovery kit did not return a valid key.');
        setKit(result);
      }
    } catch (error) {
      if (!controller.signal.aborted && !(error instanceof Error && error.name === 'AbortError')) {
        setKitError(error instanceof Error ? error.message : 'The recovery kit couldn’t be downloaded.');
      }
    } finally {
      if (kitRequest.current === controller) {
        kitRequest.current = null;
        setKitProgress(undefined);
      }
    }
  }

  async function copyKey() {
    if (!kit) return;
    try {
      await navigator.clipboard.writeText(kit.key);
      setKeyNotice('Recovery key copied.');
    } catch {
      setKeyNotice('Select the key to copy it, or choose Save recovery key.');
    }
  }

  const fileName = title.normalize('NFKC').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').trim().slice(0, 80).replace(/[ .]+$/, '') || 'aeterna';

  return <section aria-labelledby="permanent-delivery-title" className="space-y-5 rounded-2xl border border-[#DFB260]/40 bg-[#201531] p-4 sm:p-6">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <div className="flex items-center gap-2 text-[#F5D77F]"><ShieldCheck size={21} aria-hidden="true" />
          <h3 id="permanent-delivery-title" className="text-xl font-semibold text-[#FFF2CF]">Permanent delivery</h3>
        </div>
        <p className="mt-2 text-sm text-[#D8CCE8]">Verify your permanent copies and save a recovery kit you can open independently.</p>
      </div>
      {delivery && !readError && <button type="button" className={control} disabled={loading} onClick={() => retry(value => value + 1)}>Refresh delivery</button>}
    </div>
    {readError && <div className="flex flex-wrap items-center gap-3">
      <p role="alert" className="text-sm text-rose-200">{readFailed}</p>
      <button type="button" className={control} onClick={() => retry(value => value + 1)}>Retry delivery details</button>
    </div>}
    {!delivery && loading && <p role="status" className="text-sm text-[#D8CCE8]">Checking permanent delivery…</p>}
    {delivery && <>
      <p className="text-sm font-semibold text-[#FFF2CF]">{delivery.confirmed.toLocaleString()} of {delivery.total.toLocaleString()} saved files confirmed on Arweave</p>
      <div className="space-y-3 rounded-xl border border-[#DFB260]/25 bg-[#160F25] p-4">
        <h4 className="font-semibold text-[#FFF2CF]">Offline recovery kit</h4>
        <p className="text-sm text-[#D8CCE8]">{delivery.exportable > 0
          ? `The kit includes ${delivery.exportable.toLocaleString()} ${delivery.exportable === 1 ? 'file' : 'files'}. Keep the downloaded .aeterna file and viewer together, and save the recovery key separately. They open without internet or an Aeterna sign-in.`
          : 'A kit becomes available when a verified Arweave file is ready for offline recovery.'}</p>
        {delivery.total > delivery.exportable && <p className="text-sm text-[#D8CCE8]">
          {(delivery.total - delivery.exportable).toLocaleString()} saved {delivery.total - delivery.exportable === 1 ? 'file is' : 'files are'} outside this kit.
        </p>}
        <div className="flex flex-wrap gap-2">
          {delivery.exportable > 0 && <button type="button" className={primary} disabled={!!kitProgress || !!kit || readError} onClick={() => void downloadKit()}>
            <Download size={16} aria-hidden="true" /> Download recovery kit
          </button>}
          <a href="/aeterna-recovery.html" download="aeterna-recovery.html" className={control}>Download offline viewer</a>
          <a href="/family-recovery" className={control}>Open signed-in recovery</a>
        </div>
        {kitProgress && <div className="space-y-2 text-sm text-[#D8CCE8]">
          <p role="status">Preparing recovery kit · {kitProgress.completed.toLocaleString()} of {kitProgress.total.toLocaleString()} files</p>
          <progress aria-label="Recovery kit progress" className="w-full" max={Math.max(kitProgress.total, 1)} value={kitProgress.completed} />
          <button type="button" className={control} disabled={kitProgress.completed >= kitProgress.total}
            onClick={() => kitRequest.current?.abort()}>Cancel kit download</button>
        </div>}
        {kitError && <p role="alert" className="text-sm text-rose-200">{kitError}</p>}
        {kit && <div className="space-y-2 rounded-lg border border-[#DFB260]/25 p-3">
          <h5 className="flex items-center gap-2 font-semibold text-[#FFF2CF]"><KeyRound size={16} aria-hidden="true" /> Recovery key</h5>
          <p className="text-sm text-[#D8CCE8]">Save this key separately. The full kit opens offline. The smaller Arweave recovery file uses the internet and the standalone viewer to retrieve the verified encrypted originals. Both use this key and open without an Aeterna account.</p>
          <code className="block select-text break-all text-sm text-[#F7E8CC]">{kit.key}</code>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={control} onClick={() => void copyKey()}>Copy recovery key</button>
            <button type="button" className={control} onClick={() => saveFile(new Blob([kit.key + '\n'], { type: 'text/plain' }), fileName + '-recovery-key.txt')}>Save recovery key</button>
            <button type="button" className={control} onClick={() => saveFile(kit.recoveryFile, fileName + '-arweave.aeterna')}>Save Arweave recovery file</button>
            <button type="button" className={control} onClick={() => { setKit(undefined); setKeyNotice(''); }}>Done</button>
          </div>
          {keyNotice && <p role="status" className="text-sm text-[#D8CCE8]">{keyNotice}</p>}
        </div>}
      </div>
      <div aria-labelledby="delivery-receipts-title" aria-busy={loading}>
        <h4 id="delivery-receipts-title" className="mb-3 font-semibold text-[#FFF2CF]">Verified Arweave receipts</h4>
        {delivery.receipts.length ? <ul className="grid gap-3 lg:grid-cols-2">{delivery.receipts.map((receipt, index) =>
          <li key={receipt.jobId + '-' + index}><ReceiptCard receipt={receipt} deliveryApi={deliveryApi} /></li>)}</ul>
          : !loading && <p className="text-sm text-[#D8CCE8]">No verified receipts are available for this collection yet.</p>}
        {delivery.confirmed > delivery.limit && <nav aria-label="Arweave receipt pages" className="mt-4 flex flex-wrap items-center gap-3">
          <button type="button" className={control} disabled={loading || delivery.offset === 0} onClick={() => setOffset(Math.max(0, delivery.offset - delivery.limit))}>
            <ChevronLeft size={16} aria-hidden="true" /> Previous receipts
          </button>
          <span className="text-sm text-[#D8CCE8]">{delivery.offset + 1}–{delivery.offset + delivery.receipts.length} of {delivery.confirmed.toLocaleString()}</span>
          <button type="button" className={control} disabled={loading || delivery.offset + delivery.limit >= delivery.confirmed} onClick={() => setOffset(delivery.offset + delivery.limit)}>
            Next receipts <ChevronRight size={16} aria-hidden="true" />
          </button>
        </nav>}
      </div>
    </>}
  </section>;
}
