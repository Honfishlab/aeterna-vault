import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import { chromium } from 'playwright';
import { zip } from './intake-fixtures.mjs';

const STAGING = 'https://aeterna-archivist-staging.onrender.com';
const INTAKE = '/api/archivist/intake';
const COLLECTIONS = '/api/archivist/saved-collections';
const ARCHIVE_JOBS = '/api/arweave/archive/jobs';
const RECOVERY_SHA = '8363ce75a7d3e84305d8f9d285037977ec24172107524a5aae61458c8ca2e4cf';
const ACCOUNT = 'intake-approval-owner-91c7a65cf0e2@example.test';
const MAX_STAGING_FEE_WINSTON = 5_000_000_000n;
const ALBUM = 'Synthetic staging archive';
const [mode, verifiedCollectionId] = process.argv.slice(2);
assert.ok(mode === 'prepare' || mode === 'verify', 'Choose prepare or verify.');
if (mode === 'verify') {
  assert.match(verifiedCollectionId || '', /^[0-9a-f-]{36}$/);
}

const password = process.env.AETERNA_APPROVAL_STAGE_PASSWORD;
assert.ok(password && password.length >= 20, 'Provide the disposable account password in AETERNA_APPROVAL_STAGE_PASSWORD.');

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function tinyPhoto(filename) {
  function chunk(name, value) {
    const type = Buffer.from(name);
    const payload = Buffer.concat([type,value]);
    const head = Buffer.alloc(4);
    const tail = Buffer.alloc(4);
    head.writeUInt32BE(value.length);
    tail.writeUInt32BE(crc32(payload));
    return Buffer.concat([head,payload,tail]);
  }
  const header = Buffer.alloc(13);
  const width = 32;
  const height = 20;
  header.writeUInt32BE(width);
  header.writeUInt32BE(height,4);
  header[8] = 8;
  header[9] = 2;
  const rowLength = 1 + width*3;
  const image = Buffer.alloc(rowLength*height);
  for (let y=0; y<height; y++) {
    for (let x=0; x<width; x++) {
      image.set(x>7 && x<24 && y>4 && y<15 ? [40,208,57] : [93,35,149],y*rowLength + 1 + 3*x);
    }
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('tEXt',Buffer.from('Aeterna synthetic fixture\x00' + filename)),chunk('IDAT',deflateSync(image)),
    chunk('IEND',Buffer.alloc(0))]);
}

async function call(context, method, path, expected=200, data) {
  const response = await context.request.fetch(path,{method,data,headers:{Origin:STAGING},timeout:45_000});
  if (![expected].flat().includes(response.status())) {
    const body = await response.json().catch(() => null);
    assert.fail(method + ' ' + path + ' returned ' + response.status() + (body?.error ? ' ' + body.error : ''));
  }
  return response;
}
const json = async (...args) => (await call(...args)).json();

async function until(check,message,timeout=120_000,interval=1750) {
  const deadline = Date.now()+timeout;
  while (Date.now()<deadline) {
    const value = await check();
    if (value) return value;
    await delay(interval);
  }
  assert.fail(message);
}

async function signIn(context) {
  if (mode === 'prepare' && process.env.AETERNA_APPROVAL_STAGE_REGISTER === '1') {
    await call(context,'POST','/api/auth/register',201,{
      email:ACCOUNT,name:'Synthetic approval staging test',password,
    });
  } else {
    await call(context,'POST','/api/auth/login',200,{email:ACCOUNT,password});
  }
}

async function recoveryChecksum(context) {
  assert.equal(sha256(await (await call(context,'GET','/aeterna-recovery.html')).body()),RECOVERY_SHA);
}

async function findJob(context) {
  const state = await json(context,'GET',ARCHIVE_JOBS);
  assert.ok(state.jobs.length <= 1,'The staging fixture must never create a second job.');
  return state.jobs[0];
}

async function prepare(context,anonymous) {
  const initialJobs = await json(context,'GET',ARCHIVE_JOBS);
  assert.equal(initialJobs.configured,false,'Do not prepare this fixture with a staging signer already enabled.');
  assert.deepEqual(initialJobs.jobs,[],'Choose a new disposable account without previous archive jobs.');
  const flow = randomUUID();
  const filename = 'approval-fixture-' + flow + '.png';
  const image = tinyPhoto(filename);
  assert.ok(image.length < 1024,'Only the tiny synthetic photo may be staged.');
  const title = 'Synthetic approval smoke ' + flow.slice(0,8);
  const {project} = await json(context,'POST',INTAKE,201,{title,useAi:false});
  const projectPath = INTAKE + '/' + project.id;
  const page = await context.newPage();
  await page.goto('/?intake=#archivist',{waitUntil:'domcontentloaded'});
  await page.getByLabel('Choose Google Takeout ZIP files').setInputFiles({
    name:'synthetic-approval.zip',mimeType:'application/zip',
    buffer:zip([['Takeout/Google Photos/' + ALBUM + '/' + filename,image]]),
  });
  await page.getByRole('button',{name:'Transfer selected files'}).click();
  await page.getByText(/Transfer complete/).waitFor({timeout:90_000});
  await page.getByRole('button',{name:'Prepare for review'}).click();
  await until(async () => (await json(context,'GET',projectPath)).project.state==='review',
    'The tiny staging import did not finish sorting.');
  const approvedAlbum = await json(context,'PATCH',projectPath,[200,202],{action:'save',albums:[ALBUM]});
  const collectionId = approvedAlbum.project.save.collectionId;
  await until(async () => (await json(context,'GET',projectPath)).project.save?.state==='complete',
    'The synthetic collection did not finish saving.');
  await call(context,'PATCH',projectPath,[200,202],{action:'delete'});
  await until(async () => (await json(context,'GET',INTAKE)).projects.every(entry => entry.id!==project.id),
    'The temporary synthetic intake did not clear.');

  const collectionPath = COLLECTIONS + '/' + collectionId;
  const quotePath = collectionPath + '/arweave-quote';
  const approvalPath = collectionPath + '/arweave-approval';
  await call(anonymous,'POST',approvalPath,401,{quoteId:randomUUID(),totalWinston:'1'});
  await page.goto('/?intakeCollection=' + collectionId + '#collections',{waitUntil:'domcontentloaded'});
  await page.getByRole('heading',{name:title,exact:true}).waitFor();
  const priced = page.waitForResponse(response => new URL(response.url()).pathname===quotePath
    && response.request().method()==='GET',{timeout:60_000});
  await page.getByRole('button',{name:'Get Arweave quote',exact:true}).click();
  const quoteResponse = await priced;
  assert.equal(quoteResponse.status(),200);
  const {quote} = await quoteResponse.json();
  assert.match(quote.quoteId || '',/^[a-z0-9_-]+$/i);
  assert.ok(quote.approvalAvailable);
  assert.equal(quote.counts.eligible,1);
  assert.equal(quote.eligibleBytes,image.length);
  const maximum = BigInt(quote.totalWinston);
  assert.ok(maximum>0n && maximum<=MAX_STAGING_FEE_WINSTON,'Fixture quote exceeds the established staging limit.');
  assert.equal((await json(context,'GET',approvalPath)).batch,null,'A quote alone cannot record approval.');
  await call(context,'POST',approvalPath,409,{quoteId:quote.quoteId,totalWinston:(maximum+1n).toString()});
  assert.equal(await findJob(context),undefined,'Requesting a quote must not prepare a job.');

  const launch = page.getByRole('button',{name:'Review approval',exact:true});
  await launch.click();
  let dialog = page.getByRole('dialog',{name:'Approve permanent storage'});
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
  assert.equal(await findJob(context),undefined,'Canceling approval must not prepare a job.');
  await launch.click();
  dialog = page.getByRole('dialog',{name:'Approve permanent storage'});
  const approved = page.waitForResponse(response => new URL(response.url()).pathname===approvalPath
    && response.request().method()==='POST',{timeout:60_000});
  await dialog.getByRole('button',{name:'Approve and send to Arweave',exact:true}).click();
  const approvalResponse = await approved;
  assert.ok(approvalResponse.ok(), 'The staging approval was rejected.');
  assert.deepEqual(approvalResponse.request().postDataJSON(),{quoteId:quote.quoteId,totalWinston:quote.totalWinston});
  const {batch} = await approvalResponse.json();
  assert.equal(batch.total,1);
  assert.equal(batch.totalWinston,quote.totalWinston);
  const replays = await Promise.all([1,2].map(() => json(context,'POST',approvalPath,[200,201,202],{
    quoteId:quote.quoteId,totalWinston:quote.totalWinston,
  })));
  for (const replay of replays) assert.equal(replay.batch.id,batch.id,'A repeated approval must reuse its batch.');
  const job = await until(async () => {
    const latest = await findJob(context);
    return latest?.status==='queued' && latest;
  },'The approved synthetic file did not enter the one-job staging queue.');
  assert.equal(job.name,filename);
  assert.equal(job.status,'queued');
  assert.equal(job.transactionId,null);
  assert.equal(Number(job.sizeBytes), image.length + 16);
  assert.equal(job.encryptionMetadata.keyManagement,'managed-v1');
  assert.notEqual(job.payloadHash,sha256(image));
  await recoveryChecksum(anonymous);
  console.log(JSON.stringify({stagingFixturePrepared:true,collectionId,batchId:batch.id,jobId:job.id,
    approvedWinston:quote.totalWinston,sent:false,duplicates:0}));
}

async function verify(context,anonymous,collectionId) {
  const collectionPath = COLLECTIONS + '/' + collectionId;
  const approvalPath = collectionPath + '/arweave-approval';
  const {batch} = await json(context,'GET',approvalPath);
  assert.equal(batch.total,1);
  const maximum = BigInt(batch.totalWinston);
  assert.ok(maximum>0n && maximum<=MAX_STAGING_FEE_WINSTON);
  const maxWait = Number(process.env.AETERNA_APPROVAL_CONFIRM_TIMEOUT_MS || 1_200_000);
  assert.ok(Number.isSafeInteger(maxWait) && maxWait>=5000 && maxWait<=1_800_000);
  let transactionId;
  let printed;
  const complete = await until(async () => {
    const job = await findJob(context);
    assert.ok(job,'Expected the approved staging job to remain accessible.');
    if (job.transactionId) {
      assert.match(job.transactionId,/^[A-Za-z0-9_-]{43}$/);
      if (transactionId) assert.equal(job.transactionId,transactionId,'A retry must keep the transaction ID.');
      transactionId = job.transactionId;
      assert.ok(BigInt(job.rewardWinston)>0n && BigInt(job.rewardWinston)<=maximum,'An accepted reward must stay within the approved total.');
    }
    if (printed!==job.status) {
      console.log(JSON.stringify({fixtureJob:job.id,status:job.status,transactionId:transactionId || null,
        rewardWinston:job.rewardWinston || null}));
      printed = job.status;
    }
    assert.ok(job.status!=='failed' && job.status!=='cancelled',job.error || 'The approved staging job stopped.');
    return job.status==='confirmed' ? job : false;
  },'The staging transaction is not confirmed on both gateways yet.',maxWait,12000);
  const verified = await json(context,'GET','/api/arweave/archive/verify/' + complete.id);
  assert.equal(verified.verified,true);
  assert.ok(complete.confirmations > 0);
  const finished = (await json(context,'GET',approvalPath)).batch;
  assert.equal(finished.id,batch.id);
  assert.equal(finished.confirmed,1);
  assert.deepEqual(finished.transactionIds,[transactionId]);
  const archived = await json(context,'GET',collectionPath + '/arweave-quote');
  assert.equal(archived.quote.counts.alreadyPreserved,1,'A confirmed original must leave the eligible quote.');
  assert.equal(archived.quote.counts.eligible,0);
  assert.equal(archived.quote.totalWinston,'0');
  await recoveryChecksum(anonymous);

  const page = await context.newPage();
  await page.goto('/family-recovery',{waitUntil:'domcontentloaded'});
  const card = page.locator('article').filter({has:page.getByRole('heading',{name:complete.name,exact:true})});
  const thumbnail = card.getByAltText('Thumbnail for ' + complete.name,{exact:true});
  await thumbnail.waitFor();
  await until(() => thumbnail.evaluate(element => element.complete && element.naturalWidth > 0),
    'The restored Family Recovery thumbnail did not load.',20000,250);
  await card.locator('time[datetime]').waitFor();
  await card.getByRole('button',{name:'Open Arweave copy',exact:true}).click();
  await card.getByRole('button',{name:'Open archive',exact:true}).click();
  const recovered = card.getByRole('img',{name:complete.name,exact:true});
  await recovered.waitFor({timeout:180_000});
  const recoveredHash = await recovered.evaluate(async element => {
    const body = await (await fetch(element.src)).arrayBuffer();
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256',body));
    return Array.from(bytes,byte => byte.toString(16).padStart(2,'0')).join('');
  });
  assert.equal(recoveredHash,sha256(tinyPhoto(complete.name)),'Family Recovery must return the exact original.');
  console.log(JSON.stringify({stagingFixtureVerified:true,collectionId,jobId:complete.id,transactionId,
    rewardWinston:complete.rewardWinston,recoveredBytes:true,confirmed:1,additionalJobs:0}));
}

const browser = await chromium.launch({channel:'chrome',headless:true});
try {
  const context = await browser.newContext({baseURL:STAGING});
  const anonymous = await browser.newContext({baseURL:STAGING});
  await recoveryChecksum(anonymous);
  await signIn(context);
  if (mode==='prepare') await prepare(context,anonymous);
  else await verify(context,anonymous,verifiedCollectionId);
} finally {
  await browser.close();
}
