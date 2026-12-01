// Speakers: a label (name + role) for each person in the conversation. Turns
// on the timeline point at a speaker. The audio itself is never changed.
export interface HostSpeaker {
  readonly id: 'host';
  readonly role: 'host';
  readonly name: string;
}

export interface GuestSpeaker {
  readonly id: string;
  readonly role: 'guest';
  readonly name: string;
}

export type Speaker = HostSpeaker | GuestSpeaker;

export const HOST_ID = 'host';

export function defaultSpeakers(): Speaker[] {
  return [
    { id: HOST_ID, role: 'host', name: 'Host' },
    { id: 'guest-1', role: 'guest', name: 'Guest 1' },
  ];
}

export function newGuest(id: string, index: number): GuestSpeaker {
  return { id, role: 'guest', name: `Guest ${index}` };
}

/**
 * Validates untrusted speaker data (e.g. from an HTTP request). Fields from
 * older versions (voice preset, intensity, bypass, broadcast) are accepted and
 * dropped, so data saved before voice processing was removed still loads.
 */
export function parseSpeakers(input: unknown): Speaker[] {
  if (!Array.isArray(input)) throw new Error('speakers must be an array');
  const speakers = input.map((raw, i): Speaker => {
    const s = raw as Record<string, unknown>;
    const name = typeof s?.name === 'string' ? s.name.slice(0, 80) : '';
    if (typeof s?.id !== 'string') throw new Error(`speaker ${i} is malformed`);
    if (s.role === 'host') return { id: HOST_ID, role: 'host', name };
    if (s.role !== 'guest') throw new Error(`speaker ${i} has unknown role`);
    return { id: s.id, role: 'guest', name };
  });
  if (speakers.filter((s) => s.role === 'host').length !== 1) throw new Error('exactly one host is required');
  return speakers;
}
