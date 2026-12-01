import { defineConfig } from 'vite';

const API_PORT = Number(process.env.API_PORT ?? 5174);

// Default mode: UI for the local Node/FFmpeg server (`npm start`, `npm run dev`).
// `--mode pages`: static GitHub Pages build that processes and exports in the
// browser, served from https://<owner>.github.io/Project-Visualizer/.
export default defineConfig(({ mode }) => {
  const pages = mode === 'pages';
  return {
    root: '.',
    base: pages ? '/Project-Visualizer/' : '/',
    define: { 'import.meta.env.VITE_ENGINE': JSON.stringify(pages ? 'browser' : 'server') },
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
      proxy: { '/api': `http://127.0.0.1:${API_PORT}` },
    },
    preview: { host: '127.0.0.1', port: 4173, strictPort: true },
    worker: { format: 'es' },
    build: {
      target: 'es2022',
      outDir: pages ? 'dist-pages' : 'dist',
      emptyOutDir: true,
      // Never copy a public/ folder into the deployable site.
      copyPublicDir: false,
    },
  };
});
