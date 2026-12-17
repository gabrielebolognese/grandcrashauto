import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { G, groups, RAPIER } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { StructureHandle } from '../collapse/types';
import type { DestructibleHandle } from '../damage/types';
import { STORM_LAT, teslaCell, type TeslaLine } from '../../terrain/storm/kit';
import type { ArcMesh } from './arcs';
import { BS } from './config';
import type { RealmCore, RealmTarget } from './core';
import { stormInstanced, teslaHeadGeo, teslaSectionFarGeo, teslaSectionGeo, TESLA_CR, TESLA_N, TESLA_Q, TESLA_W0 } from './models';
import { LazyCells } from './lazy';
import { teslaOk } from './sites';

/**
 * B25 · the tesla lines: rows of 4–10 lattice towers 300–600 m tall, 1 km apart (kit.ts lattice, accepted where the
 * realm is). Drawn as instanced unit sections (near lattice / far prism LODs) + glowing heads (3 draw calls). Within
 * 1.6 km each tower gets fixed colliders and ONE D03 column (6 sections + the head as its crown): weapons, crashes and
 * `tesla topple` break it and D03 topples it; we draw what D03 writes. Every standing tower near you zaps what comes
 * within 400 m every 2–4 s (your plane takes a real E03 bolt from its head, cars / people D01 'electric' 6 m) or throws
 * arcs to its neighbours. OVERLOAD (toppled, or struck twice in 10 s): blue nova at the head (F01 'storm', D01
 * 'electric' 60 m), the neighbours arc to it, then blow 0.8 s apart down the line both ways (≤ 8 towers), each nova
 * calling a bolt from the clouds onto its stump, each tower toppling (D03). Fallen towers stay down until a world restore.
 */

const N = TESLA_N;
const rr = (a: number, b: number) => a + Math.random() * (b - a);
const UP = new THREE.Vector3(0, 1, 0);
const ONE = new THREE.Vector3(1, 1, 1);
const _m = new THREE.Matrix4();
const _f = new THREE.Matrix4();
const _r = new THREE.Matrix4();
const _s = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _h = new THREE.Vector3();
const COL_ZAP = new THREE.Color(2.2, 6.2, 7.5);
const COL_CHAIN = new THREE.Color(3.5, 5.5, 9);
const COL_WHITE = new THREE.Color(5, 6, 8);

interface LineRec {
  key: string;
  L: TeslaLine;
  towers: Tower[];
  /** Line midpoint (ABSOLUTE) for distance tests. */
  mx: number;
  mz: number;
  half: number;
}

export interface Tower {
  id: string;
  line: LineRec;
  k: number;
  /** ABSOLUTE base (y = ground height). */
  ax: number;
  az: number;
  y: number;
  H: number;
  w0: number;
  hs: number;
  cr: number;
  yaw: number;
  /** 0 standing · 1 falling · 2 down. */
  state: number;
  blown: boolean;
  chained: boolean;
  st: StructureHandle | null;
  body: RAPIER.RigidBody | null;
  cols: number[][];
  /** D03 frames (ABSOLUTE x, y, z, quat) per segment 0..N (N = the head) and their mode (0 rest · 1 moved · 2 gone). */
  pose: Float64Array;
  mode: Uint8Array;
  strikeT: number;
  zapT: number;
  flash: number;
  near: boolean;
  /** Keep physics until this time (a far topple waits for D03 to start the fall). */
  pinT: number;
  /** Instance slots at the last write (−1 = not drawn): first section + which mesh, head. */
  sIdx: number;
  hIdx: number;
  target: RealmTarget;
}

interface Chain {
  line: LineRec;
  left: number;
  right: number;
  lastL: Tower;
  lastR: Tower;
  count: number;
  next: number;
  /** Arcs drawn toward the next pair (killed when they blow). */
}

interface Pending {
  at: number;
  ax: number;
  ay: number;
  az: number;
  h: number;
}

export class TeslaLines {
  readonly group = new THREE.Group();
  readonly lines = new Map<string, LineRec | null>();
  /** ASK-T1-mxr54ybz: cold lines are made in ctx.tasks slices (lazy.ts), the scan reads what exists. */
  private lazy: LazyCells<LineRec>;
  private lazyT = 0;
  readonly targets: RealmTarget[] = [];
  private live: LineRec[] = [];
  private near: THREE.InstancedMesh;
  private far: THREE.InstancedMesh;
  private heads: THREE.InstancedMesh;
  private dirty = true;
  private scanT = 0;
  private lodT = 0;
  private lastScanX = NaN;
  private lastScanZ = NaN;
  private time = 0;
  private chains: Chain[] = [];
  private bolts: Pending[] = [];
  private down = new Map<string, { pose: Float64Array; mode: Uint8Array; blown: boolean }>();
  private dq: DestructibleHandle[] = [];
  private planeZapT = -1e9;
  stats = { towers: 0, lines: 0, physics: 0, zaps: 0, overloads: 0, blown: 0, maxChain: 0 };

  constructor(private ctx: GameContext, private core: RealmCore, private arcs: ArcMesh) {
    this.lazy = new LazyCells<LineRec>(ctx, this.lines, (key, i, j) => this.makeLine(key, teslaCell(i, j, CONFIG.game.seed)));
    this.near = stormInstanced(teslaSectionGeo(), 480, 'biomeStorm');
    this.far = stormInstanced(teslaSectionFarGeo(), 900, 'biomeStorm');
    this.heads = stormInstanced(teslaHeadGeo(), 160, 'biomeStorm');
    this.group.add(this.near, this.far, this.heads);
    this.group.name = 'storm.tesla';
    this.group.userData.owner = 'biomeStorm';
  }

  geometries(): THREE.BufferGeometry[] {
    return [this.near.geometry, this.far.geometry, this.heads.geometry];
  }

  private drawR(): number {
    const l = this.ctx.quality.level;
    return l === 'low' ? 7000 : l === 'medium' ? 10000 : 14000;
  }

  private nearR(): number {
    const l = this.ctx.quality.level;
    return l === 'low' ? 1500 : l === 'medium' ? 2500 : 3500;
  }

  // ─────────────────────────────── scan ───────────────────────────────

  private scan(fx: number, fz: number): void {
    const C = STORM_LAT.teslaCell;
    const R = this.drawR();
    const i0 = Math.floor(fx / C);
    const j0 = Math.floor(fz / C);
    const keep = new Set<LineRec>();
    this.lazy.begin();
    for (let di = -3; di <= 3; di++) {
      for (let dj = -3; dj <= 3; dj++) {
        const i = i0 + di;
        const j = j0 + dj;
        const rec = this.lazy.get(`${i}_${j}`, i, j, len2((i + 0.5) * C - fx, (j + 0.5) * C - fz));
        if (!rec) continue;
        if (len2(rec.mx - fx, rec.mz - fz) - rec.half > R) continue;
        keep.add(rec);
      }
    }
    // lines leaving the range: physics off (falling towers finish first), their state remembered
    for (const rec of this.live) if (!keep.has(rec)) for (const t of rec.towers) this.unload(t);
    this.live = [...keep];
    // forget far cache entries
    if (this.lines.size > 200) {
      for (const [k, rec] of this.lines) if (!rec || len2(rec.mx - fx, rec.mz - fz) > 60000) this.lines.delete(k);
    }
    this.rebuildTargets();
    this.dirty = true;
  }

  private makeLine(key: string, L: TeslaLine | null): LineRec | null {
    if (!L || !teslaOk(L)) return null;
    const o = this.ctx.origin.offset;
    const e = L.along[L.count - 1];
    const rec: LineRec = { key, L, towers: [], mx: L.ax + L.dx * e * 0.5, mz: L.az + L.dz * e * 0.5, half: e * 0.5 };
    for (let k = 0; k < L.count; k++) {
      const ax = L.ax + L.dx * L.along[k];
      const az = L.az + L.dz * L.along[k];
      let y = 0;
      try {
        y = this.ctx.world.groundHeightAt(ax - o.x, az - o.z);
      } catch {
        y = 0;
      }
      const H = L.heights[k];
      const t: Tower = {
        id: `${key}_${k}`, line: rec, k, ax, az, y: y - 1.5, H, w0: H * TESLA_W0, hs: H / N, cr: H * TESLA_CR,
        yaw: Math.atan2(L.dx, L.dz) + (k % 2) * 0.12, state: 0, blown: false, chained: false, st: null, body: null, cols: [],
        pose: new Float64Array((N + 1) * 7), mode: new Uint8Array(N + 1), strikeT: -1e9, zapT: this.time + rr(0.5, 3), flash: 0, near: false, pinT: 0, sIdx: -1, hIdx: -1,
        target: { x: 0, y: 0, z: 0, height: H, mul: 1.15, kind: 'tesla', rec: null },
      };
      t.target.rec = t;
      const d = this.down.get(t.id);
      if (d) {
        t.pose.set(d.pose);
        t.mode.set(d.mode);
        t.blown = d.blown;
        t.state = 2;
        t.chained = true;
      }
      rec.towers.push(t);
    }
    return rec;
  }

  private rebuildTargets(): void {
    this.targets.length = 0;
    for (const rec of this.live) for (const t of rec.towers) if (t.state === 0 && !t.blown) this.targets.push(t.target);
    this.refreshTargets();
  }

  private refreshTargets(): void {
    const o = this.ctx.origin.offset;
    for (const T of this.targets) {
      const t = T.rec as Tower;
      T.x = t.ax - o.x;
      T.y = t.y + t.H + t.cr * 1.1;
      T.z = t.az - o.z;
      T.height = t.H + t.cr;
    }
  }

  // ─────────────────────────────── physics + D03 ───────────────────────────────

  private build(t: Tower): boolean {
    if (t.body || t.state !== 0) return !!t.body;
    const world = this.ctx.physics.world;
    if (!world) return false;
    const o = this.ctx.origin.offset;
    _q.setFromAxisAngle(UP, t.yaw);
    let body: RAPIER.RigidBody;
    try {
      body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(t.ax - o.x, t.y, t.az - o.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }));
    } catch {
      return false;
    }
    t.body = body;
    t.cols = [];
    for (let i = 0; i <= N; i++) {
      const hs: number[] = [];
      try {
        let cd: RAPIER.ColliderDesc;
        if (i < N) {
          const w = t.w0 * Math.pow(TESLA_Q, i + 0.5) * 0.36;
          cd = RAPIER.ColliderDesc.cuboid(w, t.hs / 2, w).setTranslation(0, (i + 0.5) * t.hs, 0);
        } else cd = RAPIER.ColliderDesc.ball(t.cr * 0.95).setTranslation(0, t.H + t.cr * 0.55, 0);
        cd.setCollisionGroups(groups(G.WORLD)).setFriction(0.6);
        const c = world.createCollider(cd, body);
        this.ctx.physics.tag(c, { kind: 'building', material: 'metal', data: { tesla: t.id } });
        hs.push(c.handle);
      } catch {
        /* degenerate */
      }
      t.cols.push(hs);
    }
    this.stats.physics++;
    this.register(t);
    return true;
  }

  private register(t: Tower): void {
    const C = this.ctx.collapse;
    if (!C || t.st) return;
    const o = this.ctx.origin.offset;
    t.mode.fill(0);
    try {
      t.st = C.column({
        base: new THREE.Vector3(t.ax - o.x, t.y, t.az - o.z),
        height: t.H,
        radius: t.w0 * 0.42,
        topRadius: t.w0 * Math.pow(TESLA_Q, N) * 0.42,
        segments: N,
        crown: { radius: t.cr, mass: 2.5e6 },
        material: 'metal',
        massPerM: 4e4,
        hp: BS.teslaSegHp,
        name: `tesla tower ${t.id}`,
        kind: 'tower',
        mode: 'kinematic',
        color: 0x3a3e4a,
        colliders: t.cols,
        write: (i, m) => this.write(t, i, m),
        onFall: (members) => this.onFall(t, members),
        onLand: () => this.onLand(t),
        onRestore: () => this.onRestore(t),
      });
    } catch (err) {
      reportError('[biomeStorm] D03 tesla column failed', err);
      t.st = null;
    }
  }

  /** Physics off (out of range). A falling tower keeps it until it lands. */
  private unload(t: Tower, force = false): void {
    if (t.state === 1 && !force) return;
    if (t.state !== 0 || t.blown) this.down.set(t.id, { pose: t.pose.slice(), mode: t.mode.slice(), blown: t.blown });
    if (t.st) {
      const st = t.st;
      t.st = null; // ignore the writes unregister() sends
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

  private write(t: Tower, i: number, m: THREE.Matrix4 | null): void {
    if (!t.st || i < 0 || i > N) return;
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
      const ry = i < N ? t.y + (i + 0.5) * t.hs : t.y + t.H + t.cr * 0.55;
      t.mode[i] = Math.abs(t.pose[k] - t.ax) + Math.abs(t.pose[k + 1] - ry) + Math.abs(t.pose[k + 2] - t.az) < 0.05 && Math.abs(_q.w) > 0.999999 ? 0 : 1;
    }
    this.dirty = true;
  }

  private onFall(t: Tower, _members: number[]): void {
    if (t.state === 0) {
      t.state = 1;
      this.rebuildTargets();
    }
    if (!t.chained) this.overload(t, 'topple');
  }

  private onLand(t: Tower): void {
    t.state = 2;
    this.down.set(t.id, { pose: t.pose.slice(), mode: t.mode.slice(), blown: t.blown });
  }

  private onRestore(t: Tower): void {
    t.state = 0;
    t.blown = false;
    t.chained = false;
    t.mode.fill(0);
    t.flash = 0;
    this.down.delete(t.id);
    this.rebuildTargets();
    this.dirty = true;
  }

  /** A full world restore: every tower stands again. */
  restoreAll(): void {
    this.down.clear();
    for (const rec of this.live) {
      for (const t of rec.towers) {
        if (t.st) continue; // D03 restores its own (onRestore)
        t.state = 0;
        t.blown = false;
        t.chained = false;
        t.mode.fill(0);
      }
    }
    this.chains.length = 0;
    this.rebuildTargets();
    this.dirty = true;
  }

  // ─────────────────────────────── strikes, zaps, overloads ───────────────────────────────

  private headLocal(t: Tower, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    return out.set(t.ax - o.x, t.y + t.H + t.cr * 0.55, t.az - o.z);
  }

  /** A point on the head's toroid (LOCAL): where arcs leave from. */
  private ringPoint(t: Tower, out: THREE.Vector3): THREE.Vector3 {
    this.headLocal(t, out);
    const a = Math.random() * Math.PI * 2;
    out.x += Math.cos(a) * t.cr * 1.25;
    out.z += Math.sin(a) * t.cr * 1.25;
    return out;
  }

  /** A bolt connected at a LOCAL point: a tower struck twice in 10 s overloads. */
  onStrike(p: THREE.Vector3): void {
    for (const rec of this.live) {
      for (const t of rec.towers) {
        if (t.state !== 0 || t.blown) continue;
        this.headLocal(t, _h);
        const r = t.cr * 2.2 + 30;
        if (Math.abs(p.x - _h.x) > r || Math.abs(p.z - _h.z) > r || Math.abs(p.y - _h.y) > r * 1.5) continue;
        t.flash = 2.5;
        // the current crawls down the mast
        this.arcs.fire(this.ringPoint(t, _a), _b.set(_h.x + rr(-0.3, 0.3) * t.w0, t.y + t.H * rr(0.3, 0.7), _h.z + rr(-0.3, 0.3) * t.w0), 0.5, 2.5, COL_WHITE, 0.08, 'tesla');
        if (this.time - t.strikeT < 10) this.overload(t, 'struck');
        t.strikeT = this.time;
        return;
      }
    }
  }

  /** OVERLOAD: blow this tower and start the chain down its line. */
  overload(t: Tower, reason: 'topple' | 'struck' | 'command'): boolean {
    if (t.blown) return false;
    this.stats.overloads++;
    this.blow(t, reason !== 'topple', null);
    this.chains.push({ line: t.line, left: t.k - 1, right: t.k + 1, lastL: t, lastR: t, count: 1, next: this.time + 0.8 });
    this.previewArcs(t.line, t.k - 1, t);
    this.previewArcs(t.line, t.k + 1, t);
    this.ctx.events.emit('toast', { text: '⚡ TESLA OVERLOAD', ms: 1400 });
    return true;
  }

  /** The next tower in line arcs to the one that just blew (0.8 s of crackle before it goes). */
  private previewArcs(line: LineRec, k: number, to: Tower): void {
    const n = line.towers[k];
    if (!n || n.state !== 0 || n.blown) return;
    n.flash = Math.max(n.flash, 1.5);
    for (let i = 0; i < 2; i++) this.arcs.fire(this.ringPoint(n, _a), this.ringPoint(to, _b), 0.85, 5, COL_CHAIN, 0.1, 'tesla');
  }

  /** Blow a tower's head: nova, bolt onto its stump, topple. */
  private blow(t: Tower, topple: boolean, from: Tower | null): void {
    const { ctx } = this;
    t.blown = true;
    t.chained = true;
    t.flash = 4;
    this.stats.blown++;
    const head = this.headLocal(t, _h);
    try {
      ctx.fx.blast?.({ position: head.clone(), tier: 'medium', radius: 60, fireball: 24, style: 'storm', damage: false, legacy: false, source: 'storm.tesla' });
    } catch (err) {
      reportError('[biomeStorm] tesla nova failed', err);
    }
    try {
      ctx.damage?.apply({ position: head, radius: 60, impulse: 30, kind: 'electric', source: 'storm.tesla', damage: 600 });
    } catch {
      /* D01 busy */
    }
    const env = ctx.env as unknown as { addFlash?(peak: number, decayS?: number, color?: THREE.ColorRepresentation): void };
    env.addFlash?.(0.8, 0.5, 0x9ff8ff);
    // arcs burst out of the dying head
    for (let i = 0; i < 3; i++) {
      _a.copy(head);
      _b.set(head.x + rr(-1, 1) * t.cr * 4, head.y + rr(-1.5, 0.6) * t.cr * 3, head.z + rr(-1, 1) * t.cr * 4);
      this.arcs.fire(_a, _b, rr(0.3, 0.6), 3, COL_ZAP, 0.15, 'tesla');
    }
    // a bolt from the clouds onto its stump 0.3 s later (ABSOLUTE, game time)
    this.bolts.push({ at: this.time + 0.3, ax: t.ax, ay: t.y + t.hs, az: t.az, h: t.hs });
    // the fall: D03 (registered on demand), else the tower is blown apart where it stands
    if (topple) {
      t.pinT = this.time + 6;
      if (!t.st && len2(t.ax - this.focusAx, t.az - this.focusAz) < 9000) this.build(t);
      if (t.st?.topple) {
        let dx: number;
        let dz: number;
        if (from && Math.random() < 0.5) {
          dx = t.ax - from.ax;
          dz = t.az - from.az;
        } else {
          const s = Math.random() < 0.5 ? 1 : -1;
          dx = t.line.L.dz * s;
          dz = -t.line.L.dx * s;
        }
        const l = len2(dx, dz) || 1;
        try {
          t.st.topple(_c.set(dx / l, 0, dz / l), { segment: 1, omega0: 0.05 });
        } catch (err) {
          reportError('[biomeStorm] tesla topple failed', err);
        }
      } else if (t.state === 0) {
        t.state = 2;
        for (let i = 1; i <= N; i++) t.mode[i] = 2;
        ctx.damage?.debris?.burst(_a.set(t.ax - ctx.origin.offset.x, t.y + t.hs, t.az - ctx.origin.offset.z), { count: 14, size: t.w0 * 0.12, look: 'metal', speed: 18 });
        this.down.set(t.id, { pose: t.pose.slice(), mode: t.mode.slice(), blown: true });
      }
    }
    this.rebuildTargets();
    this.dirty = true;
    ctx.events.emit('biomeStorm.tesla', { position: head, count: this.stats.blown });
  }

  private focusAx = 0;
  private focusAz = 0;

  private updateChains(): void {
    for (let c = this.chains.length - 1; c >= 0; c--) {
      const ch = this.chains[c];
      if (this.time < ch.next) continue;
      ch.next = this.time + 0.8;
      let any = false;
      const T = ch.line.towers;
      for (const side of [-1, 1]) {
        if (ch.count >= 8) break;
        const k = side < 0 ? ch.left : ch.right;
        const t = T[k];
        if (!t || t.state !== 0 || t.blown) continue;
        this.blow(t, true, side < 0 ? ch.lastL : ch.lastR);
        ch.count++;
        any = true;
        if (side < 0) {
          ch.lastL = t;
          ch.left--;
          if (ch.count < 8) this.previewArcs(ch.line, ch.left, t);
        } else {
          ch.lastR = t;
          ch.right++;
          if (ch.count < 8) this.previewArcs(ch.line, ch.right, t);
        }
      }
      this.stats.maxChain = Math.max(this.stats.maxChain, ch.count);
      if (!any || ch.count >= 8) {
        if (ch.count > 1) this.ctx.events.emit('toast', { text: `⚡ Tesla chain ×${ch.count}`, ms: 1800 });
        this.chains.splice(c, 1);
      }
    }
  }

  private updateBolts(): void {
    if (!this.bolts.length) return;
    const S = this.ctx.features.stormstrike;
    const o = this.ctx.origin.offset;
    for (let i = this.bolts.length - 1; i >= 0; i--) {
      const b = this.bolts[i];
      if (this.time < b.at) continue;
      this.bolts.splice(i, 1);
      if (!S) continue;
      _a.set(b.ax - o.x, b.ay, b.az - o.z);
      S.strike({ to: _a, target: 'structure', superbolt: Math.random() < 0.25, source: 'realm.tesla' });
    }
  }

  /** Zaps: every standing tower near you checks its 400 m every 2–4 s. */
  private updateZaps(px: number, py: number, pz: number): void {
    const { ctx } = this;
    const o = ctx.origin.offset;
    const S = ctx.features.stormstrike;
    for (const rec of this.live) {
      for (const t of rec.towers) {
        if (t.state !== 0 || t.blown || this.time < t.zapT) continue;
        const bx = t.ax - o.x;
        const bz = t.az - o.z;
        if (Math.abs(bx - px) > 2500 || Math.abs(bz - pz) > 2500) {
          t.zapT = this.time + rr(1, 2);
          continue;
        }
        t.zapT = this.time + rr(2, 4);
        // distance from you to the mast line
        const yy = Math.max(t.y, Math.min(t.y + t.H + t.cr, py));
        const dist = Math.sqrt((px - bx) * (px - bx) + (py - yy) * (py - yy) + (pz - bz) * (pz - bz));
        if (dist < 400) {
          this.zapPlayer(t, S, px, py, pz);
          continue;
        }
        // D01 vehicles / props around its foot
        const D = ctx.damage;
        if (D) {
          this.dq.length = 0;
          let n = 0;
          try {
            n = D.query(_c.set(bx, t.y, bz), 400, this.dq, ['vehicle']);
          } catch {
            n = 0;
          }
          if (n > 0) {
            const h = this.dq[Math.floor(Math.random() * Math.min(n, this.dq.length))];
            if (h && !h.dead) {
              const c = h.spec.center;
              this.arcs.fire(this.ringPoint(t, _a), _b.set(c.x, c.y + 1, c.z), 0.35, 1.6, COL_ZAP, 0.12, 'tesla');
              D.apply({ position: _b, radius: 6, impulse: 4, kind: 'electric', source: 'storm.tesla', damage: 80 });
              ctx.events.emit('lightning.sfx', { kind: 'zap', position: _b, radius: 0.6 });
              this.stats.zaps++;
              continue;
            }
          }
        }
        // nothing near: the line hums, arcs jump to a neighbour (≤ 1.1 km) or into the ground
        const r = Math.random();
        const nb = rec.towers[t.k + (Math.random() < 0.5 ? -1 : 1)];
        if (r < 0.3 && nb && nb.state === 0 && !nb.blown && len2(nb.ax - t.ax, nb.az - t.az) < 1150) {
          this.arcs.fire(this.ringPoint(t, _a), this.ringPoint(nb, _b), rr(0.4, 0.8), 4, COL_ZAP, 0.09, 'tesla');
          t.flash = Math.max(t.flash, 0.8);
          nb.flash = Math.max(nb.flash, 0.8);
        } else if (r < 0.55) {
          const a = Math.random() * Math.PI * 2;
          const g = rr(120, 300);
          const gx = bx + Math.cos(a) * g;
          const gz = bz + Math.sin(a) * g;
          let gy = t.y;
          try {
            gy = ctx.world.groundHeightAt(gx, gz);
          } catch {
            /* keep */
          }
          this.arcs.fire(this.ringPoint(t, _a), _b.set(gx, gy, gz), rr(0.25, 0.45), 2.5, COL_ZAP, 0.14, 'tesla');
          ctx.fx.sparks?.(_b, UP, 1);
        }
      }
    }
  }

  private zapPlayer(t: Tower, S: GameContext['features']['stormstrike'], px: number, py: number, pz: number): void {
    const { ctx } = this;
    this.stats.zaps++;
    t.flash = Math.max(t.flash, 1.2);
    const tracked = ctx.game.mode === 'plane' && ctx.planes.active ? ctx.planes.currentTracked : null;
    if (tracked?.body && S && this.time - this.planeZapT > 4) {
      // your plane takes a real bolt, thrown from the head
      this.planeZapT = this.time;
      S.strike({ to: _b.set(px, py, pz), plane: tracked, warn: false, from: this.ringPoint(t, _a), source: 'realm.tesla' });
      return;
    }
    this.arcs.fire(this.ringPoint(t, _a), _b.set(px, py + 0.8, pz), 0.35, 1.8, COL_ZAP, 0.12, 'tesla');
    try {
      ctx.damage?.apply({ position: _b, radius: 6, impulse: 5, kind: 'electric', source: 'storm.tesla', damage: 60 });
    } catch {
      /* D01 busy */
    }
    ctx.events.emit('lightning.sfx', { kind: 'zap', position: _b, radius: 0.8 });
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number, fx: number, fz: number, px: number, py: number, pz: number): void {
    this.time += dt;
    this.focusAx = fx;
    this.focusAz = fz;
    // rescan each second, or at once after a jump
    this.scanT -= dt;
    const jumped = !(len2(fx - this.lastScanX, fz - this.lastScanZ) < 1500);
    if (this.scanT <= 0 || jumped) {
      this.scanT = 1;
      if (jumped || len2(fx - this.lastScanX, fz - this.lastScanZ) > 400) {
        this.lastScanX = fx;
        this.lastScanZ = fz;
        this.scan(fx, fz);
      }
    } else if (this.lazy.made && (this.lazyT -= dt) <= 0 && this.lastScanX === this.lastScanX) {
      // lines made by the sliced job since the last scan: show them (≤ 3×/s)
      this.lazyT = 0.3;
      this.lazy.made = false;
      this.scan(this.lastScanX, this.lastScanZ);
    }
    // physics within 1.6 km of the focus, off beyond 2.2 km
    const o = this.ctx.origin.offset;
    let towers = 0;
    let builds = 1; // physics + the D03 column: one tower per frame (a whole line within 1.6 km used to build at once)
    for (const rec of this.live) {
      for (const t of rec.towers) {
        towers++;
        const d = len2(t.ax - fx, t.az - fz);
        if (d < 1600 && t.state === 0 && !t.body && builds > 0) {
          builds--;
          this.build(t);
        } else if (d > 2200 && t.body && t.state !== 1 && this.time > t.pinT) this.unload(t);
        if (t.flash > 0) {
          t.flash = Math.max(0, t.flash - dt * 1.6);
          this.flashDirty = true;
        }
      }
    }
    this.stats.towers = towers;
    this.stats.lines = this.live.length;
    this.updateChains();
    this.updateBolts();
    if (this.ctx.game.state === 'driving') this.updateZaps(px, py, pz);
    this.refreshTargets();
    // LOD flips (0.5 s)
    this.lodT -= dt;
    if (this.lodT <= 0) {
      this.lodT = 0.5;
      const cam = this.ctx.engine.camera.position;
      const nr = this.nearR();
      for (const rec of this.live) {
        for (const t of rec.towers) {
          const d = len2(t.ax - o.x - cam.x, t.az - o.z - cam.z);
          const nearNow = t.near ? d < nr * 1.1 : d < nr;
          if (nearNow !== t.near) {
            t.near = nearNow;
            this.dirty = true;
          }
        }
      }
    }
    if (this.dirty) this.writeInstances();
    else if (this.flashDirty) this.writeFlashes();
    this.flashDirty = false;
  }

  private flashDirty = false;

  /** Only the flash attributes changed (strikes, zaps, overloads cooling down). */
  private writeFlashes(): void {
    const fN = this.near.geometry.getAttribute('aFlash') as THREE.InstancedBufferAttribute;
    const fH = this.heads.geometry.getAttribute('aFlash') as THREE.InstancedBufferAttribute;
    for (const rec of this.live) {
      for (const t of rec.towers) {
        if (t.hIdx >= 0) fH.setX(t.hIdx, t.blown ? 0 : t.flash);
        if (t.sIdx >= 0 && t.near) fN.setX(t.sIdx + N - 1, Math.min(1, t.flash * 0.25));
      }
    }
    fN.needsUpdate = true;
    fH.needsUpdate = true;
  }

  /** Rewrite every instance (towers in range, their LOD, D03 frames, flashes). */
  private writeInstances(): void {
    this.dirty = false;
    const o = this.ctx.origin.offset;
    const gp = this.group.position;
    const R = this.drawR();
    let nn = 0;
    let nf = 0;
    let nh = 0;
    const fN = this.near.geometry.getAttribute('aFlash') as THREE.InstancedBufferAttribute;
    const fF = this.far.geometry.getAttribute('aFlash') as THREE.InstancedBufferAttribute;
    const fH = this.heads.geometry.getAttribute('aFlash') as THREE.InstancedBufferAttribute;
    const capN = this.near.instanceMatrix.count;
    const capF = this.far.instanceMatrix.count;
    const capH = this.heads.instanceMatrix.count;
    for (const rec of this.live) {
      for (const t of rec.towers) {
        t.sIdx = -1;
        t.hIdx = -1;
        if (len2(t.ax - this.focusAx, t.az - this.focusAz) > R + 500) continue;
        _r.makeRotationY(t.yaw);
        // flash slots address the top section: only towers drawn whole (no gone sections) get one
        let whole = true;
        for (let i = 0; i < N; i++) if (t.mode[i] === 2) whole = false;
        if (whole) t.sIdx = t.near ? nn : nf;
        const flash = Math.min(1, t.flash * 0.25);
        for (let i = 0; i < N; i++) {
          if (t.mode[i] === 2) continue;
          this.frame(t, i, o, gp, _f);
          const w = t.w0 * Math.pow(TESLA_Q, i);
          _s.compose(_p.set(0, -t.hs / 2, 0), _q.identity(), _a.set(w, t.hs, w));
          _m.multiplyMatrices(_f, _r).multiply(_s);
          if (t.near && nn < capN) {
            this.near.setMatrixAt(nn, _m);
            fN.setX(nn, flash * (i === N - 1 ? 1 : 0.3));
            nn++;
          } else if (!t.near && nf < capF) {
            this.far.setMatrixAt(nf, _m);
            fF.setX(nf, 0);
            nf++;
          }
        }
        if (t.mode[N] !== 2 && !t.blown && nh < capH) {
          this.frame(t, N, o, gp, _f);
          _s.compose(_p.set(0, 0, 0), _q.identity(), _a.set(t.cr, t.cr, t.cr));
          _m.multiplyMatrices(_f, _r).multiply(_s);
          this.heads.setMatrixAt(nh, _m);
          fH.setX(nh, t.flash);
          t.hIdx = nh;
          nh++;
        }
      }
    }
    this.near.count = nn;
    this.far.count = nf;
    this.heads.count = nh;
    this.near.instanceMatrix.needsUpdate = true;
    this.far.instanceMatrix.needsUpdate = true;
    this.heads.instanceMatrix.needsUpdate = true;
    fN.needsUpdate = true;
    fF.needsUpdate = true;
    fH.needsUpdate = true;
  }

  /** Segment i's frame (relative to the group): D03's pose when it moved, else the rest frame. */
  private frame(t: Tower, i: number, o: THREE.Vector3, gp: THREE.Vector3, out: THREE.Matrix4): THREE.Matrix4 {
    if (t.mode[i] === 1) {
      const k = i * 7;
      _q.set(t.pose[k + 3], t.pose[k + 4], t.pose[k + 5], t.pose[k + 6]);
      return out.compose(_p.set(t.pose[k] - o.x - gp.x, t.pose[k + 1] - gp.y, t.pose[k + 2] - o.z - gp.z), _q, ONE);
    }
    const y = i < N ? t.y + (i + 0.5) * t.hs : t.y + t.H + t.cr * 0.55;
    return out.makeTranslation(t.ax - o.x - gp.x, y - gp.y, t.az - o.z - gp.z);
  }

  /** Towers in range, nearest first from an ABSOLUTE point. */
  nearest(ax: number, az: number, standing = true): Tower | null {
    let best: Tower | null = null;
    let bd = Infinity;
    for (const rec of this.live) {
      for (const t of rec.towers) {
        if (standing && (t.state !== 0 || t.blown)) continue;
        const d = len2(t.ax - ax, t.az - az);
        if (d < bd) {
          bd = d;
          best = t;
        }
      }
    }
    return best;
  }

  /** Topple a tower (D03, toward dir or a random side): it overloads as it falls and the chain runs. */
  topple(t: Tower): string {
    if (t.state !== 0 || t.blown) return 'error: that tower is already down';
    if (!this.build(t) && !t.st) {
      this.overload(t, 'command');
      return `⚡ tesla tower ${t.id} blown (no D03 here)`;
    }
    if (!t.st?.topple) {
      this.overload(t, 'command');
      return `⚡ tesla tower ${t.id} overloaded`;
    }
    const s = Math.random() < 0.5 ? 1 : -1;
    t.chained = false;
    t.pinT = this.time + 6;
    try {
      t.st.topple(_c.set(t.line.L.dz * s, 0, -t.line.L.dx * s), { segment: 1, omega0: 0.08 });
    } catch (err) {
      reportError('[biomeStorm] tesla topple failed', err);
      this.overload(t, 'command');
    }
    return `⚡ tesla tower ${t.id} (${Math.round(t.H)} m) is going down: its line will overload`;
  }

  clear(): void {
    for (const rec of this.live) for (const t of rec.towers) this.unload(t, true);
    this.live.length = 0;
    this.targets.length = 0;
    this.chains.length = 0;
    this.bolts.length = 0;
    this.near.count = 0;
    this.far.count = 0;
    this.heads.count = 0;
    this.lastScanX = NaN;
    this.arcs.killOwner('tesla');
  }

  dispose(): void {
    this.clear();
    this.lazy.dispose();
    this.group.removeFromParent();
    for (const g of this.geometries()) g.dispose();
    this.near.dispose();
    this.far.dispose();
    this.heads.dispose();
  }
}
