import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { ROOM } from '../../terrain/gen/roomsets';
import { Furniture, GS, type SetRec } from './furniture';

/**
 * B21 · the domino line (1 room set in 3): 25 tiles 120 m tall, 40 m apart along an S-curve, a toy car broadside at
 * the end. Push the first (ram it, shoot it, `dominoes`): each tile tips forward about its front bottom edge under rod
 * dynamics θ'' = (3g / 2h) sin θ; at 18° it strikes the next (the clack, a puff of dust), which starts with a small
 * push — so the wave walks down the line at ~2 s a tile (≈ 50 s for 25). A fallen tile comes to rest leaning on the
 * next one; the last one comes down on the toy car and crushes it. Low quality draws every second tile (the chain
 * then triggers at 42°: the gap is twice as wide). Only the moving tiles' matrices are rewritten.
 */

export interface DominoShow {
  clack(r: SetRec, i: number, at: THREE.Vector3): void;
  /** The last tile landed on its toy (crush it). */
  last(r: SetRec, at: THREE.Vector3): void;
  /** The wave finished (count fallen). */
  done(r: SetRec, n: number): void;
}

interface Line {
  r: SetRec;
  n: number;
  th: Float32Array;
  w: Float32Array;
  /** 0 standing · 1 falling · 2 at rest. */
  ph: Uint8Array;
  hit: Uint8Array;
  step: number;
  trigger: number;
  t: number;
  crushed: boolean;
}

const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _ax = new THREE.Vector3();
const _v = new THREE.Vector3();
const GRAV = 9.8;
const REST = (80 * Math.PI) / 180;
const LAST = (86 * Math.PI) / 180;

export class Dominoes {
  readonly lines: Line[] = [];
  show: DominoShow | null = null;
  /** Initial angular speed of a struck tile (rad/s): tunes the wave's pace (~2 s a tile). */
  push = 0.15;
  readonly stats = { chains: 0, fallen: 0 };

  constructor(
    private ctx: GameContext,
    private F: Furniture,
  ) {}

  /** Tiles drawn / in play (low quality: every second one). */
  private stepOf(): number {
    return this.ctx.quality.level === 'low' ? 2 : 1;
  }

  /** Hide the skipped tiles of a line on low quality (called when a set is initialised / quality changes). */
  applyQuality(r: SetRec): void {
    const s = r.set;
    if (s.dom0 < 0) return;
    const st = this.stepOf();
    for (let d = 0; d < s.domN; d++) {
      const G = s.groups[s.dom0 + d];
      this.F.setHidden(r, G.i0, st === 2 && d % 2 === 1);
    }
  }

  lineOf(r: SetRec): Line | null {
    return this.lines.find((l) => l.r === r) ?? null;
  }

  /** How many tiles of this set's line have tipped past the strike angle. */
  fallenCount(r: SetRec): number {
    const s = r.set;
    if (s.dom0 < 0) return 0;
    let n = 0;
    for (let d = 0; d < s.domN; d++) if (r.groups[s.dom0 + d].state !== GS.standing) n++;
    return n;
  }

  /** Start the wave at tile i (default the first standing one). False when nothing to tip. */
  start(r: SetRec, i = -1): boolean {
    const s = r.set;
    if (s.dom0 < 0) return false;
    let L = this.lineOf(r);
    if (!L) {
      const st = this.stepOf();
      L = { r, n: s.domN, th: new Float32Array(s.domN), w: new Float32Array(s.domN), ph: new Uint8Array(s.domN), hit: new Uint8Array(s.domN), step: st, trigger: st === 2 ? (42 * Math.PI) / 180 : (18 * Math.PI) / 180, t: 0, crushed: false };
      for (let d = 0; d < s.domN; d++) if (r.groups[s.dom0 + d].state !== GS.standing) L.ph[d] = 2;
      this.lines.push(L);
      this.stats.chains++;
    }
    if (i < 0) {
      i = 0;
      while (i < L.n && (L.ph[i] !== 0 || (L.step === 2 && i % 2 === 1))) i++;
    }
    if (L.step === 2 && i % 2 === 1) i = Math.min(L.n - 1, i + 1);
    if (i >= L.n || L.ph[i] !== 0) return false;
    this.tip(L, i, 0.28);
    this.F.wreckedKeys.add(s.key);
    return true;
  }

  private tip(L: Line, i: number, w0: number): void {
    const r = L.r;
    const gi = r.set.dom0 + i;
    const g = r.groups[gi];
    L.ph[i] = 1;
    L.th[i] = Math.max(L.th[i], 0.02);
    L.w[i] = Math.max(L.w[i], w0);
    g.state = GS.falling;
    this.F.dropCols(g);
    g.colsState = GS.falling;
    if (g.handle) {
      try {
        g.handle.unregister();
      } catch {
        /* D01 gone */
      }
      g.handle = null;
    }
  }

  update(dt: number): void {
    if (dt <= 0) return;
    const D = ROOM.domino;
    const k = (3 * GRAV) / (2 * D.h);
    for (let li = this.lines.length - 1; li >= 0; li--) {
      const L = this.lines[li];
      const r = L.r;
      const s = r.set;
      L.t += dt;
      let moving = 0;
      for (let i = 0; i < L.n; i++) {
        if (L.ph[i] !== 1) continue;
        moving++;
        // leaning on the next tile until it rests
        let nx = i + L.step;
        while (nx < L.n && r.items[s.groups[s.dom0 + nx].i0].hidden) nx++;
        const isLast = nx >= L.n;
        const cap = isLast ? LAST : L.ph[nx] === 2 ? REST : Math.min(REST, L.th[nx] + 0.17);
        L.w[i] += k * Math.sin(L.th[i]) * dt;
        L.th[i] += L.w[i] * dt;
        if (L.th[i] >= cap) {
          L.th[i] = cap;
          L.w[i] = isLast ? 0 : Math.min(L.w[i], Math.max(0, L.w[nx] ?? 0));
          if (cap >= REST - 1e-3 && (isLast || L.ph[nx] === 2)) {
            L.ph[i] = 2;
            const g = r.groups[s.dom0 + i];
            g.state = GS.down;
            g.colsState = -1;
          }
        }
        // the strike: the next tile starts
        if (!L.hit[i] && L.th[i] >= L.trigger) {
          L.hit[i] = 1;
          this.stats.fallen++;
          this.topOf(r, i, L.th[i], _v);
          if (!isLast && L.ph[nx] === 0) {
            this.tip(L, nx, this.push);
            this.show?.clack(r, i, _v);
          } else if (isLast) this.show?.clack(r, i, _v);
        }
        if (isLast && !L.crushed && L.th[i] > 1.05) {
          L.crushed = true;
          this.topOf(r, i, L.th[i], _v);
          this.show?.last(r, _v);
        }
        this.pose(r, i, L.th[i]);
      }
      if (!moving) {
        this.lines.splice(li, 1);
        this.show?.done(r, this.fallenCount(r));
      }
    }
  }

  /** Tile i's pose: rotation about its front bottom edge. */
  private pose(r: SetRec, i: number, th: number): void {
    const s = r.set;
    const G = s.groups[s.dom0 + i];
    const it = r.items[G.i0];
    const si = s.items[G.i0];
    const fx = Math.sin(si.yaw);
    const fz = Math.cos(si.yaw);
    const t2 = ROOM.domino.t / 2;
    const px = si.x - s.ax + fx * t2;
    const py = si.y;
    const pz = si.z - s.az + fz * t2;
    _ax.set(fz, 0, -fx);
    _q.setFromAxisAngle(_ax, th);
    _m.makeTranslation(px, py, pz).multiply(_m2.makeRotationFromQuaternion(_q));
    _m.multiply(_m2.makeTranslation(-px, -py, -pz));
    if (!it.cur) it.cur = new THREE.Matrix4();
    it.cur.multiplyMatrices(_m, it.rest);
    this.F.writeMatrix(r, it);
  }

  /** The top of tile i at angle th (LOCAL). */
  topOf(r: SetRec, i: number, th: number, out: THREE.Vector3): THREE.Vector3 {
    const s = r.set;
    const si = s.items[s.groups[s.dom0 + i].i0];
    const o = this.ctx.origin.offset;
    const h = ROOM.domino.h;
    return out.set(si.x + Math.sin(si.yaw) * Math.sin(th) * h - o.x, si.y + Math.cos(th) * h, si.z + Math.cos(si.yaw) * Math.sin(th) * h - o.z);
  }

  clear(): void {
    this.lines.length = 0;
  }
}
