import type { Worker } from 'tesseract.js';
import { suggestBinderDetails } from './familyBinder';
import type { ArchiveItem } from './archivist';

const assetRoot = '/archivist-ocr';
const textLimit = 24_000;
const imageEdge = 1_600;

async function pdfText(file: File, recognize: (image: HTMLCanvasElement) => Promise<string>) {
  const { getDocument, GlobalWorkerOptions } = await import('pdfjs-dist');
  GlobalWorkerOptions.workerSrc = `${assetRoot}/pdf.worker.min.mjs`;
  const document = getDocument({ data: await file.arrayBuffer(), enableXfa: false, useSystemFonts: true });
  const pages: string[] = [];
  try {
    const pdf = await document.promise;
    for (let number = 1; number <= Math.min(pdf.numPages, 3); number++) {
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();
      const text = content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('');
      if (text.trim() || number > 2) {
        pages.push(text.slice(0, textLimit));
      } else {
        const natural = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: imageEdge / Math.max(natural.width, natural.height) });
        const canvas = window.document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        await page.render({ canvas, viewport }).promise;
        pages.push(await recognize(canvas));
      }
      page.cleanup();
    }
    return pages.join('\n').slice(0, textLimit);
  } finally {
    await document.destroy();
  }
}

async function imageText(file: File, recognize: (image: HTMLCanvasElement) => Promise<string>) {
  const image = await createImageBitmap(file);
  try {
    const ratio = Math.min(1, imageEdge / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.width * ratio));
    canvas.height = Math.max(1, Math.round(image.height * ratio));
    const context = canvas.getContext('2d');
    if (!context) return '';
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return recognize(canvas);
  } finally {
    image.close();
  }
}

export async function suggestBinderItems(items: ArchiveItem[], onProgress: (count: number) => void) {
  let worker: Promise<Worker> | undefined;
  async function recognize(canvas: HTMLCanvasElement) {
    worker ??= import('tesseract.js/dist/tesseract.esm.min.js').then(({ default: tesseract }: { default: typeof import('tesseract.js') }) =>
      new Promise<Worker>((resolve, reject) => {
        tesseract.createWorker('eng', 1, {
          workerPath: `${assetRoot}/worker.min.js`,
          corePath: `${assetRoot}/tesseract-core-lstm.wasm.js`,
          langPath: assetRoot,
          gzip: false,
          cacheMethod: 'none',
          workerBlobURL: false,
          errorHandler: reject,
        }).then(resolve, reject);
      }));
    return (await (await worker).recognize(canvas)).data.text.slice(0, textLimit);
  }

  const result: ArchiveItem[] = [];
  let unread = 0;
  try {
    for (const item of items) {
      let text = '';
      if (!item.duplicate) {
        try {
          if (/\.(txt|md)$/i.test(item.file.name)) text = await item.file.slice(0, textLimit).text();
          else if (/\.pdf$/i.test(item.file.name) || item.file.type === 'application/pdf') text = await pdfText(item.file, recognize);
          else if (item.file.type.startsWith('image/')) text = await imageText(item.file, recognize);
        } catch {
          // Filename suggestions and manual review remain available on unsupported scans.
        }
        if (!text.trim()) unread++;
      }
      result.push({ ...item, binder: suggestBinderDetails(item.file.name, text) });
      onProgress(result.length);
    }
    return { items: result, unread };
  } finally {
    if (worker) await worker.then(ready => ready.terminate()).catch(() => undefined);
  }
}
