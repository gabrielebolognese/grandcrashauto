import * as THREE from 'three';
import { G, groups, RAPIER } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { sfxClunk } from '../../vehicle/sfx';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { FleetVehicleHandle } from '../fleet/types';
import { weaponDef } from '../weapons/registry';
import type { WeaponHost, WeaponMount, WeaponTarget } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import { MCFG } from './config';
import {
  armourGeo, DROP_EXIT, DROP_HINGE, HOOD_BARRELS, HOOD_MUZZLE_Z, PLOUGH_RISE, PLOUGH_W, PLOUGH_Y0, ploughProfile, POD_TUBES,
  TURRET_MUZZLE, TURRET_PIVOT,
} from './geometry';
import type { Hardware } from './Hardware';
import {
  K_DROP_BOX, K_DROP_HATCH, K_HOOD_BARREL, K_HOOD_BASE, K_HUB, K_PLOUGH, K_POD, K_SPIKE_BAR, K_TURRET_BASE, K_TURRET_HEAD,
} from './Hardware';
import { frameFromDef, newFrame } from './MountPoints';
import type { MountSound } from './sound';
import { MOUNT_PRESETS, type MountFrame, type MountLoadout, type MountPreset } from './types';

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _inv = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _v = new THREE.Vector3();
const _f = new THREE.Vector3();
const _l = new THREE.Vector3();
const _s = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler();
const UP = new THREE.Vector3(0, 1, 0);
const _rv = { x: 0, y: 0, z: 0 };
const _rv2 = { x: 0, y: 0, z: 0 };

const wrapPi = (a: number) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};
const easeOutBounce = (t: number): number => {
  const n = 7.5625, d = 2.75;
  if (t < 1 / d) return n * t * t;
  if (t < 2 / d) return n * (t -= 1.5 / d) * t + 0.75;
  if (t < 2.5 / d) return n * (t -= 2.25 / d) * t + 0.9375;
  return n * (t -= 2.625 / d) * t + 0.984375;
};
const mount = (name: string, store?: string): WeaponMount => ({ name, local: new THREE.Vector3(), dir: new THREE.Vector3(0, 0, 1), store });

/** Cars chasers are made of (the first ones that exist). */
const CHASE_DEFS = ['muscle2', 'muscle', 'pickup', 'suv', 'sports', 'sedan', 'van'];

/** One armed AI vehicle. */
interface Carrier {
  v: FleetVehicle;
  L: MountLoadout;
  preset: MountPreset | 'custom';
  frame: MountFrame;
  paint: THREE.Color;
  /** X01 host root (not in the scene): the fleet vehicle's interpolated pose each frame. */
  obj: THREE.Object3D;
  host: WeaponHost;
  chase: boolean;
  wasPinned: boolean;
  yaw: number;
  pitch: number;
  /** Gun burst: > 0 = firing for that long, < 0 = pausing. */
  burst: number;
  /** Next round per gun (0 = turret minigun, 1 = hood guns). */
  gunT: Float32Array;
  podT: number;
  volley: number;
  volleyT: number;
  mineT: number;
  recoil: Float32Array;
  headKick: number;
  hatch: number;
  bolt: number;
  landed: boolean;
  armour: THREE.Mesh | null;
  plough: number;
  ploughBody: number;
  stuckT: number;
  reverseT: number;
  near: boolean;
}

/**
 * V08 slice C · armed AI vehicles (`mounts.equip(handle, preset)`, `mount ai`, `mount chase`): fleet vehicles carry
 * the same hardware as the player (drawn by the shared `Hardware` instancing, matrices from the fleet vehicle's
 * interpolated pose every frame = floating-origin free), are X01 hosts of their own (kind 'ai', team 'hostile') and
 * fire through `weapons.fireFrom` from the visible barrels / tubes / chute at the player: turret bursts (slewed at
 * 180°/s), hood guns when you are in their cone, homing volleys from the roof pod, mines when you are behind them.
 * A plough is a real wedge collider on their body (they launch whatever they ram, you included); hub spikes burst
 * your tyres on contact. Chasers steer at you (fleet 'cruise' heading + speed), back out when stuck and give up
 * beyond the leash.
 */
export class Carriers {
  readonly list: Carrier[] = [];
  /** Plough collider handle → carrier. */
  private ploughs = new Map<number, Carrier>();
  private player: WeaponTarget | null = null;
  private findT = 0;
  private tmpT: WeaponTarget[] = [];
  private armourGeos = new Map<string, THREE.BufferGeometry>();
  private launchedAt = new Map<number, number>();
  readonly stats = { equipped: 0, rounds: 0, missiles: 0, mines: 0, launched: 0, bursts: 0, killed: 0 };

  constructor(
    private ctx: GameContext,
    private hw: Hardware,
    private sound: MountSound,
  ) {}

  private get fleet(): FleetSystem | null {
    return (this.ctx.features.fleet as unknown as FleetSystem | undefined) ?? null;
  }
  private get w(): Weapons | null {
    const w = this.ctx.weapons as Weapons | undefined;
    return w && typeof w.fireFrom === 'function' ? w : null;
  }

  get count(): number {
    return this.list.length;
  }

  // ─────────────────────────────── equip ───────────────────────────────
  /** Bolt a preset (or a loadout) on a fleet vehicle ('none' = take it off). */
  equip(handle: FleetVehicleHandle | number, preset: MountPreset | 'none' | MountLoadout, o: { chase?: boolean } = {}): boolean {
    const fleet = this.fleet;
    if (!fleet) return false;
    const v = (typeof handle === 'number' ? fleet.vehicles.find((x) => x.id === handle) : fleet.vehicles.find((x) => x === (handle as unknown))) ?? null;
    if (!v || !v.alive || v.dead) return false;
    const old = this.list.find((c) => c.v === v);
    if (preset === 'none') {
      if (old) this.remove(old, true);
      return !!old;
    }
    const L = typeof preset === 'string' ? PRESETS_REF[preset] : preset;
    if (!L) return false;
    if (old) this.remove(old, false);
    while (this.list.length >= Math.max(1, MCFG.ai.max)) this.remove(this.list[0], true);
    const frame = newFrame();
    try {
      frameFromDef(v.def, v.scale, frame);
    } catch (err) {
      console.warn('[mounts] measuring an AI vehicle failed', err);
      return false;
    }
    const obj = new THREE.Object3D();
    obj.matrixAutoUpdate = false;
    const mounts: WeaponMount[] = [mount('gunL'), mount('gunR'), mount('tur.L', 'minigun'), mount('tur.R', 'minigun')];
    for (let i = 0; i < POD_TUBES.length; i++) mounts.push(mount(`pod.${i}`));
    const c: Carrier = {
      v, L: { ...L }, preset: typeof preset === 'string' ? preset : 'custom', frame,
      paint: new THREE.Color(v.paintHex()), obj,
      host: {
        id: `mounts.ai.${v.id}`, kind: 'ai', team: 'hostile', object: obj, mounts, aim: 'boresight',
        velocity: (out) => out.copy(v.preVel),
        excludeBody: v.body,
      },
      chase: !!o.chase, wasPinned: v.pinned,
      yaw: 0, pitch: 0, burst: -Math.random() * MCFG.ai.burstOff, gunT: new Float32Array(2),
      podT: 1.5 + Math.random() * MCFG.ai.podJitter, volley: 0, volleyT: 0, mineT: 0,
      recoil: new Float32Array(2), headKick: 0, hatch: 0, bolt: 0, landed: false, armour: null,
      plough: -1, ploughBody: -1, stuckT: 0, reverseT: 0, near: true,
    };
    if (c.L.armour) c.armour = this.makeArmour(v, frame);
    if (c.chase) {
      v.pinned = true;
      if (v.ai !== 'cruise') v.setAi('cruise', 12);
    }
    this.list.push(c);
    this.stats.equipped++;
    this.sound.ratchet();
    return true;
  }

  /** Spawn n armed chasers behind the player (preset per car, 'mixed' = cycle). */
  spawnChase(preset: MountPreset | 'mixed', n: number, defId?: string): number {
    const fleet = this.fleet;
    const v = this.ctx.vehicle;
    if (!fleet) return 0;
    const focus = v.active && v.object ? v.object : this.ctx.engine.camera;
    const px = focus.position.x, py = focus.position.y, pz = focus.position.z;
    _f.set(0, 0, 1).applyQuaternion(focus.quaternion);
    _f.y = 0;
    if (_f.lengthSq() < 1e-4) _f.set(0, 0, 1);
    _f.normalize();
    const fx = _f.x, fz = _f.z;
    const yaw = Math.atan2(fx, fz);
    const A = MCFG.ai;
    const def = defId && fleet.def(defId) ? defId : null;
    let made = 0;
    for (let i = 0; i < n; i++) {
      const id = def ?? CHASE_DEFS.filter((d) => !!fleet.def(d))[i % 4] ?? 'sedan';
      const back = A.spawnBack + Math.floor(i / 2) * A.spawnGap;
      const side = (i % 2 ? -1 : 1) * 3.2;
      const x = px - fx * back - fz * side;
      const z = pz - fz * back + fx * side;
      const y = this.ctx.world.groundHeightAt(x, z);
      const vel = v.active ? v.state.velocity.clone() : new THREE.Vector3();
      vel.y = 0;
      const h = fleet.spawn(id, { position: new THREE.Vector3(x, Number.isFinite(y) ? y : py, z), yaw }, { ai: 'cruise', speed: 20, velocity: vel });
      if (!h) continue;
      const p = preset === 'mixed' ? MOUNT_PRESETS[i % MOUNT_PRESETS.length] : preset;
      if (this.equip(h, p, { chase: true })) made++;
    }
    return made;
  }

  /** Equip the n nearest fleet vehicles around the player. */
  armNearby(preset: MountPreset | 'mixed', n: number, chase: boolean, radius = 160): number {
    const fleet = this.fleet;
    if (!fleet) return 0;
    const focus = this.ctx.vehicle.active && this.ctx.vehicle.object ? this.ctx.vehicle.object.position : this.ctx.engine.camera.position;
    const ch = this.ctx.vehicle.chassis;
    const cands = fleet.vehicles.filter((x) => x.alive && !x.dead && x.body && x.body !== ch && !this.list.some((c) => c.v === x) && x.position.distanceToSquared(focus) < radius * radius);
    cands.sort((a, b) => a.position.distanceToSquared(focus) - b.position.distanceToSquared(focus));
    let made = 0;
    for (const x of cands) {
      if (made >= n) break;
      // a vehicle the player drives (become fleet.*) is not an AI
      if (x.body && ch && x.body.handle === ch.handle) continue;
      const p = preset === 'mixed' ? MOUNT_PRESETS[made % MOUNT_PRESETS.length] : preset;
      if (this.equip(x, p, { chase })) made++;
    }
    return made;
  }

  clear(): number {
    const n = this.list.length;
    for (let i = this.list.length - 1; i >= 0; i--) this.remove(this.list[i], true);
    return n;
  }

  private remove(c: Carrier, fx: boolean): void {
    const i = this.list.indexOf(c);
    if (i >= 0) this.list.splice(i, 1);
    this.removePlough(c);
    if (c.armour) {
      c.armour.removeFromParent();
      c.armour = null;
    }
    if (c.chase && c.v.alive) {
      c.v.pinned = c.wasPinned;
      if (!c.v.dead) c.v.setAi('cruise', 14);
    }
    if (fx && c.v.alive && c.near) {
      this.ctx.fx.sparks(_p.copy(c.frame.roof).applyMatrix4(c.obj.matrix), UP, 0.5);
      sfxClunk(this.ctx, 0.5);
    }
  }

  private makeArmour(v: FleetVehicle, f: MountFrame): THREE.Mesh | null {
    let live = 0;
    for (const c of this.list) if (c.armour) live++;
    if (live >= 6) return null; // a per-shape mesh each: capped (draw calls)
    const key = `${v.def.id}|${v.scale.toFixed(2)}`;
    let g = this.armourGeos.get(key);
    if (!g) {
      try {
        g = armourGeo(f);
      } catch {
        return null;
      }
      this.armourGeos.set(key, g);
    }
    const m = new THREE.Mesh(g, this.hw.mat);
    m.name = 'mounts-armour-ai';
    m.castShadow = true;
    m.matrixAutoUpdate = false;
    m.frustumCulled = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'mounts';
    this.ctx.engine.scene.add(m);
    return m;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** Between Hardware.begin() and end(): think, aim, fire, push every carrier's pieces. */
  update(dt: number): void {
    if (!this.list.length) return;
    const ctx = this.ctx;
    const T = this.playerTarget(dt);
    const cam = ctx.engine.camera.position;
    const dd = MCFG.ai.drawDist;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const c = this.list[i];
      const v = c.v;
      if (!v.alive || !v.body) {
        this.remove(c, false);
        continue;
      }
      if (v.dead) {
        this.blowOff(c);
        this.stats.killed++;
        this.remove(c, false);
        continue;
      }
      c.host.excludeBody = v.body;
      c.obj.position.copy(v.position);
      c.obj.quaternion.copy(v.quaternion);
      c.obj.updateMatrix();
      c.obj.matrixWorld.copy(c.obj.matrix);
      c.near = c.obj.position.distanceToSquared(cam) < dd * dd;
      if (c.bolt < 9) c.bolt += dt;
      if (!c.landed && c.bolt >= MCFG.boltS * 0.55) {
        c.landed = true;
        if (c.near && c.obj.position.distanceToSquared(cam) < 80 * 80) {
          ctx.fx.sparks(_p.copy(c.frame.roof).applyMatrix4(c.obj.matrix), UP, 0.6);
          sfxClunk(ctx, 0.6);
        }
      }
      this.updatePlough(c);
      this.think(c, T, dt);
      if (c.near) this.render(c);
      else if (c.armour) c.armour.visible = false;
    }
  }

  /** The player as an X01 target (playerSource's live object, found once). */
  private playerTarget(dt: number): WeaponTarget | null {
    const ctx = this.ctx;
    if (ctx.game.state !== 'driving') return null;
    if (this.player) {
      this.player.refresh?.();
      return this.player.alive() ? this.player : null;
    }
    this.findT -= dt;
    const w = this.w;
    if (!w || this.findT > 0) return null;
    this.findT = 1;
    const at = ctx.vehicle.active && ctx.vehicle.object ? ctx.vehicle.object.position : ctx.engine.camera.position;
    const list = w.targets(at, 60, this.tmpT);
    this.player = list.find((t) => t.key === 'player') ?? null;
    list.length = 0;
    return this.player;
  }

  private think(c: Carrier, T: WeaponTarget | null, dt: number): void {
    const A = MCFG.ai;
    const v = c.v;
    const f = c.frame;
    const s = f.scale;
    const L = c.L;
    // animation decay
    const rs = Math.max(0.02, MCFG.hood.recoilS);
    c.recoil[0] = Math.max(0, c.recoil[0] - dt / rs);
    c.recoil[1] = Math.max(0, c.recoil[1] - dt / rs);
    c.headKick = Math.max(0, c.headKick - dt / rs);
    c.hatch = Math.max(0, c.hatch - dt / Math.max(0.05, MCFG.dropper.closeS));
    if (!T) {
      this.idleTurret(c, dt);
      return;
    }
    // target in the carrier's frame
    _inv.copy(c.obj.matrix).invert();
    _p.copy(T.pos).applyMatrix4(_inv);
    const d = _p.length();
    if (c.chase) this.steer(c, T, d, dt);
    // one burst rhythm for all its guns: on for burstOn s, off for ~burstOff s
    if (c.burst < 0) {
      c.burst += dt;
      if (c.burst >= 0) c.burst = A.burstOn;
    } else {
      c.burst -= dt;
      if (c.burst <= 0) c.burst = -A.burstOff * (0.7 + Math.random() * 0.6);
    }
    // turret: slew at the target (lead a little), bursts while on target
    const w = this.w;
    if (L.roof === 'turret') {
      _p2.copy(T.pos).addScaledVector(T.vel, 0.12).applyMatrix4(_inv);
      _p2.x -= f.roof.x;
      _p2.y -= f.roof.y + TURRET_PIVOT * s;
      _p2.z -= f.roof.z;
      const ty = Math.atan2(_p2.x, _p2.z);
      const T0 = MCFG.turret;
      const tp = THREE.MathUtils.clamp(Math.atan2(_p2.y, Math.sqrt(_p2.x * _p2.x + _p2.z * _p2.z)), THREE.MathUtils.degToRad(T0.pitchMin), THREE.MathUtils.degToRad(T0.pitchMax));
      const dy = wrapPi(ty - c.yaw);
      const my = THREE.MathUtils.degToRad(T0.yawRate) * dt;
      c.yaw = wrapPi(c.yaw + THREE.MathUtils.clamp(dy, -my, my));
      const mp = THREE.MathUtils.degToRad(T0.pitchRate) * dt;
      c.pitch += THREE.MathUtils.clamp(tp - c.pitch, -mp, mp);
      for (let i = 0; i < 2; i++) this.turretMuzzle(c, i, c.host.mounts[2 + i].local);
      if (w && d < A.gunRange && Math.abs(dy) < 0.12) this.guns(c, T, 'minigun', dt, 0);
    } else this.idleTurret(c, 0);
    if (L.hood === 'guns') {
      for (let i = 0; i < 2; i++) {
        const b = HOOD_BARRELS[i];
        c.host.mounts[i].local.set(b[0], b[1], b[2] + HOOD_MUZZLE_Z).multiplyScalar(s).add(f.hood);
      }
      // in the cone ahead (± 10°)
      if (w && d < A.gunRange && _p.z > 0 && Math.abs(_p.x) < _p.z * 0.18) this.guns(c, T, 'mg', dt, 1);
    }
    if (L.roof === 'pod' && w) {
      for (let i = 0; i < POD_TUBES.length; i++) {
        const t = POD_TUBES[i];
        c.host.mounts[4 + i].local.set(t[0], t[1], t[2] + 0.1).multiplyScalar(s).add(f.roof);
      }
      c.podT -= dt;
      if (c.podT <= 0 && c.volley <= 0 && d < A.podRange && d > 22 && _p.z > -d * 0.3) {
        c.volley = c.preset === 'artillery' ? 6 : 2;
        c.volleyT = 0;
        c.podT = A.podEvery + Math.random() * A.podJitter;
      }
      if (c.volley > 0) {
        c.volleyT -= dt;
        if (c.volleyT <= 0) {
          c.volleyT = 0.18;
          c.volley--;
          const id = weaponDef('carHoming') ? 'carHoming' : weaponDef('rocket') ? 'rocket' : null;
          if (id) {
            w.fireFrom(c.host, id, { target: T });
            this.stats.missiles++;
          } else c.volley = 0;
        }
      }
    }
    if (L.rear === 'mines' && d < A.mineRange && _p.z < -2) {
      c.mineT -= dt;
      if (c.mineT <= 0) {
        c.mineT = A.mineEvery;
        this.dropMine(c);
      }
    }
  }

  private idleTurret(c: Carrier, dt: number): void {
    if (c.L.roof !== 'turret' || dt <= 0) return;
    c.yaw += wrapPi(0 - c.yaw) * Math.min(1, dt * 1.5);
    c.pitch += (0.07 - c.pitch) * Math.min(1, dt * 1.5);
  }

  /** Burst fire of a gun at the target (rate × rateK, aim error `spread` m). */
  private guns(c: Carrier, T: WeaponTarget, id: string, dt: number, gi: number): void {
    const A = MCFG.ai;
    const w = this.w;
    const def = weaponDef(id);
    if (!w || !def || c.burst <= 0) return;
    c.gunT[gi] -= dt;
    const every = 1 / Math.max(0.5, def.fire.rate * A.rateK);
    let n = 0;
    while (c.gunT[gi] <= 0 && n < 2) {
      c.gunT[gi] += every;
      n++;
      _v.set((Math.random() - 0.5) * 2, (Math.random() - 0.5) * 1.2, (Math.random() - 0.5) * 2).multiplyScalar(A.spread).add(T.pos);
      w.fireFrom(c.host, id, { at: _v });
      this.stats.rounds++;
      if (gi === 0) c.headKick = 1;
      else c.recoil[this.stats.rounds & 1] = 1;
    }
    if (c.gunT[gi] < -every) c.gunT[gi] = 0;
  }

  private dropMine(c: Carrier): void {
    const ex = this.ctx.features.explosives;
    if (!ex) return;
    const f = c.frame;
    _p.set(DROP_EXIT[0], DROP_EXIT[1], DROP_EXIT[2]).multiplyScalar(f.scale).add(f.rear).applyMatrix4(c.obj.matrix);
    _f.set(0, 0, 1).applyQuaternion(c.obj.quaternion);
    const D = MCFG.dropper;
    _v.copy(c.v.preVel).multiplyScalar(D.carry).addScaledVector(_f, -D.kickBack);
    _v.y -= D.kickDown;
    if (!ex.dropMine(_p, _v)) return;
    c.hatch = 1;
    this.stats.mines++;
    if (c.near) this.sound.drop(_p);
  }

  /** Chase steering: fleet 'cruise' heading at a point ahead of the player, speed by the gap; back out when stuck. */
  private steer(c: Carrier, T: WeaponTarget, d: number, dt: number): void {
    const A = MCFG.ai;
    const v = c.v;
    if (v.held || v.editor) return;
    if (d > A.leash) {
      c.chase = false;
      v.pinned = c.wasPinned;
      v.setAi('cruise', 15);
      return;
    }
    if (v.ai !== 'cruise') v.setAi('cruise', 10);
    const q = v.quaternion;
    const yaw = Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.x * q.x));
    _f.set(Math.sin(yaw), 0, Math.cos(yaw));
    const vF = v.preVel.dot(_f);
    if (c.reverseT > 0) {
      c.reverseT -= dt;
      v.speed = -7;
      v.heading = yaw;
      return;
    }
    const ps = Math.sqrt(T.vel.x * T.vel.x + T.vel.z * T.vel.z);
    const lead = Math.min(1.2, d / 40);
    const tx = T.pos.x + T.vel.x * lead - v.position.x;
    const tz = T.pos.z + T.vel.z * lead - v.position.z;
    v.heading = Math.atan2(tx, tz);
    const want = d > 45 ? Math.max(ps + A.chaseBoost, 24) : d > 14 ? ps + A.chaseNear : Math.max(ps * 0.9, 6);
    v.speed = Math.min(A.chaseMax, want);
    // stuck against something: reverse 1.4 s
    if (Math.abs(vF) < 1.2 && v.speed > 5) c.stuckT += dt;
    else c.stuckT = Math.max(0, c.stuckT - dt);
    if (c.stuckT > 2.5) {
      c.stuckT = 0;
      c.reverseT = 1.4;
    }
  }

  // ─────────────────────────────── plough (a real wedge on their body) ───────────────────────────────
  private updatePlough(c: Carrier): void {
    if (c.L.front !== 'plough') return;
    const b = c.v.body;
    if (!b) return;
    const world = this.ctx.physics.world;
    if (c.plough >= 0 && c.ploughBody === b.handle && world.getCollider(c.plough)) return;
    this.removePlough(c);
    const f = c.frame;
    const sx = THREE.MathUtils.clamp((f.halfW * 2 + MCFG.plough.extraWidth) / PLOUGH_W, 0.5, 4);
    const sy = ploughSY(f);
    const hw = (PLOUGH_W / 2) * sx;
    const pts: number[] = [];
    for (const [z, y] of ploughProfile()) {
      pts.push(-hw, y * sy, f.zf + z * sy);
      pts.push(hw, y * sy, f.zf + z * sy);
    }
    const desc = RAPIER.ColliderDesc.convexHull(new Float32Array(pts));
    if (!desc) return;
    desc
      .setDensity(0)
      .setFriction(MCFG.plough.friction)
      .setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min)
      .setRestitution(0)
      .setCollisionGroups(groups(G.PARKED, G.WORLD | G.PLAYER | G.PROP | G.PARKED | G.DEBRIS))
      .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
      .setContactForceEventThreshold(200);
    const col = world.createCollider(desc, b);
    this.ctx.physics.tag(col, { kind: 'parkedCar', material: 'metal', data: { fleet: c.v.id, mount: 'plough' } });
    c.plough = col.handle;
    c.ploughBody = b.handle;
    this.ploughs.set(col.handle, c);
  }

  private removePlough(c: Carrier): void {
    if (c.plough < 0) return;
    this.ploughs.delete(c.plough);
    const world = this.ctx.physics.world;
    const col = world.getCollider(c.plough);
    if (col) this.ctx.physics.removeCollider(col);
    c.plough = -1;
    c.ploughBody = -1;
  }

  /** A contact: one of our AI ploughs launching what it rams, or AI hub spikes on the player's tyres. True = handled. */
  onContact(h1: number, h2: number): boolean {
    if (!this.list.length) return false;
    if (this.ploughs.size) {
      const a = this.ploughs.get(h1), b = this.ploughs.get(h2);
      if (a || b) {
        this.plough(a ?? b!, a ? h2 : h1);
        return true;
      }
    }
    this.spikes(h1, h2);
    return false;
  }

  private plough(c: Carrier, otherHandle: number): void {
    const ctx = this.ctx;
    const world = ctx.physics.world;
    const other = world.getCollider(otherHandle);
    const body = other?.parent();
    const mine = c.v.body;
    if (!other || !body || !mine || !body.isDynamic() || body.handle === mine.handle) return;
    const now = ctx.engine.time;
    const last = this.launchedAt.get(body.handle);
    const P = MCFG.plough;
    if (last !== undefined && now - last < P.cooldown) return;
    _f.set(0, 0, 1).applyQuaternion(c.obj.quaternion);
    const lv = mine.linvel(_rv);
    const ov = body.linvel(_rv2);
    const closing = (lv.x - ov.x) * _f.x + (lv.y - ov.y) * _f.y + (lv.z - ov.z) * _f.z;
    if (closing < P.minClosing) return;
    this.launchedAt.set(body.handle, now);
    if (this.launchedAt.size > 64) this.launchedAt.clear();
    const m = body.mass();
    const up = Math.min(P.launchMax, P.launchK * closing);
    body.applyImpulse({ x: _f.x * closing * 0.12 * m, y: up * m, z: _f.z * closing * 0.12 * m }, true);
    _l.set(1, 0, 0).applyQuaternion(c.obj.quaternion);
    const spin = Math.min(4.5, 0.12 * closing);
    const av = body.angvel(_rv2);
    body.setAngvel({ x: av.x + _l.x * spin, y: av.y, z: av.z + _l.z * spin }, true);
    this.stats.launched++;
    const bt = body.translation(_rv);
    _p.set(bt.x, bt.y, bt.z);
    try {
      ctx.damage?.apply({ position: _p, radius: 2, impulse: 0, kind: 'impact', source: 'mounts.plough', sourceRef: c.host, damage: closing * 4.5 * P.dmgK, push: false });
    } catch (err) {
      console.warn('[mounts] AI plough damage failed', err);
    }
    ctx.fx.sparks(_p2.copy(c.obj.position).addScaledVector(_f, c.frame.zf + 0.6), _f, Math.min(1, closing / 25));
    this.sound.plough(Math.min(1, closing / 30));
    const ch = ctx.vehicle.chassis;
    if (ch && body.handle === ch.handle) ctx.cameraRig.shake(Math.min(0.45, closing / 60), 0.4);
    ctx.events.emit('mounts.plough', { position: _p, speed: closing });
  }

  /** AI hub spikes / spike bar touching the player's chassis: the player's nearest tyre bursts. */
  private spikes(h1: number, h2: number): void {
    const ctx = this.ctx;
    const ch = ctx.vehicle.chassis;
    const fleet = this.fleet;
    const pv = ctx.vehicle as unknown as { burstTyre?: (i: number, cause?: string) => boolean; state: { flatTyres?: number } };
    if (!ch || !fleet || !pv.burstTyre) return;
    const fa = fleet.colliders.get(h1), fb = fleet.colliders.get(h2);
    if (!fa === !fb) return;
    const fv = (fa ?? fb)!;
    let c: Carrier | null = null;
    for (const x of this.list) if (x.v === fv && (x.L.hubs || x.L.front === 'spikes')) c = x;
    if (!c) return;
    const mine = ctx.physics.world.getCollider(fa ? h2 : h1);
    if (!mine || mine.parent()?.handle !== ch.handle) return;
    const vis = ctx.vehicle.visual;
    const o = ctx.vehicle.object;
    if (!vis || !o) return;
    o.updateMatrix();
    // nearest of the player's wheels to one of the carrier's spike points
    const reach = MCFG.spikes.reach + vis.dims.wheelRadius;
    let best = -1;
    let bd = reach * reach;
    const f = c.frame;
    const ws = fv.info.wheels;
    for (let wi = 0; wi < vis.wheels.length && wi < 4; wi++) {
      _p.copy(vis.wheels[wi].pivot.position).applyMatrix4(o.matrix);
      if (c.L.hubs) {
        for (const w of ws) {
          _l.set(w.x + (w.x >= 0 ? 0.45 : -0.45), w.r, w.z).multiplyScalar(fv.scale).applyMatrix4(c.obj.matrix);
          const d = _l.distanceToSquared(_p);
          if (d < bd) (bd = d), (best = wi), _p2.copy(_l);
        }
      }
      if (c.L.front === 'spikes') {
        _l.set(0, f.front.y, f.zf + 0.4 * f.scale).applyMatrix4(c.obj.matrix);
        const d = _l.distanceToSquared(_p);
        if (d < bd) (bd = d), (best = wi), _p2.copy(_l);
      }
    }
    const flat = pv.state.flatTyres ?? 0;
    if (best < 0 || flat & (1 << best)) return;
    if (!pv.burstTyre(best, 'spikes')) return;
    this.stats.bursts++;
    ctx.fx.sparks(_p2, UP, 0.7);
    this.sound.pop(_p2);
    ctx.events.emit('mounts.spikes', { position: _p2 });
  }

  // ─────────────────────────────── drawing ───────────────────────────────
  private turretMuzzle(c: Carrier, i: number, out: THREE.Vector3): THREE.Vector3 {
    const f = c.frame;
    const mz = TURRET_MUZZLE[i];
    _e.set(-c.pitch, c.yaw, 0, 'YXZ');
    out.set(mz[0], mz[1], mz[2]).applyEuler(_e);
    out.y += TURRET_PIVOT;
    return out.multiplyScalar(f.scale).add(f.roof);
  }

  private render(c: Carrier): void {
    const hw = this.hw;
    const R = c.obj.matrix;
    const L = c.L;
    const f = c.frame;
    const s = f.scale;
    const paint = c.paint;
    const t = c.bolt / Math.max(0.05, MCFG.boltS);
    const dy = t >= 1 ? 0 : MCFG.boltDrop * (1 - easeOutBounce(Math.max(0, t))) * s;
    _s.set(s, s, s);
    if (L.roof === 'turret') {
      _m.compose(_p.set(f.roof.x, f.roof.y + dy, f.roof.z), _q.identity(), _s);
      hw.push(K_TURRET_BASE, _m2.multiplyMatrices(R, _m), paint);
      _e.set(-c.pitch, c.yaw, 0, 'YXZ');
      _q.setFromEuler(_e);
      _v.set(0, 0, -0.05 * c.headKick).applyQuaternion(_q);
      _m.compose(_p.set(f.roof.x + _v.x * s, f.roof.y + dy + (TURRET_PIVOT + _v.y) * s, f.roof.z + _v.z * s), _q, _s);
      hw.push(K_TURRET_HEAD, _m2.multiplyMatrices(R, _m), paint);
    } else if (L.roof === 'pod') {
      _m.compose(_p.set(f.roof.x, f.roof.y + dy, f.roof.z), _q.identity(), _s);
      hw.push(K_POD, _m2.multiplyMatrices(R, _m), paint);
    }
    if (L.hood === 'guns') {
      _m.compose(_p.set(f.hood.x, f.hood.y + dy, f.hood.z), _q.identity(), _s);
      hw.push(K_HOOD_BASE, _m2.multiplyMatrices(R, _m), paint);
      for (let i = 0; i < 2; i++) {
        const b = HOOD_BARRELS[i];
        const kick = MCFG.hood.recoil * c.recoil[i];
        _m.compose(_p.set(f.hood.x + b[0] * s, f.hood.y + dy + b[1] * s, f.hood.z + (b[2] - kick) * s), _q.identity(), _s);
        hw.push(K_HOOD_BARREL, _m2.multiplyMatrices(R, _m), paint);
      }
    }
    if (L.rear === 'mines') {
      _m.compose(_p.set(f.rear.x, f.rear.y + dy, f.rear.z), _q.identity(), _s);
      hw.push(K_DROP_BOX, _m2.multiplyMatrices(R, _m), paint);
      _q2.setFromAxisAngle(_l.set(1, 0, 0), THREE.MathUtils.degToRad(MCFG.dropper.hatchDeg) * c.hatch);
      _m.compose(_p.set(f.rear.x + DROP_HINGE[0] * s, f.rear.y + dy + DROP_HINGE[1] * s, f.rear.z + DROP_HINGE[2] * s), _q2, _s);
      hw.push(K_DROP_HATCH, _m2.multiplyMatrices(R, _m), paint);
    }
    if (L.front === 'plough') {
      const sx = THREE.MathUtils.clamp((f.halfW * 2 + MCFG.plough.extraWidth) / PLOUGH_W, 0.5, 4);
      const sy = ploughSY(f);
      _m.compose(_p.set(0, dy, f.zf), _q.identity(), _s.set(sx, sy, sy));
      hw.push(K_PLOUGH, _m2.multiplyMatrices(R, _m), paint);
      _s.set(s, s, s);
    } else if (L.front === 'spikes') {
      _m.compose(_p.set(f.front.x, f.front.y + dy, f.front.z), _q.identity(), _s.set(THREE.MathUtils.clamp((f.halfW * 2) / 1.9, 0.5, 4), s, s));
      hw.push(K_SPIKE_BAR, _m2.multiplyMatrices(R, _m), paint);
      _s.set(s, s, s);
    }
    if (L.hubs) {
      const v = c.v;
      for (let i = 0; i < v.info.wheels.length; i++) {
        const w = v.info.wheels[i];
        if (v.wheelsGone & (1 << i)) continue;
        const left = w.x >= 0;
        const ks = THREE.MathUtils.clamp((w.r * v.scale) / 0.34, 0.6, 4);
        _q.setFromAxisAngle(UP, left ? 0 : Math.PI);
        _m.compose(_p.set((w.x + (left ? 0.5 : -0.5) * w.w) * v.scale, w.r * v.scale + dy, w.z * v.scale), _q, _s.set(ks, ks, ks));
        hw.push(K_HUB, _m2.multiplyMatrices(R, _m), paint);
      }
      _s.set(s, s, s);
    }
    const arm = c.armour;
    if (arm) {
      _m.makeTranslation(0, dy, 0);
      arm.matrix.multiplyMatrices(R, _m);
      arm.matrixWorld.copy(arm.matrix);
      arm.visible = true;
    }
  }

  /** The carrier died: its hardware is torn off as hot D01 debris. */
  private blowOff(c: Carrier): void {
    const debris = this.ctx.damage?.debris;
    if (!debris || !c.near) return;
    const f = c.frame;
    const s = f.scale;
    const vel = c.v.preVel;
    const piece = (at: THREE.Vector3, hx: number, hy: number, hz: number, up: number) => {
      _p.copy(at).applyMatrix4(c.obj.matrix);
      _v.set((Math.random() - 0.5) * 10, up + Math.random() * 6, (Math.random() - 0.5) * 10).add(vel);
      _l.set((Math.random() - 0.5) * 14, (Math.random() - 0.5) * 14, (Math.random() - 0.5) * 14);
      debris.spawn({ position: _p, quaternion: c.obj.quaternion, half: _s.set(hx * s, hy * s, hz * s), look: 'metal', color: 0x3b4049, velocity: _v, angular: _l, hot: 0.7, life: 14 });
    };
    const L = c.L;
    if (L.roof === 'turret') piece(_p2.copy(f.roof).setY(f.roof.y + TURRET_PIVOT * s), 0.28, 0.14, 0.4, 14);
    if (L.roof === 'pod') piece(f.roof, 0.42, 0.2, 0.53, 12);
    if (L.hood === 'guns') piece(f.hood, 0.26, 0.1, 0.45, 10);
    if (L.rear === 'mines') piece(f.rear, 0.43, 0.2, 0.17, 8);
    if (L.front === 'plough') piece(_p2.set(0, 0.4, f.zf + 0.4 * s), f.halfW / s, 0.25, 0.4, 6);
  }

  info(): Record<string, unknown> {
    return {
      armed: this.list.length,
      chasing: this.list.filter((c) => c.chase).length,
      list: this.list.slice(0, 10).map((c) => `${c.v.def.id}#${c.v.id}:${c.preset}${c.chase ? '+chase' : ''}`),
      stats: { ...this.stats },
    };
  }

  dispose(): void {
    this.clear();
    for (const g of this.armourGeos.values()) g.dispose();
    this.armourGeos.clear();
  }
}

/** Plough height scale: the wedge's top meets the nose. */
export function ploughSY(f: MountFrame): number {
  return THREE.MathUtils.clamp((f.noseTop + 0.04) / (PLOUGH_Y0 + PLOUGH_RISE), 0.6, 3.5);
}

/** Filled by Mounts (avoids an import cycle with its PRESETS table). */
export const PRESETS_REF: Record<string, MountLoadout> = {};
