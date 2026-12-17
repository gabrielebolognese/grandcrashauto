import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { addTerrainFar } from '../../terrain/material';
import type { BoxPart } from '../../world/gen/model';
import { addUpdateRange } from '../../core/nogc';
import { len2 } from '../../core/math';
import { LOD } from './config';
import { warmMaterials } from '../../core/warm';

/**
 * Z04 · The home city's far skyline: every tall building part as one inset box (5 faces) in ONE merged geometry,
 * drawn through ctx.lod (forced 'far' level = one InstancedPool draw) with the W04 far squash + haze, so the
 * downtown towers stand on the horizon from 20–40 km instead of vanishing at the camera far plane.
 *  - Per building hand-off: the vertex shader collapses every box whose centre is nearer than cut0 × camera far (the
 *    real building draws there) and dithers it in up to cut1 × far: the skyline only fills in what the far plane clips.
 *  - The skyline remembers (D02): 'citydamage.down' on the home city drops that lot's boxes to a stump (in place, one
 *    partial upload); F10's far plume already rises from it. A lot the world shows again (restore) stands back up.
 *  - Night: procedural window grid (lit share = the part's `lit`), averaged to a warm glow where windows go sub-pixel.
 */

const TOPS = [2, 3, 6, 7, 10, 11, 14, 15, 16, 17, 18, 19];
const V_PER = 20;

interface PartRec {
  v0: number;
  y0: number;
  y1: number;
  h: number;
}

type WorldLike = { layout?: { boxParts?: BoxPart[] }; buildings?: { hiddenLots?: Set<number> } };

/** One building part on a skyline (ABSOLUTE centre + bottom; a world BoxPart fits as-is). */
export interface SkylineBox {
  cx: number;
  cz: number;
  /** Bottom (m). */
  y: number;
  w: number;
  d: number;
  h: number;
  yaw?: number;
  /** 0xRRGGBB (sRGB). */
  color: number;
  /** Lit-window share at night (0..1, default 0.4). */
  lit?: number;
  seed?: number;
  /** Height of the part's bottom above its building's ground (floor rhythm of the windows). */
  baseOff?: number;
  /** Building id: `fell(lot)` drops every part of it to a stump. */
  lot?: number;
}

export interface SkylineOpts {
  /** D02 set name: 'citydamage.down' of this set fells the lot on the skyline. */
  damageSet?: string;
  /** Lots the owner currently hides (a felled lot that is no longer hidden stands back up; polled every 2 s). */
  hiddenLots?: () => ReadonlySet<number> | null | undefined;
}

/** What `ctx.features.lod.skyline(…)` hands back. */
export interface SkylineHandle {
  fell(lot: number): void;
  stand(lot: number): void;
  readonly count: number;
  dispose(): void;
}

/** The home city: World's layout parts (ABSOLUTE), D02 set 'city', the world's hidden lots. */
export function homeCitySkyline(ctx: GameContext): Skyline {
  const w = () => ctx.world as unknown as WorldLike;
  return new Skyline(ctx, 'lod.skyline', () => w().layout?.boxParts, { damageSet: 'city', hiddenLots: () => w().buildings?.hiddenLots });
}

export class Skyline implements SkylineHandle {
  private geo: THREE.BufferGeometry | null = null;
  private mat: THREE.MeshStandardMaterial | null = null;
  private uCut = { value: new THREE.Vector2(1e9, 1e9 + 1) };
  private uWinOn = { value: 1 };
  private id = -1;
  private ax = 0;
  private az = 0;
  private radius = 0;
  private parts: PartRec[] = [];
  private byLot = new Map<number, number[]>();
  private dead = new Set<number>();
  private checkT = 0;
  private offs: (() => void)[] = [];
  /** Lots felled on the skyline since boot (agent state). */
  felled = 0;

  constructor(
    private ctx: GameContext,
    readonly owner: string,
    private source: () => readonly SkylineBox[] | null | undefined,
    private opts: SkylineOpts = {},
  ) {}

  get built(): boolean {
    return !!this.geo;
  }

  get shown(): boolean {
    return this.id >= 0;
  }

  get count(): number {
    return this.parts.length;
  }

  init(): void {
    this.ctx.tasks.enqueue('lod', () => {
      try {
        this.build();
      } catch (err) {
        console.warn('[lod] skyline build failed', err);
      }
    });
    const set = this.opts.damageSet;
    if (set)
      this.offs.push(
        this.ctx.events.on('citydamage.down', (e) => {
          if (e.set === set) this.fell(e.lot);
        }),
      );
  }

  private build(): void {
    const all = this.source();
    if (!all || !all.length) return;
    const S = LOD.skyline;
    const low = this.ctx.quality.level === 'low';
    const cap = Math.max(50, (low ? S.capLow : S.cap) | 0);
    const pick = all.filter((p) => p.y + p.h >= S.minTop && p.w * p.d >= 30).sort((a, b) => b.y + b.h - (a.y + a.h));
    if (pick.length > cap) pick.length = cap;
    if (!pick.length) return;
    let sx = 0, sz = 0;
    for (const p of pick) {
      sx += p.cx;
      sz += p.cz;
    }
    const AX = sx / pick.length, AZ = sz / pick.length;
    let R = 0;
    for (const p of pick) R = Math.max(R, len2(p.cx - AX, p.cz - AZ) + Math.max(p.w, p.d) * 0.71);
    const n = pick.length;
    const pos = new Float32Array(n * V_PER * 3);
    const col = new Float32Array(n * V_PER * 3);
    const aB = new Float32Array(n * V_PER * 4);
    const aW = new Float32Array(n * V_PER * 2);
    const idx = new Uint32Array(n * 30);
    const c = new THREE.Color();
    const ins = S.inset;
    let v = 0, ii = 0;
    const put = (x: number, y: number, z: number, u: number, wv: number) => {
      pos[v * 3] = x;
      pos[v * 3 + 1] = y;
      pos[v * 3 + 2] = z;
      col[v * 3] = c.r;
      col[v * 3 + 1] = c.g;
      col[v * 3 + 2] = c.b;
      aW[v * 2] = u;
      aW[v * 2 + 1] = wv;
      v++;
    };
    const quad = (a: number) => {
      idx[ii++] = a;
      idx[ii++] = a + 1;
      idx[ii++] = a + 2;
      idx[ii++] = a;
      idx[ii++] = a + 2;
      idx[ii++] = a + 3;
    };
    this.parts.length = 0;
    this.byLot.clear();
    for (let k = 0; k < n; k++) {
      const p = pick[k];
      const v0 = v;
      c.setHex(p.color);
      const yaw = p.yaw ?? 0, seed = p.seed ?? (k * 0.618) % 1, baseOff = p.baseOff ?? 0;
      const cs = Math.cos(yaw), sn = Math.sin(yaw);
      const ox = p.cx - AX, oz = p.cz - AZ;
      const hw = (p.w / 2) * ins, hd = (p.d / 2) * ins;
      const y0 = p.y, y1 = p.y + p.h * 0.995;
      const tx = (x: number, z: number) => ox + x * cs + z * sn;
      const tz = (x: number, z: number) => oz - x * sn + z * cs;
      const seedU = (seed * 97) % 13;
      // four sides: outward n (nx, nz), half extent along n (e) and along the face (t); right = (nz, -nx)
      for (let f = 0; f < 4; f++) {
        const nx = f === 0 ? 1 : f === 1 ? -1 : 0, nz = f === 2 ? 1 : f === 3 ? -1 : 0;
        const e = nx !== 0 ? hw : hd, t = nx !== 0 ? hd : hw;
        const rx = nz, rz = -nx;
        const fx = nx * e, fz = nz * e;
        const blx = fx - rx * t, blz = fz - rz * t, brx = fx + rx * t, brz = fz + rz * t;
        const vb = baseOff;
        put(tx(blx, blz), y0, tz(blx, blz), seedU, vb);
        put(tx(brx, brz), y0, tz(brx, brz), seedU + 2 * t, vb);
        put(tx(brx, brz), y1, tz(brx, brz), seedU + 2 * t, vb + p.h);
        put(tx(blx, blz), y1, tz(blx, blz), seedU, vb + p.h);
        quad(v - 4);
      }
      put(tx(-hw, -hd), y1, tz(-hw, -hd), -1, -1);
      put(tx(-hw, hd), y1, tz(-hw, hd), -1, -1);
      put(tx(hw, hd), y1, tz(hw, hd), -1, -1);
      put(tx(hw, -hd), y1, tz(hw, -hd), -1, -1);
      quad(v - 4);
      for (let j = v0; j < v; j++) {
        aB[j * 4] = ox;
        aB[j * 4 + 1] = oz;
        aB[j * 4 + 2] = seed;
        aB[j * 4 + 3] = Math.max(0.05, Math.min(1, p.lit ?? 0.4));
      }
      this.parts.push({ v0, y0, y1, h: p.h });
      if (p.lot !== undefined && p.lot >= 0) {
        let l = this.byLot.get(p.lot);
        if (!l) this.byLot.set(p.lot, (l = []));
        l.push(k);
      }
    }
    const g = new THREE.BufferGeometry();
    const pa = new THREE.BufferAttribute(pos, 3);
    pa.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', pa);
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setAttribute('aB', new THREE.BufferAttribute(aB, 4));
    g.setAttribute('aW', new THREE.BufferAttribute(aW, 2));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeBoundingSphere();
    g.name = 'z04.skyline';
    this.geo = g;
    this.mat = skylineMaterial(this.uCut, this.uWinOn);
    try {
      warmMaterials(this.ctx, [{ material: this.mat, instanced: true, geometry: g }]);
    } catch {
      /* optional */
    }
    this.ax = AX + 0; // layout parts are ABSOLUTE (generated at offset 0, never shifted)
    this.az = AZ;
    this.radius = R;
    for (const lot of this.dead) this.setLot(lot, true);
  }

  /** Per frame (feature uiUpdate): the hand-off distances; the entry exists only when some box can be beyond the cut. */
  tick(dt: number): void {
    const lod = this.ctx.lod;
    if (!this.geo || !this.mat || !lod) return;
    const S = LOD.skyline;
    const cam = this.ctx.engine.camera;
    const far = cam.far;
    this.uCut.value.set(far * S.cut0, far * Math.max(S.cut0 + 0.01, S.cut1));
    this.uWinOn.value = S.windows > 0 ? 1 : 0;
    const o = this.ctx.origin.offset;
    const d = len2(cam.position.x + o.x - this.ax, cam.position.z + o.z - this.az);
    const need = S.on && d + this.radius > far * S.cut0;
    if (need && this.id < 0) {
      this.id = lod.add({ owner: this.owner, ax: this.ax, ay: 0, az: this.az, radius: this.radius, far: this.geo, material: this.mat, force: 2 });
    } else if (!need && this.id >= 0) {
      lod.remove(this.id);
      this.id = -1;
    }
    // restore: a felled lot the world draws again stands back up on the skyline
    if (this.dead.size && (this.checkT += dt) > 2) {
      this.checkT = 0;
      const hidden = this.opts.hiddenLots?.();
      if (hidden)
        for (const lot of this.dead)
          if (!hidden.has(lot)) {
            this.dead.delete(lot);
            this.setLot(lot, false);
          }
    }
  }

  /** Stand a felled lot back up. */
  stand(lot: number): void {
    if (!this.dead.delete(lot)) return;
    this.setLot(lot, false);
  }

  /** D02: a lot came down → its boxes drop to a stump on the far skyline. */
  fell(lot: number): void {
    if (this.dead.has(lot)) return;
    this.dead.add(lot);
    this.felled++;
    this.setLot(lot, true);
  }

  private setLot(lot: number, down: boolean): void {
    const list = this.byLot.get(lot);
    const g = this.geo;
    if (!list || !g) return;
    const pa = g.getAttribute('position') as THREE.BufferAttribute;
    const A = pa.array as Float32Array;
    const stump = LOD.skyline.stump;
    for (const k of list) {
      const p = this.parts[k];
      const y = down ? p.y0 + Math.max(2, Math.min(p.h, p.h * stump)) : p.y1;
      for (const t of TOPS) A[(p.v0 + t) * 3 + 1] = y;
      addUpdateRange(pa, p.v0 * 3, V_PER * 3);
    }
  }

  /** Force a lot down / up (the `lod skyline fell <lot>` debug command). */
  debugFell(lot?: number): number {
    if (lot === undefined) {
      for (const k of this.byLot.keys())
        if (!this.dead.has(k)) {
          lot = k;
          break;
        }
    }
    if (lot === undefined || !this.byLot.has(lot)) return -1;
    this.fell(lot);
    return lot;
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    if (this.id >= 0) this.ctx.lod?.remove(this.id);
    this.id = -1;
    this.geo?.dispose();
    this.mat?.dispose();
    this.geo = null;
    this.mat = null;
  }
}

function skylineMaterial(uCut: { value: THREE.Vector2 }, uWinOn: { value: number }): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.82, metalness: 0.05, fog: false });
  m.name = 'z04.skyline';
  m.onBeforeCompile = (shader) => {
    shader.uniforms.uCut = uCut;
    shader.uniforms.uWinOn = uWinOn;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\nattribute vec4 aB;\nattribute vec2 aW;\nuniform vec2 uCut;\nvarying vec2 vSW;\nvarying vec2 vSSeed;\nvarying float vSCut;`)
      .replace(
        '#include <fog_vertex>',
        `#include <fog_vertex>
{
  vec4 sbc = vec4(aB.x, 0.0, aB.y, 1.0);
  #ifdef USE_INSTANCING
  sbc = instanceMatrix * sbc;
  #endif
  sbc = modelMatrix * sbc;
  float sbd = length(sbc.xz - cameraPosition.xz);
  vSCut = smoothstep(uCut.x, uCut.y, sbd);
  vSW = aW;
  vSSeed = aB.zw;
  if (sbd < uCut.x) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}`,
      );
    // after ours: its world position + far squash go right behind fog_vertex, our cut (above) still wins
    addTerrainFar(shader);
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uWinOn;
varying vec2 vSW;
varying vec2 vSSeed;
varying float vSCut;
const float S_BAYER[16] = float[16](0.0, 8.0, 2.0, 10.0, 12.0, 4.0, 14.0, 6.0, 3.0, 11.0, 1.0, 9.0, 15.0, 7.0, 13.0, 5.0);`,
      )
      .replace(
        '#include <clipping_planes_fragment>',
        `#include <clipping_planes_fragment>
if (vSCut < 0.999) {
  vec2 sbq = mod(floor(gl_FragCoord.xy), 4.0);
  if ((S_BAYER[int(sbq.x) + int(sbq.y) * 4] + 0.5) / 16.0 >= vSCut) discard;
}`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
float sWin = 0.0;
float sLit = 0.0;
if (vSW.x >= 0.0 && uWinOn > 0.5) {
  vec2 wc = vec2(vSW.x / 3.6, vSW.y / 3.4);
  vec2 wf = fract(wc);
  float aa = clamp(length(fwidth(wc)), 0.0, 1.0);
  float win = step(0.18, wf.x) * step(wf.x, 0.82) * step(0.28, wf.y) * step(wf.y, 0.82);
  float hs = fract(sin(dot(floor(wc) + vSSeed.x * 37.0, vec2(12.9898, 78.233))) * 43758.5453);
  float k = smoothstep(0.35, 0.9, aa);
  sWin = mix(win, 0.38, k);
  sLit = mix(win * step(1.0 - vSSeed.y, hs), 0.38 * vSSeed.y, k);
}
diffuseColor.rgb *= 1.0 - sWin * 0.3 * (1.0 - uNight);`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
totalEmissiveRadiance += vec3(1.0, 0.76, 0.42) * sLit * uNight * 1.8;`,
      );
  };
  m.customProgramCacheKey = () => 'z04-skyline-v1';
  return m;
}
