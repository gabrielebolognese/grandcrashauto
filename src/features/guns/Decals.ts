import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { setUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';

/**
 * X03 bullet holes: ONE draw call (instanced quads), a ring of 256 / 128 / 64 by quality on static surfaces (walls,
 * roads, the ground, rock). Procedural in the shader (no texture): a dark hole in a ragged soot ring with chipped
 * cracks; variant 1 = a white crack star in glass; grazing hits stretch into a groove along the shot. Faded in the
 * shader from the birth time (no per-frame uploads), dimmed at night, gone beyond ~260 m. LOCAL data, the mesh is
 * noOriginShift (positions rewritten on originShift).
 */

const VS = /* glsl */ `
attribute vec2 aCorner;
attribute vec3 iPos;
attribute vec3 iNrm;
attribute vec3 iTan;
attribute vec4 iP; // size, stretch, variant, birth
uniform float uNow;
uniform float uLife;
uniform float uFade;
varying vec2 vUv;
varying float vVar;
varying float vAlpha;
varying float vSeed;
void main() {
  vec3 n = normalize(iNrm);
  vec3 t = normalize(iTan - n * dot(iTan, n));
  vec3 b = cross(n, t);
  float size = iP.x;
  vec3 p = iPos + n * 0.012 + (t * aCorner.x * iP.y + b * aCorner.y) * size * 0.5;
  vUv = aCorner;
  vVar = iP.z;
  vSeed = fract(iPos.x * 0.731 + iPos.y * 0.413 + iPos.z * 0.277);
  float age = uNow - iP.w;
  vAlpha = age < 0.0 ? 0.0 : 1.0 - smoothstep(uLife - uFade, uLife, age);
  vec4 mv = viewMatrix * vec4(p, 1.0);
  vAlpha *= 1.0 - smoothstep(160.0, 260.0, -mv.z);
  gl_Position = projectionMatrix * mv;
}`;

const FS = /* glsl */ `
uniform float uNight;
varying vec2 vUv;
varying float vVar;
varying float vAlpha;
varying float vSeed;
void main() {
  if (vAlpha < 0.01) discard;
  float r = length(vUv);
  if (r > 1.0) discard;
  float ang = atan(vUv.y, vUv.x);
  float a;
  vec3 col;
  if (vVar < 0.5) {
    float hole = 1.0 - smoothstep(0.14, 0.22, r);
    float rag = 0.5 + 0.22 * sin(ang * 7.0 + vSeed * 31.0) * sin(ang * 3.0 + vSeed * 17.0);
    float soot = (1.0 - smoothstep(0.18, rag, r)) * 0.72;
    float cr = pow(abs(sin(ang * 2.5 + vSeed * 40.0)), 28.0) * (1.0 - smoothstep(0.2, 0.8, r)) * 0.6;
    a = max(hole, max(soot, cr));
    col = mix(vec3(0.17, 0.15, 0.14), vec3(0.02, 0.02, 0.02), hole);
  } else {
    float hole = 1.0 - smoothstep(0.07, 0.12, r);
    float rays = pow(abs(sin(ang * 2.0 + vSeed * 23.0)), 70.0) + pow(abs(sin(ang * 3.5 + vSeed * 11.0)), 90.0);
    float ring = 1.0 - smoothstep(0.0, 0.035, abs(r - 0.34 - 0.06 * sin(ang * 5.0 + vSeed * 9.0)));
    float crack = rays * (1.0 - smoothstep(0.1, 1.0, r)) + ring * (1.0 - smoothstep(0.3, 0.6, r)) * 0.7;
    a = max(hole, clamp(crack, 0.0, 0.85));
    col = mix(vec3(0.9, 0.95, 1.0), vec3(0.04, 0.05, 0.06), hole);
  }
  col *= 1.0 - 0.6 * uNight;
  a *= vAlpha;
  if (a < 0.02) discard;
  gl_FragColor = vec4(col, a);
}`;

function up(a: THREE.InstancedBufferAttribute, count: number, start: number): void {
  setUpdateRange(a, count, start);
  a.needsUpdate = true;
}

export class Decals {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private geo: THREE.InstancedBufferGeometry;
  private pos: Float32Array;
  private nrm: Float32Array;
  private tan: Float32Array;
  private par: Float32Array;
  private aPos: THREE.InstancedBufferAttribute;
  private aNrm: THREE.InstancedBufferAttribute;
  private aTan: THREE.InstancedBufferAttribute;
  private aPar: THREE.InstancedBufferAttribute;
  private readonly cap: number;
  private limit: number;
  private head = 0;
  private hi = 0;
  private d0 = Infinity;
  private d1 = -1;
  private uNow = { value: 0 };
  private uLife = { value: 30 };
  private uFade = { value: 4 };
  /** Holes placed so far (stats). */
  added = 0;

  constructor(ctx: GameContext, cap: number) {
    this.cap = cap;
    this.limit = cap;
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(12), 3));
    g.setAttribute('aCorner', new THREE.Float32BufferAttribute([-1, -1, 1, -1, -1, 1, 1, 1], 2));
    g.setIndex([0, 1, 2, 2, 1, 3]);
    this.pos = new Float32Array(cap * 3);
    this.nrm = new Float32Array(cap * 3);
    this.tan = new Float32Array(cap * 3);
    this.par = new Float32Array(cap * 4);
    for (let i = 0; i < cap; i++) this.par[i * 4 + 3] = -1e9;
    this.aPos = new THREE.InstancedBufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.aNrm = new THREE.InstancedBufferAttribute(this.nrm, 3).setUsage(THREE.DynamicDrawUsage);
    this.aTan = new THREE.InstancedBufferAttribute(this.tan, 3).setUsage(THREE.DynamicDrawUsage);
    this.aPar = new THREE.InstancedBufferAttribute(this.par, 4).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('iPos', this.aPos);
    g.setAttribute('iNrm', this.aNrm);
    g.setAttribute('iTan', this.aTan);
    g.setAttribute('iP', this.aPar);
    g.instanceCount = 0;
    this.geo = g;
    this.material = new THREE.ShaderMaterial({
      vertexShader: VS,
      fragmentShader: FS,
      uniforms: { uNow: this.uNow, uLife: this.uLife, uFade: this.uFade, uNight: GLOBAL_UNIFORMS.uNight },
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -4,
    });
    this.material.name = 'guns-decals';
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.name = 'guns-decals';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.perfOwner = 'guns';
    ctx.engine.scene.add(this.mesh);
  }

  setLimit(n: number): void {
    this.limit = Math.max(8, Math.min(this.cap, n | 0));
    if (this.head >= this.limit) this.head = 0;
    for (let i = this.limit; i < this.hi; i++) this.kill(i);
  }

  /** A hole at p (LOCAL) on a surface with normal n, shot along d; size m; variant 0 hole / 1 glass crack. */
  add(p: THREE.Vector3, n: THREE.Vector3, d: THREE.Vector3, size: number, variant: number, now: number): void {
    const i = this.head;
    this.head = (this.head + 1) % this.limit;
    const o3 = i * 3, o4 = i * 4;
    this.pos[o3] = p.x;
    this.pos[o3 + 1] = p.y;
    this.pos[o3 + 2] = p.z;
    this.nrm[o3] = n.x;
    this.nrm[o3 + 1] = n.y;
    this.nrm[o3 + 2] = n.z;
    // stretch along the shot projected on the surface: grazing hits leave a groove
    const dn = d.x * n.x + d.y * n.y + d.z * n.z;
    let tx = d.x - n.x * dn, ty = d.y - n.y * dn, tz = d.z - n.z * dn;
    const tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
    if (tl < 1e-3) {
      // head-on: any tangent, a random roll
      const a = Math.random() * 6.283;
      if (Math.abs(n.y) < 0.9) {
        tx = -n.z * Math.cos(a);
        ty = Math.sin(a);
        tz = n.x * Math.cos(a);
      } else {
        tx = Math.cos(a);
        ty = 0;
        tz = Math.sin(a);
      }
    } else {
      tx /= tl;
      ty /= tl;
      tz /= tl;
    }
    this.tan[o3] = tx;
    this.tan[o3 + 1] = ty;
    this.tan[o3 + 2] = tz;
    const graze = Math.min(1, Math.abs(dn));
    this.par[o4] = size;
    this.par[o4 + 1] = variant > 0.5 ? 1 : 1 + Math.min(1.6, (1 - graze) * 2.2);
    this.par[o4 + 2] = variant;
    this.par[o4 + 3] = now;
    if (i >= this.hi) this.hi = i + 1;
    this.mark(i);
    this.added++;
  }

  /** Every hole within r of c goes at once (the wall there was destroyed / breached). */
  removeNear(c: THREE.Vector3, r: number): number {
    const r2 = r * r;
    let n = 0;
    for (let i = 0; i < this.hi; i++) {
      if (this.par[i * 4 + 3] < -1e8) continue;
      const dx = this.pos[i * 3] - c.x, dy = this.pos[i * 3 + 1] - c.y, dz = this.pos[i * 3 + 2] - c.z;
      if (dx * dx + dy * dy + dz * dz > r2) continue;
      this.kill(i);
      n++;
    }
    return n;
  }

  private kill(i: number): void {
    this.par[i * 4 + 3] = -1e9;
    this.mark(i);
  }

  private mark(i: number): void {
    if (i < this.d0) this.d0 = i;
    if (i > this.d1) this.d1 = i;
  }

  clear(): void {
    for (let i = 0; i < this.hi; i++) this.par[i * 4 + 3] = -1e9;
    if (this.hi) this.mark(0), this.mark(this.hi - 1);
    this.hi = 0;
    this.head = 0;
    this.flush();
    this.geo.instanceCount = 0;
    this.mesh.visible = false;
  }

  /** Live holes (stats; cheap). */
  count(now: number, life: number): number {
    let n = 0;
    for (let i = 0; i < this.hi; i++) if (now - this.par[i * 4 + 3] < life) n++;
    return n;
  }

  shift(dx: number, dz: number): void {
    if (!this.hi) return;
    for (let i = 0; i < this.hi; i++) {
      this.pos[i * 3] -= dx;
      this.pos[i * 3 + 2] -= dz;
    }
    this.mark(0);
    this.mark(this.hi - 1);
  }

  /** Per frame: the fade clock, pending uploads. */
  update(now: number, life: number, fade: number): void {
    this.uNow.value = now;
    this.uLife.value = life;
    this.uFade.value = fade;
    this.flush();
    this.geo.instanceCount = this.hi;
    this.mesh.visible = this.hi > 0;
  }

  private flush(): void {
    if (this.d1 < this.d0) return;
    const s = this.d0, c = this.d1 - this.d0 + 1;
    up(this.aPos, c * 3, s * 3);
    up(this.aNrm, c * 3, s * 3);
    up(this.aTan, c * 3, s * 3);
    up(this.aPar, c * 4, s * 4);
    this.d0 = Infinity;
    this.d1 = -1;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.material.dispose();
  }
}
