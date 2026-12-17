import * as THREE from 'three';
import type { GameContext, TrailHandle } from '../../game/contracts';
import type { Handoff, Playable } from '../../game/registry';
import type { WeaponHost } from '../weapons/types';
import { KN, SHIP_SPECS, SHIPS_CFG } from './config';
import { SHIP_CAMS, SHIP_CAM_NAMES, ShipCam, type ShipCamMode, type ShipCamTarget } from './ShipCam';
import { ShipAutopilot } from './ShipAutopilot';
import { TEL_STOP, TELEGRAPH_NAMES } from './ShipController';
import { DMAX } from './ShipDynamics';
import { ShipHud, type ShipHudState } from './hud';
import type { ShipRec, ShipsSystem } from './Ships';
import { SHIP_TYPES, type ShipTypeId } from './types';
import '../weapons/types';
import { warmMaterials } from '../../core/warm';

/**
 * SH02 · you at the helm. One Playable per type (`ship.<type>`, Become → Ships, mode 'ship'): entering spawns that
 * ship under you on the nearest water (inheriting your speed), or takes the hull you boarded (F within reach of a
 * boarding point: from the car through PlaneSystem.shipBoard, on foot through a hook in the foot playable, the hero
 * through `ctx.ships.boardFrom`). Every frame the keys / pad / stick become ShipInputs for the helm (ShipController →
 * ShipDynamics, one fixed-step path shared with the autopilot). F exits to your car on the nearest shore road (the ship
 * drifts, engines stopped); R refloats at the last safe pose; X blows the engine room (SH03 refines it). H horn
 * (hold = long blast), 1 anchor, Shift OVERDRIVE, C cameras (ShipCam), the telegraph HUD (hud.ts), a telegraph bell +
 * engine drone (synth on the game's AudioContext), weapons from the deck (X01 host 'ship').
 */

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
/** '🚤 Rip Tide 38' per type (BOARD prompt / HUD: built once, no per-frame strings) */
const LABEL = Object.fromEntries(SHIP_TYPES.map((t) => [t, `${SHIP_SPECS[t].icon} ${SHIP_SPECS[t].name}`])) as Record<ShipTypeId, string>;
/** compass heading (deg, 0 = north) of a yaw (rad, 0 = +Z) */
const yawToHeading = (yaw: number) => (((180 - (yaw * 180) / Math.PI) % 360) + 360) % 360;

/** Telegraph bell + engine drone on the game's AudioContext (no assets). */
class ShipSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private drone: { o1: OscillatorNode; o2: OscillatorNode; g: GainNode; lp: BiquadFilterNode } | null = null;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      this.drone = null;
    }
    const s = this.ctx.settings.values;
    this.out!.gain.value = s.muted ? 0 : s.masterVolume * s.sfxVolume;
    return true;
  }

  /** The engine-order telegraph: two rings (three on a crash stop). */
  bell(crash: boolean): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const n = crash ? 3 : 2;
    for (let k = 0; k < n; k++) {
      const t = ac.currentTime + 0.02 + k * 0.17;
      for (const [f, lvl] of [[1180, 0.16], [2360, 0.06], [3540, 0.03]] as const) {
        const o = ac.createOscillator();
        o.type = 'sine';
        o.frequency.value = f;
        const g = ac.createGain();
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(lvl, t + 0.004);
        g.gain.exponentialRampToValueAtTime(0.0008, t + 0.55);
        o.connect(g);
        g.connect(this.out!);
        o.start(t);
        o.stop(t + 0.6);
      }
    }
  }

  private noise: AudioBuffer | null = null;

  /** Steel on steel: a low groan sweeping down + a crunch (k 0..1). */
  groan(k: number): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const t = ac.currentTime + 0.01;
    const dur = 1.2 + k * 1.4;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 170;
    bp.Q.value = 2.2;
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.32 * k, t + 0.03);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    bp.connect(g);
    g.connect(this.out!);
    for (const [f0, f1] of [[96, 36], [103, 41], [71, 29]] as const) {
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(f0, t);
      o.frequency.exponentialRampToValueAtTime(f1, t + dur);
      o.connect(bp);
      o.start(t);
      o.stop(t + dur + 0.05);
    }
    if (!this.noise) {
      const n = ac.sampleRate;
      this.noise = ac.createBuffer(1, n, n);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
    }
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 700 + 900 * k;
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0.5 * k, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.6);
    src.connect(lp);
    lp.connect(ng);
    ng.connect(this.out!);
    src.start(t);
    src.stop(t + 0.65);
  }

  /** Engine drone: big ships a deep throb, small boats a revving whine. level 0..1, rpm 0..1.2. */
  engine(on: boolean, small: boolean, rpm: number, level: number): void {
    if (!on) {
      if (this.drone && this.ac) {
        const t = this.ac.currentTime;
        this.drone.g.gain.setTargetAtTime(0, t, 0.25);
        const d = this.drone;
        this.drone = null;
        d.o1.stop(t + 1.5);
        d.o2.stop(t + 1.5);
      }
      return;
    }
    if (!this.ready()) return;
    const ac = this.ac!;
    if (!this.drone) {
      const o1 = ac.createOscillator();
      const o2 = ac.createOscillator();
      o1.type = 'sawtooth';
      o2.type = 'square';
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.Q.value = 1.2;
      const g = ac.createGain();
      g.gain.value = 0;
      o1.connect(lp);
      o2.connect(lp);
      lp.connect(g);
      g.connect(this.out!);
      o1.start();
      o2.start();
      this.drone = { o1, o2, g, lp };
    }
    const d = this.drone;
    const t = ac.currentTime;
    const r = Math.abs(rpm);
    const f = small ? 70 + 190 * r : 26 + 22 * r;
    d.o1.frequency.setTargetAtTime(f, t, 0.12);
    d.o2.frequency.setTargetAtTime(f * (small ? 0.5 : 1.5), t, 0.12);
    d.lp.frequency.setTargetAtTime(small ? 500 + 2200 * r : 160 + 260 * r, t, 0.15);
    d.g.gain.setTargetAtTime(level * (small ? 0.07 : 0.11) * (0.35 + 0.65 * r), t, 0.2);
  }
}

export class ShipPlayer {
  /** the ship you drive (null = not at a helm) */
  rec: ShipRec | null = null;
  /** board this hull on the next enter() */
  pending: ShipRec | null = null;
  readonly input = { throttle: 0, rudder: 0, crash: false, overdrive: false };
  readonly cam: ShipCam;
  readonly hud = new ShipHud();
  /** ram / beach runs of your own ship (the same helm path as your hands) */
  readonly auto = new ShipAutopilot();
  /** the ship you just left (LOCAL, ≤ 1 frame): a ship-to-ship Become spawns the next one beside it */
  private prevShip: { x: number; z: number; yaw: number; B: number; L: number } | null = null;
  private readonly sound: ShipSound;
  private playables = new Map<ShipTypeId, Playable>();
  /** handoff() returns the shore road pose (F exit) */
  private exitShore = false;
  /** last safe pose (ABSOLUTE): afloat, upright, deep */
  private safe = { ok: false, ax: 0, az: 0, yaw: 0, level: 0, type: '' as string };
  private safeT = 0;
  private rigMode = '';
  private hornT = -1;
  private hornLong = false;
  private smokeT = 0;
  private sprayT = 0;
  private shudderT = 0;
  /** crash-stop measurement (`ship test stop`): ABSOLUTE start + speed */
  private stopRun: { ax: number; az: number; v: number; t: number; type: ShipTypeId } | null = null;
  lastStop: { type: ShipTypeId; dist: number; v: number; secs: number } | null = null;
  private readonly hudState: ShipHudState = {
    name: '', small: false, tel: TEL_STOP, n: 0, throttle: 0, kn: 0, kmh: 0, heading: 0, rudder: 0, overdrive: false,
    anchor: 'up', beached: false, airborne: false, sinking: false, flood: '', crash: false, hint: '',
  };
  private host: WeaponHost | null = null;
  private readonly focusV = new THREE.Vector3();
  /** the anchor chain while anchored: a sagging line hawse → seabed (1 draw, 12 points, written in place) */
  private chain: THREE.Line | null = null;
  /** funnel smoke of the ship you drive (≤ 2 trails), its size */
  private funnels: TrailHandle[] = [];
  private funnelSize = 1;

  constructor(private ctx: GameContext, private sys: ShipsSystem) {
    this.cam = new ShipCam(ctx);
    this.sound = new ShipSound(ctx);
  }

  // ─────────────────────────────── setup ───────────────────────────────

  /** create(): actions + phone buttons (they exist before init). */
  register(): void {
    const { ctx } = this;
    const inp = ctx.input;
    const M = ['ship'] as const;
    inp.registerAction('ship.horn', { label: 'Ship horn (hold: long blast)', keys: ['KeyH'], pad: ['SPECIAL2'], touch: 'r1', modes: M, kind: 'hold' });
    inp.registerAction('ship.anchor', { label: 'Anchor: drop / raise', keys: ['Digit1', 'Numpad1'], pad: ['SPECIAL1'], touch: 'r2', modes: M });
    const ui = ctx.ui;
    ui.addButton({ id: 'ship.horn', slot: 'r1', label: 'HORN', icon: '📯', modes: M, action: 'ship.horn', touchOnly: true });
    ui.addButton({
      id: 'ship.anchor', slot: 'r2', label: 'ANCHOR', icon: '⚓', modes: M, action: 'ship.anchor', touchOnly: true,
      active: () => !!this.rec?.dyn && this.rec.dyn.anchor !== 'up',
    });
    ui.addButton({
      id: 'ship.boost', slot: 'r3', label: 'BOOST', icon: '🔥', modes: M, touchOnly: true,
      onHold: (on) => (ctx.input.touch.boost = on),
      active: () => !!this.rec?.dyn?.overdrive,
    });
    ui.addButton({ id: 'ship.exit', slot: 'r5', label: 'EXIT', icon: '🚪', modes: M, touchOnly: true, onPress: () => void this.exitToShore() });
    // SH03: 2 SCUTTLE (pad D-pad ↑: tap, hold 1 s = SPLIT) · 3 SPLIT · 4 ABANDON SHIP · phone SINK (tap / long-press)
    inp.registerAction('ship.scuttle', { label: 'SCUTTLE: open the bow seacocks (pad: hold 1 s = SPLIT)', keys: ['Digit2', 'Numpad2'], pad: ['SPECIAL3'], modes: M, kind: 'hold' });
    inp.registerAction('ship.split', { label: 'SPLIT: snap the hull in two now', keys: ['Digit3', 'Numpad3'], modes: M });
    inp.registerAction('ship.abandon', { label: 'ABANDON SHIP: lifeboats + people over the side', keys: ['Digit4', 'Numpad4'], modes: M });
    ui.addButton({
      id: 'ship.sink', slot: 'r4', label: 'SINK', icon: '🕳️', modes: M, touchOnly: true, longPressMs: 1000,
      onPress: () => this.sinkAct('scuttle'),
      onLongPress: () => this.sinkAct('split'),
      active: () => !!this.rec?.rail?.float && this.rec.rail.float.floodFrac > 0.01,
    });
    // on foot near a hull: a context button (phones tap it; desktop shows F)
    ui.addButton({
      id: 'ship.board', slot: 'context', label: 'TAKE THE HELM', icon: '⚓', modes: ['foot'], priority: 8,
      visible: () => !!this.footCandidate(),
      onPress: () => void this.boardFrom('foot'),
    });
  }

  /** init(): weapons host, car boarding (PlaneSystem's BOARD prompt), the anchor chain (warmed, hidden). */
  init(): void {
    const { ctx } = this;
    {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(12 * 3), 3).setUsage(THREE.DynamicDrawUsage));
      const m = new THREE.LineBasicMaterial({ color: 0x2b2b30 });
      const ln = new THREE.Line(g, m);
      ln.name = 'ships:anchorChain';
      ln.frustumCulled = false;
      ln.visible = false;
      ln.userData.noOriginShift = true;
      ln.userData.owner = 'ships';
      ctx.engine.scene.add(ln);
      this.chain = ln;
      try {
        warmMaterials(ctx, [{ material: m, line: true, geometry: g }]);
      } catch {
        /* warm-up is best effort */
      }
    }
    const ps = ctx.planes as unknown as { shipBoard?: { near(car: THREE.Vector3): string | null; board(): boolean } | null };
    if (ps) {
      ps.shipBoard = {
        near: (car) => {
          // SH04: a parked jet on a carrier deck wins over the hull it stands on
          const j = this.sys.mega.carrier.nearJet(car);
          if (j) return `JET · ${j.slot % 3 === 0 ? 'Viper' : j.slot % 3 === 1 ? 'Hammerhead' : 'Wraith'} → catapult`;
          const sub = ctx.features.abyss?.boardLabel?.(car); // T7-N04
          if (sub) return sub;
          const c = this.candidate(car);
          return c ? LABEL[c.rec.type] : null;
        },
        board: () => this.boardFrom('car'),
      };
    }
    const w = ctx.weapons;
    if (w?.registerHostProvider) {
      const host: WeaponHost = {
        id: 'player.ship', kind: 'ship', team: 'player', object: new THREE.Object3D(), aim: 'camera',
        mounts: [
          { name: 'gunL', local: new THREE.Vector3(1, 2, 3), dir: new THREE.Vector3(0, 0, 1) },
          { name: 'gunR', local: new THREE.Vector3(-1, 2, 3), dir: new THREE.Vector3(0, 0, 1) },
          { name: 'pod', local: new THREE.Vector3(0, 4, 0), dir: new THREE.Vector3(0, 0, 1) },
          { name: 'pod2', local: new THREE.Vector3(0, 4, 0), dir: new THREE.Vector3(0, 0, 1) },
          { name: 'belly', local: new THREE.Vector3(0, 1, -3), dir: new THREE.Vector3(0, 0, 1) },
        ],
        velocity: (out) => out.copy(this.rec?.rail?.vel ?? _v.set(0, 0, 0)),
        excludeBody: null,
      };
      this.host = host;
      let sized: unknown = null;
      w.registerHostProvider('ship', () => {
        const r = this.rec;
        const rail = r?.rail;
        if (!r || !rail || ctx.game.mode !== 'ship') return null;
        if (sized !== rail.visual) {
          sized = rail.visual;
          const t = rail.tpl;
          const B = t.spec.deckB;
          const L = t.spec.L;
          host.mounts[0].local.set(B * 0.32, t.deckY + 1.2, t.bowZ - L * 0.12);
          host.mounts[1].local.set(-B * 0.32, t.deckY + 1.2, t.bowZ - L * 0.12);
          host.mounts[2].local.set(B * 0.2, Math.max(t.deckY + 2, t.topY * 0.75), L * 0.05);
          host.mounts[3].local.set(-B * 0.2, Math.max(t.deckY + 2, t.topY * 0.75), L * 0.05);
          host.mounts[4].local.set(0, t.deckY + 0.5, t.sternZ + L * 0.06);
        }
        host.object = rail.visual.root;
        host.excludeBody = rail.body;
        return host;
      });
    }
  }

  // ─────────────────────────────── playables ───────────────────────────────

  playable(type: ShipTypeId): Playable {
    let p = this.playables.get(type);
    if (p) return p;
    const self = this;
    p = {
      id: `ship.${type}`,
      mode: 'ship',
      enter: (h) => self.enter(type, h),
      exit: () => self.exit(),
      place: (h) => self.place(h),
      handoff: (out) => self.handoff(out),
      get focus() {
        return self.focus();
      },
      explode: () => self.explode(),
      reset: () => self.reset(),
      interact: () => self.exitToShore(),
      get crashed() {
        return self.crashed;
      },
    };
    this.playables.set(type, p);
    return p;
  }

  private enter(type: ShipTypeId, h: Handoff): void {
    const sys = this.sys;
    let r = this.pending && !this.pending.dead && this.pending.type === type ? this.pending : null;
    this.pending = null;
    if (!r) {
      const spec = SHIP_SPECS[type];
      const hs = Math.sqrt(h.velocity.x * h.velocity.x + h.velocity.z * h.velocity.z);
      const v = Math.min(hs, spec.topSpeed / 3.6);
      const yaw = hs > 2 ? Math.atan2(h.velocity.x, h.velocity.z) : h.yaw;
      _v.copy(h.position);
      const prev = this.prevShip;
      if (prev && Math.abs(prev.x - _v.x) + Math.abs(prev.z - _v.z) < 2000) {
        // from another ship: beside her (starboard), clear of both hulls
        const side = prev.B / 2 + spec.B / 2 + 25 + Math.max(prev.L, spec.L) * 0.05;
        _v.set(prev.x - Math.cos(prev.yaw) * side, h.position.y, prev.z + Math.sin(prev.yaw) * side);
      }
      // over land: the nearest water (≤ 3 km)
      const info = sys.spawn(type, { position: _v, yaw, speedKn: v / KN });
      if (!info) throw new Error(sys.lastError || 'No water within 3 km: teleport to a sea');
      r = sys.rec(info.id);
      if (!r) throw new Error('the ship vanished');
      _w.set(Math.sin(yaw) * v, 0, Math.cos(yaw) * v);
      if (!sys.takeHelm(r, 'player', _w)) throw new Error('that ship cannot be driven');
    } else if (!sys.takeHelm(r, 'player')) throw new Error('that ship cannot be driven');
    this.prevShip = null;
    this.auto.cancel();
    this.rec = r;
    r.input = this.input;
    this.input.throttle = this.input.rudder = 0;
    this.input.crash = this.input.overdrive = false;
    const wheel = r.wheel;
    if (wheel) {
      wheel.onTelegraph = (tel, crash) => this.onTelegraph(tel, crash);
      wheel.clearHolds();
    }
    this.safe.ok = false;
    this.safeT = 0;
    this.recordSafe(true);
    this.cam.set(this.cam.mode);
    this.cam.snap();
    this.rigMode = this.ctx.cameraRig.mode;
    this.hud.show(true);
    this.stopRun = null;
    this.startFunnels(r);
    const spec = SHIP_SPECS[r.type];
    this.ctx.events.emit('toast', { text: `${spec.icon} ${spec.name} · ${spec.kind}: ${r.wheel?.small ? 'W gas · S brake · A/D steer · Shift turbo' : 'W/S telegraph · A/D rudder · Space crash stop · Shift OVERDRIVE'}`, ms: 3200 });
  }

  private exit(): Handoff {
    const out = this.handoff(blank());
    this.release();
    return out;
  }

  /** Control went elsewhere: the ship drifts, engines stopped. */
  private release(): void {
    const r = this.rec;
    this.rec = null;
    this.exitShore = false;
    this.heroHelm = false; // T8 hook (SH02 hero helm)
    this.auto.cancel();
    const rp = r?.rail?.visual.root.position;
    this.prevShip = r && rp ? { x: rp.x, z: rp.z, yaw: r.yaw, B: SHIP_SPECS[r.type].deckB, L: SHIP_SPECS[r.type].L } : null;
    if (r && !r.dead) {
      if (r.wheel) r.wheel.onTelegraph = null;
      this.sys.releaseHelm(r);
    }
    this.hud.show(false);
    this.stopFunnels();
    if (this.chain) this.chain.visible = false;
    this.sound.engine(false, false, 0, 0);
    const t = this.ctx.input.touch;
    t.boost = false;
  }

  private place(h: Handoff): void {
    const r = this.rec;
    const rail = r?.rail;
    if (!r || !rail?.body) return;
    // a teleport: the nearest water to the new point, her heading, at rest
    const f = this.sys.findWater(r.type, h.position.x, h.position.z, h.yaw, SHIPS_CFG.searchStep, SHIPS_CFG.searchReach);
    if (!f) {
      this.ctx.events.emit('toast', { text: '🌊 No water there: the ship stays', ms: 1800 });
      return;
    }
    this.sys.poseShip(r, f.x, f.z, h.yaw, f.level, Math.min(SHIP_SPECS[r.type].topSpeed / 3.6, Math.sqrt(h.velocity.x * h.velocity.x + h.velocity.z * h.velocity.z)));
    this.cam.snap();
  }

  handoff(out: Handoff): Handoff {
    const r = this.rec;
    const rail = r?.rail;
    if (!r || !rail) {
      out.position.copy(this.ctx.engine.camera.position);
      out.velocity.set(0, 0, 0);
      out.yaw = 0;
      out.pitch = 0;
      out.agl = 0;
      out.grounded = true;
      return out;
    }
    if (this.exitShore) {
      // F: your car on the nearest shore road
      const pose = this.ctx.world.findRespawn(rail.visual.root.position, r.yaw);
      out.position.set(pose.position.x, pose.position.y, pose.position.z);
      out.velocity.set(0, 0, 0);
      out.yaw = pose.yaw;
      out.pitch = 0;
      out.agl = 0;
      out.grounded = true;
      return out;
    }
    // the helm (Become to a hero / plane from here: from the bridge, with her speed)
    rail.toWorld(_v.copy(rail.tpl.helm), out.position);
    out.velocity.copy(rail.vel);
    out.yaw = r.yaw;
    out.pitch = 0;
    out.agl = Math.max(0, out.position.y - r.level);
    out.grounded = false;
    return out;
  }

  private focus(): THREE.Vector3 | null {
    const r = this.rec;
    return r?.rail ? this.focusV.copy(r.rail.visual.root.position) : null;
  }

  get crashed(): boolean {
    const r = this.rec;
    const f = r?.rail?.float;
    if (r && !r.dyn) return true;
    return !!f && (f.under > -0.5 || f.floodFrac > 0.3 || Math.abs(f.roll) > 1.1);
  }

  // ─────────────────────────────── boarding / exit ───────────────────────────────

  /** The nearest hull whose boarding reach covers `pos` (LOCAL). */
  candidate(pos: THREE.Vector3): { rec: ShipRec; dist: number } | null {
    const C = SHIPS_CFG;
    let best: ShipRec | null = null;
    let bd = Infinity;
    for (const r of this.sys.recs) {
      const rail = r.rail;
      if (!rail || r.dead || r.kind === 'wreck' || rail.piece || r === this.rec || r.driver === 'player' || r.hold) continue;
      const spec = SHIP_SPECS[r.type];
      const reach = spec.L < 20 ? C.boardSmall : C.boardBig;
      const root = rail.visual.root;
      const dx = pos.x - root.position.x;
      const dz = pos.z - root.position.z;
      const lim = spec.L * 0.5 + reach + 10;
      if (dx * dx + dz * dz > lim * lim) continue;
      if (Math.abs(pos.y - root.position.y) > spec.airDraft + 25) continue;
      // the hull box (walk up to her side anywhere) and the boarding points
      rail.frame(pos, _w);
      const ox = Math.max(0, Math.abs(_w.x) - spec.deckB / 2);
      const oz = Math.max(0, _w.z < rail.tpl.sternZ ? rail.tpl.sternZ - _w.z : _w.z - rail.tpl.bowZ);
      let d = Math.sqrt(ox * ox + oz * oz) + 3;
      for (const bp of rail.visual.boardPoints) {
        const bx = _w.x - bp.x;
        const bz = _w.z - bp.z;
        d = Math.min(d, Math.sqrt(bx * bx + bz * bz));
      }
      if (d < reach && d < bd) {
        bd = d;
        best = r;
      }
    }
    if (!best) return null;
    const out = this.cand;
    out.rec = best;
    out.dist = bd;
    return out;
  }
  /** candidate()'s reused result (copy what you keep) */
  private readonly cand: { rec: ShipRec; dist: number } = { rec: null as unknown as ShipRec, dist: 0 };

  private footCandidate(): ShipRec | null {
    const ctx = this.ctx;
    if (ctx.game.mode !== 'foot') return null;
    const f = ctx.walker?.focus;
    return f ? this.candidate(f)?.rec ?? null : null;
  }

  /** F / the context button: take the helm of the nearest hull (from your car / on foot / the hero). */
  boardFrom(from: 'car' | 'foot' | 'hero', pos?: THREE.Vector3): boolean {
    const ctx = this.ctx;
    let p: THREE.Vector3 | null = pos ?? null;
    if (!p) {
      if (from === 'car') p = ctx.vehicle.active ? ctx.vehicle.state.position : null;
      else if (from === 'foot') p = ctx.walker?.focus ?? null;
      else p = ctx.control.active.focus;
    }
    if (!p) return false;
    // SH04: F next to a parked jet on a carrier deck: board it → taxi → catapult
    if (from !== 'hero' && this.sys.mega.carrier.boardNear(p)) return true;
    // T7-N04: beside a surfaced submarine (abyss): her helm
    if (ctx.features.abyss?.boardNear?.(p)) return true;
    const c = this.candidate(p);
    if (!c) return false;
    // on foot next to your own car (closer than the hull): the car wins
    if (from === 'foot' && ctx.vehicle.active && !ctx.vehicle.state.exploded && ctx.vehicle.state.position.distanceTo(p) < Math.min(7, c.dist)) return false;
    const ok = this.drive(c.rec) === '';
    if (ok) this.heroHelm = from === 'hero'; // T8 hook (SH02 hero helm): F at this helm = the hero again
    return ok;
  }
  /** T8 hook (SH02 hero helm): the hero took this helm: F gives him back (leaping off her bridge), not the shore car. */
  heroHelm = false;

  /** Take the helm of this hull now ('' = ok, else the error). */
  drive(r: ShipRec): string {
    if (r.dead || r.kind === 'wreck' || r.rail?.piece) return 'error: that ship is a wreck';
    if (this.rec && this.ctx.game.mode === 'ship' && this.rec.type === r.type) {
      // the same playable: swap hulls in place (Become would just move the current one)
      this.release();
      this.prevShip = null;
      this.pending = r;
      try {
        this.enter(r.type, blank());
      } catch (err) {
        return `error: ${(err as Error)?.message ?? err}`;
      }
      return '';
    }
    this.pending = r;
    const rep = (this.ctx.control as unknown as { becomeNow?: (id: string) => string }).becomeNow?.(`ship.${r.type}`);
    if (rep === undefined) {
      void this.ctx.control.become(`ship.${r.type}`);
      return '';
    }
    return rep.startsWith('error') ? rep : '';
  }

  /** F at the helm: your car on the nearest shore road; the ship drifts, engines stopped. */
  exitToShore(): boolean {
    if (!this.rec) return false;
    const ctx = this.ctx;
    // T8 hook (SH02 hero helm): the hero took this helm: F = Kestrel again, up off her bridge (HeroSystem.enter)
    if (this.heroHelm && ctx.hero) {
      void ctx.control.become('hero');
      return true;
    }
    ctx.ui.fade(() => {
      this.exitShore = true;
      void ctx.control.become('car');
      this.exitShore = false;
    });
    return true;
  }

  /** `ship <type> …`: a new one at a LOCAL point (nearest water within reach), heading yaw, kn knots: take her helm. */
  driveNew(type: ShipTypeId, pos: THREE.Vector3, yaw: number, kn: number, reach: number): string {
    const sys = this.sys;
    const f = sys.findWater(type, pos.x, pos.z, yaw, reach > 4000 ? 100 : SHIPS_CFG.searchStep, reach);
    if (!f) return `error: no water for a ${SHIP_SPECS[type].kind} within ${Math.round(reach / 1000)} km · teleport to a sea or add 'at sea'`;
    const info = sys.spawn(type, { position: _v.set(f.x, 0, f.z), yaw, speedKn: Math.max(0, kn), exact: true });
    const r = info ? sys.rec(info.id) : null;
    if (!r) return `error: ${sys.lastError || 'spawn failed'}`;
    const v = Math.min(SHIP_SPECS[type].topSpeed / 3.6, Math.max(0, kn) * KN);
    r.v = v;
    if (!r.rail) return 'error: the ship is still being built: try again in a second';
    r.rail.vel.set(Math.sin(yaw) * v, 0, Math.cos(yaw) * v);
    return this.drive(r);
  }

  /** `ship drive [nearest|#id|type]` / god button: the helm of an existing ship. */
  driveNearest(word?: string): string {
    const sys = this.sys;
    const me = this.ctx.control.handoff().position;
    const off = this.ctx.origin.offset;
    let best: ShipRec | null = null;
    if (word && word !== 'nearest') best = sys.rec(word.replace(/^#/, ''));
    if (!best) {
      let bd = Infinity;
      for (const r of sys.recs) {
        if (r.dead || r === this.rec || r.kind === 'wreck' || (!r.spawned && SHIPS_CFG.traffic === 0)) continue;
        if (word && word !== 'nearest' && !r.type.startsWith(word)) continue;
        const d = (r.ax - off.x - me.x) ** 2 + (r.az - off.z - me.z) ** 2;
        if (d < bd) {
          bd = d;
          best = r;
        }
      }
    }
    if (!best) return 'error: no ship to take (Spawn → Ships, or Teleport → Container lane)';
    if (!sys.materialise(best.id)) return 'error: that ship is still being built';
    const rep = this.drive(best);
    return rep || `⚓ at the helm of #${best.id} ${SHIP_SPECS[best.type].name}`;
  }

  toast(text: string): void {
    this.ctx.events.emit('toast', { text: text.replace(/^error: /, '⚠️ '), ms: 2200 });
  }

  /** `cam <view>` at a helm: chase / bridge / bow / orbit / top (null = not at a helm). */
  camView(name: string): string | null {
    if (!this.rec || this.ctx.game.mode !== 'ship') return null;
    const n = name === 'topdown' || name === 'top-down' || name === 'down' ? 'top' : name === 'hood' || name === 'cockpit' || name === 'helm' ? 'bridge' : name;
    if (n === 'next' || !n) {
      const m = this.cam.cycle();
      return `camera ${m}`;
    }
    if ((SHIP_CAMS as readonly string[]).includes(n)) {
      this.cam.set(n as ShipCamMode);
      return `camera ${n} (${SHIP_CAM_NAMES[n as ShipCamMode]})`;
    }
    return `error: ship cameras: ${SHIP_CAMS.join(' | ')}`;
  }

  /** `ship test stop run`: full speed ahead now, crash stop on the next frame, the distance is measured. */
  testStopRun(): string {
    const r = this.rec;
    const dyn = r?.dyn;
    const rail = r?.rail;
    if (!r || !dyn || !rail || !r.wheel) return 'error: not at a helm';
    const p = rail.visual.root.position;
    this.sys.poseShip(r, p.x, p.z, r.yaw, r.level, dyn.vTop, false);
    dyn.n = dyn.nCmd = 1;
    r.wheel.tel = 6;
    r.wheel.clearHolds();
    this.auto.cancel();
    this.testCrashT = 0.25;
    return `${SHIP_SPECS[r.type].name} at full speed (${Math.round(dyn.vTop / KN)} kn): crash stop in 0.25 s, the distance pops up when she stops`;
  }
  private testCrashT = -1;

  // ─────────────────────────────── R / X ───────────────────────────────

  private reset(): void {
    const r = this.rec;
    if (!r) return;
    this.ctx.ui.fade(() => this.refloat());
  }

  /** Back afloat at the last safe pose (upright, at rest, repaired). */
  refloat(): boolean {
    const r = this.rec;
    if (!r?.rail?.body) return false;
    const off = this.ctx.origin.offset;
    // SH03: R clears the wreck: pieces, fires, slicks, lifeboats, whirlpools (fx.clearAll puts the fires out)
    const root = r.root || r.id;
    this.sys.sink.clearAll();
    this.ctx.fx.clearAll();
    // SH04: your carrier's deck park comes back with her (24 jets, fires out)
    const deck = this.sys.mega.carrier.decks.get(r.id);
    if (deck) this.sys.mega.carrier.restore(deck);
    if (!r.dyn || r.kind === 'wreck' || r.rail.piece) {
      // a wreck (broken in two / sunk): a fresh one at the last safe pose, the pieces go
      const p = r.rail.visual.root.position;
      const ok = this.safe.ok && this.safe.type === r.type;
      _w.set(ok ? this.safe.ax - off.x : p.x, 0, ok ? this.safe.az - off.z : p.z);
      const old = r;
      const rep = this.driveNew(r.type, _w, ok ? this.safe.yaw : r.yaw, 0, SHIPS_CFG.searchReach);
      if (rep.startsWith('error')) {
        this.toast(rep);
        return false;
      }
      this.sys.removeLineage(root, this.rec ?? old);
      if (this.rec === old) this.sys.removeLineage(root, old);
      return true;
    }
    this.sys.removeLineage(root, r);
    r.sink = null;
    let x: number;
    let z: number;
    let yaw: number;
    let level: number;
    if (this.safe.ok && this.safe.type === r.type) {
      x = this.safe.ax - off.x;
      z = this.safe.az - off.z;
      yaw = this.safe.yaw;
      level = this.safe.level;
    } else {
      const p = r.rail.visual.root.position;
      const f = this.sys.findWater(r.type, p.x, p.z, r.yaw, SHIPS_CFG.searchStep, SHIPS_CFG.searchReach);
      if (!f) {
        this.ctx.events.emit('toast', { text: '🌊 No water near: the ship stays', ms: 1800 });
        return false;
      }
      x = f.x;
      z = f.z;
      yaw = r.yaw;
      level = f.level;
    }
    this.sys.poseShip(r, x, z, yaw, level, 0, true);
    this.cam.snap();
    this.stopRun = null;
    return true;
  }

  /** X: the engine room goes up (SH03: fireball, 30 m² below the waterline, the joints there weakened, fire). */
  private explode(): void {
    const r = this.rec;
    if (!r || !r.rail) return;
    const rep = this.sys.sink.explode(r, 'engine');
    if (rep.startsWith('error')) this.toast(rep);
    this.cam.shake(0.9);
  }

  private sinkHeld = false;
  private floodT = 0;

  /** SH03 keys / the phone SINK button: scuttle / split / abandon the ship you drive (or the wreck you watch). */
  sinkAct(what: 'scuttle' | 'split' | 'abandon'): void {
    const r = this.rec;
    if (!r || r.dead || !r.rail) return;
    const sk = this.sys.sink;
    const rep = what === 'scuttle' ? sk.scuttle(r, false) : what === 'split' ? sk.splitNow(r) : sk.abandon(r);
    this.ctx.events.emit('toast', { text: rep.replace(/^error: /, '⚠️ '), ms: 2600 });
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  private onTelegraph(tel: number, crash: boolean): void {
    const r = this.rec;
    if (!r) return;
    this.sound.bell(crash);
    this.hud.ring(tel);
    const spec = SHIP_SPECS[r.type];
    if (spec.L > 25) {
      // the deck shudders as the engines answer; black smoke from the funnels
      this.cam.shake(crash ? 0.55 : 0.25);
      this.shudderT = crash ? 2.5 : 1.2;
      this.smokeBurst(crash ? 2 : 1);
    }
    this.ctx.events.emit('shipTelegraph', { shipId: r.id, order: TELEGRAPH_NAMES[tel] });
    if (crash) {
      const off = this.ctx.origin.offset;
      const p = r.rail?.visual.root.position;
      if (p) this.stopRun = { ax: p.x + off.x, az: p.z + off.z, v: r.v, t: 0, type: r.type };
    }
  }

  private drawChain(rail: NonNullable<ShipRec['rail']>, dyn: NonNullable<ShipRec['dyn']>): void {
    const on = dyn.anchor !== 'up';
    if (!on) {
      if (this.chain) this.chain.visible = false;
      return;
    }
    const ln = this.chain;
    if (!ln) return;
    ln.visible = true;
    rail.toWorld(_v.copy(dyn.hawse), _w);
    const a = dyn.anchorP;
    // running: the chain pays out (the anchor still falling); holding: a catenary that tightens with the strain
    const run = dyn.anchor === 'running' ? Math.min(1, dyn.anchorT / 2) : 1;
    const ex = _w.x + (a.x - _w.x) * run;
    const ey = _w.y + (a.y - _w.y) * run;
    const ez = _w.z + (a.z - _w.z) * run;
    const span = Math.sqrt((ex - _w.x) ** 2 + (ez - _w.z) ** 2);
    const sag = Math.max(0.5, (dyn.anchorRest - span) * 0.35 + span * 0.05);
    const arr = (ln.geometry.getAttribute('position') as THREE.BufferAttribute).array as Float32Array;
    for (let i = 0; i < 12; i++) {
      const u = i / 11;
      arr[i * 3] = _w.x + (ex - _w.x) * u;
      arr[i * 3 + 1] = _w.y + (ey - _w.y) * u - Math.sin(u * Math.PI) * sag;
      arr[i * 3 + 2] = _w.z + (ez - _w.z) * u;
    }
    ln.geometry.getAttribute('position').needsUpdate = true;
  }

  private startFunnels(r: ShipRec): void {
    this.stopFunnels();
    const rail = r.rail;
    const fx = this.ctx.fx;
    if (!rail || !fx.attachTrail) return;
    const spec = SHIP_SPECS[r.type];
    this.funnelSize = Math.max(1.5, Math.min(9, spec.B * 0.16));
    const list = rail.tpl.funnels;
    for (let i = 0; i < list.length && i < 2; i++) {
      try {
        this.funnels.push(fx.attachTrail(rail.visual.root, list[i].clone().setY(list[i].y + 1), { fire: 0, smoke: 0.2, size: this.funnelSize }));
      } catch (err) {
        console.warn('[ships] funnel trail failed', err);
      }
    }
  }

  private stopFunnels(): void {
    for (const h of this.funnels) {
      try {
        h.stop();
      } catch {
        /* gone */
      }
    }
    this.funnels.length = 0;
  }

  private smokeBurst(k: number): void {
    const rail = this.rec?.rail;
    if (!rail) return;
    for (const fp of rail.tpl.funnels) {
      rail.toWorld(_v.copy(fp), _w);
      try {
        this.ctx.fx.smoke(_w, Math.min(2, k * (0.6 + rail.tpl.spec.B * 0.02)));
      } catch {
        /* fx gone */
      }
    }
  }

  /** Every frame (ships feature update): input → helm inputs, horn / anchor, fx, HUD numbers, sounds. */
  frame(dt: number): void {
    const { ctx } = this;
    const r = this.rec;
    if (!r) return;
    if (r.dead || !r.rail) {
      // the hull is gone (sunk deep / removed): back to the car
      const hero = this.heroHelm && !!ctx.hero; // T8 hook (SH02 hero helm): the hero took her: he rises instead
      this.release();
      if (ctx.game.mode === 'ship') void ctx.control.become(hero ? 'hero' : 'car');
      return;
    }
    if (ctx.game.mode !== 'ship') {
      // someone else switched the mode (not through Become): she drifts
      this.release();
      return;
    }
    const rail = r.rail;
    if (r.dyn && rail.float !== r.dyn.f) {
      // she broke in two (split): the engines went with the old hull: a wreck you watch (R = a fresh one)
      if (rail.float?.drive === r.dyn) rail.float.drive = null;
      r.dyn = null;
      r.wheel = null;
      this.auto.cancel();
      this.toast('💥 She broke her back: R for a fresh one, F to leave');
    }
    const f = rail.float;
    const dyn = r.dyn;
    const wheel = r.wheel;
    const inp = ctx.input;
    const s = inp.state;
    // ── helm inputs (Space is the crash stop, so the pad's RT / phone UP only feed the throttle) ──
    const space = inp.isKeyDown('Space');
    const up = space ? 0 : s.up;
    this.input.throttle = clamp(s.moveY + up - s.down, -1, 1);
    this.input.rudder = clamp(s.moveX, -1, 1);
    this.input.crash = space;
    this.input.overdrive = !!s.boost;
    // ── horn: tap = short, hold = long ──
    if (inp.pressed('ship.horn')) {
      this.hornT = 0;
      this.hornLong = false;
    }
    if (this.hornT >= 0) {
      this.hornT += dt;
      if (!this.hornLong && this.hornT > 0.45 && inp.held('ship.horn')) {
        this.hornLong = true;
        this.horn(true);
      } else if (!inp.held('ship.horn')) {
        if (!this.hornLong) this.horn(false);
        this.hornT = -1;
      }
    }
    // ── anchor ──
    if (inp.pressed('ship.anchor')) this.toggleAnchor();
    // ── SH03: SCUTTLE (tap) / SPLIT (hold 1 s) · 3 SPLIT · 4 ABANDON SHIP ──
    if (inp.held('ship.scuttle') && !this.sinkHeld && inp.heldFor('ship.scuttle') >= 1) {
      this.sinkHeld = true;
      this.sinkAct('split');
    }
    if (inp.released('ship.scuttle')) {
      if (!this.sinkHeld) this.sinkAct('scuttle');
      this.sinkHeld = false;
    }
    inp.pressed('ship.scuttle');
    if (inp.pressed('ship.split')) this.sinkAct('split');
    if (inp.pressed('ship.abandon')) this.sinkAct('abandon');
    // ── horn answers, cooldowns ──
    if (this.answerCd > 0) this.answerCd -= dt;
    if (this.slowCd > 0) this.slowCd -= dt;
    for (let i = this.answers.length - 1; i >= 0; i--) {
      const a = this.answers[i];
      a.t -= dt;
      if (a.t > 0) continue;
      this.answers.splice(i, 1);
      if (!a.rec.dead) this.sys.blow(a.rec, SHIP_SPECS[a.rec.type].L > 60, SHIP_SPECS[a.rec.type].L > 60 ? 1 : 2);
    }
    // ── autopilot runs (ram / beach) + the crash-stop test ──
    if (this.auto.target) {
      const rep = this.auto.step(r, dt);
      if (rep) this.toast(`⚓ ${rep}`);
    }
    if (this.testCrashT >= 0) {
      this.testCrashT -= dt;
      if (this.testCrashT < 0) r.wheel?.crash();
    }
    // ── camera: C cycles the rig's modes; any change = our next view ──
    let rm = ctx.cameraRig.mode;
    if (this.rigMode && rm !== this.rigMode && rm !== 'cinematic' && rm !== 'showcase') {
      const m = this.cam.cycle();
      ctx.events.emit('toast', { text: `🎥 ${SHIP_CAM_NAMES[m]}`, ms: 900 });
      // keep the rig parked in chase (its orbit view would auto-return and look like another press)
      if (rm !== 'chase') {
        ctx.cameraRig.setMode('chase');
        rm = 'chase';
      }
    }
    this.rigMode = rm;
    if (!dyn || !wheel || !f) return;
    // ── chain parted ──
    if (dyn.chainParted) {
      dyn.chainParted = false;
      rail.toWorld(_v.copy(dyn.hawse), _w);
      try {
        ctx.fx.sparks(_w, _v.set(0, 1, 0), 2);
      } catch {
        /* fx gone */
      }
      ctx.events.emit('toast', { text: '⛓️ Chain parted!', ms: 1800 });
      this.cam.shake(0.5);
    }
    // ── OVERDRIVE: black funnel smoke, the deck trembles ──
    this.smokeT -= dt;
    if ((dyn.overdrive || this.shudderT > 0) && this.smokeT <= 0) {
      this.smokeT = dyn.overdrive ? 0.12 : 0.25;
      this.smokeBurst(dyn.overdrive ? 1.4 : 0.8);
    }
    if (this.shudderT > 0) this.shudderT -= dt;
    if (dyn.overdrive && SHIP_SPECS[r.type].L > 25) this.cam.shake(Math.min(0.08, dt * 2));
    // ── spray: rooster tail for planing boats; bow spray for ships pitching into the swell at speed ──
    this.sprayT -= dt;
    if (this.sprayT <= 0) {
      this.sprayT = ctx.quality.level === 'low' ? 1 / 15 : 1 / 30;
      this.spray(r);
    }
    // ── safe pose every few seconds ──
    this.safeT -= dt;
    if (this.safeT <= 0) {
      this.safeT = SHIPS_CFG.safeEvery;
      this.recordSafe(false);
    }
    // ── crash-stop measurement ──
    const sr = this.stopRun;
    if (sr) {
      sr.t += dt;
      if (dyn.vl < 0.3 || sr.t > 900) {
        const off = ctx.origin.offset;
        const p = rail.visual.root.position;
        const d = Math.sqrt((p.x + off.x - sr.ax) ** 2 + (p.z + off.z - sr.az) ** 2);
        this.lastStop = { type: sr.type, dist: d, v: sr.v, secs: sr.t };
        this.stopRun = null;
        ctx.events.emit('toast', { text: `🛑 Stopped in ${Math.round(d)} m (${Math.round(sr.t)} s) from ${Math.round(sr.v / KN)} kn`, ms: 2600 });
      }
    }
    // ── funnel smoke follows the engine load (black and thick in OVERDRIVE / after a telegraph ring) ──
    if (this.funnels.length) {
      const load = Math.abs(dyn.n) * (dyn.overdrive ? 1.6 : 1);
      const sm = Math.min(1.6, 0.12 + 0.5 * load + (this.shudderT > 0 ? 0.6 : 0) + (dyn.overdrive ? 0.5 : 0));
      const sz = this.funnelSize * (dyn.overdrive ? 1.5 : 1);
      for (const h of this.funnels) h.setIntensity(0, sm, sz);
    }
    // ── the anchor chain ──
    this.drawChain(rail, dyn);
    // ── sounds (a boat in the air revs free) ──
    this.sound.engine(true, !!wheel.small, dyn.n * (dyn.overdrive ? 1.2 : 1) * (dyn.propWet < 0.3 && Math.abs(dyn.n) > 0.2 ? 1.35 : 1), 1);
    // ── HUD ──
    const H = this.hudState;
    const spec = SHIP_SPECS[r.type];
    H.name = LABEL[r.type];
    H.small = wheel.small;
    H.tel = wheel.tel;
    H.n = dyn.n;
    H.throttle = wheel.small ? dyn.nCmd : 0;
    const v = Math.max(0, dyn.vl);
    H.kn = Math.abs(dyn.vl) / KN;
    H.kmh = Math.abs(dyn.vl) * 3.6;
    H.heading = yawToHeading(r.yaw);
    H.rudder = (dyn.delta / DMAX) * 35;
    H.overdrive = dyn.overdrive;
    H.anchor = dyn.anchor;
    H.beached = f.grounded > 0.1;
    H.airborne = f.submerged < 0.05 && v > 2;
    H.sinking = f.floodFrac > 0.12 || f.under > -0.5;
    this.floodT -= dt;
    if (this.floodT <= 0) {
      // SH03: flooding readout (4 Hz)
      this.floodT = 0.25;
      const rd = (f.roll * 180) / Math.PI;
      const tr = (-f.pitch * 180) / Math.PI;
      H.flood = f.floodFrac > 0.004 || f.holes > 0 ? `${Math.round(f.floodFrac * 100)} % flooded · list ${Math.abs(rd).toFixed(0)}° ${rd < -0.5 ? 'P' : rd > 0.5 ? 'S' : ''} · trim ${tr.toFixed(0)}°` : '';
    }
    H.crash = wheel.crashing;
    H.hint = wheel.small
      ? 'W gas · S brake / reverse · A/D steer · Shift turbo · Space stop · H horn · 1 anchor · C camera · F exit'
      : 'W/S telegraph (hold = repeat) · A/D rudder · Space crash stop · Shift OVERDRIVE · H horn · 1 anchor · 2 scuttle · 3 split · 4 abandon · X engine room · C camera · F exit';
    this.hud.update(dt, H);
  }

  /** the camera's reused target */
  private readonly camT: ShipCamTarget = { root: new THREE.Object3D(), spec: SHIP_SPECS.speedboat, tpl: null as unknown as ShipCamTarget['tpl'], vel: new THREE.Vector3(), level: 0, speedN: 0, overdrive: false };

  /** postCamera: the ship camera (after the rig wrote the parked car's view). */
  camera(realDt: number): void {
    const r = this.rec;
    const rail = r?.rail;
    if (!r || !rail || this.ctx.game.mode !== 'ship') return;
    const spec = SHIP_SPECS[r.type];
    const dyn = r.dyn;
    const T = this.camT;
    T.root = rail.visual.root;
    T.spec = spec;
    T.tpl = rail.tpl;
    T.vel = rail.vel;
    T.level = r.level;
    T.speedN = dyn ? Math.abs(dyn.vl) / dyn.vTop : r.v / (spec.topSpeed / 3.6);
    T.overdrive = !!dyn?.overdrive;
    this.cam.update(realDt, T);
  }

  private spray(r: ShipRec): void {
    const rail = r.rail;
    const f = rail?.float;
    const dyn = r.dyn;
    if (!rail || !f || !dyn) return;
    const fx = this.ctx.fx;
    const tpl = rail.tpl;
    const spec = tpl.spec;
    const v = dyn.vl;
    if (!fx.spraySheet) return;
    if (dyn.planing && spec.L < 20 && v > 6 && dyn.propWet > 0.2) {
      rail.toWorld(_v.set(0, tpl.waterlineY + 0.15, tpl.sternZ), _w);
      fx.spraySheet(_w, rail.vel, Math.min(1.2, (v - 5) / 18) * (dyn.overdrive ? 1.4 : 1));
    }
    // the bow cuts the swell: spray at the stem when the bow digs in at speed
    if (v > 3 && f.imm[f.n - 1] > 0.55 && f.submerged > 0.3) {
      const k = Math.min(1, (v - 3) / (dyn.vTop * 0.6)) * Math.min(1, (f.imm[f.n - 1] - 0.5) * 3);
      if (k > 0.15) {
        rail.toWorld(_v.set(0, tpl.waterlineY + 0.3, tpl.bowZ - spec.L * 0.04), _w);
        fx.spraySheet(_w, rail.vel, k * Math.min(1.5, 0.4 + spec.B / 30));
      }
    }
  }

  private recordSafe(force: boolean): void {
    const r = this.rec;
    const f = r?.rail?.float;
    if (!r || !f || !r.rail) return;
    const upright = Math.abs(f.roll) < 0.15 && Math.abs(f.pitch) < 0.1;
    const afloat = f.submerged > 0.4 && f.submerged < 1.6 && f.grounded === 0 && f.floodFrac < 0.02;
    if (!force && !(upright && afloat)) return;
    const p = r.rail.visual.root.position;
    const lvl = this.sys.waterOk(r.type, p.x, p.z, r.yaw);
    if (lvl !== lvl) return;
    const off = this.ctx.origin.offset;
    this.safe.ok = true;
    this.safe.ax = p.x + off.x;
    this.safe.az = p.z + off.z;
    this.safe.yaw = r.yaw;
    this.safe.level = lvl;
    this.safe.type = r.type;
  }

  /** Your hull hit something hard (Ships.impacts): shake, steel groan, a slow-mo beat on the big ones. */
  impact(E: number): void {
    this.cam.shake(Math.min(1, 0.15 + E / 4e7));
    this.sound.groan(Math.min(1, 0.25 + E / 3e8));
    if (E / 1e6 > SHIPS_CFG.ramSlowMJ && this.slowCd <= 0) {
      this.slowCd = 6;
      this.ctx.game.slowMo(0.3, 1.6);
      this.ctx.events.emit('toast', { text: `💥 RAM · ${Math.round(E / 1e6).toLocaleString('en-US')} MJ`, ms: 1500 });
    }
  }
  private slowCd = 0;
  /** traffic ships answering your horn: who and when (game s) */
  private answers: { rec: ShipRec; t: number }[] = [];
  private answerCd = 0;

  horn(long: boolean, count = 1): void {
    const r = this.rec;
    if (!r) return;
    this.sys.blow(r, long, count);
    // the ships around answer (the surprise): the two nearest within 3 km, a beat later (sound delayed by distance)
    if (this.answerCd <= 0) {
      this.answerCd = 8;
      let a: ShipRec | null = null;
      let b: ShipRec | null = null;
      let da = 9e6;
      let db = 9e6;
      for (const x of this.sys.recs) {
        if (x === r || x.dead || x.kind === 'wreck') continue;
        const d = (x.ax - r.ax) ** 2 + (x.az - r.az) ** 2;
        if (d < da) {
          b = a;
          db = da;
          a = x;
          da = d;
        } else if (d < db) {
          b = x;
          db = d;
        }
      }
      if (a) this.answers.push({ rec: a, t: 1.3 + Math.random() * 0.8 });
      if (b) this.answers.push({ rec: b, t: 2.6 + Math.random() * 1.2 });
    }
    const p = r.rail?.visual.root.position;
    if (p) this.ctx.events.emit('shipHorn', { position: p, size: SHIP_SPECS[r.type].L, on: true });
  }

  toggleAnchor(): string {
    const r = this.rec;
    const dyn = r?.dyn;
    const rail = r?.rail;
    if (!r || !dyn || !rail) return 'error: not at a helm';
    if (dyn.anchor !== 'up') {
      dyn.raiseAnchor();
      this.ctx.events.emit('toast', { text: '⚓ Anchor aweigh', ms: 1200 });
      return 'anchor up';
    }
    rail.toWorld(_v.copy(dyn.hawse), _w);
    dyn.dropAnchor(_w, r.level);
    try {
      this.ctx.fx.splash?.({ position: _w.setY(r.level), velocity: rail.vel, size: Math.max(1.5, SHIP_SPECS[r.type].B * 0.1) });
    } catch {
      /* fx gone */
    }
    // dropAnchor() changed it (TS narrowed it to 'up' above)
    const run = (dyn.anchor as string) === 'running';
    this.ctx.events.emit('toast', { text: run ? '⚓ Let go the anchor! The chain is running…' : '⚓ Anchor down', ms: 1600 });
    if (run) this.cam.shake(0.3);
    return run ? 'anchor dropped at speed: chain running' : 'anchor dropped';
  }

  dispose(): void {
    this.release();
    this.hud.dispose();
    if (this.chain) {
      this.chain.removeFromParent();
      this.chain.geometry.dispose();
      (this.chain.material as THREE.Material).dispose();
      this.chain = null;
    }
  }
}

function blank(): Handoff {
  return { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
}
