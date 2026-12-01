// Wires the editor together: import, processing renders, playback, preview.
import type { VisualData } from '../shared/visual.ts';
import { defaultSpeakers } from '../shared/speakers.ts';
import { api } from './api.ts';
import { byId, errorMessage, formatTime } from './dom.ts';
import { Player } from './player.ts';
import { Preview } from './preview.ts';
import { Store, initialState, type AppState, type ListenSource } from './state.ts';
import { Timeline } from './timeline.ts';
import { SpeakersPanel } from './speakers-panel.ts';
import { SegmentsPanel } from './segments-panel.ts';
import { ScenePanel } from './scene-panel.ts';
import { ExportPanel } from './export-panel.ts';

const RENDER_DEBOUNCE_MS = 350;
const MAX_ARTWORK_BYTES = 40 * 1024 * 1024;
const ARTWORK_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

const store = new Store(initialState);
const player = new Player();
let visual: VisualData | null = null;
let renderTimer: number | null = null;
let renderRequest = 0;
const newId = (): string => crypto.randomUUID();

const preview = new Preview(
  byId<HTMLCanvasElement>('preview'),
  { scene: () => store.state.scene, time: () => player.currentTime, visual: () => visual },
  (offsetX, offsetY) => store.update((s) => ({ scene: { ...s.scene, framing: { ...s.scene.framing, offsetX, offsetY } } })),
);
const seek = (t: number): void => player.seek(Math.max(0, Math.min(t, store.state.project?.duration ?? 0)));
const timeline = new Timeline(byId('timeline'), store, () => player.currentTime, seek, newId);
new SpeakersPanel(byId('speakers-panel'), store, player, newId);
const segmentsPanel = new SegmentsPanel(byId('segments-panel'), byId('timeline-toolbar'), store, () => player.currentTime, seek, newId);
const scenePanel = new ScenePanel(byId('scene-panel'), store, uploadArtwork, removeArtwork);
new ExportPanel(byId('export-panel'), store);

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
  cancelPendingRender(); // results for a previous project must not land in this one
  try {
    const project = await api.uploadAudio(file);
    cancelPendingRender();
    visual = null;
    store.update({
      project,
      speakers: defaultSpeakers(),
      segments: [],
      selectedId: null,
      markIn: null,
      markSpeakerId: 'host',
      render: { status: 'idle', version: null, analysis: [], error: null },
    });
    player.loadOriginal(api.originalUrl(project.id));
    await preview.setArtwork(null);
    timeline.setPeaks(await api.peaks(project.id));
    importError.textContent = '';
    dropzone.hidden = true;
    byId('editor').hidden = false;
    scheduleRender(0);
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
  if (/\.(jpe?g|png|webp)$/i.test(file.name) && store.state.project) void scenePanel.runArtwork(() => uploadArtwork(file));
  else void importFile(file);
});

// ---------- Processing ----------
/** Invalidates any in-flight render so its result can never become "current". */
function cancelPendingRender(): void {
  renderRequest++;
  if (renderTimer !== null) window.clearTimeout(renderTimer);
  renderTimer = null;
}

function scheduleRender(delay = RENDER_DEBOUNCE_MS): void {
  if (!store.state.project) return;
  cancelPendingRender();
  const request = renderRequest;
  store.update((s) => ({ render: { ...s.render, status: 'pending', error: null } }));
  renderTimer = window.setTimeout(() => void runRender(request), delay);
}

async function runRender(request: number): Promise<void> {
  const state = store.state;
  if (!state.project || request !== renderRequest) return;
  try {
    const result = await api.render(state.project.id, state.speakers, state.segments);
    const nextVisual = await api.visual(state.project.id, result.version);
    if (request !== renderRequest) return; // a newer edit superseded this render
    await player.setProcessed(api.processedUrl(state.project.id, result.version));
    if (request !== renderRequest) return;
    visual = nextVisual;
    preview.invalidate();
    store.update({ render: { status: 'ready', version: result.version, analysis: result.analysis, error: null } });
  } catch (err) {
    if (request !== renderRequest) return;
    store.update((s) => ({ render: { ...s.render, status: 'error', error: errorMessage(err) } }));
  }
}

store.subscribe((s, prev) => {
  if (s.project && (s.speakers !== prev.speakers || s.segments !== prev.segments) && s.project === prev.project) scheduleRender();
});

// ---------- Artwork ----------
async function uploadArtwork(file: File): Promise<void> {
  const project = store.state.project;
  if (!project) return;
  if (!ARTWORK_TYPES.includes(file.type) && !/\.(jpe?g|png|webp)$/i.test(file.name)) throw new Error('Artwork must be a JPG, PNG or WebP image.');
  if (file.size > MAX_ARTWORK_BYTES) throw new Error('That image is larger than 40 MB.');
  const updated = await api.uploadArtwork(project.id, file);
  await preview.setArtwork(updated.artwork ? api.artworkUrl(updated.id, updated.artwork.version) : null);
  store.update((s) => ({ project: updated, scene: { ...s.scene, framing: { zoom: 1, offsetX: 0, offsetY: 0 } } }));
}

async function removeArtwork(): Promise<void> {
  const project = store.state.project;
  if (!project) return;
  const updated = await api.clearArtwork(project.id);
  await preview.setArtwork(null);
  store.update({ project: updated });
}

// ---------- Transport ----------
const playButton = byId<HTMLButtonElement>('play');
const timeLabel = byId('time');
const renderStatus = byId('render-status');
const listenButtons: Record<ListenSource, HTMLElement> = { processed: byId('listen-processed'), original: byId('listen-original') };

playButton.addEventListener('click', () => void player.toggle());
player.addEventListener('statechange', () => (playButton.textContent = player.playing ? 'Pause' : 'Play'));
for (const source of ['processed', 'original'] as const) {
  listenButtons[source].addEventListener('click', () => setListen(source));
}

function setListen(source: ListenSource): void {
  store.update({ listen: source });
  void player.setSource(source);
}

function paintStatus(state: AppState): void {
  for (const [source, el] of Object.entries(listenButtons)) el.classList.toggle('active', state.listen === source);
  const r = state.render;
  renderStatus.className = `render-status ${r.status}`;
  renderStatus.textContent =
    r.status === 'pending' ? 'Processing voices…' : r.status === 'error' ? `Processing failed: ${r.error}` : r.status === 'ready' ? 'Processed audio up to date' : '';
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
  else if (e.key === 'a' || e.key === 'A') setListen(store.state.listen === 'processed' ? 'original' : 'processed');
});

function frame(): void {
  const duration = store.state.project?.duration ?? 0;
  timeLabel.textContent = `${formatTime(player.currentTime)} / ${formatTime(duration)}`;
  timeline.draw();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// Read-only hook for automated end-to-end tests.
Object.assign(window, { __cv: { store, player, getVisual: () => visual } });
