// The settings panel: background, title, trademark, speed and radio effect, with the
// finer visual controls folded away under Advanced. Built once; controls are
// kept in sync with state without being rebuilt, so sliders keep working
// while you drag them.
import { DEFAULT_SCENE, LIMITS, MAX_OVERLAY_TEXT_CHARS, sanitizeOverlayText, type ArtworkFraming, type Background, type SceneSettings, type WaveformStyle } from '../shared/scene.ts';
import { SPEED_LIMITS } from '../shared/speed.ts';
import type { ImageKind } from './api.ts';
import { errorMessage, h } from './dom.ts';
import type { AppState, Store } from './state.ts';

interface SliderSpec {
  readonly id: string;
  readonly label: string;
  readonly range: readonly [number, number];
  readonly step: number;
  read(s: SceneSettings): number;
  write(s: SceneSettings, v: number): SceneSettings;
  format(v: number): string;
}

export interface ImageHandlers {
  use(kind: ImageKind, file: File): Promise<void>;
  remove(kind: ImageKind): Promise<void>;
}

const IMAGE_ACCEPT = '.jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp';
const ACCEPT: Readonly<Record<ImageKind, string>> = { artwork: `${IMAGE_ACCEPT},.mp4,.webm,video/mp4,video/webm`, trademark: IMAGE_ACCEPT };
const MEDIA_NOUN: Readonly<Record<ImageKind, string>> = { artwork: 'photo or video', trademark: 'image' };
const SPEED_STEP = 0.05;
const pct = (v: number): string => `${Math.round(v * 100)}%`;
const withFraming = (s: SceneSettings, f: Partial<ArtworkFraming>): SceneSettings => ({ ...s, framing: { ...s.framing, ...f } });
const withWave = (s: SceneSettings, w: Partial<WaveformStyle>): SceneSettings => ({ ...s, waveform: { ...s.waveform, ...w } });

const FRAMING_SLIDERS: readonly SliderSpec[] = [
  { id: 'art-zoom', label: 'Zoom', range: LIMITS.zoom, step: 0.01, read: (s) => s.framing.zoom, write: (s, v) => withFraming(s, { zoom: v }), format: (v) => `${v.toFixed(2)}×` },
  { id: 'art-x', label: 'Left/right', range: LIMITS.offset, step: 0.01, read: (s) => s.framing.offsetX, write: (s, v) => withFraming(s, { offsetX: v }), format: (v) => v.toFixed(2) },
  { id: 'art-y', label: 'Up/down', range: LIMITS.offset, step: 0.01, read: (s) => s.framing.offsetY, write: (s, v) => withFraming(s, { offsetY: v }), format: (v) => v.toFixed(2) },
];
const LOOK_SLIDERS: readonly SliderSpec[] = [
  { id: 'vignette-strength', label: 'Vignette', range: LIMITS.vignette, step: 0.01, read: (s) => s.vignette, write: (s, v) => ({ ...s, vignette: v }), format: pct },
  { id: 'wave-height', label: 'Wave height', range: LIMITS.height, step: 0.005, read: (s) => s.waveform.height, write: (s, v) => withWave(s, { height: v }), format: (v) => `${(v * 100).toFixed(1)}%` },
  { id: 'wave-width', label: 'Wave width', range: LIMITS.widthFraction, step: 0.01, read: (s) => s.waveform.widthFraction, write: (s, v) => withWave(s, { widthFraction: v }), format: pct },
  { id: 'wave-position', label: 'Wave position', range: LIMITS.positionFromBottom, step: 0.01, read: (s) => s.waveform.positionFromBottom, write: (s, v) => withWave(s, { positionFromBottom: v }), format: pct },
  { id: 'wave-thickness', label: 'Line thickness', range: LIMITS.thickness, step: 1, read: (s) => s.waveform.thickness, write: (s, v) => withWave(s, { thickness: v }), format: (v) => `${v}px` },
];
const TRADEMARK_OPACITY: SliderSpec = {
  id: 'trademark-opacity', label: 'Opacity', range: LIMITS.trademarkOpacity, step: 0.01, read: (s) => s.trademarkOpacity, write: (s, v) => ({ ...s, trademarkOpacity: v }), format: pct,
};
const BACKGROUNDS: ReadonlyArray<readonly [Background, string]> = [['black', 'Black'], ['green', 'Green Screen'], ['artwork', 'Photo / Video']];

interface ImagePicker {
  readonly input: HTMLInputElement;
  readonly buttons: HTMLElement;
  readonly error: HTMLElement;
}

export class SettingsPanel {
  private readonly syncers: Array<(s: AppState) => void> = [];
  private readonly store: Store;
  private readonly images: ImageHandlers;
  private readonly pickers: Readonly<Record<ImageKind, ImagePicker>>;
  /** Pickers that are still reading or storing a file. */
  private readonly busy = new Set<ImageKind>();
  /** Strength to return to when the vignette is switched back on. */
  private vignette = DEFAULT_SCENE.vignette;

  constructor(root: HTMLElement, store: Store, images: ImageHandlers) {
    this.store = store;
    this.images = images;
    this.pickers = { artwork: this.imagePicker('artwork'), trademark: this.imagePicker('trademark') };
    root.replaceChildren(this.background(), this.title(), this.trademark(), this.speed(), this.radio(), this.advanced());
    store.subscribe((s) => this.sync(s));
    this.sync(store.state);
  }

  /** Runs an image action and shows any error next to that image's controls. */
  async runImage(kind: ImageKind, action: () => Promise<void>): Promise<void> {
    this.pickers[kind].error.textContent = '';
    this.busy.add(kind);
    this.sync(this.store.state);
    try {
      await action();
    } catch (err) {
      this.showImageError(kind, err);
    } finally {
      this.busy.delete(kind);
      this.sync(this.store.state);
    }
  }

  showImageError(kind: ImageKind, err: unknown): void {
    this.pickers[kind].error.textContent = errorMessage(err);
  }

  private background(): HTMLElement {
    const buttons = BACKGROUNDS.map(([value, label]) => h('button', { class: 'seg-btn', 'data-bg': value, onclick: () => this.chooseBackground(value) }, label));
    const art = this.pickers.artwork;
    const framing = h('div', {}, ...FRAMING_SLIDERS.map((spec) => this.slider(spec)));
    this.syncers.push((s) => {
      const shown = s.scene.background === 'artwork';
      buttons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.bg === s.scene.background)));
      art.buttons.hidden = !shown && !this.busy.has('artwork');
      framing.hidden = !shown || !s.project?.artwork;
    });
    const vignette = h('input', { type: 'checkbox', id: 'vignette-on', onchange: (e: Event) => this.setScene((s) => ({ ...s, vignette: (e.target as HTMLInputElement).checked ? this.vignette : 0 })) });
    this.syncers.push((s) => {
      vignette.checked = s.scene.vignette > 0;
      if (s.scene.vignette > 0) this.vignette = s.scene.vignette;
    });
    return group('Background', h('div', { class: 'segments', role: 'group', 'aria-label': 'Background' }, ...buttons), art.input, art.buttons, art.error, framing, h('label', { class: 'check' }, vignette, 'Bottom vignette'));
  }

  /** Without a photo or video this opens the file picker; the background only changes once one is in. */
  private chooseBackground(value: Background): void {
    if (value === 'artwork' && !this.store.state.project?.artwork) this.pickers.artwork.input.click();
    else this.setScene((s) => ({ ...s, background: value }));
  }

  private title(): HTMLElement {
    const area = h('textarea', {
      id: 'overlay-text',
      rows: 2,
      maxlength: MAX_OVERLAY_TEXT_CHARS,
      placeholder: 'Shown top left in the video',
      'aria-label': 'Title',
      oninput: (e: Event) => this.setScene((s) => ({ ...s, text: sanitizeOverlayText((e.target as HTMLTextAreaElement).value) })),
    });
    this.syncers.push((s) => {
      if (document.activeElement !== area && area.value !== s.scene.text) area.value = s.scene.text;
    });
    return group('Title', area);
  }

  private trademark(): HTMLElement {
    const { input, buttons, error } = this.pickers.trademark;
    const opacity = this.slider(TRADEMARK_OPACITY);
    this.syncers.push((s) => (opacity.hidden = !s.project?.trademark));
    return group('Trademark', input, buttons, error, opacity);
  }

  private speed(): HTMLElement {
    const [min, max] = SPEED_LIMITS;
    const rate = h('input', { type: 'range', id: 'speed', min, max, step: SPEED_STEP, 'aria-label': 'Speed', oninput: (e: Event) => this.setSpeed({ rate: Number((e.target as HTMLInputElement).value) }) });
    const value = h('span', { class: 'value', id: 'speed-value' });
    const reset = h('button', { class: 'button small', id: 'speed-reset', title: 'Back to normal speed', onclick: () => this.setSpeed({ rate: 1 }) }, '1×');
    const pitch = h('input', { type: 'checkbox', id: 'preserve-pitch', onchange: (e: Event) => this.setSpeed({ preservePitch: (e.target as HTMLInputElement).checked }) });
    this.syncers.push(({ speed }) => {
      if (Number(rate.value) !== speed.rate) rate.value = String(speed.rate);
      value.textContent = `${speed.rate.toFixed(2)}×`;
      reset.disabled = speed.rate === 1;
      pitch.checked = speed.preservePitch;
    });
    return group('Speed', h('div', { class: 'row' }, rate, value, reset), h('label', { class: 'check' }, pitch, 'Preserve pitch'));
  }

  private radio(): HTMLElement {
    const toggle = h('input', { type: 'checkbox', role: 'switch', class: 'switch', id: 'radio-on', 'aria-label': 'Radio Effect', onchange: (e: Event) => this.setRadio({ enabled: (e.target as HTMLInputElement).checked }) });
    const strength = h('input', { type: 'range', id: 'radio-strength', min: 1, max: 100, step: 1, 'aria-label': 'Radio Effect strength', oninput: (e: Event) => this.setRadio({ strength: Number((e.target as HTMLInputElement).value) }) });
    const value = h('span', { class: 'value' });
    const row = h('div', { class: 'row' }, h('label', { for: 'radio-strength' }, 'Strength'), strength, value);
    this.syncers.push(({ radio }) => {
      toggle.checked = radio.enabled;
      strength.disabled = !radio.enabled;
      row.classList.toggle('off', !radio.enabled);
      if (Number(strength.value) !== radio.strength) strength.value = String(radio.strength);
      value.textContent = String(radio.strength);
    });
    const section = group('Radio Effect', row);
    section.querySelector('h2')!.append(toggle);
    return section;
  }

  private advanced(): HTMLElement {
    const color = h('input', { type: 'color', id: 'wave-color', oninput: (e: Event) => this.setScene((s) => withWave(s, { color: (e.target as HTMLInputElement).value.toUpperCase() })) });
    this.syncers.push((s) => (color.value = s.scene.waveform.color.toLowerCase()));
    return h(
      'details',
      { class: 'advanced' },
      h('summary', {}, 'Advanced'),
      ...LOOK_SLIDERS.map((spec) => this.slider(spec)),
      h('div', { class: 'row' }, h('label', { for: 'wave-color' }, 'Wave colour'), color),
      h(
        'button',
        { class: 'button small', onclick: () => this.setScene((s) => ({ ...s, vignette: DEFAULT_SCENE.vignette, waveform: DEFAULT_SCENE.waveform })) },
        'Reset advanced settings',
      ),
    );
  }

  private imagePicker(kind: ImageKind): ImagePicker {
    const input = h('input', {
      type: 'file',
      id: `${kind}-input`,
      accept: ACCEPT[kind],
      hidden: true,
      onchange: (e: Event) => {
        const el = e.target as HTMLInputElement;
        const file = el.files?.[0];
        el.value = '';
        if (file) void this.runImage(kind, () => this.images.use(kind, file));
      },
    });
    const choose = h('button', { class: 'button small', id: `${kind}-choose`, onclick: () => input.click() });
    const remove = h('button', { class: 'button small', id: `${kind}-remove`, onclick: () => void this.runImage(kind, () => this.images.remove(kind)) }, 'Remove');
    this.syncers.push((s) => {
      const present = Boolean(s.project?.[kind]);
      const busy = this.busy.has(kind);
      choose.textContent = busy ? 'Loading…' : `${present ? 'Replace' : 'Upload'} ${MEDIA_NOUN[kind]}`;
      choose.disabled = remove.disabled = busy;
      remove.hidden = !present;
    });
    return { input, buttons: h('div', { class: 'row' }, choose, remove), error: h('p', { class: 'error', role: 'alert' }) };
  }

  private setScene(fn: (s: SceneSettings) => SceneSettings): void {
    this.store.update((s) => ({ scene: fn(s.scene) }));
  }

  private setRadio(change: Partial<AppState['radio']>): void {
    this.store.update((s) => ({ radio: { ...s.radio, ...change } }));
  }

  private setSpeed(change: Partial<AppState['speed']>): void {
    this.store.update((s) => ({ speed: { ...s.speed, ...change } }));
  }

  private slider(spec: SliderSpec): HTMLElement {
    const value = h('span', { class: 'value' });
    const [min, max] = spec.range;
    const input = h('input', { id: spec.id, type: 'range', min, max, step: spec.step, oninput: (e: Event) => this.setScene((s) => spec.write(s, Number((e.target as HTMLInputElement).value))) });
    this.syncers.push((s) => {
      const v = spec.read(s.scene);
      if (document.activeElement !== input || Number(input.value) !== v) input.value = String(v);
      value.textContent = spec.format(v);
    });
    return h('div', { class: 'row' }, h('label', { for: spec.id }, spec.label), input, value);
  }

  private sync(state: AppState): void {
    for (const fn of this.syncers) fn(state);
  }
}

function group(title: string, ...children: HTMLElement[]): HTMLElement {
  return h('section', { class: 'group' }, h('h2', {}, title), ...children);
}
