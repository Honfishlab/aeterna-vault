import { copyFile, mkdir } from 'node:fs/promises';

const destination = new URL('../public/archivist-ocr/', import.meta.url);
await mkdir(destination, { recursive: true });
const files = {
  'tesseract-LICENSE.txt': 'tesseract.js/dist/tesseract.min.js.LICENSE.txt',
  'worker.min.js': 'tesseract.js/dist/worker.min.js',
  'worker.min.js.LICENSE.txt': 'tesseract.js/dist/worker.min.js.LICENSE.txt',
  'tesseract-core-lstm.wasm.js': 'tesseract.js-core/tesseract-core-lstm.wasm.js',
  'tesseract-core-lstm.wasm': 'tesseract.js-core/tesseract-core-lstm.wasm',
  'tesseract-core-LICENSE.txt': 'tesseract.js-core/LICENSE',
  // Vinext reserves .gz for alternate encodings. Tesseract detects the compressed data itself.
  'eng.traineddata': '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
  'pdf.worker.min.mjs': 'pdfjs-dist/build/pdf.worker.min.mjs',
  'pdfjs-LICENSE.txt': 'pdfjs-dist/LICENSE',
};
await Promise.all(Object.entries(files).map(([name, source]) =>
  copyFile(new URL(`../node_modules/${source}`, import.meta.url), new URL(name, destination))));
