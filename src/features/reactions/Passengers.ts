import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { SkyPlane } from '../../missiles/AirTraffic';
import { REACT } from './config';

interface Torn {
  id: number;
  /** broken cabin joints already handled */
  joints: Set<string>;
  thrown: number;
  /** scheduled throws: joint index + time */
  queue: { j: number; at: number }[];
  t: number;
  plane: SkyPlane;
}

const _w = new THREE.Vector3();
const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();

/**
 * C08 · passengers of torn SKY planes (the player's own airliner is src/walk/Cabin.ts): a hit sky plane with a cabin,
 * torn open within 260 m of the camera, spills its passengers from each new cabin tear: C03 ragdolls flailing, a few
 * tenths of a second apart (≤ 7 per plane, ≤ 2 planes at once). The scream bed spikes for each tear (`spike`).
 */
export class Passengers {
  private torn: Torn[] = [];
  private done = new Set<number>();
  private scanT = 0;
  private clock = 0;
  thrown = 0;
  /** 0..1 for the scream bed, decaying; position = the last torn cabin. */
  spike = 0;
  readonly where = new THREE.Vector3();

  constructor(private ctx: GameContext) {}

  update(dt: number): void {
    this.clock += dt;
    this.spike = Math.max(0, this.spike - dt / 4);
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 0.25;
      this.scan();
    }
    for (let i = this.torn.length - 1; i >= 0; i--) {
      const t = this.torn[i];
      t.t += dt;
      const p = t.plane;
      if (p.gone || t.t > 30 || (t.thrown >= REACT.passengers.perPlane && !t.queue.length)) {
        this.torn.splice(i, 1);
        continue;
      }
      for (let k = t.queue.length - 1; k >= 0; k--) {
        if (t.queue[k].at > this.clock) continue;
        const j = t.queue[k].j;
        t.queue.splice(k, 1);
        if (t.thrown < REACT.passengers.perPlane && this.throwOne(p, j)) t.thrown++;
      }
    }
  }

  private scan(): void {
    const sky = this.ctx.skyTraffic;
    if (!sky) return;
    const cam = this.ctx.engine.camera.position;
    const R = REACT.passengers.skyR;
    const planes = sky.all();
    for (let i = 0; i < planes.length; i++) {
      const p = planes[i];
      if (!p.hit || p.gone || !p.visual.cabin || p.tracked.brokenJoints.size === 0) continue;
      if (p.pos.distanceToSquared(cam) > R * R) continue;
      let t = this.torn.find((x) => x.id === p.id) ?? null;
      if (!t) {
        if (this.done.has(p.id) || this.torn.length >= REACT.passengers.maxPlanes) continue;
        t = { id: p.id, joints: new Set(), thrown: 0, queue: [], t: 0, plane: p };
        this.torn.push(t);
        this.done.add(p.id);
        if (this.done.size > 64) this.done.clear();
      }
      this.newTears(t);
    }
  }

  /** New broken joints on a cabin section: schedule throws there. */
  private newTears(t: Torn): void {
    const v = t.plane.visual, cab = v.cabin!;
    const secs = cab.sections;
    for (let ji = 0; ji < v.joints.length; ji++) {
      const j = v.joints[ji];
      if (t.joints.has(j.id) || !t.plane.tracked.brokenJoints.has(j.id)) continue;
      t.joints.add(j.id);
      let cabin = false;
      for (const s of secs) if (s.part === j.a || s.part === j.b) cabin = true;
      if (!cabin) continue;
      const n = 2 + Math.floor(Math.random() * 3);
      for (let k = 0; k < n; k++) t.queue.push({ j: ji, at: this.clock + 0.1 + k * (0.18 + Math.random() * 0.25) });
      this.spike = Math.max(this.spike, 0.9);
      this.where.copy(t.plane.pos);
    }
  }

  /** One passenger out of joint j's tear (world position through part a's matrix, the plane's velocity + a kick). */
  private throwOne(p: SkyPlane, ji: number): boolean {
    const rd = this.ctx.ragdolls;
    if (!rd) return false;
    const v = p.visual;
    const j = v.joints[ji];
    const info = v.partByName[j.a] ?? v.partByName[j.b];
    if (!info?.object) return false;
    info.object.updateWorldMatrix(true, false);
    _w.copy(j.position).sub(info.com).applyMatrix4(info.object.matrixWorld);
    if (!Number.isFinite(_w.x + _w.y + _w.z)) return false;
    _m.extractRotation(info.object.matrixWorld);
    // out through the tear: along the break normal (either way), up a little, scattered
    const side = Math.random() < 0.5 ? 1 : -1;
    _v.copy(j.normal).multiplyScalar(side * (3 + Math.random() * 4)).applyMatrix4(_m);
    _v.x += p.vel.x + (Math.random() - 0.5) * 5;
    _v.y += p.vel.y + 1 + Math.random() * 3;
    _v.z += p.vel.z + (Math.random() - 0.5) * 5;
    const id = rd.launch({
      look: Math.random() < 0.12 ? 'crew' : 'passenger',
      seed: p.id * 37 + ji * 11 + Math.floor(Math.random() * 1000),
      from: { x: _w.x, y: _w.y - 0.9, z: _w.z, yaw: Math.random() * Math.PI * 2, clip: 'tumble', t: Math.random() },
      velocity: { x: _v.x, y: _v.y, z: _v.z },
      spin: { x: (Math.random() - 0.5) * 6, y: (Math.random() - 0.5) * 4, z: (Math.random() - 0.5) * 6 },
      source: 'plane',
      conscious: true,
    });
    if (id < 0) return false;
    this.thrown++;
    return true;
  }

  shift(delta: THREE.Vector3): void {
    this.where.sub(delta);
  }

  clear(): void {
    this.torn.length = 0;
  }
}
