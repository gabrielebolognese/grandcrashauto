import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import { setUpdateRange } from '../../core/nogc';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import { peekRoute } from '../../highway/net/route';
import { HORIZON_UNIFORMS } from '../../terrain/horizon';
import { addTerrainFar } from '../../terrain/material';
import { earthHidden } from '../../world/flat';
import { layoutTown, type TownLayout, type TownSite } from '../towns/gen';
import type { Town } from '../towns/TownSystem';
import { LOD } from './config';

/**
 * Z04 · Far towns: S05 builds a town within 1.8–3 km and drops it beyond; from a jet the country looked empty. Here
 * every KNOWN town that isn't built is drawn as its real buildings reduced to walls + roof (14 triangles each), at
 * exactly the places the real ones take over: ONE instanced draw for every far town, W04 far squash + haze, warm
 * window light at night.
 *  - Data: extracted from the layout when the real town loads, or ahead of time (its road routed by the network worker,
 *    one town at a time, the layout in a ctx.tasks slice). Towns the haze hides (from the ground: all) cost nothing.
 *  - The country remembers: lots in ruins when a town unloads (or felled by D02) stay rubble on the horizon, a town
 *    whose power line is down (S11) stays dark, until it is rebuilt / restored.
 */

/** Per building: dx, y, dz (to the town anchor), w, h, d, yaw, roof height, wall rgb, roof rgb, lit share. */
const S = 15;

interface FarTown {
  key: string;
  ax: number;
  az: number;
  y: number;
  n: number;
  data: Float32Array;
  /** Layout lot of each building (−1 = the water tower). */
  lots: Int16Array;
}

type FarRoads = { farRoutes?(x0: number, z0: number, x1: number, z1: number): number; farRoutesPending?(id: number): boolean };

const _c = new THREE.Color();

/** The terrain's aerial haze (GLSL `hazeAmount`, terrain/horizon.ts) of a low point d m away: 1 = invisible. */
function hazeAt(d: number, camY: number, y: number): number {
  const T = HORIZON_UNIFORMS.uTHaze.value, H = HORIZON_UNIFORMS.uHHaze.value;
  const fogFar = GLOBAL_UNIFORMS.uFogFar.value as number;
  const s = Math.min(1, Math.max(0, (fogFar / Math.max(T.w, 1) - 0.3) / 0.45));
  const wf = 1 - s * s * (3 - 2 * s);
  const hd = T.y * T.x * (1 - wf) + Math.max(fogFar * 0.55, 22) * wf;
  const ha = Math.max(0, 0.5 * (camY + y));
  let hz = (1 - Math.exp(-Math.pow(d / Math.max(1, hd), 1.7))) * Math.exp(-ha / 2600);
  if (H.w > 0.5) hz = Math.max(hz, (1 - Math.exp(-d / H.x)) * Math.exp(-ha / H.z));
  else if (d > T.y) hz = 1;
  return hz;
}

export class FarTowns {
  private towns = new Map<string, FarTown>();
  private down = new Map<string, Set<number>>();
  private skip = new Map<string, number>();
  private shown: FarTown[] = [];
  private sig = '';
  private scanT = 0;
  private time = 0;
  private seed = NaN;
  private downVersion = 0;
  /** The town being fetched: waiting for its route (id) or its layout slice. */
  private job: { site: TownSite; id: number; t: number } | null = null;
  private mesh: THREE.InstancedMesh | null = null;
  private roof!: THREE.InstancedBufferAttribute;
  private lit!: THREE.InstancedBufferAttribute;
  private cap = 0;
  private offs: (() => void)[] = [];
  readonly stats = { known: 0, towns: 0, buildings: 0, error: '' };

  constructor(private ctx: GameContext) {}

  init(): void {
    const { ctx } = this;
    const cap = (this.cap = Math.max(200, LOD.towns.cap | 0));
    const geo = houseGeometry();
    this.roof = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
    this.lit = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1);
    this.roof.setUsage(THREE.DynamicDrawUsage);
    this.lit.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iRoof', this.roof);
    geo.setAttribute('iLit', this.lit);
    const mat = farTownMaterial();
    const m = new THREE.InstancedMesh(geo, mat, cap);
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.instanceColor.setUsage(THREE.DynamicDrawUsage);
    m.name = 'z04.farTowns';
    m.count = 0;
    m.visible = false;
    m.frustumCulled = false; // far squash: drawn beyond the far plane
    m.matrixAutoUpdate = false;
    m.userData.owner = 'lod';
    m.userData.noOriginShift = true; // rewritten from ABSOLUTE anchors on a shift
    ctx.engine.scene.add(m);
    this.mesh = m;
    try {
      warmMaterials(ctx, [{ material: mat, instanced: 'color', geometry: geo }]);
    } catch {
      /* optional */
    }
    const ev = ctx.events;
    this.offs.push(
      ev.on('towns.loaded', (e) => {
        this.scanT = 0;
        const t = this.real(e.key);
        if (!t) return;
        this.down.delete(e.key);
        try {
          this.put(t.L);
        } catch (err) {
          this.fail(err);
        }
      }),
      ev.on('towns.unloaded', (e) => {
        this.scanT = 0;
        if (e.down?.length) this.setDown(e.key, e.down);
      }),
      // a far blast can level a lot of a town that is loaded elsewhere (another focus): D02 names the set
      ev.on('citydamage.down', (e) => {
        if (!e.set.startsWith('town-')) return;
        const t = this.real(e.set);
        if (t) this.setDown(e.set, [e.lot - t.lotBase]);
      }),
      ev.on('damage.restored', (e) => {
        if (!this.down.size) return;
        this.downVersion++;
        this.scanT = 0;
        if (!e.near) return this.down.clear();
        const o = ctx.origin.offset, r = (e.radius ?? 100) + 300;
        for (const k of this.down.keys()) {
          const t = this.towns.get(k);
          if (t && len2(t.ax - o.x - e.near.x, t.az - o.z - e.near.z) < r) this.down.delete(k);
        }
      }),
    );
  }

  private real(key: string): Town | null {
    return this.ctx.features.towns?.nearest?.().find((t) => t.key === key) ?? null;
  }

  private setDown(key: string, lots: number[]): void {
    let s = this.down.get(key);
    if (!s) this.down.set(key, (s = new Set()));
    for (const l of lots) s.add(l);
    this.downVersion++;
  }

  /** T5 hook (FR-0010, `wait loaded`): a far town is being fetched. */
  get loading(): boolean {
    return this.job !== null;
  }

  /** Per rendered frame (the lod feature's uiUpdate). */
  tick(realDt: number): void {
    if (!this.mesh) return;
    this.time += realDt;
    if ((this.scanT -= realDt) > 0) return;
    this.scanT = 0.5;
    try {
      this.scan();
    } catch (err) {
      this.fail(err);
    }
  }

  /** Scenery must never stop a take: no far towns for 30 s, one warning (`lod towns` / gca.json() show the error). */
  private fail(err: unknown): void {
    const msg = err instanceof Error ? err.message : String(err);
    if (this.stats.error !== msg) console.warn('[lod] far towns paused:', err);
    this.stats.error = msg;
    this.stats.towns = this.stats.buildings = 0;
    this.shown.length = 0;
    this.sig = '';
    this.job = null;
    this.scanT = 30;
    if (this.mesh) {
      this.mesh.count = 0;
      this.mesh.visible = false;
    }
  }

  private scan(): void {
    const { ctx } = this;
    const api = ctx.features.towns;
    const C = LOD.towns;
    if (this.seed !== CONFIG.game.seed) {
      this.seed = CONFIG.game.seed;
      this.towns.clear();
      this.down.clear();
      this.skip.clear();
      this.job = null;
      this.sig = '';
    }
    if (!C.on || typeof api?.known !== 'function' || typeof api.nearest !== 'function' || earthHidden(ctx)) {
      if (this.shown.length || this.sig) {
        this.shown.length = 0;
        this.sig = '';
        this.write();
      }
      return;
    }
    const cam = ctx.engine.camera.position, o = ctx.origin.offset;
    const cx = cam.x + o.x, cz = cam.z + o.z;
    const reach = Math.min(C.reach, (ctx.quality.current.farViewKm || 20) * 1000);
    const built = new Set(api.nearest().map((t) => t.key));
    const cut = new Set(api.cutKeys?.() ?? []);
    const was = new Set(this.shown.map((t) => t.key));
    this.shown.length = 0;
    let want: TownSite | null = null;
    let sig = `${this.downVersion}`;
    let n = 0;
    const low = ctx.quality.level === 'low';
    const cap = Math.min(this.cap, low ? C.capLow : this.cap);
    for (const { site } of api.known(80)) {
      const d = len2(site.ax - cx, site.az - cz);
      if (d > reach || built.has(site.key)) continue;
      const t = this.towns.get(site.key);
      // (a little hysteresis: the haze breathes with the weather and the altitude)
      if (hazeAt(d, cam.y, t?.y ?? 20) > C.maxHaze + (was.has(site.key) ? 0.01 : 0)) continue;
      if (!t) {
        if (!want && !((this.skip.get(site.key) ?? -1) > this.time)) want = site;
        continue;
      }
      if (n + t.n > cap) continue;
      n += t.n;
      this.shown.push(t);
      sig += `|${t.key}${cut.has(t.key) ? '*' : ''}`;
    }
    if (sig !== this.sig) {
      this.sig = sig;
      this.write(cut);
    }
    this.fetch(want);
  }

  /** One town at a time: route (worker) → layout (one task slice) → silhouette data. */
  private fetch(want: TownSite | null): void {
    const j = this.job;
    const roads = this.ctx.highways as unknown as FarRoads | undefined;
    if (!j) {
      if (!want) return;
      if (peekRoute(want.edge) !== undefined) {
        this.job = { site: want, id: 0, t: this.time };
        this.layout(this.job);
        return;
      }
      const r = 60;
      const id = roads?.farRoutes?.(want.ax - r, want.az - r, want.ax + r, want.az + r) ?? 0;
      if (id) this.job = { site: want, id, t: this.time };
      else this.skip.set(want.key, this.time + 20); // no worker: the streamer's own routes will do
      return;
    }
    if (!j.id) return; // its layout slice is queued
    if (peekRoute(j.site.edge) !== undefined) {
      j.id = 0;
      this.layout(j);
    } else if (!roads?.farRoutesPending?.(j.id) || this.time - j.t > 30) {
      this.skip.set(j.site.key, this.time + 60);
      this.job = null;
    }
  }

  private layout(j: { site: TownSite }): void {
    this.ctx.tasks.enqueue(
      'lod.towns',
      () => {
        if (this.job !== j) return; // another seed meanwhile
        this.job = null;
        try {
          const r = peekRoute(j.site.edge);
          const L = r ? layoutTown(j.site, r) : null;
          if (L) this.put(L);
          else this.skip.set(j.site.key, r === undefined ? this.time + 60 : Infinity);
          this.scanT = 0;
        } catch (err) {
          this.skip.set(j.site.key, Infinity); // this one town only
          this.fail(err);
        }
      },
      -1,
    );
  }

  /** Keep a town's silhouette (≈ 5 kB). */
  private put(L: TownLayout): void {
    const key = L.site.key;
    if (this.towns.has(key)) return;
    const w = L.tower;
    const n = L.lots.length + (w ? 2 : 0);
    const data = new Float32Array(n * S);
    const lots = new Int16Array(n);
    const y0 = L.square.y;
    let k = 0;
    const put = (lot: number, x: number, y: number, z: number, sx: number, sy: number, sz: number, yaw: number, rh: number, wall: number, roof: number, shade: number, lit: number) => {
      const i = k * S;
      lots[k++] = lot;
      data[i] = x - L.cx;
      data[i + 1] = y - y0;
      data[i + 2] = z - L.cz;
      data[i + 3] = sx;
      data[i + 4] = sy;
      data[i + 5] = sz;
      data[i + 6] = yaw;
      data[i + 7] = rh;
      _c.setHex(wall).multiplyScalar(shade).toArray(data, i + 8);
      _c.setHex(roof).toArray(data, i + 11);
      data[i + 14] = lit;
    };
    L.lots.forEach((lot, i) => {
      const b = lot.box, r = lot.roof;
      // the ridge runs along the roof's local X: turn the box with it
      const side = !!r && Math.abs(Math.sin(r.yaw - b.yaw)) > 0.7;
      const yaw = r ? r.yaw : b.yaw;
      // (0.84: the windows, averaged into the wall)
      put(i, b.x, b.y, b.z, side ? b.d : b.w, Math.max(1, b.h), side ? b.w : b.d, yaw, r ? r.h : 0, b.color, r ? r.color : b.color, 0.84, b.lit);
    });
    if (w) {
      const T = L.style.tower;
      put(-1, w.x, w.y, w.z, w.spread * 1.3, w.legH, w.spread * 1.3, w.yaw, 0, T.leg, T.leg, 0.7, 0);
      put(-1, w.x, w.y + w.legH, w.z, w.r * 1.8, w.tankH, w.r * 1.8, w.yaw, w.r * 0.5, T.tank, T.cap, 1, 0);
    }
    if (this.towns.size >= 160) {
      // forget the farthest
      let worst = '', wd = -1;
      for (const t of this.towns.values()) {
        const d = len2(t.ax - L.cx, t.az - L.cz);
        if (d > wd) {
          wd = d;
          worst = t.key;
        }
      }
      this.towns.delete(worst);
    }
    this.towns.set(key, { key, ax: L.cx, az: L.cz, y: y0, n: k, data, lots });
    this.stats.known = this.towns.size;
  }

  private cutNow: ReadonlySet<string> = new Set();

  /** Rewrite the instances (membership / ruins / power changed, origin shift). */
  private write(cut: ReadonlySet<string> = this.cutNow): void {
    this.cutNow = cut;
    const m = this.mesh;
    if (!m) return;
    const M = m.instanceMatrix.array as Float32Array, K = m.instanceColor!.array as Float32Array;
    const R = this.roof.array as Float32Array, Li = this.lit.array as Float32Array;
    const o = this.ctx.origin.offset;
    let q = 0;
    for (const t of this.shown) {
      const down = this.down.get(t.key);
      const D = t.data;
      const bx = t.ax - o.x, bz = t.az - o.z;
      const power = cut.has(t.key) ? 0 : 1;
      for (let k = 0; k < t.n && q < this.cap; k++, q++) {
        const i = k * S, a = q * 16;
        const ruin = !!down && down.has(t.lots[k]);
        const h = ruin ? Math.max(1, D[i + 4] * 0.15) : D[i + 4];
        const c = Math.cos(D[i + 6]), s = Math.sin(D[i + 6]);
        const w = D[i + 3], d = D[i + 5];
        M[a] = c * w;
        M[a + 1] = 0;
        M[a + 2] = -s * w;
        M[a + 3] = 0;
        M[a + 4] = 0;
        M[a + 5] = h;
        M[a + 6] = 0;
        M[a + 7] = 0;
        M[a + 8] = s * d;
        M[a + 9] = 0;
        M[a + 10] = c * d;
        M[a + 11] = 0;
        M[a + 12] = bx + D[i];
        M[a + 13] = t.y + D[i + 1];
        M[a + 14] = bz + D[i + 2];
        M[a + 15] = 1;
        const g = ruin ? 0.35 : 1;
        K[q * 3] = D[i + 8] * g;
        K[q * 3 + 1] = D[i + 9] * g;
        K[q * 3 + 2] = D[i + 10] * g;
        R[q * 4] = D[i + 11] * g;
        R[q * 4 + 1] = D[i + 12] * g;
        R[q * 4 + 2] = D[i + 13] * g;
        R[q * 4 + 3] = ruin ? 0 : D[i + 7] / h;
        Li[q] = ruin ? 0 : D[i + 14] * power;
      }
    }
    m.count = q;
    m.visible = q > 0;
    this.stats.towns = this.shown.length;
    this.stats.buildings = q;
    if (!q) return;
    setUpdateRange(m.instanceMatrix, q * 16);
    setUpdateRange(m.instanceColor!, q * 3);
    setUpdateRange(this.roof, q * 4);
    setUpdateRange(this.lit, q);
  }

  onOriginShift(): void {
    if (this.shown.length) this.write();
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.ctx.tasks.cancel('lod.towns');
    const m = this.mesh;
    if (!m) return;
    m.removeFromParent();
    m.geometry.dispose();
    (m.material as THREE.Material).dispose();
    m.dispose();
    this.mesh = null;
  }
}

/** Unit house: walls (y 0..1), a gable roof along X; aRoof = (roof colour 0/1, ridge 0/1: raised by iRoof.w). */
function houseGeometry(): THREE.BufferGeometry {
  const pos: number[] = [], nor: number[] = [], aRoof: number[] = [];
  const h = 0.5;
  const tri = (roof: number, nx: number, ny: number, nz: number, ...v: number[]) => {
    for (let i = 0; i < v.length; i += 4) {
      pos.push(v[i], v[i + 1], v[i + 2]);
      nor.push(nx, ny, nz);
      aRoof.push(roof, v[i + 3]);
    }
  };
  const quad = (roof: number, nx: number, ny: number, nz: number, a: number[], b: number[], c: number[], d: number[]) => tri(roof, nx, ny, nz, ...a, ...b, ...c, ...a, ...c, ...d);
  quad(0, 0, 0, 1, [-h, 0, h, 0], [h, 0, h, 0], [h, 1, h, 0], [-h, 1, h, 0]);
  quad(0, 0, 0, -1, [h, 0, -h, 0], [-h, 0, -h, 0], [-h, 1, -h, 0], [h, 1, -h, 0]);
  quad(0, 1, 0, 0, [h, 0, h, 0], [h, 0, -h, 0], [h, 1, -h, 0], [h, 1, h, 0]);
  quad(0, -1, 0, 0, [-h, 0, -h, 0], [-h, 0, h, 0], [-h, 1, h, 0], [-h, 1, -h, 0]);
  // gable ends (wall), slopes (roof)
  tri(0, 1, 0, 0, h, 1, h, 0, h, 1, -h, 0, h, 1, 0, 1);
  tri(0, -1, 0, 0, -h, 1, -h, 0, -h, 1, h, 0, -h, 1, 0, 1);
  quad(1, 0, 1, 0, [-h, 1, h, 0], [h, 1, h, 0], [h, 1, 0, 1], [-h, 1, 0, 1]);
  quad(1, 0, 1, 0, [h, 1, -h, 0], [-h, 1, -h, 0], [-h, 1, 0, 1], [h, 1, 0, 1]);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('aRoof', new THREE.Float32BufferAttribute(aRoof, 2));
  g.name = 'z04.house';
  return g;
}

function farTownMaterial(): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ flatShading: true, roughness: 0.9, metalness: 0, fog: false });
  m.name = 'z04.farTowns';
  m.onBeforeCompile = (shader) => {
    addTerrainFar(shader);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec2 aRoof;\nattribute vec4 iRoof;\nattribute float iLit;\nvarying float vFtLit;')
      .replace('#include <color_vertex>', '#include <color_vertex>\nif (aRoof.x > 0.5) vColor.rgb = iRoof.rgb;\nvFtLit = aRoof.x > 0.5 ? 0.0 : iLit;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed.y += aRoof.y * iRoof.w;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vFtLit;')
      // the city skyline's window light (skyline.ts), averaged: a far window is smaller than a pixel
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += vec3(1.0, 0.76, 0.42) * vFtLit * uNight * 0.68;');
  };
  m.customProgramCacheKey = () => 'z04-fartowns-v1';
  return m;
}
