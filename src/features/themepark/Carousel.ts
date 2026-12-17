import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import type { DestructibleHandle } from '../damage/types';
import { PARK } from './config';
import { Geo, PAL } from './geo';
import { LAYOUT } from './gen';
import type { Park } from './Park';
import type { Ride } from './types';

const C = LAYOUT.carousel;
const HORSES = 16;
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _one = new THREE.Vector3(1, 1, 1);
const _up = new THREE.Vector3(0, 1, 0);
const _tr = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };

interface Horse {
  id: number;
  r: number;
  a: number;
  phase: number;
  /** 0 riding, 1 flying (body), 2 gone. */
  mode: number;
  body: RAPIER_T.RigidBody | null;
}

/**
 * S10 · The carousel: a striped canopy rotor + 16 horses on poles bobbing in two rings. Normal spin 0.45 rad/s; when
 * the deflating mascot flops onto it (or a big blast hits it) it spins up to 4.2 rad/s, creaking, and above
 * `flingSpin` the horses tear off their poles one by one, flung outward as dynamic bodies.
 * The rotor turns about +Y: a point (r, 0, 0) goes to (r cos a, 0, -r sin a); travel direction (-sin a, -cos a).
 */
export class Carousel implements Ride {
  private rotorGeo = -1;
  private horseGeo: number[] = [];
  private rotorId = -1;
  private horses: Horse[] = [];
  private angle = 0;
  omega = PARK.carouselSpin;
  private target = PARK.carouselSpin;
  private madT = 0;
  private flingT = 0;
  private h: DestructibleHandle | null = null;
  /** The rotor's SITE matrix (a flopped mascot rides the roof with it). */
  readonly rotor = new THREE.Matrix4();

  constructor(readonly park: Park) {}

  prepare(): void {
    const parts = this.park.parts;
    const g = new Geo();
    const r = C.r;
    // platform, centre column with mirrors, striped canopy, crown, bulbs
    g.color(PAL.cream).cyl(0, 0.5, 0, r, r, 0.35, 32, true);
    g.color(PAL.gold).cyl(0, 0.5, 0, 1.4, 1.4, C.h - 0.5, 12, false);
    g.color(PAL.sky, 1).cyl(0, 2.2, 0, 1.45, 1.45, 2.4, 12, false);
    const N = 16;
    for (let k = 0; k < N; k++) {
      const a0 = (k / N) * Math.PI * 2, a1 = ((k + 1) / N) * Math.PI * 2;
      g.color(k % 2 ? PAL.white : PAL.coral);
      g.tri(0, C.h + 3, 0, Math.cos(a1) * (r + 0.6), C.h, Math.sin(a1) * (r + 0.6), Math.cos(a0) * (r + 0.6), C.h, Math.sin(a0) * (r + 0.6));
      g.color(k % 2 ? PAL.coral : PAL.butter);
      g.quad(Math.cos(a0) * (r + 0.6), C.h, Math.sin(a0) * (r + 0.6), Math.cos(a1) * (r + 0.6), C.h, Math.sin(a1) * (r + 0.6), Math.cos(a1) * (r + 0.6), C.h - 1, Math.sin(a1) * (r + 0.6), Math.cos(a0) * (r + 0.6), C.h - 1, Math.sin(a0) * (r + 0.6));
    }
    g.color(PAL.gold).cyl(0, C.h + 2.9, 0, 0.3, 0.05, 1.4, 6);
    g.color(PAL.bulb, 2);
    for (let k = 0; k < 48; k++) {
      const a = (k / 48) * Math.PI * 2;
      g.box(Math.cos(a) * (r + 0.66), C.h - 0.5, Math.sin(a) * (r + 0.66), 0.1, 0.1, 0.1);
    }
    for (let k = 0; k < 16; k++) {
      const a = (k / 16) * Math.PI * 2;
      for (let q = 1; q < 6; q++) {
        const f = q / 6;
        g.box(Math.cos(a) * (r + 0.6) * f, C.h + 3 - 3 * f, Math.sin(a) * (r + 0.6) * f, 0.1, 0.1, 0.1);
      }
    }
    this.rotorGeo = parts.geo(g.toGeometry());
    // horses (horse frame: on its pole, facing +Z = the direction of travel)
    for (const hex of [PAL.white, PAL.pink, PAL.sky, PAL.butter]) {
      const h = new Geo();
      h.color(PAL.gold).cyl(0, -1.3, 0, 0.06, 0.06, 4.2, 6, false);
      h.color(hex).ellipsoid(0, 0.2, 0, 0.32, 0.38, 0.85, 8, 5);
      h.beam(0, 0.35, 0.6, 0, 0.95, 1.0, 0.26, 0.3);
      h.ellipsoid(0, 1.0, 1.15, 0.2, 0.22, 0.38, 7, 4);
      for (const [x, z] of [[0.18, 0.5], [-0.18, 0.5], [0.18, -0.5], [-0.18, -0.5]]) h.beam(x, -0.05, z, x, -0.8, z + (z > 0 ? 0.25 : -0.15), 0.1, 0.1);
      h.color(PAL.coral).box(0, 0.6, -0.05, 0.36, 0.06, 0.32);
      h.color(PAL.lilac).beam(0, 1.15, 0.9, 0, 0.55, 0.45, 0.06, 0.3);
      h.color(PAL.dark).ellipsoid(0.12, 1.1, 1.32, 0.04, 0.04, 0.04, 4, 3);
      h.ellipsoid(-0.12, 1.1, 1.32, 0.04, 0.04, 0.04, 4, 3);
      this.horseGeo.push(parts.geo(h.toGeometry()));
    }
    parts.reserve(1 + HORSES);
  }

  place(): void {
    const parts = this.park.parts;
    this.rotorId = parts.add(this.rotorGeo, _m.makeTranslation(C.x, 0, C.z));
    for (let i = 0; i < HORSES; i++) {
      const outer = i % 2 === 0;
      const id = parts.add(this.horseGeo[i % this.horseGeo.length], _m.identity());
      this.horses.push({ id, r: outer ? C.r - 1.4 : C.r - 4, a: (i / HORSES) * Math.PI * 2, phase: i * 0.9, mode: 0, body: null });
    }
    const D = this.park.host.ctx.damage;
    if (!D) return;
    try {
      this.h = D.register({
        kind: 'structure', material: 'wood', center: this.park.toLocal(C.x, 4, C.z, new THREE.Vector3()), radius: C.r + 1, hp: Infinity, owner: this,
        onHit: (_h, hit) => {
          if (hit.amount > 160) this.goMad(Math.min(1, hit.amount / 600));
        },
      });
    } catch (err) {
      reportError('[themepark] carousel register failed', err);
    }
  }

  /** Spin it up (level 0..1: how mad). */
  goMad(level = 1): void {
    this.target = Math.max(this.target, PARK.carouselSpin + (PARK.carouselMad - PARK.carouselSpin) * Math.max(0.5, level));
    this.madT = 14;
    const p = this.park.toLocal(C.x, 3, C.z, _v);
    this.park.host.sound?.metal(p, 0.6);
    this.park.host.sound?.calliope(p, true);
  }

  update(dt: number): void {
    const park = this.park;
    if (this.madT > 0) {
      this.madT -= dt;
      if (this.madT <= 0) this.target = PARK.carouselSpin;
    }
    const rate = this.target > this.omega ? 0.9 : 0.25;
    this.omega += (this.target - this.omega) * Math.min(1, dt * rate);
    this.angle += this.omega * dt;
    _q.setFromAxisAngle(_up, this.angle);
    this.rotor.compose(_v.set(C.x, 0, C.z), _q, _one);
    park.parts.set(this.rotorId, this.rotor);
    // fling horses while it spins mad
    this.flingT -= dt;
    if (this.omega > PARK.flingSpin && this.flingT <= 0) {
      const i = this.horses.findIndex((h) => h.mode === 0);
      if (i >= 0) {
        this.flingT = 0.14 + Math.random() * 0.12;
        this.fling(i);
      }
    }
    for (const h of this.horses) {
      if (h.mode === 0) {
        const a = h.a + this.angle;
        const bob = 1.9 + Math.sin(this.angle * 3 + h.phase) * 0.45;
        _v.set(C.x + Math.cos(a) * h.r, bob, C.z - Math.sin(a) * h.r);
        _q.setFromAxisAngle(_up, a + Math.PI);
        park.parts.set(h.id, _m.compose(_v, _q, _one));
      } else if (h.mode === 1 && h.body) {
        let t, r;
        try {
          t = h.body.translation(_tr);
          r = h.body.rotation(_rot);
        } catch {
          h.body = null;
          h.mode = 2;
          park.parts.visible(h.id, false);
          continue;
        }
        _q2.set(r.x, r.y, r.z, r.w);
        _m.compose(_v.set(t.x, t.y, t.z), _q2, _one);
        park.parts.set(h.id, park.fromLocal(_m, _m2));
      }
    }
  }

  private fling(i: number): void {
    const h = this.horses[i];
    const park = this.park;
    const ctx = park.host.ctx;
    const w = ctx.physics?.world;
    const a = h.a + this.angle;
    park.toLocal(C.x + Math.cos(a) * h.r, 2.2, C.z - Math.sin(a) * h.r, _v2);
    if (!w || !park.physOn) {
      h.mode = 2;
      park.parts.visible(h.id, false);
      return;
    }
    // tangential (omega x r) + outward + up
    const tv = this.omega * h.r;
    park.dirToLocal(-Math.sin(a) * tv + Math.cos(a) * 5, 0, -Math.cos(a) * tv - Math.sin(a) * 5, _v);
    _q.setFromAxisAngle(_up, park.site.yaw + a + Math.PI);
    try {
      const b = w.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(_v2.x, _v2.y, _v2.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
          .setLinvel(_v.x, 5 + Math.random() * 5, _v.z).setAngvel({ x: (Math.random() - 0.5) * 9, y: (Math.random() - 0.5) * 9, z: (Math.random() - 0.5) * 9 }).setCcdEnabled(true),
      );
      const c = w.createCollider(RAPIER.ColliderDesc.cuboid(0.35, 0.7, 1.0).setMass(220).setRestitution(0.35).setFriction(0.5).setCollisionGroups(groups(G.DEBRIS, G.ALL)), b);
      ctx.physics.tag(c, { kind: 'debris', material: 'wood' });
      h.body = b;
      h.mode = 1;
      try {
        ctx.physicsBudget?.track(b, {
          owner: 'themepark', priority: 2,
          onRemove: () => {
            h.body = null;
            h.mode = 2;
            park.parts.visible(h.id, false);
          },
        });
      } catch {
        /* off */
      }
      park.host.sound?.metal(_v2, 0.35);
    } catch (err) {
      reportError('[themepark] horse body failed', err);
      h.mode = 2;
      park.parts.visible(h.id, false);
    }
  }

  /** The carousel roof centre (SITE). */
  roofSite(out: THREE.Vector3): THREE.Vector3 {
    return out.set(C.x, C.h + 2, C.z);
  }

  state(): string {
    const gone = this.horses.filter((h) => h.mode !== 0).length;
    return `${this.omega > PARK.flingSpin ? 'SPINNING WILD' : this.omega > PARK.carouselSpin * 1.5 ? 'spinning up' : 'turning'} · ${((this.omega * 60) / (Math.PI * 2)).toFixed(0)} rpm · ${HORSES - gone}/${HORSES} horses`;
  }

  physics(): void {
    /* the base collider is the park's; flung horses make their own bodies */
  }

  restore(): void {
    const ctx = this.park.host.ctx;
    for (const h of this.horses) {
      if (h.body) {
        try {
          ctx.physicsBudget?.untrack(h.body);
          ctx.physics.removeBody(h.body);
        } catch {
          /* gone */
        }
      }
      h.body = null;
      if (h.mode !== 0) this.park.parts.visible(h.id, true);
      h.mode = 0;
    }
    this.target = this.omega = PARK.carouselSpin;
    this.madT = 0;
  }

  dispose(): void {
    const ctx = this.park.host.ctx;
    for (const h of this.horses) {
      if (h.body) {
        try {
          ctx.physicsBudget?.untrack(h.body);
          ctx.physics.removeBody(h.body);
        } catch {
          /* gone */
        }
      }
      h.body = null;
    }
    this.h?.unregister();
    this.h = null;
  }
}
