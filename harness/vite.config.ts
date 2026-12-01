// Builds the browser-engine test harness under the same base path as the
// Pages site. Output goes to a throwaway folder; it is never deployed.
import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  root: resolve(import.meta.dirname),
  base: '/Project-Visualizer/',
  define: { 'import.meta.env.VITE_ENGINE': JSON.stringify('browser') },
  worker: { format: 'es' },
  build: {
    target: 'es2022',
    outDir: process.env.HARNESS_OUT ?? resolve(import.meta.dirname, '../test-results/harness-build'),
    emptyOutDir: true,
    copyPublicDir: false,
    rollupOptions: { input: resolve(import.meta.dirname, 'browser-engine.html') },
  },
});
