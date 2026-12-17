import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { GameContext, TrailHandle } from '../../game/contracts';
import type { CharacterHandle } from '../characters/types';
import type { SkyPlane } from '../../missiles/AirTraffic';
import type { PlaneVisual, TrackedPlane } from '../../plane/types';
import { sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { bodyMatrix, canopyPose } from '../skydive/pose';
import { REACT } from './config';

const enum St {
  Rocket, // seat rocket burning
  Coast, // up to the apex, still in the seat
  Flail, // seat gone, tumbling
  Fall, // AI pilot high up: freefall until the chute altitude
  Chute, // under canopy
  Landed, // waves
}

interface Ej {
  player: boolean;
  st: St;
  t: number;
  /** pilot feet (AI) / seat position (LOCAL) */
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  up: THREE.Vector3;
  q: THREE.Quaternion;
  yaw: number;
  seat: number;
  seatPos: THREE.Vector3;
  seatVel: THREE.Vector3;
  seatQ: THREE.Quaternion;
  spin: THREE.Vector3;
  seatT: number;
  proxy: THREE.Object3D;
  trail: TrailHandle | null;
  h: CharacterHandle | null;
  canopy: number;
  deployT: number;
  heading: number;
  turn: number;
}

const CAP = 4;
const COLORS = [0xff7a6b, 0xffe39a, 0x5cc8d6, 0xb8a6e8];
const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _c = new THREE.Vector3();
const _s = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _dq = new THREE.Quaternion();
const _one = new THREE.Vector3(1, 1, 1);
const _zero = new THREE.Matrix4().makeScale(0, 0, 0);
const UP = new THREE.Vector3(0, 1, 0);

/**
 * C08 · ejection seats. The canopy jettisons (the jet's own `cockpit|canopy` joint through the breakup: a real piece
 * tumbling off), the seat rocket burns 0.4 s at 45 m/s along the jet's up axis with a smoke trail (`fx.attachTrail`
 * on a proxy), the pilot separates at the apex (the seat tumbles away on its own: ≤ 1 per jet, one InstancedMesh for
 * all seats, no physics body), flails 1.5 s, then a C07 canopy (the skydive feature's shared CanopyKit) slows them
 * from 14 to 5.5 m/s; AI pilots high up freefall to 1.2 km first; they land and wave. Your own ejection hands you to
 * the C07 skydive (you pull the chute) and leaves the jet pilotless (Pilotless). ≤ 3 at once. LOCAL state, shifted.
 */
export class Eject {
  readonly list: Ej[] = [];
  private seats: THREE.InstancedMesh | null = null;
  private used = new Uint8Array(CAP);
  private dirty = false;
  ejections = 0;

  constructor(private ctx: GameContext) {}

  init(): void {
    const geo = seatGeometry();
    const mat = sharedStandard({ color: 0x3a3d46, roughness: 0.55, metalness: 0.35 });
    const m = new THREE.InstancedMesh(geo, mat, CAP);
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < CAP; i++) m.setMatrixAt(i, _zero);
    m.frustumCulled = false;
    m.castShadow = true;
    m.visible = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'reactions';
    m.name = 'eject-seats';
    this.ctx.engine.scene.add(m);
    this.seats = m;
    warmMaterials(this.ctx, [{ material: mat, instanced: true, shadow: true, geometry: geo }]);
  }

  dispose(): void {
    this.clear();
    if (this.seats) {
      this.seats.removeFromParent();
      this.seats.geometry.dispose();
      this.seats.dispose();
      this.seats = null;
    }
  }

  get active(): number {
    return this.list.length;
  }

  /**
   * Start an ejection from a jet: visual + its record (canopy jettison), the seat at `seat` (LOCAL), the jet's
   * velocity, its up axis and heading. player = the walker is already launched (only the seat + trail here).
   */
  start(visual: PlaneVisual | null, tracked: TrackedPlane | null, seat: THREE.Vector3, vel: THREE.Vector3, q: THREE.Quaternion, player: boolean): boolean {
    const { ctx } = this;
    const E = REACT.eject;
    if (this.list.length >= Math.max(1, E.max)) return false;
    let slot = -1;
    for (let i = 0; i < CAP; i++) if (!this.used[i]) {
      slot = i;
      break;
    }
    if (slot < 0) return false;
    // the canopy goes first: its own joint (a real breakup piece), else a panel thrown up
    this.jettison(visual, tracked, seat, vel, q);
    this.used[slot] = 1;
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
    if (up.y < 0.2) up.set(0, 1, 0); // inverted: the seat still fires skyward-ish (spectacle over realism)
    const fwd = _v.set(0, 0, 1).applyQuaternion(q);
    // `seat` is the cockpit eye: the seat's feet origin sits 1.25 m below it
    seat = _c.copy(seat).addScaledVector(up, -1.25);
    const proxy = new THREE.Object3D();
    proxy.name = 'eject-trail';
    proxy.userData.owner = 'reactions';
    proxy.position.copy(seat);
    ctx.engine.scene.add(proxy);
    let trail: TrailHandle | null = null;
    try {
      trail = ctx.fx.attachTrail?.(proxy, _w.set(0, -0.4, 0), { fire: 1, smoke: 1.2, size: 0.55, cap: 140 }) ?? null;
    } catch {
      trail = null;
    }
    const e: Ej = {
      player, st: St.Rocket, t: 0,
      pos: seat.clone(), vel: vel.clone(), up, q: q.clone(), yaw: Math.atan2(fwd.x, fwd.z),
      seat: slot, seatPos: seat.clone(), seatVel: vel.clone(), seatQ: q.clone(),
      spin: new THREE.Vector3((Math.random() - 0.5) * 4, (Math.random() - 0.5) * 2, (Math.random() - 0.5) * 4), seatT: 0,
      proxy, trail, h: null, canopy: -1, deployT: 0, heading: Math.atan2(fwd.x, fwd.z), turn: Math.random() < 0.5 ? -0.15 : 0.15,
    };
    if (!player && ctx.characters) {
      try {
        e.h = ctx.characters.create({ look: 'pilot', seed: 4200 + this.ejections * 31, clip: 'sitPilot', shadow: true, rubberneck: false });
      } catch {
        e.h = null;
      }
    }
    this.list.push(e);
    this.ejections++;
    ctx.events.emit('reactions.eject', { position: e.seatPos, player });
    return true;
  }

  /** The canopy: break the jet's `cockpit|canopy` joint (a tumbling piece), or hide it and throw a panel. */
  private jettison(visual: PlaneVisual | null, tracked: TrackedPlane | null, seat: THREE.Vector3, vel: THREE.Vector3, q: THREE.Quaternion): void {
    const { ctx } = this;
    if (!visual) return;
    const j = visual.joints.find((x) => x.b === 'canopy' || x.a === 'canopy');
    if (j && tracked && !tracked.brokenJoints.has(j.id)) {
      try {
        _c.copy(seat).addScaledVector(_w.set(0, -1, 0).applyQuaternion(q), 1.2);
        ctx.breakup.breakJoints(tracked, [j.id], { center: _c, energy: 0.35, kind: 'impact' });
        return;
      } catch {
        /* fall back below */
      }
    }
    const part = visual.partByName.canopy;
    if (part?.object) part.object.visible = false;
    try {
      ctx.fx.debrisBurst?.({ position: _c.copy(seat).addScaledVector(_w.set(0, 1, 0).applyQuaternion(q), 0.8), velocity: _w.copy(vel).addScaledVector(_s.set(0, 1, 0).applyQuaternion(q), 18), count: 1, size: 1.4, kind: 'panel' });
      ctx.fx.glassShards(seat, 6);
    } catch {
      /* fx not ready */
    }
  }

  update(dt: number): void {
    const L = this.list;
    for (let i = L.length - 1; i >= 0; i--) if (!this.step(L[i], dt)) this.remove(i);
    this.writeSeats();
  }

  /** false = done. */
  private step(e: Ej, dt: number): boolean {
    const E = REACT.eject;
    e.t += dt;
    const g = 9.81;
    // the seat (with the pilot until the apex)
    if (e.st === St.Rocket || e.st === St.Coast) {
      if (e.st === St.Rocket) {
        // thrust along the seat's up axis: 45 m/s over the burn (+ the jet's own speed bleeding off in the wind)
        e.seatVel.addScaledVector(e.up, (E.rocketV / Math.max(0.05, E.rocketS)) * dt);
        if (e.t >= E.rocketS) {
          e.st = St.Coast;
          e.trail?.setIntensity(0.15, 1.0, 0.5);
        }
      } else e.seatVel.y -= g * dt;
      // the wind takes the jet's speed off the seat fast (it is no plane)
      const sp = e.seatVel.length();
      e.seatVel.multiplyScalar(1 / (1 + 0.006 * sp * dt));
      e.seatPos.addScaledVector(e.seatVel, dt);
      e.proxy.position.copy(e.seatPos);
      // apex (or 1.6 s): seat separation
      if (e.st === St.Coast && (e.seatVel.y <= 0 || e.t > 1.6)) {
        e.st = St.Flail;
        e.seatT = 0;
        e.pos.copy(e.seatPos);
        e.vel.copy(e.seatVel);
        e.vel.y += 2;
        e.seatVel.x -= e.up.x * 3;
        e.seatVel.z -= e.up.z * 3;
        e.trail?.stop();
        e.trail = null;
        e.h?.play('flail', 0.15);
        e.t = 0;
      }
      if (e.h) {
        _m.compose(e.seatPos, e.seatQ, _one);
        e.h.setMatrix(_m);
      }
      return true;
    }
    // the empty seat tumbles away for a few seconds
    if (e.seat >= 0) {
      e.seatT += dt;
      e.seatVel.y -= g * dt;
      e.seatVel.multiplyScalar(1 / (1 + 0.004 * e.seatVel.length() * dt));
      e.seatPos.addScaledVector(e.seatVel, dt);
      _dq.setFromAxisAngle(_w.copy(e.spin).normalize(), e.spin.length() * dt);
      e.seatQ.premultiply(_dq);
      if (e.seatT > 8 || e.seatPos.y < this.ground(e.seatPos.x, e.seatPos.z)) {
        this.used[e.seat] = 0;
        e.seat = -1;
      }
    }
    if (e.player) return e.seat >= 0;
    const h = e.h;
    if (!h) return e.seat >= 0;
    const gy = this.ground(e.pos.x, e.pos.z);
    const kit = this.ctx.features.skydive?.canopies ?? null;
    switch (e.st) {
      case St.Flail:
      case St.Fall: {
        e.vel.y -= g * dt;
        e.vel.multiplyScalar(1 / (1 + 0.0036 * e.vel.length() * dt));
        e.pos.addScaledVector(e.vel, dt);
        if (e.st === St.Flail) {
          bodyMatrix(e.pos, e.heading + e.t * 2.4, 0.6 * Math.sin(e.t * 5), 0.8 * Math.sin(e.t * 3.3), _m);
          if (e.t > E.flailS) {
            e.st = e.pos.y - gy > 1400 ? St.Fall : St.Chute;
            e.t = 0;
            if (e.st === St.Fall) h.play('skydive', 0.4);
          }
        } else {
          bodyMatrix(e.pos, e.heading, 0.15, 0, _m);
          if (e.pos.y - gy < 1200) {
            e.st = St.Chute;
            e.t = 0;
          }
        }
        if (e.st === St.Chute) {
          e.canopy = kit ? kit.alloc(COLORS[this.ejections % COLORS.length]) : -1;
          e.deployT = 0;
          h.play('hover', 0.5);
          this.ctx.events.emit('skydive.phase', { phase: 'chute', position: e.pos, speed: e.vel.length(), who: 'formation' });
        }
        h.setMatrix(_m);
        if (e.pos.y <= gy) return this.land(e, gy);
        return true;
      }
      case St.Chute: {
        e.deployT += dt;
        const d = Math.min(1, e.deployT / 1.2);
        e.heading += e.turn * dt;
        // 14 m/s at the snap, easing to the 5.5 m/s sink; drift forward
        const want = -(E.sink + (E.chuteV - E.sink) * Math.exp(-e.deployT / 2.5));
        const rate = d < 1 ? 0.6 + 3.5 * d : 2.5;
        e.vel.y += (want - e.vel.y) * Math.min(1, dt * rate);
        e.vel.x += (Math.sin(e.heading) * 7 - e.vel.x) * Math.min(1, dt * rate * 0.6);
        e.vel.z += (Math.cos(e.heading) * 7 - e.vel.z) * Math.min(1, dt * rate * 0.6);
        e.pos.addScaledVector(e.vel, dt);
        if (kit && e.canopy >= 0) {
          canopyPose(e.pos, e.heading, e.turn * 1.6, d, e.deployT, kit.lineLen, _c, _q, _s, _m);
          kit.set(e.canopy, _c, _q, _s, d < 0.2 ? Math.max(0.1, d / 0.2) : 1);
        } else bodyMatrix(e.pos, e.heading, 0, 0, _m, true);
        h.setMatrix(_m);
        if (e.pos.y <= gy) return this.land(e, gy);
        // nobody watching a pilot drifting far away
        if (e.t > 90 && e.pos.distanceToSquared(this.ctx.engine.camera.position) > 4000 * 4000) return false;
        return true;
      }
      case St.Landed: {
        if (kit && e.canopy >= 0) {
          const k = Math.min(1, e.t / 2.2);
          _c.set(e.pos.x - Math.sin(e.heading) * (2 + 3 * k), gy + (kit.lineLen + 1.4) * (1 - k) + 0.4 * k, e.pos.z - Math.cos(e.heading) * (2 + 3 * k));
          _q.setFromAxisAngle(_v.set(Math.cos(e.heading), 0, -Math.sin(e.heading)), -1.2 * k);
          _q.premultiply(_dq.setFromAxisAngle(UP, e.heading));
          kit.set(e.canopy, _c, _q, _s.set(1 - 0.3 * k, 1 - 0.75 * k, 1), 1 - 0.8 * k);
        }
        if (e.t > 2.5 && h.clip !== 'wave') h.play('wave', 0.4);
        bodyMatrix(e.pos, e.heading, 0, 0, _m, true);
        h.setMatrix(_m);
        return e.t < 30;
      }
    }
    return true;
  }

  private land(e: Ej, gy: number): boolean {
    e.pos.y = gy;
    e.vel.set(0, 0, 0);
    const hard = e.st !== St.Chute;
    e.st = St.Landed;
    e.t = 0;
    e.h?.play(hard ? 'lieBack' : 'cheer', 0.2);
    if (hard) this.ctx.events.emit('npcHit', { position: e.pos, speed: 30 });
    return true;
  }

  private writeSeats(): void {
    const m = this.seats;
    if (!m) return;
    let any = false;
    for (let i = 0; i < CAP; i++) m.setMatrixAt(i, _zero);
    for (const e of this.list) {
      if (e.seat < 0) continue;
      m.setMatrixAt(e.seat, _m.compose(e.seatPos, e.seatQ, _one));
      any = true;
    }
    if (any || this.dirty) m.instanceMatrix.needsUpdate = true;
    this.dirty = any;
    m.visible = any;
  }

  private remove(i: number): void {
    const e = this.list[i];
    e.trail?.stop();
    e.proxy.removeFromParent();
    if (e.seat >= 0) this.used[e.seat] = 0;
    if (e.canopy >= 0) this.ctx.features.skydive?.canopies?.free(e.canopy);
    e.h?.dispose();
    this.list.splice(i, 1);
  }

  clear(): void {
    for (let i = this.list.length - 1; i >= 0; i--) this.remove(i);
    this.writeSeats();
  }

  shift(delta: THREE.Vector3): void {
    for (const e of this.list) {
      e.pos.sub(delta);
      e.seatPos.sub(delta);
    }
  }

  private ground(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** Seat point (LOCAL) of a plane visual: its cockpit eye through the root's world matrix. */
  static seatOf(visual: PlaneVisual, out: THREE.Vector3): THREE.Vector3 {
    visual.root.updateWorldMatrix(true, false);
    return out.copy(visual.cockpitEye).applyMatrix4(visual.root.matrixWorld);
  }

  /** AI: eject the pilot of a sky jet (its canopy, seat, chute). */
  ejectSky(p: SkyPlane): boolean {
    const v = p.visual;
    const seat = Eject.seatOf(v, new THREE.Vector3());
    return this.start(v, p.tracked, seat, p.vel, v.root.quaternion, false);
  }
}

/** A code-built ejection seat (feet = origin, facing +Z): pan, back, head box, side rails, the rocket pack below. */
function seatGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const box = (w: number, h: number, d: number, x: number, y: number, z: number) => {
    const g = new THREE.BoxGeometry(w, h, d);
    g.translate(x, y, z);
    parts.push(g);
  };
  box(0.5, 0.1, 0.5, 0, 0.45, 0.05); // pan
  box(0.5, 0.85, 0.1, 0, 0.9, -0.22); // back
  box(0.42, 0.3, 0.22, 0, 1.45, -0.2); // head box / chute pack
  box(0.06, 1.2, 0.08, 0.27, 0.85, -0.24); // rails
  box(0.06, 1.2, 0.08, -0.27, 0.85, -0.24);
  box(0.36, 0.3, 0.36, 0, 0.25, -0.02); // rocket pack
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  g.computeVertexNormals();
  return g;
}
