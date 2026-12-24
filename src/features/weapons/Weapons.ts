import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { CONFIG } from '../../config';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { BlastTier } from '../../fx/blast/types';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import { steer, type GuidanceCfg } from '../../missiles/guidance';
import { WCFG } from './config';
import { STARTER_WEAPONS } from './defs/starter';
import { blastFx, damageCore, explosionScale, missileSystem } from './compat';
import { Hitscan } from './Hitscan';
import { carHostProvider, footHostProvider, planeHostProvider } from './hosts';
import { WeaponInput } from './input';
import { Models } from './Models';
import {
  F_BOUNCED, F_STUCK, F_TRACER, PK, PK_BALLISTIC, PK_DROPPED, PK_HITSCAN, PK_HOMING, PK_ROCKET, PK_THROWN, Projectiles,
} from './Projectiles';
import { addWeapon, weaponAt, weaponDef, weaponDefs, weaponIndex, weaponsFor } from './registry';
import { WeaponSound } from './Sound';
import { buildingSource, parkedSource, playerSource, skySource } from './targets';
import { Tracers } from './Tracers';
import { Trails } from './Trails';
import { WeaponHud } from './Hud';
import { Lock } from './Lock';
import { WeaponWheel } from './Wheel';

import type {
  DamageRequest, FlightStep, GunHook, HitResult, HostKind, IWeapons, Loadout, LockState, ProjectileSpawn, SlotState, StickInfo,
  TargetSource, WeaponDef, WeaponHost, WeaponTarget,
} from './types';
import { len2, len3 } from '../../core/math';

const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _muz = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _hv = new THREE.Vector3();
const _p = new THREE.Vector3();
const _n = new THREE.Vector3();
const _d = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _col = new THREE.Color();
/** Reused Rapier getter targets (no target = a new object per call); read at once, never kept across calls. */
const _rt: RAPIER_T.Vector = { x: 0, y: 0, z: 0 };
const _rr: RAPIER_T.Rotation = { x: 0, y: 0, z: 0, w: 1 };
const GUIDE: GuidanceCfg = { terminal: 45, turnRate: 2.4, closeTurn: 5, closeRange: 600, lead: 0.9, minSpeed: 60 };
const FX_FIREBALL: Record<string, number> = { sparks: 0, none: 0, small: 3.2, medium: 5, big: 8.5, huge: 18 };
const WARHEAD: Record<string, 'small' | 'medium' | 'big' | 'nuke'> = { sparks: 'small', none: 'small', small: 'small', medium: 'medium', big: 'big', huge: 'big' };
/** F01 tier pinned per hit fx class (the damage radius alone would read a 7 m rocket as 'small': no shader fireball). */
const FX_BLAST_TIER: Record<string, BlastTier> = { sparks: 'small', none: 'small', small: 'small', medium: 'medium', big: 'medium', huge: 'huge' };
/** G09's explosion slider moves the fireball across F01's tier gaps (midpoints of small|medium and medium|huge R). */
const TIER_UP_R = 19.5;
const TIER_DOWN_R = 5;

interface Beam { obj: THREE.Object3D | null; lx: number; ly: number; lz: number; ex: number; ey: number; ez: number; until: number; color: number; hit: boolean }
/** `known` = every weapon id that existed when that loadout was saved: weapons added later (X02…) join old saves. */
interface SavedWeapons extends Record<string, unknown> { v: number; loadouts: Record<string, { ids: string[]; current: string; known?: string[] }> }
/** The X01 starter ids (saves older than `known`: every weapon not in this list is new to them). */
const STARTER_IDS = new Set(STARTER_WEAPONS.map((d) => d.id));

interface Flash { obj: THREE.Object3D | null; lx: number; ly: number; lz: number; dx: number; dy: number; dz: number; t0: number; size: number; color: number }

/**
 * X01 · WEAPON SYSTEM (`ctx.weapons`). Whatever the player controls has a loadout; FIRE / ALT / cycle / wheel act on
 * the current weapon; projectiles live in one pooled SoA buffer; every hit goes through `damage()` (D01 when
 * present, fallbacks before). Rendering: tracers + flames 1 draw call, one instanced mesh per model, smoke ribbons
 * 1 draw call. See docs/part4/X01.md.
 */
/** Y01: a system borrowing the weapon controls (Weapons.lend). */
export interface WeaponLender {
  owner: string;
  fire: string;
  alt: string;
  altIcon?: string;
  weapon: string;
  weaponIcon?: string;
  onCycle?(dir: number): void;
}

export class Weapons implements IWeapons {
  readonly name = 'weapons';
  host: WeaponHost | null = null;
  loadout: Loadout | null = null;
  readonly lock: LockState = { target: null, progress: 0, locked: false, tone: 'none' };
  readonly input: WeaponInput;
  readonly hs: Hitscan;
  readonly sound: WeaponSound;
  pool: Projectiles | null = null;
  tracers: Tracers | null = null;
  models: Models | null = null;
  trails: Trails | null = null;
  /** Game-time clock (s). */
  clock = 0;
  /** Aim (LOCAL): where the shots converge, valid after the first update. */
  readonly aimPoint = new THREE.Vector3();
  readonly aimOrigin = new THREE.Vector3();
  readonly aimDir = new THREE.Vector3(0, 0, 1);
  aimDist = 0;
  /** Screen-space crosshair (CSS px) and whether it is on screen. */
  readonly cross = { x: 0, y: 0, on: false };
  /** Agent / autopilot aim override. */
  override: WeaponTarget | THREE.Vector3 | null = null;
  /** P03 gunsight: the cannon's lead point (LOCAL) this frame, or null. Boresight aim within assistDeg of it fires at it. */
  assist: THREE.Vector3 | null = null;
  assistDeg = 2.5;
  /** The aim point IS the assist (lead) point this frame: fireDef adds no lead of its own. */
  aimAssisted = false;
  /** Hold state from the UI (touch) and the agent. */
  uiFire = false;
  uiAlt = false;
  agentFireT = 0;
  agentAltT = 0;
  agentTaps = 0;
  switchT = 0;
  overheatT = 0;
  chargeT = 0;
  zoomK = 0;
  /** Total shots fired (tracer cadence, stats). */
  shots = 0;
  /** P03: the projectile spawned last (pool index, -1 none) and its sequence number. */
  lastSpawned = -1;
  lastSeq = -1;
  hits = 0;
  lastHitT = -9;
  /** Lock-on (Slice B) drives these. */
  lockSystem: Lock | null = null;
  hud: WeaponHud | null = null;
  wheel: WeaponWheel | null = null;
  /** X02: your homing projectiles flying at the current lock target right now (HUD: the box flashes white). */
  lockInFlight = 0;
  /** X02 tap-to-lock (phone): the best lock candidate while ALT is up (HUD draws a dim box; a tap locks it). */
  lockHint: WeaponTarget | null = null;
  /** X02: the flight-hook step object (reused). */
  private fstep: FlightStep = {
    i: -1, seq: -1, t: 0, dt: 0, pos: new THREE.Vector3(), dir: new THREE.Vector3(), speed: 0, inherit: new THREE.Vector3(),
    target: null, host: null, guide: true, detonate: false,
  };

  private providers = new Map<string, () => WeaponHost | null>();
  private sources: TargetSource[] = [];
  private loadouts = new Map<HostKind, Loadout>();
  private fireLatch = 0;
  private altLatch = 0;
  private altReleaseLatch = 0;
  private fireHeldPrev = false;
  private altHeldPrev = false;
  private pendingShots = 0;
  private pendingGap = 0;
  private pendingT = 0;
  private chordT = 0;
  private chordCool = 0;
  private chordQueue: number[] = [];
  private chordNextT = 0;
  private fireDownT = -9;
  private altDownT = -9;
  private castCursor = 0;
  private flashes: Flash[] = [];
  private flashHead = 0;
  private fixedDt = 1 / 60;
  private alpha = 0;
  /** X07: the render interpolation alpha of this frame (render hooks interpolate their own bodies). */
  get frameAlpha(): number {
    return this.alpha;
  }
  private lastFovWritten = -1;
  private rigFov = 60;
  private skyHp = new Map<string, number>();
  private offs: (() => void)[] = [];
  private inited = false;
  private tmpTargets: WeaponTarget[] = [];
  private stickyQueue: number[] = [];
  private stickyNextT = 0;
  /** Continuous beams (laser): one record per mount slot, drawn until `until`. */
  private beams: Beam[] = [];
  private beamLevel = 0;
  private beamFireT = 0;
  private overkillT = -99;
  private store: { readonly data: SavedWeapons; update(fn: (d: SavedWeapons) => void): void } | null = null;
  /** X04 throwables: seconds FIRE has been held for the throw in progress (-1 = none). */
  private throwT = -1;
  /** X04: the reused onStick payload. */
  private stickInfo: StickInfo = {
    def: STARTER_WEAPONS[0], host: null, point: new THREE.Vector3(), normal: new THREE.Vector3(), dir: new THREE.Vector3(),
    velocity: new THREE.Vector3(), body: null, collider: -1, t: 0,
  };
  /** X04: the counter string last written to the phone WEAPON button. */
  private btnCount: string | null = null;
  /** X03 GunCore (src/features/guns): fires the hitscan guns, owns the bullet impact look (null = X01's own path). */
  guns: GunHook | null = null;
  /** X03: the slot that overheated (locked until overheatT ends AND its barrel cooled to WCFG.overheatResume). */
  private hotSlot: SlotState | null = null;
  /** X03: game time of the last shot (heavy guns slow the walker while firing). */
  private lastShotT = -9;
  /** X03: the weapon a host starts with (fresh loadout, or the weapon just joined an old save). */
  private preferred = new Map<HostKind, string>();

  constructor(private ctx: GameContext) {
    for (const d of STARTER_WEAPONS) addWeapon(d);
    this.input = new WeaponInput(ctx, (d) => {
      if (this.wheel?.open) this.wheel.flip(d);
      else if (!this.wheelHook(d)) this.select(d > 0 ? 'next' : 'prev');
    });
    this.hs = new Hitscan(ctx);
    this.sound = new WeaponSound(ctx);
    this.registerHostProvider('car', carHostProvider(ctx));
    this.registerHostProvider('plane', planeHostProvider(ctx));
    this.registerHostProvider('foot', footHostProvider(ctx));
    this.registerTargetSource(skySource(ctx));
    this.registerTargetSource(parkedSource(ctx));
    this.registerTargetSource(buildingSource(ctx));
    this.registerTargetSource(playerSource(ctx));
    const inp = this.input;
    // T1 hook (U01): `when` = only while armed, so unarmed FIRE / ALT / left drag get their core meaning back
    // Y01: a lender (the car cannon) keeps FIRE / ALT / WEAPON live while it borrows them
    const armed = () => this.armed || this.lender !== null;
    // T8 hook (H06): Kestrel's fists in a plane cabin (no weapon host there): FIRE stays live, H06 reads its held state
    const fireLive = () => this.armed || this.lender !== null || ctx.features.heroCabin?.fists === true;
    inp.registerAction('weapon.fire', { label: 'Fire', keys: ['Mouse0', 'KeyJ'], pad: ['FIRE'], touch: 'fire', modes: 'all', kind: 'hold', when: fireLive });
    inp.registerAction('weapon.alt', { label: 'Alt fire (aim / lock / charge / detonate)', keys: ['Mouse2', 'KeyI'], pad: ['ALT'], touch: 'alt', modes: 'all', kind: 'hold', when: armed });
    inp.registerAction('weapon.next', { label: 'Next weapon (also mouse wheel)', keys: ['BracketRight'], modes: 'all' });
    inp.registerAction('weapon.prev', { label: 'Previous weapon (also mouse wheel)', keys: ['BracketLeft'], modes: 'all' });
    inp.registerAction('weapon.wheel', { label: 'Weapon wheel (hold)', keys: ['KeyZ'], pad: ['WHEEL'], touch: 'weapon', modes: 'all', kind: 'hold', when: armed });
    // phone: FIRE (hold = auto), ALT above it, the WEAPON chip beside FIRE (tap = next, long-press = wheel)
    const ui = ctx.ui;
    this.btnFire = ui.addButton({
      id: 'weapon.fire', slot: 'fire', label: 'FIRE', icon: '✸', modes: 'all', action: 'weapon.fire', touchOnly: true,
      visible: () => this.armed || this.lender !== null, progress: () => (this.lender ? -1 : this.fireProgress()),
    });
    this.btnAlt = ui.addButton({
      id: 'weapon.alt', slot: 'alt', label: 'AIM', icon: '◎', modes: 'all', action: 'weapon.alt', touchOnly: true,
      visible: () => (this.armed && (this.current?.alt ?? 'none') !== 'none') || this.lender !== null, active: () => !this.lender && this.lock.locked,
      progress: () => (this.lock.target && !this.lock.locked ? this.lock.progress : -1),
    });
    this.btnWpn = ui.addButton({
      id: 'weapon.weapon', slot: 'weapon', label: 'Weapon', icon: '🔫', modes: 'all', touchOnly: true, longPressMs: WCFG.longPressMs,
      visible: () => this.armed || this.lender !== null,
      onPress: () => (this.lender ? this.lender.onCycle?.(1) : this.cycle(1, 'touch')),
      onLongPress: () => (this.lender ? this.lender.onCycle?.(-1) : this.wheel?.openTouch(this.btnWpn?.el ?? null)),
    });
  }

  private btnFire: HudButtonHandle | null = null;
  private btnAlt: HudButtonHandle | null = null;
  private btnWpn: HudButtonHandle | null = null;
  private btnDef: WeaponDef | null = null;
  /** Y01: who borrows the weapon controls now (null = the weapons own them). */
  private lender: WeaponLender | null = null;

  /**
   * Y01: another system borrows the weapon controls (the car cannon while you are loaded): `weapon.fire` / `weapon.alt`
   * / `weapon.wheel` stay live (read them with ctx.input) and the phone FIRE / ALT / WEAPON buttons show its labels;
   * the weapons hold fire, hide their HUD and leave the presses alone; the WEAPON chip tap calls onCycle(1) (long press
   * onCycle(-1)). null = hand them back (only the current lender's owner may).
   */
  lend(l: WeaponLender | null, owner?: string): void {
    if (!l && this.lender && owner && this.lender.owner !== owner) return;
    this.lender = l;
    this.btnDef = null;
    this.btnCount = null;
    this.btnAltText = null;
    if (l) {
      this.btnFire?.setLabel(l.fire);
      this.btnAlt?.setLabel(l.alt);
      if (l.altIcon) this.btnAlt?.setIcon(l.altIcon);
      this.btnWpn?.setLabel(l.weapon);
      if (l.weaponIcon) this.btnWpn?.setIcon(l.weaponIcon);
    } else {
      this.btnFire?.setLabel('FIRE');
      this.syncButtons();
    }
  }

  /** Y01: relabel the borrowed buttons (ammo / arc changed). */
  lendLabels(fire: string, alt: string, weapon: string, weaponIcon?: string): void {
    if (!this.lender) return;
    this.btnFire?.setLabel(fire);
    this.btnAlt?.setLabel(alt);
    this.btnWpn?.setLabel(weapon);
    if (weaponIcon) this.btnWpn?.setIcon(weaponIcon);
  }

  get lent(): string | null {
    return this.lender?.owner ?? null;
  }

  /** FIRE ring: reload progress, else heat (overheat = full), else hidden. */
  private fireProgress(): number {
    const s = this.slot;
    if (!s) return -1;
    // X04: a throw being held fills the ring (release = throw)
    const tc = this.throwCharge;
    if (tc >= 0) return tc;
    // X07: a weapon's own charge (the gravity gun's charged throw)
    const own = s.def.progress ? s.def.progress() : -1;
    if (own >= 0) return own;
    // X02 tube racks: the ring = rounds ready + the tube reloading now
    if (s.def.reloadEach) return s.ammo >= s.def.mag ? -1 : Math.min(1, (s.ammo + (s.reloadT > 0 ? 1 - s.reloadT / Math.max(0.01, s.def.reloadS) : 0)) / Math.max(1, s.def.mag));
    if (s.reloadT > 0) return 1 - s.reloadT / Math.max(0.01, s.def.reloadS);
    if (s.def.heatMax && s.heat > 0) return Math.min(1, s.heat / s.def.heatMax);
    return -1;
  }

  /** Phone buttons follow the current weapon (icon, short name, ALT meaning). */
  private btnAltText: string | null = null;

  private syncButtons(): void {
    const d = this.current;
    // X08: a weapon's own ALT meaning (size ray GROW / SHRINK): relabel only when its string changes
    const at = d?.altText ? d.altText() : null;
    if (d && at && d === this.btnDef) {
      if (at !== this.btnAltText) {
        this.btnAltText = at;
        this.btnAlt?.setLabel(at);
      }
      return;
    }
    if (!d || d === this.btnDef) return;
    this.btnAltText = at;
    this.btnDef = d;
    this.btnCount = null; // X04: syncCounter rewrites the label for counter weapons
    this.btnWpn?.setIcon(d.icon);
    this.btnWpn?.setLabel(d.name.split(' ')[0]);
    if (at) this.btnAlt?.setLabel(at);
    else this.btnAlt?.setLabel(d.alt === 'lock' ? 'LOCK' : d.alt === 'detonate' ? 'BOOM' : d.alt === 'charge' ? 'CHARGE' : d.alt === 'cam' ? 'BOMB CAM' : d.alt === 'mark' ? 'MARK' : d.alt === 'spin' ? 'SPIN' : d.alt === 'beam' ? 'BEAM' : 'AIM');
    this.btnAlt?.setIcon(d.alt === 'lock' ? '⌖' : d.alt === 'detonate' ? '💥' : d.alt === 'charge' ? '⚡' : d.alt === 'cam' ? '🎥' : d.alt === 'mark' ? '◉' : d.alt === 'spin' ? '🌀' : d.alt === 'beam' ? '🧲' : '◎');
  }

  /** X04: the phone WEAPON button shows the live counter of counter weapons ('C4 7/10'); the label is rewritten only
   * when the counter's string changes (it returns the same string object while nothing changed). */
  private syncCounter(): void {
    const d = this.current;
    const c = d?.counter ? d.counter() : null;
    if (c === this.btnCount) return;
    this.btnCount = c;
    if (d) this.btnWpn?.setLabel(c ? `${d.name.split(' ')[0]} ${c}` : d.name.split(' ')[0]);
  }

  /** X04: a throw being held right now, 0..1 of the def's throwHold (-1 = none). */
  get throwCharge(): number {
    const d = this.current;
    const h = d?.fire.throwHold ?? 0;
    return this.throwT >= 0 && h > 0 ? Math.min(1, this.throwT / h) : -1;
  }

  /** ALT held right now (keys / mouse, the phone button, the agent's `trigger alt`). X02's bunker-buster mark reads it. */
  altHeld(): boolean {
    return this.wantAlt();
  }

  /** FIRE held right now (keys / mouse, the phone button, the agent). X05's designator drags its strike line while held. */
  fireHeld(): boolean {
    return this.wantFire();
  }

  /** X05: [ ] / the WEAPON chip tap / the pad WHEEL tap: the current weapon's own cycle (the designator's strike
   * types), else the next / previous weapon. */
  cycle(d: 1 | -1, src: 'key' | 'pad' | 'touch' = 'key'): void {
    const def = this.current;
    if (def?.onCycle) {
      try {
        if (def.onCycle(d, src)) return;
      } catch (err) {
        reportError(`[weapons] onCycle ${def.id} threw`, err);
      }
    }
    this.select(d > 0 ? 'next' : 'prev');
  }

  /** X07: the current weapon's own mouse-wheel meaning (gravity gun hold distance); true = handled. */
  private wheelHook(d: 1 | -1): boolean {
    const def = this.current;
    if (!def?.onWheel) return false;
    try {
      return def.onWheel(d);
    } catch (err) {
      reportError(`[weapons] onWheel ${def.id} threw`, err);
      return false;
    }
  }

  /** X07: the phone ALT button's element (the gravity gun reads thumb slides on it). */
  get altButtonEl(): HTMLElement | null {
    return this.btnAlt?.el ?? null;
  }

  private renderHooks: ((t: Tracers, now: number) => void)[] = [];

  /** X05: draw extra glows / beams into the tracer draw call every frame (designator laser, strike previews, the
   * Sky Lance head): LOCAL coordinates, 0 extra draw calls. Returns the unsubscribe. */
  addRenderHook(fn: (t: Tracers, now: number) => void): () => void {
    this.renderHooks.push(fn);
    return () => {
      const i = this.renderHooks.indexOf(fn);
      if (i >= 0) this.renderHooks.splice(i, 1);
    };
  }

  // ───────────────────────────── contract ─────────────────────────────
  get current(): WeaponDef | null {
    const L = this.loadout;
    return L ? (L.slots[L.current]?.def ?? null) : null;
  }
  get defs(): readonly WeaponDef[] {
    return weaponDefs();
  }
  get live(): number {
    return this.pool?.n ?? 0;
  }
  get slot(): SlotState | null {
    const L = this.loadout;
    return L ? (L.slots[L.current] ?? null) : null;
  }
  /** The player can fire right now (driving, a host with a loadout, input not taken by a control room). */
  get armed(): boolean {
    return this.input.armed;
  }

  registerWeapon(def: WeaponDef): void {
    if (!addWeapon(def)) return;
    // new weapons join every existing loadout that can use them
    for (const L of this.loadouts.values()) if (def.hosts.includes(L.host) && !L.slots.some((s) => s.def === def)) L.slots.push(this.newSlot(def));
  }

  registerHostProvider(mode: string, p: () => WeaponHost | null): void {
    this.providers.set(mode, p);
  }

  registerTargetSource(src: TargetSource): void {
    const i = this.sources.findIndex((s) => s.id === src.id);
    if (i >= 0) this.sources[i] = src;
    else this.sources.push(src);
  }

  targets(center: THREE.Vector3, radius: number, out: WeaponTarget[]): WeaponTarget[] {
    out.length = 0;
    for (const s of this.sources) {
      try {
        s.collect(center, radius, out);
      } catch (err) {
        reportError(`[weapons] target source ${s.id} threw`, err);
      }
    }
    return out;
  }

  setLoadout(host: HostKind, ids: string[]): void {
    const defs = ids.map((id) => weaponDef(id)).filter((d): d is WeaponDef => !!d);
    if (!defs.length) return;
    const L = this.loadoutFor(host);
    const cur = L.slots[L.current]?.def;
    L.slots = defs.map((d) => L.slots.find((s) => s.def === d) ?? this.newSlot(d));
    L.current = Math.max(0, L.slots.findIndex((s) => s.def === cur));
    this.persist(L);
    if (this.loadout === L) this.ctx.events.emit('weaponSwitched', { id: L.slots[L.current].def.id });
  }

  select(id: string | 'next' | 'prev'): boolean {
    const L = this.loadout ?? (this.host ? this.loadoutFor(this.host.kind) : null);
    if (!L || !L.slots.length) return false;
    let i = L.current;
    if (id === 'next') i = (L.current + 1) % L.slots.length;
    else if (id === 'prev') i = (L.current - 1 + L.slots.length) % L.slots.length;
    else {
      i = L.slots.findIndex((s) => s.def.id === id);
      if (i < 0) {
        const d = weaponDef(id);
        if (!d || !d.hosts.includes(L.host)) return false;
        L.slots.push(this.newSlot(d));
        i = L.slots.length - 1;
      }
    }
    if (i === L.current) return true;
    L.current = i;
    this.switchT = WCFG.switchS;
    this.chargeT = 0;
    this.throwT = -1;
    this.pendingShots = 0;
    this.lockSystem?.reset();
    this.sound.click('switch');
    this.persist(L);
    this.ctx.events.emit('weaponSwitched', { id: L.slots[i].def.id });
    return true;
  }

  trigger(fire: boolean, alt?: boolean): void {
    this.uiFire = fire;
    if (alt !== undefined) this.uiAlt = alt;
  }

  aimAt(t: WeaponTarget | THREE.Vector3 | null): void {
    this.override = t ? ((t as WeaponTarget).key !== undefined ? t : (t as THREE.Vector3).clone()) : null;
  }

  lockTarget(t: WeaponTarget | null): void {
    this.lockSystem?.force(t);
  }

  fireFrom(host: WeaponHost, id: string, o?: { target?: WeaponTarget; dir?: THREE.Vector3; at?: THREE.Vector3 }): void {
    const def = weaponDef(id);
    if (!def) return;
    host.object.updateWorldMatrix(true, false);
    const at = o?.at ?? o?.target?.pos ?? null;
    if (at) this.fireDef(def, host, null, 1, at, o?.target ?? null, null);
    else if (o?.dir) this.fireDef(def, host, null, 1, null, o?.target ?? null, o.dir);
    else {
      _fwd.set(0, 0, 1).applyQuaternion(host.object.getWorldQuaternion(_q));
      this.fireDef(def, host, null, 1, null, o?.target ?? null, _fwd);
    }
  }

  spawnProjectile(o: ProjectileSpawn): number {
    const def = typeof o.weapon === 'string' ? weaponDef(o.weapon) : o.weapon;
    if (!def || !this.pool) return -1;
    _dir.copy(o.dir).normalize();
    return this.spawn(def, o.host ?? null, o.position, _dir, o.inherit ?? null, o.target ?? null, o.power ?? 1, o.exclude ?? o.host?.excludeBody ?? null, o.speed);
  }

  hitscan(origin: THREE.Vector3, dir: THREE.Vector3, range: number, exclude?: RAPIER_T.RigidBody | null): HitResult | null {
    return this.hs.cast(origin, dir, range, exclude ?? null, true);
  }

  clear(): void {
    const P = this.pool;
    let kept = 0;
    if (P) {
      // X05: airstrike munitions in the air (cruise missiles, shells, bombs) keep coming through a reset
      for (let i = 0; i < P.hi; i++) if (P.alive[i]) {
        if (weaponAt(P.def[i])?.projectile.persist) kept++;
        else this.kill(i);
      }
    }
    if (!kept) this.trails?.clear();
    this.stickyQueue.length = 0;
    this.pendingShots = 0;
    this.throwT = -1;
    this.chordQueue.length = 0;
    for (const f of this.flashes) f.t0 = -9;
    for (const b of this.beams) b.until = -9;
    this.agentFireT = this.agentAltT = 0;
    this.agentTaps = 0;
    this.lockSystem?.reset();
    this.guns?.clear();
  }

  /** X03: the weapon `kind` hosts start with (fresh loadouts; old saves once, when it is new to them). */
  prefer(kind: HostKind, id: string): void {
    this.preferred.set(kind, id);
    const L = this.loadouts.get(kind);
    if (L && !this.store?.data.loadouts?.[kind]) {
      const i = L.slots.findIndex((s) => s.def.id === id);
      if (i >= 0) L.current = i;
    }
  }

  /** X03: game time of the last shot of the player's weapons. */
  get lastShot(): number {
    return this.lastShotT;
  }

  /** X03: walking speed × this right now (a minigun firing on foot: 0.6). */
  get moveK(): number {
    const g = this.current?.gun;
    if (!g?.moveK || this.host?.kind !== 'foot' || this.clock - this.lastShotT > 0.2) return 1;
    return g.moveK;
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    if (this.inited) return;
    this.inited = true;
    const { ctx } = this;
    const scene = ctx.engine.scene;
    this.pool = new Projectiles(Math.max(64, (WCFG.pool as Record<string, number>).high ?? 512));
    this.applyQuality();
    this.tracers = new Tracers(scene, Math.max(64, WCFG.tracerCap));
    this.models = new Models(scene, 128);
    this.trails = new Trails(scene, 8);
    this.hud = new WeaponHud(ctx, this);
    this.lockSystem = new Lock(ctx, this);
    this.wheel = new WeaponWheel(ctx, this);
    for (let i = 0; i < 24; i++) this.flashes.push({ obj: null, lx: 0, ly: 0, lz: 0, dx: 0, dy: 0, dz: 1, t0: -9, size: 0, color: 0 });
    for (let i = 0; i < 4; i++) this.beams.push({ obj: null, lx: 0, ly: 0, lz: 0, ex: 0, ey: 0, ez: 0, until: -9, color: 0, hit: false });
    this.store = ctx.save.feature<SavedWeapons>('weapons', { v: 1, loadouts: {} });
    // D01 (when present): a single shot destroying something far bigger than its blast → the overkill echo
    this.offs.push(ctx.events.on('damage.destroyed', (e) => this.onDestroyed(e as { position?: THREE.Vector3; size?: number; source?: string })));
    // P03: a missile / rocket / bomb that breaks a plane ten times its blast (the first structural break) → the echo
    this.offs.push(ctx.events.on('planes.partDamage', (e) => {
      if (!e.first || !e.source.startsWith('weapons.')) return;
      const def = weaponDef(e.source.slice(8));
      if (!def || def.hit.radius < 2) return;
      if (e.plane.visual.dims.span >= WCFG.overkill.ratio * def.hit.radius) this.overkill(e.position);
    }));
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => {
        this.pool?.shift(delta.x, delta.z);
        this.trails?.shift(delta.x, delta.z);
        this.aimPoint.sub(delta);
        this.aimOrigin.sub(delta);
        if (this.override && !(this.override as WeaponTarget).key) (this.override as THREE.Vector3).sub(delta);
        for (const f of this.flashes) if (!f.obj) {
          f.lx -= delta.x;
          f.lz -= delta.z;
        }
        for (const b of this.beams) {
          b.ex -= delta.x;
          b.ez -= delta.z;
          if (!b.obj) {
            b.lx -= delta.x;
            b.lz -= delta.z;
          }
        }
      }),
      ev.on('qualityChanged', () => this.applyQuality()),
      ev.on('carReset', (e) => void (e.keepScene || this.clear())),
      ev.on('planeSpawned', () => this.clear()),
      ev.on('controlChanged', () => this.clear()), // Become: projectiles and charges go, loadouts stay
      ev.on('modeChanged', () => {
        this.input.releaseAll();
        this.uiFire = this.uiAlt = false;
        this.lockSystem?.reset();
      }),
      ev.on('stateChanged', ({ to }) => {
        if (to !== 'driving') {
          this.input.releaseAll();
          this.input.armed = false;
          this.uiFire = this.uiAlt = false;
          this.wheel?.close(false);
          this.hud?.update(0, false);
          this.sound.tone('none');
        }
      }),
    );
  }

  /** P03: take a projectile out without any impact (a cluster canister opening). Only if `seq` still matches. */
  removeProjectile(i: number, seq: number): boolean {
    const P = this.pool;
    if (!P || i < 0 || i >= P.cap || !P.alive[i] || P.seq[i] !== seq) return false;
    this.kill(i);
    return true;
  }

  /** P03: is pool slot i still the projectile with sequence `seq`? */
  isLive(i: number, seq: number): boolean {
    const P = this.pool;
    return !!P && i >= 0 && i < P.cap && P.alive[i] === 1 && P.seq[i] === seq;
  }

  /** Live projectile cap by quality (160 / 256 / 512): the oldest non-homing one is recycled beyond it. */
  private applyQuality(): void {
    const lvl = (this.ctx.quality.level as string) ?? 'medium';
    if (this.pool) this.pool.limit = Math.min(this.pool.cap, (WCFG.pool as Record<string, number>)[lvl] ?? 256);
  }

  /** Pre-compile the materials (tracers, models, ribbons) behind the loading screen. */
  warmup(): void {
    for (const o of [this.tracers?.mesh, this.trails?.mesh]) if (o) o.userData.warmup = true;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    this.clear();
    this.tracers?.dispose();
    this.models?.dispose();
    this.trails?.dispose();
    this.hud?.dispose();
    this.wheel?.dispose();
    this.btnFire?.remove();
    this.btnAlt?.remove();
    this.btnWpn?.remove();
    this.input.dispose();
    this.sound.dispose();
  }

  // ───────────────────────────── loadouts ─────────────────────────────
  private newSlot(def: WeaponDef): SlotState {
    return { def, ammo: def.mag, reloadT: 0, heat: 0, cooldownT: 0 };
  }

  loadoutFor(kind: HostKind): Loadout {
    let L = this.loadouts.get(kind);
    if (!L) {
      // the last loadout of this host (saved), else every weapon it can use
      const saved = this.store?.data.loadouts?.[kind];
      const defs = saved?.ids?.map((id) => weaponDef(id)).filter((d): d is WeaponDef => !!d && d.hosts.includes(kind)) ?? [];
      // weapons born after that save (X02 car missiles…) join it once; ones you dropped since stay dropped
      let grew = false;
      const pref = this.preferred.get(kind);
      let prefJoined = false;
      if (defs.length) {
        const known = saved?.known;
        for (const d of weaponsFor(kind)) {
          if (defs.includes(d) || (known ? known.includes(d.id) : STARTER_IDS.has(d.id))) continue;
          defs.push(d);
          grew = true;
          if (d.id === pref) prefJoined = true;
        }
      }
      const list = defs.length ? defs : weaponsFor(kind);
      L = { host: kind, slots: list.map((d) => this.newSlot(d)), current: 0 };
      if (saved?.current) L.current = Math.max(0, L.slots.findIndex((s) => s.def.id === saved.current));
      // X03: a fresh loadout starts on the host's preferred weapon (car: the twin hood guns); an old save switches to it
      // once, the session it joins
      if (pref && (!saved?.current || prefJoined)) {
        const pi = L.slots.findIndex((s) => s.def.id === pref);
        if (pi >= 0) L.current = pi;
      }
      this.loadouts.set(kind, L);
      if (grew) this.persist(L);
    }
    return L;
  }

  /** Remember the loadout + current weapon of a host (Save, one versioned key, via Z00's save.feature). */
  private persist(L: Loadout): void {
    this.store?.update((d) => {
      d.loadouts ??= {};
      d.loadouts[L.host] = { ids: L.slots.map((s) => s.def.id), current: L.slots[L.current]?.def.id ?? '', known: weaponDefs().map((x) => x.id) };
    });
  }

  /** The controllable now: provider for the current mode (on foot is 'foot' while the walker is out). */
  private resolveHost(): WeaponHost | null {
    const { ctx } = this;
    if (ctx.game.state !== 'driving') return null;
    const mode = ctx.game.mode === 'plane' && ctx.walker.active ? 'foot' : (ctx.game.mode as string);
    const p = this.providers.get(mode);
    if (!p) return null;
    try {
      return p();
    } catch (err) {
      reportError(`[weapons] host provider ${mode} threw`, err);
      return null;
    }
  }

  // ───────────────────────────── per fixed step ─────────────────────────────
  fixedUpdate(dt: number): void {
    const { ctx } = this;
    this.fixedDt = dt;
    if (ctx.game.state !== 'driving' || ctx.replay?.active) return;
    this.clock += dt;
    this.hs.casts = 0;
    if (this.loadout && this.host) this.stepFire(dt);
    this.stepSticky();
    this.stepProjectiles(dt);
  }

  private wantFire(): boolean {
    return this.input.held('weapon.fire') || this.uiFire || this.agentFireT > 0;
  }

  private wantAlt(): boolean {
    return this.input.held('weapon.alt') || this.uiAlt || this.agentAltT > 0;
  }

  private stepFire(dt: number): void {
    const L = this.loadout!;
    const host = this.host!;
    if (this.agentFireT > 0) this.agentFireT = Math.max(0, this.agentFireT - dt);
    if (this.agentAltT > 0) {
      this.agentAltT = Math.max(0, this.agentAltT - dt);
      if (this.agentAltT === 0) this.altReleaseLatch++;
    }
    const slot = L.slots[L.current];
    for (const s of L.slots) {
      if (s.cooldownT > 0) s.cooldownT = Math.max(-0.05, s.cooldownT - dt);
      else if (s.cooldownT < 0) s.cooldownT = 0;
      if (s.reloadT > 0) {
        s.reloadT -= dt;
        if (s.reloadT <= 0) {
          s.reloadT = 0;
          // X02 tube racks reload one round at a time
          s.ammo = s.def.reloadEach ? Math.min(s.def.mag, s.ammo + 1) : s.def.mag;
          if (s === slot) this.sound.click('reload');
        }
      }
      if (s.def.reloadEach && s.reloadT <= 0 && s.ammo < s.def.mag) s.reloadT = s.def.reloadS;
    }
    if (this.overheatT > 0) this.overheatT = Math.max(0, this.overheatT - dt);
    if (this.chordCool > 0) this.chordCool -= dt;
    const fire = this.wantFire();
    const alt = this.wantAlt();
    // X03: an overheated barrel cools even with FIRE held (it is not firing) and stays locked until the glow fades
    const hs = this.hotSlot;
    if (hs) {
      if (this.overheatT <= 0 && hs.heat <= (hs.def.heatMax ?? 0) * WCFG.overheatResume) this.hotSlot = null;
      else if (hs === slot && this.overheatT < dt) this.overheatT = dt;
    }
    if ((!fire && !(slot.def.alt === 'charge' && alt)) || this.hotSlot === slot) {
      for (const s of L.slots) if (s.heat > 0) s.heat = Math.max(0, s.heat - (s.def.coolPerS ?? 0) * dt);
    } else for (const s of L.slots) if (s !== slot && s.heat > 0) s.heat = Math.max(0, s.heat - (s.def.coolPerS ?? 0) * dt);
    // X03 spin-up guns (minigun): FIRE or ALT spins the barrels; it fires from 35 % and reaches full rate at 100 %
    for (const s of L.slots) {
      const g = s.def.gun;
      if (!g?.spinUpS) continue;
      const want = s === slot && (fire || alt) && this.switchT <= 0 && !this.wheel?.open;
      const sp = s.spin ?? 0;
      s.spin = want ? Math.min(1, sp + dt / g.spinUpS) : Math.max(0, sp - dt / Math.max(0.1, g.spinDownS ?? 1.2));
    }
    // edges
    let firePress = this.fireLatch > 0 || (fire && !this.fireHeldPrev);
    const altPress = this.altLatch > 0 || (alt && !this.altHeldPrev);
    if (firePress) this.fireDownT = this.clock;
    if (altPress) this.altDownT = this.clock;
    const altRelease = this.altReleaseLatch > 0 || (!alt && this.altHeldPrev);
    this.fireLatch = this.altLatch = this.altReleaseLatch = 0;
    this.fireHeldPrev = fire;
    this.altHeldPrev = alt;
    if (this.agentTaps > 0 && this.switchT <= 0) {
      const m = slot.def.fire.mode;
      if (m === 'salvo' || m === 'burst') {
        // X02: a tap on a salvo / burst weapon fires the whole salvo (the queue below), once it can
        if (this.pendingShots === 0 && slot.cooldownT <= 0 && !this.wheel?.open) {
          this.agentTaps--;
          firePress = true;
        }
      } else {
        this.agentTaps--;
        this.tryFire(slot, host, 1, true);
      }
    }

    // "everything at once": FIRE + ALT held 1 s → every slot fires one salvo, 0.12 s apart
    if (this.chordQueue.length) {
      this.chordNextT -= dt;
      if (this.chordNextT <= 0) {
        const i = this.chordQueue.shift()!;
        const s = L.slots[i];
        if (s) this.fireSlotOnce(s, host);
        this.chordNextT = WCFG.chordGapS;
      }
      return;
    }
    // the chord: FIRE + ALT pressed together (within 0.35 s) and held — not ALT-locking then firing
    if (fire && alt && slot.def.alt !== 'spin' && slot.def.alt !== 'beam' && this.chordCool <= 0 && Math.abs(this.fireDownT - this.altDownT) < 0.35) {
      this.chordT += dt;
      if (this.chordT >= WCFG.chordHoldS) {
        this.chordT = 0;
        this.chordCool = WCFG.chordCooldownS + L.slots.length * WCFG.chordGapS;
        for (let i = 0; i < L.slots.length; i++) this.chordQueue.push(i);
        this.chordNextT = 0;
        this.ctx.events.emit('toast', { text: '💥 EVERYTHING AT ONCE', ms: 1400 });
        this.ctx.cameraRig.shake(0.5, 0.5);
        return;
      }
    } else this.chordT = 0;

    if (this.switchT > 0) {
      this.switchT -= dt;
      return;
    }
    if (this.wheel?.open) return; // choosing: no shots (LB / RB flip pages)
    const def = slot.def;
    // alt behaviours (X04: its weapons detonate their own charges)
    if (def.alt === 'detonate' && altPress) {
      if (def.onAlt) {
        try {
          def.onAlt();
        } catch (err) {
          reportError(`[weapons] onAlt ${def.id} threw`, err);
        }
      } else this.detonateStickies(def);
    }
    if (def.fire.mode === 'charge' || def.alt === 'charge') {
      if (alt) this.chargeT = Math.min(3, this.chargeT + dt);
      if (altRelease && this.chargeT > 0) {
        const p = THREE.MathUtils.clamp((this.chargeT - 0.2) / 2.8, 0, 1);
        this.chargeT = 0;
        this.tryFire(slot, host, 0.25 + 0.75 * p, true);
      }
      if (def.fire.mode === 'charge') return;
    }
    // queued burst / salvo shots
    if (this.pendingShots > 0) {
      this.pendingT -= dt;
      while (this.pendingShots > 0 && this.pendingT <= 0) {
        this.pendingShots--;
        this.pendingT += this.pendingGap;
        this.fireShot(slot, host, 1);
      }
      return;
    }
    switch (def.fire.mode) {
      case 'auto': {
        if (!fire) break;
        if (def.gun?.spinUpS && (slot.spin ?? 0) < WCFG.spinFireAt) break; // still whirring up
        let guard = 4;
        while (slot.cooldownT <= 0 && guard-- > 0) if (!this.tryFire(slot, host, 1, false)) break;
        break;
      }
      case 'semi': {
        const hold = def.fire.throwHold ?? 0;
        if (hold > 0) {
          // X04 throwables: hold FIRE for a longer throw (0..hold s → power 0.6..1), it leaves on release
          if (firePress && this.throwT < 0 && slot.cooldownT <= 0) this.throwT = 0;
          if (this.throwT >= 0) {
            if (fire) this.throwT += dt;
            if (!fire || this.throwT >= hold) {
              const k = Math.min(1, this.throwT / hold);
              this.throwT = -1;
              this.tryFire(slot, host, 0.6 + 0.4 * k, false);
            }
          }
        } else if (firePress) this.tryFire(slot, host, 1, false);
        break;
      }
      case 'burst':
      case 'salvo':
        if (firePress && slot.cooldownT <= 0 && this.canFire(slot)) {
          const n = def.fire.mode === 'burst' ? (def.fire.burst ?? 3) : (def.fire.perShot ?? 6);
          this.pendingShots = n;
          this.pendingGap = def.fire.mode === 'burst' ? 1 / Math.max(1, def.fire.rate) : (def.fire.salvoS ?? 1) / n;
          this.pendingT = 0;
          slot.cooldownT = this.pendingGap * n + 1 / Math.max(0.1, def.fire.rate);
        }
        break;
    }
  }

  private canFire(slot: SlotState): boolean {
    if (this.overheatT > 0 && (!this.hotSlot || this.hotSlot === slot)) return false;
    const each = !!slot.def.reloadEach;
    // X02 tube racks: the loaded tubes fire while another one reloads
    if (slot.reloadT > 0 && !(each && slot.ammo > 0)) return false;
    if (slot.ammo <= 0) {
      if (!(each && slot.reloadT > 0)) slot.reloadT = slot.def.reloadS;
      this.sound.click('empty');
      return false;
    }
    return true;
  }

  /** One shot of the current weapon if the gun allows it (cooldown, ammo, heat). */
  private tryFire(slot: SlotState, host: WeaponHost, power: number, ignoreCooldown: boolean): boolean {
    if (!ignoreCooldown && slot.cooldownT > 0) return false;
    if (!this.canFire(slot)) return false;
    this.fireShot(slot, host, power);
    slot.cooldownT += 1 / Math.max(0.1, this.rateOf(slot));
    if (slot.cooldownT < 0) slot.cooldownT = 0;
    return true;
  }

  /** Shots per second now (X03 spin-up guns ramp from 25 % at the first shot to the full rate at full spin). */
  private rateOf(slot: SlotState): number {
    const d = slot.def;
    if (!d.gun?.spinUpS) return d.fire.rate;
    const a = WCFG.spinFireAt;
    const k = THREE.MathUtils.clamp(((slot.spin ?? 0) - a) / Math.max(0.01, 1 - a), 0, 1);
    return d.fire.rate * (0.25 + 0.75 * k * k * (3 - 2 * k));
  }

  /** Chord: one shot / salvo per slot, ignoring cooldowns once. */
  private fireSlotOnce(slot: SlotState, host: WeaponHost): void {
    const d = slot.def;
    if (d.alt === 'detonate') {
      this.fireShot(slot, host, 1);
      return;
    }
    const n = d.category === 'gun' ? 8 : d.fire.mode === 'salvo' ? (d.fire.perShot ?? 4) : 1;
    for (let k = 0; k < n; k++) this.fireShot(slot, host, 1);
  }

  private fireShot(slot: SlotState, host: WeaponHost, power: number): void {
    const def = slot.def;
    // god mode: reserve ammo is infinite (magazines + reloads are rhythm); "bottomless" skips reloads too
    if (!WCFG.bottomless) {
      slot.ammo = Math.max(0, slot.ammo - 1);
      if (slot.ammo <= 0 && !(def.reloadEach && slot.reloadT > 0)) slot.reloadT = def.reloadS;
    }
    if (def.heatMax) {
      slot.heat += 1;
      if (slot.heat >= def.heatMax) {
        slot.heat = def.heatMax;
        this.overheatT = WCFG.overheatLockS;
        this.hotSlot = slot;
        this.sound.click('overheat');
      }
    }
    this.lastShotT = this.clock;
    const target = this.lock.locked ? this.lock.target : (this.override as WeaponTarget | null)?.key ? (this.override as WeaponTarget) : null;
    this.fireDef(def, host, slot, power, this.aimPoint, target, null);
  }

  private mountCursor = 0;

  /** Fire `def` from `host` toward `at` (or along `dirOverride`). */
  private fireDef(def: WeaponDef, host: WeaponHost, slot: SlotState | null, power: number, at: THREE.Vector3 | null, target: WeaponTarget | null, dirOverride: THREE.Vector3 | null): void {
    const { ctx } = this;
    const ms = host.mounts;
    if (!ms.length) return;
    // pick the mount: P03 jets fire a store from the hardpoints that carry it; else guns alternate gun*, launchers
    // alternate pod*, drops use the belly (no belly: the lowest mount)
    const prefix = def.category === 'gun' ? 'gun' : def.projectile.kind === 'dropped' ? 'belly' : 'pod';
    let mi = -1;
    let count = 0;
    let stores = 0;
    for (let k = 0; k < ms.length; k++) if (ms[k].store === def.id) stores++;
    if (stores) {
      let want = this.mountCursor++ % stores;
      for (let k = 0; k < ms.length; k++) if (ms[k].store === def.id && want-- === 0) { mi = k; break; }
    } else {
      for (let k = 0; k < ms.length; k++) if (ms[k].name.startsWith(prefix)) count++;
      if (count) {
        let want = this.mountCursor++ % count;
        for (let k = 0; k < ms.length; k++) if (ms[k].name.startsWith(prefix) && want-- === 0) { mi = k; break; }
      }
    }
    if (mi < 0 && def.projectile.kind === 'dropped') {
      let lo = Infinity;
      for (let k = 0; k < ms.length; k++) if (ms[k].local.y < lo) { lo = ms[k].local.y; mi = k; }
    }
    if (mi < 0) mi = 0;
    if (def.projectile.kind === 'beam') {
      // a beam stays on one mount (no alternation flicker)
      mi = Math.max(0, ms.findIndex((x) => x.name.startsWith(prefix)));
    }
    const m = ms[mi];
    host.object.updateWorldMatrix(true, false);
    _muz.copy(m.local).applyMatrix4(host.object.matrixWorld);
    host.velocity(_hv);
    if (def.projectile.kind === 'beam') {
      this.beamTick(def, host, mi, at, dirOverride);
      return;
    }
    if (def.custom) {
      _dir.copy(at ?? _v.copy(_muz).add(dirOverride ?? _fwd.set(0, 0, 1).applyQuaternion(host.object.quaternion))).sub(_muz).normalize();
      try {
        def.custom({ ctx, weapons: this, def, host, slot: slot ?? this.newSlot(def), muzzle: _muz, dir: _dir, aim: at ?? this.aimPoint, target, power });
      } catch (err) {
        reportError(`[weapons] custom fire ${def.id} threw`, err);
      }
      return;
    }
    const n = def.fire.mode === 'salvo' ? 1 : (def.fire.perShot ?? 1);
    for (let k = 0; k < n; k++) {
      if (dirOverride) _dir.copy(dirOverride).normalize();
      else if (at) {
        _dir.copy(at).sub(_muz);
        const kind = def.projectile.kind;
        if (target && kind !== 'hitscan' && !(at === this.aimPoint && this.aimAssisted)) {
          // lead a moving target (relative to the launcher's velocity) by the time of flight
          const tof = _dir.length() / Math.max(30, def.projectile.speed);
          _dir.addScaledVector(target.vel, tof * 0.9).addScaledVector(_hv, -tof * (kind === 'rocket' ? 1 : 0.5));
        }
        const len = _dir.length();
        if (len < 0.5) _fwd.set(0, 0, 1).applyQuaternion(host.object.getWorldQuaternion(_q)), _dir.copy(_fwd);
        else _dir.multiplyScalar(1 / len);
        if ((kind === 'thrown' || kind === 'ballistic') && len > 0.5) this.loft(_dir, at, def.projectile.speed * (0.6 + 0.4 * power), def.projectile.gravity ?? 1);
      } else _dir.set(0, 0, 1).applyQuaternion(host.object.getWorldQuaternion(_q));
      if (def.projectile.kind === 'dropped') {
        // released: the host's velocity, nose along it, a small push down
        _dir.copy(_hv).normalize();
        if (_dir.lengthSq() < 0.5) _dir.set(0, -1, 0);
      }
      const G = this.guns;
      if (G && def.gun && def.projectile.kind === 'hitscan') {
        // X03: GunCore fires the round (seeded spread, auto-aim, ray, person test, delayed hit, tracer)
        try {
          G.shoot(def, host, m, _muz, _dir, power, target);
        } catch (err) {
          reportError(`[weapons] gun ${def.id} threw`, err);
        }
        continue;
      }
      if (G && def.category === 'gun') G.jitter(def, _dir);
      else jitter(_dir, def.fire.spreadRad);
      this.spawn(def, host, _muz, _dir, _hv, target, power, host.excludeBody ?? null);
    }
    // muzzle flash, smoke, light, sound, shake, event
    const big = def.category !== 'gun';
    if (!big && this.guns) {
      // X03: star flash per mount, smoke wisps, brass, the night strobe (GunCore)
      try {
        this.guns.muzzle(def, host, m, _muz, _dir);
      } catch (err) {
        reportError(`[weapons] gun muzzle ${def.id} threw`, err);
      }
      this.sound.shot(def.sound, _muz, 1);
      this.shots++;
      ctx.events.emit('weaponFired', { weapon: def.id, host: host.kind, position: _muz, dir: _dir, mount: m.name, team: host.team });
      return;
    }
    const fl = this.flashes[this.flashHead];
    this.flashHead = (this.flashHead + 1) % this.flashes.length;
    fl.obj = host.object;
    fl.lx = m.local.x;
    fl.ly = m.local.y;
    fl.lz = m.local.z + (big ? 0.4 : 0.3);
    _v.copy(_dir).applyQuaternion(_q.copy(host.object.getWorldQuaternion(_q)).invert());
    fl.dx = _v.x;
    fl.dy = _v.y;
    fl.dz = _v.z;
    fl.t0 = this.clock;
    fl.size = def.category === 'gun' ? 0.9 : 1.8;
    fl.color = def.color ?? 0xffd9a0;
    if (big) {
      if (def.projectile.kind === 'rocket' || def.projectile.kind === 'homing') {
        ctx.fx.flash?.(_muz.x, _muz.y, _muz.z, 18, 9, 14); // decay = a rate (1/s): ~0.35 s of light
        ctx.fx.smoke(_muz, 0.25);
      }
      if (host.team === 'player') ctx.cameraRig.shake(0.12, 0.18);
    }
    this.sound.shot(def.sound, _muz, 1);
    this.shots++;
    ctx.events.emit('weaponFired', { weapon: def.id, host: host.kind, position: _muz, dir: _dir, mount: m.name, team: host.team });
  }

  /**
   * One beam tick (rate Hz while held): a ray from the mount toward the aim point, damage at the hit (kind 'beam'),
   * scorch marks and small fires where it cuts, and the visual beam held until the next tick.
   */
  private beamTick(def: WeaponDef, host: WeaponHost, mi: number, at: THREE.Vector3 | null, dirOverride: THREE.Vector3 | null): void {
    const { ctx } = this;
    const m = host.mounts[mi];
    if (dirOverride) _dir.copy(dirOverride).normalize();
    else if (at) _dir.copy(at).sub(_muz).normalize();
    else _dir.set(0, 0, 1).applyQuaternion(host.object.getWorldQuaternion(_q));
    const range = def.projectile.range ?? 1200;
    const hit = this.hs.cast(_muz, _dir, range, host.excludeBody ?? null, true);
    const b = this.beams[mi % this.beams.length];
    b.obj = host.object;
    b.lx = m.local.x;
    b.ly = m.local.y;
    b.lz = m.local.z;
    if (hit) b.ex = hit.point.x, b.ey = hit.point.y, b.ez = hit.point.z;
    else b.ex = _muz.x + _dir.x * range, b.ey = _muz.y + _dir.y * range, b.ez = _muz.z + _dir.z * range;
    b.until = this.clock + 1.6 / Math.max(1, def.fire.rate);
    b.color = def.color ?? 0x7ff0ff;
    b.hit = !!hit;
    this.beamFireT = this.clock;
    this.shots++;
    if (hit) {
      _p.copy(hit.point);
      _n.copy(hit.normal);
      this.damage({ position: _p, radius: def.hit.radius, impulse: def.hit.impulse, kind: 'beam', source: `weapons.${def.id}`, collider: hit.collider >= 0 ? hit.collider : undefined, dir: _dir, normal: _n }, def, host, null);
      if (host.team === 'player') this.lastHitT = this.clock;
    }
    ctx.events.emit('weaponFired', { weapon: def.id, host: host.kind, position: _muz, dir: _dir });
  }

  /** Beam hits: white-hot sparks, scorch lines on walls, the ground left burning (rate-limited). */
  private beamFx(req: DamageRequest, kind: string | null, material: string | null): void {
    const { ctx } = this;
    const p = req.position;
    const n = req.normal ?? UP;
    if (material === 'water' || (req.collider === undefined && this.hs.waterAt(p.x, p.z))) {
      if (this.shots % 3 === 0) ctx.fx.steam?.(p, 1.2);
      return;
    }
    ctx.fx.sparks(p, n, 0.35);
    if (this.shots % 3 === 0 && (kind === 'building' || Math.abs(n.y) < 0.6)) ctx.fx.scorch?.(p, n, 0.5);
    if (this.shots % 10 === 0) {
      if (kind === 'building' || kind === 'parkedCar' || kind === 'plane') ctx.fx.smoke(p, 0.4);
      else ctx.fx.fuelFire?.({ position: p, size: 0.8, duration: 3.5, onWater: false });
    }
  }

  /** D01's 'damage.destroyed': a weapon shot that took down something ≥ 10× its blast → the overkill echo. */
  private onDestroyed(e: { position?: THREE.Vector3; size?: number; source?: string }): void {
    if (!e?.source?.startsWith('weapons.') || !e.position) return;
    const def = weaponDef(e.source.slice(8));
    const r = def ? Math.max(1, def.hit.radius) : 1;
    if ((e.size ?? 0) >= WCFG.overkill.ratio * r) this.overkill(e.position);
  }

  /**
   * OVERKILL ECHO (X01's touch): one shot drops something ten times bigger than its own blast → 1.2 s at 0.25×,
   * a toast, a long camera shake (the boom arrives late with the audio's distance delay).
   */
  private overkill(at: THREE.Vector3): void {
    const { ctx } = this;
    if (this.clock - this.overkillT < 6) return;
    this.overkillT = this.clock;
    const O = WCFG.overkill;
    ctx.game.slowMo(O.scale, O.seconds);
    const d = ctx.engine.camera.position.distanceTo(at);
    ctx.events.emit('toast', { text: `☄ OVERKILL · ${d < 1000 ? `${d.toFixed(0)} m` : `${(d / 1000).toFixed(1)} km`}`, ms: 1600 });
    ctx.cameraRig.shake(0.35, 1.4);
  }

  /** Elevate a unit direction so a ballistic shot at `speed` lands on `at` (low arc; 45° when out of reach). */
  private loft(dir: THREE.Vector3, at: THREE.Vector3, speed: number, gk: number): void {
    const g = Math.abs(CONFIG.physics.gravity) * gk;
    _v.copy(at).sub(_muz);
    const h = _v.y;
    const d = len2(_v.x, _v.z);
    if (d < 1 || g <= 0) return;
    const v2 = speed * speed;
    const disc = v2 * v2 - g * (g * d * d + 2 * h * v2);
    const ang = disc >= 0 ? Math.atan((v2 - Math.sqrt(disc)) / (g * d)) : Math.PI / 4;
    const hx = _v.x / d, hz = _v.z / d;
    dir.set(hx * Math.cos(ang), Math.sin(ang), hz * Math.cos(ang));
  }

  // ───────────────────────────── projectiles ─────────────────────────────
  private spawn(def: WeaponDef, host: WeaponHost | null, pos: THREE.Vector3, dir: THREE.Vector3, inherit: THREE.Vector3 | null, target: WeaponTarget | null, power: number, exclude: RAPIER_T.RigidBody | null, speedOverride?: number): number {
    const P = this.pool;
    if (!P) return -1;
    const i = P.alloc((j) => this.onRecycle(j));
    if (i < 0) return -1;
    this.lastSpawned = i;
    this.lastSeq = P.seq[i];
    const pr = def.projectile;
    const kind = PK[pr.kind] ?? PK_ROCKET;
    P.kind[i] = kind;
    P.def[i] = weaponIndex(def);
    P.power[i] = power;
    P.targets[i] = target;
    P.exclude[i] = exclude;
    P.hosts[i] = host;
    P.px[i] = P.ox[i] = P.cx[i] = pos.x;
    P.py[i] = P.oy[i] = P.cy[i] = pos.y;
    P.pz[i] = P.oz[i] = P.cz[i] = pos.z;
    P.dx[i] = dir.x;
    P.dy[i] = dir.y;
    P.dz[i] = dir.z;
    const speed = speedOverride ?? pr.speed;
    P.speed[i] = speed;
    P.life[i] = pr.life;
    if (kind === PK_HITSCAN) {
      P.sx[i] = pos.x;
      P.sy[i] = pos.y;
      P.sz[i] = pos.z;
      const range = pr.range ?? 1500;
      const hit = this.hs.cast(pos, dir, range, exclude, true);
      const dist = hit ? hit.distance : range;
      const vis = Math.max(speed, dist / Math.max(0.05, WCFG.hitscanMaxDelay));
      P.speed[i] = vis;
      P.dist[i] = dist;
      if (hit) {
        P.hx[i] = hit.point.x;
        P.hy[i] = hit.point.y;
        P.hz[i] = hit.point.z;
        P.nx[i] = hit.normal.x;
        P.ny[i] = hit.normal.y;
        P.nz[i] = hit.normal.z;
        P.col[i] = hit.collider;
        P.hitT[i] = dist / vis;
      } else {
        P.col[i] = -2;
        P.hitT[i] = -1;
        P.life[i] = Math.min(pr.life, dist / vis);
      }
      const every = pr.tracerEvery ?? 0;
      if (every > 0 && this.shots % every === 0) P.flags[i] |= F_TRACER;
      return i;
    }
    const iv = inherit ?? _v3.set(0, 0, 0);
    // P03 jet cannons fly real ballistic rounds: every n-th one is a tracer (the rest are invisible)
    const every = pr.tracerEvery ?? 0;
    if (every > 0 && this.shots % every === 0) P.flags[i] |= F_TRACER;
    if (kind === PK_ROCKET || kind === PK_HOMING) {
      P.ix[i] = iv.x;
      P.iy[i] = iv.y;
      P.iz[i] = iv.z;
      P.vx[i] = iv.x + dir.x * Math.min(speed, 40);
      P.vy[i] = iv.y + dir.y * Math.min(speed, 40);
      P.vz[i] = iv.z + dir.z * Math.min(speed, 40);
      // a smoke ribbon while the quality cap allows, else puffs
      const lvl = (this.ctx.quality.level as string) ?? 'medium';
      if (def.projectile.trail !== 'none' && this.trails) P.ribbon[i] = this.trails.start(this.clock, (WCFG.ribbons as Record<string, number>)[lvl] ?? 8);
    } else {
      const s = kind === PK_DROPPED ? speed : speed * (0.6 + 0.4 * power);
      P.vx[i] = iv.x + dir.x * s;
      P.vy[i] = iv.y + dir.y * s - (kind === PK_DROPPED ? 1.5 : 0);
      P.vz[i] = iv.z + dir.z * s;
    }
    return i;
  }

  private onRecycle(i: number): void {
    const P = this.pool!;
    if (P.ribbon[i] >= 0) this.trails?.stop(P.ribbon[i], this.clock);
  }

  private kill(i: number): void {
    const P = this.pool!;
    if (P.ribbon[i] >= 0) this.trails?.stop(P.ribbon[i], this.clock);
    P.ribbon[i] = -1;
    P.release(i);
  }

  private stepProjectiles(dt: number): void {
    const P = this.pool;
    this.lockInFlight = 0;
    if (!P || P.n === 0) return;
    const budget = Math.max(8, WCFG.raycastsPerStep | 0);
    const g = CONFIG.physics.gravity;
    const hi = P.hi;
    // round-robin start so far projectiles all get rays when over budget
    const start = this.castCursor % Math.max(1, hi);
    for (let k = 0; k < hi; k++) {
      const i = (start + k) % hi;
      if (!P.alive[i]) continue;
      P.t[i] += dt;
      const t = P.t[i];
      const kind = P.kind[i];
      const def = weaponAt(P.def[i]);
      if (!def) {
        this.kill(i);
        continue;
      }
      if (kind === PK_HITSCAN) {
        if (P.hitT[i] >= 0 && t >= P.hitT[i]) {
          _p.set(P.hx[i], P.hy[i], P.hz[i]);
          _n.set(P.nx[i], P.ny[i], P.nz[i]);
          _d.set(P.dx[i], P.dy[i], P.dz[i]);
          this.impact(i, def, _p, _n, _d, P.col[i]);
          this.kill(i);
        } else if (t >= P.life[i]) this.kill(i);
        continue;
      }
      if (P.flags[i] & F_STUCK) {
        // sticky charge riding its body (or lying where it stuck)
        if (t > P.life[i]) this.explodeAt(i, def);
        continue;
      }
      P.ox[i] = P.px[i];
      P.oy[i] = P.py[i];
      P.oz[i] = P.pz[i];
      if (kind === PK_ROCKET || kind === PK_HOMING) {
        const pr = def.projectile;
        const boost = pr.boostS ?? 0.3;
        const s0 = Math.min(P.speed[i], 40);
        let own = s0 + (P.speed[i] - s0) * Math.pow(Math.min(1, t / Math.max(0.01, boost)), 1.3);
        _d.set(P.dx[i], P.dy[i], P.dz[i]);
        // X02: a scripted flight (bunker buster profile, rear-launch loop) steers before / instead of the guidance
        let guide = true;
        if (pr.flight) {
          const F = this.fstep;
          F.i = i;
          F.seq = P.seq[i];
          F.t = t;
          F.dt = dt;
          F.pos.set(P.px[i], P.py[i], P.pz[i]);
          F.dir.copy(_d);
          F.speed = own;
          F.inherit.set(P.ix[i], P.iy[i], P.iz[i]);
          F.target = P.targets[i];
          F.host = P.hosts[i];
          F.guide = true;
          F.detonate = false;
          try {
            pr.flight(F);
          } catch (err) {
            reportError(`[weapons] flight hook ${def.id} threw`, err);
          }
          if (F.detonate) {
            this.explodeAt(i, def);
            continue;
          }
          own = Number.isFinite(F.speed) ? F.speed : own;
          P.ix[i] = F.inherit.x;
          P.iy[i] = F.inherit.y;
          P.iz[i] = F.inherit.z;
          P.targets[i] = F.target;
          if (!F.guide && F.dir.lengthSq() > 1e-8) {
            _d.copy(F.dir).normalize();
            guide = false;
          }
        }
        const tg = P.targets[i];
        // X02: the lock box flashes while one of yours flies at it (wall-point targets carry the lock's key)
        const lt = this.lock.target;
        if (guide && kind === PK_HOMING && tg && lt && (tg === lt || tg.key === lt.key)) this.lockInFlight++;
        if (guide && kind === PK_HOMING && t > 0.15) {
          let tgt = tg && tg.alive() ? tg : null;
          tgt?.refresh?.();
          // P03 heat-seekers: a target that leaves the seeker cone is lost (flares, an overshoot, a split plane)
          if (tgt && pr.seek?.heat && t > 0.5) {
            _v.set(tgt.pos.x - P.px[i], tgt.pos.y - P.py[i], tgt.pos.z - P.pz[i]);
            const dd = _v.length();
            if (dd > 1 && _v.dot(_d) / dd < Math.cos(pr.seek.cone)) tgt = P.targets[i] = null;
          }
          if (!tgt && pr.seek && (this.clock * 60 + i) % 15 < 1) tgt = P.targets[i] = this.seekTarget(i, pr.seek.cone, pr.seek.range, !!pr.seek.heat);
          if (tgt) {
            _p.set(P.px[i], P.py[i], P.pz[i]);
            const dist = _p.distanceTo(tgt.pos);
            GUIDE.turnRate = pr.seek?.turnRate ?? 2.4;
            GUIDE.terminal = pr.seek?.terminal ?? 45;
            steer(_d, _p, own, tgt.pos, tgt.vel, dist, dt, GUIDE);
            // close enough: proximity fuse (P03 heat-seekers: 9 m)
            if (dist < Math.max(pr.seek?.fuse ?? 3, tgt.radius * 0.6) + own * dt) {
              P.px[i] = tgt.pos.x;
              P.py[i] = tgt.pos.y;
              P.pz[i] = tgt.pos.z;
              this.proximityHit(i, def, tgt);
              continue;
            }
          }
          // the inherited launch velocity fades: the seeker flies its own line
          const fade = Math.max(0, 1 - dt * 1.5);
          P.ix[i] *= fade;
          P.iy[i] *= fade;
          P.iz[i] *= fade;
        }
        P.dx[i] = _d.x;
        P.dy[i] = _d.y;
        P.dz[i] = _d.z;
        P.vx[i] = P.ix[i] + _d.x * own;
        P.vy[i] = P.iy[i] + _d.y * own;
        P.vz[i] = P.iz[i] + _d.z * own;
      } else {
        const pr = def.projectile;
        const gk = pr.gravity ?? (kind === PK_BALLISTIC ? 1 : 0);
        P.vy[i] += g * gk * dt;
        const drag = Math.max(0, 1 - (pr.drag ?? 0) * dt);
        P.vx[i] *= drag;
        P.vy[i] *= drag;
        P.vz[i] *= drag;
        const sp = len3(P.vx[i], P.vy[i], P.vz[i]);
        if (sp > 0.5) {
          if (kind === PK_DROPPED) {
            // the nose follows the velocity with a little lag (a falling bomb)
            const k2 = Math.min(1, dt * 2.5);
            _d.set(P.dx[i], P.dy[i], P.dz[i]).lerp(_v.set(P.vx[i] / sp, P.vy[i] / sp, P.vz[i] / sp), k2).normalize();
            P.dx[i] = _d.x;
            P.dy[i] = _d.y;
            P.dz[i] = _d.z;
          } else {
            P.dx[i] = P.vx[i] / sp;
            P.dy[i] = P.vy[i] / sp;
            P.dz[i] = P.vz[i] / sp;
          }
        }
      }
      P.px[i] += P.vx[i] * dt;
      P.py[i] += P.vy[i] * dt;
      P.pz[i] += P.vz[i] * dt;
      // fuse / end of life
      const fuse = def.projectile.fuseS ?? 0;
      if (fuse > 0 && t >= fuse && kind === PK_THROWN && !def.projectile.sticky) {
        this.explodeAt(i, def);
        continue;
      }
      if (t >= P.life[i]) {
        if (def.hit.kind === 'bullet') this.kill(i);
        else this.explodeAt(i, def);
        continue;
      }
      // collision: the segment since the last ray (round-robin budget)
      if (this.hs.casts < budget) this.collide(i, def, kind, dt);
    }
    this.castCursor = (start + 7) % Math.max(1, hi);
  }

  private collide(i: number, def: WeaponDef, kind: number, dt: number): void {
    const P = this.pool!;
    _v.set(P.cx[i], P.cy[i], P.cz[i]);
    _d.set(P.px[i] - P.cx[i], P.py[i] - P.cy[i], P.pz[i] - P.cz[i]);
    const len = _d.length();
    if (len < 1e-4) return;
    _d.multiplyScalar(1 / len);
    const excl = P.t[i] < WCFG.selfHitS ? P.exclude[i] : null;
    const hit = this.hs.cast(_v, _d, len, excl, false);
    P.cx[i] = P.px[i];
    P.cy[i] = P.py[i];
    P.cz[i] = P.pz[i];
    // T8 hook (ASK-T7-mxq2ki4a): X04 charges stick to PEOPLE (walkers / C03 bodies have no colliders: analytic test on
    // the posed body; a knockdown capsule counts as its person), then ride them (Charges.glue)
    if (kind === PK_THROWN && def.projectile.onStick && def.id !== 'mine') {
      const ph = this.ctx.npcs.personRay?.(_v, _d, hit && hit.tag?.kind !== 'npc' ? hit.distance : len);
      if (ph) {
        this.onContact(i, def, kind, ph.point, ph.normal, _d, -1, null, dt);
        return;
      }
    }
    if (hit) {
      _p.copy(hit.point);
      _n.copy(hit.normal);
      this.onContact(i, def, kind, _p, _n, _d, hit.collider, hit.body, dt);
      return;
    }
    // analytic ground / water (beyond streamed colliders; Z02: exact only when it is low there)
    const gy = this.hs.groundFor(P.px[i], P.pz[i], P.py[i]);
    if (P.py[i] < gy) {
      _p.set(P.px[i], gy, P.pz[i]);
      _n.set(0, 1, 0);
      this.onContact(i, def, kind, _p, _n, _d, -1, null, dt);
    }
  }

  /** A moving projectile touched something. */
  private onContact(i: number, def: WeaponDef, kind: number, p: THREE.Vector3, n: THREE.Vector3, d: THREE.Vector3, col: number, body: RAPIER_T.RigidBody | null, _dt: number): void {
    const P = this.pool!;
    const pr = def.projectile;
    if (kind === PK_THROWN) {
      if (pr.sticky) {
        // X04: its charge registry takes the projectile over (it follows bodies, beeps, chains)
        if (pr.onStick) {
          const S = this.stickInfo;
          S.def = def;
          S.host = P.hosts[i];
          S.point.copy(p);
          S.normal.copy(n);
          S.dir.copy(d);
          S.velocity.set(P.vx[i], P.vy[i], P.vz[i]);
          S.body = body;
          S.collider = col;
          S.t = P.t[i];
          let taken = false;
          try {
            taken = pr.onStick(S);
          } catch (err) {
            reportError(`[weapons] onStick ${def.id} threw`, err);
          }
          S.body = null;
          S.host = null;
          if (taken) {
            this.kill(i);
            return;
          }
        }
        this.stick(i, p, n, body);
        return;
      }
      if ((pr.bounce ?? 0) > 0 && !(P.flags[i] & F_BOUNCED)) {
        // first bounce: reflect, lose energy, keep flying (it goes off on the next contact or the fuse)
        P.flags[i] |= F_BOUNCED;
        const vn = P.vx[i] * n.x + P.vy[i] * n.y + P.vz[i] * n.z;
        const e = pr.bounce ?? 0.4;
        P.vx[i] = (P.vx[i] - (1 + e) * vn * n.x) * 0.8;
        P.vy[i] = (P.vy[i] - (1 + e) * vn * n.y) * 0.8;
        P.vz[i] = (P.vz[i] - (1 + e) * vn * n.z) * 0.8;
        P.px[i] = P.cx[i] = p.x + n.x * 0.12;
        P.py[i] = P.cy[i] = p.y + n.y * 0.12;
        P.pz[i] = P.cz[i] = p.z + n.z * 0.12;
        this.ctx.fx.dust(p, 0.15);
        this.sound.impact(p, false);
        return;
      }
    }
    // X02 bunker buster: through the roof, two floors down, then the blast (never below the ground under it)
    const pen = def.hit.penetrate ?? 0;
    if (pen > 0 && col >= 0 && this.penetrable(col)) {
      p.addScaledVector(d, pen);
      const gy = this.hs.groundFor(p.x, p.z, p.y);
      if (p.y < gy + 0.5) p.y = gy + 0.5;
    }
    P.px[i] = p.x;
    P.py[i] = p.y;
    P.pz[i] = p.z;
    this.impact(i, def, p, n, d, col);
    this.kill(i);
  }

  /** A collider a penetrator goes through (buildings, structures, wonders, hulls: by tag or by its D01 destructible). */
  private penetrable(col: number): boolean {
    const k = this.ctx.physics.tagOf(col)?.kind as string | undefined;
    if (k === 'building' || k === 'structure' || k === 'tower' || k === 'wonder') return true;
    const h = damageCore(this.ctx)?.byCollider?.(col) as { spec?: { kind?: string } } | null | undefined;
    const dk = h?.spec?.kind;
    return dk === 'building' || dk === 'structure' || dk === 'wonder' || dk === 'ship' || dk === 'train';
  }

  /** Sticky charge: glue it to the body it touched (follows it) or to the world. */
  private stick(i: number, p: THREE.Vector3, n: THREE.Vector3, body: RAPIER_T.RigidBody | null): void {
    const P = this.pool!;
    P.flags[i] |= F_STUCK;
    P.vx[i] = P.vy[i] = P.vz[i] = 0;
    P.px[i] = P.ox[i] = p.x + n.x * 0.06;
    P.py[i] = P.oy[i] = p.y + n.y * 0.06;
    P.pz[i] = P.oz[i] = p.z + n.z * 0.06;
    P.dx[i] = n.x;
    P.dy[i] = n.y;
    P.dz[i] = n.z;
    P.life[i] = P.t[i] + 600;
    if (body && !body.isFixed()) {
      P.stuckBody[i] = body.handle;
      const t = body.translation(_rt);
      const r = body.rotation(_rr);
      _q.set(r.x, r.y, r.z, r.w).invert();
      _v.set(P.px[i] - t.x, P.py[i] - t.y, P.pz[i] - t.z).applyQuaternion(_q);
      P.lx[i] = _v.x;
      P.ly[i] = _v.y;
      P.lz[i] = _v.z;
      _v.set(n.x, n.y, n.z).applyQuaternion(_q);
      P.nx[i] = _v.x;
      P.ny[i] = _v.y;
      P.nz[i] = _v.z;
    } else P.stuckBody[i] = -1;
    this.ctx.events.emit('weaponHit', { weapon: weaponAt(P.def[i])?.id ?? '', position: p, kind: 'impact', targetKind: null });
    this.sound.click('empty');
  }

  /** Stuck charges ride their bodies; the detonation queue goes off one by one. */
  private stepSticky(): void {
    const P = this.pool;
    if (!P) return;
    const world = this.ctx.physics.world;
    for (let i = 0; i < P.hi; i++) {
      if (!P.alive[i] || !(P.flags[i] & F_STUCK) || P.stuckBody[i] < 0) continue;
      const b = world.getRigidBody(P.stuckBody[i]);
      if (!b) {
        P.stuckBody[i] = -1;
        continue;
      }
      const t = b.translation(_rt);
      const r = b.rotation(_rr);
      _q.set(r.x, r.y, r.z, r.w);
      _v.set(P.lx[i], P.ly[i], P.lz[i]).applyQuaternion(_q);
      P.ox[i] = P.px[i];
      P.oy[i] = P.py[i];
      P.oz[i] = P.pz[i];
      P.px[i] = t.x + _v.x;
      P.py[i] = t.y + _v.y;
      P.pz[i] = t.z + _v.z;
      _v.set(P.nx[i], P.ny[i], P.nz[i]).applyQuaternion(_q);
      P.dx[i] = _v.x;
      P.dy[i] = _v.y;
      P.dz[i] = _v.z;
    }
    if (this.stickyQueue.length) {
      this.stickyNextT -= this.fixedDt;
      while (this.stickyQueue.length && this.stickyNextT <= 0) {
        const i = this.stickyQueue.shift()!;
        const def = weaponAt(P.def[i]);
        if (P.alive[i] && def) this.explodeAt(i, def);
        this.stickyNextT += 0.08;
      }
    }
  }

  /** ALT on a detonate weapon: every charge of it goes off in placement order, 0.08 s apart. */
  detonateStickies(def?: WeaponDef): number {
    const P = this.pool;
    if (!P) return 0;
    const idx = def ? weaponIndex(def) : -1;
    const list: number[] = [];
    for (let i = 0; i < P.hi; i++) if (P.alive[i] && P.kind[i] === PK_THROWN && (idx < 0 || P.def[i] === idx) && weaponAt(P.def[i])?.projectile.sticky) list.push(i);
    list.sort((a, b) => P.seq[a] - P.seq[b]);
    for (const i of list) if (!this.stickyQueue.includes(i)) this.stickyQueue.push(i);
    if (list.length && this.stickyNextT <= 0) this.stickyNextT = 0;
    return list.length;
  }

  private explodeAt(i: number, def: WeaponDef): void {
    const P = this.pool!;
    _p.set(P.px[i], P.py[i], P.pz[i]);
    _n.set(0, 1, 0);
    _d.set(P.dx[i], P.dy[i], P.dz[i]);
    this.impact(i, def, _p, _n, _d, -2);
    this.kill(i);
  }

  private proximityHit(i: number, def: WeaponDef, tgt: WeaponTarget): void {
    const P = this.pool!;
    _p.set(P.px[i], P.py[i], P.pz[i]);
    _d.set(P.dx[i], P.dy[i], P.dz[i]);
    _n.copy(_d).negate();
    // a sky plane: find the collider nearest to the hit point so the part breaks
    let col = -2;
    if (tgt.skyId !== undefined) {
      const ms = missileSystem(this.ctx);
      const sp = ms?.traffic.planes.find((x) => x.id === tgt.skyId);
      if (sp && ms) {
        let best = Infinity;
        for (const h of sp.collHandles) {
          const c = this.ctx.physics.world.getCollider(h);
          if (!c) continue;
          const t = c.translation(_rt);
          const dd = (t.x - _p.x) ** 2 + (t.y - _p.y) ** 2 + (t.z - _p.z) ** 2;
          if (dd < best) {
            best = dd;
            col = h;
          }
        }
      }
    }
    this.impact(i, def, _p, _n, _d, col, tgt);
    this.kill(i);
  }

  /**
   * The best seeker candidate for a homing projectile without a target (within cone / range of its nose). heat (P03
   * heat-seekers): the hottest thing in the cone, heat × cos(angle): flares 1.4, burning wrecks / engine fires 1,
   * afterburning jets 1, airliners 0.7 … a missed missile curves away into something nobody aimed at.
   */
  private seekTarget(i: number, cone: number, range: number, heat = false): WeaponTarget | null {
    const P = this.pool!;
    _p.set(P.px[i], P.py[i], P.pz[i]);
    _d.set(P.dx[i], P.dy[i], P.dz[i]);
    const list = this.targets(_p, range, this.tmpTargets);
    const cc = Math.cos(cone);
    let best: WeaponTarget | null = null;
    let bs = -Infinity;
    const own = P.hosts[i]?.team === 'player';
    for (const t of list) {
      if ((!heat && t.kind === 'building') || !t.alive() || (own && (t.key === 'player' || t.key.startsWith('flare:player')))) continue;
      if (heat && t.heat < 0.05) continue;
      _v.copy(t.pos).sub(_p);
      const d = _v.length();
      if (d < 1) continue;
      const c = _v.dot(_d) / d;
      if (c < cc) continue;
      const s = heat ? t.heat * c * (1 - t.stealth * 0.5) : c * 2 - d / range + t.heat * 0.5 - t.stealth;
      if (s > bs) {
        bs = s;
        best = t;
      }
    }
    return best;
  }

  // ───────────────────────────── hits & damage ─────────────────────────────
  /** A projectile (index i, or -1) of `def` hit at p (normal n, travel dir d), collider handle col (-1 ground, -2 air). */
  private impact(i: number, def: WeaponDef, p: THREE.Vector3, n: THREE.Vector3, d: THREE.Vector3, col: number, target?: WeaponTarget): void {
    const P = this.pool!;
    const power = i >= 0 ? P.power[i] : 1;
    const host = i >= 0 ? P.hosts[i] : null;
    const h = def.hit;
    this.hits++;
    if (host?.team === 'player') this.lastHitT = this.clock;
    const tag = col >= 0 ? this.ctx.physics.tagOf(col) : null;
    const explosive = h.kind === 'explosion' || h.radius >= 2;
    this.damage({
      position: p, radius: h.radius * (explosive ? Math.cbrt(Math.max(0.2, power)) : 1), impulse: h.impulse * power,
      kind: h.kind, source: `weapons.${def.id}`, collider: col >= 0 ? col : undefined, dir: d, normal: n,
    }, def, host, target ?? null, tag?.kind === 'plane' ? 'plane' : null);
  }

  /**
   * The one damage path for every weapon hit (spec "Damage routing"): explosives through F01's fx.blast when present
   * (it calls D01 itself with our impulse / dp / sourceRef / collider / dir / normal, shakes and booms), else D01
   * apply + explosionEx; before D01: the legacy plane-explosion event (props, NPCs,
   * towers, audio react), radial impulses, camera shake; a direct hit on a sky plane breaks its parts.
   */
  damage(req: DamageRequest, def?: WeaponDef, host?: WeaponHost | null, target?: WeaponTarget | null, _tk?: string | null): void {
    const { ctx } = this;
    const k = explosionScale(ctx);
    const explosive = req.kind === 'explosion' || req.radius >= 2;
    const radius = explosive ? req.radius * Math.cbrt(k) : req.radius;
    const impulse = req.impulse * k;
    const dv = impulse / Math.max(1, WCFG.impulsePerDv);
    const fxTier = def?.hit.fx ?? (explosive ? 'medium' : 'sparks');
    const core = damageCore(ctx);
    const blast = explosive ? blastFx(ctx) : null;
    const tag = req.collider !== undefined ? ctx.physics.tagOf(req.collider) : null;
    // P03 cluster carpets: a blast next to one shown a moment ago (or over the per-0.25 s cap) is damage only
    if (explosive && def?.hit.merge && this.mergeFx(req.position, def.hit.merge, def.hit.mergeS ?? 0.1)) {
      if (core) core.apply({ position: req.position, radius, impulse: dv, kind: req.kind, source: req.source, sourceRef: host ?? undefined, collider: req.collider, dir: req.dir, normal: req.normal, damage: def.hit.dp, legacyEvent: false });
      else this.radialPush(req.position, radius, dv, host?.excludeBody ?? null);
      if (def.hit.upBias) this.upKick(req.position, radius, dv * def.hit.upBias, host?.excludeBody ?? null);
      ctx.fx.dust(req.position, 0.6);
      ctx.events.emit('weaponHit', { weapon: def.id, position: req.position, kind: req.kind, targetKind: req.collider === undefined ? 'ground' : tag ? tagTarget(tag.kind) : null });
      return;
    }
    let skyHandled = false;
    // a sky plane hit directly (or a homing proximity hit on one). P03: every tracked plane is a D01 destructible, so
    // D01 resolves the hit to the part (breakup.damagePart); without D01 the hit goes straight into the plane.
    const skyId = (tag?.data as { sky?: number } | undefined)?.sky ?? target?.skyId;
    if (skyId !== undefined) {
      if (!core || (!ctx.breakup.damagePart && !core.byCollider?.(req.collider ?? -1))) skyHandled = this.hitSkyPlane(skyId, req, def, explosive);
      else skyHandled = true;
      // a missile warhead also breaks the joints around the hit (MissileSystem.strike: HIT PLANE CAM, replays)
      const wh = def?.hit.warhead;
      if (wh) {
        const part = (tag?.data as { part?: string } | undefined)?.part ?? 'fuselageCenter';
        missileSystem(ctx)?.strike(skyId, req.position, part, wh);
      }
    }
    if (explosive) {
      const vel = target ? target.vel : null;
      if (blast) {
        // F01 applies D01 once with these fields (Δv impulse, dp, the shooter's self-hit guard, the struck collider),
        // emits blast + the legacy explosion, queues the arrival shake and plays the tiered boom. radius = DAMAGE
        // reach; tier + fireball pin the look to the weapon's fx class (scaled by G09 like the fallback below).
        const fb = (FX_FIREBALL[fxTier] ?? 5) * Math.cbrt(k);
        let tier: BlastTier = FX_BLAST_TIER[fxTier] ?? 'medium';
        if (fb >= TIER_UP_R) tier = 'huge';
        else if (fb > 0 && fb < TIER_DOWN_R) tier = 'small';
        blast({
          position: req.position, velocity: vel ?? undefined, radius, tier, fireball: fb > 0 ? fb : undefined,
          impulse: dv, dp: def?.hit.dp, sourceRef: host ?? undefined, collider: req.collider, dir: req.dir, normal: req.normal,
          damage: true, source: req.source,
        });
      } else {
        if (core) core.apply({ position: req.position, radius, impulse: dv, kind: req.kind, source: req.source, sourceRef: host ?? undefined, collider: req.collider, dir: req.dir, normal: req.normal, damage: def?.hit.dp, legacyEvent: true });
        const fb = FX_FIREBALL[fxTier] ?? 5;
        ctx.fx.explosionEx?.({ position: req.position, velocity: vel ?? undefined, radius: fb * Math.cbrt(k), kind: fb > 7 ? 'plane' : 'engine', light: true });
        if (!core) {
          // TODO(D01): legacy reactions (props scatter, people knocked over, towers, sound with distance delay)
          ctx.events.emit('planeExplosion', { position: req.position, velocity: vel ?? _vel.set(0, 0, 0), radius: radius * 1.2, kind: 'missile' });
          this.radialPush(req.position, radius, dv, host?.excludeBody ?? null);
          const terrain = ctx.terrain as { blastTrees?: (c: THREE.Vector3, r: number) => number };
          if (radius >= 6) terrain.blastTrees?.(req.position, radius * 0.6);
        }
      }
      if (req.normal && Math.abs(req.normal.y) < 0.5 && tag?.kind === 'building') ctx.fx.scorch?.(req.position, req.normal, radius * 0.5);
      // X02 salvo: the cars in it go UP (flip over the barriers)
      if (def?.hit.upBias) this.upKick(req.position, radius, dv * def.hit.upBias, host?.excludeBody ?? null);
      // camera: blasts near the camera shake it
      const camD = ctx.engine.camera.position.distanceTo(req.position);
      const reach = radius * WCFG.shakeRadii + 20;
      if (camD < reach && !blast) ctx.cameraRig.shake(THREE.MathUtils.clamp(0.9 * (1 - camD / reach), 0.05, 0.9) * Math.min(1.5, radius / 7), 0.5);
      ctx.events.emit('vibrate', { pattern: [40, 30, 70] });
    } else {
      if (core) core.apply({ position: req.position, radius: req.radius, impulse: dv, kind: req.kind, source: req.source, sourceRef: host ?? undefined, collider: req.collider, dir: req.dir, normal: req.normal, damage: req.dp ?? def?.hit.dp ?? 8, legacyEvent: false, push: false });
      if (req.kind === 'beam') this.beamFx(req, tag?.kind ?? null, tag?.material ?? null);
      else if (this.guns && req.kind === 'bullet') {
        // X03: sparks / dust / shards / splashes by material, bullet holes, ricochets, breaches (GunCore)
        try {
          this.guns.impactFx(req, def, host, tag?.kind ?? null, tag?.material ?? null);
        } catch (err) {
          reportError('[weapons] gun impact fx threw', err);
        }
      } else this.bulletFx(req, tag?.kind ?? null, tag?.material ?? null, def);
      if (!skyHandled) this.bulletPush(req, impulse);
    }
    const tk = skyId !== undefined ? 'plane' : tag ? tagTarget(tag.kind) : req.collider === undefined ? null : 'ground';
    ctx.events.emit('weaponHit', { weapon: def?.id ?? req.source, position: req.position, kind: req.kind, targetKind: tk });
  }

  private fxRing = new Float32Array(16 * 4).fill(-99);
  private fxHead = 0;

  /** True = merge this blast into a recent one (within r m and `win` s, default 0.1) or the 0.25 s window is full; else record it. */
  private mergeFx(p: THREE.Vector3, r: number, win = 0.1): boolean {
    const R = this.fxRing;
    const now = this.clock;
    const cap = ((this.ctx.quality.level as string) ?? 'medium') === 'low' ? 4 : 8;
    let inWindow = 0;
    for (let k = 0; k < 16; k++) {
      const o = k * 4;
      const age = now - R[o + 3];
      if (age < 0 || age > Math.max(0.25, win)) continue;
      if (age <= 0.25) inWindow++;
      if (age < win) {
        const dx = R[o] - p.x, dy = R[o + 1] - p.y, dz = R[o + 2] - p.z;
        if (dx * dx + dy * dy + dz * dz < r * r) return true;
      }
    }
    if (inWindow >= cap) return true;
    const o = this.fxHead * 4;
    R[o] = p.x;
    R[o + 1] = p.y;
    R[o + 2] = p.z;
    R[o + 3] = now;
    this.fxHead = (this.fxHead + 1) % 16;
    return false;
  }

  /** Before P03's per-part HP: explosives break the joints around the hit part; bullets wear a part down until it goes. */
  private hitSkyPlane(skyId: number, req: DamageRequest, def: WeaponDef | undefined, explosive: boolean): boolean {
    const ms = missileSystem(this.ctx);
    if (!ms) return false;
    const plane = ms.traffic.planes.find((x) => x.id === skyId);
    if (!plane || plane.down) return false;
    const wasHit = plane.hit;
    const echo = () => {
      // a whole airliner brought down by one shot: the overkill echo
      if (!wasHit && plane.hit && plane.visual.dims.span >= WCFG.overkill.ratio * Math.max(1, def?.hit.radius ?? 1)) this.overkill(req.position);
    };
    const part = (req.collider !== undefined ? (this.ctx.physics.tagOf(req.collider)?.data as { part?: string } | undefined)?.part : undefined) ?? 'fuselageCenter';
    // P03: per-part HP through the breakup system (engines burn, wings split, tails come off)
    const B = this.ctx.breakup;
    if (B.damagePart) {
      B.damagePart(plane.tracked, part, def?.hit.dp ?? (explosive ? 160 : 8), { kind: req.kind, at: req.position, radius: explosive ? req.radius : 0, source: req.source });
      echo();
      return true;
    }
    if (explosive) {
      ms.strike(plane, req.position, part, WARHEAD[def?.hit.fx ?? 'medium'] ?? 'medium');
      echo();
      return true;
    }
    const key = `${skyId}:${part}`;
    const hp = (this.skyHp.get(key) ?? 0) + (def?.hit.dp ?? 8);
    if (hp >= WCFG.skyPartHp) {
      this.skyHp.delete(key);
      ms.strike(plane, req.position, part, 'small');
      this.ctx.events.emit('toast', { text: `💥 ${plane.name}: ${part.replace(/([A-Z])/g, ' $1').toUpperCase()} HIT`, ms: 1500 });
      echo();
    } else this.skyHp.set(key, hp);
    if (this.skyHp.size > 256) this.skyHp.clear();
    return true;
  }

  private bulletFx(req: DamageRequest, kind: string | null, material: string | null, def?: WeaponDef): void {
    const { ctx } = this;
    const p = req.position;
    const n = req.normal ?? UP;
    if (material === 'water' || (req.collider === undefined && this.hs.waterAt(p.x, p.z))) {
      ctx.fx.splash?.({ position: p, velocity: _vel.set(0, -40, 0), size: 0.35 });
      return;
    }
    const metal = material === 'metal' || kind === 'plane' || kind === 'parkedCar' || kind === 'player' || kind === 'wreck';
    if (metal) {
      ctx.fx.sparks(p, n, 0.45);
    } else if (material === 'glass') {
      ctx.fx.glassShards(p, 4);
      ctx.fx.sparks(p, n, 0.2);
    } else if (material === 'flesh' || kind === 'npc') {
      ctx.fx.dust(p, 0.25, 0xb8a89a);
    } else {
      const col = material === 'grass' || material === 'foliage' ? 0x8a8a5a : material === 'sand' ? 0xe6d3a8 : material === 'snow' ? 0xf4f6f8 : material === 'dirt' ? 0x8b6b4a : 0xc8c2b8;
      ctx.fx.dust(p, 0.22, col);
      if (material === 'concrete' || material === 'rock' || material === 'asphalt' || kind === 'building') ctx.fx.sparks(p, n, 0.12);
      if (kind === 'building' && this.shots % 3 === 0 && Math.abs(n.y) < 0.6) ctx.fx.scorch?.(p, n, 0.28);
    }
    this.sound.impact(p, metal);
    void def;
  }

  /** A bullet shoves the dynamic body it hit (light props fly, cars rock). */
  private bulletPush(req: DamageRequest, impulse: number): void {
    if (req.collider === undefined || !req.dir) return;
    try {
      const c = this.ctx.physics.world.getCollider(req.collider);
      const b = c?.parent();
      if (!b || !b.isDynamic()) return;
      const m = b.mass();
      const j = Math.min(impulse * 0.5, m * 4);
      b.applyImpulseAtPoint({ x: req.dir.x * j, y: req.dir.y * j + j * 0.15, z: req.dir.z * j }, req.position, true);
    } catch {
      /* body gone */
    }
  }

  /** Radial Δv push for every dynamic body in the blast (your own vehicle at 30 %). */
  private radialPush(c: THREE.Vector3, radius: number, dv: number, own: RAPIER_T.RigidBody | null): void {
    const world = this.ctx.physics.world;
    if (!world || !(radius > 0) || !(dv > 0)) return;
    try {
      const filter = G.PROP | G.PARKED | G.DEBRIS | G.NPC | G.PLAYER; // planes break through the breakup system instead
      const seen = this.seenBodies;
      seen.clear();
      world.intersectionsWithShape(c, { x: 0, y: 0, z: 0, w: 1 }, this.ball(radius), (collider) => {
        const body = collider.parent();
        if (!body || !body.isDynamic() || seen.has(body.handle)) return true;
        seen.add(body.handle);
        const p = body.translation(_rt);
        const dx = p.x - c.x, dy = p.y - c.y, dz = p.z - c.z;
        const dist = len3(dx, dy, dz) || 0.001;
        const fall = Math.max(0, 1 - dist / radius);
        let imp = Math.min(dv, 40) * fall * body.mass();
        if (own && body.handle === own.handle) imp *= WCFG.selfBlastShare;
        body.applyImpulse({ x: (dx / dist) * imp, y: (Math.max(0, dy / dist) + 0.45) * imp, z: (dz / dist) * imp }, true);
        body.applyTorqueImpulse({ x: (Math.random() - 0.5) * imp * 0.2, y: (Math.random() - 0.5) * imp * 0.2, z: (Math.random() - 0.5) * imp * 0.2 }, true);
        return true;
      }, undefined, groups(G.ALL, filter));
    } catch (err) {
      reportError('[weapons] radial push failed', err);
    }
  }

  /**
   * X02 salvo up-bias: an extra upward Δv (× falloff) and a tumble for the dynamic cars, props and debris in the blast
   * (your own vehicle at the self share), on top of D01's radial push: cars flip over the barriers.
   */
  private upKick(c: THREE.Vector3, radius: number, dvUp: number, own: RAPIER_T.RigidBody | null): void {
    const world = this.ctx.physics.world;
    if (!world || !(radius > 0) || !(dvUp > 0)) return;
    try {
      const seen = this.seenBodies;
      seen.clear();
      world.intersectionsWithShape(c, { x: 0, y: 0, z: 0, w: 1 }, this.ball(radius * 1.15), (collider) => {
        const body = collider.parent();
        if (!body || !body.isDynamic() || seen.has(body.handle)) return true;
        seen.add(body.handle);
        const p = body.translation(_rt);
        const dist = len3(p.x - c.x, p.y - c.y, p.z - c.z);
        const fall = Math.max(0, 1 - dist / (radius * 1.15));
        const m = body.mass();
        let j = Math.min(dvUp, 14) * fall * m;
        if (own && body.handle === own.handle) j *= WCFG.selfBlastShare;
        if (j <= 0) return true;
        body.applyImpulse({ x: 0, y: j, z: 0 }, true);
        // roll it about the axis across the blast direction: it tips over away from the hit
        const dx = p.x - c.x, dz = p.z - c.z;
        const hl = len2(dx, dz) || 1;
        const tq = j * 0.12;
        body.applyTorqueImpulse({ x: (dz / hl) * tq, y: (Math.random() - 0.5) * tq * 0.3, z: (-dx / hl) * tq }, true);
        return true;
      }, undefined, groups(G.ALL, G.PROP | G.PARKED | G.DEBRIS | G.PLAYER));
    } catch (err) {
      reportError('[weapons] up kick failed', err);
    }
  }

  private seenBodies = new Set<number>();
  private ballShape: RAPIER_T.Ball | null = null;
  private ball(r: number): RAPIER_T.Ball {
    if (!this.ballShape) this.ballShape = new RAPIER.Ball(r);
    else this.ballShape.radius = r;
    return this.ballShape;
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(dt: number, alpha: number): void {
    const { ctx } = this;
    this.alpha = alpha;
    const driving = ctx.game.state === 'driving' && !ctx.replay?.active;
    this.input.update(ctx.engine.realDt);
    // host + loadout
    const host = driving ? this.resolveHost() : null;
    if (host !== this.host) {
      this.host = host;
      this.lockSystem?.reset();
    }
    const L = host ? this.loadoutFor(host.kind) : null;
    if (L !== this.loadout) {
      this.loadout = L;
      this.switchT = 0;
      if (L) this.ctx.events.emit('weaponSwitched', { id: L.slots[L.current]?.def.id ?? '' });
    }
    const armed = !this.lender && !!(host && L && L.slots.length && ctx.input.enabled && !ctx.missiles?.controlling && !ctx.missiles?.viewing);
    this.input.armed = armed;
    if (!armed) {
      if (!this.lender) this.input.clearEdges(); // Y01: a lender reads the presses itself
      if (!host) {
        this.uiFire = this.uiAlt = false;
      }
    } else {
      const wheelOpen = !!this.wheel?.open;
      if (this.input.pressed('weapon.next')) {
        if (wheelOpen) this.wheel!.flip(1);
        else this.cycle(1);
      }
      if (this.input.pressed('weapon.prev')) {
        if (wheelOpen) this.wheel!.flip(-1);
        else this.cycle(-1);
      }
      this.syncButtons();
      this.syncCounter();
      if (this.input.pressed('weapon.fire')) this.fireLatch++;
      if (this.input.pressed('weapon.alt')) this.altLatch++;
      if (this.input.released('weapon.alt')) this.altReleaseLatch++;
      this.input.released('weapon.fire');
    }
    this.wheel?.update(ctx.engine.realDt, armed);
    if (host && L) this.computeAim(host);
    this.lockSystem?.update(dt, armed);
    this.applyZoom(ctx.engine.realDt, armed);
    this.render(alpha);
    this.hud?.update(ctx.engine.realDt, armed);
    this.sound.tone(armed ? this.lock.tone : 'none', this.lock.progress);
    const beamOn = armed && this.clock - this.beamFireT < 0.12 ? 1 : 0;
    this.beamLevel += (beamOn - this.beamLevel) * Math.min(1, ctx.engine.realDt * 12);
    if (this.beamLevel > 0.01 || beamOn) this.sound.beam(this.beamLevel);
  }

  /** Aim: where the shots converge (camera ray / boresight / hybrid, the agent's override). */
  private computeAim(host: WeaponHost): void {
    const { ctx } = this;
    const cam = ctx.engine.camera;
    host.object.updateWorldMatrix(true, false);
    const ex = host.excludeBody ?? null;
    const ov = this.override;
    if (ov) {
      const tp = (ov as WeaponTarget).key !== undefined ? (ov as WeaponTarget).pos : (ov as THREE.Vector3);
      if ((ov as WeaponTarget).key !== undefined && !(ov as WeaponTarget).alive()) this.override = null;
      // a sky plane moves every frame: its target object only refreshes when someone collects targets
      const sid = (ov as WeaponTarget).skyId;
      if ((ov as WeaponTarget).refresh) (ov as WeaponTarget).refresh!();
      else if (sid !== undefined) {
        const sp = missileSystem(ctx)?.traffic.byId(sid);
        if (sp && !sp.gone) {
          tp.copy(sp.pos);
          (ov as WeaponTarget).vel.copy(sp.vel);
        }
      }
      this.aimOrigin.setFromMatrixPosition(host.object.matrixWorld);
      // P03: a cannon aimed at a moving target by the agent fires at its lead point (the gunsight tracks the override)
      this.aimAssisted = !!this.assist && (ov as WeaponTarget).key !== undefined;
      this.aimPoint.copy(this.aimAssisted ? this.assist! : tp);
      this.aimDir.copy(this.aimPoint).sub(this.aimOrigin).normalize();
      this.aimDist = this.aimOrigin.distanceTo(this.aimPoint);
      this.project();
      return;
    }
    this.aimAssisted = false;
    const aimMode = this.current?.aim ?? host.aim;
    if (aimMode === 'camera') {
      this.aimOrigin.copy(cam.position);
      cam.getWorldDirection(this.aimDir);
    } else {
      this.aimOrigin.setFromMatrixPosition(host.object.matrixWorld);
      _fwd.set(0, 0, 1).applyQuaternion(host.object.getWorldQuaternion(_q)).normalize();
      const wheeled = host.kind === 'car' || host.kind === 'truck';
      // X02: from roof height (a ray from the road surface clips every kerb), and look back (B) = the crosshair
      // flips behind the car: rear launch, any car weapon fires backward
      if (wheeled) this.aimOrigin.y += 1.2;
      if (wheeled && aimMode === 'hybrid' && ctx.input.state.lookBack) _fwd.negate();
      this.aimDir.copy(_fwd);
      if (aimMode === 'hybrid') {
        // car / truck: the nose, a touch up (never into the road just ahead), bent ≤ 8° toward where the camera looks
        this.aimDir.y += 0.03;
        cam.getWorldDirection(_v);
        const yawCam = Math.atan2(_v.x, _v.z), yawFwd = Math.atan2(_fwd.x, _fwd.z);
        let dy = yawCam - yawFwd;
        dy = Math.atan2(Math.sin(dy), Math.cos(dy));
        const bend = THREE.MathUtils.degToRad(WCFG.hybridBendDeg);
        if (Math.abs(dy) < Math.PI * 0.6) this.aimDir.applyAxisAngle(UP, THREE.MathUtils.clamp(dy, -bend, bend));
        this.aimDir.normalize();
        // and up to 6° toward a locked / soft-locked target
        const t = this.lock.target;
        if (t) {
          _v2.copy(t.pos).sub(this.aimOrigin).normalize();
          const a = this.aimDir.angleTo(_v2);
          const lim = THREE.MathUtils.degToRad(WCFG.hybridLockDeg);
          if (a > 1e-4) this.aimDir.lerp(_v2, Math.min(1, lim / a)).normalize();
        }
      }
    }
    // P03 gunsight: the lead pip inside the gun cone → the rounds go to the pip (1 km/s rounds need the lead)
    const as = this.assist;
    if (as && aimMode === 'boresight') {
      _v2.copy(as).sub(this.aimOrigin);
      const d = _v2.length();
      if (d > 5 && this.aimDir.angleTo(_v2.multiplyScalar(1 / d)) < THREE.MathUtils.degToRad(this.assistDeg)) {
        this.aimDir.copy(_v2);
        this.aimDist = d;
        this.aimPoint.copy(as);
        this.aimAssisted = true;
        this.project();
        return;
      }
    }
    const hit = this.hs.cast(this.aimOrigin, this.aimDir, WCFG.aimRange, ex, true);
    this.aimDist = hit ? hit.distance : WCFG.aimFallback;
    this.aimPoint.copy(this.aimOrigin).addScaledVector(this.aimDir, this.aimDist);
    // camera aim: never converge behind the muzzle (a wall right behind you)
    this.project();
  }

  private project(): void {
    const cam = this.ctx.engine.camera;
    cam.updateMatrixWorld();
    _v.copy(this.aimPoint).project(cam);
    const on = _v.z < 1 && Math.abs(_v.x) < 1.2 && Math.abs(_v.y) < 1.2;
    const el = this.ctx.engine.renderer.domElement;
    const w = el.clientWidth || window.innerWidth, h = el.clientHeight || window.innerHeight;
    this.cross.on = on;
    this.cross.x = (_v.x * 0.5 + 0.5) * w;
    this.cross.y = (-_v.y * 0.5 + 0.5) * h;
  }

  /** Alt = zoom: FOV × 0.5 while held (written after the camera rig each frame). */
  private applyZoom(realDt: number, armed: boolean): void {
    const cam = this.ctx.engine.camera;
    if (cam.fov !== this.lastFovWritten) this.rigFov = cam.fov;
    const want = armed && this.current?.alt === 'zoom' && this.wantAlt() && !this.wheel?.open ? 1 : 0;
    this.zoomK += (want - this.zoomK) * Math.min(1, realDt * 10);
    if (this.zoomK < 0.002 && want === 0) {
      this.zoomK = 0;
      this.lastFovWritten = -1;
      return;
    }
    cam.fov = this.rigFov * (1 + ((this.current?.gun?.zoomFov ?? WCFG.zoomFov) - 1) * this.zoomK);
    cam.updateProjectionMatrix();
    this.lastFovWritten = cam.fov;
  }

  // ───────────────────────────── render ─────────────────────────────
  private render(alpha: number): void {
    const P = this.pool, T = this.tracers, M = this.models, R = this.trails;
    if (!P || !T || !M || !R) return;
    const cam = this.ctx.engine.camera;
    T.begin();
    M.begin();
    const now = this.clock + alpha * this.fixedDt;
    const nightF = (this.ctx.env?.nightFactor as number) ?? 0;
    const night = 1 + 0.6 * nightF;
    const nightK = THREE.MathUtils.clamp((nightF - 0.25) / 0.45, 0, 1);
    const tl = WCFG.tracerLen, tw = WCFG.tracerWidth;
    const puffEvery = WCFG.puffEvery;
    for (let i = 0; i < P.hi; i++) {
      if (!P.alive[i]) continue;
      const kind = P.kind[i];
      const def = weaponAt(P.def[i]);
      if (!def) continue;
      if (kind === PK_HITSCAN) {
        if (!(P.flags[i] & F_TRACER)) continue;
        const tt = P.t[i] + alpha * this.fixedDt;
        const s = Math.min(P.dist[i], tt * P.speed[i]);
        const hx = P.sx[i] + P.dx[i] * s, hy = P.sy[i] + P.dy[i] * s, hz = P.sz[i] + P.dz[i] * s;
        const len = Math.min(tl * (P.speed[i] > 1500 ? 1.6 : 1), s);
        _col.setHex(def.color ?? 0xffe9b0);
        T.streak(hx, hy, hz, P.dx[i], P.dy[i], P.dz[i], len, tw, _col.r * 2.2 * night, _col.g * 2 * night, _col.b * 1.8 * night);
        continue;
      }
      const a = P.flags[i] & F_STUCK ? 1 : alpha;
      const x = P.ox[i] + (P.px[i] - P.ox[i]) * a;
      const y = P.oy[i] + (P.py[i] - P.oy[i]) * a;
      const z = P.oz[i] + (P.pz[i] - P.oz[i]) * a;
      const model = def.projectile.model ?? 'rocket';
      if (kind === PK_ROCKET || kind === PK_HOMING) {
        M.put(model, x, y, z, P.dx[i], P.dy[i], P.dz[i], P.t[i] * 9);
        // flame + glow behind the nozzle (in the tracer draw call)
        const k = def.projectile.flame ?? (model === 'missile' ? 1.15 : 0.8);
        const nzx = x - P.dx[i] * k, nzy = y - P.dy[i] * k, nzz = z - P.dz[i] * k;
        const fl = 1.2 + 0.25 * Math.sin(now * 61 + i);
        const nfl = def.projectile.nightFlares;
        if (nfl && nfl.length && nightK > 0) {
          // X02 salvo after dark: coloured flares (coral, mint, butter), fireworks fired flat across the city
          _col.setHex(nfl[P.seq[i] % nfl.length]);
          const cr = 3 + (_col.r * 3.6 - 3) * nightK, cg = 1.7 + (_col.g * 3.6 - 1.7) * nightK, cb = 0.7 + (_col.b * 3.6 - 0.7) * nightK;
          T.streak(nzx, nzy, nzz, P.dx[i], P.dy[i], P.dz[i], 1.6 * fl * k * (1 + 1.2 * nightK), 0.5 * k * (1 + 0.7 * nightK), cr, cg, cb);
          T.sprite(nzx, nzy, nzz, 1.3 * k * fl * (1 + 1.6 * nightK), cr * 0.55, cg * 0.55, cb * 0.55, i);
        } else {
          T.streak(nzx, nzy, nzz, P.dx[i], P.dy[i], P.dz[i], 1.6 * fl * k, 0.5 * k, 3, 1.7, 0.7);
          T.sprite(nzx, nzy, nzz, 1.3 * k * fl, 1.6, 1.0, 0.55, i);
        }
        const r = P.ribbon[i];
        if (r >= 0) R.push(r, nzx, nzy, nzz, now);
        else {
          P.puff[i] += len3(P.px[i] - P.ox[i], P.py[i] - P.oy[i], P.pz[i] - P.oz[i]);
          if (P.puff[i] > puffEvery) {
            P.puff[i] = 0;
            _p.set(nzx, nzy, nzz);
            this.ctx.fx.smoke(_p, 0.15);
          }
        }
      } else if (kind === PK_THROWN || kind === PK_BALLISTIC || kind === PK_DROPPED) {
        const spin = P.flags[i] & F_STUCK ? 0 : P.t[i] * 14;
        M.put(model, x, y, z, P.dx[i], P.dy[i], P.dz[i], spin);
        const st = def.projectile.streak ?? 0;
        if (st > 0 && !(P.flags[i] & F_STUCK) && (!def.projectile.tracerEvery || P.flags[i] & F_TRACER)) {
          // incoming shells: a hot streak behind them (the shell itself is a blur at 300 m/s)
          _col.setHex(def.color ?? 0xffc290);
          T.streak(x, y, z, P.dx[i], P.dy[i], P.dz[i], st, 0.55, _col.r * 1.5 * night, _col.g * 1.2 * night, _col.b * 0.9 * night);
        }
        if (def.projectile.sticky || (def.projectile.fuseS ?? 0) > 0) {
          // blinking light: faster as the fuse runs out
          const f = def.projectile.fuseS ? 2 + 10 * Math.min(1, P.t[i] / def.projectile.fuseS) : 2.2;
          if (Math.sin(now * f * Math.PI * 2) > 0.2) T.sprite(x + P.dx[i] * 0.12, y + P.dy[i] * 0.12 + 0.08, z + P.dz[i] * 0.12, 0.45, 2.4, 0.25, 0.15);
        }
      }
    }
    // muzzle flashes (follow their host)
    for (const f of this.flashes) {
      const age = now - f.t0;
      if (age < 0 || age > 0.06) continue;
      const k = 1 - age / 0.06;
      if (f.obj) {
        _p.set(f.lx, f.ly, f.lz).applyMatrix4(f.obj.matrixWorld);
        _d.set(f.dx, f.dy, f.dz).transformDirection(f.obj.matrixWorld);
      } else {
        _p.set(f.lx, f.ly, f.lz);
        _d.set(f.dx, f.dy, f.dz);
      }
      _col.setHex(f.color);
      T.sprite(_p.x, _p.y, _p.z, f.size * (0.7 + 0.5 * k), _col.r * 2.5 * k, _col.g * 2.1 * k, _col.b * 1.6 * k, f.t0 * 37);
      T.streak(_p.x + _d.x * f.size * 1.1, _p.y + _d.y * f.size * 1.1, _p.z + _d.z * f.size * 1.1, _d.x, _d.y, _d.z, f.size * 1.3, f.size * 0.5, 2.4 * k, 1.8 * k, 1.0 * k);
    }
    // X03: GunCore's rounds (tracers, ricochet streaks) in the same draw call
    if (this.guns) {
      try {
        this.guns.render(T, now, alpha, nightF);
      } catch (err) {
        reportError('[weapons] gun render threw', err);
      }
    }
    // overheated barrel glow on the current gun (hosts with X03 gun models glow their barrels instead)
    const slot = this.slot;
    if (this.host && slot?.def.heatMax && slot.heat > slot.def.heatMax * 0.55 && !this.guns?.hasModel(this.host)) {
      const hk = (slot.heat / slot.def.heatMax - 0.55) / 0.45;
      for (const m of this.host.mounts) {
        if (!m.name.startsWith('gun')) continue;
        _p.copy(m.local).applyMatrix4(this.host.object.matrixWorld);
        T.sprite(_p.x, _p.y, _p.z, 0.35 + 0.3 * hk, 1.6 * hk, 0.35 * hk, 0.08 * hk);
      }
    }
    // beams (laser): a white-hot core inside a coloured glow, a flare where it cuts
    for (const b of this.beams) {
      if (b.until < now || !b.obj) continue;
      _p.set(b.lx, b.ly, b.lz).applyMatrix4(b.obj.matrixWorld);
      _d.set(b.ex - _p.x, b.ey - _p.y, b.ez - _p.z);
      const len = _d.length();
      if (len < 0.5) continue;
      _d.multiplyScalar(1 / len);
      _col.setHex(b.color);
      const fl = 0.85 + 0.15 * Math.sin(now * 90);
      T.beam(b.ex, b.ey, b.ez, _d.x, _d.y, _d.z, len, 0.13 * fl, 2.6, 2.8, 2.9);
      T.beam(b.ex, b.ey, b.ez, _d.x, _d.y, _d.z, len, 0.75 * fl, _col.r * 1.3, _col.g * 1.3, _col.b * 1.3);
      T.sprite(_p.x, _p.y, _p.z, 0.9 * fl, _col.r * 2, _col.g * 2, _col.b * 2, now * 7);
      if (b.hit) T.sprite(b.ex, b.ey, b.ez, 2.6 * fl, 2.4, 1.9, 1.3, now * 11);
    }
    // X05: other features' glows in the same draw call (designator laser, strike line previews, the Sky Lance head)
    const hooks = this.renderHooks;
    for (let k = 0; k < hooks.length; k++) {
      try {
        hooks[k](T, now);
      } catch (err) {
        reportError('[weapons] render hook threw', err);
      }
    }
    T.end();
    M.end();
    R.draw(now, cam);
  }
}

function tagTarget(kind: string): 'plane' | 'car' | 'building' | 'person' | 'prop' | 'ground' | null {
  switch (kind) {
    case 'plane':
    case 'wreck':
      return 'plane';
    case 'parkedCar':
    case 'player':
      return 'car';
    case 'building':
      return 'building';
    case 'npc':
      return 'person';
    case 'prop':
    case 'staticProp':
      return 'prop';
    case 'ground':
    case 'road':
      return 'ground';
    default:
      return null;
  }
}

/** Random direction inside a cone of half-angle `a` around the unit vector `d` (in place). */
function jitter(d: THREE.Vector3, a: number): void {
  if (!(a > 0)) return;
  // a perpendicular basis
  const ux = Math.abs(d.y) < 0.9 ? 0 : 1, uy = Math.abs(d.y) < 0.9 ? 1 : 0;
  _v.set(ux, uy, 0).cross(d).normalize();
  _v2.crossVectors(d, _v);
  const r = Math.sqrt(Math.random()) * Math.tan(a);
  const t = Math.random() * Math.PI * 2;
  d.addScaledVector(_v, Math.cos(t) * r).addScaledVector(_v2, Math.sin(t) * r).normalize();
}
