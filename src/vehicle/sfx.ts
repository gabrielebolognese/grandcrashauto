import type { GameContext } from '../game/contracts';

/**
 * Tiny WebAudio one-shots for Damage 2.0 (T6 · V05) on the sfx bus (the audio module's mixer, duck-typed like
 * Tyres.ts): a panel slamming its frame, metal tearing, a wheel ripping off, the engine catching fire. Silent until
 * the audio context runs. Owner: src/vehicle.
 */

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

let noise: AudioBuffer | null = null;
function noiseBuffer(ac: AudioContext): AudioBuffer {
  if (noise && noise.sampleRate === ac.sampleRate) return noise;
  const len = Math.floor(ac.sampleRate * 1.5);
  const b = ac.createBuffer(1, len, ac.sampleRate);
  const d = b.getChannelData(0);
  let seed = 7741;
  for (let i = 0; i < len; i++) {
    seed = (seed * 16807) % 2147483647;
    d[i] = (seed / 2147483647) * 2 - 1;
  }
  noise = b;
  return b;
}

function out(ctx: GameContext): { ac: AudioContext; dest: AudioNode } | null {
  const a = ctx.audio as unknown as AudioInternals;
  const ac = a?.ac;
  const dest = a?.mixer?.buses?.sfx?.input;
  if (!ac || !dest || ac.state !== 'running') return null;
  return { ac, dest };
}

/** A sheet-metal clunk (a sprung door / hood banging its frame). k 0..1. */
export function sfxClunk(ctx: GameContext, k: number): void {
  const o = out(ctx);
  if (!o) return;
  const { ac, dest } = o;
  const t = ac.currentTime;
  const vol = 0.18 + 0.4 * Math.min(1, Math.max(0, k));
  const osc = ac.createOscillator();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(140 + Math.random() * 60, t);
  osc.frequency.exponentialRampToValueAtTime(60, t + 0.12);
  const g = ac.createGain();
  g.gain.setValueAtTime(vol, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
  osc.connect(g).connect(dest);
  osc.start(t);
  osc.stop(t + 0.18);
  const n = ac.createBufferSource();
  n.buffer = noiseBuffer(ac);
  const bp = ac.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = 900 + Math.random() * 600;
  bp.Q.value = 1.2;
  const ng = ac.createGain();
  ng.gain.setValueAtTime(vol * 0.6, t);
  ng.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
  n.connect(bp).connect(ng).connect(dest);
  n.start(t, Math.random());
  n.stop(t + 0.1);
}

/** Metal tearing: a screech sweeping down + a crunch (a panel or a wheel ripped off). */
export function sfxTear(ctx: GameContext, k = 1): void {
  const o = out(ctx);
  if (!o) return;
  const { ac, dest } = o;
  const t = ac.currentTime;
  const vol = 0.25 + 0.35 * Math.min(1, Math.max(0, k));
  const osc = ac.createOscillator();
  osc.type = 'sawtooth';
  osc.frequency.setValueAtTime(1500 + Math.random() * 500, t);
  osc.frequency.exponentialRampToValueAtTime(220, t + 0.35);
  const bp = ac.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = 1800;
  bp.Q.value = 3;
  const g = ac.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(vol * 0.5, t + 0.02);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.4);
  osc.connect(bp).connect(g).connect(dest);
  osc.start(t);
  osc.stop(t + 0.42);
  const n = ac.createBufferSource();
  n.buffer = noiseBuffer(ac);
  const lp = ac.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = 2200;
  const ng = ac.createGain();
  ng.gain.setValueAtTime(vol, t);
  ng.gain.exponentialRampToValueAtTime(0.001, t + 0.22);
  n.connect(lp).connect(ng).connect(dest);
  n.start(t, Math.random());
  n.stop(t + 0.25);
}

/** A whoomph (the engine bay catching fire / a fuel trail lighting). */
export function sfxWhoomph(ctx: GameContext, k = 1): void {
  const o = out(ctx);
  if (!o) return;
  const { ac, dest } = o;
  const t = ac.currentTime;
  const vol = 0.3 + 0.4 * Math.min(1, Math.max(0, k));
  const n = ac.createBufferSource();
  n.buffer = noiseBuffer(ac);
  const lp = ac.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.setValueAtTime(180, t);
  lp.frequency.exponentialRampToValueAtTime(1400, t + 0.25);
  lp.frequency.exponentialRampToValueAtTime(300, t + 0.9);
  const g = ac.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(vol, t + 0.12);
  g.gain.exponentialRampToValueAtTime(0.001, t + 1.0);
  n.connect(lp).connect(g).connect(dest);
  n.start(t, Math.random() * 0.4);
  n.stop(t + 1.05);
}
