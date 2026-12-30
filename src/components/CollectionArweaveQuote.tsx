import { useEffect, useRef, useState } from 'react';
import { formatIntakeBytes } from '../lib/intakeDeviceFiles';
import { CollectionArchiveApprovalDialog } from './CollectionArchiveApprovalDialog';

const exclusions = [
  ['alreadyPreserved', 'Already preserved'],
  ['inProgress', 'Archive in progress'],
  ['needsReview', 'Receipt needs review'],
  ['duplicates', 'Duplicate files'],
  ['tooLarge', 'Above the available archive size limit'],
  ['unavailable', 'Unavailable in the vault'],
  ['overFeeCap', 'Above the per-file fee limit'],
] as const;

type Exclusion = typeof exclusions[number][0];

interface CollectionQuote {
  currency: 'AR';
  totalAr: string;
  totalWinston: string;
  estimatedAt: string;
  expiresAt: string;
  usesSizeBands: boolean;
  counts: Record<'eligible' | Exclusion, number>;
  eligibleBytes: number;
  quoteId?: string;
  approvalAvailable?: boolean;
  multipart?: { originals: number; parts: number; manifests: number; transactions: number };
}

const batchPhases = [
  ['preparing','Preparing'],
  ['queued','Queued or uploading'],
  ['submitted','Awaiting confirmation'],
  ['confirmed','Confirmed'],
  ['held','Held for review'],
  ['failed','Failed'],
] as const;
type BatchPhase = typeof batchPhases[number][0];
type BatchState = 'approved' | 'sent' | 'confirmed' | 'needsAttention';
type ApprovalBatch = Record<BatchPhase, number> & {
  id: string;
  state: BatchState;
  totalAr: string;
  totalWinston: string;
  approvedAt: string;
  total: number;
  transactionIds?: string[];
  multipart?: { originals: number; parts: number; manifests: number; confirmedParts: number; confirmedManifests: number; heldComponents: number };
};

const batchTitles: Record<BatchState,string> = {
  approved:'Approval recorded',
  sent:'Sent to Arweave',
  confirmed:'Archive confirmed',
  needsAttention:'Archive needs attention',
};
const arAmount = /^\d{1,50}(?:\.\d{1,12})?$/;
const winstonAmount = /^\d{1,50}$/;
const transactionId = /^[\w-]{43}$/;
const priceError = 'Arweave prices are temporarily unavailable. Try again in a moment.';
const statusError = 'Could not check your archive status. Try again.';
const uncertainApproval = 'Aeterna could not confirm the approval. Check archive status before trying again.';
const button = 'gold-beveled-btn inline-flex min-h-11 items-center justify-center px-4 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F5D77F] disabled:opacity-50';
const clock = new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit',second:'2-digit',timeZoneName:'short'});

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function sameFee(ar: unknown,winston: unknown) {
  if (typeof ar !== 'string' || !arAmount.test(ar) || typeof winston !== 'string' || !winstonAmount.test(winston)) {
    return false;
  }
  const [whole,decimals=''] = ar.split('.');
  return BigInt(whole + decimals.padEnd(12,'0')) === BigInt(winston);
}

function isQuote(value: unknown): value is CollectionQuote {
  if (!value || typeof value !== 'object') return false;
  const quote = value as Partial<CollectionQuote>;
  return quote.currency === 'AR'
    && sameFee(quote.totalAr,quote.totalWinston)
    && typeof quote.usesSizeBands === 'boolean'
    && Number.isFinite(Date.parse(quote.estimatedAt ?? ''))
    && Number.isFinite(Date.parse(quote.expiresAt ?? ''))
    && isCount(quote.eligibleBytes)
    && (!quote.multipart || [quote.multipart.originals,quote.multipart.parts,quote.multipart.manifests,quote.multipart.transactions].every(isCount))
    && !!quote.counts
    && (['eligible', ...exclusions.map(([key]) => key)] as const).every(key => isCount(quote.counts?.[key]));
}

function isBatch(value: unknown): value is ApprovalBatch {
  if (!value || typeof value !== 'object') return false;
  const batch = value as Partial<ApprovalBatch>;
  return typeof batch.id === 'string' && batch.id.length > 0
    && typeof batch.state === 'string' && Object.hasOwn(batchTitles,batch.state)
    && sameFee(batch.totalAr,batch.totalWinston)
    && Number.isFinite(Date.parse(batch.approvedAt ?? ''))
    && isCount(batch.total)
    && (!batch.multipart || [batch.multipart.originals,batch.multipart.parts,batch.multipart.manifests,
      batch.multipart.confirmedParts,batch.multipart.confirmedManifests,batch.multipart.heldComponents].every(isCount))
    && batchPhases.every(([key]) => isCount(batch[key]));
}

function tokenAmount(value: string) {
  const [whole, decimal] = value.split('.');
  const grouped = BigInt(whole).toLocaleString();
  return decimal ? grouped + '.' + decimal : grouped;
}

function archiveActive(batch: ApprovalBatch | null) {
  return !!batch && (batch.state === 'approved' || batch.state === 'sent'
    || batch.preparing > 0 || batch.queued > 0 || batch.submitted > 0);
}

async function getApprovalBatch(api: string,signal: AbortSignal) {
  const result = await fetch(api,{cache:'no-store',signal});
  if (!result.ok) throw new Error(statusError);
  const {batch} = await result.json();
  if (batch === null || isBatch(batch)) return batch;
  throw new Error(statusError);
}

function ApprovalProgress({ batch }: {batch: ApprovalBatch}) {
  const transactionIds = Array.isArray(batch.transactionIds)
    ? batch.transactionIds.filter(id => typeof id === 'string' && transactionId.test(id)) : [];

  return (
    <section aria-labelledby="collection-archive-status-title"
      className="mt-5 rounded-xl border border-[#DFB260]/25 bg-[#1B122B] p-4">
      <h4 id="collection-archive-status-title" className="font-semibold text-[#FFF2CF]">Permanent archive status</h4>
      <div aria-live="polite">
        <p className="mt-1 text-[#FFF2A8]">{batchTitles[batch.state]}</p>
        <p className="mt-1 text-sm text-[#D8CCE8]">
          {batch.total.toLocaleString()} {batch.total === 1 ? 'file' : 'files'} · Up to {tokenAmount(batch.totalAr)} AR approved
        </p>
        <dl className="mt-3 grid gap-x-5 gap-y-2 text-sm sm:grid-cols-2">
          {batchPhases.filter(([key]) => batch[key] > 0).map(([key,label]) => (
            <div key={key} className="flex justify-between gap-2">
              <dt className="text-[#D8CCE8]">{label}</dt>
              <dd className="font-medium text-[#FFF2CF]">{batch[key].toLocaleString()}</dd>
            </div>
          ))}
        </dl>
        {batch.multipart && batch.multipart.originals > 0 && <p className="mt-3 text-sm text-[#D8CCE8]">
          Multipart videos · {batch.multipart.confirmedParts.toLocaleString()} of {batch.multipart.parts.toLocaleString()} parts confirmed
          {' · '}{batch.multipart.confirmedManifests.toLocaleString()} of {batch.multipart.manifests.toLocaleString()} manifests confirmed
          {batch.multipart.heldComponents > 0 && ' · ' + batch.multipart.heldComponents.toLocaleString() + ' components held'}
        </p>}
        {batch.held > 0 && <p className="mt-3 text-sm text-[#D8CCE8]">Held files need a receipt or fee review before they can be sent.</p>}
        {batch.failed > 0 && <p className="mt-2 text-sm text-[#D8CCE8]">Check the current archive status before starting another approval.</p>}
      </div>
      {transactionIds.length > 0 && (
        <details className="mt-3 text-sm text-[#D8CCE8]">
          <summary className="cursor-pointer text-[#FFF2CF]">Transaction IDs</summary>
          <ul className="mt-2 space-y-1">{[...new Set(transactionIds)].map(id => <li key={id}><code className="block break-all">{id}</code></li>)}</ul>
        </details>
      )}
    </section>
  );
}

export function CollectionArweaveQuote({ collectionApi }: { collectionApi: string }) {
  const request = useRef<AbortController | null>(null);
  const approvalRequest = useRef<AbortController | null>(null);
  const [quote,setQuote] = useState<CollectionQuote>();
  const [loading,setLoading] = useState(false);
  const [error,setError] = useState('');
  const [expired,setExpired] = useState(false);
  const [reviewed,setReviewed] = useState<CollectionQuote>();
  const [approving,setApproving] = useState(false);
  const [approvedQuote,setApprovedQuote] = useState('');
  const [approvalError,setApprovalError] = useState('');
  const [batch,setBatch] = useState<ApprovalBatch | null>(null);
  const [statusKnown,setStatusKnown] = useState(false);
  const [statusFailed,setStatusFailed] = useState(false);
  const [statusAttempt,setStatusAttempt] = useState(0);
  const approvalApi = collectionApi + '/arweave-approval';
  const active = archiveActive(batch);

  useEffect(() => () => {
    request.current?.abort();
    approvalRequest.current?.abort();
  },[collectionApi]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;

    async function readStatus() {
      try {
        const current = await getApprovalBatch(approvalApi,controller.signal);
        if (controller.signal.aborted || approvalRequest.current) return;
        // A request started before the approval may still see no batch.
        // Preserve a batch the approval response has already confirmed.
        setBatch(previous => !current || (previous && Date.parse(previous.approvedAt) > Date.parse(current.approvedAt))
          ? previous : current);
        setStatusKnown(true);
        setStatusFailed(false);
        if (archiveActive(current)) timer = window.setTimeout(readStatus,2500);
      } catch {
        if (controller.signal.aborted) return;
        setStatusFailed(true);
        if (active) timer = window.setTimeout(readStatus,5000);
      }
    }

    void readStatus();
    return () => {
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  },[approvalApi,active,statusAttempt]);
  useEffect(() => {
    if (!quote) return;
    const remaining = Date.parse(quote.expiresAt) - Date.now();
    if (remaining <= 0) {
      setExpired(true);
      return;
    }
    const timer = window.setTimeout(() => setExpired(true),remaining);
    return () => window.clearTimeout(timer);
  },[quote]);

  async function loadQuote() {
    if (request.current || approvalRequest.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError('');
    try {
      const result = await fetch(collectionApi + '/arweave-quote',{
        cache:'no-store',
        signal:controller.signal,
      });
      const data: {quote?:unknown; error?:unknown} | null = await result.json().catch(() => null);
      if (controller.signal.aborted) return;
      if (!result.ok || !isQuote(data?.quote)) {
        const message = result.status === 401 ? 'Sign in to get a quote for this collection.'
          : result.status === 404 ? 'This collection is unavailable.'
            : result.status === 429 ? 'Please wait a moment before refreshing the quote.'
              : priceError;
        setError(message);
        return;
      }
      setExpired(Date.parse(data.quote.expiresAt) <= Date.now());
      setApprovalError('');
      setQuote(data.quote);
    } catch {
      if (!controller.signal.aborted) setError(priceError);
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  async function approveQuote() {
    if (!reviewed?.quoteId || approvalRequest.current || active
      || !statusKnown || statusFailed || !reviewed.approvalAvailable || !reviewed.counts.eligible) return;
    if (Date.parse(reviewed.expiresAt) <= Date.now()) {
      setExpired(true);
      return;
    }

    const controller = new AbortController();
    const quoteId = reviewed.quoteId;
    const priorBatchId = batch?.id;
    approvalRequest.current = controller;
    setApproving(true);
    setApprovalError('');
    function record(current: ApprovalBatch) {
      setBatch(current);
      setStatusKnown(true);
      setStatusFailed(false);
      setApprovedQuote(quoteId);
      setReviewed(undefined);
      setStatusAttempt(previous => previous+1);
    }

    try {
      const result = await fetch(approvalApi,{
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({quoteId,totalWinston:reviewed.totalWinston}),
        signal:controller.signal,
      });
      const data: {batch?:unknown;error?:unknown} | null = await result.json().catch(() => null);
      if (controller.signal.aborted) return;
      if (result.ok && isBatch(data?.batch)) {
        record(data.batch);
        return;
      }
      if (result.status >= 500 || result.ok) throw new Error(uncertainApproval);
      if (result.status === 409) {
        setExpired(true);
        setStatusAttempt(previous => previous+1);
      }
      setApprovalError(typeof data?.error === 'string' ? data.error : 'This quote could not be approved. Get a fresh quote and try again.');
    } catch {
      if (controller.signal.aborted) return;
      // Resolve an interrupted response with a status read instead of POSTing again.
      const current = await getApprovalBatch(approvalApi,controller.signal).catch(() => null);
      if (controller.signal.aborted) return;
      if (current && current.id !== priorBatchId) {
        record(current);
      } else {
        setStatusKnown(false);
        setStatusFailed(true);
        setApprovalError(uncertainApproval);
      }
    } finally {
      if (approvalRequest.current === controller) approvalRequest.current = null;
      if (!controller.signal.aborted) setApproving(false);
    }
  }

  const canReview = !!(quote?.quoteId && quote.approvalAvailable && quote.counts.eligible > 0
    && BigInt(quote.totalWinston) > 0n && !active && !expired && !error
    && statusKnown && !statusFailed && approvedQuote !== quote.quoteId);
  const excludedRows = quote ? exclusions.filter(([key]) => quote.counts[key] > 0) : [];

  return (
    <section aria-labelledby="collection-arweave-quote-title"
      className="rounded-2xl border border-[#DFB260]/25 bg-[#160C28] p-5 sm:p-7">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
        <div className="max-w-xl">
          <h3 id="collection-arweave-quote-title" className="text-lg font-semibold text-[#FFF2CF]">Arweave quote</h3>
          <p className="mt-2 text-sm leading-6 text-[#D8CCE8]">
            Get one estimate for permanent storage across all albums in this collection. Requesting a quote creates no uploads or charges.
          </p>
        </div>
        <button type="button" disabled={loading} className={button} onClick={() => void loadQuote()}>
          {quote ? 'Refresh quote' : 'Get Arweave quote'}
        </button>
      </div>
      {loading && <p className="mt-4 text-sm text-[#D8CCE8]" role="status">Requesting Arweave prices…</p>}
      {error && <p className="mt-4 text-sm text-rose-200" role="alert">{error}</p>}
      {batch && <ApprovalProgress batch={batch} />}
      {!statusKnown && !statusFailed && quote?.approvalAvailable && (
        <p role="status" className="mt-3 text-sm text-[#D8CCE8]">Checking archive status…</p>
      )}
      {statusFailed && (batch || quote?.approvalAvailable) && (
        <div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-[#D8CCE8]">
          <p role="status">{statusError}</p>
          <button type="button" className={button} onClick={() => setStatusAttempt(previous => previous+1)}>Check archive status</button>
        </div>
      )}
      {quote && (
        <div className="mt-5 grid gap-5 border-t border-[#DFB260]/20 pt-5 sm:grid-cols-2">
          <div aria-live="polite">
            <p className="text-sm text-[#D8CCE8]">Estimated total</p>
            <output aria-label="Estimated total" className="mt-1 block break-words text-3xl font-semibold text-[#FFF2A8]">
              {tokenAmount(quote.totalAr)} AR
            </output>
            <p className="mt-2 text-sm text-[#D8CCE8]">
              {quote.counts.eligible.toLocaleString()} {quote.counts.eligible === 1 ? 'eligible new file' : 'eligible new files'}
              {quote.eligibleBytes > 0 ? ' · ' + formatIntakeBytes(quote.eligibleBytes) : ''}
            </p>
            {quote.counts.eligible === 0 && <p className="mt-2 text-sm text-[#D8CCE8]">No new files qualify for this estimate.</p>}
            {quote.multipart && quote.multipart.originals > 0 && <p className="mt-2 text-sm text-[#D8CCE8]">
              The total includes {quote.multipart.parts.toLocaleString()} encrypted video parts and {quote.multipart.manifests.toLocaleString()} recovery manifests.
            </p>}
            <p className="mt-2 text-sm text-[#D8CCE8]">
              {expired
                ? 'This estimate has expired. Refresh for current prices.'
                : <>Price estimate expires at <time dateTime={quote.expiresAt}>{clock.format(new Date(quote.expiresAt))}</time>.</>}
            </p>
            {quote.usesSizeBands && (
              <p className="mt-2 text-sm text-[#D8CCE8]">
                File sizes were rounded up in groups to estimate the total for this collection.
              </p>
            )}
            {canReview && (
              <button type="button" disabled={loading || approving} className={'mt-4 ' + button}
                onClick={() => {
                  if (Date.parse(quote.expiresAt) <= Date.now()) { setExpired(true); return; }
                  setApprovalError('');
                  setReviewed(quote);
                }}>
                Review approval
              </button>
            )}
          </div>
          {excludedRows.length > 0 && (
            <div className="min-w-0">
              <h4 className="text-sm font-semibold text-[#FFF2CF]">Excluded from this estimate</h4>
              <dl className="mt-2 divide-y divide-[#DFB260]/15 text-sm text-[#D8CCE8]">
                {excludedRows.map(([key,label]) => (
                  <div key={key} className="flex justify-between gap-4 py-2">
                    <dt>{label}</dt><dd className="font-medium text-[#FFF2CF]">{quote.counts[key].toLocaleString()}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
        </div>
      )}
      {reviewed && (
        <CollectionArchiveApprovalDialog
          amount={tokenAmount(reviewed.totalAr) + ' AR'}
          files={reviewed.counts.eligible}
          bytes={reviewed.eligibleBytes}
          multipart={reviewed.multipart}
          expiresAtLabel={clock.format(new Date(reviewed.expiresAt))}
          expired={expired}
          blocked={!statusKnown || statusFailed || active}
          submitting={approving}
          error={approvalError}
          onClose={() => setReviewed(undefined)}
          onApprove={() => void approveQuote()}
        />
      )}
    </section>
  );
}
