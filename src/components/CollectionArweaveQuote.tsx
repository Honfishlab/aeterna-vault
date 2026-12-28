import { useEffect, useRef, useState } from 'react';
import { formatIntakeBytes } from '../lib/intakeDeviceFiles';

const exclusions = [
  ['alreadyPreserved', 'Already preserved'],
  ['inProgress', 'Archive in progress'],
  ['needsReview', 'Receipt needs review'],
  ['duplicates', 'Duplicate files'],
  ['tooLarge', 'Too large for direct upload'],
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
}

const priceError = 'Arweave prices are temporarily unavailable. Try again in a moment.';
const button = 'gold-beveled-btn inline-flex min-h-11 items-center justify-center px-4 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F5D77F] disabled:opacity-50';
const clock = new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit',second:'2-digit',timeZoneName:'short'});

function isQuote(value: unknown): value is CollectionQuote {
  if (!value || typeof value !== 'object') return false;
  const quote = value as Partial<CollectionQuote>;
  return quote.currency === 'AR'
    && typeof quote.totalAr === 'string'
    && /^\d+(?:\.\d{1,12})?$/.test(quote.totalAr)
    && typeof quote.totalWinston === 'string'
    && /^\d+$/.test(quote.totalWinston)
    && typeof quote.usesSizeBands === 'boolean'
    && Number.isFinite(Date.parse(quote.estimatedAt ?? ''))
    && Number.isFinite(Date.parse(quote.expiresAt ?? ''))
    && Number.isSafeInteger(quote.eligibleBytes)
    && quote.eligibleBytes! >= 0
    && !!quote.counts
    && (['eligible', ...exclusions.map(([key]) => key)] as const).every(key => {
      const count = quote.counts?.[key];
      return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0;
    });
}

function tokenAmount(value: string) {
  const [whole, decimal] = value.split('.');
  const grouped = BigInt(whole).toLocaleString();
  return decimal ? grouped + '.' + decimal : grouped;
}

export function CollectionArweaveQuote({ collectionApi }: { collectionApi: string }) {
  const request = useRef<AbortController | null>(null);
  const [quote,setQuote] = useState<CollectionQuote>();
  const [loading,setLoading] = useState(false);
  const [error,setError] = useState('');
  const [expired,setExpired] = useState(false);

  useEffect(() => () => request.current?.abort(),[collectionApi]);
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
    if (request.current) return;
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
      setQuote(data.quote);
    } catch {
      if (!controller.signal.aborted) setError(priceError);
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }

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
    </section>
  );
}
