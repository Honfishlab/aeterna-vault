import { useEffect, useState } from 'react';

interface Receipt {
  id: string;
  status: string;
  error?: string | null;
  gatewayUrl?: string | null;
  fallbackGatewayUrl?: string | null;
}

const messages: Record<string, string> = {
  queued: 'Encrypted copy queued', uploading: 'Uploading the encrypted copy',
  submitted: 'Submitted to Arweave. Waiting for confirmation and verified gateway copies.',
  confirmed: 'Confirmed and ready to recover', failed: 'The archive needs attention', cancelled: 'Archive cancelled'
};
const terminal = new Set(['confirmed', 'failed', 'cancelled']);
const legacyError = 'LEGACY_ARCHIVE_RECONCILIATION_REQUIRED';

export function ArchiveProgress({ receiptUrl }: { receiptUrl: string }) {
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const response = await fetch(`${receiptUrl}?format=json`, { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) throw new Error();
        const next: Receipt = await response.json();
        if (controller.signal.aborted) return;
        setReceipt(next);
        setError('');
        if (terminal.has(next.status)) return;
      } catch {
        if (controller.signal.aborted) return;
        setError('Could not refresh archive status. Trying again shortly.');
      }
      timer = setTimeout(poll, 8_000);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [receiptUrl, refresh]);

  async function retry() {
    if (!receipt) return;
    setRetrying(true);
    setError('');
    try {
      const response = await fetch('/api/arweave/archive/retry', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jobId: receipt.id })
      });
      if (!response.ok) throw new Error();
      setReceipt({ id: receipt.id, status: 'queued' });
      setRefresh(value => value + 1);
    } catch { setError('Could not retry this archive. You can still download the receipt.'); }
    finally { setRetrying(false); }
  }

  return <div className="space-y-3">
    <p role="status">{messages[receipt?.status ?? 'queued'] || 'Checking archive status'}</p>
    {receipt?.status === 'failed' && <p className="text-sm text-[#D8CCE8]">{receipt.error === legacyError
      ? 'A previous submission needs review before it can be retried. Contact support with the receipt.'
      : receipt.error?.startsWith('ARWEAVE_FEE_LIMIT')
        ? 'The archive fee exceeded the limit or the service has no fee limit configured. Retry after the fee or service settings change.'
        : 'The encrypted package is still available in your local recovery kit. You can retry the permanent copy.'}</p>}
    {error && <p role="alert" className="text-sm text-rose-200">{error}</p>}
    <div className="flex flex-wrap gap-4 text-sm text-[#FFF2A8]">
      <a href={receiptUrl} target="_blank" rel="noreferrer" className="underline">Open live archive receipt</a>
      {receipt?.status === 'failed' && receipt.error !== legacyError && <button disabled={retrying} onClick={retry} className="underline disabled:opacity-50">Retry permanent copy</button>}
      {receipt?.status === 'confirmed' && receipt.gatewayUrl && <a href={receipt.gatewayUrl} target="_blank" rel="noreferrer" className="underline">Get encrypted package from Arweave</a>}
      {receipt?.status === 'confirmed' && receipt.fallbackGatewayUrl && receipt.fallbackGatewayUrl !== receipt.gatewayUrl && <a href={receipt.fallbackGatewayUrl} target="_blank" rel="noreferrer" className="underline">Get encrypted package from fallback gateway</a>}
    </div>
    {receipt?.status === 'confirmed' && <p className="text-sm text-[#D8CCE8]">Open the downloaded package in your offline viewer with the recovery key.</p>}
  </div>;
}
