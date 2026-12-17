import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import '../../terrain/api';

/**
 * B09-b · FUMAROLES BREATHE. The scatter fumaroles (`volcanic.fumarole`) within 220 m of the camera (≤ 12, listed every
 * 1.5 s through `terrain.scatterNear`) puff steam out of their vent mouths in turn: each breathes on its own slow
 * rhythm (a hash phase), now and then a big CHUFF. Smash one (car, blast, bullet: the default shatter still plays,
 * through `terrain.scatterIntercept`) and it blows out: a roaring steam geyser climbing 25–40 m for 6 s, scalding
 * whatever stands in it (D01 'fire' hits) — the vent was holding back the pressure.
 */

const MODEL = 'volcanic.fumarole';
const MAX_NEAR = 12;
const GEYSERS = 4;

interface Geyser {
  on: boolean;
  x: number;
  y: number;
  z: number;
  t: number;
  puffT: number;
  hitT: number;
  scale: number;
}

const _p = new THREE.Vector3();

export class Fumaroles {
  private readonly near: number[] = [];
  private nearN = 0;
  private listT = 0;
  private puffT = 0;
  private turn = 0;
  private clock = 0;
  private hooked = false;
  private readonly geysers: Geyser[] = [];
  private unsub: (() => void) | null = null;
  puffs = 0;
  blown = 0;

  constructor(private readonly ctx: GameContext) {
    for (let i = 0; i < GEYSERS; i++) this.geysers.push({ on: false, x: 0, y: 0, z: 0, t: 0, puffT: 0, hitT: 0, scale: 1 });
    this.unsub = ctx.events.on('originShift', (e) => {
      for (const g of this.geysers) {
        g.x -= e.delta.x;
        g.z -= e.delta.z;
      }
      // the vent list is LOCAL: list again next frame
      this.nearN = 0;
      this.listT = 0;
    });
  }

  /** Hook the fumarole breaks (once the terrain exists). */
  init(): void {
    const T = this.ctx.terrain;
    if (!T?.scatterIntercept) return;
    this.hooked = !!T.scatterIntercept(MODEL, (b) => {
      this.blowOut(b.x, b.y + 0.9 * b.sy, b.z, b.scale);
      return false; // the default shatter plays too
    });
  }

  /** A fumarole blows out at a LOCAL point: the steam geyser. */
  blowOut(x: number, y: number, z: number, scale = 1): boolean {
    // the same vent twice (our blast + the interceptor): one geyser
    for (const q of this.geysers) if (q.on && q.t < 1.5 && (q.x - x) ** 2 + (q.z - z) ** 2 < 9) return false;
    let g = this.geysers.find((q) => !q.on);
    if (!g) {
      g = this.geysers[0];
      for (const q of this.geysers) if (q.t > g.t) g = q;
    }
    g.on = true;
    g.x = x;
    g.y = y;
    g.z = z;
    g.t = 0;
    g.puffT = 0;
    g.hitT = 0;
    g.scale = Math.max(0.8, Math.min(2, scale));
    this.blown++;
    _p.set(x, y + 1, z);
    this.ctx.fx.steam?.(_p, 6 * g.scale);
    this.ctx.fx.dust?.(_p, 1.2);
    this.ctx.events.emit('vibrate', { pattern: [30, 20, 60] });
    return true;
  }

  update(dt: number, active: boolean): void {
    if (dt <= 0) return;
    this.clock += dt;
    const ctx = this.ctx;
    const fx = ctx.fx;
    // geysers
    for (const g of this.geysers) {
      if (!g.on) continue;
      g.t += dt;
      if (g.t > 6.5) {
        g.on = false;
        continue;
      }
      const k = g.t < 0.4 ? g.t / 0.4 : 1 - Math.max(0, (g.t - 4) / 2.5);
      g.puffT -= dt;
      if (g.puffT <= 0 && fx.steam) {
        g.puffT = 0.12;
        const hgt = (4 + Math.random() * 30) * k * g.scale;
        _p.set(g.x + (Math.random() - 0.5) * 1.5, g.y + hgt, g.z + (Math.random() - 0.5) * 1.5);
        fx.steam(_p, (2.2 + hgt * 0.12) * g.scale);
        _p.set(g.x, g.y + 0.8, g.z);
        fx.steam(_p, 2.5 * g.scale * k);
      }
      g.hitT -= dt;
      if (g.hitT <= 0 && k > 0.3) {
        g.hitT = 0.5;
        _p.set(g.x, g.y + 4, g.z);
        try {
          ctx.damage?.apply({ position: _p, radius: 4 * g.scale, impulse: 120 * k, kind: 'fire', source: 'volcanoes.fumarole', noDedupe: true });
        } catch (err) {
          reportError('[volcanoes] geyser hit failed', err);
        }
      }
    }
    if (!active || !fx.steam) {
      this.nearN = 0;
      return;
    }
    const T = ctx.terrain;
    this.listT -= dt;
    if (this.listT <= 0 && T?.scatterNear) {
      this.listT = 1.5;
      try {
        this.nearN = T.scatterNear(MODEL, ctx.engine.camera.position, 220, this.near, MAX_NEAR);
      } catch (err) {
        reportError('[volcanoes] fumarole list failed', err);
        this.nearN = 0;
        this.listT = 10;
      }
    }
    if (!this.nearN) return;
    // one vent every 0.18 s in turn (a fumarole of 12 breathes every ~2 s), each on its own rhythm
    this.puffT -= dt;
    if (this.puffT > 0) return;
    this.puffT = 0.18;
    this.turn = (this.turn + 1) % this.nearN;
    const o = this.turn * 5;
    const N = this.near;
    const x = N[o];
    const y = N[o + 1];
    const z = N[o + 2];
    const yaw = N[o + 3];
    const s = N[o + 4];
    const ph = (Math.abs(Math.sin(x * 12.9898 + z * 78.233)) * 43758.5453) % 1;
    const breath = 0.5 + 0.5 * Math.sin(this.clock * (0.6 + ph * 0.5) + ph * 6.28);
    if (breath < 0.15) return;
    const chuff = Math.random() < 0.06 ? 2.4 : 1;
    // the vent mouth (model offset 0.2, 0.95, 0.1 × scale, turned by yaw)
    const c = Math.cos(yaw);
    const sn = Math.sin(yaw);
    const lx = 0.2 * s;
    const lz = 0.1 * s;
    _p.set(x + lx * c + lz * sn, y + 0.95 * s + 0.3, z - lx * sn + lz * c);
    fx.steam(_p, (0.9 + 1.1 * s) * (0.55 + 0.6 * breath) * chuff);
    this.puffs++;
  }

  get nearCount(): number {
    return this.nearN;
  }

  get geysersOn(): number {
    let n = 0;
    for (const g of this.geysers) if (g.on) n++;
    return n;
  }

  /** `fumarole blow`: the nearest listed fumarole blows out. */
  blowNearest(): string {
    if (!this.nearN) return 'error: no fumarole within 220 m (volcano go base, then look for the yellow sulfur mounds)';
    const cam = this.ctx.engine.camera.position;
    let best = 0;
    let bd = Infinity;
    for (let i = 0; i < this.nearN; i++) {
      const d = (this.near[i * 5] - cam.x) ** 2 + (this.near[i * 5 + 2] - cam.z) ** 2;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    const o = best * 5;
    _p.set(this.near[o], this.near[o + 1], this.near[o + 2]);
    // a real break: the shatter + our geyser through the interceptor
    try {
      this.ctx.damage?.apply({ position: _p, radius: 2.5, impulse: 400, kind: 'explosion', source: 'volcanoes.fumarole' });
    } catch {
      /* no D01 */
    }
    const s = this.near[o + 4];
    this.blowOut(this.near[o], this.near[o + 1] + 0.9 * s, this.near[o + 2], s);
    return `a fumarole ${Math.round(Math.sqrt(bd))} m away blows out: a steam geyser for 6 s`;
  }

  clear(): void {
    for (const g of this.geysers) g.on = false;
  }

  dispose(): void {
    this.unsub?.();
    this.unsub = null;
    if (this.hooked) this.ctx.terrain?.scatterIntercept?.(MODEL, null);
    this.hooked = false;
  }
}
