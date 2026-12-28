export type IntakeDeviceFile = {
  file: File;
  path: string;
};

export function fromFilePicker(files: FileList): IntakeDeviceFile[] {
  return Array.from(files, file => ({ file, path: file.webkitRelativePath || file.name }));
}

async function walk(entry: FileSystemEntry, parent: string, output: IntakeDeviceFile[]) {
  const path = parent ? parent + '/' + entry.name : entry.name;
  if (entry.isDirectory) {
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    for (;;) {
      const children = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (children.length === 0) return;
      for (const child of children) await walk(child, path, output);
    }
  }
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    output.push({ file, path });
  }
}

export async function fromDrop(transfer: DataTransfer): Promise<IntakeDeviceFile[]> {
  const dropped: IntakeDeviceFile[] = [];
  const fallback = fromFilePicker(transfer.files);
  const items = Array.from(transfer.items || []).filter(item => item.kind === 'file');
  if (!items.length) return fallback;
  // Read browser-owned handles before returning control from the drop event.
  const inputs = items.map(item => ({
    entry: item.webkitGetAsEntry?.(),
    file: item.getAsFile(),
  }));
  for (const { entry, file } of inputs) {
    if (entry) await walk(entry, '', dropped);
    else if (file) dropped.push({ file, path: file.name });
  }
  return dropped.length ? dropped : fallback;
}

export function intakeFileKey({ file, path }: IntakeDeviceFile) {
  return JSON.stringify([path, file.size, file.lastModified]);
}

export function formatIntakeBytes(bytes: number) {
  if (bytes < 1_000) return bytes.toLocaleString() + ' B';
  const unit = bytes < 1_000_000 ? 'KB' : bytes < 1_000_000_000 ? 'MB' : 'GB';
  const divisor = unit === 'KB' ? 1_000 : unit === 'MB' ? 1_000_000 : 1_000_000_000;
  return (bytes / divisor).toLocaleString(undefined, { maximumFractionDigits: 2 }) + ' ' + unit;
}
