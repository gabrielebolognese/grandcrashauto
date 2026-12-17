import { defineFeatureConfig } from '../../game/features';

/**
 * F14 · Dynamic music: CONFIG.features.music (live in ?debug; read at use time). Volume lives in core Settings
 * (`musicVolume`, Settings → Audio → Music); on/off + the mood lock in the feature save (src/features/music).
 */
export const MUSIC = defineFeatureConfig('music', {
  enabled: true,
  /** Overall music level before the bus (× Settings music volume × CONFIG.audio.busGain.music). */
  level: 0.8,
  /** Scheduler lookahead on the AudioContext clock (s) and how often the signals are read (s). */
  lookahead: 0.25,
  signalEvery: 0.25,
  /** Intensity smoothing (s): rise toward a hotter signal / fall back to calm. */
  attack: 2,
  release: 12,
  /** Tempo: bpm = lerp(mood calm bpm, mood action bpm, level / 3) × tempo. */
  tempo: 1,
  /** Calm when nothing happened for this long (s) and you idle / walk / cruise slower than calmKmh. */
  calmAfter: 30,
  calmKmh: 80,
  /** Explosions remembered for level 3 (s), weapon fire (s), hero fights (s). */
  blastMemory: 10,
  fireMemory: 4,
  fightMemory: 6,
  /** Tension: car faster than this (km/h), plane lower than lowAgl (m) at more than lowSpeed (m/s). */
  fastKmh: 230,
  lowAgl: 120,
  lowSpeed: 90,
  /** The drop: arms when a predicted impact is ≤ dropBars away, cuts to silence dropLead s before it, gives up
   *  dropGrace s after the predicted time; the calm theme comes back calmBars after the stinger. */
  dropBars: 4,
  dropLead: 0.45,
  dropGrace: 1.5,
  calmBars: 2,
  /** Silence after the drop: signals are ignored this long (s) so the calm theme can come back. */
  afterHold: 9,
  /** Big moments (F03 'bigMoment' / CineMix hit) answered with a short musical hit when score > hitScore. */
  hitScore: 1.6,
  hitGap: 2.5,
  /** Building collapses → taiko hits on the next beats (queue cap). */
  taikoMax: 8,
  /** Victory lap: damage tallied in `victoryWindow` s above `victoryDollars` → a triumphant calm theme once. */
  victoryDollars: 50e6,
  victoryWindow: 30,
  /** Engine-rpm duck (−4 dB) above this rpmNorm while driving. */
  rpmDuck: 0.82,
  /** State ducks. */
  paused: 0.5,
  garage: 0.7,
  /** Oscillators alive at most (desktop / phone). Notes over the cap are skipped (lowest priority first). */
  maxOsc: 24,
  maxOscPhone: 12,
  /** Echo send (desktop only): the music's own small delay "room" (never the world reverb). */
  echo: 0.22,
  /** Layer gains (× level crossfades). */
  layers: { pad: 0.2, lead: 0.26, bass: 0.34, perc: 0.22, ost: 0.16, drums: 0.5, brass: 0.2 },
  /** Stingers. */
  stinger: 0.9,
});
