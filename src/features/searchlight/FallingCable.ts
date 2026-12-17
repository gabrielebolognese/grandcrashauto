import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { Balloons } from './Balloons';
import { SCFG } from './config';
import { squashPoint } from './squash';

/**
 * T7-N09 · FALLING CABLES. A shot balloon's 600–1 500 m steel cable falls as a verlet rope (48 nodes, ≤ 4 at once,
 * phone 2, 30 Hz): gravity + air drag, 3 constraint passes, node 0 tied to its winch truck (yanked over after 2 s),
 * ground contact by `groundHeightAt` (only for the low nodes), roofs by a 64 m grid of CityData building boxes: it
 * drapes over the roofs and slides on the streets. While it whips down, every fast node (> sliceV) near the ground
 * cuts what it touches: a D01 'impact' (cars sliced and flung, lamp posts snapped, people thrown) + R04 traffic
 * blast. Lands and stays as a draped line until the raid ends. LOCAL Float32Arrays, shifted in place.
 */
const NODES = 48;
const STEP = 1 / 30;

interface Rope {
  on: boolean;
  /** Settled: drawn, no longer simulated. */
  rest: boolean;
  P: Float32Array; // x y z per node
  Q: Float32Array; // previous
  G: Float32Array; // ground y under each node (−1e9 = unknown)
  cool: Float32Array; // slice cooldown per node
  seg: number;
  age: number;
  winch: number;
  yanked: boolean;
  slices: number;
}

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();

export class FallingCables {
  readonly ropes: Rope[] = [];
  readonly maxSegments: number;
  private acc = 0;
  /** Building boxes near the ropes: cell key → [minX, maxX, minZ, maxZ, roofY]… */
  private grid = new Map<number, number[]>();
  private gridFor = '';
  slicedTotal = 0;

  constructor(private ctx: GameContext) {
    const cap = Math.max(SCFG.ropes, SCFG.ropesLow);
    for (let i = 0; i < cap; i++) {
      this.ropes.push({
        on: false, rest: false, P: new Float32Array(NODES * 3), Q: new Float32Array(NODES * 3), G: new Float32Array(NODES),
        cool: new Float32Array(NODES), seg: 1, age: 0, winch: -1, yanked: false, slices: 0,
      });
    }
    this.maxSegments = cap * (NODES - 1);
  }

  get falling(): number {
    let k = 0;
    for (const r of this.ropes) if (r.on && !r.rest) k++;
    return k;
  }

  get down(): number {
    let k = 0;
    for (const r of this.ropes) if (r.on) k++;
    return k;
  }

  /** A cable from the winch (wx, wy, wz) to the balloon (bx, by, bz) falls (LOCAL); `wind` = unit xz sag direction. */
  drop(wx: number, wy: number, wz: number, bx: number, by: number, bz: number, wind: THREE.Vector3, winch: number): boolean {
    const low = this.ctx.quality.isMobile || this.ctx.quality.level === 'low';
    const cap = Math.min(this.ropes.length, low ? SCFG.ropesLow : SCFG.ropes);
    let r: Rope | null = null;
    for (let i = 0; i < cap; i++) if (!this.ropes[i].on) r = r ?? this.ropes[i];
    if (!r) {
      // the oldest settled one makes room
      let old: Rope | null = null;
      for (let i = 0; i < cap; i++) if (this.ropes[i].rest && (!old || this.ropes[i].age > old.age)) old = this.ropes[i];
      if (!old) return false;
      r = old;
    }
    this.ensureGrid();
    const len = Math.sqrt((bx - wx) ** 2 + (by - wy) ** 2 + (bz - wz) ** 2);
    r.seg = len / (NODES - 1);
    // a sideways whip so it coils as it falls
    const sx = -wind.z, sz = wind.x;
    const whip = (Math.random() < 0.5 ? -1 : 1) * (4 + Math.random() * 5);
    for (let j = 0; j < NODES; j++) {
      const f = j / (NODES - 1);
      const sag = (by - wy) * 0.045 * Math.sin(Math.PI * f);
      const x = wx + (bx - wx) * f + wind.x * sag, y = wy + (by - wy) * f, z = wz + (bz - wz) * f + wind.z * sag;
      r.P[j * 3] = x;
      r.P[j * 3 + 1] = y;
      r.P[j * 3 + 2] = z;
      // previous = a velocity: the top whips sideways, the whole cable starts slack
      const vw = whip * f * f;
      r.Q[j * 3] = x - (sx * vw) * STEP;
      r.Q[j * 3 + 1] = y + 2 * f * STEP;
      r.Q[j * 3 + 2] = z - (sz * vw) * STEP;
      r.G[j] = -1e9;
      r.cool[j] = 0;
    }
    r.on = true;
    r.rest = false;
    r.age = 0;
    r.winch = winch;
    r.yanked = false;
    r.slices = 0;
    return true;
  }

  shift(dx: number, dz: number): void {
    for (const r of this.ropes) {
      if (!r.on) continue;
      for (let j = 0; j < NODES; j++) {
        r.P[j * 3] -= dx;
        r.P[j * 3 + 2] -= dz;
        r.Q[j * 3] -= dx;
        r.Q[j * 3 + 2] -= dz;
      }
    }
    this.gridFor = '';
    this.grid.clear();
  }

  clear(): void {
    for (const r of this.ropes) r.on = false;
    this.grid.clear();
    this.gridFor = '';
  }

  private ensureGrid(): void {
    const bl = this.ctx.world?.data?.buildings;
    const key = `${bl?.length ?? 0}|${Math.round(this.ctx.origin.offset.x)}|${Math.round(this.ctx.origin.offset.z)}`;
    if (key === this.gridFor) return;
    this.gridFor = key;
    this.grid.clear();
    if (!bl) return;
    for (const b of bl) {
      const rot = Math.abs(Math.sin(b.yaw)) > 0.7;
      const hw = (rot ? b.d : b.w) * 0.5, hd = (rot ? b.w : b.d) * 0.5;
      const x0 = b.x - hw, x1 = b.x + hw, z0 = b.z - hd, z1 = b.z + hd;
      for (let cx = Math.floor(x0 / 64); cx <= Math.floor(x1 / 64); cx++) {
        for (let cz = Math.floor(z0 / 64); cz <= Math.floor(z1 / 64); cz++) {
          const k = cx * 100003 + cz;
          let a = this.grid.get(k);
          if (!a) this.grid.set(k, (a = []));
          a.push(x0, x1, z0, z1, b.y + b.h);
        }
      }
    }
  }

  /** Roof height under LOCAL (x, z), or −1e9. */
  private roofAt(x: number, z: number): number {
    const a = this.grid.get(Math.floor(x / 64) * 100003 + Math.floor(z / 64));
    if (!a) return -1e9;
    let y = -1e9;
    for (let i = 0; i < a.length; i += 5) if (x >= a[i] && x <= a[i + 1] && z >= a[i + 2] && z <= a[i + 3] && a[i + 4] > y) y = a[i + 4];
    return y;
  }

  update(dt: number, B: Balloons): void {
    let any = false;
    for (const r of this.ropes) if (r.on && !r.rest) any = true;
    if (!any) return;
    this.acc = Math.min(this.acc + dt, STEP * 3);
    while (this.acc >= STEP) {
      this.acc -= STEP;
      for (const r of this.ropes) if (r.on && !r.rest) this.step(r, B);
    }
  }

  private step(r: Rope, B: Balloons): void {
    const ctx = this.ctx;
    const P = r.P, Q = r.Q, G = r.G;
    r.age += STEP;
    const g = -9.81 * STEP * STEP;
    let maxV = 0;
    // integrate (node 0 pinned at the winch)
    for (let j = 1; j < NODES; j++) {
      const o = j * 3;
      const x = P[o], y = P[o + 1], z = P[o + 2];
      const damp = 0.985;
      P[o] = x + (x - Q[o]) * damp;
      P[o + 1] = y + (y - Q[o + 1]) * damp + g;
      P[o + 2] = z + (z - Q[o + 2]) * damp;
      Q[o] = x;
      Q[o + 1] = y;
      Q[o + 2] = z;
    }
    if (r.winch >= 0 && r.winch < B.n) {
      P[0] = B.wx[r.winch];
      P[1] = B.wy[r.winch] + 2;
      P[2] = B.wz[r.winch];
    }
    // constraints
    const L = r.seg;
    for (let it = 0; it < 3; it++) {
      for (let j = 0; j < NODES - 1; j++) {
        const a = j * 3, b = a + 3;
        const dx = P[b] - P[a], dy = P[b + 1] - P[a + 1], dz = P[b + 2] - P[a + 2];
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6;
        if (d <= L) continue; // a cable: no push, only pull
        const k = (d - L) / d;
        if (j === 0) {
          P[b] -= dx * k;
          P[b + 1] -= dy * k;
          P[b + 2] -= dz * k;
        } else {
          P[a] += dx * k * 0.5;
          P[a + 1] += dy * k * 0.5;
          P[a + 2] += dz * k * 0.5;
          P[b] -= dx * k * 0.5;
          P[b + 1] -= dy * k * 0.5;
          P[b + 2] -= dz * k * 0.5;
        }
      }
    }
    // contacts + slicing
    let budget = 4;
    for (let j = 1; j < NODES; j++) {
      const o = j * 3;
      if (r.cool[j] > 0) r.cool[j] -= STEP;
      let gy = G[j];
      if (P[o + 1] < (gy > -1e8 ? gy : P[1]) + 260) {
        // low enough to care: sample the ground (and the roofs) under it
        try {
          gy = ctx.world.groundHeightAt(P[o], P[o + 2]);
        } catch {
          gy = P[1] - 2;
        }
        const roof = this.roofAt(P[o], P[o + 2]);
        if (roof > gy && Q[o + 1] >= roof - 3) gy = roof;
        G[j] = gy;
      }
      const vx = (P[o] - Q[o]) / STEP, vy = (P[o + 1] - Q[o + 1]) / STEP, vz = (P[o + 2] - Q[o + 2]) / STEP;
      const sp = Math.sqrt(vx * vx + vy * vy + vz * vz);
      if (sp > maxV) maxV = sp;
      if (gy > -1e8 && P[o + 1] < gy + 0.15) {
        P[o + 1] = gy + 0.15;
        // friction: it slides and stops
        Q[o] = P[o] - (P[o] - Q[o]) * 0.55;
        Q[o + 2] = P[o + 2] - (P[o + 2] - Q[o + 2]) * 0.55;
        Q[o + 1] = P[o + 1];
      }
      // slice: fast and near the ground (every 2nd node)
      if (budget > 0 && (j & 1) === 0 && sp > SCFG.sliceV && gy > -1e8 && P[o + 1] - gy < 7 && r.cool[j] <= 0) {
        budget--;
        r.cool[j] = 0.3;
        r.slices++;
        this.slicedTotal++;
        _p.set(P[o], P[o + 1] + 0.6, P[o + 2]);
        _v.set(vx, Math.max(2, vy * 0.2), vz);
        const imp = THREE.MathUtils.clamp((sp * sp) / 40, 6, 30);
        try {
          ctx.damage?.apply({ position: _p, radius: SCFG.sliceR, impulse: imp, kind: 'impact', source: 'searchlight.cable', velocity: _v, falloff: 'smooth' });
        } catch {
          /* damage off */
        }
        try {
          ctx.features.traffic?.blast(_p, SCFG.sliceR + 3, imp * 0.6);
        } catch {
          /* no traffic */
        }
        if (Math.random() < 0.5) ctx.fx.sparks(_p, _v.set(0, 1, 0), 0.9);
      }
    }
    // the winch truck is yanked off its blocks
    if (!r.yanked && r.age > 2 && r.winch >= 0) {
      r.yanked = true;
      B.yank(r.winch, P[3] - P[0], P[5] - P[2]);
    }
    if ((r.age > 6 && maxV < 0.6) || r.age > 40) r.rest = true;
  }

  /** Segments into the shared cable buffer (squashed like the cables); returns the next float index. */
  write(out: Float32Array, v: number): number {
    const cam = this.ctx.engine.camera.position;
    for (const r of this.ropes) {
      if (!r.on) continue;
      const P = r.P;
      squashPoint(cam, P[0], P[1], P[2], _p);
      let px = _p.x, py = _p.y, pz = _p.z;
      for (let j = 1; j < NODES; j++) {
        if (v + 6 > out.length) return v;
        squashPoint(cam, P[j * 3], P[j * 3 + 1], P[j * 3 + 2], _p);
        out[v++] = px;
        out[v++] = py;
        out[v++] = pz;
        out[v++] = _p.x;
        out[v++] = _p.y;
        out[v++] = _p.z;
        px = _p.x;
        py = _p.y;
        pz = _p.z;
      }
    }
    return v;
  }
}
