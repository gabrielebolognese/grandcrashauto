import * as THREE from 'three';
import { CONFIG } from '../../config';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { AirportModel, SiteFrame } from '../gen/airport';
import { profileY } from '../gen/airportSite';
import { Mat } from '../gen/model';
import { GeoBuilder } from './GeoBuilder';
import { islandDetail, lerpHex } from './ChunkBuilder';
import { BuildingRenderer } from './Buildings';

export interface AirportRenderOpts {
  /** Render origin (ABSOLUTE x/z): geometry is built relative to it (S02 sites far from the world centre keep
   * float32 precision); the owner places `group` at origin − ctx.origin.offset. Default 0,0 (the home airport). */
  origin?: { x: number; z: number };
  /** Build in steps (buildStep() per frame) instead of all in the constructor (S02 time slicing). */
  deferred?: boolean;
  /** Distance (m) from the pad where the detail mesh replaces the low mesh. */
  detailDist?: number;
}

/**
 * Airport visuals: detailed mesh (paved surfaces, all paint, fixtures, fence, hangar roofs, terminal curb) shown
 * within ~1.5 km, a cheap low mesh (grass + paved rects) otherwise, runway/taxiway lights as glowing points
 * (brighter at night), and the airport buildings as their own instanced set (shares the facade material).
 * S02: any site (oriented pad `model.frame`, own elevation), built relative to a render origin, optionally step-wise.
 */
export class AirportRenderer {
  readonly group = new THREE.Group();
  detail: THREE.Mesh | null = null;
  low: THREE.Mesh | null = null;
  lights: THREE.Points | null = null;
  buildings: BuildingRenderer | null = null;
  private lightMat: THREE.ShaderMaterial | null = null;
  private detailed = false;
  private stage = 0;
  private readonly ox: number;
  private readonly oz: number;
  private readonly bounds: { minX: number; maxX: number; minZ: number; maxZ: number };

  constructor(private model: AirportModel, private groundMat: THREE.Material, private facade: THREE.Material, private roofMat: THREE.Material, private opts: AirportRenderOpts = {}) {
    this.ox = opts.origin?.x ?? 0;
    this.oz = opts.origin?.z ?? 0;
    this.bounds = model.frame ? model.data.bounds : CONFIG.world.airportBounds;
    this.group.name = 'airport';
    if (!opts.deferred) while (!this.buildStep());
  }

  /** True once fully built. */
  get ready(): boolean {
    return this.stage >= 4;
  }

  /** Build the next piece (low mesh → detail mesh → lights → buildings). Returns true when everything is built. */
  buildStep(): boolean {
    const model = this.model;
    const E = model.data.elevation;
    switch (this.stage) {
      case 0: {
        const lo = new GeoBuilder();
        this.ground(lo, 250);
        for (const r of model.paved) pave(lo, r);
        this.low = new THREE.Mesh(this.finish(lo), this.groundMat);
        this.low.receiveShadow = true;
        this.low.name = 'airport-low';
        this.group.add(this.low);
        break;
      }
      case 1: {
        const gb = new GeoBuilder();
        this.ground(gb, 100);
        for (const r of model.paved) pave(gb, r);
        for (const d of model.decals) pave(gb, d);
        for (const s of model.solids) if (s.col >= 0) gb.box(s.cx, s.cy, s.cz, s.w, s.h, s.d, s.yaw, s.col, s.mat, s.h0 ?? s.h);
        for (const c of model.cylinders) gb.cylinder(c.cx, c.cy, c.cz, c.r, c.h, c.segs, c.col, c.mat, c.open);
        for (const isl of model.islands) islandDetail(gb, isl, -1e9, 1e9, -1e9, 1e9);
        for (const a of model.arches) arch(gb, a.cx, a.cz, a.w, a.d, a.y, a.h, a.col, a.yaw ?? 0, !!a.open);
        for (const [x0, z0, x1, z1, y0, y1] of model.fence) fence(gb, x0, z0, x1, z1, y0 ?? E, y1 ?? y0 ?? E);
        this.detail = new THREE.Mesh(this.finish(gb), this.groundMat);
        this.detail.receiveShadow = true;
        this.detail.castShadow = false;
        this.detail.name = 'airport-detail';
        this.detail.visible = false;
        this.group.add(this.detail);
        break;
      }
      case 2: {
        const n = model.lights.length;
        const pos = new Float32Array(Math.max(1, n) * 3), col = new Float32Array(Math.max(1, n) * 3), size = new Float32Array(Math.max(1, n));
        const c = new THREE.Color();
        for (let i = 0; i < n; i++) {
          const l = model.lights[i];
          pos[i * 3] = l.x - this.ox;
          pos[i * 3 + 1] = l.y;
          pos[i * 3 + 2] = l.z - this.oz;
          c.setHex(l.col);
          col[i * 3] = c.r;
          col[i * 3 + 1] = c.g;
          col[i * 3 + 2] = c.b;
          size[i] = l.size;
        }
        const lg = new THREE.BufferGeometry();
        lg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
        lg.setAttribute('color', new THREE.BufferAttribute(col, 3));
        lg.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
        lg.setDrawRange(0, n);
        this.lightMat = new THREE.ShaderMaterial({
          uniforms: { uNight: GLOBAL_UNIFORMS.uNight, uTime: GLOBAL_UNIFORMS.uTime, uScale: { value: 600 } },
          vertexShader: /* glsl */ `
            attribute vec3 color; attribute float aSize; varying vec3 vCol; varying float vA;
            uniform float uNight; uniform float uScale; uniform float uTime;
            void main() {
              vec4 mv = modelViewMatrix * vec4(position, 1.0);
              float d = -mv.z;
              float world = aSize * mix(0.55, 2.4, uNight);
              gl_PointSize = clamp(world * uScale / max(1.0, d), 1.5, 48.0);
              vCol = color;
              vA = mix(0.55, 1.0, uNight) * (1.0 - smoothstep(2500.0, 6000.0 + 9000.0 * uNight, d));
              gl_Position = projectionMatrix * mv;
            }`,
          fragmentShader: /* glsl */ `
            varying vec3 vCol; varying float vA;
            void main() {
              vec2 q = gl_PointCoord - 0.5;
              float r = length(q) * 2.0;
              float core = smoothstep(1.0, 0.0, r);
              float a = core * core * vA;
              if (a < 0.01) discard;
              gl_FragColor = vec4(vCol * (1.0 + core * 1.5), a);
            }`,
          transparent: true,
          depthWrite: false,
          blending: THREE.AdditiveBlending,
        });
        this.lights = new THREE.Points(lg, this.lightMat);
        this.lights.frustumCulled = false;
        this.lights.name = 'airport-lights';
        this.group.add(this.lights);
        break;
      }
      case 3: {
        const parts = this.ox || this.oz ? model.parts.map((p) => ({ ...p, cx: p.cx - this.ox, cz: p.cz - this.oz })) : model.parts;
        this.buildings = new BuildingRenderer(parts, [], [], CONFIG.world.chunkSize, this.facade, this.roofMat);
        this.buildings.rebuild(new Set(), 0, 0);
        this.group.add(this.buildings.group);
        break;
      }
      default:
        return true;
    }
    this.stage++;
    return this.stage >= 4;
  }

  /** focus: absolute position. */
  update(fx: number, fz: number, viewportH: number): void {
    if (!this.ready) return;
    const near = this.distanceTo(fx, fz) < (this.opts.detailDist ?? 1500);
    if (near !== this.detailed) {
      this.detailed = near;
      if (this.detail) this.detail.visible = near;
      if (this.low) this.low.visible = !near;
      const all = new Set<string>();
      if (near) for (const p of this.model.parts) all.add(`${Math.floor((p.cx - this.ox) / CONFIG.world.chunkSize)},${Math.floor((p.cz - this.oz) / CONFIG.world.chunkSize)}`);
      this.buildings?.rebuild(all, fx - this.ox, fz - this.oz);
    }
    if (this.lightMat) this.lightMat.uniforms.uScale.value = viewportH * 0.9;
  }

  /** Distance (m) from an ABSOLUTE point to the pad (0 inside). */
  distanceTo(ax: number, az: number): number {
    const f = this.model.frame;
    if (f) {
      const dx = ax - f.ax, dz = az - f.az;
      const s = Math.sin(f.yaw), c = Math.cos(f.yaw);
      const u = Math.abs(dx * s + dz * c) - f.hl, v = Math.abs(-dx * c + dz * s) - f.hw;
      return Math.hypot(Math.max(0, u), Math.max(0, v));
    }
    const AB = this.bounds;
    const dx = Math.max(AB.minX - ax, 0, ax - AB.maxX), dz = Math.max(AB.minZ - az, 0, az - AB.maxZ);
    return Math.hypot(dx, dz);
  }

  dispose(): void {
    this.detail?.geometry.dispose();
    this.low?.geometry.dispose();
    this.lights?.geometry.dispose();
    this.lightMat?.dispose();
    this.buildings?.dispose(false);
    this.group.removeFromParent();
  }

  /** Grass under the whole pad: oriented cells for S02 sites, the axis-aligned bounds for the home airport. */
  private ground(gb: GeoBuilder, cell: number): void {
    const f = this.model.frame;
    const g = this.model.ground ?? { a: 0x8fc26c, b: 0x89bd68 };
    if (f) {
      grassFrame(gb, f, cell, g.a, g.b);
      return;
    }
    grass(gb, this.bounds, this.model.data.elevation, cell);
  }

  /** Shift to the render origin (in float64, before the float32 conversion) and build the geometry. */
  private finish(gb: GeoBuilder): THREE.BufferGeometry {
    if (this.ox || this.oz) {
      const P = gb.pos;
      for (let i = 0; i < P.length; i += 3) {
        P[i] -= this.ox;
        P[i + 2] -= this.oz;
      }
    }
    return gb.toGeometry();
  }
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

function grass(gb: GeoBuilder, AB: { minX: number; maxX: number; minZ: number; maxZ: number }, y: number, cell: number): void {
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
    const l = Math.hypot(nx, ny);
    const wx = (nx / l) * co, wz = (-nx / l) * si;
    const c = i % 2 === 0 ? col : lerpHex(col, 0xffffff, 0.12);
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

function fence(gb: GeoBuilder, x0: number, z0: number, x1: number, z1: number, y0: number, y1: number): void {
  const dx = x1 - x0, dz = z1 - z0, l = Math.hypot(dx, dz);
  if (l < 0.5) return;
  const ux = dx / l, uz = dz / l;
  const yaw = Math.atan2(ux, uz);
  const seg = 25;
  const yAt = (t: number) => y0 + ((y1 - y0) * t) / l;
  for (let t = 0; t < l; t += seg) {
    const b = Math.min(l, t + seg);
    const cx = x0 + (ux * (t + b)) / 2, cz = z0 + (uz * (t + b)) / 2;
    // panel: a wedge box follows the slope (h0 = back end height, h = front end height)
    const ya = yAt(t), yb = yAt(b), base = Math.min(ya, yb);
    gb.box(cx, base + 0.1, cz, 0.06, yb - base + 2.2, b - t, yaw, 0x7d8a86, Mat.Metal, ya - base + 2.2);
    gb.box(x0 + ux * t, ya, z0 + uz * t, 0.14, 2.6, 0.14, yaw, 0x9aa3a6, Mat.Metal);
  }
}
