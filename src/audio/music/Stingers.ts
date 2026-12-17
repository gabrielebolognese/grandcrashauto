import type { MusicSynth } from './Instruments';

export type StingerKind = 'drop' | 'hit' | 'swell' | 'fanfare' | 'choir';
export const STINGER_KINDS: readonly StingerKind[] = ['drop', 'hit', 'swell', 'fanfare', 'choir'];

/** Seconds each stinger rings (the drop's silence-with-reverb starts after it). */
export const STINGER_LEN: Record<StingerKind, number> = { drop: 2.4, hit: 1.4, swell: 1.6, fanfare: 1.8, choir: 2.6 };

/**
 * F14 · stingers on the `hits` gain (never cut by the drop). `root` = the mood's tonic (MIDI, octave 3), `minor` picks
 * the chord colour. All at `t` on the AudioContext clock (call with ac.currentTime + a few ms for "now").
 *  - drop    the impact slam: timpani + brass chord + sub drop + cymbal wash + a taiko, timpani roll decaying after
 *  - hit     a big moment: brass stab + timpani + cymbal
 *  - swell   a director shot starts: reverse cymbal into a soft brass chord
 *  - fanfare a damage milestone: two brass calls (I → V → I), timpani
 *  - choir   the Apocalypse arrives: choir hit + timpani + sub drop + cymbal
 */
export function playStinger(s: MusicSynth, kind: StingerKind, t: number, root: number, minor: boolean, v = 1): void {
  const third = minor ? 3 : 4;
  const r = root;
  switch (kind) {
    case 'drop':
      s.taiko(t, v);
      s.timpani(t, r - 12, v);
      s.stab(t, [r, r + 7, r + 12 + third], v * 1.15, 0.9, s.hits, 0);
      s.subDrop(t, v, 1.8);
      s.cymbal(t, v, 2.2);
      s.roll(t + 0.12, 1.3, v * 0.8, false);
      s.timpani(t + 0.5, r - 5, v * 0.55);
      break;
    case 'hit':
      s.timpani(t, r - 12, v * 0.8);
      s.stab(t, [r, r + 7, r + 12 + third], v, 0.45, s.hits, 0);
      s.cymbal(t, v * 0.7, 1.2);
      break;
    case 'swell':
      s.cymbal(t, v * 0.6, 0.9, true);
      s.stab(t + 0.9, [r + 12, r + 19, r + 12 + third + 12], v * 0.55, 0.6, s.hits, 0);
      break;
    case 'fanfare':
      s.stab(t, [r + 12, r + 16, r + 19], v * 0.9, 0.22, s.hits, 0);
      s.stab(t + 0.27, [r + 14, r + 19, r + 23], v * 0.9, 0.22, s.hits, 0);
      s.stab(t + 0.54, [r + 12, r + 16, r + 24], v, 0.9, s.hits, 0);
      s.timpani(t + 0.54, r - 12, v * 0.7);
      s.cymbal(t + 0.54, v * 0.5, 1.3);
      break;
    case 'choir':
      s.cymbal(Math.max(0, t - 1), v * 0.7, 1, true);
      s.choir(t, [r + 12, r + 12 + third, r + 19], v, 2.4);
      s.timpani(t, r - 12, v);
      s.subDrop(t, v * 0.9, 2.2);
      s.cymbal(t, v * 0.8, 2.4);
      s.roll(t + 0.6, 1.6, v * 0.5, false);
      break;
  }
}
