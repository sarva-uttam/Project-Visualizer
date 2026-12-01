// Canvas controls: background, artwork + framing, vignette, waveform style.
// Built once; controls are kept in sync with state without being rebuilt so
// sliders keep working while you drag them.
import { DEFAULT_SCENE, LIMITS, type SceneSettings, type WaveformStyle, type ArtworkFraming } from '../shared/scene.ts';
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
  { label: 'Waveform width', min: LIMITS.widthFraction[0], max: LIMITS.widthFraction[1], step: 0.01, read: (s) => s.waveform.widthFraction, write: (s, v) => withWave(s, { widthFraction: v }), format: pct },
  { label: 'Height from bottom', min: LIMITS.positionFromBottom[0], max: LIMITS.positionFromBottom[1], step: 0.01, read: (s) => s.waveform.positionFromBottom, write: (s, v) => withWave(s, { positionFromBottom: v }), format: pct },
  { label: 'Line thickness', min: LIMITS.thickness[0], max: LIMITS.thickness[1], step: 1, read: (s) => s.waveform.thickness, write: (s, v) => withWave(s, { thickness: v }), format: (v) => `${v}px` },
  { label: 'Swing height', min: LIMITS.height[0], max: LIMITS.height[1], step: 0.005, read: (s) => s.waveform.height, write: (s, v) => withWave(s, { height: v }), format: pct },
];

export class ScenePanel {
  private readonly syncers: Array<(s: AppState) => void> = [];
  private readonly framingBox: HTMLElement;
  private readonly artworkStatus: HTMLElement;
  private readonly artworkError: HTMLElement;

  private readonly store: Store;
  private readonly onArtworkFile: (file: File) => Promise<void>;
  private readonly onArtworkRemove: () => Promise<void>;

  constructor(
    root: HTMLElement,
    store: Store,
    onArtworkFile: (file: File) => Promise<void>,
    onArtworkRemove: () => Promise<void>,
  ) {
    this.store = store;
    this.onArtworkFile = onArtworkFile;
    this.onArtworkRemove = onArtworkRemove;
    this.artworkStatus = h('span', { class: 'hint', id: 'artwork-status' });
    this.artworkError = h('p', { class: 'error', role: 'alert' });
    const fileInput = h('input', {
      type: 'file',
      id: 'artwork-input',
      accept: '.jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp',
      hidden: true,
      onchange: (e: Event) => {
        const input = e.target as HTMLInputElement;
        const file = input.files?.[0];
        input.value = '';
        if (file) void this.runArtwork(() => this.onArtworkFile(file));
      },
    });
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
      h('h2', {}, 'Canvas (9:16)'),
      h('div', { class: 'row' }, h('label', {}, 'Background'), h('div', { class: 'ab' }, ...bgButtons)),
      h(
        'div',
        { class: 'row wrap' },
        h('label', {}, 'Artwork'),
        h('label', { class: 'button small' }, 'Upload / replace…', fileInput),
        h('button', { class: 'button small', id: 'artwork-remove', onclick: () => void this.runArtwork(this.onArtworkRemove) }, 'Remove'),
        this.artworkStatus,
      ),
      this.artworkError,
      this.framingBox,
      ...LOOK_SLIDERS.map((spec) => this.slider(spec)),
      h('div', { class: 'row' }, h('label', {}, 'Waveform color'), color),
      h('button', { class: 'link', onclick: () => this.setScene(() => DEFAULT_SCENE) }, 'Reset canvas settings'),
    );
    store.subscribe((s) => this.sync(s));
    this.sync(store.state);
  }

  /** Runs an artwork action and shows any error under the artwork controls. */
  async runArtwork(action: () => Promise<void>): Promise<void> {
    this.artworkError.textContent = '';
    try {
      await action();
    } catch (err) {
      this.artworkError.textContent = err instanceof Error ? err.message : String(err);
    }
  }

  private setScene(fn: (s: SceneSettings) => SceneSettings): void {
    this.store.update((s) => ({ scene: fn(s.scene) }));
  }

  private slider(spec: SliderSpec): HTMLElement {
    const value = h('span', { class: 'value' });
    const input = h('input', {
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
    this.artworkStatus.textContent = art ? `${art.width}×${art.height}` : 'None (using background colour)';
    this.framingBox.hidden = !art;
  }
}
