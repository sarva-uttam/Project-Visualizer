// MP4 export with progress, cancel and clear error reporting. Works with
// either engine (local server or in-browser).
import { errorMessage, h } from './dom.ts';
import type { AppState, Store } from './state.ts';
import type { Engine, ExportHandle, ExportUpdate } from './engine/types.ts';

export class ExportPanel {
  private job: ExportUpdate | null = null;
  private handle: ExportHandle | null = null;
  private error: string | null = null;
  private unsupported: string | null = null;
  private readonly button: HTMLButtonElement;
  private readonly cancel: HTMLButtonElement;
  private readonly bar: HTMLProgressElement;
  private readonly status: HTMLElement;
  private readonly link: HTMLAnchorElement;
  private readonly errorBox: HTMLElement;
  private readonly store: Store;
  private readonly engine: Engine;

  constructor(root: HTMLElement, store: Store, engine: Engine) {
    this.store = store;
    this.engine = engine;
    this.button = h('button', { class: 'button primary', id: 'export-btn', onclick: () => void this.start() }, 'Export MP4');
    this.cancel = h('button', { class: 'button', id: 'export-cancel', onclick: () => void this.stop() }, 'Cancel');
    this.bar = h('progress', { id: 'export-progress', max: 1, value: 0 });
    this.status = h('p', { class: 'hint', id: 'export-status' });
    this.link = h('a', { class: 'button primary', id: 'export-download' }, 'Download MP4');
    this.errorBox = h('p', { class: 'error', id: 'export-error', role: 'alert' });
    root.replaceChildren(
      h('h2', {}, 'Export'),
      h('p', { class: 'hint' }, '1080 × 1920 · 30 fps · H.264 + AAC. Uses your MP3’s audio and the exact preview composition.'),
      h('div', { class: 'row' }, this.button, this.cancel),
      this.bar,
      this.status,
      this.link,
      this.errorBox,
    );
    store.subscribe((s, prev) => {
      if (s.project !== prev.project) void this.checkSupport();
      this.paint(s);
    });
    this.paint(store.state);
  }

  private async checkSupport(): Promise<void> {
    this.unsupported = await this.engine.exportSupport().catch((err: unknown) => errorMessage(err));
    this.paint(this.store.state);
  }

  private get active(): boolean {
    return this.job?.status === 'running' || this.job?.status === 'encoding';
  }

  private async start(): Promise<void> {
    const state = this.store.state;
    if (!state.project) return;
    this.error = null;
    try {
      this.handle = await this.engine.startExport(state.scene, (update) => {
        this.job = update;
        this.paint(this.store.state);
      });
    } catch (err) {
      this.error = errorMessage(err);
    }
    this.paint(this.store.state);
  }

  private async stop(): Promise<void> {
    try {
      await this.handle?.cancel();
    } catch (err) {
      this.error = errorMessage(err);
    }
    this.paint(this.store.state);
  }

  private paint(state: AppState): void {
    const job = this.job;
    this.button.disabled = !state.project || this.active || this.unsupported !== null;
    this.cancel.hidden = !this.active;
    this.bar.hidden = !job || job.status === 'cancelled';
    this.bar.value = job ? job.framesDone / Math.max(1, job.totalFrames) : 0;
    this.link.hidden = job?.status !== 'done' || !job.downloadUrl;
    if (job?.status === 'done' && job.downloadUrl) {
      this.link.href = job.downloadUrl;
      this.link.download = job.downloadName;
    }
    this.status.textContent = job ? statusText(job) : '';
    const failure = job?.status === 'failed' ? job.error : null;
    this.errorBox.textContent = this.unsupported ?? this.error ?? (failure ? `Export failed: ${failure}` : '');
  }
}

function statusText(job: ExportUpdate): string {
  const pctDone = Math.round((job.framesDone / Math.max(1, job.totalFrames)) * 100);
  switch (job.status) {
    case 'running':
      return `Rendering frame ${job.framesDone} of ${job.totalFrames} (${pctDone}%)`;
    case 'encoding':
      return 'Finishing the MP4…';
    case 'done':
      return 'Done. Your MP4 is ready.';
    case 'cancelled':
      return 'Export cancelled. No file was kept.';
    case 'failed':
      return '';
  }
}
