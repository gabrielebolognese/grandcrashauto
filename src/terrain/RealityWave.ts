import * as THREE from 'three';
import { CONFIG } from '../config';
import { GLOBAL_UNIFORMS } from '../core/uniforms';

/**
 * W03 · The reality wave's visible front: ONE open cylinder (additive, double-sided, no depth write) racing outward
 * from where you stood when you forced a biome. A shimmering curtain of light in the new biome's colour, banded and
 * flickering, tallest at the ground, thinning upward; it fades as it reaches its max radius. Built at init (hidden,
 * flagged for the warm-up compile), positioned from its ABSOLUTE centre every frame (floating-origin safe).
 */
export class RealityWave {
  readonly mesh: THREE.Mesh;
  private mat: THREE.ShaderMaterial;
  private ax = 0;
  private az = 0;
  private baseY = 0;
  private active = false;

  constructor() {
    const g = new THREE.CylinderGeometry(1, 1, 1, 160, 1, true);
    g.translate(0, 0.5, 0);
    this.mat = new THREE.ShaderMaterial({
      name: 'terrain.realityWave',
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      fog: false,
      uniforms: {
        uColor: { value: new THREE.Color(1, 0.6, 0.9) },
        uTime: GLOBAL_UNIFORMS.uTime,
        uFade: { value: 1 },
        uRadius: { value: 1 },
      },
      vertexShader: /* glsl */ `
varying vec2 vUv;
varying vec3 vW;
void main() {
  vUv = uv;
  vec4 w = modelMatrix * vec4(position, 1.0);
  vW = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`,
      fragmentShader: /* glsl */ `
uniform vec3 uColor;
uniform float uTime;
uniform float uFade;
uniform float uRadius;
varying vec2 vUv;
varying vec3 vW;
void main() {
  float y = vUv.y;
  // bands racing up the curtain + a fine flicker around the circumference
  float a = vUv.x * 6.2831853 * (uRadius / 40.0);
  float bands = 0.55 + 0.45 * sin(y * 46.0 - uTime * 9.0 + sin(a * 0.07 + uTime) * 2.0);
  float flick = 0.7 + 0.3 * sin(a * 0.9 + uTime * 13.0) * sin(a * 0.31 - uTime * 5.0);
  float edge = smoothstep(0.0, 0.04, y) * pow(1.0 - y, 2.2);
  float glow = edge * bands * flick;
  vec3 col = mix(uColor, vec3(1.0), 0.35 + 0.3 * bands) * glow * 2.2;
  gl_FragColor = vec4(col * uFade, 1.0);
}`,
    });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.name = 'terrain.realityWave.warmup';
    this.mesh.userData.warmup = true; // tiny program: compiled at warm-up, never mid-game
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 5;
    this.mesh.visible = false;
  }

  /** Start at an ABSOLUTE centre (ground height y) in a 0xRRGGBB colour. */
  start(ax: number, az: number, y: number, color: number): void {
    this.ax = ax;
    this.az = az;
    this.baseY = y;
    this.mat.uniforms.uColor.value.set(color);
    this.active = true;
  }

  /** radius < 0 = finished. off = floating-origin offset. */
  update(radius: number, offX: number, offZ: number): void {
    if (!this.active) return;
    if (radius < 0) {
      this.active = false;
      this.mesh.visible = false;
      return;
    }
    const max = CONFIG.terrain.biomes.wave.maxRadius;
    const r = Math.max(1, radius);
    const h = 700 + r * 0.12;
    this.mesh.visible = true;
    this.mesh.position.set(this.ax - offX, this.baseY - 200, this.az - offZ);
    this.mesh.scale.set(r, h, r);
    this.mat.uniforms.uRadius.value = r;
    this.mat.uniforms.uFade.value = (1 - Math.min(1, Math.max(0, (r - max * 0.7) / (max * 0.3)))) * Math.min(1, r / 60);
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}
