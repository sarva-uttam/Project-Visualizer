// Host + guests with their voice settings.
import { HOST_ID, VOICE_PRESETS, newGuest, type GuestSpeaker, type HostSpeaker, type Speaker, type VoicePreset } from '../shared/speakers.ts';
import { unassignSpeaker } from '../shared/segments.ts';
import { h } from './dom.ts';
import { speakerColor, type AppState, type Store } from './state.ts';
import type { Player } from './player.ts';

const PRESET_LABELS: Record<VoicePreset, string> = { man: 'Man', woman: 'Woman', child: 'Child' };

export class SpeakersPanel {
  private key = '';
  private readonly root: HTMLElement;
  private readonly store: Store;
  private readonly player: Player;
  private readonly newId: () => string;

  constructor(root: HTMLElement, store: Store, player: Player, newId: () => string) {
    this.root = root;
    this.store = store;
    this.player = player;
    this.newId = newId;
    store.subscribe((s) => this.render(s));
    this.render(store.state);
  }

  private update(id: string, patch: Partial<HostSpeaker> | Partial<GuestSpeaker>): void {
    this.store.update((s) => ({ speakers: s.speakers.map((sp) => (sp.id === id ? ({ ...sp, ...patch } as Speaker) : sp)) }));
  }

  private render(state: AppState): void {
    const firstTurns = state.speakers.map((sp) => state.segments.find((s) => s.speakerId === sp.id)?.start ?? null);
    const key = JSON.stringify([state.speakers, state.render.analysis, firstTurns]);
    if (key === this.key) return;
    this.key = key;
    const guests = state.speakers.filter((s): s is GuestSpeaker => s.role === 'guest');
    this.root.replaceChildren(
      h('h2', {}, 'Speakers'),
      ...state.speakers.map((sp, i) => this.card(state, sp, firstTurns[i])),
      h(
        'button',
        {
          class: 'button',
          onclick: () => this.store.update((s) => ({ speakers: [...s.speakers, newGuest(this.newId(), guests.length + 1)] })),
        },
        '+ Add guest',
      ),
    );
  }

  private card(state: AppState, sp: Speaker, firstTurn: number | null): HTMLElement {
    const analysis = state.render.analysis.find((a) => a.speakerId === sp.id);
    const preview = h(
      'button',
      {
        class: 'button small',
        disabled: firstTurn === null,
        title: firstTurn === null ? 'Assign a turn to this speaker first' : 'Play this speaker’s first turn (processed)',
        onclick: () => {
          if (firstTurn === null) return;
          this.store.update({ listen: 'processed' });
          void this.player.setSource('processed').then(() => {
            this.player.seek(firstTurn);
            return this.player.play();
          });
        },
      },
      '▶ Hear',
    );
    const header = h(
      'div',
      { class: 'card-head' },
      h('span', { class: 'swatch', style: `background:${speakerColor(state.speakers, sp.id)}` }),
      h('input', {
        class: 'name',
        value: sp.name,
        'aria-label': 'Speaker name',
        maxlength: 80,
        onchange: (e: Event) => this.update(sp.id, { name: (e.target as HTMLInputElement).value.trim() || sp.name }),
      }),
      h('span', { class: 'role' }, sp.role === 'host' ? 'Host' : 'Guest'),
      preview,
    );
    const bypass = checkbox('Bypass (original voice)', sp.bypass, (v) => this.update(sp.id, { bypass: v }));
    if (sp.role === 'host') {
      return h(
        'div',
        { class: `card ${sp.bypass ? 'bypassed' : ''}`, 'data-speaker': sp.id },
        header,
        checkbox('Broadcast preset (EQ · compression · de-ess)', sp.broadcast, (v) => this.update(sp.id, { broadcast: v })),
        bypass,
      );
    }
    const intensityLabel = h('span', { class: 'value' }, `${Math.round(sp.intensity * 100)}%`);
    const shift = analysis?.shift;
    const info = analysis
      ? h(
          'p',
          { class: 'hint' },
          analysis.detectedF0 ? `Detected pitch ≈ ${Math.round(analysis.detectedF0)} Hz. ` : 'No pitch detected yet. ',
          shift && analysis.processed
            ? `Change: ${shift.pitchSemitones >= 0 ? '+' : ''}${shift.pitchSemitones.toFixed(1)} semitones, formants ×${shift.formantRatio.toFixed(2)}`
            : 'Unprocessed.',
        )
      : null;
    return h(
      'div',
      { class: `card ${sp.bypass ? 'bypassed' : ''}`, 'data-speaker': sp.id },
      header,
      h(
        'div',
        { class: 'row' },
        h('label', {}, 'Voice'),
        h(
          'select',
          { 'aria-label': 'Voice preset', onchange: (e: Event) => this.update(sp.id, { preset: (e.target as HTMLSelectElement).value as VoicePreset }) },
          ...VOICE_PRESETS.map((p) => h('option', { value: p, selected: p === sp.preset }, PRESET_LABELS[p])),
        ),
      ),
      h(
        'div',
        { class: 'row' },
        h('label', {}, 'Intensity'),
        h('input', {
          type: 'range',
          min: 0,
          max: 100,
          step: 5,
          value: Math.round(sp.intensity * 100),
          'aria-label': 'Intensity',
          oninput: (e: Event) => (intensityLabel.textContent = `${(e.target as HTMLInputElement).value}%`),
          onchange: (e: Event) => this.update(sp.id, { intensity: Number((e.target as HTMLInputElement).value) / 100 }),
        }),
        intensityLabel,
      ),
      bypass,
      info,
      sp.id === HOST_ID
        ? null
        : h(
            'button',
            {
              class: 'link danger',
              onclick: () =>
                this.store.update((s) => ({
                  speakers: s.speakers.filter((x) => x.id !== sp.id),
                  segments: unassignSpeaker(s.segments, sp.id),
                  markSpeakerId: s.markSpeakerId === sp.id ? HOST_ID : s.markSpeakerId,
                })),
            },
            'Remove guest',
          ),
    );
  }
}

export function checkbox(label: string, checked: boolean, onChange: (value: boolean) => void): HTMLElement {
  return h(
    'label',
    { class: 'check' },
    h('input', { type: 'checkbox', checked, onchange: (e: Event) => onChange((e.target as HTMLInputElement).checked) }),
    label,
  );
}
