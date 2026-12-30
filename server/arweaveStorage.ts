import { createHash } from "node:crypto";
import type Transaction from "arweave/node/lib/transaction";
import { assertApprovedReward } from "./approvedArchivePolicy";

const MAX_DIRECT_BYTES = 100 * 1024 * 1024;

async function client() {
  const { default: Arweave } = await import("arweave");
  return Arweave.init({
    host: process.env.ARWEAVE_HOST || "arweave.net",
    port: Number(process.env.ARWEAVE_PORT || 443),
    protocol: process.env.ARWEAVE_PROTOCOL || "https",
    timeout: 60_000,
    logging: false,
  });
}

function publishingWallet() {
  return process.env.ARWEAVE_WALLET_JWK?.trim();
}

function archiveWallet() {
  return process.env.ARWEAVE_ARCHIVE_SIGNER_JWK?.trim() || publishingWallet();
}

function readWallet(value?: string) {
  if (!value) throw new Error("ARWEAVE_WALLET_NOT_CONFIGURED");
  const decoded = value.startsWith("{") ? value : Buffer.from(value,"base64").toString("utf8");
  const parsed = JSON.parse(decoded);
  if (parsed?.kty !== "RSA" || !parsed.n || !parsed.d) throw new Error("ARWEAVE_WALLET_INVALID");
  return parsed;
}

export function arweaveConfigured() {
  return Boolean(publishingWallet());
}

export function arweaveArchiveConfigured() {
  return Boolean(archiveWallet());
}

export async function arweaveWalletInfo() {
  if (!arweaveArchiveConfigured()) return { configured:false,address:null,balanceAr:null };
  const api=await client();
  const address=await api.wallets.jwkToAddress(readWallet(archiveWallet()));
  const balance=await api.wallets.getBalance(address);
  return { configured:true,address,balanceAr:api.ar.winstonToAr(balance) };
}

export function sha256Hex(data: Uint8Array) {
  return createHash("sha256").update(data).digest("hex");
}

export async function arweavePrice(bytes: number) {
  const api = await client();
  const winston = await api.transactions.getPrice(bytes);
  return { winston: String(winston), ar: api.ar.winstonToAr(String(winston)) };
}

export type SignedArchive = Omit<ReturnType<Transaction['toJSON']>, 'data'>;

function enforceArchiveFee(reward: string) {
  const limit = process.env.ARWEAVE_MAX_FEE_WINSTON?.trim();
  if (!limit || !/^\d+$/.test(limit) || BigInt(limit) <= 0n) throw new Error('ARWEAVE_FEE_LIMIT_NOT_CONFIGURED');
  if (!/^\d+$/.test(reward) || BigInt(reward) > BigInt(limit)) throw new Error('ARWEAVE_FEE_LIMIT_EXCEEDED');
}

export async function signEncryptedArchive(input: { data: Uint8Array; jobId: string; mediaId?: string | null; payloadHash: string; contentType: string; approvedFeeWinston?: string }) {
  if (input.data.byteLength > MAX_DIRECT_BYTES) throw new Error("ARWEAVE_DIRECT_UPLOAD_LIMIT");
  if (sha256Hex(input.data) !== input.payloadHash.toLowerCase()) throw new Error("ARCHIVE_HASH_MISMATCH");
  const api = await client();
  const jwk = readWallet(archiveWallet());
  const transaction = await api.createTransaction({ data: input.data }, jwk);
  enforceArchiveFee(transaction.reward);
  if (input.approvedFeeWinston !== undefined) assertApprovedReward(input.approvedFeeWinston,transaction.reward);
  const tags: Array<[string,string]> = [
    ["App-Name","Aeterna-Vault"],
    ["App-Version","1"],
    ["Content-Type","application/octet-stream"],
    ["Archive-Job-Id",input.jobId],
    ["Encryption","AES-256-GCM"],
    ["Payload-SHA256",input.payloadHash],
    ["Original-Content-Type",input.contentType.slice(0,100)],
    ["Schema-Version","1"],
  ];
  if (input.mediaId) tags.push(["Media-Id",input.mediaId]);
  for (const [name,value] of tags) transaction.addTag(name,value);
  await api.transactions.sign(transaction,jwk);
  const { data: _payload, ...signed } = transaction.toJSON();
  return signed;
}

export async function submitSignedArchive(signed: SignedArchive, data: Uint8Array, beforeChunk?: () => void) {
  enforceArchiveFee(signed.reward);
  if (signed.target || signed.quantity !== '0' || Number(signed.data_size) !== data.byteLength) throw new Error('ARWEAVE_CHECKPOINT_INVALID');
  const api = await client();
  const transaction = api.transactions.fromRaw({ ...signed, data });
  const root = transaction.data_root;
  await transaction.prepareChunks(data);
  if (transaction.data_root !== root || !await api.transactions.verify(transaction)) throw new Error('ARWEAVE_CHECKPOINT_INVALID');
  const status = await api.transactions.getStatus(signed.id);
  const accepted = status.status === 200 || status.status === 202;
  const fresh = await api.transactions.getUploader(transaction);
  if (accepted && fresh.totalChunks <= 1) return;
  const uploader = accepted ? await api.transactions.getUploader({ ...fresh.toJSON(), txPosted: true }, data) : fresh;
  while (!uploader.isComplete) {
    beforeChunk?.();
    await uploader.uploadChunk();
    if (uploader.lastResponseError) throw new Error('ARWEAVE_CHUNK_UPLOAD_FAILED');
  }
}

export async function uploadArweaveCollectionPage(input: { html: string; collectionId: string; title: string; manifestHash: string; itemCount: number }) {
  if (process.env.ARWEAVE_WORKER_JOB_ID?.trim()) throw new Error('ARWEAVE_COLLECTION_PUBLISH_DISABLED_FOR_PINNED_WORKER');
  const data = new TextEncoder().encode(input.html);
  if (data.byteLength > MAX_DIRECT_BYTES) throw new Error("ARWEAVE_COLLECTION_PAGE_TOO_LARGE");
  const api = await client();
  const jwk = readWallet(publishingWallet());
  const transaction = await api.createTransaction({ data }, jwk);
  const tags: Array<[string,string]> = [
    ["App-Name","Aeterna-Vault"], ["App-Version","1"], ["Content-Type","text/html; charset=utf-8"],
    ["Type","Aeterna-Archive-Collection"], ["Collection-Id",input.collectionId], ["Manifest-SHA256",input.manifestHash],
    ["Item-Count",String(input.itemCount)], ["Title",input.title.slice(0,100)], ["Schema-Version","1"],
  ];
  for (const [name,value] of tags) transaction.addTag(name,value);
  await api.transactions.sign(transaction,jwk);
  const response = await api.transactions.post(transaction);
  if (![200,202].includes(response.status)) throw new Error("ARWEAVE_COLLECTION_POST_" + response.status);
  return { transactionId:transaction.id,rewardWinston:String(transaction.reward),sizeBytes:data.byteLength };
}

export async function arweaveTransactionStatus(transactionId: string) {
  const api = await client();
  const status = await api.transactions.getStatus(transactionId);
  return { status: status.status, confirmed: status.status === 200 && Boolean(status.confirmed), blockHeight: status.confirmed?.block_height || null, confirmations: status.confirmed?.number_of_confirmations || 0 };
}

export function archiveGatewayLinks(transactionId: string) {
  const id = encodeURIComponent(transactionId);
  const primary = (process.env.ARWEAVE_GATEWAY_URL || 'https://arweave.net').replace(/\/+$/, '');
  const secondary = (process.env.ARWEAVE_SECONDARY_GATEWAY_URL || 'https://ardrive.net').replace(/\/+$/, '');
  return {
    gatewayUrl: `${primary}${primary === 'https://arweave.net' ? '/raw' : ''}/${id}`,
    fallbackGatewayUrl: `${secondary}${secondary === 'https://arweave.net' ? '/raw' : ''}/${id}`,
  };
}

export async function verifyArweavePayload(transactionId: string, expectedHash: string) {
  const gateways = [...new Set(Object.values(archiveGatewayLinks(transactionId)))];
  const expected = expectedHash.toLowerCase();
  const results = await Promise.all(gateways.map(async gateway => {
    try {
      const response = await fetch(gateway, { signal: AbortSignal.timeout(20_000) });
      if (!response.ok) return { gateway, verified:false, status:response.status, hash:null, size:null };
      const data = new Uint8Array(await response.arrayBuffer());
      const hash = sha256Hex(data);
      return { gateway, verified:hash === expected, status:response.status, hash, size:data.byteLength };
    } catch (error:any) {
      return { gateway, verified:false, status:null, hash:null, size:null, error:String(error?.message || "GATEWAY_FETCH_FAILED") };
    }
  }));
  return {
    verified:results.length === 2 && results.every(result => result.verified),
    hash:results.find(result => result.hash)?.hash || null,
    size:results.find(result => result.size !== null)?.size || null,
    gateways:results,
  };
}
