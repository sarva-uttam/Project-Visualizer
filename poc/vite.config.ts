// Builds the WebCodecs proof of concept as a static page under the same base
// path GitHub Pages will use. Output goes to a throwaway folder, never dist/.
import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  root: resolve(import.meta.dirname),
  base: '/Project-Visualizer/',
  build: {
    outDir: process.env.POC_OUT ?? resolve(import.meta.dirname, '../test-results/poc-build'),
    emptyOutDir: true,
    rollupOptions: { input: resolve(import.meta.dirname, 'webcodecs-export.html') },
  },
});
