import * as THREE from 'three';
import { libMaterial, sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff, Playable } from '../../game/registry';
import { newWaterInfo, waterInfoAbs } from '../../terrain/gen/water';
import type { WeaponDef, WeaponFireContext, WeaponHost } from '../weapons/types';
import type { ShipsSystem } from '../ships/Ships';
import { AB } from './config';
import { Hud } from './Hud';
import { Hunters } from './Hunters';
import { KeelBreaks } from './KeelBreak';
import { buildSub, type SubModel } from './models';
import { Silos } from './Silos';
import { Sonar } from './Sonar';
import { AbyssSound } from './sound';
import { SubCam } from './SubCam';
import { BAND_NAMES, PlayerSub, subSpec, type SubControl } from './SubDynamics';
import { K_DECOY, K_MINE, K_TORP, K_WIRE, Torpedoes, type SubTarget } from './Torpedoes';
import type { AbyssApi, AbyssWeapon, SubCamMode, SubKind } from './types';
import { Underwater } from './Underwater';
import { Wrecks } from './Wrecks';

/**
 * T7-N04 · ABYSS: the system (feature `abyss`, postVehicle; its camera = helper feature `abysscam`, postCamera).
 * Player mode 'sub' (Become sub.marlin / sub.kraken, or F beside a surfaced sub), the boat (SubDynamics), the world
 * under the water (Underwater + the env / ocean hooks), torpedoes + charges + decoys + mines (Torpedoes), keel breaks,
 * the Kraken's silos, sonar, AI hunter groups, the wreck garden, the HUD and the sounds.
 */

const WI = newWaterInfo();
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const DEG = Math.PI / 180;
const MODES = ['sub'] as const;

/** A surfaced sub waiting at the quay (Spawn ▸ Ships): F beside her = her helm. */
interface Parked {
  kind: SubKind;
  model: SubModel;
  /** LOCAL */
  x: number;
  z: number;
  yaw: number;
  level: number;
  alive: boolean;
}

export class AbyssSystem implements FeatureSystem, AbyssApi {
  readonly name = 'abyss';
  readonly sound: AbyssSound;
  readonly uw: Underwater;
  readonly keel: KeelBreaks;
  readonly torps: Torpedoes;
  readonly silos: Silos;
  readonly sonar: Sonar;
  readonly hunters: Hunters;
  readonly wrecks: Wrecks;
  readonly cam: SubCam;
  readonly hud: Hud;
  player: PlayerSub | null = null;
  model: SubModel | null = null;
  kind: SubKind = 'marlin';
  readonly ctl: SubControl = { band: 1, boost: false, rudder: 0, planes: 0 };
  private playables = new Map<SubKind, Playable>();
  private pending: { ax: number; az: number; yaw?: number; depth?: number } | null = null;
  private wpReady = false;
  private host: WeaponHost | null = null;
  private tube = 0;
  private bandT = 0;
  private lastMoveY = 0;
  private touchUp = false;
  private touchDown = false;
  private rigMode = '';
  private altWas = false;
  private camBefore: SubCamMode = 'chase';
  private exitShore = false;
  private bubbleT = 0;
  private parked: Parked[] = [];
  private readonly focusV = new THREE.Vector3();
  private readonly playerTarget: SubTarget;
  private offs: (() => void)[] = [];
  private creakK = 0;
  private wasUnder = false;
  hp = 1;

  constructor(readonly ctx: GameContext) {
    this.sound = new AbyssSound(ctx);
    this.uw = new Underwater(ctx);
    this.keel = new KeelBreaks(ctx, this.sound, this.uw);
    this.torps = new Torpedoes(ctx, this.keel, this.uw, this.sound);
    this.silos = new Silos(ctx, this.sound, this.uw);
    this.sonar = new Sonar(ctx, this);
    this.hunters = new Hunters(ctx, this);
    this.wrecks = new Wrecks(ctx, this);
    this.cam = new SubCam(ctx);
    this.hud = new Hud(ctx, this);
    GROUND.sys = this;
    const self = this;
    this.playerTarget = {
      get pos() {
        return self.player?.sim.pos ?? _v.set(0, -1e6, 0);
      },
      team: 0,
      get alive() {
        return !!self.player && !self.player.sim.crushed && self.ctx.game.mode === 'sub';
      },
      get noise() {
        const s = self.player?.sim;
        return s ? Math.min(1, Math.abs(s.speed) / s.spec.vSub) * 0.8 + (s.surfaced ? 0.3 : 0) + (self.sonar.pingT > 0 ? 1 : 0) : 0;
      },
      hit: (e, at, kind) => self.hitPlayer(e, at, kind),
    };
    this.torps.subs.push(this.playerTarget);
    this.torps.shake = (k) => this.cam.shake(k);

    const inp = ctx.input;
    inp.registerAction('abyss.ping', { label: 'Sub: active sonar ping (everything in 8 km lights up · warships hear you)', keys: ['KeyV'], pad: ['SPECIAL1'], touch: 'r3', modes: MODES });
    inp.registerAction('abyss.blow', { label: 'Sub: EMERGENCY BLOW (hold 0.6 s: rocket to the surface, breach)', keys: ['KeyB'], pad: ['SPECIAL2'], touch: 'r4', modes: MODES, kind: 'hold' });
    inp.registerAction('abyss.decoy', { label: 'Sub: Leviathan sonar decoy (warships hunt a singing whale)', keys: ['KeyH'], pad: ['SPECIAL3'], touch: 'r5', modes: MODES });
    inp.registerAction('abyss.cam', { label: 'Sub: torpedo cam → wreck cam → chase', keys: ['KeyG'], pad: ['HORN'], touch: 'r6', modes: MODES });
    inp.registerAction('abyss.zoom', { label: 'Sub: periscope zoom (×1.5 · ×4 · ×12)', keys: ['KeyT'], touch: 'chip', modes: MODES });
    const ui = ctx.ui;
    ui.addButton({ id: 'abyss.up', slot: 'r1', label: '▲ UP', icon: '▲', modes: MODES, onHold: (d) => (this.touchUp = d) });
    ui.addButton({ id: 'abyss.down', slot: 'r2', label: '▼ DOWN', icon: '▼', modes: MODES, onHold: (d) => (this.touchDown = d) });
    ui.addButton({ id: 'abyss.ping', slot: 'r3', label: 'PING', icon: '◉', modes: MODES, action: 'abyss.ping', active: () => this.sonar.pingT > 0 });
    ui.addButton({ id: 'abyss.blow', slot: 'r4', label: 'BLOW', icon: '⇪', modes: MODES, action: 'abyss.blow', progress: () => this.blowRing() });
    ui.addButton({ id: 'abyss.decoy', slot: 'r5', label: 'DECOY', icon: '🐋', modes: MODES, action: 'abyss.decoy' });
    ui.addButton({ id: 'abyss.cam', slot: 'r6', label: 'TORP CAM', icon: '🎥', modes: MODES, action: 'abyss.cam', active: () => this.cam.mode !== 'chase' });
    ui.addButton({ id: 'abyss.zoom', slot: 'chip', label: 'ZOOM', icon: '🔭', modes: MODES, action: 'abyss.zoom', priority: 5, visible: () => this.cam.mode === 'periscope' });
    ui.setModeCard('sub', () => {
      const p = this.player;
      if (!p) return null;
      const s = p.sim;
      return {
        big: `${Math.max(0, Math.round(s.depth))}`,
        unit: 'm',
        line: `${BAND_NAMES[this.ctl.band]}${this.ctl.boost && this.ctl.band === 4 ? '+' : ''} · ${Math.round(Math.abs(s.speed) * 1.944)} kn · ${s.surfaced ? 'SURFACED' : s.blowT > 0 ? 'BLOWING' : s.breach ? 'BREACH' : `PITCH ${Math.round(s.pitch / DEG)}°`}`,
        meter: Math.max(0, 1 - s.flood),
      };
    });
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => {
        this.player?.sim.shift(delta.x, delta.z);
        this.torps.shift(delta.x, delta.z);
        this.keel.shift(delta.x, delta.z);
        this.hunters.shift(delta.x, delta.z);
        for (const p of this.parked) {
          p.x -= delta.x;
          p.z -= delta.z;
        }
      }),
      ctx.events.on('physicsBudget.cleanup', () => this.cleanup()),
      // the keel break shakes the sub camera too (the rig's shake is overwritten in this mode)
      ctx.events.on('abyss.keelBreak', (e) => {
        if (!this.active) return;
        const d = ctx.engine.camera.position.distanceTo(e.position);
        if (d < 2500) this.cam.shake(Math.max(0.15, 0.9 * (1 - d / 2500)));
      }),
    );
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    this.uw.init();
    this.torps.init();
    this.hud.init();
    this.wrecks.init();
    // the boats' materials compile behind the loading bar (they appear only on Become)
    const hatch = sharedStandard({ color: 0x3a4656, roughness: 0.45, metalness: 0.4 });
    warmMaterials(this.ctx, [
      { material: libMaterial('vc.glossy'), shadow: true },
      { material: libMaterial('emissive.neon') },
      { material: hatch, instanced: true, shadow: true },
    ]);
  }

  /** X01 registrations (X01 inits after this feature). */
  private ensureWeapons(): void {
    if (this.wpReady) return;
    const w = this.ctx.weapons;
    if (!w) return;
    this.wpReady = true;
    for (const d of this.defs()) w.registerWeapon(d);
    this.silos.ensure();
    this.host = {
      id: 'player.sub', kind: 'sub', team: 'player', object: new THREE.Object3D(), aim: 'camera',
      mounts: [{ name: 'tube', local: new THREE.Vector3(0, 0, 50), dir: new THREE.Vector3(0, 0, 1) }],
      velocity: (out) => out.copy(this.player?.sim.vel ?? _v.set(0, 0, 0)),
      excludeBody: null,
    };
    w.registerHostProvider('sub', () => {
      const p = this.player;
      if (this.ctx.game.mode !== 'sub' || !p || !this.model || p.sim.crushed) return null;
      const h = this.host!;
      h.object = this.model.root;
      h.excludeBody = p.body;
      h.mounts[0].local.copy(this.model.dims.tubes[this.tube % 6]);
      return h;
    });
  }

  private defs(): WeaponDef[] {
    const base = { hosts: ['sub' as const], alt: 'mark' as const, altText: () => (this.periscopeOk() ? 'SCOPE' : 'SONAR'), color: 0xdfffff, sound: 'none' as const, projectile: { kind: 'rocket' as const, speed: 1, life: 1 }, hit: { kind: 'explosion' as const, radius: 1, impulse: 0, fx: 'none' as const } };
    return [
      { ...base, id: 'sub.torpedo', name: 'Torpedo', icon: '🐟', category: 'launcher', fire: { mode: 'semi', rate: 0.8, spreadRad: 0 }, mag: 6, reloadS: 8, reloadEach: true, custom: (w) => this.fireTorpedo(w, K_TORP), blurb: 'Runs 12 km at 70 km/h, homes in a 40° cone after 600 m and goes off under the keel: the ship breaks its own back.' },
      { ...base, id: 'sub.wire', name: 'Wire-guided torpedo', icon: '〰', category: 'launcher', fire: { mode: 'semi', rate: 0.5, spreadRad: 0 }, mag: 2, reloadS: 14, reloadEach: true, custom: (w) => this.fireTorpedo(w, K_WIRE), blurb: 'Steer it with the camera: G rides it, hold ALT to steer toward the crosshair.' },
      { ...base, id: 'sub.silo1', name: 'Silo · 1 missile', icon: '🚀', category: 'air', fire: { mode: 'semi', rate: 0.5, spreadRad: 0 }, mag: 16, reloadS: 40, custom: (w) => this.fireSilo(w, 1), blurb: 'Kraken: one sea-launched missile on the crosshair (above 30 m, below 12 kn).' },
      { ...base, id: 'sub.silo4', name: 'Silo · 4 ripple', icon: '🚀', category: 'air', fire: { mode: 'semi', rate: 0.25, spreadRad: 0 }, mag: 4, reloadS: 40, custom: (w) => this.fireSilo(w, 4), blurb: 'Kraken: four missiles rippled onto a 300 m square.' },
      { ...base, id: 'sub.silo16', name: 'Silo · 16 ripple', icon: '🎆', category: 'air', fire: { mode: 'semi', rate: 0.1, spreadRad: 0 }, mag: 1, reloadS: 60, custom: (w) => this.fireSilo(w, 16), blurb: 'Kraken: all sixteen silos in 8 seconds, a fan of white trails over the skyline.' },
      { ...base, id: 'sub.decoy', name: 'Leviathan decoy', icon: '🐋', category: 'tool', fire: { mode: 'semi', rate: 0.3, spreadRad: 0 }, mag: 2, reloadS: 30, reloadEach: true, custom: () => this.toast(this.decoy()), blurb: 'A whale-shaped sonar ghost that sings: every warship in 6 km hunts it, their torpedoes chase it.' },
      { ...base, id: 'sub.mine', name: 'Mine', icon: '✴', category: 'explosive', fire: { mode: 'semi', rate: 1, spreadRad: 0 }, mag: 4, reloadS: 20, reloadEach: true, custom: () => this.toast(this.mine()), blurb: 'Dropped astern at your depth: a passing hull above it breaks.' },
    ];
  }

  private loadout(kind: SubKind): string[] {
    return kind === 'kraken' ? ['sub.torpedo', 'sub.silo16', 'sub.silo4', 'sub.silo1', 'sub.decoy', 'sub.mine'] : ['sub.torpedo', 'sub.wire', 'sub.decoy', 'sub.mine'];
  }

  get active(): boolean {
    return this.ctx.game.mode === 'sub' && !!this.player;
  }

  get muffleHz(): number {
    return this.uw.muffleHz;
  }

  get under(): number {
    return this.uw.k;
  }

  toast(text: string, ms = 2000): void {
    if (text) this.ctx.events.emit('toast', { text: text.replace(/^error:\s*/, '⚠ '), ms });
  }

  // ─────────────────────────────── the playable ───────────────────────────────
  playable(kind: SubKind): Playable {
    let pl = this.playables.get(kind);
    if (pl) return pl;
    const self = this;
    pl = {
      id: `sub.${kind}`,
      mode: 'sub',
      enter: (h) => self.enter(kind, h),
      exit: () => self.exit(),
      place: (h) => self.placeAt(h),
      handoff: (out) => self.handoff(out),
      get focus() {
        return self.player ? self.focusV.copy(self.player.sim.pos) : null;
      },
      explode: () => self.selfDestruct(),
      reset: () => self.respawn(),
      interact: () => {
        // F: back to your car on the nearest shore
        self.exitShore = true;
        void self.ctx.control.become('car').finally(() => (self.exitShore = false));
        return true;
      },
      get crashed() {
        return !!self.player?.sim.crushed;
      },
    };
    this.playables.set(kind, pl);
    return pl;
  }

  /** Water at a LOCAL point (level NaN = dry, ground). */
  water(x: number, z: number): typeof WI {
    const t = this.ctx.terrain as { waterInfo?: (x: number, z: number, out?: typeof WI) => typeof WI } | undefined;
    if (t?.waterInfo) return t.waterInfo(x, z, WI);
    const o = this.ctx.origin.offset;
    return waterInfoAbs(x + o.x, z + o.z, WI);
  }

  /** Deep enough water for a sub near a LOCAL point (spiral search, `reach` m). null = none. */
  findWater(x: number, z: number, minDepth = 22, reach = 3000, step = 150): { x: number; z: number; level: number; ground: number } | null {
    const ok = (px: number, pz: number) => {
      const I = this.water(px, pz);
      return (I.kind === 'sea' || I.kind === 'lake') && I.depth >= minDepth ? { x: px, z: pz, level: I.level, ground: I.ground } : null;
    };
    const f = ok(x, z);
    if (f) return f;
    for (let r = step; r <= reach; r += step) {
      const n = Math.max(8, Math.ceil((2 * Math.PI * r) / step));
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2 + r * 0.011;
        const g = ok(x + Math.cos(a) * r, z + Math.sin(a) * r);
        if (g) return g;
      }
    }
    return null;
  }

  /** Far fallback: the open sea west / south of the city (ABSOLUTE search, LOCAL result). */
  private openSea(x: number, z: number): { x: number; z: number; level: number; ground: number } | null {
    const o = this.ctx.origin.offset;
    const ax = x + o.x, az = z + o.z;
    const tries: [number, number][] = [
      [Math.min(ax, -5200), az],
      [ax, Math.max(az, 2400)],
      [-5200, 2400],
      [0, 2600],
    ];
    for (const [tx, tz] of tries) {
      const f = this.findWater(tx - o.x, tz - o.z, 25, 2400, 300);
      if (f) return f;
    }
    return null;
  }

  private enter(kind: SubKind, h: Handoff): void {
    const ctx = this.ctx;
    this.ensureWeapons();
    this.kind = kind;
    const o = ctx.origin.offset;
    const P = this.pending;
    this.pending = null;
    let x = P ? P.ax - o.x : h.position.x;
    let z = P ? P.az - o.z : h.position.z;
    let f = this.findWater(x, z) ?? this.openSea(x, z);
    if (!f) f = { x, z, level: 0, ground: -60 };
    x = f.x;
    z = f.z;
    const spec = subSpec(kind);
    const R = spec.D / 2;
    const room = f.level - f.ground - R - 4;
    let depth = P?.depth ?? (h.agl > 50 || h.grounded === false ? AB.periscope : AB.periscope);
    if (P?.depth === 0) depth = R * 0.3;
    depth = Math.max(R * 0.3, Math.min(depth, room));
    this.buildModel(kind);
    const p = new PlayerSub(ctx, kind);
    const s = p.sim;
    s.pos.set(x, f.level - depth, z);
    s.level = f.level;
    s.ground = f.ground;
    s.yaw = P?.yaw ?? h.yaw;
    const hv = Math.sqrt(h.velocity.x * h.velocity.x + h.velocity.z * h.velocity.z);
    s.speed = Math.min(hv, spec.vSub);
    s.depthHold = P?.depth !== undefined ? depth : NaN;
    s.surfaced = depth < R * 0.9;
    p.create();
    this.player = p;
    this.hp = 1;
    this.ctl.band = s.speed > spec.vSub * 0.5 ? 3 : s.speed > 1 ? 2 : 1;
    this.ctl.boost = false;
    this.model!.root.position.copy(s.pos);
    s.quat(this.model!.root.quaternion);
    this.focusV.copy(s.pos);
    this.cam.set('chase');
    this.cam.snap();
    this.rigMode = ctx.cameraRig.mode;
    this.hud.show(true);
    ctx.weapons?.setLoadout('sub', this.loadout(kind));
    ctx.events.emit('perf.prewarm', { key: `became:sub.${kind}` });
    const nm = kind === 'kraken' ? 'Kraken-class missile boat' : 'Marlin-class hunter-killer';
    this.toast(`🌊 ${nm} · W/S throttle · A/D rudder · Space/Ctrl dive · LMB fire · hold RMB periscope · V ping · hold B blow · G torpedo cam · F shore`, 4200);
  }

  private buildModel(kind: SubKind): void {
    if (this.model && this.model.kind === kind) return;
    this.dropModel();
    const m = buildSub(kind);
    this.ctx.engine.scene.add(m.root);
    this.model = m;
  }

  private dropModel(): void {
    const m = this.model;
    if (!m) return;
    m.root.removeFromParent();
    m.dispose();
    this.model = null;
  }

  private exit(): Handoff {
    const out = this.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
    this.player?.remove();
    this.player = null;
    this.dropModel();
    this.hud.show(false);
    this.ctx.weapons?.trigger(false);
    this.ctx.game.holdTimeScale('abyss.crush', null);
    this.cam.set('chase');
    return out;
  }

  private handoff(out: Handoff): Handoff {
    const p = this.player;
    if (!p) {
      out.position.copy(this.ctx.engine.camera.position);
      out.velocity.set(0, 0, 0);
      out.yaw = 0;
      out.pitch = 0;
      out.agl = 0;
      out.grounded = true;
      return out;
    }
    const s = p.sim;
    if (this.exitShore) {
      const pose = this.ctx.world.findRespawn(s.pos, s.yaw);
      out.position.set(pose.position.x, pose.position.y, pose.position.z);
      out.velocity.set(0, 0, 0);
      out.yaw = pose.yaw;
      out.pitch = 0;
      out.agl = 0;
      out.grounded = true;
      return out;
    }
    // on top of the sail (Become a plane / the hero from here: up and away)
    const lvl = s.level === s.level ? s.level : s.pos.y;
    out.position.set(s.pos.x, Math.max(lvl + 3, s.pos.y + s.spec.D * 1.3), s.pos.z);
    out.velocity.copy(s.vel);
    out.velocity.y = Math.max(0, out.velocity.y);
    out.yaw = s.yaw;
    out.pitch = 0;
    out.agl = Math.max(0, out.position.y - lvl);
    out.grounded = false;
    return out;
  }

  private placeAt(h: Handoff): void {
    const p = this.player;
    if (!p) return;
    const o = this.ctx.origin.offset;
    this.pending = null;
    const f = this.findWater(h.position.x, h.position.z) ?? this.openSea(h.position.x, h.position.z);
    if (!f) return;
    const s = p.sim;
    s.pos.set(f.x, f.level - Math.min(AB.periscope, f.level - f.ground - s.R - 4), f.z);
    s.level = f.level;
    s.ground = f.ground;
    s.yaw = h.yaw;
    s.resetState();
    p.snap();
    void o;
    this.cam.snap();
  }

  /** R: a fresh boat at periscope depth where you are. */
  private respawn(): void {
    const p = this.player;
    if (!p) return;
    const s = p.sim;
    s.resetState();
    this.hp = 1;
    const f = this.findWater(s.pos.x, s.pos.z) ?? { x: s.pos.x, z: s.pos.z, level: s.level, ground: s.ground };
    s.pos.set(f.x, f.level - Math.max(s.R * 0.3, Math.min(AB.periscope, f.level - f.ground - s.R - 4)), f.z);
    p.snap();
    this.model?.hull.scale.set(1, 1, 1);
    this.ctx.game.holdTimeScale('abyss.crush', null);
    this.toast('🌊 Fresh boat at periscope depth', 1400);
  }

  /** X: scuttle charges (the crush, on purpose). */
  private selfDestruct(): void {
    const p = this.player;
    if (!p || p.sim.crushed) return;
    p.sim.crushed = true;
    p.sim.flood = 1;
    this.onCrush();
  }

  private cleanup(): void {
    for (const p of this.parked) this.dropParked(p);
    this.parked.length = 0;
    this.hunters.clear();
  }

  // ─────────────────────────────── parked subs (boarding) ───────────────────────────────
  spawnParked(kind: SubKind, x: number, z: number, yaw: number): Parked | null {
    const f = this.findWater(x, z, 14, 1500, 60);
    if (!f) return null;
    if (this.parked.length >= 3) this.dropParked(this.parked.shift()!);
    const m = buildSub(kind);
    this.ctx.engine.scene.add(m.root);
    const p: Parked = { kind, model: m, x: f.x, z: f.z, yaw, level: f.level, alive: true };
    this.parked.push(p);
    // she surfaces beside you: a boil of white water
    try {
      this.ctx.fx.waterImpact?.({ position: _v.set(f.x, f.level, f.z), velocity: _w.set(0, 18, 0), size: 20, cls: 'big', source: 'abyss.surface', events: false });
    } catch {
      /* fx gone */
    }
    return p;
  }

  dropParked(p: Parked): void {
    p.alive = false;
    p.model.root.removeFromParent();
    p.model.dispose();
    const i = this.parked.indexOf(p);
    if (i >= 0) this.parked.splice(i, 1);
  }

  private parkedNear(p: THREE.Vector3, reach = 30): Parked | null {
    let best: Parked | null = null;
    let bd = Infinity;
    for (const s of this.parked) {
      const L = s.kind === 'kraken' ? 170 : 110;
      const fx = Math.sin(s.yaw), fz = Math.cos(s.yaw);
      const dx = p.x - s.x, dz = p.z - s.z;
      const lz = dx * fx + dz * fz;
      const lx = dx * fz - dz * fx;
      const d = Math.max(0, Math.abs(lz) - L / 2) + Math.max(0, Math.abs(lx) - 6);
      if (d < reach && d < bd) {
        bd = d;
        best = s;
      }
    }
    return best;
  }

  boardLabel(p: THREE.Vector3): string | null {
    const s = this.parkedNear(p);
    return s ? (s.kind === 'kraken' ? 'SUB · Kraken' : 'SUB · Marlin') : null;
  }

  boardNear(p: THREE.Vector3): boolean {
    const s = this.parkedNear(p);
    if (!s) return false;
    const o = this.ctx.origin.offset;
    this.pending = { ax: s.x + o.x, az: s.z + o.z, yaw: s.yaw, depth: 0 };
    this.dropParked(s);
    void this.ctx.control.become(`sub.${s.kind}`);
    return true;
  }

  /** The next Become of a sub lands here (ABSOLUTE; depth 0 = surfaced). */
  setPending(p: { ax: number; az: number; yaw?: number; depth?: number }): void {
    this.pending = p;
  }

  // ─────────────────────────────── API ───────────────────────────────
  async become(kind: SubKind, depth?: number): Promise<string> {
    if (this.active && this.kind === kind) {
      if (depth !== undefined) return this.dive(depth);
      return `🌊 already in the ${kind}`;
    }
    const f = this.ctx.control.active.focus ?? this.ctx.engine.camera.position;
    const w = this.findWater(f.x, f.z) ?? this.openSea(f.x, f.z);
    if (w) {
      const o = this.ctx.origin.offset;
      this.pending = { ax: w.x + o.x, az: w.z + o.z, depth: depth ?? AB.periscope };
    }
    const rep = await this.ctx.control.become(`sub.${kind}`);
    if (rep.startsWith('error')) return rep;
    return `🌊 ${kind === 'kraken' ? 'Kraken' : 'Marlin'} at ${Math.round(depth ?? AB.periscope)} m`;
  }

  surface(): string {
    const p = this.player;
    if (!p) return 'error: not in a sub (sub marlin)';
    p.sim.depthHold = p.sim.R * 0.3;
    return '⇪ surfacing';
  }

  dive(depth: number): string {
    const p = this.player;
    if (!p) return 'error: not in a sub (sub marlin)';
    const s = p.sim;
    const room = s.level - s.ground - s.R - 3;
    const d = Math.max(0, Math.min(depth, room));
    s.depthHold = d;
    if (Math.abs(s.speed) < 2 && this.ctl.band < 2) this.ctl.band = 2;
    return `⇩ holding ${Math.round(d)} m${d < depth ? ` (seabed at ${Math.round(s.level - s.ground)} m)` : ''}`;
  }

  blow(): string {
    const p = this.player;
    if (!p) return 'error: not in a sub';
    if (!p.sim.blow()) return 'error: no air left to blow';
    this.ctl.band = 4;
    this.sound.boom(p.sim.pos, 0.15);
    this.uw.bubbles(p.sim.pos.x, p.sim.pos.y, p.sim.pos.z, 50, p.sim.spec.L * 0.4, 3);
    return '⇪ EMERGENCY BLOW';
  }

  ping(): string {
    const p = this.player;
    if (!p) return 'error: not in a sub';
    return this.sonar.ping(p.sim.pos);
  }

  decoy(): string {
    const p = this.player;
    if (!p || !this.model) return 'error: not in a sub';
    const s = p.sim;
    s.fwd(_w);
    _v.copy(s.pos).addScaledVector(_w, -s.spec.L * 0.55);
    // it swims off to one side, singing
    _w.set(Math.sin(s.yaw + 2.2), 0, Math.cos(s.yaw + 2.2));
    const i = this.torps.launch(K_DECOY, 0, _v, _w);
    if (i < 0) return 'error: no room for a decoy';
    this.hunters.onDecoy(i);
    return '🐋 Leviathan decoy away: the warships will hunt it';
  }

  mine(): string {
    const p = this.player;
    if (!p) return 'error: not in a sub';
    const s = p.sim;
    s.fwd(_w);
    _v.copy(s.pos).addScaledVector(_w, -s.spec.L * 0.55);
    const i = this.torps.launch(K_MINE, 0, _v, _w.set(0, 0, 1), { speed: 0 });
    return i < 0 ? 'error: no room' : `✴ mine laid at ${Math.round(s.depth)} m`;
  }

  /** `torpedo <words|#id>` / fire(kind, words). */
  fire(kind: AbyssWeapon, words: string[]): string {
    const p = this.player;
    if (!p || !this.model) return 'error: not in a sub (sub marlin 15)';
    if (kind === 'decoy') return this.decoy();
    if (kind === 'mine') return this.mine();
    const t = this.resolveTarget(words);
    if (!t) return `error: no target "${words.join(' ')}" (a ship type, nearest ship, #id or a place)`;
    if (kind === 'silo') {
      const why = this.silos.why(this.model, p.sim.depth, p.sim.speed);
      if (why) return `error: ${why}`;
      const n = this.silos.salvo(16, t.ax, t.az);
      return `🚀 ${n} missiles → ${t.name}`;
    }
    const o = this.ctx.origin.offset;
    _w.set(t.ax - o.x - p.sim.pos.x, 0, t.az - o.z - p.sim.pos.z);
    const i = this.launchTorpedo(kind === 'wire' ? K_WIRE : K_TORP, _w, t.ship ?? undefined);
    if (i < 0) return 'error: tubes empty';
    return `🐟 torpedo running → ${t.name} (${Math.round(_w.length())} m, ${Math.round(_w.length() / (AB.torpSpeed / 3.6))} s)`;
  }

  /** Words → ABSOLUTE point (+ the ship id when it is a ship). */
  resolveTarget(words: string[]): { ax: number; az: number; name: string; ship: string | null } | null {
    const S = this.ctx.ships as unknown as ShipsSystem | undefined;
    const o = this.ctx.origin.offset;
    const me = this.player?.sim.pos ?? this.ctx.engine.camera.position;
    const max = AB.torpRange;
    const w0 = words[0] ?? '';
    if (S) {
      if (w0.startsWith('#')) {
        const r = S.rec(w0.slice(1));
        if (r) return { ax: r.ax, az: r.az, name: `#${r.id}`, ship: r.id };
      }
      const wantType = words.find((w) => w !== 'nearest' && w !== 'ship' && w !== 'the' && (S.specs as Record<string, unknown>)[w] !== undefined) ?? (w0 === '' || w0 === 'nearest' || w0 === 'ship' ? '*' : null);
      if (wantType) {
        let best: { id: string; ax: number; az: number } | null = null;
        let bd = max * max;
        for (const r of S.recs) {
          if (r.dead || (wantType !== '*' && r.type !== wantType)) continue;
          const dx = r.ax - o.x - me.x, dz = r.az - o.z - me.z;
          const d = dx * dx + dz * dz;
          if (d < bd) {
            bd = d;
            best = { id: r.id, ax: r.ax, az: r.az };
          }
        }
        if (best) return { ...best, name: `${wantType === '*' ? 'ship' : wantType} #${best.id}`, ship: best.id };
      }
    }
    const f = this.ctx.commands?.findTarget?.(words);
    if (f) return { ax: f.x, az: f.z, name: f.name ?? words.join(' '), ship: null };
    return null;
  }

  salvo(n: number, ax: number, az: number, nuke = false): string {
    const p = this.player;
    if (!p || !this.model) return 'error: not in a sub (sub kraken 20)';
    const why = this.silos.why(this.model, p.sim.depth, p.sim.speed);
    if (why) return `error: ${why}`;
    const k = this.silos.salvo(n, ax, az, nuke);
    return `🚀 ${nuke ? 'NUCLEAR missile' : `${k} missile${k > 1 ? 's' : ''}`} away in ${Math.round(k > 1 ? AB.salvoS : 1)} s`;
  }

  // ─────────────────────────────── weapons (X01 custom fire) ───────────────────────────────
  private fireTorpedo(w: WeaponFireContext, kind: number): void {
    _w.copy(w.aim).sub(this.player?.sim.pos ?? w.aim);
    // the crosshair picks a ship near the aim point (within 400 m): it homes on her from the start
    let ship: string | undefined;
    const S = this.ctx.ships;
    if (S) {
      const o = this.ctx.origin.offset;
      const n = S.nearest(w.aim.x + o.x, w.aim.z + o.z, 400);
      if (n) ship = n.id;
    }
    if (_w.lengthSq() < 1) this.player?.sim.fwd(_w);
    if (this.launchTorpedo(kind, _w, ship) < 0) this.toast('⟳ tubes reloading');
  }

  private launchTorpedo(kind: number, dir: THREE.Vector3, ship?: string): number {
    const p = this.player;
    const m = this.model;
    if (!p || !m) return -1;
    m.root.updateMatrixWorld();
    const tube = m.dims.tubes[this.tube++ % 6];
    _v.copy(tube).applyMatrix4(m.root.matrixWorld);
    const s = p.sim;
    // a surfaced boat fires just under the surface
    if (s.level === s.level) _v.y = Math.min(_v.y, s.level - 3);
    let depth: number | undefined;
    if (ship) {
      const r = (this.ctx.ships as unknown as ShipsSystem | undefined)?.rec(ship);
      if (r) depth = (this.ctx.ships?.specs[r.type].T ?? 8) + 4;
    }
    const i = this.torps.launch(kind, 0, _v, dir, { target: ship, depth: depth ?? Math.max(4, s.depth) });
    if (i < 0) return -1;
    this.sound.launch(_v);
    this.uw.bubbles(_v.x, _v.y, _v.z, 16, 2, 2);
    return i;
  }

  private fireSilo(w: WeaponFireContext, n: number): void {
    const p = this.player;
    if (!p) return;
    const why = this.silos.why(this.model, p.sim.depth, p.sim.speed);
    if (why) {
      this.toast(`⚠ silos: ${why}`);
      return;
    }
    const o = this.ctx.origin.offset;
    // the crosshair point (periscope: where the view ray meets the ground, far)
    const a = w.aim;
    this.silos.salvo(n, a.x + o.x, a.z + o.z);
    this.toast(`🚀 ${n > 1 ? `RIPPLE ×${n}` : 'Missile away'}`, 1400);
  }

  private periscopeOk(): boolean {
    const s = this.player?.sim;
    return !!s && s.depth < AB.periscope + 6;
  }

  private blowRing(): number {
    const h = this.ctx.input.heldFor?.('abyss.blow') ?? 0;
    if (h > 0) return Math.min(1, h / AB.blowHold);
    const s = this.player?.sim;
    return s && s.blowT > 0 ? s.blowT / AB.blowS : -1;
  }

  // ─────────────────────────────── damage to your boat ───────────────────────────────
  private hitPlayer(e: number, at: THREE.Vector3, kind: 'torpedo' | 'charge'): void {
    const p = this.player;
    if (!p || p.sim.crushed) return;
    const s = p.sim;
    const k = (kind === 'charge' ? AB.floodPerCharge : AB.floodPerTorpedo) * e;
    s.flood = Math.min(1, s.flood + k);
    this.hp = 1 - s.flood;
    this.cam.shake(Math.min(1, 0.4 + e));
    this.ctx.cameraRig.shake?.(0.6 * e, 0.8);
    this.sound.boom(at, 0.8);
    this.uw.bubbles(s.pos.x, s.pos.y, s.pos.z, 30, s.spec.L * 0.3, 2);
    if (s.flood >= 1) this.toast('💧 FLOODING · she is going down · hold B to blow ballast (once)', 3000);
    else this.toast(`💥 ${kind === 'charge' ? 'Depth charge' : 'Torpedo hit'} · flooding ${Math.round(s.flood * 100)} %`, 1600);
  }

  private onCrush(): void {
    const p = this.player;
    if (!p) return;
    const s = p.sim;
    this.sound.crush();
    this.cam.shake(1);
    try {
      this.ctx.fx.flash?.(s.pos.x, s.pos.y, s.pos.z, 14, 3, 400);
      this.ctx.fx.debrisBurst?.({ position: s.pos, velocity: s.vel, count: 40, size: 1.2, kind: 'metal' });
    } catch {
      /* fx gone */
    }
    this.uw.bubbles(s.pos.x, s.pos.y, s.pos.z, 90, s.spec.L * 0.5, 4);
    // the hull folds in: squashed + bent
    this.model?.hull.scale.set(0.72, 0.6, 0.97);
    this.ctx.game.holdTimeScale('abyss.crush', 0.35);
    window.setTimeout(() => this.ctx.game.holdTimeScale('abyss.crush', null), 2200);
    this.toast('💀 CRUSHED below test depth · R = a fresh boat', 3000);
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  fixedUpdate(dt: number): void {
    const p = this.player;
    if (p && this.active) p.fixed(dt, this.ctl);
    this.torps.fixed(dt);
    this.keel.fixed(dt);
    this.hunters.fixed(dt);
  }

  postStep(): void {
    if (this.active) this.player?.post();
  }

  update(dt: number, alpha: number): void {
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    const p = this.player;
    if (p && this.active && this.model) {
      this.readInput(realDt);
      const root = this.model.root;
      p.apply(root, alpha);
      root.updateMatrixWorld();
      this.focusV.copy(root.position);
      this.events(p, dt);
      this.wake(p, dt);
      this.silos.update(dt, this.model, p.sim.level);
    } else if (p && !this.active) {
      // left the mode without exit (should not happen): drop it
      this.player?.remove();
      this.player = null;
      this.dropModel();
    }
    this.updateParked();
    this.torps.render();
    this.hunters.update(dt);
    this.wrecks.update(dt);
    this.uw.update(realDt, dt);
    if (this.uw.k > 0.5 && !this.wasUnder) this.uw.clear();
    this.wasUnder = this.uw.k > 0.5;
    this.sonar.update(realDt);
    this.keel.frame(realDt);
    const s = p?.sim;
    this.sound.frame(this.uw.muffleHz, this.active && s && !s.crushed ? 0.5 + 0.5 * Math.min(1, Math.abs(s.speed) / s.spec.vSub) : 0, s ? Math.min(1.3, Math.abs(s.speed) / s.spec.vSub) : 0);
  }

  uiUpdate(realDt: number): void {
    this.hud.update(realDt);
  }

  private readInput(realDt: number): void {
    const inp = this.ctx.input;
    const st = inp.state;
    // throttle bands: W/S taps step, a hold repeats every 0.45 s
    const my = st.moveY;
    const c = this.ctl;
    const up = my > 0.5, dn = my < -0.5;
    if (up || dn) {
      if (Math.abs(this.lastMoveY) <= 0.5) this.bandT = 0;
      this.bandT -= realDt;
      if (this.bandT <= 0) {
        c.band = Math.max(0, Math.min(4, c.band + (up ? 1 : -1)));
        this.bandT = 0.45;
      }
    }
    this.lastMoveY = my;
    c.rudder = st.moveX;
    c.boost = st.boost;
    if (c.boost && c.band < 4) c.band = 4;
    c.planes = (st.up || 0) - (st.down || 0) + (this.touchUp ? 1 : 0) - (this.touchDown ? 1 : 0);
    c.planes = Math.max(-1, Math.min(1, c.planes));
    if (inp.pressed('abyss.ping')) this.toast(this.ping(), 1400);
    if (inp.pressed('abyss.decoy')) this.toast(this.decoy());
    if (inp.pressed('abyss.cam')) this.cycleCam();
    if (inp.pressed('abyss.zoom')) {
      if (this.cam.mode !== 'periscope') this.cam.set('periscope');
      else this.zoom = (this.zoom + 1) % 3;
    }
    const bh = inp.heldFor('abyss.blow');
    if (bh >= AB.blowHold && this.player && this.player.sim.blowT <= 0 && !this.player.sim.breach) {
      if (!this.blowLatch) this.toast(this.blow(), 1600);
      this.blowLatch = true;
    } else if (!inp.held('abyss.blow')) this.blowLatch = false;
    inp.pressed('abyss.blow');
    // wire-guided steering: hold ALT while the wire torpedo runs → it turns toward the camera's heading
    const W = this.ctx.weapons as { altHeld?: () => boolean } | undefined;
    const alt = !!W?.altHeld?.();
    const cam = this.ctx.engine.camera;
    if (alt && this.torps.wireLive()) {
      cam.getWorldDirection(_w);
      this.torps.wireYaw = Math.atan2(_w.x, _w.z);
    } else this.torps.wireYaw = NaN;
  }
  private blowLatch = false;

  private cycleCam(): void {
    const order: SubCamMode[] = ['chase', 'torpedo', 'wreck'];
    let i = order.indexOf(this.cam.mode);
    for (let k = 0; k < 3; k++) {
      i = (i + 1) % order.length;
      const m = order[i];
      if (m === 'torpedo' && !this.torps.alive(this.torps.lastPlayer)) continue;
      if (m === 'wreck' && !this.wrecks.camTarget(_v)) continue;
      break;
    }
    this.cam.set(order[i]);
    this.toast(order[i] === 'torpedo' ? '🎥 riding the torpedo' : order[i] === 'wreck' ? '🎥 wreck cam' : '🎥 chase', 1000);
  }

  /** The boat's one-shot events → fx / sound / HUD. */
  private events(p: PlayerSub, _dt: number): void {
    const s = p.sim;
    const fx = this.ctx.fx;
    for (const e of s.events) {
      switch (e) {
        case 'scrape': {
          const a = s.scrapeAt;
          try {
            fx.sparks(a, _w.set(0, 1, 0), Math.min(2, s.scrapeV * 0.5));
          } catch {
            /* fx gone */
          }
          this.uw.silt(a.x, a.y + 1, a.z, 14, 6 + s.scrapeV * 3);
          this.cam.shake(Math.min(0.6, s.scrapeV * 0.15));
          if (s.scrapeV > AB.scrapeV) {
            s.flood = Math.min(1, s.flood + 0.02 * s.scrapeV);
            try {
              this.ctx.damage?.apply({ position: a, radius: 6, impulse: 2 * s.scrapeV, kind: 'impact', source: 'abyss.scrape', damage: 40 * s.scrapeV });
            } catch {
              /* D01 absent */
            }
            this.sound.creak(0.3);
          }
          break;
        }
        case 'creak':
          this.creakK = Math.min(1, s.crushT / AB.crushS);
          this.sound.creak(this.creakK);
          this.cam.shake(0.1 + 0.25 * this.creakK);
          if (this.creakK < 0.3) this.toast(`⚠ TEST DEPTH ${s.spec.test} m · the hull is groaning`, 1400);
          break;
        case 'crush':
          this.onCrush();
          break;
        case 'breach': {
          s.fwd(_w);
          _v.copy(s.pos).addScaledVector(_w, s.spec.L * 0.4);
          try {
            fx.waterImpact?.({ position: _v, velocity: _w.set(0, 30, 0), size: 30, cls: 'huge', source: 'abyss.breach' });
          } catch {
            /* fx gone */
          }
          this.ctx.events.emit('abyss.breach', { position: _v, speed: s.vel.y });
          this.ctx.game.holdTimeScale('abyss.breach', 0.45);
          window.setTimeout(() => this.ctx.game.holdTimeScale('abyss.breach', null), 1600);
          this.toast('🐋 BREACH!', 1200);
          break;
        }
        case 'splashdown':
          _v.copy(s.pos);
          try {
            fx.waterImpact?.({ position: _v, velocity: _w.set(s.vel.x, -25, s.vel.z), size: s.spec.L * 0.35, cls: 'huge', source: 'abyss.splashdown' });
          } catch {
            /* fx gone */
          }
          this.cam.shake(0.8);
          this.sound.boom(_v, 0.6);
          break;
        case 'surfaced':
          this.uw.bubbles(s.pos.x, s.pos.y, s.pos.z, 30, s.spec.L * 0.4, 2);
          break;
        case 'dived':
          break;
      }
    }
    s.events.length = 0;
  }

  /** Bubbles off the pump-jet and the sail while she moves under water. */
  private wake(p: PlayerSub, dt: number): void {
    const s = p.sim;
    if (s.surfaced || this.uw.k < 0.5) return;
    const v = Math.abs(s.speed);
    this.bubbleT -= dt * (0.5 + v * 0.4);
    if (this.bubbleT > 0) return;
    this.bubbleT = 0.35;
    s.fwd(_w);
    _v.copy(s.pos).addScaledVector(_w, -s.spec.L * 0.5);
    this.uw.bubbles(_v.x, _v.y, _v.z, 2 + Math.round(v * 0.3), 1.5, 0.6);
    if (s.blowT > 0) this.uw.bubbles(s.pos.x, s.pos.y + s.R, s.pos.z, 6, s.spec.L * 0.5, 3);
  }

  private updateParked(): void {
    if (!this.parked.length) return;
    const env = this.ctx.env as unknown as { waveHeightAt?: (x: number, z: number, l?: number) => number };
    const t = this.ctx.engine.time;
    for (const s of this.parked) {
      const r = s.model.root;
      const wv = env.waveHeightAt ? env.waveHeightAt(s.x, s.z, s.level) : 0;
      const R = s.model.dims.D / 2;
      r.position.set(s.x, s.level + wv - R * 0.3, s.z);
      _q.setFromAxisAngle(_w.set(0, 1, 0), s.yaw);
      r.quaternion.copy(_q).multiply(_q2.setFromAxisAngle(_v.set(0, 0, 1), Math.sin(t * 0.7) * 0.02));
    }
  }

  /** Camera (helper feature `abysscam`, postCamera). */
  camera(realDt: number): void {
    const p = this.player;
    const m = this.model;
    if (!p || !m || !this.active) return;
    const ctx = this.ctx;
    // C: the rig's mode changed → next view (chase → periscope → torpedo → wreck)
    const rm = ctx.cameraRig.mode;
    if (rm !== this.rigMode) {
      this.rigMode = rm;
      const order: SubCamMode[] = ['chase', 'periscope', 'torpedo', 'wreck'];
      this.cam.set(order[(order.indexOf(this.cam.mode) + 1) % order.length]);
    }
    // hold ALT (RMB / I) = periscope (or the sonar display when deep)
    const W = ctx.weapons as { altHeld?: () => boolean } | undefined;
    const alt = !!W?.altHeld?.() && !this.torps.wireLive();
    if (alt && !this.altWas) {
      this.camBefore = this.cam.mode;
      this.cam.set('periscope');
    } else if (!alt && this.altWas && this.cam.mode === 'periscope') this.cam.set(this.camBefore === 'periscope' ? 'chase' : this.camBefore);
    this.altWas = alt;
    const s = p.sim;
    const torp = this.torps.alive(this.torps.lastPlayer) ? TORP : null;
    if (torp) {
      this.torps.posOf(this.torps.lastPlayer, torp.p);
      this.torps.dirOf(this.torps.lastPlayer, torp.d);
    }
    const wreck = this.wrecks.camTarget(WRECK) ? WRECK : null;
    T.root = m.root;
    T.L = s.spec.L;
    T.D = s.spec.D;
    T.level = s.level;
    T.depth = s.depth;
    T.scope = m.dims.scope;
    T.speedN = Math.abs(s.speed) / s.spec.vSub;
    T.torp = torp;
    T.wreck = wreck;
    T.zoom = this.zoom;
    this.cam.update(realDt, T);
  }
  zoom = 0;

  info(): Record<string, unknown> {
    const p = this.player;
    const s = p?.sim;
    return {
      mode: this.active ? `sub.${this.kind}` : this.ctx.game.mode,
      depth: s ? Math.round(s.depth) : null,
      speed: s ? Math.round(Math.abs(s.speed) * 1.944) : null,
      band: BAND_NAMES[this.ctl.band],
      flood: s ? Math.round(s.flood * 100) / 100 : null,
      cam: this.cam.mode,
      under: Math.round(this.uw.k * 100) / 100,
      torpedoes: this.torps.live,
      contacts: this.sonar.count,
      hunters: this.hunters.count,
      wrecks: this.wrecks.count,
      lastBreak: this.keel.lastBreak,
      salvo: this.silos.lastSalvo,
      missiles: this.silos.fired,
    };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.player?.remove();
    this.player = null;
    this.dropModel();
    for (const p of this.parked.slice()) this.dropParked(p);
    this.torps.dispose();
    this.uw.dispose();
    this.hunters.dispose();
    this.wrecks.dispose();
    this.hud.dispose();
    this.sound.dispose();
    this.keel.clear();
  }
}

const TORP = { p: new THREE.Vector3(), d: new THREE.Vector3() };
const WRECK = new THREE.Vector3();
const T = {
  root: null as unknown as THREE.Object3D,
  L: 0,
  D: 0,
  level: 0,
  depth: 0,
  scope: new THREE.Vector3(),
  speedN: 0,
  torp: null as { p: THREE.Vector3; d: THREE.Vector3 } | null,
  wreck: null as THREE.Vector3 | null,
  zoom: 0,
  ground: (x: number, z: number): number => {
    const sys = GROUND.sys;
    if (!sys) return -1e4;
    const I = sys.water(x, z);
    return Number.isFinite(I.ground) ? I.ground : -1e4;
  },
};
export const GROUND: { sys: AbyssSystem | null } = { sys: null };
