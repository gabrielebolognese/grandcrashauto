import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import type { SpecialHook } from '../fleet/types';
import { AiRig } from './AiRig';
import { Runaway, RunawayHorn, spawnQueue } from './Runaway';
import { leakWatch } from '../../core/leakWatch';
import type { Cargo } from './cargo/Cargo';
import { CarrierCargo } from './cargo/Carrier';
import { ContainerCargo } from './cargo/Container';
import { LogField, LogsCargo } from './cargo/Logs';
import { CoilField, CoilsCargo } from './cargo/Coils';
import { TRUCKS } from './config';
import { DUMP_ID, MIXER_ID, ROAD_TRAIN, SEMI_ID, TRAILERS, TRUCK_DEFS, trailerFor, type RigKind, type TrailerSpec } from './defs';
import type { GenVisual } from '../fleet/GenVisual';
import { audioOut, noiseBuffer } from '../fleet/special/audio';
import { MixerRig, TipperRig, type RigidPart } from './RigidRigs';
import { FireRiver } from './FireRiver';
import { RIGID, SEMI } from './geo';
import { TrailerRig, type TowLink, type UnhitchWhy } from './TrailerRig';
import { len3 } from '../../core/math';

/**
 * V03 · ctx.trucks: big rigs with real trailers. Owns every trailer rig (the player's and loose ones), the semi's
 * specials (G hitch / unhitch, V cargo function through V01's shared fleet.special buttons), the tanker's two-stage
 * death (D01 rupture r 20 → 0.4 s → F01 huge fireball r 45 + the fire river) and the rig on reset (R: hitched and
 * loaded again behind the tractor; a wrecked trailer stays where it burns). Rigs drive as 'car' (the player's
 * PlayerVehicle on its N-wheel path).
 */

declare module '../../core/events' {
  interface GameEvents {
    /** V03: a hitched trailer folded past 60° against its tractor (angle in degrees, signed). */
    'trucks.jackknife': { position: THREE.Vector3; angle: number };
    /** V03: a trailer came off its hitch (why: manual | jackknife | torn | blast | gone). */
    'trucks.unhitch': { position: THREE.Vector3; why: string };
    /** V03: cargo spilled (cars off a carrier, logs, rubble, boxes). */
    'trucks.spill': { kind: string; count: number };
  }
}

export interface ITrucks {
  readonly rigs: readonly TrailerRig[];
  /** The rig coupled to (or last coupled to) the player's tractor. */
  readonly player: TrailerRig | null;
  readonly kind: RigKind | null;
  /** G: unhitch, or hitch the loose trailer behind. Returns a short report. */
  toggleHitch(): string;
  /** V: the trailer's cargo function (dump, ramps, stakes…). */
  cargoFn(): string;
  readonly stats: Record<string, number>;
}

declare module '../../game/contracts' {
  interface GameContext {
    /** V03 trucks (src/features/trucks). */
    trucks?: ITrucks;
  }
}

declare module '../../game/features' {
  interface FeatureMap {
    trucks: ITrucks;
  }
}

interface PendingBlast {
  rig: TrailerRig;
  t: number;
}

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _u = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _rt = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };
const UP = new THREE.Vector3(0, 1, 0);

export class TruckSystem implements FeatureSystem, ITrucks {
  readonly name = 'trucks';
  readonly rigs: TrailerRig[] = [];
  player: TrailerRig | null = null;
  kind: RigKind | null = null;
  readonly river: FireRiver;
  /** Every log of every log trailer (one instanced draw), made in init. */
  logs: LogField | null = null;
  /** V05-c: loose steel coils off flatbeds (rolling bodies + instances of the `steelcoil` part def). */
  coils: CoilField | null = null;
  /** AI rigs (convoys): ≤ 3 (phone 1) with physics; the oldest goes first. */
  readonly ai: AiRig[] = [];
  private focusV = new THREE.Vector3();
  private readonly horn: RunawayHorn;
  /** Road train: the links after the lead trailer (dolly, flatbed, dolly, tanker). */
  readonly train: TrailerRig[] = [];
  /** The driven rigid truck's moving part (tipper bed / mixer drum), bound to its visual. */
  rigid: RigidPart | null = null;
  private rigidVisual: unknown = null;
  private readonly rigidHook: SpecialHook;
  private readonly doRigid = (): void => this.toast(this.rigid?.fn() ?? '');
  private readonly rigidLabels: [string, string] = ['DUMP', 'Special 2'];
  private readonly rigidIcons: [string, string] = ['🪨', '✧'];
  // player truck effects: air-brake hiss on stopping, diesel soot when floored
  private prevSpeed = 0;
  private brakeT = 0;
  private sootT = 0;
  readonly stats = { trailers: 0, jackknifes: 0, unhitches: 0, tankers: 0, spills: 0, rivers: 0, buckles: 0, runaways: 0 };
  /** Next become snaps the rig onto the nearest road (the `truck <kind>` command). */
  snapToRoad = false;
  private readonly hitch = new THREE.Vector3(0, SEMI.hitch.y, SEMI.hitch.z);
  private readonly link: TowLink;
  private readonly hook: SpecialHook;
  private blasts: PendingBlast[] = [];
  private frame = 0;
  /** A loose trailer whose kingpin is near the fifth wheel (HITCH button), refreshed every few frames. */
  private near: TrailerRig | null = null;
  private nearD = Infinity;
  // the specials hook's answers, made once (FleetSystem reads them every frame)
  private readonly doHitch = (): void => this.toast(this.toggleHitch());
  private readonly doCargo = (): void => this.toast(this.cargoFn());
  private readonly labels: [string, string] = ['DUMP', 'HITCH'];
  private readonly icons: [string, string] = ['⤵️', '🔗'];

  constructor(readonly ctx: GameContext) {
    this.river = new FireRiver(ctx);
    this.horn = new RunawayHorn(ctx);
    const v = ctx.vehicle;
    this.link = {
      body: () => (v.active && v.defId === SEMI_ID ? v.chassis : null),
      hitch: this.hitch,
      pedal: () => v.state.brake,
      handbrake: () => v.state.handbrake,
      dead: () => v.state.exploded,
      setLoad: (kg, z) => v.setHitchLoad?.(kg, z),
    };
    const self = this;
    // G (SPECIAL1, r4) hitch / unhitch: shown while hitched or near a loose kingpin; V (SPECIAL2, r5) the cargo function
    this.hook = {
      get onSpecial2() {
        return self.player?.hitched || self.near ? self.doHitch : undefined;
      },
      get onSpecial() {
        return self.player?.hitched && self.player.spec.fn ? self.doCargo : undefined;
      },
      get label(): [string, string] {
        const l = self.labels;
        l[0] = self.player?.spec.fn?.label ?? 'DUMP';
        l[1] = self.player?.hitched ? 'UNHITCH' : 'HITCH';
        return l;
      },
      get icon(): [string, string] {
        self.icons[0] = self.player?.spec.fn?.icon ?? '⤵️';
        return self.icons;
      },
    };
    // V (SPECIAL2, r5) on the rigid trucks: DUMP (tipper) / POUR (mixer)
    this.rigidHook = {
      get onSpecial() {
        return self.rigid ? self.doRigid : undefined;
      },
      get label(): [string, string] {
        self.rigidLabels[0] = self.rigid?.label[0] ?? 'DUMP';
        return self.rigidLabels;
      },
      get icon(): [string, string] {
        self.rigidIcons[0] = self.rigid instanceof MixerRig ? '🌀' : '🪨';
        return self.rigidIcons;
      },
    };
    const fleet = ctx.fleet;
    if (fleet) {
      for (const d of TRUCK_DEFS) fleet.registerDef(d);
      fleet.registerSpecial('trucks.rig', () => this.hook);
      fleet.registerSpecial('trucks.dump', () => this.rigidHook);
      fleet.registerSpecial('trucks.mixer', () => this.rigidHook);
    }
  }

  init(): void {
    this.logs = new LogField(this.ctx);
    this.coils = new CoilField(this.ctx);
    const ev = this.ctx.events;
    ev.on('carReset', () => this.onReset());
    ev.on('originShift', ({ delta }) => this.river.shift(delta.x, delta.z));
    ev.on('trucks.jackknife', (e) => {
      this.stats.jackknifes++;
      this.ctx.events.emit('bigMoment', { position: e.position, score: 2, kind: 'jackknife', radius: 18 });
    });
    ev.on('trucks.unhitch', () => this.stats.unhitches++);
    ev.on('trucks.buckle', (e) => {
      if (e.phase === 'fold') this.stats.buckles++;
    });
    ev.on('trucks.spill', (e) => (this.stats.spills += e.count));
  }

  private get fleetSys(): FleetSystem | null {
    return (this.ctx.fleet as unknown as FleetSystem | undefined) ?? null;
  }

  private toast(text: string): void {
    if (text) this.ctx.events.emit('toast', { text, ms: 1400 });
  }

  /** Scale of the driven semi (fleet giant mode). */
  private semiScale(): number {
    return (this.ctx.vehicle.visual as { scale?: number } | null)?.scale ?? 1;
  }

  // ─────────────────────────────── rigs ───────────────────────────────
  private adopt(fv: FleetVehicle, spec: TrailerSpec, link: TowLink | null): TrailerRig {
    const rig = leakWatch.track(new TrailerRig(this.ctx, spec, fv, link), `trucks.${spec.kind}`);
    rig.onDeath = (r) => this.onTrailerDeath(r);
    rig.cargo = this.makeCargo(rig);
    this.rigs.push(rig);
    this.stats.trailers++;
    return rig;
  }

  private makeCargo(rig: TrailerRig): Cargo | null {
    switch (rig.spec.kind) {
      case 'carrier':
        return new CarrierCargo(this.ctx, rig);
      case 'logs':
        return this.logs ? new LogsCargo(this.ctx, rig, this.logs) : null;
      case 'container':
        return new ContainerCargo(this.ctx, rig);
      case 'flatbed':
        return this.coils ? new CoilsCargo(this.ctx, rig, this.coils) : null;
      default:
        return null;
    }
  }

  /**
   * Couple a new trailer of `kind` behind the player's semi (Become / R after a wreck). The previous player trailer
   * is let go where it is. null = no semi driven / no such trailer.
   */
  attachNew(kind: RigKind): TrailerRig | null {
    const spec = kind === 'roadtrain' ? TRAILERS[ROAD_TRAIN[0]] : trailerFor(kind);
    const v = this.ctx.vehicle;
    const tb = this.link.body();
    const fleet = this.fleetSys;
    if (!spec || !tb || !fleet) return null;
    const s = this.semiScale();
    this.hitch.set(0, SEMI.hitch.y * s, SEMI.hitch.z * s);
    this.dropPlayer();
    const t = tb.translation();
    const f = v.state.forward;
    const yaw = Math.atan2(f.x, f.z);
    const back = (SEMI.hitch.z - spec.kingpin.z) * s;
    const h = fleet.spawn(spec.defId, { position: { x: t.x + Math.sin(yaw) * back, y: t.y, z: t.z + Math.cos(yaw) * back }, yaw }, { ai: 'none', scale: s, physics: true });
    if (!h) return null;
    const rig = this.adopt(h as FleetVehicle, spec, this.link);
    this.player = rig;
    this.kind = kind;
    rig.want();
    rig.rehitch();
    if (kind === 'roadtrain') this.buildTrain(rig);
    this.setRigLength();
    return rig;
  }

  /** A tower link on a trailer: its rear pintle (→ a dolly) or a dolly's fifth wheel (→ a semi-trailer). */
  private trailerLink(tower: TrailerRig, at: { y: number; z: number }): TowLink {
    const s = tower.fv.scale;
    const player = this.link;
    return {
      // V05-c: a buckled tower's rear half carries its pintle (same body frame at the fold): the train stays on it
      body: () => (tower.alive ? tower.buckle?.rearBody ?? tower.fv.body : null),
      hitch: new THREE.Vector3(0, at.y * s, at.z * s),
      pedal: () => player.pedal(),
      handbrake: () => player.handbrake(),
      dead: () => tower.fv.dead,
      setLoad: (kg, z) => {
        if (!tower.buckle?.buckled) tower.fv.setLoad(kg, z);
      },
      follows: true,
    };
  }

  /** Road train: dolly → flatbed → dolly → tanker coupled behind the lead tanker (≈ 53 m with the semi). */
  private buildTrain(lead: TrailerRig): void {
    const fleet = this.fleetSys;
    if (!fleet) return;
    let prev = lead;
    for (const k of ROAD_TRAIN.slice(1)) {
      const spec = TRAILERS[k];
      const at = prev.spec.kind === 'dolly' ? prev.spec.fifth : prev.spec.rear;
      const pb = prev.fv.body;
      if (!spec || !at || !pb) break;
      const s = prev.fv.scale;
      const t = pb.translation();
      const r = pb.rotation();
      _q.set(r.x, r.y, r.z, r.w);
      _p.set(0, (at.y - spec.kingpin.y) * s, (at.z - spec.kingpin.z) * s).applyQuaternion(_q);
      _u.set(0, 0, 1).applyQuaternion(_q);
      const h = fleet.spawn(spec.defId, { position: { x: t.x + _p.x, y: t.y + _p.y, z: t.z + _p.z }, yaw: Math.atan2(_u.x, _u.z) }, { ai: 'none', scale: s, physics: true });
      if (!h) break;
      const rig = this.adopt(h as FleetVehicle, spec, this.trailerLink(prev, at));
      rig.want();
      rig.rehitch();
      this.train.push(rig);
      prev = rig;
    }
  }

  /** Let the player's trailer (and a road train behind it) go where they are. */
  dropPlayer(): void {
    const r = this.player;
    this.player = null;
    for (const t of this.train) t.release();
    this.train.length = 0;
    if (!r) return;
    r.release();
  }

  toggleHitch(): string {
    const r = this.player;
    if (r?.hitched) {
      r.detach('manual');
      return r.legsDown ? 'Unhitched: landing legs down' : 'Unhitched at speed: it rolls on alone!';
    }
    this.findNear();
    const n = this.near;
    if (!n || !this.link.body()) return this.link.body() ? 'No trailer to hitch: reverse the fifth wheel under a kingpin' : '';
    // within 2 m and < 2 m/s relative: couple
    const tb = this.link.body()!;
    const lv = tb.linvel();
    const rv = n.fv.body?.linvel();
    const rel = rv ? len3(lv.x - rv.x, lv.y - rv.y, lv.z - rv.z) : 0;
    if (this.nearD > TRUCKS.rehitchDist * this.semiScale()) return `Back up closer (${this.nearD.toFixed(1)} m to the kingpin)`;
    if (rel > TRUCKS.rehitchSpeed) return 'Too fast to hitch';
    if (this.player && this.player !== n) this.player.release();
    n.link = this.link;
    this.player = n;
    this.kind = n.spec.kind === 'dolly' ? this.kind : (n.spec.kind as RigKind);
    n.want();
    if (!n.attach()) return 'Could not hitch';
    this.setRigLength();
    this.ctx.events.emit('vibrate', { pattern: [30, 20, 60] });
    return `Hitched: ${n.fv.def.name}`;
  }

  cargoFn(): string {
    const r = this.player;
    if (!r?.hitched) return 'No trailer';
    if (!r.spec.fn || !r.cargo) return `${r.fv.def.name}: no function`;
    return r.cargo.fn();
  }

  /** R: the rig comes back hitched and loaded behind the tractor; a dead trailer stays as a wreck, a new one comes. */
  private onReset(): void {
    this.resetRig();
  }

  /** The player's rig hitched + loaded straight behind the semi again (reset, teleport). */
  resetRig(): void {
    this.rigid?.reload();
    const r = this.player;
    if (!r || !this.link.body()) return;
    this.river.clear();
    // a wrecked (or buckled: V05-b) trailer stays where it lies; a new one comes
    if (!r.alive || r.fv.dead || r.buckle?.buckled || this.train.some((t) => !t.alive || t.fv.dead || t.buckle?.buckled)) {
      const kind = this.kind;
      this.dropPlayer();
      if (kind) this.attachNew(kind);
      return;
    }
    r.link = this.link;
    for (const t of [r, ...this.train]) {
      t.want();
      t.rehitch();
      t.cargo?.reload();
    }
    this.setRigLength();
  }

  /** VehicleState.rigLength / rigHeight: the chase camera frames the whole rig (F03 reads them). */
  private setRigLength(): void {
    const v = this.ctx.vehicle;
    if (v.defId !== SEMI_ID) return;
    const s = this.semiScale();
    const st = v.state as { rigLength?: number; rigHeight?: number };
    const r = this.player;
    if (r?.hitched && this.train.length) {
      st.rigLength = 45 * s; // the road train
      st.rigHeight = 3.8 * s;
    } else if (r?.hitched) {
      const back = (r.fv.def.body.length / 2 - r.spec.kingpin.z) * s;
      st.rigLength = (SEMI.L / 2 - SEMI.hitch.z) * s + back;
      st.rigHeight = Math.max(SEMI.fairing, r.fv.def.body.height) * s;
    } else {
      st.rigLength = SEMI.L * s;
      st.rigHeight = SEMI.fairing * s;
    }
  }

  // ─────────────────────────────── tanker ───────────────────────────────
  private onTrailerDeath(rig: TrailerRig): void {
    if (rig.spec.kind !== 'tanker') return;
    // stage 1 is D01's own blast (explodes r 20, impulse 14, at once); the fireball follows in 0.4 s
    this.blasts.push({ rig, t: TRUCKS.tankerDelay });
    this.tankCentre(rig.fv, _p);
    this.ctx.events.emit('bigMoment', { position: _p.clone(), score: 3, kind: 'tanker', radius: TRUCKS.tankerRadius, predictedAt: TRUCKS.tankerDelay });
  }

  private tankCentre(fv: FleetVehicle, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(UP).applyQuaternion(fv.quaternion).multiplyScalar(fv.colY).add(fv.position);
  }

  private tankerBoom(rig: TrailerRig): void {
    const fv = rig.fv;
    const pos = this.tankCentre(fv, new THREE.Vector3());
    const vel = _v.copy(fv.preVel);
    const fx = this.ctx.fx;
    let ok = false;
    try {
      if (fx.blast) {
        fx.blast({ position: pos, velocity: vel, radius: TRUCKS.tankerRadius, impulse: TRUCKS.tankerImpulse, tier: 'huge', source: 'trucks.tanker', sourceRef: fv });
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      this.ctx.damage?.apply({ position: pos, radius: TRUCKS.tankerRadius, impulse: TRUCKS.tankerImpulse, kind: 'explosion', source: 'trucks.tanker', sourceRef: fv, legacyEvent: true });
      fx.explosionEx?.({ position: pos, velocity: vel, radius: 22, kind: 'secondary', light: true });
    }
    this.stats.tankers++;
    // the fire river runs downhill from the rupture (else the way the tanker was moving)
    _u.copy(vel);
    if (_u.lengthSq() < 4) _u.set(0, 0, 1).applyQuaternion(fv.quaternion);
    this.river.start(pos, _u);
    this.stats.rivers = this.river.count;
    this.ctx.events.emit('bigMoment', { position: pos, score: 3, kind: 'tanker', radius: TRUCKS.tankerRadius });
    this.ctx.events.emit('vibrate', { pattern: [120, 40, 260] });
  }

  // ─────────────────────────────── loop ───────────────────────────────
  fixedUpdate(dt: number): void {
    for (const r of this.rigs) r.fixedUpdate(dt);
    this.rigid?.fixedUpdate?.(dt);
  }

  postStep(): void {
    for (const r of this.rigs) r.postStep();
    this.logs?.postStep();
    this.coils?.postStep();
    this.rigid?.postStep?.();
  }

  update(dt: number, alpha: number): void {
    this.frame++;
    if (this.frame % 30 === 0) this.scan();
    if (this.frame % 6 === 0) this.findNear();
    for (const r of this.rigs) r.update(dt, alpha);
    this.logs?.update(dt, alpha);
    this.coils?.update(dt, alpha);
    for (let i = this.blasts.length - 1; i >= 0; i--) {
      const b = this.blasts[i];
      b.t -= dt;
      if (b.t > 0) continue;
      this.blasts.splice(i, 1);
      if (b.rig.fv.alive) this.tankerBoom(b.rig);
    }
    this.river.update(dt);
    if (this.frame % 20 === 0) this.setRigLength();
    if (this.ai.length) this.updateAi(dt);
    this.horn.update(dt, this.runaway?.position ?? null);
    this.syncRigid();
    this.rigid?.update(dt, alpha);
    this.playerFx(dt);
  }

  // ─────────────────────────────── rigid trucks + the player's truck feel ───────────────────────────────
  /** The tipper bed / mixer drum follows the driven rigid truck's visual (made / dropped with it). */
  private syncRigid(): void {
    const v = this.ctx.vehicle;
    const id = v.active ? v.defId : null;
    const want = (id === DUMP_ID || id === MIXER_ID) && v.visual ? v.visual : null;
    if (want === this.rigidVisual) return;
    this.rigid?.dispose();
    this.rigid = null;
    this.rigidVisual = want;
    if (!want) return;
    const gv = want as unknown as GenVisual;
    this.rigid = id === DUMP_ID ? new TipperRig(this.ctx, gv) : new MixerRig(this.ctx, gv);
  }

  /** Air brakes hiss when a truck stops after braking; black diesel soot from the stacks when you floor it. */
  private playerFx(dt: number): void {
    const v = this.ctx.vehicle;
    const id = v.active ? v.defId : null;
    if ((id !== SEMI_ID && id !== DUMP_ID && id !== MIXER_ID) || this.ctx.game.mode !== 'car' || v.state.exploded) {
      this.prevSpeed = 0;
      return;
    }
    const st = v.state;
    const o = v.object;
    if (!o) return;
    const speed = Math.abs(st.speed);
    this.brakeT = st.brake > 0.2 ? 1.5 : this.brakeT - dt;
    if (this.prevSpeed > 2 && speed < 0.35 && this.brakeT > 0) this.hiss(o, id === SEMI_ID ? SEMI.rearZ[0] : RIGID.rearZ[0]);
    this.prevSpeed = speed;
    if (st.throttle > 0.6 && speed < 28) {
      this.sootT -= dt;
      if (this.sootT > 0) return;
      this.sootT = 0.07;
      const s = (v.visual as { scale?: number } | null)?.scale ?? 1;
      const stacks = id === SEMI_ID ? SEMI.stacks : [{ x: -1.12, z: RIGID.cabBack - 0.12, top: 3.82 }];
      for (const k of stacks) {
        _p.set(k.x * s, (k.top + 0.1) * s, k.z * s).applyQuaternion(o.quaternion).add(o.position);
        try {
          this.ctx.fx.dust(_p, 0.25 + 0.3 * st.throttle, 0x1c1c1e);
        } catch {
          /* fx */
        }
      }
    }
  }

  /** PSSHHT: a burst of filtered noise on the sfx bus + a steam puff at the drive axle. */
  private hiss(o: THREE.Object3D, z: number): void {
    _p.set(0, 0.6, z).applyQuaternion(o.quaternion).add(o.position);
    try {
      this.ctx.fx.steam?.(_p, 0.9);
    } catch {
      /* fx */
    }
    const out = audioOut(this.ctx);
    if (!out) return;
    const { ac, dest } = out;
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 3800;
    bp.Q.value = 0.7;
    const g = ac.createGain();
    const t = ac.currentTime;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.32, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.95);
    src.connect(bp).connect(g).connect(dest);
    src.start(t, Math.random());
    src.stop(t + 1.0);
  }

  // ─────────────────────────────── AI rigs ───────────────────────────────
  private aiCap(): number {
    return this.ctx.quality.level === 'low' || this.ctx.quality.level === 'medium' ? 1 : 3;
  }

  /**
   * An AI semi + `kind` trailer at `pose` (snapped onto the road along it), cruising at `speed` m/s (0 = parked).
   * Over the cap the oldest AI rig is let go (it stays as parked wrecks / trucks for the fleet to clean up).
   * `snap` false (R03 `train block`): exactly at `at` / `yaw` (parked across the rails), no road snap.
   */
  spawnAi(kind: RigKind, at: THREE.Vector3, yaw: number, speed: number, snap = true): AiRig | null {
    const fleet = this.fleetSys;
    const spec = trailerFor(kind);
    if (!fleet || !spec) return null;
    let pos = at;
    if (snap) {
      try {
        const p = this.ctx.world.findRespawn(at, yaw);
        pos = _p.set(p.position.x, p.position.y, p.position.z);
        yaw = p.yaw;
      } catch {
        /* no road: where asked */
      }
    }
    while (this.ai.length >= this.aiCap()) this.letGo(this.ai[0]);
    const h = fleet.spawn(SEMI_ID, { position: { x: pos.x, y: pos.y, z: pos.z }, yaw }, { ai: speed > 0 ? 'cruise' : 'parked', speed, physics: true });
    const tractor = h as FleetVehicle | null;
    if (!tractor || !tractor.body) return null;
    tractor.pinned = true;
    tractor.heading = yaw;
    const rig = leakWatch.track(new AiRig(this.ctx, tractor, speed), 'trucks.ai');
    // the trailer behind it
    const back = (SEMI.hitch.z - spec.kingpin.z) * tractor.scale;
    const th = fleet.spawn(spec.defId, { position: { x: pos.x + Math.sin(yaw) * back, y: pos.y, z: pos.z + Math.cos(yaw) * back }, yaw }, { ai: 'none', scale: tractor.scale, physics: true });
    if (th) {
      const tr = this.adopt(th as FleetVehicle, spec, rig.link);
      rig.trailer = tr;
      tr.want();
      tr.rehitch();
    }
    if (speed > 0 && tractor.body) tractor.body.setLinvel({ x: Math.sin(yaw) * speed, y: 0, z: Math.cos(yaw) * speed }, true);
    if (rig.trailer?.fv.body && speed > 0) rig.trailer.fv.body.setLinvel({ x: Math.sin(yaw) * speed, y: 0, z: Math.cos(yaw) * speed }, true);
    this.ai.push(rig);
    return rig;
  }

  /** `n` AI rigs ahead of the player on the road, 40 m apart, cruising at `speed`. */
  convoy(n: number, kind: RigKind | 'mix', speed = 22): number {
    const h = this.ctx.control.handoff();
    const f = _u.set(Math.sin(h.yaw), 0, Math.cos(h.yaw));
    const kinds: RigKind[] = ['tanker', 'carrier', 'logs', 'container', 'flatbed'];
    let made = 0;
    const count = Math.min(n, this.aiCap());
    for (let i = 0; i < count; i++) {
      const at = _v.copy(h.position).addScaledVector(f, 70 + i * 42);
      const k = kind === 'mix' ? kinds[(i + Math.floor(Math.random() * kinds.length)) % kinds.length] : kind;
      if (this.spawnAi(k, at, h.yaw, speed)) made++;
    }
    return made;
  }

  /** The newest runaway still rolling (null = none). */
  get runaway(): Runaway | null {
    for (let i = this.ai.length - 1; i >= 0; i--) if (this.ai[i].runaway?.live) return this.ai[i].runaway;
    return null;
  }

  /** Road (or bridge deck) height at a LOCAL point, looked for from a little above `nearY`. */
  private roadY(x: number, z: number, nearY: number): number {
    let g = nearY;
    try {
      const w = this.ctx.world.groundHeightAt(x, z);
      if (Number.isFinite(w)) g = w;
    } catch {
      /* not generated yet */
    }
    _p.set(x, Math.max(g, nearY) + 6, z);
    const hit = this.ctx.physics.raycast(_p, _u.set(0, -1, 0), 200);
    return hit ? _p.y - hit.toi : g;
  }

  /**
   * FR-0023: an AI rig with its brakes gone and its throttle stuck: exactly at `at` (LOCAL x / z), it keeps `yaw` and
   * `speed` (m/s) and ploughs through what is in its way (Runaway.ts). `rows` × `lanes` stopped cars from 35 m ahead.
   */
  startRunaway(kind: RigKind, at: THREE.Vector3, yaw: number, speed: number, o: { limit?: number; rows?: number; lanes?: number } = {}): { queued: number } | null {
    const x = at.x, z = at.z, y0 = at.y;
    const pos = new THREE.Vector3(x, this.roadY(x, z, y0), z);
    const rig = this.spawnAi(kind, pos, yaw, speed, false);
    if (!rig) return null;
    rig.runaway = new Runaway(this.ctx, rig, kind, yaw, speed, o.limit ?? 0);
    this.stats.runaways++;
    const queued = o.rows ? spawnQueue(this.ctx, x + Math.sin(yaw) * 35, z + Math.cos(yaw) * 35, yaw, o.rows, o.lanes ?? 3, (qx, qz) => this.roadY(qx, qz, y0)) : 0;
    return { queued };
  }

  /** Paused / garage: the stuck horn goes quiet (update() makes it again). */
  uiUpdate(): void {
    const st = this.ctx.game.state;
    if (st === 'paused' || st === 'garage') this.horn.stop();
  }

  /** Stop managing an AI rig: tractor + trailer become ordinary (unpinned) fleet vehicles. */
  private letGo(r: AiRig): void {
    const i = this.ai.indexOf(r);
    if (i >= 0) this.ai.splice(i, 1);
    leakWatch.released(r);
    r.runaway?.release();
    r.trailer?.release();
    r.tractor.pinned = false;
    if (r.tractor.alive && !r.tractor.dead) r.tractor.setAi('parked');
  }

  private updateAi(dt: number): void {
    const f = this.ctx.control.active.focus;
    const focus = f ? this.focusV.copy(f) : this.focusV.copy(this.ctx.engine.camera.position);
    for (let i = this.ai.length - 1; i >= 0; i--) {
      const r = this.ai[i];
      if (!r.alive) {
        r.trailer?.release();
        this.ai.splice(i, 1);
        leakWatch.released(r);
        continue;
      }
      r.update(dt, focus);
      // a burnt-out rig is handed to the fleet (wrecks are cleaned up with the others)
      if (r.deadT > 20 || r.tractor.position.distanceToSquared(focus) > 1500 * 1500) this.letGo(r);
    }
  }

  /** Adopt loose trailers spawned from the menu (legs down, G-hitchable); drop rigs whose trailer is gone. */
  private scan(): void {
    const fleet = this.fleetSys;
    for (let i = this.rigs.length - 1; i >= 0; i--) {
      const r = this.rigs[i];
      if (r.fv.alive) continue;
      r.dispose();
      this.rigs.splice(i, 1);
      if (this.player === r) this.player = null;
    }
    if (!fleet) return;
    for (const fv of fleet.vehicles) {
      if (!fv.alive || fv.def.cls !== 'trailer' || !fv.body || fv.onDeathCb) continue;
      const spec = TRAILERS[fv.def.id] ?? Object.values(TRAILERS).find((t) => t.defId === fv.def.id);
      if (spec) this.adopt(fv, spec, null);
    }
  }

  /** The loose trailer nearest to the semi's fifth wheel (kingpin within hitchShowDist). */
  private findNear(): void {
    this.near = null;
    this.nearD = Infinity;
    if (this.player?.hitched || !this.link.body()) return;
    const tb = this.link.body()!;
    const t = tb.translation(_rt);
    const r = tb.rotation(_rq);
    _p.copy(this.hitch).applyQuaternion(_q.set(r.x, r.y, r.z, r.w)).add(_v.set(t.x, t.y, t.z));
    const lim = TRUCKS.hitchShowDist * this.semiScale();
    for (const rig of this.rigs) {
      if (rig.hitched || !rig.alive || rig.fv.dead || (rig.link && rig.link !== this.link)) continue;
      const d = rig.kingWorld(_u).distanceTo(_p);
      if (d < lim && d < this.nearD) {
        this.nearD = d;
        this.near = rig;
      }
    }
  }

  detachPlayer(why: UnhitchWhy = 'manual'): string {
    const r = this.player;
    if (!r?.hitched) return 'error: no trailer hitched';
    r.detach(why);
    return r.legsDown ? 'unhitched (legs down)' : 'unhitched: the trailer rolls on alone';
  }

  dispose(): void {
    this.horn.stop();
    this.rigid?.dispose();
    this.rigid = null;
    for (const r of this.ai) leakWatch.released(r);
    this.ai.length = 0;
    for (const r of this.rigs) r.dispose();
    this.rigs.length = 0;
    this.player = null;
    this.river.clear();
    this.logs?.dispose();
    this.logs = null;
    this.coils?.dispose();
    this.coils = null;
  }
}
