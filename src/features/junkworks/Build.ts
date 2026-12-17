import * as THREE from 'three';
import { JUNK } from './config';
import { PARTS, PART_INDEX, partDef, type PartDef } from './parts';
import type { GenPhysicsDef } from '../../vehicle/tuning';
import { predictTopSpeed, resolveParamsDef } from '../../vehicle/tuning';
import { autoDrag } from '../fleet/defs/common';

/**
 * T6-N15 · JunkBuild: the data of a Junkworks machine. Parts sit on a 0.5 m grid: (x, y, z) = the MIN corner of the
 * part's rotated box in cells, `rot` = one of the 24 cube rotations (up axis × 4 yaws), `mirror` = also place the
 * copy mirrored across x = 0 (the build's centre line). Wheels and tracks always keep rot 0 (axle = x).
 * Expanded (mirrors added) ≤ 120 parts (60 on phones). Share code = base64url of 4 bytes per stored part.
 */

export interface JunkPart {
  id: string;
  x: number;
  y: number;
  z: number;
  rot: number;
  mirror?: boolean;
}

export interface JunkBuild {
  v: 1;
  name: string;
  parts: JunkPart[];
}

// ── the 24 rotations: up axis (+Y, −Y, +X, −X, +Z, −Z) × yaw (0, 90, 180, 270°) ──
const UPS: THREE.Quaternion[] = [
  new THREE.Quaternion(),
  new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI),
  new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), -Math.PI / 2),
  new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2),
  new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2),
  new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2),
];
export const ROTS: readonly THREE.Quaternion[] = (() => {
  const out: THREE.Quaternion[] = [];
  for (let u = 0; u < 6; u++)
    for (let k = 0; k < 4; k++) out.push(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), (k * Math.PI) / 2).multiply(UPS[u]));
  return out;
})();

const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _mm = new THREE.Matrix4();
const _q = new THREE.Quaternion();

/** Rotated box extents (cells) of a part size under rot. */
export function rotExtents(size: readonly number[], rot: number, out: [number, number, number] = [0, 0, 0]): [number, number, number] {
  _v.set(size[0], size[1], size[2]).applyQuaternion(ROTS[rot] ?? ROTS[0]);
  out[0] = Math.round(Math.abs(_v.x));
  out[1] = Math.round(Math.abs(_v.y));
  out[2] = Math.round(Math.abs(_v.z));
  return out;
}

/** The rotation that a mirror across x = 0 turns `rot` into (M R M, a proper rotation). */
const MIRROR_ROT: number[] = (() => {
  const M = new THREE.Matrix4().makeScale(-1, 1, 1);
  return ROTS.map((q) => {
    _m.makeRotationFromQuaternion(q);
    _mm.multiplyMatrices(M, _m).multiply(M);
    _q.setFromRotationMatrix(_mm);
    let best = 0, bd = -1;
    for (let i = 0; i < ROTS.length; i++) {
      const d = Math.abs(_q.dot(ROTS[i]));
      if (d > bd) (bd = d), (best = i);
    }
    return best;
  });
})();

/** Yaw step (+90°) of a rotation, keeping the up axis. */
export function rotYaw(rot: number, dir = 1): number {
  const u = Math.floor(rot / 4), k = rot % 4;
  return u * 4 + ((k + dir + 4) % 4);
}
/** Next up axis (Shift+R). */
export function rotUp(rot: number): number {
  const u = Math.floor(rot / 4), k = rot % 4;
  return ((u + 1) % 6) * 4 + k;
}

export function isWheelish(d: PartDef): boolean {
  return d.kind === 'wheel' || d.kind === 'track';
}

// ── expanded parts ──
export interface PlacedPart {
  def: PartDef;
  /** Index in the build's parts array (mirrors share it). */
  src: number;
  mirrored: boolean;
  rot: number;
  min: [number, number, number];
  ext: [number, number, number];
}

/** Every placed part incl. mirror copies (a mirror that lands on itself is skipped). */
export function expand(b: JunkBuild): PlacedPart[] {
  const out: PlacedPart[] = [];
  for (let i = 0; i < b.parts.length; i++) {
    const p = b.parts[i];
    const def = partDef(p.id);
    if (!def) continue;
    const rot = isWheelish(def) ? 0 : p.rot;
    const ext = rotExtents(def.size, rot);
    out.push({ def, src: i, mirrored: false, rot, min: [p.x, p.y, p.z], ext });
    if (p.mirror) {
      const mx = -p.x - ext[0];
      if (mx === p.x) continue;
      out.push({ def, src: i, mirrored: true, rot: isWheelish(def) ? 0 : MIRROR_ROT[rot], min: [mx, p.y, p.z], ext: [ext[0], ext[1], ext[2]] });
    }
  }
  return out;
}

export function partCap(phone: boolean): number {
  return phone ? JUNK.maxPartsPhone : JUNK.maxParts;
}

const clampI = (v: unknown, lo: number, hi: number, d: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d;
};

export const GRID_X = 60, GRID_Y0 = -8, GRID_Y1 = 55, GRID_Z = 60;

/** Validate anything into a JunkBuild (unknown parts dropped, numbers clamped, the cap applied). null = no parts. */
export function normalizeJunkBuild(raw: unknown, cap = JUNK.maxParts): JunkBuild | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { name?: unknown; parts?: unknown };
  if (!Array.isArray(r.parts)) return null;
  const parts: JunkPart[] = [];
  let n = 0;
  for (const q of r.parts as Record<string, unknown>[]) {
    if (!q || typeof q !== 'object') continue;
    const id = String(q.id ?? '');
    const def = partDef(id);
    if (!def) continue;
    const p: JunkPart = { id, x: clampI(q.x, -GRID_X, GRID_X, 0), y: clampI(q.y, GRID_Y0, GRID_Y1, 0), z: clampI(q.z, -GRID_Z, GRID_Z, 0), rot: isWheelish(def) ? 0 : clampI(q.rot, 0, 23, 0) };
    if (q.mirror) p.mirror = true;
    const cost = p.mirror ? 2 : 1;
    if (n + cost > cap) break;
    n += cost;
    parts.push(p);
  }
  if (!parts.length) return null;
  const name = String(r.name ?? 'My machine').replace(/[^\w \-'!?.&]/g, '').slice(0, 24).trim() || 'My machine';
  return { v: 1, name, parts };
}

export function cloneJunk(b: JunkBuild): JunkBuild {
  return { v: 1, name: b.name, parts: b.parts.map((p) => ({ ...p })) };
}

// ── share code: [ver, nameLen, name…] + 4 bytes per part (id 6 · x 7 · y 6 · z 7 · rot 5 · mirror 1) ──
export function encodeJunk(b: JunkBuild): string {
  const name = b.name.slice(0, 24);
  const bytes: number[] = [1, name.length];
  for (let i = 0; i < name.length; i++) bytes.push(name.charCodeAt(i) & 0x7f);
  for (const p of b.parts) {
    const id = PART_INDEX.get(p.id) ?? 0;
    const w = ((id & 63) << 26) | (((p.x + 64) & 127) << 19) | (((p.y - GRID_Y0) & 63) << 13) | (((p.z + 64) & 127) << 6) | ((p.rot & 31) << 1) | (p.mirror ? 1 : 0);
    bytes.push((w >>> 24) & 255, (w >>> 16) & 255, (w >>> 8) & 255, w & 255);
  }
  let s = '';
  for (const x of bytes) s += String.fromCharCode(x);
  return 'J' + btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeJunk(code: string): JunkBuild | null {
  try {
    let c = String(code ?? '').trim();
    const at = c.indexOf('junk=');
    if (at >= 0) c = c.slice(at + 5).split(/[&#\s]/)[0];
    if (c[0] !== 'J') return null;
    c = c.slice(1).replace(/-/g, '+').replace(/_/g, '/');
    while (c.length % 4) c += '=';
    const s = atob(c);
    if (s.charCodeAt(0) !== 1) return null;
    const nl = s.charCodeAt(1);
    const name = s.slice(2, 2 + nl);
    const parts: JunkPart[] = [];
    for (let o = 2 + nl; o + 3 < s.length; o += 4) {
      const w = ((s.charCodeAt(o) << 24) | (s.charCodeAt(o + 1) << 16) | (s.charCodeAt(o + 2) << 8) | s.charCodeAt(o + 3)) >>> 0;
      const def = PARTS[(w >>> 26) & 63];
      if (!def) continue;
      const p: JunkPart = { id: def.id, x: ((w >>> 19) & 127) - 64, y: ((w >>> 13) & 63) + GRID_Y0, z: ((w >>> 6) & 127) - 64, rot: (w >>> 1) & 31 };
      if (w & 1) p.mirror = true;
      parts.push(p);
    }
    return normalizeJunkBuild({ name, parts });
  } catch {
    return null;
  }
}

// ── connectivity: boxes that touch (faces, edges, corners) flood from the first part ──
export function connected(placed: PlacedPart[]): boolean[] {
  const n = placed.length;
  const ok = new Array<boolean>(n).fill(false);
  if (!n) return ok;
  const stack = [0];
  ok[0] = true;
  while (stack.length) {
    const a = placed[stack.pop()!];
    for (let j = 0; j < n; j++) {
      if (ok[j]) continue;
      const b = placed[j];
      let touch = true;
      for (let k = 0; k < 3; k++) if (a.min[k] > b.min[k] + b.ext[k] || b.min[k] > a.min[k] + a.ext[k]) touch = false;
      // faces or overlap only on two axes at least (a pure corner touch does not hold a bolt)
      if (touch) {
        let shared = 0;
        for (let k = 0; k < 3; k++) if (Math.min(a.min[k] + a.ext[k], b.min[k] + b.ext[k]) - Math.max(a.min[k], b.min[k]) > 0) shared++;
        if (shared < 2) touch = false;
      }
      if (touch) {
        ok[j] = true;
        stack.push(j);
      }
    }
  }
  return ok;
}

// ── the assembled layout (vehicle frame: +X = left (car convention), +Z forward, origin on the ground) ──
export interface LayoutPart {
  placed: PlacedPart;
  /** Box centre (m) in the vehicle frame and its axis-aligned half extents. */
  pos: THREE.Vector3;
  half: THREE.Vector3;
  quat: THREE.Quaternion;
  mass: number;
  /** Raycast wheel indices this part owns (wheels: 1, tracks: 4). */
  wheels: number[];
  /** Index in dims.colliders (non-wheel parts), −1 for wheels / tracks. */
  collider: number;
}

export interface WheelSlot {
  part: number;
  pos: THREE.Vector3;
  radius: number;
  halfWidth: number;
  grip: number;
  style: NonNullable<PartDef['style']> | null; // null = a track roller (invisible)
  steer: number;
  drive: number;
  handbrake: boolean;
}

export interface JunkLayout {
  parts: LayoutPart[];
  wheels: WheelSlot[];
  mass: number;
  com: THREE.Vector3;
  min: THREE.Vector3;
  max: THREE.Vector3;
  thrust: number;
  torque: number;
  topKmh: number;
  skidSteer: boolean;
  dropped: number;
}

/**
 * Lay a build out in the vehicle frame: floating parts dropped, the lowest wheel bottom on y = 0 (or the lowest part),
 * centred on the wheelbase in z (x = 0 stays the build's centre line). Wheel roles: wheels in the front 40 % of the
 * wheel span steer, all drive; tracks add 4 rollers each; no steerable wheel = skid steer.
 */
export function layout(b: JunkBuild, cap = JUNK.maxParts, raw = false): JunkLayout {
  const cell = JUNK.cell;
  const all = expand(b).slice(0, cap);
  // raw (the studio preview): every part where it was placed, nothing dropped, no re-centring
  const ok = raw ? all.map(() => true) : connected(all);
  const placed = all.filter((_, i) => ok[i]);
  const L: JunkLayout = { parts: [], wheels: [], mass: 0, com: new THREE.Vector3(), min: new THREE.Vector3(Infinity, Infinity, Infinity), max: new THREE.Vector3(-Infinity, -Infinity, -Infinity), thrust: 0, torque: 0, topKmh: 0, skidSteer: false, dropped: all.length - placed.length };
  let collider = 0;
  for (const p of placed) {
    const pos = new THREE.Vector3((p.min[0] + p.ext[0] / 2) * cell, (p.min[1] + p.ext[1] / 2) * cell, (p.min[2] + p.ext[2] / 2) * cell);
    const half = new THREE.Vector3(p.ext[0] * cell * 0.5, p.ext[1] * cell * 0.5, p.ext[2] * cell * 0.5);
    const wh = isWheelish(p.def);
    L.parts.push({ placed: p, pos, half, quat: ROTS[p.rot].clone(), mass: p.def.mass, wheels: [], collider: wh ? -1 : collider++ });
  }
  // a build of only wheels still needs a body: the first part's box becomes a collider too
  if (L.parts.length && collider === 0) L.parts[0].collider = collider++;
  // ground: the lowest wheel bottom (else the lowest part)
  let ground = Infinity;
  for (const lp of L.parts) {
    const d = lp.placed.def;
    if (d.kind === 'wheel') ground = Math.min(ground, lp.pos.y - (d.radius ?? 0.3));
    else if (d.kind === 'track') ground = Math.min(ground, lp.pos.y - lp.half.y);
  }
  if (!Number.isFinite(ground)) for (const lp of L.parts) ground = Math.min(ground, lp.pos.y - lp.half.y);
  if (!Number.isFinite(ground)) ground = 0;
  // z centre: the wheel span (else the parts)
  let z0 = Infinity, z1 = -Infinity;
  for (const lp of L.parts) if (isWheelish(lp.placed.def)) (z0 = Math.min(z0, lp.pos.z - lp.half.z)), (z1 = Math.max(z1, lp.pos.z + lp.half.z));
  if (!Number.isFinite(z0)) for (const lp of L.parts) (z0 = Math.min(z0, lp.pos.z - lp.half.z)), (z1 = Math.max(z1, lp.pos.z + lp.half.z));
  const zc = raw ? 0 : Number.isFinite(z0) ? (z0 + z1) / 2 : 0;
  if (raw) ground = 0;
  for (const lp of L.parts) {
    lp.pos.y -= ground;
    lp.pos.z -= zc;
    L.min.x = Math.min(L.min.x, lp.pos.x - lp.half.x);
    L.min.y = Math.min(L.min.y, lp.pos.y - lp.half.y);
    L.min.z = Math.min(L.min.z, lp.pos.z - lp.half.z);
    L.max.x = Math.max(L.max.x, lp.pos.x + lp.half.x);
    L.max.y = Math.max(L.max.y, lp.pos.y + lp.half.y);
    L.max.z = Math.max(L.max.z, lp.pos.z + lp.half.z);
    L.mass += lp.mass;
    L.com.addScaledVector(lp.pos, lp.mass);
    const d = lp.placed.def;
    if (d.kind === 'jet' || d.kind === 'rocket' || d.kind === 'prop') L.thrust += d.thrust ?? 0;
    if (d.kind === 'engine') (L.torque += d.torque ?? 0), (L.topKmh += d.topKmh ?? 0);
  }
  if (L.mass > 0) L.com.multiplyScalar(1 / L.mass);
  // wheels
  for (let i = 0; i < L.parts.length; i++) {
    const lp = L.parts[i];
    const d = lp.placed.def;
    if (d.kind === 'wheel') {
      lp.wheels.push(L.wheels.length);
      L.wheels.push({ part: i, pos: lp.pos.clone(), radius: d.radius ?? 0.35, halfWidth: lp.half.x * 0.9, grip: d.grip ?? 1, style: d.style ?? 'road', steer: 0, drive: 1, handbrake: false });
    } else if (d.kind === 'track') {
      for (let k = 0; k < 4; k++) {
        const z = lp.pos.z - lp.half.z * 0.78 + (k / 3) * lp.half.z * 1.56;
        lp.wheels.push(L.wheels.length);
        L.wheels.push({ part: i, pos: new THREE.Vector3(lp.pos.x, lp.pos.y - lp.half.y + (d.radius ?? 0.45), z), radius: d.radius ?? 0.45, halfWidth: lp.half.x, grip: d.grip ?? 1.2, style: null, steer: 0, drive: 1, handbrake: false });
      }
    }
  }
  const wheelCap = cap <= JUNK.maxPartsPhone ? JUNK.maxWheelsPhone : JUNK.maxWheels;
  if (L.wheels.length > wheelCap) {
    // too many rays: whole wheel parts past the cap become plain colliders (still drawn, merged)
    let keep = 0;
    for (const lp of L.parts) {
      if (!lp.wheels.length) continue;
      if (lp.wheels[lp.wheels.length - 1] < wheelCap) {
        keep = Math.max(keep, lp.wheels[lp.wheels.length - 1] + 1);
        continue;
      }
      lp.wheels.length = 0;
      lp.collider = collider++;
    }
    L.wheels.length = keep;
  }
  let wz0 = Infinity, wz1 = -Infinity;
  for (const w of L.wheels) if (w.style) (wz0 = Math.min(wz0, w.pos.z)), (wz1 = Math.max(wz1, w.pos.z));
  const span = wz1 - wz0;
  let steer = 0;
  for (const w of L.wheels) {
    if (w.style && span > 0.6 && w.pos.z >= wz1 - span * 0.4) {
      w.steer = 1;
      steer++;
    } else w.handbrake = true;
  }
  L.skidSteer = steer === 0;
  return L;
}

/** The player physics of a layout (PlayerVehicle's generated-vehicle path). Mutated in place as parts fall off. */
export interface JunkDef extends GenPhysicsDef {
  wheels: { steer: number; drive: number; handbrake: boolean; radius: number }[];
  comZ: number;
}

export function physicsDef(L: JunkLayout, out?: JunkDef): JunkDef {
  const mass = Math.max(150, L.mass);
  const tons = mass / 1000;
  const r0 = L.wheels[0]?.radius ?? 0.35;
  const torquePerT = JUNK.baseTorquePerT + L.torque / tons;
  const topKmh = Math.min(330, JUNK.baseTopKmh + L.topKmh);
  let grip = 0, n = 0;
  for (const w of L.wheels) (grip += w.grip), n++;
  grip = n ? grip / n : 1;
  const len = Math.max(1, L.max.z - L.min.z), height = Math.max(0.5, L.max.y);
  let rest = 0.3;
  for (const w of L.wheels) rest = Math.max(rest, Math.min(0.9, 0.18 + w.radius * 0.25));
  const d: JunkDef = out ?? ({} as JunkDef);
  d.mass = mass;
  d.hp = Math.max(120, mass / 12);
  d.axles = [{ radius: r0, drive: 1, steer: 1 }, { radius: r0, drive: 1, steer: 0 }];
  d.engine = { torquePerT, redline: 6200, finalDrive: 4, topKmh, drag: autoDrag(torquePerT, 6200, topKmh) * Math.max(0.6, Math.min(2, (L.max.x - L.min.x) * height / 3)), brake: 1 };
  d.handling = { gripF: 1.05 * grip, gripR: 1.1 * grip, sideF: 1, sideR: 1, comH: Math.max(0.2, L.com.y), steerMax: 0.58, stiffness: Math.max(0.6, Math.min(1.4, 1.1 - tons * 0.04)), damping: 1.1, rollAssist: 1, rest, travel: rest * 0.75 };
  d.body = { length: len, height };
  d.wheels = L.wheels.map((w) => ({ steer: w.steer, drive: w.drive, handbrake: w.handbrake, radius: w.radius }));
  d.comZ = L.com.z;
  return d;
}

export interface JunkStats {
  parts: number;
  dropped: number;
  mass: number;
  thrustKN: number;
  /** thrust / weight */
  tw: number;
  topKmh: number;
  grip: number;
  wheels: number;
  bolts: number;
}

export function junkStats(b: JunkBuild, cap = JUNK.maxParts): JunkStats {
  const L = layout(b, cap);
  let top = 0;
  try {
    top = predictTopSpeed(resolveParamsDef(physicsDef(L), 'suv', 1)) * 3.6;
  } catch {
    top = 0;
  }
  let grip = 0;
  for (const w of L.wheels) grip += w.grip;
  let bolts = 0;
  for (const p of L.parts) bolts += p.placed.def.bolt;
  const thrustKN = (L.thrust * JUNK.thrustScale) / 1000;
  return {
    parts: L.parts.length, dropped: L.dropped, mass: Math.round(L.mass), thrustKN, tw: L.mass > 0 ? (L.thrust * JUNK.thrustScale) / (L.mass * 9.81) : 0,
    topKmh: Math.round(top + (L.thrust > 0 ? Math.sqrt(L.thrust / Math.max(1, L.mass)) * 40 : 0)), grip: L.wheels.length ? grip / L.wheels.length : 0, wheels: L.wheels.length, bolts: Math.round(bolts / 1000),
  };
}
