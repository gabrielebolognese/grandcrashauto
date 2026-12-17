import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { BodyInterpolator, G, groups } from '../../core/Physics';
import { sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { DestructibleHandle } from '../damage/types';
import { ABSURD } from './config';
import { hoopGeometry, SHELL_FS } from './HamsterBall';
import { wakeNear } from './push';
import { popSound, thudSound } from './sound';

/**
 * V07-b · Free-rolling Orbit Balls (spawnable `absurd.ball`, `absurd balls [n]` avalanche): riderless 12 m hamster
 * balls that roll downhill, bounce off each other and the traffic, bowl people over and punch D01 impacts into what
 * they hit. Each is a D01 destructible (hp, its own collider bound, blasts push it): bullets / blasts / fire POP it
 * (glass burst + an air shove that can pop the next one). ≤ 8 at once (the oldest pops), 3 min each, gone > 900 m.
 * Drawn as TWO instanced meshes (shells + hoops with instance colours): 2 draw calls for all of them.
 */

const CAP = 8;
const HOOP_COLORS = [0xff7a6b, 0x5cc8d6, 0xffe39a, 0xb8a6e8, 0x9ee0c8, 0xffb38a, 0xff7a6b, 0x5cc8d6];

const SHELL_VS_INST = /* glsl */ `
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;
void main() {
  vUv = uv;
  vec4 lp = vec4(position, 1.0);
  vec3 n = normal;
#ifdef USE_INSTANCING
  lp = instanceMatrix * lp;
  n = mat3(instanceMatrix) * n;
#endif
  vec4 mv = modelViewMatrix * lp;
  vN = normalize(normalMatrix * n);
  vV = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}`;

const _o = new THREE.Object3D();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _zero = new THREE.Matrix4().makeScale(0, 0, 0);
const _col = new THREE.Color();
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };

interface Ball {
  slot: number;
  body: RAPIER.RigidBody;
  collider: number;
  interp: BodyInterpolator;
  handle: DestructibleHandle | null;
  readonly center: THREE.Vector3;
  readonly prevV: THREE.Vector3;
  hasPrev: boolean;
  hitCd: number;
  tickT: number;
  age: number;
  alive: boolean;
  /** D01 killed it (popped next step, outside D01's apply loop). */
  popDue: boolean;
  speed: number;
}

export class FreeBalls {
  private readonly shells: THREE.InstancedMesh;
  private readonly hoops: THREE.InstancedMesh;
  private readonly shellMat: THREE.ShaderMaterial;
  private readonly slots: (Ball | null)[] = new Array(CAP).fill(null);
  /** Spawn order (oldest first): the oldest pops when a 9th arrives. */
  private readonly order: Ball[] = [];
  spawned = 0;
  popped = 0;
  hits = 0;
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext) {
    this.shellMat = new THREE.ShaderMaterial({
      uniforms: { uPop: { value: 0 } }, vertexShader: SHELL_VS_INST, fragmentShader: SHELL_FS,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
    });
    this.shells = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 40, 24), this.shellMat, CAP);
    this.shells.name = 'absurd.freeBalls';
    this.shells.renderOrder = 5;
    const hoopMat = sharedStandard({ color: 0xffffff, roughness: 0.35, metalness: 0.6 });
    this.hoops = new THREE.InstancedMesh(hoopGeometry(), hoopMat, CAP);
    this.hoops.name = 'absurd.freeBallHoops';
    this.hoops.castShadow = true;
    for (let i = 0; i < CAP; i++) {
      this.shells.setMatrixAt(i, _zero);
      this.hoops.setMatrixAt(i, _zero);
      this.hoops.setColorAt(i, _col.setHex(HOOP_COLORS[i]));
    }
    for (const m of [this.shells, this.hoops]) {
      m.userData.owner = 'absurd';
      // instance matrices are LOCAL world poses written every frame from the (shifted) interpolators
      m.userData.noOriginShift = true;
      m.frustumCulled = false;
      m.visible = false;
      m.count = 0;
    }
  }

  init(): void {
    this.ctx.engine.scene.add(this.shells, this.hoops);
    warmMaterials(this.ctx, [
      { material: this.shellMat, instanced: true, geometry: this.shells.geometry },
      { material: this.hoops.material as THREE.Material, instanced: 'color', shadow: true, geometry: this.hoops.geometry },
    ]);
    this.offs.push(this.ctx.events.on('physicsBudget.cleanup', () => this.clear()));
  }

  get count(): number {
    return this.order.length;
  }

  private get R(): number {
    return ABSURD.hamster.radius;
  }

  /** A riderless ball resting on (x, groundY, z) LOCAL, optionally already moving. */
  spawn(x: number, groundY: number, z: number, vel?: THREE.Vector3 | null, spin = true): Ball | null {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    if (!world) return null;
    let slot = this.slots.indexOf(null);
    if (slot < 0) {
      const old = this.order[0];
      if (old) this.pop(old, false);
      slot = this.slots.indexOf(null);
      if (slot < 0) return null;
    }
    const H = ABSURD.hamster;
    const F = ABSURD.free;
    const R = H.radius;
    const y = groundY + R + 0.1;
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(x, y, z).setCcdEnabled(true).setLinearDamping(F.linDamp).setAngularDamping(F.angDamp).setCanSleep(true),
    );
    const c = world.createCollider(
      RAPIER.ColliderDesc.ball(R).setMass(F.mass).setRestitution(H.restitution).setFriction(1.0).setCollisionGroups(groups(G.DEBRIS, G.ALL)),
      body,
    );
    ctx.physics.tag(c, { kind: 'debris', material: 'plastic' });
    if (vel && vel.lengthSq() > 0.01) {
      body.setLinvel({ x: vel.x, y: vel.y, z: vel.z }, true);
      if (spin) body.setAngvel({ x: vel.z / R, y: 0, z: -vel.x / R }, true);
    }
    const b: Ball = {
      slot, body, collider: c.handle, interp: new BodyInterpolator(), handle: null, center: new THREE.Vector3(x, y, z),
      prevV: new THREE.Vector3(), hasPrev: false, hitCd: 0, tickT: Math.random() * 0.1, age: 0, alive: true, popDue: false, speed: 0,
    };
    b.interp.reset(body);
    const dmg = ctx.damage;
    if (dmg) {
      try {
        const h = dmg.register({
          kind: 'misc', material: 'soft', center: b.center, radius: R, hp: F.hp, owner: b, pushBody: body, height: 2 * R,
          resist: { impact: 0.12, shake: 0, crush: 0.4, flood: 0 },
          onHit: () => {},
          onDestroyed: () => {
            b.popDue = true;
          },
        });
        h.bindCollider(c.handle);
        b.handle = h;
      } catch {
        b.handle = null;
      }
    }
    this.slots[slot] = b;
    this.order.push(b);
    this.spawned++;
    this.shells.visible = this.hoops.visible = true;
    this.shells.count = this.hoops.count = Math.max(this.shells.count, slot + 1);
    return b;
  }

  /** Spawn handle (registry SpawnHandle shape). */
  handleOf(b: Ball): { readonly alive: boolean; readonly position: THREE.Vector3 | null; despawn(): void } {
    return {
      get alive() {
        return b.alive;
      },
      get position() {
        return b.alive ? b.center : null;
      },
      despawn: () => this.remove(b),
    };
  }

  /** `absurd balls [n]`: n balls dropped on the road ahead, bouncing back down it toward the camera. */
  avalanche(n: number): number {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    cam.getWorldDirection(_d);
    _d.y = 0;
    if (_d.lengthSq() < 1e-4) _d.set(0, 0, 1);
    _d.normalize();
    const focus = ctx.vehicle.active ? ctx.vehicle.state.position : cam.position;
    const R = this.R;
    let made = 0;
    const count = Math.max(1, Math.min(CAP, n | 0));
    for (let i = 0; i < count; i++) {
      const ahead = 55 + i * 2.2 * R + Math.random() * 8;
      const side = (Math.random() - 0.5) * 3 * R;
      const x = focus.x + _d.x * ahead - _d.z * side;
      const z = focus.z + _d.z * ahead + _d.x * side;
      let g = 0;
      try {
        g = ctx.world.groundHeightAt(x, z);
        if (!Number.isFinite(g)) g = 0;
      } catch {
        g = 0;
      }
      _v.set(-_d.x * (9 + Math.random() * 5), -4 - Math.random() * 3, -_d.z * (9 + Math.random() * 5));
      if (this.spawn(x, g + 14 + i * 7, z, _v)) made++;
    }
    if (made) ctx.events.emit('toast', { text: `⚪ Hamster-ball avalanche ×${made}!` });
    return made;
  }

  fixedUpdate(dt: number): void {
    if (!this.order.length) return;
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const R = this.R;
    const F = ABSURD.free;
    const focus = ctx.vehicle.active ? ctx.vehicle.state.position : ctx.engine.camera.position;
    for (let k = this.order.length - 1; k >= 0; k--) {
      const b = this.order[k];
      if (!b) continue; // a pop's shove removed more than one
      if (!world.getRigidBody(b.body.handle)) {
        this.remove(b);
        continue;
      }
      b.age += dt;
      const t = b.body.translation(_rt);
      b.center.set(t.x, t.y, t.z);
      if (b.popDue || b.age > F.lifeS) {
        this.pop(b, true);
        continue;
      }
      const dx = t.x - focus.x, dz = t.z - focus.z;
      if (dx * dx + dz * dz > F.farM * F.farM || t.y < -200) {
        this.remove(b);
        continue;
      }
      const lv = b.body.linvel(_rv);
      _v.set(lv.x, lv.y, lv.z);
      b.speed = _v.length();
      // people, traffic: every 0.1 s
      if ((b.tickT -= dt) <= 0) {
        b.tickT = 0.1;
        if (b.speed > 3) {
          ctx.npcs.ragdollHit?.(t.x + _v.x * 0.08, t.y - R * 0.55, t.z + _v.z * 0.08, R + 0.6, _v.x * 1.1, 3 + b.speed * 0.2, _v.z * 1.1);
          ctx.ragdolls?.throwAt(b.center, R + 1, _v.x * 1.1, 3 + b.speed * 0.2, _v.z * 1.1);
          wakeNear(ctx, b.center, R + 5);
        }
      }
      // hits: a sudden velocity loss → D01 impact at the contact (never itself: sourceRef)
      if (b.hitCd > 0) b.hitCd -= dt;
      if (b.hasPrev && b.hitCd <= 0) {
        _p.copy(b.prevV).sub(_v);
        const dv = _p.length();
        if (dv > 5 && b.prevV.lengthSq() > 36) {
          b.hitCd = 0.15;
          this.hits++;
          _p.multiplyScalar(1 / dv);
          const at = b.center.clone().addScaledVector(_p, R);
          ctx.damage?.apply({ position: at, radius: 3.5, impulse: Math.min(70, dv * 2.5), kind: 'impact', source: 'absurd.freeBall', sourceRef: b, velocity: b.prevV.clone(), falloff: 'smooth' });
          ctx.fx.dust(at, Math.min(2.4, dv / 7), 0xe9e2d4);
          thudSound(ctx, Math.min(1, dv / 20) * 0.8);
        }
      }
      b.prevV.copy(_v);
      b.hasPrev = true;
    }
  }

  postStep(): void {
    for (let k = 0; k < this.order.length; k++) this.order[k].interp.capture(this.order[k].body);
  }

  update(alpha: number): void {
    if (!this.order.length) {
      if (this.shells.visible) {
        this.shells.visible = this.hoops.visible = false;
        this.shells.count = this.hoops.count = 0;
      }
      return;
    }
    const R = this.R;
    for (let k = 0; k < this.order.length; k++) {
      const b = this.order[k];
      b.interp.apply(_o, alpha);
      _o.scale.setScalar(R);
      _o.updateMatrix();
      this.shells.setMatrixAt(b.slot, _o.matrix);
      _o.scale.setScalar(R * 0.995);
      _o.updateMatrix();
      this.hoops.setMatrixAt(b.slot, _o.matrix);
      b.handle?.setPose(_o.position);
    }
    this.shells.instanceMatrix.needsUpdate = true;
    this.hoops.instanceMatrix.needsUpdate = true;
  }

  /** The shell bursts: glass ring, mist, an air shove (it can pop the next ball). */
  pop(b: Ball, fx: boolean): void {
    if (!b.alive) return;
    const ctx = this.ctx;
    if (fx) {
      const R = this.R;
      popSound(ctx);
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        _p.set(b.center.x + Math.cos(a) * R * 0.9, b.center.y + Math.sin(a * 2) * R * 0.5, b.center.z + Math.sin(a) * R * 0.9);
        ctx.fx.glassShards(_p, 12);
      }
      ctx.fx.mist?.(b.center, b.prevV, 6);
      this.popped++;
      const at = b.center.clone();
      this.remove(b);
      // the air shove a beat later (it can pop the next ball: a chain of pops)
      ctx.damage?.schedule({ position: at, radius: R + 4, impulse: 7, kind: 'explosion', source: 'absurd.ballPop', legacyEvent: false }, 0.08);
      ctx.events.emit('absurd.toy', { kind: 'freePop', value: 1, position: at });
      return;
    }
    this.remove(b);
  }

  remove(b: Ball): void {
    if (!b.alive) return;
    b.alive = false;
    const world = this.ctx.physics.world;
    const h = b.handle;
    b.handle = null;
    if (h) {
      try {
        h.unregister();
      } catch {
        /* gone */
      }
    }
    if (world.getRigidBody(b.body.handle)) this.ctx.physics.removeBody(b.body);
    this.slots[b.slot] = null;
    const i = this.order.indexOf(b);
    if (i >= 0) this.order.splice(i, 1);
    this.shells.setMatrixAt(b.slot, _zero);
    this.hoops.setMatrixAt(b.slot, _zero);
    this.shells.instanceMatrix.needsUpdate = true;
    this.hoops.instanceMatrix.needsUpdate = true;
    let top = 0;
    for (let s = 0; s < CAP; s++) if (this.slots[s]) top = s + 1;
    this.shells.count = this.hoops.count = top;
  }

  originShift(dx: number, dz: number): void {
    for (const b of this.order) {
      b.center.x -= dx;
      b.center.z -= dz;
    }
  }

  /** `absurd balls pop`: every ball bursts (with a ripple of a beat between them). */
  popAll(): void {
    for (let i = 0; i < this.order.length; i++) this.order[i].age = Math.max(this.order[i].age, ABSURD.free.lifeS - 0.12 * (i + 1));
  }

  clear(): void {
    while (this.order.length) this.remove(this.order[this.order.length - 1]);
  }

  stats(): Record<string, unknown> {
    let fastest = 0;
    for (const b of this.order) fastest = Math.max(fastest, b.speed);
    return { free: this.order.length, spawned: this.spawned, popped: this.popped, hits: this.hits, fastestKmh: Math.round(fastest * 3.6) };
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.clear();
    this.shells.removeFromParent();
    this.hoops.removeFromParent();
    this.shells.geometry.dispose();
    this.hoops.geometry.dispose();
    this.shells.dispose();
    this.hoops.dispose();
    this.shellMat.dispose();
  }
}
