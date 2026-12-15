// The standalone viewer opens the same database when served by Aeterna.
const databaseName = 'AeternaRecovery';
const storeName = 'archives';
const maxRecentArchives = 10;
const maxRecentBytes = 1024 * 1024 * 1024;

interface RecentArchive {
  id: string;
  name: string;
  createdAt: number;
  blob: Blob;
}

export async function rememberRecoveryArchive(name: string, blob: Blob) {
  // The random encrypted-index nonce identifies repeat downloads of the same
  // package without reading the whole archive or storing its recovery key.
  const nonce = new Uint8Array(await blob.slice(8, 20).arrayBuffer());
  const id = Array.from(nonce, byte => byte.toString(16).padStart(2, '0')).join('');
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(storeName, 'readwrite');
      const store = transaction.objectStore(storeName);
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      const request = store.getAll();
      request.onsuccess = () => {
        const archives = request.result as RecentArchive[];
        if (archives.some(archive => archive.id === id)) return;
        archives.sort((a, b) => b.createdAt - a.createdAt);
        let bytes = blob.size;
        for (const [index, archive] of archives.entries()) {
          if (index >= maxRecentArchives - 1 || bytes + archive.blob.size > maxRecentBytes) {
            store.delete(archive.id);
          } else {
            bytes += archive.blob.size;
          }
        }
        store.put({ id, name, createdAt: Date.now(), blob } satisfies RecentArchive);
      };
    });
  } finally {
    database.close();
  }
  return id;
}
