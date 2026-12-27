import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { FolderOpen, Upload, X } from 'lucide-react';
import { uploadMediaFile } from '../lib/mediaUpload';
import type { MemoryItem } from '../types';

interface ArchivistUploadModalProps {
  isOpen: boolean;
  onClose: () => void;
  onImported: (items: MemoryItem[]) => void;
}

const maximumFileSize = 100 * 1024 * 1024;
const acceptedTypes = /^(image\/(jpeg|png|webp|gif|avif|heic|heif)|video\/[a-z0-9.+-]+|audio\/(mpeg|mp4|webm|wav)|application\/pdf)$/;
const pickerTypes = 'image/jpeg,image/png,image/webp,image/gif,image/avif,image/heic,image/heif,video/*,audio/mpeg,audio/mp4,audio/wav,audio/webm,application/pdf,.heic,.heif';
const typesByExtension: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  avif: 'image/avif', heic: 'image/heic', heif: 'image/heif', mp4: 'video/mp4', mov: 'video/quicktime',
  webm: 'video/webm', avi: 'video/x-msvideo', m4v: 'video/x-m4v', mpg: 'video/mpeg', mpeg: 'video/mpeg',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', pdf: 'application/pdf',
};

function fileKey(file: File) {
  return [file.webkitRelativePath || file.name, file.size, file.lastModified].join('\u0000');
}

function uploadableFile(file: File) {
  if (file.size < 1 || file.size > maximumFileSize) return null;
  if (acceptedTypes.test(file.type)) return file;
  const type = typesByExtension[file.name.split('.').at(-1)?.toLowerCase() || ''];
  return type ? new File([file], file.name, { type, lastModified: file.lastModified }) : null;
}

export function ArchivistUploadModal({ isOpen, onClose, onImported }: ArchivistUploadModalProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const folderPicker = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [rejected, setRejected] = useState(0);
  const [errors, setErrors] = useState<{ name: string; message: string }[]>([]);
  const [uploaded, setUploaded] = useState(0);
  const [progress, setProgress] = useState<{ name: string; index: number; total: number; percent: number } | null>(null);

  useEffect(() => {
    if (isOpen) {
      folderPicker.current?.setAttribute('webkitdirectory', '');
      if (dialog.current && !dialog.current.open) dialog.current.showModal();
    } else {
      dialog.current?.close();
      setFiles([]);
      setRejected(0);
      setErrors([]);
      setUploaded(0);
    }
  }, [isOpen]);

  function select(selection: FileList) {
    if (progress) return;
    const incoming = Array.from(selection);
    const candidates = incoming.filter(uploadableFile);
    setRejected(incoming.length - candidates.length);
    setErrors([]);
    setFiles(previous => Array.from(new Map([...previous, ...candidates].map(file => [fileKey(file), file])).values()));
  }

  function handlePicker(event: ChangeEvent<HTMLInputElement>) {
    if (event.currentTarget.files) select(event.currentTarget.files);
    event.currentTarget.value = '';
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    select(event.dataTransfer.files);
  }

  async function uploadSelection() {
    if (progress || files.length === 0) return;
    const failures: { file: File; message: string }[] = [];
    const memories: MemoryItem[] = [];
    for (const [index, original] of files.entries()) {
      const file = uploadableFile(original);
      if (!file) continue;
      setProgress({ name: file.name, index: index + 1, total: files.length, percent: 0 });
      try {
        const result = await uploadMediaFile(file, percent => {
          setProgress({ name: file.name, index: index + 1, total: files.length, percent });
        });
        if (!result) throw new Error('Private storage is temporarily unavailable.');
        const mediaType = file.type.startsWith('image/') ? 'photo' : file.type.startsWith('video/') ? 'video' : 'document';
        memories.push({
          id: 'recovered-' + result.mediaId,
          mediaId: result.mediaId,
          title: file.name.replace(/\.[a-z0-9]+$/i, ''),
          date: new Date().toISOString().slice(0, 10),
          sourceCreatedAt: file.lastModified && Number.isFinite(file.lastModified) ? new Date(file.lastModified).toISOString() : undefined,
          description: '',
          category: 'Family',
          mediaType,
          imageUrl: mediaType === 'photo' ? result.mediaUrl : undefined,
          videoUrl: mediaType === 'video' ? result.mediaUrl : undefined,
          fileSizeBytes: file.size,
          visibility: 'private',
          encryptionLevel: 'Standard',
          archiveStatus: 'r2_only',
          tags: [],
        });
      } catch (error) {
        failures.push({ file: original, message: error instanceof Error ? error.message : 'Upload interrupted.' });
      }
    }
    if (memories.length) onImported(memories);
    setUploaded(total => total + memories.length);
    setErrors(failures.map(({ file, message }) => ({ name: file.name, message })));
    setFiles(failures.map(({ file }) => file));
    setProgress(null);
  }

  return (
    <dialog
      ref={dialog}
      onCancel={event => { event.preventDefault(); if (!progress) onClose(); }}
      aria-labelledby="archivist-upload-title"
      className="m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-2xl border border-[#dfb260]/45 bg-[#1a1129] p-0 text-[#f2e7f4] shadow-2xl backdrop:bg-[#080312]/80"
    >
      <div className="space-y-5 p-5 sm:p-7">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="archivist-upload-title" className="font-cinzel text-2xl font-semibold text-[#fff2cf]">Add files to your vault</h2>
            <p className="mt-2 text-sm leading-6 text-[#dbcce8]">Photos, videos, audio, and PDFs up to 100 MB per file.</p>
          </div>
          <button type="button" onClick={onClose} disabled={Boolean(progress)} aria-label="Close file picker" className="grid size-11 shrink-0 place-items-center rounded-lg border border-[#dfb260]/30 text-[#f5d77f] hover:bg-white/10 disabled:opacity-40"><X size={19} aria-hidden="true" /></button>
        </div>
        <div onDragOver={event => event.preventDefault()} onDrop={handleDrop} className="rounded-xl border border-dashed border-[#dfb260]/45 bg-[#120b21] p-4">
          <p className="mb-3 text-sm text-[#dbcce8]">Drop files here or choose what to add.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={Boolean(progress)} onClick={() => filePicker.current?.click()} className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-[#dfb260]/40 px-3 text-sm font-semibold text-[#fff2cf] hover:bg-white/10 disabled:opacity-40"><Upload size={16} aria-hidden="true" />Choose files</button>
            <button type="button" disabled={Boolean(progress)} onClick={() => folderPicker.current?.click()} className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-[#dfb260]/40 px-3 text-sm font-semibold text-[#fff2cf] hover:bg-white/10 disabled:opacity-40"><FolderOpen size={17} aria-hidden="true" />Choose a folder</button>
          </div>
          <input ref={filePicker} type="file" accept={pickerTypes} multiple hidden aria-label="Choose vault files" onChange={handlePicker} />
          <input ref={folderPicker} type="file" multiple hidden aria-label="Choose vault folder" onChange={handlePicker} />
        </div>
        {rejected > 0 && <p role="status" className="text-sm text-[#f5d77f]">{rejected} {rejected === 1 ? 'file was' : 'files were'} skipped because of file type or size.</p>}
        {files.length > 0 && !progress && (
          <div className="flex items-center justify-between gap-3 text-sm">
            <p>{files.length} {files.length === 1 ? 'file ready' : 'files ready'}</p>
            <button type="button" onClick={() => { setFiles([]); setErrors([]); setRejected(0); }} className="min-h-11 px-2 text-[#f5d77f] underline-offset-4 hover:underline">Clear selection</button>
          </div>
        )}
        {progress && (
          <div className="space-y-1 text-sm">
            <p className="break-all">Uploading file {progress.index} of {progress.total} · {progress.name}</p>
            <progress value={progress.percent} max={100} aria-label="Current file upload progress" className="w-full accent-[#f5d77f]" />
            <p className="text-[#dbcce8]">Keep this tab open until the upload finishes.</p>
          </div>
        )}
        {uploaded > 0 && <p role="status" className="text-sm text-[#d7efcd]">{uploaded} {uploaded === 1 ? 'file added' : 'files added'} to your private vault.</p>}
        {errors.length > 0 && (
          <div role="alert" className="space-y-1 rounded-lg bg-[#3c1c2c] p-3 text-sm text-[#ffe3ea]">
            <p>{errors.length} {errors.length === 1 ? 'file needs' : 'files need'} another try.</p>
            <ul className="list-disc space-y-1 pl-4">{errors.slice(0, 4).map(({ name, message }, index) => <li className="break-all" key={index}>{name} — {message}</li>)}</ul>
          </div>
        )}
        <div className="flex justify-end">
          {uploaded > 0 && files.length === 0 && !progress ? (
            <button type="button" onClick={onClose} className="min-h-11 rounded-lg bg-[#f5d77f] px-5 text-sm font-bold text-[#211229]">Back to My Archivist</button>
          ) : (
            <button type="button" onClick={uploadSelection} disabled={Boolean(progress) || files.length === 0} className="min-h-11 rounded-lg bg-[#f5d77f] px-5 text-sm font-bold text-[#211229] disabled:opacity-40">{progress ? 'Uploading…' : errors.length ? 'Retry failed files' : 'Add to private vault'}</button>
          )}
        </div>
      </div>
    </dialog>
  );
}
