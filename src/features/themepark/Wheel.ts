import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import type { StructureHandle } from '../collapse/types';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { PARK } from './config';
import { Geo, PAL } from './geo';
import { LAYOUT } from './gen';
import type { Park } from './Park';
import type { Ride } from './types';

const W = LAYOUT.wheel;
const HALF_T = 2.6;
const LEG_X = 4.6;
const LEG_FOOT = 19;
const GONDOLA_COLORS = [PAL.coral, PAL.aqua, PAL.butter, PAL.lilac];
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _a = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YZX');
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _one = new THREE.Vector3(1, 1, 1);
const _tr = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _lv = { x: 0, y: 0, z: 0 };

type WheelState = 'attached' | 'rolling' | 'toppling' | 'fallen';

interface Gondola {
  id: number;
  /** 0 on the wheel, 1 flying (body), 2 gone. */
  mode: number;
  body: RAPIER_T.RigidBody | null;
  swing: number;
  lastV: number;
}

/**
 * S10 · The 70 m ferris wheel: the wheel (rims, spokes, bulbs, hub) + 24 gondolas + two A-frame legs (a D03 structure)
 * in the parts batch, a kinematic Rapier body (hub + 16 rim blocks) that turns at 0.05 rad/s and shoves what touches it.
 * D01: the hub (hp 1500: a jet clipping it breaks the wheel free), the rim (any big hit pops the nearest gondola off).
 * Free: my own rolling-disc model (works anywhere: the terrain height query, no ground colliders needed) drops it off
 * its axle, rolls it along the hit direction / downhill with slope, drag, a wobble that grows as it slows and curves
 * its path, crushing (D01 'crush' at the contact, 'impact' ahead) everything it rolls over, gondolas flying off on hard
 * bumps; after ≤ 60 s (or when it slows down) it leans over and slams flat.
 */
export class Wheel implements Ride {
  private wheelGeo = -1;
  private gondGeo: number[] = [];
  private legGeo = -1;
  private wheelId = -1;
  private legId: number[] = [];
  private gondolas: Gondola[] = [];
  private nG = 24;
  /** Spin angle (rad), the rolling model (site frame). */
  theta = 0;
  phase: WheelState = 'attached';
  private cx: number = W.x;
  private cz: number = W.z;
  private hubY: number = W.hubY;
  private vy = 0;
  private heading = 0;
  speed = 0;
  private lean = 0;
  private leanV = 0;
  private t = 0;
  private crushT = 0;
  private hubH: DestructibleHandle | null = null;
  private rimH: DestructibleHandle | null = null;
  private legs: StructureHandle | null = null;
  private body: RAPIER_T.RigidBody | null = null;
  private restoring = false;
  watched = false;
  private readonly wm = new THREE.Matrix4();
  private sag = 0;

  constructor(readonly park: Park) {}

  prepare(): void {
    const parts = this.park.parts;
    this.nG = this.park.host.ctx.quality.level === 'low' ? 12 : W.gondolas;
    const R = W.R;
    // the wheel (wheel frame: axle X, hub at the origin)
    const g = new Geo();
    const N = 48;
    for (const x of [-HALF_T, HALF_T]) {
      g.color(PAL.white);
      for (let k = 0; k < N; k++) {
        const a0 = (k / N) * Math.PI * 2, a1 = ((k + 1) / N) * Math.PI * 2;
        g.tube(x, R * Math.cos(a0), R * Math.sin(a0), x, R * Math.cos(a1), R * Math.sin(a1), 0.38, 6);
        g.tube(x, 22 * Math.cos(a0), 22 * Math.sin(a0), x, 22 * Math.cos(a1), 22 * Math.sin(a1), 0.22, 4);
      }
      g.color(PAL.lilac);
      for (let k = 0; k < 24; k++) {
        const a = (k / 24) * Math.PI * 2;
        g.beam(x * 0.6, 1.6 * Math.cos(a), 1.6 * Math.sin(a), x, R * Math.cos(a), R * Math.sin(a), 0.28, 0.28, 1, 0, 0);
      }
      g.color(PAL.bulb, 2);
      for (let k = 0; k < 72; k++) {
        const a = (k / 72) * Math.PI * 2;
        g.box(x + Math.sign(x) * 0.4, (R + 0.1) * Math.cos(a), (R + 0.1) * Math.sin(a), 0.12, 0.16, 0.16);
      }
      for (let k = 0; k < 24; k += 3) {
        const a = (k / 24) * Math.PI * 2;
        for (let r = 5; r < R; r += 3.4) g.box(x + Math.sign(x) * 0.3, r * Math.cos(a), r * Math.sin(a), 0.1, 0.13, 0.13);
      }
    }
    g.color(PAL.steel);
    for (let k = 0; k < 24; k++) {
      const a = (k / 24) * Math.PI * 2;
      g.beam(-HALF_T, R * Math.cos(a), R * Math.sin(a), HALF_T, R * Math.cos(a), R * Math.sin(a), 0.22, 0.22);
    }
    // hub (a fat drum along X) + a star cap with a glowing ring
    g.setMatrix(new THREE.Matrix4().makeRotationZ(Math.PI / 2));
    g.color(PAL.coral).cyl(0, -3.4, 0, 2.2, 2.2, 6.8, 12, true, true);
    g.color(PAL.bulb, 1).cyl(0, -3.6, 0, 1.2, 1.2, 0.2, 12, true, true);
    g.setMatrix(null);
    this.wheelGeo = parts.geo(g.toGeometry());
    // gondolas (pivot at the origin, hanging down −Y)
    for (const c of GONDOLA_COLORS) {
      const q = new Geo();
      q.color(PAL.steel).beam(0, 0, 0, 0, -1.5, 0, 0.12, 0.12, 0, 0, 1);
      q.beam(-0.9, -1.5, 0, 0.9, -1.5, 0, 0.12, 0.12);
      q.color(c).box(0, -2.9, 0, 1.0, 1.1, 1.25, 0, true);
      q.color(PAL.dark).box(0, -2.6, 0, 1.02, 0.42, 1.27);
      q.color(PAL.white).ellipsoid(0, -1.75, 0, 1.15, 0.45, 1.4, 8, 4);
      q.color(PAL.bulb, 1).box(0, -4.05, 0, 0.6, 0.05, 0.8);
      this.gondGeo.push(parts.geo(q.toGeometry()));
    }
    // A-frame leg (segment frame: centre of the frame box)
    const l = new Geo();
    const h2 = W.hubY / 2;
    l.color(PAL.white);
    l.beam(0, -h2, -LEG_FOOT, 0, h2, 0, 1.2, 1.2, 1, 0, 0);
    l.beam(0, -h2, LEG_FOOT, 0, h2, 0, 1.2, 1.2, 1, 0, 0);
    l.color(PAL.steel);
    for (const f of [0.3, 0.62]) {
      const y = -h2 + W.hubY * f, z = LEG_FOOT * (1 - f);
      l.beam(0, y, -z, 0, y, z, 0.6, 0.6);
    }
    l.color(PAL.coral).box(0, h2 - 0.3, 0, 1.0, 1.2, 1.2);
    l.color(PAL.bulb, 2);
    for (let k = 1; k < 12; k++) {
      const f = k / 12;
      l.box(0.65, -h2 + W.hubY * f, -LEG_FOOT * (1 - f), 0.08, 0.12, 0.12);
      l.box(0.65, -h2 + W.hubY * f, LEG_FOOT * (1 - f), 0.08, 0.12, 0.12);
    }
    this.legGeo = parts.geo(l.toGeometry());
    parts.reserve(1 + this.nG + 2);
  }

  place(): void {
    const park = this.park;
    const parts = park.parts;
    this.theta = (park.site.seed % 628) / 100;
    this.wheelId = parts.add(this.wheelGeo, this.wheelMatrix(_m));
    for (let i = 0; i < this.nG; i++) {
      const id = parts.add(this.gondGeo[i % this.gondGeo.length], _m.identity());
      this.gondolas.push({ id, mode: 0, body: null, swing: Math.random() * 6, lastV: 0 });
    }
    for (const sx of [-1, 1]) this.legId.push(parts.add(this.legGeo, _m.makeTranslation(W.x + sx * LEG_X, W.hubY / 2, W.z)));
    this.poseGondolas(0);
    this.register();
  }

  private register(): void {
    const ctx = this.park.host.ctx;
    const park = this.park;
    const D = ctx.damage;
    if (D) {
      try {
        this.hubH = D.register({
          kind: 'structure', material: 'metal', center: park.toLocal(W.x, W.hubY, W.z, new THREE.Vector3()), radius: 5, hp: PARK.hubHp, owner: this,
          onHit: () => {},
          onDestroyed: (_h, hit) => this.free(hit),
          onRestore: () => {},
        });
        this.rimH = D.register({
          kind: 'structure', material: 'metal', center: park.toLocal(W.x, W.hubY, W.z, new THREE.Vector3()), half: new THREE.Vector3(HALF_T + 1.5, W.R + 4, W.R + 2),
          yaw: park.site.yaw, hp: Infinity, owner: this, noTarget: true,
          onHit: (_h, hit) => this.onRimHit(hit),
        });
      } catch (err) {
        reportError('[themepark] wheel register failed', err);
      }
    }
    const C = ctx.collapse;
    if (C) {
      _q.setFromAxisAngle(_a.set(0, 1, 0), park.site.yaw);
      try {
        this.legs = C.register({
          name: `${park.name} ferris wheel`, kind: 'tower', damageKind: 'structure', color: PAL.white,
          segments: [-1, 1].map((sx) => ({
            center: park.toLocal(W.x + sx * LEG_X, W.hubY / 2, W.z, new THREE.Vector3()), half: new THREE.Vector3(0.9, W.hubY / 2, LEG_FOOT),
            quat: _q.clone(), mass: 9e4, hp: PARK.legHp, material: 'metal' as const,
            write: (i: number, m: THREE.Matrix4 | null) => this.writeLeg(i, m),
          })),
          links: [{ a: -1, b: 0, strength: 1 }, { a: -1, b: 1, strength: 1 }],
          onFall: () => this.legDown(),
          onLand: (p) => {
            ctx.fx.dust(p, 2, 0xd9c4a5);
            park.host.sound?.metal(p, 1);
          },
        });
      } catch (err) {
        reportError('[themepark] wheel legs register failed', err);
      }
    }
  }

  private writeLeg(i: number, m: THREE.Matrix4 | null): void {
    const id = this.legId[i];
    if (id === undefined) return;
    if (!m) {
      this.park.parts.visible(id, false);
      return;
    }
    this.park.parts.visible(id, true);
    this.park.parts.set(id, this.park.fromLocal(m, _m));
  }

  private legDown(): void {
    const L = this.legs;
    if (!L) return;
    const a = L.alive(0), b = L.alive(1);
    if (!a && !b) this.free(null);
    else if (!a || !b) this.sag = !a ? -0.06 : 0.06; // the wheel slumps toward the lost leg
  }

  private onRimHit(hit: DamageHit): void {
    if (hit.amount < 120 || this.phase === 'fallen') return;
    // the gondola nearest the hit flies off
    const park = this.park;
    park.toSite(hit.point.x, hit.point.y, hit.point.z, _v2);
    let best = -1, bd = Infinity;
    for (let i = 0; i < this.gondolas.length; i++) {
      const gd = this.gondolas[i];
      if (gd.mode !== 0) continue;
      this.pivot(i, _v);
      const d = _v.distanceToSquared(_v2);
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    if (best >= 0 && bd < 26 * 26) this.fling(best, hit.dir, Math.min(25, hit.amount / 25));
  }

  // ─────────────────────────────── poses ───────────────────────────────
  /** The wheel's SITE matrix: hub position, heading, lean, spin. */
  private wheelMatrix(out: THREE.Matrix4): THREE.Matrix4 {
    _e.set(this.theta, this.heading, this.lean + (this.phase === 'attached' ? this.sag : 0), 'YZX');
    _q.setFromEuler(_e);
    return out.compose(_v.set(this.cx, this.hubY, this.cz), _q, _one);
  }

  /** Gondola i's pivot (SITE) into out. */
  private pivot(i: number, out: THREE.Vector3): THREE.Vector3 {
    const a = (i / this.nG) * Math.PI * 2;
    out.set(0, W.R * Math.cos(a), W.R * Math.sin(a));
    return out.applyMatrix4(this.wm);
  }

  private poseGondolas(dt: number): void {
    const parts = this.park.parts;
    for (let i = 0; i < this.gondolas.length; i++) {
      const gd = this.gondolas[i];
      if (gd.mode !== 0) continue;
      this.pivot(i, _v);
      gd.swing += dt * (this.phase === 'attached' ? 0.9 : 4);
      const amp = this.phase === 'attached' ? 0.03 : 0.35;
      _e.set(Math.sin(gd.swing) * amp, this.heading, Math.cos(gd.swing * 0.7) * amp * 0.5, 'YZX');
      _q.setFromEuler(_e);
      parts.set(gd.id, _m.compose(_v, _q, _one));
    }
  }

  // ─────────────────────────────── free + roll ───────────────────────────────
  /** Break the wheel off its axle and roll it (hit direction, else downhill, else toward the gate). */
  free(hit: DamageHit | null, dirLocal?: THREE.Vector3): boolean {
    if (this.phase !== 'attached' || this.restoring) return false;
    const park = this.park;
    let sign = 0;
    const d = hit?.dir ?? dirLocal ?? null;
    if (d) {
      park.dirToSite(d.x, d.y, d.z, _v);
      if (Math.abs(_v.z) > 0.15) sign = Math.sign(_v.z);
    }
    if (!sign) {
      const hF = park.groundAt(W.x, W.z + 260), hB = park.groundAt(W.x, W.z - 260);
      sign = hB < hF - 3 ? -1 : 1;
    }
    this.phase = 'rolling';
    this.heading = sign > 0 ? 0 : Math.PI;
    this.speed = PARK.rollSpeed * (0.85 + Math.random() * 0.3) + (hit ? Math.min(8, hit.amount / 400) : 0);
    this.lean = (Math.random() - 0.5) * 0.06;
    this.leanV = 0;
    this.vy = 0;
    this.t = 0;
    this.crushT = 0;
    // the wheel's spin direction now follows the roll (theta increases rolling toward +Z of its heading)
    if (this.hubH && !this.hubH.dead) this.hubH.kill(undefined, { silent: true });
    park.toLocal(this.cx, this.hubY, this.cz, _v);
    park.host.sound?.metal(_v, 1.4);
    park.host.moment(`🎡 ${park.name}: the ferris wheel broke loose!`, 0.45, _v);
    park.host.ctx.events.emit('themepark.wheel', { key: park.key, state: 'rolling', position: _v.clone() });
    this.ensureBody();
    return true;
  }

  private roll(dt: number): void {
    const park = this.park;
    const ctx = park.host.ctx;
    const R = W.R;
    this.t += dt;
    const fx = Math.sin(this.heading), fz = Math.cos(this.heading);
    // ground under the contact point + the slope along the heading
    const gy = park.groundAt(this.cx, this.cz);
    const ga = park.groundAt(this.cx + fx * 4, this.cz + fz * 4), gb = park.groundAt(this.cx - fx * 4, this.cz - fz * 4);
    const slope = (ga - gb) / 8;
    if (this.phase === 'rolling') {
      this.speed += (-9.81 * slope * 0.55 - PARK.rollDrag * (1 + this.speed * 0.01)) * dt;
      if (this.t < 18) this.speed = Math.max(this.speed, PARK.rollSpeed * 0.55);
      this.speed = Math.max(0, this.speed);
      // the wobble grows as it slows: lean + precession curve
      const slow = Math.max(0, 7 - this.speed) / 7;
      this.leanV += (Math.sin(this.t * 1.3) * 0.02 + Math.sign(this.lean || 1) * slow * 0.5 * (1 + Math.abs(this.lean) * 3)) * dt;
      this.leanV *= Math.exp(-dt * (0.8 + this.speed * 0.15));
      this.lean += this.leanV * dt;
      if (this.speed > 7) this.lean *= Math.exp(-dt * 0.3);
      this.heading += (Math.tan(Math.max(-1.2, Math.min(1.2, this.lean))) * 9.81 * 0.1) / Math.max(3, this.speed) * dt;
      if (Math.abs(this.lean) > 1.1 || this.t > PARK.rollMax || (this.speed < 0.8 && this.t > 4)) {
        this.phase = 'toppling';
        this.leanV = Math.sign(this.lean || 1) * 0.4;
      }
    } else if (this.phase === 'toppling') {
      this.speed *= Math.exp(-dt * 1.5);
      this.leanV += Math.sign(this.lean || 1) * (9.81 / R) * 2.2 * Math.max(0.2, Math.abs(Math.sin(this.lean))) * dt * 3;
      this.lean += this.leanV * dt;
      if (Math.abs(this.lean) >= Math.PI / 2) {
        this.lean = (Math.sign(this.lean) * Math.PI) / 2;
        this.slam();
      }
    }
    this.cx += fx * this.speed * dt;
    this.cz += fz * this.speed * dt;
    this.theta += (this.speed / R) * dt;
    // hub: contact + R along the leaned up, + the half thickness when it lies over
    const ax = Math.cos(this.heading), az = -Math.sin(this.heading);
    const sl = Math.sin(this.lean), cl = Math.cos(this.lean);
    const targetY = gy + R * cl + Math.abs(sl) * HALF_T + 0.4;
    this.vy -= 9.81 * dt;
    let y = this.hubY + this.vy * dt;
    if (y <= targetY) {
      const impact = -this.vy;
      if (impact > 4) this.bump(impact, gy);
      y = targetY;
      this.vy = Math.max(0, (targetY - this.hubY) / Math.max(dt, 1e-3)) * 0.5;
    }
    this.hubY = y;
    // the hub sits off the contact point when leaning
    const hx = this.cx - sl * R * ax, hz = this.cz - sl * R * az;
    // crush everything under and ahead (D01), knock trees over
    this.crushT -= dt;
    if (this.crushT <= 0 && this.phase !== 'fallen') {
      this.crushT = PARK.crushEvery;
      const D = ctx.damage;
      park.toLocal(this.cx, gy + 1.5, this.cz, _v);
      try {
        D?.apply({ position: _v.clone(), radius: 9, impulse: 2.5e5, kind: 'crush', damage: 650, source: 'themepark.wheel', sourceRef: this });
        park.toLocal(this.cx + fx * 6, gy + 12, this.cz + fz * 6, _v2);
        D?.apply({ position: _v2.clone(), radius: 15, impulse: 3e5, kind: 'impact', damage: 420, source: 'themepark.wheel', sourceRef: this });
      } catch {
        /* D01 off */
      }
      try {
        ctx.terrain?.blastTrees?.(_v, 16);
      } catch {
        /* no terrain */
      }
      if (this.speed > 4 && Math.random() < 0.5) ctx.fx.dust(_v, 0.7, 0xcdb89a);
    }
    // the matrix uses the hub position
    const keepX = this.cx, keepZ = this.cz;
    this.cx = hx;
    this.cz = hz;
    this.wheelMatrix(this.wm);
    this.cx = keepX;
    this.cz = keepZ;
    // gondolas scraping the ground are torn off or crushed
    for (let i = 0; i < this.gondolas.length; i++) {
      const gd = this.gondolas[i];
      if (gd.mode !== 0) continue;
      this.pivot(i, _v);
      if (_v.y - 4.2 < park.groundAt(_v.x, _v.z)) {
        if (Math.random() < PARK.gondolaDrop * 1.6) this.fling(i, null, 6);
        else this.crushGondola(i);
      }
    }
  }

  private bump(impact: number, gy: number): void {
    const park = this.park;
    const ctx = park.host.ctx;
    park.toLocal(this.cx, gy + 0.5, this.cz, _v);
    ctx.fx.dust(_v, Math.min(3, impact / 4), 0xcdb89a);
    park.host.sound?.metal(_v, Math.min(1.2, impact / 10));
    if (ctx.engine.camera.position.distanceTo(_v) < 250) ctx.cameraRig.shake(Math.min(0.8, impact / 18), 0.6);
    try {
      ctx.damage?.apply({ position: _v.clone(), radius: 14, impulse: 2e5 * impact, kind: 'crush', damage: 90 * impact, source: 'themepark.wheel', sourceRef: this });
    } catch {
      /* off */
    }
    for (let i = 0; i < this.gondolas.length; i++) if (this.gondolas[i].mode === 0 && Math.random() < PARK.gondolaDrop) this.fling(i, null, impact * 0.6);
  }

  private slam(): void {
    const park = this.park;
    const ctx = park.host.ctx;
    this.phase = 'fallen';
    this.speed = 0;
    // the disc lands flat: crush the whole footprint, a dust ring, a big shake
    const ax = Math.cos(this.heading), az = -Math.sin(this.heading);
    const sl = Math.sin(this.lean);
    const hx = this.cx - sl * W.R * ax, hz = this.cz - sl * W.R * az;
    const gy = park.groundAt(hx, hz);
    park.toLocal(hx, gy + 2, hz, _v);
    try {
      ctx.damage?.apply({ position: _v.clone(), radius: W.R + 4, impulse: 1.2e6, kind: 'crush', damage: 900, source: 'themepark.wheel', sourceRef: this });
    } catch {
      /* off */
    }
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      park.toLocal(hx + Math.cos(a) * W.R * 0.9, gy + 1, hz + Math.sin(a) * W.R * 0.9, _v2);
      ctx.fx.dust(_v2, 2.2, 0xd9c4a5);
    }
    park.host.sound?.metal(_v, 1.6);
    if (ctx.engine.camera.position.distanceTo(_v) < 400) ctx.cameraRig.shake(0.9, 1.2);
    park.host.moment('🎡 …and down it goes.', 0.5, _v);
    for (let i = 0; i < this.gondolas.length; i++) if (this.gondolas[i].mode === 0) this.crushGondola(i);
    ctx.events.emit('themepark.wheel', { key: park.key, state: 'fallen', position: _v.clone() });
  }

  // ─────────────────────────────── gondolas ───────────────────────────────
  private fling(i: number, dir: THREE.Vector3 | null, kick: number): void {
    const gd = this.gondolas[i];
    const park = this.park;
    const ctx = park.host.ctx;
    const w = ctx.physics?.world;
    if (gd.mode !== 0) return;
    this.pivot(i, _v);
    park.toLocal(_v.x, _v.y - 2.9, _v.z, _v2);
    // tangential speed of the rim + the roll + the kick
    const a = (i / this.nG) * Math.PI * 2 + this.theta;
    const tang = (this.phase === 'attached' ? PARK.wheelSpin : this.speed / W.R) * W.R;
    park.dirToLocal(Math.sin(this.heading) * (this.speed - Math.sin(a) * tang), -Math.cos(a) * tang * 0, Math.cos(this.heading) * (this.speed - Math.sin(a) * tang), _a);
    if (dir) _a.addScaledVector(dir, kick);
    else _a.y += kick;
    _a.x += (Math.random() - 0.5) * 4;
    _a.z += (Math.random() - 0.5) * 4;
    _a.y += 2 + Math.random() * 3;
    if (!w || !park.physOn) {
      this.crushGondola(i);
      return;
    }
    try {
      const b = w.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(_v2.x, _v2.y, _v2.z).setLinvel(_a.x, _a.y, _a.z)
          .setAngvel({ x: (Math.random() - 0.5) * 5, y: (Math.random() - 0.5) * 3, z: (Math.random() - 0.5) * 5 }).setCcdEnabled(true),
      );
      const c = w.createCollider(RAPIER.ColliderDesc.cuboid(1.0, 1.2, 1.25).setMass(700).setFriction(0.6).setRestitution(0.2).setCollisionGroups(groups(G.DEBRIS, G.ALL)), b);
      ctx.physics.tag(c, { kind: 'debris', material: 'metal' });
      gd.body = b;
      gd.mode = 1;
      gd.lastV = _a.length();
      try {
        ctx.physicsBudget?.track(b, {
          owner: 'themepark', priority: 3,
          onRemove: () => {
            gd.body = null;
            gd.mode = 2;
            park.parts.visible(gd.id, false);
          },
        });
      } catch {
        /* off */
      }
      park.host.sound?.metal(_v2, 0.5);
    } catch (err) {
      reportError('[themepark] gondola body failed', err);
      this.crushGondola(i);
    }
  }

  private crushGondola(i: number): void {
    const gd = this.gondolas[i];
    if (gd.mode === 2) return;
    const park = this.park;
    const ctx = park.host.ctx;
    this.pivot(i, _v);
    park.toLocal(_v.x, Math.max(_v.y - 3, park.groundAt(_v.x, _v.z) + 1), _v.z, _v2);
    try {
      ctx.damage?.debris.burst(_v2, { count: 6, size: 0.7, look: 'metal', color: GONDOLA_COLORS[i % GONDOLA_COLORS.length], speed: 8 });
    } catch {
      /* off */
    }
    gd.mode = 2;
    park.parts.visible(gd.id, false);
  }

  private updateFlying(dt: number): void {
    const park = this.park;
    const ctx = park.host.ctx;
    for (const gd of this.gondolas) {
      if (gd.mode !== 1 || !gd.body) continue;
      let t, r, lv;
      try {
        t = gd.body.translation(_tr);
        r = gd.body.rotation(_rot);
        lv = gd.body.linvel(_lv);
      } catch {
        gd.body = null;
        gd.mode = 2;
        park.parts.visible(gd.id, false);
        continue;
      }
      _v.set(t.x, t.y, t.z);
      _q2.set(r.x, r.y, r.z, r.w);
      // the gondola geometry hangs 2.9 m under its pivot: shift the body centre back up
      _m.compose(_v, _q2, _one).multiply(_m2.makeTranslation(0, 2.9, 0));
      park.parts.set(gd.id, park.fromLocal(_m, _m2));
      const sp = Math.sqrt(lv.x * lv.x + lv.y * lv.y + lv.z * lv.z);
      if (gd.lastV - sp > 9) {
        ctx.fx.sparks(_v, _a.set(0, 1, 0), 0.6);
        park.host.sound?.metal(_v, 0.5);
        try {
          ctx.damage?.apply({ position: _v.clone(), radius: 3.5, impulse: 2e4 * (gd.lastV - sp), kind: 'impact', source: 'themepark.gondola', sourceRef: this, damage: 30 * (gd.lastV - sp) });
        } catch {
          /* off */
        }
      }
      gd.lastV = sp;
      void dt;
    }
  }

  // ─────────────────────────────── kinematic body ───────────────────────────────
  private ensureBody(): void {
    const park = this.park;
    const ctx = park.host.ctx;
    const w = ctx.physics?.world;
    if (this.body || !w) return;
    try {
      park.toLocal(W.x, W.hubY, W.z, _v);
      const b = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(_v.x, _v.y, _v.z));
      const hub = w.createCollider(RAPIER.ColliderDesc.ball(2.6).setCollisionGroups(groups(G.WORLD, G.ALL)), b);
      ctx.physics.tag(hub, { kind: 'staticProp', material: 'metal' });
      const n = 16;
      for (let k = 0; k < n; k++) {
        const a = (k / n) * Math.PI * 2;
        _q.setFromAxisAngle(_a.set(1, 0, 0), a);
        const c = w.createCollider(
          RAPIER.ColliderDesc.cuboid(HALF_T + 0.4, 0.5, (W.R * Math.PI) / n).setTranslation(0, W.R * Math.cos(a), W.R * Math.sin(a)).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(groups(G.WORLD, G.ALL)),
          b,
        );
        ctx.physics.tag(c, { kind: 'staticProp', material: 'metal' });
      }
      this.body = b;
      this.hubH?.bindCollider(hub.handle);
    } catch (err) {
      reportError('[themepark] wheel body failed', err);
    }
  }

  private dropBody(): void {
    if (!this.body) return;
    try {
      this.park.host.ctx.physics.removeBody(this.body);
    } catch {
      /* gone */
    }
    this.body = null;
  }

  physics(on: boolean): void {
    if (on) this.ensureBody();
    else if (this.phase === 'attached') this.dropBody();
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const park = this.park;
    if (this.phase === 'attached') {
      this.theta += PARK.wheelSpin * dt;
      this.wheelMatrix(this.wm);
    } else if (this.phase !== 'fallen') {
      // frozen far away unless someone watches it
      const f = park.host.focus;
      park.toLocal(this.cx, this.hubY, this.cz, _v);
      const far = _v.distanceTo(f) > PARK.rollFreeze && !this.watched;
      if (!far) this.roll(Math.min(dt, 0.05));
    }
    park.parts.set(this.wheelId, this.wm);
    this.poseGondolas(dt);
    this.updateFlying(dt);
    if (this.body) {
      park.siteToLocal(this.wm, _m);
      _m.decompose(_v, _q, _v2);
      try {
        this.body.setNextKinematicTranslation({ x: _v.x, y: _v.y, z: _v.z });
        this.body.setNextKinematicRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w });
      } catch {
        this.body = null;
      }
    }
    if (this.hubH && !this.hubH.dead && this.phase === 'attached') {
      park.toLocal(W.x, W.hubY, W.z, _v);
      this.hubH.setPose(_v);
    } else if (this.rimH && this.phase !== 'attached') {
      this.hubPos(_v);
      this.rimH.setPose(_v, park.site.yaw + this.heading);
    }
  }

  /** The hub (LOCAL) — the watch camera's subject, aim point. */
  hubPos(out: THREE.Vector3): THREE.Vector3 {
    return out.setFromMatrixPosition(this.park.siteToLocal(this.wm, _m));
  }

  /** Heading of the roll as a LOCAL direction. */
  rollDir(out: THREE.Vector3): THREE.Vector3 {
    return this.park.dirToLocal(Math.sin(this.heading), 0, Math.cos(this.heading), out);
  }

  /** Distance (m) of the wheel from its stand. */
  travelled(): number {
    _v.setFromMatrixPosition(this.wm);
    return Math.sqrt((_v.x - W.x) ** 2 + (_v.z - W.z) ** 2);
  }

  /** Gondola seat pose for the ride cam (LOCAL), gondola 0 (or the first still on). */
  seatPose(pos: THREE.Vector3, quat: THREE.Quaternion): boolean {
    const i = this.gondolas.findIndex((g) => g.mode === 0);
    if (i < 0 || this.phase === 'fallen') return false;
    this.pivot(i, _v);
    this.park.toLocal(_v.x, _v.y - 2.3, _v.z, pos);
    // look out over the park, toward the gate side
    _q.setFromAxisAngle(_a.set(0, 1, 0), this.park.site.yaw + Math.PI / 2 + this.heading);
    quat.copy(_q);
    return true;
  }

  state(): string {
    if (this.phase === 'attached') return `turning (${this.gondolas.filter((g) => g.mode === 0).length} gondolas)`;
    return `${this.phase === 'rolling' ? 'ROLLING' : this.phase === 'toppling' ? 'toppling over' : 'down'} · ${Math.round(this.travelled())} m from its stand${this.phase === 'rolling' ? ` at ${Math.round(this.speed * 3.6)} km/h` : ''}`;
  }

  info(): Record<string, unknown> {
    return {
      state: this.phase === 'attached' ? 'attached' : this.phase,
      travelled: Math.round(this.travelled()),
      kmh: Math.round(this.speed * 3.6),
      gondolas: this.gondolas.filter((g) => g.mode === 0).length,
      flying: this.gondolas.filter((g) => g.mode === 1).length,
      legs: this.legs ? (this.legs.alive(0) ? 1 : 0) + (this.legs.alive(1) ? 1 : 0) : 2,
    };
  }

  restore(): void {
    this.restoring = true;
    try {
      this.phase = 'attached';
      this.cx = W.x;
      this.cz = W.z;
      this.hubY = W.hubY;
      this.heading = 0;
      this.lean = 0;
      this.leanV = 0;
      this.speed = 0;
      this.sag = 0;
      for (const gd of this.gondolas) {
        if (gd.body) {
          try {
            this.park.host.ctx.physicsBudget?.untrack(gd.body);
            this.park.host.ctx.physics.removeBody(gd.body);
          } catch {
            /* gone */
          }
        }
        gd.body = null;
        gd.mode = 0;
        this.park.parts.visible(gd.id, true);
      }
      if (this.hubH?.dead) this.hubH.restore();
      if (this.legs?.broken) this.legs.restore();
      this.wheelMatrix(this.wm);
      this.poseGondolas(0);
    } finally {
      this.restoring = false;
    }
  }

  dispose(): void {
    for (const gd of this.gondolas) {
      if (gd.body) {
        try {
          this.park.host.ctx.physicsBudget?.untrack(gd.body);
          this.park.host.ctx.physics.removeBody(gd.body);
        } catch {
          /* gone */
        }
      }
      gd.body = null;
    }
    this.dropBody();
    this.hubH?.unregister();
    this.rimH?.unregister();
    this.hubH = this.rimH = null;
    try {
      this.legs?.unregister();
    } catch {
      /* gone */
    }
    this.legs = null;
  }
}
