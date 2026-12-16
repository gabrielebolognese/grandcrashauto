import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups, type SurfaceMaterial } from '../../core/Physics';
import type { FleetBatch, FleetVehicleHandle } from '../fleet/types';
import type { StructureSite } from '../structures/types';
import { ARENAS } from './config';
import { ARENA_SIZE, DERBY } from './gen';
import { GATE_HALF, derbyGroundGeometry } from './derbyGeo';
import { Grandstands, type ArenaFrame, type StandSpot } from './Grandstands';
import { makeSolid, type Flood } from './kit';
import type { Arena, ArenaHost } from './types';

/**
 * S06 · A demolition-derby bowl (arena-local frame, floor y = 0, the gate at +Z): a 60 m dirt ring inside a wall of
 * concrete blocks and tyres, eleven half-size bleacher sections around it (one InstancedMesh + one crowd draw, D03
 * rows like the stadium's stands), and 10 battered fleet cars ramming each other nonstop (dynamic V01 vehicles in
 * 'cruise' mode: this file steers them by setting their heading / speed setpoints each frame: the nearest rival or
 * you when you drive in, random reverse bursts, unstick). Wrecks are towed (despawned) and a fresh car rolls in
 * through the gate after `derbyRespawn` s while you are within `derbyRespawnDist`. Far away (no physics) the cars
 * stand still as instanced placeholders in a ring, so the bowl never looks empty from the air.
 */

const DEFS = ['sedan', 'wagon', 'hatch', 'muscle2', 'pickup', 'minivan', 'suv2', 'taxi'];
const PAINT = ['#c8553d', '#4f7cac', '#d8b84a', '#5b8c5a', '#8e5ea2', '#d9853b', '#9aa3ad', '#3b3f4a', '#c94f7c', '#6fb3b8'];

/** FleetVehicle fields the cruise AI reads (duck-typed: the frozen handle interface does not list them). */
type Drv = FleetVehicleHandle & { heading: number; speed: number; dead?: boolean; quaternion?: THREE.Quaternion };

interface DCar {
  i: number;
  def: string;
  hex: string;
  color: THREE.Color;
  h: Drv | null;
  /** Placeholder (no physics) slot. */
  batch: FleetBatch | null;
  slot: number;
  cruise: number;
  rev: number;
  stuck: number;
  retarget: number;
  /** Target: -1 = the player, else a car index. */
  target: number;
  wreckT: number;
  wasDead: boolean;
  /** Spawn generation (seed variety). */
  gen: number;
}

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _s = new THREE.Vector3(1, 1, 1);
const _lv = { x: 0, y: 0, z: 0 };
const _lv2 = { x: 0, y: 0, z: 0 };

export class Derby implements Arena, ArenaFrame {
  readonly kind = 'derby' as const;
  readonly key: string;
  readonly name: string;
  readonly ax: number;
  readonly ay: number;
  readonly az: number;
  readonly yaw: number;
  readonly root = new THREE.Group();
  readonly site: StructureSite;
  private readonly flood: Flood = { value: 0.45 };
  private groundMat: THREE.MeshStandardMaterial | null = null;
  private ground: THREE.Mesh | null = null;
  stands: Grandstands | null = null;
  private cars: DCar[] = [];
  private cols: RAPIER_T.Collider[] = [];
  private physOn = false;
  private physJob = false;
  /** Cars are live fleet vehicles (physics built); spawnNext walks them in one per frame. */
  private live = false;
  private spawnNext = 0;
  private hidden = false;
  private disposed = false;
  private dist = 0;
  private hitCool = 0;
  hits = 0;
  wrecked = 0;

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
    this.groundMat = makeSolid('bowl', this.flood);
    this.ground = new THREE.Mesh(derbyGroundGeometry(this.site.seed), this.groundMat);
    this.ground.name = 'derby-ground';
    this.ground.receiveShadow = true;
    this.ground.castShadow = true;
    this.root.add(this.ground);
    yield;
    // bleachers: 11 half-size sections around the ring, the gate (+Z) left open
    const run: StandSpot[] = [];
    const N = DERBY.standSections;
    const w = 2 * DERBY.standFront * Math.sin(Math.PI / N) - 0.4;
    for (let i = 1; i < N; i++) {
      const a = (i / N) * Math.PI * 2;
      run.push({ fx: Math.sin(a) * DERBY.standFront, fz: Math.cos(a) * DERBY.standFront, yaw: a, w, home: 0.5, k: 0.5 });
    }
    const q = ctx.quality.level;
    this.stands = new Grandstands(this, [run], ARENAS.derbyFans[q] ?? 1100, this.site.seed, this.flood, 0xb9b2a6, (x, z) => (Math.atan2(x, z) + Math.PI * 2) % (Math.PI * 2));
    this.stands.crowd.uniforms.uHome.value.setHex(0xff9a3c);
    this.stands.crowd.uniforms.uAway.value.setHex(0x3a6fd8);
    yield;
    let h = (this.site.seed | 0) ^ 0x51d3a7;
    const rnd = () => {
      h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
      h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
      h ^= h >>> 15;
      return (h >>> 0) / 4294967296;
    };
    const fleet = ctx.fleet;
    const avail = fleet ? DEFS.filter((d) => !!fleet.def(d)) : [];
    const n = avail.length ? ARENAS.derbyCars : 0;
    const [v0, v1] = ARENAS.derbySpeed;
    for (let i = 0; i < n; i++) {
      const hex = PAINT[(i + this.site.seed) % PAINT.length];
      this.cars.push({
        i, def: avail[(i + this.site.seed) % avail.length], hex, color: new THREE.Color(hex), h: null, batch: null, slot: -1,
        cruise: v0 + (v1 - v0) * rnd(), rev: 0, stuck: 0, retarget: rnd() * 2, target: -2, wreckT: 0, wasDead: false, gen: 0,
      });
    }
    this.showPlaceholders(true);
    if (this.hidden) this.setHidden(true);
  }

  // ─────────────────────────────── cars ───────────────────────────────
  /** Placeholder pose of car i: a loose ring facing the centre (arena-local → LOCAL matrix in _m). */
  private parkPose(i: number): void {
    const a = (i / Math.max(1, this.cars.length)) * Math.PI * 2 + 0.3;
    const r = 24 + (i % 3) * 9;
    this.toLocal(Math.sin(a) * r, 0, Math.cos(a) * r, _v);
    _q.setFromAxisAngle(UP, this.yaw + a + Math.PI + ((i * 37) % 7) * 0.12 - 0.36);
    _m.compose(_v, _q, _s);
  }

  private showPlaceholders(on: boolean): void {
    const fleet = this.host.ctx.fleet;
    for (const c of this.cars) {
      if (on && !c.h && c.slot < 0 && fleet && !this.hidden) {
        try {
          c.batch = fleet.batch(c.def);
          this.parkPose(c.i);
          c.slot = c.batch.add(_m, c.color, 2000 + c.i * 31);
        } catch {
          c.batch = null;
          c.slot = -1;
        }
      } else if (!on && c.batch && c.slot >= 0) {
        try {
          c.batch.remove(c.slot);
        } catch {
          /* fleet gone */
        }
        c.slot = -1;
      }
    }
  }

  /** Spawn car c as a live fleet vehicle: at its placeholder spot (first time) or rolling in through the gate. */
  private spawn(c: DCar, atGate: boolean): void {
    const fleet = this.host.ctx.fleet;
    if (!fleet) return;
    if (c.batch && c.slot >= 0) {
      try {
        c.batch.remove(c.slot);
      } catch {
        /* gone */
      }
      c.slot = -1;
    }
    let yaw: number;
    if (atGate) {
      this.toLocal((c.i % 3 - 1) * 3, 0.4, DERBY.floorR - 6, _v);
      yaw = this.yaw + Math.PI; // facing −Z: into the ring
    } else {
      this.parkPose(c.i);
      _v.setFromMatrixPosition(_m);
      _v.y += 0.4;
      const a = (c.i / Math.max(1, this.cars.length)) * Math.PI * 2 + 0.3;
      yaw = this.yaw + a + Math.PI;
    }
    c.gen++;
    try {
      const h = fleet.spawn(c.def, { position: { x: _v.x, y: _v.y, z: _v.z }, yaw }, { color: c.hex, ai: 'cruise', speed: atGate ? 8 : c.cruise * 0.6, seed: 2000 + c.i * 31 + c.gen * 977 }) as Drv | null;
      c.h = h;
    } catch {
      c.h = null;
    }
    c.rev = 0;
    c.stuck = 0;
    c.wreckT = 0;
    c.wasDead = false;
    c.retarget = 0.5;
  }

  private despawn(c: DCar): void {
    try {
      c.h?.despawn();
    } catch {
      /* gone */
    }
    c.h = null;
  }

  private goLive(): void {
    if (this.live) return;
    this.live = true;
    this.spawnNext = 0;
  }

  private goIdle(): void {
    if (!this.live) return;
    this.live = false;
    for (const c of this.cars) this.despawn(c);
    this.showPlaceholders(true);
  }

  private isDead(c: DCar): boolean {
    const h = c.h;
    return !h || !h.alive || !!h.dead;
  }

  /** The AI: steer each live car at its target, reverse out of jams, respawn wrecks. */
  private drive(dt: number): void {
    const host = this.host;
    const f = host.focus;
    this.toArena(f.x, f.y, f.z, _v2);
    const pr = Math.sqrt(_v2.x * _v2.x + _v2.z * _v2.z);
    const playerIn = pr < DERBY.floorR + 2 && Math.abs(_v2.y) < 4 && !(host.ctx.control?.active?.id ?? '').startsWith('plane');
    const cars = this.cars;
    for (const c of cars) {
      const h = c.h;
      if (!h) continue;
      if (this.isDead(c)) {
        if (!c.wasDead) {
          c.wasDead = true;
          this.wrecked++;
          this.stands?.cheer(1);
          host.sound?.cheer(0.9, h.position);
        }
        c.wreckT += dt;
        if (c.wreckT > ARENAS.derbyRespawn && this.dist < ARENAS.derbyRespawnDist) {
          this.despawn(c);
          this.spawn(c, true);
        }
        continue;
      }
      const p = h.position;
      const q = h.quaternion;
      const yaw = q ? Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.x * q.x)) : h.heading;
      const b = h.body;
      let sp = 0;
      if (b) {
        const lv = b.linvel(_lv);
        sp = Math.sqrt(lv.x * lv.x + lv.z * lv.z);
      }
      // reverse burst (random, or unsticking from a jam)
      if (c.rev > 0) {
        c.rev -= dt;
        h.heading = yaw;
        h.speed = -7;
        continue;
      }
      if (sp < 1.2 && h.speed > 0) c.stuck += dt;
      else c.stuck = Math.max(0, c.stuck - dt);
      if (c.stuck > 1.4 || Math.random() < ARENAS.derbyReverse * dt) {
        c.rev = 0.9 + Math.random() * 1.1;
        c.stuck = 0;
        continue;
      }
      // pick a victim every 2–4 s: you (when you are in the ring) or the nearest rival
      c.retarget -= dt;
      if (c.retarget <= 0 || (c.target >= 0 && this.isDead(cars[c.target])) || (c.target === -1 && !playerIn)) {
        c.retarget = 2 + Math.random() * 2;
        if (playerIn && Math.random() < 0.45) c.target = -1;
        else {
          let best = -2, bd = Infinity;
          for (const o of cars) {
            if (o === c || !o.h || this.isDead(o)) continue;
            const d = o.h.position.distanceToSquared(p) * (0.6 + Math.random() * 0.8);
            if (d < bd) {
              bd = d;
              best = o.i;
            }
          }
          c.target = best;
        }
      }
      let tx: number, tz: number;
      if (c.target === -1) {
        tx = f.x;
        tz = f.z;
      } else if (c.target >= 0 && cars[c.target].h) {
        const tp = cars[c.target].h!.position;
        tx = tp.x;
        tz = tp.z;
      } else {
        this.toLocal(0, 0, 0, _v);
        tx = _v.x;
        tz = _v.z;
      }
      // near the wall: aim back at the middle
      this.toArena(p.x, p.y, p.z, _v);
      if (_v.x * _v.x + _v.z * _v.z > (DERBY.floorR - 9) * (DERBY.floorR - 9)) {
        this.toLocal(0, 0, 0, _v);
        tx = (tx + _v.x * 2) / 3;
        tz = (tz + _v.z * 2) / 3;
      }
      h.heading = Math.atan2(tx - p.x, tz - p.z);
      h.speed = c.cruise;
    }
    // collisions the crowd sees: two cars closing fast at contact range
    this.hitCool -= dt;
    if (this.hitCool > 0) return;
    for (let i = 0; i < cars.length; i++) {
      const a = cars[i].h;
      if (!a?.body || this.isDead(cars[i])) continue;
      for (let j = i + 1; j < cars.length; j++) {
        const bb = cars[j].h;
        if (!bb?.body || this.isDead(cars[j])) continue;
        const dx = bb.position.x - a.position.x, dz = bb.position.z - a.position.z;
        const d2 = dx * dx + dz * dz;
        if (d2 > 30) continue;
        const va = a.body.linvel(_lv), vb = bb.body.linvel(_lv2);
        const d = Math.sqrt(d2) || 1;
        const closing = ((va.x - vb.x) * dx + (va.z - vb.z) * dz) / d;
        if (closing > 7) {
          this.hits++;
          this.hitCool = 0.6;
          const lvl = Math.min(1, closing / 18);
          this.stands?.cheer(0.4 + 0.5 * lvl);
          if (this.dist < 400) host.sound?.cheer(0.3 + 0.5 * lvl, a.position);
          return;
        }
      }
    }
  }

  // ─────────────────────────────── Arena ───────────────────────────────
  state(): string {
    let alive = 0;
    for (const c of this.cars) if (c.h ? !this.isDead(c) : true) alive++;
    const st = this.stands?.broken() ?? 0;
    return `${this.live ? 'derby on' : 'cars in the ring'} · ${alive}/${this.cars.length} running · ${this.hits} big hits · ${this.wrecked} wrecked${st ? ` · ${st} bleachers down` : ''}`;
  }

  aim(part: string): { x: number; y: number; z: number; name: string } | null {
    const o = this.host.ctx.origin.offset;
    if (part === 'grandstand' || part === 'stand') {
      this.toLocal(0, 8, -DERBY.standFront - 8, _v);
      return { x: _v.x + o.x, y: _v.y, z: _v.z + o.z, name: `${this.name} bleachers` };
    }
    this.toLocal(0, 0, 0, _v);
    return { x: _v.x + o.x, y: _v.y, z: _v.z + o.z, name: `${this.name} ring` };
  }

  onHit(pos: THREE.Vector3, radius: number, impulse: number, kind: string): void {
    if (this.hidden || !this.stands) return;
    const a = this.toArena(pos.x, pos.y, pos.z, _v);
    const S = ARENA_SIZE.derby;
    if (Math.abs(a.x) > S.hx + radius + 10 || Math.abs(a.z) > S.hz + radius + 10 || a.y > 50 + radius) return;
    const big = kind === 'explosion' || kind === 'impact' || kind === 'crush';
    this.stands.hit(a.x, a.y, a.z, radius, impulse, big, pos);
    if (big && radius > 3 && Math.sqrt(a.x * a.x + a.z * a.z) < DERBY.floorR + radius) this.stands.cheer(1);
  }

  restore(): void {
    this.stands?.restore();
    if (this.live) {
      // tow every wreck and roll in fresh cars
      for (const c of this.cars) {
        if (c.h && this.isDead(c)) {
          this.despawn(c);
          this.spawn(c, true);
        }
      }
    }
    this.hits = 0;
    this.wrecked = 0;
  }

  setHidden(on: boolean): void {
    this.hidden = on;
    this.root.visible = !on;
    if (on) {
      this.goIdle();
      this.showPlaceholders(false);
      this.dropPhysics();
    } else this.showPlaceholders(true);
  }

  update(dt: number): void {
    if (this.disposed || !this.stands) return;
    const f = this.host.focus;
    const dx = f.x - this.root.position.x, dz = f.z - this.root.position.z;
    this.dist = Math.sqrt(dx * dx + dz * dz);
    if (this.hidden) return;
    const R = ARENA_SIZE.derby.hx + ARENAS.physRadius;
    if (!this.physOn && this.dist < R) this.buildPhysics();
    else if (this.physOn && this.dist > R + ARENAS.physHysteresis) this.dropPhysics();
    // physics ready → the cars come alive one per frame
    if (this.physOn && !this.physJob && !this.live) this.goLive();
    if (this.live && this.spawnNext < this.cars.length) {
      this.spawn(this.cars[this.spawnNext], false);
      this.spawnNext++;
    }
    this.stands.update(dt);
    this.stands.crowd.mesh.visible = this.dist < 1500;
    if (this.live) {
      this.drive(dt);
    }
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
    if (!w) return;
    const box = (x: number, y: number, z: number, yaw: number, hx: number, hy: number, hz: number, kind: 'building' | 'road' | 'staticProp', mat: SurfaceMaterial): void => {
      this.toLocal(x, y, z, _v);
      _q.setFromAxisAngle(UP, this.yaw + yaw);
      try {
        const c = w.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(_v.x, _v.y, _v.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(kind === 'road' ? 0.9 : 0.5).setRestitution(kind === 'staticProp' ? 0.3 : 0).setCollisionGroups(groups(G.WORLD, G.ALL)));
        ctx.physics.tag(c, { kind, material: mat });
        this.cols.push(c);
      } catch {
        /* world gone */
      }
    };
    const S = ARENA_SIZE.derby;
    box(0, -0.5, 0, 0, S.hx + 10, 0.5, S.hz + 10, 'road', 'dirt');
    yield;
    // the ring wall (matches derbyGeo: 48 blocks, the gate open)
    const W = DERBY.wallR, n = 48;
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2 + Math.PI / n;
      const d = Math.atan2(Math.sin(a), Math.cos(a));
      if (Math.abs(d) < GATE_HALF + Math.PI / n) continue;
      const half = (Math.PI * W) / n + 0.05;
      box(Math.sin(a) * W, 0.8, Math.cos(a) * W, a, half, 0.8, 0.45, 'staticProp', 'concrete');
    }
    yield;
    this.stands?.buildColliders();
  }

  private dropPhysics(): void {
    if (!this.physOn) return;
    this.goIdle();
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
    let running = 0;
    for (const c of this.cars) if (c.h && !this.isDead(c)) running++;
    return {
      cars: this.cars.length,
      live: this.live,
      running,
      hits: this.hits,
      wrecked: this.wrecked,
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
    for (const c of this.cars) this.despawn(c);
    this.showPlaceholders(false);
    this.cars.length = 0;
    this.stands?.dispose();
    this.stands = null;
    this.ground?.geometry.dispose();
    this.groundMat?.dispose();
    this.root.removeFromParent();
  }
}
