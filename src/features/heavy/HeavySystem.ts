import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff, Playable, SpawnAt } from '../../game/registry';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { WeaponDef, WeaponHost } from '../weapons/types';
import '../weapons/types';
import { HEAVY } from './config';
import { BEHEMOTH_SCALE, DEF_ID, MACHINE_DEFS, NAMES } from './defs';
import { emitDustRing } from './fxkit';
import { TANK } from './geo';
import { Machine, type ToolInput } from './Machine';
import { MachineCam } from './MachineCam';
import { Shells } from './Shells';
import { heavyCommand } from './agent';
import { bigTruckPlayable } from './bigtruck';
import { Crush } from './Crush';
import type { TurretBlow } from './TurretBlow';
import { alarms, MachineSound, rumble } from './sfx';
import { BehemothJump, MinerBed } from './specials';
import { G } from '../../core/Physics';
import { LIGHT } from '../fleet/types';
import type RAPIER from '@dimforge/rapier3d-compat';
import type { HeavyKind, IHeavy, MachineKind } from './types';

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _sight = new THREE.Vector3();
const _aim = new THREE.Vector3();
const _aim2 = new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const _rv = { x: 0, y: 0, z: 0 };
const _wp = { x: 0, y: 0, z: 0 };
const _tr = { x: 0, y: 0, z: 0 };
const _near: import('../fleet/types').FleetVehicleHandle[] = [];

const HEAVY_IDS = new Set(Object.values(DEF_ID));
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
  readonly crush: Crush;
  private toolIn: ToolInput = { fire: false, alt: false, aim: null };
  private toolBtn: { setLabel(t: string): void; setIcon(i: string): void } | null = null;
  private bigPlayables = new Map<string, Playable>();
  /** Behemoth landing detection: seconds airborne, vertical speed of the last airborne step. */
  private airT = 0;
  private lastVy = 0;
  /** Fleet cars blinking their hazards after a quake (lights off again at t). */
  private alarmed: { v: FleetVehicle; t: number }[] = [];
  /** Blown-off turrets lying around after their tank was parked / replaced (≤ 4, 120 s). */
  private loose: TurretBlow[] = [];
  private ramCd = 0;
  /** The machine exit() just parked (clearSpot removes it when the next playable spawns on top of it). */
  private lastParked: FleetVehicle | null = null;
  private sound: MachineSound;
  private reticle: HTMLDivElement | null = null;
  private reticleOn = false;

  constructor(readonly ctx: GameContext) {
    this.cam = new MachineCam(ctx);
    this.crush = new Crush(ctx);
    this.sound = new MachineSound(ctx);
    // V / pad SPECIAL1 / phone r4: blade (dozer) or plough (tractor) up / down
    ctx.input.registerAction('heavy.tool', { label: 'Blade / plough up-down', keys: ['KeyV'], pad: ['SPECIAL1'], touch: 'r4', modes: ['machine'], when: () => this.hasToggle() });
    this.toolBtn = ctx.ui.addButton({
      id: 'heavy.tool', slot: 'r4', label: 'BLADE', icon: '⛏️', modes: ['machine'], action: 'heavy.tool',
      visible: () => this.hasToggle(),
      active: () => this.toolDown(),
    });
  }

  private hasToggle(): boolean {
    const m = this.machine;
    return !!m && m.alive && !!(m.blade || m.plough);
  }

  private toolDown(): boolean {
    const m = this.machine;
    const t = m?.blade ?? m?.plough;
    return !!t && t.want < 0.5;
  }

  /** V / BLADE: toggle the blade (or the plough). Returns a report. */
  toggleTool(down?: boolean): string {
    const m = this.machine;
    if (!m || !m.alive) return 'error: not in a machine';
    const b = m.blade ?? m.plough;
    if (!b) return `error: the ${NAMES[m.kind][0]} has no blade or plough`;
    if (down === undefined) down = b.toggle();
    else b.set(down);
    const t = m.plough ? (down ? 'Plough down: it bites (slow)' : 'Plough up') : down ? 'Blade down: push into a building' : 'Blade up';
    this.ctx.events.emit('toast', { text: `${m.plough ? '🌾' : '🚜'} ${t}`, ms: 1200 });
    return t.toLowerCase();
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
    return { shells: s?.fired ?? 0, penetrations: s?.penetrations ?? 0, crushed: this.crush.count, quakes: this.counters.quakes, chunks: this.ctx.cityDamage?.stats.chunks ?? 0 };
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
    if (fleet) {
      for (const d of MACHINE_DEFS) fleet.registerDef(d);
      // the big trucks' V button (the fleet's special hook of the driven def)
      fleet.registerSpecial('heavy.miner', (c) => new MinerBed(c));
      fleet.registerSpecial('heavy.behemoth', (c) => new BehemothJump(c));
    }
    this.shells = new Shells(ctx);
    this.registerWeapons();
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => {
        this.cam.shift(delta.x, delta.z);
      }),
      ctx.events.on('contact', (e) => this.onContact(e.h1, e.h2, e.tag2?.kind) || this.onContact(e.h2, e.h1, e.tag1?.kind)),
      ctx.events.on('damage.restored', ({ near }) => {
        if (near) return;
        for (const b of this.loose) b.dispose();
        this.loose.length = 0;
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
    const gunMounts = host.mounts;
    const toolMounts = [mount('gun', 0, 2.2, 2.5), mount('pod', 0, 3, 0)];
    w.registerHostProvider('machine', () => {
      const m = this.machine;
      if (!m || !m.alive || this.ctx.game.mode !== 'machine') return null;
      if (m.turret && m.turret.dead) return null;
      host.mounts = m.turret ? gunMounts : toolMounts;
      host.object = m.hostObj;
      host.excludeBody = m.fv.body;
      return host;
    });
    // the dozer / excavator / tractor tools: FIRE / ALT are read by the machine (the weapon itself fires nothing)
    const tool = (id: string, name: string, icon: string, blurb: string): WeaponDef => ({
      id, name, icon, hosts: ['turret'], category: 'tool', fire: { mode: 'auto', rate: 4, spreadRad: 0 }, alt: 'none', mag: 9999, reloadS: 0.1,
      projectile: { kind: 'hitscan', speed: 1000, life: 0.1 }, hit: { kind: 'impact', radius: 0, impulse: 0, fx: 'none' }, aim: 'camera', sound: 'none', blurb,
      custom: () => {},
    });
    w.registerWeapon(tool('heavy.blade', 'Dozer blade', '🚜', 'FIRE lowers the blade (push), ALT raises it, V toggles.'));
    w.registerWeapon(tool('heavy.bucket', 'Excavator bucket', '🪣', 'Aim where to dig. FIRE digs (bite + drag), ALT curls and lifts, release dumps.'));
    w.registerWeapon(tool('heavy.plough', 'Plough', '🌾', 'FIRE lowers the plough, ALT lifts it, V toggles.'));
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

  /** Spawn ▸ Machines: a parked machine (a plain fleet vehicle at its true scale). */
  spawnParked(kind: HeavyKind, at: SpawnAt): FleetVehicle | null {
    const fleet = this.ctx.fleet;
    const def = fleet?.def(DEF_ID[kind]);
    if (!fleet || !def) return null;
    const pal = def.body.palette;
    // budget: 4 spawned machines (phone / low: 2); the oldest one goes
    const cap = this.ctx.quality.isMobile || this.ctx.quality.level === 'low' ? Math.max(1, Math.floor(HEAVY.maxSpawned / 2)) : HEAVY.maxSpawned;
    const mine = (fleet as FleetSystem).vehicles.filter((x) => x.alive && !x.pinned && HEAVY_IDS.has(x.def.id));
    if (mine.length >= cap) {
      mine.sort((a, b) => a.spawnT - b.spawnT);
      for (let i = 0; i <= mine.length - cap; i++) mine[i].despawn();
    }
    const vel = at.velocity && at.velocity.lengthSq() > 0.5 ? _v.copy(at.velocity) : undefined;
    return fleet.spawn(def.id, { position: at.position, yaw: at.yaw }, { ai: 'parked', scale: kind === 'behemoth' ? BEHEMOTH_SCALE : 1, color: pal[Math.floor(Math.random() * pal.length)], velocity: vel }) as FleetVehicle | null;
  }

  /** The mining truck / the monster truck (mode 'car', PlayerVehicle). */
  bigPlayable(kind: 'miner' | 'behemoth'): Playable {
    let p = this.bigPlayables.get(kind);
    if (!p) {
      p = bigTruckPlayable(this.ctx, kind, () => {
        const s = this.snapToRoad;
        this.snapToRoad = false;
        return s;
      }, (at, r) => this.clearSpot(at, r, null));
      this.bigPlayables.set(kind, p);
    }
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
    // a parked machine of this kind right here (the one you climbed out of, a spawned one): climb into it
    _p.set(x, y, z);
    this.clearSpot(_p, 10, def.id);
    fleet.near(_p, 16, _near);
    let parked: FleetVehicle | null = null;
    for (const hh of _near) {
      const pv = hh as FleetVehicle;
      if (pv.def.id === def.id && pv.alive && !pv.dead && !pv.pinned && pv.body && (!parked || pv.position.distanceToSquared(_p) < parked.position.distanceToSquared(_p))) parked = pv;
    }
    _near.length = 0;
    if (parked) {
      this.take(kind, parked);
      return;
    }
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
    m.onTurretLost = (mm) => this.onTurretLost(mm);
    this.toolBtn?.setLabel(kind === 'tractor' ? 'PLOUGH' : 'BLADE');
    this.toolBtn?.setIcon(kind === 'tractor' ? '🌾' : '⛏️');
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
    } else if (w) w.setLoadout('turret', [kind === 'dozer' ? 'heavy.blade' : kind === 'excavator' ? 'heavy.bucket' : 'heavy.plough']);
    ctx.events.emit('toast', { text: `${NAMES[kind][1]} ${NAMES[kind][0]} · WASD drive · mouse aim · J fire${kind === 'tank' ? ' · I sight' : ''}`, ms: 3200 });
  }

  /** Leave it parked where it is (a normal fleet vehicle again). */
  park(): void {
    const m = this.machine;
    if (!m) return;
    const blow = m.detach();
    if (blow) {
      this.loose.push(blow);
      while (this.loose.length > 4) this.loose.shift()!.dispose();
    }
    if (m.fv.onDeathCb) m.fv.onDeathCb = null;
    m.onTurretLost = null;
    this.machine = null;
    this.sound.stop();
  }

  exit(): Handoff {
    const out = this.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
    this.lastParked = this.machine?.fv ?? null;
    this.park();
    return out;
  }

  /**
   * Becoming something else right here (another machine, the behemoth): the machine just left behind would be inside
   * it, so it goes (like the car does) — unless it is the same kind (then you climb back into it).
   */
  clearSpot(p: THREE.Vector3, r: number, keepDef: string | null): void {
    const v = this.lastParked;
    this.lastParked = null;
    if (!v || !v.alive || v.pinned || v.def.id === keepDef) return;
    if (v.position.distanceTo(p) < r + v.half.z) v.despawn();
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
    // a burning wreck stays where it is: the new machine rolls up 25 m further along
    if (!m.alive) {
      _p.x += Math.sin(yaw) * 25;
      _p.z += Math.cos(yaw) * 25;
    }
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
    m.blowTurret();
    ctx.events.emit('toast', { text: `${NAMES[m.kind][1]} destroyed · R for a new one`, ms: 2600 });
  }

  /** The turret went (600 dp on it) while the tank lives: it drives on unarmed. */
  private onTurretLost(m: Machine): void {
    if (m !== this.machine || !m.alive) return;
    this.ctx.game.slowMo(0.35, 1);
    this.cam.shake(0.8);
    this.ctx.events.emit('toast', { text: '🛡️ Turret blown off! The hull drives on (R for a new tank)', ms: 2600 });
  }

  postStep(): void {
    this.machine?.postStep();
    for (const b of this.loose) b.postStep();
  }

  /**
   * Ram: the machine's hull hits a building / prop faster than 4 m/s → D01 impact at the hull front (speed × √mass t,
   * the D01 car-impact formula): a tank at 50 km/h punches through a wall and drives on into the hole.
   */
  private onContact(mine: number, other: number, kind: string | undefined): boolean {
    const m = this.machine;
    if (!m || !m.alive || !m.fv.body || (kind !== 'building' && kind !== 'staticProp' && kind !== 'prop')) return false;
    const fv = m.fv;
    let own = mine === fv.collider?.handle;
    for (let i = 0; !own && i < fv.extraColliders.length; i++) own = fv.extraColliders[i].handle === mine;
    if (!own) return false;
    if (this.time < this.ramCd) return true;
    const sp = Math.abs(m.rig.speed);
    if (sp < 4) return true;
    this.ramCd = this.time + 0.25;
    void other;
    const fwd = _v.set(0, 0, 1).applyQuaternion(fv.quaternion);
    const dir = m.rig.speed < 0 ? -1 : 1;
    _p.copy(fv.position).addScaledVector(fwd, dir * (fv.half.z - 0.2));
    _p.y += fv.colY;
    fwd.multiplyScalar(dir);
    const imp = sp * Math.sqrt(fv.mass / 1000);
    this.ctx.damage?.apply({ position: _p, radius: 3.2, impulse: imp, kind: 'impact', source: 'heavy.ram', sourceRef: fv, dir: fwd, push: false });
    this.cam.shake(Math.min(0.6, sp / 30));
    emitDustRing(this.ctx, _p, 3, 10, 5, 0.75, 1.8);
    return true;
  }

  /** Behemoth: airborne > 0.25 s, then a touchdown faster than quake.minSpeed = a small earthquake. */
  private quakeStep(dt: number, c: RAPIER.DynamicRayCastVehicleController | null): void {
    const b = this.ctx.vehicle.chassis;
    if (!b || !c) return;
    let contact = false;
    for (let i = 0; i < c.numWheels(); i++) {
      if (c.wheelIsInContact(i)) {
        contact = true;
        break;
      }
    }
    const vy = b.linvel(_rv).y;
    if (!contact) {
      this.airT += dt;
      this.lastVy = vy;
      return;
    }
    if (this.airT > 0.25 && -this.lastVy > HEAVY.quake.minSpeed) {
      const t = b.translation(_tr);
      this.quake(_p.set(t.x, this.groundAt(t.x, t.z), t.z), -this.lastVy, c);
    }
    this.airT = 0;
  }

  /** The ground shakes: D01 shake (windows pop), a crush dent under every wheel, cars bounce and wail, dust ring. */
  quake(p: THREE.Vector3, speed: number, c: RAPIER.DynamicRayCastVehicleController | null): void {
    const ctx = this.ctx;
    const Q = HEAVY.quake;
    const k = Math.min(2.2, speed / Math.max(1, Q.minSpeed));
    const R = Q.radius * Math.min(1.6, 0.6 + 0.4 * k);
    const dmg = ctx.damage;
    dmg?.apply({ position: p, radius: R, impulse: Q.impulse * k, kind: 'shake', source: 'heavy.quake', sourceRef: ctx.vehicle, push: false });
    // a dent under every wheel (D04 cuts a little crater for each)
    if (c && dmg) {
      for (let i = 0; i < c.numWheels(); i++) {
        if (!c.wheelIsInContact(i)) continue;
        const cp = c.wheelContactPoint(i, _wp);
        if (!cp) continue;
        _v.set(cp.x, cp.y, cp.z);
        dmg.apply({ position: _v, radius: 4.5, impulse: 4 * k, damage: 160 * k, kind: 'crush', source: 'heavy.quake', sourceRef: ctx.vehicle });
      }
    }
    // everything loose bounces; fleet cars blink their hazards and their alarms go off
    try {
      ctx.physics.applyRadialImpulse(p, R, 2.6 * k, G.PARKED | G.PROP | G.DEBRIS, 1.4);
    } catch {
      /* physics */
    }
    const fleet = ctx.fleet;
    let n = 0;
    if (fleet) {
      fleet.near(p, R, _near);
      for (const h of _near) {
        const v = h as FleetVehicle;
        if (!v.alive || v.dead || v.pinned) continue;
        v.setLights(LIGHT.hazard);
        this.alarmed.push({ v, t: this.time + 6 + Math.random() * 3 });
        n++;
      }
      _near.length = 0;
    }
    emitDustRing(ctx, p, 16, 44, 15, 0.7, 3.2);
    try {
      ctx.fx.dust(p, 2.2);
    } catch {
      /* fx */
    }
    rumble(ctx, p, Math.min(1.4, 0.6 + k * 0.4));
    alarms(ctx, p, n, 7);
    ctx.cameraRig.shake(Math.min(1, 0.45 + 0.25 * k), 1.1);
    if (speed > 18) ctx.game.slowMo(0.45, 0.9);
    this.counters.quakes++;
    ctx.events.emit('heavy.quake', { position: p, speed, radius: R });
    ctx.events.emit('vibrate', { pattern: [120, 60, 200] });
  }

  private alarmStep(): void {
    for (let i = this.alarmed.length - 1; i >= 0; i--) {
      const a = this.alarmed[i];
      if (a.t > this.time && a.v.alive) continue;
      if (a.v.alive && !a.v.dead && a.v.lights === LIGHT.hazard) a.v.setLights(0);
      this.alarmed.splice(i, 1);
    }
  }

  // ─────────────────────────────── per step / frame ───────────────────────────────
  fixedUpdate(dt: number): void {
    const ctx = this.ctx;
    this.time += dt;
    this.shells?.fixedUpdate(dt);
    // the big trucks (mode 'car'): wheel crush, the behemoth's landing quake
    if (ctx.game.mode === 'car' && ctx.game.state === 'driving') {
      const pv = ctx.vehicle as unknown as { raycast?: RAPIER.DynamicRayCastVehicleController | null; defId?: string | null };
      const id = pv.defId;
      if (id === 'miner' || id === 'behemoth') {
        const c = pv.raycast ?? null;
        this.crush.step(dt, c, null, ctx.vehicle);
        this.crush.sweep(dt, c, ctx.vehicle.chassis, (ctx.vehicle as unknown as { mass?: number }).mass ?? (id === 'miner' ? 220000 : 80000), ctx.vehicle);
        if (id === 'behemoth') this.quakeStep(dt, c);
      }
    }
    if (this.alarmed.length) this.alarmStep();
    for (const b of this.loose) b.fixedUpdate(dt);
    const m = this.machine;
    if (!m) return;
    if (m.alive) this.crush.step(dt, m.fv.controller, m.fv, m.fv);
    const driving = ctx.game.state === 'driving' && ctx.game.mode === 'machine';
    const st = ctx.input.state;
    const on = driving && ctx.input.enabled;
    const hold = this.aimHold;
    let aim: THREE.Vector3 | null = driving ? this.cam.aim : null;
    if (hold) aim = _aim2.set(hold.ax - ctx.origin.offset.x, hold.y, hold.az - ctx.origin.offset.z);
    this.toolIn.fire = on && ctx.input.held('weapon.fire');
    this.toolIn.alt = on && ctx.input.held('weapon.alt');
    this.toolIn.aim = aim;
    m.fixedUpdate(dt, {
      throttle: on ? st.moveY : 0,
      steer: on ? st.moveX : 0,
      brake: !on || st.up > 0.5,
      boost: on && !!st.boost,
    }, this.toolIn);
    // `machine fire N`: one round per reload
    if (this.fireQueue > 0 && m.turret && m.reloadLeft(this.time) <= 0) {
      this.fireWait += dt;
      if ((m.turret.lag < 0.05 || this.fireWait > 3) && this.fireNow()) {
        this.fireQueue--;
        this.fireWait = 0;
      }
    }
  }

  update(dt: number, alpha: number): void {
    const ctx = this.ctx;
    this.shells?.update();
    for (let i = this.loose.length - 1; i >= 0; i--) {
      const b = this.loose[i];
      b.pose(alpha);
      if (b.t > 120) {
        b.dispose();
        this.loose.splice(i, 1);
      }
    }
    const m = this.machine;
    if (!m) return;
    if (!m.fv.alive) {
      // the fleet dropped it (fleet clear, a restore far away): back to the car
      this.park();
      if (ctx.game.mode === 'machine') void ctx.control.become('car');
      return;
    }
    const mode = ctx.game.mode === 'machine';
    if (mode && ctx.input.pressed('heavy.tool')) this.toggleTool();
    {
      const D = HEAVY.drive[m.kind];
      const top = (D?.top ?? 40) / 3.6;
      this.sound.update(mode && ctx.game.state === 'driving' && m.alive, m.kind !== 'tractor', Math.abs(m.rig.speed) / top, ctx.input.state.moveY, ctx.engine.realDt);
    }
    // aim: a held point (`machine aim`), else the crosshair
    let aim: THREE.Vector3 | null = mode ? this.cam.aim : null;
    const hold = this.aimHold;
    if (hold) {
      const o = ctx.origin.offset;
      aim = _aim.set(hold.ax - o.x, hold.y, hold.az - o.z);
    }
    m.update(dt, aim, alpha);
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
    this.drawReticle(m);
  }

  /** Every frame in every state: the machine voice stops in menus / pause; the gun reticle hides. */
  uiUpdate(): void {
    const ctx = this.ctx;
    const on = ctx.game.state === 'driving' && ctx.game.mode === 'machine' && !!this.machine;
    if (!on) {
      this.sound.stop();
      if (this.reticle && this.reticleOn) {
        this.reticle.style.display = 'none';
        this.reticleOn = false;
      }
    }
  }

  /** Where the gun really points (the turret swings at 40°/s): a small ring that turns green on target. */
  private drawReticle(m: Machine): void {
    const tur = m.turret;
    const show = !!tur && !tur.dead && m.alive && tur.lag > 0.012;
    if (!show) {
      if (this.reticle && this.reticleOn) {
        this.reticle.style.display = 'none';
        this.reticleOn = false;
      }
      return;
    }
    let el = this.reticle;
    if (!el) {
      el = this.reticle = document.createElement('div');
      el.style.cssText = 'position:fixed;left:0;top:0;width:26px;height:26px;margin:-13px 0 0 -13px;border:2px solid #ffb38a;border-radius:50%;box-shadow:0 0 6px rgba(0,0,0,.45);pointer-events:none;z-index:30;display:none;';
      document.body.appendChild(el);
    }
    const cam = this.ctx.engine.camera;
    _p.copy(tur!.muzzle).addScaledVector(tur!.dir, Math.min(600, Math.max(30, this.cam.aimDist)));
    _p.project(cam);
    if (_p.z > 1) {
      el.style.display = 'none';
      this.reticleOn = false;
      return;
    }
    const w = window.innerWidth, h = window.innerHeight;
    el.style.transform = `translate(${((_p.x * 0.5 + 0.5) * w).toFixed(0)}px,${((-_p.y * 0.5 + 0.5) * h).toFixed(0)}px)`;
    if (!this.reticleOn) {
      el.style.display = 'block';
      this.reticleOn = true;
    }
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
    for (const b of this.loose) b.dispose();
    this.loose.length = 0;
    this.shells?.dispose();
    this.shells = null;
  }
}
