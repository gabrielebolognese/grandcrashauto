import * as THREE from 'three';
import { GeoBuilder } from '../../../plane/models/builder';
import { SHIP_SPECS } from '../config';
import type { HullTable, ShipPartKind, ShipSpec, ShipTypeId } from '../types';
import { DESIGNS } from './designs';
import { ShipKit, type CargoSlot } from './kit';
import { buildShipGlowGeometry } from './material';

/**
 * SH01 · a ship type's shared template: the design run at LOD 0 / 1 / 2, each LOD merged into ONE geometry in ROOT
 * space (origin = centre of mass) with the parts in order (contiguous index ranges per part), the part table (mass,
 * boxes, compartments), break joints, hull table, collider shapes, cargo / vehicle instances, lights and anchors.
 * Built once per type, shared by every ship of that type (never dispose its geometry from a visual).
 */

export interface PartTpl {
  name: string;
  kind: ShipPartKind;
  index: number;
  mass: number;
  com: THREE.Vector3;
  boxCenter: THREE.Vector3;
  halfExtents: THREE.Vector3;
  z0: number;
  z1: number;
  compartments: number;
  fuelKg: number;
  oilKg: number;
  ranges: [{ start: number; count: number }, { start: number; count: number }, { start: number; count: number }];
}

export interface JointTpl {
  id: string;
  a: string;
  b: string;
  position: THREE.Vector3;
  normal: THREE.Vector3;
  strength: number;
}

export interface InstTpl {
  /** part index (−1 = whole ship) */
  part: number;
  count: number;
  /** root-space matrices (16 per instance), sorted by tier */
  matrices: Float32Array;
  /** linear RGB (3 per instance) */
  colors: Float32Array;
  tiers: Uint8Array;
}

export interface ColliderTpl {
  part: number;
  points?: Float32Array;
  box?: { c: THREE.Vector3; h: THREE.Vector3 };
}

export interface ShipTemplate {
  type: ShipTypeId;
  spec: ShipSpec;
  seed: number;
  geo: [THREE.BufferGeometry, THREE.BufferGeometry, THREE.BufferGeometry];
  tris: [number, number, number];
  parts: PartTpl[];
  joints: JointTpl[];
  hull: HullTable;
  waterlineY: number;
  /** design-space centre of mass */
  com: THREE.Vector3;
  glowGeo: THREE.BufferGeometry | null;
  cargo: InstTpl[];
  vehicles: InstTpl | null;
  colliders: ColliderTpl[];
  party: { x: number; y: number; z: number; yaw: number }[];
  gull: THREE.Vector3 | null;
  props: { position: THREE.Vector3; radius: number; side: -1 | 0 | 1 }[];
  rudders: THREE.Vector3[];
  funnels: THREE.Vector3[];
  boards: THREE.Vector3[];
  /** SH03: lifeboats in davits (root space): position, length, radius; `boatsPart` = their part (−1 = none) */
  boats: { p: THREE.Vector3; l: number; r: number }[];
  boatsPart: number;
  helm: THREE.Vector3;
  bowThruster: THREE.Vector3 | null;
  regions: { name: string; center: THREE.Vector3; half: THREE.Vector3 }[];
  pivots: { surf: number; p: THREE.Vector3; axis: THREE.Vector3 }[];
  radius: number;
  /** root-space z of the stern / bow tips and the deck height at midship (wakes, look camera) */
  sternZ: number;
  bowZ: number;
  deckY: number;
  topY: number;
}

const DENSITY: Record<ShipPartKind, number> = { hull: 0.35, cargo: 0.6, super: 0.1, funnel: 0.08, mast: 0.05, engine: 0.5, misc: 0.12 };

function merge(kit: ShipKit, com: THREE.Vector3): { geo: THREE.BufferGeometry; ranges: { start: number; count: number }[]; tris: number } {
  const m = new GeoBuilder();
  const ranges: { start: number; count: number }[] = [];
  for (const g of kit.geo) {
    const start = m.indexCount;
    m.append(g);
    ranges.push({ start, count: m.indexCount - start });
  }
  m.translateAll(-com.x, -com.y, -com.z);
  const geo = m.build();
  geo.deleteAttribute('uv');
  return { geo, ranges, tris: m.triangles };
}

function instances(slots: CargoSlot[], com: THREE.Vector3, part: number): InstTpl {
  const s = [...slots].sort((a, b) => a.tier - b.tier);
  const n = s.length;
  const mats = new Float32Array(n * 16);
  const cols = new Float32Array(n * 3);
  const tiers = new Uint8Array(n);
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const e = new THREE.Euler();
  const p = new THREE.Vector3();
  const sc = new THREE.Vector3();
  const c = new THREE.Color();
  for (let i = 0; i < n; i++) {
    const it = s[i];
    p.set(it.x - com.x, it.y - com.y, it.z - com.z);
    q.setFromEuler(e.set(0, it.yaw, 0));
    sc.set(it.hx, it.hy, it.hz);
    m.compose(p, q, sc);
    m.toArray(mats, i * 16);
    c.setHex(it.color);
    cols[i * 3] = c.r;
    cols[i * 3 + 1] = c.g;
    cols[i * 3 + 2] = c.b;
    tiers[i] = it.tier;
  }
  return { part, count: n, matrices: mats, colors: cols, tiers };
}

export function buildShipTemplate(type: ShipTypeId): ShipTemplate {
  const D = DESIGNS[type];
  const spec = SHIP_SPECS[type];
  const kits = ([0, 1, 2] as const).map((lod) => {
    const k = new ShipKit(lod, D.parts);
    D.build(k);
    return k;
  });
  const k0 = kits[0];
  const com = new THREE.Vector3(0, D.com[0], D.com[1]);
  const merged = kits.map((k) => merge(k, com));
  const geo = merged.map((m) => m.geo) as [THREE.BufferGeometry, THREE.BufferGeometry, THREE.BufferGeometry];
  // part boxes (LOD 0 positions, design space)
  const boxes = k0.geo.map((g) => {
    const b = new THREE.Box3();
    const v = new THREE.Vector3();
    for (let i = 0; i < g.count; i++) b.expandByPoint(v.fromArray(g.pos, i * 3));
    if (b.isEmpty()) b.set(new THREE.Vector3(-0.5, 0, -0.5), new THREE.Vector3(0.5, 1, 0.5));
    return b;
  });
  const weights = D.parts.map((p, i) => {
    const s = boxes[i].getSize(new THREE.Vector3());
    return Math.max(1e-3, s.x * s.y * s.z * DENSITY[p.kind] * (p.massW ?? 1));
  });
  const wSum = weights.reduce((a, b) => a + b, 0);
  const total = spec.displacement * 1000;
  const parts: PartTpl[] = D.parts.map((p, i) => {
    const b = boxes[i];
    const c = b.getCenter(new THREE.Vector3()).sub(com);
    const h = b.getSize(new THREE.Vector3()).multiplyScalar(0.5);
    return {
      name: p.name,
      kind: p.kind,
      index: i,
      mass: (total * weights[i]) / wSum,
      com: c.clone(),
      boxCenter: c,
      halfExtents: h,
      z0: b.min.z - com.z,
      z1: b.max.z - com.z,
      compartments: p.compartments ?? 1,
      fuelKg: p.fuelKg ?? 0,
      oilKg: p.oilKg ?? 0,
      ranges: [merged[0].ranges[i], merged[1].ranges[i], merged[2].ranges[i]],
    };
  });
  // joints: consecutive hull / cargo sections (stern → bow), then every other part onto the section under it
  const T = spec.T;
  const hullParts = parts.filter((p) => p.kind === 'hull' || p.kind === 'cargo').sort((a, b) => a.z0 - b.z0);
  const joints: JointTpl[] = [];
  const deckAt = (zRoot: number) => k0.deckY(zRoot + com.z) - com.y;
  for (let i = 0; i < hullParts.length - 1; i++) {
    const a = hullParts[i];
    const b = hullParts[i + 1];
    const z = (a.z1 + b.z0) / 2;
    joints.push({ id: `${a.name}|${b.name}`, a: a.name, b: b.name, position: new THREE.Vector3(0, (deckAt(z) + (-com.y)) / 2, z), normal: new THREE.Vector3(0, 0, 1), strength: 1 });
  }
  for (const p of parts) {
    if (p.kind === 'hull' || p.kind === 'cargo') continue;
    const zc = p.boxCenter.z;
    const host = hullParts.find((h) => zc >= h.z0 && zc <= h.z1) ?? hullParts[Math.floor(hullParts.length / 2)];
    if (!host || host === p) continue;
    joints.push({
      id: `${host.name}|${p.name}`, a: host.name, b: p.name,
      position: new THREE.Vector3(p.boxCenter.x, p.boxCenter.y - p.halfExtents.y, zc), normal: new THREE.Vector3(0, 1, 0),
      strength: p.kind === 'super' ? 0.8 : p.kind === 'misc' ? 0.5 : 0.6,
    });
  }
  const t = k0.table;
  const n = t.z.length;
  const hull: HullTable = {
    z: Float32Array.from(t.z, (z) => z - com.z),
    halfBreadth: Float32Array.from(t.hw),
    keelY: Float32Array.from(t.yk, (y) => y - com.y),
    deckY: Float32Array.from(t.yd, (y) => y - com.y),
    cb: Float32Array.from(t.cb),
    waterlineY: T - com.y,
  };
  void n;
  // cargo per part (containers), vehicles (ferry)
  const byPart = new Map<string, CargoSlot[]>();
  for (const c of k0.cargo) {
    const l = byPart.get(c.part) ?? [];
    l.push(c);
    byPart.set(c.part, l);
  }
  const cargo: InstTpl[] = [];
  for (const [name, list] of byPart) cargo.push(instances(list, com, k0.partIndex(name)));
  const vehicles = k0.vehicles.length ? instances(k0.vehicles, com, -1) : null;
  const glowGeo = k0.glows.length ? buildShipGlowGeometry(k0.glows.map((g) => ({ ...g, pos: g.pos.clone().sub(com) }))) : null;
  const colliders: ColliderTpl[] = kits[2].colliders.map((c) => {
    const part = kits[2].partIndex(c.part);
    if (c.points) {
      const pts = new Float32Array(c.points.length);
      for (let i = 0; i < c.points.length; i += 3) {
        pts[i] = c.points[i] - com.x;
        pts[i + 1] = c.points[i + 1] - com.y;
        pts[i + 2] = c.points[i + 2] - com.z;
      }
      return { part, points: pts };
    }
    const b = c.box!;
    return { part, box: { c: new THREE.Vector3(b.c[0], b.c[1], b.c[2]).sub(com), h: new THREE.Vector3(b.h[0], b.h[1], b.h[2]) } };
  });
  const R = (v: THREE.Vector3) => v.clone().sub(com);
  geo[0].computeBoundingSphere();
  const radius = geo[0].boundingSphere?.radius ?? spec.L / 2;
  let topY = -Infinity;
  for (const b of boxes) topY = Math.max(topY, b.max.y);
  return {
    type,
    spec,
    seed: D.seed,
    geo,
    tris: [merged[0].tris, merged[1].tris, merged[2].tris],
    parts,
    joints,
    hull,
    waterlineY: T - com.y,
    com,
    glowGeo,
    cargo,
    vehicles,
    colliders,
    party: k0.party.map((p) => ({ x: p.x - com.x, y: p.y - com.y, z: p.z - com.z, yaw: p.yaw })),
    gull: k0.gullAt ? R(k0.gullAt) : null,
    props: k0.props.map((p) => ({ position: new THREE.Vector3(p.x, p.y, p.z).sub(com), radius: p.r, side: p.side })),
    rudders: k0.rudders.map(R),
    funnels: k0.funnels.map(R),
    boards: k0.boards.map(R),
    boats: k0.boats.map((b) => ({ p: new THREE.Vector3(b.x, b.y, b.z).sub(com), l: b.l, r: b.r })),
    boatsPart: parts.findIndex((p) => p.name === 'boats'),
    helm: R(k0.helm),
    bowThruster: k0.bowThruster ? R(k0.bowThruster) : null,
    regions: k0.regions.map((r) => ({ name: r.name, center: new THREE.Vector3(r.c[0], r.c[1], r.c[2]).sub(com), half: new THREE.Vector3(r.h[0], r.h[1], r.h[2]) })),
    pivots: k0.pivots.map((p) => ({ surf: p.surf, p: new THREE.Vector3(p.p[0], p.p[1], p.p[2]).sub(com), axis: new THREE.Vector3(p.axis[0], p.axis[1], p.axis[2]).normalize() })),
    radius,
    sternZ: -spec.L / 2 - com.z,
    bowZ: spec.L / 2 - com.z,
    deckY: k0.deckY(0) - com.y,
    topY: topY - com.y,
  };
}

/** Unit container (±1 box, 5 faces: no bottom), white vertex colours (instance colours tint it). */
export function containerGeometry(): THREE.BufferGeometry {
  const g = new GeoBuilder();
  g.color = [1, 1, 1];
  g.mat = { r: 0.55, m: 0.25 };
  const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const p = [V(-1, -1, -1), V(1, -1, -1), V(1, 1, -1), V(-1, 1, -1), V(-1, -1, 1), V(1, -1, 1), V(1, 1, 1), V(-1, 1, 1)];
  g.fquad(p[4], p[5], p[6], p[7]);
  g.fquad(p[1], p[0], p[3], p[2]);
  g.fquad(p[5], p[1], p[2], p[6]);
  g.fquad(p[0], p[4], p[7], p[3]);
  g.color = [0.86, 0.86, 0.86];
  g.fquad(p[7], p[6], p[2], p[3]);
  const geo = g.build();
  geo.deleteAttribute('uv');
  return geo;
}

/** Unit car (body + glass cabin) for the ferry's car decks (instance scale = half sizes, instance colour = paint). */
export function carGeometry(): THREE.BufferGeometry {
  const g = new GeoBuilder();
  g.color = [1, 1, 1];
  g.mat = { r: 0.3, m: 0.5 };
  g.box(0, -0.45, 0, 1, 0.55, 1);
  g.color = [0.12, 0.13, 0.15];
  g.mat = { r: 0.1, m: 0.4 };
  g.box(0, 0.42, -0.08, 0.86, 0.32, 0.52);
  const geo = g.build();
  geo.deleteAttribute('uv');
  return geo;
}
