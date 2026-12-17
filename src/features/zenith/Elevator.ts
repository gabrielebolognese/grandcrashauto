import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { libMaterial, sharedStandard } from '../../core/materials';
import { ZEN } from './config';
import { LIFT, modOf } from './gen';
import { ST_GONE, ST_RIGID, type Zenith } from './Zenith';

/**
 * T5-N12 · the glass car elevator on Zenith's east mast: street (0 m) · café deck (560 m) · top deck (1 020 m).
 * A kinematic cab (floor + glass side walls, doors on while it moves) that rides the module it is in (sway, and a
 * falling tower takes it along). Stop on it for a second (or ⬆ ELEVATOR) and it goes: 30 m/s with ease, ≈ 45 s to
 * the top. Waiting at a stop calls it.
 */

export type LiftStop = 0 | 1 | 2;
const STOPS = [0, LIFT.lower, LIFT.top];
const _tr = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _t = { x: 0, y: 0, z: 0 };
const _ct = new THREE.Vector3();

export class Elevator {
  readonly cab = new THREE.Group();
  private doors: THREE.Mesh | null = null;
  private body: RAPIER_T.RigidBody | null = null;
  private doorCols: RAPIER_T.Collider[] = [];
  private geos: THREE.BufferGeometry[] = [];
  /** Floor top height (tower-local). */
  y = 0;
  v = 0;
  at: LiftStop | -1 = 0;
  target: LiftStop = 0;
  /** Stop at the café on the way up. */
  stopDeck = false;
  riding = false;
  /** The stop the player waits at (not riding), or -1. */
  near: LiftStop | -1 = -1;
  private dwell = 0;
  private callT = 0;
  private lx = NaN;
  private ly = NaN;
  private lz = NaN;
  rides = 0;
  broken = false;
  /** The rider arrived on it: no auto-start until they leave the cab. */
  private hold = false;
  /** `zenith elevator`: go as soon as the player stands on it. */
  pending: LiftStop | -1 = -1;

  constructor(private z: Zenith) {}

  build(g: { frame: THREE.BufferGeometry; glass: THREE.BufferGeometry }, doorGeo: THREE.BufferGeometry): void {
    this.geos.push(g.frame, g.glass, doorGeo);
    const frame = new THREE.Mesh(g.frame, sharedStandard({ vertexColors: true, roughness: 0.5, metalness: 0.4 }));
    frame.castShadow = true;
    const glass = new THREE.Mesh(g.glass, libMaterial('glass'));
    const doors = new THREE.Mesh(doorGeo, libMaterial('glass'));
    doors.visible = false;
    this.doors = doors;
    this.cab.add(frame, glass, doors);
    this.cab.userData.owner = 'zenith';
    this.z.root.add(this.cab);
    this.pose();
  }

  buildBody(): void {
    const w = this.z.ctx.physics.world;
    if (!w || this.body) return;
    try {
      const r = this.z.root.position;
      const body = w.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(r.x + LIFT.x, r.y + this.y, r.z));
      const add = (hx: number, hy: number, hz: number, x: number, y: number, z: number): RAPIER_T.Collider => {
        const c = w.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z).setFriction(1.1).setCollisionGroups(groups(G.WORLD, G.ALL)), body);
        this.z.ctx.physics.tag(c, { kind: 'building', material: 'metal', data: { zenithLift: true } });
        return c;
      };
      const h = LIFT.half;
      add(h, 0.6, h, 0, -0.6, 0);
      add(h, 2.6, 0.08, 0, 2.6, h);
      add(h, 2.6, 0.08, 0, 2.6, -h);
      add(h, 0.15, h, 0, 5.35, 0);
      this.doorCols = [add(0.08, 2.6, h, h, 2.6, 0), add(0.08, 2.6, h, -h, 2.6, 0)];
      for (const d of this.doorCols) d.setEnabled(false);
      this.body = body;
    } catch (err) {
      reportError('[zenith] lift body failed', err);
    }
  }

  get moving(): boolean {
    return this.at < 0;
  }

  /** Send it to a stop (or the next sensible one). */
  go(to?: LiftStop): string {
    if (this.broken) return 'error: the elevator is wrecked (zenith reset)';
    if (this.moving) {
      if (this.target === 2 && this.y < LIFT.lower - 40 && !this.stopDeck) {
        this.stopDeck = true;
        return '⏸ the cab will stop at the 560 m café deck';
      }
      return `the elevator is moving (${Math.round(this.y)} m)`;
    }
    const next: LiftStop = to ?? (this.at === 2 ? 0 : 2);
    if (next === this.at) return `the cab is already there (${Math.round(this.y)} m)`;
    this.start(next);
    return next === 2 ? '⬆ the glass elevator rises up Zenith: 1 020 m in ≈ 45 s' : next === 1 ? '⬆⬇ the glass elevator heads for the 560 m café deck' : '⬇ the glass elevator drops to the plaza';
  }

  private start(to: LiftStop): void {
    this.target = to;
    this.at = -1;
    this.dwell = 0;
    for (const d of this.doorCols) d.setEnabled(true);
    if (this.doors) this.doors.visible = true;
    this.z.ctx.events.emit('zenith.lift', { dir: STOPS[to] > this.y ? 'up' : 'down', to: STOPS[to] });
  }

  private arrive(s: LiftStop): void {
    this.at = s;
    this.y = STOPS[s];
    this.v = 0;
    this.stopDeck = false;
    for (const d of this.doorCols) d.setEnabled(false);
    if (this.doors) this.doors.visible = false;
    this.callT = 4;
    this.hold = this.riding;
    this.z.sound.ding(this.cabPoint(0, 2, 0, _v));
    if (this.riding) {
      this.rides++;
      this.z.ctx.events.emit('toast', { text: s === 2 ? '🏙 Zenith top deck · 1 020 m · the ramp points at the lake (south)' : s === 1 ? '☕ Zenith café deck · 560 m' : '🏙 Zenith plaza', ms: 2600 });
    }
  }

  fixedUpdate(dt: number): void {
    const body = this.body;
    if (!body) return;
    const z = this.z;
    const k = modOf(this.y + 0.5);
    if (z.modState[k] === ST_GONE && !this.broken) {
      // its module is gone: it stops where it is (and falls with nothing; a wreck)
      this.broken = true;
      for (const d of this.doorCols) d.setEnabled(false);
    }
    // the player
    const f = z.ctx.control?.active?.focus;
    this.riding = false;
    this.near = -1;
    let speed = 99;
    if (f) {
      this.cabPoint(0, 0, 0, _v);
      const dx = f.x - _v.x, dy = f.y - _v.y, dz = f.z - _v.z;
      if (Number.isFinite(this.lx)) {
        const s = Math.sqrt((f.x - this.lx) ** 2 + (f.y - this.ly) ** 2 + (f.z - this.lz) ** 2) / Math.max(1e-3, dt);
        speed = s > 80 ? 99 : Math.abs(s - Math.abs(this.v));
      }
      this.lx = f.x;
      this.ly = f.y;
      this.lz = f.z;
      if (Math.abs(dx) < LIFT.half - 0.2 && Math.abs(dz) < LIFT.half - 0.2 && dy > -1 && dy < 4) this.riding = true;
      else if (!this.moving && dx * dx + dz * dz < 45 * 45) {
        for (let s = 0; s < 3; s++) if (Math.abs(f.y - (z.root.position.y + STOPS[s])) < 5) this.near = s as LiftStop;
      }
      // safety: a car that slipped through the floor while moving is put back on it
      if (this.riding && this.moving && dy < -0.3) {
        const ch = z.ctx.vehicle?.active ? z.ctx.vehicle.chassis : null;
        if (ch) {
          const t = ch.translation(_ct);
          _t.x = t.x;
          _t.y = _v.y + 1.2;
          _t.z = t.z;
          ch.setTranslation(_t, true);
        }
      }
    }
    if (!this.riding) this.hold = false;
    if (!this.broken && !this.moving) {
      this.callT = Math.max(0, this.callT - dt);
      if (this.riding && ((speed < 1.5 && !this.hold) || this.pending >= 0)) {
        this.dwell += dt;
        if (this.dwell > 1.0 || this.pending >= 0) {
          const to = this.pending >= 0 ? this.pending : this.at === 2 ? 0 : 2;
          this.pending = -1;
          if (to !== this.at) this.start(to as LiftStop);
        }
      } else this.dwell = 0;
      if (!this.riding && this.callT <= 0 && this.near >= 0 && this.near !== this.at) this.start(this.near as LiftStop);
    } else if (!this.broken) {
      const E = ZEN.elevator;
      const stopY = this.stopDeck && this.target === 2 && this.y < LIFT.lower ? LIFT.lower : STOPS[this.target];
      const rem = Math.abs(stopY - this.y);
      const brake = Math.sqrt(2 * E.accel * Math.max(0, rem - 0.02));
      const want = Math.min(E.speed, brake + 0.2);
      const sp = Math.abs(this.v);
      const ns = sp < want ? Math.min(want, sp + E.accel * dt) : Math.max(want, sp - E.accel * 1.5 * dt);
      const step = Math.min(rem, ns * dt);
      const dir = stopY > this.y ? 1 : -1;
      this.y += dir * step;
      this.v = dir * ns;
      if (rem - step < 0.005) this.arrive(stopY === LIFT.lower ? 1 : this.target);
    }
    this.writeBody();
    // the deck openings are barred unless the cab waits there
    for (let i = 0; i < 2; i++) {
      const g = this.z.gates[i];
      const open = !this.moving && this.at === i + 1;
      if (g && g.isEnabled() === open) g.setEnabled(!open);
    }
  }

  /** Cab-local point → LOCAL scene through the module the cab is in. */
  cabPoint(x: number, y: number, zz: number, out: THREE.Vector3): THREE.Vector3 {
    return this.z.modLocal(modOf(this.y + 0.5), LIFT.x + x, this.y + y, zz, out);
  }

  private writeBody(): void {
    const b = this.body;
    if (!b) return;
    this.cabPoint(0, 0, 0, _v);
    _tr.x = _v.x;
    _tr.y = _v.y;
    _tr.z = _v.z;
    b.setNextKinematicTranslation(_tr);
    const k = modOf(this.y + 0.5);
    if (this.z.modState[k] === ST_RIGID) {
      const q = this.z.modQ[k];
      _rot.x = q.x;
      _rot.y = q.y;
      _rot.z = q.z;
      _rot.w = q.w;
    } else {
      _rot.x = _rot.y = _rot.z = 0;
      _rot.w = 1;
    }
    b.setNextKinematicRotation(_rot);
  }

  private pose(): void {
    const k = modOf(this.y + 0.5);
    const p = this.cab.position.set(LIFT.x, this.y, 0).applyMatrix4(this.z.U.uMod.value[k]);
    void p;
    if (this.z.modState[k] === ST_RIGID) this.cab.quaternion.copy(this.z.modQ[k]);
    else this.cab.quaternion.copy(_q.identity());
  }

  update(): void {
    this.pose();
  }

  reset(): void {
    this.broken = false;
    this.y = 0;
    this.v = 0;
    this.at = 0;
    this.target = 0;
    this.stopDeck = false;
    this.pending = -1;
    for (const d of this.doorCols) d.setEnabled(false);
    if (this.doors) this.doors.visible = false;
    this.writeBody();
  }

  dispose(): void {
    if (this.body) this.z.ctx.physics.removeBody(this.body);
    this.body = null;
    this.cab.removeFromParent();
    for (const g of this.geos) g.dispose();
  }
}
