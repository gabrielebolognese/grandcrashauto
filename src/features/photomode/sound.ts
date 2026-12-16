import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

let noise: AudioBuffer | null = null;

function out(ctx: GameContext): { ac: AudioContext; dest: AudioNode } | null {
  const a = ctx.audio as unknown as AudioInternals;
  const ac = a?.ac;
  const dest = a?.mixer?.buses?.sfx?.input;
  if (!ac || !dest || ac.state !== 'running') return null;
  return { ac, dest };
}

function noiseBuf(ac: AudioContext): AudioBuffer {
  if (noise && noise.sampleRate === ac.sampleRate) return noise;
  const len = Math.floor(ac.sampleRate * 0.5);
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

function click(ac: AudioContext, dest: AudioNode, t: number, freq: number, dur: number, gain: number): void {
  const src = ac.createBufferSource();
  src.buffer = noiseBuf(ac);
  const bp = ac.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = freq;
  bp.Q.value = 1.4;
  const g = ac.createGain();
  g.gain.setValueAtTime(gain, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  src.connect(bp).connect(g).connect(dest);
  src.start(t, Math.random() * 0.3, dur + 0.02);
}

/** G15: a mechanical shutter (mirror slap + curtain), through the game's sfx bus. */
export function shutterSound(ctx: GameContext): void {
  const o = out(ctx);
  if (!o) return;
  const t = o.ac.currentTime + 0.005;
  click(o.ac, o.dest, t, 2600, 0.05, 0.55);
  click(o.ac, o.dest, t + 0.075, 1700, 0.07, 0.45);
}

/** G15: the bullet-time sweep's deep whoosh (rises and falls over `seconds`). */
export function sweepSound(ctx: GameContext, seconds: number): void {
  const o = out(ctx);
  if (!o) return;
  const { ac, dest } = o;
  const t = ac.currentTime + 0.01;
  const src = ac.createBufferSource();
  src.buffer = noiseBuf(ac);
  src.loop = true;
  const lp = ac.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(180, t);
  lp.frequency.linearRampToValueAtTime(900, t + seconds * 0.5);
  lp.frequency.linearRampToValueAtTime(160, t + seconds);
  const g = ac.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.5, t + 0.4);
  g.gain.setValueAtTime(0.5, t + seconds - 0.6);
  g.gain.exponentialRampToValueAtTime(0.0001, t + seconds);
  src.connect(lp).connect(g).connect(dest);
  src.start(t);
  src.stop(t + seconds + 0.05);
}
