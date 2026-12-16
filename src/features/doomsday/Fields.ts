import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import type { GameContext } from '../../game/contracts';
import type { Tracers } from '../weapons/Tracers';
import { G, groups } from '../../core/Physics';
import { registry } from '../../game/registry';
import { warmMaterials } from '../../core/warm';
import { groundAt, surfaceAt } from '../airstrikes/util';
import { len2, len3 } from '../../core/math';
import { DCFG } from './config';
import type { DoomKind } from './types';

/**
 * X06 · the doomsday FIELDS (one of each kind live at a time: a new one ends the old; Reset ends them all, bodies
 * restored first). Bodies are kept as Rapier HANDLES (plain numbers) and looked up every time (null-checked).
 *  - BLACK HOLE: lands → 2 s spin-up → 6 s suction (10 Hz ball query ≤ 150 dynamic bodies: pull m·k·(1 − d/R), k
 *    2 → 40 m/s², 30 % swirl); bodies within 8 m are swallowed into a spinning knot (kinematic orbits, ≤ 40), sky planes
 *    within 600 m below 400 m AGL fall, people are pulled (C03); then the BURST: F01 huge blast r 120 and every
 *    swallowed body flies back out at 60–90 m/s with spin. Visual: a black sphere + a burning accretion disc (2 draws).
 *  - GRAVITY: 300 m, 10 s of gravity × −0.08 through G09's `gravityZone` (fallback: our own stored gravity scales), a
 *    lift kick + slow spin on ≤ 200 bodies, then a 1 s × 1.3 slam.
 *  - FREEZE: 120 m, 8 s: ≤ 60 dynamic bodies stopped and switched kinematic inside instanced ice shells (1 draw);
 *    water in reach gets an ice sheet (disc mesh + a fixed slippery collider) that cracks for 2 s at the end and
 *    drops you in. A frozen thing touched by a blast (D01 hit) or rammed faster than 5 m/s SHATTERS: glass shards,
 *    ice debris, D01 kill.
 *  - TORNADO: F07's tornado spawnable when it exists, else our funnel (1 draw) + an impulse field (lift 18, swirl 25
 *    m/s², r 60) wandering for 20 s, ripping trees and props.
 */

const IDQ = { x: 0, y: 0, z: 0, w: 1 };
const KIN = RAPIER.RigidBodyType.KinematicPositionBased;
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _s = new THREE.Vector3();
const _rv = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const _rt = { x: 0, y: 0, z: 0 };

// ── the body query (one module-level callback: no closure per call) ──
let qOut: number[] = [];
let qMax = 0;
let qSkipA = -1;
let qSkipB = -1;
const balls = new Map<number, RAPIER.Ball>();
function qCb(col: RAPIER.Collider): boolean {
  const b = col.parent();
  if (!b || !b.isDynamic()) return true;
  const h = b.handle;
  if (h === qSkipA || h === qSkipB || qOut.includes(h)) return true;
  qOut.push(h);
  return qOut.length < qMax;
}
/** Dynamic bodies (handles) whose colliders touch a ball (LOCAL centre). */
function query(ctx: GameContext, c: THREE.Vector3, r: number, out: number[], max: number, skipPlayer: boolean): number {
  out.length = 0;
  const key = Math.round(r);
  let ball = balls.get(key);
  if (!ball) {
    ball = new RAPIER.Ball(key);
    balls.set(key, ball);
  }
  qOut = out;
  qMax = max;
  qSkipA = qSkipB = -1;
  if (skipPlayer) {
    const ch = ctx.vehicle.chassis;
    if (ch) qSkipA = ch.handle;
    const pb = ctx.planes.currentTracked?.body as RAPIER.RigidBody | null | undefined;
    if (pb) qSkipB = pb.handle;
  }
  try {
    ctx.physics.world.intersectionsWithShape(c, IDQ, ball, qCb, undefined, groups(G.ALL, G.PROP | G.PARKED | G.PLAYER | G.NPC | G.DEBRIS | G.PLANE));
  } catch {
    /* world busy */
  }
  return out.length;
}

function body(ctx: GameContext, h: number): RAPIER.RigidBody | null {
  return h >= 0 ? (ctx.physics.world.getRigidBody(h) ?? null) : null;
}

// ─────────────────────────────── black hole ───────────────────────────────

interface Swallowed {
  h: number;
  type: RAPIER.RigidBodyType;
  r: number;
  a: number;
  w: number;
  tilt: number;
  ph: number;
}

const BH_FS = /* glsl */ `
uniform float uTime;
uniform float uK;
varying vec2 vUv;
void main() {
  // vUv.x = around, vUv.y = 0 inner .. 1 outer (RingGeometry uv remapped in the vertex shader)
  float r = vUv.y;
  float a = vUv.x * 6.2831853;
  float sw = a * 3.0 - uTime * (4.0 + 6.0 * (1.0 - r)) + r * 9.0;
  float band = 0.55 + 0.45 * sin(sw) * sin(sw * 0.37 + 1.7);
  float inner = smoothstep(0.0, 0.08, r) * (1.0 - smoothstep(0.55, 1.0, r));
  vec3 hot = mix(vec3(4.0, 3.2, 2.4), vec3(3.2, 0.9, 0.25), smoothstep(0.0, 0.35, r));
  vec3 col = mix(hot, vec3(1.1, 0.25, 1.4), smoothstep(0.3, 0.9, r));
  float al = inner * band * uK;
  gl_FragColor = vec4(col * al, al);
}`;
const BH_VS = /* glsl */ `
uniform float uIn;
varying vec2 vUv;
void main() {
  float r = length(position.xy);
  vUv = vec2(atan(position.y, position.x) / 6.2831853 + 0.5, clamp((r - uIn) / (1.0 - uIn), 0.0, 1.0));
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

class BlackHole {
  on = false;
  phase: 'spin' | 'suck' | 'burst' = 'spin';
  t = 0;
  /** LOCAL: ground point and the knot centre above it. */
  g = new THREE.Vector3();
  c = new THREE.Vector3();
  name = '';
  private list: number[] = [];
  private tick = 0;
  private skyT = 0;
  swallowed: Swallowed[] = [];
  pulled = 0;
  ejected = 0;
  lastLog = '';
  private sphere: THREE.Mesh;
  private disc: THREE.Mesh;
  private discMat: THREE.ShaderMaterial;
  private burstT = -1;
  private pulledSet = new Set<number>();

  constructor(private ctx: GameContext) {
    this.sphere = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), new THREE.MeshBasicMaterial({ color: 0x000000 }));
    this.discMat = new THREE.ShaderMaterial({
      vertexShader: BH_VS, fragmentShader: BH_FS, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
      uniforms: { uTime: { value: 0 }, uK: { value: 0 }, uIn: { value: 0.28 } },
    });
    this.disc = new THREE.Mesh(new THREE.RingGeometry(0.28, 1, 64, 1), this.discMat);
    for (const m of [this.sphere, this.disc]) {
      m.visible = false;
      m.frustumCulled = false;
      m.userData.owner = 'doomsday';
    }
  }

  init(): void {
    this.ctx.engine.scene.add(this.sphere, this.disc);
  }

  warm(): void {
    warmMaterials(this.ctx, [{ material: this.sphere.material as THREE.Material }, { material: this.discMat, geometry: this.disc.geometry }]);
  }

  start(at: THREE.Vector3, name: string): void {
    if (this.on) this.end(false);
    const B = DCFG.blackHole;
    this.on = true;
    this.phase = 'spin';
    this.t = 0;
    this.tick = 0;
    this.skyT = 0;
    this.burstT = -1;
    this.g.copy(at);
    this.c.copy(at).y += 16;
    this.name = name;
    this.pulled = this.ejected = 0;
    this.pulledSet.clear();
    this.swallowed.length = 0;
    this.sphere.position.copy(this.c);
    this.disc.position.copy(this.c);
    this.disc.rotation.set(-Math.PI / 2 + 0.28, 0, 0.15);
    this.sphere.visible = this.disc.visible = true;
    this.sphere.scale.setScalar(0.01);
    this.disc.scale.setScalar(0.01);
    this.ctx.fx.flash?.(this.c.x, this.c.y, this.c.z, 300, 3, B.radius);
  }

  /** Fixed step: the knot orbits + the pull (10 Hz). */
  fixed(dt: number): void {
    if (!this.on) return;
    const { ctx } = this;
    const B = DCFG.blackHole;
    this.t += dt;
    if (this.phase === 'spin' && this.t >= B.spinUpS) {
      this.phase = 'suck';
      this.t = 0;
      ctx.npcs.shock?.(this.g, B.radius * 0.8);
      ctx.events.emit('vibrate', { pattern: [80, 40, 80, 40, 160] });
    }
    // the knot: swallowed bodies orbit the core
    for (const s of this.swallowed) {
      const b = body(ctx, s.h);
      if (!b) continue;
      s.a += s.w * dt;
      const ca = Math.cos(s.a), sa = Math.sin(s.a);
      _rt.x = this.c.x + ca * s.r;
      _rt.y = this.c.y + Math.sin(s.a * 0.7 + s.ph) * s.tilt;
      _rt.z = this.c.z + sa * s.r;
      b.setNextKinematicTranslation(_rt);
      _q.setFromAxisAngle(_w.set(Math.sin(s.ph), 0.6, Math.cos(s.ph)).normalize(), s.a * 1.7);
      _rq.x = _q.x;
      _rq.y = _q.y;
      _rq.z = _q.z;
      _rq.w = _q.w;
      b.setNextKinematicRotation(_rq);
    }
    if (this.phase !== 'suck') return;
    if (this.t >= B.suckS) {
      this.burst();
      return;
    }
    this.tick += dt;
    if (this.tick < B.tick) return;
    const step = this.tick;
    this.tick = 0;
    const k = B.k0 + (B.k1 - B.k0) * Math.min(1, this.t / B.suckS);
    const R = B.radius;
    const n = query(ctx, this.c, R, this.list, B.maxBodies, false);
    const chassis = ctx.vehicle.chassis?.handle ?? -1;
    const planeB = (ctx.planes.currentTracked?.body as RAPIER.RigidBody | null | undefined)?.handle ?? -1;
    for (let i = 0; i < n; i++) {
      const h = this.list[i];
      const b = body(ctx, h);
      if (!b) continue;
      const p = b.translation(_rt);
      const dx = this.c.x - p.x, dy = this.c.y - p.y, dz = this.c.z - p.z;
      const d = len3(dx, dy, dz) || 0.01;
      if (!this.pulledSet.has(h)) {
        this.pulledSet.add(h);
        this.pulled++;
      }
      if (d < B.swallowR && h !== chassis && h !== planeB && this.swallowed.length < 40) {
        this.swallow(b);
        continue;
      }
      const f = 1 - Math.min(1, d / R);
      const dv = k * (0.25 + f) * step;
      const m = b.mass();
      // toward the core + the swirl (tangent around +Y)
      const tx = -dz / d, tz = dx / d;
      _rv.x = ((dx / d) * dv + tx * dv * B.swirl) * m;
      _rv.y = ((dy / d) * dv + dv * 0.15) * m;
      _rv.z = ((dz / d) * dv + tz * dv * B.swirl) * m;
      b.applyImpulse(_rv, true);
      // close in: kill the overshoot so they spiral instead of slingshotting through
      if (d < B.swallowR * 3) {
        const lv = b.linvel(_rt);
        _rv.x = lv.x * 0.85;
        _rv.y = lv.y * 0.85;
        _rv.z = lv.z * 0.85;
        b.setLinvel(_rv, true);
      }
    }
    // people
    ctx.ragdolls?.impulseAt(this.c, R, -Math.min(26, k * 0.7), -0.5);
    // sky planes low enough fall into it
    this.skyT -= step;
    if (this.skyT <= 0) {
      this.skyT = 1;
      const st = ctx.skyTraffic;
      if (st) {
        for (const p of st.all()) {
          if (p.hit || p.gone) continue;
          if (len2(p.pos.x - this.c.x, p.pos.z - this.c.z) < B.skyR && p.pos.y - this.g.y < B.skyAgl) st.markHit(p);
        }
      }
    }
  }

  private swallow(b: RAPIER.RigidBody): void {
    const s: Swallowed = {
      h: b.handle, type: b.bodyType(), r: 3 + Math.random() * 5, a: Math.random() * Math.PI * 2, w: (2.2 + Math.random() * 2.5) * (Math.random() < 0.5 ? -1 : 1),
      tilt: 2 + Math.random() * 4, ph: Math.random() * 6.28,
    };
    _rv.x = _rv.y = _rv.z = 0;
    b.setLinvel(_rv, false);
    b.setAngvel(_rv, false);
    b.setBodyType(KIN, true);
    this.swallowed.push(s);
  }

  /** Everything flies back out. */
  private burst(): void {
    const { ctx } = this;
    const B = DCFG.blackHole;
    this.phase = 'burst';
    this.burstT = 0;
    this.t = 0;
    for (const s of this.swallowed) {
      const b = body(ctx, s.h);
      if (!b) continue;
      b.setBodyType(s.type, true);
      const p = b.translation(_rt);
      _v.set(p.x - this.c.x, p.y - this.c.y, p.z - this.c.z);
      if (_v.lengthSq() < 0.01) _v.set(Math.random() - 0.5, 0.3, Math.random() - 0.5);
      _v.normalize();
      _v.y = Math.abs(_v.y) * 0.6 + 0.25;
      _v.normalize().multiplyScalar(B.ejectMin + Math.random() * (B.ejectMax - B.ejectMin));
      _rv.x = _v.x;
      _rv.y = _v.y;
      _rv.z = _v.z;
      b.setLinvel(_rv, true);
      _rv.x = (Math.random() - 0.5) * 8;
      _rv.y = (Math.random() - 0.5) * 8;
      _rv.z = (Math.random() - 0.5) * 8;
      b.setAngvel(_rv, true);
      this.ejected++;
    }
    const n = this.swallowed.length;
    this.swallowed.length = 0;
    if (ctx.fx.blast) ctx.fx.blast({ position: this.c.clone(), tier: 'huge', radius: B.burstR, fireball: 26, impulse: 34, source: 'doomsday.blackhole', style: 'neon' });
    else {
      ctx.fx.explosionEx?.({ position: this.c.clone(), radius: 26, kind: 'plane', light: true });
      ctx.damage?.apply({ kind: 'explosion', position: this.c.clone(), radius: B.burstR, impulse: 34, source: 'doomsday.blackhole', legacyEvent: true });
    }
    ctx.ragdolls?.impulseAt(this.c, B.burstR * 1.5, 40, 0.5);
    ctx.events.emit('doomsday.burst', { position: this.c.clone(), bodies: n });
    this.lastLog = `black hole on ${this.name}: ${this.pulled} bodies pulled, ${n} swallowed into the knot, ${this.ejected} thrown back out at ${B.ejectMin}–${B.ejectMax} m/s`;
  }

  /** Per frame: the look (sphere grows, disc spins, burst collapse). */
  frame(dt: number, realT: number): void {
    if (!this.on) return;
    const B = DCFG.blackHole;
    const u = this.discMat.uniforms;
    u.uTime.value = realT;
    let s = 1, k = 1;
    if (this.phase === 'spin') {
      const f = Math.min(1, this.t / B.spinUpS);
      s = f * f;
      k = f;
    } else if (this.phase === 'burst') {
      this.burstT += dt;
      const f = this.burstT;
      s = Math.max(0, 1 - f / 0.15);
      k = Math.max(0, 1 - f / 0.6);
      this.disc.scale.setScalar(B.sphereR * B.discK * (1 + f * 3));
      if (f > 0.7) {
        this.end(false);
        return;
      }
    } else {
      s = 1 + 0.06 * Math.sin(realT * 9);
    }
    this.sphere.scale.setScalar(Math.max(0.01, B.sphereR * s));
    if (this.phase !== 'burst') this.disc.scale.setScalar(Math.max(0.01, B.sphereR * B.discK * (0.4 + 0.6 * s)));
    this.disc.rotation.z += dt * 0.4;
    u.uK.value = k;
  }

  /** Dust and debris spiralling in (tracer sprites). */
  render(T: Tracers, realT: number): void {
    if (!this.on || this.phase === 'burst') return;
    const B = DCFG.blackHole;
    const n = this.phase === 'spin' ? 12 : 36;
    for (let i = 0; i < n; i++) {
      const f = ((i * 0.618 + realT * 0.35) % 1);
      const r = B.sphereR * B.discK * 1.2 + (1 - f) * B.radius * 0.35;
      const a = i * 2.39996 + realT * (1.5 + 3 * f) + f * 6;
      const y = this.c.y + (1 - f) * (i % 3 - 1) * 12;
      T.sprite(this.c.x + Math.cos(a) * r, y, this.c.z + Math.sin(a) * r, 2.5 + 4 * f, 1.6 * f, 0.5 * f, 1.8 * f, a);
    }
    // the photon ring
    T.sprite(this.c.x, this.c.y, this.c.z, B.sphereR * 3.1, 0.7, 0.35, 1.2, realT);
  }

  /** End now: swallowed bodies back to their type where they are (no burst when quiet). */
  end(burst: boolean): void {
    if (!this.on) return;
    if (burst && this.phase !== 'burst') this.burst();
    for (const s of this.swallowed) {
      const b = body(this.ctx, s.h);
      if (!b) continue;
      b.setBodyType(s.type, true);
      _rv.x = _rv.y = _rv.z = 0;
      b.setLinvel(_rv, true);
    }
    this.swallowed.length = 0;
    this.on = false;
    this.sphere.visible = this.disc.visible = false;
  }

  shift(d: THREE.Vector3): void {
    this.g.sub(d);
    this.c.sub(d);
  }

  dispose(): void {
    this.end(false);
    for (const m of [this.sphere, this.disc]) {
      m.removeFromParent();
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
  }
}

// ─────────────────────────────── gravity ───────────────────────────────

class GravityField {
  on = false;
  phase: 'float' | 'slam' = 'float';
  t = 0;
  c = new THREE.Vector3();
  name = '';
  private zone = -1;
  private list: number[] = [];
  /** Fallback (no G09): handles + stored gravity scales. */
  private own: { h: number; gs: number }[] = [];
  bodies = 0;
  lastLog = '';

  constructor(private ctx: GameContext) {}

  start(at: THREE.Vector3, name: string): void {
    if (this.on) this.end();
    const { ctx } = this;
    const Gc = DCFG.gravity;
    this.on = true;
    this.phase = 'float';
    this.t = 0;
    this.c.copy(at);
    this.name = name;
    const PS = ctx.physicsSliders;
    if (PS) this.zone = PS.gravityZone(at, Gc.radius, Gc.scale, Gc.seconds + 0.5, { source: 'x06.gravitybomb', dome: true, lift: true });
    const n = query(ctx, at, Gc.radius, this.list, Gc.maxBodies, false);
    this.own.length = 0;
    for (let i = 0; i < n; i++) {
      const b = body(ctx, this.list[i]);
      if (!b) continue;
      if (!PS) {
        this.own.push({ h: b.handle, gs: b.gravityScale() });
        b.setGravityScale(Gc.scale, true);
      }
      // a soft lift-off and a slow tumble
      const lv = b.linvel(_rt);
      _rv.x = lv.x;
      _rv.y = Math.max(lv.y, 0) + 1.6 + Math.random() * 1.4;
      _rv.z = lv.z;
      b.setLinvel(_rv, true);
      _rv.x = (Math.random() - 0.5) * 2 * Gc.spin;
      _rv.y = (Math.random() - 0.5) * 2 * Gc.spin;
      _rv.z = (Math.random() - 0.5) * 2 * Gc.spin;
      b.setAngvel(_rv, true);
    }
    this.bodies = n;
    // the whoomp: a soft pressure ring, a violet flash
    ctx.features.shockwave?.spawn({ position: at.clone(), tier: 'medium', pure: true, reach: Gc.radius, damage: false, strength: 0.25, source: 'doomsday.gravity' });
    ctx.fx.flash?.(at.x, at.y + 10, at.z, 260, 2.5, Gc.radius);
    ctx.ragdolls?.impulseAt(at, Gc.radius, 4, 1.5);
  }

  update(dt: number): void {
    if (!this.on) return;
    const { ctx } = this;
    const Gc = DCFG.gravity;
    this.t += dt;
    if (this.phase === 'float' && this.t >= Gc.seconds) {
      // everything falls at once: the float ends, a short × slam zone
      this.restore();
      this.phase = 'slam';
      this.t = 0;
      const PS = ctx.physicsSliders;
      if (PS) this.zone = PS.gravityZone(this.c, Gc.radius, Gc.slam, Gc.slamS + 0.2, { source: 'x06.gravitybomb.slam', dome: false });
      else {
        const n = query(ctx, this.c, Gc.radius * 1.3, this.list, Gc.maxBodies, false);
        this.own.length = 0;
        for (let i = 0; i < n; i++) {
          const b = body(ctx, this.list[i]);
          if (!b) continue;
          this.own.push({ h: b.handle, gs: b.gravityScale() });
          b.setGravityScale(Gc.slam, true);
        }
      }
      this.lastLog = `gravity bomb on ${this.name}: ${this.bodies} bodies floated for ${Gc.seconds} s (× ${Gc.scale}), then slammed down (× ${Gc.slam} for ${Gc.slamS} s)${ctx.physicsSliders ? ' · G09 zone' : ' · own scales'}`;
    } else if (this.phase === 'slam' && this.t >= Gc.slamS) this.end();
  }

  private restore(): void {
    const PS = this.ctx.physicsSliders;
    if (PS && this.zone >= 0) PS.removeZone(this.zone);
    this.zone = -1;
    for (const o of this.own) {
      const b = body(this.ctx, o.h);
      if (b) b.setGravityScale(o.gs, true);
    }
    this.own.length = 0;
  }

  /** Violet motes rising inside the dome (only when G09 draws no dome). */
  render(T: Tracers, realT: number): void {
    if (!this.on || this.phase !== 'float' || this.ctx.physicsSliders) return;
    const R = DCFG.gravity.radius;
    for (let i = 0; i < 48; i++) {
      const a = (i / 48) * Math.PI * 2;
      const y = ((realT * 6 + i * 13) % 60);
      T.sprite(this.c.x + Math.cos(a) * R, this.c.y + y, this.c.z + Math.sin(a) * R, 6, 1.1, 0.6, 2.4, a);
    }
  }

  end(): void {
    if (!this.on) return;
    this.restore();
    this.on = false;
  }

  shift(d: THREE.Vector3): void {
    this.c.sub(d);
  }
}

// ─────────────────────────────── freeze ───────────────────────────────

interface Frozen {
  h: number;
  type: RAPIER.RigidBodyType;
  col: number;
  size: number;
  /** LOCAL centre of the shell (shifted). */
  p: THREE.Vector3;
  alive: boolean;
}

class FreezeField {
  on = false;
  phase: 'frozen' | 'crack' = 'frozen';
  t = 0;
  c = new THREE.Vector3();
  name = '';
  private list: number[] = [];
  private movers: number[] = [];
  frozen: Frozen[] = [];
  shattered = 0;
  restored = 0;
  lastLog = '';
  private moverT = 0;
  private checkT = 0;
  private shells: THREE.InstancedMesh;
  private shellMat: THREE.MeshStandardMaterial;
  private ice: THREE.Mesh;
  private iceMat: THREE.MeshStandardMaterial;
  private iceBody: number = -1;
  private iceY = 0;
  private offHit: (() => void) | null = null;
  private pending: { i: number; at: number }[] = [];

  constructor(private ctx: GameContext) {
    const cap = 64;
    this.shellMat = new THREE.MeshStandardMaterial({ color: 0xcdeeff, roughness: 0.08, metalness: 0.1, transparent: true, opacity: 0.55, emissive: 0x2a6f8f, emissiveIntensity: 0.35, depthWrite: false });
    this.shells = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), this.shellMat, cap);
    this.shells.count = 0;
    this.iceMat = new THREE.MeshStandardMaterial({ color: 0xdff4ff, roughness: 0.12, metalness: 0.05, transparent: true, opacity: 0.86, emissive: 0x1d4a66, emissiveIntensity: 0.2 });
    this.ice = new THREE.Mesh(new THREE.CircleGeometry(1, 48).rotateX(-Math.PI / 2), this.iceMat);
    for (const m of [this.shells, this.ice]) {
      m.visible = false;
      m.frustumCulled = false;
      m.userData.owner = 'doomsday';
    }
  }

  init(): void {
    this.ctx.engine.scene.add(this.shells, this.ice);
    // a blast (D01) touching a frozen thing shatters it — the freeze-then-nuke combo
    this.offHit = this.ctx.events.on('damage.hit', (e) => this.onHit(e.input.position, e.input.radius, e.input.source ?? ''));
  }

  warm(): void {
    warmMaterials(this.ctx, [{ material: this.shellMat, instanced: true }, { material: this.iceMat }]);
  }

  start(at: THREE.Vector3, name: string): void {
    if (this.on) this.end();
    const { ctx } = this;
    const F = DCFG.freeze;
    this.on = true;
    this.phase = 'frozen';
    this.t = 0;
    this.c.copy(at);
    this.name = name;
    this.shattered = this.restored = 0;
    this.frozen.length = 0;
    this.pending.length = 0;
    const n = query(ctx, at, F.radius, this.list, Math.min(60, F.maxBodies), true);
    let k = 0;
    for (let i = 0; i < n; i++) {
      const b = body(ctx, this.list[i]);
      if (!b) continue;
      const fz: Frozen = { h: b.handle, type: b.bodyType(), col: b.numColliders() ? b.collider(0).handle : -1, size: 1, p: new THREE.Vector3(), alive: true };
      _rv.x = _rv.y = _rv.z = 0;
      b.setLinvel(_rv, false);
      b.setAngvel(_rv, false);
      b.setBodyType(KIN, true);
      fz.size = this.shell(b, k, fz.p);
      this.frozen.push(fz);
      k++;
    }
    this.shells.count = k;
    this.shells.visible = k > 0;
    this.shells.instanceMatrix.needsUpdate = true;
    this.lake(at);
    // the frost wave
    ctx.features.shockwave?.spawn({ position: at.clone(), tier: 'small', pure: true, reach: F.radius, damage: false, strength: 0.15, source: 'doomsday.freeze' });
    ctx.fx.dust(_p.set(at.x, at.y + 1, at.z), 4, 0xeaf6ff);
    ctx.fx.flash?.(at.x, at.y + 6, at.z, 200, 3, F.radius);
    ctx.fire?.extinguish(at, F.radius);
    // T8 hook (ASK-T7-mxqlvhqa): C03 bodies hold their pose as ice (mid-air too); standing people become ice statues
    ctx.ragdolls?.freezeWithin?.(at, F.radius, F.seconds);
    ctx.npcs.freezePeople?.(at, F.radius, F.seconds, 24);
  }

  /** The ice shell of a body (instance k): the union of its collider boxes in its frame × 1.12. Returns its size (m). */
  private shell(b: RAPIER.RigidBody, k: number, centre: THREE.Vector3): number {
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    const nc = b.numColliders();
    for (let i = 0; i < nc; i++) {
      const c = b.collider(i);
      const t = c.translationWrtParent() ?? _rt;
      let hx = 1, hy = 1, hz = 1;
      const he = c.halfExtents();
      if (he) {
        hx = he.x;
        hy = he.y;
        hz = he.z;
      } else {
        const r = c.radius();
        hx = hy = hz = Number.isFinite(r) && r > 0 ? r : 1;
      }
      minX = Math.min(minX, t.x - hx);
      maxX = Math.max(maxX, t.x + hx);
      minY = Math.min(minY, t.y - hy);
      maxY = Math.max(maxY, t.y + hy);
      minZ = Math.min(minZ, t.z - hz);
      maxZ = Math.max(maxZ, t.z + hz);
    }
    if (!Number.isFinite(minX)) {
      minX = minY = minZ = -1;
      maxX = maxY = maxZ = 1;
    }
    const p = b.translation(_rt);
    const r = b.rotation(_rq);
    _q.set(r.x, r.y, r.z, r.w);
    _m.compose(_p.set(p.x, p.y, p.z), _q, _s.set(1, 1, 1));
    _s.set((maxX - minX) * 1.12 + 0.15, (maxY - minY) * 1.12 + 0.15, (maxZ - minZ) * 1.12 + 0.15);
    _m2.compose(_v.set((minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2), _q.identity(), _s);
    _m.multiply(_m2);
    this.shells.setMatrixAt(k, _m);
    centre.setFromMatrixPosition(_m);
    return Math.max(0.6, Math.max(_s.x, _s.y, _s.z) * 0.5);
  }

  /** Water in reach: an ice sheet (disc + fixed slippery collider). */
  private lake(at: THREE.Vector3): void {
    const { ctx } = this;
    const F = DCFG.freeze;
    let wl: number | null = null;
    for (let i = 0; i < 9; i++) {
      const a = (i / 8) * Math.PI * 2;
      const r = i === 8 ? 0 : F.radius * 0.6;
      const x = at.x + Math.cos(a) * r, z = at.z + Math.sin(a) * r;
      try {
        const w = ctx.terrain?.waterAt?.(x, z);
        if (w != null && w > groundAt(ctx, x, z) + 0.2) wl = wl === null ? w : Math.max(wl, w);
      } catch {
        /* no terrain */
      }
    }
    if (wl === null) return;
    this.iceY = wl;
    this.ice.position.set(at.x, wl + 0.06, at.z);
    this.ice.scale.setScalar(F.radius);
    this.ice.visible = true;
    this.iceMat.opacity = 0.86;
    try {
      const world = ctx.physics.world;
      const rb = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(at.x, wl - 0.25, at.z));
      const col = world.createCollider(RAPIER.ColliderDesc.cylinder(0.3, F.radius).setFriction(0.03).setCollisionGroups(groups(G.WORLD, G.ALL)), rb);
      ctx.physics.tag(col, { kind: 'ground', material: 'concrete' });
      this.iceBody = rb.handle;
    } catch {
      this.iceBody = -1;
    }
  }

  private onHit(pos: THREE.Vector3, radius: number, source: string): void {
    // T8 hook (ASK-T7-mxqlvhqa): any hit (a bullet too) shatters the frozen people it touches
    if (this.on && this.phase === 'frozen' && !source.startsWith('doomsday.freeze')) this.ctx.ragdolls?.thawWithin?.(pos, Math.max(1, radius) + 0.6, true);
    if (!this.on || !this.frozen.length || source.startsWith('doomsday.freeze')) return;
    const r = Math.max(1, radius);
    for (let i = 0; i < this.frozen.length; i++) {
      const f = this.frozen[i];
      if (!f.alive) continue;
      const d = f.p.distanceTo(pos);
      if (d > r + f.size) continue;
      // a big blast's front reaches them in order (d / 340 s), a bullet at once
      const at = r > 40 ? this.t + d / 340 : this.t;
      this.pending.push({ i, at });
      f.alive = false;
    }
  }

  fixed(dt: number): void {
    if (!this.on) return;
    const { ctx } = this;
    const F = DCFG.freeze;
    this.t += dt;
    for (let k = this.pending.length - 1; k >= 0; k--) {
      if (this.t >= this.pending[k].at) {
        this.shatter(this.pending[k].i);
        this.pending.splice(k, 1);
      }
    }
    if (this.phase === 'frozen') {
      // rammed: movers faster than shatterDv touching a shell
      this.moverT -= dt;
      if (this.moverT <= 0) {
        this.moverT = 0.3;
        query(ctx, this.c, F.radius + 30, this.movers, 40, false);
        const ch = ctx.vehicle.chassis;
        if (ch && !this.movers.includes(ch.handle)) this.movers.push(ch.handle);
      }
      this.checkT -= dt;
      if (this.checkT <= 0) {
        this.checkT = 0.05;
        for (const h of this.movers) {
          const b = body(ctx, h);
          if (!b || !b.isDynamic()) continue;
          const lv = b.linvel(_rt);
          const sp = len3(lv.x, lv.y, lv.z);
          if (sp < F.shatterDv) continue;
          const p = b.translation(_rt);
          for (let i = 0; i < this.frozen.length; i++) {
            const f = this.frozen[i];
            if (!f.alive || f.h === h) continue;
            if (len3(f.p.x - p.x, f.p.y - p.y, f.p.z - p.z) < f.size + 2.2) {
              f.alive = false;
              this.shatter(i);
            }
          }
        }
      }
      if (this.t >= F.seconds) {
        this.thaw();
        this.phase = 'crack';
        this.t = 0;
      }
    } else if (this.t >= F.crackS) this.end();
    // the ice sheet cracking
    if (this.phase === 'crack' && this.ice.visible) {
      this.iceMat.opacity = 0.86 * (1 - this.t / F.crackS) * (Math.sin(this.t * 40) > -0.6 ? 1 : 0.6);
      if (Math.random() < dt * 10) {
        const a = Math.random() * Math.PI * 2, r = Math.random() * F.radius * 0.8;
        ctx.fx.glassShards(_p.set(this.c.x + Math.cos(a) * r, this.iceY + 0.3, this.c.z + Math.sin(a) * r), 10);
      }
    }
  }

  /** A frozen thing bursts into ice. */
  private shatter(i: number): void {
    const { ctx } = this;
    const f = this.frozen[i];
    if (!f) return;
    f.alive = false;
    const b = body(ctx, f.h);
    _m.makeScale(0, 0, 0);
    if (i < this.shells.count) {
      this.shells.setMatrixAt(i, _m);
      this.shells.instanceMatrix.needsUpdate = true;
    }
    ctx.fx.glassShards(f.p, 26 + Math.round(f.size * 8));
    ctx.damage?.debris.burst(f.p, { count: DCFG.freeze.debris, size: 0.25 + f.size * 0.12, look: 'ice', color: 0xd8f2ff, speed: 9 });
    if (b) {
      b.setBodyType(f.type, true);
      _rv.x = (Math.random() - 0.5) * 4;
      _rv.y = 3;
      _rv.z = (Math.random() - 0.5) * 4;
      b.setLinvel(_rv, true);
    }
    const dh = f.col >= 0 ? ctx.damage?.byCollider(f.col) : null;
    if (dh && !dh.dead) dh.kill();
    this.shattered++;
    ctx.events.emit('doomsday.shatter', { position: f.p.clone(), size: f.size });
  }

  /** Time is up: the frozen bodies resume (velocity 0). */
  private thaw(): void {
    for (const f of this.frozen) {
      if (!f.alive) continue;
      f.alive = false;
      const b = body(this.ctx, f.h);
      if (!b) continue;
      b.setBodyType(f.type, true);
      _rv.x = _rv.y = _rv.z = 0;
      b.setLinvel(_rv, true);
      b.wakeUp();
      this.restored++;
    }
    this.shells.visible = false;
    this.shells.count = 0;
    this.pending.length = 0;
    this.ctx.ragdolls?.thawWithin?.(this.c, DCFG.freeze.radius + 40, false); // T8 hook (ASK-T7-mxqlvhqa): people thaw with the field
    this.lastLog = `freeze on ${this.name}: ${this.frozen.length} bodies frozen, ${this.shattered} shattered, ${this.restored} thawed${this.iceBody >= 0 ? ' · lake ice sheet' : ''}`;
  }

  end(): void {
    if (!this.on) return;
    if (this.phase === 'frozen') this.thaw();
    this.lastLog = `freeze on ${this.name}: ${this.frozen.length} bodies frozen, ${this.shattered} shattered, ${this.restored} thawed${this.iceBody >= 0 ? ' · lake ice sheet' : ''}`;
    if (this.iceBody >= 0) {
      const rb = body(this.ctx, this.iceBody);
      if (rb) this.ctx.physics.removeBody(rb);
      this.iceBody = -1;
    }
    this.ice.visible = false;
    this.on = false;
  }

  /** Kinematic leftovers (agent check): frozen bodies still kinematic. */
  stuck(): number {
    let n = 0;
    for (const f of this.frozen) {
      const b = body(this.ctx, f.h);
      if (b && !this.on && b.bodyType() === KIN && f.type !== KIN) n++;
    }
    return n;
  }

  shift(d: THREE.Vector3): void {
    this.c.sub(d);
    for (const f of this.frozen) f.p.sub(d);
  }

  dispose(): void {
    this.end();
    this.offHit?.();
    for (const m of [this.shells, this.ice]) {
      m.removeFromParent();
      m.geometry.dispose();
    }
    this.shellMat.dispose();
    this.iceMat.dispose();
    this.shells.dispose();
  }
}

// ─────────────────────────────── tornado (fallback for F07) ───────────────────────────────

const TW_VS = /* glsl */ `
uniform float uTime;
uniform float uH;
varying vec2 vUv;
varying float vY;
void main() {
  vUv = uv;
  float y = position.y / uH + 0.5; // 0 bottom .. 1 top
  vY = y;
  vec3 p = position;
  // a wandering, snaking funnel
  float sway = sin(y * 3.1 + uTime * 0.9) * 18.0 * y + sin(y * 7.0 - uTime * 1.7) * 4.0;
  p.x += sway;
  p.z += cos(y * 2.6 + uTime * 0.7) * 12.0 * y;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
}`;
const TW_FS = /* glsl */ `
uniform float uTime;
uniform float uK;
uniform vec3 uSunColor;
varying vec2 vUv;
varying float vY;
void main() {
  float a = vUv.x * 6.2831853;
  float bands = 0.5 + 0.5 * sin(a * 5.0 + vY * 24.0 - uTime * 9.0);
  float streak = 0.5 + 0.5 * sin(a * 13.0 - vY * 60.0 - uTime * 15.0);
  float den = (0.35 + 0.4 * bands + 0.25 * streak) * smoothstep(0.0, 0.08, vY) * (1.0 - smoothstep(0.82, 1.0, vY));
  vec3 col = mix(vec3(0.34, 0.3, 0.27), vec3(0.62, 0.6, 0.58), vY) * (0.55 + 0.45 * uSunColor);
  gl_FragColor = vec4(col, den * 0.75 * uK);
  #include <colorspace_fragment>
}`;

class Tornado {
  on = false;
  t = 0;
  c = new THREE.Vector3();
  vx = 0;
  vz = 0;
  name = '';
  f07 = false;
  private list: number[] = [];
  private tick = 0;
  private treeT = 0;
  private dmgT = 0;
  thrown = 0;
  lastLog = '';
  private mesh: THREE.Mesh;
  private mat: THREE.ShaderMaterial;
  private realT = 0;

  constructor(private ctx: GameContext) {
    const H = DCFG.tornado.height;
    const geo = new THREE.CylinderGeometry(70, 9, H, 28, 16, true);
    this.mat = new THREE.ShaderMaterial({
      vertexShader: TW_VS, fragmentShader: TW_FS, transparent: true, depthWrite: false, side: THREE.DoubleSide,
      uniforms: { uTime: { value: 0 }, uH: { value: H }, uK: { value: 0 }, uSunColor: { value: new THREE.Color(1, 0.95, 0.85) } },
    });
    this.mesh = new THREE.Mesh(geo, this.mat);
    this.mesh.visible = false;
    this.mesh.frustumCulled = false;
    this.mesh.userData.owner = 'doomsday';
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
  }

  warm(): void {
    warmMaterials(this.ctx, [{ material: this.mat, geometry: this.mesh.geometry }]);
  }

  start(at: THREE.Vector3, name: string): void {
    const { ctx } = this;
    this.name = name;
    // F07's tornado when it exists (registry spawnable of feature 'tornado')
    const sp = registry.spawnables().find((s) => s.feature === 'tornado');
    if (sp) {
      try {
        const h = sp.spawn({ position: at.clone(), yaw: Math.random() * Math.PI * 2, how: 'command' }, ctx);
        if (h) {
          this.f07 = true;
          this.lastLog = `tornado on ${name}: F07's (${sp.id})`;
          return;
        }
      } catch {
        /* fall back */
      }
    }
    this.f07 = false;
    if (this.on) this.end();
    this.on = true;
    this.t = 0;
    this.realT = 0;
    this.thrown = 0;
    this.c.copy(at);
    const a = Math.random() * Math.PI * 2;
    this.vx = Math.cos(a) * DCFG.tornado.wander;
    this.vz = Math.sin(a) * DCFG.tornado.wander;
    this.mesh.visible = true;
    this.mesh.position.set(at.x, at.y + DCFG.tornado.height / 2 - 4, at.z);
    ctx.npcs.shock?.(at, 60);
  }

  fixed(dt: number): void {
    if (!this.on) return;
    const { ctx } = this;
    const T = DCFG.tornado;
    this.t += dt;
    if (this.t > T.seconds) {
      this.end();
      return;
    }
    // wander (turning slowly), hugging the ground
    const turn = Math.sin(this.t * 0.37) * 0.35 * dt;
    const c = Math.cos(turn), s = Math.sin(turn);
    const vx = this.vx * c - this.vz * s;
    this.vz = this.vx * s + this.vz * c;
    this.vx = vx;
    this.c.x += this.vx * dt;
    this.c.z += this.vz * dt;
    this.c.y = surfaceAt(ctx, this.c.x, this.c.z);
    this.tick += dt;
    if (this.tick >= 0.1) {
      const step = this.tick;
      this.tick = 0;
      _p.set(this.c.x, this.c.y + T.radius * 0.8, this.c.z);
      const n = query(ctx, _p, T.radius * 1.5, this.list, 80, false);
      const ramp = Math.min(1, this.t / 1.5) * Math.min(1, (T.seconds - this.t) / 1.5);
      for (let i = 0; i < n; i++) {
        const b = body(ctx, this.list[i]);
        if (!b) continue;
        const p = b.translation(_rt);
        const dx = this.c.x - p.x, dz = this.c.z - p.z;
        const d = len2(dx, dz) || 0.01;
        const f = Math.max(0, 1 - d / (T.radius * 1.5)) * ramp;
        if (f <= 0) continue;
        const m = b.mass();
        const lv = b.linvel(_rt);
        const up = p.y - this.c.y < 140 ? T.lift * f * step : -2 * step;
        _rv.x = ((dx / d) * 6 * f * step + (-dz / d) * T.swirl * f * step) * m;
        _rv.y = up * m;
        _rv.z = ((dz / d) * 6 * f * step + (dx / d) * T.swirl * f * step) * m;
        if (len3(lv.x, lv.y, lv.z) < 45) b.applyImpulse(_rv, true);
        _rv.x = _rv.z = 0;
        _rv.y = m * 0.8 * f;
        b.applyTorqueImpulse(_rv, true);
        this.thrown++;
      }
      ctx.ragdolls?.impulseAt(this.c, T.radius, 10 * ramp, 1.6);
    }
    this.treeT -= dt;
    if (this.treeT <= 0) {
      this.treeT = 0.8;
      try {
        ctx.terrain.blastTrees?.(this.c, 16);
      } catch {
        /* no terrain */
      }
      ctx.npcs.shock?.(this.c, 40);
    }
    this.dmgT -= dt;
    if (this.dmgT <= 0 && ctx.damage) {
      this.dmgT = 0.5;
      ctx.damage.apply({ kind: 'shake', position: _p.set(this.c.x, this.c.y + 4, this.c.z), radius: 26, impulse: 7, damage: 260, source: 'doomsday.tornado', noDedupe: true });
    }
  }

  frame(dt: number): void {
    if (!this.on) return;
    this.realT += dt;
    const T = DCFG.tornado;
    this.mat.uniforms.uTime.value = this.realT;
    this.mat.uniforms.uK.value = Math.min(1, this.t / 1.5) * Math.min(1, (T.seconds - this.t) / 2);
    this.mesh.position.set(this.c.x, this.c.y + T.height / 2 - 4, this.c.z);
    this.mesh.rotation.y -= dt * 2.4;
    if (Math.random() < dt * 8) this.ctx.fx.dust(_p.set(this.c.x + (Math.random() - 0.5) * 30, this.c.y + 1, this.c.z + (Math.random() - 0.5) * 30), 2.4, 0x8a7a66);
    this.lastLog = `tornado on ${this.name} (own funnel, F07 absent): ${Math.round(this.t)} / ${T.seconds} s · ${this.thrown} body pushes`;
  }

  /** Debris whirling around the base (tracer sprites). */
  render(T: Tracers): void {
    if (!this.on) return;
    const k = this.mat.uniforms.uK.value as number;
    for (let i = 0; i < 28; i++) {
      const f = (i * 0.618 + this.realT * 0.2) % 1;
      const r = 14 + f * 50;
      const a = i * 2.39996 + this.realT * (3 - f * 1.5);
      T.sprite(this.c.x + Math.cos(a) * r, this.c.y + f * 70 + 2, this.c.z + Math.sin(a) * r, 2 + f * 3, 0.5 * k, 0.42 * k, 0.32 * k, a);
    }
  }

  end(): void {
    this.on = false;
    this.mesh.visible = false;
  }

  shift(d: THREE.Vector3): void {
    this.c.sub(d);
  }

  dispose(): void {
    this.end();
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}

// ─────────────────────────────── the facade ───────────────────────────────

export class Fields {
  private bh: BlackHole;
  private grav: GravityField;
  private frz: FreezeField;
  private tw: Tornado;
  private realT = 0;

  constructor(private ctx: GameContext) {
    this.bh = new BlackHole(ctx);
    this.grav = new GravityField(ctx);
    this.frz = new FreezeField(ctx);
    this.tw = new Tornado(ctx);
  }

  ready(k: DoomKind): boolean {
    return k === 'blackhole' || k === 'gravity' || k === 'freeze' || k === 'tornado';
  }

  init(): void {
    this.bh.init();
    this.frz.init();
    this.tw.init();
  }

  warmup(): void {
    this.bh.warm();
    this.frz.warm();
    this.tw.warm();
  }

  start(kind: DoomKind, at: THREE.Vector3, name: string, src: string): string {
    const { ctx } = this;
    void src;
    switch (kind) {
      case 'blackhole': {
        const B = DCFG.blackHole;
        this.bh.start(at, name);
        ctx.events.emit('doomsday.started', { kind, position: at.clone(), radius: B.radius });
        return `⚫ black hole on ${name}: ${B.spinUpS} s spin-up, ${B.suckS} s of suction (${B.radius} m), then it bursts`;
      }
      case 'gravity': {
        const Gc = DCFG.gravity;
        this.grav.start(at, name);
        ctx.events.emit('doomsday.started', { kind, position: at.clone(), radius: Gc.radius });
        return `🟣 gravity bomb on ${name}: ${this.grav.bodies} bodies float for ${Gc.seconds} s (${Gc.radius} m), then everything falls`;
      }
      case 'freeze': {
        const F = DCFG.freeze;
        this.frz.start(at, name);
        ctx.events.emit('doomsday.started', { kind, position: at.clone(), radius: F.radius });
        return `❄ freeze on ${name}: ${this.frz.frozen.length} things frozen for ${F.seconds} s (${F.radius} m) — hit one and it shatters`;
      }
      case 'tornado': {
        this.tw.start(at, name);
        ctx.events.emit('doomsday.started', { kind, position: at.clone(), radius: DCFG.tornado.radius });
        return this.tw.f07 ? `🌪 tornado on ${name} (F07)` : `🌪 tornado on ${name}: ${DCFG.tornado.seconds} s, wandering`;
      }
      default:
        return `error: ${kind} is not a field`;
    }
  }

  fixedUpdate(dt: number): void {
    this.bh.fixed(dt);
    this.frz.fixed(dt);
    this.tw.fixed(dt);
  }

  update(dt: number): void {
    this.realT += this.ctx.engine.realDt;
    this.bh.frame(dt, this.realT);
    this.grav.update(dt);
    this.tw.frame(dt);
  }

  render(T: Tracers): void {
    this.bh.render(T, this.realT);
    this.grav.render(T, this.realT);
    this.tw.render(T);
  }

  shift(d: THREE.Vector3): void {
    this.bh.shift(d);
    this.grav.shift(d);
    this.frz.shift(d);
    this.tw.shift(d);
  }

  endAll(): void {
    this.bh.end(false);
    this.grav.end();
    this.frz.end();
    this.tw.end();
  }

  info(): { kind: DoomKind; phase: string; left: number; bodies: number }[] {
    const out: { kind: DoomKind; phase: string; left: number; bodies: number }[] = [];
    const r1 = (v: number) => Math.max(0, Math.round(v * 10) / 10);
    const B = DCFG.blackHole, Gc = DCFG.gravity, F = DCFG.freeze;
    if (this.bh.on) out.push({ kind: 'blackhole', phase: this.bh.phase, left: r1(this.bh.phase === 'spin' ? B.spinUpS - this.bh.t + B.suckS : this.bh.phase === 'suck' ? B.suckS - this.bh.t : 0), bodies: this.bh.swallowed.length });
    if (this.grav.on) out.push({ kind: 'gravity', phase: this.grav.phase, left: r1(this.grav.phase === 'float' ? Gc.seconds - this.grav.t : Gc.slamS - this.grav.t), bodies: this.grav.bodies });
    if (this.frz.on) out.push({ kind: 'freeze', phase: this.frz.phase, left: r1(this.frz.phase === 'frozen' ? F.seconds - this.frz.t : F.crackS - this.frz.t), bodies: this.frz.frozen.length });
    if (this.tw.on) out.push({ kind: 'tornado', phase: 'spinning', left: r1(DCFG.tornado.seconds - this.tw.t), bodies: 0 });
    return out;
  }

  log(): string[] {
    const out: string[] = [];
    for (const s of [this.bh.lastLog, this.grav.lastLog, this.frz.lastLog, this.tw.lastLog]) if (s) out.push(s);
    const st = this.frz.stuck();
    if (st) out.push(`⚠ ${st} formerly frozen bodies are still kinematic`);
    return out;
  }

  dispose(): void {
    this.bh.dispose();
    this.grav.end();
    this.frz.dispose();
    this.tw.dispose();
  }
}
