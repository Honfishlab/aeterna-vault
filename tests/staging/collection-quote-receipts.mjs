import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const compiled = await build({
  absWorkingDir:root, entryPoints:['server/collectionQuoteReceipts.ts'],
  format:'esm', platform:'node', bundle:true, write:false,
});
const {classifyCollectionQuoteReceipt,indexCollectionQuoteReceipts} = await import(
  'data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].contents).toString('base64')
);
const preservedHash = 'a'.repeat(64);
const differentHash = 'b'.repeat(64);
const waitingHash = 'c'.repeat(64);
const failedHash = 'd'.repeat(64);
const badRecordHash = 'e'.repeat(64);
const receipt = (fields = {}) => ({
  mediaId: null, status:'confirmed', transactionId:'T'.repeat(43),
  originalName:'Original.PNG', encryptedBytes:'116', linkedBytes:null,
  encryptionAlgorithm:'AES-256-GCM', originalHashes:[],
  ...fields,
});
const onlyKnown = indexCollectionQuoteReceipts([
  receipt({mediaId:'old-item',linkedBytes:'100',originalHashes:[preservedHash]}),
  receipt({mediaId:'queued-item',status:'queued',transactionId:null,originalHashes:[waitingHash]}),
  receipt({mediaId:'failed-item',status:'failed',originalHashes:[failedHash]}),
  receipt({mediaId:'bad-receipt',transactionId:'missing',originalHashes:[badRecordHash]}),
  receipt({mediaId:'previous-pending',status:'submitted',originalHashes:[preservedHash]}),
]);
const check = (index, expected, fields = {}) => assert.equal(classifyCollectionQuoteReceipt(index,{
  path:'Archive/Renamed.png',size:100,...fields,
}),expected);

check(onlyKnown,'preserved',{mediaId:'old-item',sourceHash:preservedHash});
check(onlyKnown,'preserved',{mediaId:'different-row',sourceHash:preservedHash.toUpperCase()});
check(onlyKnown,null,{sourceHash:differentHash,path:'Original.PNG'});
check(onlyKnown,'inProgress',{sourceHash:waitingHash});
check(onlyKnown,'receiptReview',{sourceHash:failedHash});
check(onlyKnown,'receiptReview',{sourceHash:badRecordHash});
check(onlyKnown,'receiptReview',{mediaId:'old-item',size:23});

const unresolved = indexCollectionQuoteReceipts([
  receipt({mediaId:'plain-vault-item',linkedBytes:'200',encryptedBytes:'216',originalName:'Old scan.png'}),
  receipt({originalName:'Historical.PNG'}),
  receipt({originalName:'Different envelope.png',encryptedBytes:'55'}),
]);
check(unresolved,'preserved',{mediaId:'plain-vault-item',size:200});
check(unresolved,'receiptReview',{path:'New Album/Historical.PNG',size:1234});
check(unresolved,'receiptReview',{path:'New Album/Renamed entirely.png'});
check(unresolved,'receiptReview',{path:'New Album/Renamed Envelope.png',size:23});
check(unresolved,null,{path:'New Album/Unrelated.png',size:4000});

console.log('Exact owner receipt matches, precedence, known different content, pending receipts, and unresolved historical matches passed.');
