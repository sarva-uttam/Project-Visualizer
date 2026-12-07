// Wires the editor together: import, playback, editing, preview and export.
import { editedLength, newHistory } from '../shared/edits.ts';
import { IMAGE_TOO_LARGE, MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, MEDIA_HEADER_BYTES, VIDEO_TOO_LARGE, WRONG_BACKGROUND_TYPE, detectImageType, detectVideoType, isAudioName, wrongAudioType } from '../shared/files.ts';
import type { ImageKind } from './api.ts';
import { byId, errorMessage, formatTime } from './dom.ts';
import { EditTools } from './edit-tools.ts';
import { AudioClient } from './engine/audio-client.ts';
import { ServerEngine } from './engine/server-engine.ts';
import type { Engine } from './engine/types.ts';
import { ExportPanel } from './export-panel.ts';
import { Player } from './player.ts';
import { Preview } from './preview.ts';
import { SettingsPanel } from './settings-panel.ts';
import { Store, heardRate, initialState } from './state.ts';
import { Timeline } from './timeline.ts';
import { VideoPlayback } from './video-playback.ts';

const MEDIA_NAME = /\.(jpe?g|png|webp|mp4|webm)$/i;
const NUDGE_SECONDS = 0.5;

const store = new Store(initialState);
const player = new Player();
const audio = new AudioClient(player);
// The GitHub Pages build decodes and exports in the browser; `npm start` uses the local server.
const engine: Engine = import.meta.env.VITE_ENGINE === 'browser' ? new (await import('./engine/browser-engine.ts')).BrowserEngine(audio) : new ServerEngine();
byId('privacy-note').textContent = engine.privacyNote;

const preview = new Preview(
  byId<HTMLCanvasElement>('preview'),
  { scene: () => store.state.scene, time: () => audio.time, visual: () => audio.visual },
  (offsetX, offsetY) => store.update((s) => ({ scene: { ...s.scene, framing: { ...s.scene.framing, offsetX, offsetY } } })),
);

const scroll = byId<HTMLInputElement>('scroll');
const playhead = (): number => audio.playhead;
const seek = (samples: number): void => audio.seek(samples);
const timeline = new Timeline(byId('timeline'), store, {
  playhead,
  seek,
  playing: () => player.playing,
  trim: (id, edge, position) => tools.trim(id, edge, position),
  viewChanged: (position, scrollable) => {
    scroll.hidden = !scrollable;
    if (document.activeElement !== scroll || player.playing) scroll.value = String(Math.round(position * 1000));
  },
});
const tools = new EditTools(byId('timeline-toolbar'), store, { playhead, seek, edited: (clips, position) => audio.setEdit(clips, position) }, (zoom) => timeline.setZoom(zoom));
scroll.addEventListener('input', () => timeline.setScroll(Number(scroll.value) / 1000));

const settings = new SettingsPanel(byId('settings-panel'), store, { use: useImage, remove: removeImage });
new ExportPanel(byId('export-panel'), store, engine);
store.subscribe((s, previous) => {
  if (s.radio !== previous.radio) audio.setRadio(s.radio);
  if (s.speed !== previous.speed) audio.setSpeed(s.speed);
});

// ---------- Import ----------
const importError = byId('import-error');
const importStatus = byId('import-status');
const dropzone = byId('dropzone');
/** Your background and trademark files, so the branding carries over when you open the next recording. */
let imageFiles: Readonly<Partial<Record<ImageKind, File>>> = {};
let importing = false;
/** The background or trademark change in progress. A new recording waits for it, so it cannot end up in the wrong project. */
let mediaWork: Promise<unknown> = Promise.resolve();

async function importFile(file: File): Promise<void> {
  if (importing) return;
  importError.textContent = '';
  if (!isAudioName(file.name)) {
    importError.textContent = wrongAudioType(file.name);
    return;
  }
  importing = true;
  player.pause();
  document.body.classList.add('busy');
  importStatus.textContent = `Reading ${file.name}…`;
  try {
    await mediaWork;
    const { info, source } = await engine.importAudio(file);
    const length = source.channels[0].length;
    const peaks = await audio.load(source);
    const edits = newHistory([{ id: crypto.randomUUID(), start: 0, end: length }]);
    store.update({ project: info, edits, selection: null });
    tools.say('');
    timeline.setPeaks(peaks);
    timeline.setZoom(0);
    audio.setEdit(edits.present, 0);
    dropzone.hidden = true;
    byId('editor').hidden = false;
    byId('open-another').hidden = false;
    await restoreImages();
  } catch (err) {
    importError.textContent = errorMessage(err);
  } finally {
    importing = false;
    importStatus.textContent = '';
    document.body.classList.remove('busy');
  }
}

async function restoreImages(): Promise<void> {
  const { framing } = store.state.scene;
  for (const kind of ['artwork', 'trademark'] as const) {
    const file = imageFiles[kind];
    if (file) await settings.runImage(kind, () => storeMedia(kind, file));
  }
  store.update((s) => ({ scene: { ...s.scene, framing } }));
}

for (const id of ['audio-input', 'audio-input-2']) {
  byId<HTMLInputElement>(id).addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    input.blur(); // so Space plays instead of reopening the picker
    if (file) void importFile(file);
  });
}
window.addEventListener('dragover', (e) => {
  e.preventDefault();
  document.body.classList.add('over');
});
window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) document.body.classList.remove('over');
});
window.addEventListener('drop', (e) => {
  e.preventDefault();
  document.body.classList.remove('over');
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  if (MEDIA_NAME.test(file.name) && store.state.project) void settings.runImage('artwork', () => useImage('artwork', file));
  else void importFile(file);
});

// ---------- Background and trademark ----------
async function isVideoFile(kind: ImageKind, file: File): Promise<boolean> {
  const header = new Uint8Array(await file.slice(0, MEDIA_HEADER_BYTES).arrayBuffer());
  const video = kind === 'artwork' && detectVideoType(header) !== null;
  if (!video && !detectImageType(header)) throw new Error(kind === 'artwork' ? WRONG_BACKGROUND_TYPE : 'The trademark must be a JPG, PNG or WebP image.');
  if (video && file.size > MAX_VIDEO_BYTES) throw new Error(VIDEO_TOO_LARGE);
  if (!video && file.size > MAX_IMAGE_BYTES) throw new Error(IMAGE_TOO_LARGE);
  return video;
}

async function storeVideo(file: File): Promise<void> {
  const { BackgroundVideo } = await import('./engine/background-video.ts');
  const video = await BackgroundVideo.open(file);
  try {
    const project = await engine.setVideo(file, video.details);
    preview.setVideo(new VideoPlayback(video, (err) => settings.showImageError('artwork', err)));
    store.update({ project });
  } catch (err) {
    video.close();
    throw err;
  }
}

async function storeMedia(kind: ImageKind, file: File): Promise<void> {
  if (await isVideoFile(kind, file)) return storeVideo(file);
  const { info, url } = await engine.setImage(kind, file);
  await preview.setImage(kind, info[kind] ? url : null);
  store.update({ project: info });
}

/** Runs background and trademark changes one after the other. */
function queueMedia(task: () => Promise<void>): Promise<void> {
  if (importing) return Promise.reject(new Error('Wait until the recording is open, then try again.'));
  const done = mediaWork.then(task);
  mediaWork = done.catch(() => undefined); // reported by whoever asked for it
  return done;
}

function useImage(kind: ImageKind, file: File): Promise<void> {
  return queueMedia(() => applyImage(kind, file));
}

function removeImage(kind: ImageKind): Promise<void> {
  return queueMedia(() => clearImage(kind));
}

async function applyImage(kind: ImageKind, file: File): Promise<void> {
  if (!store.state.project) return;
  await storeMedia(kind, file);
  imageFiles = { ...imageFiles, [kind]: file };
  if (kind === 'artwork') store.update((s) => ({ scene: { ...s.scene, background: 'artwork', framing: { zoom: 1, offsetX: 0, offsetY: 0 } } }));
}

async function clearImage(kind: ImageKind): Promise<void> {
  if (!store.state.project) return;
  const project = await engine.clearImage(kind);
  await preview.setImage(kind, null);
  imageFiles = { ...imageFiles, [kind]: undefined };
  store.update((s) => ({ project, scene: kind === 'artwork' ? { ...s.scene, background: 'black' } : s.scene }));
}

// ---------- Transport ----------
const playButton = byId<HTMLButtonElement>('play');
const timeLabel = byId('time');

let shownAudioError: string | null = null;

const canToggle = (): boolean => player.playing || (!audio.status.preparing && !audio.status.error);
const togglePlay = (): void => {
  if (canToggle()) void player.toggle();
};

function paintTransport(): void {
  const { preparing, error } = audio.status;
  // A speed change keeps the old version playing until the new one is ready.
  playButton.textContent = player.playing ? 'Pause' : preparing ? 'Updating…' : 'Play';
  playButton.disabled = !canToggle();
  if (error !== shownAudioError) importError.textContent = error ?? '';
  shownAudioError = error;
}
player.addEventListener('statechange', paintTransport);
audio.addEventListener('statechange', paintTransport);
playButton.addEventListener('click', togglePlay);
byId('to-start').addEventListener('click', () => seek(0));

/** Length of the finished video. */
const finishedSeconds = (): number => editedLength(store.state.edits.present) / heardRate(store.state);
store.subscribe(({ project }) => {
  byId('file-info').textContent = project ? `${project.filename} · ${formatTime(finishedSeconds())}` : '';
});

/** Keys that act on the timeline; returns false for anything else. */
function handleKey(e: KeyboardEvent): boolean {
  const key = e.key.toLowerCase();
  if (e.ctrlKey || e.metaKey) {
    if (key === 'z') e.shiftKey ? tools.redo() : tools.undo();
    else if (key === 'y') tools.redo();
    else return false;
    return true;
  }
  if (e.altKey) return false;
  if (key === ' ') togglePlay();
  else if (key === 's') tools.split();
  else if (key === 'delete' || key === 'backspace') tools.cut();
  else if (key === 'home') seek(0);
  else if (key === 'escape') store.update({ selection: null });
  else if (key === 'arrowleft') tools.nudge(-NUDGE_SECONDS, e.shiftKey);
  else if (key === 'arrowright') tools.nudge(NUDGE_SECONDS, e.shiftKey);
  else return false;
  return true;
}

document.addEventListener('keydown', (e) => {
  if (!store.state.project) return;
  const target = e.target as HTMLElement;
  if (target.closest('textarea, input[type="color"], summary')) return;
  // Sliders keep their arrow keys, switches and buttons their Space bar.
  if (target.closest('input[type="range"]') && /^(Arrow|Home)/.test(e.key)) return;
  if (target.closest('button, a, input[type="checkbox"], input[type="file"]') && e.key === ' ') return;
  const heldDown = e.repeat && e.key === ' '; // holding Space must not flicker between play and pause
  if (heldDown || handleKey(e)) e.preventDefault();
});

function frame(): void {
  timeLabel.textContent = `${formatTime(audio.playhead / heardRate(store.state))} / ${formatTime(finishedSeconds())}`;
  timeline.draw();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// Read-only hook for automated end-to-end tests.
Object.assign(window, { __cv: { store, player, audio, preview } });
