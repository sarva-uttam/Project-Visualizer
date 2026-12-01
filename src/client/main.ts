// Wires the editor together: import, playback, preview, scene and export.
import type { VisualData } from '../shared/visual.ts';
import { defaultSpeakers } from '../shared/speakers.ts';
import type { Engine } from './engine/types.ts';
import { ServerEngine } from './engine/server-engine.ts';
import { byId, errorMessage, formatTime } from './dom.ts';
import { Player } from './player.ts';
import { Preview } from './preview.ts';
import { Store, initialState, type AppState } from './state.ts';
import { Timeline } from './timeline.ts';
import { SpeakersPanel } from './speakers-panel.ts';
import { SegmentsPanel } from './segments-panel.ts';
import { ScenePanel } from './scene-panel.ts';
import { ExportPanel } from './export-panel.ts';
import type { ImageKind } from './api.ts';

const MAX_ARTWORK_BYTES = 40 * 1024 * 1024;
const ARTWORK_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

// The GitHub Pages build runs everything in the browser; `npm start` uses the local server.
const engine: Engine =
  import.meta.env.VITE_ENGINE === 'browser' ? new (await import('./engine/browser-engine.ts')).BrowserEngine() : new ServerEngine();
byId('privacy-note').textContent = engine.privacyNote;

const store = new Store(initialState);
const player = new Player();
/** Waveform data of the imported audio: the same audio that plays and is exported. */
let visual: VisualData | null = null;
let visualVersion = 0; // bumps whenever a new file is imported
const newId = (): string => crypto.randomUUID();

const preview = new Preview(
  byId<HTMLCanvasElement>('preview'),
  {
    scene: () => store.state.scene,
    time: () => player.displayTime,
    visual: () => visual,
    visualKey: () => String(visualVersion),
  },
  (offsetX, offsetY) => store.update((s) => ({ scene: { ...s.scene, framing: { ...s.scene.framing, offsetX, offsetY } } })),
);
const seek = (t: number): void => player.seek(Math.max(0, Math.min(t, store.state.project?.duration ?? 0)));
const timeline = new Timeline(byId('timeline'), store, () => player.currentTime, seek, newId);
new SpeakersPanel(byId('speakers-panel'), store, newId);
const segmentsPanel = new SegmentsPanel(byId('segments-panel'), byId('timeline-toolbar'), store, () => player.currentTime, seek, newId);
const scenePanel = new ScenePanel(byId('scene-panel'), store, uploadImage, removeImage);
new ExportPanel(byId('export-panel'), store, engine);

// ---------- Import ----------
const importError = byId('import-error');
const dropzone = byId('dropzone');

async function importFile(file: File): Promise<void> {
  importError.textContent = '';
  if (!/\.mp3$/i.test(file.name)) {
    importError.textContent = `“${file.name}” is not an MP3. Please choose a .mp3 file.`;
    return;
  }
  dropzone.classList.add('busy');
  importError.textContent = 'Decoding…';
  try {
    const imported = await engine.importAudio(file);
    const project = imported.info;
    visual = imported.visual;
    visualVersion++;
    store.update({
      project,
      speakers: defaultSpeakers(),
      segments: [],
      selectedId: null,
      markIn: null,
      markSpeakerId: 'host',
    });
    player.load(imported.audioUrl);
    preview.invalidate();
    await preview.setImage('artwork', null);
    await preview.setImage('trademark', null);
    timeline.setPeaks(imported.peaks);
    importError.textContent = '';
    dropzone.hidden = true;
    byId('editor').hidden = false;
  } catch (err) {
    importError.textContent = errorMessage(err);
  } finally {
    dropzone.classList.remove('busy');
  }
}

byId<HTMLInputElement>('audio-input').addEventListener('change', (e) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (file) void importFile(file);
});
window.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('over');
});
window.addEventListener('dragleave', () => dropzone.classList.remove('over'));
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('over');
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  if (/\.(jpe?g|png|webp)$/i.test(file.name) && store.state.project) void scenePanel.runImage('artwork', () => uploadImage('artwork', file));
  else void importFile(file);
});

// ---------- Artwork and trademark ----------
async function uploadImage(kind: ImageKind, file: File): Promise<void> {
  const project = store.state.project;
  if (!project) return;
  const what = kind === 'artwork' ? 'Artwork' : 'The trademark image';
  if (!ARTWORK_TYPES.includes(file.type) && !/\.(jpe?g|png|webp)$/i.test(file.name)) throw new Error(`${what} must be a JPG, PNG or WebP image.`);
  if (file.size > MAX_ARTWORK_BYTES) throw new Error('That image is larger than 40 MB.');
  const { info: updated, url } = await engine.setImage(kind, file);
  await preview.setImage(kind, updated[kind] ? url : null);
  store.update((s) => ({
    project: updated,
    scene: kind === 'artwork' ? { ...s.scene, framing: { zoom: 1, offsetX: 0, offsetY: 0 } } : s.scene,
  }));
}

async function removeImage(kind: ImageKind): Promise<void> {
  if (!store.state.project) return;
  const updated = await engine.clearImage(kind);
  await preview.setImage(kind, null);
  store.update({ project: updated });
}

// ---------- Transport ----------
const playButton = byId<HTMLButtonElement>('play');
const timeLabel = byId('time');

playButton.addEventListener('click', () => void player.toggle());
player.addEventListener('statechange', () => (playButton.textContent = player.playing ? 'Pause' : 'Play'));
function paintStatus(state: AppState): void {
  const name = state.project ? `${state.project.filename} · ${formatTime(state.project.duration)}` : '';
  byId('file-info').textContent = name;
}
store.subscribe(paintStatus);

const zoom = byId<HTMLInputElement>('zoom');
const scroll = byId<HTMLInputElement>('scroll');
zoom.addEventListener('input', () => timeline.setZoom(Number(zoom.value)));
scroll.addEventListener('input', () => timeline.setScroll(Number(scroll.value) / 1000));

document.addEventListener('keydown', (e) => {
  const target = e.target as HTMLElement;
  if (target.closest('input, select, textarea') || !store.state.project) return;
  if (e.code === 'Space') {
    e.preventDefault();
    void player.toggle();
  } else if (e.key === 'm' || e.key === 'M') segmentsPanel.markAtPlayhead();
  else if (e.key === 's' || e.key === 'S') segmentsPanel.splitAtPlayhead();
  else if (e.key === 'Delete' || e.key === 'Backspace') segmentsPanel.deleteSelected();
});

function frame(): void {
  const duration = store.state.project?.duration ?? 0;
  timeLabel.textContent = `${formatTime(player.currentTime)} / ${formatTime(duration)}`;
  timeline.draw();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// Read-only hook for automated end-to-end tests.
Object.assign(window, { __cv: { store, player, preview, getVisual: () => visual } });
