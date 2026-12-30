const MIB = 1024 * 1024;
const STAGING_ORIGIN = 'https://aeterna-archivist-staging.onrender.com';
const PRODUCTION_ORIGIN = 'https://aeterna-vault-zawj.onrender.com';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const ARCHIVE_AUTH_TAG_BYTES = 16;
export const MAX_DIRECT_ARCHIVE_ORIGINAL_BYTES = 100 * MIB - 32;
export const MULTIPART_MAX_ORIGINAL_BYTES = 512 * MIB;
export const MULTIPART_MAX_ENCRYPTED_PART_BYTES = 32 * MIB;
export const MULTIPART_MAX_PLAIN_PART_BYTES = MULTIPART_MAX_ENCRYPTED_PART_BYTES - ARCHIVE_AUTH_TAG_BYTES;
export const MULTIPART_MANIFEST_PLAIN_BYTES = 32_768;
export const MULTIPART_MANIFEST_ENCRYPTED_BYTES = MULTIPART_MANIFEST_PLAIN_BYTES + ARCHIVE_AUTH_TAG_BYTES;

export type MultipartComponent = {
  partIndex: number;
  kind: 'part' | 'manifest';
  byteOffset: number;
  plainBytes: number;
  encryptedBytes: number;
};

export function multipartEnabled() {
  return process.env.ARWEAVE_MULTIPART_ENABLED === 'true';
}

function multipartOrigin() {
  return process.env.APP_BASE_URL?.trim().replace(/\/$/, '');
}

export function isMultipartStaging() {
  return multipartOrigin() === STAGING_ORIGIN;
}

export type MultipartWorkerScope = { kind: 'staging'; parentId: string } | { kind: 'production'; ownerId: string };

export function multipartWorkerScope(): MultipartWorkerScope | null {
  if (!multipartEnabled() || process.env.ARWEAVE_MULTIPART_SUBMIT_ENABLED !== 'true') return null;
  const parentId = process.env.ARWEAVE_MULTIPART_WORKER_PARENT_ID?.trim().toLowerCase();
  if (isMultipartStaging()) return parentId && UUID.test(parentId) ? { kind: 'staging', parentId } : null;

  const fault = process.env.ARWEAVE_MULTIPART_TEST_LOST_ACK?.trim();
  const ownerId = process.env.ARWEAVE_MULTIPART_APPROVER_USER_ID?.trim().toLowerCase();
  if (multipartOrigin() !== PRODUCTION_ORIGIN || parentId || process.env.ARWEAVE_WORKER_JOB_ID?.trim()
    || process.env.ARWEAVE_COLLECTION_APPROVAL_TEST_EMAIL?.trim() || (fault && fault !== 'false')) {
    return null;
  }
  return ownerId && UUID.test(ownerId) ? { kind: 'production', ownerId } : null;
}

export function isMultipartProductionApprover(ownerId: string) {
  const scope = multipartWorkerScope();
  return scope?.kind === 'production' && scope.ownerId === ownerId;
}

export function configuredMultipartFeeCap() {
  const value = process.env.ARWEAVE_MULTIPART_MAX_FEE_WINSTON?.trim();
  return value && /^[1-9][0-9]{0,29}$/.test(value) ? BigInt(value) : undefined;
}

export function multipartVideo(contentType: string | null | undefined) {
  return typeof contentType === 'string' && /^video\/[a-z0-9.+-]+$/i.test(contentType);
}

export function multipartLayout(originalBytes: number): MultipartComponent[] | null {
  if (!Number.isSafeInteger(originalBytes) || originalBytes <= MAX_DIRECT_ARCHIVE_ORIGINAL_BYTES || originalBytes > MULTIPART_MAX_ORIGINAL_BYTES) {
    return null;
  }
  const entries: MultipartComponent[] = [];
  for (let byteOffset = 0; byteOffset < originalBytes; byteOffset += MULTIPART_MAX_PLAIN_PART_BYTES) {
    const plainBytes = Math.min(MULTIPART_MAX_PLAIN_PART_BYTES, originalBytes - byteOffset);
    entries.push({ partIndex: entries.length, kind: 'part', byteOffset, plainBytes, encryptedBytes: plainBytes + ARCHIVE_AUTH_TAG_BYTES });
  }
  entries.push({
    partIndex: entries.length, kind: 'manifest', byteOffset: originalBytes,
    plainBytes: MULTIPART_MANIFEST_PLAIN_BYTES, encryptedBytes: MULTIPART_MANIFEST_ENCRYPTED_BYTES,
  });
  return entries;
}
