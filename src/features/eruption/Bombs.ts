import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { G, RAPIER, groups } from '../../core/Physics';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { MeteorMesh } from '../meteors/MeteorMesh';
import { Trail } from '../meteors/Trail';
import { fxKit, groundAt, waterAt } from '../meteors/util';
import type { AshPuffs } from './AshPuffs';
import { EC } from './config';

/**
 * E01 · lava bombs, rockfall boulders and paroxysm ejecta: one struct-of-arrays pool (≤ CAP), integrated per frame
 * (game dt: slow-mo slows them) with gravity + drag, ground tests through world.groundHeightAt (cached per bomb,
 * re-sampled only near the ground). Drawn with F04's MeteorMesh (glowing-crack rocks + a hot head glow that keeps a
 * few pixels from 10 km) and F04's Trail (smoke ribbons, one mesh): 3 draw calls for every rock of every eruption.
 *  - bomb   : lands → F01 blast (style 'ash', radius 4·Ø), D01 fire (D05 ignition), D04 crater (duck-typed), lavaBomb.
 *             Within `physReach` of the player it leaves a real glowing boulder (Rapier ball, ≤ physCap) that rolls
 *             down the slope into cars.
 *  - roller : unrest rockfall: bounces down the flank (reflect about the ground normal), dust at every bounce.
 *  - ejecta : paroxysm chunks 20–90 m: huge blast + km dust ring + rubble pile; the nearest leave D01 debris.
 * E02 (crater dives) and E07 (lava meets the sea) reuse this pool through `ctx.features.eruption.bomb()`.
 */

/** Pool entry kinds (plain numbers: no const enum across files under isolatedModules). */
export const BombKind = { Bomb: 0, Roller: 1, Ejecta: 2 } as const;
export type BombKind = (typeof BombKind)[keyof typeof BombKind];

const CAP = 200;
const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _bt: RAPIER.Vector = { x: 0, y: 0, z: 0 };
const _br: RAPIER.Rotation = { x: 0, y: 0, z: 0, w: 1 };

interface PhysRock {
  body: RAPIER.RigidBody;
  r: number;
  heat: number;
  age: number;
  life: number;
  seed: number;
}

type CratersLike = { add?(o: { position: THREE.Vector3; radius: number; depth?: number; kind?: string; fire?: boolean; source?: string }): number };

export class Bombs {
  readonly mesh = new MeteorMesh(CAP + 16, 'eruption');
  readonly trail = new Trail({ rib: 48, maxp: 128, nper: 40, name: 'eruption' });
  private px = new Float32Array(CAP);
  private py = new Float32Array(CAP);
  private pz = new Float32Array(CAP);
  private vx = new Float32Array(CAP);
  private vy = new Float32Array(CAP);
  private vz = new Float32Array(CAP);
  private r = new Float32Array(CAP);
  private heat = new Float32Array(CAP);
  private sax = new Float32Array(CAP);
  private say = new Float32Array(CAP);
  private saz = new Float32Array(CAP);
  private ang = new Float32Array(CAP);
  private spin = new Float32Array(CAP);
  private age = new Float32Array(CAP);
  private life = new Float32Array(CAP);
  private kind = new Uint8Array(CAP);
  private rib = new Int16Array(CAP);
  private gy = new Float32Array(CAP);
  private gx = new Float32Array(CAP);
  private gz = new Float32Array(CAP);
  private bounce = new Uint8Array(CAP);
  private seed = new Float32Array(CAP);
  private n = 0;
  private phys: PhysRock[] = [];
  private time = 0;
  /** Ejecta impacts that left physical debris (≤ ejectaPhys per paroxysm, reset by the owner). */
  ejectaPhysLeft = 0;
  readonly stats = { launched: 0, landed: 0, physical: 0, blasts: 0 };
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext, private puffs: AshPuffs) {}

  init(): void {
    this.mesh.addTo(this.ctx.engine.scene);
    this.ctx.engine.scene.add(this.trail.mesh);
    this.offs.push(
      this.ctx.events.on('originShift', ({ delta }) => {
        for (let i = 0; i < this.n; i++) {
          this.px[i] -= delta.x;
          this.pz[i] -= delta.z;
          this.gx[i] -= delta.x;
          this.gz[i] -= delta.z;
        }
        this.trail.shift(delta.x, delta.z);
      }),
      this.ctx.events.on('qualityChanged', () => this.applyQuality()),
    );
    this.applyQuality();
  }

  private applyQuality(): void {
    this.trail.enabled = this.ctx.quality.level !== 'low';
  }

  get count(): number {
    return this.n;
  }

  get physical(): number {
    return this.phys.length;
  }

  /** Throw one (LOCAL position / velocity, diameter m). Returns false when the pool is full. */
  launch(x: number, y: number, z: number, vx: number, vy: number, vz: number, size: number, kind: BombKind, heat = 1.3): boolean {
    if (this.n >= CAP) return false;
    const i = this.n++;
    this.px[i] = x;
    this.py[i] = y;
    this.pz[i] = z;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.vz[i] = vz;
    this.r[i] = Math.max(0.5, size * 0.5);
    this.heat[i] = heat;
    const ax = Math.random() - 0.5, ay = Math.random() - 0.5, az = Math.random() - 0.5;
    const l = Math.sqrt(ax * ax + ay * ay + az * az) || 1;
    this.sax[i] = ax / l;
    this.say[i] = ay / l;
    this.saz[i] = az / l;
    this.ang[i] = Math.random() * 6.28;
    this.spin[i] = (0.6 + Math.random() * 2.4) * (kind === BombKind.Ejecta ? 0.25 : 1);
    this.age[i] = 0;
    this.life[i] = kind === BombKind.Roller ? 40 : 90;
    this.kind[i] = kind;
    this.gy[i] = -1e9;
    this.gx[i] = x + 1e6;
    this.gz[i] = z;
    this.bounce[i] = 0;
    this.seed[i] = Math.random();
    this.rib[i] = -1;
    if (kind !== BombKind.Roller) {
      const big = kind === BombKind.Ejecta;
      this.rib[i] = this.trail.alloc(this.time, {
        w0: size * (big ? 0.9 : 1.6),
        grow: big ? 7 : 2.2,
        life: big ? 26 : 10,
        hot: big ? 1.6 : 0.9,
        dark: big ? 0.75 : 0.55,
        seg: big ? 40 : 18,
      });
      this.trail.record(this.rib[i], x, y, z, this.time);
    }
    this.stats.launched++;
    return true;
  }

  /** Ground height under bomb i (cached; re-sampled near the ground or after a long horizontal move). */
  private ground(i: number): number {
    const x = this.px[i], z = this.pz[i];
    const dx = x - this.gx[i], dz = z - this.gz[i];
    const near = this.py[i] - this.gy[i] < 120 + Math.abs(this.vy[i]) * 0.6;
    if (near || dx * dx + dz * dz > 250 * 250) {
      this.gy[i] = groundAt(this.ctx, x, z);
      this.gx[i] = x;
      this.gz[i] = z;
    }
    return this.gy[i];
  }

  update(dt: number): void {
    if (dt > 0) {
      this.time += dt;
      const g = -9.81;
      // your plane among the bombs (checked against every bomb / chunk this frame)
      const ctx = this.ctx;
      const plane = ctx.game.mode === 'plane' && ctx.planes && !ctx.planes.crashed ? ctx.planes.state?.position ?? null : null;
      for (let i = 0; i < this.n; i++) {
        this.age[i] += dt;
        if (this.age[i] > this.life[i]) {
          this.kill(i--);
          continue;
        }
        const r = this.r[i];
        const sp = Math.sqrt(this.vx[i] ** 2 + this.vy[i] ** 2 + this.vz[i] ** 2);
        // quadratic drag k ∝ 1/Ø (a 2 m bomb loses ~2 m/s² at 150 m/s)
        const k = (0.0016 / r) * sp;
        const dr = Math.max(0, 1 - k * dt);
        this.vx[i] *= dr;
        this.vz[i] *= dr;
        this.vy[i] = this.vy[i] * dr + g * dt;
        this.px[i] += this.vx[i] * dt;
        this.py[i] += this.vy[i] * dt;
        this.pz[i] += this.vz[i] * dt;
        this.ang[i] += this.spin[i] * dt;
        if (this.kind[i] !== BombKind.Roller) this.heat[i] = Math.max(0.55, this.heat[i] - dt * 0.025);
        if (plane && this.kind[i] !== BombKind.Roller) {
          const hr = r + 14;
          const ddx = this.px[i] - plane.x, ddy = this.py[i] - plane.y, ddz = this.pz[i] - plane.z;
          if (ddx * ddx + ddy * ddy + ddz * ddz < hr * hr) {
            this.hitPlane(i);
            this.kill(i--);
            continue;
          }
        }
        if (this.vy[i] > 0 && this.age[i] < 0.5) continue;
        const gy = this.ground(i);
        if (this.py[i] - r * 0.6 > gy) continue;
        // landed
        const kind = this.kind[i];
        if (kind === BombKind.Roller) {
          if (!this.rollerBounce(i, gy)) this.kill(i--);
          continue;
        }
        this.py[i] = gy + r * 0.4;
        try {
          if (kind === BombKind.Bomb) this.bombLand(i);
          else this.ejectaLand(i);
        } catch (err) {
          reportError('[eruption] bomb impact failed', err);
        }
        this.kill(i--);
      }
    }
    this.updatePhys(dt);
    this.render();
  }

  /** A rockfall boulder hits the slope: bounce off the ground normal (restitution + friction), dust; false = stopped. */
  private rollerBounce(i: number, gy: number): boolean {
    const x = this.px[i], z = this.pz[i];
    const e = 6;
    const hx = groundAt(this.ctx, x + e, z) - groundAt(this.ctx, x - e, z);
    const hz = groundAt(this.ctx, x, z + e) - groundAt(this.ctx, x, z - e);
    _n.set(-hx / (2 * e), 1, -hz / (2 * e)).normalize();
    _v.set(this.vx[i], this.vy[i], this.vz[i]);
    const vn = _v.dot(_n);
    if (vn < 0) {
      // split into normal / tangential, keep 30 % of the normal (bounce) and 82 % of the tangential (rolling)
      _p.copy(_n).multiplyScalar(vn);
      _v.sub(_p).multiplyScalar(0.82).addScaledVector(_n, -vn * 0.3);
    }
    this.vx[i] = _v.x;
    this.vy[i] = _v.y + 0.5;
    this.vz[i] = _v.z;
    this.py[i] = gy + this.r[i] * 0.6;
    this.gy[i] = gy;
    const sp = _v.length();
    if (++this.bounce[i] % 2 === 0 || -vn > 6) this.dustAt(x, gy, z, this.r[i] * 3 + Math.min(30, -vn * 0.6), 0.45);
    return sp > 2.5 || this.age[i] < 2;
  }

  private dustAt(x: number, y: number, z: number, size: number, dark: number): void {
    const cam = this.ctx.engine.camera.position;
    const d2 = (cam.x - x) ** 2 + (cam.z - z) ** 2;
    const kit = fxKit(this.ctx);
    if (d2 < 900 * 900 && kit) {
      _p.set(x, y + 1, z);
      this.ctx.fx.dust(_p, Math.min(3, size / 8), 0x7a6a5e);
      return;
    }
    this.puffs.puff(x, y + size * 0.4, z, (Math.random() - 0.5) * 4, 2, (Math.random() - 0.5) * 4, size, size * 0.06, 10 + Math.random() * 6, 0.55, dark, 0, 0.4, 0.4);
  }

  private bombLand(i: number): void {
    const ctx = this.ctx;
    const x = this.px[i], y = this.py[i], z = this.pz[i];
    const D = this.r[i] * 2;
    const cam = ctx.engine.camera.position;
    const d = Math.sqrt((cam.x - x) ** 2 + (cam.y - y) ** 2 + (cam.z - z) ** 2);
    const w = waterAt(ctx, x, z);
    const onWater = w !== null && w > y - 0.5;
    this.stats.landed++;
    _p.set(x, onWater && w !== null ? w : y, z);
    if (onWater) {
      _v.set(this.vx[i], this.vy[i], this.vz[i]);
      ctx.fx.splash?.({ position: _p, velocity: _v, size: D * 1.4 });
      ctx.fx.steam?.(_p, D * 3);
      ctx.events.emit('lavaBomb', { position: _p, size: D, onWater: true });
      return;
    }
    if (ctx.fx.blast) {
      ctx.fx.blast({
        position: _p,
        radius: 4 * D,
        fireball: Math.max(2.2, 1.15 * D),
        style: 'ash',
        normal: UP,
        shock: D >= 6,
        sound: d < 5500,
        camera: d < 3500,
        chunks: d < 1500,
        fires: d < 4000,
        source: 'eruption.bomb',
      });
      this.stats.blasts++;
    } else {
      ctx.fx.explosionEx?.({ position: _p, radius: Math.max(2, D), kind: 'impact', nearSurface: 'ground', light: d < 1500 });
      ctx.damage?.apply({ position: _p, radius: 4 * D, impulse: 8, kind: 'explosion', source: 'eruption.bomb', legacyEvent: true });
    }
    // D05 ignition + D04 crater
    ctx.damage?.apply({ position: _p, radius: 2 * D, impulse: 1, kind: 'fire', source: 'eruption.bomb' });
    const cr = (ctx as unknown as { craters?: CratersLike }).craters;
    if (cr?.add) {
      try {
        cr.add({ position: _p, radius: D, depth: D * 0.35, kind: 'lava', fire: true, source: 'eruption' });
      } catch (err) {
        reportError('[eruption] craters.add failed', err);
      }
    }
    ctx.events.emit('lavaBomb', { position: _p, size: D, onWater: false });
    // near the player: a real glowing boulder keeps rolling (Rapier ball)
    const pp = this.playerPos(_n);
    if (pp && ctx.quality.level !== 'low') {
      const dp = Math.sqrt((pp.x - x) ** 2 + (pp.z - z) ** 2);
      const cap = ctx.quality.isMobile ? EC.physCapPhone : EC.physCap;
      if (dp < EC.physReach && this.phys.length < cap) this.makePhys(x, y + this.r[i] + 0.5, z, this.vx[i] * 0.4, 3, this.vz[i] * 0.4, this.r[i] * 0.8, this.seed[i]);
    }
  }

  /** A bomb / chunk went through your plane: a blast on it, an engine (small bombs) or the whole plane (big ones). */
  private hitPlane(i: number): void {
    const ctx = this.ctx;
    const D = this.r[i] * 2;
    _p.set(this.px[i], this.py[i], this.pz[i]);
    if (ctx.fx.blast) ctx.fx.blast({ position: _p, radius: 2.5 * D, fireball: Math.max(3, D), style: 'ash', shock: false, chunks: false, source: 'eruption.bomb' });
    try {
      if (this.kind[i] === BombKind.Ejecta || D >= 7) ctx.planes.explode();
      else ctx.planes.explodeEngine(Math.random() < 0.5 ? 0 : 1);
    } catch (err) {
      reportError('[eruption] plane hit failed', err);
    }
    ctx.events.emit('toast', { text: D >= 7 ? '🌋 A lava bomb went right through you' : '🌋 Lava bomb hit: engine on fire', ms: 2200 });
  }

  private ejectaLand(i: number): void {
    const ctx = this.ctx;
    const x = this.px[i], y = this.py[i], z = this.pz[i];
    const D = this.r[i] * 2;
    this.stats.landed++;
    const w = waterAt(ctx, x, z);
    _p.set(x, w !== null && w > y ? w : y, z);
    if (w !== null && w > y) {
      _v.set(this.vx[i], this.vy[i], this.vz[i]);
      ctx.fx.splash?.({ position: _p, velocity: _v, size: D * 2 });
      ctx.fx.steam?.(_p, D * 4);
      ctx.events.emit('lavaBomb', { position: _p, size: D, onWater: true });
      return;
    }
    const cam = ctx.engine.camera.position;
    const d = Math.sqrt((cam.x - x) ** 2 + (cam.y - y) ** 2 + (cam.z - z) ** 2);
    if (ctx.fx.blast) {
      ctx.fx.blast({ position: _p, radius: 1.8 * D, fireball: 0.8 * D, tier: D > 55 ? 'huge' : 'medium', style: 'ash', normal: UP, sound: d < 9000, camera: d < 6000, chunks: d < 2000, source: 'eruption.ejecta' });
      this.stats.blasts++;
    } else ctx.damage?.apply({ position: _p, radius: 1.8 * D, impulse: 20, kind: 'explosion', source: 'eruption.ejecta', legacyEvent: true });
    // a dust ring rolls out where the chunk hit
    const ring = 7;
    for (let k = 0; k < ring; k++) {
      const a = (k / ring) * Math.PI * 2 + Math.random() * 0.4;
      const sp = 14 + Math.random() * 16;
      this.puffs.puff(x + Math.cos(a) * D * 0.5, y + D * 0.4, z + Math.sin(a) * D * 0.5, Math.cos(a) * sp, 3 + Math.random() * 4, Math.sin(a) * sp, D * (1.2 + Math.random() * 0.8), D * 0.08, 22 + Math.random() * 14, 0.7, 0.55, 0.12, 0.2, 0.5);
    }
    // what's left of it: a rubble mound you can crash into, and real debris for the nearest few
    const pp = this.playerPos(_n);
    const dp = pp ? Math.sqrt((pp.x - x) ** 2 + (pp.z - z) ** 2) : Infinity;
    const dmg = ctx.damage;
    if (dmg && dp < 3500) {
      try {
        dmg.rubble.addPile({ center: _p, halfX: D * 0.45, halfZ: D * 0.38, height: D * 0.3, yaw: Math.random() * 6.28, look: 'stone', color: 0x3a3330, smoke: 0.6 });
        if (dp < 2500 && this.ejectaPhysLeft > 0) {
          this.ejectaPhysLeft--;
          _v.set(this.vx[i] * 0.2, 8, this.vz[i] * 0.2);
          dmg.debris.burst(_p, { count: 6, size: Math.min(6, D * 0.12), look: 'stone', color: 0x2e2a28, velocity: _v, speed: 18, hot: 0.7 });
        }
      } catch (err) {
        reportError('[eruption] ejecta rubble failed', err);
      }
    }
    ctx.events.emit('lavaBomb', { position: _p, size: D, onWater: false });
  }

  private playerPos(out: THREE.Vector3): THREE.Vector3 | null {
    const ctx = this.ctx;
    try {
      if (ctx.game.mode === 'car' && ctx.vehicle.active) return out.copy(ctx.vehicle.state.position);
      const a = ctx.control?.active as unknown as { focus?: THREE.Vector3 } | undefined;
      if (a?.focus) return out.copy(a.focus);
      return out.copy(ctx.engine.camera.position);
    } catch {
      return null;
    }
  }

  private makePhys(x: number, y: number, z: number, vx: number, vy: number, vz: number, r: number, seed: number): void {
    const world = this.ctx.physics.world;
    if (!world) return;
    try {
      const body = world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic().setTranslation(x, y, z).setLinvel(vx, vy, vz).setLinearDamping(0.05).setAngularDamping(0.3).setCcdEnabled(true),
      );
      const vol = (4 / 3) * Math.PI * r * r * r;
      const col = world.createCollider(
        RAPIER.ColliderDesc.ball(r)
          .setDensity(Math.min(2600, 60000 / Math.max(1, vol)))
          .setFriction(0.9)
          .setRestitution(0.2)
          .setCollisionGroups(groups(G.DEBRIS, G.WORLD | G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE)),
        body,
      );
      this.ctx.physics.tag(col, { kind: 'debris', material: 'rock' });
      body.setAngvel({ x: (Math.random() - 0.5) * 2, y: 0, z: (Math.random() - 0.5) * 2 }, true);
      this.phys.push({ body, r, heat: 1.1, age: 0, life: EC.physLife * (0.8 + Math.random() * 0.4), seed });
      this.stats.physical++;
    } catch (err) {
      reportError('[eruption] physical bomb failed', err);
    }
  }

  private updatePhys(dt: number): void {
    for (let k = this.phys.length - 1; k >= 0; k--) {
      const P = this.phys[k];
      P.age += dt;
      P.heat = Math.max(0.35, P.heat - dt * 0.03);
      if (P.age < P.life && P.body.isValid()) continue;
      this.removePhys(k);
    }
  }

  private removePhys(k: number): void {
    const P = this.phys[k];
    try {
      this.ctx.physics.removeBody(P.body);
    } catch {
      /* already gone */
    }
    this.phys.splice(k, 1);
  }

  private render(): void {
    const cam = this.ctx.engine.camera;
    const vpH = this.ctx.engine.renderer.domElement.height || 720;
    this.mesh.begin(cam, vpH);
    for (let i = 0; i < this.n; i++) {
      const r = this.r[i];
      _p.set(this.px[i], this.py[i], this.pz[i]);
      const sp = Math.sqrt(this.vx[i] ** 2 + this.vy[i] ** 2 + this.vz[i] ** 2) || 1;
      const dx = this.vx[i] / sp, dy = this.vy[i] / sp, dz = this.vz[i] / sp;
      const q = MeteorMesh.spin(this.sax[i], this.say[i], this.saz[i], this.ang[i]);
      const h = this.heat[i];
      this.mesh.rock(_p, q, r, dx, dy, dz, this.kind[i] === BombKind.Roller ? 0.2 : h * 0.6);
      if (this.kind[i] !== BombKind.Roller) {
        this.mesh.streak(_p, r, -dx, -dy, -dz, r * 3 + sp * 0.06, r * 0.85, r * (this.kind[i] === BombKind.Ejecta ? 1.4 : 2.4), h * 0.8, this.seed[i]);
        const rb = this.rib[i];
        if (rb >= 0) {
          this.trail.record(rb, _p.x, _p.y, _p.z, this.time);
          this.trail.head(rb, _p.x, _p.y, _p.z);
        }
      }
    }
    for (const P of this.phys) {
      P.body.translation(_bt);
      P.body.rotation(_br);
      _p.set(_bt.x, _bt.y, _bt.z);
      _q.set(_br.x, _br.y, _br.z, _br.w);
      this.mesh.rock(_p, _q, P.r, 0, 1, 0, P.heat * 0.5);
    }
    this.mesh.commit();
    this.trail.update(this.time, cam, GLOBAL_UNIFORMS.uNight.value, this.mesh.pix);
  }

  private kill(i: number): void {
    if (this.rib[i] >= 0) this.trail.end(this.rib[i], this.time);
    const j = --this.n;
    if (i === j) return;
    this.px[i] = this.px[j];
    this.py[i] = this.py[j];
    this.pz[i] = this.pz[j];
    this.vx[i] = this.vx[j];
    this.vy[i] = this.vy[j];
    this.vz[i] = this.vz[j];
    this.r[i] = this.r[j];
    this.heat[i] = this.heat[j];
    this.sax[i] = this.sax[j];
    this.say[i] = this.say[j];
    this.saz[i] = this.saz[j];
    this.ang[i] = this.ang[j];
    this.spin[i] = this.spin[j];
    this.age[i] = this.age[j];
    this.life[i] = this.life[j];
    this.kind[i] = this.kind[j];
    this.rib[i] = this.rib[j];
    this.gy[i] = this.gy[j];
    this.gx[i] = this.gx[j];
    this.gz[i] = this.gz[j];
    this.bounce[i] = this.bounce[j];
    this.seed[i] = this.seed[j];
  }

  clear(): void {
    for (let i = 0; i < this.n; i++) if (this.rib[i] >= 0) this.trail.end(this.rib[i], this.time);
    this.n = 0;
    for (let k = this.phys.length - 1; k >= 0; k--) this.removePhys(k);
    this.trail.clear();
  }

  dispose(): void {
    this.clear();
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.mesh.dispose();
    this.trail.dispose();
  }
}
