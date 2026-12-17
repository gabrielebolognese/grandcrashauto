import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { buildL0, buildL1, buildWheelUnit } from '../fleet/gen/build';
import { VehGeoBuilder } from '../fleet/gen/VehGeoBuilder';
import { PART, type AxleDef, type IFleet, type VehicleDef } from '../fleet/types';
import { GIGA } from './config';
import type { FrankenPart, FrankenRecipe } from './types';

/**
 * T6-N09 · FRANKENCARS: 2–4 fleet bodies fused at random weld poses into ONE generated vehicle def (hidden, so no
 * Spawn / Become entry of its own): the first body is the base (its chassis, axles, engine voice); the others are
 * baked into the geometry in their own paint (wheels and all, at odd angles), get their own chassis boxes, and a
 * body welded flat nose-to-tail lends its axles as extra real wheels (up to 6 axles). Mass summed, power summed × 0.7,
 * grip down, centre of mass up: it handles like a shopping trolley. Drivable by the player (playable
 * `gigafactory.frankencar`) and as a fleet car (thrown by the robots). Recipes are saved (recent builds, max 8).
 */

const PAINT_BAKE = new THREE.Color();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _s = new THREE.Vector3(1, 1, 1);
const _box = new THREE.Box3();

export interface FrankenSave {
  recent: FrankenRecipe[];
  count: number;
}

/** Defs that make good Frankencar parts (no bikes / karts / trailers / machines / hidden). */
export function partPool(fleet: IFleet): VehicleDef[] {
  return fleet.defs.filter((d) => !d.hidden && d.cls !== 'trailer' && d.cls !== 'machine' && d.cls !== 'bike' && d.cls !== 'kart' && !d.id.startsWith('franken'));
}

function rr(a: number, b: number): number {
  return a + Math.random() * (b - a);
}

/** A random recipe: base + 1..3 bodies welded crosswise on top / to the side, or flat nose-to-tail (extra axles). */
export function randomRecipe(fleet: IFleet, defs: string[] | null, name: string): FrankenRecipe | null {
  const pool = partPool(fleet);
  if (!pool.length) return null;
  const picks: VehicleDef[] = [];
  if (defs && defs.length) {
    for (const id of defs.slice(0, 4)) {
      const d = fleet.def(id);
      if (d) picks.push(d);
    }
  }
  const n = picks.length >= 2 ? picks.length : 2 + Math.floor(Math.random() * 3);
  while (picks.length < n) picks.push(pool[Math.floor(Math.random() * pool.length)]);
  const base = picks[0];
  const parts: FrankenPart[] = [{ def: base.id, color: base.body.palette[0] ?? '#ff7a6b', x: 0, y: 0, z: 0, yaw: 0, roll: 0, pitch: 0 }];
  for (let i = 1; i < picks.length; i++) parts.push(weldPose(base, picks[i], i));
  return { name, parts };
}

/** Where body `d` gets welded onto `base` (model frame of the base). */
export function weldPose(base: VehicleDef, d: VehicleDef, i: number): FrankenPart {
  const color = d.body.palette[Math.floor(Math.random() * Math.max(1, d.body.palette.length))] ?? '#9ee0c8';
  const r = Math.random();
  if (r < 0.3 && i === 1) {
    // flat, nose-to-tail: a stretched car with the other body's axles as real wheels
    const flip = Math.random() < 0.5;
    const z = -(base.body.length / 2 + d.body.length / 2 - 0.7);
    return { def: d.id, color, x: 0, y: 0, z, yaw: flip ? Math.PI : 0, roll: 0, pitch: 0 };
  }
  if (r < 0.65) {
    // crosswise on the roof (the bus-on-a-car look)
    return { def: d.id, color, x: rr(-0.6, 0.6), y: base.body.height * 0.72 + rr(0, 0.4), z: rr(-1.5, 1.5), yaw: (Math.random() < 0.5 ? -1 : 1) * (Math.PI / 2 + rr(-0.25, 0.25)), roll: rr(-0.35, 0.35), pitch: rr(-0.2, 0.2) };
  }
  // welded to a flank at an angle (side-car with its wheels in the air)
  const side = Math.random() < 0.5 ? -1 : 1;
  return { def: d.id, color, x: side * (base.body.width / 2 + d.body.width / 2 - 0.25), y: rr(0.1, 0.9), z: rr(-1.2, 1.2), yaw: rr(-0.9, 0.9), roll: side * rr(0.25, 0.7), pitch: rr(-0.25, 0.25) };
}

function poseMatrix(p: FrankenPart, out: THREE.Matrix4): THREE.Matrix4 {
  _e.set(p.pitch, p.yaw, p.roll, 'YXZ');
  _q.setFromEuler(_e);
  return out.compose(_p.set(p.x, p.y, p.z), _q, _s);
}

/** Lends real axles: welded flat (no roll / pitch, yaw 0 or π, at ground level, centred). */
function flatWeld(p: FrankenPart): boolean {
  return Math.abs(p.roll) < 0.12 && Math.abs(p.pitch) < 0.12 && Math.abs(p.y) < 0.3 && Math.abs(p.x) < 0.5 && Math.abs(Math.cos(p.yaw)) > 0.97;
}

/** Copy a built L0 / L1 geometry (aVeh layout) moved by `m`: its paint baked in `color`, parts tagged misc. */
function bakedCopy(src: THREE.BufferGeometry, m: THREE.Matrix4, color: string): THREE.BufferGeometry {
  const g = src.clone();
  g.applyMatrix4(m);
  const col = g.getAttribute('color') as THREE.BufferAttribute;
  const veh = g.getAttribute('aVeh') as THREE.BufferAttribute;
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  PAINT_BAKE.set(color);
  // personality quirks (roof box, surfboard, bike rack) would all show at once: collapse those triangles
  for (let t = 0; t + 2 < veh.count; t += 3) {
    if (veh.getZ(t) < 0.5) continue;
    for (let k = 1; k < 3; k++) pos.setXYZ(t + k, pos.getX(t), pos.getY(t), pos.getZ(t));
  }
  for (let i = 0; i < veh.count; i++) {
    const pm = veh.getX(i);
    if (pm > 0.9) {
      col.setXYZ(i, col.getX(i) * PAINT_BAKE.r, col.getY(i) * PAINT_BAKE.g, col.getZ(i) * PAINT_BAKE.b);
      veh.setX(i, 0);
    }
    veh.setY(i, PART.misc);
    veh.setZ(i, 0);
  }
  return g;
}

let wheelUnit: THREE.BufferGeometry | null = null;

/** The fused def (hidden). null when a part def is unknown. */
export function frankenDef(fleet: IFleet, recipe: FrankenRecipe, id: string): VehicleDef | null {
  const defs = recipe.parts.map((p) => fleet.def(p.def));
  if (defs.some((d) => !d) || defs.length < 1) return null;
  const D = defs as VehicleDef[];
  const base = D[0];
  const mats = recipe.parts.map((p) => poseMatrix(p, new THREE.Matrix4()));
  // axles: the base's + the flat-welded bodies' (no overlaps, ≤ 6)
  const axles: AxleDef[] = base.axles.map((a) => ({ ...a }));
  const lends: boolean[] = recipe.parts.map(() => false);
  for (let i = 1; i < D.length; i++) {
    const p = recipe.parts[i];
    if (!flatWeld(p)) continue;
    const flip = Math.cos(p.yaw) < 0 ? -1 : 1;
    const add: AxleDef[] = [];
    for (const a of D[i].axles) {
      const z = p.z + flip * a.z;
      if (axles.some((b) => Math.abs(b.z - z) < (a.radius + b.radius) * 1.05)) continue;
      add.push({ ...a, z, steer: 0, drive: a.drive * 0.6, handbrake: true });
    }
    if (add.length && axles.length + add.length <= 6) {
      axles.push(...add);
      lends[i] = true;
    }
  }
  axles.sort((a, b) => b.z - a.z);
  // geometry (L0: base + baked bodies + baked wheels of the bodies that don't lend axles; L1: every body's L1)
  const geoL0 = (): THREE.BufferGeometry => {
    const b = new VehGeoBuilder(0, 0);
    b.addRaw(buildL0(base).geo);
    wheelUnit ??= buildWheelUnit();
    for (let i = 1; i < D.length; i++) {
      const d = D[i];
      b.addRaw(bakedCopy(buildL0(d).geo, mats[i], recipe.parts[i].color));
      if (lends[i]) continue;
      for (const a of d.axles) {
        for (const sx of [1, -1]) {
          _m2.compose(_p.set(sx * a.halfTrack, a.radius, a.z), _q.setFromAxisAngle(_y, sx > 0 ? 0 : Math.PI), _s.set(a.width, a.radius, a.radius));
          _m.multiplyMatrices(mats[i], _m2);
          b.addRaw(bakedCopy(wheelUnit, _m, '#5d636a'));
        }
      }
    }
    return b.build();
  };
  const geoL1 = (): THREE.BufferGeometry => {
    const b = new VehGeoBuilder(0, 0);
    b.addRaw(buildL1(base).geo);
    for (let i = 1; i < D.length; i++) b.addRaw(bakedCopy(buildL1(D[i]).geo, mats[i], recipe.parts[i].color));
    return b.build();
  };
  // bounds + chassis boxes (model frame of the base); boxes never reach below the base's ground clearance
  const ground = base.body.ground + 0.08;
  const boxes: { x: number; y: number; z: number; hx: number; hy: number; hz: number }[] = [];
  const all = new THREE.Box3().makeEmpty();
  for (let i = 0; i < D.length; i++) {
    const d = D[i];
    const r = d.body;
    if (i === 0 && d.colliders?.length) {
      for (const c of d.colliders) boxes.push({ ...c });
      _box.min.set(-r.width / 2, r.ground, -r.length / 2);
      _box.max.set(r.width / 2, r.height, r.length / 2);
      all.union(_box);
      continue;
    }
    _box.min.set(-r.width / 2, r.ground, -r.length / 2);
    _box.max.set(r.width / 2, r.height, r.length / 2);
    if (i > 0) _box.applyMatrix4(mats[i]);
    all.union(_box);
    const shrink = i === 0 ? 0.96 : 0.82;
    const cx = (_box.min.x + _box.max.x) / 2, cz = (_box.min.z + _box.max.z) / 2;
    const y0 = Math.max(ground, _box.min.y), y1 = Math.max(y0 + 0.3, _box.max.y);
    boxes.push({ x: cx, y: (y0 + y1) / 2, z: cz, hx: ((_box.max.x - _box.min.x) / 2) * shrink, hy: ((y1 - y0) / 2) * (i === 0 ? 1 : 0.9), hz: ((_box.max.z - _box.min.z) / 2) * shrink });
  }
  let mass = 0, torque = 0, hp = 0, drag = 0, boomR = 0, boomI = 0;
  for (const d of D) {
    mass += d.mass;
    torque += d.engine.torquePerT * d.mass;
    hp += d.hp;
    drag += d.engine.drag;
    boomR = Math.max(boomR, d.explodes?.radius ?? 8);
    boomI = Math.max(boomI, d.explodes?.impulse ?? 12);
  }
  const length = all.max.z - all.min.z;
  const width = Math.max(all.max.x - all.min.x, base.body.width);
  const height = Math.max(base.body.height, all.max.y);
  return {
    id,
    name: recipe.name,
    brand: 'Gigafactory',
    cls: base.cls,
    icon: '🧟',
    mass,
    hp,
    axles,
    body: { ...base.body, length: Math.max(base.body.length, length), width, height, palette: [recipe.parts[0].color] },
    engine: { ...base.engine, torquePerT: (torque * GIGA.frankenPower) / Math.max(1, mass), drag, topKmh: Math.max(70, base.engine.topKmh * 0.85) },
    handling: {
      ...base.handling,
      gripF: base.handling.gripF * 0.85,
      gripR: base.handling.gripR * 0.8,
      comH: base.handling.comH * 1.3,
      rollAssist: Math.min(base.handling.rollAssist ?? 1, 0.7),
    },
    seats: base.seats,
    sound: base.sound,
    mounts: base.mounts,
    exhausts: base.exhausts,
    explodes: { radius: boomR * 1.25, impulse: boomI * 1.15 },
    hidden: true,
    colliders: boxes,
    build: (lod) => (lod === 0 ? geoL0() : geoL1()),
  };
}

const _y = new THREE.Vector3(0, 1, 0);

/**
 * Registry of this session's Frankencar defs (fleet defs `franken<N>`) + the saved recipes (recent builds).
 */
export class Frankens {
  /** Def id the playable `gigafactory.frankencar` drives next. */
  pending: string | null = null;
  readonly made: string[] = [];
  private save: { data: FrankenSave; update(fn: (d: FrankenSave) => void): void } | null = null;

  constructor(private ctx: GameContext) {}

  init(): void {
    try {
      this.save = this.ctx.save.feature<FrankenSave>('gigafactory', { recent: [], count: 0 });
    } catch {
      this.save = null;
    }
  }

  get recent(): FrankenRecipe[] {
    return this.save?.data.recent ?? [];
  }

  /** Register (or reuse) the def of a recipe; returns its fleet def id. */
  make(recipe: FrankenRecipe, remember = true): string | null {
    const fleet = this.ctx.fleet;
    if (!fleet) return null;
    const key = JSON.stringify(recipe.parts);
    for (const id of this.made) {
      const d = fleet.def(id);
      if (d && (d as VehicleDef & { recipeKey?: string }).recipeKey === key) return id;
    }
    let n = 1;
    if (this.save) {
      this.save.update((d) => (d.count = (d.count | 0) + 1));
      n = this.save.data.count;
    } else n = this.made.length + 1;
    if (!/#\d+/.test(recipe.name)) recipe.name = `Frankencar #${n}`;
    const id = `franken${n}_${(Math.random() * 1e6) | 0}`;
    const def = frankenDef(fleet, recipe, id);
    if (!def) return null;
    (def as VehicleDef & { recipeKey?: string }).recipeKey = key;
    fleet.registerDef(def);
    this.made.push(id);
    if (remember && this.save) {
      this.save.update((d) => {
        d.recent = [recipe, ...d.recent.filter((r) => r.name !== recipe.name)].slice(0, GIGA.recentMax);
      });
    }
    return id;
  }

  /** A random (or given defs) Frankencar def. */
  random(defs?: string[] | null): string | null {
    const fleet = this.ctx.fleet;
    if (!fleet) return null;
    const r = randomRecipe(fleet, defs ?? null, 'Frankencar');
    return r ? this.make(r) : null;
  }

  /** Recipe i of the recent builds (0 = newest) → def id. */
  fromRecent(i: number): string | null {
    const r = this.recent[i];
    if (!r) return null;
    return this.make(JSON.parse(JSON.stringify(r)), false);
  }

  latest(): string | null {
    return this.made[this.made.length - 1] ?? null;
  }
}
