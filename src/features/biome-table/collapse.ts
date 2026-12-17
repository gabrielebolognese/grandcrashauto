import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { len2 } from '../../core/math';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { ROOM, RK } from '../../terrain/gen/roomsets';
import { Furniture, GS, type SetRec } from './furniture';

/**
 * B21 · the table comes down. Its four legs are D01 parts (300,000 HP each: a nuke, a row of bunker busters, a
 * falling chair or `table collapse`); a broken leg snaps (hidden, splinters, a crack). Two legs gone → the 2,500 m top
 * TILTS on the two that remain (hinged along their tops, rod dynamics: ~6–8 s), its free edge SLAMS into the rug, then
 * the top SLIDES off the standing legs and lands flat (~3 s, the big slam). Everything on it rides along (books,
 * toys, the placemat airstrip, which S02 unloads); the cup shatters in a brown splash. The two remaining legs stay,
 * standing alone. A kinematic slab rides the fall (it shoves and crushes what it meets).
 */

export interface CollapseShow {
  leg(r: SetRec, leg: number, at: THREE.Vector3): void;
  start(r: SetRec): void;
  /** The free edge hits the floor (`pts` along it, LOCAL). */
  edge(r: SetRec, pts: THREE.Vector3[]): void;
  /** The top lands flat (`pts` over its area, LOCAL). */
  slam(r: SetRec, pts: THREE.Vector3[]): void;
}

interface Run {
  r: SetRec;
  phase: 0 | 1 | 2;
  t: number;
  /** Hinge point (set frame, y ABSOLUTE), tilt axis, downhill direction (horizontal), distance hinge → free edge. */
  hx: number;
  hy: number;
  hz: number;
  axis: THREE.Vector3;
  dx: number;
  dz: number;
  D: number;
  /** Length of the free edge (m). */
  edgeLen: number;
  th: number;
  w: number;
  end: number;
  k: number;
  /** Pose of the top at the end of the tilt and the final flat pose (set frame transforms applied to the rest). */
  m0: THREE.Matrix4;
  m1: THREE.Matrix4;
  body: RAPIER.RigidBody | null;
  /** What rides the top: item index + its pose when the collapse began (set frame), the groups riding. */
  ride: { i: number; base: THREE.Matrix4 }[];
  groups: number[];
}

const _q = new THREE.Quaternion();
const _q0 = new THREE.Quaternion();
const _q1 = new THREE.Quaternion();
const _p0 = new THREE.Vector3();
const _p1 = new THREE.Vector3();
const _s = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _v = new THREE.Vector3();
const GRAV = 9.8;
const SLIDE_T = 3.2;

export class TableCollapse {
  readonly runs: Run[] = [];
  /** Broken legs per set key (bit mask of legs 0..3). */
  readonly broken = new Map<string, number>();
  show: CollapseShow | null = null;
  gScale = 2.5;
  readonly stats = { legs: 0, collapses: 0 };

  constructor(
    private ctx: GameContext,
    private F: Furniture,
  ) {}

  isRunning(r: SetRec): boolean {
    return this.runs.some((x) => x.r === r);
  }

  /** A leg broke (D01 part, or forced). Two gone → the top comes down. */
  breakLeg(r: SetRec, leg: number): void {
    const s = r.set;
    const key = s.key;
    let mask = this.broken.get(key) ?? 0;
    if (mask & (1 << leg)) return;
    mask |= 1 << leg;
    this.broken.set(key, mask);
    this.stats.legs++;
    const i = s.groups[0].i0 + 1 + leg;
    this.F.setHidden(r, i, true);
    this.F.wreckedKeys.add(key);
    const it = s.items[i];
    const o = this.ctx.origin.offset;
    _v.set(it.x - o.x, s.base + (ROOM.top - ROOM.topT) * 0.35, it.z - o.z);
    this.show?.leg(r, leg, _v);
    let n = 0;
    for (let k = 0; k < 4; k++) if (mask & (1 << k)) n++;
    if (n >= 2 && r.groups[0].state === GS.standing) this.start(r, mask);
  }

  /** Bring the table down now: break the two legs on the side facing (fx, fz) (ABSOLUTE) — or keep a given mask. */
  force(r: SetRec, fx: number, fz: number): boolean {
    if (r.groups[0].state !== GS.standing) return false;
    const s = r.set;
    // the side nearest the point: legs 0 (+x +z) 1 (−x +z) 2 (+x −z) 3 (−x −z) in the table frame
    const c = Math.cos(s.yaw);
    const sn = Math.sin(s.yaw);
    const dx = fx - s.ax;
    const dz = fz - s.az;
    const lx = dx * c - dz * sn;
    const lz = dx * sn + dz * c;
    const wide = Math.abs(lx) / ROOM.tableW > Math.abs(lz) / ROOM.tableL;
    let legs: number[];
    if (wide) legs = lx >= 0 ? [0, 2] : [1, 3];
    else legs = lz >= 0 ? [0, 1] : [2, 3];
    for (const l of legs) this.breakLeg(r, l);
    return true;
  }

  private start(r: SetRec, mask: number): void {
    const s = r.set;
    const g = r.groups[0];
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
    // which side went: two on one long side → tilt across the width; two on one end → along the length
    const has = (k: number) => (mask & (1 << k)) !== 0;
    let side: 'x+' | 'x-' | 'z+' | 'z-';
    if (has(0) && has(2)) side = 'x+';
    else if (has(1) && has(3)) side = 'x-';
    else if (has(0) && has(1)) side = 'z+';
    else if (has(2) && has(3)) side = 'z-';
    else side = has(0) || has(2) ? 'x+' : 'x-'; // diagonal: the first one's long side gives
    const hw = ROOM.tableW / 2 - ROOM.legIn;
    const hl = ROOM.tableL / 2 - ROOM.legIn;
    // hinge line in the table frame (x or z of the remaining legs), downhill direction (table frame)
    let hlx = 0;
    let hlz = 0;
    let ddx = 0;
    let ddz = 0;
    let D = 0;
    if (side === 'x+' || side === 'x-') {
      const sg = side === 'x+' ? 1 : -1;
      hlx = -sg * hw;
      ddx = sg;
      D = hw + ROOM.tableW / 2;
    } else {
      const sg = side === 'z+' ? 1 : -1;
      hlz = -sg * hl;
      ddz = sg;
      D = hl + ROOM.tableL / 2;
    }
    const c = Math.cos(s.yaw);
    const sn = Math.sin(s.yaw);
    const hx = hlx * c + hlz * sn;
    const hz = -hlx * sn + hlz * c;
    const dx = ddx * c + ddz * sn;
    const dz = -ddx * sn + ddz * c;
    const hy = s.topY - ROOM.topT;
    const drop = hy - ROOM.floor - ROOM.rugH;
    const end = Math.asin(Math.min(0.95, drop / D));
    const run: Run = {
      r,
      phase: 0,
      t: 0,
      hx,
      hy,
      hz,
      axis: new THREE.Vector3(dz, 0, -dx),
      dx,
      dz,
      D,
      edgeLen: side === 'x+' || side === 'x-' ? ROOM.tableL : ROOM.tableW,
      th: 0.02,
      w: 0.03,
      end,
      k: (3 * GRAV * this.gScale) / (2 * D),
      m0: new THREE.Matrix4(),
      m1: new THREE.Matrix4(),
      body: null,
      ride: [],
      groups: [],
    };
    // what rides: the top and everything still on it (things already swept / fallen off stay where they are)
    const T = s.groups[0];
    for (let i = T.i0; i < T.i0 + T.n; i++) {
      const it = r.items[i];
      if (s.items[i].k === RK.leg || it.hidden) continue;
      const base = (it.cur ?? it.rest).clone();
      if (base.elements[13] < s.topY - 80) continue;
      run.ride.push({ i, base });
    }
    for (let gi = 1; gi < s.groups.length; gi++) {
      const G = s.groups[gi];
      if (!G.onTable || r.groups[gi].state !== GS.standing) continue;
      run.groups.push(gi);
      for (let i = G.i0; i < G.i0 + G.n; i++) run.ride.push({ i, base: (r.items[i].cur ?? r.items[i].rest).clone() });
    }
    // the final pose: flat on the rug, slid out downhill by the drop + a skid
    const slide = D * (1 - Math.cos(end)) + drop * 0.35 + 220;
    run.m1.makeTranslation(dx * slide, -(hy - (ROOM.floor + ROOM.rugH)), dz * slide);
    this.makeBody(run);
    this.runs.push(run);
    this.stats.collapses++;
    this.F.wreckedKeys.add(s.key);
    try {
      (this.ctx.airports as unknown as { drop?(id: string): boolean } | undefined)?.drop?.(`tt.${s.key}`);
    } catch {
      /* S02 off */
    }
    this.show?.start(r);
  }

  private makeBody(run: Run): void {
    try {
      const o = this.ctx.origin.offset;
      const s = run.r.set;
      const body = this.ctx.physics.world.createRigidBody(R.RigidBodyDesc.kinematicPositionBased().setTranslation(s.ax - o.x, 0, s.az - o.z));
      _q.setFromAxisAngle(_v.set(0, 1, 0), s.yaw);
      const desc = R.ColliderDesc.cuboid(ROOM.tableW / 2, ROOM.topT / 2, ROOM.tableL / 2).setTranslation(0, s.topY - ROOM.topT / 2, 0).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(groups(G.WORLD)).setFriction(0.9);
      this.ctx.physics.tag(this.ctx.physics.world.createCollider(desc, body), { kind: 'ground', material: 'wood' });
      run.body = body;
    } catch {
      run.body = null;
    }
  }

  update(dt: number): void {
    if (dt <= 0) return;
    for (let k = this.runs.length - 1; k >= 0; k--) {
      const run = this.runs[k];
      run.t += dt;
      const M = _m;
      if (run.phase === 0) {
        const n = Math.max(1, Math.ceil(dt / (1 / 60)));
        const h = dt / n;
        for (let i = 0; i < n; i++) {
          run.w += run.k * Math.sin(run.th + 0.35) * h;
          run.th = Math.min(run.end, run.th + run.w * h);
        }
        this.tiltMatrix(run, run.th, M);
        if (run.th >= run.end) {
          run.phase = 1;
          run.t = 0;
          run.m0.copy(M);
          this.show?.edge(run.r, this.edgePts(run));
        }
      } else if (run.phase === 1) {
        // slide off the legs: ease-in from the tilted pose to flat on the rug
        const u = Math.min(1, run.t / SLIDE_T);
        const e = u * u;
        run.m0.decompose(_p0, _q0, _s);
        run.m1.decompose(_p1, _q1, _s);
        _p0.lerp(_p1, e);
        _q0.slerp(_q1, e);
        M.compose(_p0, _q0, _s.set(1, 1, 1));
        // m0 / m1 rotate about the set origin: the tilt matrix already carries its hinge
        if (u >= 1) {
          run.phase = 2;
          this.show?.slam(run.r, this.areaPts(run));
        }
      }
      this.apply(run, M);
      if (run.phase === 2) {
        this.runs.splice(k, 1);
        if (run.body) {
          this.ctx.physics.removeBody(run.body);
          run.body = null;
        }
        const g = run.r.groups[0];
        g.state = GS.down;
        g.colsState = -1;
      }
    }
  }

  /** T(H) · R(axis, θ) · T(−H) in the set frame. */
  private tiltMatrix(run: Run, th: number, out: THREE.Matrix4): THREE.Matrix4 {
    _q.setFromAxisAngle(run.axis, th);
    out.makeTranslation(run.hx, run.hy, run.hz).multiply(_m2.makeRotationFromQuaternion(_q)).multiply(_m2.makeTranslation(-run.hx, -run.hy, -run.hz));
    return out;
  }

  /** Top + every table-top thing = M × its pose at the start (the legs stay). */
  private apply(run: Run, M: THREE.Matrix4): void {
    const r = run.r;
    const s = r.set;
    for (const q of run.ride) {
      const it = r.items[q.i];
      if (!it.cur) it.cur = new THREE.Matrix4();
      it.cur.multiplyMatrices(M, q.base);
      this.F.writeMatrix(r, it);
    }
    for (const gi of run.groups) {
      const g = r.groups[gi];
      if (g.state === GS.standing) {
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
      if (run.phase === 2) {
        g.state = GS.down;
        g.colsState = -1;
      }
    }
    if (run.body) {
      const o = this.ctx.origin.offset;
      M.decompose(_p0, _q0, _s);
      try {
        run.body.setNextKinematicTranslation({ x: s.ax + _p0.x - o.x, y: _p0.y, z: s.az + _p0.z - o.z });
        run.body.setNextKinematicRotation({ x: _q0.x, y: _q0.y, z: _q0.z, w: _q0.w });
      } catch {
        run.body = null;
      }
    }
  }

  /** LOCAL points along the free edge at the end of the tilt. */
  private edgePts(run: Run): THREE.Vector3[] {
    const s = run.r.set;
    const o = this.ctx.origin.offset;
    const ex = run.hx + run.dx * run.D * Math.cos(run.end);
    const ez = run.hz + run.dz * run.D * Math.cos(run.end);
    const along = run.edgeLen;
    const tx = -run.dz;
    const tz = run.dx;
    const pts: THREE.Vector3[] = [];
    const n = 7;
    for (let i = 0; i < n; i++) {
      const u = (i / (n - 1) - 0.5) * along * 0.95;
      pts.push(new THREE.Vector3(s.ax + ex + tx * u - o.x, ROOM.floor + ROOM.rugH + 10, s.az + ez + tz * u - o.z));
    }
    return pts;
  }

  /** LOCAL points over the landed top. */
  private areaPts(run: Run): THREE.Vector3[] {
    const s = run.r.set;
    const o = this.ctx.origin.offset;
    const c = Math.cos(s.yaw);
    const sn = Math.sin(s.yaw);
    run.m1.decompose(_p1, _q1, _s);
    const pts: THREE.Vector3[] = [];
    for (const fx of [-0.4, 0, 0.4]) {
      for (const fz of [-0.42, -0.14, 0.14, 0.42]) {
        const lx = fx * ROOM.tableW;
        const lz = fz * ROOM.tableL;
        pts.push(new THREE.Vector3(s.ax + _p1.x + lx * c + lz * sn - o.x, ROOM.floor + ROOM.rugH + 20, s.az + _p1.z - lx * sn + lz * c - o.z));
      }
    }
    return pts;
  }

  clear(): void {
    for (const run of this.runs) if (run.body) this.ctx.physics.removeBody(run.body);
    this.runs.length = 0;
  }

  /** World restore: legs and S02 strips back. */
  restore(): void {
    this.clear();
    for (const key of this.broken.keys()) {
      try {
        (this.ctx.airports as unknown as { undrop?(id: string): boolean } | undefined)?.undrop?.(`tt.${key}`);
      } catch {
        /* S02 off */
      }
    }
    this.broken.clear();
  }

  dispose(): void {
    this.clear();
  }
}

void len2;
