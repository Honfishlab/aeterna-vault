const toBase64=(bytes:Uint8Array)=>{let value="";bytes.forEach(byte=>{value+=String.fromCharCode(byte)});return btoa(value)};
const toBase64Url=(bytes:Uint8Array)=>toBase64(bytes).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const decode=(value:string)=>Uint8Array.from(atob(value),character=>character.charCodeAt(0));
const hex=(buffer:ArrayBuffer)=>Array.from(new Uint8Array(buffer)).map(byte=>byte.toString(16).padStart(2,"0")).join("");
export const MAX_PERMANENT_ARCHIVE_BYTES=100*1024*1024-32;
export interface PermanentArchiveReceipt { jobId:string; payloadHash:string; encryptedBytes:number; status:"queued"; createdAt:string; receiptUrl:string; }
export interface ArchiveEncryptionMetadata {
  schema?: number;
  algorithm?: string;
  salt?: string;
  iv: string;
  iterations?: number;
  keyManagement?: string;
  kdf?: string;
  keyWrap?: { iv: string; ciphertext: string };
}
const HANDOFF_KEY="aeterna.pendingArchiveHandoffs";
function rememberHandoff(receipt:PermanentArchiveReceipt,name:string,albumName?:string){try{const current=JSON.parse(localStorage.getItem(HANDOFF_KEY)||"[]");localStorage.setItem(HANDOFF_KEY,JSON.stringify([{...receipt,name,albumName:albumName||null},...current.filter((item:any)=>item?.jobId!==receipt.jobId)].slice(0,100)))}catch{} }
function forgetHandoff(jobId:string){try{const current=JSON.parse(localStorage.getItem(HANDOFF_KEY)||"[]");localStorage.setItem(HANDOFF_KEY,JSON.stringify(current.filter((item:any)=>item?.jobId!==jobId)))}catch{} }
export function pendingPermanentArchiveHandoffs():Array<PermanentArchiveReceipt&{name:string;albumName?:string|null}>{try{const value=JSON.parse(localStorage.getItem(HANDOFF_KEY)||"[]");return Array.isArray(value)?value:[]}catch{return []}}
async function responseBody(response:Response,fallback:string){const text=await response.text();if(!text)return {error:fallback};try{return JSON.parse(text)}catch{return {error:text.slice(0,300)||fallback}}}
async function archivePassphraseMaterial(passphrase: string, usage: 'deriveKey' | 'deriveBits') {
  const encoded = new TextEncoder().encode(passphrase);
  try { return await crypto.subtle.importKey('raw', encoded, 'PBKDF2', false, [usage]); }
  finally { encoded.fill(0); }
}

async function masterKey(passphrase: string, salt: Uint8Array, iterations = 310000) {
  const material = await archivePassphraseMaterial(passphrase, 'deriveKey');
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, material,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function decryptKeyWrap(wrapped: { iv: Uint8Array<ArrayBuffer>; ciphertext: Uint8Array<ArrayBuffer> }, key: CryptoKey) {
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: wrapped.iv }, key, wrapped.ciphertext));
}
export async function managedArchiveRecoveryAvailable() {
 const response=await fetch('/api/arweave/archive/recovery-options',{cache:'no-store'});
 return response.ok && (await response.json()).managed === true;
}
export async function queuePermanentArchive(file:File,passphrase:string | null,onProgress?:(value:number)=>void,mediaId?:string,albumName?:string){
 if(passphrase!==null && passphrase.length<12)throw new Error("Enter at least 12 characters for an independent passphrase.");
 if(file.size>MAX_PERMANENT_ARCHIVE_BYTES)throw new Error("Files must be smaller than 100 MB to complete permanent storage.");onProgress?.(5);
 const iv=crypto.getRandomValues(new Uint8Array(12));
 const fileKey=await crypto.subtle.generateKey({name:"AES-GCM",length:256},true,["encrypt"]);
 const cipher=await crypto.subtle.encrypt({name:"AES-GCM",iv},fileKey,await file.arrayBuffer());
 const payloadHash=hex(await crypto.subtle.digest("SHA-256",cipher));
 const rawFileKey=new Uint8Array(await crypto.subtle.exportKey("raw",fileKey));
 let protection: { encryptionMetadata: object; managedFileKey?: string };
 try {
   if(passphrase===null){
     protection={encryptionMetadata:{schema:3,algorithm:'AES-256-GCM',keyManagement:'managed-v1',iv:toBase64(iv)},
       managedFileKey:toBase64Url(rawFileKey)};
   }else{
     const salt=crypto.getRandomValues(new Uint8Array(16)),wrapIv=crypto.getRandomValues(new Uint8Array(12));
     const wrappedKey=await crypto.subtle.encrypt({name:'AES-GCM',iv:wrapIv},await masterKey(passphrase,salt),rawFileKey);
     protection={encryptionMetadata:{schema:2,algorithm:'AES-256-GCM',keyManagement:'envelope-v1',kdf:'PBKDF2-SHA256',iterations:310000,
       iv:toBase64(iv),salt:toBase64(salt),keyWrap:{algorithm:'AES-256-GCM',iv:toBase64(wrapIv),ciphertext:toBase64(new Uint8Array(wrappedKey))}}};
   }
 } finally { rawFileKey.fill(0); }
 onProgress?.(30);
 const authorization=await fetch("/api/arweave/archive/presign",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({name:file.name,contentType:file.type||"application/octet-stream",size:cipher.byteLength,payloadHash,mediaId,albumName,...protection})}),authorized=await responseBody(authorization,"Archive staging failed on the server.");
 const {encryptionMetadata}=protection;
 delete protection.managedFileKey;
 if(!authorization.ok)throw new Error(authorized.error||"Archive staging failed.");onProgress?.(40);
 await new Promise<void>((resolve,reject)=>{const request=new XMLHttpRequest();request.open("PUT",authorized.uploadUrl);request.setRequestHeader("Content-Type","application/octet-stream");request.upload.onprogress=event=>{if(event.lengthComputable)onProgress?.(40+Math.round(event.loaded/event.total*45))};request.onload=()=>request.status>=200&&request.status<300?resolve():reject(new Error("Encrypted staging upload failed."));request.onerror=()=>reject(new Error("Encrypted staging upload was interrupted."));request.send(cipher)});
 const completion=await fetch("/api/arweave/archive/complete",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({jobId:authorized.jobId})}),completed=await responseBody(completion,"Archive queueing failed on the server.");if(!completion.ok)throw new Error(completed.error||"Archive queueing failed.");const receipt=(completed.receipt||{jobId:authorized.jobId,payloadHash,encryptedBytes:cipher.byteLength,status:"queued",createdAt:new Date().toISOString(),receiptUrl:"/api/arweave/archive/receipt/"+authorized.jobId}) as PermanentArchiveReceipt;if(!mediaId)rememberHandoff(receipt,file.name,albumName);onProgress?.(100);return {jobId:authorized.jobId,payloadHash,encryptionMetadata,receipt};
}
export async function linkPermanentArchive(jobId:string,mediaId:string,albumName?:string){const response=await fetch("/api/arweave/archive/link",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({jobId,mediaId,albumName})}),body=await responseBody(response,"Permanent archive could not be linked to the operational copy.");if(!response.ok)throw new Error(body.error||"Permanent archive could not be linked.");forgetHandoff(jobId);return body;}
export function downloadPermanentArchiveReceipt(jobId:string){window.open("/api/arweave/archive/receipt/"+encodeURIComponent(jobId),"_blank","noopener,noreferrer");}
export async function decryptArchiveCipher(
  cipher: ArrayBuffer, metadata: ArchiveEncryptionMetadata, passphrase: string, onAuthenticatedFileKey?: (fileKey: Uint8Array) => void,
) {
  if (typeof metadata.salt !== 'string') throw new Error('The archive encryption record is incomplete.');
  const iv = decode(metadata.iv);
  const key = await masterKey(passphrase, decode(metadata.salt), Number(metadata.iterations || 310000));
  if (metadata.keyManagement !== 'envelope-v1' || !metadata.keyWrap?.ciphertext) {
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
  }
  const wrapped = metadata.keyWrap;
  const raw = await decryptKeyWrap({ iv: decode(wrapped.iv), ciphertext: decode(wrapped.ciphertext) }, key);
  try {
    const fileKey = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['decrypt']);
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, fileKey, cipher);
    // The callback can copy this view while it is valid. The original is cleared on return.
    if (metadata.schema === 2 && raw.length === 32) onAuthenticatedFileKey?.(raw);
    return plaintext;
  } finally {
    raw.fill(0);
  }
}

export class LegacyArchivePassphraseMismatch extends Error {
  constructor() { super('The passphrase did not match this archive.'); }
}

async function checkArchiveCredential<T>(verification: Promise<T>, signal: AbortSignal) {
  try { return await verification; }
  catch (error) {
    signal.throwIfAborted();
    if (error instanceof DOMException && error.name === 'OperationError') throw new LegacyArchivePassphraseMismatch();
    throw error;
  }
}

export async function enableLegacyArchiveWithPassphrase(
  archive: { id: string; payloadHash: string; encryptionMetadata: ArchiveEncryptionMetadata }, passphrase: string, signal: AbortSignal,
  readCiphertext: () => Promise<ArrayBuffer>,
) {
  signal.throwIfAborted();
  const { id, payloadHash, encryptionMetadata: metadata } = archive;
  const iterations = metadata.iterations ?? 310000;
  if (typeof metadata.salt !== 'string' || !Number.isSafeInteger(iterations) || iterations < 1 || iterations > 1_000_000) {
    throw new Error('The archive encryption record could not be verified.');
  }
  const salt = decode(metadata.salt);
  if (salt.length !== 16 || toBase64(salt) !== metadata.salt) {
    throw new Error('The archive encryption record could not be verified.');
  }
  const envelope = metadata.schema === 2 && metadata.keyManagement === 'envelope-v1'
    && typeof metadata.keyWrap?.iv === 'string' && typeof metadata.keyWrap.ciphertext === 'string';
  const direct = metadata.schema === undefined && metadata.keyManagement === undefined && !metadata.keyWrap
    && metadata.algorithm === 'AES-256-GCM' && metadata.iterations === 310000 && typeof metadata.iv === 'string';
  if (!envelope && !direct) {
    throw new Error('The archive encryption record could not be verified.');
  }
  let fileKey: Uint8Array | undefined;
  try {
    if (envelope) {
      const wrapped = { iv: decode(metadata.keyWrap!.iv), ciphertext: decode(metadata.keyWrap!.ciphertext) };
      if (wrapped.iv.length !== 12 || wrapped.ciphertext.length !== 48) {
        throw new Error('The archive encryption record could not be verified.');
      }
      const key = await masterKey(passphrase, salt, iterations);
      signal.throwIfAborted();
      fileKey = await checkArchiveCredential(decryptKeyWrap(wrapped, key), signal);
    } else {
      const iv = decode(metadata.iv);
      if (iv.length !== 12 || toBase64(iv) !== metadata.iv) throw new Error('The archive encryption record could not be verified.');
      const ciphertext = await readCiphertext();
      signal.throwIfAborted();
      const material = await archivePassphraseMaterial(passphrase, 'deriveBits');
      fileKey = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, material, 256));
      signal.throwIfAborted();
      const key = await crypto.subtle.importKey('raw', fileKey, { name: 'AES-GCM' }, false, ['decrypt']);
      signal.throwIfAborted();
      const plaintext = await checkArchiveCredential(crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext), signal);
      new Uint8Array(plaintext).fill(0);
    }
    // The server independently authenticates the original ciphertext before it saves this file key.
    await enableArchiveSignInRecovery(id, payloadHash, fileKey, signal);
  } finally {
    fileKey?.fill(0);
  }
}

export async function enableArchiveSignInRecovery(jobId: string, payloadHash: string, fileKey: Uint8Array, signal: AbortSignal) {
  let encoded: string;
  try {
    signal.throwIfAborted();
    if (fileKey.byteLength !== 32) throw new Error('Reopen this video before enabling sign-in recovery.');
    encoded = toBase64Url(fileKey);
  } finally {
    fileKey.fill(0);
  }
  const response = await fetch('/api/arweave/archive/enable-sign-in-recovery', {
    method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jobId, fileKey: encoded, payloadHash }), signal,
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw new Error(typeof result?.error === 'string' ? result.error : 'Sign-in recovery could not be enabled.');
  }
}
export async function decryptManagedArchiveCipher(cipher:ArrayBuffer,jobId:string,iv:string,signal?:AbortSignal){
 const response=await fetch('/api/arweave/archive/recovery-key',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jobId}),signal});
 const body=await responseBody(response,'Managed recovery is unavailable.');
 if(!response.ok || typeof body.key!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(body.key))throw new Error(body.error||'Managed recovery is unavailable.');
 const bytes=decode(body.key.replace(/-/g,'+').replace(/_/g,'/')+'=');
 try {
   const key=await crypto.subtle.importKey('raw',bytes,{name:'AES-GCM'},false,['decrypt']);
   return await crypto.subtle.decrypt({name:'AES-GCM',iv:decode(iv)},key,cipher);
 } finally { bytes.fill(0); }
}
export async function verifyAndDecryptArchive(job:any,passphrase:string){const verification=await fetch("/api/arweave/archive/verify/"+encodeURIComponent(job.id)),verified=await verification.json();if(!verification.ok||!verified.verified)throw new Error(verified.error||"Gateway payload hash verification failed.");const response=await fetch("https://arweave.net/raw/"+encodeURIComponent(job.transactionId),{credentials:'omit',referrerPolicy:'no-referrer'});if(!response.ok)throw new Error("Confirmed archive could not be downloaded.");const cipher=await response.arrayBuffer();if(hex(await crypto.subtle.digest("SHA-256",cipher))!==job.payloadHash)throw new Error("Downloaded archive hash mismatch.");const plain=job.encryptionMetadata?.keyManagement==='managed-v1'?await decryptManagedArchiveCipher(cipher,job.id,job.encryptionMetadata.iv):await decryptArchiveCipher(cipher,job.encryptionMetadata||{},passphrase);return new Blob([plain],{type:job.contentType||"application/octet-stream"})}
