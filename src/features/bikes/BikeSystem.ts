import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff, Playable, SpawnAt } from '../../game/registry';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import { LIGHT, type FleetVehicleHandle } from '../fleet/types';
import { BikeCam } from './BikeCam';
import { BikeRig, type BikeInput, type EjectReason, type RigHost } from './BikeRig';
import { BIKES } from './config';
import { BIKE_DEFS, BIKE_SPECS, type BikeSpec } from './defs';
import { Rider } from './Rider';
import { BikeSound } from './sound';
import { bikeCommand } from './agent';
import { BIKE_KINDS, type BikeKind, type BikeStats, type IBikes } from './types';

const DEG = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _ql = new THREE.Quaternion();
const _z = new THREE.Vector3(0, 0, 1);
const _spin = new THREE.Vector3();
const _near: FleetVehicleHandle[] = [];
const yawOf = (q: THREE.Quaternion) => Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.y * q.y + q.x * q.x));

/** The bike you ride: its fleet vehicle, the ride servo, which bike. */
interface Ride {
  kind: BikeKind;
  spec: BikeSpec;
  fv: FleetVehicle;
  rig: BikeRig;
}

/**
 * V06 · Motorbikes & quads (feature `bikes`, ctx.features.bikes). Owns the bike you ride (one at a time: a pinned V01
 * fleet vehicle driven by BikeRig through FleetVehicle.driveHook, drawn leaning through FleetVehicle.visualRoll), the
 * rider (C01 character on the seat → C03 ragdoll when thrown), the bike camera, the engine voice, the Become /
 * Spawn entries and the `bike` command. Parked / riderless bikes are plain fleet vehicles.
 */
export class BikeSystem implements FeatureSystem, IBikes, RigHost {
  readonly name = 'bikes';
  ride: Ride | null = null;
  readonly cam: BikeCam;
  readonly rider: Rider;
  private sound: BikeSound;
  private playables = new Map<BikeKind, Playable>();
  private offs: (() => void)[] = [];
  /** `bike <kind>`: the next enter snaps to the nearest road. */
  snapToRoad = false;
  /** C03 body of the thrown rider (-1 = on the bike / none). */
  ragId = -1;
  /** The rider is off the bike (flying, lying, or waiting to get back on). */
  ejected = false;
  /** Seconds the ragdoll has been still, seconds until back on (after settling), real seconds of slow-mo left. */
  private stillT = 0;
  private backOnT = -1;
  private slowLeft = 0;
  private offT = 0;
  readonly pelvis = new THREE.Vector3();
  private lastPelvis = new THREE.Vector3();
  private throwFrom = new THREE.Vector3();
  private throwDist = 0;
  /** The focus (bike or flying rider), LOCAL. */
  readonly focusPos = new THREE.Vector3();
  /** Agent: hold Q / E for this many game seconds; nitro seconds. */
  forceBack = 0;
  forceFwd = 0;
  forceNitro = 0;
  /** Agent: a flip ordered on the ground hops first. */
  private time = 0;
  private sparkT = 0;
  private engineT = 0;
  private lights = -1;
  private hudT = 0;
  private hud: { setLabel(t: string): void } | null = null;
  private backBtn: { setLabel(t: string): void } | null = null;
  private fwdBtn: { setLabel(t: string): void } | null = null;
  private btnAir = false;
  /** Parked bikes from Spawn ▸ Bikes (oldest go over the cap). */
  private spawned: FleetVehicle[] = [];
  readonly st: BikeStats = { kind: null, speedKmh: 0, airborne: false, flips: 0, stunts: 0, ejected: false, ejections: 0, longestThrow: 0, wheelieS: 0 };
  private lastFlip = '';

  constructor(readonly ctx: GameContext) {
    this.cam = new BikeCam(ctx);
    this.rider = new Rider(ctx);
    this.sound = new BikeSound(ctx);
    const input = ctx.input;
    input.registerAction('bikes.back', { label: 'Wheelie (air: backflip)', keys: ['KeyQ'], pad: ['SPECIAL1'], touch: 'r4', modes: ['bike'], kind: 'hold' });
    input.registerAction('bikes.fwd', { label: 'Stoppie (air: frontflip)', keys: ['KeyE'], pad: ['SPECIAL2'], touch: 'r5', modes: ['bike'], kind: 'hold' });
    input.registerAction('bikes.bail', { label: 'Bail out (F)', keys: [], touch: 'r6', modes: ['bike'] });
    input.registerAction('bikes.nitro', { label: 'Nitro (Shift / pad A)', keys: [], touch: 'r3', modes: ['bike'], kind: 'hold' });
    this.backBtn = ctx.ui.addButton({ id: 'bikes.back', slot: 'r4', label: 'WHEELIE', icon: '⤴️', modes: ['bike'], action: 'bikes.back' });
    this.fwdBtn = ctx.ui.addButton({ id: 'bikes.fwd', slot: 'r5', label: 'STOPPIE', icon: '⤵️', modes: ['bike'], action: 'bikes.fwd' });
    ctx.ui.addButton({ id: 'bikes.bail', slot: 'r6', label: 'BAIL', icon: '🪂', modes: ['bike'], action: 'bikes.bail', touchOnly: true });
    ctx.ui.addButton({ id: 'bikes.nitro', slot: 'r3', label: 'NITRO', icon: '🔥', modes: ['bike'], action: 'bikes.nitro', touchOnly: true });
    this.hud = ctx.ui.addButton({ id: 'bikes.hud', slot: 'chip', label: '0 km/h', icon: '🏍️', modes: ['bike'], priority: 5 });
  }

  // ─────────────────────────────── IBikes ───────────────────────────────
  get kind(): BikeKind | null {
    return this.ride && this.ctx.game.mode === 'bike' ? this.ride.kind : null;
  }

  get stats(): BikeStats {
    const s = this.st;
    const r = this.ride;
    s.kind = this.kind;
    s.speedKmh = r ? Math.round(Math.abs(r.rig.speed) * 3.6) : 0;
    s.airborne = !!r && r.rig.airborne;
    s.ejected = this.ejected;
    s.wheelieS = r ? Math.round(r.rig.wheelieT * 10) / 10 : 0;
    return s;
  }

  get now(): number {
    return this.time;
  }

  become(kind: BikeKind): string {
    this.snapToRoad = true;
    const id = `bikes.${kind}`;
    const c = this.ctx.control as unknown as { becomeNow?(id: string): string };
    if (c.becomeNow) return c.becomeNow(id);
    void this.ctx.control.become(id);
    return `becoming ${BIKE_SPECS[kind].name}`;
  }

  command(args: string[]): string {
    return bikeCommand(this, args);
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const ctx = this.ctx;
    const fleet = ctx.fleet;
    if (fleet) for (const d of BIKE_DEFS) fleet.registerDef(d);
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => {
        this.cam.shift(delta.x, delta.z);
        this.pelvis.x -= delta.x;
        this.pelvis.z -= delta.z;
        this.lastPelvis.x -= delta.x;
        this.lastPelvis.z -= delta.z;
        this.throwFrom.x -= delta.x;
        this.throwFrom.z -= delta.z;
        this.focusPos.x -= delta.x;
        this.focusPos.z -= delta.z;
      }),
      ctx.events.on('modeChanged', ({ mode }) => {
        // someone else took us off the bike (garage, plane, a menu): park it
        if (mode !== 'bike' && this.ride) this.park();
      }),
    );
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.park();
    this.rider.dispose();
    this.sound.stop();
    this.ctx.game.holdTimeScale('bikes', null);
  }

  // ─────────────────────────────── playables ───────────────────────────────
  playable(kind: BikeKind): Playable {
    let p = this.playables.get(kind);
    if (p) return p;
    const self = this;
    p = {
      id: `bikes.${kind}`,
      mode: 'bike',
      enter: (h) => self.enter(kind, h),
      exit: () => self.exit(),
      place: (h) => self.place(h),
      handoff: (out) => self.handoff(out),
      get focus() {
        return self.ride ? self.focusPos : null;
      },
      explode: () => self.explodeBike(),
      reset: () => self.backOn(),
      interact: () => self.interact(),
      get crashed() {
        return self.ejected;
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

  enter(kind: BikeKind, h: Handoff): void {
    const ctx = this.ctx;
    const fleet = ctx.fleet as FleetSystem | undefined;
    if (!fleet) throw new Error('the vehicle generator (fleet) is not running');
    const spec = BIKE_SPECS[kind];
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
    if (v.active && v.state.position.distanceTo(_p.set(x, y, z)) < 6) v.despawn();
    if (this.ride) this.park();
    // a parked bike of this kind right here (one you got off, a spawned one): climb on it
    _p.set(x, y, z);
    fleet.near(_p, 6, _near);
    let parked: FleetVehicle | null = null;
    for (const hh of _near) {
      const pv = hh as FleetVehicle;
      if (pv.def.id === spec.id && pv.alive && !pv.dead && !pv.pinned && pv.body && (!parked || pv.position.distanceToSquared(_p) < parked.position.distanceToSquared(_p))) parked = pv;
    }
    _near.length = 0;
    if (parked) {
      // stand it up first (a riderless bike lies on its side)
      _q.setFromAxisAngle(UP, yawOf(parked.quaternion));
      _v.copy(parked.position);
      _v.y = this.groundAt(_v.x, _v.z) + 0.15;
      parked.teleport(_v, _q);
      this.take(kind, parked);
      return;
    }
    _v.set(h.velocity.x, 0, h.velocity.z);
    if (_v.lengthSq() > 2500) _v.setLength(50);
    const pal = spec.palette;
    const fv = fleet.spawn(spec.id, { position: { x, y, z }, yaw }, { ai: 'none', color: pal[Math.floor(Math.random() * pal.length)], velocity: _v.lengthSq() > 1 ? _v : undefined }) as FleetVehicle | null;
    if (!fv) throw new Error('could not spawn the bike');
    this.take(kind, fv);
  }

  /** Ride this fleet vehicle (a fresh spawn or a parked bike). */
  private take(kind: BikeKind, fv: FleetVehicle): void {
    const spec = BIKE_SPECS[kind];
    fv.pinned = true;
    fv.setAi('none');
    this.spawned = this.spawned.filter((s) => s !== fv);
    const rig = new BikeRig(spec, fv, this);
    rig.attach();
    // 265 km/h = 1.2 m per step: continuous collision so walls and buses are hit, not tunnelled
    fv.body?.enableCcd(true);
    this.ride = { kind, spec, fv, rig };
    fv.onDeathCb = () => this.onDeath(fv);
    if (fv.destructible) fv.destructible.hp = Math.max(fv.destructible.hp, BIKES.riddenHp);
    this.ejected = false;
    this.ragId = -1;
    this.backOnT = -1;
    this.rider.visible = true;
    this.lights = -1;
    this.focusPos.copy(fv.position);
    this.cam.snap(yawOf(fv.quaternion));
    this.st.kind = kind;
    this.ctx.events.emit('toast', { text: `${spec.icon} ${spec.name} · W gas · A/D lean · Q wheelie · E stoppie · in the air Q/E flip · F bail`, ms: 3400 });
  }

  /** Leave the bike where it is (a parked fleet vehicle again). */
  park(): void {
    const r = this.ride;
    if (!r) return;
    this.ride = null;
    r.rig.detach();
    const fv = r.fv;
    if (fv.onDeathCb) fv.onDeathCb = null;
    if (fv.alive) {
      fv.pinned = false;
      if (!fv.dead) {
        fv.setAi('parked');
        fv.setLights(0);
        if (fv.destructible && !fv.destructible.dead) fv.destructible.hp = Math.min(fv.destructible.hp, BIKES.riderless.hp * 2);
      }
    }
    this.releaseRagdoll(false);
    this.rider.visible = false;
    this.ejected = false;
    this.sound.stop();
    this.ctx.game.holdTimeScale('bikes', null);
    this.slowLeft = 0;
  }

  exit(): Handoff {
    const out = this.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
    // step off to the left of the bike (on foot: not inside it)
    if (this.ride && !this.ejected) {
      out.position.x += Math.cos(out.yaw) * 0.9;
      out.position.z -= Math.sin(out.yaw) * 0.9;
    }
    this.park();
    return out;
  }

  place(h: Handoff): void {
    const r = this.ride;
    if (!r || !r.fv.alive) return;
    if (this.ejected) this.releaseRagdoll(true);
    const y = h.grounded || h.agl < 6 ? this.groundAt(h.position.x, h.position.z) + 0.15 : h.position.y;
    _p.set(h.position.x, y, h.position.z);
    _q.setFromAxisAngle(UP, h.yaw);
    r.fv.teleport(_p, _q, _v.copy(h.velocity));
    r.rig.takeBack();
    this.ejected = false;
    this.rider.visible = true;
    this.cam.snap(h.yaw);
  }

  handoff(out: Handoff): Handoff {
    const r = this.ride;
    if (!r || !r.fv.alive) {
      out.position.copy(this.ctx.engine.camera.position);
      out.velocity.set(0, 0, 0);
      out.yaw = 0;
      out.pitch = 0;
      out.agl = 0;
      out.grounded = true;
      return out;
    }
    const fv = r.fv;
    out.position.copy(this.ejected && this.ragId >= 0 ? this.pelvis : fv.position);
    out.velocity.copy(this.ejected ? _v.set(0, 0, 0) : fv.preVel);
    out.yaw = yawOf(fv.quaternion);
    const f = _v.set(0, 0, 1).applyQuaternion(fv.quaternion);
    out.pitch = Math.asin(THREE.MathUtils.clamp(f.y, -1, 1));
    out.agl = Math.max(0, out.position.y - this.groundAt(out.position.x, out.position.z));
    out.grounded = !r.rig.airborne || out.agl < 1;
    return out;
  }

  // ─────────────────────────────── crash flow ───────────────────────────────
  /** RigHost: what the rider asks for this fixed step. */
  read(o: BikeInput): void {
    const ctx = this.ctx;
    const on = ctx.game.state === 'driving' && ctx.game.mode === 'bike' && ctx.input.enabled;
    if (!on) {
      o.throttle = o.steer = o.rear = 0;
      o.front = 0.3;
      o.boost = o.back = o.fwd = false;
      return;
    }
    const st = ctx.input.state;
    const input = ctx.input;
    const pad = input.lastDevice === 'gamepad';
    // keyboard / touch: W/S (stick) throttle + front brake, Space rear brake; pad: RT gas, LT brake, B rear brake
    const up = st.up || 0, down = st.down || 0;
    o.throttle = THREE.MathUtils.clamp(pad ? st.moveY + up - down : st.moveY, -1, 1);
    o.front = Math.min(1, down + (pad ? 0 : 0));
    o.rear = pad ? (st.grab ? 1 : 0) : up;
    o.steer = THREE.MathUtils.clamp(st.moveX, -1, 1);
    o.boost = !!st.boost || input.held('bikes.nitro') || this.forceNitro > 0;
    o.back = input.held('bikes.back') || this.forceBack > 0;
    o.fwd = input.held('bikes.fwd') || this.forceFwd > 0;
  }

  /** RigHost: the rider leaves the bike (vel = the bike's velocity before the hit, LOCAL). */
  eject(reason: EjectReason, vel: THREE.Vector3): void {
    const r = this.ride;
    if (!r || this.ejected) return;
    const ctx = this.ctx;
    const E = BIKES.eject;
    r.rig.letGo();
    const v0 = this.v0.copy(vel);
    this.ejected = true;
    this.st.ejections++;
    this.stillT = 0;
    this.backOnT = -1;
    const d = r.fv.destructible;
    if (d && !d.dead) d.hp = Math.min(d.hp, BIKES.riderless.hp);
    // launch velocity: the bike's × 1.05 + up (a bail: a leap off to the left, the bike torpedoes on)
    _v.copy(v0).multiplyScalar(E.velK);
    _v.y += E.up;
    if (reason === 'bail') {
      _v.copy(v0).multiplyScalar(0.92);
      _v.y += 5;
      _p.set(1, 0, 0).applyQuaternion(r.fv.quaternion);
      _v.addScaledVector(_p, 2.5);
    } else if (reason === 'explode') {
      _v.y += 7;
      _v.x += (Math.random() - 0.5) * 6;
      _v.z += (Math.random() - 0.5) * 6;
    } else if (reason === 'loop') {
      _p.set(0, 0, -1).applyQuaternion(r.fv.quaternion);
      _v.addScaledVector(_p, 2);
    }
    const w = E.spinMin + Math.random() * (E.spinMax - E.spinMin);
    _spin.set(Math.random() - 0.5, (Math.random() - 0.5) * 0.4, Math.random() - 0.5);
    if (_spin.lengthSq() < 1e-4) _spin.set(1, 0, 0);
    _spin.setLength(w);
    // forward somersault about the rider's left axis for crashes (over the handlebars)
    if (reason === 'crash' || reason === 'land') {
      _p.set(1, 0, 0).applyQuaternion(r.fv.quaternion).multiplyScalar(w * 0.8);
      _spin.multiplyScalar(0.5).add(_p);
    }
    this.rider.origin(this.throwFrom);
    this.throwDist = 0;
    const rd = ctx.ragdolls;
    let id = -1;
    if (rd) {
      try {
        id = rd.launch({
          look: this.rider.look, seed: 0x6b17e, from: { matrix: this.rider.matrix, clip: 'sitPilot', t: 0 }, velocity: _v,
          spin: _spin, owner: { kind: 'none', lieTime: Infinity, onLost: () => this.ragLost(id) }, source: 'car', conscious: true,
          soot: reason === 'explode' ? 0.7 : 0,
        });
      } catch (err) {
        reportError('[bikes] ragdoll launch', err);
        id = -1;
      }
    }
    this.ragId = id;
    this.rider.visible = false;
    this.rider.origin(this.pelvis);
    this.pelvis.y += 0.9;
    this.lastPelvis.copy(this.pelvis);
    // slow motion while he sails (real seconds), a shake, the director's eye
    ctx.game.holdTimeScale('bikes', E.slowmo);
    this.slowLeft = E.slowmoS;
    this.cam.shake(reason === 'bail' ? 0.25 : 0.7);
    const sp = v0.length();
    _p.copy(r.fv.position);
    ctx.events.emit('bikes.eject', { position: _p, velocity: _v, reason });
    ctx.events.emit('bigMoment', { position: _p, score: Math.min(2.2, 0.8 + sp / 30), kind: 'bikeEject', radius: Math.max(12, sp) });
    ctx.events.emit('vibrate', { pattern: [40, 30, 90] });
    const txt = reason === 'bail' ? '🪂 BAIL! The bike runs on' : reason === 'loop' ? '🙃 LOOPED OUT' : reason === 'land' ? '💥 BAD LANDING' : reason === 'explode' ? '🔥 BLOWN OFF THE BIKE' : '💥 THROWN OFF';
    ctx.events.emit('toast', { text: `${txt} · R to get back on`, ms: 2400 });
  }

  private ragLost(id: number): void {
    if (this.ragId === id) this.ragId = -1;
  }

  /** RigHost: back on the ground after ≥ minAir s. */
  landed(clean: boolean, back: number, fwd: number, rolls: number, airT: number): void {
    const n = back + fwd + rolls;
    this.st.flips = n;
    if (!clean || n <= 0) return;
    const ctx = this.ctx;
    const r = this.ride;
    if (!r) return;
    this.st.stunts++;
    const parts: string[] = [];
    if (back) parts.push(back > 1 ? `${back}× BACKFLIP` : 'BACKFLIP');
    if (fwd) parts.push(fwd > 1 ? `${fwd}× FRONTFLIP` : 'FRONTFLIP');
    if (rolls) parts.push(rolls > 1 ? `${rolls}× BARREL ROLL` : 'BARREL ROLL');
    this.lastFlip = parts.join(' + ');
    _p.copy(r.fv.position);
    ctx.events.emit('stunt', { kind: 'barrelRoll', airTime: airT, distance: 0, rolls: n });
    ctx.events.emit('bikes.flip', { position: _p, back, fwd, rolls, airTime: airT });
    ctx.events.emit('toast', { text: `🏍️ ${this.lastFlip} · CLEAN!`, ms: 2200 });
    ctx.events.emit('bigMoment', { position: _p, score: 0.9 + n * 0.3, kind: 'bikeFlip', radius: 10 });
    this.cam.shake(0.2);
  }

  /** RigHost: the riderless bike hit something hard: it goes up. */
  boom(): void {
    const r = this.ride;
    if (!r || !r.fv.alive || r.fv.dead) return;
    r.fv.explode();
  }

  /** The bike was destroyed (D01: hits, X, a blast): the rider is thrown if he is still on. */
  private onDeath(fv: FleetVehicle): void {
    const r = this.ride;
    if (!r || r.fv !== fv) return;
    if (!this.ejected) {
      _v.copy(fv.preVel);
      this.eject('explode', _v);
    }
    this.cam.shake(0.8);
  }

  explodeBike(): void {
    const r = this.ride;
    if (!r || !r.fv.alive || r.fv.dead) {
      if (this.ejected) this.backOn();
      return;
    }
    r.fv.explode();
  }

  /** F: bail at speed, get off (on foot) when slow, back on when thrown. */
  interact(): boolean {
    const r = this.ride;
    if (!r) return false;
    if (this.ejected) {
      this.backOn();
      return true;
    }
    if (Math.abs(r.rig.speed) * 3.6 > BIKES.eject.bailKmh) {
      this.bail();
      return true;
    }
    void this.ctx.control.become('foot');
    return true;
  }

  bail(): string {
    const r = this.ride;
    if (!r || this.ejected) return 'error: not riding';
    _v.copy(r.fv.preVel);
    this.eject('bail', _v);
    return 'bailed';
  }

  /** Back on the bike, upright, at the nearest road pose (R, F after a crash, the settle timer). */
  backOn(): void {
    const ctx = this.ctx;
    const r = this.ride;
    if (!r) {
      void ctx.control.become('car');
      return;
    }
    // where: the thrown rider, else the bike
    _p.copy(this.ejected && this.ragId >= 0 ? this.pelvis : r.fv.alive ? r.fv.position : this.focusPos);
    const yaw = r.fv.alive ? yawOf(r.fv.quaternion) : 0;
    this.releaseRagdoll(true);
    let pose;
    try {
      pose = ctx.world.findRespawn(_p, yaw);
    } catch {
      pose = { position: { x: _p.x, y: this.groundAt(_p.x, _p.z), z: _p.z }, yaw };
    }
    const fv = r.fv;
    if (fv.alive && !fv.dead && fv.body && fv.position.distanceTo(_p) < 250) {
      _p.set(pose.position.x, pose.position.y + 0.15, pose.position.z);
      _q.setFromAxisAngle(UP, pose.yaw);
      fv.teleport(_p, _q);
      r.rig.takeBack();
      if (fv.destructible && !fv.destructible.dead) fv.destructible.hp = Math.max(fv.destructible.hp, BIKES.riddenHp);
      this.ejected = false;
      this.rider.visible = true;
      this.focusPos.copy(fv.position);
      this.cam.snap(pose.yaw);
      return;
    }
    // the bike is a burning wreck (or far away): it stays, a fresh one
    const kind = r.kind;
    this.park();
    try {
      this.enter(kind, { position: _p.set(pose.position.x, pose.position.y, pose.position.z), velocity: _v.set(0, 0, 0), yaw: pose.yaw, pitch: 0, agl: 0, grounded: true });
    } catch (err) {
      reportError('[bikes] respawn failed', err);
    }
  }

  private releaseRagdoll(clearSlow: boolean): void {
    const rd = this.ctx.ragdolls;
    if (this.ragId >= 0 && rd) {
      try {
        rd.release(this.ragId);
      } catch {
        /* gone */
      }
    }
    this.ragId = -1;
    if (clearSlow) {
      this.ctx.game.holdTimeScale('bikes', null);
      this.slowLeft = 0;
    }
  }

  // ─────────────────────────────── spawn ───────────────────────────────
  /** Spawn ▸ Bikes: a parked bike (asleep on its stand). */
  spawnParked(kind: BikeKind, at: SpawnAt): FleetVehicle | null {
    const fleet = this.ctx.fleet;
    const spec = BIKE_SPECS[kind];
    if (!fleet || !fleet.def(spec.id)) return null;
    const q = this.ctx.quality;
    const cap = q.isMobile || q.level === 'low' ? Math.max(1, Math.floor(BIKES.maxSpawned / 2)) : BIKES.maxSpawned;
    this.spawned = this.spawned.filter((s) => s.alive && !s.pinned);
    while (this.spawned.length >= cap) this.spawned.shift()!.despawn();
    const vel = at.velocity && at.velocity.lengthSq() > 0.5 ? _v.copy(at.velocity) : undefined;
    const pal = spec.palette;
    const fv = fleet.spawn(spec.id, { position: at.position, yaw: at.yaw }, { ai: 'parked', color: pal[Math.floor(Math.random() * pal.length)], velocity: vel }) as FleetVehicle | null;
    if (fv) this.spawned.push(fv);
    return fv;
  }

  // ─────────────────────────────── loop ───────────────────────────────
  fixedUpdate(dt: number): void {
    this.time += dt;
    if (this.forceBack > 0) this.forceBack -= dt;
    if (this.forceFwd > 0) this.forceFwd -= dt;
    if (this.forceNitro > 0) this.forceNitro -= dt;
    // people in the way are bowled over (20 Hz; the bike's body is a fleet body, NPCs don't see it as the player)
    const r = this.ride;
    if (r && r.fv.alive && !r.fv.dead && (this.knockN = (this.knockN + 1) % 3) === 0) {
      const v = r.fv.preVel;
      if (v.lengthSq() > 16) {
        const p = r.fv.position;
        const k = 0.35;
        this.ctx.npcs.ragdollHit?.(p.x + v.x * 0.05, p.y + 0.5, p.z + v.z * 0.05, 1.1, v.x * 0.8, Math.min(6, v.length() * k), v.z * 0.8);
      }
    }
  }

  private knockN = 0;
  private readonly v0 = new THREE.Vector3();

  /** `bike flip back|fwd`: hold Q / E until the flip is round (a hop first when on the ground). */
  flip(back: boolean): string {
    const r = this.ride;
    if (!r || this.ejected) return 'error: not riding';
    const t = (BIKES.air.flipDeg / BIKES.air.pitchRate) + 0.35;
    if (!r.rig.airborne) {
      r.rig.hop = 7.5;
      if (back) this.forceBack = t + 0.25;
      else this.forceFwd = t + 0.25;
      return `hop + ${back ? 'backflip' : 'frontflip'}`;
    }
    if (back) this.forceBack = t;
    else this.forceFwd = t;
    return back ? 'backflip' : 'frontflip';
  }

  update(dt: number): void {
    const ctx = this.ctx;
    const r = this.ride;
    if (!r) return;
    const fv = r.fv;
    if (!fv.alive) {
      // the fleet dropped it (fleet clear, a restore far away): a fresh one on the next back-on
      if (!this.ejected) {
        this.park();
        if (ctx.game.mode === 'bike') void ctx.control.become('car');
      }
      return;
    }
    const mode = ctx.game.mode === 'bike';
    // ── the rider on the seat (drawn lean + crouch at speed + arch in a wheelie) ──
    if (!this.ejected) {
      _ql.setFromAxisAngle(_z, fv.visualRoll).premultiply(fv.quaternion);
      const crouch = Math.min(1, Math.abs(r.rig.speed) / 45) * (r.kind === 'sport' ? 1 : 0.4);
      const arch = r.rig.pitchDeg > 6 && r.rig.inp.back ? Math.min(0.5, r.rig.pitchDeg * DEG * 0.6) : 0;
      this.rider.place(fv.position, _ql, r.spec, crouch, arch);
      this.focusPos.copy(fv.position);
    } else {
      this.followRagdoll(dt);
    }
    // lamps: head always, brake while braking
    const lights = LIGHT.head | (r.rig.braking && !this.ejected ? LIGHT.brake : 0);
    if (lights !== this.lights && !fv.dead) {
      this.lights = lights;
      fv.setLights(lights);
    }
    // riderless and lying on its side: sparks
    if (r.rig.scrape > 0) {
      this.sparkT -= dt;
      if (this.sparkT <= 0) {
        this.sparkT = 0.05;
        _p.copy(fv.position);
        ctx.events.emit('scrape', { position: _p, intensity: r.rig.scrape });
      }
    } else if (!this.ejected && r.spec.track <= 0 && Math.abs(fv.visualRoll) > 44 * DEG && Math.abs(r.rig.speed) > 10 && !r.rig.airborne) {
      // knee down past 44°: the footpeg on the low side drags a trail of sparks
      this.sparkT -= dt;
      if (this.sparkT <= 0) {
        this.sparkT = 0.07;
        const s = Math.sign(fv.visualRoll);
        _p.set(-s * 0.32, 0.05, -0.25).applyQuaternion(fv.quaternion).add(fv.position);
        ctx.events.emit('scrape', { position: _p, intensity: 0.35 });
      }
    }
    const driving = mode && ctx.game.state === 'driving';
    // engine (10 Hz event for F11) + the built-in voice
    const top = (r.spec.topKmh / 3.6) * 1.05;
    const sp = Math.abs(r.rig.speed);
    const gearK = (sp / top) * 6;
    const thr = this.ejected ? 0 : Math.max(0, r.rig.inp.throttle);
    let rpm = gearK >= 5.5 ? 0.25 + (sp / top) * 0.75 : 0.3 + 0.65 * (gearK - Math.floor(gearK));
    if (r.rig.airborne || sp < 2) rpm = 0.2 + 0.75 * thr;
    if (this.ejected || fv.dead) rpm = Math.max(0.12, rpm * 0.5);
    this.engineT -= dt;
    if (this.engineT <= 0) {
      this.engineT = 0.1;
      ctx.events.emit('bikes.engine', { rpm, throttle: thr, boost: r.rig.inp.boost, kind: r.kind });
    }
    this.sound.update(driving && !fv.dead, r.spec, rpm, thr, sp, r.rig.inp.boost && !this.ejected, ctx.engine.realDt);
    if (!driving) return;
    this.cam.update(ctx.engine.realDt, {
      pos: fv.position,
      heading: yawOf(fv.quaternion),
      speed: r.rig.speed,
      lean: this.ejected ? 0 : fv.visualRoll,
      boost: r.rig.inp.boost && !this.ejected,
      airborne: r.rig.airborne,
      ragdoll: this.ejected && this.ragId >= 0 ? this.pelvis : null,
      exclude: fv.body,
    });
    // buttons: flip labels in the air
    const air = r.rig.airborne && !this.ejected;
    if (air !== this.btnAir) {
      this.btnAir = air;
      this.backBtn?.setLabel(air ? 'FLIP BACK' : 'WHEELIE');
      this.fwdBtn?.setLabel(air ? 'FLIP FWD' : 'STOPPIE');
    }
  }

  /** The thrown rider: follow his pelvis, measure the throw, back on 2 s after he settles. */
  private followRagdoll(dt: number): void {
    const rd = this.ctx.ragdolls;
    const E = BIKES.eject;
    let still = false;
    if (rd && this.ragId >= 0 && rd.alive(this.ragId) && rd.pelvisOf(this.ragId, this.pelvis)) {
      const moved = this.pelvis.distanceTo(this.lastPelvis);
      this.lastPelvis.copy(this.pelvis);
      still = moved < Math.max(0.004, 0.5 * dt);
      const dx = this.pelvis.x - this.throwFrom.x, dz = this.pelvis.z - this.throwFrom.z;
      this.throwDist = Math.max(this.throwDist, Math.sqrt(dx * dx + dz * dz));
      if (this.throwDist > this.st.longestThrow) this.st.longestThrow = Math.round(this.throwDist * 10) / 10;
      this.focusPos.copy(this.pelvis);
    } else {
      // no C03 (or the body went): count down from the crash
      still = true;
      this.offT += dt;
    }
    this.stillT = still ? this.stillT + dt : 0;
    if (this.backOnT < 0 && this.stillT > 0.8) {
      this.backOnT = E.backOnS;
      // he came to rest: how far did he fly?
      if (this.throwDist > 4) {
        const d = Math.round(this.throwDist);
        const rec = this.throwDist >= this.st.longestThrow - 0.05 && this.st.ejections > 1;
        this.ctx.events.emit('toast', { text: `🎯 Thrown ${d} m${rec ? ' · NEW RECORD!' : ''}`, ms: 2000 });
      }
    }
    if (this.backOnT >= 0) {
      this.backOnT -= this.ctx.engine.realDt;
      if (this.backOnT <= 0) {
        this.backOnT = -1;
        if (this.ctx.game.state === 'driving' && this.ctx.game.mode === 'bike') this.backOn();
      }
    }
  }

  /** Every frame in every state: slow-mo clock (real s), voice off in menus, the speed chip. */
  uiUpdate(realDt: number): void {
    const ctx = this.ctx;
    if (this.slowLeft > 0) {
      this.slowLeft -= realDt;
      if (this.slowLeft <= 0) ctx.game.holdTimeScale('bikes', null);
    }
    const on = ctx.game.state === 'driving' && ctx.game.mode === 'bike' && !!this.ride;
    if (!on) {
      this.sound.stop();
      return;
    }
    this.hudT -= realDt;
    if (this.hudT > 0) return;
    this.hudT = 0.2;
    const r = this.ride!;
    const kmh = Math.round(Math.abs(r.rig.speed) * 3.6);
    let label = `${kmh} km/h`;
    if (this.ejected) label = `THROWN ${Math.round(this.throwDist)} m`;
    else if (r.rig.airborne) {
      const f = Math.floor((Math.abs(r.rig.pitchAcc) + 60) / 360) + Math.floor((Math.abs(r.rig.rollAcc) + 60) / 360);
      label = f > 0 ? `${kmh} km/h · FLIP ×${f}` : `${kmh} km/h · AIR`;
    } else if (r.rig.wheelieT > 0.3) label = `${kmh} km/h · WHEELIE ${r.rig.wheelieT.toFixed(1)} s`;
    this.hud?.setLabel(label);
  }

  /** Every BIKE_KINDS entry (index.ts registers the Become / Spawn lists from it). */
  static readonly kinds = BIKE_KINDS;
}
