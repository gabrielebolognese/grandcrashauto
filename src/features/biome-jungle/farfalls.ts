import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { FarModelHandle } from '../../terrain/giants/Giants';
import { greatFallsOf, JFALLS, lipEdgeA, type FallsSite } from '../../terrain/gen/jungleFalls';
import { jungleSampler } from '../../terrain/gen/jungleSites';
import { CFG } from './config';
import type { JungleFalls } from './falls';

/**
 * B06-b · THUNDER FALLS ON THE HORIZON. Beyond the live falls' reach (~10 km) every great fall within `CFG.farFalls.reach`
 * (36 km, low 20 km) is drawn as a W04 far silhouette (`terrain.giants.registerFarModel`: the giants' far band program,
 * horizon squash + haze, one instanced draw): a white free-fall curtain 400 m tall (both faces) over a billowing
 * spray plume, scaled by the real drop and turned to its lip. The far band fades in where the live falls end, and a
 * fall the live module draws is left out (no double curtain). Sites are listed per 14 km cell (hash only, every 2 s
 * or after a 1 km move); each new one is checked ONCE (jungle weight + 3 natural-ground samples, one per frame).
 */

const REF_H = 400;
const REF_W = 170;

interface FarRec {
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  scale: number;
}

/** One reference silhouette: curtain (2 faces) + spray plume, ≤ 400 tris, vertex colours. */
function farFallsGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  // the curtain: free fall off the lip (v0 6 m/s), local +Z = downstream, x across the lip
  const cols = 6;
  const rows = 9;
  const pos: number[] = [];
  const col: number[] = [];
  const P = (i: number, j: number): [number, number, number] => {
    const v = j / rows; // 0 top … 1 foot
    const y = REF_H * (1 - v);
    const fall = REF_H - y;
    const z = 6 * Math.sqrt((2 * fall) / 9.81);
    const spread = 1 + 0.16 * v;
    const x = (i / cols - 0.5) * REF_W * spread;
    // the curtain bows a little out at the middle
    return [x, y, z + Math.sin((i / cols) * Math.PI) * 6];
  };
  const C = (i: number, j: number): [number, number, number] => {
    const v = j / rows;
    const streak = 0.9 + 0.1 * Math.sin(i * 2.7 + j * 0.9);
    const w = (0.86 + 0.12 * v) * streak;
    return [w * 0.95, w, w];
  };
  for (const face of [1, -1]) {
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const a = P(i, j), b = P(i + 1, j), c = P(i, j + 1), d = P(i + 1, j + 1);
        const ca = C(i, j), cb = C(i + 1, j), cc = C(i, j + 1), cd = C(i + 1, j + 1);
        const tris = face > 0 ? [a, c, b, b, c, d] : [a, b, c, b, d, c];
        const tcs = face > 0 ? [ca, cc, cb, cb, cc, cd] : [ca, cb, cc, cb, cd, cc];
        for (let k = 0; k < 6; k++) {
          // the back face sits 1.5 m behind (never z-fights)
          pos.push(tris[k][0], tris[k][1], tris[k][2] - (face > 0 ? 0 : 1.5));
          col.push(tcs[k][0], tcs[k][1], tcs[k][2]);
        }
      }
    }
  }
  const curtain = new THREE.BufferGeometry();
  curtain.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  curtain.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  curtain.computeVertexNormals();
  parts.push(curtain);
  // the spray plume: a wide low cloud at the foot + a taller column drifting downstream
  const blob = (r: number, sx: number, sy: number, sz: number, x: number, y: number, z: number, shade: number, detail: number) => {
    const g = new THREE.IcosahedronGeometry(r, detail).toNonIndexed();
    g.scale(sx, sy, sz);
    g.translate(x, y, z);
    const n = g.getAttribute('position').count;
    const c = new Float32Array(n * 3);
    const p = g.getAttribute('position');
    for (let i = 0; i < n; i++) {
      // brighter tops (lit spray), a touch of jade shade at the base
      const t = Math.min(1, Math.max(0, (p.getY(i) - y + r * sy) / (2 * r * sy)));
      const w = shade * (0.82 + 0.18 * t);
      c[i * 3] = w * 0.94;
      c[i * 3 + 1] = w;
      c[i * 3 + 2] = w * 0.98;
    }
    g.setAttribute('color', new THREE.BufferAttribute(c, 3));
    g.computeVertexNormals();
    parts.push(g);
  };
  blob(1, 120, 55, 90, 0, 20, 70, 0.97, 1);
  blob(1, 70, 95, 70, -15, 95, 95, 1, 1);
  blob(1, 45, 50, 45, 30, 175, 120, 1, 0);
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  if (!merged) throw new Error('far falls merge failed');
  return merged;
}

export class FarFalls {
  private handle: FarModelHandle | null = null;
  private failed = false;
  /** key → far pose (null = not jungle / no drop). */
  private readonly known = new Map<string, FarRec | null>();
  private pending: FallsSite[] = [];
  private readonly pendingKeys = new Set<string>();
  private listT = 0;
  private lx = 1e18;
  private lz = 1e18;
  private lastKey = '';
  private readonly list: FarRec[] = [];
  private readonly cand: FallsSite[] = [];
  readonly stats = { drawn: 0, known: 0, rejected: 0 };

  constructor(
    private ctx: GameContext,
    private falls: JungleFalls,
  ) {}

  update(dt: number): void {
    const C = CFG.farFalls;
    if (!C.on || this.failed) {
      if (this.lastKey) this.apply([], '');
      return;
    }
    // one new site checked per frame
    const p = this.pending.pop();
    if (p) {
      this.pendingKeys.delete(p.key);
      this.check(p);
    }
    this.listT -= dt;
    const cam = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    const ax = cam.x + o.x;
    const az = cam.z + o.z;
    const moved = Math.abs(ax - this.lx) > 1000 || Math.abs(az - this.lz) > 1000;
    if (this.listT > 0 && !moved && !p) return;
    this.listT = 2;
    if (moved) {
      this.lx = ax;
      this.lz = az;
    }
    this.relist(ax, az);
  }

  /** The great falls within reach (hash only) → the far list (minus the live-drawn ones). */
  private relist(ax: number, az: number): void {
    const C = CFG.farFalls;
    const reach = C.reach * (this.ctx.quality.level === 'low' ? C.lowMul : 1);
    const cell = JFALLS.great.cell;
    const seed = CONFIG.game.seed;
    const i0 = Math.floor((ax - reach) / cell), i1 = Math.floor((ax + reach) / cell);
    const j0 = Math.floor((az - reach) / cell), j1 = Math.floor((az + reach) / cell);
    this.cand.length = 0;
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        const g = greatFallsOf(i, j, seed);
        if (!g) continue;
        const d2 = (g.x - ax) ** 2 + (g.z - az) ** 2;
        if (d2 > reach * reach || d2 < C.minDist * C.minDist) continue;
        this.cand.push(g);
      }
    }
    const list = this.list;
    list.length = 0;
    let key = '';
    for (const g of this.cand) {
      if (!this.known.has(g.key)) {
        if (!this.pendingKeys.has(g.key)) {
          this.pendingKeys.add(g.key);
          this.pending.push(g);
        }
        continue;
      }
      const r = this.known.get(g.key);
      if (!r) continue;
      let live = false;
      for (const s of this.falls.shown) if (s.site.key === g.key) live = true;
      if (live) continue;
      list.push(r);
      key += g.key;
    }
    if (key !== this.lastKey) this.apply(list, key);
  }

  /** Is the fall really there (the jungle holds it, the massif keeps its drop)? Natural ground (sampler). */
  private check(f: FallsSite): void {
    const S = jungleSampler();
    if (!S) return;
    // the live module sampled it already: take its numbers
    const rt = this.falls.known.get(f.key);
    if (rt !== undefined) {
      this.known.set(f.key, rt ? this.recOf(f, rt.topY, rt.poolY) : null);
      return;
    }
    if (S.weight(f.px, f.pz) < 0.45) {
      this.reject(f);
      return;
    }
    const lipA = lipEdgeA(f);
    const back = -f.cave - 60;
    const topY = S.height(f.x + f.ux * back, f.z + f.uz * back);
    const pa = f.poolA;
    const poolY = Math.min(S.height(f.x + f.ux * pa, f.z + f.uz * pa), S.height(f.x + f.ux * (lipA + pa) * 0.5, f.z + f.uz * (lipA + pa) * 0.5));
    if (topY - poolY < f.H * 0.8) {
      this.reject(f);
      return;
    }
    this.known.set(f.key, this.recOf(f, topY, poolY));
    this.stats.known++;
  }

  private recOf(f: FallsSite, topY: number, poolY: number): FarRec {
    const lipA = lipEdgeA(f);
    return { ax: f.x + f.ux * lipA, ay: poolY, az: f.z + f.uz * lipA, yaw: Math.atan2(f.ux, f.uz), scale: Math.max(0.5, (topY - poolY) / REF_H) };
  }

  private reject(f: FallsSite): void {
    this.known.set(f.key, null);
    this.stats.rejected++;
  }

  private apply(list: FarRec[], key = ''): void {
    this.lastKey = key;
    this.stats.drawn = list.length;
    const g = this.ctx.terrain?.giants;
    if (!g) return;
    if (!this.handle) {
      if (!list.length) return;
      try {
        const geo = farFallsGeometry();
        this.handle = g.registerFarModel('jungle.farFalls', geo);
        geo.dispose();
      } catch (err) {
        console.warn('[jungle] far falls model failed', err);
        this.failed = true;
        return;
      }
    }
    this.handle.set(list);
  }

  /** Forget the checks (biome force / restore: the world below changed). */
  invalidate(): void {
    this.known.clear();
    this.pending.length = 0;
    this.pendingKeys.clear();
    this.listT = 0;
    this.lastKey = '-';
  }

  dispose(): void {
    this.handle?.dispose();
    this.handle = null;
  }
}
