import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { Heli } from './Heli';

/**
 * P05 · the Skyline's searchlight: an additive volumetric cone from the light pivot to what it hits (one X01 hitscan
 * ray at 15 Hz, ≤ 260 m) and a soft pool of light projected on the ground there. NO real light (light budget).
 * Night only (fades in with uNight); one set in the world, on your Skyline (else the nearest one within 800 m).
 */

const CONE_VS = /* glsl */ `
varying float vZ;
varying float vF;
void main() {
  vZ = position.z;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vec3 n = normalize(normalMatrix * normal);
  vF = abs(dot(n, normalize(-mv.xyz)));
  gl_Position = projectionMatrix * mv;
}`;
const CONE_FS = /* glsl */ `
uniform float uK;
varying float vZ;
varying float vF;
void main() {
  float a = uK * pow(1.0 - clamp(vZ, 0.0, 1.0), 1.4) * pow(vF, 1.6);
  gl_FragColor = vec4(vec3(1.0, 0.95, 0.82) * a, 1.0);
}`;
const POOL_FS = /* glsl */ `
uniform float uK;
varying vec2 vUv;
void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float r = dot(p, p);
  float a = uK * exp(-r * 3.2) * (1.0 - smoothstep(0.8, 1.0, r));
  gl_FragColor = vec4(vec3(1.0, 0.94, 0.8) * a, 1.0);
}`;
const POOL_VS = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const HALF = 6.5 * (Math.PI / 180);
const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _n = new THREE.Vector3();
const X = new THREE.Vector3(1, 0, 0);
const Y = new THREE.Vector3(0, 1, 0);
const Z = new THREE.Vector3(0, 0, 1);

export class Searchlight {
  private cone: THREE.Mesh | null = null;
  private pool: THREE.Mesh | null = null;
  private coneMat: THREE.ShaderMaterial | null = null;
  private poolMat: THREE.ShaderMaterial | null = null;
  private len = 120;
  private rayT = 0;
  private hitOk = false;
  private readonly hitP = new THREE.Vector3();
  private readonly hitN = new THREE.Vector3(0, 1, 0);
  private k = 0;
  /** force on (NEWS CAM / command) */
  forced = false;

  constructor(private ctx: GameContext) {}

  init(): void {
    const geo = new THREE.ConeGeometry(1, 1, 24, 1, true);
    geo.translate(0, -0.5, 0);
    geo.rotateX(-Math.PI / 2); // apex at the origin, base at z = 1
    this.coneMat = new THREE.ShaderMaterial({
      uniforms: { uK: { value: 0 } }, vertexShader: CONE_VS, fragmentShader: CONE_FS,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    });
    this.coneMat.name = 'heli-beam';
    const cone = new THREE.Mesh(geo, this.coneMat);
    cone.name = 'heli:searchlight';
    cone.frustumCulled = false;
    cone.visible = false;
    cone.renderOrder = 6;
    cone.userData.noOriginShift = true;
    cone.userData.owner = 'heli';
    this.poolMat = new THREE.ShaderMaterial({
      uniforms: { uK: { value: 0 } }, vertexShader: POOL_VS, fragmentShader: POOL_FS,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
    });
    this.poolMat.name = 'heli-pool';
    const pg = new THREE.PlaneGeometry(1, 1);
    pg.rotateX(-Math.PI / 2);
    const pool = new THREE.Mesh(pg, this.poolMat);
    pool.name = 'heli:searchpool';
    pool.visible = false;
    pool.renderOrder = 5;
    pool.userData.noOriginShift = true;
    pool.userData.owner = 'heli';
    const scene = this.ctx.engine.scene;
    scene.add(cone, pool);
    this.cone = cone;
    this.pool = pool;
    try {
      warmMaterials(this.ctx, [{ material: this.coneMat, geometry: geo }, { material: this.poolMat, geometry: pg }]);
    } catch {
      /* best effort */
    }
  }

  /** Every frame: the beam on `h` (or off), aimed by the heli's light gimbal. */
  update(dt: number, h: Heli | null): void {
    const cone = this.cone;
    const pool = this.pool;
    if (!cone || !pool || !this.coneMat || !this.poolMat) return;
    const night = GLOBAL_UNIFORMS.uNight.value;
    const want = h && !h.crashed && h.model.light && h.lights ? Math.max(smooth(0.18, 0.55, night), this.forced ? 0.35 : 0) : 0;
    this.k += (want - this.k) * Math.min(1, dt * 3);
    if (this.k < 0.01 || !h || !h.model.light) {
      cone.visible = pool.visible = false;
      return;
    }
    const root = h.visual.root;
    _o.copy(h.model.light).applyQuaternion(root.quaternion).add(root.position);
    _q.setFromAxisAngle(Y, h.aimYaw);
    _q2.setFromAxisAngle(X, -Math.min(-0.15, h.aimPitch));
    _q.multiply(_q2);
    _q.premultiply(root.quaternion);
    _d.copy(Z).applyQuaternion(_q);
    // the throw: one ray at 15 Hz
    this.rayT -= dt;
    if (this.rayT <= 0) {
      this.rayT = 1 / 15;
      const hit = this.ctx.weapons?.hitscan(_o, _d, 260, h.body);
      this.hitOk = !!hit;
      if (hit) {
        this.hitP.copy(hit.point);
        this.hitN.copy(hit.normal);
      }
    }
    const len = this.hitOk ? Math.max(4, _o.distanceTo(this.hitP)) : 200;
    this.len += (len - this.len) * Math.min(1, dt * 12);
    const r = this.len * Math.tan(HALF);
    cone.position.copy(_o);
    cone.quaternion.copy(_q);
    cone.scale.set(r, r, this.len);
    cone.visible = true;
    this.coneMat.uniforms.uK.value = 0.22 * this.k;
    if (this.hitOk) {
      pool.position.copy(this.hitP).addScaledVector(this.hitN, 0.05);
      _n.copy(this.hitN);
      pool.quaternion.setFromUnitVectors(Y, _n);
      const s = r * 2.6 / Math.max(0.35, Math.abs(_d.dot(_n)));
      pool.scale.set(s, 1, s);
      this.poolMat.uniforms.uK.value = 1.1 * this.k;
      pool.visible = true;
    } else pool.visible = false;
  }

  dispose(): void {
    this.cone?.removeFromParent();
    this.pool?.removeFromParent();
    this.cone?.geometry.dispose();
    this.pool?.geometry.dispose();
    this.coneMat?.dispose();
    this.poolMat?.dispose();
  }
}

function smooth(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}
