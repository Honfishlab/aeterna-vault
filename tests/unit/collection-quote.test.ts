import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  estimateCollectionQuote,
  liveQuotePriceLookup,
  planCollectionQuote,
  QuotePriceError,
  type QuoteFile,
} from '../../server/collectionQuote.ts';
import { multipartLayout, MULTIPART_MANIFEST_ENCRYPTED_BYTES, MULTIPART_MAX_ENCRYPTED_PART_BYTES } from '../../server/multipartPlan.ts';

const eligible = (size: number): QuoteFile => ({size,status:'eligible'});
const WINSTON_PER_AR = 1_000_000_000_000n;

test('prices each eligible encrypted file and adds rewards without losing Winston precision', async () => {
  const calls: number[] = [];
  const rewards = new Map([
    [1016, 9_007_199_254_740_993n],
    [3016, 7n],
  ]);
  const quote = await estimateCollectionQuote([eligible(1000),eligible(1000),eligible(3000)],async bytes => {
    calls.push(bytes);
    const price = rewards.get(bytes);
    assert.ok(price);
    return price;
  });
  assert.deepEqual(calls.sort((a,b) => a-b),[1016,3016]);
  const total = 2n * 9_007_199_254_740_993n + 7n;
  assert.equal(quote.totalWinston,total.toString());
  assert.equal(quote.totalAr,'18014.398509481993');
  assert.equal(quote.eligibleBytes,5000);
  assert.equal(quote.counts.eligible,3);
  assert.equal(quote.currency,'AR');
  assert.equal(quote.usesSizeBands,false);
  assert.ok(Date.parse(quote.expiresAt) > Date.parse(quote.estimatedAt));
});

test('holds confirmed, in-progress, uncertain, duplicate and unsupported files without requesting a rate', async () => {
  const unavailable: QuoteFile[] = [
    {status:'alreadyPreserved',size:1000},
    {status:'inProgress',size:2000},
    {status:'needsReview',size:3000},
    {status:'duplicates',size:4000},
    {status:'tooLarge',size:6000},
    {status:'unavailable',size:0},
    eligible(0),
    eligible(712.5),
    eligible(100 * 1024 * 1024 - 31),
  ];
  const report = await estimateCollectionQuote(unavailable,async () => assert.fail('Unexpected network pricing lookup'));
  assert.equal(report.totalAr,'0');
  assert.equal(report.totalWinston,'0');
  assert.equal(report.eligibleBytes,0);
  assert.deepEqual(report.counts,{
    eligible:0,
    alreadyPreserved:1,
    inProgress:1,
    needsReview:1,
    duplicates:1,
    tooLarge:2,
    unavailable:3,
    overFeeCap:0,
  });
});

test('quotes one logical multipart video with every part and its recovery manifest', async () => {
  const size = 101 * 1024 * 1024;
  const calls: number[] = [];
  const {quote,multipartBySize} = await planCollectionQuote([
    {size,status:'eligible',contentType:'video/mp4'},
    {size,status:'eligible',contentType:'application/pdf'},
  ],async bytes => { calls.push(bytes); return 7n; },9n,35n);
  const layout = multipartLayout(size)!;
  assert.equal(layout.length,5);
  assert.deepEqual(new Set(calls),new Set(layout.map(part => part.encryptedBytes)));
  assert.equal(layout[0].encryptedBytes,MULTIPART_MAX_ENCRYPTED_PART_BYTES);
  assert.equal(layout.at(-1)?.encryptedBytes,MULTIPART_MANIFEST_ENCRYPTED_BYTES);
  assert.equal(layout.at(-1)?.byteOffset,size);
  assert.equal(quote.totalWinston,'35');
  assert.equal(quote.counts.eligible,1);
  assert.equal(quote.counts.tooLarge,1);
  assert.equal(quote.eligibleBytes,size);
  assert.deepEqual(quote.multipart,{originals:1,parts:4,manifests:1,transactions:5});
  assert.deepEqual(multipartBySize.get(size)?.components,layout.map(part => ({...part,fee:'7'})));
});

test('holds the entire multipart original on any transaction cap or logical maximum', async () => {
  const video: QuoteFile = {size:101*1024*1024,status:'eligible',contentType:'video/mp4'};
  const unsafe = await planCollectionQuote([video],async bytes => bytes === MULTIPART_MANIFEST_ENCRYPTED_BYTES ? 8n : 7n,7n,100n);
  const short = await planCollectionQuote([video],async () => 7n,9n,34n);
  for (const report of [unsafe,short]) {
    assert.equal(report.quote.totalWinston,'0');
    assert.equal(report.quote.counts.overFeeCap,1);
    assert.equal(report.quote.multipart,undefined);
    assert.equal(report.multipartBySize.size,0);
  }
  const disabled = await planCollectionQuote([video],async () => assert.fail('Unexpected pricing without the multipart gate'),9n);
  assert.equal(disabled.quote.counts.tooLarge,1);
});

test('respects the current direct-upload limit and counts every item above the fee cap', async () => {
  const maxOriginal = 100 * 1024 * 1024 - 32;
  const cap = 4_500_000_000n;
  const calls: number[] = [];
  const results = await estimateCollectionQuote([
    eligible(5),
    eligible(maxOriginal - 1),
    eligible(maxOriginal - 1),
    eligible(maxOriginal),
    eligible(maxOriginal + 1),
  ],async bytes => {
    calls.push(bytes);
    return bytes === maxOriginal + 15 ? cap + 1n : cap;
  },cap);
  assert.deepEqual(calls.sort((a,b) => a-b),[21,maxOriginal + 15,maxOriginal + 16]);
  assert.equal(results.counts.overFeeCap,2);
  assert.equal(results.counts.tooLarge,1);
  assert.equal(results.counts.eligible,2);
  assert.equal(results.eligibleBytes,maxOriginal + 5);
  assert.equal(results.totalAr,'0.009');
});

test('bounds rate lookups for many file sizes by pricing each band at its largest file', async () => {
  const files = Array.from({length:78},(_,index) => eligible(index + 1));
  const calls: number[] = [];
  const results = await estimateCollectionQuote(files,async bytes => {
    calls.push(bytes);
    return BigInt(bytes) * WINSTON_PER_AR;
  });
  const bandUpperBounds = Array.from({length:26},(_,index) => (index + 1) * 3 + 16);
  const maximumBandSum = bandUpperBounds.reduce((sum,bytes) => sum + bytes * 3,0);
  assert.deepEqual(calls.sort((a,b) => a-b),bandUpperBounds);
  assert.equal(results.usesSizeBands,true);
  assert.equal(results.counts.eligible,78);
  assert.equal(results.eligibleBytes,78 * 79 / 2);
  assert.equal(results.totalAr,String(maximumBandSum));
});

test('fails a quote rather than returning a partial total for an invalid gateway reward', async () => {
  await assert.rejects(estimateCollectionQuote([eligible(1),eligible(2)],async bytes => bytes === 17 ? 3n : 0n),QuotePriceError);
});

test('the price gateway is contacted only by GET with the encrypted byte count', async () => {
  const oldHost = process.env.ARWEAVE_HOST;
  const oldPort = process.env.ARWEAVE_PORT;
  const actualFetch = globalThis.fetch;
  const requests: string[] = [];
  try {
    process.env.ARWEAVE_HOST = 'arweave-quote-unit.invalid';
    process.env.ARWEAVE_PORT = '443';
    globalThis.fetch = async (input,init) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      requests.push(url.href);
      assert.equal(init?.method,'GET');
      assert.equal(init?.body,undefined);
      assert.equal(headers.has('authorization'),false);
      assert.equal(init?.redirect,'error');
      return new Response(url.pathname.endsWith('/4322') ? '<html>Bad gateway</html>' : '1230000000\n',{status:200});
    };
    const lookup = liveQuotePriceLookup(new AbortController().signal);
    assert.equal(await lookup(4321),1_230_000_000n);
    assert.equal(await lookup(4321),1_230_000_000n);
    await assert.rejects(lookup(4322),QuotePriceError);
    assert.deepEqual(requests,[
      'https://arweave-quote-unit.invalid/price/4321',
      'https://arweave-quote-unit.invalid/price/4322',
    ]);
  } finally {
    globalThis.fetch = actualFetch;
    if (oldHost === undefined) delete process.env.ARWEAVE_HOST;
    else process.env.ARWEAVE_HOST = oldHost;
    if (oldPort === undefined) delete process.env.ARWEAVE_PORT;
    else process.env.ARWEAVE_PORT = oldPort;
  }
});
