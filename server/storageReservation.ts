import { type query } from './db';

export class StorageLimitError extends Error {
  constructor(readonly usedBytes: number, readonly quotaBytes: number) {
    super('STORAGE_QUOTA_EXCEEDED');
  }
}

// Use the owner row as the admission lock. File bytes are always moved after commit.
export async function reserveStorage(q: typeof query, owner: string, bytes: number, excludedMediaId?: string) {
  const [account] = await q<{quota: string}>(
    "SELECT storage_quota_bytes AS quota FROM users WHERE id=$1 AND status='active' FOR UPDATE",[owner],
  );
  if (!account) throw new Error('STORAGE_ACCOUNT_UNAVAILABLE');
  const [usage] = await q<{used: string}>(
    "SELECT coalesce(sum(size_bytes),0)::bigint AS used FROM media_objects WHERE user_id=$1 AND deleted_at IS NULL"
      + " AND ($2::text IS NULL OR id<>$2)",[owner,excludedMediaId ?? null],
  );
  const usedBytes = Number(usage.used);
  const quotaBytes = Number(account.quota);
  if (usedBytes + bytes > quotaBytes) throw new StorageLimitError(usedBytes,quotaBytes);
  return {usedBytes,quotaBytes};
}
