import * as THREE from 'three';
import { G, groups, RAPIER } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { CarVisual, GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { sfxClunk } from '../../vehicle/sfx';
import { weaponDef } from '../weapons/registry';
import type { WeaponDef, WeaponFireContext, WeaponHost, WeaponMount, WeaponTarget } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import type { FleetSystem } from '../fleet/FleetSystem';
import type { FleetVehicle } from '../fleet/FleetVehicle';
import { MCFG } from './config';
import {
  armourGeo, DROP_EXIT, DROP_HINGE, HOOD_BARRELS, HOOD_MUZZLE_Z, PLOUGH_RISE, PLOUGH_W, PLOUGH_Y0, ploughProfile,
  TURRET_MUZZLE, TURRET_PIVOT,
} from './geometry';
import {
  Hardware, K_DROP_BOX, K_DROP_HATCH, K_HOOD_BARREL, K_HOOD_BASE, K_HUB, K_PLOUGH, K_SPIKE_BAR, K_TURRET_BASE, K_TURRET_HEAD,
} from './Hardware';
import { Carriers, PRESETS_REF } from './Carriers';
import { MountPreview } from './Preview';
import { frameFromDef, frameFromVisual, newFrame } from './MountPoints';
import { MountSound } from './sound';
import type { FleetVehicleHandle } from '../fleet/types';
import type { FrontHw, HoodHw, IMounts, MountFrame, MountLoadout, MountPreset, MountSlot, RearHw, RoofHw } from './types';

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _R = new THREE.Matrix4();
const _Ri = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _v = new THREE.Vector3();
const _f = new THREE.Vector3();
const _l = new THREE.Vector3();
const _s = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _e = new THREE.Euler();
const _col = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);
const _rv = { x: 0, y: 0, z: 0 };
const _rv2 = { x: 0, y: 0, z: 0 };
const _rv3 = { x: 0, y: 0, z: 0 };
const _rq = { x: 0, y: 0, z: 0, w: 1 };

export const EMPTY: Readonly<MountLoadout> = Object.freeze({ roof: 'none', hood: 'none', rear: 'none', front: 'none', deck: 'none', hubs: false, armour: false, auto: false });
export const PRESETS: Record<MountPreset, MountLoadout> = {
  interceptor: { ...EMPTY, roof: 'pod', hood: 'guns' },
  wasteland: { ...EMPTY, front: 'plough', hubs: true, rear: 'mines', armour: true },
  artillery: { ...EMPTY, roof: 'pod', armour: true },
  sentinel: { ...EMPTY, roof: 'turret', hood: 'guns', auto: true },
};
Object.assign(PRESETS_REF, PRESETS);
/** The weapon a preset selects first. */
const PRESET_FIRST: Record<MountPreset, string> = { interceptor: 'carHoming', wasteland: 'mineDropper', artillery: 'carSalvo', sentinel: 'minigun' };
export const PRESET_INFO: Record<MountPreset, string> = {
  interceptor: 'hood guns + roof missile pod',
  wasteland: 'ram plough + hub spikes + rear mines + armour',
  artillery: 'roof salvo pod + armour',
  sentinel: 'auto roof turret + hood guns',
};
export const ROOF_HW: readonly RoofHw[] = ['none', 'pod', 'turret'];
export const HOOD_HW: readonly HoodHw[] = ['none', 'guns'];
export const REAR_HW: readonly RearHw[] = ['none', 'mines'];
export const FRONT_HW: readonly FrontHw[] = ['none', 'plough', 'spikes'];

interface SavedMounts extends Record<string, unknown> {
  v: number;
  /** Loadout per vehicle key (fleet def id, 'car' = the garage car). */
  by: Record<string, MountLoadout>;
  /** The car's X01 loadout before V08 replaced it (restored when the mounts come off). */
  prevIds: string[] | null;
}

/** Bolt-on slot timers (index): roof, hood, rear, front, hubs, armour. */
const B_ROOF = 0, B_HOOD = 1, B_REAR = 2, B_FRONT = 3, B_HUBS = 4, B_ARMOUR = 5, B_DECK = 6;

const easeOutBounce = (t: number): number => {
  const n = 7.5625, d = 2.75;
  if (t < 1 / d) return n * t * t;
  if (t < 2 / d) return n * (t -= 1.5 / d) * t + 0.75;
  if (t < 2.5 / d) return n * (t -= 2.25 / d) * t + 0.9375;
  return n * (t -= 2.625 / d) * t + 0.984375;
};
const wrapPi = (a: number) => {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
};
const mount = (name: string, store?: string): WeaponMount => ({ name, local: new THREE.Vector3(), dir: new THREE.Vector3(0, 0, 1), store });

/**
 * V08 · Vehicle weapon mounts (`ctx.features.mounts`). The driven vehicle carries a loadout (per vehicle key, saved):
 * roof missile pod (X02's rack) or a rotating twin turret (X01 minigun), twin hood guns (X01 machine gun), a rear
 * mine dropper (its own X01 weapon laying X04 mines through `explosives.dropMine`), a ram plough (an extra chassis
 * collider + launch assist) or a spike bar, hub spikes (tyre bursts on contact) and armour plates. Hardware is drawn
 * by `Hardware` (instanced, matrices from the vehicle root every frame); X01's car host mounts are moved onto the
 * visible barrels / tubes / chute. See docs/part4/V08.md.
 */
export class Mounts implements FeatureSystem, IMounts {
  readonly name = 'mounts';
  readonly hw = new Hardware();
  readonly sound: MountSound;
  /** Slice C: armed AI vehicles. */
  readonly carriers: Carriers;
  private readonly preview = new MountPreview();
  private store: { readonly data: SavedMounts; update(fn: (d: SavedMounts) => void): void } | null = null;
  private cur: MountLoadout = { ...EMPTY };
  private key = 'car';
  private vis: unknown = null;
  private frame: MountFrame = newFrame();
  private hasFrame = false;
  private paint = new THREE.Color(1, 1, 1);
  private w: Weapons | null = null;
  private dropDef: WeaponDef | null = null;
  private inited = false;
  private offs: (() => void)[] = [];
  // animation
  private bolt = new Float32Array(7).fill(9);
  private landed = [true, true, true, true, true, true, true];
  private yaw = 0;
  private pitch = 0;
  private idleT = 0;
  private hatch = 0;
  private hatchOpenT = 0;
  private recoil = new Float32Array(2);
  private headKick = 0;
  /** The dropper is out because its weapon is picked (no rear mount): 0..1 fold-out. */
  private autoDrop = 0;
  private blown = false;
  // X01 host mounts
  private carHost: WeaponHost | null = null;
  private gunL: WeaponMount | null = null;
  private gunR: WeaponMount | null = null;
  private readonly gunDefaults = [new THREE.Vector3(), new THREE.Vector3()];
  /** gunL / gunR sit on our hardware right now (their X01 spots come back when it goes). */
  private gunsOwned = false;
  private readonly turMounts = [mount('tur.L', 'minigun'), mount('tur.R', 'minigun')];
  private readonly dropMount = mount('drop', 'mineDropper');
  // trailer deck turret (V03 semis: the hitched trailer's roof)
  private deckFv: FleetVehicle | null = null;
  private readonly deckFrame = newFrame();
  private deckDef = '';
  private deckYaw = Math.PI;
  private deckPitch = 0;
  private deckIdle = 0;
  private readonly deckMounts = [mount('deck.L', 'minigun'), mount('deck.R', 'minigun')];
  private readonly _D = new THREE.Matrix4();
  // auto-track
  private autoT = 0;
  private autoTarget: WeaponTarget | null = null;
  private aimHeld = false;
  private tmpTargets: WeaponTarget[] = [];
  private readonly autoPoint = new THREE.Vector3();
  // plough
  private ploughCol = -1;
  private ploughBody = -1;
  private ploughSig = '';
  private launchedAt = new Map<number, number>();
  private slowT = 0;
  private slowCool = 0;
  // stats
  readonly stats = { dropped: 0, launched: 0, bursts: 0, bolts: 0, impaled: 0 };
  /** Props skewered on the spike bar (joint + body handles, seconds left). */
  private impaled: { joint: number; body: number; t: number }[] = [];
  private counterStr: string | null = null;
  private counterN = -1;

  constructor(readonly ctx: GameContext) {
    this.sound = new MountSound(ctx);
    this.carriers = new Carriers(ctx, this.hw, this.sound);
    this.attachWeapons();
  }

  // ─────────────────────────────── X01 wiring ───────────────────────────────
  /** X01 exists when we are created (postCamera order 8): our dropper weapon registers at once (saved loadouts resolve it). */
  private attachWeapons(): void {
    if (this.w) return;
    const w = this.ctx.weapons as Weapons | undefined;
    if (!w || typeof w.registerWeapon !== 'function') return;
    this.w = w;
    if (!weaponDef('mineDropper')) {
      const def: WeaponDef = {
        id: 'mineDropper', name: 'Mine dropper', icon: '⏬', hosts: ['car', 'truck'], category: 'explosive',
        fire: { mode: 'auto', rate: 2.5, spreadRad: 0 },
        alt: 'detonate', mag: 20, reloadS: 2,
        // never flies itself (custom): X04's mine weapon is what lands on the road
        projectile: { kind: 'thrown', speed: 3, gravity: 1, drag: 0.05, life: 1 },
        hit: { kind: 'explosion', radius: 7, impulse: 15000, fx: 'medium', dp: 200, upBias: 1 },
        color: 0x9ee0c8, sound: 'none',
        blurb: 'A hatch on the back bumper: hold FIRE to lay a trail of proximity mines (one every 0.4 s, they keep your speed); ALT sets them all off.',
        custom: (f) => this.dropFire(f),
        onAlt: () => {
          const n = this.ctx.features.explosives?.detonate('mine') ?? 0;
          if (!n) this.sound.click(0.5);
        },
        counter: () => this.counter(),
      };
      w.registerWeapon(def);
    }
    this.dropDef = weaponDef('mineDropper') ?? null;
  }

  /** The phone chip / HUD counter: live mines out there (the same string while nothing changed). */
  private counter(): string | null {
    const n = this.ctx.features.explosives?.count('mine') ?? 0;
    if (n !== this.counterN) {
      this.counterN = n;
      this.counterStr = n ? `${n} out` : null;
    }
    return this.counterStr;
  }

  private weaponIds(L: MountLoadout): string[] {
    const ids: string[] = [];
    if (L.roof === 'turret' || L.deck === 'turret') ids.push('minigun');
    if (L.hood === 'guns') ids.push('mg');
    if (L.roof === 'pod') ids.push('carHoming', 'carSalvo', 'bunkerBuster');
    if (L.rear === 'mines') ids.push('mineDropper');
    return ids.filter((id) => !!weaponDef(id));
  }

  /** The car's X01 loadout = the mounted weapons (or back to what it was before V08). */
  private applyWeapons(first?: string): void {
    const w = this.w;
    const st = this.store;
    if (!w || !st) return;
    const ids = this.weaponIds(this.cur);
    if (ids.length) {
      if (!st.data.prevIds) {
        const L = w.loadoutFor('car');
        const prev = L.slots.map((s) => s.def.id);
        st.update((d) => {
          d.prevIds = prev;
        });
      }
      w.setLoadout('car', ids);
      if (first && ids.includes(first)) w.select(first);
    } else if (st.data.prevIds) {
      const prev = st.data.prevIds;
      st.update((d) => {
        d.prevIds = null;
      });
      w.setLoadout('car', prev);
    }
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    if (this.inited) return;
    this.inited = true;
    const { ctx } = this;
    this.attachWeapons();
    this.store = ctx.save.feature<SavedMounts>('mounts', { v: 1, by: {}, prevIds: null });
    this.hw.build(ctx.engine.scene);
    // the hardware appears mid-game (a preset, a Become): its programs compile behind the loading bar
    const g0 = this.hw.geos[0];
    warmMaterials(ctx, [
      { material: this.hw.mat, instanced: 'color', shadow: true, geometry: g0 },
      { material: this.hw.mat, shadow: true, geometry: g0 },
    ]);
    this.offs.push(
      ctx.events.on('weaponFired', (e) => this.onFired(e.host, e.mount)),
      ctx.events.on('contact', (e) => {
        if (this.carriers.count && this.carriers.onContact(e.h1, e.h2)) return;
        if (this.ploughCol < 0 && !this.cur.hubs && this.cur.front !== 'spikes') return;
        if (e.h1 === this.ploughCol) this.onPlough(e.h2);
        else if (e.h2 === this.ploughCol) this.onPlough(e.h1);
        else if (this.cur.hubs || this.cur.front === 'spikes') {
          if (this.cur.front === 'spikes' && (e.tag1?.kind === 'prop' || e.tag2?.kind === 'prop')) this.impale(e.tag1?.kind === 'prop' ? e.h1 : e.h2, e.tag1?.kind === 'prop' ? e.h2 : e.h1);
          else this.onChassisContact(e.h1, e.h2);
        }
      }),
      ctx.events.on('carReset', () => {
        // R keeps the loadout: the hardware bolts back on
        if (this.blown) this.blown = false;
        this.rebolt();
      }),
      ctx.events.on('originShift', () => {
        this.autoTarget = null;
      }),
    );
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.releaseAim();
    this.setHostMounts(false, false, false);
    this.removePlough();
    this.carriers.dispose();
    this.preview.dispose();
    this.hw.dispose();
  }

  // ─────────────────────────────── IMounts ───────────────────────────────
  get loadout(): Readonly<MountLoadout> {
    return { ...this.cur };
  }
  get armoured(): boolean {
    return this.cur.armour;
  }
  get currentKey(): string {
    return this.key;
  }

  preset(name: MountPreset): boolean {
    const p = PRESETS[name];
    if (!p) return false;
    this.apply({ ...p }, PRESET_FIRST[name]);
    return true;
  }

  set(slot: MountSlot, value: string | boolean): boolean {
    const r = this.withSlot(this.cur, slot, value);
    if (!r) return false;
    this.apply(r.L, r.first);
    return true;
  }

  /** A loadout with one slot changed (null = not a valid value) + the weapon that slot selects first. */
  withSlot(base: Readonly<MountLoadout>, slot: MountSlot, value: string | boolean): { L: MountLoadout; first?: string } | null {
    const L: MountLoadout = { ...base };
    const s = typeof value === 'string' ? value.toLowerCase() : value;
    const on = s === true || s === 'on' || s === 'true' || s === '1' || s === 'yes';
    const off = s === false || s === 'off' || s === 'false' || s === '0' || s === 'no' || s === 'none';
    let first: string | undefined;
    switch (slot) {
      case 'roof':
        if (off) L.roof = 'none';
        else if (s === 'pod' || s === 'missiles' || s === 'pods' || s === 'salvo') (L.roof = 'pod'), (first = s === 'salvo' ? 'carSalvo' : 'carHoming');
        else if (s === 'turret' || s === 'gun') (L.roof = 'turret'), (first = 'minigun');
        else return null;
        break;
      case 'hood':
        if (off) L.hood = 'none';
        else if (on || s === 'guns' || s === 'gun' || s === 'mg') (L.hood = 'guns'), (first = 'mg');
        else return null;
        break;
      case 'rear':
        if (off) L.rear = 'none';
        else if (on || s === 'mines' || s === 'mine' || s === 'dropper') (L.rear = 'mines'), (first = 'mineDropper');
        else return null;
        break;
      case 'front':
        if (off) L.front = 'none';
        else if (s === 'plough' || s === 'plow' || s === 'ram') L.front = 'plough';
        else if (s === 'spikes' || s === 'spike') (L.front = 'spikes'), (L.hubs = true);
        else return null;
        break;
      case 'deck':
        if (off) L.deck = 'none';
        else if (on || s === 'turret' || s === 'gun') (L.deck = 'turret'), (first = 'minigun');
        else return null;
        break;
      case 'hubs':
      case 'armour':
      case 'auto':
        if (!on && !off) return null;
        L[slot] = on;
        if (slot === 'auto' && on && L.roof !== 'turret') L.roof = 'turret';
        break;
      default:
        return null;
    }
    return { L, first };
  }

  /** The saved loadout of a vehicle key ('car' = the garage car, else a fleet def id). */
  loadoutFor(key: string): Readonly<MountLoadout> {
    if (key === this.key) return this.cur;
    const saved = this.store?.data.by[key];
    return saved ? { ...EMPTY, ...saved } : EMPTY;
  }

  /** Change a vehicle key's loadout: the driven vehicle bolts it on at once, any other is saved for its next drive. */
  setLoadoutFor(key: string, L: MountLoadout, first?: string): void {
    if (key === this.key) {
      this.apply({ ...L }, first);
      return;
    }
    const empty = !L.hubs && !L.armour && L.roof === 'none' && L.hood === 'none' && L.rear === 'none' && L.front === 'none' && L.deck === 'none';
    this.store?.update((d) => {
      if (empty) delete d.by[key];
      else d.by[key] = { ...L };
    });
  }

  presetLoadout(name: MountPreset): MountLoadout | null {
    const p = PRESETS[name];
    return p ? { ...p } : null;
  }

  /** Garage: show `L` on the garage car's visual (null = take the preview off). */
  garagePreview(visual: CarVisual | null, L: Readonly<MountLoadout> | null, paint: string): void {
    this.preview.show(visual, L, paint);
  }

  clear(): void {
    this.apply({ ...EMPTY });
  }

  /** The preset the loadout matches exactly, else 'none'. */
  presetName(): MountPreset | 'none' {
    const L = this.cur;
    for (const name of Object.keys(PRESETS) as MountPreset[]) {
      const P = PRESETS[name];
      if (P.roof === L.roof && P.hood === L.hood && P.rear === L.rear && P.front === L.front && P.hubs === L.hubs && P.armour === L.armour) return name;
    }
    return 'none';
  }

  mountsFor(): MountFrame | null {
    return this.hasFrame ? this.frame : null;
  }

  equip(handle: FleetVehicleHandle | number, preset: MountPreset | 'none', o?: { chase?: boolean }): boolean {
    return this.carriers.equip(handle, preset, o);
  }

  chase(preset: MountPreset | 'mixed', n: number, defId?: string): number {
    return this.carriers.spawnChase(preset, n, defId);
  }

  get armedAi(): number {
    return this.carriers.count;
  }

  /** Put a loadout on the driven vehicle (bolt-on animation for what is new, sparks for what comes off). */
  private apply(L: MountLoadout, first?: string): void {
    const old = this.cur;
    this.cur = L;
    const changed = (k: number, a: unknown, b: unknown) => {
      if (a === b) return;
      if (b && b !== 'none') this.startBolt(k);
      else this.popOff(k);
    };
    changed(B_ROOF, old.roof, L.roof);
    changed(B_HOOD, old.hood, L.hood);
    changed(B_REAR, old.rear, L.rear);
    changed(B_FRONT, old.front, L.front);
    changed(B_HUBS, old.hubs, L.hubs);
    changed(B_ARMOUR, old.armour, L.armour);
    changed(B_DECK, old.deck, L.deck);
    const empty = !L.hubs && !L.armour && L.roof === 'none' && L.hood === 'none' && L.rear === 'none' && L.front === 'none' && L.deck === 'none';
    const key = this.key;
    this.store?.update((d) => {
      if (empty) delete d.by[key];
      else d.by[key] = { ...L };
    });
    if (old.armour !== L.armour) this.rebuildArmour();
    this.applyArmourPhysics();
    this.applyWeapons(first);
    if (!L.auto || L.roof !== 'turret') this.releaseAim();
    this.ctx.events.emit('mounts.changed', { key, loadout: this.cur });
  }

  // ─────────────────────────────── the driven vehicle ───────────────────────────────
  /** A new visual (spawn / Become / respawn): measure it, load its loadout, bolt it on. */
  private attach(vis: unknown): void {
    this.vis = vis;
    const v = this.ctx.vehicle;
    this.removePlough();
    this.autoTarget = null;
    this.releaseAim();
    if (!vis || !v.visual || !v.object) {
      this.hasFrame = false;
      this.hw.setArmourGeometry(null);
      return;
    }
    const defId = v.defId ?? null;
    const def = defId ? this.ctx.fleet?.def(defId) : null;
    const gv = v.visual as unknown as { scale?: number };
    try {
      if (def) frameFromDef(def, typeof gv.scale === 'number' ? gv.scale : 1, this.frame);
      else frameFromVisual(v.object, v.visual, this.frame);
      this.hasFrame = true;
    } catch (err) {
      console.warn('[mounts] measuring the vehicle failed', err);
      this.hasFrame = false;
    }
    this.paint.set(v.build?.paint.color ?? '#ff7a6b');
    this.key = defId ?? 'car';
    const saved = this.store?.data.by[this.key];
    const L: MountLoadout = saved ? { ...EMPTY, ...saved } : { ...EMPTY };
    const before = this.cur;
    this.cur = { ...EMPTY };
    this.yaw = this.pitch = 0;
    this.blown = false;
    // bolt every piece on (a vehicle that carries something reveals it); weapons follow the new vehicle
    this.cur = L;
    this.rebolt();
    this.rebuildArmour();
    this.applyArmourPhysics();
    if (this.weaponIds(before).join() !== this.weaponIds(L).join()) this.applyWeapons();
    this.ctx.events.emit('mounts.changed', { key: this.key, loadout: this.cur });
  }

  private startBolt(k: number): void {
    this.bolt[k] = 0;
    this.landed[k] = false;
    this.stats.bolts++;
    this.sound.ratchet();
  }

  private rebolt(): void {
    const L = this.cur;
    if (L.roof !== 'none') this.startBolt(B_ROOF);
    if (L.hood !== 'none') this.startBolt(B_HOOD);
    if (L.rear !== 'none') this.startBolt(B_REAR);
    if (L.front !== 'none') this.startBolt(B_FRONT);
    if (L.hubs) this.startBolt(B_HUBS);
    if (L.armour) this.startBolt(B_ARMOUR);
    if (L.deck !== 'none') this.startBolt(B_DECK);
  }

  /** A piece comes off: a puff of sparks at its mount and a clunk. */
  private popOff(k: number): void {
    const o = this.ctx.vehicle.object;
    if (!o || !this.hasFrame) return;
    const f = this.frame;
    const at = k === B_ROOF ? f.roof : k === B_HOOD ? f.hood : k === B_REAR ? f.rear : k === B_FRONT ? f.front : f.roof;
    _p.copy(at).applyMatrix4(o.matrixWorld);
    this.ctx.fx.sparks(_p, UP, 0.5);
    sfxClunk(this.ctx, 0.5);
  }

  private rebuildArmour(): void {
    if (!this.cur.armour || !this.hasFrame) {
      this.hw.setArmourGeometry(null);
      return;
    }
    try {
      this.hw.setArmourGeometry(armourGeo(this.frame));
    } catch (err) {
      console.warn('[mounts] armour geometry failed', err);
      this.hw.setArmourGeometry(null);
    }
  }

  /** V05 reads it: extra mass, hp × 2, glass that shrugs off small hits. */
  private applyArmourPhysics(): void {
    const v = this.ctx.vehicle as unknown as { setArmour?: (on: boolean, o: { mass: number; hpK: number; glassMin: number }) => void };
    const A = MCFG.armour;
    v.setArmour?.(this.cur.armour && !!this.vis, { mass: A.mass, hpK: A.hpK, glassMin: A.glassMin });
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const hw = this.hw;
    hw.begin();
    this.carriers.update(dt);
    this.updatePlayer(dt);
    hw.end();
    this.updateImpaled(dt);
  }

  private updatePlayer(dt: number): void {
    const v = this.ctx.vehicle;
    const vis = v.active && v.visual && v.object ? v.visual : null;
    if (vis !== this.vis) this.attach(vis);
    const hw = this.hw;
    if (!vis || !this.hasFrame || !v.object) {
      this.setHostMounts(false, false, false);
      hw.armour.visible = false;
      return;
    }
    if (v.state.exploded) {
      if (!this.blown) this.blowOff();
      this.setHostMounts(false, false, false);
      hw.armour.visible = false;
      return;
    }
    if (this.blown) {
      this.blown = false;
      this.rebolt();
    }
    const L = this.cur;
    const w = this.w;
    const driving = this.ctx.game.mode === 'car';
    // the dropper folds out while its weapon is picked (even with no rear mount)
    const dropPicked = driving && !!w?.current && w.current === this.dropDef;
    const wantDrop = L.rear === 'mines' || dropPicked;
    if (L.rear !== 'mines') {
      const prev = this.autoDrop;
      this.autoDrop = wantDrop ? Math.min(1, this.autoDrop + dt / 0.35) : Math.max(0, this.autoDrop - dt / 0.3);
      if (prev === 0 && this.autoDrop > 0) this.sound.ratchet();
    } else this.autoDrop = 0;
    for (let k = 0; k < 7; k++) {
      if (this.bolt[k] < 9) this.bolt[k] += dt;
      if (!this.landed[k] && this.bolt[k] >= MCFG.boltS * 0.55) {
        this.landed[k] = true;
        this.landFx(k);
      }
    }
    this.updatePlough();
    this.aimTurret(dt, driving);
    this.animate(dt);
    // carrier matrix (the root is a top-level object: its matrix is its world matrix)
    const root = v.object;
    root.updateMatrix();
    _R.copy(root.matrix);
    this.render(_R, vis);
    const deck = this.updateDeck(dt, driving);
    if (deck) {
      // the deck turret's muzzles in the tractor's root frame (X01 fires from host-local mounts)
      _Ri.copy(_R).invert();
      for (let i = 0; i < 2; i++) this.deckMuzzle(i, this.deckMounts[i].local).applyMatrix4(this._D).applyMatrix4(_Ri);
    }
    this.setHostMounts(L.hood === 'guns' || L.roof === 'turret', L.roof === 'turret', wantDrop, !!deck);
  }

  private landFx(k: number): void {
    const o = this.ctx.vehicle.object;
    if (!o) return;
    if (k === B_DECK) {
      const fv = this.deckFv;
      if (!fv) return;
      _p.copy(this.deckFrame.roof).applyQuaternion(fv.quaternion).add(fv.position);
      this.ctx.fx.sparks(_p, UP, 0.7);
      sfxClunk(this.ctx, 0.8);
      return;
    }
    const f = this.frame;
    const at = k === B_ROOF ? f.roof : k === B_HOOD ? f.hood : k === B_REAR ? f.rear : k === B_FRONT ? f.front : k === B_HUBS ? f.front : f.roof;
    _p.copy(at).applyMatrix4(o.matrixWorld);
    this.ctx.fx.sparks(_p, UP, k === B_ARMOUR ? 0.9 : 0.6);
    sfxClunk(this.ctx, k === B_ARMOUR || k === B_FRONT ? 1 : 0.7);
    this.ctx.cameraRig.shake(0.05, 0.12);
  }

  /** Bolt drop offset (m, × scale) for slot k. */
  private drop(k: number): number {
    const t = this.bolt[k] / Math.max(0.05, MCFG.boltS);
    if (t >= 1) return 0;
    return MCFG.boltDrop * (1 - easeOutBounce(Math.max(0, t)));
  }

  private animate(dt: number): void {
    const D = MCFG.dropper;
    if (this.hatchOpenT > 0) {
      this.hatchOpenT -= dt;
      this.hatch = Math.min(1, this.hatch + dt / Math.max(0.02, D.openS));
    } else this.hatch = Math.max(0, this.hatch - dt / Math.max(0.05, D.closeS));
    const rs = Math.max(0.02, MCFG.hood.recoilS);
    this.recoil[0] = Math.max(0, this.recoil[0] - dt / rs);
    this.recoil[1] = Math.max(0, this.recoil[1] - dt / rs);
    this.headKick = Math.max(0, this.headKick - dt / rs);
  }

  /** Our barrels kick back when X01 fires from them. */
  private onFired(host: string, mountName: string | undefined): void {
    if (host !== 'car' || !mountName) return;
    if (mountName === 'gunL' || mountName === 'gunR') {
      if (this.cur.hood === 'guns') this.recoil[mountName === 'gunL' ? 0 : 1] = 1;
      else if (this.cur.roof === 'turret') this.headKick = 1;
    } else if (mountName === 'tur.L' || mountName === 'tur.R' || mountName === 'deck.L' || mountName === 'deck.R') this.headKick = 1;
  }

  // ─────────────────────────────── turret ───────────────────────────────
  private aimTurret(dt: number, driving: boolean): void {
    const L = this.cur;
    if (L.roof !== 'turret') return;
    const w = this.w;
    const T = MCFG.turret;
    let aim: THREE.Vector3 | null = null;
    const turretGun = !!w && driving && (w.current?.id === 'minigun' || (w.current?.category === 'gun' && L.hood !== 'guns'));
    if (L.auto && driving && w) {
      this.autoT -= dt;
      if (this.autoT <= 0) {
        this.autoT = Math.max(0.05, T.autoEveryS);
        this.autoTarget = this.pickTarget();
      }
      const t = this.autoTarget;
      if (t && t.alive()) {
        t.refresh?.();
        aim = this.autoPoint.copy(t.pos);
        const firing = this.ctx.input.held('weapon.fire') || w.uiFire || w.agentFireT > 0;
        if (firing && turretGun && w.armed) {
          w.aimAt(t);
          this.aimHeld = true;
        } else this.releaseAim();
      } else {
        this.autoTarget = null;
        this.releaseAim();
      }
    }
    if (!aim && turretGun && w?.armed) aim = w.aimPoint;
    const f = this.frame;
    const s = f.scale;
    let ty: number, tp: number;
    if (aim) {
      // aim → the turret's frame (vehicle root local, from the pivot)
      const o = this.ctx.vehicle.object!;
      o.updateMatrix();
      _Ri.copy(o.matrix).invert();
      _p.copy(aim).applyMatrix4(_Ri);
      _p.x -= f.roof.x;
      _p.y -= f.roof.y + TURRET_PIVOT * s;
      _p.z -= f.roof.z;
      ty = Math.atan2(_p.x, _p.z);
      tp = Math.atan2(_p.y, Math.sqrt(_p.x * _p.x + _p.z * _p.z));
      this.idleT = 0;
    } else {
      // idle: a slow watchful sweep over the nose
      this.idleT += dt;
      const ph = (this.idleT / Math.max(0.5, T.idleSweepS)) * Math.PI * 2;
      ty = THREE.MathUtils.degToRad(T.idleSweepDeg) * Math.sin(ph);
      tp = THREE.MathUtils.degToRad(4);
    }
    tp = THREE.MathUtils.clamp(tp, THREE.MathUtils.degToRad(T.pitchMin), THREE.MathUtils.degToRad(T.pitchMax));
    const dy = wrapPi(ty - this.yaw);
    const my = THREE.MathUtils.degToRad(T.yawRate) * dt;
    this.yaw = wrapPi(this.yaw + THREE.MathUtils.clamp(dy, -my, my));
    const mp = THREE.MathUtils.degToRad(T.pitchRate) * dt;
    this.pitch += THREE.MathUtils.clamp(tp - this.pitch, -mp, mp);
    if (Math.abs(dy) > 0.05) this.sound.servo(dt, Math.min(1, Math.abs(dy)));
  }

  /** Auto-track: the nearest moving vehicle / aircraft / creature around (never ourselves). */
  private pickTarget(): WeaponTarget | null {
    const w = this.w;
    const o = this.ctx.vehicle.object;
    if (!w || !o) return null;
    const list = w.targets(o.position, MCFG.turret.autoRange, this.tmpTargets);
    let best: WeaponTarget | null = null;
    let bd = Infinity;
    for (const t of list) {
      const k = t.kind;
      if (k === 'building' || k === 'structure' || k === 'prop') continue;
      if (t.key.startsWith('player')) continue;
      if (!t.alive()) continue;
      const d = t.pos.distanceToSquared(o.position);
      if (d < 9) continue;
      // moving things first (pursuers), people last
      const k2 = d * (k === 'person' || k === 'animal' ? 2.5 : 1) * (t.vel.lengthSq() > 4 ? 0.6 : 1);
      if (k2 < bd) {
        bd = k2;
        best = t;
      }
    }
    list.length = 0;
    return best;
  }

  private releaseAim(): void {
    if (!this.aimHeld) return;
    this.aimHeld = false;
    this.w?.aimAt(null);
  }

  // ─────────────────────────────── X01 host mounts ───────────────────────────────
  /**
   * The car host's gunL / gunR follow the hood barrels (else the turret's), the turret adds its own minigun mounts,
   * the dropper its chute. Off = X01's default spots come back and our mounts leave the host.
   */
  private setHostMounts(guns: boolean, turret: boolean, drop: boolean, deck = false): void {
    const h = this.w?.host;
    if (h && h.id === 'player.car' && h !== this.carHost) {
      // X01's car host (one cached object): find its gun mounts once, remember their own spots
      if (this.gunsOwned) this.restoreGuns();
      this.carHost = h;
      this.gunL = h.mounts.find((m) => m.name === 'gunL') ?? null;
      this.gunR = h.mounts.find((m) => m.name === 'gunR') ?? null;
      if (this.gunL) this.gunDefaults[0].copy(this.gunL.local);
      if (this.gunR) this.gunDefaults[1].copy(this.gunR.local);
    }
    const host = this.carHost;
    if (!host) return;
    const ms = host.mounts;
    const gl = this.gunL, gr = this.gunR;
    if (gl && gr) {
      if (guns && this.hasFrame) {
        this.gunsOwned = true;
        if (this.cur.hood === 'guns') {
          this.hoodMuzzle(0, gl.local);
          this.hoodMuzzle(1, gr.local);
        } else {
          this.turretMuzzle(0, gl.local);
          this.turretMuzzle(1, gr.local);
        }
      } else if (this.gunsOwned) this.restoreGuns();
    }
    for (let i = 0; i < 2; i++) {
      const m = this.turMounts[i];
      const at = ms.indexOf(m);
      if (turret && this.hasFrame) {
        this.turretMuzzle(i, m.local);
        if (at < 0) ms.push(m);
      } else if (at >= 0) ms.splice(at, 1);
    }
    const di = ms.indexOf(this.dropMount);
    if (drop && this.hasFrame) {
      this.dropLocal(this.dropMount.local);
      if (di < 0) ms.push(this.dropMount);
    } else if (di >= 0) ms.splice(di, 1);
    for (const m of this.deckMounts) {
      const at = ms.indexOf(m);
      if (deck && at < 0) ms.push(m);
      else if (!deck && at >= 0) ms.splice(at, 1);
    }
  }

  // ─────────────────────────────── trailer deck turret ───────────────────────────────
  /** A deck turret on the hitched trailer's roof: aim, draw (null = no trailer / no deck turret). */
  private updateDeck(dt: number, driving: boolean): FleetVehicle | null {
    let fv: FleetVehicle | null = null;
    if (this.cur.deck === 'turret') {
      const rig = this.ctx.features.trucks?.player ?? null;
      if (rig && rig.hitched && rig.alive && rig.fv.alive && !rig.fv.dead) fv = rig.fv;
    }
    this.deckFv = fv;
    if (!fv) return null;
    const key = `${fv.def.id}|${fv.scale}`;
    if (key !== this.deckDef) {
      try {
        frameFromDef(fv.def, fv.scale, this.deckFrame);
      } catch {
        return null;
      }
      this.deckDef = key;
    }
    const f = this.deckFrame;
    const s = f.scale;
    const D = this._D.compose(fv.position, fv.quaternion, _s.set(1, 1, 1));
    // aim: the auto target, else the crosshair while the minigun is picked; idle = it watches your back
    const w = this.w;
    const T = MCFG.turret;
    let aim: THREE.Vector3 | null = null;
    if (this.cur.auto && this.autoTarget && this.autoTarget.alive()) aim = this.autoPoint;
    else if (driving && w?.armed && w.current?.id === 'minigun') aim = w.aimPoint;
    let ty: number, tp: number;
    if (aim) {
      _m.copy(D).invert();
      _p.copy(aim).applyMatrix4(_m);
      _p.x -= f.roof.x;
      _p.y -= f.roof.y + TURRET_PIVOT * s;
      _p.z -= f.roof.z;
      ty = Math.atan2(_p.x, _p.z);
      tp = Math.atan2(_p.y, Math.sqrt(_p.x * _p.x + _p.z * _p.z));
      this.deckIdle = 0;
    } else {
      this.deckIdle += dt;
      ty = Math.PI + THREE.MathUtils.degToRad(T.idleSweepDeg * 1.6) * Math.sin((this.deckIdle / Math.max(0.5, T.idleSweepS * 1.3)) * Math.PI * 2);
      tp = THREE.MathUtils.degToRad(6);
    }
    tp = THREE.MathUtils.clamp(tp, THREE.MathUtils.degToRad(T.pitchMin), THREE.MathUtils.degToRad(T.pitchMax));
    const dy = wrapPi(ty - this.deckYaw);
    const my = THREE.MathUtils.degToRad(T.yawRate) * dt;
    this.deckYaw = wrapPi(this.deckYaw + THREE.MathUtils.clamp(dy, -my, my));
    const mp = THREE.MathUtils.degToRad(T.pitchRate) * dt;
    this.deckPitch += THREE.MathUtils.clamp(tp - this.deckPitch, -mp, mp);
    // draw (base + head, bolt drop)
    const dyB = this.drop(B_DECK) * s;
    _s.set(s, s, s);
    _m.compose(_p.set(f.roof.x, f.roof.y + dyB, f.roof.z), _q.identity(), _s);
    this.hw.push(K_TURRET_BASE, _m2.multiplyMatrices(D, _m), this.paint);
    _e.set(-this.deckPitch, this.deckYaw, 0, 'YXZ');
    _q.setFromEuler(_e);
    _v.set(0, 0, -0.05 * this.headKick).applyQuaternion(_q);
    _m.compose(_p.set(f.roof.x + _v.x * s, f.roof.y + dyB + (TURRET_PIVOT + _v.y) * s, f.roof.z + _v.z * s), _q, _s);
    this.hw.push(K_TURRET_HEAD, _m2.multiplyMatrices(D, _m), this.paint);
    return fv;
  }

  /** Deck turret muzzle i in the trailer's root frame. */
  private deckMuzzle(i: number, out: THREE.Vector3): THREE.Vector3 {
    const f = this.deckFrame;
    const mz = TURRET_MUZZLE[i];
    _e.set(-this.deckPitch, this.deckYaw, 0, 'YXZ');
    out.set(mz[0], mz[1], mz[2]).applyEuler(_e);
    out.y += TURRET_PIVOT;
    return out.multiplyScalar(f.scale).add(f.roof);
  }

  private restoreGuns(): void {
    this.gunsOwned = false;
    this.gunL?.local.copy(this.gunDefaults[0]);
    this.gunR?.local.copy(this.gunDefaults[1]);
  }

  private hoodMuzzle(i: number, out: THREE.Vector3): THREE.Vector3 {
    const f = this.frame;
    const b = HOOD_BARRELS[i];
    return out.set(b[0], b[1], b[2] + HOOD_MUZZLE_Z).multiplyScalar(f.scale).add(f.hood);
  }

  private turretMuzzle(i: number, out: THREE.Vector3): THREE.Vector3 {
    const f = this.frame;
    const mz = TURRET_MUZZLE[i];
    _e.set(-this.pitch, this.yaw, 0, 'YXZ');
    out.set(mz[0], mz[1], mz[2]).applyEuler(_e);
    out.y += TURRET_PIVOT;
    return out.multiplyScalar(f.scale).add(f.roof);
  }

  private dropLocal(out: THREE.Vector3): THREE.Vector3 {
    const f = this.frame;
    return out.set(DROP_EXIT[0], DROP_EXIT[1], DROP_EXIT[2]).multiplyScalar(f.scale).add(f.rear);
  }

  // ─────────────────────────────── the mine dropper ───────────────────────────────
  private dropFire(fc: WeaponFireContext): void {
    const ex = this.ctx.features.explosives;
    const v = this.ctx.vehicle;
    const o = v.object;
    if (!ex || !o || !this.hasFrame) {
      this.sound.click(0.4);
      return;
    }
    this.dropLocal(_p);
    o.updateMatrix();
    _p.applyMatrix4(o.matrix);
    const D = MCFG.dropper;
    _f.set(0, 0, 1).applyQuaternion(o.quaternion);
    _v.copy(v.state.velocity).multiplyScalar(D.carry).addScaledVector(_f, -D.kickBack);
    _v.y -= D.kickDown;
    if (!ex.dropMine(_p, _v)) {
      this.sound.click(0.4);
      return;
    }
    this.hatchOpenT = Math.max(0.02, D.openS) + 0.06;
    this.stats.dropped++;
    this.sound.drop(_p);
    this.ctx.events.emit('mounts.mineDropped', { position: _p });
    _v.normalize();
    this.ctx.events.emit('weaponFired', { weapon: fc.def.id, host: fc.host.kind, position: _p, dir: _v, mount: 'drop', team: fc.host.team });
  }

  // ─────────────────────────────── drawing ───────────────────────────────
  /** Push every piece of the driven vehicle's hardware (R = its root's world matrix). */
  private render(R: THREE.Matrix4, vis: { wheels: { pivot: THREE.Object3D; spin: THREE.Object3D }[]; dims: { wheelWidth: number; wheelRadius: number } }): void {
    const L = this.cur;
    const f = this.frame;
    const s = f.scale;
    const hw = this.hw;
    const paint = this.paint;
    _s.set(s, s, s);
    // roof: turret base + head (the missile pod is X02's rack: nothing to draw here)
    if (L.roof === 'turret') {
      const dy = this.drop(B_ROOF) * s;
      _m.compose(_p.set(f.roof.x, f.roof.y + dy, f.roof.z), _q.identity(), _s);
      hw.push(K_TURRET_BASE, _m2.multiplyMatrices(R, _m), paint);
      _e.set(-this.pitch, this.yaw, 0, 'YXZ');
      _q.setFromEuler(_e);
      _v.set(0, 0, -0.05 * this.headKick).applyQuaternion(_q);
      _m.compose(_p.set(f.roof.x + _v.x * s, f.roof.y + dy + (TURRET_PIVOT + _v.y) * s, f.roof.z + _v.z * s), _q, _s);
      hw.push(K_TURRET_HEAD, _m2.multiplyMatrices(R, _m), paint);
    }
    if (L.hood === 'guns') {
      const dy = this.drop(B_HOOD) * s;
      _m.compose(_p.set(f.hood.x, f.hood.y + dy, f.hood.z), _q.identity(), _s);
      hw.push(K_HOOD_BASE, _m2.multiplyMatrices(R, _m), paint);
      for (let i = 0; i < 2; i++) {
        const b = HOOD_BARRELS[i];
        const kick = MCFG.hood.recoil * this.recoil[i];
        _m.compose(_p.set(f.hood.x + b[0] * s, f.hood.y + dy + b[1] * s, f.hood.z + (b[2] - kick) * s), _q, _s);
        hw.push(K_HOOD_BARREL, _m2.multiplyMatrices(R, _m), paint);
      }
    }
    const dropK = L.rear === 'mines' ? 1 : this.autoDrop;
    if (dropK > 0) {
      const dy = L.rear === 'mines' ? this.drop(B_REAR) * s : 0;
      // folding out of the bumper: it slides back + grows
      const k = dropK < 1 ? 1 - (1 - dropK) * (1 - dropK) : 1;
      const sk = s * (0.4 + 0.6 * k);
      _s.set(sk, sk, sk);
      const z = f.rear.z + (1 - k) * 0.25 * s;
      _m.compose(_p.set(f.rear.x, f.rear.y + dy, z), _q.identity(), _s);
      hw.push(K_DROP_BOX, _m2.multiplyMatrices(R, _m), paint);
      const ang = THREE.MathUtils.degToRad(MCFG.dropper.hatchDeg) * this.hatch;
      _q2.setFromAxisAngle(_l.set(1, 0, 0), ang);
      _m.compose(_p.set(f.rear.x + DROP_HINGE[0] * sk, f.rear.y + dy + DROP_HINGE[1] * sk, z + DROP_HINGE[2] * sk), _q2, _s);
      hw.push(K_DROP_HATCH, _m2.multiplyMatrices(R, _m), paint);
      _s.set(s, s, s);
    }
    if (L.front === 'plough') {
      const dy = this.drop(B_FRONT) * s;
      const sx = THREE.MathUtils.clamp((f.halfW * 2 + MCFG.plough.extraWidth) / PLOUGH_W, 0.5, 4);
      const sy = this.ploughSY();
      _s.set(sx, sy, sy);
      _m.compose(_p.set(0, dy, f.zf), _q.identity(), _s);
      hw.push(K_PLOUGH, _m2.multiplyMatrices(R, _m), paint);
      _s.set(s, s, s);
    } else if (L.front === 'spikes') {
      const dy = this.drop(B_FRONT) * s;
      const sx = THREE.MathUtils.clamp((f.halfW * 2) / 1.9, 0.5, 4);
      _s.set(sx, s, s);
      _m.compose(_p.set(f.front.x, f.front.y + dy, f.front.z), _q.identity(), _s);
      hw.push(K_SPIKE_BAR, _m2.multiplyMatrices(R, _m), paint);
      _s.set(s, s, s);
    }
    if (L.hubs) {
      const dy = this.drop(B_HUBS) * s;
      const ww = vis.dims.wheelWidth;
      const ks = THREE.MathUtils.clamp(vis.dims.wheelRadius / 0.34, 0.6, 4);
      _s.set(ks, ks, ks);
      for (const wv of vis.wheels) {
        const pv = wv.pivot;
        if (!pv.visible || !wv.spin.visible) continue; // V05: a wheel torn off takes its spike
        const left = pv.position.x >= 0;
        _q.setFromAxisAngle(UP, pv.rotation.y + (left ? 0 : Math.PI));
        _v.set(ww * 0.5, 0, 0).applyQuaternion(_q);
        _m.compose(_p.set(pv.position.x + _v.x, pv.position.y + _v.y + dy, pv.position.z + _v.z), _q, _s);
        hw.push(K_HUB, _m2.multiplyMatrices(R, _m), paint);
      }
      _s.set(s, s, s);
    }
    const arm = hw.armour;
    if (L.armour && arm.geometry.getAttribute('position')) {
      const dy = this.drop(B_ARMOUR) * s;
      _m.makeTranslation(0, dy, 0);
      arm.matrix.multiplyMatrices(R, _m);
      arm.matrixWorld.copy(arm.matrix);
      arm.visible = true;
    } else arm.visible = false;
  }

  // ─────────────────────────────── ram plough (physics) ───────────────────────────────
  /** Plough height scale: the wedge's top meets the nose. */
  private ploughSY(): number {
    const f = this.frame;
    return THREE.MathUtils.clamp((f.noseTop + 0.04) / (PLOUGH_Y0 + PLOUGH_RISE), 0.6, 3.5);
  }

  /** The plough's collider follows the loadout and the chassis (a new body after a respawn = a new collider). */
  private updatePlough(): void {
    const ch = this.ctx.vehicle.chassis;
    const want = this.cur.front === 'plough' && !!ch && this.hasFrame;
    const world = this.ctx.physics.world;
    if (!want) {
      if (this.ploughCol >= 0) this.removePlough();
      return;
    }
    const f = this.frame;
    const sx = THREE.MathUtils.clamp((f.halfW * 2 + MCFG.plough.extraWidth) / PLOUGH_W, 0.5, 4);
    const sy = this.ploughSY();
    const sig = `${ch!.handle}|${sx.toFixed(3)}|${sy.toFixed(3)}|${f.zf.toFixed(3)}`;
    if (this.ploughCol >= 0 && sig === this.ploughSig && world.getCollider(this.ploughCol)) return;
    this.removePlough();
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
      .setCollisionGroups(groups(G.PLAYER, G.PROP | G.PARKED | G.DEBRIS))
      .setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
      .setContactForceEventThreshold(200);
    const col = world.createCollider(desc, ch!);
    this.ctx.physics.tag(col, { kind: 'player', material: 'metal', data: { mount: 'plough' } });
    this.ploughCol = col.handle;
    this.ploughBody = ch!.handle;
    this.ploughSig = sig;
  }

  private removePlough(): void {
    if (this.ploughCol < 0) return;
    const world = this.ctx.physics.world;
    const col = world.getCollider(this.ploughCol);
    if (col) this.ctx.physics.removeCollider(col);
    this.ploughCol = -1;
    this.ploughBody = -1;
    this.ploughSig = '';
  }

  /** The blade met something: a vehicle ahead closing fast rides up the wedge and somersaults over the roof. */
  private onPlough(otherHandle: number): void {
    const { ctx } = this;
    const world = ctx.physics.world;
    const other = world.getCollider(otherHandle);
    const body = other?.parent();
    const ch = ctx.vehicle.chassis;
    if (!other || !body || !ch || !body.isDynamic() || body.handle === ch.handle) return;
    const now = ctx.engine.time;
    const last = this.launchedAt.get(body.handle);
    if (last !== undefined && now - last < MCFG.plough.cooldown) return;
    const P = MCFG.plough;
    const o = ctx.vehicle.object;
    if (!o) return;
    _f.set(0, 0, 1).applyQuaternion(o.quaternion);
    const lv = ch.linvel(_rv);
    const ov = body.linvel(_rv2);
    const closing = (lv.x - ov.x) * _f.x + (lv.y - ov.y) * _f.y + (lv.z - ov.z) * _f.z;
    if (closing < P.minClosing) return;
    this.launchedAt.set(body.handle, now);
    if (this.launchedAt.size > 64) this.launchedAt.clear();
    const m = body.mass();
    const up = Math.min(P.launchMax, P.launchK * closing);
    body.applyImpulse({ x: _f.x * closing * 0.12 * m, y: up * m, z: _f.z * closing * 0.12 * m }, true);
    // somersault: its near end lifts first (spin about our left axis)
    _l.set(1, 0, 0).applyQuaternion(o.quaternion);
    const spin = Math.min(4.5, 0.12 * closing);
    const av = body.angvel(_rv2);
    body.setAngvel({ x: av.x + _l.x * spin, y: av.y, z: av.z + _l.z * spin }, true);
    this.stats.launched++;
    // the blade's hit on it (D01, × dmgK): dents, glass, maybe a fireball mid-flip
    const bt = body.translation(_rv3);
    _p.set(bt.x, bt.y, bt.z);
    const dmg = ctx.damage;
    if (dmg) {
      try {
        dmg.apply({
          position: _p, radius: 2, impulse: 0, kind: 'impact', source: 'mounts.plough', sourceRef: ctx.vehicle,
          damage: closing * 4.5 * P.dmgK, push: false,
        });
      } catch (err) {
        console.warn('[mounts] plough damage failed', err);
      }
    }
    ctx.fx.sparks(_p2.copy(o.position).addScaledVector(_f, this.frame.zf + 0.6), _f, Math.min(1, closing / 25));
    this.sound.plough(Math.min(1, closing / 30));
    // the blade takes the hit for the nose: only × selfK of an equivalent crash reaches V05's front zone
    const selfDp = closing * 0.5 * 4 * Math.sqrt(Math.max(0.3, (ch.mass() || 1400) / 1000)) * P.selfK;
    if (selfDp >= 2) {
      const pv = ctx.vehicle as unknown as { wreckCommand?: (sub: string, rest: string[]) => string | null };
      try {
        pv.wreckCommand?.('front', [selfDp.toFixed(1)]);
      } catch (err) {
        console.warn('[mounts] plough self damage failed', err);
      }
    }
    ctx.cameraRig.shake(Math.min(0.35, closing / 80), 0.3);
    ctx.events.emit('mounts.plough', { position: _p, speed: closing });
    // a big one: the director's beat + a short slow-mo
    if (closing > 18 && this.slowCool <= 0) {
      this.slowCool = 5;
      this.slowT = 0.9;
      ctx.game.holdTimeScale('mounts.plough', 0.35);
      ctx.events.emit('bigMoment', { position: _p.clone(), score: 1.6, kind: 'mounts.plough', radius: 12 });
    }
  }

  /** Real-time bookkeeping (slow-mo hold release). */
  uiUpdate(realDt: number): void {
    if (this.slowCool > 0) this.slowCool -= realDt;
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('mounts.plough', null);
    }
  }

  // ─────────────────────────────── spikes ───────────────────────────────
  /** Our chassis touched another vehicle: a tyre within reach of a hub spike (or the spike bar) bursts. */
  private onChassisContact(h1: number, h2: number): void {
    // a fleet vehicle on one side (cheap Map lookups first), our chassis on the other
    const fleet = this.ctx.features.fleet as unknown as FleetSystem | undefined;
    const fcs = fleet?.colliders;
    if (!fcs || !fcs.size) return;
    const fa = fcs.get(h1), fb = fcs.get(h2);
    if (!fa === !fb) return;
    const fv = (fa ?? fb)!;
    const v = this.ctx.vehicle;
    const ch = v.chassis;
    if (!ch) return;
    const mine = this.ctx.physics.world.getCollider(fa ? h2 : h1);
    if (!mine || mine.parent()?.handle !== ch.handle) return;
    const o = v.object;
    const vis = v.visual;
    if (!o || !vis) return;
    o.updateMatrix();
    const reach = MCFG.spikes.reach;
    // our spike points (world): hub spike tips, the spike bar's ends + centre
    let best = -1;
    let bd = Infinity;
    const test = (x: number, y: number, z: number) => {
      _p.set(x, y, z).applyMatrix4(o.matrix);
      const wi = this.nearestWheel(fv, _p);
      if (wi >= 0 && _v.distanceTo(_p) < bd) {
        bd = _v.distanceTo(_p);
        best = wi;
        _p2.copy(_v);
      }
    };
    if (this.cur.hubs) {
      for (const wv of vis.wheels) {
        const pv = wv.pivot.position;
        test(pv.x + (pv.x >= 0 ? 0.45 : -0.45) * this.frame.scale, pv.y, pv.z);
      }
    }
    if (this.cur.front === 'spikes') {
      const f = this.frame;
      test(f.halfW * 0.85, f.front.y, f.zf + 0.4 * f.scale);
      test(0, f.front.y, f.zf + 0.4 * f.scale);
      test(-f.halfW * 0.85, f.front.y, f.zf + 0.4 * f.scale);
    }
    if (best < 0) return;
    const wr = fv.info.wheels[best]?.r ?? 0.35;
    if (bd > reach + wr * fv.scale) return;
    const S = MCFG.spikes;
    if (!fv.burstTyre(best, S.gripK, S.spinKick)) return;
    this.stats.bursts++;
    // D01 bullet-class hit at the wheel (dents, the hp it costs) + the burst's puff and bang
    try {
      this.ctx.damage?.apply({ position: _p2, radius: 0.6, impulse: 0, kind: 'bullet', source: 'mounts.spikes', sourceRef: v, damage: S.dp, push: false });
    } catch (err) {
      console.warn('[mounts] spike damage failed', err);
    }
    this.ctx.fx.sparks(_p2, UP, 0.7);
    this.ctx.fx.smoke(_p2, 0.35);
    this.sound.pop(_p2);
    this.ctx.events.emit('mounts.spikes', { position: _p2 });
  }

  // ─────────────────────────────── spike bar: impaled props ───────────────────────────────
  /** A loose prop met the spike bar: it is skewered (a fixed joint to the chassis) and rides the bar for impaleS s. */
  private impale(propHandle: number, mineHandle: number): void {
    const { ctx } = this;
    const ch = ctx.vehicle.chassis;
    const o = ctx.vehicle.object;
    if (!ch || !o || !this.hasFrame || this.impaled.length >= 3) return;
    const world = ctx.physics.world;
    const mine = world.getCollider(mineHandle);
    if (!mine || mine.parent()?.handle !== ch.handle) return;
    const col = world.getCollider(propHandle);
    const body = col?.parent();
    if (!col || !body || !body.isDynamic() || body.mass() > 600) return;
    for (const x of this.impaled) if (x.body === body.handle) return;
    // only at the bar: the prop sits ahead of the nose, within the bar's width
    o.updateMatrix();
    _Ri.copy(o.matrix).invert();
    const bt = body.translation(_rv);
    _p.set(bt.x, bt.y, bt.z).applyMatrix4(_Ri);
    const f = this.frame;
    if (_p.z < f.zf - 0.4 * f.scale || Math.abs(_p.x) > f.halfW + 0.35) return;
    // chassis-local anchor = the bar tip nearest the prop, the prop's own anchor = its centre
    const ct = ch.translation(_rv2);
    const cr = ch.rotation(_rq);
    _q.set(cr.x, cr.y, cr.z, cr.w);
    _p2.set(bt.x - ct.x, bt.y - ct.y, bt.z - ct.z).applyQuaternion(_q2.copy(_q).invert());
    const br = body.rotation(_rq);
    // keep the pose it has now: qc · frame1 = qb · frame2 with frame1 = identity → frame2 = qb⁻¹ · qc
    _q2.set(br.x, br.y, br.z, br.w).invert().multiply(_q);
    const data = RAPIER.JointData.fixed({ x: _p2.x, y: _p2.y, z: _p2.z }, { x: 0, y: 0, z: 0, w: 1 }, { x: 0, y: 0, z: 0 }, { x: _q2.x, y: _q2.y, z: _q2.z, w: _q2.w });
    const j = world.createImpulseJoint(data, ch, body, true);
    j.setContactsEnabled(false);
    this.impaled.push({ joint: j.handle, body: body.handle, t: MCFG.spikes.impaleS });
    _p.set(bt.x, bt.y, bt.z);
    ctx.fx.sparks(_p, UP, 0.6);
    sfxClunk(ctx, 0.8);
    this.stats.impaled++;
  }

  /** Impaled props fall off the bar after impaleS s (flung ahead with a twist). */
  private updateImpaled(dt: number): void {
    if (!this.impaled.length) return;
    const world = this.ctx.physics.world;
    const gone = this.cur.front !== 'spikes' || !this.ctx.vehicle.chassis || this.ctx.vehicle.state.exploded;
    for (let i = this.impaled.length - 1; i >= 0; i--) {
      const x = this.impaled[i];
      x.t -= dt;
      if (x.t > 0 && !gone) continue;
      const j = world.getImpulseJoint(x.joint);
      if (j) world.removeImpulseJoint(j, true);
      const b = world.getRigidBody(x.body);
      if (b && b.isDynamic()) {
        const lv = b.linvel(_rv);
        b.setLinvel({ x: lv.x * 1.1, y: lv.y + 3, z: lv.z * 1.1 }, true);
        b.setAngvel({ x: (Math.random() - 0.5) * 8, y: (Math.random() - 0.5) * 8, z: (Math.random() - 0.5) * 8 }, true);
      }
      this.impaled.splice(i, 1);
    }
  }

  /** Nearest wheel of a fleet vehicle to a world point (its position in _v), -1 = none. */
  private nearestWheel(fv: FleetVehicle, at: THREE.Vector3): number {
    const ws = fv.info.wheels;
    let best = -1;
    let bd = Infinity;
    for (let i = 0; i < ws.length; i++) {
      const w = ws[i];
      _l.set(w.x, w.r, w.z).multiplyScalar(fv.scale).applyQuaternion(fv.quaternion).add(fv.position);
      const d = _l.distanceToSquared(at);
      if (d < bd) {
        bd = d;
        best = i;
        _v.copy(_l);
      }
    }
    return best;
  }

  // ─────────────────────────────── explode ───────────────────────────────
  /** The car blew up: its hardware is torn off and thrown (hot D01 debris), back on after R. */
  private blowOff(): void {
    this.blown = true;
    this.releaseAim();
    const o = this.ctx.vehicle.object;
    const debris = this.ctx.damage?.debris;
    if (!o || !debris || !this.hasFrame) return;
    const L = this.cur;
    const f = this.frame;
    const s = f.scale;
    o.updateMatrix();
    const vel = this.ctx.vehicle.state.velocity;
    const piece = (at: THREE.Vector3, hx: number, hy: number, hz: number, up: number) => {
      _p.copy(at).applyMatrix4(o.matrix);
      _v.set((Math.random() - 0.5) * 10, up + Math.random() * 6, (Math.random() - 0.5) * 10).add(vel);
      _l.set((Math.random() - 0.5) * 14, (Math.random() - 0.5) * 14, (Math.random() - 0.5) * 14);
      debris.spawn({ position: _p, quaternion: o.quaternion, half: _s.set(hx * s, hy * s, hz * s), look: 'metal', color: 0x3b4049, velocity: _v, angular: _l, hot: 0.7, life: 14 });
    };
    if (L.roof === 'turret') {
      piece(_p2.copy(f.roof).setY(f.roof.y + TURRET_PIVOT * s), 0.28, 0.14, 0.4, 14);
      piece(f.roof, 0.45, 0.05, 0.5, 9);
    }
    if (L.hood === 'guns') piece(f.hood, 0.26, 0.1, 0.45, 10);
    if (L.rear === 'mines') piece(f.rear, 0.43, 0.2, 0.17, 8);
    if (L.front === 'plough') piece(_p2.set(0, 0.4, f.zf + 0.4 * s), f.halfW / s, 0.25, 0.4, 6);
    if (L.front === 'spikes') piece(f.front, f.halfW / s, 0.05, 0.1, 7);
    this.ctx.fx.sparks(_p.copy(f.roof).applyMatrix4(o.matrix), UP, 1);
  }

  info(): Record<string, unknown> {
    const w = this.w;
    return {
      vehicle: this.key,
      loadout: { ...this.cur },
      weapons: this.weaponIds(this.cur),
      current: w?.current?.id ?? null,
      frame: this.hasFrame
        ? {
            scale: +this.frame.scale.toFixed(2),
            roof: this.frame.roof.toArray().map((x) => +x.toFixed(2)),
            hood: this.frame.hood.toArray().map((x) => +x.toFixed(2)),
            rear: this.frame.rear.toArray().map((x) => +x.toFixed(2)),
            front: this.frame.front.toArray().map((x) => +x.toFixed(2)),
          }
        : null,
      turret: this.cur.roof === 'turret' ? { yawDeg: Math.round(THREE.MathUtils.radToDeg(this.yaw)), pitchDeg: Math.round(THREE.MathUtils.radToDeg(this.pitch)), target: this.autoTarget?.label ?? null } : null,
      plough: this.ploughCol >= 0,
      instances: this.hw.counts(),
      draws: this.hw.draws,
      stats: { ...this.stats },
      ai: this.carriers.info(),
    };
  }
}
