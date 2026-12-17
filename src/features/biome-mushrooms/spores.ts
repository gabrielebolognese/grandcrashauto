import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { CFG } from './config';

/**
 * B12 · Spore clouds: ≤ 6 soft green-gold fog bubbles (ONE InstancedMesh of spheres, both sides, a soft fresnel /
 * swirl shader: from inside the bubble the world drowns in spores). Puffballs pop into one, the cap slam makes the big
 * ones. State ABSOLUTE (converted per frame), drifting with the wind, growing in, fading out.
 */

const MAX = 8;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();

export interface SporeCloud {
  ax: number;
  y: number;
  az: number;
  R: number;
  age: number;
  life: number;
  seed: number;
  k: number;
}

const VERT = /* glsl */ `
attribute vec2 aSeed;
varying vec3 vN;
varying vec3 vV;
varying vec3 vP;
varying float vFade;
varying float vSeed;
void main() {
  vec4 wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
  vN = normalize(mat3(modelMatrix) * mat3(instanceMatrix) * normal);
  vV = normalize(cameraPosition - wp.xyz);
  vP = position;
  vFade = aSeed.y;
  vSeed = aSeed.x;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const FRAG = /* glsl */ `
uniform float uTime;
uniform float uNight;
varying vec3 vN;
varying vec3 vV;
varying vec3 vP;
varying float vFade;
varying float vSeed;
void main() {
  float f = abs(dot(normalize(vN), normalize(vV)));
  float sw = 0.5 + 0.5 * sin(vP.x * 5.0 + uTime * 0.7 + vSeed * 20.0) * sin(vP.z * 4.3 - uTime * 0.5) * sin(vP.y * 3.7 + uTime * 0.4);
  float a = pow(f, 1.6) * (0.55 + 0.45 * sw) * vFade;
  if (a < 0.01) discard;
  vec3 day = mix(vec3(0.78, 0.86, 0.45), vec3(0.85, 0.76, 0.42), sw);
  vec3 night = mix(vec3(0.55, 1.0, 0.6), vec3(0.6, 0.95, 1.0), sw) * 1.3;
  gl_FragColor = vec4(mix(day, night, uNight), clamp(a, 0.0, 0.9));
}`;

export class SporeClouds {
  readonly list: SporeCloud[] = [];
  mesh: THREE.InstancedMesh | null = null;
  material: THREE.ShaderMaterial | null = null;
  private seedAttr: THREE.InstancedBufferAttribute | null = null;
  popped = 0;

  constructor(private ctx: GameContext) {}

  build(): void {
    if (this.mesh) return;
    const geo = new THREE.IcosahedronGeometry(1, 2);
    this.seedAttr = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 2), 2);
    this.seedAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aSeed', this.seedAttr);
    this.material = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uTime: GLOBAL_UNIFORMS.uTime, uNight: GLOBAL_UNIFORMS.uNight },
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.InstancedMesh(geo, this.material, MAX);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.renderOrder = 4;
    mesh.userData.owner = 'mushrooms';
    mesh.userData.noOriginShift = true;
    this.mesh = mesh;
    this.ctx.engine.scene.add(mesh);
  }

  /** A cloud at a LOCAL point (radius m). Oldest goes when full. */
  spawn(x: number, y: number, z: number, R = CFG.spores.radius, life = CFG.spores.life): void {
    const max = Math.min(MAX, this.ctx.quality.level === 'low' ? 2 : CFG.spores.max);
    while (this.list.length >= max) this.list.shift();
    const o = this.ctx.origin.offset;
    this.list.push({ ax: x + o.x, y, az: z + o.z, R, age: 0, life, seed: Math.random(), k: 0 });
    this.popped++;
  }

  clear(): void {
    this.list.length = 0;
    if (this.mesh) this.mesh.count = 0;
  }

  /** Is a LOCAL point inside a cloud (0..1 depth)? */
  densityAt(x: number, y: number, z: number): number {
    const o = this.ctx.origin.offset;
    let best = 0;
    for (const c of this.list) {
      const r = c.R * Math.min(1, c.age / CFG.spores.grow);
      const dx = x + o.x - c.ax, dy = y - c.y, dz = z + o.z - c.az;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d < r) best = Math.max(best, (1 - d / r) * c.k);
    }
    return best;
  }

  update(dt: number): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const w = this.ctx.env.weather;
    const wind = (this.ctx.env as unknown as { wind?: THREE.Vector3 }).wind;
    const drift = CFG.spores.drift;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const c = this.list[i];
      c.age += dt;
      if (c.age > c.life) {
        this.list.splice(i, 1);
        continue;
      }
      if (wind) {
        c.ax += wind.x * drift * dt;
        c.az += wind.z * drift * dt;
      } else if (w) {
        c.ax += (w.windSpeed ?? 2) * drift * 0.7 * dt;
      }
      c.y += 0.4 * dt;
      c.k = Math.min(1, c.age / 0.4, (c.life - c.age) / 5);
    }
    const o = this.ctx.origin.offset;
    let n = 0;
    for (const c of this.list) {
      const grow = Math.min(1, c.age / CFG.spores.grow);
      const r = c.R * (0.25 + 0.75 * (1 - (1 - grow) * (1 - grow)));
      _p.set(c.ax - o.x, c.y + r * 0.35, c.az - o.z);
      _s.set(r, r * 0.7, r);
      _q.identity();
      _m.compose(_p, _q, _s);
      mesh.setMatrixAt(n, _m);
      this.seedAttr!.setXY(n, c.seed, c.k * CFG.spores.opacity);
      n++;
    }
    mesh.count = n;
    if (n) {
      mesh.instanceMatrix.needsUpdate = true;
      this.seedAttr!.needsUpdate = true;
    }
  }

  dispose(): void {
    this.clear();
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh.dispose();
    }
    this.material?.dispose();
    this.mesh = null;
    this.material = null;
  }
}
