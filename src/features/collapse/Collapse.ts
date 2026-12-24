import * as THREE from 'three';
import { G, RAPIER, groups, type SurfaceMaterial } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { DamageHit, DamageMaterial, DebrisLook, DestructibleHandle, DestructibleKind } from '../damage/types';
import { COLLAPSE } from './config';
import type { LiveBuilding } from '../citydamage/LiveBuilding';
import { toppleBuilding } from './buildingTopple';
import { buildChain } from './chain';
import { buildColumn } from './column';
import { S_BROKEN, S_DOOMED, S_FALLING, S_INTACT, S_LANDED, Structure, aabbHalf, type StructureHost } from './Structure';
import { P_DONE, P_FREE, P_HINGE, P_LANDED, Toppler } from './Toppler';
import type { ChainOpts, ColumnOpts, CollapseStats, ICollapse, StructureHandle, StructureSpec } from './types';
import { len2, len3 } from '../../core/math';
import { hash32, hashString } from '../../core/rng';
import { outcomeHash, takeSeeded } from '../../core/take';
import type { DebrisOpts } from '../../fx/GpuDebris';

const PEND = 64;
const CRUSH_Q = 128;
const RING = 32;
/** Ring entry: ax0, az0, ax1, az1, r, t, chain n, fall dir x, z. */
const RS = 9;
const MAX_ACTIVE = 48;

interface Pending {
  st: Structure | null;
  seg: number;
  hasDir: boolean;
  dx: number;
  dz: number;
  impulse: number;
  /** Forced topple (command): tilt / ω overrides (NaN = defaults). */
  tilt0: number;
  omega0: number;
}

const SURF: Partial<Record<DamageMaterial, SurfaceMaterial>> = {
  concrete: 'concrete', brick: 'concrete', stone: 'rock', glass: 'glass', wood: 'wood', metal: 'metal', foliage: 'foliage',
  crystal: 'glass', ice: 'snow', candy: 'plastic', neon: 'glass', soft: 'plastic', bone: 'rock', flesh: 'flesh',
};

const _v = new THREE.Vector3();
const _glassOpts: DebrisOpts = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), count: 0, speed: 0, spread: 1, size: 0.14, kind: 'glass' };
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _one = new THREE.Vector3(1, 1, 1);
const _axis = new THREE.Vector3();
const SOLID: readonly DestructibleKind[] = ['building', 'structure', 'wonder', 'train', 'ship'];
/** T5 hook (S08): what rides a falling bridge deck instead of being crushed by its sweep. */
const RIDERS: readonly DestructibleKind[] = ['vehicle', 'trailer', 'creature'];

/** A queued crush hits everything in its radius but its own structure: without these filters a tree under a falling
 *  deck still triggered a crush that took the riders and the next chunk's span of the same bridge (group) with it. */
function buildCrushSkips(st: Structure): void {
  const g = st.spec.group;
  const same = g === undefined ? undefined : (h: DestructibleHandle): boolean => {
    const own = h.spec.owner;
    return own instanceof Structure && own.spec.group === g;
  };
  st.skipCrush = same;
  st.skipSweep = st.spec.riders ? (h: DestructibleHandle): boolean => RIDERS.includes(h.spec.kind) || (same !== undefined && same(h)) : same;
}

/**
 * D03 · Structural collapse system (`ctx.collapse`). Structures register as segments + links; each one is ONE D01
 * destructible with a part per segment. A destroyed part → support solve (same fixed step, or staged with seeded
 * delays) → the failed region splits into connected blocks → topple (mass centroid off the support centroid, or a
 * hit direction when nothing supports it) or a vertical drop → a hinged fall (Toppler) that sweeps D01 'crush' into
 * whatever it passes through (dominoes), samples the ground, and lands: pieces settle where they fell (cuboid
 * colliders near the player), a dust wall runs along the length, the shock ring scales with the height, trees in
 * the strip go down, slow-mo + a director shot for giants, a sonic boom when the tip passes Mach 1.
 */
export class Collapse implements ICollapse, FeatureSystem, StructureHost {
  readonly name = 'collapse';
  readonly stats: CollapseStats = { registered: 0, falling: 0, toppled: 0, domino: 0, rigid: 0, landed: 0 };
  clock = 0;
  readonly structs: Structure[] = [];
  private byId = new Map<number, Structure>();
  readonly active: Toppler[] = [];
  private pool: Toppler[] = [];
  private serial = 0;
  private nextId = 1;
  private pend: Pending[] = [];
  private nPend = 0;
  /** Queued crush applies (ABSOLUTE x/z): x, y, z, r, impulse, unused; + the D01 sourceRef per slot. */
  private crushQ = new Float64Array(CRUSH_Q * 6);
  private crushRef: unknown[] = new Array(CRUSH_Q).fill(undefined);
  private crushHead = 0;
  private crushN = 0;
  /** Recent contacts / landings (dominoes), RS floats each. */
  private ring = new Float64Array(RING * RS);
  private ringHead = 0;
  private offs: (() => void)[] = [];
  private ready = false;
  private slowT = 0;
  private colT = 0;
  private dmgOut: DestructibleHandle[] = [];
  private fTmp: number[] = [];
  private compTmp: number[] = [];
  private ufTmp = new Int32Array(64);
  private groundFn = (x: number, z: number): number => this.groundAt(x, z);
  private crushThisFrame = 0;
  /** Rigid blocks' collider handles → their fall. */
  private rigidCols = new Map<number, Toppler>();
  private kPos = { x: 0, y: 0, z: 0 };
  private kRot = { x: 0, y: 0, z: 0, w: 1 };
  /** The D02 building D03 just took over (its own citydamage.collapse event is not a second domino). */
  lastToppled: unknown = null;

  constructor(readonly ctx: GameContext) {
    for (let i = 0; i < PEND; i++) this.pend.push({ st: null, seg: 0, hasDir: false, dx: 0, dz: 0, impulse: 0, tilt0: NaN, omega0: NaN });
  }

  get world() {
    return this.ctx.physics?.world ?? null;
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => this.onShift(e.delta.x, e.delta.z)),
      // a D02 building that pancakes where a falling block just passed = a domino link (topples count themselves)
      ev.on('citydamage.collapse', (e) => {
        if (this.lastToppled !== null) {
          this.lastToppled = null;
          return;
        }
        const k = this.dominoFind(e.position, 0.5 * Math.max(10, e.height * 0.3));
        if (k >= 0) this.dominoCount(k, e.position);
      }),
      ev.on('contact', (e) => {
        if (this.rigidCols.size) this.onContact(e.h1, e.h2, e.tag1?.kind, e.tag2?.kind);
      }),
    );
    const dmg = this.ctx.damage;
    if (dmg) this.offs.push(dmg.onRestore((o) => this.onRestoreAll(o)));
    this.ready = true;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const st of [...this.structs]) this.unregisterStructure(st);
    for (let k = this.active.length - 1; k >= 0; k--) this.releaseToppler(k);
    if (this.slowT > 0) this.ctx.game.holdTimeScale('collapse', null);
    this.ready = false;
  }

  // ─────────────────────────────── registry ───────────────────────────────
  register(spec: StructureSpec): StructureHandle {
    return this.registerInternal(spec);
  }

  registerInternal(spec: StructureSpec): Structure {
    const st = new Structure(this, this.nextId++, spec);
    if (st.n > 0) {
      const o = this.ctx.origin.offset;
      st.salt = hash32(hashString(spec.name || spec.kind) | 0, Math.round(st.rx[0] + o.x), Math.round(st.rz[0] + o.z), st.n);
    }
    buildCrushSkips(st);
    this.structs.push(st);
    this.byId.set(st.id, st);
    this.stats.registered++;
    this.registerDamage(st);
    return st;
  }

  column(o: ColumnOpts): StructureHandle {
    return this.registerInternal(buildColumn(o));
  }

  chain(o: ChainOpts): StructureHandle {
    return this.registerInternal(buildChain(o, this.groundFn));
  }

  registerInternalChain(o: ChainOpts): Structure {
    return this.registerInternal(buildChain(o, this.groundFn));
  }

  byIdOf(id: number): Structure | null {
    return this.byId.get(id) ?? null;
  }

  /** One D01 destructible per structure, one part per segment (rest pose; re-posed when pieces land). */
  private registerDamage(st: Structure): void {
    const dmg = this.ctx.damage;
    if (!dmg || st.n === 0) return;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    const counts = new Map<DamageMaterial, number>();
    for (let i = 0; i < st.n; i++) {
      x0 = Math.min(x0, st.rx[i] - st.ax[i]);
      x1 = Math.max(x1, st.rx[i] + st.ax[i]);
      y0 = Math.min(y0, st.ry[i] - st.ay[i]);
      y1 = Math.max(y1, st.ry[i] + st.ay[i]);
      z0 = Math.min(z0, st.rz[i] - st.az[i]);
      z1 = Math.max(z1, st.rz[i] + st.az[i]);
      const m = st.spec.segments[i].material;
      counts.set(m, (counts.get(m) ?? 0) + st.mass[i]);
    }
    let mat: DamageMaterial = 'concrete', best = -1;
    for (const [m, c] of counts) if (c > best) {
      best = c;
      mat = m;
    }
    st.hc.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
    st.hh.set(Math.max(0.1, (x1 - x0) / 2), Math.max(0.1, (y1 - y0) / 2), Math.max(0.1, (z1 - z0) / 2));
    for (let i = 0; i < st.n; i++) {
      st.parts.push({
        offset: new THREE.Vector3(st.rx[i] - st.hc.x, st.ry[i] - st.hc.y, st.rz[i] - st.hc.z),
        half: new THREE.Vector3(st.ax[i], st.ay[i], st.az[i]),
        hp: st.spec.segments[i].hp,
        material: st.spec.segments[i].material,
      });
    }
    const kind = st.spec.damageKind ?? (st.spec.kind === 'tree' ? 'tree' : st.spec.kind === 'wonder' ? 'wonder' : st.spec.kind === 'building' ? 'building' : 'structure');
    const cols: number[] = [];
    for (const s of st.spec.segments) if (s.colliders) cols.push(...s.colliders);
    try {
      st.handle = dmg.register({
        kind, material: mat, center: st.hc, half: st.hh.clone(), yaw: 0, hp: Infinity, height: y1 - y0, parts: st.parts, owner: st,
        colliders: cols.length ? cols : undefined,
        onHit: () => {},
        onPartDestroyed: (_h, part, hit) => this.queueBreak(st, part, hit, null),
      });
    } catch (err) {
      reportError('[collapse] D01 registration failed', err);
    }
  }

  unregisterStructure(st: Structure): void {
    if (!st.registered) return;
    for (let k = this.active.length - 1; k >= 0; k--) if (this.active[k].st === st) this.releaseToppler(k);
    this.clearLandColliders(st);
    for (let k = 0; k < this.nPend; k++) if (this.pend[k].st === st) this.pend[k].st = null;
    try {
      st.handle?.unregister();
    } catch {
      /* D01 gone */
    }
    st.handle = null;
    st.registered = false;
    const i = this.structs.indexOf(st);
    if (i >= 0) this.structs.splice(i, 1);
    this.byId.delete(st.id);
    this.stats.registered--;
  }

  // ─────────────────────────────── breaks ───────────────────────────────
  queueBreak(st: Structure, i: number, hit: DamageHit | null, dir: THREE.Vector3 | null): void {
    if (!st.registered || this.nPend >= PEND) return;
    const p = this.pend[this.nPend++];
    p.st = st;
    p.seg = i;
    // direction: given, else the projectile's own (impacts, beams, bullets), else from the blast centre to the
    // segment (D01's hit.dir is measured against the whole structure's bounds: useless from inside them)
    let dx = 0, dz = 0;
    if (dir) {
      dx = dir.x;
      dz = dir.z;
    } else if (hit) {
      const inp = hit.input;
      const k = inp.kind;
      if (inp.dir && (k === 'impact' || k === 'beam' || k === 'bullet' || inp.length)) {
        dx = inp.dir.x;
        dz = inp.dir.z;
      } else {
        dx = st.px[i] - inp.position.x;
        dz = st.pz[i] - inp.position.z;
        const l = len2(dx, dz);
        // a blast on the axis: no side to fall away from
        if (l < 0.25 * Math.max(st.ax[i], st.az[i])) dx = dz = 0;
      }
    }
    const hl = len2(dx, dz);
    p.hasDir = hl > 1e-4;
    p.dx = p.hasDir ? dx / hl : 0;
    p.dz = p.hasDir ? dz / hl : 0;
    p.impulse = hit ? Math.max(0, hit.input.impulse) * Math.max(0.2, hit.falloff) : 0;
    p.tilt0 = NaN;
    p.omega0 = NaN;
  }

  toppleStructure(st: Structure, dir: THREE.Vector3, seg: number, tilt0?: number, omega0?: number): void {
    if (!st.registered || this.nPend >= PEND) return;
    const p = this.pend[this.nPend++];
    p.st = st;
    p.seg = seg;
    const hl = len2(dir.x, dir.z);
    p.hasDir = hl > 1e-6;
    p.dx = p.hasDir ? dir.x / hl : 0;
    p.dz = p.hasDir ? dir.z / hl : 0;
    p.impulse = 0;
    p.tilt0 = tilt0 ?? NaN;
    p.omega0 = omega0 ?? NaN;
  }

  /**
   * Every queued break first (a blast that takes out three segments marks all three), then ONE support solve per
   * structure with its strongest hit (the falling block starts above the highest destroyed segment).
   */
  private processPending(): void {
    const n = this.nPend;
    this.nPend = 0;
    const solveSt = this.solveSt, solveP = this.solveP;
    solveSt.length = 0;
    solveP.length = 0;
    for (let k = 0; k < n; k++) {
      const p = this.pend[k];
      const st = p.st;
      p.st = null;
      if (!st || !st.registered) continue;
      try {
        if (!this.breakNow(st, p)) continue;
        const j = solveSt.indexOf(st);
        if (j < 0) {
          solveSt.push(st);
          solveP.push(p);
        } else if (p.impulse >= solveP[j].impulse || (p.hasDir && !solveP[j].hasDir)) solveP[j] = p;
      } catch (err) {
        reportError('[collapse] break failed', err);
      }
    }
    for (let j = 0; j < solveSt.length; j++) {
      const st = solveSt[j];
      if (!st.registered) continue;
      try {
        this.solve(st, solveP[j]);
      } catch (err) {
        reportError('[collapse] support solve failed', err);
      }
    }
    solveSt.length = 0;
    solveP.length = 0;
  }

  private solveSt: Structure[] = [];
  private solveP: Pending[] = [];

  /**
   * Segment p.seg is destroyed: hide + debris (+ a landed piece's collider). Returns true when the support solve must
   * run (an intact or doomed segment went).
   */
  private breakNow(st: Structure, p: Pending): boolean {
    const i = p.seg;
    const s0 = st.state[i];
    if (s0 === S_BROKEN) return false;
    st.state[i] = S_BROKEN;
    if (s0 === S_INTACT) st.nOff++;
    st.block[i] = 0;
    st.writeSeg(i, null);
    st.setColliders(i, false);
    this.burstSegment(st, i, s0 === S_LANDED ? 0.6 : 1);
    if (s0 === S_FALLING) return false; // part of a falling block: it just shatters in the air
    if (s0 === S_LANDED) {
      st.landed--;
      this.rebuildLandColliders(st);
      return false;
    }
    return true;
  }

  /** Hidden segment → D01 debris + dust at its pose. */
  private burstSegment(st: Structure, i: number, k: number): void {
    const dmg = this.ctx.damage;
    _v.set(st.px[i], st.py[i], st.pz[i]);
    const vol = 8 * st.hx[i] * st.hy[i] * st.hz[i];
    const count = Math.round(Math.max(3, Math.min(14, Math.cbrt(vol) * 1.6)) * k);
    const size = Math.max(0.3, Math.min(2.5, Math.min(st.hx[i], st.hy[i], st.hz[i]) * 0.55));
    const look = st.spec.debrisLook ?? st.spec.segments[i].material;
    try {
      dmg?.debris.burst(_v, { count, size, look, color: st.spec.color, speed: 8 + Math.min(10, size * 3), hot: 0.2 });
    } catch {
      /* pool not ready */
    }
    try {
      this.ctx.fx.dust(_v, Math.min(2.5, 0.6 + Math.cbrt(vol) * 0.12));
    } catch {
      /* fx */
    }
  }

  /** FR-0027: the salt of this structure's next collapse: per segment, so the order of the hits does not change it. */
  private rollOf(st: Structure): number {
    return outcomeHash('collapse.roll', st.salt | 0, takeSeeded() ? 0 : st.epoch);
  }

  /** FR-0027: every structure with something broken: name, ABSOLUTE place, segments down of all. */
  broken(): { name: string; x: number; z: number; down: number; of: number }[] {
    const o = this.ctx.origin.offset;
    return this.structs.filter((st) => st.nOff > 0)
      .map((st) => ({ name: st.name, x: Math.round(st.rx[0] + o.x), z: Math.round(st.rz[0] + o.z), down: st.nOff, of: st.n }));
  }

  /** Support solve after a break; failed segments form blocks that fall (or doom with delays when staged). */
  private solve(st: Structure, p: Pending): void {
    const fail = COLLAPSE.supportFail;
    const staged = !!st.spec.stageDelay;
    const salt = this.rollOf(st);
    const F = this.fTmp;
    F.length = 0;
    let changed = true;
    let guard = 0;
    while (changed && guard++ < st.n + 2) {
      changed = false;
      for (let b = 0; b < st.n; b++) {
        if (st.state[b] !== S_INTACT) continue;
        const a0 = st.inOff[b], a1 = st.inOff[b + 1];
        if (a0 === a1) continue; // nothing ever held it: free-standing (grounded by the owner)
        let sup = 0;
        for (let q = a0; q < a1; q++) {
          const l = st.inL[q];
          const a = st.la[l];
          if (a < 0) sup += st.ls[l];
          else {
            const sa = st.state[a];
            if (sa === S_INTACT || (staged && sa === S_DOOMED)) sup += st.ls[l];
          }
        }
        if (sup >= fail) continue;
        st.nOff++;
        if (staged) {
          const [d0, d1] = st.spec.stageDelay!;
          const r = hashUnit(salt, b, 0);
          st.state[b] = S_DOOMED;
          st.doomAt[b] = this.clock + Math.max(0, d0 + (d1 - d0) * r);
        } else {
          st.state[b] = S_FALLING; // provisional: claimed by its block below
          F.push(b);
          changed = true;
        }
      }
    }
    if (F.length) this.startBlocks(st, F, p);
  }

  /** Staged structures: doomed segments whose time came fall now (each due group = a block). */
  private processDooms(): void {
    for (const st of this.structs) {
      if (!st.spec.stageDelay || st.nOff === 0) continue;
      const F = this.fTmp;
      F.length = 0;
      for (let i = 0; i < st.n; i++) {
        if (st.state[i] === S_DOOMED && st.doomAt[i] <= this.clock) {
          st.state[i] = S_FALLING;
          st.doomAt[i] = Infinity;
          F.push(i);
        }
      }
      if (!F.length) continue;
      // what rested on the failing group comes down with it (no floating stages)
      const fail = COLLAPSE.supportFail;
      let changed = true;
      let guard = 0;
      while (changed && guard++ < st.n + 2) {
        changed = false;
        for (let b = 0; b < st.n; b++) {
          const sb = st.state[b];
          if (sb !== S_INTACT && sb !== S_DOOMED) continue;
          const a0 = st.inOff[b], a1 = st.inOff[b + 1];
          if (a0 === a1) continue;
          let sup = 0;
          for (let q = a0; q < a1; q++) {
            const l = st.inL[q];
            const a = st.la[l];
            if (a < 0 || st.state[a] === S_INTACT || st.state[a] === S_DOOMED) sup += st.ls[l];
          }
          if (sup >= fail) continue;
          if (sb === S_INTACT) st.nOff++;
          st.state[b] = S_FALLING;
          st.doomAt[b] = Infinity;
          F.push(b);
          changed = true;
        }
      }
      const p = this.stagedPend;
      p.st = st;
      p.seg = F[0];
      this.startBlocks(st, F, p);
      p.st = null;
    }
  }

  /** The "hit" of a staged failure: no direction, no kick (reused). */
  private stagedPend: Pending = { st: null, seg: 0, hasDir: false, dx: 0, dz: 0, impulse: 0, tilt0: NaN, omega0: NaN };

  /** Split the failed set into connected blocks (links between two failed segments) and start each one. */
  private startBlocks(st: Structure, F: number[], p: Pending): void {
    if (this.ufTmp.length < st.n) this.ufTmp = new Int32Array(st.n * 2);
    const uf = this.ufTmp;
    for (let i = 0; i < st.n; i++) uf[i] = i;
    const find = (x: number): number => {
      while (uf[x] !== x) {
        uf[x] = uf[uf[x]];
        x = uf[x];
      }
      return x;
    };
    for (let l = 0; l < st.la.length; l++) {
      const a = st.la[l], b = st.lb[l];
      if (a < 0 || st.state[a] !== S_FALLING || st.state[b] !== S_FALLING || st.block[a] !== 0 || st.block[b] !== 0) continue;
      const ra = find(a), rb = find(b);
      if (ra !== rb) uf[ra] = rb;
    }
    const comp = this.compTmp;
    const done = new Uint8Array(F.length);
    for (let k = 0; k < F.length; k++) {
      if (done[k]) continue;
      const root = find(F[k]);
      comp.length = 0;
      for (let j = k; j < F.length; j++) {
        if (!done[j] && find(F[j]) === root) {
          done[j] = 1;
          comp.push(F[j]);
        }
      }
      try {
        this.startBlock(st, comp, p);
      } catch (err) {
        reportError('[collapse] block start failed', err);
        for (const i of comp) {
          st.state[i] = S_BROKEN;
          st.writeSeg(i, null);
        }
      }
    }
  }

  /**
   * One failed block: topple decision (support centroid vs mass centroid; no support → the hit direction for tall
   * blocks, a vertical drop for wide ones), pivot, gap to whatever is below, then the Toppler.
   */
  private startBlock(st: Structure, comp: number[], p: Pending): void {
    if (this.active.length >= MAX_ACTIVE) {
      // over budget: the block crumbles where it stands
      for (const i of comp) {
        st.state[i] = S_BROKEN;
        st.writeSeg(i, null);
        st.setColliders(i, false);
      }
      if (comp.length) this.burstSegment(st, comp[comp.length - 1], 1);
      return;
    }
    // mass centroid, extents, lowest member
    let M = 0, cx = 0, cy = 0, cz = 0, low = comp[0], lowY = Infinity, topY = -Infinity;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const i of comp) {
      const m = st.mass[i];
      M += m;
      cx += st.rx[i] * m;
      cy += st.ry[i] * m;
      cz += st.rz[i] * m;
      const b = st.ry[i] - st.ay[i];
      if (b < lowY) {
        lowY = b;
        low = i;
      }
      topY = Math.max(topY, st.ry[i] + st.ay[i]);
      x0 = Math.min(x0, st.rx[i] - st.ax[i]);
      x1 = Math.max(x1, st.rx[i] + st.ax[i]);
      z0 = Math.min(z0, st.rz[i] - st.az[i]);
      z1 = Math.max(z1, st.rz[i] + st.az[i]);
    }
    cx /= M;
    cy /= M;
    cz /= M;
    // remaining support: intact supporters' tops (strength-weighted), ground links at the member's base
    let W = 0, sx = 0, sz = 0;
    for (const b of comp) {
      for (let q = st.inOff[b]; q < st.inOff[b + 1]; q++) {
        const l = st.inL[q];
        const a = st.la[l];
        if (a >= 0 && st.state[a] !== S_INTACT && st.state[a] !== S_DOOMED) continue;
        const w = st.ls[l];
        W += w;
        sx += (a >= 0 ? st.rx[a] : st.rx[b]) * w;
        sz += (a >= 0 ? st.rz[a] : st.rz[b]) * w;
      }
    }
    const t = this.pool.pop() ?? new Toppler();
    t.begin(++this.serial, st);
    for (const i of comp) t.members.push(i);
    t.mass = M;
    const width = Math.max(x1 - x0, z1 - z0), tall = topY - lowY;
    let toppled = true;
    if (W > 1e-4) {
      sx /= W;
      sz /= W;
      const ox = cx - sx, oz = cz - sz;
      const off = len2(ox, oz);
      const hw = 0.5 * Math.max(0.5, Math.abs(ox) > Math.abs(oz) ? x1 - x0 : z1 - z0);
      if (off > COLLAPSE.toppleOffset * hw) {
        t.dir.set(ox / off, 0, oz / off);
        // hinge line: the supported region's edge toward the fall side
        let e = -Infinity;
        for (const b of comp) {
          for (let q = st.inOff[b]; q < st.inOff[b + 1]; q++) {
            const l = st.inL[q];
            const a = st.la[l];
            if (a >= 0 && st.state[a] !== S_INTACT && st.state[a] !== S_DOOMED) continue;
            const j = a >= 0 ? a : b;
            const ext = (st.rx[j] - sx) * t.dir.x + (st.rz[j] - sz) * t.dir.z + extentAlong(st, j, t.dir.x, t.dir.z); // T5 hook (S08)
            if (ext > e) e = ext;
          }
        }
        if (!Number.isFinite(e)) e = 0;
        t.pivot.set(sx + t.dir.x * e, lowY, sz + t.dir.z * e);
      } else toppled = false;
    } else if (tall >= 1.2 * width) {
      // nothing holds it and it is tall: it tips away from the hit (or a seeded side)
      if (p.hasDir) t.dir.set(p.dx, 0, p.dz);
      else this.sideOfView(t.dir);
      const e = extentAlong(st, low, t.dir.x, t.dir.z); // T5 hook (S08)
      t.pivot.set(st.rx[low] + t.dir.x * e, lowY, st.rz[low] + t.dir.z * e);
    } else toppled = false;
    if (!toppled) {
      // balanced or wide: a vertical drop that crumbles on landing
      t.dropOnly = true;
      t.dir.set(p.hasDir ? p.dx : 1, 0, p.hasDir ? p.dz : 0);
      t.pivot.set(cx, lowY, cz);
    }
    // gap under the pivot: the highest intact segment top below the block there, else the ground
    let support = -Infinity;
    for (let j = 0; j < st.n; j++) {
      const sj = st.state[j];
      if (sj !== S_INTACT && sj !== S_DOOMED) continue;
      const top = st.ry[j] + st.ay[j];
      if (top > lowY + 0.25) continue;
      if (Math.abs(t.pivot.x - st.rx[j]) > st.ax[j] + 0.6 || Math.abs(t.pivot.z - st.rz[j]) > st.az[j] + 0.6) continue;
      if (top > support) support = top;
    }
    if (!Number.isFinite(support)) support = Math.min(lowY, this.groundAt(t.pivot.x, t.pivot.z));
    t.gap = t.dropOnly ? 1e5 : Math.max(0, lowY - support);
    // rod: CoM lever from the pivot (never statically stable: it IS falling)
    const hx = (cx - t.pivot.x) * t.dir.x + (cz - t.pivot.z) * t.dir.z, vy = cy - t.pivot.y;
    const lever = Math.max(0.5, len2(hx, vy));
    t.phi0 = Math.max(0, Math.atan2(hx, vy));
    t.L = 2 * lever;
    let tipR = 0;
    for (const i of comp) {
      const r = len3(st.rx[i] - t.pivot.x, st.ry[i] - t.pivot.y, st.rz[i] - t.pivot.z) + Math.max(st.ax[i], st.ay[i], st.az[i]);
      if (r > tipR) tipR = r;
    }
    t.tipR = Math.max(1, tipR);
    t.height = Math.max(tall, topY - t.pivot.y);
    t.phiRaw = Math.atan2(hx, vy);
    // initial tilt / ω: defaults + the hit's kick
    const C = COLLAPSE;
    const tilt0 = Number.isFinite(p.tilt0) ? p.tilt0 : (C.tilt0Deg * Math.PI) / 180;
    const kick = Math.min(C.kickMax, (p.impulse * C.kickK) / Math.max(1, t.L));
    const omega0 = Number.isFinite(p.omega0) ? p.omega0 : C.omega0 + kick;
    t.boxesFromMembers();
    t.setup(tilt0, omega0);
    t.claim();
    for (const i of comp) st.setColliders(i, false);
    // domino: did a falling block just pass here?
    _v.set(cx, lowY, cz);
    const dk = this.dominoFind(_v, 0.5 * width + 4);
    t.chainN = dk >= 0 ? this.dominoCount(dk, _v) : 1;
    this.activate(t, st.spec.kind, st.spec.mode ?? 'auto');
    try {
      st.spec.onFall?.(t.members);
    } catch (err) {
      reportError('[collapse] onFall threw', err);
    }
  }

  /** Common start of every fall (structures, D02 buildings): rigid or kinematic, bookkeeping, events, director. */
  activate(t: Toppler, kind: string, mode: 'rigid' | 'kinematic' | 'auto'): void {
    t.mode = 'kinematic';
    if (this.wantRigid(t, mode)) this.makeRigid(t);
    this.wakeAbove(t);
    this.active.push(t);
    this.stats.falling = this.active.length;
    if (!t.dropOnly) this.stats.toppled++;
    t.updateTip();
    this.ctx.engine.scene.add(t.subject);
    t.subject.position.copy(t.tip);
    this.ctx.events.emit('collapse.fall', { position: _v.set(t.pivot.x, t.pivot.y, t.pivot.z), height: t.height, kind, mode: t.dropOnly ? 'drop' : t.mode });
    this.announce(t);
  }

  /**
   * Whatever rests on the falling block wakes up (sleeping cars on a bridge span ride it down / fall with it): a box
   * query just above each box.
   */
  private wakeAbove(t: Toppler): void {
    const w = this.world;
    if (!w || !t.nb) return;
    try {
      for (let k = 0; k < t.nb; k++) {
        const o = k * 4;
        _q.set(t.bq[o], t.bq[o + 1], t.bq[o + 2], t.bq[o + 3]);
        _v2.set(0, t.bh[k * 3 + 1] + 1.5, 0).applyQuaternion(_q);
        const shape = new RAPIER.Cuboid(t.bh[k * 3] + 0.5, 2, t.bh[k * 3 + 2] + 0.5);
        w.intersectionsWithShape(
          { x: t.bx[k] + _v2.x, y: t.by[k] + _v2.y, z: t.bz[k] + _v2.z },
          { x: _q.x, y: _q.y, z: _q.z, w: _q.w },
          shape,
          (col) => {
            const b = col.parent();
            if (b && b.isDynamic() && b.isSleeping()) b.wakeUp();
            return true;
          },
        );
      }
    } catch (err) {
      reportError('[collapse] wake query failed', err);
    }
  }

  /** D02 hand-off (CityDamage.startCollapse duck-types this): true = D03 topples the stack above slab k. */
  toppleBuilding(b: LiveBuilding, k: number): boolean {
    if (!this.ready) return false;
    return toppleBuilding(this, b, k);
  }

  /** Give back a Toppler that never started. */
  recycle(t: Toppler): void {
    t.sink = null;
    t.st = null;
    t.phase = P_DONE;
    this.pool.push(t);
  }

  /** A fresh Toppler from the pool (D02 buildings build theirs in buildingTopple.ts). */
  newToppler(): Toppler {
    const t = this.pool.pop() ?? new Toppler();
    t.begin(++this.serial, null, null);
    return t;
  }

  get activeCount(): number {
    return this.active.length;
  }

  // ─────────────────────────────── rigid blocks ───────────────────────────────
  private wantRigid(t: Toppler, mode: 'rigid' | 'kinematic' | 'auto'): boolean {
    const R = COLLAPSE.rigid;
    if (!R.on || mode === 'kinematic' || t.dropOnly || !this.world || t.nb === 0) return false;
    if (mode !== 'rigid') {
      if (t.height > R.maxH) return false;
      const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
      if (len2(f.x - t.pivot.x, f.z - t.pivot.z) > R.maxDist) return false;
    }
    let n = 0;
    for (const a of this.active) if (a.mode === 'rigid') n++;
    const lvl = this.ctx.quality?.level ?? 'medium';
    return n < Math.max(0, R.max[lvl] ?? 3);
  }

  /** A kinematic body (origin = the rest pivot) with a cuboid per box; contact forces → crush; released later. */
  private makeRigid(t: Toppler): void {
    const w = this.world;
    if (!w) return;
    const P = t.pivot;
    try {
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(P.x, P.y, P.z));
      t.body = body;
      const thr = 0.5 * t.mass * 9.81;
      const look = t.sink ? t.sink.look : t.st?.spec.debrisLook ?? 'concrete';
      for (let k = 0; k < t.nb; k++) {
        const hx = t.bh[k * 3], hy = t.bh[k * 3 + 1], hz = t.bh[k * 3 + 2];
        const rho = Math.max(30, Math.min(20000, t.bm[k] / Math.max(0.01, 8 * hx * hy * hz)));
        const o = k * 4;
        const desc = RAPIER.ColliderDesc.cuboid(hx, hy, hz)
          .setTranslation(t.bx[k] - P.x, t.by[k] - P.y, t.bz[k] - P.z)
          .setRotation({ x: t.bq[o], y: t.bq[o + 1], z: t.bq[o + 2], w: t.bq[o + 3] })
          .setDensity(rho)
          .setFriction(0.8)
          .setRestitution(0.05)
          .setCollisionGroups(groups(G.DEBRIS, G.ALL))
          .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
          .setContactForceEventThreshold(thr);
        const col = w.createCollider(desc, body);
        this.ctx.physics.tag(col, { kind: 'building', material: SURF[look as DamageMaterial] ?? 'concrete', data: { collapse: t.serial } });
        t.cols.push(col.handle);
        this.rigidCols.set(col.handle, t);
      }
      t.mode = 'rigid';
      // released past releaseDeg, and only once its CoM is well past the hinge (a wide block would rock back)
      t.releaseAt = Math.max((COLLAPSE.rigid.releaseDeg * Math.PI) / 180, -Math.min(0, t.phiRaw) + 0.14);
      this.stats.rigid++;
    } catch (err) {
      reportError('[collapse] rigid block failed (kinematic instead)', err);
      this.dropRigid(t);
      t.mode = 'kinematic';
    }
  }

  /** Hinge → free: the body turns dynamic with the hinge's velocities. */
  private release(t: Toppler): void {
    const b = t.body;
    if (!b) return;
    try {
      b.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
      const w = t.omega;
      const com = b.worldCom();
      const rx = com.x - t.pivot.x, ry = com.y - (t.pivot.y - t.drop), rz = com.z - t.pivot.z;
      const ax = t.axis.x * w, ay = t.axis.y * w, az = t.axis.z * w;
      // v = ω × r
      b.setLinvel({ x: ay * rz - az * ry, y: az * rx - ax * rz - t.dropV, z: ax * ry - ay * rx }, true);
      b.setAngvel({ x: ax, y: ay, z: az }, true);
      t.phase = P_FREE;
      t.freeT = 0;
      t.settleT = 0;
    } catch (err) {
      reportError('[collapse] rigid release failed', err);
      this.dropRigid(t);
      t.mode = 'kinematic';
    }
  }

  private dropRigid(t: Toppler): void {
    for (const h of t.cols) this.rigidCols.delete(h);
    t.cols.length = 0;
    if (t.body) {
      try {
        this.ctx.physics.removeBody(t.body);
      } catch {
        /* gone */
      }
      t.body = null;
      if (this.stats.rigid > 0) this.stats.rigid--;
    }
  }

  /** Contact force of a rigid block (> ½ M g): crush what it hit; a far box on the ground after release = landed. */
  private onContact(h1: number, h2: number, k1: string | undefined, k2: string | undefined): void {
    let t = this.rigidCols.get(h1);
    let mine = h1, other = k2;
    if (!t) {
      t = this.rigidCols.get(h2);
      mine = h2;
      other = k1;
    }
    if (!t || (t.phase !== P_HINGE && t.phase !== P_FREE)) return;
    const k = t.cols.indexOf(mine);
    if (k < 0) return;
    if (other === 'ground' || other === 'road' || other === 'water') {
      if (t.phase === P_FREE && t.bR[k] >= 0.3 * t.L) t.landNow = true;
      return;
    }
    if (this.clock - t.lastHitT < 0.08) return;
    t.lastHitT = this.clock;
    const col = this.world?.getCollider(mine);
    if (!col) return;
    const p = col.translation();
    const o = this.ctx.origin.offset;
    const speed = Math.max(2, t.tipSpeed * Math.min(1, t.bR[k] / Math.max(1, t.tipR)));
    this.queueCrush(p.x + o.x, p.y, p.z + o.z, t.boxSize(k) + 2 + t.height / 20, speed * Math.sqrt(t.bm[k] / 1000) * COLLAPSE.crushK, this.refOf(t));
    this.ringAdd(p.x + o.x, p.z + o.z, p.x + o.x, p.z + o.z, t.boxSize(k) + 6, t.chainN, t.dir.x, t.dir.z);
  }

  /** D01 sourceRef of a fall's own pieces (its crush never hits itself). */
  private refOf(t: Toppler): unknown {
    return t.sink ? t.sink.ref : t.st ?? undefined;
  }

  /** F03: a side-on shot of big falls near the camera (anticipation until the predicted impact). */
  private announce(t: Toppler): void {
    if (t.dropOnly || t.height < 30) return;
    const cam = this.ctx.engine.camera.position;
    const d = len2(cam.x - t.pivot.x, cam.z - t.pivot.z);
    if (d > Math.max(1500, t.height * 4)) return;
    const eta = t.predict(this.groundAt(t.pivot.x + t.dir.x * t.tipR, t.pivot.z + t.dir.z * t.tipR));
    _v.copy(t.pivot).addScaledVector(t.dir, t.tipR * 0.45);
    try {
      const dir = this.ctx.director;
      if (dir?.request) {
        dir.request({
          position: _v, kind: 'collapse', prefer: 'side', subject: t.subject, predictedAt: eta > 0 ? eta : undefined,
          duration: Math.min(6, eta > 0 ? eta + 1.5 : 4), radius: Math.max(20, t.height * 0.6), score: Math.min(2.6, 1 + t.height / 90),
        });
      } else if (eta > 0) {
        this.ctx.events.emit('bigMoment', { position: _v, score: Math.min(2.4, 0.9 + t.height / 90), kind: 'collapse', radius: Math.max(20, t.height * 0.6), predictedAt: eta, subject: t.subject });
      }
    } catch (err) {
      reportError('[collapse] director request failed', err);
    }
  }

  // ─────────────────────────────── loop ───────────────────────────────
  fixedUpdate(dt: number): void {
    if (!this.ready) return;
    this.clock += dt;
    if (this.nPend) this.processPending();
    this.processDooms();
    for (let k = this.active.length - 1; k >= 0; k--) {
      const t = this.active[k];
      try {
        this.stepToppler(t, dt);
      } catch (err) {
        reportError('[collapse] fall step failed', err);
        t.phase = P_DONE;
      }
      if (t.phase === P_DONE) this.releaseToppler(k);
    }
    this.stats.falling = this.active.length;
  }

  private stepToppler(t: Toppler, dt: number): void {
    if (t.sink && !t.sink.alive()) {
      // the building was restored / released under it
      t.sink = null;
      t.phase = P_DONE;
      return;
    }
    if (t.phase !== P_HINGE) return;
    const stump = t.stepHinge(dt);
    if (t.mode === 'rigid' && t.body) {
      if (t.theta >= t.releaseAt && !t.dropOnly) this.release(t);
      else {
        // drive the kinematic body along the hinge: pose = (Qc, Qc·pivot + Tc)
        _v.copy(t.pivot).applyQuaternion(t.Qc).add(t.Tc);
        const kp = this.kPos, kr = this.kRot;
        kp.x = _v.x;
        kp.y = _v.y;
        kp.z = _v.z;
        kr.x = t.Qc.x;
        kr.y = t.Qc.y;
        kr.z = t.Qc.z;
        kr.w = t.Qc.w;
        t.body.setNextKinematicTranslation(kp);
        t.body.setNextKinematicRotation(kr);
      }
    }
    if (stump) this.stumpThud(t);
    // a span swinging past hanging tears off its hinge and drops
    if (!t.dropOnly && t.theta + t.phi0 > 2.6) {
      t.dropOnly = true;
      t.gap = t.drop + 1e5;
      t.dropV = Math.max(t.dropV, t.omega * t.tipR * 0.4);
    }
    t.updateTip();
    if (!t.boomed && t.tipSpeed > COLLAPSE.boomSpeed) this.sonicBoom(t);
    // sweep crush (dominoes) at a fixed rate
    t.crushT -= dt;
    if (t.crushT <= 0) {
      t.crushT = Math.max(0.03, COLLAPSE.crushEvery);
      this.sweep(t);
    }
    if (t.phase === P_HINGE && (t.drop >= t.gap - 1e-6 || t.theta > 0.05 || t.dropOnly)) {
      const k = t.contact(this.groundFn);
      if (k >= 0 || t.t > 120) this.land(t);
    }
  }

  /** Rigid free phase: read the body, boom, landing (far box on the ground, settled, timeout, fell through). */
  postStep(dt: number): void {
    if (!this.ready) return;
    for (let a = 0; a < this.active.length; a++) {
      const t = this.active[a];
      if (t.phase !== P_FREE || !t.body) continue;
      try {
        t.readBody();
        t.freeT += dt;
        t.t += dt;
        t.updateTip();
        if (!t.boomed && t.tipSpeed > COLLAPSE.boomSpeed) this.sonicBoom(t);
        t.settleT = t.tipSpeed < 1.2 ? t.settleT + dt : 0;
        const R = COLLAPSE.rigid;
        let land = t.landNow || t.settleT > 0.5 || t.freeT > Math.max(2, R.maxS);
        if (!land) land = t.contact(this.groundFn) >= 0;
        if (!land && t.tip.y < this.groundAt(t.tip.x, t.tip.z) - 30) land = true;
        if (land) this.land(t);
      } catch (err) {
        reportError('[collapse] rigid step failed', err);
        t.phase = P_DONE;
      }
    }
  }

  /** The block's bottom slammed onto the stump: dust and a thud. */
  private stumpThud(t: Toppler): void {
    try {
      this.ctx.fx.dust(_v.copy(t.pivot).setY(t.pivot.y - t.gap), Math.min(3, 1 + t.height / 60));
    } catch {
      /* fx */
    }
    this.shake(t.pivot, t.height, 0.35);
    this.ctx.events.emit('collapse.impact', { position: _v, energy: 0, size: Math.max(3, t.height * 0.1), kind: 'stump' });
  }

  /** Every crushEvery s: each sample queries D01 around it; hits = 'crush' applies (queued) + drag on solid ones. */
  private sweep(t: Toppler): void {
    const dmg = this.ctx.damage;
    if (!dmg || t.tipSpeed < 1.5) return;
    let touching = false;
    const out = this.dmgOut;
    const o = this.ctx.origin.offset;
    const self = this.refOf(t);
    const cd = this.ctx.cityDamage as unknown as { solidAt?: (owner: unknown, p: THREE.Vector3, r: number) => boolean | null } | undefined;
    for (let k = 0; k < t.nb; k++) {
      t.boxPoint(k, t.Qc, t.Tc, _v);
      const r = t.boxSize(k) + 1;
      const n = dmg.query(_v, r, out);
      let hit = false;
      for (let j = 0; j < n; j++) {
        const h = out[j];
        const own = h.spec.owner;
        if (h.dead || own === self || (t.st && h === t.st.handle)) continue;
        // T5 hook (S08): a bridge split across chunk structures never crushes itself; cars riding a deck ride it
        const tsp = t.st?.spec;
        if (tsp && ((tsp.group !== undefined && own instanceof Structure && own.spec.group === tsp.group) || (tsp.riders && RIDERS.includes(h.spec.kind)))) continue;
        // is anything of it still standing here? (a lot's handle outlives its chunks, a structure's its segments)
        let solid: boolean | null = null;
        if (own instanceof Structure) solid = this.structSolidNear(own, _v, r);
        else if (cd?.solidAt) solid = cd.solidAt.call(cd, own, _v, r);
        if (solid === false) continue;
        hit = true;
        if (SOLID.includes(h.spec.kind)) touching = true;
      }
      out.length = 0;
      if (!hit) continue;
      const speed = t.omega * Math.max(1, t.bR[k]) + t.dropV;
      this.queueCrush(_v.x + o.x, _v.y, _v.z + o.z, r + 2 + t.height / 20, speed * Math.sqrt(t.bm[k] / 1000) * COLLAPSE.crushK, self, true);
      this.ringAdd(_v.x + o.x, _v.z + o.z, _v.x + o.x, _v.z + o.z, r + 6, t.chainN, t.dir.x, t.dir.z);
    }
    if (touching && !t.dropOnly) t.omega *= 1 - Math.max(0, Math.min(0.9, COLLAPSE.hitDrag));
    t.touching = touching;
  }

  /** Any intact segment of `st` within r of LOCAL p. */
  private structSolidNear(st: Structure, p: THREE.Vector3, r: number): boolean {
    for (let i = 0; i < st.n; i++) {
      const s = st.state[i];
      if (s !== S_INTACT && s !== S_DOOMED && s !== S_LANDED) continue;
      const dx = Math.max(0, Math.abs(p.x - st.px[i]) - st.ax[i]);
      const dy = Math.max(0, Math.abs(p.y - st.py[i]) - st.ay[i]);
      const dz = Math.max(0, Math.abs(p.z - st.pz[i]) - st.az[i]);
      if (dx * dx + dy * dy + dz * dz < r * r) return true;
    }
    return false;
  }

  update(dt: number, alpha: number): void {
    if (!this.ready) return;
    this.crushThisFrame = 0;
    this.flushCrush();
    for (let a = 0; a < this.active.length; a++) {
      const t = this.active[a];
      if (t.phase !== P_HINGE && t.phase !== P_FREE) continue;
      t.interpolate(alpha);
      t.subject.position.copy(t.tip);
      if (t.sink) {
        t.sink.setBlock(t.Q, t.T);
        continue;
      }
      const st = t.st;
      if (!st) continue;
      const mem = t.members;
      for (let k = 0; k < mem.length; k++) {
        const i = mem[k];
        if (st.state[i] !== S_FALLING) continue;
        t.pointOf(i, t.Q, t.T, _v);
        t.quatOf(i, t.Q, _q);
        st.px[i] = _v.x;
        st.py[i] = _v.y;
        st.pz[i] = _v.z;
        const o = i * 4;
        st.pq[o] = _q.x;
        st.pq[o + 1] = _q.y;
        st.pq[o + 2] = _q.z;
        st.pq[o + 3] = _q.w;
        _m.compose(_v, _q, _one);
        st.writeSeg(i, _m);
      }
    }
    this.colT -= dt;
    if (this.colT <= 0) {
      this.colT = 0.5;
      this.manageLandColliders();
    }
    let landed = 0;
    for (const st of this.structs) landed += st.landed;
    this.stats.landed = landed;
  }

  uiUpdate(realDt: number): void {
    if (this.slowT > 0) {
      this.slowT -= Math.min(0.1, Math.max(0, realDt));
      if (this.slowT <= 0) {
        this.slowT = 0;
        this.ctx.game.holdTimeScale('collapse', null);
      }
    }
  }

  // ─────────────────────────────── landing ───────────────────────────────
  /** The block reached the ground: pieces settle where they fell, then the show along the whole length. */
  private land(t: Toppler): void {
    const st = t.st;
    t.phase = P_LANDED;
    // the body goes at once (the landed pieces get their own static colliders)
    this.dropRigid(t);
    if (t.sink) {
      const energy = t.energyMJ();
      const sink = t.sink;
      t.sink = null;
      try {
        sink.landed(t, false);
      } catch (err) {
        reportError('[collapse] building landing failed', err);
      }
      this.landingShow(t, energy, sink.look, sink.color, sink.kind);
      t.phase = P_DONE;
      return;
    }
    if (!st) {
      t.phase = P_DONE;
      return;
    }
    const energy = t.energyMJ();
    const C = COLLAPSE;
    const salt = this.rollOf(st);
    const jit = Math.max(0, C.landJitter), sh = Math.max(0, C.landShift);
    let n = 0;
    let lx0 = Infinity, lx1 = -Infinity, lz0 = Infinity, lz1 = -Infinity;
    for (const i of t.members) {
      if (st.state[i] !== S_FALLING) continue;
      t.pointOf(i, t.Qc, t.Tc, _v);
      t.quatOf(i, t.Qc, _q);
      // a little disorder: pieces break apart, roll a few degrees, shift
      const r1 = hashUnit(salt, i, 1) - 0.5, r2 = hashUnit(salt, i, 2) - 0.5, r3 = hashUnit(salt, i, 3) - 0.5;
      _axis.set(r1, r3 * 0.3, r2).normalize();
      _q2.setFromAxisAngle(_axis, jit * (0.5 + Math.abs(r3)));
      _q.premultiply(_q2);
      _v.x += r1 * sh * 2;
      _v.z += r2 * sh * 2;
      // T5 hook (T5-N02): the owner may re-pose a landing piece (parking decks stack a vertical drop as a pancake)
      if (st.spec.landPose) {
        try {
          st.spec.landPose(i, _v, _q, t.dropOnly);
        } catch (err) {
          reportError('[collapse] landPose threw', err);
        }
      }
      // settle on the ground (slightly dug in), never under it
      const o = i * 4;
      st.pq[o] = _q.x;
      st.pq[o + 1] = _q.y;
      st.pq[o + 2] = _q.z;
      st.pq[o + 3] = _q.w;
      aabbHalf(st.pq, o, st.hx[i], st.hy[i], st.hz[i], _v2);
      const g = this.groundAt(_v.x, _v.z);
      const bottom = _v.y - _v2.y;
      // pieces stay where the block came to rest (a span from its pier down to the ground, a tower on a ridge, a
      // block leaning on a neighbour), never under the ground
      if (bottom < g - 0.2) _v.y += g - 0.15 - bottom;
      st.px[i] = _v.x;
      st.py[i] = _v.y;
      st.pz[i] = _v.z;
      st.state[i] = S_LANDED;
      st.block[i] = 0;
      st.writePose(i);
      lx0 = Math.min(lx0, _v.x - _v2.x);
      lx1 = Math.max(lx1, _v.x + _v2.x);
      lz0 = Math.min(lz0, _v.z - _v2.z);
      lz1 = Math.max(lz1, _v.z + _v2.z);
      n++;
    }
    if (n) {
      if (st.landed === 0) {
        st.lmin.set(lx0, 0, lz0);
        st.lmax.set(lx1, 0, lz1);
      } else {
        st.lmin.set(Math.min(st.lmin.x, lx0), 0, Math.min(st.lmin.z, lz0));
        st.lmax.set(Math.max(st.lmax.x, lx1), 0, Math.max(st.lmax.z, lz1));
      }
      st.landed += n;
      // colliders at once when the player is near (cars riding a span down land on it, not through it)
      const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
      const dx = Math.max(0, st.lmin.x - f.x, f.x - st.lmax.x), dz = Math.max(0, st.lmin.z - f.z, f.z - st.lmax.z);
      this.rebuildLandColliders(st, len2(dx, dz) < Math.max(20, COLLAPSE.colliderDist));
      this.reposeDamage(st);
    }
    this.landingShow(t, energy, st.spec.debrisLook ?? st.spec.segments[t.members[0] ?? 0]?.material ?? 'concrete', st.spec.color, st.spec.kind);
    t.phase = P_DONE;
  }

  /** Dust wall along the length, crush + felled trees in the strip, debris, shock ring, shake, slow-mo, director. */
  private landingShow(t: Toppler, energy: number, look: DebrisLook, color: number | undefined, kind: string): void {
    const st = t.st;
    const C = COLLAPSE;
    const fx = this.ctx.fx;
    const o = this.ctx.origin.offset;
    // the landed line: pivot → tip (a drop: first → last member, chains are built in order)
    let ax = t.pivot.x, az = t.pivot.z, bx = t.tip.x, bz = t.tip.z;
    if (st && t.dropOnly && t.members.length > 1) {
      const i0 = t.members[0], i1 = t.members[t.members.length - 1];
      ax = st.px[i0];
      az = st.pz[i0];
      bx = st.px[i1];
      bz = st.pz[i1];
    }
    const len = Math.max(1, len2(bx - ax, bz - az));
    // half-width of the strip: the widest box across the fall line
    let hwMax = 1;
    for (let k = 0; k < t.nb; k++) hwMax = Math.max(hwMax, Math.min(t.bh[k * 3], t.bh[k * 3 + 2]));
    const halfW = Math.max(1, Math.min(len * 0.5, hwMax));
    const big = t.height;
    const lvl = this.ctx.quality?.level ?? 'medium';
    const dustCap = lvl === 'low' ? 10 : lvl === 'medium' ? 18 : 28;
    const dStep = Math.max(len / dustCap, Math.max(5, C.dustEvery));
    for (let d = 0; d <= len + 0.1; d += dStep) {
      const u = d / len;
      const x = ax + (bx - ax) * u, z = az + (bz - az) * u;
      const y = this.groundAt(x, z) + 1;
      try {
        fx.dust(_v.set(x, y, z), Math.min(3, 1 + big / 70 + u));
      } catch {
        /* fx */
      }
    }
    // crush along the line (queued, ≤ crushPerFrame per frame) + trees in the strip
    const cStep = Math.max(halfW * 2, Math.min(Math.max(5, C.crushStep), len / 2));
    const massPerM = t.mass / Math.max(1, t.height);
    const ref = this.refOf(t);
    for (let d = Math.min(len, cStep * 0.5); d <= len + 0.1; d += cStep) {
      const u = d / len;
      const x = ax + (bx - ax) * u, z = az + (bz - az) * u;
      const y = this.groundAt(x, z) + halfW;
      const speed = t.omega * d + t.dropV + 4;
      this.queueCrush(x + o.x, y, z + o.z, halfW + 2 + big / 20, speed * Math.sqrt((massPerM * cStep) / 1000) * C.crushK, ref);
    }
    const terr = this.ctx.terrain;
    if (terr?.blastTrees) {
      const tStep = Math.max(12, len / 30);
      for (let d = 0; d <= len + 0.1; d += tStep) {
        const u = d / len;
        try {
          terr.blastTrees(_v.set(ax + (bx - ax) * u, 0, az + (bz - az) * u), halfW + Math.max(0, C.treeExtra));
        } catch {
          /* terrain */
        }
      }
    }
    // big chunks out of the impact
    const dmg = this.ctx.damage;
    const nb = Math.min(4, 1 + Math.floor(len / 40));
    for (let k = 0; k < nb; k++) {
      const u = (k + 0.5) / nb;
      const x = ax + (bx - ax) * u, z = az + (bz - az) * u;
      try {
        dmg?.debris.burst(_v.set(x, this.groundAt(x, z) + 1.5, z), { count: Math.min(10, 3 + Math.round(big / 25)), size: Math.min(2.2, 0.6 + halfW * 0.25), look, color, speed: 7 + Math.min(12, t.tipSpeed * 0.15) });
      } catch {
        /* pool */
      }
    }
    // Z06: a toppled building lands in a glass explosion along its whole length (GPU shards that glitter for a minute)
    const gfx = this.ctx.fx;
    if (gfx.debris && (kind === 'building' || look === 'glass' || look === 'facade')) {
      const ng = Math.min(8, 2 + Math.floor(len / 15));
      const q = Math.max(0.35, this.ctx.quality.current.particleScale);
      const o = _glassOpts;
      for (let k = 0; k < ng; k++) {
        const u = (k + 0.5) / ng;
        const x = ax + (bx - ax) * u, z = az + (bz - az) * u;
        const gy = this.groundAt(x, z);
        o.position.set(x, gy + 1 + halfW * 0.5, z);
        o.velocity!.set(0, 2, 0);
        o.floorY = gy;
        o.radius = Math.max(2, halfW);
        o.count = Math.round(Math.min(320, 40 + big * 1.5) * q);
        o.speed = 6 + Math.min(14, t.tipSpeed * 0.2);
        o.spread = 0.8;
        o.size = 0.14;
        gfx.debris(o);
      }
      _v.set((ax + bx) * 0.5, this.groundAt((ax + bx) * 0.5, (az + bz) * 0.5) + 0.5, (az + bz) * 0.5);
      gfx.rearmDebris?.(_v, len * 0.7 + 30, 8);
    }
    // shock ring at the far end (where it hits hardest), shake, events
    const gy = this.groundAt(bx, bz);
    _v3.set(bx - (bx - ax) * 0.25, gy + 0.5, bz - (bz - az) * 0.25);
    const sw = (this.ctx.features as unknown as Record<string, { spawn?: (o: Record<string, unknown>) => number } | undefined>).shockwave;
    try {
      const tier = big < 60 ? 'small' : big < 400 ? 'medium' : 'huge';
      const reach = big >= 400 ? Math.min(C.flipMax, C.flipK * Math.sqrt(t.mass / 1000)) : undefined;
      sw?.spawn?.({ position: _v3, tier, source: 'collapse', ...(reach ? { reach } : {}) });
    } catch {
      /* optional */
    }
    this.shake(_v3, big, 1.2);
    this.ctx.events.emit('vibrate', { pattern: [90, 50, 200] });
    this.ctx.events.emit('collapse.impact', { position: _v3, energy, size: big, kind });
    this.ringAdd(ax + o.x, az + o.z, bx + o.x, bz + o.z, halfW + 8, t.chainN, t.dir.x, t.dir.z);
    // giants: slow-mo dip at impact + the director's impact beat
    if (big >= C.slowmo.minH) {
      this.ctx.game.holdTimeScale('collapse', Math.max(0.05, Math.min(1, C.slowmo.scale)));
      this.slowT = Math.max(this.slowT, C.slowmo.s);
    }
    if (big >= 30) this.ctx.events.emit('bigMoment', { position: _v3, score: Math.min(2.6, 1 + big / 90), kind: 'collapse', radius: Math.max(20, big * 0.5) });
    try {
      st?.spec.onLand?.(_v3, energy);
    } catch (err) {
      reportError('[collapse] onLand threw', err);
    }
  }

  /** Mach 1 at the tip: vapour cone + an air shock + the boom event. */
  private sonicBoom(t: Toppler): void {
    t.boomed = true;
    const fx = this.ctx.fx;
    // velocity of the tip: along the fall arc (perpendicular to the radius, in the fall plane)
    _v2.copy(t.tip).sub(t.pivot).normalize().cross(t.axis).multiplyScalar(-Math.min(60, t.tipSpeed * 0.15));
    for (let k = 0; k < 6; k++) {
      try {
        fx.mist?.(_v.copy(t.tip).addScaledVector(_v2, -k * 0.12), _v2, 18 + k * 6);
      } catch {
        /* fx */
      }
    }
    const sw = (this.ctx.features as unknown as Record<string, { spawn?: (o: Record<string, unknown>) => number } | undefined>).shockwave;
    try {
      sw?.spawn?.({ position: t.tip, tier: 'medium', airOnly: true, damage: false, source: 'collapse.boom' });
    } catch {
      /* optional */
    }
    this.ctx.events.emit('collapse.boom', { position: t.tip, speed: t.tipSpeed });
    this.ctx.events.emit('toast', { text: `💥 SONIC BOOM · tip ${Math.round(t.tipSpeed * 3.6)} km/h`, ms: 2400 });
  }

  private shake(at: THREE.Vector3, height: number, dur: number): void {
    const cam = this.ctx.engine.camera.position;
    const d = len3(cam.x - at.x, cam.y - at.y, cam.z - at.z);
    const reach = Math.max(150, height * 5);
    if (d >= reach) return;
    try {
      this.ctx.cameraRig.shake(Math.min(1, 0.25 + height / 160) * (1 - d / reach), dur);
    } catch {
      /* rig */
    }
  }

  // ─────────────────────────────── crush queue / dominoes ───────────────────────────────
  /** `sweep`: queued by a falling block's sweep (its riders are spared; landings and contacts crush them). */
  private queueCrush(ax: number, y: number, az: number, r: number, impulse: number, ref: unknown, sweep = false): void {
    if (!(impulse > 0.5)) return;
    if (this.crushN >= CRUSH_Q) {
      // full: drop the oldest
      this.crushHead = (this.crushHead + 1) % CRUSH_Q;
      this.crushN--;
    }
    const slot = (this.crushHead + this.crushN) % CRUSH_Q;
    const k = slot * 6;
    const Q = this.crushQ;
    Q[k] = ax;
    Q[k + 1] = y;
    Q[k + 2] = az;
    Q[k + 3] = r;
    Q[k + 4] = impulse;
    Q[k + 5] = sweep ? 1 : 0;
    this.crushRef[slot] = ref;
    this.crushN++;
  }

  private flushCrush(): void {
    const dmg = this.ctx.damage;
    if (!dmg) {
      this.crushN = 0;
      return;
    }
    const max = Math.max(1, Math.round(COLLAPSE.crushPerFrame));
    const o = this.ctx.origin.offset;
    const Q = this.crushQ;
    while (this.crushN > 0 && this.crushThisFrame < max) {
      const slot = this.crushHead;
      const k = slot * 6;
      this.crushHead = (this.crushHead + 1) % CRUSH_Q;
      this.crushN--;
      this.crushThisFrame++;
      const ref = this.crushRef[slot];
      this.crushRef[slot] = undefined;
      const skip = ref instanceof Structure ? (Q[k + 5] === 1 ? ref.skipSweep : ref.skipCrush) : undefined;
      try {
        dmg.apply({
          position: _v.set(Q[k] - o.x, Q[k + 1], Q[k + 2] - o.z), radius: Q[k + 3], impulse: Math.min(400, Q[k + 4]), kind: 'crush',
          source: 'collapse', sourceRef: ref, falloff: 'smooth', skip,
        });
      } catch (err) {
        reportError('[collapse] crush failed', err);
      }
    }
  }

  private ringAdd(ax0: number, az0: number, ax1: number, az1: number, r: number, n: number, dx: number, dz: number): void {
    const R = this.ring, k = this.ringHead * RS;
    R[k] = ax0;
    R[k + 1] = az0;
    R[k + 2] = ax1;
    R[k + 3] = az1;
    R[k + 4] = r;
    R[k + 5] = this.clock;
    R[k + 6] = n;
    R[k + 7] = dx;
    R[k + 8] = dz;
    this.ringHead = (this.ringHead + 1) % RING;
  }

  /** The recent fall contact / landing nearest in chain terms to LOCAL p (radius r): ring index, -1 = none. */
  dominoFind(p: THREE.Vector3, r: number, maxAge = COLLAPSE.chainS): number {
    const R = this.ring;
    const o = this.ctx.origin.offset;
    const px = p.x + o.x, pz = p.z + o.z;
    let best = -1, bestN = 0;
    for (let k = 0; k < RING; k++) {
      const b = k * RS;
      if (R[b + 6] <= 0 || this.clock - R[b + 5] > maxAge) continue;
      const d = segDist(px, pz, R[b], R[b + 1], R[b + 2], R[b + 3]);
      if (d > R[b + 4] + r) continue;
      if (R[b + 6] > bestN) {
        bestN = R[b + 6];
        best = k;
      }
    }
    return best;
  }

  /** Fall direction (x, z) stored with ring entry k → out (y = 0). */
  dominoDir(k: number, out: THREE.Vector3): THREE.Vector3 {
    const b = k * RS;
    return out.set(this.ring[b + 7], 0, this.ring[b + 8]);
  }

  /** A fall joins chain entry k: link n = entry + 1, counted as a domino ("DOMINO ×N" toast). Returns n. */
  dominoCount(k: number, p: THREE.Vector3): number {
    const n = this.ring[k * RS + 6] + 1;
    this.stats.domino++;
    this.ctx.events.emit('toast', { text: `🁢 DOMINO ×${n}`, ms: 2200 });
    this.ctx.events.emit('collapse.domino', { position: p, count: n });
    return n;
  }

  // ─────────────────────────────── landed pieces: colliders + D01 bounds ───────────────────────────────
  private manageLandColliders(): void {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const dist = Math.max(20, COLLAPSE.colliderDist);
    for (const st of this.structs) {
      if (st.landed <= 0) {
        if (st.landBody) this.clearLandColliders(st);
        continue;
      }
      const dx = Math.max(0, st.lmin.x - f.x, f.x - st.lmax.x), dz = Math.max(0, st.lmin.z - f.z, f.z - st.lmax.z);
      const d = len2(dx, dz);
      if (!st.landBody && d < dist) this.rebuildLandColliders(st, true);
      else if (st.landBody && d > dist + 60) this.clearLandColliders(st);
    }
  }

  private clearLandColliders(st: Structure): void {
    if (!st.landBody) return;
    try {
      this.ctx.physics.removeBody(st.landBody);
    } catch {
      /* gone */
    }
    st.landBody = null;
  }

  /** One fixed body with a cuboid per landed piece (only while the player is near, unless `force`). */
  private rebuildLandColliders(st: Structure, force = false): void {
    if (!force && !st.landBody) return;
    this.clearLandColliders(st);
    if (st.landed <= 0) return;
    const w = this.world;
    if (!w) return;
    try {
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.fixed());
      st.landBody = body;
      for (let i = 0; i < st.n; i++) {
        if (st.state[i] !== S_LANDED) continue;
        const o = i * 4;
        const desc = RAPIER.ColliderDesc.cuboid(st.hx[i], st.hy[i], st.hz[i])
          .setTranslation(st.px[i], st.py[i], st.pz[i])
          .setRotation({ x: st.pq[o], y: st.pq[o + 1], z: st.pq[o + 2], w: st.pq[o + 3] })
          .setFriction(0.9)
          .setCollisionGroups(groups(G.WORLD, G.ALL));
        const col = w.createCollider(desc, body);
        this.ctx.physics.tag(col, { kind: 'building', material: SURF[st.spec.segments[i].material] ?? 'concrete', id: st.id, data: { collapse: st.id, segment: i } });
      }
    } catch (err) {
      reportError('[collapse] landed colliders failed', err);
    }
  }

  /** T5 hook (FR-0006): a streamed bridge came back with its old damage: D01's boxes follow the landed pieces. */
  settled(h: StructureHandle): void {
    if (h instanceof Structure && h.landed > 0) this.reposeDamage(h);
  }

  /** D01 bounds + part boxes follow the landed pieces (they can be blown apart further). */
  private reposeDamage(st: Structure): void {
    const h = st.handle;
    if (!h) return;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let i = 0; i < st.n; i++) {
      if (st.state[i] === S_BROKEN) continue;
      aabbHalf(st.pq, i * 4, st.hx[i], st.hy[i], st.hz[i], _v2);
      x0 = Math.min(x0, st.px[i] - _v2.x);
      x1 = Math.max(x1, st.px[i] + _v2.x);
      y0 = Math.min(y0, st.py[i] - _v2.y);
      y1 = Math.max(y1, st.py[i] + _v2.y);
      z0 = Math.min(z0, st.pz[i] - _v2.z);
      z1 = Math.max(z1, st.pz[i] + _v2.z);
    }
    if (!Number.isFinite(x0)) return;
    _v.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
    try {
      h.setPose(_v, 0);
      h.setBounds(_v3.set(Math.max(0.1, (x1 - x0) / 2), Math.max(0.1, (y1 - y0) / 2), Math.max(0.1, (z1 - z0) / 2)));
      for (let i = 0; i < st.n; i++) {
        const part = st.parts[i];
        if (!part) continue;
        aabbHalf(st.pq, i * 4, st.hx[i], st.hy[i], st.hz[i], part.half);
        part.offset.set(st.px[i] - _v.x, st.py[i] - _v.y, st.pz[i] - _v.z);
      }
    } catch (err) {
      reportError('[collapse] D01 repose failed', err);
    }
  }

  // ─────────────────────────────── restore / origin ───────────────────────────────
  restoreStructure(st: Structure): void {
    for (let k = this.active.length - 1; k >= 0; k--) if (this.active[k].st === st) this.releaseToppler(k);
    for (let k = 0; k < this.nPend; k++) if (this.pend[k].st === st) this.pend[k].st = null;
    this.clearLandColliders(st);
    for (let i = 0; i < st.n; i++) {
      const was = st.state[i];
      st.state[i] = S_INTACT;
      st.block[i] = 0;
      st.doomAt[i] = Infinity;
      st.resetPose(i, was !== S_INTACT || st.nOff > 0);
      if (was !== S_INTACT) st.setColliders(i, true);
    }
    st.nOff = 0;
    st.landed = 0;
    st.chainN = 0;
    st.epoch++;
    const h = st.handle;
    if (h) {
      try {
        h.setPose(st.hc, 0);
        h.setBounds(_v3.copy(st.hh));
        for (let i = 0; i < st.n; i++) {
          const part = st.parts[i];
          part.offset.set(st.rx[i] - st.hc.x, st.ry[i] - st.hc.y, st.rz[i] - st.hc.z);
          part.half.set(st.ax[i], st.ay[i], st.az[i]);
        }
        if (h.partHp) for (let i = 0; i < h.partHp.length; i++) h.partHp[i] = st.parts[i].hp;
      } catch (err) {
        reportError('[collapse] D01 restore failed', err);
      }
    }
    try {
      st.spec.onRestore?.();
    } catch (err) {
      reportError('[collapse] onRestore threw', err);
    }
  }

  private onRestoreAll(o?: { near?: THREE.Vector3; radius?: number }): void {
    const near = o?.near;
    const r2 = (o?.radius ?? Infinity) ** 2;
    for (const st of [...this.structs]) {
      if (st.nOff === 0 && st.landed === 0) continue;
      if (near) {
        const dx = st.hc.x - near.x, dz = st.hc.z - near.z;
        if (dx * dx + dz * dz > r2) continue;
      }
      this.restoreStructure(st);
    }
    if (!near) {
      this.crushN = 0;
      this.ring.fill(0);
      if (this.slowT > 0) {
        this.slowT = 0;
        this.ctx.game.holdTimeScale('collapse', null);
      }
    }
  }

  private onShift(dx: number, dz: number): void {
    for (const st of this.structs) st.shift(dx, dz);
    for (const t of this.active) t.shift(dx, dz);
    // rigid bodies + top-level subjects are moved by core; the crush queue / ring are ABSOLUTE
  }

  private releaseToppler(k: number): void {
    const t = this.active[k];
    const last = this.active.pop()!;
    if (last !== t) this.active[k] = last;
    t.subject.removeFromParent();
    this.dropRigid(t);
    if (t.sink) {
      // released before it landed (restore, error): the building drops its stack
      const sink = t.sink;
      t.sink = null;
      try {
        if (sink.alive()) sink.landed(t, true);
      } catch {
        /* building gone */
      }
    }
    const st = t.st;
    if (st) {
      // anything still flagged as falling with this serial (released mid-fall): back to its rest pose on restore,
      // hidden now
      for (const i of t.members) if (st.state[i] === S_FALLING && st.block[i] === t.serial) {
        st.state[i] = S_BROKEN;
        st.block[i] = 0;
        st.writeSeg(i, null);
      }
    }
    t.st = null;
    t.phase = P_DONE;
    this.pool.push(t);
  }

  // ─────────────────────────────── helpers ───────────────────────────────
  /** No direction to fall in: to the right of the camera's view (the whole arc is seen side-on). */
  sideOfView(out: THREE.Vector3): THREE.Vector3 {
    this.ctx.engine.camera.getWorldDirection(out);
    const fx = out.x, fz = out.z;
    const l = len2(fx, fz);
    if (l < 1e-4) return out.set(1, 0, 0);
    return out.set(-fz / l, 0, fx / l);
  }

  groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }
}

/** Deterministic 0..1 from three ints. */
export function hashUnit(a: number, b: number, c: number): number {
  let h = (a ^ Math.imul(b + 0x9e3779b9, 0x85ebca6b) ^ Math.imul(c + 0x632be5ab, 0xc2b2ae35)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b) >>> 0;
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

// T5 hook (S08): a support's half extent along a horizontal fall direction from its ORIENTED rest box (the AABB put
// the hinge of a span on a diagonal bridge up to ~9 m inside the span: its pier end rose while the span fell).
function extentAlong(st: Structure, j: number, dx: number, dz: number): number {
  const o = j * 4, x = st.rq[o], y = st.rq[o + 1], z = st.rq[o + 2], w = st.rq[o + 3];
  const c0x = 1 - 2 * (y * y + z * z), c0z = 2 * (x * z - w * y);
  const c1x = 2 * (x * y - w * z), c1z = 2 * (y * z + w * x);
  const c2x = 2 * (x * z + w * y), c2z = 1 - 2 * (x * x + y * y);
  return Math.abs(c0x * dx + c0z * dz) * st.hx[j] + Math.abs(c1x * dx + c1z * dz) * st.hy[j] + Math.abs(c2x * dx + c2z * dz) * st.hz[j];
}

/** Distance from (px, pz) to the segment a → b (x/z). */
function segDist(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const vx = bx - ax, vz = bz - az;
  const vv = vx * vx + vz * vz;
  const u = vv > 1e-9 ? Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / vv)) : 0;
  return len2(px - (ax + vx * u), pz - (az + vz * u));
}
