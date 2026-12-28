import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { chromium } from 'playwright';

const origin = 'https://aeterna-archivist-staging.onrender.com';
const base = '/api/archivist/intake';
const email = process.env.STAGING_INTAKE_SMOKE_EMAIL;
assert.match(email || '', /^archivist-intake-[a-z0-9-]+@example\.(test|com)$/);
const password = 'Intake-' + randomUUID();
const scratch = await mkdtemp(join(tmpdir(),'aeterna-intake-'));
const title = 'Staging intake ' + randomUUID().slice(0,8);

function png(alternate = false) {
  const chunk = (tag,data) => {
    const name = Buffer.from(tag);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(data.length);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(Buffer.concat([name,data])));
    return Buffer.concat([header,name,data,checksum]);
  };
  const dimensions = Buffer.alloc(13);
  dimensions.writeUInt32BE(480);
  dimensions.writeUInt32BE(320,4);
  dimensions[8] = 8;
  dimensions[9] = 2;
  const stride = 1441;
  const pixels = Buffer.alloc(stride * 320);
  for (let y=0; y<320; y++) {
    for (let x=0; x<480; x++) {
      const rectangle = x>120 && x<360 && y>80 && y<240;
      pixels.set(rectangle ? (alternate ? [231,113,44] : [40,208,57]) : [93,35,149],y*stride + 1 + 3*x);
    }
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',dimensions),
    chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);
}

function zip(entries) {
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const [path,value] of entries) {
    const name = Buffer.from(path);
    const data = Buffer.from(value);
    const hash = crc32(data);
    const record = Buffer.alloc(30);
    record.writeUInt32LE(0x04034b50);
    record.writeUInt16LE(20,4);
    record.writeUInt16LE(0x800,6);
    record.writeUInt16LE(33,12);
    record.writeUInt32LE(hash,14);
    record.writeUInt32LE(data.length,18);
    record.writeUInt32LE(data.length,22);
    record.writeUInt16LE(name.length,26);
    parts.push(record,name,data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20,4);
    central.writeUInt16LE(20,6);
    central.writeUInt16LE(0x800,8);
    central.writeUInt16LE(33,14);
    central.writeUInt32LE(hash,16);
    central.writeUInt32LE(data.length,20);
    central.writeUInt32LE(data.length,24);
    central.writeUInt16LE(name.length,28);
    central.writeUInt32LE(offset,42);
    directory.push(central,name);
    offset += record.length+name.length+data.length;
  }
  const tail = Buffer.alloc(22);
  tail.writeUInt32LE(0x06054b50);
  tail.writeUInt16LE(entries.length,8);
  tail.writeUInt16LE(entries.length,10);
  tail.writeUInt32LE(directory.reduce((sum,part) => sum+part.length,0),12);
  tail.writeUInt32LE(offset,16);
  return Buffer.concat([...parts,...directory,tail]);
}

const browser = await chromium.launch({channel:'chrome',headless:true});
const context = await browser.newContext({baseURL:origin});
const headers = {Origin:origin};
let projectId;
let registered = false;
async function send(method,url,data,status=200,client=context.request) {
  const response = await client.fetch(url,{method,headers,data,timeout:45_000});
  if (response.status() !== status) {
    const message = await response.json().catch(() => ({}));
    assert.fail(method+' '+url+' returned '+response.status()+' '+(message.error || ''));
  }
  return response;
}
const read = (url,client) => send('GET',url,undefined,200,client).then(response => response.json());
const pause = delay => new Promise(resolve => setTimeout(resolve,delay));
async function waitFor(check,description,seconds=150) {
  const end = Date.now()+seconds*1000;
  while (Date.now()<end) {
    const result = await check();
    if (result) return result;
    await pause(1400);
  }
  assert.fail('Timed out waiting for '+description);
}
try {
  const recovery = await send('GET','/aeterna-recovery.html');
  const hash = createHash('sha256').update(await recovery.body()).digest('hex');
  assert.equal(hash,process.env.STAGING_RECOVERY_BASELINE_SHA || '8363ce75a7d3e84305d8f9d285037977ec24172107524a5aae61458c8ca2e4cf');
  await send('GET',base,undefined,401);
  await send('POST','/api/auth/register',{name:'Staging Archivist intake',email,password},201);
  registered = true;
  const available = await read(base);
  assert.equal(available.enabled,true);
  assert.equal(available.limits.bytes,100_000_000_000);
  const page = await context.newPage();
  page.setDefaultTimeout(24_000);
  await page.goto('/#archivist',{waitUntil:'domcontentloaded'});
  await page.getByRole('button',{name:'Bring everything together'}).click();
  await page.getByLabel('Project name').fill(title);
  assert.equal(await page.getByRole('checkbox',{name:/Suggest photo captions/}).isChecked(),false);
  await page.getByRole('checkbox',{name:/Suggest photo captions/}).check();
  const created = page.waitForResponse(response => new URL(response.url()).pathname === base && response.request().method() === 'POST');
  await page.getByRole('button',{name:'Create private import'}).click();
  const createResponse = await created;
  assert.equal(createResponse.status(),201,'Creating the project from the staging browser must succeed');
  const report = await waitFor(async () => (await read(base)).projects[0],'project creation');
  projectId = report.id;
  const project = base + '/' + projectId;
  const fileApi = project + '/files';

  const quota = {path:'staging-quota-check.zip',size:100_000_000_000,modified:1};
  const reserved = await (await send('POST',fileApi,{files:[quota]})).json();
  await send('POST',fileApi,{files:[{...quota,path:'one-byte-over.zip',size:1}]},413);
  await send('POST',fileApi+'/'+reserved.files[0].id,{action:'discard'});
  console.log('100 GB quota accepted and next byte rejected. Reservation removed without sending file bytes.');

  const image = png();
  const path = 'Takeout/Google Photos/Summer/IMG_8261.png';
  const unique = 'Takeout/Google Photos/Summer/IMG_8261.png.supplemental-metadata.json';
  const partOne = join(scratch,'takeout-part-001.zip');
  const partTwo = join(scratch,'takeout-part-002.zip');
  await writeFile(partOne,zip([[path,image],['Takeout/Google Photos/Summer/unsupported.bin',Buffer.alloc(34*1024*1024,17)]]));
  await writeFile(partTwo,zip([[unique,JSON.stringify({title:'IMG_8261.png',photoTakenTime:{timestamp:'1533081600'}})],
    ['Takeout/Google Photos/Summer/copy.png',image],['Takeout/Google Photos/abstract-sample.png',png(true)],
    ['Takeout/Mail/messages.txt','Synthetic, ignored.']]));
  const transfers = [];
  let interrupt = true;
  await page.route(/\.r2\.cloudflarestorage\.com\//,route => {
    const url = new URL(route.request().url());
    if (route.request().method() !== 'PUT') return route.continue();
    const partNumber = Number(url.searchParams.get('partNumber'));
    transfers.push(partNumber);
    if (interrupt && partNumber === 2) return route.abort('connectionfailed');
    return route.continue();
  });
  await page.getByLabel('Choose Google Takeout ZIP files').setInputFiles(partOne);
  await page.getByRole('button',{name:'Transfer selected files'}).click();
  await page.getByText('1 file needs another try.').waitFor({timeout:120_000});
  assert.equal(transfers.filter(part => part === 1).length,1,'Part one was sent exactly once before the interruption');
  assert.ok(transfers.includes(2));
  const list = await read(project+'?status=upload');
  const pending = list.items.find(item => item.path.endsWith('001.zip'));
  assert.ok(pending);
  const checkpoint = await (await send('POST',fileApi+'/'+pending.id,{action:'resume'})).json();
  assert.deepEqual(checkpoint.parts,[{number:1,size:32*1024*1024}]);
  await send('PATCH',project,{action:'sort'},409);
  await page.reload({waitUntil:'domcontentloaded'});
  await page.getByLabel('Choose Google Takeout ZIP files').setInputFiles(partOne);
  interrupt = false;
  await page.getByRole('button',{name:'Resume transfer'}).click();
  await page.getByText(/Transfer complete/).waitFor({timeout:75_000});
  assert.equal(transfers.filter(part => part === 1).length,1,'Already-uploaded part was not sent again');
  await page.getByLabel('Choose Google Takeout ZIP files').setInputFiles(partTwo);
  await page.getByRole('button',{name:'Transfer selected files'}).click();
  await page.getByText(/Transfer complete/).waitFor({timeout:75_000});
  await page.getByRole('button',{name:'Sort my files'}).click();
  await page.close();
  console.log('Browser uploaded both ZIPs and resumed the interrupted ZIP after a reload. Closed the page during sorting.');

  const sorted = await waitFor(async () => {
    const value = await read(project);
    return value.project.state === 'review' && value;
  },'background sorting');
  assert.equal(sorted.project.files,2);
  assert.equal(sorted.project.counts.duplicate,1);
  assert.ok(sorted.project.counts.excluded >= 2);
  const photo = sorted.items.find(item => item.state==='done' && item.thumbnail && item.path === path);
  assert.ok(photo,'A real thumbnail is expected for the deduplicated image');
  assert.ok(sorted.items.some(item => item.date==='2018-08-01' && item.dateSource==='takeout'),
    'A date from a sidecar in the second ZIP must apply to the photo in the first ZIP');
  assert.equal(photo.album,'Summer');
  assert.ok(sorted.items.some(item => item.aiCaption && item.caption),'Expected a real Gemini photo caption');
  const abstract = sorted.items.find(item => item.path.endsWith('/abstract-sample.png'));
  assert.ok(abstract?.thumbnail && abstract.aiCaption,'Expected the second photo to get its own preview and caption');
  console.log('An undated synthetic image was sorted into '+abstract.album+'.');
  const imageUrl = project+'/preview/'+photo.id;
  const preview = await send('GET',imageUrl);
  assert.match(preview.headers()['content-type'],/^image\//);
  assert.ok((await preview.body()).length > 50);
  await send('GET',imageUrl,undefined,401,(await browser.newContext({baseURL:origin})).request);
  const reviewPage = await context.newPage();
  await reviewPage.goto('/?intake=#archivist',{waitUntil:'domcontentloaded'});
  await reviewPage.getByRole('heading',{name:'Your first look'}).waitFor();
  await reviewPage.getByRole('img',{name:photo.title}).first().waitFor();
  assert.equal((await read('/api/arweave/archive/jobs')).jobs?.length,0);
  console.log('Background review includes a thumbnail, Takeout date and album, duplicate count and a live Gemini caption. Family Recovery viewer hash matches and the account has zero archive jobs.');
} finally {
  if (projectId) {
    await send('PATCH',base+'/'+projectId,{action:'delete'}).then(() =>
      waitFor(async () => !(await read(base)).projects.length,'temporary import cleanup',45),
    ).catch(error => { console.error('Test import cleanup:',error.message);process.exitCode=1; });
  }
  if (registered) {
    await send('POST','/api/account/delete',{password}).catch(error => {console.error('Test account cleanup:',error.message);process.exitCode=1;});
  }
  await browser.close();
  await rm(scratch,{recursive:true,force:true});
}
