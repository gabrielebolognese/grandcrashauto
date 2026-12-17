import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { G, groups, RAPIER } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { CELL, RAMP } from '../../fx/textures';
import type { GameContext } from '../../game/contracts';
import type { StructureHandle } from '../collapse/types';
import { STORM_LAT, treeCell, type TreeSite } from '../../terrain/storm/kit';
import { fxKit } from '../lightning/util';
import type { ArcMesh } from './arcs';
import { BS } from './config';
import type { RealmTarget } from './core';
import { stormInstanced, treeBranchGeo, treeSectionGeo, TREE_N, TREE_Q, TREE_R0 } from './models';
import { LazyCells } from './lazy';
import { treeOk } from './sites';

/**
 * B25 · the lightning trees: one colossal dead tree per 10 km cell, 1.1–1.3 km tall, a charred trunk with blue glass
 * seams and ~24 branches of blue glass that glow (2 instanced draws: trunk sections + branches). The realm scheduler
 * hits the nearest one every 2–4 s (core.ts `treeTarget`: a random glass branch tip or the crown); every strike makes
 * the whole tree flare and runs current down the trunk into a ring of light at its foot. Within 2.5 km it gets trunk
 * colliders and ONE D03 column (5 sections): a big enough hit (a jumbo, missiles at the foot, `storm tree fell`) fells
 * it — a 1 km fall drawn from D03's frames (branches ride their section). Down until a world restore.
 */

const N = TREE_N;
const rr = (a: number, b: number) => a + Math.random() * (b - a);
const UP = new THREE.Vector3(0, 1, 0);
const ONE = new THREE.Vector3(1, 1, 1);
const _m = new THREE.Matrix4();
const _f = new THREE.Matrix4();
const _t = new THREE.Matrix4();
const _b = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _fq = new THREE.Quaternion();
const _fp = new THREE.Vector3();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _a = new THREE.Vector3();
const _c = new THREE.Vector3();
const COL_DOWN = new THREE.Color(4, 6.5, 10);

interface Branch {
  /** Section it hangs on, its rest matrix relative to the tree base frame (yawed), tip in that frame. */
  seg: number;
  m: THREE.Matrix4;
  tip: THREE.Vector3;
}

export interface LTree {
  key: string;
  s: TreeSite;
  ax: number;
  az: number;
  y: number;
  H: number;
  r0: number;
  hs: number;
  yaw: number;
  state: number;
  st: StructureHandle | null;
  body: RAPIER.RigidBody | null;
  cols: number[][];
  pose: Float64Array;
  mode: Uint8Array;
  branches: Branch[];
  flash: number;
  strikes: number;
  pinT: number;
  target: RealmTarget;
}

/** Deterministic little PRNG (branch layout per tree). */
function prng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class LightningTrees {
  readonly group = new THREE.Group();
  readonly targets: RealmTarget[] = [];
  private trunk: THREE.InstancedMesh;
  private limbs: THREE.InstancedMesh;
  private cells = new Map<string, LTree | null>();
  /** ASK-T1-mxr54ybz: cold cells are made in ctx.tasks slices (lazy.ts), the scan reads what exists. */
  private lazy: LazyCells<LTree>;
  private lazyT = 0;
  private live: LTree[] = [];
  private down = new Map<string, { pose: Float64Array; mode: Uint8Array }>();
  private dirty = true;
  private scanT = 0;
  private lastX = NaN;
  private lastZ = NaN;
  private time = 0;
  private fx = 0;
  private fz = 0;
  /** The shared target the realm's tree timer hands E03 (moved to a branch tip per bolt). */
  private hot: RealmTarget = { x: 0, y: 0, z: 0, height: 0, mul: 1.5, kind: 'tree', rec: null };
  stats = { trees: 0, struck: 0, felled: 0, physics: 0 };

  constructor(private ctx: GameContext, private arcs: ArcMesh) {
    this.lazy = new LazyCells<LTree>(ctx, this.cells, (key, i, j) => {
      const s = treeCell(i, j, CONFIG.game.seed, { i: 0, j: 0, ax: 0, az: 0, H: 0, yaw: 0, seed: 0 });
      return s && treeOk(s) ? this.make(key, s) : null;
    });
    this.trunk = stormInstanced(treeSectionGeo(), 96, 'biomeStorm');
    this.limbs = stormInstanced(treeBranchGeo(), 720, 'biomeStorm');
    this.group.add(this.trunk, this.limbs);
    this.group.name = 'storm.trees';
    this.group.userData.owner = 'biomeStorm';
  }

  geometries(): THREE.BufferGeometry[] {
    return [this.trunk.geometry, this.limbs.geometry];
  }

  private drawR(): number {
    const l = this.ctx.quality.level;
    return l === 'low' ? 8000 : l === 'medium' ? 12000 : 18000;
  }

  // ─────────────────────────────── scan ───────────────────────────────

  private scan(fx: number, fz: number): void {
    const C = STORM_LAT.treeCell;
    const R = this.drawR();
    const n = Math.ceil(R / C);
    const i0 = Math.floor(fx / C);
    const j0 = Math.floor(fz / C);
    const keep: LTree[] = [];
    this.lazy.begin();
    for (let di = -n; di <= n; di++) {
      for (let dj = -n; dj <= n; dj++) {
        const i = i0 + di;
        const j = j0 + dj;
        const t = this.lazy.get(`${i}_${j}`, i, j, len2((i + 0.5) * C - fx, (j + 0.5) * C - fz));
        if (!t) continue;
        if (len2(t.ax - fx, t.az - fz) > R + 2000 && t.state !== 1) {
          this.unload(t);
          continue;
        }
        keep.push(t);
      }
    }
    for (const t of this.live) if (!keep.includes(t)) {
      if (t.state === 1) keep.push(t);
      else this.unload(t);
    }
    this.live = keep;
    if (this.cells.size > 400) for (const [k, t] of this.cells) if (!t || len2(t.ax - fx, t.az - fz) > R * 4) this.cells.delete(k);
    this.stats.trees = keep.length;
    this.rebuildTargets();
    this.dirty = true;
  }

  private make(key: string, s: TreeSite): LTree {
    const o = this.ctx.origin.offset;
    let y = 0;
    try {
      y = this.ctx.world.groundHeightAt(s.ax - o.x, s.az - o.z);
    } catch {
      y = 0;
    }
    const H = s.H;
    const t: LTree = {
      key, s, ax: s.ax, az: s.az, y: y - 4, H, r0: H * TREE_R0, hs: H / N, yaw: s.yaw, state: 0, st: null, body: null, cols: [],
      pose: new Float64Array(N * 7), mode: new Uint8Array(N), branches: [], flash: 0, strikes: 0, pinT: 0,
      target: { x: 0, y: 0, z: 0, height: H, mul: 1.5, kind: 'tree', rec: null },
    };
    t.target.rec = t;
    // branches: golden-angle spiral up the upper 2/3, angled up, longest low; roots: the same glass-veined limbs
    // spread down and out around the foot
    const rnd = prng(s.seed);
    const nb = 22 + Math.floor(rnd() * 6);
    const e = new THREE.Euler();
    const q = new THREE.Quaternion();
    for (let k = 0; k < nb; k++) {
      const u = k / (nb - 1);
      const h = H * (0.34 + 0.6 * u + (rnd() - 0.5) * 0.04);
      const az = k * 2.399963 + rnd() * 0.5;
      const up = 0.35 + 0.5 * u + (rnd() - 0.5) * 0.2; // elevation (rad from horizontal)
      const L = H * (0.34 - 0.2 * u) * (0.75 + 0.5 * rnd());
      const rAt = t.r0 * Math.pow(TREE_Q, (h / H) * N) * 0.45;
      e.set(0, 0, 0);
      // +Y → direction (cos up · (cos az, sin az), sin up)
      const dir = new THREE.Vector3(Math.cos(up) * Math.cos(az), Math.sin(up), Math.cos(up) * Math.sin(az));
      q.setFromUnitVectors(UP, dir);
      const m = new THREE.Matrix4().compose(new THREE.Vector3(dir.x * rAt, h, dir.z * rAt), q, new THREE.Vector3(L, L, L));
      t.branches.push({ seg: Math.min(N - 1, Math.floor(h / t.hs)), m, tip: new THREE.Vector3(0, 1, 0).applyMatrix4(m) });
    }
    // the crown: three last limbs straight up off the top
    for (let k = 0; k < 3; k++) {
      const az = k * 2.1 + rnd();
      const dir = new THREE.Vector3(Math.cos(az) * 0.35, 1, Math.sin(az) * 0.35).normalize();
      q.setFromUnitVectors(UP, dir);
      const L = H * (0.12 + 0.06 * rnd());
      const m = new THREE.Matrix4().compose(new THREE.Vector3(0, H * 0.985, 0), q, new THREE.Vector3(L, L, L));
      t.branches.push({ seg: N - 1, m, tip: new THREE.Vector3(0, 1, 0).applyMatrix4(m) });
    }
    // roots (charred, glass-veined) on section 0
    for (let k = 0; k < 7; k++) {
      const az = (k / 7) * Math.PI * 2 + rnd() * 0.4;
      const dir = new THREE.Vector3(Math.cos(az) * 0.85, -0.42, Math.sin(az) * 0.85).normalize();
      q.setFromUnitVectors(UP, dir);
      const L = H * (0.1 + 0.05 * rnd());
      const m = new THREE.Matrix4().compose(new THREE.Vector3(dir.x * t.r0 * 0.3, H * 0.05, dir.z * t.r0 * 0.3), q, new THREE.Vector3(L * 1.6, L, L * 1.6));
      t.branches.push({ seg: 0, m, tip: new THREE.Vector3(0, 1, 0).applyMatrix4(m) });
    }
    const d = this.down.get(key);
    if (d) {
      t.pose.set(d.pose);
      t.mode.set(d.mode);
      t.state = 2;
    }
    return t;
  }

  private rebuildTargets(): void {
    this.targets.length = 0;
    for (const t of this.live) if (t.state === 0) this.targets.push(t.target);
    this.refreshTargets();
  }

  private refreshTargets(): void {
    const o = this.ctx.origin.offset;
    for (const T of this.targets) {
      const t = T.rec as LTree;
      T.x = t.ax - o.x;
      T.y = t.y + t.H;
      T.z = t.az - o.z;
    }
  }

  /** The realm's tree timer: the nearest standing tree within 6 km of you, aimed at a random glass branch tip. */
  hotTarget(px: number, pz: number): RealmTarget | null {
    const o = this.ctx.origin.offset;
    let best: LTree | null = null;
    let bd = 6000;
    for (const t of this.live) {
      if (t.state !== 0) continue;
      const d = len2(t.ax - o.x - px, t.az - o.z - pz);
      if (d < bd) {
        bd = d;
        best = t;
      }
    }
    if (!best) return null;
    const T = this.hot;
    const b = best.branches[Math.floor(Math.random() * Math.max(1, best.branches.length - 7))];
    if (b && Math.random() < 0.75) {
      _p.copy(b.tip).applyAxisAngle(UP, best.yaw);
      T.x = best.ax - o.x + _p.x;
      T.y = best.y + _p.y;
      T.z = best.az - o.z + _p.z;
    } else {
      T.x = best.ax - o.x;
      T.y = best.y + best.H * 1.08;
      T.z = best.az - o.z;
    }
    T.height = T.y - best.y;
    T.rec = best;
    return T;
  }

  // ─────────────────────────────── physics + D03 ───────────────────────────────

  private build(t: LTree): boolean {
    if (t.body || t.state !== 0) return !!t.body;
    const world = this.ctx.physics.world;
    if (!world) return false;
    const o = this.ctx.origin.offset;
    let body: RAPIER.RigidBody;
    try {
      body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(t.ax - o.x, t.y, t.az - o.z));
    } catch {
      return false;
    }
    t.body = body;
    t.cols = [];
    for (let i = 0; i < N; i++) {
      const hs: number[] = [];
      try {
        const r = t.r0 * Math.pow(TREE_Q, i + 0.5) * 0.48;
        const cd = RAPIER.ColliderDesc.cylinder(t.hs / 2, r).setTranslation(0, (i + 0.5) * t.hs, 0);
        cd.setCollisionGroups(groups(G.WORLD)).setFriction(0.8);
        const c = world.createCollider(cd, body);
        this.ctx.physics.tag(c, { kind: 'building', material: 'wood', data: { lightningTree: t.key } });
        hs.push(c.handle);
      } catch {
        /* degenerate */
      }
      t.cols.push(hs);
    }
    this.stats.physics++;
    const C = this.ctx.collapse;
    if (!C) return true;
    t.mode.fill(0);
    try {
      t.st = C.column({
        base: new THREE.Vector3(t.ax - o.x, t.y, t.az - o.z),
        height: t.H,
        radius: t.r0 * 0.46,
        topRadius: t.r0 * Math.pow(TREE_Q, N) * 0.46,
        segments: N,
        material: 'wood',
        massPerM: 3e5,
        hp: BS.treeSegHp,
        name: `lightning tree ${t.key}`,
        kind: 'tree',
        mode: 'kinematic',
        color: 0x2a1e1a,
        colliders: t.cols,
        write: (i, m) => this.write(t, i, m),
        onFall: () => this.onFall(t),
        onLand: () => this.onLand(t),
        onRestore: () => this.onRestore(t),
      });
    } catch (err) {
      reportError('[biomeStorm] D03 lightning tree failed', err);
      t.st = null;
    }
    return true;
  }

  private unload(t: LTree, force = false): void {
    if (t.state === 1 && !force) return;
    if (t.state !== 0) this.down.set(t.key, { pose: t.pose.slice(), mode: t.mode.slice() });
    if (t.st) {
      const st = t.st;
      t.st = null;
      try {
        st.unregister();
      } catch {
        /* gone */
      }
    }
    if (t.body) {
      try {
        this.ctx.physics.removeBody(t.body);
      } catch {
        /* gone */
      }
      t.body = null;
      t.cols = [];
      this.stats.physics = Math.max(0, this.stats.physics - 1);
    }
  }

  private write(t: LTree, i: number, m: THREE.Matrix4 | null): void {
    if (!t.st || i < 0 || i >= N) return;
    if (!m) t.mode[i] = 2;
    else {
      const e = m.elements;
      const o = this.ctx.origin.offset;
      const k = i * 7;
      t.pose[k] = e[12] + o.x;
      t.pose[k + 1] = e[13];
      t.pose[k + 2] = e[14] + o.z;
      _q.setFromRotationMatrix(m);
      t.pose[k + 3] = _q.x;
      t.pose[k + 4] = _q.y;
      t.pose[k + 5] = _q.z;
      t.pose[k + 6] = _q.w;
      const ry = t.y + (i + 0.5) * t.hs;
      t.mode[i] = Math.abs(t.pose[k] - t.ax) + Math.abs(t.pose[k + 1] - ry) + Math.abs(t.pose[k + 2] - t.az) < 0.05 && Math.abs(_q.w) > 0.999999 ? 0 : 1;
    }
    this.dirty = true;
  }

  private onFall(t: LTree): void {
    if (t.state !== 0) return;
    t.state = 1;
    t.flash = 3;
    this.stats.felled++;
    this.rebuildTargets();
    this.ctx.events.emit('toast', { text: `🌩️ The Lightning Tree is falling · ${(t.H / 1000).toFixed(1)} km`, ms: 2000 });
  }

  private onLand(t: LTree): void {
    t.state = 2;
    this.down.set(t.key, { pose: t.pose.slice(), mode: t.mode.slice() });
  }

  private onRestore(t: LTree): void {
    t.state = 0;
    t.mode.fill(0);
    this.down.delete(t.key);
    this.rebuildTargets();
    this.dirty = true;
  }

  restoreAll(): void {
    this.down.clear();
    for (const t of this.cells.values()) {
      if (!t || t.st) continue;
      t.state = 0;
      t.mode.fill(0);
    }
    this.rebuildTargets();
    this.dirty = true;
  }

  /** Fell a tree (D03, away from you). */
  fell(t: LTree, fromX: number, fromZ: number): string {
    if (t.state !== 0) return 'error: that lightning tree is already down';
    t.pinT = this.time + 8;
    this.build(t);
    if (!t.st?.topple) return 'error: no collapse system (D03) here';
    let dx = t.ax - fromX;
    let dz = t.az - fromZ;
    const l = len2(dx, dz);
    if (l < 1) {
      dx = 1;
      dz = 0;
    } else {
      dx /= l;
      dz /= l;
    }
    try {
      t.st.topple(_c.set(dx, 0, dz), { segment: 1, omega0: 0.03 });
    } catch (err) {
      reportError('[biomeStorm] tree topple failed', err);
      return 'error: the tree would not fall';
    }
    return `🌩️ the Lightning Tree (${Math.round(t.H)} m) is going down, away from you`;
  }

  // ─────────────────────────────── strikes ───────────────────────────────

  /** A bolt connected at a LOCAL point: the tree it hit flares, current runs down into its foot. */
  onStrike(p: THREE.Vector3): void {
    const o = this.ctx.origin.offset;
    for (const t of this.live) {
      if (t.state !== 0) continue;
      const cx = t.ax - o.x;
      const cz = t.az - o.z;
      const R = t.H * 0.45;
      if (Math.abs(p.x - cx) > R || Math.abs(p.z - cz) > R || p.y < t.y + t.H * 0.25 || p.y > t.y + t.H * 1.3) continue;
      t.flash = 2.8;
      t.strikes++;
      this.stats.struck++;
      this.dirty = true;
      // the current runs down the trunk into the ground
      _a.set(cx + rr(-0.3, 0.3) * t.r0, t.y + t.H * rr(0.55, 0.8), cz + rr(-0.3, 0.3) * t.r0);
      _c.set(cx + rr(-0.6, 0.6) * t.r0, t.y + 4, cz + rr(-0.6, 0.6) * t.r0);
      this.arcs.fire(_a, _c, 0.5, Math.max(4, t.r0 * 0.12), COL_DOWN, 0.05, 'tree');
      this.footRing(t, cx, cz);
      return;
    }
  }

  /** A ring of light at the foot (fx glow pool). */
  private footRing(t: LTree, cx: number, cz: number): void {
    const K = fxKit(this.ctx);
    if (!K) return;
    const sp = K.s.reset();
    sp.x = cx;
    sp.y = t.y + 6;
    sp.z = cz;
    sp.stretch = -1;
    sp.cell = CELL.RING;
    sp.ramp = RAMP.SHOCK;
    sp.size0 = t.r0 * 2;
    sp.size1 = t.H * 0.5;
    sp.life = 1.4;
    sp.heat = 2.2;
    sp.tint(0.42, 0.69, 1, 1);
    K.glow.emit(sp, K.time);
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number, fx: number, fz: number): void {
    this.time += dt;
    this.fx = fx;
    this.fz = fz;
    this.scanT -= dt;
    const moved = len2(fx - this.lastX, fz - this.lastZ);
    if (!(moved < 1500) || (this.scanT <= 0 && moved > 500)) {
      this.scanT = 1.5;
      this.lastX = fx;
      this.lastZ = fz;
      this.scan(fx, fz);
    } else if (this.lazy.made && (this.lazyT -= dt) <= 0 && this.lastX === this.lastX) {
      this.lazyT = 0.3;
      this.lazy.made = false;
      this.scan(this.lastX, this.lastZ);
    }
    let builds = 1; // D03 sections + colliders: one tree per frame
    for (const t of this.live) {
      const d = len2(t.ax - fx, t.az - fz);
      if (d < 2500 && t.state === 0 && !t.body && builds > 0) {
        builds--;
        this.build(t);
      } else if (d > 3300 && t.body && t.state !== 1 && this.time > t.pinT) this.unload(t);
      if (t.flash > 0) {
        t.flash = Math.max(0, t.flash - dt * 1.5);
        this.dirty = true;
      }
    }
    this.refreshTargets();
    if (this.dirty) this.writeInstances();
  }

  private writeInstances(): void {
    this.dirty = false;
    const o = this.ctx.origin.offset;
    const gp = this.group.position;
    const fT = this.trunk.geometry.getAttribute('aFlash') as THREE.InstancedBufferAttribute;
    const fL = this.limbs.geometry.getAttribute('aFlash') as THREE.InstancedBufferAttribute;
    const capT = this.trunk.instanceMatrix.count;
    const capL = this.limbs.instanceMatrix.count;
    let nt = 0;
    let nl = 0;
    for (const t of this.live) {
      const bx = t.ax - o.x - gp.x;
      const by = t.y - gp.y;
      const bz = t.az - o.z - gp.z;
      _q.setFromAxisAngle(UP, t.yaw);
      const fl = Math.min(3, t.flash);
      for (let i = 0; i < N && nt < capT; i++) {
        if (t.mode[i] === 2) continue;
        this.frame(t, i, bx, by, bz, _f);
        const w = t.r0 * Math.pow(TREE_Q, i);
        _m.compose(_p.set(0, -t.hs / 2, 0), _q, _s.set(w, t.hs, w));
        _m.premultiply(_f);
        this.trunk.setMatrixAt(nt, _m);
        fT.setX(nt, fl * 0.35);
        nt++;
      }
      // branches ride their section: world = F_seg · T(−rest centre) · B · M_branch
      _b.compose(_p.set(bx, by, bz), _q, ONE);
      for (const br of t.branches) {
        if (nl >= capL) break;
        if (t.mode[br.seg] === 2) continue;
        _m.multiplyMatrices(_b, br.m);
        if (t.mode[br.seg] === 1) {
          this.frame(t, br.seg, bx, by, bz, _f);
          _t.makeTranslation(-bx, -(by + (br.seg + 0.5) * t.hs), -bz);
          _m.premultiply(_t).premultiply(_f);
        }
        this.limbs.setMatrixAt(nl, _m);
        fL.setX(nl, fl);
        nl++;
      }
    }
    this.trunk.count = nt;
    this.limbs.count = nl;
    this.trunk.instanceMatrix.needsUpdate = true;
    this.limbs.instanceMatrix.needsUpdate = true;
    fT.needsUpdate = true;
    fL.needsUpdate = true;
  }

  /** Section i's frame relative to the group (D03's when it moved, else the rest frame, no yaw). */
  private frame(t: LTree, i: number, bx: number, by: number, bz: number, out: THREE.Matrix4): THREE.Matrix4 {
    if (t.mode[i] === 1) {
      const o = this.ctx.origin.offset;
      const gp = this.group.position;
      const k = i * 7;
      _fq.set(t.pose[k + 3], t.pose[k + 4], t.pose[k + 5], t.pose[k + 6]);
      return out.compose(_fp.set(t.pose[k] - o.x - gp.x, t.pose[k + 1] - gp.y, t.pose[k + 2] - o.z - gp.z), _fq, ONE);
    }
    return out.makeTranslation(bx, by + (i + 0.5) * t.hs, bz);
  }

  nearest(ax: number, az: number, standing = true): LTree | null {
    let best: LTree | null = null;
    let bd = Infinity;
    for (const t of this.live) {
      if (standing && t.state !== 0) continue;
      const d = len2(t.ax - ax, t.az - az);
      if (d < bd) {
        bd = d;
        best = t;
      }
    }
    return best;
  }

  clear(): void {
    for (const t of this.live) this.unload(t, true);
    this.live.length = 0;
    this.targets.length = 0;
    this.trunk.count = 0;
    this.limbs.count = 0;
    this.lastX = NaN;
    this.arcs.killOwner('tree');
  }

  dispose(): void {
    this.clear();
    this.lazy.dispose();
    this.group.removeFromParent();
    for (const g of this.geometries()) g.dispose();
    this.trunk.dispose();
    this.limbs.dispose();
  }

  get focus(): { x: number; z: number } {
    return { x: this.fx, z: this.fz };
  }
}
