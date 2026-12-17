import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { ZEN } from './config';
import { H_ROOF, H_TOTAL, MOD_H, NEEDLE, N_BODY, N_MOD, moduleMassT, sectionOf, tipR } from './gen';
import { breakRing } from './facade';
import { ST_GONE, ST_RIGID, ST_STAND, type Zenith } from './Zenith';

/**
 * T5-N12 · Zenith falls. Topple: the hinge module dies, the stack above rotates about the hinge's edge on the fall
 * side (θ'' from gravity and the real mass distribution), joints break at set tilts so the tower bends into a curve
 * (each sub-stack a rod hinged on the one below), past `releaseDeg` every module goes free (velocity from the rigid
 * motion), lands on the city in turn (D01 crush spheres, craters, dust, shockwaves, traffic, glass), lies where it
 * fell (its kinematic body stays: a wall across the street). The needle spears into the ground / the lake.
 * Implosion: the base pancakes module by module, the stack drops into its own footprint under a dust column.
 * Tower-local throughout; no allocations per frame.
 */

const GRAV = 9.81;
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _ax = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);

const modY0 = (k: number): number => (k === NEEDLE ? H_ROOF : k * MOD_H);
const modH = (k: number): number => (k === NEEDLE ? H_TOTAL - H_ROOF : MOD_H);
const modR = (k: number): number => (k === NEEDLE ? 4 : tipR(sectionOf(k * MOD_H + 1)) * 0.75);

interface Segment {
  k0: number;
  k1: number;
  /** Pivot in the REST frame (tower-local, unmoved). */
  px: number;
  py: number;
  pz: number;
  /** Pivot now (tower-local). */
  wx: number;
  wy: number;
  wz: number;
  theta: number;
  omega: number;
  parent: Segment | null;
  free: boolean;
}

/** Free / landed module. */
interface Free {
  k: number;
  cm: THREE.Vector3;
  vel: THREE.Vector3;
  w: THREE.Vector3;
  q: THREE.Quaternion;
  landed: boolean;
  settleT: number;
  hitT: number;
  qFlat: THREE.Quaternion;
  speared: boolean;
}

export class Fall {
  active = false;
  kind: 'topple' | 'implode' | 'needle' | null = null;
  hinge = -1;
  /** Fall direction (rad, atan2(z, x)) and the rotation axis (up × dir). */
  dir = Math.PI;
  private readonly axis = new THREE.Vector3();
  private segs: Segment[] = [];
  private breaks: number[] = [];
  private frees: (Free | null)[] = [];
  private readonly prev: THREE.Vector3[] = [];
  private t = 0;
  landed = 0;
  private glassT = 0;
  private dustT = 0;
  /** Implosion: drop distance, speed, next module to crush. */
  private drop = 0;
  private dropV = 0;
  private nextK = 0;
  readonly cam = new THREE.Object3D();

  constructor(private z: Zenith) {
    for (let i = 0; i < N_MOD; i++) {
      this.frees.push(null);
      this.prev.push(new THREE.Vector3());
    }
  }

  get falling(): number {
    let n = 0;
    for (const f of this.frees) if (f && !f.landed) n++;
    for (const s of this.segs) if (!s.free) n += s.k1 - s.k0 + 1;
    return n;
  }

  // ─────────────────────────────── start ───────────────────────────────
  /** Topple from module `kh` toward `dir` (rad). */
  topple(kh: number, dir: number, why: string): string {
    const z = this.z;
    if (!z.built) return 'error: Zenith is not built yet';
    if (this.active || !z.standing) return 'error: Zenith is already down (zenith reset)';
    kh = Math.max(1, Math.min(N_BODY - 3, Math.round(kh)));
    this.active = true;
    this.kind = 'topple';
    this.hinge = kh;
    this.dir = dir;
    this.axis.set(Math.sin(dir), 0, -Math.cos(dir)); // up × (cos, 0, sin)
    this.t = 0;
    this.landed = 0;
    z.onBroken();
    // the hinge: gone in a fireball, the facade round it blown out
    z.modState[kh] = ST_GONE;
    z.setBodyOn(kh, false);
    z.killHandle(kh);
    const yh = modY0(kh);
    for (let i = 0; i < 8; i++) z.breakAt(dir + (i - 3.5) * 0.35, yh + MOD_H + 2 + Math.random() * 10, 2, i % 2 === 0);
    for (let i = 0; i < 8; i++) z.breakAt(dir + (i - 3.5) * 0.35, yh - 2 - Math.random() * 10, 2, false);
    z.localOf(Math.cos(dir) * 20, yh + MOD_H / 2, Math.sin(dir) * 20, _p);
    try {
      z.ctx.fx.blast?.({ position: _p, tier: 'huge', fireball: 55, damage: false, shock: false, source: 'zenith.hinge' });
      z.ctx.damage?.debris.burst(_p, { count: 30, size: 2.2, look: 'concrete', speed: 22 });
    } catch (err) {
      reportError('[zenith] hinge fx failed', err);
    }
    // the stack above: one segment, pivot on the hinge's top edge (fall side)
    const r = 8;
    const seg: Segment = { k0: kh + 1, k1: NEEDLE, px: Math.cos(dir) * r, py: yh + MOD_H, pz: Math.sin(dir) * r, wx: 0, wy: 0, wz: 0, theta: 0.04, omega: ZEN.fall.kick + 0.02, parent: null, free: false };
    seg.wx = seg.px;
    seg.wy = seg.py - MOD_H * 0.6; // it sags into the crushed module first
    seg.wz = seg.pz;
    this.segs = [seg];
    for (let k = kh + 1; k < N_MOD; k++) {
      z.modState[k] = ST_RIGID;
      z.killHandle(k);
    }
    // joints that will break as it bends (2–3, upper half)
    const n = NEEDLE - kh;
    this.breaks = [kh + Math.round(n * 0.45), kh + Math.round(n * 0.72)];
    if (n > 10) this.breaks.push(kh + Math.round(n * 0.88));
    this.poseSegments(0);
    for (let k = kh + 1; k < N_MOD; k++) this.centre(k, this.prev[k]);
    z.ctx.game.slowMo(ZEN.fall.slowmo, ZEN.fall.slowFor);
    z.localOf(0, yh + MOD_H, 0, _p);
    z.sound.groan(_p, 9, 1.6);
    z.sound.crunch(_p, 1);
    if (z.dist < 4000) z.ctx.cameraRig.shake(0.9, 1.6);
    const compass = ['E', 'SE', 'S', 'SW', 'W', 'NW', 'N', 'NE'][((Math.round(dir / (Math.PI / 4)) % 8) + 8) % 8];
    z.ctx.events.emit('zenith.fall', { kind: 'topple', module: kh, why });
    z.ctx.events.emit('toast', { text: `🏙 ZENITH IS FALLING · floor ${Math.round(yh / 5.1)} gave way · ${Math.round(H_TOTAL - yh)} m of tower going ${compass}`, ms: 3600 });
    this.director();
    return `🏙 Zenith topples from floor ${Math.round(yh / 5.1)} (module ${kh}) toward ${compass}: ${Math.round(H_TOTAL - yh)} m of tower bend and break across the city (≈ 12 s) · zenith reset puts it back`;
  }

  /** Pancake from the base (D07 symmetric charges / god / `zenith implode`). */
  implode(): string {
    const z = this.z;
    if (!z.built) return 'error: Zenith is not built yet';
    if (this.active || !z.standing) return 'error: Zenith is already down (zenith reset)';
    this.active = true;
    this.kind = 'implode';
    this.t = 0;
    this.drop = 0;
    this.dropV = 0;
    this.nextK = 0;
    this.landed = 0;
    z.onBroken();
    for (let k = 0; k < N_MOD; k++) {
      z.modState[k] = ST_RIGID;
      z.modPos[k].set(0, modY0(k), 0);
      z.modQ[k].identity();
      z.killHandle(k);
    }
    // charges round the base: a ring of flashes
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      z.localOf(Math.cos(a) * 30, 6, Math.sin(a) * 30, _p);
      try {
        z.ctx.fx.blast?.({ position: _p, tier: 'medium', damage: false, shock: false, chunks: false, source: 'zenith.implode' });
      } catch {
        /* fx gone */
      }
    }
    z.ctx.game.slowMo(0.5, 1.2);
    z.ctx.events.emit('zenith.fall', { kind: 'implode', module: 0, why: 'implode' });
    z.ctx.events.emit('toast', { text: '💥 ZENITH IMPLODES: 1.2 km of tower drops into its own footprint', ms: 3200 });
    return `💥 Zenith implodes: the base pancakes module by module (${ZEN.fall.implodeStep}s each), every window pops in rings, a dust column rises · zenith reset`;
  }

  /** Only the needle goes (D01 killed it). */
  dropNeedle(dir: number): void {
    const z = this.z;
    if (z.modState[NEEDLE] !== ST_STAND) return;
    z.modState[NEEDLE] = ST_RIGID;
    z.killHandle(NEEDLE);
    const f = this.makeFree(NEEDLE);
    f.vel.set(Math.cos(dir) * 8, 2, Math.sin(dir) * 8);
    _ax.set(Math.sin(dir), 0, -Math.cos(dir));
    f.w.copy(_ax).multiplyScalar(0.5);
    if (!this.active) {
      this.active = true;
      this.kind = 'needle';
    }
    z.ctx.events.emit('toast', { text: '📡 the needle snaps off the top of Zenith', ms: 2200 });
  }

  private director(): void {
    const z = this.z;
    const d = z.ctx.director;
    if (!d?.follow || z.dist > 5000) return;
    if (!this.cam.parent) z.root.add(this.cam);
    try {
      d.follow({
        subject: this.cam,
        size: 120,
        kind: 'zenith falls',
        maxSeconds: 22,
        predict: (out) => {
          const L = H_TOTAL - modY0(this.hinge);
          z.localOf(Math.cos(this.dir) * L * 0.9, 0, Math.sin(this.dir) * L * 0.9, out);
          return this.landed > 0 ? -1 : Math.max(0.5, 10 - this.t);
        },
        alive: () => this.active && this.landed < 3,
      });
    } catch (err) {
      reportError('[zenith] director follow failed', err);
    }
  }

  // ─────────────────────────────── simulation ───────────────────────────────
  fixedUpdate(dt: number): void {
    if (!this.active) return;
    this.t += dt;
    if (this.kind === 'implode') {
      this.implodeStep(dt);
      return;
    }
    // hinged segments
    for (let i = 0; i < this.segs.length; i++) {
      const s = this.segs[i];
      if (s.free) continue;
      const base = s.parent ? s.parent.theta : 0;
      let num = 0, den = 0;
      for (let k = s.k0; k <= s.k1; k++) {
        const m = moduleMassT(k);
        const h = modY0(k) + modH(k) / 2 - s.py;
        num += m * h * Math.sin(s.theta);
        den += m * (h * h + modR(k) * modR(k) * 0.5);
      }
      const acc = (GRAV * num) / Math.max(1, den);
      s.omega += acc * dt;
      // a child never folds back past its parent, nor more than 1.1 rad ahead
      s.theta += s.omega * dt;
      if (s.parent) {
        if (s.theta < base) {
          s.theta = base;
          s.omega = Math.max(s.omega, s.parent.omega);
        } else if (s.theta > base + 1.1) {
          s.theta = base + 1.1;
          s.omega = s.parent.omega;
        }
      }
      // sag into the crushed hinge
      if (!s.parent && s.wy > s.py - MOD_H) s.wy = Math.max(s.py - MOD_H, s.wy - 25 * dt);
    }
    // joints break as it bends
    const root = this.segs[0];
    if (this.breaks.length && root && !root.free) {
      const th = [0.16, 0.34, 0.55][3 - this.breaks.length] ?? 0.55;
      if (root.theta > th) this.split(this.breaks.shift()!);
    }
    this.poseSegments(dt);
    // release: past releaseDeg, or a module end at the ground
    const rel = (ZEN.fall.releaseDeg * Math.PI) / 180;
    for (const s of this.segs) {
      if (s.free) continue;
      let low = false;
      for (let k = s.k0; k <= s.k1 && !low; k++) {
        this.endLow(k, _p);
        if (_p.y < this.groundY(_p.x, _p.z) + 4) low = true;
      }
      if (s.theta > rel || low) this.release(s);
    }
    // free modules
    for (let k = 0; k < N_MOD; k++) {
      const f = this.frees[k];
      if (f) this.stepFree(f, dt);
    }
    this.sweep(dt);
    // done: everything landed
    let moving = false;
    for (const s of this.segs) if (!s.free) moving = true;
    for (const f of this.frees) if (f && !f.landed) moving = true;
    if (!moving && this.t > 3) {
      this.active = false;
      this.z.ctx.events.emit('zenith.fall', { kind: 'done', module: this.hinge, why: 'landed' });
    }
  }

  /** Split the segment holding module j: j and above become a child segment pivoting on j's base edge. */
  private split(j: number): void {
    const s = this.segs.find((x) => !x.free && j > x.k0 && j <= x.k1);
    if (!s) return;
    const y = modY0(j);
    const r = modR(j);
    const c: Segment = { k0: j, k1: s.k1, px: Math.cos(this.dir) * r * 0.6, py: y, pz: Math.sin(this.dir) * r * 0.6, wx: 0, wy: 0, wz: 0, theta: s.theta, omega: s.omega * 1.05, parent: s, free: false };
    s.k1 = j - 1;
    this.segs.push(c);
    // the joint cracks open: glass and concrete spray out
    const z = this.z;
    for (let i = 0; i < 6; i++) z.breakAt(this.dir + Math.PI + (i - 2.5) * 0.4, y + (Math.random() - 0.5) * 10, 2, false);
    this.poseSegments(0);
    z.modLocal(j, 0, y, 0, _p);
    try {
      z.ctx.damage?.debris.burst(_p, { count: 20, size: 2, look: 'concrete', speed: 16 });
      z.ctx.fx.dust(_p, 3);
    } catch {
      /* fx gone */
    }
    z.sound.crunch(_p, 0.9);
    z.sound.groan(_p, 4, 1.2);
    z.ctx.events.emit('zenith.fall', { kind: 'joint', module: j, why: 'bend' });
  }

  /** Module poses from the hinged segments (parent first). */
  private poseSegments(_dt: number): void {
    const z = this.z;
    for (const s of this.segs) {
      if (s.free) continue;
      if (s.parent) {
        // the pivot rides the parent
        _p.set(s.px, s.py, s.pz);
        this.applySeg(s.parent, _p);
        s.wx = _p.x;
        s.wy = _p.y;
        s.wz = _p.z;
      }
      _q.setFromAxisAngle(this.axis, s.theta);
      for (let k = s.k0; k <= s.k1; k++) {
        z.modQ[k].copy(_q);
        z.modPos[k].set(0, modY0(k), 0);
        this.applySeg(s, z.modPos[k]);
      }
    }
    // the camera subject rides the needle tip
    if (z.modState[NEEDLE] !== ST_GONE) {
      const c = this.frees[NEEDLE];
      if (c) this.cam.position.copy(c.cm);
      else {
        this.cam.position.set(0, H_TOTAL - 20, 0);
        this.applyModule(NEEDLE, this.cam.position);
      }
    }
  }

  /** Rest-frame point → now, through a hinged segment. */
  private applySeg(s: Segment, p: THREE.Vector3): void {
    _q2.setFromAxisAngle(this.axis, s.theta);
    p.x -= s.px;
    p.y -= s.py;
    p.z -= s.pz;
    p.applyQuaternion(_q2);
    p.x += s.wx;
    p.y += s.wy;
    p.z += s.wz;
  }

  /** Rest-frame point of module k → now (its rigid pose). */
  private applyModule(k: number, p: THREE.Vector3): void {
    const z = this.z;
    p.y -= modY0(k);
    p.applyQuaternion(z.modQ[k]);
    p.add(z.modPos[k]);
  }

  private centre(k: number, out: THREE.Vector3): THREE.Vector3 {
    out.set(0, modY0(k) + modH(k) / 2, 0);
    this.applyModule(k, out);
    return out;
  }

  /** The lower of a module's two axis ends (minus its radius toward the ground). */
  private endLow(k: number, out: THREE.Vector3): THREE.Vector3 {
    this.centre(k, out);
    _w.set(0, modH(k) / 2, 0).applyQuaternion(this.z.modQ[k]);
    if (_w.y > 0) out.sub(_w);
    else out.add(_w);
    out.y -= modR(k) * Math.min(1, Math.sqrt(_w.x * _w.x + _w.z * _w.z) / (modH(k) / 2));
    return out;
  }

  private groundY(x: number, zz: number): number {
    const r = this.z.root.position;
    let g = 0;
    try {
      g = this.z.ctx.world.groundHeightAt(r.x + x, r.z + zz);
    } catch {
      g = 0;
    }
    return (Number.isFinite(g) ? Math.max(g, -3) : 0) - r.y;
  }

  private release(s: Segment): void {
    if (s.free) return;
    s.free = true;
    // whatever hangs on it goes free too (its pivot would freeze in the air)
    for (const c of this.segs) if (c.parent === s && !c.free) this.release(c);
    for (let k = s.k0; k <= s.k1; k++) {
      const f = this.makeFree(k);
      // velocity from the rigid motion: centre now − before
      f.vel.copy(f.cm).sub(this.prev[k]).multiplyScalar(60);
      if (f.vel.lengthSq() > 200 * 200) f.vel.setLength(200);
      f.w.copy(this.axis).multiplyScalar(s.omega * (0.8 + Math.random() * 0.4));
      f.w.x += (Math.random() - 0.5) * 0.15;
      f.w.z += (Math.random() - 0.5) * 0.15;
    }
  }

  private makeFree(k: number): Free {
    const z = this.z;
    let f = this.frees[k];
    if (!f) {
      f = { k, cm: new THREE.Vector3(), vel: new THREE.Vector3(), w: new THREE.Vector3(), q: new THREE.Quaternion(), landed: false, settleT: 0, hitT: 0, qFlat: new THREE.Quaternion(), speared: false };
      this.frees[k] = f;
    }
    this.centre(k, f.cm);
    f.q.copy(z.modQ[k]);
    f.vel.set(0, 0, 0);
    f.w.set(0, 0, 0);
    f.landed = false;
    f.speared = false;
    f.settleT = 0;
    f.hitT = 0;
    return f;
  }

  private stepFree(f: Free, dt: number): void {
    const z = this.z;
    const k = f.k;
    const h2 = modH(k) / 2;
    if (!f.landed) {
      f.vel.y -= GRAV * dt;
      f.cm.addScaledVector(f.vel, dt);
      const w = f.w.length();
      if (w > 1e-5) {
        _q.setFromAxisAngle(_ax.copy(f.w).divideScalar(w), w * dt);
        f.q.premultiply(_q).normalize();
      }
      if (k === NEEDLE) {
        // a spear: it turns into its velocity
        const sp = f.vel.length();
        if (sp > 5) {
          _v.copy(f.vel).divideScalar(-sp); // tip first = −y of the needle's frame points along the velocity
          _q.setFromUnitVectors(_up, _v.negate());
          f.q.slerp(_q, Math.min(1, dt * 1.5));
        }
      }
      this.poseFree(f);
      this.endLow(k, _p);
      const g = this.groundY(_p.x, _p.z);
      if (_p.y <= g) this.land(f, g);
    } else if (f.settleT < 1) {
      f.settleT = Math.min(1, f.settleT + dt * (f.speared ? 4 : 1.6));
      if (!f.speared) {
        f.q.slerp(f.qFlat, Math.min(1, dt * 3));
        const g = this.groundY(f.cm.x, f.cm.z);
        f.cm.y += (g + modR(k) * 0.55 - f.cm.y) * Math.min(1, dt * 3);
        f.cm.x += f.vel.x * dt * (1 - f.settleT);
        f.cm.z += f.vel.z * dt * (1 - f.settleT);
      }
      this.poseFree(f);
      if (f.settleT >= 1 && !f.speared) this.rubble(f);
    }
    void h2;
  }

  private poseFree(f: Free): void {
    const z = this.z;
    const k = f.k;
    z.modQ[k].copy(f.q);
    _w.set(0, modH(k) / 2, 0).applyQuaternion(f.q);
    z.modPos[k].copy(f.cm).sub(_w);
  }

  private land(f: Free, g: number): void {
    const z = this.z;
    const k = f.k;
    f.landed = true;
    this.landed++;
    const sp = f.vel.length();
    this.endLow(k, _p);
    const r = z.root.position;
    let water = false;
    try {
      water = z.ctx.world.isDeepWater(r.x + _p.x, r.z + _p.z);
    } catch {
      water = false;
    }
    if (k === NEEDLE) {
      f.speared = true;
      // bury the tip 25 m
      _v.copy(f.vel).setLength(25);
      f.cm.add(_v);
      f.vel.set(0, 0, 0);
      this.poseFree(f);
    } else {
      // lie down along the current horizontal axis
      _w.set(0, 1, 0).applyQuaternion(f.q);
      _w.y = 0;
      if (_w.lengthSq() < 1e-4) _w.set(Math.cos(this.dir), 0, Math.sin(this.dir));
      _w.normalize();
      f.qFlat.setFromUnitVectors(_up, _w);
      f.vel.y = 0;
      f.vel.multiplyScalar(0.35);
      f.w.set(0, 0, 0);
    }
    // the impact: along the module
    _w.set(0, modH(k) / 2, 0).applyQuaternion(f.q);
    const dmg = Math.min(60, 10 + (sp * sp) / 120);
    try {
      for (let i = -1; i <= 1; i++) {
        _v.copy(f.cm).addScaledVector(_w, i * 0.8);
        _v.y = g + 3;
        _v.add(r);
        z.ctx.damage?.apply({ position: _v, radius: ZEN.fall.hitR, impulse: dmg, kind: 'crush', source: 'zenith.fall', sourceRef: z, legacyEvent: i === 0 });
        z.ctx.features.traffic?.blast(_v, ZEN.fall.hitR + 10, 2.5);
        if (!water) z.dustRing(_v, ZEN.fall.hitR * 0.7, i === 0 ? 1 : 0.6);
      }
      z.sound.crunch(_v, 1);
      _v.copy(_p).add(r);
      _v.y = g + r.y;
      if (water) {
        _w.set(f.vel.x, -30, f.vel.z);
        z.ctx.fx.splash?.({ position: _v, velocity: _w, size: k === NEEDLE ? 25 : 45 });
        z.ctx.fx.spraySheet?.(_v, _w, 4);
      } else {
        z.ctx.craters?.add({ position: _v, radius: k === NEEDLE ? 10 : Math.min(30, 14 + sp * 0.15), source: 'zenith.fall', fire: Math.random() < 0.3 });
      }
      z.ctx.features.shockwave?.spawn({ position: _v, tier: this.landed === 1 ? 'huge' : 'medium', reach: 320, dv: 14, source: 'zenith.fall', strength: 1 });
      if (this.glassT <= 0) {
        z.ctx.glass?.shatterSphere(_v, 220, { source: 'zenith.fall' });
        this.glassT = 0.3;
      }
      z.ctx.damage?.debris.burst(_v, { count: 26, size: 2.4, look: 'concrete', speed: 20 });
    } catch (err) {
      reportError('[zenith] module landing failed', err);
    }
    const d = _v.distanceTo(z.ctx.engine.camera.position);
    if (d < 3000) z.ctx.cameraRig.shake(Math.min(1, 0.25 + 600 / Math.max(300, d)), 1.2);
    z.ctx.events.emit('zenith.fall', { kind: 'land', module: k, why: water ? 'water' : 'ground' });
  }

  /** Settled: a smoking rubble pile at its foot (the module itself stays lying in the street). */
  private rubble(f: Free): void {
    const z = this.z;
    _v.copy(f.cm).add(z.root.position);
    _v.y = this.groundY(f.cm.x, f.cm.z) + z.root.position.y;
    try {
      _w.set(0, 1, 0).applyQuaternion(f.q);
      z.ctx.damage?.rubble.addPile({ center: _v, halfX: modR(f.k) * 1.1, halfZ: modH(f.k) * 0.55, height: 6, yaw: Math.atan2(_w.x, _w.z), look: 'concrete', smoke: 1 });
    } catch {
      /* rubble gone */
    }
  }

  /** Leading-edge damage while moving low over the city (every 0.15 s per module under 180 m). */
  private sweep(dt: number): void {
    const z = this.z;
    this.glassT -= dt;
    this.dustT -= dt;
    for (let k = 0; k < N_MOD; k++) {
      if (z.modState[k] !== ST_RIGID) continue;
      const f = this.frees[k];
      if (f?.landed) continue;
      this.endLow(k, _p);
      // speed from the last pose
      this.centre(k, _v);
      const sp = _v.distanceTo(this.prev[k]) / Math.max(1e-3, dt);
      this.prev[k].copy(_v);
      if (_p.y > 180 || sp < 3) continue;
      if (f) {
        f.hitT -= dt;
        if (f.hitT > 0) continue;
        f.hitT = 0.15;
      } else if ((this.t * 7 + k) % 1 > 0.15) continue;
      _p.add(z.root.position);
      try {
        z.ctx.damage?.apply({ position: _p, radius: ZEN.fall.hitR, impulse: Math.min(50, (sp * sp) / 60), kind: 'crush', source: 'zenith.fall', sourceRef: z });
        z.ctx.features.traffic?.panic(_p, 200);
        if (this.glassT <= 0) {
          z.ctx.glass?.shatterSphere(_p, 120, { source: 'zenith.fall' });
          this.glassT = 0.3;
        }
      } catch {
        /* fx gone */
      }
    }
  }

  private implodeStep(dt: number): void {
    const z = this.z;
    const step = Math.max(0.05, ZEN.fall.implodeStep);
    this.dropV = Math.min(this.dropV + GRAV * dt * 1.5, MOD_H / step);
    this.drop += this.dropV * dt;
    // crush every module whose base reached the ground
    while (this.nextK < N_MOD && modY0(this.nextK) - this.drop <= 0) {
      const k = this.nextK++;
      z.modState[k] = ST_GONE;
      z.setBodyOn(k, false);
      const y = 4;
      z.localOf(0, y, 0, _p);
      try {
        for (let i = 0; i < 3; i++) {
          const a = Math.random() * Math.PI * 2;
          _v.set(_p.x + Math.cos(a) * 35, _p.y, _p.z + Math.sin(a) * 35);
          z.ctx.damage?.debris.burst(_v, { count: 10, size: 2, look: 'concrete', speed: 14 });
          z.ctx.fx.dust(_v, 5);
        }
      } catch {
        /* fx gone */
      }
      z.sound.crunch(_p, 0.8);
      if (k % 3 === 0) z.dustRing(_p, 45, 0.8);
      // windows pop in rings above the crush line
      for (let r = 1; r <= 3; r++) breakRing(z.U, modY0(k) + MOD_H * (0.5 + r * 0.7), 2);
      z.markMask();
      if (k % 4 === 0 && z.dist < 4000) z.ctx.cameraRig.shake(0.35, 0.6);
    }
    for (let k = this.nextK; k < N_MOD; k++) {
      z.modPos[k].set(0, modY0(k) - this.drop, 0);
      z.modQ[k].identity();
    }
    this.cam.position.set(0, Math.max(0, H_TOTAL - this.drop), 0);
    // the dust column climbs
    this.dustT -= dt;
    if (this.dustT <= 0) {
      this.dustT = 0.18;
      const hcol = Math.min(400, this.t * 45);
      z.localOf((Math.random() - 0.5) * 60, Math.random() * hcol, (Math.random() - 0.5) * 60, _p);
      try {
        z.ctx.fx.dust(_p, 6);
      } catch {
        /* fx gone */
      }
    }
    if (this.nextK >= N_MOD) {
      this.active = false;
      z.localOf(0, 0, 0, _p);
      try {
        z.ctx.features.shockwave?.spawn({ position: _p, tier: 'huge', reach: 600, dv: 14, source: 'zenith.implode', strength: 1.2 });
        z.ctx.damage?.rubble.addPile({ center: _p, halfX: 55, halfZ: 55, height: 34, look: 'concrete', smoke: 1 });
        z.dustRing(_p, 70, 1.4);
        z.sound.crunch(_p, 1);
        z.ctx.damage?.apply({ position: _p, radius: 90, impulse: 30, kind: 'crush', source: 'zenith.implode', sourceRef: z, legacyEvent: true });
        z.ctx.glass?.shatterSphere(_p, 500, { source: 'zenith.implode' });
      } catch (err) {
        reportError('[zenith] implosion end failed', err);
      }
      if (z.dist < 5000) z.ctx.cameraRig.shake(0.8, 2);
      z.ctx.events.emit('zenith.fall', { kind: 'done', module: 0, why: 'implode' });
    }
  }

  update(_dt: number): void {
    /* poses are written in fixedUpdate; Zenith.writeMatrices turns them into uMod */
  }

  reset(): void {
    this.active = false;
    this.kind = null;
    this.hinge = -1;
    this.segs = [];
    this.breaks = [];
    for (let i = 0; i < N_MOD; i++) this.frees[i] = null;
    this.landed = 0;
    this.drop = 0;
    this.dropV = 0;
    this.nextK = 0;
    this.cam.removeFromParent();
    void ST_STAND;
  }

  dispose(): void {
    this.cam.removeFromParent();
  }
}
