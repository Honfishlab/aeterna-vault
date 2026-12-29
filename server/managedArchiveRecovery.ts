import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { authenticatedUser } from './auth';
import { execute, query } from './db';
import { legacyManagedRecoveryCriteria } from './legacyArchiveCriteria';
import { isVaultOrigin, securityJson } from './vaultSecurityHttp';

const mode = 'managed-v1';
const decode = (value: unknown, size: number) => {
  if (typeof value !== 'string' || value.length !== Math.ceil(size * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === size && bytes.toString('base64url') === value ? bytes : null;
};

function recoveryKeys() {
  try {
    const configured = process.env.AETERNA_ARCHIVE_RECOVERY_KEYS;
    if (!configured) return null;
    const { active, keys } = JSON.parse(configured) as { active: string; keys: Record<string, string> };
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(active) || !keys || !Object.hasOwn(keys, active) || !decode(keys[active], 32)) return null;
    return { active, keys };
  } catch { return null; }
}

export const managedRecoveryAvailable = () => Boolean(recoveryKeys());

interface Context { userId: string; jobId: string; payloadHash: string; }
export interface ProtectedFileKey { version: string; iv: string; ciphertext: string; tag: string; }
const associatedData = (context: Context, version: string) => Buffer.from(JSON.stringify([mode, version, context.userId, context.jobId, context.payloadHash]), 'utf8');

export function protectArchiveKey(fileKey: unknown, context: Context): ProtectedFileKey | null {
  const raw = decode(fileKey, 32);
  if (!raw) return null;
  try {
    const configuration = recoveryKeys();
    if (!configuration) throw new Error('MANAGED_RECOVERY_UNAVAILABLE');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', decode(configuration.keys[configuration.active], 32)!, iv);
    cipher.setAAD(associatedData(context, configuration.active));
    const ciphertext = Buffer.concat([cipher.update(raw), cipher.final()]);
    return { version: configuration.active, iv: iv.toString('base64url'), ciphertext: ciphertext.toString('base64url'), tag: cipher.getAuthTag().toString('base64url') };
  } finally { raw.fill(0); }
}

export function openProtectedArchiveKey(envelope: ProtectedFileKey, context: Context) {
  const configuration = recoveryKeys();
  const wrappingKey = configuration && Object.hasOwn(configuration.keys, envelope.version) ? decode(configuration.keys[envelope.version], 32) : null;
  const iv = decode(envelope.iv, 12), ciphertext = decode(envelope.ciphertext, 32), tag = decode(envelope.tag, 16);
  if (!wrappingKey || !iv || !ciphertext || !tag) throw new Error('MANAGED_RECOVERY_UNAVAILABLE');
  const decipher = createDecipheriv('aes-256-gcm', wrappingKey, iv);
  decipher.setAAD(associatedData(context, envelope.version));
  decipher.setAuthTag(tag);
  const opened = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  try { return opened.toString('base64url'); }
  finally { opened.fill(0); }
}

export async function recoverManagedArchive(request: Request, jobId: unknown) {
  if (!isVaultOrigin(request)) return securityJson({ error: 'Use the Aeterna Vault website to continue.' }, 403);
  const user = await authenticatedUser(request);
  if (!user) return securityJson({ error: 'Sign in to open this archive.' }, 401);
  if (typeof jobId !== 'string' || jobId.length > 128) return securityJson({ error: 'Archive not found.' }, 404);
  const [archive] = await query<{ recovery_key: ProtectedFileKey; payload_sha256: string }>(`SELECT a.payload_sha256,
    CASE WHEN a.encryption_metadata->>'keyManagement'='managed-v1' THEN a.managed_recovery_key
      ELSE a.legacy_managed_recovery_key END AS recovery_key
    FROM arweave_storage_jobs a WHERE a.id=$1 AND a.user_id=$2 AND a.status='confirmed' AND a.transaction_id IS NOT NULL
      AND ((a.managed_recovery_key IS NOT NULL AND a.encryption_metadata->>'keyManagement'='managed-v1')
        OR ($3::boolean AND (${legacyManagedRecoveryCriteria})))`, [jobId, user.id, user.role === 'Vault Owner']);
  if (!archive) return securityJson({ error: 'Managed recovery is unavailable for this archive.' }, 404);
  try {
    const key = openProtectedArchiveKey(archive.recovery_key, { userId: user.id, jobId, payloadHash: archive.payload_sha256 });
    await execute("INSERT INTO audit_events(user_id,event_type,entity_type,entity_id) VALUES($1,'archive.recovery_opened','archive',$2)", [user.id, jobId]);
    return securityJson({ key });
  } catch { return securityJson({ error: 'Archive recovery is temporarily unavailable.' }, 503); }
}
