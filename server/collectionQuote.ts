import { ARCHIVE_AUTH_TAG_BYTES, MAX_DIRECT_ARCHIVE_ORIGINAL_BYTES, multipartLayout, multipartVideo, type MultipartComponent } from './multipartPlan.ts';
import type { MultipartQuoteSummary } from '../src/lib/savedCollections.ts';

const WINSTON_PER_AR = 1_000_000_000_000n;
export const MAX_QUOTED_ORIGINAL_BYTES = MAX_DIRECT_ARCHIVE_ORIGINAL_BYTES;
export const ARCHIVE_GCM_TAG_BYTES = ARCHIVE_AUTH_TAG_BYTES;
const MAX_RATE_SIZES = 32;
const PRICE_CONCURRENCY = 6;
const QUOTE_VALID_MS = 5 * 60_000;
const PRICE_CACHE_MS = 30_000;
const MAX_PRICE_CACHE_ENTRIES = 768;
const MAX_GATEWAY_REWARD = 10n ** 25n;
const priceCache = new Map<string,{price:bigint;expires:number}>();

export type QuoteFileStatus = 'eligible' | 'alreadyPreserved' | 'inProgress' | 'needsReview'
  | 'duplicates' | 'tooLarge' | 'unavailable';
export type QuoteFile = {size: number; status: QuoteFileStatus; contentType?: string | null};
export type PricedMultipartComponent = MultipartComponent & { fee: string };
export type PricedMultipart = { fee: bigint; components: PricedMultipartComponent[] };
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

function priceGroups(histogram: Set<number>) {
  const sizes = [...histogram].sort((a,b) => a-b);
  const width = Math.max(1,Math.ceil(sizes.length / MAX_RATE_SIZES));
  const groups: { chargeBytes: number; sizes: number[] }[] = [];
  for (let i=0;i<sizes.length;i+=width) {
    const group = sizes.slice(i,i+width);
    groups.push({
      chargeBytes:group[group.length-1],
      sizes:group,
    });
  }
  return {groups,usesSizeBands:width>1};
}

export async function planCollectionQuote(files: QuoteFile[],getPrice: (bytes:number) => Promise<bigint>,feeCap?: bigint,
  multipartFeeCap?: bigint) {
  const histogram = new Set<number>();
  const eligible: { size: number; parts?: MultipartComponent[] }[] = [];
  const layouts = new Map<number, MultipartComponent[]>();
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
      const parts = feeCap && multipartFeeCap && multipartVideo(file.contentType)
        ? layouts.get(file.size) ?? multipartLayout(file.size) : null;
      if (!parts) {
        counts.tooLarge++;
        continue;
      }
      layouts.set(file.size,parts);
      for (const part of parts) histogram.add(part.encryptedBytes);
      eligible.push({size:file.size,parts});
      continue;
    }
    histogram.add(file.size+ARCHIVE_GCM_TAG_BYTES);
    eligible.push({size:file.size});
  }

  const {groups,usesSizeBands} = priceGroups(histogram);
  const feeByEncryptedSize = new Map<number,bigint>();
  for (let i=0;i<groups.length;i+=PRICE_CONCURRENCY) {
    const priced = await Promise.all(groups.slice(i,i+PRICE_CONCURRENCY).map(async group => ({
      ...group, price:await getPrice(group.chargeBytes),
    })));
    for (const group of priced) {
      if (group.price <= 0n || group.price > MAX_GATEWAY_REWARD) throw new QuotePriceError('Unexpected pricing response.');
      for (const size of group.sizes) feeByEncryptedSize.set(size,group.price);
    }
  }
  let total = 0n;
  let eligibleBytes = 0;
  const maximumFeeBySize = new Map<number,bigint>();
  const multipartBySize = new Map<number,PricedMultipart>();
  const multipart: MultipartQuoteSummary = {originals:0,parts:0,manifests:0,transactions:0};
  for (const file of eligible) {
    let fee: bigint;
    if (file.parts) {
      const components = file.parts.map(part => ({...part,fee:feeByEncryptedSize.get(part.encryptedBytes)!.toString()}));
      fee = components.reduce((total,part) => total+BigInt(part.fee),0n);
      if (fee > multipartFeeCap! || components.some(part => BigInt(part.fee) > feeCap!)) {
        counts.overFeeCap++;
        continue;
      }
      multipartBySize.set(file.size,{fee,components});
      multipart.originals++;
      multipart.parts += components.length-1;
      multipart.manifests++;
      multipart.transactions += components.length;
    } else {
      fee = feeByEncryptedSize.get(file.size+ARCHIVE_GCM_TAG_BYTES)!;
      if (feeCap && fee > feeCap) {
        counts.overFeeCap++;
        continue;
      }
      maximumFeeBySize.set(file.size,fee);
    }
    total += fee;
    counts.eligible++;
    eligibleBytes += file.size;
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
    ...(multipart.originals ? {multipart} : {}),
  };
  return {quote,maximumFeeBySize,multipartBySize};
}

export async function estimateCollectionQuote(files: QuoteFile[],getPrice: (bytes:number) => Promise<bigint>,feeCap?: bigint) {
  return (await planCollectionQuote(files,getPrice,feeCap)).quote;
}
