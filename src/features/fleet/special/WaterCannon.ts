import * as THREE from 'three';
import { CONFIG } from '../../../config';
import { G, groups } from '../../../core/Physics';
import type { GameContext } from '../../../game/contracts';
import type { Loadout, WeaponDef, HostKind } from '../../weapons/types';
import { specialPoint } from '../gen/build';
import { GenVisual } from '../GenVisual';
import type { SpecialHook, VehicleDef } from '../types';
import { audioOut, glide, noiseBuffer } from './audio';
import { len2 } from '../../../core/math';

/**
 * V02 · The fire truck's water cannon: a 60 m arc of 256 instanced droplets (1 draw call) from the roof monitor,
 * aimed with the camera (X01 crosshair) on a solved ballistic arc. Every 0.1 s where the stream lands: D01 `flood`
 * damage r 3 impulse 6 (pushes debris and cars), people bowled over (C03), it puts out D05 wildfires and burning
 * wrecks (steam puffs) and leaves a mist. 40 s of water, refills in 20 s. It is the X01 weapon `fleet.watercannon`
 * (custom fire) put in the car loadout while you drive the fire truck; without X01, `fleet spray [s]` works anyway.
 */

export const CANNON_ID = 'fleet.watercannon';
const N = 256;
const SPEED = 26;
const MAX_T = 3.2;
const TANK = 40;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _d = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _hv = new THREE.Vector3();
const FWD = new THREE.Vector3(0, 0, 1);
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

interface FireSpread {
  extinguish?(pos: THREE.Vector3, radius: number): void;
  at?(x: number, z: number): number;
}

export interface CannonHost {
  /** Put out fleet wreck fires within r of p; returns how many. */
  extinguishNear(p: THREE.Vector3, r: number): number;
}

export class WaterCannon {
  private mesh: THREE.InstancedMesh;
  private pos = new Float32Array(N * 3);
  private vel = new Float32Array(N * 3);
  private age = new Float32Array(N);
  private life = new Float32Array(N);
  private live = new Uint8Array(N);
  private next = 0;
  private count = 0;
  private acc = 0;
  /** Seconds of spraying left (each X01 shot refreshes it). */
  sprayT = 0;
  /** Seconds of water in the tank. */
  tank = TANK;
  private camAim = false;
  private aim = new THREE.Vector3();
  private nozzle = new THREE.Vector3();
  private v0 = new THREE.Vector3();
  private land = new THREE.Vector3();
  private landV = new THREE.Vector3();
  private tLand = MAX_T;
  private landOk = false;
  private tickT = 0;
  private mistT = 0;
  private emptyToast = false;
  hits = 0;
  extinguished = 0;
  private truck: VehicleDef | null = null;
  private nozzleLocal = new THREE.Vector3();
  private prevIds: string[] | null = null;
  private prevCur: string | null = null;
  private hiss: { ac: AudioContext; src: AudioBufferSourceNode; bp: BiquadFilterNode; g: GainNode } | null = null;
  readonly def: WeaponDef;

  constructor(private readonly ctx: GameContext, private readonly host: CannonHost) {
    const g = new THREE.IcosahedronGeometry(1, 0);
    const mat = new THREE.MeshStandardMaterial({ color: 0xe8f7ff, emissive: 0x18303c, roughness: 0.06, metalness: 0, transparent: true, opacity: 0.62, depthWrite: false });
    this.mesh = new THREE.InstancedMesh(g, mat, N);
    this.mesh.name = 'fleet.waterCannon';
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.perfOwner = 'fleet';
    for (let i = 0; i < N; i++) this.mesh.setMatrixAt(i, ZERO);
    ctx.engine.scene.add(this.mesh);
    this.def = {
      id: CANNON_ID, name: 'Water cannon', icon: '💦', hosts: ['truck'], category: 'tool',
      fire: { mode: 'auto', rate: 10, spreadRad: 0 }, alt: 'none', mag: 400, reloadS: 20,
      projectile: { kind: 'hitscan', speed: SPEED, life: MAX_T, tracerEvery: 0 },
      hit: { kind: 'impact', radius: 3, impulse: 6, fx: 'none', dp: 3 },
      aim: 'camera', color: 0xbfe8ff, sound: 'none',
      blurb: 'Fire truck: a 60 m arc of water. Knocks people over, shoves cars, puts out fires.',
      custom: (w) => this.trigger(w.aim),
    };
  }

  /** Register the X01 weapon once ctx.weapons exists (fleet init). */
  register(): void {
    this.ctx.weapons?.registerWeapon(this.def);
  }

  /** X01 shot (10 / s while FIRE is held): keep spraying toward the crosshair. */
  trigger(aim: THREE.Vector3): void {
    this.aim.copy(aim);
    this.camAim = false;
    this.sprayT = Math.max(this.sprayT, 0.16);
  }

  /** `fleet spray s`: spray for s seconds at the crosshair (follows the camera). */
  spray(seconds: number): string {
    if (this.tank < 1) return 'error: the tank is empty (refills in 20 s)';
    this.sprayT = Math.max(0.2, Math.min(40, seconds));
    this.camAim = true;
    return `spraying ${this.sprayT.toFixed(1)} s at the crosshair (${this.truck ? 'fire truck monitor' : 'from the roof'}, ${Math.round(this.tank)} s of water)`;
  }

  /** SpecialHook part of the driven fire truck: the cannon goes into the car loadout, the old one comes back after. */
  hook(def: VehicleDef): SpecialHook {
    this.truck = def;
    specialPoint(def, 'nozzle', this.nozzleLocal);
    const w = this.ctx.weapons;
    if (w) {
      const L = (w as unknown as { loadoutFor?(k: HostKind): Loadout }).loadoutFor?.('car') ?? null;
      this.prevIds = L ? L.slots.map((sl) => sl.def.id).filter((id) => id !== CANNON_ID) : null;
      this.prevCur = L ? (L.slots[L.current]?.def.id ?? null) : null;
      w.setLoadout('car', [CANNON_ID, ...(this.prevIds ?? [])]);
      w.select(CANNON_ID);
    }
    return {
      dispose: () => {
        this.truck = null;
        this.sprayT = 0;
        const wp = this.ctx.weapons;
        if (wp && this.prevIds) {
          if (this.prevIds.length) wp.setLoadout('car', this.prevIds);
          if (this.prevCur && this.prevCur !== CANNON_ID) wp.select(this.prevCur);
        }
        this.prevIds = null;
        this.prevCur = null;
      },
    };
  }

  get active(): boolean {
    return this.sprayT > 0;
  }

  /** Nozzle (LOCAL world) and the host velocity. */
  private source(): boolean {
    const v = this.ctx.vehicle;
    const o = v.object;
    if (this.ctx.game.mode === 'car' && v.active && o && !v.state.exploded) {
      o.updateMatrixWorld();
      const s = v.visual instanceof GenVisual ? v.visual.scale : 1;
      if (this.truck) this.nozzle.copy(this.nozzleLocal).multiplyScalar(s);
      else this.nozzle.set(0, ((v.visual instanceof GenVisual ? v.visual.info.def.body.height : 1.4) + 0.35) * s, 0.4 * s);
      this.nozzle.applyMatrix4(o.matrixWorld);
      _hv.copy(v.state.velocity);
      return true;
    }
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_d);
    this.nozzle.copy(cam.position).addScaledVector(_d, 1.5);
    this.nozzle.y -= 0.4;
    _hv.set(0, 0, 0);
    return true;
  }

  /** Crosshair point: a camera ray into the world (else 45 m ahead on the ground). */
  private aimFromCamera(): void {
    const cam = this.ctx.engine.camera;
    cam.getWorldDirection(_d);
    const hit = this.ctx.physics.raycast(cam.position, _d, 140, groups(G.ALL, G.WORLD | G.PROP | G.PARKED), this.ctx.vehicle.chassis ?? undefined);
    if (hit && hit.toi > 4) {
      this.aim.copy(cam.position).addScaledVector(_d, hit.toi);
      return;
    }
    _d.y = 0;
    if (_d.lengthSq() < 1e-6) _d.set(0, 0, 1);
    _d.normalize();
    this.aim.copy(this.nozzle).addScaledVector(_d, 45);
    this.aim.y = this.groundAt(this.aim.x, this.aim.z);
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : -1e9;
    } catch {
      return -1e9;
    }
  }

  /** Low-angle ballistic launch velocity from the nozzle to the aim (45° when out of range). */
  private solve(): void {
    const n = this.nozzle, a = this.aim;
    const g = Math.abs(CONFIG.physics.gravity);
    const dx = a.x - n.x, dz = a.z - n.z;
    const d = len2(dx, dz);
    const h = a.y - n.y;
    const v = SPEED;
    let th: number;
    if (d < 0.5) th = -0.6;
    else {
      const v2 = v * v;
      const disc = v2 * v2 - g * (g * d * d + 2 * h * v2);
      th = disc >= 0 ? Math.atan((v2 - Math.sqrt(disc)) / (g * d)) : Math.PI / 4;
    }
    th = THREE.MathUtils.clamp(th, -0.75, 1.1);
    const hx = d < 0.5 ? 0 : dx / d, hz = d < 0.5 ? 1 : dz / d;
    this.v0.set(hx * Math.cos(th), Math.sin(th), hz * Math.cos(th)).multiplyScalar(v);
  }

  /** March the stream centre (0.06 s steps): first hit on world / props / cars / ground. */
  private findLanding(): void {
    const g = Math.abs(CONFIG.physics.gravity);
    const ph = this.ctx.physics;
    const filter = groups(G.ALL, G.WORLD | G.PROP | G.PARKED | G.DEBRIS);
    const ex = this.ctx.vehicle.chassis ?? undefined;
    _a.copy(this.nozzle);
    _b.copy(this.v0).add(_hv);
    const dt = 0.06;
    this.landOk = false;
    for (let t = 0; t < MAX_T; t += dt) {
      _p.copy(_a).addScaledVector(_b, dt);
      _p.y -= 0.5 * g * dt * dt;
      _d.subVectors(_p, _a);
      const len = _d.length();
      if (len > 1e-4) {
        _d.multiplyScalar(1 / len);
        const hit = t > 0.05 ? ph.raycast(_a, _d, len, filter, ex) : null;
        if (hit) {
          this.land.copy(_a).addScaledVector(_d, hit.toi);
          this.landV.copy(_b);
          this.tLand = t + (hit.toi / len) * dt;
          this.landOk = true;
          return;
        }
      }
      const gy = this.groundAt(_p.x, _p.z);
      _b.y -= g * dt;
      if (_p.y <= gy) {
        this.land.set(_p.x, gy, _p.z);
        this.landV.copy(_b);
        this.tLand = t + dt;
        this.landOk = true;
        return;
      }
      _a.copy(_p);
    }
    this.tLand = MAX_T;
  }

  update(dt: number, realDt: number): void {
    const spraying = this.sprayT > 0 && this.tank > 0;
    if (spraying) {
      this.sprayT = Math.max(0, this.sprayT - dt);
      this.tank = Math.max(0, this.tank - dt);
      if (this.tank <= 0 && !this.emptyToast) {
        this.emptyToast = true;
        this.ctx.events.emit('toast', { text: 'Water tank empty: refilling (20 s)', ms: 1800 });
      }
      this.source();
      if (this.camAim) this.aimFromCamera();
      this.solve();
      this.tickT -= dt;
      if (this.tickT <= 0) {
        this.tickT = 0.1;
        this.findLanding();
        if (this.landOk) this.soak();
      }
      // droplets: ~110 / s
      this.acc += dt * 112;
      while (this.acc >= 1) {
        this.acc -= 1;
        this.emit();
      }
    } else {
      this.sprayT = 0;
      this.tank = Math.min(TANK, this.tank + dt * 2);
      if (this.tank >= TANK) this.emptyToast = false;
    }
    this.integrate(dt);
    this.sound(spraying, realDt);
  }

  private emit(): void {
    const i = this.next;
    this.next = (this.next + 1) % N;
    if (!this.live[i]) this.count++;
    this.live[i] = 1;
    const j = 0.045 * SPEED;
    const o = i * 3;
    this.pos[o] = this.nozzle.x;
    this.pos[o + 1] = this.nozzle.y;
    this.pos[o + 2] = this.nozzle.z;
    this.vel[o] = this.v0.x + _hv.x + (Math.random() - 0.5) * j;
    this.vel[o + 1] = this.v0.y + _hv.y + (Math.random() - 0.5) * j;
    this.vel[o + 2] = this.v0.z + _hv.z + (Math.random() - 0.5) * j;
    this.age[i] = Math.random() * 0.016;
    this.life[i] = this.tLand * (0.9 + Math.random() * 0.15) + 0.05;
    this.mesh.visible = true;
  }

  private integrate(dt: number): void {
    if (!this.count) return;
    const g = Math.abs(CONFIG.physics.gravity);
    const drag = Math.exp(-0.08 * dt);
    const m = this.mesh;
    for (let i = 0; i < N; i++) {
      if (!this.live[i]) continue;
      this.age[i] += dt;
      if (this.age[i] >= this.life[i]) {
        this.live[i] = 0;
        this.count--;
        m.setMatrixAt(i, ZERO);
        continue;
      }
      const o = i * 3;
      this.vel[o] *= drag;
      this.vel[o + 2] *= drag;
      this.vel[o + 1] = this.vel[o + 1] * drag - g * dt;
      this.pos[o] += this.vel[o] * dt;
      this.pos[o + 1] += this.vel[o + 1] * dt;
      this.pos[o + 2] += this.vel[o + 2] * dt;
      _d.set(this.vel[o], this.vel[o + 1], this.vel[o + 2]);
      const sp = _d.length();
      if (sp > 1e-3) _q.setFromUnitVectors(FWD, _d.multiplyScalar(1 / sp));
      const r = 0.07 + this.age[i] * 0.1;
      m.setMatrixAt(i, _m.compose(_p.set(this.pos[o], this.pos[o + 1], this.pos[o + 2]), _q, _s.set(r, r, r * 2.8)));
    }
    m.instanceMatrix.needsUpdate = true;
    if (!this.count) m.visible = false;
  }

  /** Where the stream lands (every 0.1 s): flood damage + push, people down, fires out, mist. */
  private soak(): void {
    const ctx = this.ctx;
    const p = this.land;
    const v = this.landV;
    this.hits++;
    const hs = len2(v.x, v.z) || 1;
    _d.set(v.x / hs, 0, v.z / hs);
    ctx.damage?.apply({ position: p, radius: 3, impulse: 6, kind: 'flood', source: 'fleet.watercannon', damage: 3, dir: _d, velocity: v });
    const kx = _d.x * Math.min(14, hs * 0.7), kz = _d.z * Math.min(14, hs * 0.7);
    ctx.npcs.ragdollHit?.(p.x, p.y + 0.9, p.z, 2.4, kx, 2.5, kz);
    ctx.ragdolls?.throwAt(p, 2.4, kx * 0.6, 2.5, kz * 0.6);
    // fires out: D05 wildfire, fleet wrecks (steam where something was burning)
    const fire = (ctx as unknown as { fire?: FireSpread }).fire;
    const burning = (fire?.at?.(p.x, p.z) ?? 0) > 0.05;
    fire?.extinguish?.(p, 6);
    const n = this.host.extinguishNear(p, 6);
    if (n > 0 || burning) {
      this.extinguished += n;
      ctx.fx.steam?.(_a.copy(p).setY(p.y + 0.8), 2.6);
      ctx.fx.steam?.(_b.copy(p).setY(p.y + 1.6), 1.8);
    }
    this.mistT -= 0.1;
    if (this.mistT <= 0) {
      this.mistT = 0.25;
      ctx.fx.mist?.(_a.copy(p).setY(p.y + 0.4), _b.set(-_d.x * 1.5, 2.2, -_d.z * 1.5), 1.6);
    }
  }

  /** Water hiss (filtered noise) while spraying. */
  private sound(on: boolean, realDt: number): void {
    const o = audioOut(this.ctx);
    if (!o) {
      this.stopHiss();
      return;
    }
    if (on && !this.hiss) {
      const src = o.ac.createBufferSource();
      src.buffer = noiseBuffer(o.ac);
      src.loop = true;
      const bp = o.ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 1500;
      bp.Q.value = 0.6;
      const g = o.ac.createGain();
      g.gain.value = 0;
      src.connect(bp).connect(g).connect(o.dest);
      src.start();
      this.hiss = { ac: o.ac, src, bp, g };
    }
    const h = this.hiss;
    if (!h) return;
    glide(h.g.gain, on ? 0.09 : 0, h.ac, on ? 0.05 : 0.12);
    if (!on && h.g.gain.value < 0.003 && realDt > 0) this.stopHiss();
  }

  private stopHiss(): void {
    const h = this.hiss;
    if (!h) return;
    this.hiss = null;
    try {
      h.src.stop();
    } catch {
      /* stopped */
    }
    h.g.disconnect();
  }

  /** Paused / garage: no hiss. */
  silence(): void {
    this.stopHiss();
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < N; i++) {
      this.pos[i * 3] -= dx;
      this.pos[i * 3 + 2] -= dz;
    }
    this.aim.x -= dx;
    this.aim.z -= dz;
    this.land.x -= dx;
    this.land.z -= dz;
  }

  clear(): void {
    this.sprayT = 0;
    this.live.fill(0);
    this.count = 0;
    for (let i = 0; i < N; i++) this.mesh.setMatrixAt(i, ZERO);
    this.mesh.instanceMatrix.needsUpdate = true;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.stopHiss();
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
    this.mesh.dispose();
  }
}
