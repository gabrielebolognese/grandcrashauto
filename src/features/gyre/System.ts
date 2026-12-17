import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff, Playable } from '../../game/registry';
import { len2 } from '../../core/math';
import { warmMaterials } from '../../core/warm';
import { weaponDef } from '../weapons/registry';
import type { WeaponTarget } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import { ChaseCam } from '../aircraft/Chase';
import { Brass } from './Brass';
import { GCFG } from './config';
import { GUN_ID, GUN_LABEL, GUNS, Gunship, gunIndex } from './Gunship';
import { GUNSHIPS, gyreDefs, zoomText } from './guns';
import { GyreHud, type HudData } from './Hud';
import { GyreSound } from './sound';
import { Thermal } from './Thermal';
import { Threat } from './Threat';
import type { GyreApi, GyreGun, GyreView, ThermalMode } from './types';

const DEG = Math.PI / 180;
const VIEWS: readonly GyreView[] = ['sensor', 'outside', 'wing', 'ground'];
const VIEW_LABEL: Record<GyreView, string> = { sensor: '🎯 Sensor', outside: '🎥 Outside', wing: '🎥 Wing', ground: '🎥 Ground, looking up' };
const ZOOM_LABEL = ['WIDE', '2×', '6×', '20×'];
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _r = new THREE.Vector3();
const _f = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);
const _t: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _list: WeaponTarget[] = [];
/** Wing camera: on the left wing out by the engines, looking back along the fuselage at the gun ports (root space). */
const WING_EYE = new THREE.Vector3(17, 3.6, 1.5);
const WING_LOOK = new THREE.Vector3(2, -4, -6);

interface Lock {
  t: WeaponTarget | null;
  body: RAPIER_T.RigidBody | null;
  name: string;
  /** ABSOLUTE last position + smoothed velocity. */
  ax: number;
  az: number;
  y: number;
  vx: number;
  vz: number;
  first: boolean;
}

interface AgentFire {
  gun: number;
  left: number;
  seconds: boolean;
  target: WeaponTarget | null;
  ax: number;
  az: number;
}

export class GyreSystem implements FeatureSystem, GyreApi {
  readonly name = 'gyre';
  player: Gunship | null = null;
  readonly ais: Gunship[] = [];
  view: GyreView = 'sensor';
  zoom = 0;
  thermalPref: ThermalMode = 'off';
  readonly heat: Thermal;
  readonly threat: Threat;
  readonly sound: GyreSound;
  brass: Brass | null = null;
  private hud: GyreHud | null = null;
  private chase: ChaseCam;
  /** The crosshair's ground point (ABSOLUTE x/z) + its LOCAL y. */
  aimAX = 0;
  aimAZ = 0;
  private aimY = 0;
  private aimGroundT = 0;
  /** What the crosshair ray hits (LOCAL), its label, the body. */
  private hitPt = new THREE.Vector3();
  private hitLabel = '';
  private hitBody: RAPIER_T.RigidBody | null = null;
  private hitOk = false;
  private rayT = 0;
  lk: Lock | null = null;
  private lockOffX = 0;
  private lockOffZ = 0;
  private agentFire: AgentFire | null = null;
  private pending: { ax: number; az: number; alt?: number; r?: number } | null = null;
  private playableObj: Playable | null = null;
  private bailing = false;
  private wasActive = false;
  private rigMode = '';
  private upPrev = false;
  private altPrev = false;
  private engT = 0;
  private fallRealT = -1;
  private downT = -1;
  private groundEye = new THREE.Vector3();
  private focusV = new THREE.Vector3();
  private lens = { fov: 0, far: 0, near: 0 };
  private swayT = 0;
  private ready = false;
  private n = 0;
  private aiBrainT = 0;
  private gatlingFiring = 0;
  private ptrLocked = false;
  private lastSlant = 0;
  private offs: (() => void)[] = [];
  private onMouse = (e: MouseEvent) => this.mouseDown(e);

  constructor(private ctx: GameContext) {
    this.heat = new Thermal(ctx);
    this.threat = new Threat(ctx);
    this.sound = new GyreSound(ctx);
    this.chase = new ChaseCam(ctx);
    ctx.features.gyre = this;
    const inp = ctx.input;
    inp.registerAction('gyre.thermal', { label: 'Gunship: thermal (white-hot · black-hot · off)', keys: ['KeyT'], pad: ['SPECIAL1'], modes: ['gyre'] });
    inp.registerAction('gyre.lock', { label: 'Gunship: pylon lock on what is under the crosshair (again = release)', keys: ['KeyG'], pad: ['SPECIAL2'], modes: ['gyre'] });
    inp.registerAction('gyre.flares', { label: 'Gunship: flares', keys: ['KeyH'], pad: ['SPECIAL3'], modes: ['gyre'] });
    const ui = ctx.ui;
    const M = ['gyre'] as const;
    ui.addButton({ id: 'gyre.thermal', slot: 'r1', label: 'THERMAL', icon: '🌡', modes: M, action: 'gyre.thermal', active: () => this.heat.mode !== 'off' });
    ui.addButton({ id: 'gyre.lock', slot: 'r2', label: 'LOCK', icon: '⌖', modes: M, action: 'gyre.lock', active: () => !!this.lk });
    ui.addButton({ id: 'gyre.flares', slot: 'r3', label: 'FLARES', icon: '✨', modes: M, action: 'gyre.flares', progress: () => (this.threat.flareReloadT > 0 ? 1 - this.threat.flareReloadT / GCFG.flareReload : -1) });
    ui.addButton({ id: 'gyre.orbit', slot: 'r4', label: 'ORBIT ⌖', icon: '◎', modes: M, onPress: () => this.toast(this.recentre()) });
    ui.addButton({ id: 'gyre.panel', slot: 'chip', label: 'ALT / R', icon: '⚙', modes: M, touchOnly: true, onPress: () => this.hud?.toggleOrbitPanel() });
    ui.setMoveStick?.('gyre', false);
    ui.setModeCard('gyre', () => {
      const g = this.player;
      if (!g) return null;
      const cur = ctx.weapons?.current;
      const gi = cur ? gunIndex(cur.id) : -1;
      return { big: gi >= 0 ? GUN_LABEL[GUNS[gi]] : '—', unit: '', line: `ALT ${Math.round(g.alt - g.sink)} · R ${Math.round(g.r)}`, meter: g.phase === 'fall' ? 0 : 1 - g.engOut / 4 };
    });
    this.offs.push(
      ctx.events.on('originShift', (e) => {
        this.player?.originShift(e.delta.x, e.delta.z);
        for (const a of this.ais) a.originShift(e.delta.x, e.delta.z);
        this.hitPt.x -= e.delta.x;
        this.hitPt.z -= e.delta.z;
        this.groundEye.x -= e.delta.x;
        this.groundEye.z -= e.delta.z;
        this.focusV.x -= e.delta.x;
        this.focusV.z -= e.delta.z;
      }),
    );
  }

  init(): void {
    this.heat.init();
    this.brass = new Brass(this.ctx);
    this.hud = new GyreHud(
      this.ctx,
      (v) => this.player && (this.player.altT = v),
      (v) => this.player && (this.player.rT = v),
    );
    warmMaterials(this.ctx, [{ material: this.brass.mesh.material as THREE.Material, instanced: true }]);
    document.addEventListener('mousedown', this.onMouse, true);
    this.offs.push(() => document.removeEventListener('mousedown', this.onMouse, true));
  }

  /** X01 registrations (lazily: X01 inits after this feature). */
  private ensure(): void {
    if (this.ready) return;
    const w = this.ctx.weapons;
    if (!w) return;
    this.ready = true;
    for (const d of gyreDefs()) w.registerWeapon(d);
    w.registerHostProvider('gyre', () => (this.ctx.game.mode === 'gyre' && this.player?.alive && this.player.phase !== 'down' ? this.player.host : null));
    const W = w as unknown as Weapons;
    if (W.addRenderHook) this.offs.push(W.addRenderHook((t) => this.renderFlashes(t)));
  }

  get active(): boolean {
    return this.ctx.game.mode === 'gyre' && !!this.player;
  }

  get root(): THREE.Object3D | null {
    return this.player?.plane()?.visual.root ?? null;
  }

  private toast(text: string, ms = 1800): void {
    if (text) this.ctx.events.emit('toast', { text: text.replace(/^error:\s*/, '⚠ '), ms });
  }

  // ───────────────────────────── the playable ─────────────────────────────
  playable(): Playable {
    if (this.playableObj) return this.playableObj;
    const self = this;
    const pl: Playable = {
      id: 'gyre',
      mode: 'gyre',
      enter: (h) => self.enter(h),
      exit: () => self.exit(),
      place: (h) => {
        const o = self.ctx.origin.offset;
        self.orbit(h.position.x + o.x, h.position.z + o.z);
      },
      handoff: (out) => self.handoff(out),
      get focus() {
        return self.player ? self.focusV : null;
      },
      explode: () => self.toast(self.fall()),
      reset: () => self.respawn(),
      interact: () => {
        // F = bail out of the ramp (T8 skydive): the gunship stays on station as an AI one
        if (!self.player?.alive) return false;
        self.bailing = true;
        void self.ctx.control.become('foot').finally(() => (self.bailing = false));
        return true;
      },
      get crashed() {
        return self.player?.phase === 'down';
      },
    };
    this.playableObj = pl;
    return pl;
  }

  private enter(h: Handoff): void {
    this.ensure();
    const o = this.ctx.origin.offset;
    const P = this.pending;
    this.pending = null;
    const ax = P?.ax ?? h.position.x + o.x, az = P?.az ?? h.position.z + o.z;
    const alt = THREE.MathUtils.clamp(P?.alt ?? GCFG.alt, GCFG.altMin, GCFG.altMax);
    const r = THREE.MathUtils.clamp(P?.r ?? GCFG.r, GCFG.rMin, GCFG.rMax);
    this.startPlayer(ax, az, alt, r);
  }

  private startPlayer(ax: number, az: number, alt: number, r: number): void {
    const old = this.player;
    if (old) {
      GUNSHIPS.delete(old.host.id);
      old.remove();
    }
    const g = new Gunship(this.ctx, false, ax, az, alt, r);
    g.host.id = `player.gyre.${++this.n}`;
    g.yaw = Math.random() * Math.PI * 2;
    g.onShot = (s, gun, m, d) => this.shot(s, gun, m, d);
    if (!g.spawn()) {
      this.toast('error: no sky traffic (the gunship needs P04)');
      return;
    }
    GUNSHIPS.set(g.host.id, g);
    this.player = g;
    this.aimAX = ax;
    this.aimAZ = az;
    this.aimGroundT = 0;
    this.lk = null;
    this.view = 'sensor';
    this.zoom = 0;
    this.fallRealT = -1;
    this.downT = -1;
    this.rigMode = this.ctx.cameraRig.mode;
    this.lens.fov = 0;
    this.focusV.set(ax - this.ctx.origin.offset.x, 0, az - this.ctx.origin.offset.z);
    if (this.threat.on) this.threat.setOn(true, g);
    this.ctx.events.emit('perf.prewarm', { key: 'became:gyre' });
    this.toast(`🛩 Gyre gunship · ${Math.round(alt)} m over the point · mouse aim · LMB fire · RMB zoom · wheel gun · T thermal · G lock · Space re-centre · W/S A/D orbit · H flares · C view · F bail out`, 4200);
  }

  private exit(): Handoff {
    const out = this.handoff({ position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true });
    const g = this.player;
    if (g) {
      if (this.bailing && g.alive) {
        // the ramp: you jump with the plane's speed; it stays on station, shooting on its own
        const p = g.plane();
        if (p) {
          const ex = p.visual.rampExit;
          if (ex) g.worldOf(ex, out.position);
          else out.position.copy(p.pos).y -= 6;
          out.velocity.copy(p.vel);
          out.yaw = g.yaw;
          out.agl = Math.max(0, out.position.y - g.gU);
          out.grounded = false;
        }
        g.ai = true;
        this.ais.push(g);
        this.trimAis();
        this.toast('🪂 Out of the ramp · the gunship keeps circling on its own', 2600);
      } else {
        GUNSHIPS.delete(g.host.id);
        g.remove();
      }
    }
    this.player = null;
    this.lk = null;
    this.agentFire = null;
    this.ctx.weapons?.trigger(false);
    this.leaveMode();
    return out;
  }

  private handoff(out: Handoff): Handoff {
    const o = this.ctx.origin.offset;
    // the next playable lands at the crosshair point on the ground
    out.position.set(this.aimAX - o.x, this.aimY, this.aimAZ - o.z);
    out.velocity.set(0, 0, 0);
    out.yaw = this.player?.yaw ?? 0;
    out.pitch = 0;
    out.agl = 0;
    out.grounded = true;
    return out;
  }

  private leaveMode(): void {
    if (this.heat.mode !== 'off') this.heat.set('off');
    this.ctx.ui.setReticle({ kind: 'none' });
    this.hud?.show(false);
    this.ctx.game.holdTimeScale('gyre.fall', null);
    if (this.ptrLocked && document.pointerLockElement) document.exitPointerLock?.();
    this.ptrLocked = false;
    this.wasActive = false;
  }

  /** R: a fresh gunship at the same orbit. */
  private respawn(): void {
    const g = this.player;
    if (!g) return;
    this.startPlayer(g.tx, g.tz, g.altT, g.rT);
    this.toast('🛩 Fresh gunship on station', 1400);
  }

  private mouseDown(e: MouseEvent): void {
    if (!this.active || this.view !== 'sensor' || this.ctx.game.state !== 'driving') return;
    const canvas = this.ctx.engine.renderer.domElement;
    if (e.target !== canvas || document.pointerLockElement) return;
    try {
      const p = canvas.requestPointerLock?.() as unknown as Promise<void> | undefined;
      p?.catch?.(() => undefined);
      this.ptrLocked = true;
    } catch {
      /* not allowed */
    }
  }

  // ───────────────────────────── API ─────────────────────────────
  async become(at?: { x: number; z: number }, alt?: number, r?: number): Promise<string> {
    const o = this.ctx.origin.offset;
    const f = this.ctx.control.active.focus;
    const ax = at?.x ?? (f ? f.x + o.x : o.x), az = at?.z ?? (f ? f.z + o.z : o.z);
    if (this.active) return this.orbit(ax, az, alt, r);
    this.pending = { ax, az, alt, r };
    const rep = await this.ctx.control.become('gyre');
    return rep.startsWith('error') ? rep : `🛩 Gyre gunship orbiting ${Math.round(ax)} ${Math.round(az)} · ${Math.round(this.player?.altT ?? 0)} m · r ${Math.round(this.player?.rT ?? 0)} m`;
  }

  orbit(ax: number, az: number, alt?: number, r?: number): string {
    const g = this.player;
    if (!g) return 'error: not in the gunship (gyre here)';
    g.setCentre(ax, az);
    if (alt !== undefined) g.altT = THREE.MathUtils.clamp(alt, GCFG.altMin, GCFG.altMax);
    if (r !== undefined) g.rT = THREE.MathUtils.clamp(r, GCFG.rMin, GCFG.rMax);
    this.aimAX = ax;
    this.aimAZ = az;
    this.lk = null;
    return `◎ orbit → ${Math.round(ax)} ${Math.round(az)} · ${Math.round(g.altT)} m · r ${Math.round(g.rT)} m`;
  }

  /** Space / ORBIT ⌖: the orbit centre moves to the crosshair point. */
  recentre(): string {
    const g = this.player;
    if (!g) return 'error: no gunship';
    g.setCentre(this.aimAX, this.aimAZ);
    return '◎ orbit re-centred on the crosshair';
  }

  thermal_(mode: ThermalMode): string {
    this.thermalPref = mode;
    if (this.active) this.heat.set(mode);
    return mode === 'off' ? '🌡 thermal off' : `🌡 thermal ${mode === 'white' ? 'WHITE-HOT' : 'BLACK-HOT'}`;
  }

  thermal(mode: ThermalMode): string {
    return this.thermal_(mode);
  }

  /** Find a target phrase near the orbit centre: 'nearest car|bus|truck|train|ship|tower|plane|person', else a place. */
  findTarget(words: string[]): { t: WeaponTarget | null; ax: number; az: number; name: string } | null {
    const o = this.ctx.origin.offset;
    const g = this.player ?? this.ais[this.ais.length - 1] ?? null;
    if (!words.length) return null;
    if (words[0] === 'nearest' || words[0] === 'a' || words[0] === 'the') {
      const word = (words[1] ?? 'car').replace(/s$/, '');
      const w = this.ctx.weapons;
      if (!w) return null;
      const c = _v.set((g ? g.cx : this.aimAX) - o.x, 0, (g ? g.cz : this.aimAZ) - o.z);
      if (word === 'train' || word === 'loco' || word === 'locomotive') return this.nearestTrain(c);
      w.targets(c, 3500, _list);
      let best: WeaponTarget | null = null, bd = Infinity;
      for (const t of _list) {
        if (!t.alive() || t.key === 'player' || t.key.startsWith('gyre')) continue;
        const lab = t.label.toLowerCase();
        const ok =
          word === 'tower' || word === 'building'
            ? t.kind === 'building' || t.kind === 'structure'
            : word === 'car' ? t.kind === 'car' || lab.includes('car')
              : word === 'vehicle' ? t.kind === 'car' || t.kind === 'truck'
                : t.kind === word || lab.includes(word);
        if (!ok) continue;
        if (t.kind === 'plane' && t.skyId !== undefined) {
          // planes on the ground only (the gunship shoots down, not across)
          const sp = this.ctx.skyTraffic?.byId(t.skyId);
          if (sp && !sp.hit && sp.pos.y - (g?.gC ?? 0) > 40) continue;
        }
        let d = (t.pos.x - c.x) ** 2 + (t.pos.z - c.z) ** 2;
        if (word === 'tower') d -= t.pos.y * t.pos.y * 40; // the tall ones first
        if (d < bd) {
          bd = d;
          best = t;
        }
      }
      _list.length = 0;
      if (!best) return null;
      return { t: best, ax: best.pos.x + o.x, az: best.pos.z + o.z, name: best.label };
    }
    if (words.length === 2 && Number.isFinite(+words[0]) && Number.isFinite(+words[1])) return { t: null, ax: +words[0], az: +words[1], name: `${words[0]} ${words[1]}` };
    const f = this.ctx.commands.findTarget(words);
    return f ? { t: null, ax: f.x, az: f.z, name: f.name } : null;
  }

  /** R03 trains (duck-typed: rails keeps `trains[].cars[].pos`, LOCAL, updated every frame): a live target on the loco. */
  private nearestTrain(c: THREE.Vector3): { t: WeaponTarget; ax: number; az: number; name: string } | null {
    type TrainLike = { cars: { pos: THREE.Vector3 }[]; derailed?: boolean };
    const R = this.ctx.features.rails as unknown as { trains?: TrainLike[] } | undefined;
    const list = R?.trains;
    if (!list?.length) return null;
    let best: TrainLike | null = null, bd = Infinity;
    for (const t of list) {
      const p = t.cars[0]?.pos;
      if (!p) continue;
      const d = (p.x - c.x) ** 2 + (p.z - c.z) ** 2;
      if (d < bd) {
        bd = d;
        best = t;
      }
    }
    if (!best) return null;
    const tr = best;
    const loco = tr.cars[0];
    const t: WeaponTarget = {
      key: 'train', kind: 'truck', label: 'Train', pos: loco.pos, vel: new THREE.Vector3(), radius: 6, heat: 0.8, stealth: 0,
      alive: () => !!list.includes(tr) && tr.cars[0] === loco,
    };
    const o = this.ctx.origin.offset;
    return { t, ax: loco.pos.x + o.x, az: loco.pos.z + o.z, name: 'Train' };
  }

  lock_(words: string[]): string {
    const g = this.player;
    if (!g) return 'error: not in the gunship';
    if (!words.length || words[0] === 'off' || words[0] === 'release') {
      const had = !!this.lk;
      this.lk = null;
      return had ? '⌖ pylon lock released · the orbit stays where it is' : 'no lock';
    }
    const f = this.findTarget(words);
    if (!f) return `error: nothing like "${words.join(' ')}" near the orbit`;
    if (!f.t) {
      this.orbit(f.ax, f.az);
      return `◎ "${f.name}" does not move: orbit moved there instead`;
    }
    this.setLock(f.t, null, f.name);
    return `⌖ PYLON LOCK · ${f.name} · the orbit follows it`;
  }

  lock(words: string[]): string {
    return this.lock_(words);
  }

  private setLock(t: WeaponTarget | null, body: RAPIER_T.RigidBody | null, name: string): void {
    const o = this.ctx.origin.offset;
    const p = t ? t.pos : body ? (body.translation(_t) as unknown as THREE.Vector3) : null;
    if (!p) return;
    this.lk = { t, body, name, ax: p.x + o.x, az: p.z + o.z, y: p.y, vx: 0, vz: 0, first: true };
    this.lockOffX = this.lockOffZ = 0;
  }

  /** G: lock what is under the crosshair (a moving X01 target near it, else the dynamic / kinematic body hit). */
  private lockHere(): string {
    if (this.lk) return this.lock_(['off']);
    const w = this.ctx.weapons;
    const o = this.ctx.origin.offset;
    const c = _v.set(this.aimAX - o.x, this.aimY, this.aimAZ - o.z);
    let best: WeaponTarget | null = null, bd = 70 * 70;
    if (w) {
      w.targets(c, 90, _list);
      for (const t of _list) {
        if (!t.alive() || t.kind === 'building' || t.kind === 'structure' || t.key === 'player' || t.key.startsWith('gyre')) continue;
        const d = (t.pos.x - c.x) ** 2 + (t.pos.z - c.z) ** 2;
        if (d < bd) {
          bd = d;
          best = t;
        }
      }
      _list.length = 0;
    }
    if (best) {
      this.setLock(best, null, best.label);
      return `⌖ PYLON LOCK · ${best.label}`;
    }
    const b = this.hitBody;
    if (b && !b.isFixed()) {
      this.setLock(null, b, this.hitLabel || 'target');
      return `⌖ PYLON LOCK · ${this.hitLabel || 'that'}`;
    }
    return 'error: nothing moving under the crosshair';
  }

  fire(gun: GyreGun, words: string[], n?: number): string {
    const g = this.player;
    const w = this.ctx.weapons;
    if (!g || !w) return 'error: not in the gunship (gyre here)';
    const gi = GUNS.indexOf(gun);
    if (gi < 0) return 'error: gun = 25 | 40 | 105';
    w.select(GUN_ID[gun]);
    let t: WeaponTarget | null = null, ax = this.aimAX, az = this.aimAZ, name = 'the crosshair';
    if (words.length) {
      const f = this.findTarget(words);
      if (!f) return `error: nothing like "${words.join(' ')}" near the orbit`;
      t = f.t;
      ax = f.ax;
      az = f.az;
      name = f.name;
    }
    this.aimAX = ax;
    this.aimAZ = az;
    this.aimGroundT = 0;
    const seconds = gi === 0;
    this.agentFire = { gun: gi, left: n ?? (gi === 0 ? 3 : gi === 1 ? 8 : 1), seconds, target: t, ax, az };
    return `🔥 ${GUN_LABEL[gun]} on ${name} · ${this.agentFire.left} ${seconds ? 's' : 'rounds'}`;
  }

  ai(ax: number, az: number): string {
    this.ensure();
    const g = new Gunship(this.ctx, true, ax, az, GCFG.alt * 0.8, GCFG.r * 0.9);
    g.yaw = Math.random() * Math.PI * 2;
    g.onShot = (s, gun, m, d) => this.shot(s, gun, m, d);
    if (!g.spawn()) return 'error: no sky traffic';
    GUNSHIPS.set(g.host.id, g);
    this.ais.push(g);
    this.trimAis();
    this.toast('🛩 Gunship on station', 2200);
    return `🛩 AI gunship #${g.skyId} orbiting ${Math.round(ax)} ${Math.round(az)}`;
  }

  private trimAis(): void {
    while (this.ais.length > GCFG.aiMax) {
      const a = this.ais.shift()!;
      GUNSHIPS.delete(a.host.id);
      a.remove();
    }
  }

  /** X / `gyre fall`: two engines burst into flames → the long fall. */
  fall(): string {
    const g = this.player;
    const p = g?.plane();
    if (!g || !p || p.hit) return 'error: no gunship in the air';
    if (g.phase !== 'orbit') return 'already going down';
    const B = this.ctx.breakup as { partHp?: (t: unknown, n: string) => number };
    for (const e of ['engine1', 'engine2']) this.ctx.skyTraffic?.damage(p.id, e, (B.partHp?.(p.tracked, e) ?? 100) * 0.6, 'explosion');
    this.startFall(g);
    return '🔥 two engines gone · the long fall';
  }

  private startFall(g: Gunship): void {
    if (g.phase !== 'orbit') return;
    g.startFall();
    const p = g.plane();
    if (p) this.ctx.events.emit('gyre.fall', { phase: 'start', position: p.pos });
    if (g === this.player) {
      this.fallRealT = 0;
      this.ctx.game.holdTimeScale('gyre.fall', GCFG.fallSlowMo);
      this.ctx.cameraRig.shake(0.6, 1);
      this.ctx.events.emit('vibrate', { pattern: [120, 60, 200] });
      this.toast('🔥 TWO ENGINES OUT · she\'s going down · keep firing!', 3000);
    }
  }

  info(): Record<string, unknown> {
    const g = this.player;
    const cur = this.ctx.weapons?.current;
    const gi = cur ? gunIndex(cur.id) : -1;
    const p = g?.plane();
    let hp = 1;
    if (p) {
      const B = this.ctx.breakup;
      let s = 0;
      for (const n of ['engine1', 'engine2', 'engine3', 'engine4', 'wingL1', 'wingR1', 'fuselageCenter']) s += Math.min(1, B.partDamage?.(p.tracked, n) ?? 0);
      hp = Math.max(0, 1 - s / 7);
    }
    return {
      active: this.active,
      centre: g ? { x: Math.round(g.cx), z: Math.round(g.cz) } : null,
      alt: g ? Math.round(g.alt - g.sink) : 0,
      r: g ? Math.round(g.r) : 0,
      gun: gi >= 0 ? GUNS[gi] : null,
      thermal: this.heat.mode === 'off' ? this.thermalPref : this.heat.mode,
      locked: this.lk?.name ?? null,
      shellsInFlight: g?.shellsInFlight() ?? 0,
      hp: +hp.toFixed(2),
      engOut: g?.engOut ?? 0,
      phase: g ? g.phase : 'none',
      view: this.view,
      zoom: ZOOM_LABEL[this.zoom],
      ai: this.ais.map((a) => ({ id: a.skyId, alive: a.alive, phase: a.phase, x: Math.round(a.cx), z: Math.round(a.cz) })),
      threat: { on: this.threat.on, launched: this.threat.launched, hits: this.threat.hits, decoyed: this.threat.diverted, flares: this.threat.flaresLeft },
      brass: this.brass?.count ?? 0,
    };
  }

  setView(v: GyreView): string {
    this.view = v;
    this.lens.fov = 0;
    if (v === 'outside') this.chase.snap();
    if (v === 'ground') this.pickGroundEye();
    if (v !== 'sensor' && this.ptrLocked && document.pointerLockElement) {
      document.exitPointerLock?.();
      this.ptrLocked = false;
    }
    return VIEW_LABEL[v];
  }

  private pickGroundEye(): void {
    const g = this.player;
    const p = g?.plane();
    if (!g || !p) return;
    // a spot on the ground beside the plane's ground track, ~700 m off, looking up
    const side = Math.atan2(p.vel.x, p.vel.z) + Math.PI / 2;
    const d = g.phase === 'orbit' ? 900 : 700;
    const x = p.pos.x + Math.sin(side) * d + p.vel.x * 3, z = p.pos.z + Math.cos(side) * d + p.vel.z * 3;
    let y = 0;
    try {
      y = this.ctx.world.groundHeightAt(x, z);
    } catch {
      y = 0;
    }
    this.groundEye.set(x, (Number.isFinite(y) ? Math.max(0, y) : 0) + 2.2, z);
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number): void {
    this.ensure();
    const ctx = this.ctx;
    const realDt = ctx.engine.realDt;
    this.updateAis(dt);
    this.brass?.update(dt);
    const g = this.player;
    const on = this.active && !!g;
    if (!on) {
      if (this.wasActive) this.leaveMode();
      this.sound.update(realDt, false, false);
      this.threat.update(dt, null);
      return;
    }
    if (!this.wasActive) {
      this.wasActive = true;
      this.heat.set(this.thermalPref);
      this.hud?.show(true);
    }
    const p = g.plane();
    // the input block
    this.input(dt, realDt, g);
    // engines / the long fall / the crash
    this.health(dt, realDt, g);
    // where the crosshair is (ABSOLUTE ground point → LOCAL y, ray, lead)
    this.aimUpdate(dt, realDt, g);
    // the camera
    if (p) this.camera(realDt, g);
    // agent fire
    this.agentStep(dt);
    // HUD, thermal, threats, sound
    this.heat.update(dt, realDt, _v.set(g.cx - ctx.origin.offset.x, g.gC, g.cz - ctx.origin.offset.z), this.lens.fov || 40);
    this.threat.update(dt, g);
    const cur = ctx.weapons?.current;
    const firing = !!cur && cur.id === 'gyre.gatling' && this.gatlingFiring > 0;
    this.gatlingFiring = Math.max(0, this.gatlingFiring - realDt);
    this.sound.update(realDt, this.view === 'sensor' || this.view === 'wing', firing);
    this.hudUpdate(realDt, g);
  }

  private input(dt: number, realDt: number, g: Gunship): void {
    const ctx = this.ctx;
    const inp = ctx.input;
    const st = inp.state;
    if (g.phase === 'orbit') {
      if (Math.abs(st.moveY) > 0.05) g.altT = THREE.MathUtils.clamp(g.altT + st.moveY * GCFG.altInput * realDt, GCFG.altMin, GCFG.altMax);
      if (Math.abs(st.moveX) > 0.05) g.rT = THREE.MathUtils.clamp(g.rT + st.moveX * GCFG.rInput * realDt, GCFG.rMin, GCFG.rMax);
    }
    // crosshair: look deltas move the ground point (metres per pixel at the slant range), sensor view only
    if (this.view === 'sensor') {
      const lx = st.lookX || 0, ly = st.lookY || 0;
      if (lx || ly) {
        const cam = ctx.engine.camera;
        const H = (ctx.engine.renderer.domElement as HTMLCanvasElement).clientHeight || 720;
        const mpp = (Math.max(300, this.lastSlant) * 2 * Math.tan(((this.lens.fov || 40) * DEG) / 2)) / H;
        _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
        _r.y = 0;
        _r.normalize();
        _f.set(0, 0, -1).applyQuaternion(cam.quaternion);
        _f.y = 0;
        if (_f.lengthSq() < 1e-4) _f.set(-_r.z, 0, _r.x);
        _f.normalize();
        const k = mpp * 0.8;
        const dx = (_r.x * lx - _f.x * ly) * k, dz = (_r.z * lx - _f.z * ly) * k;
        if (this.lk) {
          this.lockOffX += dx;
          this.lockOffZ += dz;
        } else {
          this.aimAX += dx;
          this.aimAZ += dz;
        }
        this.aimGroundT = 0;
      }
    }
    // the crosshair roams ±roamDeg around the orbit centre
    const lim = Math.max(200, this.lastSlant * Math.tan(GCFG.roamDeg * DEG));
    if (!this.lk) {
      const ox = this.aimAX - g.cx, oz = this.aimAZ - g.cz;
      const d = len2(ox, oz);
      if (d > lim) {
        this.aimAX = g.cx + (ox * lim) / d;
        this.aimAZ = g.cz + (oz * lim) / d;
      }
    } else {
      const d = len2(this.lockOffX, this.lockOffZ);
      if (d > lim) {
        this.lockOffX *= lim / d;
        this.lockOffZ *= lim / d;
      }
    }
    // Space / pad UP (generic `up`): re-centre on the crosshair
    const up = (st.up || 0) > 0.5;
    if (up && !this.upPrev) this.toast(this.recentre(), 1200);
    this.upPrev = up;
    if (inp.pressed('gyre.thermal')) {
      const next: ThermalMode = this.heat.mode === 'off' ? 'white' : this.heat.mode === 'white' ? 'black' : 'off';
      this.toast(this.thermal_(next), 1100);
    }
    if (inp.pressed('gyre.lock')) this.toast(this.lockHere(), 1600);
    if (inp.pressed('gyre.flares')) this.toast(this.threat.flares(g), 1400);
    // ALT (RMB / I / pad ALT / phone ALT): the next zoom step
    const W = ctx.weapons as unknown as Weapons | undefined;
    const alt = !!W?.altHeld?.();
    if (alt && !this.altPrev && this.view === 'sensor') {
      this.zoom = (this.zoom + 1) % 4;
      this.toast(`🔭 ${ZOOM_LABEL[this.zoom]}`, 700);
    }
    this.altPrev = alt;
    zoomText.v = `ZOOM ${ZOOM_LABEL[(this.zoom + 1) % 4]}`;
    // C (core camera key): the rig cycles its own mode → our next view
    const rm = ctx.cameraRig.mode;
    if (rm !== this.rigMode) {
      const user = (m: string) => m === 'chase' || m === 'hood' || m === 'orbit';
      const step = user(rm) && user(this.rigMode);
      this.rigMode = rm;
      if (step) {
        const v = VIEWS[(VIEWS.indexOf(this.view) + 1) % VIEWS.length];
        this.toast(this.setView(v), 1000);
      }
    }
    void dt;
  }

  private health(dt: number, realDt: number, g: Gunship): void {
    const ctx = this.ctx;
    const p = g.plane();
    // slow-mo of the long fall: 6 s of real time
    if (this.fallRealT >= 0) {
      this.fallRealT += realDt;
      if (this.fallRealT > GCFG.fallSlowS) {
        this.fallRealT = -1;
        ctx.game.holdTimeScale('gyre.fall', null);
      }
    }
    if ((this.engT -= dt) <= 0 && p && !p.hit) {
      this.engT = 0.5;
      const n = g.countEnginesOut();
      if (n > g.engOut) {
        g.engOut = n;
        if (n === 1 && g.phase === 'orbit') this.toast('🔥 ENGINE OUT · losing 100 m a minute', 2200);
      }
      if (n >= 2 && g.phase === 'orbit') this.startFall(g);
    }
    // shot down for good (a structural break / S09 warhead): no control any more
    if (p && p.hit && g.phase !== 'down') {
      g.phase = 'down';
      this.downT = 0;
      if (this.view === 'sensor') this.toast(this.setView('ground'), 1200);
    }
    if (g.phase === 'fall' && p && g.agl() < GCFG.fallKeepGunsAgl) {
      g.release();
      this.downT = 0;
      this.ctx.weapons?.trigger(false);
      this.setView('ground');
    }
    if (g.phase === 'down') {
      if (this.downT >= 0) this.downT += realDt;
      let low = false;
      if (p) {
        try {
          const gy = ctx.world.groundHeightAt(p.pos.x, p.pos.z);
          low = p.pos.y - (Number.isFinite(gy) ? gy : 0) < 14;
        } catch {
          low = false;
        }
      }
      const hit = !p || p.down || low || this.downT > 40;
      if (hit && this.downT >= 0 && this.downT < 1e5) {
        const at = p ? p.pos : this.focusV;
        ctx.fx.blast?.({ position: at, radius: 40, tier: 'huge', source: 'gyre.crash', impulse: 25 });
        ctx.events.emit('gyre.fall', { phase: 'impact', position: at });
        this.toast('💥 The gunship is down · R = a fresh one at the same orbit', 4000);
        this.downT = 1e5; // done
        ctx.game.holdTimeScale('gyre.fall', null);
      }
    }
  }

  private aimUpdate(dt: number, realDt: number, g: Gunship): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const L = this.lk;
    if (L) {
      // the pylon lock: the orbit centre follows it (led by its velocity), the crosshair rides it
      let alive = true;
      let x = 0, y = 0, z = 0;
      if (L.t) {
        alive = L.t.alive();
        L.t.refresh?.();
        x = L.t.pos.x;
        y = L.t.pos.y;
        z = L.t.pos.z;
      } else if (L.body) {
        try {
          alive = ctx.physics.world.bodies.contains(L.body.handle);
          if (alive) {
            const t = L.body.translation(_t);
            x = t.x;
            y = t.y;
            z = t.z;
          }
        } catch {
          alive = false;
        }
      }
      if (!alive) {
        this.lk = null;
        this.toast('⌖ lock lost', 1000);
      } else {
        const ax = x + o.x, az = z + o.z;
        if (!L.first && dt > 1e-4) {
          const k = Math.min(1, realDt * 2);
          L.vx += ((ax - L.ax) / dt - L.vx) * k;
          L.vz += ((az - L.az) / dt - L.vz) * k;
        }
        L.first = false;
        L.ax = ax;
        L.az = az;
        L.y = y;
        g.setCentre(ax + L.vx * 4, az + L.vz * 4);
        this.aimAX = ax + this.lockOffX;
        this.aimAZ = az + this.lockOffZ;
        this.aimY = y;
        this.aimGroundT = 1; // the lock gives the height
      }
    }
    if ((this.aimGroundT -= realDt) <= 0) {
      this.aimGroundT = 0.1;
      try {
        const h = ctx.world.groundHeightAt(this.aimAX - o.x, this.aimAZ - o.z);
        this.aimY = Number.isFinite(h) ? Math.max(h, 0) : 0;
      } catch {
        this.aimY = 0;
      }
    }
    // the sensor ray (15 Hz): what is under the crosshair, and the lead
    const p = g.plane();
    if (!p) return;
    g.worldOf(g.turret, _w);
    _v.set(this.aimAX - o.x, this.aimY, this.aimAZ - o.z);
    this.lastSlant = _w.distanceTo(_v);
    this.focusV.lerp(_v, Math.min(1, realDt * 2));
    if (this.focusV.distanceToSquared(_v) > 4e6) this.focusV.copy(_v);
    if ((this.rayT -= realDt) <= 0) {
      this.rayT = 0.1;
      this.hitOk = false;
      this.hitBody = null;
      this.hitLabel = '';
      this.hitPt.copy(_v);
      const w = ctx.weapons;
      if (w) {
        _f.copy(_v).sub(_w);
        const len = _f.length();
        _f.multiplyScalar(1 / Math.max(1, len));
        const h = w.hitscan(_w, _f, len + 400, p.tracked.body ?? null);
        if (h && h.collider >= 0) {
          this.hitOk = true;
          this.hitPt.copy(h.point);
          this.hitBody = h.body;
          const k = h.tag?.kind ?? '';
          this.hitLabel = k === 'parkedCar' || k === 'player' || k === 'wreck' ? 'VEHICLE' : k === 'npc' ? 'PERSON' : k === 'plane' ? 'PLANE' : k === 'staticProp' || k === 'prop' ? 'OBJECT' : k === 'misc' ? 'TARGET' : '';
        }
      }
    }
    // aim = the ray hit (roof tops, a car) or the ground point; lead = the lock's / the hit body's velocity
    g.aim.copy(this.lk || !this.hitOk ? _v : this.hitPt);
    g.aimOk = true;
    if (this.lk) g.aimVel.set(this.lk.vx, 0, this.lk.vz);
    else if (this.hitBody && !this.hitBody.isFixed()) {
      try {
        const lv = this.hitBody.linvel(_t);
        g.aimVel.set(lv.x, lv.y * 0.5, lv.z);
      } catch {
        g.aimVel.set(0, 0, 0);
      }
    } else g.aimVel.set(0, 0, 0);
  }

  private camera(realDt: number, g: Gunship): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    const p = g.plane();
    if (!p) return;
    const root = p.visual.root;
    root.updateMatrixWorld();
    this.swayT += realDt;
    if (this.view === 'sensor') {
      g.worldOf(g.turret, _w);
      _w.y -= 1.0;
      cam.position.copy(_w);
      const o = ctx.origin.offset;
      _v.set(this.aimAX - o.x, this.lk ? this.lk.y : this.aimY, this.aimAZ - o.z);
      _m.lookAt(_w, _v, _up);
      cam.quaternion.setFromRotationMatrix(_m);
      // stabilised: no roll, a 0.4 Hz sway of 0.03° for life
      const s = 0.03 * DEG;
      cam.rotateX(Math.sin(this.swayT * 2.51) * s);
      cam.rotateY(Math.cos(this.swayT * 1.9) * s);
      const fov = GCFG.zoom[this.zoom] ?? 40;
      this.setLens(fov, Math.min(CONFIG.camera.planeFar, this.lastSlant * 1.8 + 2500), 1);
    } else if (this.view === 'outside') {
      this.chase.update(realDt, root, 130, 26, 0, 52, Math.max(0, g.agl()));
      this.lens.fov = 0;
    } else if (this.view === 'wing') {
      g.worldOf(WING_EYE, _w);
      g.worldOf(WING_LOOK, _v);
      cam.position.copy(_w);
      _r.set(0, 1, 0).applyQuaternion(root.quaternion);
      _m.lookAt(_w, _v, _r);
      cam.quaternion.setFromRotationMatrix(_m);
      this.setLens(62, Math.min(CONFIG.camera.planeFar, this.lastSlant * 1.8 + 2500), 0.5);
    } else {
      if (this.groundEye.lengthSq() === 0) this.pickGroundEye();
      cam.position.copy(this.groundEye);
      _m.lookAt(this.groundEye, p.pos, _up);
      _q.setFromRotationMatrix(_m);
      cam.quaternion.slerp(_q, Math.min(1, realDt * 8));
      const d = this.groundEye.distanceTo(p.pos);
      const fov = THREE.MathUtils.clamp((2 * Math.atan(70 / Math.max(1, d))) / DEG, 6, 55);
      this.setLens(fov, Math.min(CONFIG.camera.planeFar, d * 2 + 2500), 0.5);
    }
  }

  private setLens(fov: number, far: number, near: number): void {
    const cam = this.ctx.engine.camera;
    const L = this.lens;
    if (Math.abs(L.fov - fov) > 1e-3 || Math.abs(L.far - far) > far * 0.02 || L.near !== near || cam.fov !== fov) {
      L.fov = fov;
      L.far = far;
      L.near = near;
      cam.fov = fov;
      cam.far = far;
      cam.near = near;
      cam.updateProjectionMatrix();
    }
  }

  /** A round left gun `gun` of gunship s: brass, sound, the event. */
  private shot(s: Gunship, gun: number, muzzle: THREE.Vector3, dir: THREE.Vector3): void {
    const p = s.plane();
    const b = this.brass;
    if (p && b && (gun !== 0 || (s.stepN & 1) === 0)) {
      // out of the port's ejector, down and back
      const y = s.yaw;
      const lx = Math.cos(y), lz = -Math.sin(y);
      const kick = 3 + Math.random() * 2;
      b.emit(muzzle.x - lx * 1.2, muzzle.y - 0.4, muzzle.z - lz * 1.2, p.vel.x + lx * kick * 0.4 + (Math.random() - 0.5), p.vel.y - 2 - Math.random() * 2, p.vel.z + lz * kick * 0.4 + (Math.random() - 0.5), gun === 0 ? 0.11 : gun === 1 ? 0.17 : 0.38, s.gU);
    }
    const mine = s === this.player;
    if (mine) {
      if (gun === 0) this.gatlingFiring = 0.1;
      else this.sound.shot(gun === 2 ? 2 : 1);
      this.countAgentShot(gun);
      if (gun === 2) this.ctx.cameraRig.shake(0.12, 0.25);
    }
    this.ctx.events.emit('gyre.fired', { gun: GUNS[gun], position: muzzle, ai: !mine });
    void dir;
  }

  /** Muzzle flashes of every gunship: sprites in X01's tracer batch (0 draw calls of our own). */
  private renderFlashes(t: { sprite(x: number, y: number, z: number, size: number, r: number, g: number, b: number, rot?: number): void }): void {
    for (let n = -1; n < this.ais.length; n++) {
      const g = n < 0 ? this.player : this.ais[n];
      if (!g) continue;
      const p = g.plane();
      if (!p || p.hit) continue;
      for (let k = 0; k < 3; k++) {
        const age = g.clock - g.flashT[k];
        const life = k === 0 ? 0.05 : k === 1 ? 0.09 : 0.16;
        if (age < 0 || age > life) continue;
        g.worldOf(g.ports[k], _w);
        const f = 1 - age / life;
        const size = (k === 0 ? 2.2 : k === 1 ? 3.6 : 7) * (0.6 + 0.4 * f);
        t.sprite(_w.x, _w.y, _w.z, size, 1, 0.82 * f + 0.1, 0.45 * f, (g.stepN * 1.7) % 6.28);
      }
    }
  }

  private agentStep(dt: number): void {
    const a = this.agentFire;
    const w = this.ctx.weapons;
    if (!a || !w) return;
    const o = this.ctx.origin.offset;
    if (a.target && a.target.alive()) {
      a.target.refresh?.();
      this.aimAX = a.target.pos.x + o.x;
      this.aimAZ = a.target.pos.z + o.z;
    }
    const cur = w.current;
    if (!cur || gunIndex(cur.id) !== a.gun) w.select(GUN_ID[GUNS[a.gun]]);
    if (a.seconds) a.left -= dt;
    w.trigger(true);
    if (a.left <= 0) {
      w.trigger(false);
      this.agentFire = null;
    }
  }

  /** Count agent rounds (non-gatling) from the fired event. */
  countAgentShot(gun: number): void {
    const a = this.agentFire;
    if (a && !a.seconds && a.gun === gun) {
      a.left--;
      if (a.left <= 0) {
        this.ctx.weapons?.trigger(false);
        this.agentFire = null;
      }
    }
  }

  private hudUpdate(realDt: number, g: Gunship): void {
    const hud = this.hud;
    if (!hud) return;
    const ctx = this.ctx;
    const sensor = this.view === 'sensor' && g.phase !== 'down';
    ctx.ui.setReticle({ kind: sensor ? 'cross' : 'none' });
    const w = ctx.weapons;
    const cur = w?.current;
    const gi = cur ? gunIndex(cur.id) : -1;
    const slot = w?.loadout?.slots[w.loadout.current];
    const cam = ctx.engine.camera;
    const el = ctx.engine.renderer.domElement as HTMLCanvasElement;
    const W = el.clientWidth || innerWidth, H = el.clientHeight || innerHeight;
    _f.set(0, 0, -1).applyQuaternion(cam.quaternion);
    const heading = Math.atan2(_f.x, -_f.z);
    let box: HudData['box'] = null;
    const L = this.lk;
    if (L || this.hitLabel) {
      if (L) _v.set(L.ax - ctx.origin.offset.x, L.y + 1, L.az - ctx.origin.offset.z);
      else _v.copy(this.hitPt);
      _v.project(cam);
      if (_v.z < 1 && Math.abs(_v.x) < 1 && Math.abs(_v.y) < 1) box = { x: (_v.x * 0.5 + 0.5) * W, y: (-_v.y * 0.5 + 0.5) * H, label: L ? `⌖ ${L.name}` : this.hitLabel, lock: !!L };
    }
    const next = g.nextImpact();
    const total = g.tof[2] || 8;
    const d: HudData = {
      gun: gi >= 0 ? `${GUN_LABEL[GUNS[gi]]} ${cur!.name.replace(/^\d+ mm /, '').toUpperCase()}` : '—',
      rounds: slot ? (slot.reloadT > 0 ? `RELOAD ${slot.reloadT.toFixed(1)}` : `${slot.ammo}/${slot.def.mag}`) : '',
      tof: gi >= 0 ? g.tof[gi] : 0,
      slant: this.lastSlant,
      alt: g.alt - g.sink,
      r: g.r,
      thermal: this.heat.mode === 'off' ? 'TV' : this.heat.mode === 'white' ? 'WHT' : 'BHT',
      zoom: ZOOM_LABEL[this.zoom],
      lock: L ? L.name : '',
      flares: this.threat.flaresLeft,
      engines: g.engOut,
      phase: g.phase,
      shells: g.shellsInFlight(),
      ring: next >= 0 ? Math.min(1, next / Math.max(0.1, total)) : -1,
      ringS: next,
      north: -heading,
      box,
    };
    hud.update(realDt, d, sensor);
    const touch = ctx.quality.isMobile;
    if (!touch && hud.orbit.classList.contains('on') && !sensor) hud.orbit.classList.remove('on');
  }

  // ───────────────────────────── AI gunships ─────────────────────────────
  private updateAis(dt: number): void {
    if (!this.ais.length) return;
    const ctx = this.ctx;
    const w = ctx.weapons;
    this.aiBrainT -= dt;
    const brain = this.aiBrainT <= 0;
    if (brain) this.aiBrainT = 0.5;
    const o = ctx.origin.offset;
    for (let i = this.ais.length - 1; i >= 0; i--) {
      const g = this.ais[i];
      const p = g.plane();
      if (!p) {
        GUNSHIPS.delete(g.host.id);
        this.ais.splice(i, 1);
        continue;
      }
      if (p.hit) {
        if (g.phase !== 'down') {
          g.phase = 'down';
          ctx.events.emit('toast', { text: '💥 Gunship down!', ms: 1800 });
        }
        continue;
      }
      if (brain) {
        const n = g.countEnginesOut();
        if (n > g.engOut) g.engOut = n;
        if (n >= 2 && g.phase === 'orbit') g.startFall();
        if (g.phase === 'fall' && g.agl() < GCFG.fallKeepGunsAgl) g.release();
        this.aiPick(g);
      }
      if (!w || !g.aimOk || g.phase === 'down') continue;
      // fire the gun the target calls for
      const gi = g.aiGun;
      g.cool[gi] -= dt;
      if (g.cool[gi] > 0) continue;
      const def = weaponDef(GUN_ID[GUNS[gi]]);
      if (!def) continue;
      if (gi === 0) {
        g.cool[0] = 1 / 12; // AI bursts at a third of the rate (the pool is shared)
        g.fire(0, def);
      } else if (gi === 1) {
        g.cool[1] = g.clip % 4 === 3 ? 1.4 : 1 / GCFG.cannonRate;
        g.clip++;
        g.fire(1, def);
      } else {
        g.cool[2] = GCFG.howitzerReload * 1.4;
        g.fire(2, def);
      }
    }
    void o;
  }

  /** 2 Hz: moving cars > people > parked cars > buildings near the centre; the gun the target calls for. */
  private aiPick(g: Gunship): void {
    const w = this.ctx.weapons;
    if (!w) return;
    const o = this.ctx.origin.offset;
    const c = _v.set(g.cx - o.x, g.gC, g.cz - o.z);
    w.targets(c, 700, _list);
    let best: WeaponTarget | null = null, bs = -Infinity;
    for (const t of _list) {
      if (!t.alive() || t.key === 'player' || t.key.startsWith('gyre') || t.key.startsWith('flare')) continue;
      let s: number;
      const moving = t.vel.lengthSq() > 9;
      if (t.kind === 'car' || t.kind === 'truck') s = moving ? 40 : 20;
      else if (t.kind === 'person' || t.kind === 'animal') s = 30;
      else if (t.kind === 'plane') {
        const sp = t.skyId !== undefined ? this.ctx.skyTraffic?.byId(t.skyId) : null;
        if (sp && !sp.hit && sp.pos.y - g.gC > 30) continue; // planes on the ground only
        s = 25;
      } else if (t.kind === 'building' || t.kind === 'structure') s = 8;
      else continue;
      s -= Math.sqrt((t.pos.x - c.x) ** 2 + (t.pos.z - c.z) ** 2) / 60 + Math.random() * 6;
      if (s > bs) {
        bs = s;
        best = t;
      }
    }
    _list.length = 0;
    if (!best) {
      g.aimOk = false;
      return;
    }
    g.aim.copy(best.pos);
    g.aimVel.copy(best.vel);
    g.aimOk = true;
    g.aiGun = best.kind === 'building' || best.kind === 'structure' ? 2 : (best.kind === 'car' || best.kind === 'truck') && best.vel.lengthSq() > 9 ? 0 : 1;
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.player?.remove();
    for (const a of this.ais) a.remove();
    this.ais.length = 0;
    GUNSHIPS.clear();
    this.heat.dispose();
    this.brass?.dispose();
    this.hud?.dispose();
    this.sound.dispose();
    this.ctx.game.holdTimeScale('gyre.fall', null);
  }
}
