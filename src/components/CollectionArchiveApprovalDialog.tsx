import { useEffect, useRef } from 'react';
import { formatIntakeBytes } from '../lib/intakeDeviceFiles';

const button = 'inline-flex min-h-11 items-center justify-center px-4 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#F5D77F] disabled:opacity-50';

export function CollectionArchiveApprovalDialog({
  amount,files,bytes,multipart,expiresAtLabel,expired,blocked,submitting,error,onClose,onApprove,
}: {
  amount: string;
  files: number;
  bytes: number;
  multipart?: { originals: number; parts: number; manifests: number };
  expiresAtLabel: string;
  expired: boolean;
  blocked: boolean;
  submitting: boolean;
  error: string;
  onClose: () => void;
  onApprove: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
  },[]);

  return (
    <dialog
      ref={dialog}
      onCancel={event => {
        event.preventDefault();
        if (!submitting) onClose();
      }}
      aria-labelledby="collection-archive-approval-title"
      aria-describedby="collection-archive-approval-description"
      className="m-auto max-h-[calc(100dvh-24px)] w-[calc(100%-24px)] max-w-lg overflow-auto rounded-2xl border border-[#DFB260]/40 bg-[#1B122B] p-5 text-[#FFF1DA] backdrop:bg-[#0B0714]/85 sm:p-7"
    >
      <h3 id="collection-archive-approval-title" className="text-xl font-semibold">Approve permanent storage</h3>
      <p id="collection-archive-approval-description" className="mt-2 text-sm leading-6 text-[#D8CCE8]">
        This approves sending encrypted copies of {files.toLocaleString()} eligible new {files === 1 ? 'file' : 'files'} to Arweave. Once submitted, the archive cannot be removed from Arweave.
      </p>
      <dl className="mt-4 space-y-3 rounded-xl border border-[#DFB260]/20 bg-[#160C28] p-4">
        <div>
          <dt className="text-sm text-[#D8CCE8]">Maximum network fee</dt>
          <dd className="mt-1 break-words text-2xl font-semibold text-[#FFF2A8]">{amount}</dd>
        </div>
        <div className="flex flex-wrap gap-x-3 text-sm">
          <dt className="text-[#D8CCE8]">Original file size</dt>
          <dd className="font-medium">{formatIntakeBytes(bytes)}</dd>
        </div>
        {multipart && multipart.originals > 0 && <div className="flex flex-wrap gap-x-3 text-sm">
          <dt className="text-[#D8CCE8]">Included multipart transactions</dt>
          <dd className="font-medium">{multipart.parts.toLocaleString()} video parts · {multipart.manifests.toLocaleString()} recovery manifests</dd>
        </div>}
        <div className="flex flex-wrap gap-x-3 text-sm">
          <dt className="text-[#D8CCE8]">Quote expires</dt>
          <dd className="font-medium">{expiresAtLabel}</dd>
        </div>
      </dl>
      {expired && <p role="alert" className="mt-3 text-sm text-rose-200">This quote is no longer current. Close this window and get a fresh quote.</p>}
      {error && <p role="alert" className="mt-3 text-sm text-rose-200">{error}</p>}
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <button type="button" autoFocus className={'gold-beveled-btn ' + button} disabled={submitting} onClick={onClose}>Cancel</button>
        <button
          type="button"
          className={'gold-filled-btn ' + button}
          disabled={expired || blocked || submitting}
          onClick={onApprove}
        >
          {submitting ? 'Recording approval…' : 'Approve and send to Arweave'}
        </button>
      </div>
    </dialog>
  );
}
