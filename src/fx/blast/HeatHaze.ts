import * as THREE from 'three';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { reportError } from '../../core/debugOverlay';
import type { PostProcessor } from '../../core/Engine';
import type { GameContext } from '../../game/contracts';
import { BLAST } from './config';

/**
 * F01 heat haze: ≤ 8 hot-air sources (a blast's fireball and the column of air rising off it) projected to the screen
 * each frame → ONE distortion pass that also carries the blast-wave chromatic split (the frame "punches" when a
 * boom arrives; F02 reuses it).
 *  - High (bloom chain): a ShaderPass right after the RenderPass in env's BloomPost (`createHeatPass`, T8 hook in
 *    src/world/env/Post.ts), enabled only while a source lives (`PostProcessor.setHeat`).
 *  - Medium (no bloom, postFx on): `HeatDirect` renders the scene to the screen exactly like the normal path, copies
 *    the framebuffer and draws the distortion quad, installed as `engine.post` ONLY while a source lives and only when
 *    nobody else renders the frame (env's turbo blur keeps priority).
 *  - Low / postFx off: never enabled (no sources are even recorded).
 * Sources live in LOCAL scene space (shifted on originShift) on the fx clock, so slow-mo slows the shimmer too.
 * No allocations per frame; the programs are compiled behind the loading bar (warm()).
 */

/** Haze sources (≤ 8) + F02 shock rings (≤ 2) share one uniform array: rings carry a negative strength. */
export const HEAT_N = 10;
const RING_N = 2;

/** What `engine.post` may implement to carry the heat pass (env's BloomPost does, through the T8 hook). */
export interface HeatSink {
  setHeat?(src: Float32Array, n: number, chroma: number, time: number, aspect: number): void;
}

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const FRAG = /* glsl */ `
uniform sampler2D tDiffuse;
uniform vec4 uHeat[${HEAT_N}]; // uv centre, radius (uv-y units), strength (< 0: an F02 shock ring)
uniform float uHeatN;
uniform float uAspect;
uniform float uTime;
uniform float uChroma;
varying vec2 vUv;

float hhash(vec2 p) {
  p = fract(p * vec2(0.1031, 0.1030));
  p += dot(p, p.yx + 33.33);
  return fract((p.x + p.y) * p.x);
}
float hnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hhash(i), hhash(i + vec2(1.0, 0.0)), f.x), mix(hhash(i + vec2(0.0, 1.0)), hhash(i + vec2(1.0, 1.0)), f.x), f.y);
}

void main() {
  vec2 off = vec2(0.0);
  for (int i = 0; i < ${HEAT_N}; i++) {
    if (float(i) >= uHeatN) break;
    vec4 h = uHeat[i];
    vec2 d = vUv - h.xy;
    d.x *= uAspect;
    if (h.w < 0.0) {
      // F02: the shock shell's silhouette is a lens racing outward: what is behind its edge bends away
      float len = length(d);
      float x = (len - h.z) / (0.035 * h.z + 0.003);
      if (abs(x) > 3.0) continue;
      float band = exp(-x * x) * (x < 0.0 ? 1.0 : 0.55);
      off += (d / max(len, 1e-4)) * band * (-h.w) * h.z * 0.9;
      continue;
    }
    // a rising column: the shimmer reaches much higher above the source than beside or below it
    vec2 e = vec2(d.x, d.y > 0.0 ? d.y * 0.5 : d.y * 1.5) / h.z;
    float r2 = dot(e, e);
    if (r2 >= 1.0) continue;
    float w = h.w * (1.0 - r2) * (1.0 - r2);
    // shimmer cells sized to the source on screen, boiling upward
    vec2 q = d / h.z * 6.5;
    float t = uTime;
    float nx = hnoise(q + vec2(0.0, -t * 2.6)) + 0.5 * hnoise(q * 2.1 + vec2(3.7, -t * 4.3));
    float ny = hnoise(q * 1.3 + vec2(5.2, -t * 3.1)) + 0.5 * hnoise(q * 2.6 + vec2(1.9, -t * 5.0));
    off += (vec2(nx, ny) - 0.75) * w * h.z;
  }
  off.x /= uAspect;
  vec2 uv = clamp(vUv + off * 0.07, vec2(0.001), vec2(0.999));
  vec3 col;
  if (uChroma > 0.001) {
    // the blast wave punches the lens: red and blue split away from the centre
    vec2 dir = (vUv - 0.5) * uChroma * 0.022;
    col.r = texture2D(tDiffuse, uv + dir).r;
    col.g = texture2D(tDiffuse, uv).g;
    col.b = texture2D(tDiffuse, uv - dir).b;
  } else {
    col = texture2D(tDiffuse, uv).rgb;
  }
  gl_FragColor = vec4(col, 1.0);
}
`;

function heatUniforms() {
  return {
    tDiffuse: { value: null as THREE.Texture | null },
    uHeat: { value: new Float32Array(HEAT_N * 4) },
    uHeatN: { value: 0 },
    uAspect: { value: 1 },
    uTime: { value: 0 },
    uChroma: { value: 0 },
  };
}

type HeatUniforms = Record<string, THREE.IUniform>;

/** Every heat program in use (checked once after their first frame: a failed link disables the haze for good). */
const HEAT_MATERIALS = new Set<THREE.ShaderMaterial>();

/**
 * Write the projected sources into a heat material's uniforms. Returns whether the pass should run this frame.
 * `src` = HEAT_N × (u, v, radius, strength); `time` drives the boil.
 */
export function writeHeat(u: HeatUniforms, src: Float32Array, n: number, chroma: number, time: number, aspect: number): boolean {
  const on = n > 0 || chroma > 0.002;
  if (!on) return false;
  const dst = u.uHeat.value as Float32Array;
  for (let i = 0; i < HEAT_N * 4; i++) dst[i] = src[i]; // no subarray view: no per-frame allocation
  u.uHeatN.value = n;
  u.uChroma.value = chroma;
  u.uTime.value = time % 600;
  u.uAspect.value = aspect;
  return true;
}

/** The bloom chain's heat pass (env's BloomPost creates it through the T8 hook; disabled until a source lives). */
export function createHeatPass(): ShaderPass {
  const pass = new ShaderPass({ uniforms: heatUniforms(), vertexShader: VERT, fragmentShader: FRAG });
  pass.enabled = false;
  pass.material.name = 'fx-heat-pass';
  HEAT_MATERIALS.add(pass.material);
  return pass;
}

/** BloomPost.dispose(): forget the pass's material. */
export function disposeHeatPass(pass: ShaderPass): void {
  HEAT_MATERIALS.delete(pass.material);
  pass.dispose();
}

/**
 * Medium path (no bloom chain): renders the scene to the screen exactly like the normal path (same programs, no
 * recompiles), copies the framebuffer and draws the distortion on top. Only `engine.post` while a source lives.
 */
export class HeatDirect implements PostProcessor, HeatSink {
  private fbTex: THREE.FramebufferTexture | null = null;
  private readonly quadScene = new THREE.Scene();
  private readonly quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  readonly mat: THREE.ShaderMaterial;
  private readonly geo = new THREE.PlaneGeometry(2, 2);
  private readonly size = new THREE.Vector2();
  private on = false;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.Camera,
  ) {
    this.mat = new THREE.ShaderMaterial({
      name: 'fx-heat-direct',
      uniforms: heatUniforms(),
      vertexShader: VERT,
      fragmentShader: FRAG, // input is already tone-mapped sRGB: no output conversion
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    HEAT_MATERIALS.add(this.mat);
    const quad = new THREE.Mesh(this.geo, this.mat);
    quad.frustumCulled = false;
    this.quadScene.add(quad);
  }

  setHeat(src: Float32Array, n: number, chroma: number, time: number, aspect: number): void {
    this.on = writeHeat(this.mat.uniforms, src, n, chroma, time, aspect);
  }

  render(): void {
    const r = this.renderer;
    r.render(this.scene, this.camera);
    if (!this.on) return;
    const tex = this.ensureTex();
    r.copyFramebufferToTexture(tex);
    this.mat.uniforms.tDiffuse.value = tex;
    r.render(this.quadScene, this.quadCam);
  }

  /** The framebuffer copy at the drawing-buffer size (re-made when the size changes). */
  private ensureTex(): THREE.FramebufferTexture {
    this.renderer.getDrawingBufferSize(this.size);
    if (!this.fbTex || this.fbTex.image.width !== this.size.x || this.fbTex.image.height !== this.size.y) {
      this.fbTex?.dispose();
      this.fbTex = new THREE.FramebufferTexture(this.size.x, this.size.y);
      this.fbTex.minFilter = THREE.LinearFilter;
      this.fbTex.magFilter = THREE.LinearFilter;
    }
    return this.fbTex;
  }

  setSize(): void {
    // the framebuffer texture follows the drawing buffer size lazily in render()
  }

  /** Compile the quad program for the screen target (behind the loading bar, no render); `alloc` = also the copy texture. */
  warm(alloc = false): void {
    const r = this.renderer;
    const prev = r.getRenderTarget();
    r.setRenderTarget(null);
    r.compile(this.quadScene, this.quadCam);
    // Z02: one copy now allocates the copy texture's GPU storage (it was a first-blast stall on Medium)
    if (alloc) {
      try {
        r.copyFramebufferToTexture(this.ensureTex());
      } catch {
        /* optional: render() makes it on first use */
      }
    }
    r.setRenderTarget(prev);
  }

  dispose(): void {
    HEAT_MATERIALS.delete(this.mat);
    this.fbTex?.dispose();
    this.fbTex = null;
    this.mat.dispose();
    this.geo.dispose();
  }
}

/** Source record: x, y, z (local), haze radius, birth (fx clock), life (s), strength, rise speed (m/s). */
const STRIDE = 8;

/**
 * T2 hook (FR-0031-b): what the last update had in the air, in LOCAL space and before any camera test, per entry
 * x, y, z, radius (m), weight (< 0 = an F02 shock ring of that strength). The replay tape records it per tick and
 * projects it again for its own cameras (src/features/scenetape). `held` = a replay draws: the live haze leaves
 * `engine.post` alone.
 */
export const HEAT_WORLD = { n: 0, chroma: 0, time: 0, held: false, src: new Float32Array(HEAT_N * 5) };

/** Manages the sources, projects them each frame and routes the pass (see the file header). */
export class HeatHaze {
  private readonly src = new Float32Array(HEAT_N * STRIDE);
  /** F02 shock rings requested since the last update (x, y, z, radius, strength); consumed by update(). */
  private readonly rings = new Float32Array(RING_N * 5);
  private ringN = 0;
  private count = 0;
  private readonly uni = new Float32Array(HEAT_N * 4);
  private chromaLeft = 0;
  private chromaDur = 0.3;
  private chromaAmt = 0;
  /** The last update drove a pass (one more update is needed to switch it off). */
  private active = false;
  private broken = false;
  private checkIn = -1;
  private direct: HeatDirect | null = null;
  private readonly v = new THREE.Vector3();
  private aspect = 1;
  /** Sources drawn last frame (agent state). */
  drawn = 0;

  constructor(private readonly ctx: GameContext) {
    try {
      const e = ctx.engine;
      this.direct = new HeatDirect(e.renderer, e.scene, e.camera);
    } catch (err) {
      reportError('[blast] heat haze pass unavailable', err);
      this.direct = null;
    }
  }

  /** Haze is possible at all on this quality (Low / postFx off: never). */
  get enabled(): boolean {
    if (this.broken || !BLAST.haze.enabled) return false;
    const q = this.ctx.quality.current as { postFx?: boolean };
    const s = this.ctx.settings.values as { postFx?: boolean };
    if (!(q.postFx ?? false) || s.postFx === false) return false;
    return (BLAST.haze.sources[this.ctx.quality.level] ?? 0) > 0;
  }

  get live(): number {
    return this.count;
  }

  get chroma(): number {
    return this.chromaLeft > 0 ? this.chromaAmt * (this.chromaLeft / Math.max(0.01, this.chromaDur)) : 0;
  }

  /** A hot-air source: born at `t0` (fx clock), lives `life` s, haze radius `r` m around (x, y, z), rising at `rise` m/s. */
  add(x: number, y: number, z: number, r: number, t0: number, life: number, strength: number, rise: number): void {
    if (!this.enabled || !(life > 0) || !(r > 0)) return;
    let i = this.count;
    if (i >= HEAT_N) {
      // full: replace the one that ends first
      let end = Infinity;
      i = 0;
      for (let k = 0; k < HEAT_N; k++) {
        const e = this.src[k * STRIDE + 4] + this.src[k * STRIDE + 5];
        if (e < end) {
          end = e;
          i = k;
        }
      }
    } else this.count++;
    const o = i * STRIDE;
    const S = this.src;
    S[o] = x;
    S[o + 1] = y;
    S[o + 2] = z;
    S[o + 3] = r;
    S[o + 4] = t0;
    S[o + 5] = life;
    S[o + 6] = strength;
    S[o + 7] = rise;
  }

  /** F02: a shock shell (LOCAL centre, radius m, strength 0..1) bends the view along its silhouette this frame. */
  shockRing(x: number, y: number, z: number, r: number, strength: number): void {
    if (this.ringN >= RING_N || !(r > 0) || !(strength > 0.01) || !this.enabled) return;
    const o = this.ringN++ * 5;
    const G = this.rings;
    G[o] = x;
    G[o + 1] = y;
    G[o + 2] = z;
    G[o + 3] = r;
    G[o + 4] = Math.min(1.5, strength);
  }

  /** The blast wave reached the camera: a short chromatic split (real time). */
  punch(amount: number, seconds: number): void {
    if (!this.enabled || !(amount > 0.01)) return;
    if (amount < this.chroma) return;
    this.chromaAmt = Math.min(1.5, amount);
    this.chromaDur = Math.max(0.05, seconds);
    this.chromaLeft = this.chromaDur;
  }

  update(now: number, realDt: number): void {
    if (this.chromaLeft > 0) this.chromaLeft = Math.max(0, this.chromaLeft - Math.min(0.1, realDt));
    if (this.checkIn > 0 && --this.checkIn === 0) this.checkPrograms();
    if (!this.count && !this.active && this.chromaLeft <= 0 && !this.ringN) return;
    const on = this.enabled;
    const cap = on ? Math.min(HEAT_N - RING_N, BLAST.haze.sources[this.ctx.quality.level] ?? 0) : 0;
    const cam = this.ctx.engine.camera;
    cam.updateMatrixWorld();
    const tanH = Math.tan(THREE.MathUtils.degToRad(cam.fov) * 0.5) / Math.max(0.01, cam.zoom || 1);
    const aspect = cam.aspect || 1;
    const S = this.src;
    const U = this.uni;
    const k0 = BLAST.haze.strength;
    let n = 0;
    const W = HEAT_WORLD.src; // T2 hook (FR-0031-b)
    let wn = 0;
    for (let i = 0; i < this.count; ) {
      const o = i * STRIDE;
      const age = now - S[o + 4];
      const life = S[o + 5];
      if (age >= life || !on) {
        // swap-remove
        const last = (this.count - 1) * STRIDE;
        if (o !== last) for (let k = 0; k < STRIDE; k++) S[o + k] = S[last + k];
        this.count--;
        continue;
      }
      i++;
      if (age < 0 || n >= cap) continue;
      const env = Math.min(1, age / 0.15) * (1 - smooth(0.45 * life, life, age));
      if (env <= 0.01) continue;
      const R = S[o + 3];
      if (wn < HEAT_N) {
        // T2 hook (FR-0031-b): the source as the world has it (any camera may project it later)
        const b5 = wn++ * 5;
        W[b5] = S[o];
        W[b5 + 1] = S[o + 1] + S[o + 7] * age;
        W[b5 + 2] = S[o + 2];
        W[b5 + 3] = R;
        W[b5 + 4] = env * S[o + 6] * k0;
      }
      const v = this.v.set(S[o], S[o + 1] + S[o + 7] * age, S[o + 2]).applyMatrix4(cam.matrixWorldInverse);
      const depth = -v.z;
      let u: number, w: number, rr: number;
      if (depth < R * 0.9) {
        // the camera stands in the hot air: the whole view shimmers
        if (v.length() > R * 1.2) continue;
        u = 0.5;
        w = 0.45;
        rr = 1.3;
      } else {
        u = (v.x / depth / (tanH * aspect)) * 0.5 + 0.5;
        w = (v.y / depth / tanH) * 0.5 + 0.5;
        rr = Math.min(1.4, R / (2 * tanH * depth));
        if (rr < 0.004) continue; // a few pixels: nothing to see
        const rx = (rr / aspect) * 1.2;
        if (u < -rx || u > 1 + rx || w < -rr * 0.8 || w > 1 + rr * 2.2) continue;
      }
      const b = n * 4;
      U[b] = u;
      U[b + 1] = w;
      U[b + 2] = rr;
      U[b + 3] = env * S[o + 6] * k0;
      n++;
    }
    this.drawn = n;
    // F02 shock rings: the projected silhouette of each shell (skipped from inside the shell or when tiny)
    const G = this.rings;
    for (let i = 0; i < this.ringN && on && n < HEAT_N; i++) {
      const o = i * 5;
      const R = G[o + 3];
      if (wn < HEAT_N) {
        const b5 = wn++ * 5; // T2 hook (FR-0031-b)
        W[b5] = G[o];
        W[b5 + 1] = G[o + 1];
        W[b5 + 2] = G[o + 2];
        W[b5 + 3] = R;
        W[b5 + 4] = -G[o + 4];
      }
      const v = this.v.set(G[o], G[o + 1], G[o + 2]).applyMatrix4(cam.matrixWorldInverse);
      const dist = v.length();
      const depth = -v.z;
      if (dist < R * 1.05 || depth < R * 0.35) continue;
      const rr = Math.min(1.6, R / (2 * tanH * depth));
      if (rr < 0.01) continue;
      const u = (v.x / depth / (tanH * aspect)) * 0.5 + 0.5;
      const w = (v.y / depth / tanH) * 0.5 + 0.5;
      const rx = rr / aspect;
      if (u < -rx || u > 1 + rx || w < -rr || w > 1 + rr) continue;
      const b = n * 4;
      U[b] = u;
      U[b + 1] = w;
      U[b + 2] = rr;
      U[b + 3] = -G[o + 4];
      n++;
    }
    this.ringN = 0;
    const chroma = on ? this.chroma * BLAST.haze.chroma : 0;
    this.aspect = aspect;
    HEAT_WORLD.n = wn; // T2 hook (FR-0031-b)
    HEAT_WORLD.chroma = chroma;
    HEAT_WORLD.time = now;
    this.route(n, chroma, now);
  }

  private route(n: number, chroma: number, time: number): void {
    if (HEAT_WORLD.held) return; // T2 hook (FR-0031-b): a replay tape draws its own recorded haze
    const engine = this.ctx.engine;
    const want = n > 0 || chroma > 0.002;
    if (!want && !this.active) return;
    const wasActive = this.active;
    this.active = want;
    if (want && !wasActive) this.checkIn = 3;
    const post = engine.post as (PostProcessor & HeatSink) | null;
    const direct = this.direct;
    // High: the pass sits in env's bloom chain
    if (post && post !== direct && typeof post.setHeat === 'function') {
      try {
        post.setHeat(this.uni, n, chroma, time, this.aspect);
      } catch (err) {
        reportError('[blast] heat pass failed', err);
        this.disable();
      }
      return;
    }
    if (!direct) return;
    if (post === direct) {
      if (!want) {
        engine.post = null; // env picks its own post again next frame
        direct.setHeat(this.uni, 0, 0, time, this.aspect);
        return;
      }
      direct.setHeat(this.uni, n, chroma, time, this.aspect);
      return;
    }
    // Medium: our framebuffer-copy pass, only while the haze lives and nobody else renders the frame
    if (want && post === null) {
      direct.setHeat(this.uni, n, chroma, time, this.aspect);
      engine.post = direct;
    }
  }

  /** A heat program failed to link on this device (checked a few frames after the pass first ran): haze off for good. */
  private checkPrograms(): void {
    const r = this.ctx.engine.renderer;
    for (const m of HEAT_MATERIALS) {
      const prog = (r.properties.get(m) as { currentProgram?: { diagnostics?: { runnable: boolean } } }).currentProgram;
      if (prog?.diagnostics && prog.diagnostics.runnable === false) {
        reportError('[blast] heat haze shader failed on this device - haze off', new Error(m.name));
        this.disable();
        return;
      }
    }
  }

  private disable(): void {
    this.broken = true;
    this.count = 0;
    this.chromaLeft = 0;
    this.off();
  }

  /** Switch the pass off now (reset / dispose). */
  private off(): void {
    HEAT_WORLD.n = 0; // T2 hook (FR-0031-b)
    HEAT_WORLD.chroma = 0;
    if (HEAT_WORLD.held) return; // (still `active`: the first update after the replay switches the pass off)
    const engine = this.ctx.engine;
    const post = engine.post as (PostProcessor & HeatSink) | null;
    if (post && post === this.direct) engine.post = null;
    else if (post && typeof post.setHeat === 'function') {
      try {
        post.setHeat(this.uni, 0, 0, 0, this.aspect);
      } catch {
        /* disposed */
      }
    }
    this.direct?.setHeat(this.uni, 0, 0, 0, this.aspect);
    this.active = false;
    this.drawn = 0;
  }

  /** Compile the Medium pass behind the loading bar (only where it can run). */
  warm(): void {
    if (!this.direct || !this.enabled) return;
    try {
      this.direct.warm(this.ctx.engine.post === null); // no bloom chain = this pass is the one that will run
    } catch (err) {
      console.warn('[blast] heat warm-up failed', err);
    }
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.count; i++) {
      this.src[i * STRIDE] -= dx;
      this.src[i * STRIDE + 2] -= dz;
    }
  }

  /** T2-N05 rewind branch: sources born after fx time t go (swap-remove). */
  dropAfter(t: number): void {
    const S = this.src;
    for (let i = 0; i < this.count; ) {
      if (S[i * STRIDE + 4] <= t) {
        i++;
        continue;
      }
      const o = i * STRIDE, last = (this.count - 1) * STRIDE;
      for (let k = 0; k < STRIDE; k++) S[o + k] = S[last + k];
      this.count--;
    }
  }

  clear(): void {
    this.count = 0;
    this.ringN = 0;
    this.chromaLeft = 0;
    if (this.active) this.off();
  }

  dispose(): void {
    this.clear();
    this.off();
    this.direct?.dispose();
    this.direct = null;
  }
}

function smooth(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}
