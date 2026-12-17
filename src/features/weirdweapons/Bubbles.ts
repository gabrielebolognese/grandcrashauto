import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { len3 } from '../../core/math';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { AnimalGrip } from '../gravitygun/AnimalGrip';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { RagdollRayHit } from '../ragdolls/types';
import type { WeaponFireContext } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import { WW } from './config';
import type { Launcher } from './Launcher';
import type { WeirdSound } from './Sound';

/**
 * X08 · BUBBLE GUN. Slow wobbling soap bubbles (one InstancedMesh, fresnel + thin-film shader, 1 draw call, mesh
 * `noOriginShift`, rewritten from the data every frame). A bubble that touches a dynamic body grows to wrapPad × its
 * bounding radius around it and the body floats: gravity scale floatGravity, linear damping floatDamping, a slow bob,
 * for floatS s (or until a hit, a bullet or a blast pops it); then the stored gravity / damping come back and it falls
 * (the drop is tracked by the launcher for impact damage). People (C03) and animals (C05) float through a pinned
 * pelvis / centroid on the same path. Positions are LOCAL (shifted on originShift).
 */

const ST_FREE = 0, ST_FLY = 1, ST_WRAP = 2, ST_POP = 3, ST_SEEK = 4;
const K_BODY = 1, K_PERSON = 2, K_ANIMAL = 3;
const BODY_GROUPS = groups(G.ALL, G.PROP | G.PARKED | G.NPC | G.DEBRIS | G.PLANE | G.PLAYER);
const WORLD_GROUPS = groups(G.ALL, G.WORLD);

const VS = /* glsl */ `
varying vec3 vN;
varying vec3 vW;
varying float vSeed;
void main() {
  mat4 m = modelMatrix * instanceMatrix;
  vec4 wp = m * vec4(position, 1.0);
  vW = wp.xyz;
  vN = normalize(mat3(m) * normal);
  vSeed = fract(float(gl_InstanceID) * 0.618);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
const FS = /* glsl */ `
uniform float uTime;
uniform vec3 uSunDir;
varying vec3 vN;
varying vec3 vW;
varying float vSeed;
void main() {
  vec3 N = normalize(vN);
  vec3 V = normalize(cameraPosition - vW);
  float ndv = abs(dot(N, V));
  float fres = pow(1.0 - ndv, 2.2);
  // thin film: the hue swirls with the view angle, height and time
  float film = ndv * 2.6 + N.y * 0.9 + uTime * 0.12 + vSeed * 6.2831 + sin(N.x * 5.0 + uTime * 1.3) * 0.18;
  vec3 irid = 0.5 + 0.5 * cos(6.2831 * (film + vec3(0.0, 0.33, 0.67)));
  vec3 R = reflect(-V, N);
  float spec = pow(max(dot(R, normalize(uSunDir)), 0.0), 80.0);
  float rim = smoothstep(0.55, 1.0, 1.0 - ndv);
  vec3 col = mix(vec3(0.88, 0.95, 1.0), irid, 0.8) * (0.3 + fres * 1.4) + spec * 3.0;
  float a = clamp(0.05 + fres * 0.7 + rim * 0.15 + spec, 0.0, 0.95);
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const _m = new THREE.Vector3();
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _t = new THREE.Vector3();
const _z = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _rot = { x: 0, y: 0, z: 0, w: 1 };
const _imp = { x: 0, y: 0, z: 0 };
const _he = { x: 0, y: 0, z: 0 };
const _ct = { x: 0, y: 0, z: 0 };

export class Bubbles {
  readonly cap: number;
  private mesh: THREE.InstancedMesh | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private geo: THREE.BufferGeometry | null = null;
  private ball: RAPIER_T.Ball | null = null;
  private readonly hit: RagdollRayHit = { id: -1, point: new THREE.Vector3(), normal: new THREE.Vector3(), distance: 0, owner: null };
  readonly animals: AnimalGrip;
  // SoA
  private st: Uint8Array;
  private kind: Uint8Array;
  private x: Float64Array; private y: Float64Array; private z: Float64Array;
  private px: Float64Array; private py: Float64Array; private pz: Float64Array;
  private vx: Float64Array; private vy: Float64Array; private vz: Float64Array;
  private tx: Float64Array; private ty: Float64Array; private tz: Float64Array;
  private age: Float32Array;
  private r: Float32Array;
  private rr: Float32Array;
  private seed: Float32Array;
  /** Wrapped body handle (bit-cast f64) / C03 id / C05 slot, herd. */
  private body: Float64Array;
  private rag: Int32Array;
  private ani: Int32Array;
  private herd: Int32Array;
  private grav: Float32Array; private lin: Float32Array; private ang: Float32Array;
  private mass: Float32Array;
  private ccd: Uint8Array;
  /** The host's own body (no wrapping it during the first 0.4 s). */
  private excl: Float64Array;
  private n = 0;
  /** Ball query state (one bound visitor: no closure per query). */
  private qBest: RAPIER_T.RigidBody | null = null;
  private qMass = 0;
  private qExcl = -1;
  private readonly qVisit = (col: RAPIER_T.Collider): boolean => {
    const b = col.parent();
    if (b && b.isDynamic() && b.handle !== this.qExcl) {
      const m = b.mass();
      if (m > this.qMass) {
        this.qMass = m;
        this.qBest = b;
      }
    }
    return true;
  };
  readonly stats = { fired: 0, wrapped: 0, popped: 0, lastRise: 0, lastWrapKind: null as string | null };

  constructor(private ctx: GameContext, private sound: WeirdSound, private launcher: Launcher) {
    this.cap = WW.bubbleCap;
    const c = this.cap;
    this.st = new Uint8Array(c);
    this.kind = new Uint8Array(c);
    const f64 = () => new Float64Array(c);
    const f32 = () => new Float32Array(c);
    this.x = f64(); this.y = f64(); this.z = f64();
    this.px = f64(); this.py = f64(); this.pz = f64();
    this.vx = f64(); this.vy = f64(); this.vz = f64();
    this.tx = f64(); this.ty = f64(); this.tz = f64();
    this.age = f32(); this.r = f32(); this.rr = f32(); this.seed = f32();
    this.body = f64(); this.rag = new Int32Array(c); this.ani = new Int32Array(c); this.herd = new Int32Array(c);
    this.grav = f32(); this.lin = f32(); this.ang = f32(); this.mass = f32();
    this.ccd = new Uint8Array(c);
    this.excl = f64();
    this.animals = new AnimalGrip(ctx);
  }

  init(): void {
    const { ctx } = this;
    this.geo = new THREE.IcosahedronGeometry(1, 3);
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VS, fragmentShader: FS, transparent: true, depthWrite: false,
      uniforms: { uTime: GLOBAL_UNIFORMS.uTime, uSunDir: GLOBAL_UNIFORMS.uSunDir },
    });
    const m = new THREE.InstancedMesh(this.geo, this.mat, this.cap);
    m.count = 0;
    m.frustumCulled = false;
    m.renderOrder = 5;
    m.castShadow = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'weirdweapons';
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh = m;
    ctx.engine.scene.add(m);
    warmMaterials(ctx, [{ material: this.mat, instanced: true }]);
  }

  get live(): number {
    return this.n;
  }

  get wrapped(): number {
    let k = 0;
    for (let i = 0; i < this.cap; i++) if (this.st[i] === ST_WRAP || this.st[i] === ST_SEEK) k++;
    return k;
  }

  private alloc(): number {
    for (let i = 0; i < this.cap; i++) if (this.st[i] === ST_FREE) return i;
    // full: the oldest flying bubble pops
    let best = -1, bestA = -1;
    for (let i = 0; i < this.cap; i++) if (this.st[i] === ST_FLY && this.age[i] > bestA) { bestA = this.age[i]; best = i; }
    if (best >= 0) this.free(best);
    return best;
  }

  private free(i: number): void {
    if (this.st[i] !== ST_FREE) this.n--;
    this.st[i] = ST_FREE;
    this.kind[i] = 0;
  }

  /** FIRE: one bubble from the wand, drifting along the aim with a wobble. */
  fire(w: WeaponFireContext): void {
    const i = this.alloc();
    if (i < 0) return;
    this.n++;
    this.st[i] = ST_FLY;
    this.kind[i] = 0;
    const p = _p.copy(w.muzzle).addScaledVector(w.dir, 0.8);
    w.host.velocity(_d);
    const s = WW.bubbleSpeed * (0.85 + Math.random() * 0.3);
    // a little spread: bubbles never fly in a perfect line
    _t.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(0.18).add(w.dir).normalize();
    this.x[i] = this.px[i] = p.x;
    this.y[i] = this.py[i] = p.y;
    this.z[i] = this.pz[i] = p.z;
    this.vx[i] = _t.x * s + _d.x * 0.5;
    this.vy[i] = _t.y * s + _d.y * 0.5;
    this.vz[i] = _t.z * s + _d.z * 0.5;
    this.age[i] = 0;
    this.r[i] = this.rr[i] = WW.bubbleRadius * (0.8 + Math.random() * 0.4);
    this.seed[i] = Math.random() * 100;
    this.excl[i] = w.host.excludeBody ? w.host.excludeBody.handle : -1;
    this.stats.fired++;
    this.sound.bubble(false, p.x, p.y, p.z);
  }

  // ───────────────────────────── wrapping ─────────────────────────────
  /** Bounding radius of a body (colliders' extents around its origin). */
  private radiusOf(b: RAPIER_T.RigidBody): number {
    const F = this.ctx.fleet as FleetSystem | undefined;
    let r = 0;
    const bt = b.translation(_rt);
    const bx = bt.x, by = bt.y, bz = bt.z;
    const n = b.numColliders();
    for (let k = 0; k < n; k++) {
      const c = b.collider(k);
      if (!c) continue;
      if (k === 0 && F) {
        const v = F.colliders.get(c.handle);
        if (v) return Math.max(1.2, v.def.body.length * 0.5 * v.scale);
      }
      const ct = c.translation(_ct);
      const off = len3(ct.x - bx, ct.y - by, ct.z - bz);
      let e = 0;
      const st = c.shapeType();
      if (st === RAPIER.ShapeType.Cuboid || st === RAPIER.ShapeType.RoundCuboid) {
        const h = c.halfExtents(_he);
        e = h ? len3(h.x, h.y, h.z) : 1;
      } else if (st === RAPIER.ShapeType.Ball) e = c.radius();
      else if (st === RAPIER.ShapeType.Capsule || st === RAPIER.ShapeType.Cylinder || st === RAPIER.ShapeType.Cone) e = c.halfHeight() + c.radius();
      else e = Math.cbrt(b.mass() / 250);
      r = Math.max(r, off + e);
    }
    return THREE.MathUtils.clamp(r || Math.cbrt(b.mass() / 250), 0.5, 40);
  }

  private wrapsFull(): boolean {
    return this.wrapped >= (this.ctx.quality.level === 'low' ? Math.max(2, WW.wrapCap >> 1) : WW.wrapCap);
  }

  /** Is this body inside a bubble already? */
  holds(handle: number): boolean {
    for (let i = 0; i < this.cap; i++) if (this.st[i] === ST_WRAP && this.kind[i] === K_BODY && this.body[i] === handle) return true;
    return false;
  }

  private beginWrap(i: number): void {
    this.st[i] = ST_WRAP;
    this.age[i] = 0;
    this.stats.wrapped++;
    this.sound.wrap(this.x[i], this.y[i], this.z[i]);
  }

  /** Wrap a dynamic body in bubble i (or a new one when i < 0). */
  wrapBody(b: RAPIER_T.RigidBody, i = -1): boolean {
    if (this.holds(b.handle) || this.wrapsFull()) return false;
    if (i < 0) {
      i = this.alloc();
      if (i < 0) return false;
      this.n++;
    }
    this.kind[i] = K_BODY;
    this.body[i] = b.handle;
    this.grav[i] = b.gravityScale();
    this.lin[i] = b.linearDamping();
    this.ang[i] = b.angularDamping();
    this.ccd[i] = b.isCcdEnabled() ? 1 : 0;
    this.mass[i] = Math.max(1, b.mass());
    b.setGravityScale(WW.floatGravity, true);
    b.setLinearDamping(WW.floatDamping);
    b.setAngularDamping(Math.max(this.ang[i], 1.2));
    b.wakeUp();
    const t = b.translation(_rt);
    this.x[i] = this.px[i] = t.x;
    this.y[i] = this.py[i] = t.y;
    this.z[i] = this.pz[i] = t.z;
    this.ty[i] = t.y; // start height (rise log)
    const v = b.linvel(_rv);
    this.vx[i] = v.x;
    this.vy[i] = v.y;
    this.vz[i] = v.z;
    this.rr[i] = this.radiusOf(b) * WW.wrapPad;
    // a gentle lift-off: the bubble catches it
    _imp.x = -v.x * 0.5 * this.mass[i];
    _imp.y = (2 - v.y * 0.5) * this.mass[i];
    _imp.z = -v.z * 0.5 * this.mass[i];
    b.applyImpulse(_imp, true);
    this.vx[i] -= v.x * 0.5;
    this.vy[i] += 2 - v.y * 0.5;
    this.vz[i] -= v.z * 0.5;
    this.stats.lastWrapKind = 'body';
    this.beginWrap(i);
    return true;
  }

  /** Wrap a C03 body (person): its pelvis is pinned up the float path. */
  wrapPerson(id: number, i = -1): boolean {
    const R = this.ctx.ragdolls;
    if (!R?.pin || !R.alive(id) || this.wrapsFull()) return false;
    for (let k = 0; k < this.cap; k++) if (this.st[k] === ST_WRAP && this.kind[k] === K_PERSON && this.rag[k] === id) return false;
    const p = R.pelvisOf(id, _p);
    if (!p) return false;
    if (i < 0) {
      i = this.alloc();
      if (i < 0) return false;
      this.n++;
    }
    this.kind[i] = K_PERSON;
    this.rag[i] = id;
    this.x[i] = this.px[i] = this.tx[i] = p.x;
    this.y[i] = this.py[i] = this.ty[i] = p.y + 0.6;
    this.z[i] = this.pz[i] = this.tz[i] = p.z;
    this.rr[i] = 1.3 * WW.wrapPad;
    this.mass[i] = 70;
    this.stats.lastWrapKind = 'person';
    this.beginWrap(i);
    return true;
  }

  /** Wrap a C05 animal (slot i in the herd SoA): it floats in its ragdoll, legs paddling. */
  wrapAnimal(slot: number, i = -1): boolean {
    const A = this.animals;
    const info = A.info(slot);
    if (!info || this.wrapsFull()) return false;
    const herd = A.herdOf(slot);
    if (!A.lift(slot, 0, 3, 0)) return false;
    if (i < 0) {
      i = this.alloc();
      if (i < 0) return false;
      this.n++;
    }
    const p = A.pointOf(slot, herd, _p) ?? _p.set(this.x[i], this.y[i], this.z[i]);
    this.kind[i] = K_ANIMAL;
    this.ani[i] = slot;
    this.herd[i] = herd;
    this.x[i] = this.px[i] = this.tx[i] = p.x;
    this.y[i] = this.py[i] = this.ty[i] = p.y + 0.5;
    this.z[i] = this.pz[i] = this.tz[i] = p.z;
    this.rr[i] = Math.max(0.8, info.radius) * WW.wrapPad;
    this.mass[i] = info.mass;
    this.stats.lastWrapKind = info.species;
    this.beginWrap(i);
    return true;
  }

  /** Agent: a bubble at a walking person's feet (LOCAL): they are knocked loose and wrapped once their body exists. */
  seekPerson(p: THREE.Vector3): boolean {
    if (this.wrapsFull()) return false;
    const i = this.alloc();
    if (i < 0) return false;
    this.n++;
    this.ctx.npcs.ragdollHit?.(p.x, p.y + 1, p.z, 0.9, 0, 2.5, 0);
    this.st[i] = ST_SEEK;
    this.kind[i] = 0;
    this.age[i] = 0;
    this.r[i] = this.rr[i] = WW.bubbleRadius;
    this.seed[i] = Math.random() * 100;
    this.x[i] = this.px[i] = this.tx[i] = p.x;
    this.y[i] = this.py[i] = this.ty[i] = p.y + 1;
    this.z[i] = this.pz[i] = this.tz[i] = p.z;
    return true;
  }

  /** Pop bubble i: droplets, the sound, the body's gravity / damping restored (it falls). */
  pop(i: number, silent = false): void {
    const st = this.st[i];
    if (st === ST_FREE || st === ST_POP) return;
    const { ctx } = this;
    if (st === ST_WRAP && this.kind[i] === K_BODY) {
      const b = ctx.physics.world.getRigidBody(this.body[i]);
      if (b) {
        b.setGravityScale(this.grav[i], true);
        b.setLinearDamping(this.lin[i]);
        b.setAngularDamping(this.ang[i]);
        if (!silent) {
          this.stats.lastRise = Math.round((b.translation(_rt).y - this.ty[i]) * 10) / 10;
          this.launcher.trackDrop(b, this.rr[i] / WW.wrapPad);
        }
      }
    } else if (st === ST_WRAP && this.kind[i] === K_PERSON) {
      if (!silent) this.stats.lastRise = Math.round((this.y[i] - this.ty[i]) * 10) / 10;
    }
    this.kind[i] = 0;
    if (silent) {
      this.free(i);
      return;
    }
    this.st[i] = ST_POP;
    this.age[i] = 0;
    this.stats.popped++;
    _p.set(this.x[i], this.y[i], this.z[i]);
    _d.set(0, 1, 0);
    ctx.fx.mist?.(_p, _d, Math.min(3, this.rr[i] * 0.6));
    ctx.fx.sparks(_p, _d, 0.25);
    this.sound.bubble(true, _p.x, _p.y, _p.z);
    ctx.events.emit('weirdweapons.pop', { position: _p, radius: this.rr[i] });
  }

  /** Pop every bubble within r of a LOCAL point (bullets, blasts). */
  popNear(p: THREE.Vector3, r: number): void {
    for (let i = 0; i < this.cap; i++) {
      const st = this.st[i];
      if (st !== ST_FLY && st !== ST_WRAP) continue;
      const rr = r + this.rr[i];
      const dx = this.x[i] - p.x, dy = this.y[i] - p.y, dz = this.z[i] - p.z;
      if (dx * dx + dy * dy + dz * dz < rr * rr) this.pop(i);
    }
  }

  /** Agent: pop every wrapped bubble now. */
  popAll(): number {
    let k = 0;
    for (let i = 0; i < this.cap; i++) if (this.st[i] === ST_WRAP || this.st[i] === ST_FLY) {
      this.pop(i);
      k++;
    }
    return k;
  }

  /** Reset: every bubble goes (bodies restored, no fx). */
  clear(): void {
    for (let i = 0; i < this.cap; i++) {
      if (this.st[i] === ST_FREE) continue;
      if (this.st[i] === ST_POP) this.free(i);
      else this.pop(i, true);
    }
    this.n = 0;
  }

  // ───────────────────────────── per fixed step ─────────────────────────────
  fixedUpdate(dt: number): void {
    if (!this.n) return;
    for (let i = 0; i < this.cap; i++) {
      const st = this.st[i];
      if (st === ST_FREE) continue;
      this.px[i] = this.x[i];
      this.py[i] = this.y[i];
      this.pz[i] = this.z[i];
      this.age[i] += dt;
      if (st === ST_FLY) this.stepFly(i, dt);
      else if (st === ST_WRAP) this.stepWrap(i, dt);
      else if (st === ST_SEEK) this.stepSeek(i);
      else if (st === ST_POP && this.age[i] > 0.12) this.free(i);
    }
  }

  private stepFly(i: number, dt: number): void {
    const { ctx } = this;
    if (this.age[i] > WW.bubbleLife) {
      this.pop(i);
      return;
    }
    const drag = Math.exp(-0.55 * dt);
    const t = this.age[i] + this.seed[i];
    this.vx[i] = this.vx[i] * drag + Math.sin(t * 2.3) * 0.9 * dt;
    this.vy[i] = this.vy[i] * drag + 0.35 * dt + Math.sin(t * 1.7) * 0.6 * dt;
    this.vz[i] = this.vz[i] * drag + Math.cos(t * 2.1) * 0.9 * dt;
    const r = this.r[i];
    const nx = this.x[i] + this.vx[i] * dt, ny = this.y[i] + this.vy[i] * dt, nz = this.z[i] + this.vz[i] * dt;
    const hs = (ctx.weapons as Weapons | undefined)?.hs;
    // the static world pops it (walls, roofs, the ground)
    const step = len3(nx - this.x[i], ny - this.y[i], nz - this.z[i]);
    if (hs && step > 1e-4) {
      _m.set(this.x[i], this.y[i], this.z[i]);
      _d.set(nx - _m.x, ny - _m.y, nz - _m.z).multiplyScalar(1 / step);
      const hit = hs.cast(_m, _d, step + r * 0.6, null, true, WORLD_GROUPS);
      if (hit) {
        this.x[i] = hit.point.x;
        this.y[i] = hit.point.y;
        this.z[i] = hit.point.z;
        this.pop(i);
        return;
      }
    }
    this.x[i] = nx;
    this.y[i] = ny;
    this.z[i] = nz;
    if (this.wrapsFull()) return;
    // a body? (the host's own one is skipped for the first 0.4 s)
    const world = ctx.physics.world;
    if (!this.ball) this.ball = new RAPIER.Ball(r);
    this.ball.radius = r;
    _rt.x = nx;
    _rt.y = ny;
    _rt.z = nz;
    this.qBest = null;
    this.qMass = 0;
    this.qExcl = this.age[i] < 0.4 ? this.excl[i] : -1;
    try {
      world.intersectionsWithShape(_rt, _rot, this.ball, this.qVisit, undefined, BODY_GROUPS);
    } catch {
      this.qBest = null;
    }
    const fb = this.qBest as RAPIER_T.RigidBody | null;
    this.qBest = null;
    if (fb && !this.holds(fb.handle)) {
      this.wrapBody(fb, i);
      return;
    }
    // a person in the air / on the ground (C03 bodies), else a walking one (knocked into a body first)
    const R = ctx.ragdolls;
    if (R?.pin) {
      const id = R.nearest(nx, ny, nz, r + 0.3, this.hit);
      if (id >= 0 && this.wrapPerson(id, i)) return;
      const np = ctx.npcs.nearestPerson?.(nx, ny - 1, nz, r + 0.4, 0, 0, -2, _t) ?? -1;
      if (np >= 0 && ny > _t.y - 0.5 && ny < _t.y + 2.4) {
        ctx.npcs.ragdollHit?.(_t.x, _t.y + 1, _t.z, 0.9, 0, 2.5, 0);
        this.st[i] = ST_SEEK;
        this.age[i] = 0;
        this.tx[i] = _t.x;
        this.ty[i] = _t.y + 1;
        this.tz[i] = _t.z;
        return;
      }
    }
    // an animal
    const a = this.animals.nearest(_p.set(nx, ny - 0.8, nz), r + 1.2, null);
    if (a >= 0) this.wrapAnimal(a, i);
  }

  /** A person just knocked loose: find their C03 body for a few steps, then wrap it. */
  private stepSeek(i: number): void {
    const R = this.ctx.ragdolls;
    const id = R ? R.nearest(this.tx[i], this.ty[i], this.tz[i], 1.6, this.hit) : -1;
    if (id >= 0 && this.wrapPerson(id, i)) return;
    if (this.age[i] > 0.2) this.pop(i);
  }

  private stepWrap(i: number, dt: number): void {
    const { ctx } = this;
    const t = this.age[i];
    if (t > WW.floatS) {
      this.pop(i);
      return;
    }
    const w = 2 * Math.PI * WW.bobHz;
    const k = this.kind[i];
    if (k === K_BODY) {
      const b = ctx.physics.world.getRigidBody(this.body[i]);
      if (!b) {
        this.pop(i, true);
        return;
      }
      const v = b.linvel(_rv);
      // a hard knock (a hit, a blast) pops it: the velocity jumped more than our own forces explain
      const dv = len3(v.x - this.vx[i], v.y - this.vy[i], v.z - this.vz[i]);
      if (t > 0.3 && dv > WW.popDv) {
        this.pop(i);
        return;
      }
      // bob: a ± bobAmp sine riding the rise (force = m · a)
      const m = this.mass[i];
      _imp.x = 0;
      _imp.y = -WW.bobAmp * w * w * Math.sin(w * t) * m * dt;
      _imp.z = 0;
      b.applyImpulse(_imp, true);
      const after = b.linvel(_rv);
      this.vx[i] = after.x;
      this.vy[i] = after.y;
      this.vz[i] = after.z;
      const p = b.translation(_rt);
      this.x[i] = p.x;
      this.y[i] = p.y;
      this.z[i] = p.z;
      return;
    }
    // people / animals: a target point rises at the float speed + bob; the pelvis / centroid is pinned to it
    const rise = (WW.floatGravity * -9.81) / Math.max(0.1, WW.floatDamping);
    this.tx[i] += Math.sin(t * 0.7 + this.seed[i]) * 0.3 * dt;
    this.tz[i] += Math.cos(t * 0.6 + this.seed[i]) * 0.3 * dt;
    const ty = this.ty[i] + rise * t + WW.bobAmp * Math.sin(w * t);
    if (k === K_PERSON) {
      const R = ctx.ragdolls;
      if (!R?.pin || !R.alive(this.rag[i]) || !R.pin(this.rag[i], this.tx[i], ty - 0.6, this.tz[i], WW.personRise, 7)) {
        this.pop(i);
        return;
      }
      const p = R.pelvisOf(this.rag[i], _p);
      if (p) {
        this.x[i] = p.x;
        this.y[i] = p.y + 0.35;
        this.z[i] = p.z;
      }
    } else if (k === K_ANIMAL) {
      const A = this.animals;
      _t.set(this.tx[i], ty - 0.5, this.tz[i]);
      if (!A.pin(this.ani[i], this.herd[i], _t, _z.set(0, 0, 0), 2.5, 7, null, 0)) {
        this.pop(i);
        return;
      }
      const p = A.pointOf(this.ani[i], this.herd[i], _p);
      if (p) {
        this.x[i] = p.x;
        this.y[i] = p.y;
        this.z[i] = p.z;
      }
    }
  }

  // ───────────────────────────── render ─────────────────────────────
  update(alpha: number): void {
    const m = this.mesh;
    if (!m) return;
    if (!this.n) {
      if (m.count) m.count = 0;
      return;
    }
    const a = m.instanceMatrix.array as Float32Array;
    const time = GLOBAL_UNIFORMS.uTime.value;
    let c = 0;
    for (let i = 0; i < this.cap; i++) {
      const st = this.st[i];
      if (st === ST_FREE || st === ST_SEEK) continue;
      const age = this.age[i];
      let r = st === ST_FLY ? this.r[i] * Math.min(1, 0.35 + age * 4) : this.rr[i];
      if (st === ST_WRAP && age < 0.35) {
        // the bubble swells around what it caught
        const k = age / 0.35;
        r = this.r[i] + (this.rr[i] - this.r[i]) * (1 - (1 - k) * (1 - k));
      }
      if (st === ST_POP) r *= 1 + age * 2.5;
      const ph = this.seed[i] + time * 1.0;
      const wob = st === ST_POP ? 0 : 0.07;
      const sx = r * (1 + wob * Math.sin(ph * 6.1)), sy = r * (1 - wob * Math.sin(ph * 6.1 + 0.6)), sz = r * (1 + wob * Math.cos(ph * 5.3));
      const x = this.px[i] + (this.x[i] - this.px[i]) * alpha;
      const y = this.py[i] + (this.y[i] - this.py[i]) * alpha;
      const z = this.pz[i] + (this.z[i] - this.pz[i]) * alpha;
      const o = c * 16;
      a[o] = sx; a[o + 1] = 0; a[o + 2] = 0; a[o + 3] = 0;
      a[o + 4] = 0; a[o + 5] = sy; a[o + 6] = 0; a[o + 7] = 0;
      a[o + 8] = 0; a[o + 9] = 0; a[o + 10] = sz; a[o + 11] = 0;
      a[o + 12] = x; a[o + 13] = y; a[o + 14] = z; a[o + 15] = 1;
      c++;
    }
    m.count = c;
    m.instanceMatrix.needsUpdate = true;
  }

  onShift(delta: THREE.Vector3): void {
    for (let i = 0; i < this.cap; i++) {
      if (this.st[i] === ST_FREE) continue;
      this.x[i] -= delta.x; this.y[i] -= delta.y; this.z[i] -= delta.z;
      this.px[i] -= delta.x; this.py[i] -= delta.y; this.pz[i] -= delta.z;
      this.tx[i] -= delta.x; this.ty[i] -= delta.y; this.tz[i] -= delta.z;
    }
  }

  /** Agent state: the wrapped things' heights. */
  info(): { live: number; wrapped: number; floating: { kind: string; y: number; rise: number; t: number }[] } {
    const out: { kind: string; y: number; rise: number; t: number }[] = [];
    for (let i = 0; i < this.cap; i++) {
      if (this.st[i] !== ST_WRAP) continue;
      const k = this.kind[i];
      out.push({ kind: k === K_BODY ? 'body' : k === K_PERSON ? 'person' : 'animal', y: Math.round(this.y[i] * 10) / 10, rise: Math.round((this.y[i] - this.ty[i] - (k === K_BODY ? 0 : 0)) * 10) / 10, t: Math.round(this.age[i] * 10) / 10 });
    }
    return { live: this.n, wrapped: out.length, floating: out };
  }

  dispose(): void {
    this.clear();
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.dispose();
    }
    this.geo?.dispose();
    this.mat?.dispose();
    this.mesh = null;
  }
}
