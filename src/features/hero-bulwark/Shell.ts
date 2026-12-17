import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { SkyPlane } from '../../missiles/AirTraffic';
import { BW } from './config';

/** The dome's live geometry (owned by the system, read here every step). LOCAL. */
export interface DomeGeo {
  readonly c: THREE.Vector3;
  R: number;
  /** Hemisphere on the floor (false = a full bubble round him in the air). */
  hemi: boolean;
  /** Cage: what is INSIDE is held in (the interceptors look the other way). */
  cage: boolean;
}

/** A hit the shell took: unit direction from the centre, energy units, what. The system ripples / drains / sounds. */
export type ShellHit = (dir: THREE.Vector3, e: number, kind: 'meteor' | 'body' | 'plane' | 'blast' | 'bolt', stuck: boolean) => void;

export const K_METEOR = 1;
export const K_BODY = 2;
export const K_PLANE = 3;
const CAP = 64;

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _n = new THREE.Vector3();
const _p = new THREE.Vector3();
const _t: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _ct = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector;
const _cv = { x: 0, y: 0, z: 0 } as RAPIER_T.Vector;
const ZERO = { x: 0, y: 0, z: 0 };
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

// active-body visitor scratch (no closures per scan)
const ACT_MAX = 512;
const actH = new Float64Array(ACT_MAX);
let actN = 0;
const visitActive = (h: number): void => {
  if (actN < ACT_MAX) actH[actN++] = h;
};

/**
 * T8-N10 · the shell: a kinematic body carrying ONE trimesh collider (rebuilt when the radius changes, moved with the
 * centre) so rays (meteors, cruise missiles, rockets) and debris meet it (member WORLD, filter without PLAYER / NPC:
 * the hero, the car, walkers and his crosshair pass; tagged staticProp / glass: the car camera's occluder skips it),
 * plus the interceptors: meteors (`meteors.forEachLive` → held in the shell), active rigid bodies (every 0.1 s: reflect
 * with restitution, big fast ones STICK kinematic), sky planes (`skyTraffic.control` pins them, crumpled). The catch
 * list is SoA (cap 64, Float64 ids): kind, id, shell normal, held position, energy.
 */
export class Shell {
  private body: RAPIER_T.RigidBody | null = null;
  private coll: RAPIER_T.Collider | null = null;
  private builtR = 0;
  private builtHemi = true;
  private buildT = 0;
  private scanT = 0;
  // ── catch list ──
  readonly kind = new Uint8Array(CAP);
  readonly id = new Float64Array(CAP);
  readonly nx = new Float32Array(CAP);
  readonly ny = new Float32Array(CAP);
  readonly nz = new Float32Array(CAP);
  readonly px = new Float32Array(CAP);
  readonly py = new Float32Array(CAP);
  readonly pz = new Float32Array(CAP);
  readonly e = new Float32Array(CAP);
  readonly sz = new Float32Array(CAP);
  count = 0;
  private hi = 0;
  /** Bodies just let go: not caught again for a moment (handle → game time). */
  private cool = new Map<number, number>();
  private time = 0;
  stats = { meteors: 0, bodies: 0, bounced: 0, planes: 0, thrown: 0, dropped: 0 };
  onHit: ShellHit = () => {};

  constructor(private ctx: GameContext, private geo: DomeGeo, private phone: boolean) {}

  cap(): number {
    return CAP;
  }

  // ───────────────────────────── geometry ─────────────────────────────
  /** Inside the shell? (A hemisphere counts what is under the floor plane by its horizontal distance.) */
  inside(x: number, y: number, z: number, pad = 0): boolean {
    const g = this.geo;
    const dx = x - g.c.x, dz = z - g.c.z;
    let dy = y - g.c.y;
    if (g.hemi && dy < 0) dy = 0;
    const r = g.R + pad;
    return dx * dx + dy * dy + dz * dz < r * r;
  }

  /** Distance from the centre (hemisphere rule) and the unit direction → out. */
  radial(x: number, y: number, z: number, out: THREE.Vector3): number {
    const g = this.geo;
    out.set(x - g.c.x, y - g.c.y, z - g.c.z);
    if (g.hemi && out.y < 0) out.y = 0;
    const d = out.length();
    if (d > 1e-4) out.multiplyScalar(1 / d);
    else out.set(0, 1, 0);
    return d;
  }

  // ───────────────────────────── the collider ─────────────────────────────
  /** Per fixed step: keep the collider on the centre, rebuild it when the radius moved (≤ 8 Hz). */
  stepCollider(dt: number, on: boolean): void {
    const world = this.ctx.physics.world;
    if (!world) return;
    if (!on) {
      this.removeCollider();
      return;
    }
    const g = this.geo;
    this.buildT -= dt;
    if (!this.body) {
      try {
        this.body = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(g.c.x, g.c.y, g.c.z));
      } catch (err) {
        reportError('[heroBulwark] shell body failed', err);
        return;
      }
    }
    _t.x = g.c.x;
    _t.y = g.c.y;
    _t.z = g.c.z;
    this.body.setNextKinematicTranslation(_t);
    const dR = Math.abs(g.R - this.builtR);
    if (!this.coll || g.hemi !== this.builtHemi || (dR > Math.max(2, g.R * 0.04) && this.buildT <= 0)) this.build();
  }

  private build(): void {
    const world = this.ctx.physics.world;
    if (!world || !this.body) return;
    const g = this.geo;
    this.buildT = 0.12;
    if (this.coll) {
      try {
        world.removeCollider(this.coll, false);
      } catch {
        /* gone */
      }
      this.coll = null;
    }
    const seg = this.phone ? 32 : 48;
    const rings = g.hemi ? (this.phone ? 10 : 14) : this.phone ? 16 : 24;
    const lat0 = g.hemi ? -0.2 : -Math.PI / 2;
    const lat1 = Math.PI / 2;
    const R = g.R;
    const nv = (rings + 1) * seg;
    const vtx = new Float32Array(nv * 3);
    for (let j = 0; j <= rings; j++) {
      const la = lat0 + ((lat1 - lat0) * j) / rings;
      const cy = Math.sin(la), cr = Math.cos(la);
      for (let i = 0; i < seg; i++) {
        const a = (i / seg) * Math.PI * 2;
        const k = (j * seg + i) * 3;
        vtx[k] = Math.sin(a) * cr * R;
        vtx[k + 1] = cy * R;
        vtx[k + 2] = Math.cos(a) * cr * R;
      }
    }
    const idx = new Uint32Array(rings * seg * 6);
    let o = 0;
    for (let j = 0; j < rings; j++) {
      for (let i = 0; i < seg; i++) {
        const a = j * seg + i, b = j * seg + ((i + 1) % seg), c = a + seg, d = b + seg;
        idx[o++] = a;
        idx[o++] = c;
        idx[o++] = b;
        idx[o++] = b;
        idx[o++] = c;
        idx[o++] = d;
      }
    }
    try {
      const desc = RAPIER.ColliderDesc.trimesh(vtx, idx)
        .setCollisionGroups(groups(G.WORLD, G.PROP | G.PARKED | G.DEBRIS | G.PLANE))
        .setSolverGroups(groups(G.WORLD, G.PROP | G.PARKED | G.DEBRIS | G.PLANE))
        .setRestitution(BW.restitution)
        .setFriction(0.3);
      this.coll = world.createCollider(desc, this.body);
      this.ctx.physics.tag(this.coll, { kind: 'staticProp', material: 'glass' });
      this.builtR = R;
      this.builtHemi = g.hemi;
    } catch (err) {
      reportError('[heroBulwark] shell collider failed', err);
      this.coll = null;
    }
  }

  removeCollider(): void {
    const world = this.ctx.physics.world;
    if (!world) return;
    try {
      if (this.body && world.getRigidBody(this.body.handle)) world.removeRigidBody(this.body);
    } catch {
      /* gone */
    }
    this.body = null;
    this.coll = null;
    this.builtR = 0;
  }

  // ───────────────────────────── interceptors ─────────────────────────────
  /** Per fixed step while the shell stands (grow / hold): meteors, planes every step, bodies every scanS. */
  step(dt: number): void {
    this.time += dt;
    const ctx = this.ctx;
    const m = ctx.features.meteors;
    if (m?.forEachLive && m.hold) {
      this.mdt = dt;
      try {
        m.forEachLive(this.visitMeteor);
      } catch (err) {
        reportError('[heroBulwark] meteor scan failed', err);
      }
    }
    this.stepPlanes(dt);
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = BW.scanS;
      this.scanBodies();
    }
    this.pinStuck();
  }

  private mdt = 1 / 60;
  private readonly visitMeteor = (id: number, pos: THREE.Vector3, vel: THREE.Vector3, r: number, size: string): void => {
    const g = this.geo;
    const look = this.mdt * BW.meteorLook;
    const inNow = this.inside(pos.x, pos.y, pos.z);
    const inNext = this.inside(pos.x + vel.x * look, pos.y + vel.y * look, pos.z + vel.z * look);
    if (inNow === inNext) return;
    // a dome keeps the outside out; a cage keeps the inside in
    if (g.cage ? inNow === false : inNow === true) return;
    if (this.count >= CAP) return; // the collider still stops it (it blasts on the glass)
    const d = this.radial(pos.x, pos.y, pos.z, _n);
    void d;
    const side = g.cage ? -1 : 1;
    _p.copy(g.c).addScaledVector(_n, g.R + side * (r * 0.6 + 1));
    if (g.hemi && _p.y < g.c.y + r) _p.y = g.c.y + r;
    const ms = this.ctx.features.meteors;
    if (!ms?.hold?.(id, _p)) return;
    const e = size === 'small' ? BW.meteorSmall : size === 'big' ? BW.meteorBig : size === 'giant' ? BW.meteorGiant : size === 'extinction' ? BW.meteorExtinction : BW.meteorSmall;
    this.add(K_METEOR, id, _n, _p, e, Math.max(6, r * 3));
    this.stats.meteors++;
    this.onHit(_n, e, 'meteor', true);
  };

  /** Sky planes about to cross the shell: crumpled and pinned (skyTraffic.control). */
  private stepPlanes(dt: number): void {
    const sky = this.ctx.skyTraffic;
    if (!sky) return;
    const g = this.geo;
    const look = dt * 4;
    let all: readonly SkyPlane[];
    try {
      all = sky.all();
    } catch {
      return;
    }
    for (const p of all) {
      if (p.hit || p.gone || p.ctrl) continue;
      const inNow = this.inside(p.pos.x, p.pos.y, p.pos.z);
      const inNext = this.inside(p.pos.x + p.vel.x * look, p.pos.y + p.vel.y * look, p.pos.z + p.vel.z * look);
      if (inNow === inNext || (g.cage ? !inNow : inNow)) continue;
      if (this.count >= CAP) continue;
      this.radial(p.pos.x, p.pos.y, p.pos.z, _n);
      const side = g.cage ? -1 : 1;
      _p.copy(g.c).addScaledVector(_n, g.R + side * 14);
      try {
        if (!sky.control(p.id, this.planeCtrl)) continue;
        sky.pin(p.id, 120);
        // it folds on the glass: the nose and the front of the fuselage
        sky.damage(p.id, 'cockpit', 400);
        sky.damage(p.id, 'fuselageFront', 260);
      } catch {
        continue;
      }
      const mass = p.tracked?.body ? p.tracked.body.mass() : 60000;
      const v = p.speed || p.vel.length();
      const e = (0.5 * mass * v * v) / BW.planeE;
      this.add(K_PLANE, p.id, _n, _p, e, 40);
      this.stats.planes++;
      this.onHit(_n, e, 'plane', true);
    }
  }

  private readonly planeCtrl = (p: SkyPlane, body: RAPIER_T.RigidBody, dt: number): void => {
    let i = -1;
    for (let k = 0; k < this.hi; k++) if (this.kind[k] === K_PLANE && this.id[k] === p.id) i = k;
    if (i < 0) return;
    const t = body.translation(_ct);
    _v.set((this.px[i] - t.x) / dt, (this.py[i] - t.y) / dt, (this.pz[i] - t.z) / dt).multiplyScalar(0.25);
    _cv.x = _v.x;
    _cv.y = _v.y;
    _cv.z = _v.z;
    body.setLinvel(_cv, true);
    body.setAngvel(ZERO, true);
    p.pos.set(t.x, t.y, t.z);
    p.vel.copy(_v);
    p.speed = _v.length();
  };

  /** Active rigid bodies near the shell band: bounce (restitution, tangential damping) or STICK (big + fast). */
  private scanBodies(): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!world) return;
    const g = this.geo;
    actN = 0;
    try {
      world.islands.forEachActiveRigidBodyHandle(visitActive);
    } catch {
      return;
    }
    const chassis = ctx.vehicle.chassis?.handle;
    const flown = ctx.planes.currentTracked?.body?.handle;
    const shellH = this.body?.handle;
    let checked = 0;
    for (let j = 0; j < actN && checked < BW.scanMax; j++) {
      const h = actH[j];
      if (h === chassis || h === flown || h === shellH) continue;
      const b = world.getRigidBody(h);
      if (!b || !b.isDynamic()) continue;
      const t = b.translation(_ct);
      const d = this.radial(t.x, t.y, t.z, _n);
      const v = b.linvel(_cv);
      const sp = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
      if (Math.abs(d - g.R) > BW.band + sp * BW.scanS * 1.5) continue;
      checked++;
      const cool = this.cool.get(h);
      if (cool !== undefined && cool > this.time) continue;
      const vr = v.x * _n.x + v.y * _n.y + v.z * _n.z;
      // a dome: from outside, moving in; a cage: from inside, moving out
      const hitting = g.cage ? d < g.R + 1 && vr > 3 : d > g.R - 1 && vr < -3;
      if (!hitting) continue;
      const m = b.mass();
      const e = (0.5 * m * sp * sp) / BW.bodyE;
      if (m > BW.stickMass && sp > BW.stickSpeed && this.count < CAP) {
        const side = g.cage ? -1 : 1;
        _p.copy(g.c).addScaledVector(_n, g.R + side * 3);
        if (g.hemi && _p.y < g.c.y + 2) _p.y = g.c.y + 2;
        try {
          b.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
        } catch {
          continue;
        }
        this.add(K_BODY, h, _n, _p, e, Math.min(30, 6 + Math.cbrt(m) * 0.5));
        this.stats.bodies++;
        this.onHit(_n, e, 'body', true);
        continue;
      }
      // bounce: reflect the normal part with restitution, damp the tangential part
      const k = 1 + BW.restitution;
      _w.set(v.x - k * vr * _n.x, v.y - k * vr * _n.y, v.z - k * vr * _n.z);
      const tv = 1 - BW.tangentDamp;
      const vn = _w.dot(_n);
      _w.set((_w.x - vn * _n.x) * tv + vn * _n.x, (_w.y - vn * _n.y) * tv + vn * _n.y, (_w.z - vn * _n.z) * tv + vn * _n.z);
      _cv.x = _w.x;
      _cv.y = _w.y;
      _cv.z = _w.z;
      try {
        b.setLinvel(_cv, true);
      } catch {
        continue;
      }
      this.cool.set(h, this.time + 0.4);
      this.stats.bounced++;
      if (sp > 8) this.onHit(_n, e, 'body', false);
    }
    if (this.cool.size > 256) this.cool.clear();
  }

  /** Stuck bodies follow the shell (the dome walks with him). */
  private pinStuck(): void {
    const world = this.ctx.physics.world;
    if (!world || this.count === 0) return;
    const g = this.geo;
    for (let i = 0; i < this.hi; i++) {
      const k = this.kind[i];
      if (k === 0) continue;
      // the held point rides the shell (centre moved, radius changed)
      const side = g.cage ? -1 : 1;
      const off = k === K_PLANE ? 14 : k === K_BODY ? 3 : this.sz[i] * 0.2 + 1;
      let y = g.c.y + this.ny[i] * (g.R + side * off);
      if (g.hemi && y < g.c.y + 2) y = g.c.y + 2;
      this.px[i] = g.c.x + this.nx[i] * (g.R + side * off);
      this.py[i] = y;
      this.pz[i] = g.c.z + this.nz[i] * (g.R + side * off);
      if (k === K_BODY) {
        const b = world.getRigidBody(this.id[i]);
        if (!b) {
          this.free(i);
          continue;
        }
        _t.x = this.px[i];
        _t.y = this.py[i];
        _t.z = this.pz[i];
        try {
          b.setNextKinematicTranslation(_t);
        } catch {
          this.free(i);
        }
      } else if (k === K_METEOR) {
        _p.set(this.px[i], this.py[i], this.pz[i]);
        const ok = this.ctx.features.meteors?.hold?.(this.id[i], _p);
        if (!ok) this.free(i);
      }
    }
  }

  // ───────────────────────────── the list ─────────────────────────────
  private add(kind: number, id: number, n: THREE.Vector3, p: THREE.Vector3, e: number, size: number): number {
    let i = -1;
    for (let k = 0; k < CAP; k++) {
      if (this.kind[k] === 0) {
        i = k;
        break;
      }
    }
    if (i < 0) return -1;
    this.kind[i] = kind;
    this.id[i] = id;
    this.nx[i] = n.x;
    this.ny[i] = n.y;
    this.nz[i] = n.z;
    this.px[i] = p.x;
    this.py[i] = p.y;
    this.pz[i] = p.z;
    this.e[i] = e;
    this.sz[i] = size;
    this.count++;
    if (i + 1 > this.hi) this.hi = i + 1;
    return i;
  }

  private free(i: number): void {
    if (this.kind[i] === 0) return;
    this.kind[i] = 0;
    this.count--;
    while (this.hi > 0 && this.kind[this.hi - 1] === 0) this.hi--;
  }

  /** Halo pass: each held thing's LOCAL position + size (the system pushes them into Halos). */
  forEachHeld(fn: (x: number, y: number, z: number, size: number, kind: number) => void): void {
    for (let i = 0; i < this.hi; i++) if (this.kind[i]) fn(this.px[i], this.py[i], this.pz[i], this.sz[i], this.kind[i]);
  }

  /** Total stored energy (release strength). */
  energy(): number {
    let e = 0;
    for (let i = 0; i < this.hi; i++) if (this.kind[i]) e += this.e[i];
    return e;
  }

  /**
   * Throw everything out along its normal (+ up), 60–140 m/s by its energy × k. Meteors fly on as meteors (redirect),
   * bodies go dynamic, planes are handed back hit. Returns how many.
   */
  throwAll(k: number): number {
    const ctx = this.ctx;
    const g = this.geo;
    let n = 0;
    for (let i = 0; i < this.hi; i++) {
      const kd = this.kind[i];
      if (!kd) continue;
      const ek = Math.min(1, Math.sqrt(this.e[i] / 12));
      const sp = (BW.throwMin + (BW.throwMax - BW.throwMin) * (0.35 + 0.65 * ek) * rnd(0.8, 1.1)) * k;
      // out of a dome = away from the centre and up into the sky (a cage vents outward too)
      _v.set(this.nx[i], Math.max(0.15, this.ny[i]) + 0.55, this.nz[i]).normalize();
      if (g.cage) _v.set(this.nx[i], this.ny[i] + 0.4, this.nz[i]).normalize();
      _v.multiplyScalar(sp);
      _p.set(this.px[i], this.py[i], this.pz[i]);
      this.letGo(i, _p, _v);
      n++;
    }
    this.stats.thrown += n;
    this.cool.clear();
    void ctx;
    return n;
  }

  /** Let everything fall where it is (a soft drop: nothing thrown back). */
  dropAll(): number {
    let n = 0;
    for (let i = 0; i < this.hi; i++) {
      if (!this.kind[i]) continue;
      _p.set(this.px[i], this.py[i], this.pz[i]);
      _v.set(this.nx[i] * 2, -BW.dropFall, this.nz[i] * 2);
      this.letGo(i, _p, _v);
      n++;
    }
    this.stats.dropped += n;
    return n;
  }

  private letGo(i: number, pos: THREE.Vector3, vel: THREE.Vector3): void {
    const ctx = this.ctx;
    const kd = this.kind[i];
    const id = this.id[i];
    this.free(i);
    _t.x = vel.x;
    _t.y = vel.y;
    _t.z = vel.z;
    try {
      if (kd === K_METEOR) {
        const m = ctx.features.meteors;
        if (!m?.redirect?.(id, pos, vel)) m?.hold?.(id, null);
      } else if (kd === K_BODY) {
        const b = ctx.physics.world?.getRigidBody(id);
        if (b) {
          b.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
          b.setLinvel(_t, true);
          _w.set(rnd(-2, 2), rnd(-2, 2), rnd(-2, 2));
          b.setAngvel(_w, true);
          this.cool.set(id, this.time + 2);
        }
      } else if (kd === K_PLANE) {
        const sky = ctx.skyTraffic;
        const p = sky?.byId(id) ?? null;
        sky?.control(id, null);
        if (p) {
          if (!p.hit) sky?.markHit(p);
          for (const ch of p.collHandles) {
            const b = ctx.physics.world?.getCollider(ch)?.parent();
            if (b) {
              b.setLinvel(_t, true);
              b.setAngvel(_w.set(rnd(-0.6, 0.6), rnd(-0.4, 0.4), rnd(-0.8, 0.8)), true);
              break;
            }
          }
          p.vel.copy(vel);
        }
      }
    } catch {
      /* gone */
    }
  }

  /** Everything off now (R, Become away, cleanup): held things fall where they are; the collider goes. */
  clear(): void {
    if (this.count) this.dropAll();
    this.kind.fill(0);
    this.count = 0;
    this.hi = 0;
    this.cool.clear();
    this.removeCollider();
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.hi; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
    }
  }

  dispose(): void {
    this.clear();
  }
}
