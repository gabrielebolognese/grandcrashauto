import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { CELL, RAMP } from '../../fx/textures';
import type { GameContext } from '../../game/contracts';
import { fxKit } from './Burst';
import { HF } from './config';
import type { FormId } from './types';

const TAU = Math.PI * 2;
const rr = (a: number, b: number) => a + Math.random() * (b - a);
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _col = new THREE.Color();
const LEAF = [[0.45, 0.62, 0.25], [0.72, 0.6, 0.2], [0.62, 0.38, 0.16], [0.35, 0.52, 0.22]] as const;

/**
 * H04 surprise: the world answers the forms. Gold: dust motes, leaves and gold sparks within 50 m drift slowly UP the
 * whole time he hovers (gravity forgets them). Blue: water and puddles under him ripple outward in rings. Violet:
 * small arcs crackle between him and the ground (E03 `arc`), many more while he transforms (the vortex is Vortex.ts).
 * Particles only (the fx pools: 0 extra draw calls); nothing on low quality.
 */
export class Answers {
  private goldAcc = 0;
  private rippleT = 0;
  private arcT = 1;

  constructor(private ctx: GameContext) {}

  /**
   * Per frame (real time). form = the form being shown (the transformation's target), transforming = the cinematic
   * runs, hover = he hovers (air, slow) or stands; at = his LOCAL centre; floor = the ground under him; water = the
   * surface under him or NaN.
   */
  update(realDt: number, form: FormId, transforming: boolean, hover: boolean, at: THREE.Vector3, floor: number, water: number): void {
    const q = this.ctx.quality;
    if (q.level === 'low' || form === 'base') return;
    const k = fxKit(this.ctx);
    if (!k) return;
    try {
      if (form === 'gold' && (hover || transforming)) this.gold(realDt, transforming, at, k.q);
      if (form === 'blue') this.blue(realDt, transforming, at, floor, water);
      if (form === 'violet') this.violet(realDt, transforming, at, floor);
    } catch (err) {
      reportError('[heroForms] world answers failed', err);
    }
  }

  private gold(dt: number, transforming: boolean, at: THREE.Vector3, quality: number): void {
    const k = fxKit(this.ctx)!;
    this.goldAcc += dt * HF.goldRate * quality * (transforming ? 1.8 : 1) * (this.ctx.quality.isMobile ? 0.5 : 1);
    const R = HF.goldR;
    const s = k.s;
    let n = 0;
    while (this.goldAcc >= 1 && n < 8) {
      this.goldAcc -= 1;
      n++;
      const a = rr(0, TAU);
      const r = R * Math.sqrt(rr(0.01, 1));
      const x = at.x + Math.cos(a) * r;
      const z = at.z + Math.sin(a) * r;
      const g = k.ground(x, z);
      const kind = Math.random();
      s.reset();
      s.x = x;
      s.y = g + rr(0.1, 1.6);
      s.z = z;
      // a lazy updraft that curls a little toward him
      s.vx = -Math.cos(a) * rr(0.1, 0.5) + rr(-0.3, 0.3);
      s.vy = rr(0.7, 2.1);
      s.vz = -Math.sin(a) * rr(0.1, 0.5) + rr(-0.3, 0.3);
      s.drag = 0.2;
      s.life = rr(3.5, 6);
      s.rot = rr(0, TAU);
      s.spin = rr(-1.5, 1.5);
      s.turb = 0.35;
      if (kind < 0.42) {
        s.size0 = s.size1 = rr(0.05, 0.12);
        s.cell = CELL.DUST;
        s.ramp = RAMP.SOLID;
        s.tint(0.85, 0.78, 0.6, 0.85);
        k.main.emit(s, k.time);
      } else if (kind < 0.74) {
        const c = LEAF[(Math.random() * LEAF.length) | 0];
        s.size0 = s.size1 = rr(0.12, 0.22);
        s.cell = CELL.LEAF;
        s.ramp = RAMP.SOLID;
        s.tint(c[0], c[1], c[2], 1);
        k.main.emit(s, k.time);
      } else {
        _col.setHex(HF.color[1]);
        s.size0 = rr(0.1, 0.2);
        s.size1 = 0.02;
        s.cell = CELL.GLOW;
        s.ramp = RAMP.SPARK;
        s.heat = 1.2;
        s.tint(_col.r, _col.g, _col.b, 0.9);
        k.glow.emit(s, k.time);
      }
    }
    if (n >= 8) this.goldAcc = 0;
  }

  private blue(dt: number, transforming: boolean, at: THREE.Vector3, floor: number, water: number): void {
    this.rippleT -= dt;
    if (this.rippleT > 0) return;
    this.rippleT = HF.rippleEvery * (transforming ? 0.45 : 1) * rr(0.8, 1.2);
    const env = this.ctx.env;
    let y = NaN;
    if (water === water && at.y - water < HF.rippleAgl && water >= floor - 0.5) y = water;
    else {
      const wet = env.weather?.wetness ?? 0;
      const puddle = env.puddleAt?.(at.x, at.z) ?? 0;
      if ((wet > 0.2 || puddle > 0.1) && at.y - floor < 14) y = floor;
    }
    if (y !== y) return;
    const k = fxKit(this.ctx)!;
    const s = k.s;
    const h = Math.max(0, at.y - y);
    const near = 1 - Math.min(1, h / HF.rippleAgl);
    for (let i = 0; i < 2; i++) {
      s.reset();
      s.x = at.x + rr(-0.6, 0.6);
      s.y = y + 0.05;
      s.z = at.z + rr(-0.6, 0.6);
      s.floor = y + 0.05;
      s.stretch = -1;
      s.cell = CELL.RING;
      s.ramp = RAMP.FOAM;
      s.size0 = 0.4;
      s.size1 = (6 + 8 * near) * (1 + 0.5 * i);
      s.life = rr(2, 2.8);
      s.delay = i * 0.28;
      s.rot = rr(0, TAU);
      s.tint(0.85, 0.95, 1, 0.55 + 0.35 * near);
      k.main.emit(s, k.time);
    }
  }

  private violet(dt: number, transforming: boolean, at: THREE.Vector3, floor: number): void {
    this.arcT -= dt;
    if (this.arcT > 0) return;
    const [a0, a1] = HF.arcEvery;
    this.arcT = transforming ? rr(0.1, 0.22) : rr(a0, a1);
    const S = this.ctx.features.stormstrike;
    if (!S?.arc) return;
    // from his body to a point around him: the ground at his feet, or the air beside him
    _a.set(at.x + rr(-0.3, 0.3), at.y + rr(-0.4, 0.7), at.z + rr(-0.3, 0.3));
    const ang = rr(0, TAU);
    const d = transforming ? rr(2, 6) : rr(1.5, 4);
    const down = Math.random() < 0.55 && at.y - floor < 8;
    _b.set(at.x + Math.cos(ang) * d, down ? floor + 0.05 : at.y + rr(-1.5, 1.5), at.z + Math.sin(ang) * d);
    try {
      S.arc(_a, _b, transforming ? 0.55 : 0.4, transforming ? 0.16 : 0.12);
    } catch {
      /* no bolt slot */
    }
  }
}
