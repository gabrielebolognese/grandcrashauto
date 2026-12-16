import type { SfxBank } from '../bakes';
import type { Sfx } from '../Sfx';
import type { Voice } from '../Voices';

/**
 * F11 slice 3 · the non-diegetic hits of F06's chaos levels (F14 music may take the stinger over later: its spec's
 * "F06 Apocalypse entry (choir hit)"). Each is ONE pooled Voice (auto-freed when its sources end), centred: the
 * stinger through the sfx bus with a big reverb send, the alert dry on the ui bus like a phone.
 */

const rnd = (a: number, b: number) => a + Math.random() * (b - a);

/** A filtered burst from one of the shared noise buffers (loops, random offset). */
function burst(ac: AudioContext, v: Voice, out: AudioNode, buf: AudioBuffer | null, t: number, type: BiquadFilterType, f0: number, f1: number, q: number, amp: number, attack: number, tau: number): void {
  if (!buf) return;
  const s = ac.createBufferSource();
  s.buffer = buf;
  s.loop = true;
  const f = v.add(ac.createBiquadFilter());
  f.type = type;
  f.Q.value = q;
  f.frequency.setValueAtTime(f0, t);
  if (f1 !== f0) f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + tau * 2);
  const g = v.add(ac.createGain());
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(amp, t + attack);
  g.gain.setTargetAtTime(0, t + attack, tau);
  s.connect(f);
  f.connect(g);
  g.connect(out);
  v.src(s, t, t + attack + tau * 7, Math.random() * Math.max(0, buf.duration - 1));
}

/** An enveloped oscillator with a pitch glide (timpani heads, the sub drop). */
function tone(ac: AudioContext, v: Voice, out: AudioNode, t: number, type: OscillatorType, f0: number, f1: number, glide: number, amp: number, attack: number, tau: number): void {
  const o = ac.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(f0, t);
  if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(5, f1), t + glide);
  const g = v.add(ac.createGain());
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(amp, t + attack);
  g.gain.setTargetAtTime(0, t + attack, tau);
  o.connect(g);
  g.connect(out);
  v.src(o, t, t + attack + tau * 7);
}

/**
 * The apocalypse entry: noise rushing up into the hit (`lead` s), then a D-minor choir hit ("ah" closing to "oh"),
 * a low brass blat, two timpani heads, a sub drop that falls through the floor and a cymbal wash.
 * Returns the hit time (ctx s), -1 when the voice cap refused it.
 */
export function apocalypseStinger(ac: AudioContext, sfx: Sfx, bank: SfxBank, level: number, lead = 1.25): number {
  const v = sfx.voice('sfx', 9, null, { send: 0.55 });
  if (!v) return -1;
  const t0 = ac.currentTime + 0.02;
  const hit = t0 + Math.max(0, lead);
  const out = v.out;
  const end = hit + 3.4;

  // 1 · the reverse swell
  const pink = bank.pink;
  if (pink && lead > 0.2) {
    const s = ac.createBufferSource();
    s.buffer = pink;
    s.loop = true;
    const bp = v.add(ac.createBiquadFilter());
    bp.type = 'bandpass';
    bp.Q.value = 1.1;
    bp.frequency.setValueAtTime(220, t0);
    bp.frequency.exponentialRampToValueAtTime(2800, hit);
    const g = v.add(ac.createGain());
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(level * 0.55, hit - 0.015);
    g.gain.linearRampToValueAtTime(0, hit + 0.01);
    s.connect(bp);
    bp.connect(g);
    g.connect(out);
    v.src(s, t0, hit + 0.05, Math.random() * Math.max(0, pink.duration - lead - 0.3));
  }

  // 2 · the choir: saws on D minor (+ the root an octave down) through three vowel formants
  const voices = v.add(ac.createGain());
  voices.gain.value = 0.22;
  const vib = ac.createOscillator();
  vib.frequency.value = 5.2;
  const vibG = v.add(ac.createGain());
  vibG.gain.value = 13; // cents
  vib.connect(vibG);
  v.src(vib, hit - 0.01, end);
  for (const f of [73.42, 146.83, 174.61, 220, 293.66, 349.23]) {
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.value = f;
    o.detune.value = rnd(-9, 9);
    vibG.connect(o.detune);
    o.connect(voices);
    v.src(o, hit - 0.01, end);
  }
  const choir = v.add(ac.createGain());
  const cg = choir.gain;
  cg.setValueAtTime(0, hit - 0.01);
  cg.linearRampToValueAtTime(level, hit + 0.025);
  cg.setTargetAtTime(level * 0.42, hit + 0.025, 0.22);
  cg.setTargetAtTime(0, hit + 1.2, 0.55);
  // [f 'ah', f 'oh', Q, gain]: high-Q bands lose level, so each gets make-up gain
  const FORM: readonly (readonly [number, number, number, number])[] = [
    [780, 520, 7, 3.2],
    [1180, 860, 9, 1.8],
    [2550, 2450, 11, 0.8],
  ];
  for (const [fa, fb, q, gg] of FORM) {
    const bp = v.add(ac.createBiquadFilter());
    bp.type = 'bandpass';
    bp.Q.value = q;
    bp.frequency.setValueAtTime(fa, hit);
    bp.frequency.linearRampToValueAtTime(fb, hit + 1.4);
    const g = v.add(ac.createGain());
    g.gain.value = gg;
    voices.connect(bp);
    bp.connect(g);
    g.connect(choir);
  }
  choir.connect(out);

  // 3 · low brass: D2 / A2 / D3 saws, the lowpass opening like a horn section's blat
  const bl = v.add(ac.createBiquadFilter());
  bl.type = 'lowpass';
  bl.Q.value = 1.4;
  bl.frequency.setValueAtTime(160, hit - 0.01);
  bl.frequency.exponentialRampToValueAtTime(1900, hit + 0.09);
  bl.frequency.exponentialRampToValueAtTime(420, hit + 1.6);
  const bg = v.add(ac.createGain());
  bg.gain.setValueAtTime(0, hit - 0.01);
  bg.gain.linearRampToValueAtTime(level * 0.45, hit + 0.06);
  bg.gain.setTargetAtTime(0, hit + 0.5, 0.6);
  for (const f of [73.42, 110, 146.83]) {
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.value = f;
    o.detune.value = rnd(-6, 6);
    o.connect(bl);
    v.src(o, hit - 0.01, end);
  }
  bl.connect(bg);
  bg.connect(out);

  // 4 · timpani (two heads) + the mallet's thud, 5 · the sub drop, 6 · a cymbal wash
  tone(ac, v, out, hit, 'sine', 96, 62, 0.35, level * 0.9, 0.004, 0.75);
  tone(ac, v, out, hit, 'sine', 146, 96, 0.3, level * 0.32, 0.004, 0.4);
  burst(ac, v, out, bank.brown, hit, 'lowpass', 700, 220, 0.7, level * 0.6, 0.002, 0.22);
  tone(ac, v, out, hit, 'sine', 58, 24, 2.6, level * 0.8, 0.012, 0.95);
  burst(ac, v, out, bank.white, hit + 0.01, 'highpass', 4800, 4800, 0.7, level * 0.16, 0.004, 1.25);
  return hit;
}

/** The emergency-alert tone: three pulses of a harsh two-tone (a whole tone apart: it beats) under F06's banner. */
export function alertTone(ac: AudioContext, sfx: Sfx, level: number): boolean {
  const v = sfx.voice('ui', 8, null);
  if (!v) return false;
  const t = ac.currentTime + 0.02;
  const g = v.add(ac.createGain());
  const p = g.gain;
  p.setValueAtTime(0, t);
  for (let k = 0; k < 3; k++) {
    const a = t + k * 1.1;
    p.setValueAtTime(0, a);
    p.linearRampToValueAtTime(level, a + 0.012);
    p.setValueAtTime(level, a + 0.86);
    p.linearRampToValueAtTime(0, a + 0.9);
  }
  for (const f of [1040, 1170]) {
    const o = ac.createOscillator();
    o.type = 'triangle';
    o.frequency.value = f;
    o.connect(g);
    v.src(o, t, t + 3.3);
  }
  g.connect(v.out);
  return true;
}
