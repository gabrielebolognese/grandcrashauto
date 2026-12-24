import * as THREE from 'three';

/**
 * F01 white-out: a nuke seen from anywhere within a few km burns the whole frame white for a moment; a huge blast
 * seen up close pops the exposure. One full-screen quad drawn in the main scene (clip-space vertex shader, no matrices,
 * no depth test, last in the transparent list), so it is in every render path AND in the recorder's frames (a DOM
 * overlay would not be). HDR white through the tone mapper, so it lands on white whatever the exposure is.
 * Idle = invisible (0 draw calls). Real time (a flash is a flash, even in slow-mo).
 */

const VERT = /* glsl */ `
void main() {
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const FRAG = /* glsl */ `
uniform float uAmount;
uniform vec3 uColor;
void main() {
  gl_FragColor = vec4(uColor * 4.0, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  gl_FragColor = vec4(gl_FragColor.rgb * uAmount, uAmount);
}
`;

export class WhiteOut {
  readonly mesh: THREE.Mesh;
  private readonly mat: THREE.ShaderMaterial;
  private readonly geo = new THREE.PlaneGeometry(2, 2);
  private t = -1;
  private peak = 0;
  private rise = 0.05;
  private hold = 0.25;
  private fall = 2;
  private warm = 0;
  /** Current coverage 0..1 (agent state). */
  amount = 0;

  constructor() {
    this.mat = new THREE.ShaderMaterial({
      name: 'fx-whiteout',
      uniforms: { uAmount: { value: 0 }, uColor: { value: new THREE.Color(1, 0.97, 0.92) } },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      fog: false,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.OneFactor,
      blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    });
    const m = new THREE.Mesh(this.geo, this.mat);
    m.name = 'fx-whiteout';
    m.frustumCulled = false;
    m.matrixAutoUpdate = false;
    m.renderOrder = 1e6;
    m.visible = false;
    m.userData.warmup = true;
    m.userData.noOriginShift = true;
    this.mesh = m;
  }

  /** Draw (fully transparent) for a few frames so the program exists before the first nuke. */
  warmup(frames: number): void {
    this.warm = frames;
    this.mesh.visible = true;
  }

  /** Flash to `peak` (0..1) over `rise` s, hold, fade over `fall` s. A weaker flash never cuts a stronger one short. */
  trigger(peak: number, rise: number, hold: number, fall: number, r = 1, g = 0.97, b = 0.92): void {
    if (!(peak > 0.01)) return;
    if (this.t >= 0 && this.amount > peak) return;
    this.peak = Math.min(1, peak);
    this.rise = Math.max(0.005, rise);
    this.hold = Math.max(0, hold);
    this.fall = Math.max(0.05, fall);
    this.t = 0;
    (this.mat.uniforms.uColor.value as THREE.Color).setRGB(r, g, b);
  }

  update(realDt: number): void {
    if (this.warm > 0) {
      this.warm--;
      this.mat.uniforms.uAmount.value = 0;
      this.mesh.visible = true;
      if (this.t < 0) return;
    }
    if (this.t < 0) {
      if (this.mesh.visible) this.mesh.visible = false;
      this.amount = 0;
      return;
    }
    this.t += Math.min(0.1, Math.max(0, realDt));
    const { rise, hold, fall } = this;
    let k: number;
    if (this.t < rise) k = this.t / rise;
    else if (this.t < rise + hold) k = 1;
    else k = 1 - (this.t - rise - hold) / fall;
    if (this.t >= rise + hold + fall) {
      this.t = -1;
      k = 0;
    }
    // ease the tail so the picture swims back out of the white
    const a = this.peak * (k < 1 ? k * k * (3 - 2 * k) : 1);
    this.amount = a;
    this.mat.uniforms.uAmount.value = a;
    this.mesh.visible = a > 0.003 || this.warm > 0;
  }

  /** Drive the coverage by hand (0..1, no envelope: the caller eases it and does NOT call update()). 0 = 0 draws. */
  set(amount: number, r = 1, g = 0.97, b = 0.92): void {
    this.amount = amount;
    this.mat.uniforms.uAmount.value = amount;
    this.mesh.visible = amount > 0.003;
    if (amount > 0) (this.mat.uniforms.uColor.value as THREE.Color).setRGB(r, g, b);
  }

  clear(): void {
    this.t = -1;
    this.amount = 0;
    this.mat.uniforms.uAmount.value = 0;
    this.mesh.visible = this.warm > 0;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
