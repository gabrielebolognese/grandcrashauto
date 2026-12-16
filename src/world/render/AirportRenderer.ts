import * as THREE from 'three';
import { CONFIG } from '../../config';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { AirportModel } from '../gen/airport';
import { islandDetail } from './ChunkBuilder';
import { BuildingRenderer } from './Buildings';
import { airportGeoSteps, type AirportGeo, type GeoArrays, type IslandFn } from './airportGeo';
import { len2 } from '../../core/math';

export interface AirportRenderOpts {
  /** Render origin (ABSOLUTE x/z): geometry is built relative to it (S02 sites far from the world centre keep
   * float32 precision); the owner places `group` at origin − ctx.origin.offset. Default 0,0 (the home airport). */
  origin?: { x: number; z: number };
  /** Build in steps (buildStep() per frame) instead of all in the constructor (S02 time slicing). */
  deferred?: boolean;
  /** Distance (m) from the pad where the detail mesh replaces the low mesh. */
  detailDist?: number;
  /** S02 perf: geometry already built off the main thread (airport worker, render-origin space): only wrapped here. */
  geo?: AirportGeo | null;
  /** Deferred builds without `geo`: ms of geometry work per buildStep() call (the generator yields every few dozen
   * items). Default 1.5. */
  sliceMs?: number;
}

const islandFn: IslandFn = (gb, isl) => islandDetail(gb, isl, -1e9, 1e9, -1e9, 1e9);

/** Runway / taxiway light points: ONE material for every airport (same program, one uniform set per frame). */
let lightMat: THREE.ShaderMaterial | null = null;
export function airportLightMaterial(): THREE.ShaderMaterial {
  if (lightMat) return lightMat;
  lightMat = new THREE.ShaderMaterial({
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
  lightMat.name = 'airport-lights';
  return lightMat;
}

/** Typed arrays (airportGeo.ts) → BufferGeometry without copying; bounds come precomputed. */
function geometryOf(a: GeoArrays): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(a.pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(a.nrm, 3));
  g.setAttribute('color', new THREE.BufferAttribute(a.col, 3));
  g.setAttribute('aMat', new THREE.BufferAttribute(a.mat, 1));
  g.setIndex(new THREE.BufferAttribute(a.idx, 1));
  const b = a.box, s = a.sphere;
  g.boundingBox = new THREE.Box3(new THREE.Vector3(b[0], b[1], b[2]), new THREE.Vector3(b[3], b[4], b[5]));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(s[0], s[1], s[2]), s[3]);
  return g;
}

/**
 * Airport visuals: detailed mesh (paved surfaces, all paint, fixtures, fence, hangar roofs, terminal curb) shown
 * within ~1.5 km, a cheap low mesh (grass + paved rects) otherwise, runway/taxiway lights as glowing points
 * (brighter at night), and the airport buildings as their own instanced set (shares the facade material).
 * S02: any site (oriented pad `model.frame`, own elevation), built relative to a render origin, optionally step-wise;
 * S02 perf: the geometry itself comes from airportGeo.ts (worker-built arrays, or the same generator sliced here).
 */
export class AirportRenderer {
  readonly group = new THREE.Group();
  detail: THREE.Mesh | null = null;
  low: THREE.Mesh | null = null;
  lights: THREE.Points | null = null;
  buildings: BuildingRenderer | null = null;
  private detailed = false;
  private stage = 0;
  private readonly ox: number;
  private readonly oz: number;
  private readonly bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
  private geo: { geo: AirportGeo | null } = { geo: null };
  private gen: Generator<void> | null = null;

  constructor(private model: AirportModel, private groundMat: THREE.Material, private facade: THREE.Material, private roofMat: THREE.Material, private opts: AirportRenderOpts = {}) {
    this.ox = opts.origin?.x ?? 0;
    this.oz = opts.origin?.z ?? 0;
    this.bounds = model.frame ? model.data.bounds : CONFIG.world.airportBounds;
    this.group.name = 'airport';
    this.geo.geo = opts.geo ?? null;
    if (!opts.deferred) while (!this.buildStep());
  }

  /** True once fully built. */
  get ready(): boolean {
    return this.stage >= 5;
  }

  /** Build the next piece (geometry → low mesh → detail mesh → lights → buildings). True when everything is built. */
  buildStep(): boolean {
    const model = this.model;
    switch (this.stage) {
      case 0: {
        if (!this.geo.geo) {
          // no worker result: the geometry generator, ≤ sliceMs per call (to completion when not deferred)
          this.gen ??= airportGeoSteps(model, this.ox, this.oz, this.bounds, this.geo, islandFn);
          const budget = this.opts.deferred ? (this.opts.sliceMs ?? 1.5) : Infinity;
          const t0 = performance.now();
          for (;;) {
            if (this.gen.next().done) break;
            if (performance.now() - t0 > budget) return false;
          }
          this.gen = null;
        }
        break;
      }
      case 1: {
        this.low = new THREE.Mesh(geometryOf(this.geo.geo!.low), this.groundMat);
        this.low.receiveShadow = true;
        this.low.name = 'airport-low';
        this.group.add(this.low);
        break;
      }
      case 2: {
        this.detail = new THREE.Mesh(geometryOf(this.geo.geo!.detail), this.groundMat);
        this.detail.receiveShadow = true;
        this.detail.castShadow = false;
        this.detail.name = 'airport-detail';
        this.detail.visible = false;
        this.group.add(this.detail);
        break;
      }
      case 3: {
        const L = this.geo.geo!.lights;
        const lg = new THREE.BufferGeometry();
        lg.setAttribute('position', new THREE.BufferAttribute(L.pos, 3));
        lg.setAttribute('color', new THREE.BufferAttribute(L.col, 3));
        lg.setAttribute('aSize', new THREE.BufferAttribute(L.size, 1));
        lg.setDrawRange(0, L.n);
        this.lights = new THREE.Points(lg, airportLightMaterial());
        this.lights.frustumCulled = false;
        this.lights.name = 'airport-lights';
        this.group.add(this.lights);
        this.geo.geo = null; // the attributes own the arrays now
        break;
      }
      case 4: {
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
    return this.stage >= 5;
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
    if (this.lights) airportLightMaterial().uniforms.uScale.value = viewportH * 0.9;
  }

  /** Distance (m) from an ABSOLUTE point to the pad (0 inside). */
  distanceTo(ax: number, az: number): number {
    const f = this.model.frame;
    if (f) {
      const dx = ax - f.ax, dz = az - f.az;
      const s = Math.sin(f.yaw), c = Math.cos(f.yaw);
      const u = Math.abs(dx * s + dz * c) - f.hl, v = Math.abs(-dx * c + dz * s) - f.hw;
      return len2(Math.max(0, u), Math.max(0, v));
    }
    const AB = this.bounds;
    const dx = Math.max(AB.minX - ax, 0, ax - AB.maxX), dz = Math.max(AB.minZ - az, 0, az - AB.maxZ);
    return len2(dx, dz);
  }

  dispose(): void {
    this.gen = null;
    this.geo.geo = null;
    this.detail?.geometry.dispose();
    this.low?.geometry.dispose();
    this.lights?.geometry.dispose(); // the light material is shared by every airport (never disposed)
    this.buildings?.dispose(false);
    this.group.removeFromParent();
  }
}
