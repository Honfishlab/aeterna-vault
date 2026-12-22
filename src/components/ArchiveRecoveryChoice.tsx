import { useEffect, useState } from 'react';
import { managedArchiveRecoveryAvailable } from '../lib/permanentArchive';

export function useArchiveRecoveryChoice(enabled = true) {
  const [managedAvailable, setManagedAvailable] = useState(false);
  const [independent, setIndependent] = useState(false);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setIndependent(false);
    void managedArchiveRecoveryAvailable().then(available => { if (active) setManagedAvailable(available); }).catch(() => { if (active) setManagedAvailable(false); });
    return () => { active = false; };
  }, [enabled]);
  return { managedAvailable, useIndependent: independent || !managedAvailable, setIndependent };
}

export function ArchiveRecoveryChoice({ managedAvailable, useIndependent, setIndependent }: ReturnType<typeof useArchiveRecoveryChoice>) {
  if (!managedAvailable) return null;
  return <div className="space-y-2">
    <label className="flex items-start gap-2 text-sm text-[#FFF2A8]">
      <input className="mt-1" type="checkbox" checked={useIndependent} onChange={event => setIndependent(event.target.checked)} />
      Use my own archival passphrase
    </label>
    <p className="text-xs text-[#D8CCE8]">{useIndependent ? 'Keep your passphrase for independent recovery.' : 'Sign in to Aeterna to recover this archive.'}</p>
  </div>;
}
