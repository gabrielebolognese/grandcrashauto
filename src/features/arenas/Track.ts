import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import type { StructureSite } from '../structures/types';
import { ARENAS } from './config';
import { ARENA_SIZE, TRACK, trackPath, type TrackPath } from './gen';
import { Grandstands, type ArenaFrame, type StandSpot } from './Grandstands';
import { makeSolid, type Flood } from './kit';
import { Race } from './Race';
import { trackGroundGeometry } from './trackGeo';
import type { Arena, ArenaHost } from './types';

/**
 * S06 · A racetrack (arena-local frame: the main straight along +X at z = 150, the gate behind the main grandstand at
 * +Z; floor y = 0). Draws: the ground (one merged mesh), the two 300 m grandstands (one InstancedMesh) + their fans
 * (one card draw) = 3 + the race cars (fleet batches). The grandstands are D03 rows like the stadium's stands.
 */

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();

export class Track implements Arena, ArenaFrame {
  readonly kind = 'track' as const;
  readonly key: string;
  readonly name: string;
  readonly ax: number;
  readonly ay: number;
  readonly az: number;
  readonly yaw: number;
  readonly root = new THREE.Group();
  readonly site: StructureSite;
  private readonly flood: Flood = { value: 0.3 };
  private groundMat: THREE.MeshStandardMaterial | null = null;
  private ground: THREE.Mesh | null = null;
  stands: Grandstands | null = null;
  race: Race | null = null;
  private path: TrackPath | null = null;
  private cols: RAPIER_T.Collider[] = [];
  private physOn = false;
  private physJob = false;
  private hidden = false;
  private disposed = false;
  private dist = 0;
  private piledSeen = 0;

  constructor(readonly host: ArenaHost, site: StructureSite) {
    this.site = site;
    this.key = site.key;
    this.name = site.name;
    this.ax = site.ax;
    this.ay = site.ay;
    this.az = site.az;
    this.yaw = site.yaw;
    const o = host.ctx.origin.offset;
    this.root.name = `arena-${site.key}`;
    this.root.userData.perfOwner = 'arenas';
    this.root.position.set(site.ax - o.x, site.ay, site.az - o.z);
    this.root.rotation.y = site.yaw;
    this.root.updateMatrixWorld(true);
  }

  toLocal(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const p = this.root.position, c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    return out.set(p.x + x * c + z * s, p.y + y, p.z - x * s + z * c);
  }

  toArena(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const p = this.root.position, c = Math.cos(this.yaw), s = Math.sin(this.yaw);
    const dx = x - p.x, dz = z - p.z;
    return out.set(dx * c - dz * s, y - p.y, dx * s + dz * c);
  }

  *build(): Generator<void, void, void> {
    const ctx = this.host.ctx;
    const A = ARENAS;
    this.path = trackPath(222, A.latG, A.accel, A.brake);
    yield;
    this.groundMat = makeSolid('bowl', this.flood);
    this.ground = new THREE.Mesh(trackGroundGeometry(this.path, this.site.seed), this.groundMat);
    this.ground.name = 'track-ground';
    this.ground.receiveShadow = true;
    this.ground.castShadow = true;
    this.ground.frustumCulled = false;
    this.root.add(this.ground);
    yield;
    // two grandstands of 20 sections (15 m each): the main one facing the start line, the other the back straight
    const runA: StandSpot[] = [], runB: StandSpot[] = [];
    const nA = 20, nB = 20;
    const wA = (TRACK.standA.x1 - TRACK.standA.x0) / nA, wB = (TRACK.standB.x1 - TRACK.standB.x0) / nB;
    for (let i = 0; i < nA; i++) runA.push({ fx: TRACK.standA.x0 + wA * (i + 0.5), fz: TRACK.standA.z, yaw: 0, w: wA, home: 0.5 });
    for (let i = 0; i < nB; i++) runB.push({ fx: TRACK.standB.x1 - wB * (i + 0.5), fz: TRACK.standB.z, yaw: Math.PI, w: wB, home: 0.5 });
    const q = ctx.quality.level;
    const seat = [0xff7a6b, 0x5cc8d6, 0xb8a6e8, 0xffe39a][this.site.seed % 4];
    this.stands = new Grandstands(this, [runA, runB], A.trackFans[q] ?? 3500, this.site.seed, this.flood, seat, (x) => (((x / 38) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2));
    this.stands.crowd.uniforms.uHome.value.setHex(0xffd84a);
    this.stands.crowd.uniforms.uAway.value.setHex(0xff5a4e);
    yield;
    const n = A.raceCars[q] ?? 10;
    this.race = new Race(this, this.path, n, this.site.seed);
    if (this.hidden) this.setHidden(true);
  }

  state(): string {
    const r = this.race;
    if (!r) return 'building';
    const wrecked = r.cars.length - r.racing;
    const st = this.stands?.broken() ?? 0;
    return `race lap ${r.leaderLap} · ${r.racing} cars racing${wrecked ? ` · ${wrecked} wrecked` : ''}${st ? ` · ${st} grandstand sections down` : ''}`;
  }

  aim(part: string): { x: number; y: number; z: number; name: string } | null {
    const o = this.host.ctx.origin.offset;
    const abs = (x: number, y: number, z: number, name: string) => {
      this.toLocal(x, y, z, _v);
      return { x: _v.x + o.x, y: _v.y, z: _v.z + o.z, name };
    };
    if (part === 'grandstand' || part === 'stand') return abs(0, 14, TRACK.standA.z + 18, `${this.name} main grandstand`);
    return abs(0, 0, 150, `${this.name} start line`);
  }

  onHit(pos: THREE.Vector3, radius: number, impulse: number, kind: string): void {
    if (this.hidden || !this.race) return;
    const a = this.toArena(pos.x, pos.y, pos.z, _v);
    const S = ARENA_SIZE.track;
    if (Math.abs(a.x) > S.hx + radius + 20 || Math.abs(a.z) > S.hz + radius + 20 || a.y > 80 + radius) return;
    const big = kind === 'explosion' || kind === 'impact' || kind === 'crush';
    this.stands?.hit(a.x, a.y, a.z, radius, impulse, big, pos);
    if (big && radius > 2) this.race.blast(pos, radius, Math.max(6, impulse));
  }

  restore(): void {
    this.stands?.restore();
    this.race?.refill();
    this.piledSeen = this.race?.piled ?? 0;
  }

  setHidden(on: boolean): void {
    this.hidden = on;
    this.root.visible = !on;
    this.race?.setVisible(!on);
    if (on) this.dropPhysics();
  }

  update(dt: number): void {
    if (this.disposed || !this.race) return;
    const host = this.host;
    const f = host.focus;
    const dx = f.x - this.root.position.x, dz = f.z - this.root.position.z;
    this.dist = Math.sqrt(dx * dx + dz * dz);
    if (this.hidden) return;
    const R = ARENA_SIZE.track.hx + ARENAS.physRadius;
    if (!this.physOn && this.dist < R) this.buildPhysics();
    else if (this.physOn && this.dist > R + ARENAS.physHysteresis) this.dropPhysics();
    this.stands?.update(dt);
    if (this.stands) this.stands.crowd.mesh.visible = this.dist < 2000;
    this.race.update(dt, f, host.focusVel, this.root.position.y);
    // a car just piled in: the grandstands jump up
    if (this.race.piled > this.piledSeen) {
      const n = this.race.piled - this.piledSeen;
      this.stands?.cheer(Math.min(1, 0.5 + 0.15 * n));
      if (this.dist < 900) host.sound?.cheer(Math.min(1, 0.4 + 0.15 * n), this.root.position);
      if (n >= 3) host.moment('🏁 PILE-UP AT 200 KM/H', 0.5, host.focus);
    }
    this.piledSeen = this.race.piled;
  }

  /** The nearest racing car to a LOCAL point (ArenaSystem voices one engine for every track). */
  engine(p: THREE.Vector3, out: { d: number; v: number; closing: number }): void {
    if (this.hidden || !this.race) {
      out.d = Infinity;
      return;
    }
    this.race.nearest(p, out);
  }

  // ─────────────────────────────── physics ───────────────────────────────
  private buildPhysics(): void {
    if (this.physJob || this.physOn) return;
    this.physOn = true;
    this.physJob = true;
    const job = this.physicsJob();
    this.host.ctx.tasks.enqueue(`arenas.phys.${this.key}`, () => {
      if (this.disposed || !this.physOn) {
        this.physJob = false;
        return true;
      }
      const r = job.next();
      if (r.done) this.physJob = false;
      return !!r.done;
    });
  }

  private *physicsJob(): Generator<void, void, void> {
    const ctx = this.host.ctx;
    const w = ctx.physics?.world;
    const P = this.path;
    if (!w || !P) return;
    const box = (x: number, y: number, z: number, yaw: number, hx: number, hy: number, hz: number, kind: 'building' | 'road' | 'staticProp', mat: 'concrete' | 'asphalt' | 'metal'): void => {
      this.toLocal(x, y, z, _v);
      _q.setFromAxisAngle(UP, this.yaw + yaw);
      try {
        const c = w.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(kind === 'road' ? 1 : 0.6).setCollisionGroups(groups(G.WORLD, G.ALL)));
        ctx.physics.tag(c, { kind, material: mat });
        this.cols.push(c);
      } catch {
        /* world gone */
      }
    };
    const S = ARENA_SIZE.track;
    box(0, -0.5, 0, 0, S.hx + 10, 0.5, S.hz + 10, 'road', 'asphalt');
    const pit = TRACK.pit;
    box((pit.x0 + pit.x1) / 2, 4.5, (pit.z0 + pit.z1) / 2, 0, (pit.x1 - pit.x0) / 2, 4.5, (pit.z1 - pit.z0) / 2, 'building', 'concrete');
    box(0, 11, (pit.z0 + pit.z1) / 2, 0, 14, 11, (pit.z1 - pit.z0) / 2 - 2, 'building', 'concrete');
    yield;
    this.stands?.buildColliders();
    yield;
    // Armco: one cuboid per 24 m a side
    let n = 0;
    const step = Math.max(1, Math.round(24 / P.ds));
    for (let k = 0; k < P.n; k += step) {
      const j = Math.min(P.n - 1, k + step);
      const yaw = P.yaw[k];
      const lx = Math.cos(yaw), lz = -Math.sin(yaw);
      const len = Math.max(2, (j - k) * P.ds) / 2 + 0.6;
      const mx = (P.x[k] + P.x[j]) / 2, mz = (P.z[k] + P.z[j]) / 2;
      for (const side of [-1, 1]) {
        box(mx + lx * side * TRACK.barrier, 0.55, mz + lz * side * TRACK.barrier, yaw, 0.25, 0.55, len, 'staticProp', 'metal');
      }
      if (++n % 20 === 0) yield;
    }
  }

  private dropPhysics(): void {
    if (!this.physOn) return;
    this.physOn = false;
    const ph = this.host.ctx.physics;
    for (const c of this.cols) {
      try {
        ph.removeCollider(c);
      } catch {
        /* gone */
      }
    }
    this.cols.length = 0;
    this.stands?.dropColliders();
  }

  stats(): Record<string, number | string | boolean> {
    return {
      cars: this.race?.cars.length ?? 0,
      racing: this.race?.racing ?? 0,
      lap: this.race?.leaderLap ?? 0,
      piled: this.race?.piled ?? 0,
      fans: this.stands?.crowd.count ?? 0,
      thrown: this.stands?.launched ?? 0,
      sectionsDown: this.stands?.broken() ?? 0,
      colliders: this.cols.length + (this.stands?.colliders ?? 0),
      dist: Math.round(this.dist),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.dropPhysics();
    this.host.ctx.tasks.cancel(`arenas.phys.${this.key}`);
    this.race?.dispose();
    this.race = null;
    this.stands?.dispose();
    this.stands = null;
    this.ground?.geometry.dispose();
    this.groundMat?.dispose();
    this.root.removeFromParent();
  }
}
