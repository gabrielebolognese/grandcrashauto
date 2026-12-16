import * as THREE from 'three';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { NEON_CFG } from './config';

/**
 * B23 · Bass-drop screen FX: ONE full-screen quad (clip-space, no depth, drawn last, +1 draw call only while
 * active): the white-magenta flash (0.2 s, every tier) and the glitch (0.4 s, `postFx` tiers only): scanlines, torn
 * horizontal slices in cyan / magenta, block noise. The chromatic split itself is F01's lens punch (HeatHaze: one
 * distortion pass on Medium+, toggled — no recompiles), reached duck-typed until fx exposes it
 * (TODO(F01): a public `fx.punch?(amount, s)`). Low: the white flash only.
 */

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;
const FRAG = /* glsl */ `
uniform float uFlash;
uniform float uGlitch;
uniform float uTime;
uniform float uSeed;
uniform vec2 uRes;
varying vec2 vUv;
float gh(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
void main() {
  vec3 add = vec3(0.0);
  float dark = 0.0;
  // the drop flash: white-hot core fading to magenta
  add += mix(vec3(1.0, 0.25, 0.85), vec3(1.0, 0.95, 1.0), uFlash) * uFlash * 1.35;
  if (uGlitch > 0.001) {
    float row = floor(vUv.y * uRes.y / 3.0);
    // scanlines (every 3 px) + a rolling band
    dark += (mod(row, 2.0) < 1.0 ? 0.22 : 0.0) * uGlitch;
    float roll = fract(vUv.y * 1.5 - uTime * 2.7);
    add += vec3(0.5, 0.2, 0.7) * smoothstep(0.97, 1.0, roll) * uGlitch * 0.5;
    // torn slices: random horizontal bands flash cyan / magenta and shift blocks
    float band = floor(vUv.y * 24.0 + uSeed * 7.0);
    float tear = step(0.72, gh(vec2(band, floor(uTime * 30.0) + uSeed)));
    float side = gh(vec2(band * 1.7, uSeed + 3.0));
    float blk = step(0.55, gh(vec2(floor(vUv.x * 18.0 + side * 9.0), band + floor(uTime * 24.0))));
    vec3 tc = side < 0.5 ? vec3(0.1, 0.95, 1.0) : vec3(1.0, 0.15, 0.75);
    add += tc * tear * (0.25 + 0.35 * blk) * uGlitch;
    dark += tear * (1.0 - blk) * 0.25 * uGlitch;
  }
  float a = clamp(dark, 0.0, 0.8);
  gl_FragColor = vec4(add, a);
}
`;

type Punch = { kit?: { haze?: { punch?(amount: number, seconds: number): void } } };

export class NeonGlitch {
  private readonly mesh: THREE.Mesh;
  private readonly mat: THREE.ShaderMaterial;
  private flashT = 0;
  private flashDur = 0.2;
  private glitchT = 0;
  private glitchDur = 0.4;
  private time = 0;

  constructor(private readonly ctx: GameContext) {
    this.mat = new THREE.ShaderMaterial({
      name: 'neon.glitch',
      uniforms: {
        uFlash: { value: 0 },
        uGlitch: { value: 0 },
        uTime: { value: 0 },
        uSeed: { value: 0 },
        uRes: { value: new THREE.Vector2(1280, 720) },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      // premultiplied: rgb adds light, alpha darkens (scanlines)
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      toneMapped: false,
      fog: false,
    });
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.mat);
    this.mesh.name = 'neon.glitch';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 10000;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.perfOwner = 'neon';
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
    warmMaterials(this.ctx, [{ material: this.mat }]);
  }

  get active(): boolean {
    return this.flashT > 0 || this.glitchT > 0;
  }

  /** The drop: flash on every tier, the glitch + chromatic punch where postFx is on. flash = false: the glitch only
   *  (B27 hologram fly-throughs; low tiers then get a short faint flash so something still happens). */
  fire(strength = 1, flash = true): void {
    const q0 = this.ctx.quality.current as { postFx?: boolean };
    const glitchOk = q0.postFx !== false && this.ctx.quality.level !== 'low';
    if (flash || !glitchOk) {
      this.flashDur = Math.max(0.05, flash ? NEON_CFG.flashS : 0.12);
      this.flashT = this.flashDur * (flash ? 1 : 0.35);
    }
    const q = this.ctx.quality.current as { postFx?: boolean };
    if (q.postFx !== false && this.ctx.quality.level !== 'low') {
      this.glitchDur = Math.max(0.05, NEON_CFG.glitchS);
      this.glitchT = this.glitchDur;
      this.mat.uniforms.uSeed.value = Math.random() * 100;
      try {
        (this.ctx.fx as unknown as Punch).kit?.haze?.punch?.(Math.min(1.5, 0.8 + 0.5 * strength), this.glitchDur);
      } catch {
        /* F01 absent */
      }
    }
  }

  update(realDt: number): void {
    const dt = Math.min(0.1, Math.max(0, realDt));
    this.time += dt;
    if (this.flashT > 0) this.flashT = Math.max(0, this.flashT - dt);
    if (this.glitchT > 0) this.glitchT = Math.max(0, this.glitchT - dt);
    const on = this.flashT > 0 || this.glitchT > 0;
    this.mesh.visible = on;
    if (!on) return;
    const U = this.mat.uniforms;
    const f = this.flashT / this.flashDur;
    U.uFlash.value = f * f * 0.85;
    const g = this.glitchT / this.glitchDur;
    // stutters: on / off flicker inside the 0.4 s
    U.uGlitch.value = g > 0 ? (0.55 + 0.45 * g) * (Math.sin(this.time * 61) > -0.35 ? 1 : 0.25) : 0;
    U.uTime.value = this.time;
    const el = this.ctx.engine.renderer.domElement;
    U.uRes.value.set(el.width || 1280, el.height || 720);
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}
