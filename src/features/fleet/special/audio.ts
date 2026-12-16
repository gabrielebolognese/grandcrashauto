import type { GameContext } from '../../../game/contracts';

/**
 * V02 · WebAudio fallbacks for the vehicle specials (siren wail, ice-cream jingle, water hiss, electric whine), played
 * through the game's own AudioContext and sfx bus (volume settings apply). Silent until the audio runs.
 * TODO(F11): F11 may voice 'fleet.siren' itself; these stay as the fallback.
 */

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

export function audioOut(ctx: GameContext): { ac: AudioContext; dest: AudioNode } | null {
  const a = ctx.audio as unknown as AudioInternals;
  const ac = a?.ac;
  const dest = a?.mixer?.buses?.sfx?.input;
  if (!ac || !dest || ac.state !== 'running') return null;
  return { ac, dest };
}

let noise: AudioBuffer | null = null;
/** 2 s of white noise (shared). */
export function noiseBuffer(ac: AudioContext): AudioBuffer {
  if (noise && noise.sampleRate === ac.sampleRate) return noise;
  const len = Math.floor(ac.sampleRate * 2);
  const b = ac.createBuffer(1, len, ac.sampleRate);
  const d = b.getChannelData(0);
  let seed = 4242;
  for (let i = 0; i < len; i++) {
    seed = (seed * 16807) % 2147483647;
    d[i] = (seed / 2147483647) * 2 - 1;
  }
  noise = b;
  return b;
}

/** Smoothly move an AudioParam (skips tiny changes, so per-frame calls don't flood the timeline). */
export function glide(p: AudioParam, v: number, ac: AudioContext, tc = 0.05, eps = 0.004): void {
  if (Math.abs(p.value - v) < eps * Math.max(1, Math.abs(v))) return;
  p.setTargetAtTime(v, ac.currentTime, tc);
}
