import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { Held, Sfx } from '../Sfx';
import type { Listener, Vec3Like } from '../Voices';
import { CONFIG } from '../../config';

const SOUND = 343;
/** Semitones from the tonic (F major, F3 = 174.6 Hz). An original gallop: 4 bars × 4 beats × 2 eighths, -99 = rest. */
const ROOT = 174.61;
const MEL = [
  12, 14, 16, 17, 19, 21, 19, 16, 17, 16, 14, 12, 14, -99, 7, 9,
  10, 12, 14, 12, 10, 9, 7, 9, 10, 9, 7, 5, 4, -99, 7, -99,
  12, 14, 16, 17, 19, 21, 22, 21, 19, 17, 16, 14, 16, 17, 19, 16,
  17, 19, 21, 19, 17, 16, 14, 16, 12, -99, 7, -99, 12, -99, -99, -99,
];
/** Chords per bar (root semitone, third, fifth): I I V7 I / I IV V7 I. */
const CHORDS = [
  [0, 4, 7], [0, 4, 7], [7, 11, 14], [0, 4, 7],
  [0, 4, 7], [5, 9, 12], [7, 10, 14], [0, 4, 7],
];
const hz = (st: number) => (st <= -90 ? 0 : ROOT * Math.pow(2, st / 12));

interface Band {
  pos: THREE.Vector3;
  on: boolean;
  /** Next beat on the audio clock, beat counter. */
  next: number;
  beat: number;
  wheeze: number;
}

interface Engines {
  pos: THREE.Vector3;
  h: Held | null;
  f: AudioParam[];
  on: boolean;
  speed: number;
}

/**
 * T8-N03 · circus sound (IAudio.cineCircus): the band on the band stand (an original oom-pah gallop at 140 BPM, one
 * voice per beat scheduled ahead on the audio clock: tuba, cornet stabs, snare, the calliope melody), the wheezing
 * calliope alone once the band stand is wrecked (pitch and tempo slide down over 8 s as the bellows leak), the Globe's
 * bike engines (held), and the one-shots (cannon boom, rope snaps, canvas rips / flaps / collapse, the net, cymbals).
 * Distance-delayed (d / 343) like the other cine sounds.
 */
export class CircusSounds {
  private bands = new Map<string, Band>();
  private engines = new Map<string, Engines>();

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

  cannonBoom(p: Vec3Like, k: number): void {
    this.sfx.circusBoom(p, k, this.delay(p));
  }

  whoomp(p: Vec3Like, k: number): void {
    this.sfx.circusFx('whoomp', p, k);
  }

  canvasRip(p: Vec3Like, k: number): void {
    this.sfx.circusFx('rip', p, k);
  }

  canvasFlap(p: Vec3Like, k: number): void {
    this.sfx.circusFx('flap', p, k);
  }

  canvasWhoomp(p: Vec3Like, k: number): void {
    this.sfx.circusFx('collapse', p, k);
  }

  poleCrack(p: Vec3Like, k: number): void {
    this.sfx.circusFx('crack', p, k);
  }

  ropeSnap(p: Vec3Like): void {
    this.sfx.circusFx('snap', p, 0.8);
  }

  globeClang(p: Vec3Like, k: number): void {
    this.sfx.circusFx('clang', p, Math.min(1, k));
  }

  netBoing(p: Vec3Like, k: number): void {
    this.sfx.circusFx('boing', p, k);
  }

  cymbal(p: Vec3Like): void {
    this.sfx.circusFx('cymbal', p, 0.9);
  }

  drumRoll(p: Vec3Like, dur: number): void {
    this.sfx.circusRoll(p, dur);
  }

  /** The band of site `id` at pos (null = silent), wheeze 0 (playing) … 1 (the calliope alone, run down). */
  band(id: string, pos: Vec3Like | null, wheeze: number): void {
    let b = this.bands.get(id);
    if (!pos) {
      if (b) b.on = false;
      return;
    }
    if (!b) {
      b = { pos: new THREE.Vector3(), on: false, next: 0, beat: 0, wheeze: 0 };
      this.bands.set(id, b);
    }
    if (!b.on) {
      b.on = true;
      b.next = this.ac.currentTime + 0.1;
    }
    b.pos.set(pos.x, pos.y, pos.z);
    b.wheeze = wheeze;
  }

  /** The Globe's engines of `id` at pos (null = off), speed m/s (pitch). */
  globe(id: string, pos: Vec3Like | null, speed: number): void {
    let e = this.engines.get(id);
    if (!pos) {
      if (e?.h) {
        e.h.stop(0.4);
        e.h = null;
      }
      if (e) e.on = false;
      return;
    }
    if (!e) {
      e = { pos: new THREE.Vector3(), h: null, f: [], on: false, speed: 0 };
      this.engines.set(id, e);
    }
    e.on = true;
    e.pos.set(pos.x, pos.y, pos.z);
    e.speed = speed;
  }

  /** Real dt (Audio.update): schedule band beats ahead, keep the engines held and pitched. */
  update(_rdt: number): void {
    const now = this.ac.currentTime;
    const s = this.ctx.settings.values;
    const on = !s.muted && (CONFIG.features.circus as { sound?: { band?: boolean } } | undefined)?.sound?.band !== false;
    const cfg = (CONFIG.features.circus as { sound?: { bandLevel?: number; bpm?: number } } | undefined)?.sound;
    const level = cfg?.bandLevel ?? 0.55;
    const bpm = cfg?.bpm ?? 140;
    for (const b of this.bands.values()) {
      if (!b.on || !on) continue;
      // the calliope runs down: pitch and tempo slide to 55 %
      const p = 1 - 0.45 * b.wheeze;
      const beatS = 60 / bpm / p;
      if (b.next < now - 0.5) b.next = now + 0.05;
      while (b.next < now + 0.3) {
        const t = b.next + this.delay(b.pos);
        const i = b.beat % 32;
        const bar = Math.floor(b.beat / 4) % 8;
        const ch = CHORDS[bar];
        const beat = b.beat % 4;
        this.sfx.circusBeat(
          b.pos, t, beat, hz(ch[0] - 12), hz(ch[1] + 12), hz(ch[2] + 12), hz(MEL[(i * 2) % 64]), hz(MEL[(i * 2 + 1) % 64]),
          p, level * (b.wheeze > 0 ? 0.8 : 1), b.wheeze, b.wheeze > 0,
        );
        b.beat++;
        b.next += beatS;
      }
    }
    for (const e of this.engines.values()) {
      if (!e.on || !on) {
        if (e.h) {
          e.h.stop(0.4);
          e.h = null;
        }
        continue;
      }
      if (!e.h || e.h.dead) {
        const r = this.sfx.circusEngines(e.pos);
        e.h = r?.h ?? null;
        e.f = r?.f ?? [];
      }
      if (e.h) {
        e.h.pos.copy(e.pos);
        const f0 = 90 + Math.min(30, e.speed) * 6;
        for (let i = 0; i < e.f.length; i++) e.f[i].setTargetAtTime(f0 * (1 + i * 0.07) + Math.sin(now * (3 + i)) * 6, now, 0.08);
      }
    }
  }

  /** Floating origin: band / engine positions are refreshed by the feature every frame anyway. */
  shift(dx: number, dz: number): void {
    for (const b of this.bands.values()) {
      b.pos.x -= dx;
      b.pos.z -= dz;
    }
  }
}
