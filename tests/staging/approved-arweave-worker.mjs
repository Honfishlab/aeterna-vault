import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const contextKey = '__aeternaApprovedArchiveWorkerTest';
const modules = {
  db: ['execute','query','withTransaction'],
  arweaveStorage: ['arweaveArchiveConfigured','arweaveTransactionStatus','sha256Hex',
    'signEncryptedArchive','submitSignedArchive','verifyArweavePayload'],
  collectionQuoteReceipts: ['classifyCollectionQuoteReceipt','loadCollectionQuoteReceiptIndex'],
  r2: ['r2Bucket','r2Modules'],
  notifications: ['deadLetter','heartbeat','notifyUser'],
};
const compiled = await build({
  absWorkingDir: fileURLToPath(new URL('../..',import.meta.url)),
  entryPoints:['server/arweaveWorker.ts'], bundle:true, platform:'node', format:'esm', write:false,
  plugins:[{
    name:'approved-archive-simulation',
    setup(builder) {
      builder.onResolve({filter:/^\.\/(?:db|arweaveStorage|collectionQuoteReceipts|r2|notifications|multipartArchiveWorker)$/},args => ({
        path:args.path.slice(2),namespace:'approval-test',
      }));
      builder.onLoad({filter:/.*/,namespace:'approval-test'},args => {
        if (args.path === 'multipartArchiveWorker') return { contents:
          'export const multipartTrialSelected=()=>false; export const pinnedMultipartParent=()=>null;'
          + ' export const processNextMultipartArchive=()=>{throw new Error("Direct-worker fixture must not run the multipart worker");};',
        };
        return { contents:modules[args.path].map(name =>
          'export const '+name+'=(...args)=>globalThis['+JSON.stringify(contextKey)+'].'
            +name+'(...args);',
        ).join('\n') };
      });
    },
  }],
});
const { processNextArweaveJob } = await import(
  'data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].contents).toString('base64')
);
const encrypted = Buffer.alloc(32,17);
const digest = data => createHash('sha256').update(data).digest('hex');
const signedId = 'S'.repeat(43);
const collectionJob = {
  id:'approved-job', user_id:'owner', media_object_id:'private-item', original_name:'test-photo.png',
  original_content_type:'image/png', r2_object_key:'fake/fixture.bin', payload_sha256:digest(encrypted),
  signed_transaction:null, transaction_id:null, attempts:1, status:'uploading', encrypted_size_bytes:'32',
  collection_batch_id:'74f71da1-d4c6-4409-8851-b446d469799b',
  approved_fee_winston:'100', source_sha256:'a'.repeat(64),
};

function simulation(options = {}) {
  const calls = [];
  const job = {...collectionJob,...options.job};
  let rounds = 0;
  let receiptChecks = 0;
  let submits = 0;
  const api = {
    arweaveArchiveConfigured: () => true,
    sha256Hex:digest,
    heartbeat:async () => {},
    notifyUser:async () => {},
    deadLetter:async () => {},
    r2Bucket:() => assert.fail('Test must not read R2'),
    r2Modules:async () => assert.fail('Test must not read R2'),
    arweaveTransactionStatus:async () => assert.fail('Test must not contact Arweave'),
    verifyArweavePayload:async () => assert.fail('Test must not contact Arweave'),
    loadCollectionQuoteReceiptIndex:async (owner,{excludeJobId,query}) => {
      assert.equal(owner,job.user_id);
      assert.equal(excludeJobId,job.id);
      assert.equal(query,api.query);
      receiptChecks++;
      calls.push('receipt check');
      return {};
    },
    classifyCollectionQuoteReceipt:(_index,candidate) => {
      assert.equal(candidate.size,16);
      assert.equal(candidate.sourceHash,job.source_sha256);
      return options.priorAfter && receiptChecks >= options.priorAfter ? 'preserved' : null;
    },
    withTransaction:async run => run(api.query),
    signEncryptedArchive:async input => {
      assert.equal(input.payloadHash,job.payload_sha256);
      assert.equal(input.approvedFeeWinston,job.approved_fee_winston ?? undefined);
      calls.push('sign');
      return {id:signedId,reward:options.reward ?? '80'};
    },
    submitSignedArchive:async transaction => {
      assert.equal(job.signed_transaction?.id,transaction.id);
      assert.equal(job.signed_transaction?.reward,transaction.reward);
      calls.push('submit '+transaction.id);
      if (++submits === 1 && options.loseFirstResponse) throw new Error('uncertain simulated response');
    },
    execute:async sql => assert.fail('Unexpected worker execute: '+sql),
    query:async (sql,args) => {
      if (sql.includes('SET worker_lease_id=$1')) {
        rounds++;
        return [{...job,attempts:rounds}];
      }
      if (sql.includes('FROM users')) return [{id:job.user_id}];
      if (sql.includes('SELECT id FROM arweave_storage_jobs')) return [{id:job.id}];
      if (sql.includes('SELECT b.total_winston')) {
        assert.equal(args[0],job.collection_batch_id);
        assert.equal(args[1],job.user_id);
        assert.equal(args[2],job.id);
        assert.equal(args[3],job.source_sha256);
        assert.equal(args[4],job.approved_fee_winston);
        assert.equal(args[5],job.media_object_id);
        assert.equal(args[6],32);
        assert.equal(args[7],16);
        return options.noApprovedBatch ? [] : [{total:'100',reserved:options.reserved ?? '100',invalid:false}];
      }
      if (sql.includes('SET signed_transaction=$1')) {
        calls.push('checkpoint');
        job.signed_transaction = JSON.parse(args[0]);
        return [{id:job.id}];
      }
      if (sql.includes("SET status='submitted'")) {
        assert.equal(args[0],signedId);
        calls.push('submitted');
        return [{id:job.id}];
      }
      if (sql.includes('SET status=$1,error_message=$2')) {
        calls.push(args[5] && job.signed_transaction === null && job.transaction_id === null
          ? 'release unused collection claim' : 'keep claim state');
        calls.push('database status '+args[0]+' '+args[1]);
        return [{id:job.id}];
      }
      assert.fail('Unexpected worker query: '+sql);
    },
  };
  return {
    calls,
    async run() {
      globalThis[contextKey]=api;
      try { return await processNextArweaveJob(async () => {
        calls.push('read staged ciphertext');
        return encrypted;
      }); }
      finally { delete globalThis[contextKey]; }
    },
  };
}

{
  const test = simulation();
  const result = await test.run();
  assert.equal(result.transactionId,signedId);
  assert.deepEqual(test.calls,[
    'receipt check','read staged ciphertext','sign','receipt check','checkpoint','submit '+signedId,'submitted',
  ]);
}
{
  const test = simulation({reward:'101'});
  assert.equal((await test.run()).status,'failed');
  assert.ok(test.calls.includes('database status failed ARWEAVE_APPROVED_FEE_EXCEEDED'));
  assert.ok(test.calls.includes('release unused collection claim'));
  assert.ok(!test.calls.some(call => call.startsWith('submit') || call === 'checkpoint'));
}
{
  const test = simulation({job:{signed_transaction:{id:signedId,reward:'101'}}});
  assert.equal((await test.run()).status,'failed');
  assert.deepEqual(test.calls,['keep claim state','database status failed ARWEAVE_APPROVED_FEE_EXCEEDED']);
}
{
  const test = simulation({priorAfter:1});
  assert.equal((await test.run()).status,'failed');
  assert.deepEqual(test.calls,['receipt check','keep claim state','database status failed ARWEAVE_ORIGINAL_NEEDS_RECEIPT_REVIEW']);
}
{
  const test = simulation({priorAfter:2});
  assert.equal((await test.run()).status,'failed');
  assert.deepEqual(test.calls,[
    'receipt check','read staged ciphertext','sign','receipt check','keep claim state','database status failed ARWEAVE_ORIGINAL_NEEDS_RECEIPT_REVIEW',
  ]);
}
{
  for (const options of [{noApprovedBatch:true},{reserved:'101'}]) {
    const test = simulation(options);
    assert.equal((await test.run()).status,'failed');
    assert.deepEqual(test.calls,['keep claim state','database status failed ARWEAVE_COLLECTION_APPROVAL_INVALID']);
  }
}
{
  const test = simulation({loseFirstResponse:true});
  assert.equal((await test.run()).status,'queued');
  assert.equal((await test.run()).transactionId,signedId);
  assert.equal(test.calls.filter(call => call === 'sign').length,1);
  assert.equal(test.calls.filter(call => call === 'checkpoint').length,1);
  assert.deepEqual(test.calls.filter(call => call.startsWith('submit ')),['submit '+signedId,'submit '+signedId]);
}
{
  const test = simulation({job:{collection_batch_id:null,approved_fee_winston:null,source_sha256:null},priorAfter:1});
  assert.equal((await test.run()).status,'submitted');
  assert.ok(!test.calls.includes('receipt check'));
}

{
  const signer = await build({
    absWorkingDir:fileURLToPath(new URL('../..',import.meta.url)),
    entryPoints:['server/arweaveStorage.ts'],bundle:true,platform:'node',format:'esm',write:false,
    plugins:[{
      name:'simulate-current-price-before-signing',
      setup(builder) {
        builder.onResolve({filter:/^arweave$/},() => ({path:'simulated',namespace:'approval-signer-test'}));
        builder.onLoad({filter:/.*/,namespace:'approval-signer-test'},() => ({
          contents:'export default { init:()=>globalThis['+JSON.stringify(contextKey)+'] };',
        }));
      },
    }],
  });
  const {signEncryptedArchive} = await import(
    'data:text/javascript;base64,' + Buffer.from(signer.outputFiles[0].contents).toString('base64')
  );
  const oldWallet = process.env.ARWEAVE_ARCHIVE_SIGNER_JWK;
  const oldFee = process.env.ARWEAVE_MAX_FEE_WINSTON;
  let signatureCalls = 0;
  globalThis[contextKey] = {
    createTransaction:async () => ({
      reward:'101',addTag:() => {},toJSON:() => ({id:signedId,reward:'101'}),
    }),
    transactions:{sign:async () => { signatureCalls++; }},
  };
  try {
    process.env.ARWEAVE_ARCHIVE_SIGNER_JWK = JSON.stringify({kty:'RSA',n:'placeholder',d:'placeholder'});
    process.env.ARWEAVE_MAX_FEE_WINSTON = '1000';
    const input = {data:encrypted,jobId:'synthetic',payloadHash:digest(encrypted),contentType:'image/png'};
    await assert.rejects(signEncryptedArchive({...input,approvedFeeWinston:'100'}),/ARWEAVE_APPROVED_FEE_EXCEEDED/);
    assert.equal(signatureCalls,0,'An over-approval price must be rejected before RSA signing');
    await signEncryptedArchive(input);
    assert.equal(signatureCalls,1,'The legacy signer still uses its configured fee ceiling');
  } finally {
    delete globalThis[contextKey];
    if (oldWallet === undefined) delete process.env.ARWEAVE_ARCHIVE_SIGNER_JWK;
    else process.env.ARWEAVE_ARCHIVE_SIGNER_JWK = oldWallet;
    if (oldFee === undefined) delete process.env.ARWEAVE_MAX_FEE_WINSTON;
    else process.env.ARWEAVE_MAX_FEE_WINSTON = oldFee;
  }
}
console.log('Approved archive worker verified: fee and duplicate rejection before broadcast, durable same-ID retry, and unchanged legacy signing path.');
