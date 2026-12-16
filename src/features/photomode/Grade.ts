import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { isMobileDevice } from '../../core/Quality';
import { reportError } from '../../core/debugOverlay';
import { PHOTO } from './config';

/**
 * G15 · The photo grade: ONE full-screen pass drawn after the frame (whatever rendered it: env's bloom chain, F01's
 * heat haze, the plain path), only while a filter / exposure / vignette / grain / DOF / tilt-shift is on. The screen
 * is copied into a FramebufferTexture, then graded: exposure, saturation, contrast, split toning, tint, faded
 * blacks, thermal false colour, vignette, grain, and a blur: depth of field on High (golden-angle gather sized by the
 * thin-lens circle of confusion from the scene depth, highlights bloom into bokeh), tilt-shift elsewhere (a sharp
 * horizontal band). Uniforms only: the program never recompiles. It runs inside `engine.render`, so screenshots and
 * the video maker's film frames carry it (CSS filters would not).
 */

export interface FilterDef {
  id: string;
  label: string;
  icon: string;
  sat: number;
  con: number;
  tint: [number, number, number];
  split: number;
  shadow: [number, number, number];
  high: [number, number, number];
  fade: number;
  grain: number;
  vig: number;
  tilt?: boolean;
  thermal?: boolean;
}

const N3: [number, number, number] = [0, 0, 0];
export const FILTERS: FilterDef[] = [
  { id: 'none', label: 'None', icon: '○', sat: 1, con: 1, tint: [1, 1, 1], split: 0, shadow: N3, high: N3, fade: 0, grain: 0, vig: 0 },
  { id: 'warm', label: 'Warm film', icon: '🌅', sat: 1.08, con: 1.06, tint: [1.08, 1.0, 0.86], split: 0.5, shadow: [0, 0.012, 0.04], high: [0.06, 0.03, -0.03], fade: 0.06, grain: 0.3, vig: 0.35 },
  { id: 'noir', label: 'Noir', icon: '🎩', sat: 0, con: 1.38, tint: [1, 1, 1], split: 0, shadow: N3, high: N3, fade: 0.02, grain: 0.6, vig: 0.6 },
  { id: 'tealorange', label: 'Teal-orange', icon: '🎬', sat: 1.15, con: 1.12, tint: [1, 1, 1], split: 1, shadow: [-0.05, 0.04, 0.09], high: [0.1, 0.03, -0.08], fade: 0, grain: 0.12, vig: 0.3 },
  { id: 'vintage', label: 'Faded vintage', icon: '📼', sat: 0.7, con: 0.9, tint: [1.06, 1.0, 0.84], split: 0.5, shadow: [0.02, 0.05, 0.06], high: [0.06, 0.03, -0.02], fade: 0.35, grain: 0.45, vig: 0.5 },
  { id: 'neon', label: 'Neon pop', icon: '💜', sat: 1.75, con: 1.18, tint: [1, 0.97, 1.04], split: 0.9, shadow: [0.07, -0.02, 0.12], high: [-0.04, 0.06, 0.08], fade: 0, grain: 0.1, vig: 0.3 },
  { id: 'toytown', label: 'Toy town', icon: '🧸', sat: 1.45, con: 1.12, tint: [1.02, 1.0, 0.98], split: 0, shadow: N3, high: N3, fade: 0, grain: 0, vig: 0.25, tilt: true },
  { id: 'thermal', label: 'Thermal', icon: '🌡', sat: 1, con: 1, tint: [1, 1, 1], split: 0, shadow: N3, high: N3, fade: 0, grain: 0.2, vig: 0.2, thermal: true },
];

export const filterById = (id: string): FilterDef | undefined => FILTERS.find((f) => f.id === id);

/** The look the player dialled in (Photo.ts writes it). */
export interface GradeParams {
  filter: string;
  /** Exposure (EV, ±2). */
  ev: number;
  /** -1 = the filter's own. */
  vignette: number;
  grain: number;
  /** Depth of field (High: real DOF; Medium: tilt-shift; Low: off). */
  dof: boolean;
  focus: number;
  aperture: number;
  /** Tilt-shift on top of any filter. */
  tilt: boolean;
  /** Lens (vertical °) for the circle of confusion. */
  fov: number;
}

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const FRAG = /* glsl */ `
uniform sampler2D tDiffuse;
uniform sampler2D tDepth;
uniform vec2 uRes;
uniform float uTime;
uniform float uExposure;
uniform float uSat;
uniform float uContrast;
uniform vec3 uTint;
uniform float uSplit;
uniform vec3 uShadow;
uniform vec3 uHigh;
uniform float uFade;
uniform float uThermal;
uniform float uGrain;
uniform float uVignette;
uniform float uBlurMode; // 0 none, 1 tilt-shift, 2 depth of field
uniform float uTiltC;
uniform float uTiltW;
uniform float uMaxBlur;
uniform float uFocus;
uniform float uCocK;
uniform float uNear;
uniform float uFar;
varying vec2 vUv;

float linDepth(vec2 uv) {
  float z = texture2D(tDepth, uv).x * 2.0 - 1.0;
  return 2.0 * uNear * uFar / (uFar + uNear - z * (uFar - uNear));
}
float coc(vec2 uv) {
  float d = linDepth(uv);
  return min(uMaxBlur, uCocK * abs(d - uFocus) / max(d, 0.01));
}
vec3 thermal(float t) {
  t = clamp(t, 0.0, 1.0);
  vec3 c = mix(vec3(0.02, 0.0, 0.08), vec3(0.22, 0.0, 0.55), smoothstep(0.0, 0.22, t));
  c = mix(c, vec3(0.85, 0.05, 0.35), smoothstep(0.22, 0.48, t));
  c = mix(c, vec3(1.0, 0.55, 0.0), smoothstep(0.48, 0.7, t));
  c = mix(c, vec3(1.0, 1.0, 0.75), smoothstep(0.7, 0.95, t));
  return c;
}

void main() {
  vec3 col = texture2D(tDiffuse, vUv).rgb;
  float r = 0.0;
  if (uBlurMode > 1.5) r = coc(vUv);
  else if (uBlurMode > 0.5) r = uMaxBlur * smoothstep(uTiltW, uTiltW + 0.28, abs(vUv.y - uTiltC));
  if (r > 0.6) {
    // golden-angle gather; with depth a sample only counts if its own blur reaches this pixel (sharp things don't
    // smear into the bokeh), hot highlights weigh more (bokeh balls)
    vec3 acc = col;
    float wsum = 1.0;
    for (int i = 0; i < 20; i++) {
      float fi = float(i) + 0.5;
      float rr = sqrt(fi / 20.0) * r;
      float a = fi * 2.39996;
      vec2 su = vUv + vec2(cos(a), sin(a)) * rr / uRes;
      vec3 s = texture2D(tDiffuse, su).rgb;
      float w = 1.0;
      if (uBlurMode > 1.5) w = smoothstep(rr - 2.0, rr, coc(su) + 0.5);
      w *= 1.0 + 3.0 * max(dot(s, vec3(0.333)) - 0.75, 0.0);
      acc += s * w;
      wsum += w;
    }
    col = acc / wsum;
  }
  col *= uExposure;
  float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
  if (uThermal > 0.5) col = thermal(pow(l, 0.85) * 1.05);
  col = mix(vec3(l), col, uSat);
  col = (col - 0.5) * uContrast + 0.5;
  col += uSplit * mix(uShadow, uHigh, smoothstep(0.15, 0.8, l));
  col *= uTint;
  col = mix(col, vec3(0.11, 0.1, 0.12) + col * 0.82, uFade);
  vec2 q = vUv - 0.5;
  q.x *= uRes.x / uRes.y;
  col *= 1.0 - uVignette * smoothstep(0.3, 1.05, length(q));
  float n = fract(sin(dot(floor(vUv * uRes) + fract(uTime * 7.31) * 97.0, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
  col += n * uGrain * 0.16;
  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

export class PhotoGrade {
  readonly params: GradeParams = { filter: 'none', ev: 0, vignette: -1, grain: -1, dof: false, focus: 30, aperture: 2.8, tilt: false, fov: 55 };
  /** Photo mode wants the pass (free cam / drone on, or a look set by a command). */
  enabled = false;
  private mat: THREE.ShaderMaterial;
  private geo: THREE.BufferGeometry;
  private scene = new THREE.Scene();
  private cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private fb: THREE.FramebufferTexture | null = null;
  private size = new THREE.Vector2();
  private origRender: ((dt?: number) => void) | null = null;
  private patched: ((dt?: number) => void) | null = null;
  private depthRt: THREE.WebGLRenderTarget | null = null;
  private depthTex: THREE.DepthTexture | null = null;
  private failed = false;
  /** Effective blur mode last frame (0 none, 1 tilt, 2 dof): the panel shows it. */
  blurMode = 0;

  constructor(private readonly ctx: GameContext) {
    this.mat = new THREE.ShaderMaterial({
      name: 'photomode.grade',
      uniforms: {
        tDiffuse: { value: null },
        tDepth: { value: null },
        uRes: { value: new THREE.Vector2(1, 1) },
        uTime: { value: 0 },
        uExposure: { value: 1 },
        uSat: { value: 1 },
        uContrast: { value: 1 },
        uTint: { value: new THREE.Vector3(1, 1, 1) },
        uSplit: { value: 0 },
        uShadow: { value: new THREE.Vector3() },
        uHigh: { value: new THREE.Vector3() },
        uFade: { value: 0 },
        uThermal: { value: 0 },
        uGrain: { value: 0 },
        uVignette: { value: 0 },
        uBlurMode: { value: 0 },
        uTiltC: { value: 0.45 },
        uTiltW: { value: 0.1 },
        uMaxBlur: { value: 12 },
        uFocus: { value: 30 },
        uCocK: { value: 0 },
        uNear: { value: 0.1 },
        uFar: { value: 1000 },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    // a full-screen triangle (position + uv only)
    this.geo = new THREE.BufferGeometry();
    this.geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    this.geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
    const quad = new THREE.Mesh(this.geo, this.mat);
    quad.frustumCulled = false;
    this.scene.add(quad);
  }

  /** Hook into engine.render (an instance property over the prototype method; removed on dispose). */
  install(): void {
    const engine = this.ctx.engine;
    if (this.patched) return;
    const orig = engine.render;
    this.origRender = orig;
    const fn = (dt?: number) => {
      orig.call(engine, dt);
      this.after();
    };
    this.patched = fn;
    (engine as unknown as { render: (dt?: number) => void }).render = fn;
  }

  /** Compile the program for the screen behind the loading bar. */
  warm(): void {
    const r = this.ctx.engine.renderer;
    const prev = r.getRenderTarget();
    try {
      r.setRenderTarget(null);
      r.compile(this.scene, this.cam);
    } catch (err) {
      reportError('[photomode] grade warm failed', err);
    }
    r.setRenderTarget(prev);
  }

  /** Low quality: masks only (no pass); phones: tilt-shift at most. */
  private tier(): 'low' | 'medium' | 'high' {
    const lv = this.ctx.quality.level;
    if (lv === 'low') return 'low';
    if (lv === 'high' && !isMobileDevice()) return 'high';
    return 'medium';
  }

  /** The pass would draw something now. */
  get active(): boolean {
    if (!this.enabled || this.failed || this.tier() === 'low') return false;
    const p = this.params;
    return p.filter !== 'none' || Math.abs(p.ev) > 0.01 || p.vignette > 0 || p.grain > 0 || p.dof || p.tilt;
  }

  private after(): void {
    if (!this.active) {
      if (this.depthRt) this.detachDepth();
      return;
    }
    const ctx = this.ctx;
    const r = ctx.engine.renderer;
    try {
      const p = this.params;
      const f = filterById(p.filter) ?? FILTERS[0];
      const u = this.mat.uniforms;
      r.setRenderTarget(null);
      r.getDrawingBufferSize(this.size);
      const w = Math.max(1, this.size.x | 0);
      const h = Math.max(1, this.size.y | 0);
      if (!this.fb || this.fb.image.width !== w || this.fb.image.height !== h) {
        this.fb?.dispose();
        this.fb = new THREE.FramebufferTexture(w, h);
        this.fb.minFilter = THREE.LinearFilter;
        this.fb.magFilter = THREE.LinearFilter;
      }
      r.copyFramebufferToTexture(this.fb);
      u.tDiffuse.value = this.fb;
      (u.uRes.value as THREE.Vector2).set(w, h);
      u.uTime.value = performance.now() / 1000;
      u.uExposure.value = Math.pow(2, THREE.MathUtils.clamp(p.ev, -2, 2));
      u.uSat.value = f.sat;
      u.uContrast.value = f.con;
      (u.uTint.value as THREE.Vector3).set(f.tint[0], f.tint[1], f.tint[2]);
      u.uSplit.value = f.split;
      (u.uShadow.value as THREE.Vector3).set(f.shadow[0], f.shadow[1], f.shadow[2]);
      (u.uHigh.value as THREE.Vector3).set(f.high[0], f.high[1], f.high[2]);
      u.uFade.value = f.fade;
      u.uThermal.value = f.thermal ? 1 : 0;
      u.uGrain.value = p.grain >= 0 ? p.grain : f.grain;
      u.uVignette.value = p.vignette >= 0 ? p.vignette : f.vig;
      // blur: real DOF on High with a scene depth, else tilt-shift (DOF on Medium = tilt-shift too)
      const tier = this.tier();
      const scale = h / 1080;
      let mode = 0;
      if (p.dof && tier === 'high') {
        const dt = this.attachDepth();
        if (dt) {
          mode = 2;
          u.tDepth.value = dt;
          const cam = ctx.engine.camera;
          u.uNear.value = cam.near;
          u.uFar.value = cam.far;
          // thin lens: CoC(mm) = f² / (N (F − f)) · |d − F| / d, full-frame sensor 24 mm tall → pixels
          const fmm = 12 / Math.tan(THREE.MathUtils.degToRad(Math.max(1, p.fov)) / 2);
          const F = Math.max(0.5, p.focus) * 1000;
          const N = THREE.MathUtils.clamp(p.aperture, 1.4, 22);
          u.uCocK.value = ((fmm * fmm) / (N * Math.max(1, F - fmm)) / 24) * h;
          u.uFocus.value = Math.max(0.5, p.focus);
          u.uMaxBlur.value = PHOTO.maxBlur * scale;
        }
      } else if (this.depthRt) this.detachDepth();
      if (mode === 0 && (p.tilt || f.tilt || p.dof)) {
        mode = 1;
        u.uMaxBlur.value = PHOTO.maxBlur * 0.55 * scale;
        u.uTiltC.value = 0.45;
        u.uTiltW.value = 0.09;
      }
      if (mode !== 2) u.tDepth.value = null;
      u.uBlurMode.value = mode;
      this.blurMode = mode;
      r.render(this.scene, this.cam);
    } catch (err) {
      this.failed = true;
      reportError('[photomode] grade pass failed: filters off', err);
    }
  }

  /** A depth texture on the render target the main scene renders into (env's bloom chain on High). */
  private attachDepth(): THREE.DepthTexture | null {
    const rt = this.ctx.engine.sceneTarget;
    if (!rt) return null;
    if (this.depthRt === rt && rt.depthTexture) return rt.depthTexture;
    if (this.depthRt) this.detachDepth();
    this.depthRt = rt;
    if (rt.depthTexture) {
      this.depthTex = null; // somebody else's: use it, never dispose it
      return rt.depthTexture;
    }
    const dt = new THREE.DepthTexture(rt.width, rt.height);
    dt.type = THREE.UnsignedIntType;
    rt.depthTexture = dt;
    rt.dispose(); // re-created with the depth attachment on its next use (from the next frame)
    this.depthTex = dt;
    return null;
  }

  private detachDepth(): void {
    const rt = this.depthRt;
    this.depthRt = null;
    if (rt && this.depthTex && rt.depthTexture === this.depthTex) {
      rt.depthTexture = null;
      rt.dispose();
    }
    this.depthTex?.dispose();
    this.depthTex = null;
  }

  dispose(): void {
    const engine = this.ctx.engine as unknown as { render: (dt?: number) => void };
    if (this.patched && engine.render === this.patched) delete (engine as { render?: unknown }).render;
    this.patched = null;
    this.origRender = null;
    this.detachDepth();
    this.fb?.dispose();
    this.fb = null;
    this.mat.dispose();
    this.geo.dispose();
  }
}
