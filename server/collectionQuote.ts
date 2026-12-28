const WINSTON_PER_AR = 1_000_000_000_000n;
export const MAX_QUOTED_ORIGINAL_BYTES = 100 * 1024 * 1024 - 32;
export const ARCHIVE_GCM_TAG_BYTES = 16;
const MAX_RATE_SIZES = 32;
const PRICE_CONCURRENCY = 6;
const QUOTE_VALID_MS = 5 * 60_000;
const PRICE_CACHE_MS = 30_000;
const MAX_PRICE_CACHE_ENTRIES = 768;
const MAX_GATEWAY_REWARD = 10n ** 25n;
const priceCache = new Map<string,{price:bigint;expires:number}>();

export type QuoteFileStatus = 'eligible' | 'alreadyPreserved' | 'inProgress' | 'needsReview'
  | 'duplicates' | 'tooLarge' | 'unavailable';
export type QuoteFile = {size: number; status: QuoteFileStatus};
type Counts = Record<QuoteFileStatus | 'overFeeCap', number>;

export function formatWinstonAsAr(value: bigint) {
  const whole = value / WINSTON_PER_AR;
  const fraction = (value % WINSTON_PER_AR).toString().padStart(12,'0').replace(/0+$/,'');
  return whole.toString() + (fraction ? '.' + fraction : '');
}

export class QuotePriceError extends Error {}

function quoteGateway() {
  const host = process.env.ARWEAVE_HOST?.trim() || 'arweave.net';
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host)) throw new QuotePriceError('Invalid Arweave price gateway.');
  const port = process.env.ARWEAVE_PORT?.trim() || '443';
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new QuotePriceError('Invalid Arweave price gateway port.');
  }
  return new URL('https://' + host + ':' + port);
}

export function configuredQuoteFeeCap() {
  const value = process.env.ARWEAVE_MAX_FEE_WINSTON?.trim();
  return value && /^\d{1,30}$/.test(value) && BigInt(value) > 0n ? BigInt(value) : undefined;
}

export function liveQuotePriceLookup(signal: AbortSignal) {
  return async (bytes: number) => {
    const url = new URL('/price/' + bytes,quoteGateway());
    const cached = priceCache.get(url.href);
    if (cached && cached.expires > Date.now()) return cached.price;

    try {
      const response = await fetch(url,{
        method:'GET',
        headers:{Accept:'text/plain, application/json'},
        redirect:'error',
        signal:AbortSignal.any([signal,AbortSignal.timeout(4500)]),
      });
      if (!response.ok || !response.body) {
        if (response.body) void response.body.cancel().catch(() => {});
        throw new QuotePriceError('Arweave pricing is unavailable.');
      }
      const reader = response.body.getReader();
      let value = '';
      let length = 0;
      try {
        for (;;) {
          const {done,value:chunk} = await reader.read();
          if (done) break;
          length += chunk.length;
          if (length > 64) {
            void reader.cancel().catch(() => {});
            throw new QuotePriceError('Unexpected pricing response.');
          }
          value += Buffer.from(chunk).toString('utf8');
        }
      } finally {
        reader.releaseLock();
      }
      value = value.trim();
      if (!/^\d{1,26}$/.test(value)) throw new QuotePriceError('Unexpected pricing response.');
      const price = BigInt(value);
      if (price <= 0n || price > MAX_GATEWAY_REWARD) throw new QuotePriceError('Unexpected pricing response.');
      if (priceCache.size >= MAX_PRICE_CACHE_ENTRIES) {
        const oldest = priceCache.keys().next().value;
        if (oldest) priceCache.delete(oldest);
      }
      priceCache.set(url.href,{price,expires:Date.now()+PRICE_CACHE_MS});
      return price;
    } catch (error) {
      if (error instanceof QuotePriceError) throw error;
      throw new QuotePriceError('Arweave pricing is unavailable.');
    }
  };
}

type RateGroup = { chargeBytes: number; files: number; originalBytes: number; sizes: number[] };

function priceGroups(histogram: Map<number,number>) {
  const sizes = [...histogram.entries()].sort(([a],[b]) => a-b);
  const width = Math.max(1,Math.ceil(sizes.length / MAX_RATE_SIZES));
  const groups: RateGroup[] = [];
  for (let i=0;i<sizes.length;i+=width) {
    const group = sizes.slice(i,i+width);
    groups.push({
      chargeBytes:group[group.length-1][0],
      files:group.reduce((count,[,frequency]) => count+frequency,0),
      originalBytes:group.reduce((sum,[size,frequency]) => sum+(size-ARCHIVE_GCM_TAG_BYTES)*frequency,0),
      sizes:group.map(([size]) => size-ARCHIVE_GCM_TAG_BYTES),
    });
  }
  return {groups,usesSizeBands:width>1};
}

export async function planCollectionQuote(files: QuoteFile[],getPrice: (bytes:number) => Promise<bigint>,feeCap?: bigint) {
  const histogram = new Map<number,number>();
  const counts: Counts = {
    eligible:0,alreadyPreserved:0,inProgress:0,needsReview:0,duplicates:0,tooLarge:0,unavailable:0,overFeeCap:0,
  };
  for (const file of files) {
    if (file.status !== 'eligible') {
      counts[file.status]++;
      continue;
    }
    if (!Number.isSafeInteger(file.size) || file.size < 1) {
      counts.unavailable++;
      continue;
    }
    if (file.size > MAX_QUOTED_ORIGINAL_BYTES) {
      counts.tooLarge++;
      continue;
    }
    const encrypted = file.size+ARCHIVE_GCM_TAG_BYTES;
    histogram.set(encrypted,(histogram.get(encrypted) || 0)+1);
  }

  const {groups,usesSizeBands} = priceGroups(histogram);
  let total = 0n;
  let eligibleBytes = 0;
  const maximumFeeBySize = new Map<number,bigint>();
  for (let i=0;i<groups.length;i+=PRICE_CONCURRENCY) {
    const priced = await Promise.all(groups.slice(i,i+PRICE_CONCURRENCY).map(async group => ({
      ...group, price:await getPrice(group.chargeBytes),
    })));
    for (const group of priced) {
      if (group.price <= 0n || group.price > MAX_GATEWAY_REWARD) throw new QuotePriceError('Unexpected pricing response.');
      if (feeCap && group.price > feeCap) {
        counts.overFeeCap += group.files;
        continue;
      }
      total += group.price*BigInt(group.files);
      for (const size of group.sizes) maximumFeeBySize.set(size,group.price);
      counts.eligible += group.files;
      eligibleBytes += group.originalBytes;
    }
  }

  // An estimate displays the sum of transaction rewards; obtaining it does not reserve a rate.
  const now = Date.now();
  const quote = {
    currency:'AR' as const,
    totalAr:formatWinstonAsAr(total),
    totalWinston:total.toString(),
    estimatedAt:new Date(now).toISOString(),
    expiresAt:new Date(now+QUOTE_VALID_MS).toISOString(),
    usesSizeBands,
    counts,
    eligibleBytes,
  };
  return {quote,maximumFeeBySize};
}

export async function estimateCollectionQuote(files: QuoteFile[],getPrice: (bytes:number) => Promise<bigint>,feeCap?: bigint) {
  return (await planCollectionQuote(files,getPrice,feeCap)).quote;
}
