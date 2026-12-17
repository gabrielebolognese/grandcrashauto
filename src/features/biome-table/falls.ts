import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { len2 } from '../../core/math';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { ROOM, RK, type GroupKind } from '../../terrain/gen/roomsets';
import { Furniture, GS, type SetRec } from './furniture';

/**
 * B21 · rigid falls of giant furniture: a chair, a book stack, a floor lamp, a grandfather clock, the Book Tower, a toy
 * car tips about the edge of its footprint on the fall side, driven by rod dynamics θ'' = (3 g·gS / 2L) sin θ (slow
 * lean, then the slam: a 2 km lamp takes ~13 s and its shade hits the floor near the speed of sound). Book stacks
 * spill into a fan (upper books turn further and slide out). A kinematic box rides the fall (it shoves cars and
 * planes); the landing is the host's show (`Show.land`: dust, boom, crush, chain into the neighbours). The ball rolls
 * instead (kicked along the floor, knocking over what it meets); the teapot shatters.
 */

export interface Show {
  /** The fall started (big ones: director, groan). */
  start(r: SetRec, gi: number, ux: number, uz: number): void;
  /** It landed: `pts` = LOCAL points along the lying length (base → tip), `size` its length (m). */
  land(r: SetRec, gi: number, pts: THREE.Vector3[], size: number, ux: number, uz: number): void;
  /** The tip went supersonic (once per fall). */
  boom(pos: THREE.Vector3, vel: THREE.Vector3): void;
  /** The ball touched another group (knock it over / tip it). */
  touch(r: SetRec, gj: number, ux: number, uz: number, from: THREE.Vector3): void;
}

interface Fall {
  r: SetRec;
  gi: number;
  kind: GroupKind;
  /** Pivot (relative to the set centre, y ABSOLUTE), fall direction, rotation axis (horizontal). */
  px: number;
  py: number;
  pz: number;
  ux: number;
  uz: number;
  axis: THREE.Vector3;
  L: number;
  k: number;
  th: number;
  w: number;
  end: number;
  spread: number;
  body: RAPIER.RigidBody | null;
  /** Collider box centre relative to the pivot at θ = 0 (set frame) and its half extents + yaw. */
  ox: number;
  oy: number;
  oz: number;
  hx: number;
  hy: number;
  hz: number;
  yaw: number;
  boomed: boolean;
  /** Items' heights above the pivot (spread), cached. */
  hk: Float32Array;
}

interface Roll {
  r: SetRec;
  gi: number;
  x: number;
  z: number;
  ux: number;
  uz: number;
  v: number;
  angle: number;
  touched: Set<number>;
}

const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _m3 = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const GRAV = 9.8;

export class Falls {
  readonly list: Fall[] = [];
  readonly rolls: Roll[] = [];
  show: Show | null = null;
  /** Gravity scale of the scripted falls (1 = real: a 1.2 km chair would take ~25 s). */
  gScale = 2.5;
  readonly stats = { falls: 0, landings: 0, rolls: 0, booms: 0 };

  constructor(
    private ctx: GameContext,
    private F: Furniture,
  ) {}

  isFalling(r: SetRec, gi: number): boolean {
    return this.list.some((f) => f.r === r && f.gi === gi);
  }

  /** Topple group gi toward (ux, uz) (ABSOLUTE frame, normalised here); kick = initial angular speed (rad/s). */
  fell(r: SetRec, gi: number, ux: number, uz: number, kick = 0.08): boolean {
    const g = r.groups[gi];
    const G = r.set.groups[gi];
    if (g.state !== GS.standing) return false;
    if (G.kind === 'table' || G.kind === 'domino' || G.kind === 'cards' || G.kind === 'ball' || G.kind === 'teapot') return false;
    const l = len2(ux, uz);
    if (l < 1e-6) {
      ux = Math.sin(G.yaw);
      uz = Math.cos(G.yaw);
    } else {
      ux /= l;
      uz /= l;
    }
    // pivot: the edge of the footprint box on the fall side
    const c = Math.cos(g.yaw);
    const sn = Math.sin(g.yaw);
    // dir in the group frame
    const lx = ux * c - uz * sn;
    const lz = ux * sn + uz * c;
    const ext = Math.abs(lx) * g.hx + Math.abs(lz) * g.hz;
    const floorY = G.y;
    const px = g.cx + ux * ext;
    const pz = g.cz + uz * ext;
    const H = Math.max(10, g.cy + g.hy - floorY);
    const end = G.kind === 'lamp' ? 1.4 : G.kind === 'toy' ? Math.PI / 2 : Math.PI / 2 - Math.atan2(Math.min(g.hx, g.hz), H) * 0.3;
    const f: Fall = {
      r,
      gi,
      kind: G.kind,
      px,
      py: floorY,
      pz,
      ux,
      uz,
      axis: new THREE.Vector3(uz, 0, -ux),
      L: H,
      k: (3 * GRAV * this.gScale) / (2 * H),
      th: 0.03,
      w: kick,
      end,
      spread: G.kind === 'stack' || G.kind === 'tower' ? 0.38 : 0,
      body: null,
      ox: g.cx - px,
      oy: g.cy - floorY,
      oz: g.cz - pz,
      hx: g.hx,
      hy: g.hy,
      hz: g.hz,
      yaw: g.yaw,
      boomed: false,
      hk: new Float32Array(G.n),
    };
    for (let i = 0; i < G.n; i++) f.hk[i] = Math.max(0, r.set.items[G.i0 + i].y - floorY) / H;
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
    this.makeBody(f);
    this.list.push(f);
    this.F.wreckedKeys.add(r.set.key);
    this.stats.falls++;
    this.show?.start(r, gi, ux, uz);
    return true;
  }

  private makeBody(f: Fall): void {
    try {
      const o = this.ctx.origin.offset;
      const s = f.r.set;
      const bd = R.RigidBodyDesc.kinematicPositionBased().setTranslation(s.ax + f.px - o.x, f.py, s.az + f.pz - o.z);
      const body = this.ctx.physics.world.createRigidBody(bd);
      // collider: the group box relative to the pivot (body frame = world axes at θ = 0)
      _q.setFromAxisAngle(UP, f.yaw);
      const desc = R.ColliderDesc.cuboid(f.hx, f.hy, f.hz).setTranslation(f.ox, f.oy, f.oz).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(groups(G.WORLD)).setFriction(0.7);
      const col = this.ctx.physics.world.createCollider(desc, body);
      this.ctx.physics.tag(col, { kind: 'building', material: 'wood' });
      f.body = body;
    } catch {
      f.body = null;
    }
  }

  /** The ball: kicked along (ux, uz) at v m/s. */
  roll(r: SetRec, gi: number, ux: number, uz: number, v: number): boolean {
    const g = r.groups[gi];
    const G = r.set.groups[gi];
    if (G.kind !== 'ball' || g.state === GS.falling || g.state === GS.gone) return false;
    const l = Math.max(1e-6, len2(ux, uz));
    const it = r.items[G.i0];
    const M = it.cur ?? it.rest;
    this.F.dropCols(g);
    g.colsState = GS.falling;
    g.state = GS.falling;
    this.rolls.push({ r, gi, x: M.elements[12], z: M.elements[14], ux: ux / l, uz: uz / l, v: Math.min(90, Math.max(8, v)), angle: 0, touched: new Set([gi]) });
    this.F.wreckedKeys.add(r.set.key);
    this.stats.rolls++;
    return true;
  }

  update(dt: number): void {
    if (dt <= 0) return;
    for (let k = this.list.length - 1; k >= 0; k--) {
      const f = this.list[k];
      // rod dynamics, sub-stepped
      const n = Math.max(1, Math.ceil(dt / (1 / 60)));
      const h = dt / n;
      let landed = false;
      for (let s = 0; s < n; s++) {
        f.w += f.k * Math.sin(f.th) * h;
        f.th += f.w * h;
        if (f.th >= f.end) {
          f.th = f.end;
          landed = true;
          break;
        }
      }
      this.pose(f);
      // the tip breaking the sound barrier
      const tip = f.w * f.L;
      if (!f.boomed && tip > 343) {
        f.boomed = true;
        this.stats.booms++;
        const o = this.ctx.origin.offset;
        const s = f.r.set;
        const ct = Math.cos(f.th);
        const st = Math.sin(f.th);
        _v.set(s.ax + f.px + f.ux * st * f.L - o.x, f.py + ct * f.L, s.az + f.pz + f.uz * st * f.L - o.z);
        _v2.set(f.ux * ct * tip, -st * tip, f.uz * ct * tip);
        this.show?.boom(_v, _v2);
      }
      if (landed) {
        this.list.splice(k, 1);
        this.land(f);
      }
    }
    for (let k = this.rolls.length - 1; k >= 0; k--) {
      const b = this.rolls[k];
      if (this.stepRoll(b, dt)) this.rolls.splice(k, 1);
    }
  }

  /** Items' poses for the current angle (+ the kinematic box). */
  private pose(f: Fall): void {
    const r = f.r;
    const G = r.set.groups[f.gi];
    // T(P) · R(axis, θ) · T(−P)
    for (let i = 0; i < G.n; i++) {
      const it = r.items[G.i0 + i];
      let th = f.th;
      let slide = 0;
      if (f.spread > 0) {
        const e = f.th / Math.max(0.01, f.end);
        th = Math.min(f.end + 0.22, f.th * (1 + f.spread * f.hk[i] * e));
        slide = e * e * f.hk[i] * f.L * 0.22;
      }
      _q.setFromAxisAngle(f.axis, th);
      _m.makeTranslation(f.px + f.ux * slide, f.py, f.pz + f.uz * slide);
      _m2.makeRotationFromQuaternion(_q);
      _m.multiply(_m2);
      _m3.makeTranslation(-f.px, -f.py, -f.pz);
      _m.multiply(_m3);
      if (!it.cur) it.cur = new THREE.Matrix4();
      it.cur.multiplyMatrices(_m, it.rest);
    }
    this.F.writeGroup(r, f.gi);
    if (f.body) {
      const o = this.ctx.origin.offset;
      const s = r.set;
      _q.setFromAxisAngle(f.axis, f.th);
      try {
        f.body.setNextKinematicTranslation({ x: s.ax + f.px - o.x, y: f.py, z: s.az + f.pz - o.z });
        f.body.setNextKinematicRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
      } catch {
        f.body = null;
      }
    }
  }

  private land(f: Fall): void {
    const r = f.r;
    const g = r.groups[f.gi];
    g.state = GS.down;
    g.colsState = -1; // the furniture rebuilds lying boxes
    if (f.body) {
      this.ctx.physics.removeBody(f.body);
      f.body = null;
    }
    this.stats.landings++;
    const o = this.ctx.origin.offset;
    const s = r.set;
    const pts: THREE.Vector3[] = [];
    const n = Math.max(3, Math.min(9, Math.round(f.L / 220)));
    for (let i = 1; i <= n; i++) {
      const u = (i / n) * f.L * Math.sin(f.end);
      pts.push(new THREE.Vector3(s.ax + f.px + f.ux * u - o.x, f.py + 8, s.az + f.pz + f.uz * u - o.z));
    }
    this.show?.land(r, f.gi, pts, f.L, f.ux, f.uz);
  }

  /** One frame of the rolling ball; true when it stopped. */
  private stepRoll(b: Roll, dt: number): boolean {
    const r = b.r;
    const G = r.set.groups[b.gi];
    const it = r.items[G.i0];
    const R0 = 45;
    b.v = Math.max(0, b.v - 3.2 * dt);
    const d = b.v * dt;
    b.x += b.ux * d;
    b.z += b.uz * d;
    b.angle += d / R0;
    // on the floor it stood on (rugs included), spinning about its centre (the geometry's origin is its bottom)
    const y = it.rest.elements[13];
    _q.setFromAxisAngle(_v.set(b.uz, 0, -b.ux), b.angle);
    _m2.makeTranslation(0, -R0, 0);
    _m.makeTranslation(b.x, y + R0, b.z).multiply(_m3.makeRotationFromQuaternion(_q)).multiply(_m2);
    if (!it.cur) it.cur = new THREE.Matrix4();
    it.cur.copy(_m);
    this.F.writeMatrix(r, it);
    // knock whatever it meets
    const s = r.set;
    for (let gj = 0; gj < s.groups.length; gj++) {
      if (b.touched.has(gj)) continue;
      const H = s.groups[gj];
      if (H.onTable) continue;
      const rt = r.groups[gj];
      if (rt.state !== GS.standing) continue;
      const dx = s.ax + b.x - H.x;
      const dz = s.az + b.z - H.z;
      const reach = R0 + (H.kind === 'domino' ? 25 : H.kind === 'table' ? 60 : Math.min(H.r, Math.max(rt.hx, rt.hz)));
      if (dx * dx + dz * dz < reach * reach) {
        b.touched.add(gj);
        const o = this.ctx.origin.offset;
        _v.set(s.ax + b.x - o.x, y + R0, s.az + b.z - o.z);
        this.show?.touch(r, gj, b.ux, b.uz, _v);
        if (H.kind !== 'domino') b.v *= 0.45;
      }
    }
    if (b.v <= 0.3) {
      const g = r.groups[b.gi];
      g.state = GS.down;
      g.colsState = -1;
      return true;
    }
    return false;
  }

  /** Clear every running fall (world restore): bodies go, poses are reset by the furniture. */
  clear(): void {
    for (const f of this.list) if (f.body) this.ctx.physics.removeBody(f.body);
    this.list.length = 0;
    this.rolls.length = 0;
  }

  /** The falling thing's tip (LOCAL) for the director / dust. */
  tipOf(f: Fall, out: THREE.Vector3): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    const s = f.r.set;
    const st = Math.sin(f.th);
    return out.set(s.ax + f.px + f.ux * st * f.L - o.x, f.py + Math.cos(f.th) * f.L, s.az + f.pz + f.uz * st * f.L - o.z);
  }

  dispose(): void {
    this.clear();
  }
}

void RK;
