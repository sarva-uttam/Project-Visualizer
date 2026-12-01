// MP4 export with progress, cancel and clear error reporting.
import { api, type ExportJob } from './api.ts';
import { errorMessage, h } from './dom.ts';
import type { AppState, Store } from './state.ts';

const POLL_MS = 400;

export class ExportPanel {
  private job: ExportJob | null = null;
  private error: string | null = null;
  private timer: number | null = null;
  private readonly button: HTMLButtonElement;
  private readonly cancel: HTMLButtonElement;
  private readonly bar: HTMLProgressElement;
  private readonly status: HTMLElement;
  private readonly link: HTMLAnchorElement;
  private readonly errorBox: HTMLElement;
  private readonly store: Store;

  constructor(root: HTMLElement, store: Store) {
    this.store = store;
    this.button = h('button', { class: 'button primary', id: 'export-btn', onclick: () => void this.start() }, 'Export MP4');
    this.cancel = h('button', { class: 'button', id: 'export-cancel', onclick: () => void this.stop() }, 'Cancel');
    this.bar = h('progress', { id: 'export-progress', max: 1, value: 0 });
    this.status = h('p', { class: 'hint', id: 'export-status' });
    this.link = h('a', { class: 'button primary', id: 'export-download' }, 'Download MP4');
    this.errorBox = h('p', { class: 'error', id: 'export-error', role: 'alert' });
    root.replaceChildren(
      h('h2', {}, 'Export'),
      h('p', { class: 'hint' }, '1080 × 1920 · 30 fps · H.264 + AAC. Uses the processed audio and the exact preview composition.'),
      h('div', { class: 'row' }, this.button, this.cancel),
      this.bar,
      this.status,
      this.link,
      this.errorBox,
    );
    store.subscribe((s) => this.paint(s));
    this.paint(store.state);
  }

  private get active(): boolean {
    return this.job?.status === 'running' || this.job?.status === 'encoding';
  }

  private async start(): Promise<void> {
    const state = this.store.state;
    if (!state.project || state.render.version === null) return;
    this.error = null;
    try {
      this.job = await api.startExport(state.project.id, state.render.version, state.scene);
      this.poll();
    } catch (err) {
      this.error = errorMessage(err);
    }
    this.paint(this.store.state);
  }

  private async stop(): Promise<void> {
    if (!this.job) return;
    try {
      this.job = await api.cancelExport(this.job.id);
    } catch (err) {
      this.error = errorMessage(err);
    }
    this.paint(this.store.state);
  }

  private poll(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(async () => {
      if (!this.job) return;
      try {
        this.job = await api.exportStatus(this.job.id);
      } catch (err) {
        // e.g. the local server was restarted: forget the job so Export works again.
        this.job = null;
        this.error = `Lost track of the export (${errorMessage(err)}). Please export again.`;
      }
      this.paint(this.store.state);
      if (this.active) this.poll();
    }, POLL_MS);
  }

  private paint(state: AppState): void {
    const job = this.job;
    const renderBusy = state.render.status === 'pending';
    const renderBroken = state.render.status === 'error';
    this.button.disabled = !state.project || this.active || renderBusy || renderBroken || state.render.version === null;
    this.button.title = renderBusy ? 'Waiting for voice processing to finish…' : '';
    this.cancel.hidden = !this.active;
    this.bar.hidden = !job || job.status === 'cancelled';
    this.bar.value = job ? job.framesDone / Math.max(1, job.totalFrames) : 0;
    this.link.hidden = job?.status !== 'done';
    if (job?.status === 'done') {
      this.link.href = api.exportFileUrl(job.id);
      this.link.download = job.downloadName;
    }
    this.status.textContent = job ? statusText(job) : renderBusy ? 'Processing voices — export unlocks when done.' : '';
    const failure = job?.status === 'failed' ? job.error : null;
    this.errorBox.textContent = this.error ?? (failure ? `Export failed: ${failure}` : '');
  }
}

function statusText(job: ExportJob): string {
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
