import * as THREE from 'three';
import { len2 } from '../../core/math';
import type { TaskHandle } from '../../core/Tasks';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { realmWeightAt } from './core';

/**
 * B25 · the wall cloud: from outside, the storm realm's border reads as a 3 km curtain of black cloud on the horizon
 * (one curved shell, one draw call): an arc of a cylinder around the nearest realm's centre through its border point
 * on your side, a billowing top, rain-dark base, lit from inside by flickering flashes (and every real flash). Hidden
 * inside the realm (the sky is the storm there) and beyond 90 km. Depth-clamped so the far plane never clips it.
 */

const SPAN = 0.95;
const VERT = /* glsl */ `
varying vec2 vUv;
varying float vDist;
void main() {
  vUv = uv;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vDist = length(wp.xz - cameraPosition.xz);
  gl_Position = projectionMatrix * viewMatrix * wp;
  gl_Position.z = min(gl_Position.z, gl_Position.w * 0.99995);
}`;
const FRAG = /* glsl */ `
uniform float uTime;
uniform float uLightning;
uniform vec3 uFog;
uniform vec3 uFlashUV;
uniform float uFade;
varying vec2 vUv;
varying float vDist;
float h21(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }
float vn(vec2 p) { vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), f.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), f.x), f.y); }
float fbm3(vec2 p) { return 0.55 * vn(p) + 0.3 * vn(p * 2.1 + 3.7) + 0.15 * vn(p * 4.3 - 1.9); }
void main() {
  float u = vUv.x;
  float v = vUv.y;
  float n = fbm3(vec2(u * 26.0 + uTime * 0.004, v * 4.0 - uTime * 0.01));
  // billowing top, solid curtain below, soft arc ends
  float top = 0.78 + 0.2 * fbm3(vec2(u * 9.0 - uTime * 0.003, 1.7));
  float a = smoothstep(top, top - 0.18, v + (n - 0.5) * 0.12);
  a *= smoothstep(0.0, 0.14, u) * smoothstep(1.0, 0.86, u);
  // dark storm cloud, a touch lighter on the billows, rain-dark toward the base
  vec3 col = mix(vec3(0.035, 0.04, 0.06), vec3(0.11, 0.125, 0.17), n * smoothstep(0.0, 0.9, v));
  // flashes inside the curtain: a blob around uFlashUV, + the scene's own lightning
  vec2 d = (vec2(u, v) - uFlashUV.xy) * vec2(5.0, 1.6);
  float fl = uFlashUV.z * exp(-dot(d, d) * 2.5) * (0.6 + 0.6 * n);
  col += vec3(0.55, 0.62, 0.95) * (fl * 2.4 + uLightning * 0.35 * n);
  // haze with distance, but it stays a silhouette
  col = mix(col, uFog, 0.5 * smoothstep(8000.0, 70000.0, vDist));
  gl_FragColor = vec4(col, a * uFade);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

export class WallCloud {
  readonly mesh: THREE.Mesh;
  private mat: THREE.ShaderMaterial;
  private t = 0;
  private flashT = 0;
  private site: { ax: number; az: number } | null = null;
  private search: TaskHandle | null = null;
  private siteX = NaN;
  private siteZ = NaN;
  private placeT = 0;
  private fade = 0;
  private want = 0;
  /** ABSOLUTE centre + radius + facing of the shell. */
  private cx = 0;
  private cz = 0;
  private cy = 0;
  private R = 0;
  private dir = 0;
  shown = false;

  constructor(private ctx: GameContext) {
    const g = new THREE.CylinderGeometry(1, 1, 1, 48, 4, true, -SPAN / 2, SPAN);
    g.translate(0, 0.5, 0);
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: {
        uTime: GLOBAL_UNIFORMS.uTime,
        uLightning: GLOBAL_UNIFORMS.uLightning,
        uFog: { value: new THREE.Color(0x2a3040) },
        uFlashUV: { value: new THREE.Vector3(0.5, 0.4, 0) },
        uFade: { value: 0 },
      },
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
    });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = -4;
    this.mesh.userData.noOriginShift = true; // placed from ABSOLUTE numbers every frame
    this.mesh.userData.owner = 'biomeStorm';
  }

  warm(): void {
    warmMaterials(this.ctx, [{ material: this.mat, geometry: this.mesh.geometry }]);
  }

  /** Per frame: px, pz ABSOLUTE player; inside = realm weight at the player. */
  update(dt: number, px: number, pz: number, inside: number): void {
    this.t += dt;
    this.placeT -= dt;
    if (this.placeT <= 0) {
      this.placeT = 2;
      this.place(px, pz, inside);
    }
    this.fade += (this.want - this.fade) * Math.min(1, dt * 0.8);
    if (this.fade < 0.01 && this.want === 0) {
      if (this.mesh.visible) this.mesh.visible = false;
      this.shown = false;
      return;
    }
    if (!this.site) return;
    this.mesh.visible = true;
    this.shown = true;
    const o = this.ctx.origin.offset;
    this.mesh.position.set(this.cx - o.x, this.cy, this.cz - o.z);
    this.mesh.rotation.set(0, this.dir, 0);
    this.mesh.scale.set(this.R, 3000, this.R);
    const U = this.mat.uniforms;
    U.uFade.value = this.fade;
    const fog = this.ctx.engine.scene.fog as THREE.Fog | null;
    if (fog?.color) (U.uFog.value as THREE.Color).copy(fog.color);
    // flicker: a flash somewhere inside the curtain every 0.3–1.6 s
    const F = U.uFlashUV.value as THREE.Vector3;
    F.z = Math.max(0, F.z - dt * 4);
    this.flashT -= dt;
    if (this.flashT <= 0) {
      this.flashT = 0.3 + Math.random() * 1.3;
      F.set(0.15 + Math.random() * 0.7, 0.25 + Math.random() * 0.5, 0.7 + Math.random() * 0.6);
    }
  }

  private place(px: number, pz: number, inside: number): void {
    const { ctx } = this;
    this.want = 0;
    if (inside >= 0.5) return;
    // the nearest realm (W02 site), re-searched every 5 km
    // ASK-T1-mxr54ybz: the W02 search (a 120 km lattice sweep) runs in ctx.tasks, not in the arrival frame
    if (!(len2(px - this.siteX, pz - this.siteZ) < 5000)) {
      this.siteX = px;
      this.siteZ = pz;
      this.site = null;
      this.search?.cancel();
      this.search = ctx.tasks.enqueue('biomeStorm', () => {
        const f = ctx.terrain?.findBiome?.('storm', px, pz, 120);
        this.site = f ? { ax: f.ax, az: f.az } : null;
        this.placeT = 0;
      }, -1);
    }
    const s = this.site;
    if (!s) return;
    const d = len2(s.ax - px, s.az - pz);
    if (d > 90000 || d < 1) return;
    // border on your side: bisection between the site (inside) and you (outside)
    let lo = 0;
    let hi = 1;
    if (realmWeightAt(s.ax, s.az) < 0.5) return;
    for (let i = 0; i < 18; i++) {
      const m = (lo + hi) / 2;
      if (realmWeightAt(s.ax + (px - s.ax) * m, s.az + (pz - s.az) * m) >= 0.5) lo = m;
      else hi = m;
    }
    const bx = s.ax + (px - s.ax) * hi;
    const bz = s.az + (pz - s.az) * hi;
    this.R = Math.max(2000, len2(bx - s.ax, bz - s.az));
    this.cx = s.ax;
    this.cz = s.az;
    this.dir = Math.atan2(px - s.ax, pz - s.az);
    let gy = 0;
    try {
      gy = ctx.world.groundHeightAt(bx - ctx.origin.offset.x, bz - ctx.origin.offset.z);
    } catch {
      gy = 0;
    }
    this.cy = gy - 60;
    // fade in from 1.5 km outside the border (closer, the storm sky itself takes over)
    const toBorder = len2(px - bx, pz - bz);
    this.want = Math.min(1, Math.max(0, (toBorder - 600) / 1500));
  }

  dispose(): void {
    this.search?.cancel();
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}
