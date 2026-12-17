import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

// Output: rgb = per-channel multiplier of what is on screen, a = additive amount of that same colour
// (blend: out = src.rgb * src.a + dst * src.rgb). Sepia-gold tint, scan lines, a rolling tracking band, vignette,
// a white flash for undone blasts.
const FRAG = /* glsl */ `
uniform float uK;
uniform float uT;
uniform float uSpeed;
uniform float uFlash;
uniform float uAspect;
uniform float uLines;
varying vec2 vUv;
float h1(float n) { return fract(sin(n) * 43758.5453); }
void main() {
  vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
  float r = length(p) / length(vec2(uAspect, 1.0) * 0.5);
  float vig = smoothstep(0.45, 1.1, r);
  vec3 gold = vec3(1.08, 0.86, 0.55);
  vec3 mul = mix(vec3(1.0), gold, uK);
  // scan lines (fixed to the screen) + a fine jitter line
  float sl = 0.5 + 0.5 * sin(vUv.y * uLines * 3.14159);
  mul *= 1.0 - 0.13 * uK * sl;
  // rolling tracking band (faster with the speed)
  float by = fract(uT * (0.18 + 0.12 * uSpeed));
  float band = exp(-pow((vUv.y - (1.0 - by)) * 22.0, 2.0));
  float n = h1(floor(vUv.y * 180.0) + floor(uT * 30.0));
  float lift = uK * (0.05 + band * (0.25 + 0.35 * n));
  mul *= 1.0 - vig * 0.55 * uK;
  float a = lift + uFlash;
  gl_FragColor = vec4(mul + vec3(uFlash * 0.4), a);
}
`;

/**
 * T2-N05 · Rewind grade: a VHS-gold scrub look (sepia-gold multiply, scan lines, a rolling tracking band, vignette)
 * plus a flash when an undone blast is crossed. One full-screen quad drawn last (0 draws when idle); part of the WebGL
 * frame, so it shows in filmed footage.
 */
export class RewindGrade {
  private mesh: THREE.Mesh | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private k = 0;
  private flash = 0;
  private t = 0;

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: {
        uK: { value: 0 }, uT: { value: 0 }, uSpeed: { value: 1 }, uFlash: { value: 0 }, uAspect: { value: 16 / 9 }, uLines: { value: 240 },
      },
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
    m.name = 'rewind-grade';
    m.frustumCulled = false;
    m.renderOrder = 10001;
    m.visible = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'rewind';
    m.userData.replayIgnore = true;
    this.mesh = m;
    this.ctx.engine.scene.add(m);
  }

  /** An undone blast: a short bright flash. */
  pulse(strength: number): void {
    this.flash = Math.max(this.flash, Math.min(0.5, strength));
  }

  update(rdt: number, on: boolean, speed: number): void {
    const m = this.mesh;
    const mat = this.mat;
    if (!m || !mat) return;
    const want = on ? 1 : 0;
    this.k += (want - this.k) * (1 - Math.exp(-rdt * (on ? 12 : 5)));
    if (this.k < 0.003 && !on) this.k = 0;
    this.flash = Math.max(0, this.flash - rdt * 2.2);
    this.t += rdt;
    const u = mat.uniforms;
    u.uK.value = this.k;
    u.uT.value = this.t % 1000;
    u.uSpeed.value = speed;
    u.uFlash.value = this.flash;
    const { width, height } = this.ctx.engine.size;
    u.uAspect.value = width / Math.max(1, height);
    u.uLines.value = Math.max(120, Math.min(360, height * 0.5));
    m.visible = this.k > 0.003 || this.flash > 0.003;
  }

  dispose(): void {
    this.mesh?.removeFromParent();
    this.mesh?.geometry.dispose();
    this.mat?.dispose();
    this.mesh = null;
    this.mat = null;
  }
}
