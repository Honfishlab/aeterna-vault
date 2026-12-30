import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const staging = 'https://aeterna-archivist-staging.onrender.com';
const intake = '/api/archivist/intake';
const collections = '/api/archivist/saved-collections';
const bytes = 101 * 1024 * 1024 + 37;
const [mode, reportPath, approvedFee] = process.argv.slice(2);
assert.ok(['prepare', 'quote', 'approve', 'verify'].includes(mode) && reportPath,
  'Use prepare, quote, approve or verify, followed by a local fixture report path. Approve also requires an explicit Winston ceiling.');
if (mode === 'approve') assert.match(approvedFee ?? '', /^[1-9]\d{0,15}$/);
const password = process.env.AETERNA_MULTIPART_STAGING_PASSWORD;
const email = process.env.AETERNA_MULTIPART_STAGING_EMAIL;
assert.ok(password?.length >= 20, 'Supply the disposable account password through the environment.');
assert.match(email ?? '', /^multipart-[a-z0-9-]+@example\.test$/);
const report = resolve(reportPath);
await mkdir(dirname(report), { recursive: true });

async function fixture(path) {
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24',
    '-t', '3', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-n', path]);
  const { size } = await stat(path);
  const padding = Buffer.alloc(24);
  padding.writeUInt32BE(bytes - size);
  padding.write('free', 4);
  randomBytes(16).copy(padding, 8);
  const stream = await open(path, 'r+');
  try {
    await stream.write(padding, 0, padding.length, size);
    await stream.truncate(bytes);
  } finally {
    await stream.close();
  }
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-i', path, '-f', 'null', '-']);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function until(check, message, ms = 150_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(2000);
  }
  assert.fail(message);
}

const browser = await chromium.launch({ channel: 'chrome' });
try {
  const context = await browser.newContext({ baseURL: staging, acceptDownloads: true });
  // The synthetic kit fits the browser's normal download path, which does not open a native dialog.
  await context.addInitScript(() => Object.defineProperty(window, 'showSaveFilePicker', { value: undefined }));
  const page = await context.newPage();
  async function request(method, path, data, statuses = [200]) {
    const response = await context.request.fetch(path, { method, data, headers: { Origin: staging }, timeout: 60_000 });
    const body = await response.json();
    assert.ok(statuses.includes(response.status()), `${method} ${path} returned ${response.status()} ${body.error || ''}`);
    return body;
  }

  if (mode === 'prepare' && process.env.AETERNA_MULTIPART_STAGING_REGISTER === '1') {
    await request('POST', '/api/auth/register', { name: 'Synthetic multipart staging test', email, password }, [201]);
  } else {
    await request('POST', '/api/auth/login', { email, password });
  }
  let record;
  if (mode === 'prepare') {
    await assert.rejects(stat(report), { code: 'ENOENT' });
    const run = randomUUID().slice(0, 12);
    const name = `synthetic-multipart-${run}.mp4`;
    const title = `Synthetic multipart archive ${run}`;
    const videoPath = join(dirname(report), name);
    const hash = await fixture(videoPath);
    const { project } = await request('POST', intake, { title, useAi: false }, [201]);
    const projectPath = `${intake}/${project.id}`;
    await page.goto('/?intake=#archivist', { waitUntil: 'domcontentloaded' });
    await page.getByLabel('Choose intake files').setInputFiles(videoPath);
    await page.getByRole('button', { name: 'Transfer selected files' }).click();
    await page.getByText(/Transfer complete/).waitFor({ timeout: 240_000 });
    await page.getByRole('button', { name: 'Sort my files' }).click();
    const sorted = await until(async () => {
      const data = await request('GET', projectPath);
      return data.project.state === 'review' && data;
    }, 'Staging did not sort the synthetic video.', 240_000);
    const item = sorted.items.find(file => file.path === name && file.state === 'done');
    assert.ok(item?.album, 'Expected one sorted video in an album.');
    const saved = await request('PATCH', projectPath, { action: 'save', albums: [item.album] }, [200, 202]);
    const collectionId = saved.project.save.collectionId;
    await until(async () => (await request('GET', projectPath)).project.save?.state === 'complete',
      'Staging did not save the full-size original.', 300_000);
    record = { collectionId, name, title, originalBytes: bytes, originalHash: hash };
    await writeFile(report, JSON.stringify(record, null, 2), { flag: 'wx' });
    await request('PATCH', projectPath, { action: 'delete' }, [200, 202]);
  } else {
    record = JSON.parse(await readFile(report, 'utf8'));
    assert.match(record.collectionId, /^[a-f0-9-]{36}$/);
    assert.match(record.name, /^synthetic-multipart-[a-f0-9-]{12}\.mp4$/);
    assert.match(record.originalHash, /^[a-f0-9]{64}$/);
    assert.equal(record.originalBytes, bytes);
  }

  const collection = `${collections}/${record.collectionId}`;
  const approval = `${collection}/arweave-approval`;
  if (mode !== 'verify') {
    const { quote } = await request('GET', `${collection}/arweave-quote`);
    assert.equal(quote.counts.eligible, 1);
    assert.equal(quote.eligibleBytes, bytes);
    assert.deepEqual(quote.multipart, { originals: 1, parts: 4, manifests: 1, transactions: 5 });
    assert.equal(quote.approvalAvailable, true);
    assert.match(quote.quoteId, /^[a-z0-9_-]+$/i);
    assert.match(quote.totalWinston, /^[1-9]\d+$/);
    assert.equal((await request('GET', approval)).batch, null, 'No prior approval may exist for this fixture.');
    if (mode === 'approve') {
      assert.ok(BigInt(quote.totalWinston) <= BigInt(approvedFee), 'The refreshed quote is above the customer-approved total.');
      const terms = { quoteId: quote.quoteId, totalWinston: quote.totalWinston };
      const { batch } = await request('POST', approval, terms, [200, 201, 202]);
      assert.equal(batch.total, 1);
      assert.equal(batch.totalWinston, quote.totalWinston);
      assert.equal((await request('POST', approval, terms, [200, 201, 202])).batch.id, batch.id);
      assert.match(batch.multipart.parentJobId, /^[a-f0-9-]{36}$/);
      console.log(JSON.stringify({ batchId: batch.id, parentJobId: batch.multipart.parentJobId,
        collectionId: record.collectionId, approvedWinston: quote.totalWinston }));
    } else {
      console.log(JSON.stringify({ ...record, quoteWinston: quote.totalWinston, transactions: quote.multipart.transactions }));
    }
  } else {
    const { batch } = await request('GET', approval);
    assert.equal(batch.total, 1);
    assert.equal(batch.multipart.confirmedParts, 4);
    assert.equal(batch.multipart.confirmedManifests, 1);
    const root = `${collection}/permanent-delivery`;
    const delivery = await request('GET', root);
    assert.equal(delivery.confirmed, 1);
    assert.equal(delivery.exportable, 1);
    const [receipt] = delivery.receipts;
    assert.deepEqual(receipt.multipart, { parts: 4, sourceBytes: bytes });
    const proof = await request('GET', `${root}/receipt/${receipt.jobId}`);
    assert.equal(proof.originalHash, record.originalHash);
    assert.equal(proof.originalBytes, bytes);
    assert.equal(proof.components.length, 5);
    assert.equal(proof.components[0].stagingInterruptionObserved, true);
    assert.ok(proof.components[0].submissionAttempts >= 2);
    assert.equal(proof.components.filter(component => component.stagingInterruptionObserved).length, 1);
    const ids = new Set();
    let fee = 0n;
    for (const component of proof.components) {
      const { transactionId, rewardWinston, componentId } = component;
      assert.match(transactionId, /^[A-Za-z0-9_-]{43}$/);
      assert.match(componentId, /^[a-f0-9-]{36}$/);
      assert.ok(!ids.has(transactionId));
      ids.add(transactionId);
      fee += BigInt(rewardWinston);
      const status = await fetch(`https://arweave.net/tx/${transactionId}/status`, { signal: AbortSignal.timeout(30_000) });
      assert.equal(status.status, 200);
      assert.ok((await status.json()).number_of_confirmations >= 1);
      const network = await fetch(`https://arweave.net/tx/${transactionId}`, { signal: AbortSignal.timeout(30_000) });
      assert.equal(network.status, 200);
      const publicTx = await network.json();
      assert.equal(publicTx.reward, rewardWinston);
      assert.equal(Number(publicTx.data_size), Number(component.sizeBytes));
      assert.equal(publicTx.quantity, '0');
    }
    assert.ok(fee <= BigInt(batch.totalWinston));
    await writeFile(join(dirname(report), 'receipt-proof.json'), JSON.stringify(proof, null, 2));
    await page.goto(`/?intakeCollection=${record.collectionId}#collections`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('heading', { name: record.title, exact: true }).waitFor();
    const download = async (name, action) => {
      const event = page.waitForEvent('download', { timeout: 300_000 });
      await action();
      await (await event).saveAs(join(dirname(report), name));
    };
    await download('test.aeterna', () => page.getByRole('button', { name: 'Download recovery kit', exact: true }).click());
    await download('aeterna-recovery.html', () => page.getByRole('link', { name: 'Download offline viewer' }).click());
    await download('test-key.txt', () => page.getByRole('button', { name: 'Save recovery key' }).click());

    await Promise.all(proof.components.map(async ({ transactionId, componentId }) => {
      await until(async () => {
        const index = await fetch('https://arweave.net/graphql', { method: 'POST',
          headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(30_000),
          body: JSON.stringify({ query: 'query($id:String!) { transactions(first:10,tags:[{name:"Archive-Job-Id",values:[$id]}]){edges{node{id block{height}}}} }',
            variables: { id: componentId } }),
        });
        const { data } = await index.json().catch(() => ({}));
        const edges = data?.transactions?.edges;
        if (!edges?.length) return false;
        const distinctIds = new Set(edges.map(edge => edge.node.id));
        assert.deepEqual([...distinctIds], [transactionId], 'The public index must contain exactly one chargeable transaction per component.');
        return edges.some(edge => edge.node.id === transactionId && Number.isInteger(edge.node.block?.height));
      }, 'The component tag did not appear in the confirmed public transaction index.', 300_000, 10_000);
    }));
    console.log(JSON.stringify({ verifiedWinston: fee.toString(), manifest: receipt.transactionId, componentTransactionIds: [...ids] }));
  }
} finally {
  await browser.close();
}
