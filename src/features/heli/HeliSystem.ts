import * as THREE from 'three';
import { G } from '../../core/Physics';
import { len2 } from '../../core/math';
import { warmMaterials } from '../../core/warm';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff, Playable } from '../../game/registry';
import { blankHandoff } from '../../game/control/carPlayable';
import type { WeaponHost, WeaponMount, WeaponTarget } from '../weapons/types';
import '../weapons/types';
import { Blades } from './Blades';
import { HELI_CFG, HELI_SPECS } from './config';
import { Heli, type HeliHost } from './Heli';
import { HeliCam, type HeliCamMode } from './HeliCam';
import { HeliHud, type HeliHudState } from './hud';
import { HeliSound } from './sound';
import { heliModel } from './models';
import { discMaterial, newsDecal } from './visual';
import { NewsCam } from './NewsCam';
import { Searchlight } from './Searchlight';
import { registry } from '../../game/registry';
import { ATGM_DEF } from './defs';
import { HELI_TYPES, PART, type HeliApi, type HeliHook, type HeliInfo, type HeliPart, type HeliTypeId } from './types';

/**
 * P05 · the helicopter feature (mode 'heli'). Owns every heli in the world (yours, parked ones from Spawn / helipads,
 * the ones you left hovering, burning wrecks), the Become playables `heli.<type>`, boarding (F / FLY IT near one),
 * the keys / pad / phone controls, the flying blades pool, downwash (dust or spray ring + a shove on props), the X01
 * host 'heli' (Mantis chin gun follows your aim, rocket pods + ATGMs on the stubs; Atlas door guns; Skyline nose),
 * the HUD, the rotor sound and the camera (HeliCam, driven from the `helicam` postCamera feature).
 */

const DEG = Math.PI / 180;
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _a = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qi = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _c = new THREE.Vector3();
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const yawToHeading = (yaw: number) => (((180 - yaw / DEG) % 360) + 360) % 360;

/** Agent holds (video maker): cyclic / collective / pedals for N game seconds. */
interface AgentHolds {
  cx: number;
  cy: number;
  cycT: number;
  coll: number;
  collT: number;
  yaw: number;
  yawT: number;
}

export class HeliSystem implements FeatureSystem, HeliApi, HeliHost {
  readonly name = 'heli';
  readonly types = HELI_TYPES;
  readonly helis: Heli[] = [];
  /** the heli you fly */
  playerHeli: Heli | null = null;
  /** board this heli on the next enter() */
  pending: Heli | null = null;
  readonly blades: Blades;
  readonly cam: HeliCam;
  readonly sound: HeliSound;
  hud: HeliHud | null = null;
  /** assist setting for your heli */
  assist = true;
  readonly agent: AgentHolds = { cx: 0, cy: 0, cycT: 0, coll: 0, collT: 0, yaw: 0, yawT: 0 };
  /** acceptance log: altitude samples while hovering, top speed of the last run, spin-out yaw rate, blades */
  readonly log = { altMin: Infinity, altMax: -Infinity, altT: 0, maxKmh: 0, maxYawRate: 0, spinStart: -1, spinFastAt: -1, crashes: 0, strikes: 0 };
  private playables = new Map<HeliTypeId, Playable>();
  private host: WeaponHost | null = null;
  private mounts = new Map<HeliTypeId, WeaponMount[]>();
  private prevBoost = false;
  private exitDoor = false;
  private rigMode = '';
  private slowT = 0;
  private specialBtn: HudButtonHandle | null = null;
  private warmed = false;
  private clock = 0;
  private lastReleased: Heli | null = null;
  private releasedAt = -9;
  private readonly hudState: HeliHudState = { name: '', kmh: 0, agl: 0, vs: 0, rpm: 0, collective: 0, heading: 0, warn: '', red: false, hint: '' };
  private readonly focusV = new THREE.Vector3();
  private readonly dustT = new Map<number, number>();
  /** Skyline NEWS CAM */
  readonly newsCam: NewsCam;
  readonly light: Searchlight;
  /** Atlas cargo drops */
  private dropT = 0;
  private dropN = 0;
  /** agent: drops queued */
  dropsQueued = 0;
  /** helipad helis: key → heli */
  private pads = new Map<string, Heli>();
  private padT = 1;
  private padGone = new Map<string, number>();
  private freezeT = 0;
  /** X01 targets (one per heli, reused) */
  private targets = new Map<number, WeaponTarget>();
  private remotePads = new Map<string, { ax: number; ay: number; az: number; yaw: number; kind: string }[]>();

  constructor(readonly ctx: GameContext) {
    this.blades = new Blades(ctx);
    this.cam = new HeliCam(ctx);
    this.sound = new HeliSound(ctx);
    this.newsCam = new NewsCam(ctx, () => this.playerHeli, this.cam);
    this.light = new Searchlight(ctx);
    this.register();
  }

  // ─────────────────────────────── setup ───────────────────────────────

  private register(): void {
    const { ctx } = this;
    const inp = ctx.input;
    const M = ['heli'] as const;
    inp.registerAction('heli.yawLeft', { label: 'Yaw left (pedal)', keys: ['KeyQ'], touch: 'r3', modes: M, kind: 'hold' });
    inp.registerAction('heli.yawRight', { label: 'Yaw right (pedal)', keys: ['KeyE'], touch: 'r4', modes: M, kind: 'hold' });
    inp.registerAction('heli.special', { label: 'Atlas: ramp · Skyline: NEWS CAM · Mantis: gunner view', keys: ['KeyG'], pad: ['SPECIAL1'], touch: 'r6', modes: M });
    const ui = ctx.ui;
    ui.addButton({ id: 'heli.up', slot: 'r1', label: 'UP', icon: '▲', modes: M, touchOnly: true, onHold: (on) => (ctx.input.touch.up = on ? 1 : 0) });
    ui.addButton({ id: 'heli.down', slot: 'r2', label: 'DOWN', icon: '▼', modes: M, touchOnly: true, onHold: (on) => (ctx.input.touch.down = on ? 1 : 0) });
    ui.addButton({ id: 'heli.yawLeft', slot: 'r3', label: 'YAW', icon: '⟲', modes: M, action: 'heli.yawLeft', touchOnly: true });
    ui.addButton({ id: 'heli.yawRight', slot: 'r4', label: 'YAW', icon: '⟳', modes: M, action: 'heli.yawRight', touchOnly: true });
    ui.addButton({
      id: 'heli.dash', slot: 'r5', label: 'DASH', icon: '💨', modes: M, touchOnly: true,
      onPress: () => this.dash(),
      progress: () => {
        const h = this.playerHeli;
        return h && h.dashCool > 0 ? 1 - h.dashCool / (HELI_CFG.dashS + HELI_CFG.dashCooldownS) : -1;
      },
    });
    this.specialBtn = ui.addButton({
      id: 'heli.special', slot: 'r6', label: 'GUNNER', icon: '🎯', modes: M, action: 'heli.special', touchOnly: true,
      visible: () => !!this.playerHeli && !this.playerHeli.crashed,
      active: () => this.specialActive(),
    });
    ui.addButton({
      id: 'heli.exit', slot: 'context', label: 'EXIT', icon: '🚪', modes: M, priority: 6, touchOnly: true,
      visible: () => this.landed(),
      onPress: () => void this.exitToFoot(),
    });
    ui.addButton({
      id: 'heli.board', slot: 'context', label: 'FLY IT', icon: '🚁', modes: ['foot'], priority: 7,
      visible: () => !!this.candidate(this.ctx.control.active.focus, HELI_CFG.boardFoot),
      onPress: () => void this.boardFrom('foot'),
    });
  }

  init(): void {
    const { ctx } = this;
    this.blades.init();
    this.light.init();
    this.newsCam.install();
    this.hud = new HeliHud();
    // S02 helipads of remote airports (data ABSOLUTE)
    ctx.events.on('airports.loaded', (e) => {
      const pads = e.data.helipads;
      if (!pads?.length) return;
      this.remotePads.set(e.id, pads.map((p) => ({ ax: p.p.x, ay: p.p.y, az: p.p.z, yaw: p.yaw, kind: String(e.kind ?? '') })));
    });
    ctx.events.on('airports.unloaded', (e) => {
      this.remotePads.delete(e.id);
      for (const [k, h] of this.pads) {
        if (!k.startsWith(`${e.id}:`)) continue;
        this.pads.delete(k);
        if (h.pilot === 'none' && h !== this.playerHeli && !h.crashed) this.remove(h);
      }
    });
    // weapons: the 'heli' host + the Mantis ATGM
    const w = ctx.weapons;
    if (w) {
      try {
        w.registerWeapon(ATGM_DEF);
      } catch {
        /* already there */
      }
      (w as unknown as { prefer?: (k: string, id: string) => void }).prefer?.('heli', 'heliGun');
      const host: WeaponHost = {
        id: 'player.heli', kind: 'heli', team: 'player', object: new THREE.Object3D(), aim: 'camera', mounts: [],
        velocity: (out) => out.copy(this.playerHeli?.vel ?? _v.set(0, 0, 0)),
        excludeBody: null,
      };
      this.host = host;
      // pilotless / parked helis are lockable 'heli' targets (rockets, ATGMs, heat-seekers, SHOOT DOWN cones)
      w.registerTargetSource({
        id: 'helis',
        collect: (center, radius, out) => {
          const r2 = radius * radius;
          for (const h of this.helis) {
            if (h === this.playerHeli || h.disposed || h.crashed) continue;
            if (h.pos.distanceToSquared(center) > r2) continue;
            out.push(this.targetOf(h));
          }
        },
      });
      w.registerHostProvider('heli', () => {
        const h = this.playerHeli;
        if (!h || h.crashed || ctx.game.mode !== 'heli') return null;
        host.object = h.visual.root;
        host.mounts = this.mountsOf(h.type);
        host.excludeBody = h.body;
        return host;
      });
    }
    // car → heli boarding through PlaneSystem's BOARD prompt (T7 hook in src/plane/PlaneSystem.ts)
    const ps = ctx.planes as unknown as { heliBoard?: { near(car: THREE.Vector3): string | null; board(): boolean } | null };
    if (ps) {
      ps.heliBoard = {
        near: (car) => {
          const c = this.candidate(car, HELI_CFG.boardCar);
          return c ? `${HELI_SPECS[c.type].icon} ${HELI_SPECS[c.type].name}` : null;
        },
        board: () => this.boardFrom('car'),
      };
    }
    ctx.events.on('carReset', () => this.blades.clear());
  }

  /**
   * Build the three airframes behind the loading bar and warm the rotor-disc program. The airframe itself draws with
   * the planes' program (same defines: vertex colours + atlas map) and the planes' glow program: both already warm.
   */
  warmup(): void {
    if (this.warmed) return;
    this.warmed = true;
    try {
      for (const t of HELI_TYPES) heliModel(t);
      warmMaterials(this.ctx, [{ material: discMaterial() }, { material: newsDecal().mat, geometry: newsDecal().geo }]);
    } catch {
      /* best effort */
    }
  }

  private mountsOf(type: HeliTypeId): WeaponMount[] {
    let m = this.mounts.get(type);
    if (!m) {
      m = heliModel(type).mounts.map((d) => ({ name: d.name, local: d.local.clone(), dir: d.dir.clone(), store: d.store }));
      this.mounts.set(type, m);
    }
    return m;
  }

  private guns = new Map<HeliTypeId, WeaponMount | null>();
  private gunOf(type: HeliTypeId): WeaponMount | null {
    let g = this.guns.get(type);
    if (g === undefined) {
      g = null;
      for (const m of this.mountsOf(type)) if (m.name === 'gun') g = m;
      this.guns.set(type, g);
    }
    return g;
  }

  // ─────────────────────────────── HeliHost ───────────────────────────────

  onShed(h: Heli, at: THREE.Vector3 | null): void {
    const ctx = this.ctx;
    const cfg = HELI_CFG;
    const M = h.model;
    _q.copy(h.quat);
    for (const rot of M.rotors) {
      _c.copy(rot.hub).applyQuaternion(_q).add(h.pos);
      _a.copy(rot.axis).applyQuaternion(_q);
      const tip = Math.PI * 2 * h.spec.rotorHz * Math.max(0.5, h.rpm) * rot.r;
      for (let k = 0; k < rot.blades; k++) {
        const ang = h.mainAngle * rot.dir + rot.phase + (k / rot.blades) * Math.PI * 2;
        _v.set(Math.sin(ang), 0, Math.cos(ang)).applyQuaternion(_q);
        // tangential direction of travel (CCW seen from above for dir +1)
        _w.crossVectors(_a, _v).multiplyScalar(rot.dir);
        const sp = cfg.bladeLaunch * tip * (0.75 + Math.random() * 0.4);
        const vel = new THREE.Vector3().copy(h.vel).addScaledVector(_w, sp).addScaledVector(_a, 2 + Math.random() * 4);
        this.blades.spawn(_c, _v, rot.r * 0.92, rot.chord, vel, _a, cfg.bladeSpin * rot.dir);
      }
    }
    this.log.strikes++;
    const near = h === this.playerHeli || this.nearCam(h.pos, 400);
    if (near) {
      this.sound.crunch(h === this.playerHeli ? 1 : 0.6);
      if (at) ctx.fx.debrisBurst?.({ position: at, velocity: h.vel, count: 14, size: 0.35, kind: 'metal' });
    }
    if (h === this.playerHeli) {
      this.cam.shake(0.8);
      this.slowMo(0.35, 1.4);
      ctx.events.emit('vibrate', { pattern: [60, 40, 120] });
      ctx.events.emit('toast', { text: '🌀 BLADE STRIKE · the rotor shears off!', ms: 2200 });
    }
  }

  onCrash(h: Heli): void {
    const ctx = this.ctx;
    this.log.crashes++;
    if (h === this.playerHeli) {
      this.cam.shake(1);
      this.slowMo(0.4, 1.1);
      ctx.events.emit('vibrate', { pattern: [120, 60, 200] });
      ctx.events.emit('toast', { text: '💥 Crashed · X: fly again · R: back to the car', ms: 3200 });
    }
  }

  onPartLost(h: Heli, part: HeliPart): void {
    if (h !== this.playerHeli) return;
    const T: Partial<Record<HeliPart, string>> = {
      tailRotor: '⚠️ TAIL ROTOR GONE · spin-out!', tailBoom: '⚠️ TAIL BOOM SHOT OFF · spin-out!', engine: '⚠️ ENGINE OUT · autorotate (hold DOWN, flare near the ground)',
      stubL: '⚠️ left stub wing gone', stubR: '⚠️ right stub wing gone',
    };
    const t = T[part];
    if (t) this.ctx.events.emit('toast', { text: t, ms: 2400 });
    this.cam.shake(0.5);
  }

  /** Slow-mo for a big moment (real seconds). */
  private slowMo(scale: number, secs: number): void {
    this.ctx.game.holdTimeScale('heli.moment', scale);
    this.slowT = secs;
  }

  // ─────────────────────────────── playables ───────────────────────────────

  playable(type: HeliTypeId): Playable {
    let p = this.playables.get(type);
    if (p) return p;
    const self = this;
    p = {
      id: `heli.${type}`,
      mode: 'heli',
      enter: (h) => self.enter(type, h),
      exit: () => self.exit(),
      place: (h) => self.place(h),
      handoff: (out) => self.handoff(out),
      get focus() {
        const h = self.playerHeli;
        return h ? self.focusV.copy(h.visual.root.position) : null;
      },
      explode: () => self.explodeOrAgain(),
      interact: () => self.interact(),
      get crashed() {
        return !!self.playerHeli?.crashed;
      },
    };
    this.playables.set(type, p);
    return p;
  }

  private enter(type: HeliTypeId, h: Handoff): void {
    // heli → heli (Become another type): the one you just left goes (a swap, like the planes' switchType)
    const prev = this.lastReleased;
    this.lastReleased = null;
    if (prev && !prev.disposed && !prev.crashed && prev !== this.pending && this.clock - this.releasedAt < 0.5) this.remove(prev);
    let heli = this.pending && !this.pending.disposed && !this.pending.crashed && this.pending.type === type ? this.pending : null;
    this.pending = null;
    if (heli) {
      heli.setPilot('player');
      heli.pad = false;
    } else {
      const M = heliModel(type);
      _v.copy(h.position);
      const hs = len2(h.velocity.x, h.velocity.z);
      const yaw = hs > 2 ? Math.atan2(h.velocity.x, h.velocity.z) : h.yaw;
      const grounded = h.grounded || h.agl < 1.5;
      if (grounded) {
        const gy = this.groundAt(_v.x, _v.y + 3, _v.z);
        _v.y = gy - M.bottomY + 0.05;
        _w.set(0, 0, 0);
      } else _w.copy(h.velocity);
      heli = new Heli(this, type, _v, yaw, _w, { pilot: 'player', airborne: !grounded });
      this.helis.push(heli);
    }
    heli.assist = this.assist;
    heli.lights = true;
    this.playerHeli = heli;
    this.exitDoor = false;
    this.prevBoost = true; // a held Shift from the car doesn't dash at once
    this.clearAgent();
    if (this.cam.mode === 'gunner' && type !== 'mantis') this.cam.set('chase');
    this.cam.snap();
    this.rigMode = this.ctx.cameraRig.mode;
    this.hud?.show(true);
    this.specialBtn?.setLabel(type === 'atlas' ? 'RAMP' : type === 'skyline' ? 'NEWS' : 'GUNNER');
    this.specialBtn?.setIcon(type === 'atlas' ? '🛬' : type === 'skyline' ? '📺' : '🎯');
    this.log.altMin = Infinity;
    this.log.altMax = -Infinity;
    this.log.altT = 0;
    this.capOthers();
    const S = HELI_SPECS[type];
    this.ctx.events.emit('toast', { text: `${S.icon} ${S.name} · ${S.kind}: W/S/A/D cyclic · Space/Ctrl up/down · Q/E yaw · Shift dash`, ms: 3200 });
  }

  private exit(): Handoff {
    const out = this.handoff(blankHandoff());
    this.release();
    return out;
  }

  /** Control went elsewhere: parked (landed), hovering pilotless (in the air), or the burning wreck. */
  private release(): void {
    const h = this.playerHeli;
    this.playerHeli = null;
    this.exitDoor = false;
    this.lastReleased = h;
    this.releasedAt = this.clock;
    this.newsCam.stop();
    if (h && !h.disposed) {
      const I = h.input;
      I.cyclicX = I.cyclicY = I.up = I.down = I.yaw = 0;
      I.collective = -1;
      I.dash = false;
      if (!h.crashed) h.setPilot(h.grounded ? 'none' : 'hover');
    }
    this.hud?.show(false);
    this.sound.rotor(0, 0, 0, false, 0);
    const t = this.ctx.input.touch;
    t.up = t.down = 0;
    if (this.slowT > 0) {
      this.slowT = 0;
      this.ctx.game.holdTimeScale('heli.moment', null);
    }
    this.capOthers();
  }

  private place(h: Handoff): void {
    const heli = this.playerHeli;
    if (!heli) return;
    _v.copy(h.position);
    if (h.grounded || h.agl < 1.5) _v.y = this.groundAt(_v.x, _v.y + 3, _v.z) - heli.model.bottomY + 0.05;
    heli.place(_v, h.yaw, h.velocity);
    this.cam.snap();
  }

  handoff(out: Handoff): Handoff {
    const h = this.playerHeli;
    if (!h) {
      out.position.copy(this.ctx.engine.camera.position);
      out.velocity.set(0, 0, 0);
      out.yaw = out.pitch = out.agl = 0;
      out.grounded = true;
      return out;
    }
    const root = h.visual.root;
    if (this.exitDoor || h.crashed) {
      // on the ground beside the door (F exit), or beside the wreck
      _v.copy(h.model.door).multiplyScalar(h.crashed ? 2.5 : 1);
      _v.x += Math.sign(_v.x || 1) * (h.crashed ? 4 : 1.2);
      out.position.copy(_v.applyQuaternion(root.quaternion).add(root.position));
      out.position.y = this.groundAt(out.position.x, out.position.y + 4, out.position.z) + 0.05;
      out.velocity.set(0, 0, 0);
      out.yaw = h.heading;
      out.pitch = 0;
      out.agl = 0;
      out.grounded = true;
      return out;
    }
    out.position.copy(root.position);
    out.velocity.copy(h.vel);
    out.yaw = h.heading;
    out.pitch = 0;
    out.agl = Math.max(0, h.agl);
    out.grounded = h.grounded;
    if (!h.grounded && h.agl > 6) {
      // whatever comes next starts just under the skids (not inside the airframe, clear of the rotor)
      const drop = -h.model.bottomY + 2.5;
      out.position.y -= drop;
      out.agl = Math.max(0, out.agl - drop);
    }
    return out;
  }

  private explodeOrAgain(): void {
    const h = this.playerHeli;
    if (!h) return;
    if (!h.crashed) {
      h.explode();
      return;
    }
    // X on the wreck: a fresh one of the same type, 60 m above it
    const type = h.type;
    _v.copy(h.pos);
    _v.y = Math.max(_v.y, h.surfaceY) + 60;
    const yaw = h.heading;
    h.setPilot('none');
    this.playerHeli = null;
    const fresh = new Heli(this, type, _v, yaw, _w.set(0, 0, 0), { pilot: 'player', airborne: true });
    fresh.assist = this.assist;
    this.helis.push(fresh);
    this.playerHeli = fresh;
    this.cam.snap();
    this.ctx.events.emit('toast', { text: `${HELI_SPECS[type].icon} again!`, ms: 1200 });
    this.capOthers();
  }

  private interact(): boolean {
    const h = this.playerHeli;
    if (!h) return false;
    if (this.landed()) {
      void this.exitToFoot();
      return true;
    }
    this.ctx.events.emit('toast', { text: '🚁 Land first: F gets out once you are on the ground', ms: 1600 });
    return true;
  }

  landed(): boolean {
    const h = this.playerHeli;
    return !!h && !h.crashed && h.grounded && h.speed < 2;
  }

  exitToFoot(): Promise<string> {
    this.exitDoor = true;
    return this.ctx.control.become('foot');
  }

  private dash(): void {
    const h = this.playerHeli;
    if (!h || h.crashed) return;
    if (h.dashCool > 0) return;
    h.input.dash = true;
    this.cam.shake(0.25);
  }

  private specialActive(): boolean {
    const h = this.playerHeli;
    if (!h) return false;
    if (h.type === 'atlas') return h.rampTarget > 0.5;
    if (h.type === 'skyline') return this.newsCam.on;
    return this.cam.mode === 'gunner';
  }

  private special(): void {
    const h = this.playerHeli;
    if (!h || h.crashed) return;
    if (h.type === 'atlas') {
      h.rampTarget = h.rampTarget > 0.5 ? 0 : 1;
      this.ctx.events.emit('toast', { text: h.rampTarget ? '🛬 Ramp down · ALT drops cargo out the back' : '🛬 Ramp up', ms: 1400 });
    } else if (h.type === 'skyline') {
      this.newsCam.toggle();
    } else {
      this.cam.set(this.cam.mode === 'gunner' ? 'chase' : 'gunner');
      this.ctx.events.emit('toast', { text: this.cam.mode === 'gunner' ? '🎯 Gunner view: the chin gun follows the mouse' : '🎥 Chase', ms: 1200 });
    }
  }

  // ─────────────────────────────── boarding ───────────────────────────────

  /** The nearest heli you can take within `reach` of `pos` (LOCAL). */
  candidate(pos: THREE.Vector3 | null, reach: number): Heli | null {
    if (!pos) return null;
    let best: Heli | null = null;
    let bd = reach;
    for (const h of this.helis) {
      if (h === this.playerHeli || h.crashed || h.disposed || h.lostBlades) continue;
      if (h.agl > 6) continue;
      const root = h.visual.root;
      _v.copy(h.model.door).applyQuaternion(root.quaternion).add(root.position);
      const d = len2(_v.x - pos.x, _v.z - pos.z);
      if (d < bd && Math.abs(_v.y - pos.y) < 8) {
        bd = d;
        best = h;
      }
    }
    return best;
  }

  boardFrom(from: 'foot' | 'car'): boolean {
    const ctx = this.ctx;
    const pos = from === 'car' ? ctx.vehicle.state.position : ctx.control.active.focus;
    const h = this.candidate(pos ?? null, from === 'car' ? HELI_CFG.boardCar : HELI_CFG.boardFoot);
    if (!h) return false;
    this.pending = h;
    void ctx.control.become(`heli.${h.type}`, { agl: Math.max(0, h.agl) });
    return true;
  }

  // ─────────────────────────────── spawn / others ───────────────────────────────

  /** A heli in the world without you: parked on the ground (`air` false) or hovering pilotless. LOCAL. */
  spawnOther(type: HeliTypeId, pos: THREE.Vector3, yaw: number, air: boolean, vel?: THREE.Vector3, pad = false): Heli {
    const M = heliModel(type);
    _v.copy(pos);
    if (!air) _v.y = this.groundAt(pos.x, pos.y + 3, pos.z) - M.bottomY + 0.05;
    const h = new Heli(this, type, _v, yaw, vel ?? _w.set(0, 0, 0), { pilot: air ? 'hover' : 'none', airborne: air });
    h.pad = pad;
    this.helis.push(h);
    this.capOthers(h);
    return h;
  }

  /** Keep ≤ maxOthers non-player helis (oldest first; burning wrecks go first). */
  private capOthers(keep?: Heli): void {
    const max = Math.max(1, Math.round(HELI_CFG.maxOthers));
    let n = 0;
    for (const h of this.helis) if (h !== this.playerHeli && !h.disposed && !(h.pad && h.pilot === 'none')) n++;
    while (n > max) {
      let pick: Heli | null = null;
      for (const h of this.helis) {
        if (h === this.playerHeli || h === keep || h === this.pending || h.disposed || (h.pad && h.pilot === 'none')) continue;
        if (!pick || (h.crashed && !pick.crashed) || (h.crashed === pick.crashed && h.id < pick.id)) pick = h;
      }
      if (!pick) break;
      this.remove(pick);
      n--;
    }
  }

  private targetOf(h: Heli): WeaponTarget {
    let t = this.targets.get(h.id);
    if (!t) {
      const tt: WeaponTarget = {
        key: `heli:${h.id}`, kind: 'heli', label: h.spec.name, pos: new THREE.Vector3(), vel: new THREE.Vector3(),
        radius: h.spec.rotorD * 0.45, heat: 0.7, stealth: 0,
        alive: () => !h.disposed && !h.crashed,
        refresh: () => {
          tt.pos.copy(h.pos);
          tt.vel.copy(h.vel);
        },
      };
      t = tt;
      this.targets.set(h.id, t);
    }
    t.pos.copy(h.pos);
    t.vel.copy(h.vel);
    return t;
  }

  remove(h: Heli): void {
    if (h === this.playerHeli) return;
    this.targets.delete(h.id);
    const i = this.helis.indexOf(h);
    if (i >= 0) this.helis.splice(i, 1);
    this.dustT.delete(h.id);
    if (this.pending === h) this.pending = null;
    h.dispose();
  }

  clearOthers(): number {
    let n = 0;
    for (const h of [...this.helis]) {
      if (h === this.playerHeli) continue;
      this.remove(h);
      n++;
    }
    return n;
  }

  // ─────────────────────────────── loop ───────────────────────────────

  fixedUpdate(dt: number): void {
    for (let i = 0; i < this.helis.length; i++) this.helis[i].fixed(dt);
    this.blades.fixed(dt);
  }

  postStep(): void {
    for (let i = 0; i < this.helis.length; i++) this.helis[i].post();
    this.blades.post();
  }

  update(dt: number, alpha: number): void {
    const ctx = this.ctx;
    this.clock += dt;
    const realDt = ctx.engine.realDt;
    // big-moment slow-mo (real time)
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('heli.moment', null);
    }
    const ph = this.playerHeli;
    if (ph && ctx.game.mode === 'heli') this.playerInput(ph, dt);
    if (ph) this.aimTurret(ph, dt);
    // per heli: pose → visual, wrecks, downwash
    for (let i = this.helis.length - 1; i >= 0; i--) {
      const h = this.helis[i];
      h.frame(dt, alpha);
      if (h.crashed) {
        h.wreckT += dt;
        if (h.wreckT > HELI_CFG.wreckBurnS && h.fire) {
          h.fire.stop();
          h.fire = null;
        }
        if (h.wreckT > HELI_CFG.wreckBurnS + 2 && h !== ph) this.remove(h);
        continue;
      }
      this.downwash(h, dt);
    }
    this.blades.frame(alpha);
    this.newsCam.tick(dt);
    this.light.update(dt, this.lightHeli());
    if (ph && ph.type === 'atlas' && !ph.crashed) this.cargo(ph, dt);
    this.padT -= dt;
    if (this.padT <= 0) {
      this.padT = 2;
      this.padCheck();
    }
    this.freezeT -= dt;
    if (this.freezeT <= 0) {
      this.freezeT = 0.5;
      this.freezeCheck();
    }
    // sound: yours, else the nearest turning rotor
    this.soundUpdate(dt);
    // HUD
    if (ph && this.hud) this.hudUpdate(ph, realDt);
  }

  private playerInput(h: Heli, dt: number): void {
    const ctx = this.ctx;
    const inp = ctx.input;
    const s = inp.state;
    const I = h.input;
    const A = this.agent;
    const gunner = this.cam.mode === 'gunner' && h.type === 'mantis';
    I.cyclicX = s.moveX;
    I.cyclicY = s.moveY;
    I.up = s.up;
    I.down = s.down;
    let yaw = (inp.held('heli.yawRight') ? 1 : 0) - (inp.held('heli.yawLeft') ? 1 : 0);
    if (inp.lastDevice === 'gamepad') {
      const pad = (inp as unknown as { pad?: { lookX: number } }).pad;
      const rx = pad?.lookX ?? 0;
      if (Math.abs(rx) > Math.abs(yaw)) yaw = rx;
    }
    I.yaw = yaw;
    I.collective = -1;
    // agent holds win (video maker)
    if (A.cycT > 0) {
      A.cycT -= dt;
      I.cyclicX = A.cx;
      I.cyclicY = A.cy;
    }
    if (A.collT > 0) {
      A.collT -= dt;
      I.collective = A.coll;
    }
    if (A.yawT > 0) {
      A.yawT -= dt;
      I.yaw = A.yaw;
    }
    // dash on the rising edge of boost (Shift / pad BOOST / phone DASH)
    if (s.boost && !this.prevBoost) this.dash();
    this.prevBoost = s.boost;
    if (inp.pressed('heli.special')) this.special();
    // gunner view: the look input steers the turret directly
    if (gunner) {
      const lx = inp.lastDevice === 'gamepad' ? 0 : s.lookX;
      h.aimYaw = clamp(h.aimYaw - lx * 0.003, -110 * DEG, 110 * DEG);
      h.aimPitch = clamp(h.aimPitch - s.lookY * 0.0025, -60 * DEG, 15 * DEG);
    }
    // acceptance log: hover band, top speed, spin rate
    const L = this.log;
    const kmh = len2(h.vel.x, h.vel.z) * 3.6;
    if (kmh > L.maxKmh) L.maxKmh = kmh;
    if (Math.abs(I.cyclicX) < 0.05 && Math.abs(I.cyclicY) < 0.05 && I.up < 0.05 && I.down < 0.05 && I.collective < 0 && h.holdT > 1.5 && !h.crashed) {
      L.altMin = Math.min(L.altMin, h.pos.y);
      L.altMax = Math.max(L.altMax, h.pos.y);
      L.altT += dt;
    }
    if (h.spinT >= 0 && h.body) {
      if (L.spinStart < 0) L.spinStart = this.clock;
      const wy = Math.abs(h.yawRate);
      if (wy > L.maxYawRate) L.maxYawRate = wy;
      if (wy > 3 && L.spinFastAt < 0) L.spinFastAt = this.clock - L.spinStart;
    }
  }

  /** Mantis chin gun / Skyline searchlight + camera ball follow your aim point; the gun mount rides the barrel. */
  private aimTurret(h: Heli, dt: number): void {
    const M = h.model;
    const root = h.visual.root;
    const gunner = this.cam.mode === 'gunner' && h.type === 'mantis';
    if (!gunner) {
      const ap = (this.ctx.weapons as unknown as { aimPoint?: THREE.Vector3 } | undefined)?.aimPoint;
      const cam = this.ctx.engine.camera;
      if (this.newsCam.on) _a.copy(this.newsCam.target);
      else if (ap && ap.lengthSq() > 0) _a.copy(ap);
      else _a.set(0, 0, -400).applyQuaternion(cam.quaternion).add(cam.position);
      const pivot = M.turret?.pivot ?? M.light ?? M.camball ?? M.eye;
      _v.copy(pivot).applyQuaternion(root.quaternion).add(root.position);
      _qi.copy(root.quaternion).invert();
      _w.copy(_a).sub(_v).applyQuaternion(_qi);
      const yawT = clamp(Math.atan2(_w.x, _w.z), -110 * DEG, 110 * DEG);
      const pitchT = clamp(Math.atan2(_w.y, len2(_w.x, _w.z)), -60 * DEG, 15 * DEG);
      const k = Math.min(1, dt * 6);
      h.aimYaw += (yawT - h.aimYaw) * k;
      h.aimPitch += (pitchT - h.aimPitch) * k;
    }
    if (M.turret) {
      h.visual.setTurret(h.aimYaw, h.aimPitch);
      const gun = this.gunOf(h.type);
      if (gun) {
        _q.setFromEuler(_e.set(-h.aimPitch, h.aimYaw, 0, 'YXZ'));
        gun.dir.set(0, 0, 1).applyQuaternion(_q);
        gun.local.set(0, -0.02, M.turret.len).applyQuaternion(_q).add(M.turret.pivot);
      }
    }
    if (M.light) h.visual.setLight(h.aimYaw, Math.min(-0.15, h.aimPitch));
    if (M.camball) h.visual.setCamBall(h.aimYaw, h.aimPitch);
  }

  /** Dust (or spray) ring under a low rotor + a shove on loose props; people stagger right under it. */
  private downwash(h: Heli, dt: number): void {
    const ctx = this.ctx;
    const cfg = HELI_CFG;
    if (h.lostBlades || h.rpm < 0.3) return;
    const D = h.spec.rotorD;
    const reach = D * cfg.downwashDiam;
    if (h.agl > reach || !this.nearCam(h.pos, 900)) return;
    let t = (this.dustT.get(h.id) ?? 0) - dt;
    if (t > 0) {
      this.dustT.set(h.id, t);
      return;
    }
    t = cfg.dustEvery;
    this.dustT.set(h.id, t);
    const k = clamp(1 - Math.max(0, h.agl) / reach, 0, 1) * (0.35 + h.c) * h.rpm;
    if (k < 0.05) return;
    const r = D * 0.5;
    const low = (ctx.quality.current as { particleScale?: number }).particleScale ?? 1;
    const n = Math.max(3, Math.min(12, Math.round(8 * Math.min(1.5, low))));
    const cx = h.pos.x;
    const cz = h.pos.z;
    const gy = h.surfaceY;
    const col = this.dustColor(cx, cz);
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const rr = r * (0.5 + Math.random() * 0.6);
      _v.set(cx + Math.cos(a) * rr, gy + 0.3, cz + Math.sin(a) * rr);
      if (h.onWater) {
        _w.set(Math.cos(a), 0.25, Math.sin(a)).multiplyScalar(5 + 12 * k);
        ctx.fx.spraySheet?.(_v, _w, k * 1.2);
      } else ctx.fx.dust(_v, k * 1.3, col);
    }
    if (!h.onWater) {
      _v.set(cx, gy + 1, cz);
      ctx.physics.applyRadialImpulse(_v, r * 1.2, cfg.downwashShove * k * cfg.dustEvery * 2, G.PROP | G.DEBRIS, 0.12);
      if (h.agl < D * 0.35 && k > 0.45 && Math.random() < dt * 8) {
        ctx.npcs.ragdollHit?.(cx, gy + 0.9, cz, r * 0.6, h.vel.x * 0.3, 2.2, h.vel.z * 0.3);
      }
    }
  }

  private dustColor(x: number, z: number): number {
    let s = '';
    try {
      s = this.ctx.world.surfaceAt(x, z);
    } catch {
      s = '';
    }
    return s === 'sand' ? 0xe8d3a6 : s === 'snow' ? 0xf4f7ff : s === 'grass' || s === 'foliage' ? 0xbab58e : s === 'dirt' || s === 'gravel' ? 0xb7a58a : 0xd2c9bb;
  }

  private soundUpdate(dt: number): void {
    const ph = this.playerHeli;
    let h: Heli | null = ph && !ph.crashed ? ph : null;
    let level = h ? 1 : 0;
    if (!h) {
      const cam = this.ctx.engine.camera.position;
      let bd = 450;
      for (const o of this.helis) {
        if (o.crashed || o.rpm < 0.1) continue;
        const d = o.pos.distanceTo(cam);
        if (d < bd) {
          bd = d;
          h = o;
        }
      }
      level = h ? Math.max(0, 1 - bd / 450) ** 1.5 : 0;
    }
    if (!h) {
      this.sound.rotor(0, 0, 0, false, 0);
      this.sound.warning(false, dt);
      return;
    }
    const rot = h.model.rotors[0];
    this.sound.rotor(h.lostBlades ? 0 : level, h.rpm, h.spec.rotorHz * rot.blades * (h.type === 'atlas' ? 2 : 1), h.type === 'atlas', h.spinT >= 0 ? 1 : 0);
    this.sound.warning(h === ph && (h.spinT >= 0 || !h.engineOn) && !h.crashed, this.ctx.engine.realDt);
  }

  private hudUpdate(h: Heli, realDt: number): void {
    const S = this.hudState;
    S.name = `${h.spec.icon} ${h.spec.name}`;
    S.kmh = len2(h.vel.x, h.vel.z) * 3.6;
    S.agl = h.agl;
    S.vs = h.vel.y;
    S.rpm = h.rpm;
    S.collective = h.c;
    S.heading = yawToHeading(h.heading);
    let warn = '';
    let red = false;
    if (h.crashed) {
      warn = '💥 CRASHED · X fly again · R car';
      red = true;
    } else if (h.lostBlades) {
      warn = 'BLADES LOST';
      red = true;
    } else if (h.spinT >= 0) {
      warn = h.lostBoom ? 'TAIL BOOM LOST · SPIN-OUT' : 'TAIL ROTOR · SPIN-OUT';
      red = true;
    } else if (!h.engineOn) {
      warn = 'ENGINE OUT · AUTOROTATE';
      red = true;
    } else if (h.dashT > 0) warn = 'DASH ▸▸▸';
    else if (h.rampTarget > 0.5) warn = 'RAMP DOWN · ALT drops cargo';
    else if (h.rpm < 0.95 && h.grounded) warn = `SPOOLING ${Math.round(h.rpm * 100)} %`;
    else if (h.grounded) warn = 'LANDED · F exit';
    else if (h.dashCool > 0) warn = '';
    else if (this.newsCam.on) warn = '● LIVE';
    S.warn = warn;
    S.red = red;
    S.hint = h.crashed ? '' : 'W/S/A/D cyclic · Space/Ctrl up/down · Q/E yaw · Shift dash · G special · C camera';
    this.hud!.update(realDt, S, HELI_CFG.hudHz);
  }

  /** The camera (from the `helicam` postCamera feature): C cycles our views while the rig sits in chase. */
  camera(realDt: number): void {
    const h = this.playerHeli;
    const ctx = this.ctx;
    if (!h || ctx.game.mode !== 'heli') return;
    if (this.newsCam.update(realDt)) return; // NEWS CAM drives the camera
    let rm = ctx.cameraRig.mode;
    if (this.rigMode && rm !== this.rigMode && rm !== 'cinematic' && rm !== 'showcase') {
      const m = this.cam.cycle();
      ctx.events.emit('toast', { text: `🎥 ${m === 'chase' ? 'Chase' : m === 'cockpit' ? 'Cockpit' : 'Orbit'}`, ms: 900 });
      if (rm !== 'chase') {
        ctx.cameraRig.setMode('chase');
        rm = 'chase';
      }
    }
    this.rigMode = rm;
    const sustain = h.spinT >= 0 && !h.crashed ? 0.12 : h.dashT > 0 ? 0.04 : 0;
    this.cam.update(realDt, h, sustain);
  }

  setCam(m: HeliCamMode): void {
    this.cam.set(m);
  }

  /** The Skyline that carries the searchlight: yours, else the nearest one within 800 m of the camera. */
  private lightHeli(): Heli | null {
    const ph = this.playerHeli;
    if (ph && ph.model.light) return ph;
    let best: Heli | null = null;
    let bd = 800 * 800;
    const c = this.ctx.engine.camera.position;
    for (const h of this.helis) {
      if (!h.model.light || h.crashed || h.pilot === 'none') continue;
      const d = (h.pos.x - c.x) ** 2 + (h.pos.z - c.z) ** 2;
      if (d < bd) {
        bd = d;
        best = h;
      }
    }
    return best;
  }

  /** Atlas: with the ramp down, ALT (held) drops cargo out the back every 0.6 s: cars, crates, TNT crates. */
  private cargo(h: Heli, dt: number): void {
    this.dropT -= dt;
    const want = h.rampK > 0.85 && (this.ctx.input.held('weapon.alt') || this.dropsQueued > 0);
    if (!want || this.dropT > 0) return;
    this.dropT = 0.6;
    if (this.dropsQueued > 0) this.dropsQueued--;
    this.dropCargo(h);
  }

  dropCargo(h: Heli): string {
    const ctx = this.ctx;
    const root = h.visual.root;
    const M = h.model;
    _v.set(0, -0.6, M.tailZ - 1.6).applyQuaternion(root.quaternion).add(root.position);
    _w.set(0, 0, -1).applyQuaternion(root.quaternion);
    const vel = new THREE.Vector3().copy(h.vel).addScaledVector(_w, 4);
    vel.y -= 1;
    const k = this.dropN++ % 4;
    if (k === 0 && ctx.fleet) {
      const cars = ctx.fleet.defs.filter((d) => !d.hidden && (d.cls === 'sedan' || d.cls === 'compact' || d.cls === 'coupe' || d.cls === 'suv' || d.cls === 'wagon' || d.cls === 'muscle' || d.cls === 'sports'));
      const def = cars[(this.dropN * 7) % Math.max(1, cars.length)];
      if (def) {
        const yaw = h.heading + Math.PI * 0.5;
        const car = ctx.fleet.spawn(def.id, { position: { x: _v.x, y: _v.y - 0.6, z: _v.z }, yaw }, { ai: 'none', velocity: vel });
        if (car) return `🚗 ${def.name} out the back`;
      }
    }
    const id = k === 2 ? 'god.crate-tnt' : 'god.crate';
    const sp = registry.spawnable(id);
    if (sp) {
      sp.spawn({ position: _v.clone(), yaw: h.heading, velocity: vel, how: 'command' }, ctx);
      return k === 2 ? '🧨 TNT crate out the back' : '📦 crate out the back';
    }
    return 'error: no cargo to drop (crates / fleet missing)';
  }

  /**
   * Parked helis far from you are Fixed bodies (terrain / airport colliders stream only near the player: a dynamic one
   * would fall through); within 300 m of the focus they wake as soon as a ray finds a collider under the skids.
   */
  private freezeCheck(): void {
    const f = this.ctx.control.active.focus ?? this.ctx.engine.camera.position;
    for (const h of this.helis) {
      if (h.pilot !== 'none' || h.crashed || h === this.playerHeli || h === this.pending) continue;
      const d2 = (h.pos.x - f.x) ** 2 + (h.pos.z - f.z) ** 2;
      if (h.frozen) {
        if (d2 < 300 * 300 && h.hasGroundCollider()) h.freeze(false);
      } else if (d2 > 450 * 450 && h.speed < 0.5) h.freeze(true);
    }
  }

  /** Park a heli on every known helipad within 2.5 km (home airport: Mantis; remote ones by kind). */
  private padCheck(): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera.position;
    const o = ctx.origin.offset;
    const R2 = 2500 * 2500;
    const place = (key: string, x: number, y: number, z: number, yaw: number, type: HeliTypeId) => {
      const had = this.pads.get(key);
      if (had && !had.disposed && had.pad) return; // still parked there (or burning on it)
      if (had && !this.padGone.has(key)) this.padGone.set(key, this.clock); // flown away / removed
      const gone = this.padGone.get(key);
      if (gone !== undefined && this.clock - gone < 60) return;
      const d2 = (x - cam.x) ** 2 + (z - cam.z) ** 2;
      // within 2.5 km, but never popping in right in front of the camera
      if (d2 > R2 || d2 < 120 * 120) return;
      _a.set(x, y + 1, z);
      const h = this.spawnOther(type, _a, yaw, false, undefined, true);
      if (!h.hasGroundCollider()) h.freeze(true);
      this.pads.set(key, h);
      this.padGone.delete(key);
    };
    const home = ctx.world.data.airport?.helipads;
    if (home) home.forEach((p, i) => place(`home:${i}`, p.p.x, p.p.y, p.p.z, p.yaw, 'mantis'));
    for (const [id, list] of this.remotePads) {
      list.forEach((p, i) => {
        const type: HeliTypeId = p.kind === 'military' ? (i % 2 ? 'atlas' : 'mantis') : p.kind === 'hub' ? 'skyline' : i % 2 ? 'atlas' : 'skyline';
        place(`${id}:${i}`, p.ax - o.x, p.ay, p.az - o.z, p.yaw, type);
      });
    }
  }

  // ─────────────────────────────── helpers ───────────────────────────────

  groundAt(x: number, y: number, z: number): number {
    const w = this.ctx.world;
    let g = 0;
    try {
      g = w.groundHeightNear ? w.groundHeightNear(x, y, z) : w.groundHeightAt(x, z);
      if (!Number.isFinite(g)) g = w.groundHeightAt(x, z);
    } catch {
      g = 0;
    }
    try {
      const wl = this.ctx.terrain?.waterAt?.(x, z);
      if (wl !== null && wl !== undefined && wl > g) g = wl;
    } catch {
      /* dry */
    }
    return Number.isFinite(g) ? g : 0;
  }

  nearCam(p: THREE.Vector3, r: number): boolean {
    const c = this.ctx.engine.camera.position;
    const dx = p.x - c.x;
    const dz = p.z - c.z;
    return dx * dx + dz * dz < r * r;
  }

  clearAgent(): void {
    const A = this.agent;
    A.cycT = A.collT = A.yawT = 0;
  }

  // ─────────────────────────────── HeliApi ───────────────────────────────

  private info(h: Heli): HeliInfo {
    const state: HeliInfo['state'] = h.crashed ? 'crashed' : h.lostBlades ? 'crashed' : h.spinT >= 0 ? 'spinout' : !h.engineOn ? 'autorotation' : h.pilot === 'none' ? 'parked' : h.pilot === 'hover' ? 'hover' : h.grounded ? 'landed' : 'flying';
    return { id: h.id, type: h.type, player: h === this.playerHeli, position: h.pos.clone(), speedKmh: Math.round(h.speed * 3.6), agl: Math.round(h.agl * 10) / 10, rpm: Math.round(h.rpm * 100) / 100, state };
  }

  get player(): HeliInfo | null {
    return this.playerHeli ? this.info(this.playerHeli) : null;
  }

  list(): HeliInfo[] {
    return this.helis.map((h) => this.info(h));
  }

  /** the one reused `active` object (no allocation per read) */
  private hook: ({ -readonly [K in keyof HeliHook]: HeliHook[K] } & { h: Heli | null }) | null = null;

  get active(): HeliHook | null {
    const h = this.playerHeli;
    if (!h || !h.body || h.crashed || h.lostBlades || h.disposed) return null;
    let k = this.hook;
    if (!k) {
      k = this.hook = {
        id: h.id, type: h.type, body: h.body, hookLocal: new THREE.Vector3(), mass: h.spec.mass, vel: h.vel, heading: h.heading, root: h.visual.root, h: null,
        place: (pos, yaw, vel) => this.hook?.h?.place(pos, yaw, vel),
      };
    }
    k.h = h;
    k.id = h.id;
    k.type = h.type;
    k.body = h.body;
    k.hookLocal.set(0, h.model.bottomY - 0.1, 0);
    k.mass = h.body.mass() || h.spec.mass;
    k.vel = h.vel;
    k.heading = h.heading;
    k.root = h.visual.root;
    return k;
  }

  byId(id: number | undefined): Heli | null {
    if (id === undefined) return this.playerHeli;
    return this.helis.find((h) => h.id === id) ?? null;
  }

  damageHeli(part: HeliPart, amount: number, id?: number): boolean {
    const h = this.byId(id);
    if (!h) return false;
    h.damage(PART[part], amount, 'direct');
    return true;
  }

  dispose(): void {
    for (const h of this.helis) h.dispose();
    this.helis.length = 0;
    this.playerHeli = null;
    this.blades.dispose();
    this.light.dispose();
    this.newsCam.dispose();
    this.hud?.dispose();
    this.sound.dispose();
  }
}
