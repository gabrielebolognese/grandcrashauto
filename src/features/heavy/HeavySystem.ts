import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff, Playable } from '../../game/registry';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { WeaponDef, WeaponHost } from '../weapons/types';
import '../weapons/types';
import { HEAVY } from './config';
import { DEF_ID, MACHINE_DEFS, NAMES } from './defs';
import { emitDustRing } from './fxkit';
import { TANK } from './geo';
import { Machine } from './Machine';
import { MachineCam } from './MachineCam';
import { Shells } from './Shells';
import { heavyCommand } from './agent';
import type { HeavyKind, IHeavy, MachineKind } from './types';

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _sight = new THREE.Vector3();
const _aim = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);

const yawOf = (q: THREE.Quaternion) => Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.x * q.x));

/**
 * V04 · Heavy machines (feature `heavy`, ctx.features.heavy). Owns the machine you drive (one at a time: Machine =
 * a pinned V01 fleet vehicle + TrackedRig + moving-part slots), the machine camera, the tank cannon's shells (X01
 * weapon `heavy.cannon`, host provider for mode 'machine' as host kind 'turret'), the Become entries, the `machine`
 * command. Parked / spawned machines are plain fleet vehicles (Spawn ▸ Machines).
 */
export class HeavySystem implements FeatureSystem, IHeavy {
  readonly name = 'heavy';
  machine: Machine | null = null;
  readonly cam: MachineCam;
  shells: Shells | null = null;
  /** `machine <kind>`: the next enter snaps to the nearest road. */
  snapToRoad = false;
  /** `machine aim …`: a held aim point (ABSOLUTE x/z, y LOCAL), null = the crosshair. */
  aimHold: { ax: number; y: number; az: number } | null = null;
  /** `machine fire N`: rounds still to fire (one per reload). */
  fireQueue = 0;
  private fireWait = 0;
  private playables = new Map<MachineKind, Playable>();
  private offs: (() => void)[] = [];
  private host: WeaponHost | null = null;
  private time = 0;
  private dying = 0;
  readonly counters = { crushed: 0, quakes: 0 };

  constructor(readonly ctx: GameContext) {
    this.cam = new MachineCam(ctx);
  }

  // ─────────────────────────────── IHeavy ───────────────────────────────
  get kind(): MachineKind | null {
    return this.machine && this.ctx.game.mode === 'machine' ? this.machine.kind : null;
  }

  /** Game seconds (reload clock). */
  get now(): number {
    return this.time;
  }

  get stats() {
    const s = this.shells?.stats;
    return { shells: s?.fired ?? 0, penetrations: s?.penetrations ?? 0, crushed: this.counters.crushed, quakes: this.counters.quakes, chunks: this.ctx.cityDamage?.stats.chunks ?? 0 };
  }

  become(kind: HeavyKind): string {
    this.snapToRoad = true;
    const id = `heavy.${kind}`;
    const c = this.ctx.control as unknown as { becomeNow?(id: string): string };
    if (c.becomeNow) return c.becomeNow(id);
    void this.ctx.control.become(id);
    return `becoming ${NAMES[kind][0]}`;
  }

  command(args: string[]): string {
    return heavyCommand(this, args);
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const ctx = this.ctx;
    const fleet = ctx.fleet;
    if (fleet) for (const d of MACHINE_DEFS) fleet.registerDef(d);
    this.shells = new Shells(ctx);
    this.registerWeapons();
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => {
        this.cam.shift(delta.x, delta.z);
      }),
      ctx.events.on('modeChanged', ({ mode }) => {
        // someone else took us out of the machine (garage, plane, a menu): park it
        if (mode !== 'machine' && this.machine?.attached) this.park();
      }),
    );
  }

  private registerWeapons(): void {
    const w = this.ctx.weapons;
    if (!w) return;
    const cannon: WeaponDef = {
      id: 'heavy.cannon', name: 'Tank cannon (120 mm)', icon: '💥', hosts: ['turret'], category: 'launcher',
      fire: { mode: 'semi', rate: 1 / HEAVY.cannon.reload, spreadRad: 0 },
      // ALT = the gunner sight (MachineCam: its own 20° lens; X01's 'zoom' would halve it again)
      alt: 'none', mag: 1, reloadS: HEAVY.cannon.reload,
      projectile: { kind: 'ballistic', speed: HEAVY.cannon.speed, gravity: 1, life: HEAVY.cannon.life, model: 'bullet', streak: 26 },
      hit: { kind: 'explosion', radius: HEAVY.cannon.radius, impulse: 25000, fx: 'big' },
      aim: 'camera', color: 0xffc27a, sound: 'cannon',
      blurb: 'The tank gun: the round punches through two buildings before it goes off. ALT = gunner sight. Reload 3 s.',
      custom: () => {
        this.fireNow();
      },
    };
    w.registerWeapon(cannon);
    const mount = (name: string, x: number, y: number, z: number) => ({ name, local: new THREE.Vector3(x, y, z), dir: new THREE.Vector3(0, 0, 1) });
    const ry = TANK.ring.y, rz = TANK.ring.z;
    const host: WeaponHost = {
      id: 'player.machine', kind: 'turret', team: 'player', object: new THREE.Object3D(), aim: 'camera',
      mounts: [
        mount('gun', 0, TANK.trunnion.y - ry, TANK.muzzleZ - rz),
        mount('gunL', 0.36, TANK.trunnion.y - ry + 0.12, 2.3 - rz),
        mount('pod', 0, 1.2, -1.2 - rz),
        mount('pod2', 0.6, 1.2, -1.2 - rz),
        mount('belly', 0, -1.1, -rz),
      ],
      velocity: (out) => out.copy(this.machine?.fv.preVel ?? _v.set(0, 0, 0)),
      excludeBody: null,
    };
    this.host = host;
    w.registerHostProvider('machine', () => {
      const m = this.machine;
      if (!m || !m.alive || !m.turret || m.turret.dead || this.ctx.game.mode !== 'machine') return null;
      host.object = m.hostObj;
      host.excludeBody = m.fv.body;
      return host;
    });
  }

  /** X01 custom fire / `machine fire`: one round from the tank you drive. */
  fireNow(): boolean {
    const m = this.machine;
    if (!m || !this.shells || this.ctx.game.mode !== 'machine') return false;
    const ok = m.fireCannon(this.shells, this.time);
    if (ok) {
      this.cam.kick(this.cam.sighting ? 3 : 5);
      this.cam.shake(0.35);
    }
    return ok;
  }

  // ─────────────────────────────── playables ───────────────────────────────
  playable(kind: MachineKind): Playable {
    let p = this.playables.get(kind);
    if (p) return p;
    const self = this;
    p = {
      id: `heavy.${kind}`,
      mode: 'machine',
      enter: (h) => self.enter(kind, h),
      exit: () => self.exit(),
      place: (h) => self.place(h),
      handoff: (out) => self.handoff(out),
      get focus() {
        const m = self.machine;
        return m && m.fv.alive ? m.fv.position : null;
      },
      explode: () => self.explodeMachine(),
      reset: () => self.resetMachine(),
      interact: () => self.leaveToCar(),
      get crashed() {
        const m = self.machine;
        return !m || !m.alive;
      },
    };
    this.playables.set(kind, p);
    return p;
  }

  private groundAt(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }

  /** Spawn a machine of `kind` at the hand-off (or the nearest road) and take control. */
  enter(kind: MachineKind, h: Handoff): void {
    const ctx = this.ctx;
    const fleet = ctx.fleet as FleetSystem | undefined;
    if (!fleet) throw new Error('the vehicle generator (fleet) is not running');
    let x = h.position.x, z = h.position.z, yaw = h.yaw;
    let y = h.grounded || h.agl < 6 ? this.groundAt(x, z) : h.position.y;
    if (this.snapToRoad) {
      this.snapToRoad = false;
      try {
        const r = ctx.world.findRespawn(h.position, h.yaw);
        x = r.position.x;
        y = r.position.y;
        z = r.position.z;
        yaw = r.yaw;
      } catch {
        /* no road: here */
      }
    }
    // the car we came from is parked right here: it goes (`become car` brings it back)
    const v = ctx.vehicle;
    if (v.active && v.state.position.distanceTo(_p.set(x, y, z)) < 14) v.despawn();
    if (this.machine) this.park();
    const def = fleet.def(DEF_ID[kind]);
    if (!def) throw new Error(`no ${kind} def`);
    const pal = def.body.palette;
    _v.set(h.velocity.x, 0, h.velocity.z);
    if (_v.lengthSq() > 900) _v.setLength(30);
    const fv = fleet.spawn(def.id, { position: { x, y, z }, yaw }, { ai: 'none', color: pal[Math.floor(Math.random() * pal.length)], velocity: _v.lengthSq() > 1 ? _v : undefined }) as FleetVehicle | null;
    if (!fv) throw new Error('could not spawn the machine');
    this.take(kind, fv);
  }

  /** Drive this fleet vehicle (a fresh spawn, or a parked machine you climbed into). */
  private take(kind: MachineKind, fv: FleetVehicle): void {
    const ctx = this.ctx;
    const m = new Machine(ctx, kind, fv);
    m.attach();
    this.machine = m;
    this.dying = 0;
    fv.onDeathCb = () => this.onDeath(m);
    this.cam.snap(yawOf(fv.quaternion));
    this.aimHold = null;
    this.fireQueue = 0;
    // weapons: the tank's gun first (X01 host kind 'turret')
    const w = ctx.weapons;
    if (w && kind === 'tank') {
      const ids = ['heavy.cannon', 'mg', 'rocket', 'homing'].filter((id) => w.defs?.some((d) => d.id === id) ?? id === 'heavy.cannon');
      // (select() would act on the host still in control: the cannon alone first makes it the current weapon)
      w.setLoadout('turret', ['heavy.cannon']);
      w.setLoadout('turret', ids);
    }
    ctx.events.emit('toast', { text: `${NAMES[kind][1]} ${NAMES[kind][0]} · WASD drive · mouse aim · J fire${kind === 'tank' ? ' · I sight' : ''}`, ms: 3200 });
  }

  /** Leave it parked where it is (a normal fleet vehicle again). */
  park(): void {
    const m = this.machine;
    if (!m) return;
    m.detach();
    if (m.fv.onDeathCb) m.fv.onDeathCb = null;
    this.machine = null;
  }

  exit(): Handoff {
    const out = this.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
    this.park();
    return out;
  }

  place(h: Handoff): void {
    const m = this.machine;
    if (!m || !m.fv.alive) return;
    const y = h.grounded || h.agl < 6 ? this.groundAt(h.position.x, h.position.z) + 0.15 : h.position.y;
    _p.set(h.position.x, y, h.position.z);
    _q.setFromAxisAngle(UP, h.yaw);
    _v.set(h.velocity.x, 0, h.velocity.z);
    m.fv.teleport(_p, _q, _v);
    m.rig.vCmd = _v.length();
    m.rig.wCmd = 0;
    this.cam.snap(h.yaw);
  }

  handoff(out: Handoff): Handoff {
    const m = this.machine;
    if (!m || !m.fv.alive) {
      out.position.copy(this.ctx.engine.camera.position);
      out.velocity.set(0, 0, 0);
      out.yaw = this.cam.yaw;
      out.pitch = 0;
      out.agl = 0;
      out.grounded = true;
      return out;
    }
    const fv = m.fv;
    out.position.copy(fv.position);
    out.velocity.copy(fv.preVel);
    out.yaw = yawOf(fv.quaternion);
    const f = _v.set(0, 0, 1).applyQuaternion(fv.quaternion);
    out.pitch = Math.asin(THREE.MathUtils.clamp(f.y, -1, 1));
    out.agl = Math.max(0, fv.position.y - this.groundAt(fv.position.x, fv.position.z));
    out.grounded = m.rig.grounded > 0 || out.agl < 1;
    return out;
  }

  explodeMachine(): void {
    const m = this.machine;
    if (!m || !m.alive) return;
    m.fv.explode();
  }

  /** R: back on the nearest road (a wreck stays where it burns, a fresh machine rolls up). */
  resetMachine(): void {
    const ctx = this.ctx;
    const m = this.machine;
    if (!m) {
      void ctx.control.become('car');
      return;
    }
    const kind = m.kind;
    _p.copy(m.fv.alive ? m.fv.position : ctx.engine.camera.position);
    const yaw = m.fv.alive ? yawOf(m.fv.quaternion) : this.cam.yaw;
    ctx.ui.fade(() => {
      let pose;
      try {
        pose = ctx.world.findRespawn(_p, yaw);
      } catch {
        return;
      }
      const cur = this.machine;
      if (cur && cur.alive && cur.fv.alive) {
        _p.set(pose.position.x, pose.position.y + 0.15, pose.position.z);
        _q.setFromAxisAngle(UP, pose.yaw);
        cur.fv.teleport(_p, _q);
        cur.rig.vCmd = cur.rig.wCmd = 0;
        this.cam.snap(pose.yaw);
        return;
      }
      // dead: the wreck stays, a new one
      if (cur) this.park();
      try {
        this.enter(kind, { position: _p.set(pose.position.x, pose.position.y, pose.position.z), velocity: _v.set(0, 0, 0), yaw: pose.yaw, pitch: 0, agl: 0, grounded: true });
      } catch (err) {
        reportError('[heavy] respawn failed', err);
      }
    });
  }

  /** F: climb out; your car is waiting beside the machine. */
  leaveToCar(): boolean {
    const ctx = this.ctx;
    const m = this.machine;
    if (!m) return false;
    const fv = m.fv;
    const yaw = fv.alive ? yawOf(fv.quaternion) : this.cam.yaw;
    // beside the left track, facing the same way
    _p.copy(fv.position);
    const side = (fv.half.x || 2) + 3.2;
    _p.x += Math.cos(yaw) * side;
    _p.z -= Math.sin(yaw) * side;
    _p.y = this.groundAt(_p.x, _p.z);
    this.park();
    const pose = { position: { x: _p.x, y: _p.y, z: _p.z }, yaw };
    const v = ctx.vehicle;
    if (v.active) v.reset(pose);
    else v.spawn(ctx.save.data.garage.current, pose);
    ctx.game.setMode('car');
    try {
      ctx.cameraRig.setMode('chase');
      ctx.cameraRig.snap();
    } catch {
      /* camera */
    }
    ctx.events.emit('controlChanged', { id: 'car', mode: 'car' });
    return true;
  }

  /** The machine you drive was destroyed: the turret is thrown, slow-mo, the wreck burns. */
  private onDeath(m: Machine): void {
    if (m !== this.machine) return;
    this.dying = 1;
    const ctx = this.ctx;
    ctx.game.slowMo(0.3, 1.4);
    this.cam.shake(1);
    emitDustRing(ctx, m.fv.position, 9, 22, 12, 0.55, 2.2);
    if (m.turret) m.turret.dead = true;
    ctx.events.emit('toast', { text: `${NAMES[m.kind][1]} destroyed · R for a new one`, ms: 2600 });
  }

  // ─────────────────────────────── per step / frame ───────────────────────────────
  fixedUpdate(dt: number): void {
    const ctx = this.ctx;
    this.time += dt;
    this.shells?.fixedUpdate(dt);
    const m = this.machine;
    if (!m) return;
    const driving = ctx.game.state === 'driving' && ctx.game.mode === 'machine';
    const st = ctx.input.state;
    const on = driving && ctx.input.enabled;
    m.fixedUpdate(dt, {
      throttle: on ? st.moveY : 0,
      steer: on ? st.moveX : 0,
      brake: !on || st.up > 0.5,
      boost: on && !!st.boost,
    });
    // `machine fire N`: one round per reload
    if (this.fireQueue > 0 && m.turret && m.reloadLeft(this.time) <= 0) {
      this.fireWait += dt;
      if ((m.turret.lag < 0.05 || this.fireWait > 3) && this.fireNow()) {
        this.fireQueue--;
        this.fireWait = 0;
      }
    }
  }

  update(dt: number): void {
    const ctx = this.ctx;
    this.shells?.update();
    const m = this.machine;
    if (!m) return;
    if (!m.fv.alive) {
      // the fleet dropped it (fleet clear, a restore far away): back to the car
      this.machine = null;
      if (ctx.game.mode === 'machine') void ctx.control.become('car');
      return;
    }
    const mode = ctx.game.mode === 'machine';
    // aim: a held point (`machine aim`), else the crosshair
    let aim: THREE.Vector3 | null = mode ? this.cam.aim : null;
    const hold = this.aimHold;
    if (hold) {
      const o = ctx.origin.offset;
      aim = _aim.set(hold.ax - o.x, hold.y, hold.az - o.z);
    }
    m.update(dt, aim);
    if (!mode || ctx.game.state !== 'driving') return;
    // camera: the machine's orbit; ALT on the tank = the gunner sight
    const fv = m.fv;
    const tank = m.turret && !m.turret.dead && m.alive;
    const sight = tank && (ctx.input.held('weapon.alt') || false);
    if (sight) _sight.set(TANK.sight.x, TANK.sight.y + 0.25, TANK.sight.z).applyMatrix4(m.turret!.turretM);
    if (hold && Math.abs(ctx.input.state.lookX) + Math.abs(ctx.input.state.lookY) < 0.01) this.lookAt(aim!, fv.position);
    else if (hold) this.aimHold = null; // the player looked around: the crosshair aims again
    this.cam.update(ctx.engine.realDt, {
      pos: fv.position,
      heading: yawOf(fv.quaternion),
      length: fv.def.body.length * fv.scale,
      height: fv.def.body.height * fv.scale,
      speed: m.rig.speed,
      sight: sight ? _sight : null,
      exclude: fv.body,
    });
  }

  /** Point the camera at a held aim point (so the shot is framed). */
  private lookAt(p: THREE.Vector3, from: THREE.Vector3): void {
    const dx = p.x - from.x, dz = p.z - from.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d < 1) return;
    this.cam.yaw = Math.atan2(dx, dz);
    this.cam.pitch = THREE.MathUtils.clamp(-Math.atan2(p.y - from.y - 6, d) * 0.6 + 0.08, -0.4, 0.5);
  }

  /** Hand the camera rig back when the machine mode ends (nothing to do: it snaps itself). */
  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    this.park();
    this.shells?.dispose();
    this.shells = null;
  }
}
