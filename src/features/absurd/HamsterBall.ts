import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { Handoff, Playable } from '../../game/registry';
import type { CharacterHandle } from '../characters/types';
import { BodyInterpolator, G, groups } from '../../core/Physics';
import { sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { ABSURD } from './config';
import { wakeNear } from './push';
import { popSound, thudSound } from './sound';
import type { AbsurdHost } from './types';

declare module '../../game/contracts' {
  interface PlayerModes {
    /** V07: rolling the Orbit Ball (generic input block: move stick rolls it camera-relative, UP hops, BOOST sprints). */
    ball: true;
  }
}

/**
 * V07 · Orbit Ball: a 12 m transparent hamster ball (1.5 t, restitution 0.55, CCD) with the player running inside it
 * (C01 'run' clip, rate = rolling speed). Its own Playable (mode 'ball'): the move input becomes a torque about the
 * axis ⟂ to it (camera-relative, 120 kN·m, sprint × 1.8, spin capped), UP hops 9 m/s (once per s on the ground). It
 * bounces off cars and shoves them, bowls people over, punches D01 impacts into what it hits; hp ∞. X = POP (the
 * shell bursts, the runner is thrown), R = a new ball on the nearest road. Own chase camera (drag to orbit).
 */

const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _look = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };
const _rw = { x: 0, y: 0, z: 0 };
const _imp = { x: 0, y: 0, z: 0 };

export const SHELL_VS = /* glsl */ `
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;
void main() {
  vUv = uv;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vN = normalize(normalMatrix * normal);
  vV = normalize(-mv.xyz);
  gl_Position = projectionMatrix * mv;
}`;
export const SHELL_FS = /* glsl */ `
uniform float uPop;
varying vec2 vUv;
varying vec3 vN;
varying vec3 vV;
void main() {
  float fres = 1.0 - abs(dot(normalize(vN), normalize(vV)));
  vec2 g = abs(fract(vUv * vec2(24.0, 12.0)) - 0.5);
  float line = smoothstep(0.47, 0.5, max(g.x, g.y));
  float a = 0.05 + 0.55 * pow(fres, 2.4) + line * 0.18;
  vec3 col = mix(vec3(0.86, 0.95, 1.0), vec3(1.0), pow(fres, 3.0));
  gl_FragColor = vec4(col, a * (1.0 - uPop));
}`;

/** Three crossed unit hoops (non-indexed, position + normal): the roll reads. Shared shape of the Orbit Ball and the free balls. */
export function hoopGeometry(): THREE.BufferGeometry {
  const pos: number[] = [];
  const nrm: number[] = [];
  for (let i = 0; i < 3; i++) {
    const t = new THREE.TorusGeometry(1, 0.022, 6, 64);
    if (i === 1) t.rotateX(Math.PI / 2);
    if (i === 2) t.rotateY(Math.PI / 2);
    const ng = t.toNonIndexed();
    pos.push(...(ng.getAttribute('position').array as Float32Array));
    nrm.push(...(ng.getAttribute('normal').array as Float32Array));
    ng.dispose();
    t.dispose();
  }
  const rg = new THREE.BufferGeometry();
  rg.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  rg.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  return rg;
}

const wrap = (a: number) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};

export class HamsterBall implements Playable {
  readonly id = 'absurd.ball';
  readonly mode = 'ball' as const;
  body: RAPIER.RigidBody | null = null;
  private readonly interp = new BodyInterpolator();
  private readonly shell: THREE.Mesh;
  private readonly rings: THREE.Mesh;
  private readonly shellMat: THREE.ShaderMaterial;
  private runner: CharacterHandle | null = null;
  private readonly center = new THREE.Vector3();
  private readonly focusV = new THREE.Vector3();
  private readonly prevV = new THREE.Vector3();
  private hasPrev = false;
  private hopCd = 0;
  private tickT = 0;
  private hitCd = 0;
  private runYaw = 0;
  private grounded = false;
  popped = false;
  private popT = 0;
  hits = 0;
  speed = 0;
  topSpeed = 0;
  /** `absurd ball`: snap the next enter to the nearest road. */
  snapToRoad = false;
  // camera
  private camYaw = 0;
  private camPitch = 0.3;
  private lookIdle = 9;
  private readonly pivot = new THREE.Vector3();
  private camSnap = true;
  private active = false;
  /** Phone HOP / SPRINT buttons (core has no generic UP / BOOST touch buttons). */
  private hopHeld = false;
  private sprintHeld = false;

  constructor(private ctx: GameContext, private host: AbsurdHost) {
    ctx.ui.addButton({ id: 'absurd.hop', slot: 'r2', label: 'HOP', icon: '⤒', modes: ['ball'], touchOnly: true, onHold: (on) => (this.hopHeld = on) });
    ctx.ui.addButton({ id: 'absurd.sprint', slot: 'r3', label: 'SPRINT', icon: '💨', modes: ['ball'], touchOnly: true, onHold: (on) => (this.sprintHeld = on) });
    this.shellMat = new THREE.ShaderMaterial({
      uniforms: { uPop: { value: 0 } }, vertexShader: SHELL_VS, fragmentShader: SHELL_FS,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
    });
    this.shell = new THREE.Mesh(new THREE.SphereGeometry(1, 40, 24), this.shellMat);
    this.shell.name = 'absurd.hamsterBall';
    this.shell.userData.owner = 'absurd';
    this.shell.renderOrder = 5;
    this.shell.visible = false;
    // three hoops (coral, metallic) so the roll reads
    const rg = hoopGeometry();
    this.rings = new THREE.Mesh(rg, sharedStandard({ color: 0xff7a6b, roughness: 0.35, metalness: 0.6 }));
    this.rings.name = 'absurd.hamsterHoops';
    this.rings.userData.owner = 'absurd';
    this.rings.castShadow = true;
    this.rings.visible = false;
  }

  init(): void {
    this.ctx.engine.scene.add(this.shell, this.rings);
    warmMaterials(this.ctx, [{ material: this.shellMat }, { material: this.rings.material as THREE.Material }]);
  }

  private get R(): number {
    return ABSURD.hamster.radius;
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  // ─────────────────────────────── Playable ───────────────────────────────
  enter(h: Handoff): void {
    let x = h.position.x, z = h.position.z, yaw = h.yaw;
    let y = h.grounded || h.agl < 4 ? this.groundAt(x, z) : h.position.y;
    if (this.snapToRoad) {
      this.snapToRoad = false;
      try {
        const r = this.ctx.world.findRespawn(h.position, h.yaw);
        x = r.position.x;
        y = r.position.y;
        z = r.position.z;
        yaw = r.yaw;
        h.velocity.set(0, 0, 0);
      } catch {
        /* here */
      }
    }
    // the car we came from is parked right here: it goes (no 12 m ball inside a car)
    const v = this.ctx.vehicle;
    if (v.active && v.state.position.distanceTo(_p.set(x, y, z)) < this.R + 4) v.despawn();
    this.spawn(x, y + this.R + 0.1, z, h.velocity);
    this.camYaw = yaw;
    this.camSnap = true;
    this.active = true;
    this.host.event('ball', 1, this.center);
  }

  private spawn(x: number, y: number, z: number, vel: THREE.Vector3 | null): void {
    this.removeBody();
    const H = ABSURD.hamster;
    const R = H.radius;
    const world = this.ctx.physics.world;
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic().setTranslation(x, y, z).setCcdEnabled(true).setCanSleep(false).setLinearDamping(0.03).setAngularDamping(0.08),
    );
    const c = world.createCollider(
      RAPIER.ColliderDesc.ball(R).setMass(H.mass).setRestitution(H.restitution).setFriction(1.0).setCollisionGroups(groups(G.PLAYER, G.ALL)),
      body,
    );
    this.ctx.physics.tag(c, { kind: 'player', material: 'plastic' });
    if (vel && vel.lengthSq() > 0.01) {
      body.setLinvel({ x: vel.x, y: vel.y, z: vel.z }, true);
      // rolling: ω = up × v / R
      body.setAngvel({ x: vel.z / R, y: 0, z: -vel.x / R }, true);
    }
    this.body = body;
    this.interp.reset(body);
    this.center.set(x, y, z);
    this.hasPrev = false;
    this.popped = false;
    this.shellMat.uniforms.uPop.value = 0;
    this.shell.visible = this.rings.visible = true;
    if (!this.runner) {
      try {
        this.runner = this.ctx.characters?.create({ look: 'heroic', seed: 0xba11, shadow: true, rubberneck: false, clip: 'run' }) ?? null;
      } catch {
        this.runner = null;
      }
    }
    if (this.runner) this.runner.visible = true;
  }

  exit(): Handoff {
    const out = this.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
    this.removeBody();
    this.shell.visible = this.rings.visible = false;
    this.runner?.dispose();
    this.runner = null;
    this.active = false;
    return out;
  }

  place(h: Handoff): void {
    const y = h.grounded || h.agl < 4 ? this.groundAt(h.position.x, h.position.z) : h.position.y;
    this.spawn(h.position.x, y + this.R + 0.1, h.position.z, h.velocity);
    this.camYaw = h.yaw;
    this.camSnap = true;
  }

  handoff(out: Handoff): Handoff {
    out.position.set(this.center.x, this.center.y - this.R, this.center.z);
    if (this.body && this.ctx.physics.world.getRigidBody(this.body.handle)) {
      const lv = this.body.linvel(_rv);
      out.velocity.set(lv.x, lv.y, lv.z);
    } else out.velocity.set(0, 0, 0);
    out.yaw = this.runYaw;
    out.pitch = 0;
    out.agl = Math.max(0, out.position.y - this.groundAt(out.position.x, out.position.z));
    out.grounded = out.agl < 1;
    return out;
  }

  get focus(): THREE.Vector3 | null {
    return this.active ? this.focusV.copy(this.center) : null;
  }

  get crashed(): boolean {
    return this.popped;
  }

  /** X: the shell bursts, the runner flies. */
  explode(): void {
    if (this.popped || !this.body) return;
    const ctx = this.ctx;
    const lv = this.body.linvel(_rv);
    _v.set(lv.x, lv.y, lv.z);
    this.popped = true;
    this.popT = 0;
    popSound(ctx);
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2;
      _p.set(this.center.x + Math.cos(a) * this.R * 0.9, this.center.y + Math.sin(a * 2) * this.R * 0.5, this.center.z + Math.sin(a) * this.R * 0.9);
      ctx.fx.glassShards(_p, 14);
    }
    ctx.fx.mist?.(this.center, _v, 6);
    ctx.damage?.apply({ position: this.center.clone(), radius: this.R + 2, impulse: 6, kind: 'explosion', source: 'absurd.ballPop', legacyEvent: false });
    const r = this.runner;
    if (r && ctx.ragdolls) {
      _m.copy(r.matrix);
      ctx.ragdolls.launch({
        look: r.appearance, seed: 0xba11, from: { matrix: _m, clip: 'run', t: 0 }, velocity: { x: _v.x, y: _v.y + 6, z: _v.z },
        spin: { x: 3, y: 1, z: -2 }, owner: { kind: 'none', lieTime: 3 }, source: 'blast', conscious: true,
      });
      r.visible = false;
    }
    this.removeBody();
    this.host.event('pop', 1, this.center);
  }

  /** R: a new ball on the nearest road. */
  reset(): void {
    let x = this.center.x, y = this.center.y - this.R, z = this.center.z;
    try {
      const r = this.ctx.world.findRespawn(this.center, this.runYaw);
      x = r.position.x;
      y = r.position.y;
      z = r.position.z;
      this.camYaw = r.yaw;
    } catch {
      y = this.groundAt(x, z);
    }
    this.spawn(x, y + this.R + 0.1, z, null);
    this.camSnap = true;
  }

  interact(): boolean {
    // F: step out of the ball (on foot)
    void this.ctx.control.become('foot');
    return true;
  }

  // ─────────────────────────────── simulation ───────────────────────────────
  fixedUpdate(dt: number): void {
    const b = this.body;
    if (this.popped) {
      this.popT += dt;
      return;
    }
    if (!b || !this.active) return;
    if (!this.ctx.physics.world.getRigidBody(b.handle)) {
      this.body = null;
      return;
    }
    const H = ABSURD.hamster;
    const R = H.radius;
    const ctx = this.ctx;
    const inp = ctx.input.state;
    const t = b.translation(_rt);
    this.center.set(t.x, t.y, t.z);
    const lv = b.linvel(_rv);
    _v.set(lv.x, lv.y, lv.z);
    this.speed = _v.length();
    this.topSpeed = Math.max(this.topSpeed, this.speed);
    const g = this.groundAt(t.x, t.z);
    this.grounded = t.y - R < g + 0.8;
    // drive: a torque about the axis ⟂ to the camera-relative input
    const mx = inp.moveX || 0, my = inp.moveY || 0;
    const mag = Math.min(1, Math.sqrt(mx * mx + my * my));
    if (mag > 0.05) {
      const cy = this.camYaw;
      // forward (sin, cos), right (−cos, sin)
      _d.set(Math.sin(cy) * my - Math.cos(cy) * mx, 0, Math.cos(cy) * my + Math.sin(cy) * mx).normalize();
      _w.set(_d.z, 0, -_d.x); // up × d
      const boost = inp.boost || this.sprintHeld;
      const sprint = boost ? H.sprint : 1;
      const w = b.angvel(_rw);
      const spin = w.x * _w.x + w.y * _w.y + w.z * _w.z;
      if (spin < H.maxSpin * (boost ? 1.35 : 1)) {
        const k = H.torque * sprint * mag * dt * (this.grounded ? 1 : 0.25);
        _imp.x = _w.x * k;
        _imp.y = 0;
        _imp.z = _w.z * k;
        b.applyTorqueImpulse(_imp, true);
      }
      // a little direct push so it climbs kerbs and steers in the air (the runner leans on the shell)
      const push = H.mass * (this.grounded ? 2.2 : 1.2) * sprint * mag * dt;
      _imp.x = _d.x * push;
      _imp.y = 0;
      _imp.z = _d.z * push;
      b.applyImpulse(_imp, true);
    }
    // hop
    if (this.hopCd > 0) this.hopCd -= dt;
    if ((inp.up > 0.5 || inp.jump || this.hopHeld) && this.grounded && this.hopCd <= 0) {
      this.hopCd = H.hopEvery;
      _imp.x = 0;
      _imp.y = H.hop * b.mass();
      _imp.z = 0;
      b.applyImpulse(_imp, true);
      this.host.event('hop', 1, this.center);
    }
    // people, traffic: every 0.1 s
    if ((this.tickT -= dt) <= 0) {
      this.tickT = 0.1;
      if (this.speed > 3) {
        ctx.npcs.ragdollHit?.(t.x + _v.x * 0.08, t.y - R * 0.55, t.z + _v.z * 0.08, R + 0.6, _v.x * 1.1, 3 + this.speed * 0.2, _v.z * 1.1);
        ctx.ragdolls?.throwAt(this.center, R + 1, _v.x * 1.1, 3 + this.speed * 0.2, _v.z * 1.1);
      }
      wakeNear(ctx, this.center, R + 5);
    }
    // hits: a sudden velocity loss → D01 impact at the contact (it never breaks itself)
    if (this.hitCd > 0) this.hitCd -= dt;
    if (this.hasPrev && this.hitCd <= 0) {
      _p.copy(this.prevV).sub(_v);
      const dv = _p.length();
      const pre = this.prevV.length();
      if (dv > 5 && pre > 6) {
        this.hitCd = 0.15;
        this.hits++;
        _p.multiplyScalar(1 / dv);
        const at = this.center.clone().addScaledVector(_p, R);
        ctx.damage?.apply({ position: at, radius: 3.5, impulse: Math.min(70, dv * 2.5), kind: 'impact', source: 'absurd.hamsterBall', velocity: this.prevV.clone(), falloff: 'smooth' });
        ctx.fx.dust(at, Math.min(2.4, dv / 7), 0xe9e2d4);
        thudSound(ctx, Math.min(1, dv / 20));
        if (dv > 12) {
          try {
            ctx.cameraRig.shake(Math.min(0.8, dv / 40), 0.3);
          } catch {
            /* camera */
          }
        }
      }
    }
    this.prevV.copy(_v);
    this.hasPrev = true;
  }

  postStep(): void {
    if (this.body && !this.popped) this.interp.capture(this.body);
  }

  /** Per frame: shell + hoops + runner, the HUD meter, the camera (after the rig). */
  update(dt: number, alpha: number): void {
    if (!this.active) return;
    const ctx = this.ctx;
    const R = this.R;
    if (this.popped) {
      const k = Math.min(1, this.popT / 0.25);
      this.shellMat.uniforms.uPop.value = k;
      this.rings.visible = false;
      if (k >= 1) this.shell.visible = false;
      if (this.popT > 3) this.reset();
    } else if (this.body) {
      this.interp.apply(this.shell, alpha);
      this.shell.scale.setScalar(R);
      this.rings.position.copy(this.shell.position);
      this.rings.quaternion.copy(this.shell.quaternion);
      this.rings.scale.setScalar(R * 0.995);
      this.center.copy(this.shell.position);
      // the runner: feet on the inside bottom, facing the roll, run rate = rolling speed
      const r = this.runner;
      if (r) {
        const sp = Math.sqrt(this.prevV.x * this.prevV.x + this.prevV.z * this.prevV.z);
        if (sp > 0.8) this.runYaw += wrap(Math.atan2(this.prevV.x, this.prevV.z) - this.runYaw) * Math.min(1, dt * 6);
        const inp = ctx.input.state;
        const pushing = Math.abs(inp.moveX) + Math.abs(inp.moveY) > 0.05;
        r.play(sp > 1 || pushing ? 'run' : 'idle', 0.25, THREE.MathUtils.clamp(sp / 4.5, 0.6, 3));
        r.setPose(this.center.x, this.center.y - R + 0.14, this.center.z, this.runYaw);
      }
    }
    if (this.host.meterDue()) this.host.meter('⚪', -1, `${Math.round(this.speed * 3.6)} km/h${this.popped ? ' · POP!' : ''}`);
    this.camera(ctx.engine.realDt);
  }

  private camera(realDt: number): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const dt = Math.min(0.1, Math.max(0, realDt));
    const st = ctx.input.state;
    const lx = st.lookX || 0, ly = st.lookY || 0;
    if (Math.abs(lx) + Math.abs(ly) > 0.01) {
      this.camYaw = wrap(this.camYaw - lx * 0.0045);
      this.camPitch = THREE.MathUtils.clamp(this.camPitch + ly * 0.0045, -0.1, 1.2);
      this.lookIdle = 0;
    } else this.lookIdle += dt;
    // follow the roll after 1.5 s without look input
    const sp = Math.sqrt(this.prevV.x * this.prevV.x + this.prevV.z * this.prevV.z);
    if (this.lookIdle > 1.5 && sp > 4) this.camYaw += wrap(Math.atan2(this.prevV.x, this.prevV.z) - this.camYaw) * (1 - Math.exp(-dt * 1.2));
    const R = this.R;
    _look.copy(this.center).addScaledVector(UP, R * 0.4);
    if (this.camSnap) this.pivot.copy(_look);
    else this.pivot.lerp(_look, 1 - Math.exp(-dt * 10));
    const dist = R * 2.9 + Math.min(14, sp * 0.25);
    const cp = Math.cos(this.camPitch);
    _d.set(Math.sin(this.camYaw) * cp, -Math.sin(this.camPitch), Math.cos(this.camYaw) * cp);
    cam.position.copy(this.pivot).addScaledVector(_d, -dist);
    const g = this.groundAt(cam.position.x, cam.position.z);
    if (cam.position.y < g + 1.2) cam.position.y = g + 1.2;
    _m.lookAt(cam.position, this.pivot, UP);
    cam.quaternion.setFromRotationMatrix(_m);
    const fov = 60 + Math.min(14, sp * 0.3);
    if (Math.abs(cam.fov - fov) > 0.05 || cam.far < CONFIG.camera.far) {
      cam.fov += (fov - cam.fov) * Math.min(1, dt * 3);
      cam.far = Math.max(cam.far, CONFIG.camera.far);
      cam.updateProjectionMatrix();
    }
    this.camSnap = false;
  }

  originShift(dx: number, dz: number): void {
    this.center.x -= dx;
    this.center.z -= dz;
    this.pivot.x -= dx;
    this.pivot.z -= dz;
  }

  stats(): Record<string, unknown> {
    return { speedKmh: Math.round(this.speed * 3.6), topKmh: Math.round(this.topSpeed * 3.6), grounded: this.grounded, hits: this.hits, popped: this.popped };
  }

  private removeBody(): void {
    const b = this.body;
    if (b && this.ctx.physics.world.getRigidBody(b.handle)) this.ctx.physics.removeBody(b);
    this.body = null;
  }

  dispose(): void {
    this.removeBody();
    this.runner?.dispose();
    this.runner = null;
    this.shell.removeFromParent();
    this.rings.removeFromParent();
    this.shell.geometry.dispose();
    this.rings.geometry.dispose();
    this.shellMat.dispose();
  }
}
