import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { SlowMoConfig } from './config';

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

// Output: rgb = per-channel multiplier for what is already on screen, a = additive amount of that same colour.
// Blend: out = src.rgb * src.a + dst * src.rgb  →  dst × (cool tint × vignette) + ripple ring.
const FRAG = /* glsl */ `
uniform float uK;
uniform float uRing;
uniform float uRingA;
uniform float uAspect;
varying vec2 vUv;
void main() {
  vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
  float r = length(p) / length(vec2(uAspect, 1.0) * 0.5);
  float vig = smoothstep(0.42, 1.08, r);
  vec3 tint = mix(vec3(1.0), vec3(0.85, 0.93, 1.0), uK);
  vec3 mul = tint * (1.0 - vig * 0.58 * uK);
  float d = r - uRing;
  float ring = uRingA > 0.0 ? exp(-d * d * 160.0) * uRingA : 0.0;
  gl_FragColor = vec4(mul, ring);
}
`;

const smoothDown = (x: number, e0: number, e1: number) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/**
 * Bullet-time look (F08): below `gradeBelow` the frame cools down (slight blue tint) and a soft vignette closes in,
 * scaled by how slow time runs. Entering bullet time sends a ripple ring out from the centre; leaving it snaps one
 * back in. One full-screen quad drawn last (0 draw calls when idle). It is part of the WebGL frame, so it also shows
 * in filmed footage. Off on Low quality.
 * TODO(F01): the 15 % desaturation belongs in F01's post pass once it exists (blending can't desaturate).
 */
export class Grade {
  private mesh: THREE.Mesh | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private k = 0;
  private ringT = -1;
  private ringOut = true;
  private enabled = true;

  constructor(
    private readonly ctx: GameContext,
    private readonly cfg: SlowMoConfig,
  ) {}

  init(): void {
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uK: { value: 0 }, uRing: { value: 0 }, uRingA: { value: 0 }, uAspect: { value: 16 / 9 } },
      transparent: true,
      depthTest: false,
      depthWrite: false,
      fog: false,
      toneMapped: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.SrcAlphaFactor,
      blendDst: THREE.SrcColorFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
    });
    const m = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.mat);
    m.name = 'slowmo-grade';
    m.frustumCulled = false;
    m.renderOrder = 10000;
    m.visible = false;
    m.userData.noOriginShift = true;
    this.mesh = m;
    this.ctx.engine.scene.add(m);
    this.onQuality();
  }

  onQuality(): void {
    this.enabled = this.ctx.quality.level !== 'low';
  }

  /** Ripple ring: out from the centre when entering bullet time, back in when leaving. */
  pulse(entering: boolean): void {
    if (!this.enabled) return;
    this.ringT = 0;
    this.ringOut = entering;
  }

  update(rdt: number, eff: number, on: boolean): void {
    const m = this.mesh;
    const mat = this.mat;
    if (!m || !mat) return;
    const below = this.cfg.gradeBelow;
    const want = this.enabled ? this.cfg.gradeStrength * smoothDown(eff, below, below * 0.4) : 0;
    // ease (real time): hit-stops / short dips don't strobe the grade
    this.k += (want - this.k) * (1 - Math.exp(-rdt * (want > this.k ? 7 : 4)));
    if (this.k < 0.002 && want === 0) this.k = 0;
    let ringA = 0;
    let ring = 0;
    if (this.ringT >= 0) {
      const dur = this.ringOut ? 0.55 : 0.3;
      this.ringT += rdt;
      const t = Math.min(1, this.ringT / dur);
      ring = this.ringOut ? 0.05 + t * 1.25 : 1.3 * (1 - t);
      ringA = (this.ringOut ? 0.22 : 0.16) * Math.sin(Math.PI * t) * (on || !this.ringOut ? 1 : 0.6);
      if (t >= 1) this.ringT = -1;
    }
    const u = mat.uniforms;
    u.uK.value = this.k;
    u.uRing.value = ring;
    u.uRingA.value = ringA;
    const { width, height } = this.ctx.engine.size;
    u.uAspect.value = width / Math.max(1, height);
    m.visible = this.k > 0.002 || ringA > 0.001;
  }

  dispose(): void {
    this.mesh?.removeFromParent();
    this.mesh?.geometry.dispose();
    this.mat?.dispose();
    this.mesh = null;
    this.mat = null;
  }
}
