/**
 * F14 · moods: scales, progressions and patterns as small arrays. Degrees are scale steps (0 = tonic); a chord is
 * built on the bar's degree; motifs are degrees relative to the bar's chord root (R = rest), 2 bars × 16 steps.
 */

export type MoodId = 'coastal' | 'wild' | 'eerie' | 'mythic' | 'absurd' | 'neon' | 'epic' | 'war' | 'festival';
export const MOOD_IDS: readonly MoodId[] = ['coastal', 'wild', 'eerie', 'mythic', 'absurd', 'neon', 'epic', 'war', 'festival'];

export type PadKind = 'warm' | 'glass' | 'choir' | 'gated';
export type LeadKind = 'bell' | 'pluck' | 'glass' | 'horn' | 'toy' | 'arp';
export type KitKind = 'pop' | 'toms' | 'low' | 'bouncy' | 'synth' | 'epic' | 'war' | 'house';

export const R = -99;

export interface Mood {
  id: MoodId;
  label: string;
  /** MIDI note of the tonic (octave 3: the pad sits here, lead +24, bass −12). */
  root: number;
  scale: readonly number[];
  /** Chord root degree per bar. */
  prog: readonly number[];
  /** 'triad' = d, d+2, d+4 · 'fifths' = d, d+4, d+7 (open). */
  voicing: 'triad' | 'fifths';
  /** bpm at level 0 and at level 3. */
  bpm: readonly [number, number];
  pad: PadKind;
  lead: LeadKind;
  kit: KitKind;
  /** 32 steps (2 bars), degrees from the chord root, R = rest. 'arp' leads ignore it. */
  motif: readonly number[];
  /** 16 steps: 0 rest, 1 root, 5 fifth, 8 octave. */
  bass: readonly number[];
  /** Lead octave offset (semitones above the pad). */
  leadOct: number;
}

export const MAJOR = [0, 2, 4, 5, 7, 9, 11] as const;
const MIXO = [0, 2, 4, 5, 7, 9, 10] as const;
const AEOLIAN = [0, 2, 3, 5, 7, 8, 10] as const;
const WHOLE = [0, 2, 4, 6, 8, 10] as const;

export const MOODS: Record<MoodId, Mood> = {
  coastal: {
    id: 'coastal', label: 'Coastal pop', root: 48, scale: MAJOR, prog: [0, 4, 5, 3], voicing: 'triad', bpm: [92, 122],
    pad: 'warm', lead: 'bell', kit: 'pop', leadOct: 24,
    motif: [4, R, R, 2, R, R, 0, R, 2, R, 4, R, 5, R, 4, R, 2, R, R, 0, R, R, -1, R, 0, R, R, R, R, R, R, R],
    bass: [1, 0, 0, 1, 0, 0, 5, 0, 1, 0, 0, 1, 0, 0, 8, 0],
  },
  wild: {
    id: 'wild', label: 'Wild open fifths', root: 50, scale: MIXO, prog: [0, 6, 3, 0], voicing: 'fifths', bpm: [84, 116],
    pad: 'warm', lead: 'pluck', kit: 'toms', leadOct: 12,
    motif: [0, R, 4, R, 7, R, 9, R, 7, R, 4, R, 2, R, 4, R, 0, R, 4, R, 7, R, 11, R, 9, R, 7, R, 4, R, R, R],
    bass: [1, 0, 0, 0, 0, 0, 1, 0, 5, 0, 0, 0, 1, 0, 0, 0],
  },
  eerie: {
    id: 'eerie', label: 'Eerie whole-tone', root: 57, scale: WHOLE, prog: [0, 1, 0, 5], voicing: 'triad', bpm: [72, 110],
    pad: 'glass', lead: 'glass', kit: 'low', leadOct: 24,
    motif: [0, R, R, R, R, R, 3, R, R, R, R, R, 2, R, R, R, R, R, 5, R, R, R, R, R, 4, R, R, R, R, R, 1, R],
    bass: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5, 0, 0, 0],
  },
  mythic: {
    id: 'mythic', label: 'Mythic modal', root: 50, scale: AEOLIAN, prog: [0, 5, 6, 0], voicing: 'fifths', bpm: [76, 118],
    pad: 'choir', lead: 'horn', kit: 'low', leadOct: 12,
    motif: [0, R, R, R, R, R, R, R, 4, R, R, R, 3, R, 2, R, 0, R, R, R, R, R, R, R, -1, R, R, R, 0, R, R, R],
    bass: [1, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 5, 0],
  },
  absurd: {
    id: 'absurd', label: 'Absurd bounce', root: 53, scale: MAJOR, prog: [0, 3, 4, 0], voicing: 'triad', bpm: [96, 128],
    pad: 'warm', lead: 'toy', kit: 'bouncy', leadOct: 24,
    motif: [7, R, 9, R, 7, R, 4, R, 5, R, 4, R, 2, R, R, R, 4, R, 5, R, 4, R, 2, R, 0, R, 2, R, 4, R, R, R],
    bass: [1, 0, 0, 0, 5, 0, 0, 0, 1, 0, 0, 0, 5, 0, 0, 0],
  },
  neon: {
    id: 'neon', label: 'Neon synthwave', root: 45, scale: AEOLIAN, prog: [0, 5, 2, 6], voicing: 'triad', bpm: [96, 124],
    pad: 'gated', lead: 'arp', kit: 'synth', leadOct: 24,
    motif: [],
    bass: [1, 0, 8, 0, 1, 0, 8, 0, 1, 0, 8, 0, 1, 0, 8, 0],
  },
  epic: {
    id: 'epic', label: 'Epic action', root: 50, scale: AEOLIAN, prog: [0, 5, 3, 4], voicing: 'triad', bpm: [120, 128],
    pad: 'choir', lead: 'horn', kit: 'epic', leadOct: 12,
    motif: [0, R, R, R, R, R, R, R, R, R, 2, R, 4, R, R, R, 3, R, R, R, R, R, 2, R, R, R, R, R, 1, R, R, R],
    bass: [1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 5, 0],
  },
  // T8-N12 · Clash: war drums (taiko + timpani), low brass calls, the choir on the charge; 96 → 132 bpm
  war: {
    id: 'war', label: 'War drums', root: 45, scale: AEOLIAN, prog: [0, 5, 6, 0], voicing: 'fifths', bpm: [96, 132],
    pad: 'choir', lead: 'horn', kit: 'war', leadOct: 12,
    motif: [0, R, R, R, 0, R, 2, R, 3, R, R, R, 2, R, 0, R, 4, R, R, R, 3, R, 2, R, 0, R, R, R, R, R, R, R],
    bass: [1, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 0, 5, 0, 0, 0],
  },
  // T8-N11-b · Bassquake heard from 1.5–3 km: the soundtrack falls in with the festival (four on the floor, off-beat
  // open hats, the gated pad pumping, an arp in the festival's minor key); 124 → 128 bpm = the PA's tempo at full tilt
  festival: {
    id: 'festival', label: 'Festival house', root: 45, scale: AEOLIAN, prog: [0, 5, 3, 4], voicing: 'triad', bpm: [124, 128],
    pad: 'gated', lead: 'arp', kit: 'house', leadOct: 24,
    motif: [],
    bass: [0, 0, 8, 0, 0, 0, 8, 0, 0, 0, 8, 0, 0, 0, 8, 1],
  },
};

/** The victory lap: the calm theme once in a triumphant major (horn fanfare over the mood's own drums). */
export const VICTORY_MOTIF = [0, R, R, 0, 2, R, R, R, 4, R, R, R, 7, R, R, R, 7, R, R, R, 5, R, 4, R, 7, R, R, R, R, R, R, R];
export const VICTORY_PROG = [0, 3, 4, 0];

/** W03 biome `ambience.music` strings → mood (unknown strings fall back to the W02 ring). */
export const BIOME_MOOD: Record<string, MoodId> = {
  'sunny-boulevard': 'coastal',
  pastoral: 'wild',
  woodland: 'wild',
  'alpine-air': 'wild',
  'red-horizon': 'wild',
  'violet-dream': 'eerie',
  'ossuary-drone': 'eerie',
  'titan-hymn': 'mythic',
  'brutal-drone': 'mythic',
  tempest: 'mythic',
  'sugar-waltz': 'absurd',
  'tiny-world': 'absurd',
  candy: 'absurd',
  'neon-drive': 'neon',
};

/** W02 rings 0..4 → mood. */
export const RING_MOOD: readonly MoodId[] = ['coastal', 'wild', 'eerie', 'mythic', 'absurd'];

export const mtof = (m: number): number => 440 * Math.pow(2, (m - 69) / 12);

/** MIDI note of scale degree `d` (any integer) above `root`. */
export function degree(root: number, scale: readonly number[], d: number): number {
  const n = scale.length;
  const o = Math.floor(d / n);
  return root + 12 * o + scale[d - o * n];
}
