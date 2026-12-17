import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { Sfx } from '../Sfx';
import type { Listener, Vec3Like } from '../Voices';

const SOUND = 343;
/** A4 = 440: an original 2-bar hook in A minor → F → C → G (16ths, semitones from A3, -99 = rest). */
const ROOT = 220;
const R = -99;
const HOOK = [
  12, R, 15, R, 19, R, 15, 17, R, 15, 12, R, 10, R, 12, R,
  12, R, 15, R, 19, R, 22, R, 19, R, 17, 15, R, 12, R, R,
];
const CH = [[0, 3, 7], [-4, 0, 3], [3, 7, 10], [-2, 2, 5]];
const _gp = { x: 0, y: 0, z: 0 };
const hz = (st: number) => (st <= -90 ? 0 : ROOT * Math.pow(2, st / 12));

interface Stage {
  pos: THREE.Vector3;
  on: boolean;
  next: number;
  step: number;
  /** Bars between drops. */
  every: number;
  forceDrop: boolean;
}

/**
 * T8-N05 · the colour festival's groove (IAudio.cineFestival): one original 124 BPM four-on-the-floor loop per stage,
 * scheduled a 16th at a time 0.3 s ahead on the audio clock, positioned at the stage (distance-delayed). Every
 * `every` bars the drop (a riser through the bar before, then a sub boom). `drop(id)` forces it at the next bar.
 */
export class FestivalSounds {
  private stages = new Map<string, Stage>();
  bpm = 124;
  level = 0.7;

  constructor(private readonly ctx: GameContext, private readonly ac: AudioContext, private readonly sfx: Sfx, private readonly listener: Listener) {}

  private delay(p: Vec3Like): number {
    const L = this.listener.pos;
    const dx = p.x - L.x, dy = p.y - L.y, dz = p.z - L.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz) / SOUND;
  }

  /** Start / move / stop (pos null) the groove of stage `id`. */
  stage(id: string, pos: Vec3Like | null, every = 8): void {
    let s = this.stages.get(id);
    if (!pos) {
      if (s) s.on = false;
      return;
    }
    if (!s) {
      s = { pos: new THREE.Vector3(), on: false, next: 0, step: 0, every, forceDrop: false };
      this.stages.set(id, s);
    }
    if (!s.on) {
      s.on = true;
      s.step = 0;
      s.next = this.ac.currentTime + 0.1;
    }
    s.every = Math.max(2, every);
    s.pos.set(pos.x, pos.y, pos.z);
  }

  /** The drop at the next bar line. */
  drop(id: string): void {
    const s = this.stages.get(id);
    if (s) s.forceDrop = true;
  }

  update(_rdt: number): void {
    const now = this.ac.currentTime;
    if (this.ctx.settings.values.muted) return;
    const q = 60 / this.bpm / 4;
    for (const s of this.stages.values()) {
      if (!s.on) continue;
      if (s.next < now - 0.5) s.next = now + 0.05;
      while (s.next < now + 0.3) {
        const t = s.next + this.delay(s.pos);
        const bar = Math.floor(s.step / 16);
        const s16 = s.step % 16;
        if (s.forceDrop && s16 === 0) {
          s.forceDrop = false;
          s.step = (Math.floor(bar / s.every) + 1) * s.every * 16; // jump to the next drop bar
        }
        const b = Math.floor(s.step / 16);
        const k = s.step % 16;
        const dropBar = b > 0 && b % s.every === 0;
        const before = (b + 1) % s.every === 0;
        const ch = CH[b % 4];
        const hook = hz(HOOK[(b % 2) * 16 + k]);
        const bass = hz(ch[0] - 24);
        this.sfx.festivalStep(s.pos, t, q, k, before ? 0 : hook, bass,
          [hz(ch[0] - 12), hz(ch[1] - 12), hz(ch[2] - 12)], dropBar && k === 0, before ? k / 15 : 0, this.level, 900);
        s.step++;
        s.next += q;
      }
    }
  }

  /**
   * T8-N05-b · the giggle layer: `n` people laughing around (x, y, z) within `spread` m over `over` s (powder clouds,
   * the drop, a car through the dancers). Capped with the vocal voices, so asking for many is safe.
   */
  giggles(x: number, y: number, z: number, n: number, spread = 8, over = 1.6, gain = 1): void {
    if (this.ctx.settings.values.muted) return;
    const m = Math.max(1, Math.min(8, Math.round(n)));
    for (let k = 0; k < m; k++) {
      _gp.x = x + (Math.random() - 0.5) * 2 * spread;
      _gp.y = y + 1.5;
      _gp.z = z + (Math.random() - 0.5) * 2 * spread;
      this.sfx.giggle(_gp, 3 + Math.random() * 4, (k / m) * over + Math.random() * 0.25, gain * (0.7 + Math.random() * 0.5));
    }
  }

  shift(dx: number, dz: number): void {
    for (const s of this.stages.values()) {
      s.pos.x -= dx;
      s.pos.z -= dz;
    }
  }

  state(): Record<string, unknown> {
    let on = 0;
    for (const s of this.stages.values()) if (s.on) on++;
    return { stages: on };
  }

  stopAll(): void {
    for (const s of this.stages.values()) s.on = false;
  }
}
