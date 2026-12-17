import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { Held, Sfx } from '../Sfx';
import type { Listener, Vec3Like } from '../Voices';
import { CONFIG } from '../../config';

const SOUND = 343;
/** B♭3. An original 16-bar march in B♭ major (4 phrases × 4 bars × 8 eighths; -99 = rest). */
const ROOT = 233.08;
const R = -99;
const MEL = [
  7, R, 7, 9, 11, R, 12, R, 14, R, 12, 11, 9, R, 7, R, 5, R, 5, 7, 9, R, 11, R, 12, R, R, R, 7, R, R, R,
  7, R, 7, 9, 11, R, 12, 14, 16, R, 14, 12, 11, R, 9, R, 12, R, 11, 9, 7, R, 5, R, 4, R, 5, R, 7, R, R, R,
  19, R, 17, R, 16, R, 14, R, 12, R, 14, 16, 17, R, R, R, 16, R, 14, R, 12, R, 11, R, 9, R, 11, 12, 14, R, R, R,
  19, R, 19, 17, 16, R, 14, 12, 11, R, 12, 14, 16, R, 17, R, 19, R, 16, R, 14, R, 11, R, 12, R, R, R, 0, R, R, R,
];
const I = [0, 4, 7], IV = [5, 9, 12], V = [7, 11, 14];
const CHORDS = [I, V, IV, I, I, V, I, V, IV, I, V, I, I, V, V, I];
const hz = (st: number) => (st <= -90 ? 0 : ROOT * Math.pow(2, st / 12));

/** Sections, in the order of Sfx.paradeBeat's gains. */
export const BAND_SECTIONS = ['snare', 'bass', 'cymbal', 'tuba', 'trumpet', 'trombone', 'glock', 'whistle'] as const;
export type BandSection = (typeof BAND_SECTIONS)[number];

interface Band {
  pos: THREE.Vector3;
  on: boolean;
  next: number;
  beat: number;
  gains: Float32Array;
  jit: Float32Array;
  /** Tempo wander (1 = steady) once the drums are gone. */
  wander: number;
  solo: number;
}

interface Hiss {
  pos: THREE.Vector3;
  size: number;
  p: number;
  h: { h: Held; f: AudioParam; g: AudioParam } | null;
  on: boolean;
}

/**
 * T8-N02 · parade sound (IAudio.cineParade): the marching band (an original B♭ march at 112 BPM scheduled one beat
 * ahead on the audio clock, every section's gain = its living players; without drums the others drift out of time;
 * the last player alive plays alone), held hole hisses (pitch from hole size × pressure), and the one-shots (pops,
 * Puff's bang, flaps, rope snaps, the gasp, confetti cannons, the volcano). Distance-delayed (d / 343).
 */
export class ParadeSounds {
  private bands = new Map<string, Band>();
  private hisses = new Map<string, Hiss>();

  constructor(
    private readonly ctx: GameContext,
    private readonly ac: AudioContext,
    private readonly sfx: Sfx,
    private readonly listener: Listener,
  ) {}

  private delay(p: Vec3Like): number {
    const L = this.listener.pos;
    const dx = p.x - L.x, dy = p.y - L.y, dz = p.z - L.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz) / SOUND;
  }

  fx(kind: Parameters<Sfx['paradeFx']>[0], p: Vec3Like, k: number): void {
    this.sfx.paradeFx(kind, p, k, kind === 'pop' || kind === 'bigpop' || kind === 'cannon' ? this.delay(p) : 0);
  }

  /**
   * The band `id` at pos (null = silent). gains: living share per section (BAND_SECTIONS order, 0..1). solo ≥ 0 = the
   * index of the section whose last player plays alone.
   */
  band(id: string, pos: Vec3Like | null, gains: ArrayLike<number>, solo: number): void {
    let b = this.bands.get(id);
    if (!pos) {
      if (b) b.on = false;
      return;
    }
    if (!b) {
      b = { pos: new THREE.Vector3(), on: false, next: 0, beat: 0, gains: new Float32Array(8), jit: new Float32Array(8), wander: 1, solo: -1 };
      this.bands.set(id, b);
    }
    if (!b.on) {
      b.on = true;
      b.next = this.ac.currentTime + 0.1;
    }
    b.pos.set(pos.x, pos.y, pos.z);
    for (let i = 0; i < 8; i++) b.gains[i] = gains[i] ?? 0;
    b.solo = solo;
  }

  /** A balloon's holes hiss at pos: size = Σ hole size, p = pressure (0 = stop). */
  hiss(id: string, pos: Vec3Like | null, size: number, p: number): void {
    let h = this.hisses.get(id);
    if (!pos || size <= 0 || p <= 0.02) {
      if (h) h.on = false;
      return;
    }
    if (!h) {
      h = { pos: new THREE.Vector3(), size: 0, p: 0, h: null, on: false };
      this.hisses.set(id, h);
    }
    h.on = true;
    h.pos.set(pos.x, pos.y, pos.z);
    h.size = size;
    h.p = p;
  }

  update(_rdt: number): void {
    const now = this.ac.currentTime;
    const s = this.ctx.settings.values;
    const cfg = (CONFIG.features.parade as { band?: { bpm?: number; level?: number; hear?: number } } | undefined)?.band;
    const bpm = cfg?.bpm ?? 112;
    const level = cfg?.level ?? 0.6;
    const hear = cfg?.hear ?? 600;
    for (const b of this.bands.values()) {
      if (!b.on || s.muted) continue;
      const g = b.gains;
      let alive = 0;
      for (let i = 0; i < 8; i++) alive += g[i];
      if (alive <= 0) continue;
      const drums = g[0] + g[1] > 0;
      if (!drums) b.wander += (Math.random() - 0.5) * 0.04 + (1 - b.wander) * 0.02;
      else b.wander = 1;
      b.wander = Math.max(0.92, Math.min(1.08, b.wander));
      const solo = b.solo >= 0;
      const beatS = (60 / bpm) * b.wander * (solo ? 1.18 : 1);
      if (b.next < now - 0.5) b.next = now + 0.05;
      while (b.next < now + 0.3) {
        const t = b.next + this.delay(b.pos);
        const bar = Math.floor(b.beat / 4) % 16;
        const beat = b.beat % 4;
        const i8 = (bar * 8 + beat * 2) % 128;
        const ch = CHORDS[bar];
        for (let k = 0; k < 8; k++) b.jit[k] = drums ? 0 : (Math.random() - 0.5) * 0.16 * beatS;
        const bass = beat === 0 ? hz(ch[0] - 24) : hz(ch[2] - 24);
        let m1 = hz(MEL[i8]), m2 = hz(MEL[i8 + 1]);
        // a lone player keeps the tune going on whatever they hold
        if (solo && b.solo !== 4 && b.solo !== 6) {
          if (b.solo === 3) {
            m1 = beat % 2 === 0 ? hz(MEL[i8] - 12) : 0;
            m2 = 0;
          }
        }
        const phrase = bar % 4 === 0 && beat === 0;
        this.sfx.paradeBeat(
          b.pos, t, beatS, beat, m1, m2, bass, hz(ch[0] - 12), hz(ch[1] - 12), hz(ch[2] - 12), g, b.jit,
          phrase, bar % 4 === 3 && beat >= 2, level * (solo ? 1.4 : 1), hear + 50,
        );
        b.beat++;
        b.next += beatS;
      }
    }
    for (const h of this.hisses.values()) {
      if (!h.on || s.muted) {
        if (h.h) {
          h.h.h.stop(0.5);
          h.h = null;
        }
        continue;
      }
      if (!h.h || h.h.h.dead) h.h = this.sfx.paradeHiss(h.pos);
      if (h.h) {
        h.h.h.pos.copy(h.pos);
        const f = 1400 + 4200 * Math.min(1, h.p) - 600 * Math.min(1, h.size);
        h.h.f.setTargetAtTime(Math.max(500, f), now, 0.1);
        h.h.g.setTargetAtTime(Math.min(0.5, 0.12 + 0.35 * Math.min(1, h.size)) * Math.min(1, h.p * 2), now, 0.1);
      }
    }
  }

  shift(dx: number, dz: number): void {
    for (const b of this.bands.values()) {
      b.pos.x -= dx;
      b.pos.z -= dz;
    }
    for (const h of this.hisses.values()) {
      h.pos.x -= dx;
      h.pos.z -= dz;
    }
  }

  state(): Record<string, unknown> {
    let bands = 0, hisses = 0;
    for (const b of this.bands.values()) if (b.on) bands++;
    for (const h of this.hisses.values()) if (h.h) hisses++;
    return { bands, hisses };
  }

  stopAll(): void {
    for (const b of this.bands.values()) b.on = false;
    for (const h of this.hisses.values()) {
      h.on = false;
      h.h?.h.stop(0.2);
      h.h = null;
    }
  }
}
