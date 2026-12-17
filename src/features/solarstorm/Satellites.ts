import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { GameContext } from '../../game/contracts';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { InstancedPool } from '../../core/InstancedPool';
import { libMaterial } from '../../core/materials';
import { CELL, RAMP } from '../../fx/textures';
import { fxKit, groundAt, waterAt } from '../meteors/util';
import { SS } from './config';
import { impactSound, reentryRoar, sonicBoom } from './sound';
import type { Streaks } from './Streaks';

/**
 * T4-N05 · Falling satellites: a fireball streak entering at 25° from the west (Streaks, shared draw), breaking into
 * 2–5 glowing fragments at 30 km, a sonic boom that arrives late. Landings within 3 km of the player are real: F01
 * small blast + D04 crater + a fuel fire + a tumbling wreck body (InstancedPool 'solarstorm', tracked by the physics
 * budget) and two solar wings that flutter down (drag-heavy bodies wobbling sideways). Far landings: a flash, dust and
 * the boom. Paths are ABSOLUTE (origin-shift free); bodies are core's.
 */

const MAXF = 5;
const UP = new THREE.Vector3(0, 1, 0);

interface Sat {
  on: boolean;
  t: number;
  T: number;
  sx: number;
  sy: number;
  sz: number;
  ex: number;
  ey: number;
  ez: number;
  px: number;
  pz: number;
  frags: number;
  sBreak: number;
  lat: Float64Array;
  lag: Float64Array;
  landed: Uint8Array;
  boomed: boolean;
  roared: boolean;
  near: boolean;
  size: number;
}

interface Wreck {
  body: RAPIER_T.RigidBody | null;
  slot: number;
  wing: boolean;
  ph: number;
  age: number;
}

const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);
const _m = new THREE.Matrix4();
const _v = new THREE.Vector3();
const _bt = new THREE.Vector3();
const _hd = new THREE.Vector3();
const _tl = new THREE.Vector3();
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rt = { x: 0, y: 0, z: 0 };

const rr = (a: number, b: number): number => a + Math.random() * (b - a);
/** Path fraction at time fraction u: fast high up, ~875 m/s at the end. */
const S = (u: number): number => (u <= 0 ? 0 : u >= 1 ? 1 : u * (2 - u) * 0.85 + u * 0.15);

function box(w: number, h: number, d: number, color: number, x = 0, y = 0, z = 0): THREE.BufferGeometry {
  const g = new THREE.BoxGeometry(w, h, d).toNonIndexed();
  g.translate(x, y, z);
  const c = new THREE.Color(color);
  const n = g.attributes.position.count;
  const a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    a[i * 3] = c.r;
    a[i * 3 + 1] = c.g;
    a[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(a, 3));
  g.deleteAttribute('uv');
  return g;
}

export class Satellites {
  readonly sats: Sat[] = [];
  private readonly wrecks: Wreck[] = [];
  private pool: InstancedPool | null = null;
  private panels: InstancedPool | null = null;
  readonly stats = { fallen: 0, landedNear: 0, fragments: 0, wrecks: 0 };

  constructor(private readonly ctx: GameContext) {
    for (let i = 0; i < 16; i++)
      this.sats.push({
        on: false, t: 0, T: 1, sx: 0, sy: 0, sz: 0, ex: 0, ey: 0, ez: 0, px: 0, pz: 0, frags: 1, sBreak: 1,
        lat: new Float64Array(MAXF), lag: new Float64Array(MAXF), landed: new Uint8Array(MAXF), boomed: false, roared: false, near: false, size: 1,
      });
  }

  /** Lazy: the wreck + panel pools (built on the first landing near the player, warmed at init). */
  init(): void {
    const ctx = this.ctx;
    const mat = libMaterial('vc.flat', ctx);
    const bus = mergeGeometries([
      box(2, 2, 3, 0xd8a640),
      box(1.6, 0.25, 1.6, 0xe8e8ec, 0, 1.15, 0.2),
      box(0.12, 1.6, 0.12, 0x9a9aa4, 0, 1.9, -0.6),
      box(0.5, 0.5, 0.5, 0x2a2a30, 0, 0, 1.7),
      box(2.6, 0.12, 0.8, 0x34406e, 0, 0.3, -1.2),
    ]);
    const panel = mergeGeometries([box(6, 0.1, 2.2, 0x2a3a7a), box(6.1, 0.14, 0.12, 0xc8a050, 0, 0, 1.1), box(6.1, 0.14, 0.12, 0xc8a050, 0, 0, -1.1)]);
    if (!bus || !panel) return;
    const cap = SS.maxSats + 2;
    this.pool = new InstancedPool({ owner: 'solarstorm', name: 'solarstorm.sat', geometry: bus, material: mat, capacity: cap, castShadow: true, maxDistance: 2500, ctx });
    this.panels = new InstancedPool({ owner: 'solarstorm', name: 'solarstorm.panels', geometry: panel, material: mat, capacity: cap * 2, castShadow: true, maxDistance: 2500, ctx });
    this.pool.object.userData.owner = 'solarstorm';
    this.panels.object.userData.owner = 'solarstorm';
    ctx.engine.scene.add(this.pool.object, this.panels.object);
  }

  /** A satellite comes down on an ABSOLUTE ground point (x, z). size 1 = a bus-sized one. Report text. */
  drop(ax: number, az: number, size = 1, flightS = SS.satFlightS): string {
    let s = this.sats.find((q) => !q.on);
    if (!s) {
      // the oldest gives way
      s = this.sats[0];
      for (const q of this.sats) if (q.t / q.T > s.t / s.T) s = q;
    }
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const gy = groundAt(ctx, ax - off.x, az - off.z);
    const w = waterAt(ctx, ax - off.x, az - off.z);
    const ey = w !== null ? Math.max(gy, w) : gy;
    // from the west (±20°), 25° down
    const az0 = (-90 + rr(-20, 20)) * (Math.PI / 180);
    const dx = Math.sin(az0), dz = -Math.cos(az0);
    const H = 55000;
    const D = H / Math.tan((SS.satEntryDeg * Math.PI) / 180);
    s.on = true;
    s.t = 0;
    s.T = Math.max(4, flightS) * rr(0.9, 1.15);
    s.sx = ax + dx * D;
    s.sz = az + dz * D;
    s.sy = ey + H;
    s.ex = ax;
    s.ey = ey;
    s.ez = az;
    s.px = -dz;
    s.pz = dx;
    s.frags = 2 + Math.floor(Math.random() * 4);
    s.sBreak = (H - 30000) / H;
    s.size = size;
    s.boomed = false;
    s.roared = false;
    s.lat[0] = 0;
    s.lag[0] = 0;
    for (let k = 1; k < MAXF; k++) {
      s.lat[k] = rr(-1, 1) * rr(150, 700) * size;
      s.lag[k] = rr(-0.02, 0.06);
    }
    s.landed.fill(0);
    this.stats.fallen++;
    this.stats.fragments += s.frags - 1;
    return `ok: a satellite re-enters from the west (${s.frags} fragments, lands in ~${Math.round(s.T)} s)`;
  }

  /** Per frame (game dt): fly, streak, boom, land. */
  update(dt: number, streaks: Streaks, me: THREE.Vector3 | null): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    for (const s of this.sats) {
      if (!s.on) continue;
      s.t += dt;
      const u = s.t / s.T;
      const L = Math.sqrt((s.ex - s.sx) ** 2 + (s.ey - s.sy) ** 2 + (s.ez - s.sz) ** 2);
      const dxn = (s.ex - s.sx) / L, dyn = (s.ey - s.sy) / L, dzn = (s.ez - s.sz) / L;
      let alive = 0;
      for (let k = 0; k < s.frags; k++) {
        if (s.landed[k]) continue;
        const sk = S(u - s.lag[k]);
        if (k > 0 && S(u) < s.sBreak) continue; // still one piece
        alive++;
        const after = Math.max(0, sk - s.sBreak) / Math.max(1e-3, 1 - s.sBreak);
        const lat = s.lat[k] * after;
        const x = s.sx + (s.ex - s.sx) * sk + s.px * lat;
        const y = s.sy + (s.ey - s.sy) * sk;
        const z = s.sz + (s.ez - s.sz) * sk + s.pz * lat;
        const lx = x - off.x, lz = z - off.z;
        // speed for the tail length (dS/du × L / T)
        const ds = Math.max(0.15, 2 * 0.85 * (1 - Math.min(1, u)) + 0.15);
        const v = (ds * L) / s.T;
        const camD = Math.sqrt((cam.x - lx) ** 2 + (cam.y - y) ** 2 + (cam.z - lz) ** 2);
        const frag = k > 0 ? 0.55 : 1;
        const width = Math.max(4 * s.size * frag, camD * 0.0032 * frag);
        const len = Math.min(9000, 200 + v * 0.6) * frag * (0.6 + 0.4 * Math.min(1, y / 20000));
        const heat = Math.min(1.6, 0.5 + v / 3000) * (y < 3000 ? 0.6 + 0.4 * (y / 3000) : 1);
        _hd.set(lx, y, lz);
        _tl.set(lx - dxn * len, y - dyn * len, lz - dzn * len);
        streaks.add(_hd.x, _hd.y, _hd.z, _tl.x, _tl.y, _tl.z, width, heat);
        // smoke / ember trail low down near the camera (fx pools, 0 draws)
        if (y < 9000 && camD < 9000 && Math.random() < 0.5) this.trail(lx, y, lz, frag);
        if (k === 0 && !s.boomed && y < 25000) {
          s.boomed = true;
          _p.set(lx, y, lz);
          sonicBoom(ctx, _p, s.size);
        }
        if (k === 0 && !s.roared && y < 8000 && camD < 9000) {
          s.roared = true;
          _p.set(lx, y, lz);
          reentryRoar(ctx, _p, s.size);
        }
        if (sk >= 1) {
          s.landed[k] = 1;
          this.land(s, k, x, z, dxn, dzn, v, me);
        }
      }
      if (alive === 0 && u > 0.5) s.on = false;
    }
    this.syncWrecks();
  }

  private trail(x: number, y: number, z: number, k: number): void {
    const kit = fxKit(this.ctx);
    if (!kit) return;
    const s = kit.s;
    s.reset();
    s.x = x;
    s.y = y;
    s.z = z;
    s.life = rr(4, 8);
    s.size0 = 6 * k;
    s.size1 = 40 * k;
    s.cell = CELL.SMOKE_B;
    s.ramp = RAMP.FIRE_SMOKE;
    s.tint(0.6, 0.55, 0.5, 0.6);
    kit.main.emit(s, kit.time);
  }

  /** A piece reaches the ground at ABSOLUTE (x, z). */
  private land(s: Sat, k: number, ax: number, az: number, dx: number, dz: number, v: number, me: THREE.Vector3 | null): void {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const lx = ax - off.x, lz = az - off.z;
    const gy = groundAt(ctx, lx, lz);
    const w = waterAt(ctx, lx, lz);
    const onWater = w !== null && w > gy;
    const y = onWater ? (w as number) : gy;
    _p.set(lx, y, lz);
    const dMe = me ? Math.sqrt((me.x - lx) ** 2 + (me.z - lz) ** 2) : 1e9;
    impactSound(ctx, _p, k === 0 ? s.size : 0.5);
    if (dMe > SS.satNear) {
      // far: a flash on the horizon and a dust plume
      if (dMe < 25000) {
        const kit = fxKit(ctx);
        if (kit) {
          const sp = kit.s;
          sp.reset();
          sp.x = lx;
          sp.y = y + 20;
          sp.z = lz;
          sp.life = 0.8;
          sp.size0 = 60;
          sp.size1 = 140;
          sp.cell = CELL.GLOW;
          sp.ramp = RAMP.FLASH;
          sp.tint(1, 0.8, 0.5, 1);
          kit.glow.emit(sp, kit.time);
          ctx.fx.dust(_p, k === 0 ? 8 : 4, 0xb8a88c);
        }
      }
      return;
    }
    const kit = fxKit(ctx);
    if (onWater) {
      ctx.fx.splash?.({ position: _p.clone(), velocity: _v.set(dx * v * 0.2, -v * 0.3, dz * v * 0.2).clone(), size: k === 0 ? 10 : 4 });
      return;
    }
    _bt.set(lx, y + 1, lz);
    if (ctx.fx.blast) {
      try {
        ctx.fx.blast({ position: _bt, tier: 'small', radius: k === 0 ? 14 : 7, normal: UP, source: 'solarstorm.sat' });
      } catch (err) {
        reportError('[solarstorm] blast', err);
      }
    } else ctx.fx.explosion(_bt, k === 0 ? 1.4 : 0.8);
    try {
      ctx.features.craters?.add({ position: _p, radius: k === 0 ? 6 : 3, kind: 'crater', fire: k === 0, source: 'solarstorm.sat' });
    } catch {
      /* no D04 */
    }
    if (k !== 0) return;
    this.stats.landedNear++;
    ctx.fx.fuelFire?.({ position: _p.clone(), size: 4, duration: 45, onWater: false });
    if (kit) for (let i = 0; i < 10; i++) {
      const sp = kit.s;
      sp.reset();
      sp.x = lx;
      sp.y = y + 1;
      sp.z = lz;
      sp.vx = rr(-12, 12) + dx * 10;
      sp.vy = rr(6, 20);
      sp.vz = rr(-12, 12) + dz * 10;
      sp.ay = -9.8;
      sp.life = rr(1, 2.5);
      sp.size0 = 0.5;
      sp.size1 = 0.2;
      sp.cell = CELL.SPARK;
      sp.ramp = RAMP.EMBER;
      kit.glow.emit(sp, kit.time);
    }
    // the wreck tumbles on, the wings flutter down behind it
    this.spawnWreck(lx, y + 2, lz, dx * 22, 7, dz * 22, false);
    for (let i = 0; i < 2; i++) this.spawnWreck(lx + s.px * (i ? 30 : -30) - dx * 60, y + rr(90, 150), lz + s.pz * (i ? 30 : -30) - dz * 60, dx * 6, -3, dz * 6, true);
  }

  private spawnWreck(x: number, y: number, z: number, vx: number, vy: number, vz: number, wing: boolean): void {
    const ctx = this.ctx;
    if (!this.pool) this.init();
    const pool = wing ? this.panels : this.pool;
    if (!pool) return;
    // cap: the oldest of the kind goes
    const same = this.wrecks.filter((w) => w.wing === wing);
    const cap = wing ? SS.maxSats * 2 : SS.maxSats;
    if (same.length >= cap) this.removeWreck(same[0]);
    try {
      const world = ctx.physics.world;
      const desc = RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(x, y, z)
        .setLinvel(vx, vy, vz)
        .setAngvel({ x: rr(-3, 3), y: rr(-2, 2), z: rr(-3, 3) })
        .setLinearDamping(wing ? 1.6 : 0.1)
        .setAngularDamping(wing ? 0.6 : 0.2)
        .setCcdEnabled(!wing);
      const body = world.createRigidBody(desc);
      const cd = wing ? RAPIER.ColliderDesc.cuboid(3, 0.05, 1.1).setDensity(60) : RAPIER.ColliderDesc.cuboid(1, 1, 1.5).setDensity(220);
      const col = world.createCollider(
        cd.setFriction(0.7).setRestitution(0.15).setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.DEBRIS | G.PLANE | G.NPC)),
        body,
      );
      ctx.physics.tag(col, { kind: 'debris', material: 'metal' });
      _m.compose(_p.set(x, y, z), _q.identity(), _s.set(1, 1, 1));
      const slot = pool.add(_m);
      const w: Wreck = { body, slot, wing, ph: Math.random() * 10, age: 0 };
      this.wrecks.push(w);
      this.stats.wrecks = this.wrecks.length;
      ctx.physicsBudget.track(body, {
        owner: 'solarstorm',
        priority: 1,
        onRemove: () => {
          w.body = null;
          if (w.slot >= 0) pool.remove(w.slot);
          w.slot = -1;
          const i = this.wrecks.indexOf(w);
          if (i >= 0) this.wrecks.splice(i, 1);
        },
      });
    } catch (err) {
      reportError('[solarstorm] wreck', err);
    }
  }

  private removeWreck(w: Wreck): void {
    const pool = w.wing ? this.panels : this.pool;
    const b = w.body;
    w.body = null;
    if (w.slot >= 0) pool?.remove(w.slot);
    w.slot = -1;
    const i = this.wrecks.indexOf(w);
    if (i >= 0) this.wrecks.splice(i, 1);
    if (b) {
      try {
        if (this.ctx.physics.world.bodies.contains(b.handle)) this.ctx.physics.removeBody(b);
      } catch {
        /* gone */
      }
    }
  }

  /** Fixed step: the wings flutter (a sideways lift wobble while they fall). */
  fixedUpdate(dt: number): void {
    const world = this.ctx.physics.world;
    for (const w of this.wrecks) {
      w.age += dt;
      if (!w.wing || w.age > 40) continue;
      const b = w.body;
      if (!b || !world.bodies.contains(b.handle) || b.isSleeping()) continue;
      const v = b.linvel(_v);
      if (v.y > -0.5 && w.age > 2) continue;
      const m = b.mass();
      const t = w.age + w.ph;
      b.applyImpulse({ x: Math.sin(t * 1.7) * 7 * m * dt, y: Math.min(6, -v.y * 0.4) * m * dt, z: Math.cos(t * 1.3) * 7 * m * dt }, true);
      b.applyTorqueImpulse({ x: Math.sin(t * 2.1) * 0.6 * m * dt, y: 0, z: Math.cos(t * 1.9) * 0.6 * m * dt }, true);
    }
  }

  /** Visuals follow the bodies (≤ 3 × maxSats). */
  private syncWrecks(): void {
    const world = this.ctx.physics.world;
    for (const w of this.wrecks) {
      const b = w.body;
      if (!b || w.slot < 0) continue;
      if (!world.bodies.contains(b.handle)) continue;
      const t = b.translation(_rt);
      b.rotation(_rq);
      _m.compose(_p.set(t.x, t.y, t.z), _q.set(_rq.x, _rq.y, _rq.z, _rq.w), _s.set(1, 1, 1));
      (w.wing ? this.panels : this.pool)?.set(w.slot, _m);
    }
  }

  get falling(): number {
    let n = 0;
    for (const s of this.sats) if (s.on) n++;
    return n;
  }

  /** The nearest live head (LOCAL) for the director, or null. */
  nearestHead(out: THREE.Vector3, me: THREE.Vector3): boolean {
    const off = this.ctx.origin.offset;
    let best = 1e18;
    for (const s of this.sats) {
      if (!s.on) continue;
      const sk = S(s.t / s.T);
      const x = s.sx + (s.ex - s.sx) * sk - off.x, y = s.sy + (s.ey - s.sy) * sk, z = s.sz + (s.ez - s.sz) * sk - off.z;
      const d = (x - me.x) ** 2 + (z - me.z) ** 2;
      if (d < best) {
        best = d;
        out.set(x, y, z);
      }
    }
    return best < 1e18;
  }

  /** Every wreck and every streak goes. */
  clear(): void {
    for (const s of this.sats) s.on = false;
    while (this.wrecks.length) this.removeWreck(this.wrecks[this.wrecks.length - 1]);
    this.stats.wrecks = 0;
  }

  /** Only the streaks stop (the wrecks stay). */
  stopFalling(): void {
    for (const s of this.sats) s.on = false;
  }

  dispose(): void {
    this.clear();
    if (this.pool) {
      this.pool.object.removeFromParent();
      this.pool.dispose();
    }
    if (this.panels) {
      this.panels.object.removeFromParent();
      this.panels.dispose();
    }
    this.pool = null;
    this.panels = null;
  }
}
