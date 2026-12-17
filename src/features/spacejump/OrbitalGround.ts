import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { SKY_UNIFORMS } from '../../world/env/shaders';
import { SJ } from './config';

/**
 * Y07 · the orbital ground: what you see below 8 km of air. ONE mesh (≤ 257² grid over 131 km + a skirt of rings to
 * the horizon), heights from the seeded terrain baked in a worker, textured with the U02 map tile generator (biome
 * colours, water, hillshade): a coarse 512² tile first (≈ 1 s), then the fine tiles (2048² high / 1024² low) uploaded
 * once complete. Vertex shader: fake curvature (drop d² / 2R × k) + a small drop under the real terrain (no z-fight);
 * fragment: sun / ambient light, aerial haze from an exponential atmosphere (bright limb), edge fade. noOriginShift:
 * placed every frame from its ABSOLUTE bake centre. Re-baked 22 km away; disposed 60 s after you came down.
 */

const W_LEVEL = 8; // coarse tile: 256 m / px × 512 px = 131,072 m
const TILE_PX = 512;
const WIDTH = TILE_PX * 256;
const HALF = WIDTH / 2;
const RINGS = 12;

const VERT = /* glsl */ `
uniform vec3 uCam;
uniform float uCurveK;
uniform float uDrop;
uniform float uHalf;
varying vec2 vUv;
varying vec3 vN;
varying float vH;
varying vec3 vW;
varying float vR;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec2 d = wp.xz - uCam.xz;
  vH = position.y;
  wp.y -= dot(d, d) * uCurveK + uDrop;
  vW = wp.xyz;
  vUv = position.xz / (2.0 * uHalf) + 0.5;
  vN = normal;
  vR = length(position.xz);
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const FRAG = /* glsl */ `
uniform sampler2D uMap;
uniform vec3 uFarCol;
uniform vec3 uCam;
uniform vec3 uLightDir;
uniform vec3 uSunLight;
uniform vec3 uAmbient;
uniform vec3 uHazeCol;
uniform float uBeta;
uniform float uOpacity;
uniform float uROut;
varying vec2 vUv;
varying vec3 vN;
varying float vH;
varying vec3 vW;
varying float vR;
void main() {
  vec2 q = abs(vUv - 0.5);
  float outK = smoothstep(0.46, 0.5, max(q.x, q.y));
  vec3 alb = mix(texture2D(uMap, clamp(vUv, 0.0, 1.0)).rgb, uFarCol, outK);
  vec3 n = normalize(vN);
  float ndl = max(dot(n, uLightDir), 0.0);
  vec3 col = alb * (uSunLight * ndl + uAmbient * 1.15) * 0.3183;
  // aerial perspective through an exponential atmosphere (scale height 8.5 km): optical depth along the ray
  vec3 v = vW - uCam;
  float D = length(v);
  float h0 = max(uCam.y, 0.0);
  float h1 = max(vH, 0.0);
  float r0 = exp(-h0 / 8500.0);
  float r1 = exp(-h1 / 8500.0);
  float dh = h0 - h1;
  float avg = abs(dh) > 1.0 ? (r1 - r0) * 8500.0 / dh : r1;
  float hz = 1.0 - exp(-uBeta * D * avg);
  col = mix(col, uHazeCol, hz);
  float a = uOpacity * (1.0 - smoothstep(uROut * 0.8, uROut, vR));
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

interface Slot {
  w: Worker;
  busy: number;
  dead: boolean;
}

interface Job {
  kind: 'mesh' | 'coarse' | 'fine';
  gen: number;
  msg: Record<string, unknown>;
  ti?: number;
  tj?: number;
}

function ringSettings(): Record<string, unknown> | undefined {
  try {
    return JSON.parse(JSON.stringify(CONFIG.terrain.rings)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

const _c = new THREE.Color();

export class OrbitalGround {
  readonly mesh: THREE.Mesh;
  private mat: THREE.ShaderMaterial;
  private geo: THREE.BufferGeometry | null = null;
  private coarseTex: THREE.DataTexture | null = null;
  private fineTex: THREE.DataTexture | null = null;
  private fine: Uint8Array | null = null;
  private fineSize = 0;
  private fineLeft = 0;
  private blank: THREE.DataTexture;
  private slots: Slot[] = [];
  private queue: Job[] = [];
  private jobs = new Map<number, Job>();
  private seq = 0;
  private gen = 0;
  /** ABSOLUTE centre of the shown mesh / of the bake in progress. */
  cx = NaN;
  cz = NaN;
  private bx = NaN;
  private bz = NaN;
  private pendingGeo: THREE.BufferGeometry | null = null;
  private pendingCoarse: THREE.DataTexture | null = null;
  private pendingFine: THREE.DataTexture | null = null;
  private placeholder: THREE.BufferGeometry;
  private pendingFar = new THREE.Color(0.3, 0.42, 0.36);
  /** 'none' | 'baking' | 'coarse' | 'fine' (agent state). */
  stage = 'none';
  bakeMs = 0;
  private bakeT0 = 0;
  bakes = 0;
  /** No workers on this device: the orbital view stays off (no main-thread 2048² bake). */
  private failed = false;

  constructor(private ctx: GameContext) {
    this.blank = new THREE.DataTexture(new Uint8Array([70, 110, 90, 255]), 1, 1);
    this.blank.needsUpdate = true;
    this.mat = new THREE.ShaderMaterial({
      name: 'spacejump.orbital',
      uniforms: {
        uMap: { value: this.blank },
        uFarCol: { value: new THREE.Color(0.3, 0.42, 0.36) },
        uCam: { value: new THREE.Vector3() },
        uCurveK: { value: 0 },
        uDrop: { value: 0 },
        uHalf: { value: HALF },
        uLightDir: GLOBAL_UNIFORMS.uSunDir,
        uSunLight: SKY_UNIFORMS.uSunLight,
        uAmbient: SKY_UNIFORMS.uAmbient,
        uHazeCol: { value: new THREE.Color(0.35, 0.55, 0.9) },
        uBeta: { value: SJ.hazeBeta },
        uOpacity: { value: 0 },
        uROut: { value: SJ.skirtR },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: true,
      side: THREE.DoubleSide,
      fog: false,
    });
    // placeholder geometry with the real attribute set (the program compiles at boot)
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3));
    g.setIndex(new THREE.BufferAttribute(new Uint32Array([0, 1, 2]), 1));
    this.placeholder = g;
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.name = 'spacejump.orbital';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -5; // first of the transparents: water, clouds, smoke blend over it
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'spacejump';
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
  }

  get ready(): boolean {
    return this.geo !== null;
  }

  get busy(): boolean {
    return this.jobs.size > 0 || this.queue.length > 0;
  }

  private low(): boolean {
    return this.ctx.quality.level === 'low' || !!this.ctx.quality.isMobile;
  }

  private workers(): Slot[] {
    if (this.slots.length) return this.slots;
    const n = Math.max(1, Math.min(2, (navigator.hardwareConcurrency || 2) - 1));
    for (let i = 0; i < n; i++) {
      try {
        const w = new Worker(new URL('./orbitWorker.ts', import.meta.url), { type: 'module' });
        const slot: Slot = { w, busy: 0, dead: false };
        w.onmessage = (e) => this.onMsg(slot, e.data as Record<string, unknown>);
        w.onerror = (e) => {
          console.warn('[spacejump] orbital worker failed', e.message);
          slot.dead = true;
          slot.busy = 0;
        };
        w.postMessage({ type: 'init', seed: CONFIG.game.seed, coast: { ...CONFIG.world.coast }, waterLevel: CONFIG.world.waterLevel, rings: ringSettings() });
        this.slots.push(slot);
      } catch (err) {
        console.warn('[spacejump] workers unavailable', err);
        break;
      }
    }
    return this.slots;
  }

  /** Bake around ABSOLUTE (ax, az) unless the shown / baking centre is close enough. */
  ensure(ax: number, az: number): void {
    if (this.failed) return;
    const near = (x: number, z: number) => x === x && Math.abs(x - ax) < SJ.rebakeDist && Math.abs(z - az) < SJ.rebakeDist;
    if (this.busy ? near(this.bx, this.bz) : near(this.cx, this.cz)) return;
    this.bake(ax, az);
  }

  private bake(ax: number, az: number): void {
    const snap = 2048;
    const cx = Math.round(ax / snap) * snap;
    const cz = Math.round(az / snap) * snap;
    this.gen++;
    this.queue.length = 0;
    this.jobs.clear();
    this.pendingGeo?.dispose();
    this.pendingGeo = null;
    this.pendingCoarse?.dispose();
    this.pendingCoarse = null;
    this.pendingFine?.dispose();
    this.pendingFine = null;
    this.bx = cx;
    this.bz = cz;
    this.bakeT0 = performance.now();
    this.stage = 'baking';
    this.bakes++;
    const low = this.low();
    const n = low ? SJ.gridLow : SJ.grid;
    const g = this.gen;
    this.queue.push({ kind: 'mesh', gen: g, msg: { type: 'mesh', cx, cz, n, half: HALF, rOut: SJ.skirtR, rings: RINGS } });
    const x0 = cx - HALF;
    const z0 = cz - HALF;
    const tw = TILE_PX * Math.pow(2, W_LEVEL);
    this.queue.push({ kind: 'coarse', gen: g, msg: { type: 'tile', level: W_LEVEL, tx: x0 / tw, tz: z0 / tw, size: TILE_PX } });
    // fine tiles: 4 × 4 at 64 m / px (2048²) or 2 × 2 at 128 m / px (1024²)
    const per = low ? 2 : 4;
    const lvl = low ? 7 : 6;
    const ftw = TILE_PX * Math.pow(2, lvl);
    this.fineSize = per * TILE_PX;
    this.fine = new Uint8Array(this.fineSize * this.fineSize * 4);
    this.fineLeft = per * per;
    // centre tiles first (what you look at)
    const order: [number, number][] = [];
    for (let j = 0; j < per; j++) for (let i = 0; i < per; i++) order.push([i, j]);
    const mid = (per - 1) / 2;
    order.sort((a, b) => Math.abs(a[0] - mid) + Math.abs(a[1] - mid) - (Math.abs(b[0] - mid) + Math.abs(b[1] - mid)));
    for (const [i, j] of order) {
      this.queue.push({ kind: 'fine', gen: g, ti: i, tj: j, msg: { type: 'tile', level: lvl, tx: (x0 + i * ftw) / ftw, tz: (z0 + j * ftw) / ftw, size: TILE_PX } });
    }
    this.pump();
  }

  private pump(): void {
    const slots = this.workers();
    if (!slots.length) {
      this.queue.length = 0;
      this.stage = 'no workers';
      this.failed = true;
      return;
    }
    for (const s of slots) {
      if (s.dead || s.busy || !this.queue.length) continue;
      const job = this.queue.shift()!;
      const id = ++this.seq;
      this.jobs.set(id, job);
      s.busy = id;
      try {
        s.w.postMessage({ ...job.msg, id });
      } catch {
        s.busy = 0;
        this.jobs.delete(id);
      }
    }
  }

  private onMsg(slot: Slot, m: Record<string, unknown>): void {
    const id = m.id as number;
    if (slot.busy === id) slot.busy = 0;
    const job = this.jobs.get(id);
    this.jobs.delete(id);
    if (job && job.gen === this.gen && m.type !== 'error') {
      try {
        if (job.kind === 'mesh') this.onMesh(m);
        else if (job.kind === 'coarse') this.onCoarse(new Uint8Array(m.pixels as ArrayBuffer));
        else this.onFine(job, new Uint8Array(m.pixels as ArrayBuffer));
      } catch (err) {
        console.warn('[spacejump] orbital bake step failed', err);
      }
    } else if (m.type === 'error') console.warn('[spacejump] orbital worker:', m.msg);
    this.pump();
  }

  private onMesh(m: Record<string, unknown>): void {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(m.pos as ArrayBuffer), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(m.nor as ArrayBuffer), 3));
    g.setIndex(new THREE.BufferAttribute(new Uint32Array(m.idx as ArrayBuffer), 1));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), SJ.skirtR);
    this.pendingGeo = g;
    this.tryShow();
  }

  private texture(data: Uint8Array, size: number): THREE.DataTexture {
    const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
    t.colorSpace = THREE.SRGBColorSpace;
    t.generateMipmaps = true;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    t.anisotropy = this.low() ? 2 : 8;
    t.needsUpdate = true;
    return t;
  }

  private onCoarse(px: Uint8Array): void {
    // the far albedo beyond the texture = the mean of its border
    let r = 0, g = 0, b = 0, n = 0;
    const S = TILE_PX;
    for (let i = 0; i < S; i += 8) {
      for (const [x, z] of [[i, 0], [i, S - 1], [0, i], [S - 1, i]]) {
        const o = (z * S + x) * 4;
        r += px[o];
        g += px[o + 1];
        b += px[o + 2];
        n++;
      }
    }
    this.pendingFar.setRGB(r / n / 255, g / n / 255, b / n / 255, THREE.SRGBColorSpace);
    this.pendingCoarse = this.texture(px, S);
    this.tryShow();
  }

  private onFine(job: Job, px: Uint8Array): void {
    const F = this.fine;
    if (!F) return;
    const S = this.fineSize;
    const x0 = (job.ti ?? 0) * TILE_PX;
    const z0 = (job.tj ?? 0) * TILE_PX;
    for (let j = 0; j < TILE_PX; j++) F.set(px.subarray(j * TILE_PX * 4, (j + 1) * TILE_PX * 4), ((z0 + j) * S + x0) * 4);
    if (--this.fineLeft > 0) return;
    // all in: one upload (the coarse one stays on screen until then)
    const t = this.texture(F, S);
    this.fine = null;
    if (this.pendingGeo || this.pendingCoarse) {
      this.pendingFine?.dispose();
      this.pendingFine = t; // this bake's mesh is not shown yet: it comes with it
      return;
    }
    this.mat.uniforms.uMap.value = t;
    this.coarseTex?.dispose();
    this.coarseTex = null;
    this.fineTex?.dispose();
    this.fineTex = t;
    this.stage = 'fine';
    this.bakeMs = Math.round(performance.now() - this.bakeT0);
  }

  /** The new mesh + coarse texture swap in together (the old ones stay on screen until then). */
  private tryShow(): void {
    if (!this.pendingGeo || !this.pendingCoarse) return;
    this.geo?.dispose();
    this.geo = this.pendingGeo;
    this.pendingGeo = null;
    this.mesh.geometry = this.geo;
    this.coarseTex?.dispose();
    this.fineTex?.dispose();
    this.fineTex = null;
    const fine = this.pendingFine;
    this.pendingFine = null;
    if (fine) {
      this.pendingCoarse.dispose();
      this.coarseTex = null;
      this.fineTex = fine;
    } else this.coarseTex = this.pendingCoarse;
    this.pendingCoarse = null;
    this.mat.uniforms.uMap.value = fine ?? this.coarseTex ?? this.blank;
    (this.mat.uniforms.uFarCol.value as THREE.Color).copy(this.pendingFar);
    this.cx = this.bx;
    this.cz = this.bz;
    this.stage = fine ? 'fine' : 'coarse';
    this.bakeMs = Math.round(performance.now() - this.bakeT0);
    if (!this.mesh.parent) this.ctx.engine.scene.add(this.mesh);
  }

  /**
   * Per frame while shown: placement from the ABSOLUTE centre, curvature, drop, haze colour, opacity.
   * camLocal = the camera (LOCAL), curveK = kCurve / 2R, opacity 0..1, day 0..1.
   */
  frame(camLocal: THREE.Vector3, curveK: number, opacity: number, day: number): void {
    const show = this.geo !== null && opacity > 0.002;
    this.mesh.visible = show;
    if (!show) return;
    const o = this.ctx.origin.offset;
    this.mesh.position.set(this.cx - o.x, 0, this.cz - o.z);
    const u = this.mat.uniforms;
    (u.uCam.value as THREE.Vector3).copy(camLocal);
    u.uCurveK.value = curveK;
    u.uDrop.value = 40 + Math.max(0, camLocal.y) * 0.006;
    u.uOpacity.value = opacity;
    u.uBeta.value = SJ.hazeBeta;
    u.uROut.value = SJ.skirtR;
    // the haze: bright sky blue by day, a faint deep blue at night
    _c.setRGB(0.02, 0.035, 0.08).lerp(_c2.setRGB(0.36, 0.56, 0.92), day);
    (u.uHazeCol.value as THREE.Color).copy(_c);
  }

  /** Free everything (GPU memory back to the baseline); the next ensure() bakes again. */
  release(): void {
    this.gen++;
    this.queue.length = 0;
    this.jobs.clear();
    this.mesh.removeFromParent();
    this.mesh.visible = false;
    this.mat.uniforms.uMap.value = this.blank;
    this.mesh.geometry = this.placeholder;
    this.geo?.dispose();
    this.geo = null;
    this.pendingGeo?.dispose();
    this.pendingGeo = null;
    this.coarseTex?.dispose();
    this.coarseTex = null;
    this.pendingCoarse?.dispose();
    this.pendingCoarse = null;
    this.fineTex?.dispose();
    this.fineTex = null;
    this.pendingFine?.dispose();
    this.pendingFine = null;
    this.fine = null;
    this.fineLeft = 0;
    this.cx = this.cz = this.bx = this.bz = NaN;
    this.stage = 'none';
    for (const s of this.slots) s.w.terminate();
    this.slots.length = 0;
  }

  dispose(): void {
    this.release();
    this.placeholder.dispose();
    this.mat.dispose();
    this.blank.dispose();
  }
}

const _c2 = new THREE.Color();
