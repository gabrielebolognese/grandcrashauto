import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { libMaterial } from '../../core/materials';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext, TrailHandle } from '../../game/contracts';
import type { DestructibleHandle } from '../damage/types';
import { POLICE } from './config';
import { groundNear } from './ground';
import type { PlayerInfo } from './Units';

/**
 * R06 · the helicopters: the police chopper (heat ≥ 4, or ≥ 2 while you fly: it follows a flying player 300 m back)
 * and the news chopper (heat ≥ 3 or a huge crash: circles the story 300 m out, F03 may film from it: `newsCam`).
 * Kinematic flyers (no physics body), our own low-poly model (2 draws: body + rotor), a D01 destructible (shoot it,
 * blast it: it spins down trailing fire and blows up). At night the police one sweeps a SEARCHLIGHT over you: an
 * additive cone mesh + a ground pool decal, NO real light. Positions are LOCAL (top-level scene group: core shifts it).
 */

const CONE_VS = /* glsl */ `
varying float vZ;
varying float vF;
void main() {
  vZ = position.y;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vec3 n = normalize(normalMatrix * normal);
  vF = abs(dot(n, normalize(-mv.xyz)));
  gl_Position = projectionMatrix * mv;
}`;
const CONE_FS = /* glsl */ `
uniform float uK;
varying float vZ;
varying float vF;
void main() {
  float a = uK * pow(1.0 - clamp(vZ, 0.0, 1.0), 1.2) * pow(vF, 1.7);
  gl_FragColor = vec4(vec3(0.92, 0.96, 1.0) * a, 1.0);
}`;
const POOL_VS = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const POOL_FS = /* glsl */ `
uniform float uK;
varying vec2 vUv;
void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float r = dot(p, p);
  float a = uK * exp(-r * 2.6) * (1.0 - smoothstep(0.75, 1.0, r));
  gl_FragColor = vec4(vec3(0.95, 0.97, 1.0) * a, 1.0);
}`;

function paint(g: THREE.BufferGeometry, hex: number): THREE.BufferGeometry {
  const n = g.index ? g.toNonIndexed() : g;
  if (n !== g) g.dispose();
  const c = new THREE.Color(hex);
  const cnt = n.getAttribute('position').count;
  const a = new Float32Array(cnt * 3);
  for (let i = 0; i < cnt; i++) {
    a[i * 3] = c.r;
    a[i * 3 + 1] = c.g;
    a[i * 3 + 2] = c.b;
  }
  n.setAttribute('color', new THREE.BufferAttribute(a, 3));
  if (!n.getAttribute('uv')) n.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(cnt * 2), 2));
  return n;
}

/** Original light helicopter: bubble cabin, slim boom, fin, skids. Nose +Z, origin at the cabin centre. */
function bodyGeometry(main: number, band: number): THREE.BufferGeometry {
  const P: THREE.BufferGeometry[] = [];
  const cab = new THREE.SphereGeometry(1, 14, 10);
  cab.scale(0.95, 0.85, 1.75);
  P.push(paint(cab, main));
  const glass = new THREE.SphereGeometry(1, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.55);
  glass.rotateX(Math.PI / 2 - 0.35);
  glass.scale(0.82, 0.72, 1.05);
  glass.translate(0, 0.12, 0.95);
  P.push(paint(glass, 0x1c2a3a));
  const belt = new THREE.CylinderGeometry(0.97, 0.97, 0.26, 14, 1, true);
  belt.scale(1, 1, 1.78);
  belt.translate(0, -0.2, 0);
  P.push(paint(belt, band));
  const boom = new THREE.CylinderGeometry(0.11, 0.26, 4.6, 8);
  boom.rotateX(Math.PI / 2);
  boom.translate(0, 0.25, -3.6);
  P.push(paint(boom, main));
  const fin = new THREE.BoxGeometry(0.08, 1.2, 0.8);
  fin.translate(0, 0.75, -5.75);
  P.push(paint(fin, band));
  const stab = new THREE.BoxGeometry(1.4, 0.06, 0.4);
  stab.translate(0, 0.28, -5.3);
  P.push(paint(stab, main));
  const trd = new THREE.CylinderGeometry(0.55, 0.55, 0.05, 10);
  trd.rotateZ(Math.PI / 2);
  trd.translate(0.12, 0.85, -5.85);
  P.push(paint(trd, 0x3d3f45));
  const mast = new THREE.CylinderGeometry(0.12, 0.18, 0.5, 8);
  mast.translate(0, 0.98, 0);
  P.push(paint(mast, 0x3d3f45));
  for (const sx of [-0.85, 0.85]) {
    const sk = new THREE.BoxGeometry(0.09, 0.09, 3.0);
    sk.translate(sx, -1.18, 0.1);
    P.push(paint(sk, 0x2a2a2e));
    for (const sz of [-0.7, 0.8]) {
      const st = new THREE.BoxGeometry(0.07, 0.5, 0.07);
      st.translate(sx * 0.85, -0.92, sz);
      P.push(paint(st, 0x2a2a2e));
    }
  }
  // the searchlight pod under the nose + red / white beacons
  const pod = new THREE.BoxGeometry(0.3, 0.25, 0.3);
  pod.translate(0, -0.8, 1.2);
  P.push(paint(pod, 0xfff6dc));
  const bea = new THREE.BoxGeometry(0.14, 0.1, 0.14);
  bea.translate(0, 1.25, -0.2);
  P.push(paint(bea, 0xff3b30));
  const g = mergeGeometries(P, false)!;
  for (const p of P) p.dispose();
  return g;
}

function rotorGeometry(): THREE.BufferGeometry {
  const P: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 2; i++) {
    const b = new THREE.BoxGeometry(0.28, 0.04, 9.6);
    b.rotateY((i * Math.PI) / 2 + 0.2);
    P.push(paint(b, 0x2b2d33));
  }
  const g = mergeGeometries(P, false)!;
  for (const p of P) p.dispose();
  return g;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _d = new THREE.Vector3();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _Y = new THREE.Vector3(0, 1, 0);

export type ChopperRole = 'police' | 'news';

export class Chopper {
  readonly group = new THREE.Group();
  private rotor: THREE.Mesh;
  private cone: THREE.Mesh | null = null;
  private pool: THREE.Mesh | null = null;
  private coneU: { uK: { value: number } } | null = null;
  private poolU: { uK: { value: number } } | null = null;
  readonly vel = new THREE.Vector3();
  /** LOCAL point it looks at (news: the story; police: you). */
  readonly look = new THREE.Vector3();
  readonly aim = new THREE.Vector3();
  state: 'off' | 'in' | 'on' | 'out' | 'down' = 'off';
  private t = 0;
  private orbit = Math.random() * Math.PI * 2;
  private yaw = 0;
  private d: DestructibleHandle | null = null;
  private trail: TrailHandle | null = null;
  private spin = 0;
  private outT = 0;
  /** Last ground heights answered under it / under its goal / under the searchlight (fallbacks for cold cells). */
  private gSelf = 0;
  private gGoal = 0;
  private gAim = 0;
  /** Seconds before it may come back after being shot down. */
  cool = 0;
  downs = 0;
  onDown: (() => void) | null = null;

  constructor(
    private ctx: GameContext,
    readonly role: ChopperRole,
    private P: PlayerInfo,
  ) {
    const mat = libMaterial('vc.flat', ctx);
    const body = new THREE.Mesh(role === 'police' ? bodyGeometry(0x1f2a44, 0xf4f2ee) : bodyGeometry(0xf4f2ee, 0xff7a6b), mat);
    body.castShadow = true;
    this.rotor = new THREE.Mesh(rotorGeometry(), mat);
    this.rotor.position.y = 1.26;
    this.group.add(body, this.rotor);
    this.group.name = `police-${role}-chopper`;
    this.group.userData.owner = 'police';
    this.group.visible = false;
    ctx.engine.scene.add(this.group);
    if (role === 'police') {
      const cu = { uK: { value: 0 } };
      const cm = new THREE.ShaderMaterial({ uniforms: cu, vertexShader: CONE_VS, fragmentShader: CONE_FS, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide });
      const cg = new THREE.CylinderGeometry(1, 0.05, 1, 24, 1, true);
      cg.translate(0, 0.5, 0); // apex (r 0.05) at y 0, the wide end at y 1
      this.cone = new THREE.Mesh(cg, cm);
      this.cone.frustumCulled = false;
      this.cone.renderOrder = 5;
      this.cone.userData.owner = 'police';
      this.cone.visible = false;
      const pu = { uK: { value: 0 } };
      const pm = new THREE.ShaderMaterial({ uniforms: pu, vertexShader: POOL_VS, fragmentShader: POOL_FS, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, polygonOffset: true, polygonOffsetFactor: -4 });
      const pg = new THREE.PlaneGeometry(1, 1);
      pg.rotateX(-Math.PI / 2);
      this.pool = new THREE.Mesh(pg, pm);
      this.pool.renderOrder = 4;
      this.pool.userData.owner = 'police';
      this.pool.visible = false;
      ctx.engine.scene.add(this.cone, this.pool);
      this.coneU = cu;
      this.poolU = pu;
      warmMaterials(ctx, [{ material: cm }, { material: pm }]);
    }
    warmMaterials(ctx, [{ material: mat, shadow: true }]);
  }

  get flying(): boolean {
    return this.state === 'in' || this.state === 'on' || this.state === 'out';
  }

  /** Come in from far away (LOCAL look point). */
  call(): void {
    if (this.state === 'in' || this.state === 'on' || this.state === 'down' || this.cool > 0) return;
    const P = this.P;
    const a = Math.random() * Math.PI * 2;
    const r = this.role === 'news' ? 900 : 700;
    const g = groundNear(this.ctx, P, P.pos.x + Math.sin(a) * r, P.pos.z + Math.cos(a) * r, P.pos.y);
    if (this.state === 'off') {
      this.gSelf = this.gGoal = g;
      this.group.position.set(P.pos.x + Math.sin(a) * r, Math.max(P.pos.y, g) + 180, P.pos.z + Math.cos(a) * r);
      this.vel.set(-Math.sin(a) * 40, 0, -Math.cos(a) * 40);
    }
    this.state = 'in';
    this.t = 0;
    this.group.visible = true;
    this.register();
  }

  /** Leave (fly off and vanish). */
  dismiss(): void {
    if (this.state === 'in' || this.state === 'on') {
      this.state = 'out';
      this.outT = 0;
    }
  }

  /**
   * ASK-T1-mxr31enq · you teleported far: the origin shift left it kilometres away above cold terrain. Flying back
   * (or falling / leaving out there) would probe cold ground every frame: come in again from the ring around you.
   */
  jump(): void {
    if (this.state === 'off') return;
    if (this.state === 'down' || this.state === 'out') {
      this.off();
      return;
    }
    const P = this.P;
    const a = Math.random() * Math.PI * 2;
    const r = this.role === 'news' ? 900 : 700;
    this.group.position.set(P.pos.x + Math.sin(a) * r, P.pos.y + 180, P.pos.z + Math.cos(a) * r);
    this.vel.set(-Math.sin(a) * 40, 0, -Math.cos(a) * 40);
    this.gSelf = this.gGoal = this.gAim = P.pos.y;
    this.aim.set(0, 0, 0);
    this.state = 'in';
    this.t = 0;
    this.d?.setPose(this.group.position);
  }

  private register(): void {
    const dmg = this.ctx.damage;
    if (!dmg || this.d) return;
    this.d = dmg.register({
      kind: 'vehicle', material: 'metal', center: this.group.position, radius: 5.5, hp: POLICE.heli.hp, owner: this,
      resist: { impact: 0.5, fire: 0.2 },
      onHit: () => {},
      onDestroyed: () => this.shotDown(),
    });
  }

  private unregister(): void {
    if (!this.d) return;
    try {
      this.d.unregister();
    } catch {
      /* damage gone */
    }
    this.d = null;
  }

  private shotDown(): void {
    if (this.state === 'down' || this.state === 'off') return;
    this.state = 'down';
    this.t = 0;
    this.spin = 0;
    this.downs++;
    this.trail = this.ctx.fx.attachTrail?.(this.group, _v.set(0, 0.6, -0.8), { fire: 1.2, smoke: 1.4, size: 1.6 }) ?? null;
    this.ctx.events.emit('toast', { text: this.role === 'news' ? '📺 The news chopper is going down!' : '🚁 Chopper down!' });
    this.onDown?.();
  }

  /** `look`: LOCAL point to circle / light (police: you; news: the story). */
  update(dt: number, look: THREE.Vector3, time: number): void {
    if (this.cool > 0) this.cool -= dt;
    if (this.state === 'off') return;
    const ctx = this.ctx;
    const H = POLICE.heli;
    const g = this.group;
    const p = g.position;
    this.t += dt;
    this.look.copy(look);
    if (this.state === 'down') {
      this.vel.y -= 9.81 * dt;
      this.vel.x *= 1 - 0.3 * dt;
      this.vel.z *= 1 - 0.3 * dt;
      this.spin = Math.min(7, this.spin + dt * 4);
      this.yaw += this.spin * dt;
      p.addScaledVector(this.vel, dt);
      _e.set(0.25, this.yaw, 0.35 * Math.sin(this.t * 3));
      g.quaternion.setFromEuler(_e);
      this.rotor.rotation.y += dt * 12;
      const gy = (this.gSelf = groundNear(ctx, this.P, p.x, p.z, this.gSelf));
      if (p.y <= gy + 1.2 || this.t > 14) {
        _v.copy(p);
        _v.y = Math.max(gy, p.y - 1);
        if (ctx.fx.blast) ctx.fx.blast({ position: _v, tier: 'medium', source: 'police.heli' });
        else ctx.damage?.apply({ position: _v, radius: 14, impulse: 14, kind: 'explosion', source: 'police.heli', legacyEvent: true });
        this.off();
        this.cool = 45;
      }
      this.d?.setPose(p);
      return;
    }
    // where to be
    const P = this.P;
    let alt: number, speedMax: number;
    if (this.role === 'news') {
      this.orbit += dt * 0.07;
      _d.set(look.x + Math.sin(this.orbit) * H.newsR, 0, look.z + Math.cos(this.orbit) * H.newsR);
      alt = H.newsAlt;
      speedMax = 55;
    } else if (P.flying) {
      _d.copy(P.pos).addScaledVector(P.fwd, -H.flyDist);
      _d.y = 0;
      alt = Math.max(30, P.pos.y - groundNear(ctx, P, P.pos.x, P.pos.z, P.pos.y - 30) + 25);
      speedMax = Math.max(60, P.speed * 1.15 + 20);
    } else {
      this.orbit += dt * 0.16;
      const lead = 2;
      _d.set(P.pos.x + P.vel.x * lead + Math.sin(this.orbit) * H.radius, 0, P.pos.z + P.vel.z * lead + Math.cos(this.orbit) * H.radius);
      alt = H.alt;
      speedMax = Math.max(55, P.speed * 1.2 + 15);
    }
    if (this.state === 'out') {
      this.outT += dt;
      _d.set(p.x + (p.x - look.x), 0, p.z + (p.z - look.z));
      alt = 260;
      if (this.outT > 18) {
        this.off();
        return;
      }
    }
    const gy = (this.gGoal = groundNear(ctx, P, _d.x, _d.z, this.gGoal));
    this.gSelf = groundNear(ctx, P, p.x, p.z, this.gSelf);
    _d.y = Math.max(gy, this.gSelf) + alt;
    // fly there (arrive behaviour)
    _v.subVectors(_d, p);
    const dist = _v.length();
    const want = Math.min(speedMax, dist * 0.6);
    if (dist > 1e-3) _v.multiplyScalar(want / dist);
    const k = 1 - Math.exp(-1.4 * dt);
    _w.subVectors(_v, this.vel).multiplyScalar(k); // Δv
    this.vel.add(_w);
    p.addScaledVector(this.vel, dt);
    if (this.state === 'in' && dist < 120) this.state = 'on';
    // attitude: face the look point when slow, the flight path when fast; pitch / bank from the acceleration
    const hs = Math.sqrt(this.vel.x * this.vel.x + this.vel.z * this.vel.z);
    const faceYaw = hs > 18 ? Math.atan2(this.vel.x, this.vel.z) : Math.atan2(look.x - p.x, look.z - p.z);
    let dy = faceYaw - this.yaw;
    dy = Math.atan2(Math.sin(dy), Math.cos(dy));
    this.yaw += dy * Math.min(1, dt * 1.6);
    const ax = _w.x / Math.max(dt, 1e-3), az = _w.z / Math.max(dt, 1e-3);
    const fx = Math.sin(this.yaw), fz = Math.cos(this.yaw);
    const fwdA = ax * fx + az * fz, sideA = ax * -fz + az * fx;
    _e.set(Math.max(-0.4, Math.min(0.4, fwdA * 0.03 + hs * 0.004)), this.yaw, Math.max(-0.45, Math.min(0.45, -sideA * 0.035)));
    g.quaternion.setFromEuler(_e);
    this.rotor.rotation.y += dt * 31;
    this.d?.setPose(p, this.yaw);
    if (this.role === 'police') this.light(dt, time);
  }

  /** Night searchlight: lagged, wobbling aim on you; cone from the nose pod to the ground pool. */
  private light(dt: number, time: number): void {
    const cone = this.cone!, pool = this.pool!;
    const night = GLOBAL_UNIFORMS.uNight.value;
    const k = Math.max(0, Math.min(1, (night - 0.25) * 2.5)) * (this.state === 'out' ? 0 : 1);
    if (k <= 0.01) {
      cone.visible = pool.visible = false;
      return;
    }
    const P = this.P;
    const wob = 3.5;
    _v.set(P.pos.x + Math.sin(time * 0.7) * wob, P.pos.y, P.pos.z + Math.cos(time * 0.53) * wob);
    if (this.aim.lengthSq() === 0) this.aim.copy(_v);
    this.aim.lerp(_v, Math.min(1, dt * 2.2));
    const gy = (this.gAim = groundNear(this.ctx, P, this.aim.x, this.aim.z, this.gAim));
    this.aim.y = Math.max(gy, Math.min(this.aim.y, P.pos.y));
    // apex = the pod under the nose
    _w.set(0, -0.8, 1.2).applyQuaternion(this.group.quaternion).add(this.group.position);
    _d.subVectors(this.aim, _w);
    const len = _d.length();
    if (len < 2) {
      cone.visible = pool.visible = false;
      return;
    }
    _d.divideScalar(len);
    const R = len * 0.09;
    cone.position.copy(_w);
    cone.quaternion.setFromUnitVectors(_Y, _d);
    cone.scale.set(R, len, R);
    cone.visible = true;
    this.coneU!.uK.value = 0.3 * k;
    // ground pool: an ellipse stretched along the beam's slant
    const slant = Math.max(0.25, -_d.y);
    pool.position.set(this.aim.x, gy + 0.12, this.aim.z);
    pool.quaternion.setFromAxisAngle(_Y, Math.atan2(_d.x, _d.z));
    pool.scale.set(R * 2.4, 1, (R * 2.4) / slant);
    pool.visible = true;
    this.poolU!.uK.value = 0.85 * k;
  }

  /** Gone (hidden, unregistered). */
  off(): void {
    this.state = 'off';
    this.group.visible = false;
    if (this.cone) this.cone.visible = false;
    if (this.pool) this.pool.visible = false;
    this.trail?.stop();
    this.trail = null;
    this.unregister();
    this.aim.set(0, 0, 0);
  }

  dispose(): void {
    this.off();
    for (const o of [this.group, this.cone, this.pool]) {
      if (!o) continue;
      o.removeFromParent();
    }
    this.group.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).geometry.dispose();
    });
    for (const m of [this.cone, this.pool]) {
      if (!m) continue;
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
  }
}
