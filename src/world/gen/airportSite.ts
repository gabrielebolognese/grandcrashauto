import { Rng } from '../../core/rng';
import type { AirportData, AirportKind, RunwayData, StandData, StandType, Vec3 } from '../types';
import { Facade, Mat } from './model';
import type { AirportModel, SiteFrame, SiteProfile } from './airport';
import { len2 } from '../../core/math';

/** Ground height of a site frame at u (m along the runway axis from the pad centre). PURE. */
export function profileY(elevation: number, prof: SiteProfile | undefined | null, u: number): number {
  if (!prof) return elevation;
  const c = u < prof.uLo ? prof.uLo : u > prof.uHi ? prof.uHi : u;
  return elevation + prof.slope * (c - (prof.uLo + prof.uHi) / 2);
}

/**
 * S02 · Airport sites anywhere (PURE, worker-safe, ABSOLUTE coordinates): `generateAirportSite(kind, ax, az, yaw,
 * elevation, seed)` lays out a whole airport of one of the seven kinds around (ax, az): runway(s) with full paint,
 * lights (edge / threshold / approach / PAPI / taxiway), taxiways with hold-short bars, apron, stands for every plane
 * type it parks (always viper + hammerhead + wraith), terminal / hangars / jet shelters / tower (instanced BoxParts +
 * arches), fence, car park, gate, apron vehicles. The layout is built in a SITE FRAME (x' along the runway A→B, z'
 * across, landside toward +z') and rotated into the world: yaw = runway heading (direction A→B, CLAUDE.md yaw).
 * The home airport west of the city keeps its own generator (airport.ts).
 */

const RWY = 0x3b3d43, SHOULDER = 0x55575d, TAXI = 0x45474d, WHITE = 0xf4f2ec, YELLOW = 0xf2c84b, RED = 0xe8483f;

/** 7-segment digits: a b c d e f g */
const SEG: Record<string, string> = { '0': 'abcdef', '1': 'bc', '2': 'abged', '3': 'abgcd', '4': 'fgbc', '5': 'afgcd', '6': 'afgedc', '7': 'abc', '8': 'abcdefg', '9': 'abcdfg' };

/** Stand box size (m) per parked type. */
export const STAND_BOX: Record<StandType, [number, number]> = {
  prop: [16, 18], bizjet: [26, 26], airliner: [44, 44], jumbo: [78, 76], viper: [18, 22], hammerhead: [20, 24], wraith: [20, 22], heli: [24, 24],
};

/** Pad half sizes per kind (site frame): hl along the runway, hw across. */
export const SITE_SIZE: Record<AirportKind, { hl: number; hw: number; runway: number }> = {
  hub: { hl: 1800, hw: 350, runway: 3200 },
  regional: { hl: 900, hw: 215, runway: 1400 },
  desert: { hl: 1600, hw: 285, runway: 2800 },
  altiport: { hl: 545, hw: 150, runway: 900 },
  island: { hl: 1000, hw: 220, runway: 1600 },
  branch: { hl: 700, hw: 120, runway: 1200 },
  military: { hl: 1700, hw: 320, runway: 3000 },
};

/** Runways per kind (site frame): z' of the centreline, length, width. Shared with the pure lattice (airportsNear). */
export const RUNWAYS: Record<AirportKind, { z: number; len: number; w: number; x?: number }[]> = {
  hub: [{ z: -80, len: 3200, w: 60 }, { z: -280, len: 3200, w: 60 }],
  regional: [{ z: -110, len: 1400, w: 30 }],
  island: [{ z: -110, len: 1600, w: 30 }],
  branch: [{ z: -40, len: 1200, w: 40 }],
  desert: [{ z: -170, len: 2800, w: 45 }],
  military: [{ z: -200, len: 3000, w: 50 }],
  altiport: [{ z: 0, len: 900, w: 30, x: -75 }],
};

/** Sloped pads per kind: the altiport climbs +8 % from the cliff end (A, u = −525) to the apron (u ≥ 375). */
export const PROFILE: Partial<Record<AirportKind, SiteProfile>> = {
  altiport: { slope: 0.08, uLo: -525, uHi: 375 },
};

/** Car park centre per kind (site frame x', z'), shared with the places list. */
export const CAR_PARK: Record<AirportKind, [number, number]> = {
  hub: [160, 305], regional: [-150, 127], island: [-150, 127], branch: [150, 62], desert: [540, 215], military: [480, 230], altiport: [500, 122],
};

export const KIND_LABEL: Record<AirportKind, string> = {
  hub: 'International', regional: 'Regional', desert: 'Air Base', altiport: 'Altiport', island: 'Island Airstrip', branch: 'Branch Airstrip', military: 'Military Air Base',
};

/** Compass heading (deg, 0 = north = −Z, 90 = east) of a world yaw. */
export function headingOfYaw(yaw: number): number {
  const h = (Math.atan2(Math.sin(yaw), -Math.cos(yaw)) * 180) / Math.PI;
  return (h + 360) % 360;
}

function designator(yaw: number): string {
  let n = Math.round(headingOfYaw(yaw) / 10) % 36;
  if (n === 0) n = 36;
  return String(n).padStart(2, '0');
}

class SiteBuilder {
  readonly m: AirportModel;
  readonly E: number;
  private readonly c: number;
  private readonly s: number;
  private readonly th: number;
  readonly prof: SiteProfile | null;
  stands: StandData[] = [];
  runways: RunwayData[] = [];
  helipads: { p: Vec3; yaw: number }[] = [];
  private partSeed: number;

  constructor(readonly ax: number, readonly az: number, readonly yaw: number, elevation: number, readonly rng: Rng, frame: SiteFrame) {
    this.E = elevation;
    this.prof = frame.prof ?? null;
    this.th = yaw - Math.PI / 2; // site +x' = runway direction
    this.c = Math.cos(this.th);
    this.s = Math.sin(this.th);
    this.partSeed = rng.next();
    this.m = {
      data: null as unknown as AirportData, paved: [], decals: [], solids: [], cylinders: [], parts: [], lights: [], islands: [], fence: [], arches: [],
      frame, vehicles: [], lots: [],
    };
  }

  X(x: number, z: number): number {
    return this.ax + x * this.c + z * this.s;
  }
  Z(x: number, z: number): number {
    return this.az - x * this.s + z * this.c;
  }
  v3(x: number, dy: number, z: number): Vec3 {
    return { x: this.X(x, z), y: this.yAt(x) + dy, z: this.Z(x, z) };
  }
  /** Ground height at site x' (the runway profile; flat unless the kind is sloped). */
  yAt(x: number): number {
    return profileY(this.E, this.prof, x);
  }
  /** World yaw of a site-frame yaw. */
  W(yawL: number): number {
    return yawL + this.th;
  }

  rect(cx: number, cz: number, dx: number, dz: number, hl: number, hw: number, col: number, mat: number, dy: number, surf: 'asphalt' | 'concrete'): void {
    const y0 = this.yAt(cx - dx * hl) + dy, y1 = this.yAt(cx + dx * hl) + dy;
    this.m.paved.push({ cx: this.X(cx, cz), cz: this.Z(cx, cz), dx: dx * this.c + dz * this.s, dz: -dx * this.s + dz * this.c, hl, hw, col, mat, y: y0, y1: y1 !== y0 ? y1 : undefined, surf });
  }
  /** Axis-aligned (site frame) paved rectangle. */
  box2(x0: number, x1: number, z0: number, z1: number, col: number, mat: number, dy: number, surf: 'asphalt' | 'concrete'): void {
    this.rect((x0 + x1) / 2, (z0 + z1) / 2, 1, 0, (x1 - x0) / 2, (z1 - z0) / 2, col, mat, dy, surf);
  }
  dec(cx: number, cz: number, dx: number, dz: number, hl: number, hw: number, col: number, dy = 0.05, mat: number = Mat.Paint): void {
    const y0 = this.yAt(cx - dx * hl) + dy, y1 = this.yAt(cx + dx * hl) + dy;
    this.m.decals.push({ cx: this.X(cx, cz), cz: this.Z(cx, cz), dx: dx * this.c + dz * this.s, dz: -dx * this.s + dz * this.c, hl, hw, y: y0, y1: y1 !== y0 ? y1 : undefined, col, mat });
  }
  light(x: number, z: number, col: number, size = 1, dy = 0.35): void {
    this.m.lights.push({ x: this.X(x, z), y: this.yAt(x) + dy, z: this.Z(x, z), col, size });
  }
  solid(cx: number, dy: number, cz: number, w: number, h: number, d: number, yawL: number, col: number, mat: number, collide: boolean): void {
    this.m.solids.push({ cx: this.X(cx, cz), cy: this.yAt(cx) + dy, cz: this.Z(cx, cz), w, h, d, yaw: this.W(yawL), col, mat, collide });
  }
  cyl(cx: number, dy: number, cz: number, r: number, h: number, col: number, mat: number, segs: number, collide: boolean): void {
    this.m.cylinders.push({ cx: this.X(cx, cz), cy: this.yAt(cx) + dy, cz: this.Z(cx, cz), r, h, col, mat, segs, collide });
  }
  part(cx: number, cz: number, dy: number, w: number, h: number, d: number, style: number, color: number, accent: number, floorH = 4, groundH = 0, lit = 0.5, yawL = 0): void {
    this.m.parts.push({ cx: this.X(cx, cz), cz: this.Z(cx, cz), y: this.yAt(cx) + dy, w, h, d, yaw: this.W(yawL), style, color, accent, seed: this.partSeed + this.m.parts.length * 0.01, floorH, baseOff: 0, groundH, lit, tower: true });
  }
  lot(cx: number, cz: number, w: number, h: number, d: number, yawL = 0, glass = false): void {
    this.m.lots!.push({ x: this.X(cx, cz), y: this.yAt(cx), z: this.Z(cx, cz), w, h, d, yaw: this.W(yawL), glass });
  }
  arch(cx: number, cz: number, w: number, d: number, dy: number, h: number, col: number, yawL = 0, open = false): void {
    this.m.arches.push({ cx: this.X(cx, cz), cz: this.Z(cx, cz), w, d, y: this.yAt(cx) + dy, h, col, yaw: this.W(yawL), open });
  }
  fenceSeg(x0: number, z0: number, x1: number, z1: number): void {
    this.m.fence.push([this.X(x0, z0), this.Z(x0, z0), this.X(x1, z1), this.Z(x1, z1), this.yAt(x0), this.yAt(x1)]);
  }
  vehicle(kind: 'fuelTruck' | 'baggageCart' | 'windsock', x: number, z: number, yawL: number, dy = 0.03): void {
    this.m.vehicles!.push({ kind, x: this.X(x, z), y: this.yAt(x) + dy, z: this.Z(x, z), yaw: this.W(yawL) });
  }
  /** Fuel tank (instanced + destructible at runtime: the fuel-farm chain). */
  tank(x: number, z: number, r: number, h: number): void {
    (this.m.tanks ??= []).push({ x: this.X(x, z), y: this.yAt(x), z: this.Z(x, z), r, h });
  }
  fixture(x: number, z: number): void {
    this.solid(x, 0, z, 0.3, 0.32, 0.3, 0, 0xdedad2, Mat.Metal, false);
  }

  /** Digits painted on the ground: (ox, oz) centre, (vx, vz) = glyph up (site frame). */
  paintText(text: string, ox: number, oz: number, vx: number, vz: number, H: number, Wd: number, stroke: number): void {
    const ux = -vz, uz = vx;
    const gap = Wd * 0.45;
    const total = text.length * Wd + (text.length - 1) * gap;
    for (let k = 0; k < text.length; k++) {
      const segs = SEG[text[k]];
      if (!segs) continue;
      const cu = -total / 2 + Wd / 2 + k * (Wd + gap);
      const bar = (u0: number, v0: number, u1: number, v1: number) => {
        const axp = ox + ux * (cu + u0) + vx * v0, azp = oz + uz * (cu + u0) + vz * v0;
        const bxp = ox + ux * (cu + u1) + vx * v1, bzp = oz + uz * (cu + u1) + vz * v1;
        const dx = bxp - axp, dz = bzp - azp, l = len2(dx, dz);
        this.dec((axp + bxp) / 2, (azp + bzp) / 2, dx / l, dz / l, l / 2 + stroke / 2, stroke / 2, WHITE, 0.055);
      };
      const hw = Wd / 2 - stroke / 2, hh = H / 2 - stroke / 2;
      if (segs.includes('a')) bar(-hw, hh, hw, hh);
      if (segs.includes('g')) bar(-hw, 0, hw, 0);
      if (segs.includes('d')) bar(-hw, -hh, hw, -hh);
      if (segs.includes('b')) bar(hw, hh, hw, 0);
      if (segs.includes('c')) bar(hw, 0, hw, -hh);
      if (segs.includes('f')) bar(-hw, hh, -hw, 0);
      if (segs.includes('e')) bar(-hw, 0, -hw, -hh);
    }
  }

  /** Runway along x' at z' = rz from x0 to x1 (end A = x0, end B = x1), full paint + lights. */
  runway(id: string, rz: number, x0: number, x1: number, rw: number, approach: number, light = true): RunwayData {
    const rcx = (x0 + x1) / 2, rhl = (x1 - x0) / 2;
    this.rect(rcx, rz, 1, 0, rhl + (this.prof ? 0 : 40), rw / 2 + 7.5, SHOULDER, Mat.Asphalt, 0.02, 'asphalt');
    this.rect(rcx, rz, 1, 0, rhl, rw / 2, RWY, Mat.Asphalt, 0.03, 'asphalt');
    for (let x = x0; x < x1 - 1; x += 50) for (const s of [-1, 1]) this.dec(x + 25, rz + s * (rw / 2 - 1), 1, 0, 25, 0.45, WHITE);
    for (let x = x0 + 140; x < x1 - 170; x += 50) this.dec(x + 15, rz, 1, 0, 15, 0.45, WHITE);
    const desA = designator(this.yaw), desB = designator(this.yaw + Math.PI);
    const keys = Math.max(3, Math.floor((rw / 2 - 3) / 3.4));
    const end = (tx: number, inward: number, desig: string) => {
      for (let k = 0; k < keys; k++) for (const s of [-1, 1]) this.dec(tx + inward * 21, rz + s * (3.2 + k * 3.4), 1, 0, 15, 0.9, WHITE);
      this.paintText(desig, tx + inward * 60, rz, inward, 0, 18, 6, 1.2);
      if (rhl > 600) {
        for (const s of [-1, 1]) this.dec(tx + inward * 322, rz + s * Math.min(9.5, rw / 4), 1, 0, 22.5, Math.min(4.5, rw / 10), WHITE);
        for (const [d, n] of [[150, 3], [450, 2], [600, 2], [750, 1]] as [number, number][])
          for (let k = 0; k < n; k++) for (const s of [-1, 1]) this.dec(tx + inward * (d + 11), rz + s * (5 + k * 3.2), 1, 0, 11, 0.9, WHITE);
      }
      if (!light) return;
      for (let z = rz - rw / 2; z <= rz + rw / 2 + 0.1; z += 3) {
        this.light(tx, z, 0x40ff70, 1.2);
        this.light(tx - inward * 2, z, 0xff3030, 1.0);
      }
      for (let d = 30; d <= approach; d += 30) {
        const x = tx - inward * d;
        for (const o of [-8, -4, 0, 4, 8]) {
          this.light(x, rz + o, 0xfff2c8, 1.1, 1.2);
          this.fixture(x, rz + o);
        }
      }
      const leftSign = -inward; // landing toward +x': left = −z' … (site frame is mirrored vs. the world? no: z' = right of x')
      for (let k = 0; k < 4; k++) {
        const z = rz + leftSign * (rw / 2 + 12 + k * 9);
        this.light(tx + inward * 300, z, k < 2 ? 0xff3a2a : 0xffffff, 1.6, 0.9);
        this.solid(tx + inward * 300, 0, z, 1.4, 0.8, 1.2, 0, 0xe8e0d0, Mat.Metal, false);
      }
    };
    end(x0, 1, desA);
    end(x1, -1, desB);
    if (light) for (let x = x0; x <= x1 + 0.1; x += 60) for (const s of [-1, 1]) this.light(x, rz + s * (rw / 2 + 1.5), 0xfff4dc, 1);
    const r: RunwayData = { id, a: this.v3(x0, 0.03, rz), b: this.v3(x1, 0.03, rz), width: rw, designatorA: desA, designatorB: desB };
    this.runways.push(r);
    return r;
  }

  taxi(x0: number, z0: number, x1: number, z1: number, tw = 23, lights = true): void {
    const dx = x1 - x0, dz = z1 - z0, l = len2(dx, dz);
    if (l < 1) return;
    const ux = dx / l, uz = dz / l;
    this.rect((x0 + x1) / 2, (z0 + z1) / 2, ux, uz, l / 2, tw / 2, TAXI, Mat.Asphalt, 0.025, 'asphalt');
    for (let t = 0; t < l; t += 20) {
      const a = t, b = Math.min(l, t + 20);
      const mx = x0 + (ux * (a + b)) / 2, mz = z0 + (uz * (a + b)) / 2;
      this.dec(mx, mz, ux, uz, (b - a) / 2, 0.09, YELLOW, 0.045);
      for (const s of [-1, 1]) this.dec(mx - uz * s * (tw / 2 - 0.6), mz + ux * s * (tw / 2 - 0.6), ux, uz, (b - a) / 2, 0.1, YELLOW, 0.045);
    }
    if (lights) for (let t = 15; t < l; t += 30) for (const s of [-1, 1]) this.light(x0 + ux * t - uz * s * (tw / 2 + 1), z0 + uz * t + ux * s * (tw / 2 + 1), 0x3a6bff, 0.8, 0.3);
  }

  holdShort(x: number, z: number, ux: number, uz: number, tw = 23): void {
    for (let k = 0; k < 4; k++) {
      const off = (k - 1.5) * 0.9;
      const cx = x + ux * off, cz = z + uz * off;
      if (k < 2) this.dec(cx, cz, -uz, ux, tw / 2 - 0.5, 0.15, YELLOW, 0.05);
      else for (let o = -tw / 2 + 1; o < tw / 2 - 1; o += 3) this.dec(cx - uz * (o + 0.9), cz + ux * (o + 0.9), -uz, ux, 0.9, 0.15, YELLOW, 0.05);
    }
    for (const s of [-1, 1]) this.light(x - uz * s * (tw / 2 + 1.5), z + ux * s * (tw / 2 + 1.5), 0xffd040, 1.2, 0.5);
  }

  /** Stub from a parallel taxiway at z' = tz to the runway edge at z' = rz (± rw/2), with a hold-short bar. */
  connector(x: number, tz: number, rz: number, rw: number, tw = 23): void {
    const dir = Math.sign(rz - tz);
    const zEnd = rz - dir * (rw / 2 - 2);
    this.taxi(x, tz, x, zEnd, tw, false);
    this.holdShort(x, rz - dir * (rw / 2 + 30), 0, -dir, tw);
  }

  /** A painted stand box + lead-in + stop bar; noses toward `yawL` (site frame; 0 = +z'). */
  stand(type: StandType, x: number, z: number, yawL: number, label: string, leadFromZ: number | null): StandData {
    const [bw, bd] = STAND_BOX[type];
    const fz = Math.cos(yawL) >= 0 ? 1 : -1; // nose toward ±z'
    const box = (x0: number, x1: number, z0: number, z1: number) => {
      this.dec((x0 + x1) / 2, z0, 1, 0, (x1 - x0) / 2, 0.15, WHITE);
      this.dec((x0 + x1) / 2, z1, 1, 0, (x1 - x0) / 2, 0.15, WHITE);
      this.dec(x0, (z0 + z1) / 2, 0, 1, (z1 - z0) / 2, 0.15, WHITE);
      this.dec(x1, (z0 + z1) / 2, 0, 1, (z1 - z0) / 2, 0.15, WHITE);
    };
    if (type === 'heli') {
      // helipad: painted circle + H
      const R = bw / 2 - 1;
      for (let k = 0; k < 24; k++) {
        const a0 = (k / 24) * Math.PI * 2, a1 = ((k + 1) / 24) * Math.PI * 2;
        const xa = x + Math.cos(a0) * R, za = z + Math.sin(a0) * R, xb = x + Math.cos(a1) * R, zb = z + Math.sin(a1) * R;
        const l = len2(xb - xa, zb - za);
        this.dec((xa + xb) / 2, (za + zb) / 2, (xb - xa) / l, (zb - za) / l, l / 2 + 0.1, 0.3, k % 2 ? WHITE : YELLOW);
      }
      this.dec(x - 3, z, 0, 1, 4.5, 0.6, WHITE);
      this.dec(x + 3, z, 0, 1, 4.5, 0.6, WHITE);
      this.dec(x, z, 1, 0, 3, 0.6, WHITE);
      for (let k = 0; k < 8; k++) this.light(x + Math.cos((k / 8) * Math.PI * 2) * (R + 0.8), z + Math.sin((k / 8) * Math.PI * 2) * (R + 0.8), 0x9cff7a, 0.9, 0.25);
      const p = this.v3(x, 0.03, z);
      this.helipads.push({ p, yaw: this.W(yawL) });
      const st: StandData = { id: this.stands.length, type, p, yaw: this.W(yawL) };
      this.stands.push(st);
      return st;
    }
    box(x - bw / 2, x + bw / 2, z - bd / 2, z + bd / 2);
    if (leadFromZ !== null) this.dec(x, (leadFromZ + z) / 2, 0, 1, Math.abs(z - leadFromZ) / 2, 0.12, YELLOW);
    this.dec(x, z + fz * bd * 0.42, 1, 0, Math.min(6, bw / 4), 0.3, YELLOW);
    if (label) this.paintText(label, x, z - fz * (bd / 2 - 5), 0, fz, 6, 2.4, 0.5);
    const st: StandData = { id: this.stands.length, type, p: this.v3(x, 0.03, z), yaw: this.W(yawL) };
    this.stands.push(st);
    return st;
  }

  /** Hardened jet shelter (open toward the nose side) over a jet stand. */
  shelter(x: number, z: number, yawL: number, w = 24, d = 30): void {
    const col = 0xb7b1a4;
    this.arch(x, z, w, d, 0, 9.5, col, yawL, true);
    // side walls + back wall colliders (the open front lets the jet roll out)
    const c = Math.cos(yawL), s = Math.sin(yawL);
    for (const sx of [-1, 1]) {
      const lx = sx * (w / 2 - 0.6);
      this.solid(x + lx * c, 0, z - lx * s, 1.2, 4.5, d, yawL, -1, Mat.Concrete, true);
    }
    const bz = -d / 2 + 0.6;
    this.solid(x + bz * s, 0, z + bz * c, w, 9, 1.2, yawL, -1, Mat.Concrete, true);
    // blast deflector + yellow-black hazard band at the mouth
    const fzz = d / 2 + 2;
    this.dec(x + fzz * s, z + fzz * c, c, -s, w / 2, 0.5, YELLOW, 0.05);
  }

  /** Hangar: walls (instanced facade) + barrel roof + door; door faces yawL (site frame). */
  hangar(x: number, z: number, w: number, d: number, h: number, yawL: number, wall: number): void {
    this.part(x, z, 0, w, h, d, Facade.Apartment, wall, 0x5cc8d6, 7, 0, 0.3, yawL);
    this.arch(x, z, w + 0.4, d + 0.4, h, h * 0.62, 0xb8c4c9, yawL);
    const c = Math.cos(yawL), s = Math.sin(yawL);
    const fz = d / 2 + 0.12;
    this.solid(x + fz * s, 0, z + fz * c, w * 0.8, h * 0.9, 0.3, yawL, 0x8d969c, Mat.Metal, false);
    this.lot(x, z, w, h + h * 0.62, d, yawL);
  }

  /** Control tower (shaft + cab + mast + beacon). */
  tower(x: number, z: number, hShaft: number): void {
    this.cyl(x, 0, z, 3.4, hShaft, 0xf2ece2, Mat.Concrete, 16, true);
    this.cyl(x, hShaft - 6, z, 5, 2, 0x5cc8d6, Mat.Concrete, 16, false);
    this.part(x, z, hShaft, 11, 5, 11, Facade.Glass, 0x3f7a99, 0xff7a6b, 5, 0, 0.9);
    this.part(x, z, hShaft + 5, 12.5, 1, 12.5, Facade.Solid, 0xf4efe6, 0xffffff);
    this.part(x, z, hShaft + 6, 0.5, 8, 0.5, Facade.Solid, 0xdddddd, 0xff3030);
    this.light(x, z, 0xff3030, 2.2, hShaft + 14.5);
    this.lot(x, z, 12, hShaft + 6, 12);
  }

  /** Perimeter fence (inset `inset` m) with a gap around x' = gx on the +z' side. */
  perimeter(hl: number, hw: number, inset: number, gx: number, gap = 18): void {
    const x0 = -hl + inset, x1 = hl - inset, z0 = -hw + inset, z1 = hw - inset;
    this.fenceSeg(x0, z0, x1, z0);
    this.fenceSeg(x0, z0, x0, z1);
    this.fenceSeg(x1, z0, x1, z1);
    this.fenceSeg(x0, z1, gx - gap, z1);
    this.fenceSeg(gx + gap, z1, x1, z1);
  }

  windsock(x: number, z: number): void {
    this.vehicle('windsock', x, z, 0, 0);
    this.light(x, z, 0xff3030, 1.1, 6.2);
  }

  /** Car park (lines) with a road from it to the gate on the +z' edge. */
  landside(cpx0: number, cpx1: number, cpz0: number, cpz1: number, gx: number, hw: number): void {
    this.box2(cpx0, cpx1, cpz0, cpz1, 0x55585f, Mat.Asphalt, 0.02, 'asphalt');
    for (let x = cpx0 + 6; x < cpx1 - 4; x += 30) for (let z = cpz0 + 4; z < cpz1 - 4; z += 2.7) this.dec(x, z, 1, 0, 2.6, 0.06, WHITE, 0.045);
    // access road to the gate
    this.box2(gx - 4.5, gx + 4.5, cpz1, hw, 0x4a4d57, Mat.Asphalt, 0.021, 'asphalt');
    for (let z = cpz1 + 2; z < hw - 4; z += 10) this.dec(gx, z + 2.5, 0, 1, 2.5, 0.08, YELLOW, 0.045);
    // gate: two posts + a red/white barrier arm
    for (const s of [-1, 1]) this.solid(gx + s * 6, 0, hw - 14, 0.5, 1.4, 0.5, 0, 0xe8e2d8, Mat.Concrete, true);
    for (let k = 0; k < 5; k++) this.solid(gx - 4.5 + k * 1.9 + 0.95, 1.1, hw - 14, 1.9, 0.14, 0.14, 0, k % 2 ? WHITE : RED, Mat.Metal, false);
  }
}

/** Every airport parks all three fighter jets. */
const JETS: StandType[] = ['viper', 'hammerhead', 'wraith'];

/** S09-b · the military perimeter fence (site frame: inset from SITE_SIZE.military, the gate gap ± gap at x' gateX on
 * the +z' side), drawn and broken by src/features/bases/fence.ts instead of the airport mesh. */
export const MIL_FENCE = { inset: 12, gateX: 400, gap: 18 };

/** S09 · military bases: the arched hangars (site frame centres; door toward −z'), drawn by src/features/bases. */
export const MIL_HANGARS: readonly { x: number; z: number }[] = [{ x: -1450, z: 150 }, { x: -1300, z: 150 }, { x: -1150, z: 150 }];
/** Hangar size: width along x', depth along z', wall height, arch rise (m). */
export const MIL_HANGAR = { w: 56, d: 44, wallH: 6, rise: 11 };

/**
 * Generate one airport site. ax, az = pad centre (ABSOLUTE); yaw = runway heading A→B; elevation = ground level.
 * Same inputs → same model (pure).
 */
export function generateAirportSite(kind: AirportKind, ax: number, az: number, yaw: number, elevation: number, seed: number, meta?: { id?: string; name?: string }): AirportModel {
  const size = SITE_SIZE[kind];
  const frame: SiteFrame = { ax, az, yaw, hl: size.hl, hw: size.hw, elevation, prof: PROFILE[kind] };
  const rng = Rng.from(seed, 0x5a02, Math.round(ax), Math.round(az));
  const b = new SiteBuilder(ax, az, yaw, elevation, rng, frame);
  const L = size.runway;
  let terminal: Vec3 = b.v3(0, 0, 0), tower: Vec3 = b.v3(0, 0, 0);
  let carPark = { x: 0, z: 0 };
  let gateX = 0;
  const glass = 0x5b86b5;
  const accent = [0xff7a6b, 0x5cc8d6, 0xb8a6e8, 0xffb38a][rng.int(0, 3)];

  if (kind === 'hub') {
    // two parallel runways, a taxiway between them and one along the apron
    b.runway('north', -80, -L / 2, L / 2, 60, 240);
    b.runway('south', -280, -L / 2, L / 2, 60, 240);
    b.taxi(-L / 2 + 40, -180, L / 2 - 40, -180);
    b.taxi(-L / 2 + 40, 0, L / 2 - 40, 0);
    for (const x of [-L / 2 + 40, -800, 0, 800, L / 2 - 40]) {
      b.connector(x, -180, -280, 60);
      b.connector(x, -180, -80, 60);
    }
    for (const x of [-L / 2 + 100, -650, 650, L / 2 - 100]) b.connector(x, 0, -80, 60);
    // apron
    b.box2(-780, 780, 12, 192, 0xa9aaa6, Mat.Concrete, 0.03, 'concrete');
    for (let x = -780; x < 780; x += 25) b.dec(x + 12.5, 12.4, 1, 0, 12.5, 0.12, YELLOW, 0.05);
    // stands: 2 jumbos, 3 airliners, 1 bizjet at the terminal; 3 jets in shelters; 2 helipads
    const big: [StandType, number, number][] = [['jumbo', -580, 118], ['jumbo', -480, 118], ['airliner', -370, 138], ['airliner', -310, 138], ['airliner', -250, 138], ['bizjet', -185, 152]];
    big.forEach(([t, x, z], i) => b.stand(t, x, z, 0, String(i + 1), 12));
    JETS.forEach((t, i) => {
      const x = 380 + i * 48;
      b.stand(t, x, 120, Math.PI, '', null);
      b.shelter(x, 120, Math.PI);
    });
    b.stand('heli', 600, 150, 0, '', null);
    b.stand('heli', 640, 150, 0, '', null);
    // terminal + central hall + canopy + sign
    const T = { x0: -640, x1: -120, z0: 200, z1: 248 };
    const tcx = (T.x0 + T.x1) / 2, tcz = (T.z0 + T.z1) / 2;
    b.part(tcx, tcz, 0, T.x1 - T.x0, 14, T.z1 - T.z0, Facade.Glass, glass, accent, 4.5, 0, 0.6);
    b.part(tcx, tcz, 14, T.x1 - T.x0 + 2, 1.2, T.z1 - T.z0 + 2, Facade.Solid, 0xf4efe6, 0xffffff);
    b.part(tcx, tcz + 2, 0, 86, 23, 42, Facade.Deco, 0xf6efe6, accent, 4.5, 5, 0.6);
    b.part(tcx, tcz + 2, 23, 64, 2.5, 32, Facade.Solid, accent, accent);
    b.part(tcx, T.z1 + 0.8, 15.5, 50, 4, 1.2, Facade.Neon, accent, accent, 3);
    b.lot(tcx, tcz, T.x1 - T.x0, 15.2, T.z1 - T.z0, 0, true);
    b.lot(tcx, tcz + 2, 86, 25.5, 42);
    // jet bridges (rotunda + corridor at door height) to the jumbo / airliner stands
    for (const [x, zn] of [[-580, 160], [-480, 160], [-370, 162], [-310, 162], [-250, 162]] as [number, number][]) {
      const sx = x - 8;
      const len = T.z0 - 4 - zn;
      b.part(sx, T.z0 - 4 - len / 2, 3.6, 3.2, 3.0, len, Facade.Solid, 0xd9dcdf, 0x5cc8d6, 3, 0, 0);
      b.cyl(sx, 0, T.z0 - 4, 2.6, 7.2, 0xd9dcdf, Mat.Concrete, 14, true);
      b.solid(sx, 0, zn + len * 0.2, 0.8, 3.6, 0.8, 0, 0x8a8f94, Mat.Metal, true);
    }
    b.tower(-40, 236, 38);
    tower = b.v3(-40, 0, 236);
    terminal = b.v3(tcx, 0, tcz);
    // hangars at the west end, doors toward the taxiway
    b.box2(-1340, -900, 14, 60, 0xa9aaa6, Mat.Concrete, 0.029, 'concrete');
    for (const hx of [-1250, -1010]) b.hangar(hx, 125, 200, 120, 16, Math.PI, 0xe9e4da);
    // fuel farm at the west end of the apron, next to the jumbos: a crash here walks a fire chain down the stands
    for (let k = 0; k < 4; k++) b.tank(-690 + (k & 1) * 26, 148 + (k >> 1) * 28, 9, 11);
    b.dec(-677, 128, 1, 0, 26, 0.3, YELLOW);
    for (const [fx, fz] of [[-640, 118], [-640, 150]]) b.vehicle('fuelTruck', fx, fz, rng.range(-0.2, 0.2));
    // landside: frontage road + car park + gate
    b.box2(-700, 300, 262, 276, 0x4a4d57, Mat.Asphalt, 0.02, 'asphalt');
    for (let x = -700; x < 300; x += 10) b.dec(x + 5, 269, 1, 0, 5, 0.07, YELLOW, 0.045);
    gateX = 200;
    b.landside(140, 300, 280, 330, gateX, size.hw);
    carPark = { x: 160, z: 305 };
    // apron vehicles
    for (const [x, z] of [[-540, 175], [-345, 185], [-210, 180], [430, 160]]) b.vehicle('fuelTruck', x, z, Math.PI / 2 + rng.range(-0.3, 0.3));
    for (let k = 0; k < 10; k++) b.vehicle('baggageCart', -600 + k * 46 + rng.range(-4, 4), 186 + rng.range(-3, 3), rng.range(0, Math.PI * 2));
    b.windsock(-L / 2 + 280, -150);
    b.windsock(L / 2 - 280, -210);
    for (let x = -760; x < 780; x += 110) b.light(x, 196, 0xffe6b0, 1.4, 14);
    b.perimeter(size.hl, size.hw, 12, gateX);
  } else if (kind === 'regional' || kind === 'island' || kind === 'branch') {
    const rz = kind === 'branch' ? -40 : -110, rw = kind === 'branch' ? 40 : 30;
    const tz = kind === 'branch' ? 12 : -45;
    b.runway('main', rz, -L / 2, L / 2, rw, kind === 'branch' ? 0 : 180);
    b.taxi(-L / 2 + 50, tz, 320, tz, 18);
    for (const x of [-L / 2 + 50, 0]) b.connector(x, tz, rz, rw, 18);
    b.connector(320, tz, rz, rw, 18);
    const az0 = tz + 10, az1 = az0 + (kind === 'branch' ? 80 : 100);
    b.box2(-240, 240, az0, az1, 0xa9aaa6, Mat.Concrete, 0.03, 'concrete');
    for (let x = -240; x < 240; x += 25) b.dec(x + 12.5, az0 + 0.4, 1, 0, 12.5, 0.12, YELLOW, 0.05);
    const civil: StandType[] = kind === 'island' ? ['bizjet', 'airliner'] : kind === 'branch' ? ['prop', 'airliner'] : ['prop', 'bizjet', 'airliner'];
    let x = -210;
    civil.forEach((t, i) => {
      const [bw, bd] = STAND_BOX[t];
      x += bw / 2;
      b.stand(t, x, az0 + 10 + bd / 2, 0, String(i + 1), az0);
      x += bw / 2 + 8;
    });
    JETS.forEach((t, i) => b.stand(t, 70 + i * 30, az0 + 18, 0, '', az0));
    // small terminal + tower + one hangar (the branch deck has only its apron, a shed and the windsock)
    const tz0 = az1 + 8;
    if (kind === 'branch') {
      b.part(180, az0 + 40, 0, 26, 5, 14, Facade.House, 0xd9c09a, 0x7a5a3a, 2.5, 0, 0.6);
      b.lot(180, az0 + 40, 26, 5, 14);
      terminal = b.v3(180, 0, az0 + 40);
      tower = terminal;
      gateX = 180;
      b.vehicle('fuelTruck', 120, az0 + 30, Math.PI / 2);
      b.windsock(-L / 2 + 160, rz + rw / 2 + 20);
      for (let xl = -230; xl < 240; xl += 120) b.light(xl, az1 - 2, 0xffe6b0, 1.3, 10);
    } else {
    b.part(-120, tz0 + 13, 0, 180, 9, 26, Facade.Glass, glass, accent, 4.5, 0, 0.6);
    b.part(-120, tz0 + 13, 9, 182, 1, 28, Facade.Solid, 0xf4efe6, 0xffffff);
    b.part(-120, tz0 + 26.6, 10, 36, 3, 1, Facade.Neon, accent, accent, 3);
    b.lot(-120, tz0 + 13, 180, 10, 26, 0, true);
    terminal = b.v3(-120, 0, tz0 + 13);
    b.tower(40, tz0 + 14, 18);
    tower = b.v3(40, 0, tz0 + 14);
    b.hangar(170, tz0 + 30, 80, 60, 12, Math.PI, 0xe9e4da);
    gateX = -60;
    const cz0 = tz0 + 34;
    b.landside(-170, -20, cz0, Math.min(size.hw - 20, cz0 + 50), gateX, size.hw);
    carPark = { x: -150, z: cz0 + 20 };
    b.vehicle('fuelTruck', -40, az0 + 70, Math.PI / 2 + rng.range(-0.3, 0.3));
    for (let k = 0; k < 4; k++) b.vehicle('baggageCart', -200 + k * 24, az1 - 6 + rng.range(-2, 2), rng.range(0, Math.PI * 2));
    b.windsock(-L / 2 + 200, rz + rw / 2 + 35);
    for (let xl = -230; xl < 240; xl += 120) b.light(xl, az1 - 2, 0xffe6b0, 1.3, 12);
    b.perimeter(size.hl, size.hw, 10, gateX);
    }
  } else if (kind === 'desert') {
    b.runway('main', -170, -L / 2, L / 2, 45, 240);
    b.taxi(-L / 2 + 40, -80, L / 2 - 40, -80);
    for (const x of [-L / 2 + 40, -600, 0, 600, L / 2 - 40]) b.connector(x, -80, -170, 45);
    b.box2(-640, 640, -68, 84, 0xc9bfa8, Mat.Concrete, 0.03, 'concrete');
    for (let x = -640; x < 640; x += 25) b.dec(x + 12.5, -67.6, 1, 0, 12.5, 0.12, YELLOW, 0.05);
    b.stand('airliner', -470, 10, 0, '1', -68);
    JETS.forEach((t, i) => {
      const x = 250 + i * 50;
      b.stand(t, x, 40, Math.PI, '', null);
      b.shelter(x, 40, Math.PI);
    });
    b.stand('heli', 520, 10, 0, '', null);
    // 4 hangars in a row, doors toward the apron
    for (let k = 0; k < 4; k++) b.hangar(-330 + k * 95, 140, 80, 62, 13, Math.PI, 0xe6d9bf);
    b.tower(470, 150, 26);
    tower = b.v3(470, 0, 150);
    b.part(560, 150, 0, 60, 7, 24, Facade.Solid, 0xe9dcc2, 0xc96a3a, 3.5, 0, 0.4);
    b.lot(560, 150, 60, 7, 24);
    terminal = b.v3(560, 0, 150);
    // fuel bladders + tanks
    for (let k = 0; k < 3; k++) b.tank(-560 + k * 20, 70, 7, 8);
    gateX = 600;
    b.landside(520, 640, 190, 250, gateX, size.hw);
    carPark = { x: 540, z: 215 };
    for (const [x, z] of [[-430, 60], [200, 70]]) b.vehicle('fuelTruck', x, z, Math.PI / 2 + rng.range(-0.3, 0.3));
    b.windsock(-L / 2 + 250, -120);
    b.windsock(L / 2 - 250, -230);
    for (let x = -600; x < 640; x += 140) b.light(x, 80, 0xffe6b0, 1.3, 12);
    b.perimeter(size.hl, size.hw, 12, gateX);
  } else if (kind === 'military') {
    b.runway('main', -200, -L / 2, L / 2, 50, 240);
    b.taxi(-L / 2 + 40, -110, L / 2 - 40, -110);
    for (const x of [-L / 2 + 40, -750, 0, 750, L / 2 - 40]) b.connector(x, -110, -200, 50);
    b.box2(-760, 760, -98, 70, 0xa3a59c, Mat.Concrete, 0.03, 'concrete');
    for (let x = -760; x < 760; x += 25) b.dec(x + 12.5, -97.6, 1, 0, 12.5, 0.12, YELLOW, 0.05);
    // 5 jets in hardened shelters + an alert jet on the apron (S09: 3 more jets inside the base's arched hangars)
    const SHELTERED: StandType[] = ['hammerhead', 'wraith', ...JETS];
    SHELTERED.forEach((t, i) => {
      const x = -680 + i * 60;
      b.stand(t, x, 120, Math.PI, '', null);
      b.shelter(x, 120, Math.PI, 26, 32);
    });
    b.stand('viper', -150, 20, Math.PI, '1', null);
    // S09 · the base's arched hangars (drawn + collapsed by src/features/bases): an apron west of the main one, a jet
    // parked inside each, nose out toward the taxiway
    b.box2(-1520, -760, -98, 128, 0xa3a59c, Mat.Concrete, 0.03, 'concrete');
    for (let x = -1520; x < -760; x += 25) b.dec(x + 12.5, -97.6, 1, 0, 12.5, 0.12, YELLOW, 0.05);
    MIL_HANGARS.forEach((h, i) => b.stand(JETS[i % 3], h.x, h.z - 4, Math.PI, '', null));
    // S09 · the tank park by the gate (the tanks are V04 fleet vehicles)
    b.box2(30, 330, 200, 300, 0x9c9d92, Mat.Concrete, 0.028, 'concrete');
    for (let x = 35; x < 330; x += 60) b.dec(x + 25, 250, 1, 0, 25, 0.15, YELLOW, 0.05);
    b.stand('heli', 300, 20, 0, '', null);
    b.stand('heli', 340, 20, 0, '', null);
    b.stand('airliner', 520, 10, 0, '9', -98); // a transport on the cargo ramp
    for (const hx of [-220, -60]) b.hangar(hx, 140, 120, 80, 15, Math.PI, 0xa9b0a0);
    b.tower(180, 150, 30);
    tower = b.v3(180, 0, 150);
    for (let k = 0; k < 3; k++) {
      b.part(330 + k * 70, 160, 0, 50, 8, 18, Facade.Solid, 0xc8c9b8, 0x6f7a5c, 4, 0, 0.5);
      b.lot(330 + k * 70, 160, 50, 8, 18);
    }
    terminal = b.v3(400, 0, 160);
    for (let k = 0; k < 4; k++) b.tank(620 + k * 20, 160, 7.5, 9);
    gateX = 400;
    b.landside(460, 600, 200, 260, gateX, size.hw);
    carPark = { x: 480, z: 230 };
    b.vehicle('fuelTruck', -500, 60, Math.PI / 2);
    b.vehicle('fuelTruck', -80, 50, Math.PI / 2);
    b.windsock(-L / 2 + 280, -150);
    b.windsock(L / 2 - 280, -250);
    for (let x = -740; x < 760; x += 130) b.light(x, 66, 0xffe6b0, 1.3, 12);
    // S09-b: the perimeter fence is the base's breakable one (src/features/bases/fence.ts, MIL_FENCE)
  } else {
    // altiport: a 900 m strip climbing +8 % from the cliff edge (A, x' −525) to a flat apron on the ledge (x' ≥ 375)
    const x0 = -525, x1 = 375;
    b.runway('main', 0, x0, x1, 30, 0);
    // runway-end safety: red edge lights + a low barrier strip where the ledge drops away
    for (let z = -22; z <= 22; z += 4) b.light(x0 - 16, z, 0xff2a2a, 1.4, 0.6);
    b.dec(x0 - 14, 0, 0, 1, 24, 0.6, RED, 0.06);
    b.box2(x1 - 10, size.hl, -70, 100, 0xa9aaa6, Mat.Concrete, 0.03, 'concrete');
    for (let x = x1; x < size.hl; x += 25) b.dec(x + 12.5, -69.6, 1, 0, 12.5, 0.12, YELLOW, 0.05);
    (['prop', 'bizjet'] as StandType[]).forEach((t, i) => b.stand(t, 400 + i * 42, 58, Math.PI, String(i + 1), null));
    JETS.forEach((t, i) => b.stand(t, 400 + i * 34, -38, 0, '', null));
    b.part(512, 84, 0, 30, 6, 16, Facade.House, 0xf0e2c8, 0xb04a3a, 3, 0, 0.6);
    b.part(512, 84, 6, 31, 0.8, 17, Facade.Solid, 0xb04a3a, 0xb04a3a);
    b.lot(512, 84, 30, 7, 16);
    terminal = b.v3(512, 0, 84);
    tower = terminal;
    gateX = 500;
    b.box2(462, 538, 104, 140, 0x55585f, Mat.Asphalt, 0.02, 'asphalt');
    b.box2(495.5, 504.5, 140, size.hw, 0x4a4d57, Mat.Asphalt, 0.021, 'asphalt');
    b.windsock(x1 - 60, 40);
    b.vehicle('fuelTruck', 470, 10, Math.PI / 2);
    for (let x = x1 + 10; x < size.hl; x += 60) b.light(x, 96, 0xffe6b0, 1.2, 9);
    // side fences only: the cliff end stays open
    b.fenceSeg(x0 + 40, -size.hw + 8, x1, -size.hw + 8);
    b.fenceSeg(x1, -size.hw + 8, size.hl - 8, -size.hw + 8);
    b.fenceSeg(size.hl - 8, -size.hw + 8, size.hl - 8, size.hw - 8);
  }

  const st = b.stands;
  const gx = b.X(gateX, size.hw), gz = b.Z(gateX, size.hw);
  void carPark;
  const cp = b.v3(CAR_PARK[kind][0], 0.02, CAR_PARK[kind][1]);
  // bounds: AABB of the pad
  const c = Math.abs(Math.cos(yaw)), s = Math.abs(Math.sin(yaw));
  const ex = size.hl * s + size.hw * c, ez = size.hl * c + size.hw * s;
  b.m.data = {
    id: meta?.id, kind, name: meta?.name,
    runways: b.runways,
    stands: st,
    helipads: b.helipads,
    carPark: { position: cp, yaw: b.W(Math.PI) }, // facing the apron (−z')
    gate: { position: { x: gx, y: elevation, z: gz }, yaw: b.W(0) },
    terminal,
    tower,
    bounds: { minX: ax - ex, maxX: ax + ex, minZ: az - ez, maxZ: az + ez },
    elevation,
  };
  b.m.ground = kind === 'desert' ? { a: 0xe3cc98, b: 0xdcc48e } : kind === 'military' ? { a: 0x8fae6a, b: 0x88a864 } : kind === 'altiport' ? { a: 0x9cc27a, b: 0x95bb74 } : { a: 0x8fc26c, b: 0x89bd68 };
  return b.m;
}
