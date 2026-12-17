import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { reportError } from '../../core/debugOverlay';

/**
 * T8-N05-b · the "Paint" print look (F2 photo panel chip, `paint poster`): ONE full-screen pass after the frame (any
 * quality tier, any post chain, like G15's grade): the screen is copied into a FramebufferTexture, then posterized
 * (saturation up, luminance in bands with the hue kept, blended with per-channel steps), halftone dots in the
 * shadows, a warm paper lift and grain, and an ink outline from a Sobel of the luminance (line width follows the
 * resolution). Uniforms only (never recompiles); compiled behind the loading bar. Screenshots / film frames carry it.
 */

export type PosterMode = 'off' | 'photo' | 'on';

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const FRAG = /* glsl */ `
uniform sampler2D tDiffuse;
uniform vec2 uRes;
uniform float uLevels;
uniform float uInk;
uniform float uPaper;
uniform float uDots;
uniform float uTime;
varying vec2 vUv;
float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
float L(vec2 o) { return luma(texture2D(tDiffuse, vUv + o).rgb); }
void main() {
  float sc = max(1.0, uRes.y / 720.0);
  vec2 px = sc / uRes;
  vec3 c = texture2D(tDiffuse, vUv).rgb;
  // ink: Sobel on luminance
  float tl = L(px * vec2(-1.0, 1.0)), tc = L(px * vec2(0.0, 1.0)), tr = L(px * vec2(1.0, 1.0));
  float ml = L(px * vec2(-1.0, 0.0)), mr = L(px * vec2(1.0, 0.0));
  float bl = L(px * vec2(-1.0, -1.0)), bc = L(px * vec2(0.0, -1.0)), br = L(px * vec2(1.0, -1.0));
  float gx = (tr + 2.0 * mr + br) - (tl + 2.0 * ml + bl);
  float gy = (tl + 2.0 * tc + tr) - (bl + 2.0 * bc + br);
  float edge = smoothstep(0.16, 0.42, sqrt(gx * gx + gy * gy));
  // posterize: punchier colour, luminance in bands (hue kept) blended with per-channel steps
  float l0 = luma(c);
  vec3 s = clamp(mix(vec3(l0), c, 1.45), 0.0, 1.0);
  float l = max(luma(s), 1e-3);
  float lq = (floor(l * uLevels) + 0.5) / uLevels;
  vec3 band = clamp(s * (lq / l), 0.0, 1.0);
  vec3 step3 = (floor(s * uLevels) + 0.5) / uLevels;
  vec3 pc = mix(band, step3, 0.35);
  // halftone dots in the shadows (45° screen)
  vec2 g = gl_FragCoord.xy / (4.5 * sc);
  g = vec2(g.x + g.y, g.y - g.x) * 0.7071;
  float r = (1.0 - smoothstep(0.08, 0.55, l0)) * 0.62;
  float dots = 1.0 - smoothstep(r - 0.08, r + 0.02, length(fract(g) - 0.5));
  pc *= 1.0 - dots * 0.38 * uDots;
  // paper: a warm lift + fibre grain
  float n = fract(sin(dot(floor(gl_FragCoord.xy / sc), vec2(12.9898, 78.233))) * 43758.5453);
  pc = mix(pc, pc * vec3(1.0, 0.975, 0.92) + vec3(0.045, 0.04, 0.03), uPaper) + (n - 0.5) * 0.035 * uPaper;
  pc = mix(pc, vec3(0.09, 0.07, 0.12), edge * uInk);
  gl_FragColor = vec4(clamp(pc, 0.0, 1.0), 1.0);
}
`;

export class PosterPass {
  mode: PosterMode = 'off';
  private mat: THREE.ShaderMaterial;
  private geo: THREE.BufferGeometry;
  private scene = new THREE.Scene();
  private cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private fb: THREE.FramebufferTexture | null = null;
  private size = new THREE.Vector2();
  private patched: ((dt?: number) => void) | null = null;
  private failed = false;

  constructor(private readonly ctx: GameContext) {
    this.mat = new THREE.ShaderMaterial({
      name: 'technicolor.poster',
      uniforms: {
        tDiffuse: { value: null },
        uRes: { value: new THREE.Vector2(1, 1) },
        uLevels: { value: 5 },
        uInk: { value: 0.92 },
        uPaper: { value: 1 },
        uDots: { value: 1 },
        uTime: { value: 0 },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.geo = new THREE.BufferGeometry();
    this.geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    this.geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 2, 0, 0, 2], 2));
    const quad = new THREE.Mesh(this.geo, this.mat);
    quad.frustumCulled = false;
    this.scene.add(quad);
  }

  /** Wrap engine.render (an instance property over the prototype method; removed on dispose) + compile the program. */
  install(): void {
    if (this.patched) return;
    const engine = this.ctx.engine;
    const orig = engine.render;
    const fn = (dt?: number) => {
      orig.call(engine, dt);
      if (this.mode !== 'off') this.after();
    };
    this.patched = fn;
    (engine as unknown as { render: (dt?: number) => void }).render = fn;
    const r = engine.renderer;
    const prev = r.getRenderTarget();
    try {
      r.setRenderTarget(null);
      r.compile(this.scene, this.cam);
    } catch (err) {
      reportError('[technicolor] poster warm failed', err);
    }
    r.setRenderTarget(prev);
  }

  /** Drawn now: 'on' always, 'photo' only while the photo / free camera is up. */
  get active(): boolean {
    if (this.failed || this.mode === 'off') return false;
    if (this.mode === 'on') return true;
    const ph = this.ctx.features.photomode;
    return !!ph && ph.mode !== 'off';
  }

  private after(): void {
    if (!this.active) return;
    const r = this.ctx.engine.renderer;
    try {
      r.setRenderTarget(null);
      r.getDrawingBufferSize(this.size);
      const w = Math.max(1, this.size.x | 0), h = Math.max(1, this.size.y | 0);
      if (!this.fb || this.fb.image.width !== w || this.fb.image.height !== h) {
        this.fb?.dispose();
        this.fb = new THREE.FramebufferTexture(w, h);
        this.fb.minFilter = THREE.LinearFilter;
        this.fb.magFilter = THREE.LinearFilter;
      }
      r.copyFramebufferToTexture(this.fb);
      const u = this.mat.uniforms;
      u.tDiffuse.value = this.fb;
      (u.uRes.value as THREE.Vector2).set(w, h);
      u.uTime.value = performance.now() / 1000;
      const auto = r.autoClear;
      r.autoClear = false;
      r.render(this.scene, this.cam);
      r.autoClear = auto;
    } catch (err) {
      this.failed = true;
      reportError('[technicolor] poster pass failed (look off)', err);
    }
  }

  dispose(): void {
    this.mode = 'off';
    const engine = this.ctx.engine as unknown as { render?: unknown };
    if (this.patched && engine.render === this.patched) delete engine.render;
    this.patched = null;
    this.fb?.dispose();
    this.fb = null;
    this.mat.dispose();
    this.geo.dispose();
  }
}
