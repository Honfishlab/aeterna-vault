import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';
import vinext from 'vinext';

export default defineConfig({
  plugins: [vinext(), tailwindcss()],
  optimizeDeps: { include: ['pdfjs-dist', 'tesseract.js/dist/tesseract.esm.min.js'] },
});
