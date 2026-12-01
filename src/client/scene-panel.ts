// Scene options: background, artwork + framing, vignette, waveform style, the
// text overlay and the trademark image. Built once; controls are kept in sync
// with state without being rebuilt so sliders keep working while you drag them.
import { DEFAULT_SCENE, LIMITS, MAX_OVERLAY_TEXT_CHARS, sanitizeOverlayText, type SceneSettings, type WaveformStyle, type ArtworkFraming } from '../shared/scene.ts';
import type { ImageKind } from './api.ts';
import { h } from './dom.ts';
import type { AppState, Store } from './state.ts';

interface SliderSpec {
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  read(s: SceneSettings): number;
  write(s: SceneSettings, v: number): SceneSettings;
  format(v: number): string;
}

export type ImageFileHandler = (kind: ImageKind, file: File) => Promise<void>;
export type ImageRemoveHandler = (kind: ImageKind) => Promise<void>;

const IMAGE_ACCEPT = '.jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp';
const pct = (v: number): string => `${Math.round(v * 100)}%`;
const withFraming = (s: SceneSettings, f: Partial<ArtworkFraming>): SceneSettings => ({ ...s, framing: { ...s.framing, ...f } });
const withWave = (s: SceneSettings, w: Partial<WaveformStyle>): SceneSettings => ({ ...s, waveform: { ...s.waveform, ...w } });

const FRAMING_SLIDERS: readonly SliderSpec[] = [
  { label: 'Image zoom', min: LIMITS.zoom[0], max: LIMITS.zoom[1], step: 0.01, read: (s) => s.framing.zoom, write: (s, v) => withFraming(s, { zoom: v }), format: (v) => `${v.toFixed(2)}×` },
  { label: 'Move left/right', min: -1, max: 1, step: 0.01, read: (s) => s.framing.offsetX, write: (s, v) => withFraming(s, { offsetX: v }), format: (v) => v.toFixed(2) },
  { label: 'Move up/down', min: -1, max: 1, step: 0.01, read: (s) => s.framing.offsetY, write: (s, v) => withFraming(s, { offsetY: v }), format: (v) => v.toFixed(2) },
];

const LOOK_SLIDERS: readonly SliderSpec[] = [
  { label: 'Vignette', min: 0, max: 1, step: 0.01, read: (s) => s.vignette, write: (s, v) => ({ ...s, vignette: v }), format: pct },
  {
    label: 'Active waveform width',
    min: LIMITS.widthFraction[0],
    max: LIMITS.widthFraction[1],
    step: 0.01,
    read: (s) => s.waveform.widthFraction,
    write: (s, v) => withWave(s, { widthFraction: v }),
    format: pct,
  },
  { label: 'Height from bottom', min: LIMITS.positionFromBottom[0], max: LIMITS.positionFromBottom[1], step: 0.01, read: (s) => s.waveform.positionFromBottom, write: (s, v) => withWave(s, { positionFromBottom: v }), format: pct },
  { label: 'Line thickness', min: LIMITS.thickness[0], max: LIMITS.thickness[1], step: 1, read: (s) => s.waveform.thickness, write: (s, v) => withWave(s, { thickness: v }), format: (v) => `${v}px` },
  { label: 'Swing height', min: LIMITS.height[0], max: LIMITS.height[1], step: 0.005, read: (s) => s.waveform.height, write: (s, v) => withWave(s, { height: v }), format: pct },
];

const TRADEMARK_OPACITY_SLIDER: SliderSpec = {
  label: 'Trademark opacity',
  min: LIMITS.trademarkOpacity[0],
  max: LIMITS.trademarkOpacity[1],
  step: 0.01,
  read: (s) => s.trademarkOpacity,
  write: (s, v) => ({ ...s, trademarkOpacity: v }),
  format: pct,
};

interface ImageControls {
  readonly row: HTMLElement;
  readonly status: HTMLElement;
  readonly remove: HTMLButtonElement;
  readonly error: HTMLElement;
}

export class ScenePanel {
  private readonly syncers: Array<(s: AppState) => void> = [];
  private readonly framingBox: HTMLElement;
  private readonly controls: Record<ImageKind, ImageControls>;
  private readonly store: Store;
  private readonly onImageFile: ImageFileHandler;
  private readonly onImageRemove: ImageRemoveHandler;

  constructor(root: HTMLElement, store: Store, onImageFile: ImageFileHandler, onImageRemove: ImageRemoveHandler) {
    this.store = store;
    this.onImageFile = onImageFile;
    this.onImageRemove = onImageRemove;
    this.controls = {
      artwork: this.imageControls('artwork', 'Artwork'),
      trademark: this.imageControls('trademark', 'Trademark image'),
    };
    this.framingBox = h(
      'div',
      { class: 'framing' },
      ...FRAMING_SLIDERS.map((spec) => this.slider(spec)),
      h('button', { class: 'link', onclick: () => this.setScene((s) => ({ ...s, framing: DEFAULT_SCENE.framing })) }, 'Reset framing'),
      h('p', { class: 'hint' }, 'Tip: drag the preview to reposition the image.'),
    );
    const color = h('input', {
      type: 'color',
      'aria-label': 'Waveform color',
      value: store.state.scene.waveform.color,
      oninput: (e: Event) => this.setScene((s) => withWave(s, { color: (e.target as HTMLInputElement).value.toUpperCase() })),
    });
    this.syncers.push((s) => {
      if (document.activeElement !== color) color.value = s.scene.waveform.color.toLowerCase();
    });
    const bgButtons = (['black', 'green'] as const).map((bg) =>
      h('button', { class: 'seg-btn', 'data-bg': bg, onclick: () => this.setScene((s) => ({ ...s, background: bg })) }, bg === 'black' ? 'Black' : 'Chrome Green'),
    );
    this.syncers.push((s) => bgButtons.forEach((b) => b.classList.toggle('active', b.dataset.bg === s.scene.background)));

    root.replaceChildren(
      h('h2', {}, 'Scene options (9:16)'),
      h('div', { class: 'row' }, h('label', {}, 'Background'), h('div', { class: 'ab' }, ...bgButtons)),
      this.controls.artwork.row,
      this.controls.artwork.error,
      this.framingBox,
      ...LOOK_SLIDERS.map((spec) => this.slider(spec)),
      h('div', { class: 'row' }, h('label', {}, 'Waveform color'), color),
      this.textOverlay(),
      this.controls.trademark.row,
      this.controls.trademark.error,
      this.slider(TRADEMARK_OPACITY_SLIDER, 'trademark-opacity'),
      h(
        'button',
        {
          class: 'link',
          title: 'Resets background, vignette, framing, waveform and trademark opacity. Your text and images are kept.',
          onclick: () => this.setScene((s) => ({ ...DEFAULT_SCENE, text: s.text })),
        },
        'Reset scene options',
      ),
    );
    store.subscribe((s) => this.sync(s));
    this.sync(store.state);
  }

  /** Runs an image action and shows any error under that image's controls. */
  async runImage(kind: ImageKind, action: () => Promise<void>): Promise<void> {
    const box = this.controls[kind].error;
    box.textContent = '';
    try {
      await action();
    } catch (err) {
      box.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  private imageControls(kind: ImageKind, label: string): ImageControls {
    const input = h('input', {
      type: 'file',
      id: `${kind}-input`,
      accept: IMAGE_ACCEPT,
      hidden: true,
      onchange: (e: Event) => {
        const el = e.target as HTMLInputElement;
        const file = el.files?.[0];
        el.value = '';
        if (file) void this.runImage(kind, () => this.onImageFile(kind, file));
      },
    });
    const status = h('span', { class: 'hint', id: `${kind}-status` });
    const remove = h('button', { class: 'button small', id: `${kind}-remove`, onclick: () => void this.runImage(kind, () => this.onImageRemove(kind)) }, 'Remove');
    const row = h('div', { class: 'row wrap' }, h('label', {}, label), h('label', { class: 'button small' }, 'Upload / replace…', input), remove, status);
    return { row, status, remove, error: h('p', { class: 'error', role: 'alert' }) };
  }

  private textOverlay(): HTMLElement {
    const area = h('textarea', {
      id: 'overlay-text',
      rows: 3,
      maxlength: MAX_OVERLAY_TEXT_CHARS,
      placeholder: 'Shown at the top left. Leave empty for no text.',
      'aria-label': 'Text overlay',
      oninput: (e: Event) => this.setScene((s) => ({ ...s, text: sanitizeOverlayText((e.target as HTMLTextAreaElement).value) })),
    });
    this.syncers.push((s) => {
      if (document.activeElement !== area && area.value !== s.scene.text) area.value = s.scene.text;
    });
    return h('div', { class: 'row text-overlay' }, h('label', { for: 'overlay-text' }, 'Text overlay'), area);
  }

  private setScene(fn: (s: SceneSettings) => SceneSettings): void {
    this.store.update((s) => ({ scene: fn(s.scene) }));
  }

  private slider(spec: SliderSpec, id?: string): HTMLElement {
    const value = h('span', { class: 'value' });
    const input = h('input', {
      ...(id ? { id } : {}),
      type: 'range',
      min: spec.min,
      max: spec.max,
      step: spec.step,
      'aria-label': spec.label,
      oninput: (e: Event) => this.setScene((s) => spec.write(s, Number((e.target as HTMLInputElement).value))),
    });
    this.syncers.push((s) => {
      const v = spec.read(s.scene);
      if (document.activeElement !== input || Number(input.value) !== v) input.value = String(v);
      value.textContent = spec.format(v);
    });
    return h('div', { class: 'row' }, h('label', {}, spec.label), input, value);
  }

  private sync(state: AppState): void {
    for (const fn of this.syncers) fn(state);
    const art = state.project?.artwork;
    const mark = state.project?.trademark;
    this.controls.artwork.status.textContent = art ? `${art.width}×${art.height}` : 'None (using background colour)';
    this.controls.trademark.status.textContent = mark ? `${mark.width}×${mark.height}` : 'None';
    this.controls.artwork.remove.disabled = !art;
    this.controls.trademark.remove.disabled = !mark;
    this.framingBox.hidden = !art;
  }
}
