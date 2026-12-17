import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import type { StructureHandle } from '../collapse/types';
import { PARK } from './config';
import { Geo, PAL } from './geo';
import { LAYOUT } from './gen';
import type { Park } from './Park';
import type { Ride } from './types';

const T = LAYOUT.tower;
const SEC = T.h / T.sections;
const LOW = 3.2;
const TOP = T.h - 9;
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _x = new THREE.Vector3(1, 0, 0);
const _m = new THREE.Matrix4();
const _one = new THREE.Vector3(1, 1, 1);
const _up = new THREE.Vector3(0, 1, 0);

/**
 * S10 · The 90 m drop tower: 6 lattice sections (a D03 column: shoot a section and everything above topples away
 * from the hit) + a ring of 12 seats that rises 12 s, hangs 3 s at the top, free-falls 3.5 s and stops on the magnetic
 * brakes in the last 20 m (screams at the release). When the section under the ring goes, the ring drops off the
 * tower and slams into the plaza (D01 crush, dust, debris).
 */
export class DropTower implements Ride {
  private secGeo = -1;
  private topGeo = -1;
  private ringGeo = -1;
  private secId: number[] = [];
  private ringId = -1;
  private handle: StructureHandle | null = null;
  private cols: RAPIER_T.Collider[] = [];
  /** Cycle time (s) and the ring height (m above the floor). */
  private t = 0;
  y = LOW;
  private vy = 0;
  private phase: 'cycle' | 'falling' | 'down' = 'cycle';
  private screamed = false;
  private spin = 0;

  constructor(readonly park: Park) {
    this.t = (park.site.seed % 17) * 1.3;
  }

  prepare(): void {
    const parts = this.park.parts;
    const build = (top: boolean): THREE.BufferGeometry => {
      const g = new Geo();
      const w = T.w / 2, h = SEC / 2;
      g.color(PAL.white);
      for (const [x, z] of [[-w, -w], [w, -w], [w, w], [-w, w]]) g.beam(x, -h, z, x, h, z, 0.42, 0.42, 1, 0, 0);
      g.color(PAL.steel);
      for (let f = 0; f < 4; f++) {
        const a = (f / 4) * Math.PI * 2;
        const cx = Math.sin(a) * w, cz = Math.cos(a) * w, tx = Math.cos(a) * w, tz = -Math.sin(a) * w;
        g.beam(cx - tx, -h, cz - tz, cx + tx, h, cz + tz, 0.16, 0.16);
        g.beam(cx + tx, -h, cz + tz, cx - tx, h, cz - tz, 0.16, 0.16);
        g.beam(cx - tx, h - 0.2, cz - tz, cx + tx, h - 0.2, cz + tz, 0.2, 0.2);
      }
      // a glowing strip up the front + the magnet fins (coral)
      g.color(PAL.bulb, 2);
      for (let y = -h + 0.6; y < h; y += 1.2) g.box(0, y, w + 0.25, 0.12, 0.12, 0.06);
      g.color(PAL.coral).box(0, 0, -w - 0.2, 0.35, h, 0.12);
      if (top) {
        g.color(PAL.coral).box(0, h + 1.4, 0, w + 1.4, 1.4, w + 1.4);
        g.color(PAL.butter).box(0, h + 3.2, 0, w + 0.6, 0.4, w + 0.6);
        g.color(PAL.red, 1).ellipsoid(0, h + 4.4, 0, 0.6, 0.6, 0.6, 8, 5);
        g.color(PAL.bulb, 2);
        for (let k = 0; k < 16; k++) {
          const a = (k / 16) * Math.PI * 2;
          g.box(Math.cos(a) * (w + 1.45), h + 0.6, Math.sin(a) * (w + 1.45), 0.12, 0.12, 0.12);
        }
      }
      return g.toGeometry();
    };
    this.secGeo = parts.geo(build(false));
    this.topGeo = parts.geo(build(true));
    // the seat ring (12 seats, legs dangling)
    const r = new Geo();
    const R0 = T.w / 2 + 0.5, R1 = R0 + 2.4;
    r.color(PAL.lilac);
    for (let k = 0; k < 24; k++) {
      const a0 = (k / 24) * Math.PI * 2, a1 = ((k + 1) / 24) * Math.PI * 2;
      r.quad(Math.cos(a0) * R0, 0.6, Math.sin(a0) * R0, Math.cos(a1) * R0, 0.6, Math.sin(a1) * R0, Math.cos(a1) * R1, 0.6, Math.sin(a1) * R1, Math.cos(a0) * R1, 0.6, Math.sin(a0) * R1);
      r.quad(Math.cos(a0) * R1, -0.4, Math.sin(a0) * R1, Math.cos(a1) * R1, -0.4, Math.sin(a1) * R1, Math.cos(a1) * R1, 0.6, Math.sin(a1) * R1, Math.cos(a0) * R1, 0.6, Math.sin(a0) * R1);
    }
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2, c = Math.cos(a), s = Math.sin(a);
      const x = c * (R0 + 1.3), z = s * (R0 + 1.3);
      r.color(PAL.dark).box(x, 1.3, z, 0.4, 0.7, 0.4, -a + Math.PI / 2);
      r.color(PAL.butter).box(x + c * 0.45, 1.0, z + s * 0.45, 0.35, 0.06, 0.35, -a + Math.PI / 2);
      // a rider: body, head, dangling legs
      r.color([PAL.coral, PAL.aqua, PAL.mint, PAL.pink][k % 4]).box(x + c * 0.25, 1.25, z + s * 0.25, 0.22, 0.32, 0.22);
      r.color(0xe0b48c).ellipsoid(x + c * 0.25, 1.78, z + s * 0.25, 0.15, 0.17, 0.15, 6, 4);
      r.color(PAL.dark).box(x + c * 0.6, 0.35, z + s * 0.6, 0.18, 0.55, 0.12, -a + Math.PI / 2);
    }
    r.color(PAL.bulb, 2);
    for (let k = 0; k < 36; k++) {
      const a = (k / 36) * Math.PI * 2;
      r.box(Math.cos(a) * (R1 + 0.05), 0.1, Math.sin(a) * (R1 + 0.05), 0.07, 0.1, 0.1);
    }
    this.ringGeo = parts.geo(r.toGeometry());
    parts.reserve(T.sections + 1);
  }

  place(): void {
    const parts = this.park.parts;
    for (let i = 0; i < T.sections; i++) {
      _m.makeTranslation(T.x, SEC * (i + 0.5), T.z);
      this.secId.push(parts.add(i === T.sections - 1 ? this.topGeo : this.secGeo, _m));
    }
    this.ringId = parts.add(this.ringGeo, _m.makeTranslation(T.x, this.y, T.z));
    const C = this.park.host.ctx.collapse;
    if (!C) return;
    try {
      this.handle = C.column({
        base: this.park.toLocal(T.x, 0, T.z, new THREE.Vector3()), height: T.h, radius: T.w / 2 + 0.3, topRadius: T.w / 2, segments: T.sections,
        material: 'metal', massPerM: 5000, hp: PARK.towerHp, name: `${this.park.name} drop tower`, kind: 'tower', color: PAL.white,
        write: (i, m) => this.write(i, m),
        onFall: () => this.onFall(),
        onLand: (p, e) => {
          const ctx = this.park.host.ctx;
          ctx.fx.dust(p, Math.min(3, 1 + e * 0.02), 0xd9c4a5);
          this.park.host.sound?.metal(p, 1.3);
          if (ctx.engine.camera.position.distanceTo(p) < 350) ctx.cameraRig.shake(0.7, 0.9);
        },
      });
    } catch (err) {
      reportError('[themepark] drop tower register failed', err);
    }
  }

  private write(i: number, m: THREE.Matrix4 | null): void {
    const id = this.secId[i];
    if (id === undefined) return;
    const parts = this.park.parts;
    if (!m) {
      parts.visible(id, false);
      return;
    }
    parts.visible(id, true);
    // the column's segment frame is centred on the segment: same as my section geometry
    parts.set(id, this.park.fromLocal(m, _m));
  }

  private onFall(): void {
    // the ring loses its rail when the section it rides (or any below it) goes
    const h = this.handle;
    if (!h || this.phase !== 'cycle') return;
    const top = Math.min(T.sections - 1, Math.floor(this.y / SEC));
    for (let i = 0; i <= top; i++) {
      if (!h.alive(i)) {
        this.phase = 'falling';
        this.vy = Math.min(this.vy, 0);
        this.park.host.sound?.scream(this.park.toLocal(T.x, this.y, T.z, _v), 1.3);
        return;
      }
    }
  }

  update(dt: number): void {
    const park = this.park;
    if (this.phase === 'cycle') {
      const R = PARK.towerRise, H = PARK.towerHold, F = PARK.towerFall, S = PARK.towerRest;
      const brake = PARK.towerBrake;
      const total = S + R + H + F + 2.5;
      this.t = (this.t + dt) % total;
      let t = this.t;
      if (t < S) {
        this.y = LOW;
        this.screamed = false;
      } else if ((t -= S) < R) {
        const f = t / R;
        this.y = LOW + (TOP - LOW) * (f * f * (3 - 2 * f));
      } else if ((t -= R) < H) {
        this.y = TOP;
      } else if ((t -= H) < F + 2.5) {
        // free fall from the top, then the magnetic brake over the last `brake` m
        const fallH = TOP - LOW - brake;
        const tf = Math.sqrt((2 * fallH) / 9.81);
        if (t < tf) {
          this.y = TOP - 0.5 * 9.81 * t * t;
          if (!this.screamed && park.dist < 500) {
            this.screamed = true;
            park.host.sound?.scream(park.toLocal(T.x, this.y, T.z, _v), 1);
          }
        } else {
          const v0 = 9.81 * tf;
          const a = (v0 * v0) / (2 * brake);
          const tb = Math.min(t - tf, v0 / a);
          this.y = Math.max(LOW, LOW + brake - (v0 * tb - 0.5 * a * tb * tb));
        }
      }
      this.spin += dt * 0.05;
    } else if (this.phase === 'falling') {
      this.vy -= 9.81 * dt;
      this.y += this.vy * dt;
      if (this.y <= 0.6) {
        this.y = 0.6;
        this.phase = 'down';
        const ctx = park.host.ctx;
        park.toLocal(T.x, 1, T.z, _v);
        try {
          ctx.damage?.apply({ position: _v.clone(), radius: 9, impulse: 6e5, kind: 'crush', damage: 500, source: 'themepark.tower', sourceRef: this });
          ctx.damage?.debris.burst(_v, { count: 14, size: 0.8, look: 'metal', color: PAL.lilac, speed: 14 });
        } catch {
          /* off */
        }
        ctx.fx.dust(_v, 2.5, 0xd9c4a5);
        park.host.sound?.metal(_v, 1.5);
        if (ctx.engine.camera.position.distanceTo(_v) < 300) ctx.cameraRig.shake(0.8, 0.8);
      }
    }
    _q.setFromAxisAngle(_up, this.spin + (this.phase === 'down' ? 0.4 : 0));
    if (this.phase === 'down') _q.multiply(_q2.setFromAxisAngle(_x, 0.35));
    park.parts.set(this.ringId, _m.compose(_v.set(T.x, this.y, T.z), _q, _one));
  }

  /** The ring (LOCAL) for aiming. */
  ringPos(out: THREE.Vector3): THREE.Vector3 {
    return this.park.toLocal(T.x, this.y, T.z, out);
  }

  physics(on: boolean): void {
    const ctx = this.park.host.ctx;
    const w = ctx.physics?.world;
    if (!on || !w || this.cols.length) return;
    _q.setFromAxisAngle(_up, this.park.site.yaw);
    for (let i = 0; i < T.sections; i++) {
      this.park.toLocal(T.x, SEC * (i + 0.5), T.z, _v);
      try {
        const c = w.createCollider(RAPIER.ColliderDesc.cuboid(T.w / 2, SEC / 2, T.w / 2).setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(groups(G.WORLD, G.ALL)));
        ctx.physics.tag(c, { kind: 'building', material: 'metal' });
        this.cols.push(c);
        this.handle?.bindColliders?.(i, [c.handle]);
      } catch {
        /* gone */
      }
    }
  }

  state(): string {
    if (this.phase === 'down') return 'down';
    if (this.phase === 'falling') return 'FALLING';
    const broken = this.handle?.broken ? ' (damaged)' : '';
    return `ride at ${Math.round(this.y)} m${broken}`;
  }

  restore(): void {
    if (this.handle?.broken) this.handle.restore();
    this.phase = 'cycle';
    this.y = LOW;
    this.vy = 0;
    this.t = 0;
  }

  dispose(): void {
    const ph = this.park.host.ctx.physics;
    for (const c of this.cols) {
      try {
        ph.removeCollider(c);
      } catch {
        /* gone */
      }
    }
    this.cols.length = 0;
    try {
      this.handle?.unregister();
    } catch {
      /* gone */
    }
    this.handle = null;
  }
}
