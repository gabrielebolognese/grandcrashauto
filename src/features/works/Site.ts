import * as THREE from 'three';
import { RAPIER, G, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { len2, len3 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { WORKS, frontOf, pierKind, spanBuilt, type WorksSite } from '../../highway/net/works';
import type { LinkDef, SegmentDef, StructureHandle } from '../collapse/types';
import { CAP, SPAN } from './geo';
import type { WorksKit } from './kit';
import { WORKSCFG } from './config';

/**
 * T5-N06 · one viaduct works site near the player: everything instanced under ONE top-level root at the site anchor
 * (core shifts it on origin shifts; every instance matrix is relative to it):
 *  - spans (precast box girders, one instance per finished span + the Launcher's girder + 4 yard girders),
 *  - pier columns, hammerhead caps, rebar cages (+ starter bars on lone columns), plastic barriers,
 *  - blocks (unit boxes with instance colours): the Launcher's legs / trolleys / slings / carrier, the ROAD CLOSED
 *    gantry, the gap lips, tower cranes, mixer trucks, floodlight towers;
 *  - the Launcher's truss (its own mesh, see Launcher.ts).
 * D03: ONE registered structure (re-registered when the deck grows): columns on the ground, caps on columns, two
 * invisible "tendon bearings" per span (on its caps, or on the ground on the ramp), spans held 0.4 by each bearing:
 * cut a pier and both spans on it swing down; snap a span's bearings (the unzip) and it drops.
 * Colliders: Z05 static streamer, one group per 6 spans (deck + parapet cuboids, columns, caps), bound to D03.
 */

export const SEG_SPAN = 0;
export const SEG_COL = 1;
export const SEG_CAP = 2;
export const SEG_BEAR = 3;

/** blocks slots reserved for the Launcher (Launcher.ts) */
export const LAUNCHER_SLOTS = 28;

const _m = new THREE.Matrix4();
const _s = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _qx = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _sc = new THREE.Vector3();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _col = new THREE.Color();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const UP = new THREE.Vector3(0, 1, 0);
const RIGHT = new THREE.Vector3(1, 0, 0);
const _seg = { center: new THREE.Vector3(), half: new THREE.Vector3(), quat: new THREE.Quaternion() };

export interface BarrierGroup {
  /** relative centre (to the root) */
  x: number;
  y: number;
  z: number;
  slot0: number;
  count: number;
  down: boolean;
  kind: 'foot' | 'end';
}

export class Site {
  readonly root = new THREE.Group();
  /** ABSOLUTE anchor (integer metres) */
  readonly ax: number;
  readonly az: number;
  spans!: THREE.InstancedMesh;
  piers!: THREE.InstancedMesh;
  caps!: THREE.InstancedMesh;
  rebar!: THREE.InstancedMesh;
  barriers!: THREE.InstancedMesh;
  blocks!: THREE.InstancedMesh;
  /** D03 */
  h: StructureHandle | null = null;
  segType: Int8Array = new Int8Array(0);
  segK: Int32Array = new Int32Array(0);
  spanSeg: Int32Array;
  colSeg: Int32Array;
  capSeg: Int32Array;
  /** bearing segments per span: [back, front] */
  bearSeg: Int32Array;
  /** per span: 1 = down (falling / fallen / broken) */
  spanDown: Uint8Array;
  pierDown: Uint8Array;
  fallen = 0;
  colIds: number[] = [];
  barrierGroups: BarrierGroup[] = [];
  /** blocks slot of the gap lips / cranes etc. (rebuilt by layout) */
  private blockTop = LAUNCHER_SLOTS;
  /** slot of the Launcher's girder in `spans` */
  readonly girderSlot: number;
  readonly yardSlot: number;
  ready = false;
  disposed = false;
  /** unzip: the structure was re-registered while broken = no */
  regCount = 0;

  constructor(
    private ctx: GameContext,
    readonly w: WorksSite,
    public built: number,
    private kit: WorksKit,
    private cb: { onFall(site: Site, segs: number[]): void; onLand(site: Site, p: THREE.Vector3, e: number): void; onRestore(site: Site): void },
  ) {
    this.ax = Math.round(w.x[0]);
    this.az = Math.round(w.z[0]);
    const n = w.n;
    this.spanSeg = new Int32Array(n).fill(-1);
    this.colSeg = new Int32Array(n).fill(-1);
    this.capSeg = new Int32Array(n).fill(-1);
    this.bearSeg = new Int32Array(n * 2).fill(-1);
    this.spanDown = new Uint8Array(n);
    this.pierDown = new Uint8Array(n);
    this.girderSlot = n - 1;
    this.yardSlot = n;
    this.acc = new Float64Array(n);
    for (let k = 1; k < n; k++) this.acc[k] = this.acc[k - 1] + len2(w.x[k] - w.x[k - 1], w.z[k] - w.z[k - 1]);
  }
  /** cumulative horizontal axis length at each pier */
  readonly acc: Float64Array;

  // ───────────────────────────── build ─────────────────────────────
  *buildJob(): Generator<void, void> {
    const ctx = this.ctx, w = this.w, kit = this.kit;
    const o = ctx.origin.offset;
    this.root.position.set(this.ax - o.x, 0, this.az - o.z);
    this.root.name = `works:${w.id}`;
    this.root.userData.owner = 'works';
    const shadows = !!ctx.quality.current.shadows;
    const mk = (geo: THREE.BufferGeometry, cap: number, colors: boolean, name: string, cast: boolean): THREE.InstancedMesh => {
      const m = new THREE.InstancedMesh(geo, kit.mat, cap);
      for (let i = 0; i < cap; i++) m.setMatrixAt(i, ZERO);
      if (colors) {
        _col.setRGB(1, 1, 1);
        for (let i = 0; i < cap; i++) m.setColorAt(i, _col);
      }
      m.frustumCulled = false;
      m.castShadow = cast && shadows;
      m.receiveShadow = true;
      m.name = `works.${name}`;
      m.userData.owner = 'works';
      this.root.add(m);
      return m;
    };
    const n = w.n;
    this.spans = mk(kit.span, n + 4, false, 'spans', true);
    this.piers = mk(kit.pier, n, false, 'piers', true);
    this.caps = mk(kit.cap, n, false, 'caps', true);
    this.rebar = mk(kit.rebar, n * 2, false, 'rebar', false);
    this.barriers = mk(kit.barrier, 64, true, 'barriers', false);
    this.blocks = mk(kit.block, 320, true, 'blocks', true);
    yield;
    this.layout();
    yield;
    ctx.engine.scene.add(this.root);
    this.register();
    yield;
    this.addColliders();
    this.ready = true;
  }

  /** Relative (to the root) deck-top point of pier k. */
  top(k: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(this.w.x[k] - this.ax, this.w.y[k], this.w.z[k] - this.az);
  }

  /** Rest frame of span k (relative): centre (deck top − thick/2 along the span's up), quat, length. */
  spanFrame(k: number, c: THREE.Vector3, q: THREE.Quaternion): number {
    const w = this.w;
    const x0 = w.x[k] - this.ax, z0 = w.z[k] - this.az, y0 = w.y[k];
    const x1 = w.x[k + 1] - this.ax, z1 = w.z[k + 1] - this.az, y1 = w.y[k + 1];
    const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
    const L = len3(dx, dy, dz) || 1;
    _qx.setFromAxisAngle(RIGHT, -Math.asin(Math.max(-1, Math.min(1, dy / L))));
    q.setFromAxisAngle(UP, Math.atan2(dx, dz)).multiply(_qx);
    _v.set(0, -SPAN.thick / 2, 0).applyQuaternion(q);
    c.set((x0 + x1) / 2 + _v.x, (y0 + y1) / 2 + _v.y, (z0 + z1) / 2 + _v.z);
    return L;
  }

  /** Cap centre Y of pier k (relative frame = world Y). */
  capY(k: number): number {
    return this.w.y[k] - SPAN.thick - 0.24 - CAP.hy;
  }
  /** Clear height under pier k's cap (m); below WORKS.minClear = no pier (the ramp rests on the ground). */
  clear(k: number): number {
    return this.capY(k) - CAP.hy - this.w.g[k];
  }
  yawAt(k: number): number {
    return Math.atan2(this.w.dx[k], this.w.dz[k]);
  }

  /** (Re)place every rest instance from the site data + `built` (spans, piers, caps, rebar, barriers, blocks). */
  layout(): void {
    const w = this.w, n = w.n;
    const S = this.spans, P = this.piers, Cp = this.caps, R = this.rebar;
    for (let k = 0; k < n - 1; k++) {
      if (spanBuilt(w, k, this.built) && !this.spanDown[k]) {
        const L = this.spanFrame(k, _p, _q);
        _m.compose(_p, _q, _sc.set(1, 1, L));
        S.setMatrixAt(k, _m);
      } else S.setMatrixAt(k, ZERO);
    }
    for (let k = 0; k < n; k++) {
      const kind = pierKind(w, k, this.built);
      const clear = this.clear(k);
      const yaw = this.yawAt(k);
      _q.setFromAxisAngle(UP, yaw);
      const bottom = w.g[k] - 5;
      const capBottom = this.capY(k) - CAP.hy;
      const hasCol = kind >= 2 && clear >= WORKS.minClear && !this.pierDown[k];
      if (hasCol) {
        // lone columns stop 4 m short (still pouring), with starter bars on top
        const top = kind === 2 ? capBottom - 4 : capBottom;
        const h = Math.max(1, top - bottom);
        _m.compose(_p.set(w.x[k] - this.ax, bottom + h / 2, w.z[k] - this.az), _q, _sc.set(1, h, 1));
        P.setMatrixAt(k, _m);
        if (kind === 2) {
          _m.compose(_p.set(w.x[k] - this.ax, top - 0.7, w.z[k] - this.az), _q, _sc.set(0.9, 0.45, 0.9));
          R.setMatrixAt(n + k, _m);
        } else R.setMatrixAt(n + k, ZERO);
      } else {
        P.setMatrixAt(k, ZERO);
        R.setMatrixAt(n + k, ZERO);
      }
      if (hasCol && kind >= 3) {
        _m.compose(_p.set(w.x[k] - this.ax, this.capY(k), w.z[k] - this.az), _q, _sc.set(1, 1, 1));
        Cp.setMatrixAt(k, _m);
      } else Cp.setMatrixAt(k, ZERO);
      if (kind === 1 && clear >= WORKS.minClear) {
        _m.compose(_p.set(w.x[k] - this.ax, w.g[k] - 0.5, w.z[k] - this.az), _q, _sc.set(1, 1, 1));
        R.setMatrixAt(k, _m);
      } else R.setMatrixAt(k, ZERO);
    }
    // yard: 4 spare girders (2 × 2) on timber blocks beside the ramp
    {
      const y = w.yard;
      _q.setFromAxisAngle(UP, y.yaw);
      const fx = Math.sin(y.yaw), fz = Math.cos(y.yaw), rx = -fz, rz = fx;
      let i = 0;
      for (const lv of [0, 1])
        for (const sd of [-1, 1]) {
          if (lv === 1 && sd > 0) {
            // the top row is offset (one girder sits across the gap: knock the stack and it slides)
            _p.set(y.x - this.ax + rx * 0, y.y + 0.6 + SPAN.thick * 1.5 + 0.4, y.z - this.az + rz * 0);
          } else _p.set(y.x - this.ax + rx * sd * 7.4 * (lv ? 0 : 1), y.y + 0.6 + SPAN.thick / 2 + lv * (SPAN.thick + 0.4), y.z - this.az + rz * sd * 7.4 * (lv ? 0 : 1));
          if (lv === 1 && sd < 0) _p.y = -999; // three girders + the one on top (the fourth is on the carrier)
          _m.compose(_p, _q, _sc.set(1, 1, 40));
          this.spans.setMatrixAt(this.yardSlot + i, _p.y < -900 ? ZERO : _m);
          i++;
        }
    }
    this.layoutBlocks();
    this.layoutBarriers();
    S.instanceMatrix.needsUpdate = true;
    P.instanceMatrix.needsUpdate = true;
    Cp.instanceMatrix.needsUpdate = true;
    R.instanceMatrix.needsUpdate = true;
  }

  /** One block instance (relative centre, yaw, pitch, size, colour). Returns the slot or −1. */
  private block(x: number, y: number, z: number, yaw: number, sx: number, sy: number, sz: number, r: number, g: number, b: number, pitch = 0): number {
    const i = this.blockTop;
    if (i >= this.blocks.count) return -1;
    this.blockTop++;
    _e.set(pitch, yaw, 0, 'YXZ');
    _q.setFromEuler(_e);
    _m.compose(_p.set(x, y, z), _q, _sc.set(sx, sy, sz));
    this.blocks.setMatrixAt(i, _m);
    this.blocks.setColorAt(i, _col.setRGB(r, g, b));
    return i;
  }

  /** Static dressing: ROAD CLOSED gantry, gap / end lips, cranes, mixers, floodlights. */
  layoutBlocks(): void {
    const w = this.w, n = w.n;
    for (let i = LAUNCHER_SLOTS; i < this.blockTop; i++) this.blocks.setMatrixAt(i, ZERO);
    this.blockTop = LAUNCHER_SLOTS;
    // ROAD CLOSED gantry on the ramp, ~30 m up
    {
      const k = 1;
      const t = 0.7;
      const x = w.x[0] + (w.x[k] - w.x[0]) * t - this.ax, z = w.z[0] + (w.z[k] - w.z[0]) * t - this.az, y = w.y[0] + (w.y[k] - w.y[0]) * t;
      const yaw = this.yawAt(0);
      const rx = -Math.cos(yaw), rz = Math.sin(yaw);
      for (const sd of [-1, 1]) this.block(x + rx * sd * 6.8, y + 3, z + rz * sd * 6.8, yaw, 0.35, 6, 0.35, 0.9, 0.9, 0.88);
      this.block(x, y + 5.6, z, yaw, 13.4, 1.6, 0.2, 0.86, 0.1, 0.07);
      this.block(x, y + 5.6, z - 0.02, yaw, 9, 0.5, 0.24, 0.98, 0.98, 0.98);
    }
    // lips at every mid-air deck end: the last 12 m rise 4° (the jump)
    for (const end of this.deckEnds()) {
      const k = end.k, d = end.dir; // d: +1 = the deck runs toward +k and ends at pier k
      const yaw = Math.atan2(w.dx[k] * d, w.dz[k] * d);
      const fx = Math.sin(yaw), fz = Math.cos(yaw);
      const L = 12, a = (4 * Math.PI) / 180;
      const cx = w.x[k] - this.ax - fx * (L / 2 + 0.5), cz = w.z[k] - this.az - fz * (L / 2 + 0.5);
      this.block(cx, w.y[k] + Math.sin(a) * L * 0.5 - 0.3, cz, yaw, 10.6, 0.6, L, 0.86, 0.62, 0.12, -a);
    }
    // tower cranes beside the next piers (tower + jib + counter-jib + weight + cab)
    for (const k of w.cranes) {
      if (k >= n) continue;
      const yaw = this.yawAt(k);
      const rx = -Math.cos(yaw), rz = Math.sin(yaw);
      const bx = w.x[k] - this.ax + rx * 13, bz = w.z[k] - this.az + rz * 13;
      const g = w.g[k];
      const H = Math.max(30, w.y[k] - g + 24);
      this.block(bx, g + H / 2 - 2, bz, yaw, 2, H + 4, 2, 0.98, 0.78, 0.1);
      const jy = yaw + 0.6 + (k % 3) * 0.7;
      const jx = Math.sin(jy), jz = Math.cos(jy);
      this.block(bx + jx * 22, g + H + 0.6, bz + jz * 22, jy, 1.3, 1.6, 52, 0.98, 0.78, 0.1);
      this.block(bx - jx * 9, g + H + 0.6, bz - jz * 9, jy, 1.4, 1.4, 16, 0.98, 0.78, 0.1);
      this.block(bx - jx * 15, g + H - 0.6, bz - jz * 15, jy, 3, 2.6, 3, 0.5, 0.5, 0.52);
      this.block(bx + jx * 1.8, g + H - 1.4, bz + jz * 1.8, jy, 1.8, 2, 1.8, 0.95, 0.95, 0.92);
      this.block(bx, g + H + 4, bz, jy, 0.8, 7, 0.8, 0.98, 0.78, 0.1);
      // hook line + a load of rebar hanging
      this.block(bx + jx * 34, g + H - 9, bz + jz * 34, jy, 0.08, 18, 0.08, 0.15, 0.15, 0.15);
      this.block(bx + jx * 34, g + H - 18.5, bz + jz * 34, jy, 1.2, 0.8, 6, 0.5, 0.26, 0.14);
    }
    // mixers + a pump truck at the ground of the next piers ahead of the front
    {
      const f = frontOf(w, this.built);
      const k = Math.min(n - 1, f + 2);
      const yaw = this.yawAt(k) + 0.4;
      const fx = Math.sin(yaw), fz = Math.cos(yaw), rx = -fz, rz = fx;
      for (let q = 0; q < 3; q++) {
        const cx = w.x[k] - this.ax + rx * (-12 + q * 6.5), cz = w.z[k] - this.az + rz * (-12 + q * 6.5) + fz * 4 * q;
        const gy = w.g[k];
        const pump = q === 2;
        this.block(cx, gy + 1.0, cz, yaw, 2.5, 1.0, 9, 0.2, 0.2, 0.22);
        this.block(cx + fx * 3.6, gy + 2.3, cz + fz * 3.6, yaw, 2.5, 2.0, 1.8, pump ? 0.9 : 0.95, pump ? 0.25 : 0.95, pump ? 0.1 : 0.92);
        if (pump) this.block(cx - fx * 1, gy + 6 + 4, cz - fz * 1, yaw, 0.6, 0.6, 24, 0.9, 0.25, 0.1, -0.55);
        else this.block(cx - fx * 1.2, gy + 2.9, cz - fz * 1.2, yaw, 2.3, 2.3, 5, 0.92, 0.42, 0.12, 0.18);
      }
    }
    // floodlight towers on the finished deck (every 4th pier, right parapet): pole + lamp head (emissive at night)
    for (let k = 2; k < n - 1; k += 4) {
      if (!spanBuilt(w, k, this.built) || this.spanDown[k]) continue;
      const yaw = this.yawAt(k);
      const rx = -Math.cos(yaw), rz = Math.sin(yaw);
      const x = w.x[k] - this.ax + rx * 5.9, z = w.z[k] - this.az + rz * 5.9;
      this.block(x, w.y[k] + 7, z, yaw, 0.35, 14, 0.35, 0.6, 0.6, 0.62);
      this.block(x - rx * 0.8, w.y[k] + 14.2, z - rz * 0.8, yaw, 2.6, 0.9, 0.7, 1.0, 0.98, 0.9, 0.3);
    }
    this.blocks.instanceMatrix.needsUpdate = true;
    if (this.blocks.instanceColor) this.blocks.instanceColor.needsUpdate = true;
  }

  /** Mid-air deck ends: front of stretch 0 (dir +1) and, for B, the start of stretch 1 (dir −1). */
  deckEnds(): { k: number; dir: number }[] {
    const w = this.w;
    const out: { k: number; dir: number }[] = [];
    const f = frontOf(w, this.built);
    const N = w.n - 1;
    if (f < N && !(w.pattern === 'B' && f >= N - w.f1)) out.push({ k: f, dir: 1 });
    if (w.pattern === 'B' && f < N - w.f1) out.push({ k: N - w.f1, dir: -1 });
    return out;
  }

  private layoutBarriers(): void {
    const w = this.w, B = this.barriers;
    for (let i = 0; i < B.count; i++) B.setMatrixAt(i, ZERO);
    const prev = this.barrierGroups;
    this.barrierGroups = [];
    let slot = 0;
    const row = (x: number, y: number, z: number, yaw: number, cnt: number, kind: 'foot' | 'end') => {
      const old = prev.find((g) => g.kind === kind && len2(g.x - x, g.z - z) < 2);
      const grp: BarrierGroup = { x, y, z, slot0: slot, count: cnt, down: old?.down ?? false, kind };
      const rx = -Math.cos(yaw), rz = Math.sin(yaw);
      _q.setFromAxisAngle(UP, yaw + Math.PI / 2);
      for (let i = 0; i < cnt; i++) {
        const l = (i - (cnt - 1) / 2) * 2.05;
        _m.compose(_p.set(x + rx * l, y, z + rz * l), _q, _sc.set(1, 1, 1));
        if (!grp.down) B.setMatrixAt(slot, _m);
        B.setColorAt(slot, _col.setRGB(1, i % 2 ? 1 : 0.92, i % 2 ? 1 : 0.86));
        slot++;
      }
      this.barrierGroups.push(grp);
    };
    // ramp foot: across the ramp, 12 m up
    {
      const t = 0.3;
      const x = w.x[0] + (w.x[1] - w.x[0]) * t - this.ax, z = w.z[0] + (w.z[1] - w.z[0]) * t - this.az, y = w.y[0] + (w.y[1] - w.y[0]) * t;
      row(x, y, z, this.yawAt(0), 5, 'foot');
    }
    for (const end of this.deckEnds()) {
      const k = end.k;
      const yaw = Math.atan2(w.dx[k] * end.dir, w.dz[k] * end.dir);
      const fx = Math.sin(yaw), fz = Math.cos(yaw);
      row(w.x[k] - this.ax - fx * 26, w.y[k], w.z[k] - this.az - fz * 26, yaw, 6, 'end');
    }
    B.instanceMatrix.needsUpdate = true;
    if (B.instanceColor) B.instanceColor.needsUpdate = true;
  }

  /** Burst a barrier group (driven through / blasted): hidden + orange-white debris flung forward. */
  burstBarriers(g: BarrierGroup, vel: THREE.Vector3 | null): void {
    if (g.down) return;
    g.down = true;
    for (let i = 0; i < g.count; i++) this.barriers.setMatrixAt(g.slot0 + i, ZERO);
    this.barriers.instanceMatrix.needsUpdate = true;
    _v.set(g.x + this.root.position.x, g.y + 0.6, g.z + this.root.position.z);
    try {
      this.ctx.damage?.debris.burst(_v, { count: 12, size: 0.55, look: 'soft', color: 0xff3a1a, speed: 10, velocity: vel ?? undefined });
      this.ctx.damage?.debris.burst(_v, { count: 6, size: 0.5, look: 'soft', color: 0xf4f4f0, speed: 9, velocity: vel ?? undefined });
      this.ctx.fx.dust(_v, 0.5);
    } catch {
      /* pools */
    }
  }

  // ───────────────────────────── D03 ─────────────────────────────
  register(): void {
    const col = this.ctx.collapse;
    if (!col || this.disposed) return;
    if (this.h) {
      try {
        this.h.unregister();
      } catch {
        /* */
      }
      this.h = null;
    }
    const w = this.w, n = w.n;
    const segments: SegmentDef[] = [];
    const links: LinkDef[] = [];
    const types: number[] = [], ks: number[] = [];
    const rp = this.root.position;
    const write = (i: number, m: THREE.Matrix4 | null) => this.write(i, m);
    const add = (type: number, k: number, c: THREE.Vector3, half: THREE.Vector3, q: THREE.Quaternion, mass: number, hp: number): number => {
      segments.push({ center: c.clone().add(rp), half: half.clone(), quat: q.clone(), mass, hp, material: 'concrete', write });
      types.push(type);
      ks.push(k);
      return segments.length - 1;
    };
    this.spanSeg.fill(-1);
    this.colSeg.fill(-1);
    this.capSeg.fill(-1);
    this.bearSeg.fill(-1);
    for (let k = 0; k < n; k++) {
      const kind = pierKind(w, k, this.built);
      if (kind < 2 || this.clear(k) < WORKS.minClear) continue;
      _q.setFromAxisAngle(UP, this.yawAt(k));
      const bottom = w.g[k] - 5;
      const top = kind === 2 ? this.capY(k) - CAP.hy - 4 : this.capY(k) - CAP.hy;
      const h = Math.max(1, top - bottom);
      const cs = add(SEG_COL, k, _p.set(w.x[k] - this.ax, bottom + h / 2, w.z[k] - this.az), _v.set(2.2, h / 2, 1.3), _q, 26000 * h, WORKSCFG.pierHp);
      links.push({ a: -1, b: cs, strength: 1 });
      this.colSeg[k] = cs;
      if (kind >= 3) {
        const cp = add(SEG_CAP, k, _p.set(w.x[k] - this.ax, this.capY(k), w.z[k] - this.az), _v.set(CAP.hx, CAP.hy, CAP.hz), _q, 380000, WORKSCFG.capHp);
        links.push({ a: cs, b: cp, strength: 1 });
        this.capSeg[k] = cp;
      }
    }
    for (let k = 0; k < n - 1; k++) {
      if (!spanBuilt(w, k, this.built)) continue;
      const L = this.spanFrame(k, _p, _q);
      const ss = add(SEG_SPAN, k, _p, _v.set(SPAN.width / 2, SPAN.thick / 2, L / 2), _q, WORKSCFG.spanMass, Infinity);
      this.spanSeg[k] = ss;
      for (const e of [0, 1]) {
        const j = k + e;
        const fz = (e ? 1 : -1) * (L / 2 - 1.2);
        _v.set(0, -SPAN.thick / 2 + 0.2, fz).applyQuaternion(_q);
        const c = _p.clone().add(_v);
        const sup = this.capSeg[j];
        const b = add(SEG_BEAR, k, c, _sc.set(3.6, 0.25, 0.9), _q, 2000, WORKSCFG.capHp);
        links.push({ a: sup >= 0 ? sup : -1, b, strength: 1 });
        links.push({ a: b, b: ss, strength: 0.4 });
        this.bearSeg[k * 2 + e] = b;
      }
    }
    this.segType = Int8Array.from(types);
    this.segK = Int32Array.from(ks);
    if (!segments.length) return;
    try {
      this.h = col.register({
        name: this.w.name, kind: 'bridge', segments, links, mode: 'auto', riders: true, group: `works:${w.id}`, damageKind: 'structure',
        onFall: (s) => this.onFall(s),
        onLand: (p, e) => this.cb.onLand(this, p, e),
        onRestore: () => this.onRestore(),
      });
      this.regCount++;
    } catch (err) {
      reportError('[works] D03 register failed', err);
    }
  }

  private write(i: number, m: THREE.Matrix4 | null): void {
    if (this.disposed) return;
    const t = this.segType[i], k = this.segK[i];
    if (t === SEG_BEAR) return;
    const mesh = t === SEG_SPAN ? this.spans : t === SEG_COL ? this.piers : this.caps;
    if (!m) {
      mesh.setMatrixAt(k, ZERO);
      if (t === SEG_COL) this.rebar.setMatrixAt(this.w.n + k, ZERO);
    } else {
      if (t === SEG_SPAN && this.h?.segment?.(i, _seg)) _s.makeScale(1, 1, _seg.half.z * 2);
      else if (t === SEG_COL && this.h?.segment?.(i, _seg)) _s.makeScale(1, _seg.half.y * 2, 1);
      else _s.identity();
      _m.multiplyMatrices(m, _s);
      const rp = this.root.position;
      _m.elements[12] -= rp.x;
      _m.elements[13] -= rp.y;
      _m.elements[14] -= rp.z;
      mesh.setMatrixAt(k, _m);
    }
    mesh.instanceMatrix.needsUpdate = true;
    // moving / gone = down (at rest after a restore: D03 writes the rest frame and calls onRestore)
    if (t === SEG_SPAN) {
      if (!this.spanDown[k]) this.fallen++;
      this.spanDown[k] = 1;
    } else if (t === SEG_COL) this.pierDown[k] = 1;
  }

  private onFall(segs: number[]): void {
    this.cb.onFall(this, segs);
  }

  private onRestore(): void {
    this.spanDown.fill(0);
    this.pierDown.fill(0);
    this.fallen = 0;
    for (const g of this.barrierGroups) g.down = false;
    this.layout();
    this.cb.onRestore(this);
  }

  /** The deck grew (Launcher / `works build`): re-place, re-register, rebuild colliders. */
  setBuilt(b: number): void {
    this.built = b;
    if (!this.ready) return;
    this.layout();
    if (!this.h?.broken) this.register();
    this.removeColliders();
    this.addColliders();
  }

  // ───────────────────────────── colliders ─────────────────────────────
  addColliders(): void {
    const st = this.ctx.colliders;
    if (!st) return;
    const w = this.w, n = w.n;
    const per = 6;
    for (let k0 = 0; k0 < n - 1; k0 += per) {
      const k1 = Math.min(n - 1, k0 + per);
      let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let k = k0; k <= k1; k++) {
        minX = Math.min(minX, w.x[k]);
        maxX = Math.max(maxX, w.x[k]);
        minZ = Math.min(minZ, w.z[k]);
        maxZ = Math.max(maxZ, w.z[k]);
        minY = Math.min(minY, w.g[k] - 6);
        maxY = Math.max(maxY, w.y[k] + 4);
      }
      const pad = 12;
      const id = st.addStatic('works', { minX: minX - pad, minY, minZ: minZ - pad, maxX: maxX + pad, maxY, maxZ: maxZ + pad }, () => this.buildColliders(k0, k1));
      this.colIds.push(id);
    }
    // yard girders (static until the yard wakes)
    const y = w.yard;
    const id = st.addStatic('works', { minX: y.x - 30, minY: y.y - 2, minZ: y.z - 30, maxX: y.x + 30, maxY: y.y + 12, maxZ: y.z + 30 }, () => this.yardColliders());
    this.colIds.push(id);
  }

  removeColliders(): void {
    for (const id of this.colIds) this.ctx.colliders?.remove(id);
    this.colIds.length = 0;
  }

  private buildColliders(k0: number, k1: number): RAPIER.Collider[] {
    const out: RAPIER.Collider[] = [];
    if (this.disposed) return out;
    const { physics } = this.ctx;
    const wd = physics.world;
    const w = this.w;
    const grp = groups(G.WORLD);
    const rp = this.root.position;
    const h = this.h;
    for (let k = k0; k < k1; k++) {
      if (!spanBuilt(w, k, this.built)) continue;
      const L = this.spanFrame(k, _p, _q);
      _p.add(rp);
      const handles: number[] = [];
      // deck slab: its top = the deck top
      _v.set(0, SPAN.thick / 2 - 0.5, 0).applyQuaternion(_q);
      const deck = wd.createCollider(
        RAPIER.ColliderDesc.cuboid(SPAN.width / 2, 0.5, L / 2 + 0.05).setTranslation(_p.x + _v.x, _p.y + _v.y, _p.z + _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(grp).setFriction(1),
      );
      physics.tag(deck, { kind: 'road', material: 'asphalt', data: { works: w.id, span: k } });
      out.push(deck);
      handles.push(deck.handle);
      // box girder body under it
      _v.set(0, -0.55, 0).applyQuaternion(_q);
      const body = wd.createCollider(
        RAPIER.ColliderDesc.cuboid(3.4, SPAN.thick / 2 - 0.5, L / 2).setTranslation(_p.x + _v.x, _p.y + _v.y, _p.z + _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(grp),
      );
      physics.tag(body, { kind: 'staticProp', material: 'concrete', data: { works: w.id } });
      out.push(body);
      handles.push(body.handle);
      for (const sd of [-1, 1]) {
        _v.set(sd * (SPAN.width / 2 - 0.28), SPAN.thick / 2 + SPAN.parapet / 2, 0).applyQuaternion(_q);
        const pc = wd.createCollider(
          RAPIER.ColliderDesc.cuboid(0.28, SPAN.parapet / 2, L / 2).setTranslation(_p.x + _v.x, _p.y + _v.y, _p.z + _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(grp).setFriction(0.4),
        );
        physics.tag(pc, { kind: 'staticProp', material: 'concrete', data: { works: w.id } });
        out.push(pc);
        handles.push(pc.handle);
      }
      const si = this.spanSeg[k];
      if (si >= 0) h?.bindColliders?.(si, handles);
      if (this.spanDown[k]) for (const c of handles) wd.getCollider(c)?.setEnabled(false);
    }
    // lips (the jump): a pitched cuboid at each mid-air end inside this group
    for (const end of this.deckEnds()) {
      const k = end.k;
      if (k < k0 || k > k1 || this.spanDown[Math.max(0, end.dir > 0 ? k - 1 : k)]) continue;
      const yaw = Math.atan2(w.dx[k] * end.dir, w.dz[k] * end.dir);
      const a = (4 * Math.PI) / 180;
      const fx = Math.sin(yaw), fz = Math.cos(yaw);
      _e.set(-a, yaw, 0, 'YXZ');
      _q.setFromEuler(_e);
      const lip = wd.createCollider(
        RAPIER.ColliderDesc.cuboid(5.3, 0.3, 6).setTranslation(w.x[k] - this.ax - fx * 6.5 + rp.x, w.y[k] + Math.sin(a) * 6 - 0.3, w.z[k] - this.az - fz * 6.5 + rp.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(grp).setFriction(1),
      );
      physics.tag(lip, { kind: 'road', material: 'metal', data: { works: w.id, lip: 1 } });
      out.push(lip);
      const si = this.spanSeg[end.dir > 0 ? k - 1 : k];
      if (si >= 0) h?.bindColliders?.(si, [lip.handle]);
    }
    // piers: column + cap cuboids from the D03 rest boxes
    for (let k = k0; k <= k1; k++) {
      if (k === k1 && k1 !== w.n - 1) continue;
      for (const si of [this.colSeg[k], this.capSeg[k]]) {
        if (si < 0 || !h?.segment?.(si, _seg)) continue;
        const c = wd.createCollider(
          RAPIER.ColliderDesc.cuboid(_seg.half.x, _seg.half.y, _seg.half.z)
            .setTranslation(_seg.center.x, _seg.center.y, _seg.center.z)
            .setRotation({ x: _seg.quat.x, y: _seg.quat.y, z: _seg.quat.z, w: _seg.quat.w })
            .setCollisionGroups(grp),
        );
        physics.tag(c, { kind: 'staticProp', material: 'concrete', data: { works: w.id, pier: k } });
        out.push(c);
        h.bindColliders?.(si, [c.handle]);
        if (!h.alive(si)) c.setEnabled(false);
      }
    }
    return out;
  }

  private yardColliders(): RAPIER.Collider[] {
    const out: RAPIER.Collider[] = [];
    if (this.disposed) return out;
    const wd = this.ctx.physics.world;
    const grp = groups(G.WORLD);
    const rp = this.root.position;
    for (let i = 0; i < 4; i++) {
      this.spans.getMatrixAt(this.yardSlot + i, _m);
      _m.decompose(_p, _q, _sc);
      if (_sc.z < 1) continue;
      const c = wd.createCollider(
        RAPIER.ColliderDesc.cuboid(SPAN.width / 2, SPAN.thick / 2, 20).setTranslation(_p.x + rp.x, _p.y, _p.z + rp.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(grp),
      );
      this.ctx.physics.tag(c, { kind: 'staticProp', material: 'concrete', data: { works: this.w.id, yard: i } });
      out.push(c);
    }
    return out;
  }

  /** Distance along the deck axis (m from pier 0) of a LOCAL point, + lateral offset and the deck top there. */
  project(lx: number, lz: number, out: { along: number; lat: number; k: number; y: number }): boolean {
    const w = this.w, rp = this.root.position;
    const x = lx - rp.x, z = lz - rp.z;
    let best = Infinity;
    let acc = 0;
    let found = false;
    for (let k = 0; k < w.n - 1; k++) {
      const x0 = w.x[k] - this.ax, z0 = w.z[k] - this.az, x1 = w.x[k + 1] - this.ax, z1 = w.z[k + 1] - this.az;
      const dx = x1 - x0, dz = z1 - z0;
      const L = len2(dx, dz) || 1;
      const t = ((x - x0) * dx + (z - z0) * dz) / (L * L);
      if (t >= -0.02 && t <= 1.02) {
        const lat = ((x - x0) * -dz + (z - z0) * dx) / L;
        if (Math.abs(lat) < Math.abs(best)) {
          best = lat;
          out.along = acc + t * L;
          out.lat = lat;
          out.k = k;
          const tt = Math.max(0, Math.min(1, t));
          out.y = w.y[k] + (w.y[k + 1] - w.y[k]) * tt;
          found = true;
        }
      }
      acc += L;
    }
    return found;
  }

  /** Along-axis distance of pier k (m). */
  alongOf(k: number): number {
    return this.acc[Math.max(0, Math.min(this.w.n - 1, k))];
  }

  /** Relative point on the planned deck top at `along` m from pier 0 (clamped), + unit horizontal direction. */
  pointAt(along: number, out: { x: number; y: number; z: number; dx: number; dz: number }): void {
    const w = this.w, A = this.acc, n = w.n;
    let k = 0;
    while (k < n - 2 && A[k + 1] < along) k++;
    const L = A[k + 1] - A[k] || 1;
    const t = Math.max(0, Math.min(1, (along - A[k]) / L));
    out.x = w.x[k] + (w.x[k + 1] - w.x[k]) * t - this.ax;
    out.z = w.z[k] + (w.z[k + 1] - w.z[k]) * t - this.az;
    out.y = w.y[k] + (w.y[k + 1] - w.y[k]) * t;
    out.dx = (w.x[k + 1] - w.x[k]) / L;
    out.dz = (w.z[k + 1] - w.z[k]) / L;
  }

  dispose(): void {
    this.disposed = true;
    this.removeColliders();
    try {
      this.h?.unregister();
    } catch {
      /* D03 gone */
    }
    this.h = null;
    this.root.removeFromParent();
    for (const m of [this.spans, this.piers, this.caps, this.rebar, this.barriers, this.blocks]) m?.dispose();
  }
}
