import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import type { PostProcessor } from '../../core/Engine';
import { createHeatPass, disposeHeatPass, writeHeat } from '../../fx/blast/HeatHaze'; // T8 hook (F01): blast heat haze

/**
 * Post processing, installed as `engine.post` by the Environment:
 *  - BloomPost (High): RenderPass (linear HDR half-float, MSAA when the preset antialiases) → UnrealBloomPass (from
 *    half resolution, high threshold: sun, sea glitter, headlights, lit windows, explosions, lightning) → turbo
 *    radial blur + chromatic aberration (only enabled while boosting) → OutputPass (ACES + sRGB exactly once).
 *  - TurboDirect (Medium / bloom off, only while boosting): renders the scene to the screen exactly like the normal
 *    path (same shader programs → no recompiles/hitches), copies the framebuffer, and draws the blur on top.
 */

const TURBO_GLSL = /* glsl */ `
uniform sampler2D tDiffuse;
uniform float uBlur;
uniform float uAberr;
uniform vec2 uCenter;
varying vec2 vUv;
void main() {
  vec2 dir = vUv - uCenter;
  float d = length(dir);
  float k = smoothstep(0.12, 0.75, d);
  vec3 acc = vec3(0.0);
  for (int i = 0; i < 6; i++) {
    float s = 1.0 - uBlur * k * float(i) / 5.0;
    vec2 uv = uCenter + dir * s;
    vec2 ca = dir * uAberr * k * 40.0 * uBlur;
    acc.r += texture2D(tDiffuse, uv + ca).r;
    acc.g += texture2D(tDiffuse, uv).g;
    acc.b += texture2D(tDiffuse, uv - ca).b;
  }
  gl_FragColor = vec4(acc / 6.0, 1.0);
}
`;

// F16 god rays (High): radial blur toward the sun's screen position over the bright (HDR sky / sun / cloud-gap) pixels.
const RAYS_GLSL = /* glsl */ `
uniform sampler2D tDiffuse;
uniform vec2 uSun;
uniform float uStrength;
varying vec2 vUv;
void main() {
  vec3 base = texture2D(tDiffuse, vUv).rgb;
  vec2 st = (uSun - vUv) * (0.92 / 24.0);
  vec2 uv = vUv;
  vec3 acc = vec3(0.0);
  float w = 1.0;
  for (int i = 0; i < 24; i++) {
    uv += st;
    vec3 c = texture2D(tDiffuse, clamp(uv, 0.001, 0.999)).rgb;
    float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
    acc += c * smoothstep(1.1, 3.2, l) * w;
    w *= 0.93;
  }
  gl_FragColor = vec4(base + acc * (uStrength * 0.11), 1.0);
}
`;

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

function turboUniforms() {
  return {
    tDiffuse: { value: null as THREE.Texture | null },
    uBlur: { value: 0 },
    uAberr: { value: 0.0045 },
    uCenter: { value: new THREE.Vector2(0.5, 0.52) },
  };
}

export class BloomPost implements PostProcessor {
  private composer: EffectComposer;
  private target: THREE.WebGLRenderTarget;
  private bloom: UnrealBloomPass;
  private turbo: ShaderPass;
  private output: OutputPass;
  private renderPass: RenderPass;
  private heat: ShaderPass; // T8 hook (F01): blast heat haze + shock chromatic split (src/fx/blast/HeatHaze.ts)
  private rays: ShaderPass; // F16 god rays (enabled only while strength > 0)

  private renderer: THREE.WebGLRenderer;

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, width: number, height: number, pixelRatio: number, samples: number) {
    this.renderer = renderer;
    this.target = new THREE.WebGLRenderTarget(Math.max(1, width * pixelRatio), Math.max(1, height * pixelRatio), {
      type: THREE.HalfFloatType,
      samples,
    });
    this.target.texture.name = 'env.post.rt';
    this.composer = new EffectComposer(renderer, this.target);
    this.renderPass = new RenderPass(scene, camera);
    this.bloom = new UnrealBloomPass(new THREE.Vector2(width * pixelRatio, height * pixelRatio), 0.3, 0.45, 1.6);
    this.turbo = new ShaderPass({ uniforms: turboUniforms(), vertexShader: VERT, fragmentShader: TURBO_GLSL });
    this.turbo.enabled = false;
    this.output = new OutputPass();
    this.heat = createHeatPass(); // T8 hook (F01): disabled until a blast's heat source lives
    this.rays = new ShaderPass({ uniforms: { tDiffuse: { value: null }, uSun: { value: new THREE.Vector2(0.5, 0.5) }, uStrength: { value: 0 } }, vertexShader: VERT, fragmentShader: RAYS_GLSL });
    this.rays.enabled = false;
    this.composer.addPass(this.renderPass);
    this.composer.addPass(this.rays);
    this.composer.addPass(this.heat);
    this.composer.addPass(this.bloom);
    this.composer.addPass(this.turbo);
    this.composer.addPass(this.output);
    this.setSize(width, height, pixelRatio);
  }

  setParams(strength: number, radius: number, threshold: number): void {
    this.bloom.strength = strength;
    this.bloom.radius = radius;
    this.bloom.threshold = threshold;
  }

  /** F16: god rays toward the sun at screen uv (x, y), strength 0..1 (0 = pass off). */
  setRays(strength: number, x: number, y: number): void {
    this.rays.enabled = strength > 0.01;
    this.rays.uniforms.uStrength.value = strength;
    (this.rays.uniforms.uSun.value as THREE.Vector2).set(x, y);
  }

  setTurbo(blur: number, aberr: number): void {
    this.turbo.enabled = blur > 0.002;
    this.turbo.uniforms.uBlur.value = blur;
    this.turbo.uniforms.uAberr.value = aberr;
  }

  /** T1 hook (Z10): the quality governor's post step skips the bloom + god-ray passes (same target, no recompile). */
  lite = false;

  render(dt: number): void {
    this.bloom.enabled = !this.lite; // T1 hook (Z10)
    this.rays.enabled = !this.lite && this.rays.uniforms.uStrength.value > 0.01;
    this.composer.render(dt);
  }

  /** T8 hook (F01): the projected heat sources (fx drives it every frame a blast's haze lives, then once with n = 0). */
  setHeat(src: Float32Array, n: number, chroma: number, time: number, aspect: number): void {
    this.heat.enabled = writeHeat(this.heat.uniforms, src, n, chroma, time, aspect);
  }

  /**
   * Compile the normally-disabled turbo pass for the composer's render target (no full render: the scene/bloom
   * programs get compiled by the regular warm-up frames that render through this composer).
   */
  warm(): void {
    const r = this.renderer;
    const prev = r.getRenderTarget();
    const scene = new THREE.Scene();
    const geo = new THREE.PlaneGeometry(2, 2);
    // T1 hook (Z02): the composer's full-screen triangle has position + uv only; a normal attribute is another program
    // variant (HAS_NORMAL), so this warmed the wrong one and the heat pass compiled on the first explosion (300 ms)
    geo.deleteAttribute('normal');
    scene.add(new THREE.Mesh(geo, this.turbo.material));
    scene.add(new THREE.Mesh(geo, this.heat.material)); // T8 hook (F01)
    scene.add(new THREE.Mesh(geo, this.rays.material)); // F16
    r.setRenderTarget(this.target);
    r.compile(scene, new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1));
    r.setRenderTarget(prev);
    geo.dispose();
  }

  setSize(width: number, height: number, pixelRatio: number): void {
    this.composer.setPixelRatio(pixelRatio);
    this.composer.setSize(width, height);
  }

  dispose(): void {
    this.bloom.dispose();
    this.turbo.dispose();
    disposeHeatPass(this.heat); // T8 hook (F01)
    this.rays.dispose(); // F16
    this.output.dispose();
    this.renderPass.dispose();
    this.composer.dispose();
    this.target.dispose();
  }
}

export class TurboDirect implements PostProcessor {
  private fbTex: THREE.FramebufferTexture | null = null;
  private quadScene = new THREE.Scene();
  private quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private mat: THREE.ShaderMaterial;
  private geo = new THREE.PlaneGeometry(2, 2);
  private size = new THREE.Vector2();

  constructor(
    private renderer: THREE.WebGLRenderer,
    private scene: THREE.Scene,
    private camera: THREE.Camera,
  ) {
    this.mat = new THREE.ShaderMaterial({
      name: 'env.turboDirect',
      uniforms: turboUniforms(),
      vertexShader: VERT,
      fragmentShader: TURBO_GLSL, // input is already tone-mapped sRGB: no output conversion
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    const quad = new THREE.Mesh(this.geo, this.mat);
    quad.frustumCulled = false;
    this.quadScene.add(quad);
  }

  setTurbo(blur: number, aberr: number): void {
    this.mat.uniforms.uBlur.value = blur;
    this.mat.uniforms.uAberr.value = aberr;
  }

  render(): void {
    const r = this.renderer;
    r.render(this.scene, this.camera);
    r.getDrawingBufferSize(this.size);
    if (!this.fbTex || this.fbTex.image.width !== this.size.x || this.fbTex.image.height !== this.size.y) {
      this.fbTex?.dispose();
      this.fbTex = new THREE.FramebufferTexture(this.size.x, this.size.y);
      this.fbTex.minFilter = THREE.LinearFilter;
      this.fbTex.magFilter = THREE.LinearFilter;
    }
    r.copyFramebufferToTexture(this.fbTex);
    this.mat.uniforms.tDiffuse.value = this.fbTex;
    r.render(this.quadScene, this.quadCam);
  }

  setSize(): void {
    // The framebuffer texture follows the drawing buffer size lazily in render().
  }

  /** Compile the quad program (screen target) behind the loading screen — no render. */
  warm(): void {
    const r = this.renderer;
    const prev = r.getRenderTarget();
    r.setRenderTarget(null);
    r.compile(this.quadScene, this.quadCam);
    r.setRenderTarget(prev);
  }

  dispose(): void {
    this.fbTex?.dispose();
    this.mat.dispose();
    this.geo.dispose();
  }
}
