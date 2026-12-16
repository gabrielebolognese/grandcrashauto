import * as THREE from 'three';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';

/**
 * X03 muzzle flashes: ONE draw call. Each flash is one additive camera-facing quad drawn as a star (4 variants: 4, 5,
 * 6 or 8 spikes, rotated per shot) with a white-hot core; seen from the side it stretches along the barrel into a
 * flame tongue, seen down the barrel it is a round star. 40 ms, scaled by calibre. Flashes ride their mount (host
 * object + local offset) so a speeding car never leaves its flash behind.
 */

const VS = /* glsl */ `
attribute vec2 aCorner;
attribute vec3 iPos;
attribute vec3 iDir;
attribute vec4 iP; // size, variant, alpha, rotation
varying vec2 vUv;
varying float vVar;
varying float vAlpha;
varying float vSide;
void main() {
  vec4 mv = viewMatrix * vec4(iPos, 1.0);
  vec3 dv = normalize(mat3(viewMatrix) * iDir);
  float side = length(dv.xy);
  vec2 u = side > 0.05 ? dv.xy / side : vec2(cos(iP.w), sin(iP.w));
  vec2 v = vec2(-u.y, u.x);
  float size = iP.x;
  // the flame tongue leaves the muzzle forward
  mv.xyz += dv * size * 0.35 * side;
  float stretch = 1.0 + 2.2 * side;
  mv.xy += (u * aCorner.x * stretch + v * aCorner.y) * size * 0.5;
  vUv = aCorner;
  vVar = iP.y;
  vAlpha = iP.z;
  vSide = side;
  gl_Position = projectionMatrix * mv;
}`;

const FS = /* glsl */ `
varying vec2 vUv;
varying float vVar;
varying float vAlpha;
varying float vSide;
void main() {
  float r = length(vUv);
  if (r > 1.0) discard;
  float spikes = vVar < 0.5 ? 4.0 : vVar < 1.5 ? 5.0 : vVar < 2.5 ? 6.0 : 8.0;
  float ang = atan(vUv.y, vUv.x);
  float star = pow(abs(cos(ang * spikes * 0.5)), 10.0) * pow(max(0.0, 1.0 - r), 1.3);
  float core = pow(max(0.0, 1.0 - r * 1.6), 2.0);
  float glow = pow(max(0.0, 1.0 - r), 3.0) * 0.5;
  float a = (core * 1.4 + star * (1.0 - 0.5 * vSide) + glow) * vAlpha;
  if (a < 0.01) discard;
  vec3 hot = mix(vec3(1.0, 0.55, 0.18), vec3(1.0, 0.93, 0.75), clamp(core * 1.3, 0.0, 1.0));
  gl_FragColor = vec4(hot * a * 2.6, a);
}`;

interface Flash {
  obj: THREE.Object3D | null;
  lx: number; ly: number; lz: number;
  dx: number; dy: number; dz: number;
  t0: number;
  size: number;
  variant: number;
  rot: number;
}

const _p = new THREE.Vector3();
const _d = new THREE.Vector3();

export class MuzzleFlash {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private geo: THREE.InstancedBufferGeometry;
  private pos: Float32Array;
  private dir: Float32Array;
  private par: Float32Array;
  private aPos: THREE.InstancedBufferAttribute;
  private aDir: THREE.InstancedBufferAttribute;
  private aPar: THREE.InstancedBufferAttribute;
  private ring: Flash[] = [];
  private head = 0;
  private seq = 0;

  constructor(ctx: GameContext, private cap = 48) {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(12), 3));
    g.setAttribute('aCorner', new THREE.Float32BufferAttribute([-1, -1, 1, -1, -1, 1, 1, 1], 2));
    g.setIndex([0, 1, 2, 2, 1, 3]);
    this.pos = new Float32Array(cap * 3);
    this.dir = new Float32Array(cap * 3);
    this.par = new Float32Array(cap * 4);
    this.aPos = new THREE.InstancedBufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.aDir = new THREE.InstancedBufferAttribute(this.dir, 3).setUsage(THREE.DynamicDrawUsage);
    this.aPar = new THREE.InstancedBufferAttribute(this.par, 4).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('iPos', this.aPos);
    g.setAttribute('iDir', this.aDir);
    g.setAttribute('iP', this.aPar);
    g.instanceCount = 0;
    this.geo = g;
    this.material = new THREE.ShaderMaterial({
      vertexShader: VS,
      fragmentShader: FS,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.material.name = 'guns-muzzle';
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.name = 'guns-muzzle';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 9;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.perfOwner = 'guns';
    for (let i = 0; i < cap; i++) this.ring.push({ obj: null, lx: 0, ly: 0, lz: 0, dx: 0, dy: 0, dz: 1, t0: -9, size: 0, variant: 0, rot: 0 });
    ctx.engine.scene.add(this.mesh);
  }

  /** A flash at `local` of `obj` (or world-LOCAL when obj is null), pointing along `dirLocal` (unit, obj frame). */
  add(obj: THREE.Object3D | null, local: THREE.Vector3, dirLocal: THREE.Vector3, size: number, now: number): void {
    const f = this.ring[this.head];
    this.head = (this.head + 1) % this.cap;
    f.obj = obj;
    f.lx = local.x;
    f.ly = local.y;
    f.lz = local.z;
    f.dx = dirLocal.x;
    f.dy = dirLocal.y;
    f.dz = dirLocal.z;
    f.t0 = now;
    f.size = size;
    this.seq++;
    f.variant = this.seq & 3;
    f.rot = (this.seq * 2.399) % 6.283;
  }

  shift(dx: number, dz: number): void {
    for (const f of this.ring) if (!f.obj) {
      f.lx -= dx;
      f.lz -= dz;
    }
  }

  clear(): void {
    for (const f of this.ring) f.t0 = -9;
  }

  render(now: number, life: number): void {
    let n = 0;
    for (const f of this.ring) {
      const age = now - f.t0;
      if (age < 0 || age > life) continue;
      const k = 1 - age / life;
      if (f.obj) {
        _p.set(f.lx, f.ly, f.lz).applyMatrix4(f.obj.matrixWorld);
        _d.set(f.dx, f.dy, f.dz).transformDirection(f.obj.matrixWorld);
      } else {
        _p.set(f.lx, f.ly, f.lz);
        _d.set(f.dx, f.dy, f.dz);
      }
      const o3 = n * 3, o4 = n * 4;
      this.pos[o3] = _p.x;
      this.pos[o3 + 1] = _p.y;
      this.pos[o3 + 2] = _p.z;
      this.dir[o3] = _d.x;
      this.dir[o3 + 1] = _d.y;
      this.dir[o3 + 2] = _d.z;
      this.par[o4] = f.size * (0.75 + 0.35 * k);
      this.par[o4 + 1] = f.variant;
      this.par[o4 + 2] = Math.min(1, k * 1.4);
      this.par[o4 + 3] = f.rot;
      n++;
    }
    this.geo.instanceCount = n;
    this.mesh.visible = n > 0;
    if (!n) return;
    setUpdateRange(this.aPos, n * 3);
    setUpdateRange(this.aDir, n * 3);
    setUpdateRange(this.aPar, n * 4);
    this.aPos.needsUpdate = true;
    this.aDir.needsUpdate = true;
    this.aPar.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.material.dispose();
  }
}
