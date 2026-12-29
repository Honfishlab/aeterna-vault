type ArchiveAlias = 'a' | 'seed';

export function legacyCiphertextCriteria(alias: ArchiveAlias) {
  return `${alias}.status='confirmed'
  AND ${alias}.transaction_id ~ '^[A-Za-z0-9_-]{43}$' AND ${alias}.payload_sha256 ~ '^[a-f0-9]{64}$'
  AND ${alias}.encryption_algorithm='AES-256-GCM' AND ${alias}.encryption_metadata->>'iv' ~ '^[A-Za-z0-9+/]{16}$'
  AND ${alias}.encrypted_size_bytes BETWEEN 17 AND 104857600
  AND ${alias}.r2_object_key='archives/' || ${alias}.user_id || '/' || ${alias}.id || '.bin'`;
}

export function legacyEnvelopeCriteria(alias: ArchiveAlias) {
  return `${alias}.encryption_metadata->>'keyManagement'='envelope-v1' AND ${alias}.encryption_metadata->>'schema'='2'`;
}

export function legacyDirectCriteria(alias: ArchiveAlias) {
  return `${alias}.encryption_metadata->>'algorithm'='AES-256-GCM'
  AND ${alias}.encryption_metadata->>'kdf'='PBKDF2-SHA256' AND ${alias}.encryption_metadata->'iterations'='310000'::jsonb
  AND ${alias}.encryption_metadata->>'salt' ~ '^[A-Za-z0-9+/]{22}==$'
  AND NOT (${alias}.encryption_metadata ?| ARRAY['schema','keyManagement','keyWrap'])`;
}

export const supportedLegacyMediaCriteria = `a.original_content_type ~* '^(video/(mp4|webm|ogg|quicktime)|image/(jpeg|png|webp|gif|avif|bmp))$'`;

const candidateEnvelopeCriteria = `${legacyEnvelopeCriteria('a')}
  AND a.encryption_metadata->'schema'='2'::jsonb
  AND a.encryption_metadata->>'algorithm'='AES-256-GCM' AND a.encryption_metadata->>'kdf'='PBKDF2-SHA256'
  AND a.encryption_metadata->'iterations'='310000'::jsonb
  AND a.encryption_metadata->>'salt' ~ '^[A-Za-z0-9+/]{22}==$'
  AND a.encryption_metadata#>>'{keyWrap,algorithm}'='AES-256-GCM'
  AND a.encryption_metadata#>>'{keyWrap,iv}' ~ '^[A-Za-z0-9+/]{16}$'
  AND a.encryption_metadata#>>'{keyWrap,ciphertext}' ~ '^[A-Za-z0-9+/]{64}$'`;

export const bulkLegacyCandidateCriteria = `${supportedLegacyMediaCriteria}
  AND ((${candidateEnvelopeCriteria}) OR (${legacyDirectCriteria('a')}))`;

export const legacyManagedRecoveryCriteria = `a.legacy_managed_recovery_key IS NOT NULL
  AND a.status='confirmed' AND a.transaction_id IS NOT NULL
  AND ((${legacyEnvelopeCriteria('a')}) OR (${legacyDirectCriteria('a')}))`;
