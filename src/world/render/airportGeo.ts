import { Color } from 'three';
import type { AirportModel, SiteFrame } from '../gen/airport';
import { profileY } from '../gen/airportSite';
import { Mat, type Island } from '../gen/model';
import { GeoBuilder } from './GeoBuilder';
import { len2 } from '../../core/math';

/**
 * S02 perf · airport geometry as plain typed arrays (PURE and worker-safe: three's math only, no DOM, no materials).
 * The airport worker (features/airports/placeWorker.ts) builds a remote airport here (model → low mesh, detail mesh,
 * light points) and transfers the arrays: the main thread only wraps them (AirportRenderer, no copy). The detail mesh
 * of a hub is ~28k vertices: 20–50 ms of GeoBuilder work on a desktop, 100+ ms on a phone, which used to land in one
 * frame. Without a worker the same generator runs sliced on the main thread (it yields every few dozen items); the
 * home airport runs it to completion behind the loading bar. Coordinates are relative to the render origin (ox, oz),
 * shifted in float64 before the float32 conversion (sites far from the world centre keep their precision).
 */

export interface GeoArrays {
  pos: Float32Array;
  nrm: Float32Array;
  col: Float32Array;
  mat: Float32Array;
  idx: Uint16Array | Uint32Array;
  /** Bounding sphere (x, y, z, r) and box (min x y z, max x y z), render-origin space. */
  sphere: number[];
  box: number[];
}

export interface LightArrays {
  pos: Float32Array;
  col: Float32Array;
  size: Float32Array;
  n: number;
}

export interface AirportGeo {
  low: GeoArrays;
  detail: GeoArrays;
  lights: LightArrays;
}

/** Island detail (the home airport's grass islands; S02 sites have none): main thread only (ChunkBuilder). */
export type IslandFn = (gb: GeoBuilder, isl: Island) => void;

type Bounds = { minX: number; maxX: number; minZ: number; maxZ: number };

/** Items between two yields (decals ≈ 4 vertices, boxes ≈ 24, cylinders / fences more). */
const SLICE = 96;

/**
 * Low mesh → detail mesh → lights, yielding between slices. `out.geo` is set at the end. `bounds` = the pad bounds
 * used by the axis-aligned grass of the home airport (S02 sites use their oriented frame).
 */
export function* airportGeoSteps(model: AirportModel, ox: number, oz: number, bounds: Bounds, out: { geo: AirportGeo | null }, islandFn?: IslandFn): Generator<void> {
  const E = model.data.elevation;
  const lo = new GeoBuilder();
  ground(lo, model, bounds, 250);
  for (const r of model.paved) pave(lo, r);
  const low = arraysOf(lo, ox, oz);
  yield;
  const gb = new GeoBuilder();
  ground(gb, model, bounds, 100);
  yield;
  let k = 0;
  for (const r of model.paved) {
    pave(gb, r);
    if (++k % SLICE === 0) yield;
  }
  for (const d of model.decals) {
    pave(gb, d);
    if (++k % SLICE === 0) yield;
  }
  k = 0;
  for (const s of model.solids) {
    if (s.col >= 0) gb.box(s.cx, s.cy, s.cz, s.w, s.h, s.d, s.yaw, s.col, s.mat, s.h0 ?? s.h);
    if (++k % (SLICE >> 2) === 0) yield;
  }
  k = 0;
  for (const c of model.cylinders) {
    gb.cylinder(c.cx, c.cy, c.cz, c.r, c.h, c.segs, c.col, c.mat, c.open);
    if (++k % 8 === 0) yield;
  }
  if (islandFn)
    for (const isl of model.islands) {
      islandFn(gb, isl);
      yield;
    }
  for (const a of model.arches) arch(gb, a.cx, a.cz, a.w, a.d, a.y, a.h, a.col, a.yaw ?? 0, !!a.open);
  yield;
  for (const [x0, z0, x1, z1, y0, y1] of model.fence) yield* fence(gb, x0, z0, x1, z1, y0 ?? E, y1 ?? y0 ?? E);
  yield;
  const res: { a: GeoArrays | null } = { a: null };
  yield* arraysSteps(gb, ox, oz, res);
  out.geo = { low, detail: res.a!, lights: lightArrays(model, ox, oz) };
}

/** Everything at once (the worker, the home airport). */
export function buildAirportGeo(model: AirportModel, ox: number, oz: number, bounds: Bounds, islandFn?: IslandFn): AirportGeo {
  const out: { geo: AirportGeo | null } = { geo: null };
  const it = airportGeoSteps(model, ox, oz, bounds, out, islandFn);
  while (!it.next().done);
  return out.geo!;
}

/** The ArrayBuffers of a built airport (postMessage transfer list). */
export function airportGeoBuffers(g: AirportGeo): ArrayBuffer[] {
  const out: ArrayBuffer[] = [];
  for (const a of [g.low, g.detail]) out.push(a.pos.buffer as ArrayBuffer, a.nrm.buffer as ArrayBuffer, a.col.buffer as ArrayBuffer, a.mat.buffer as ArrayBuffer, a.idx.buffer as ArrayBuffer);
  out.push(g.lights.pos.buffer as ArrayBuffer, g.lights.col.buffer as ArrayBuffer, g.lights.size.buffer as ArrayBuffer);
  return out;
}

/** GeoBuilder → typed arrays relative to (ox, oz) + bounds (same result as the old finish() + toGeometry()). */
function arraysOf(gb: GeoBuilder, ox: number, oz: number): GeoArrays {
  const res: { a: GeoArrays | null } = { a: null };
  const it = arraysSteps(gb, ox, oz, res);
  while (!it.next().done);
  return res.a!;
}

/** Vertices per slice of the float32 conversion. */
const CONVERT = 8192;

function* arraysSteps(gb: GeoBuilder, ox: number, oz: number, res: { a: GeoArrays | null }): Generator<void> {
  const P = gb.pos;
  const n = P.length / 3;
  const pos = new Float32Array(P.length);
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (let i = 0; i < P.length; i += 3) {
    const x = (pos[i] = P[i] - ox), y = (pos[i + 1] = P[i + 1]), z = (pos[i + 2] = P[i + 2] - oz);
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
    if (z < z0) z0 = z;
    if (z > z1) z1 = z;
    if (i > 0 && i % (CONVERT * 3) === 0) yield;
  }
  let sphere = [0, 0, 0, 0], box = [0, 0, 0, 0, 0, 0];
  if (n > 0) {
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, cz = (z0 + z1) / 2;
    let r2 = 0;
    for (let i = 0; i < pos.length; i += 3) {
      const dx = pos[i] - cx, dy = pos[i + 1] - cy, dz = pos[i + 2] - cz;
      const d = dx * dx + dy * dy + dz * dz;
      if (d > r2) r2 = d;
    }
    sphere = [cx, cy, cz, Math.sqrt(r2)];
    box = [x0, y0, z0, x1, y1, z1];
  }
  yield;
  const nrm = Float32Array.from(gb.nrm);
  yield;
  const col = Float32Array.from(gb.col);
  yield;
  const mat = Float32Array.from(gb.mat);
  const idx = n > 65535 ? Uint32Array.from(gb.idx) : Uint16Array.from(gb.idx);
  res.a = { pos, nrm, col, mat, idx, sphere, box };
}

function lightArrays(model: AirportModel, ox: number, oz: number): LightArrays {
  const n = model.lights.length;
  const m = Math.max(1, n);
  const pos = new Float32Array(m * 3), col = new Float32Array(m * 3), size = new Float32Array(m);
  const c = new Color();
  for (let i = 0; i < n; i++) {
    const l = model.lights[i];
    pos[i * 3] = l.x - ox;
    pos[i * 3 + 1] = l.y;
    pos[i * 3 + 2] = l.z - oz;
    c.setHex(l.col);
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
    size[i] = l.size;
  }
  return { pos, col, size, n };
}

/** Grass under the whole pad: oriented cells for S02 sites, the axis-aligned bounds for the home airport. */
function ground(gb: GeoBuilder, model: AirportModel, bounds: Bounds, cell: number): void {
  const f = model.frame;
  const g = model.ground ?? { a: 0x8fc26c, b: 0x89bd68 };
  if (f) {
    grassFrame(gb, f, cell, g.a, g.b);
    return;
  }
  grass(gb, bounds, model.data.elevation, cell);
}

/** Flat decal, or a quad sloped along its direction (y at the −dir end, y1 at the +dir end). */
function pave(gb: GeoBuilder, r: { cx: number; cz: number; dx: number; dz: number; hl: number; hw: number; y: number; y1?: number; col: number; mat: number }): void {
  if (r.y1 === undefined) {
    gb.decal(r.cx, r.cz, r.dx, r.dz, r.hl, r.hw, r.y, r.col, r.mat);
    return;
  }
  sloped(gb, r.cx, r.cz, r.dx, r.dz, r.hl, r.hw, r.y, r.y1, r.col, r.mat);
}

function sloped(gb: GeoBuilder, cx: number, cz: number, dx: number, dz: number, hl: number, hw: number, y0: number, y1: number, col: number, mat: number): void {
  const px = -dz * hw, pz = dx * hw;
  const lx = dx * hl, lz = dz * hl;
  const k = (y1 - y0) / (2 * hl);
  const inv = 1 / Math.sqrt(1 + k * k);
  gb.quad(cx - lx - px, y0, cz - lz - pz, cx + lx - px, y1, cz + lz - pz, cx + lx + px, y1, cz + lz + pz, cx - lx + px, y0, cz - lz + pz, -dx * k * inv, inv, -dz * k * inv, col, mat);
}

function grass(gb: GeoBuilder, AB: Bounds, y: number, cell: number): void {
  for (let z = AB.minZ; z < AB.maxZ - 0.01; z += cell)
    for (let x = AB.minX; x < AB.maxX - 0.01; x += cell) {
      const shade = ((Math.floor(x / cell) + Math.floor(z / cell)) & 1) === 0 ? 0x8fc26c : 0x89bd68;
      gb.rect(x, Math.min(AB.maxX, x + cell), z, Math.min(AB.maxZ, z + cell), y, shade, Mat.Grass);
    }
}

/** Grass over an oriented pad (cells along the runway frame; sloped pads: cell edges at the profile's kinks). */
function grassFrame(gb: GeoBuilder, f: SiteFrame, cell: number, ca: number, cb: number): void {
  const s = Math.sin(f.yaw), c = Math.cos(f.yaw);
  // runway direction (u) = (sin yaw, cos yaw); across (v) = (−cos yaw, sin yaw)
  const nu = Math.max(1, Math.ceil((2 * f.hl) / cell)), nv = Math.max(1, Math.ceil((2 * f.hw) / cell));
  const us: number[] = [];
  for (let i = 0; i <= nu; i++) us.push(-f.hl + (2 * f.hl * i) / nu);
  if (f.prof) for (const k of [f.prof.uLo, f.prof.uHi]) if (k > -f.hl + 1 && k < f.hl - 1 && !us.some((q) => Math.abs(q - k) < 1)) us.push(k);
  us.sort((a, b) => a - b);
  const dv = (2 * f.hw) / nv;
  for (let j = 0; j < nv; j++)
    for (let i = 0; i + 1 < us.length; i++) {
      const u0 = us[i], u1 = us[i + 1];
      const u = (u0 + u1) / 2, v = -f.hw + (j + 0.5) * dv;
      const x = f.ax + u * s - v * c, z = f.az + u * c + v * s;
      const col = ((i + j) & 1) === 0 ? ca : cb;
      if (f.prof) sloped(gb, x, z, s, c, (u1 - u0) / 2 + 0.05, dv / 2 + 0.05, profileY(f.elevation, f.prof, u0), profileY(f.elevation, f.prof, u1), col, Mat.Grass);
      else gb.decal(x, z, s, c, (u1 - u0) / 2 + 0.05, dv / 2 + 0.05, f.elevation, col, Mat.Grass);
    }
}

/** Hex colour mix (ChunkBuilder.lerpHex; copied: the worker must not import the city chunk builder). */
function mixHex(a: number, b: number, t: number): number {
  const ar = (a >> 16) & 255, ag = (a >> 8) & 255, ab = a & 255;
  const br = (b >> 16) & 255, bg = (b >> 8) & 255, bb = b & 255;
  return (Math.round(ar + (br - ar) * t) << 16) | (Math.round(ag + (bg - ag) * t) << 8) | Math.round(ab + (bb - ab) * t);
}

/** Barrel roof: spans local x, runs along local z, rotated by yaw. open = no gable at the local +z end. */
function arch(gb: GeoBuilder, cx: number, cz: number, w: number, d: number, y: number, h: number, col: number, yaw = 0, open = false): void {
  const segs = 14;
  const co = Math.cos(yaw), si = Math.sin(yaw);
  const PX = (lx: number, lz: number) => cx + lx * co + lz * si;
  const PZ = (lx: number, lz: number) => cz - lx * si + lz * co;
  const z0 = -d / 2, z1 = d / 2;
  const first = gb.vertexCount;
  for (let i = 0; i <= segs; i++) {
    const t = (i / segs) * Math.PI;
    const lx = Math.cos(t) * (w / 2), yy = y + Math.sin(t) * h;
    const nx = Math.cos(t) / (w / 2), ny = Math.sin(t) / h;
    const l = len2(nx, ny);
    const wx = (nx / l) * co, wz = (-nx / l) * si;
    const c = i % 2 === 0 ? col : mixHex(col, 0xffffff, 0.12);
    gb.vert(PX(lx, z0), yy, PZ(lx, z0), wx, ny / l, wz, c, Mat.Metal);
    gb.vert(PX(lx, z1), yy, PZ(lx, z1), wx, ny / l, wz, c, Mat.Metal);
  }
  for (let i = 0; i < segs; i++) {
    const a = first + i * 2;
    const t = ((i + 0.5) / segs) * Math.PI;
    const nx = Math.cos(t), ny = Math.sin(t);
    gb.tri(a, a + 2, a + 3, nx * co, ny, -nx * si);
    gb.tri(a, a + 3, a + 1, nx * co, ny, -nx * si);
  }
  // gable ends (normal along ±local z)
  for (const [lz, nz] of [[z0, -1], [z1, 1]] as [number, number][]) {
    if (open && nz > 0) continue;
    const wnx = nz * si, wnz = nz * co;
    const ctr = gb.vert(PX(0, lz), y, PZ(0, lz), wnx, 0, wnz, 0xd9d4ca, Mat.Concrete);
    const f = gb.vertexCount;
    for (let i = 0; i <= segs; i++) {
      const t = (i / segs) * Math.PI;
      gb.vert(PX(Math.cos(t) * (w / 2), lz), y + Math.sin(t) * h, PZ(Math.cos(t) * (w / 2), lz), wnx, 0, wnz, 0xd9d4ca, Mat.Concrete);
    }
    for (let i = 0; i < segs; i++) gb.tri(ctr, f + i, f + i + 1, wnx, 0, wnz);
  }
  if (open) {
    // inner skin so the open shelter's vault reads from inside (dark, faces inward)
    const f2 = gb.vertexCount;
    for (let i = 0; i <= segs; i++) {
      const t = (i / segs) * Math.PI;
      const lx = Math.cos(t) * (w / 2 - 0.25), yy = y + Math.sin(t) * (h - 0.25);
      const wx = -Math.cos(t) * co, wz = Math.cos(t) * si;
      gb.vert(PX(lx, z0), yy, PZ(lx, z0), wx, -Math.sin(t), wz, 0x6d6a63, Mat.Concrete);
      gb.vert(PX(lx, z1), yy, PZ(lx, z1), wx, -Math.sin(t), wz, 0x6d6a63, Mat.Concrete);
    }
    for (let i = 0; i < segs; i++) {
      const a = f2 + i * 2;
      const t = ((i + 0.5) / segs) * Math.PI;
      gb.tri(a, a + 2, a + 3, -Math.cos(t) * co, -Math.sin(t), Math.cos(t) * si);
      gb.tri(a, a + 3, a + 1, -Math.cos(t) * co, -Math.sin(t), Math.cos(t) * si);
    }
  }
}

/** A fence line (25 m panels + posts); yields every 24 panels (a hub's fence runs ~8 km). */
function* fence(gb: GeoBuilder, x0: number, z0: number, x1: number, z1: number, y0: number, y1: number): Generator<void> {
  const dx = x1 - x0, dz = z1 - z0, l = len2(dx, dz);
  if (l < 0.5) return;
  const ux = dx / l, uz = dz / l;
  const yaw = Math.atan2(ux, uz);
  const seg = 25;
  const yAt = (t: number) => y0 + ((y1 - y0) * t) / l;
  let n = 0;
  for (let t = 0; t < l; t += seg) {
    const b = Math.min(l, t + seg);
    const cx = x0 + (ux * (t + b)) / 2, cz = z0 + (uz * (t + b)) / 2;
    // panel: a wedge box follows the slope (h0 = back end height, h = front end height)
    const ya = yAt(t), yb = yAt(b), base = Math.min(ya, yb);
    gb.box(cx, base + 0.1, cz, 0.06, yb - base + 2.2, b - t, yaw, 0x7d8a86, Mat.Metal, ya - base + 2.2);
    gb.box(x0 + ux * t, ya, z0 + uz * t, 0.14, 2.6, 0.14, yaw, 0x9aa3a6, Mat.Metal);
    if (++n % 24 === 0) yield;
  }
}
