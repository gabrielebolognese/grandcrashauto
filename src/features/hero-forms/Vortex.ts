import * as THREE from 'three';
import { HF } from './config';

/**
 * H04 surprise (Violet): the sky answers. A slow vortex of dark cloud forms 400 m above Kestrel (ONE disc, a
 * log-spiral cloud shader with a glowing eye), drifts after him and pulses violet with every bolt. Fades in over
 * `vortexFade` s when he goes Violet, out when he leaves it. A top-level scene child (the floating origin moves it).
 * Off on low quality. +1 draw call while visible.
 */
export class Vortex {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private readonly u = {
    uTime: { value: 0 },
    uAlpha: { value: 0 },
    uPulse: { value: 0 },
    uColor: { value: new THREE.Color(0.69, 0.42, 1) },
    uSpin: { value: 0.12 },
  };
  private alpha = 0;
  private pulse = 0;
  private placed = false;

  constructor() {
    this.material = new THREE.ShaderMaterial({
      uniforms: this.u,
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform float uAlpha;
        uniform float uPulse;
        uniform vec3 uColor;
        uniform float uSpin;
        varying vec2 vUv;
        float vh(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
        }
        float vn(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(mix(vh(i), vh(i + vec2(1.0, 0.0)), f.x), mix(vh(i + vec2(0.0, 1.0)), vh(i + vec2(1.0, 1.0)), f.x), f.y);
        }
        void main() {
          vec2 d = vUv * 2.0 - 1.0;
          float r = length(d);
          if (r > 1.0) discard;
          float a = atan(d.y, d.x);
          // log spiral arms turning slowly; the inner ring turns faster (a real vortex)
          float th = a + 2.4 * log(r + 0.04) - uTime * uSpin * (1.0 + 1.5 * (1.0 - r));
          float arms = 0.5 + 0.5 * sin(th * 3.0);
          vec2 q = vec2(cos(th), sin(th)) * (1.2 + 3.0 * r) + vec2(r * 5.0, uTime * 0.03);
          float n = vn(q * 2.0) * 0.6 + vn(q * 5.1 + 3.7) * 0.4;
          float dens = smoothstep(0.06, 0.3, r) * (1.0 - smoothstep(0.7, 1.0, r));
          dens *= clamp(0.35 + 0.75 * arms * (0.5 + n), 0.0, 1.0);
          // the eye: a dark hole rimmed with a glow that flares with the bolts
          float eye = smoothstep(0.2, 0.05, r);
          vec3 cloud = mix(vec3(0.07, 0.05, 0.12), vec3(0.22, 0.17, 0.3), n * arms);
          vec3 glow = uColor * (0.35 + 3.5 * uPulse) * (smoothstep(0.42, 0.12, r) + 0.3 * arms * (1.0 - r));
          vec3 col = cloud + glow * (0.5 + 0.5 * n);
          float alpha = clamp(dens + eye * 0.5, 0.0, 1.0) * uAlpha;
          gl_FragColor = vec4(col, alpha);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
    });
    const geo = new THREE.CircleGeometry(1, 72).rotateX(Math.PI / 2);
    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.name = 'heroForms-vortex';
    this.mesh.visible = false;
    this.mesh.frustumCulled = false;
    this.mesh.userData.owner = 'heroForms';
  }

  /** A bolt flashed (0..1). */
  flash(k: number): void {
    this.pulse = Math.max(this.pulse, k);
  }

  /**
   * Per frame. on = Violet and the hero is shown; at = his LOCAL centre, ground = the ground under him; colour = the
   * aura colour (sRGB hex).
   */
  update(realDt: number, on: boolean, at: THREE.Vector3, ground: number, hex: number): void {
    const want = on ? 1 : 0;
    const rate = realDt / Math.max(0.2, HF.vortexFade);
    this.alpha = want > this.alpha ? Math.min(want, this.alpha + rate) : Math.max(want, this.alpha - rate);
    if (this.alpha <= 0.001) {
      this.mesh.visible = false;
      this.placed = false;
      return;
    }
    const y = Math.max(ground, at.y - 60) + HF.vortexAlt;
    const m = this.mesh;
    if (!this.placed) {
      m.position.set(at.x, y, at.z);
      this.placed = true;
    } else {
      // it drifts after him (lags a few seconds behind a fast flight)
      const k = Math.min(1, realDt * 0.35);
      m.position.x += (at.x - m.position.x) * k;
      m.position.z += (at.z - m.position.z) * k;
      m.position.y += (y - m.position.y) * Math.min(1, realDt * 0.5);
    }
    const r = HF.vortexR * (0.55 + 0.45 * this.alpha);
    m.scale.set(r, 1, r);
    m.visible = true;
    const u = this.u;
    u.uTime.value += realDt;
    u.uAlpha.value = this.alpha * 0.92;
    this.pulse = Math.max(0, this.pulse - realDt * 2.2);
    u.uPulse.value = this.pulse + 0.08 * (0.5 + 0.5 * Math.sin(u.uTime.value * 1.3));
    u.uColor.value.setHex(hex);
    u.uSpin.value = HF.vortexSpin;
  }

  hide(): void {
    this.alpha = 0;
    this.mesh.visible = false;
    this.placed = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
