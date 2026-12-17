import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { setUpdateRange } from '../../core/nogc';

/**
 * S12 · Big soft puffs (ONE instanced draw for every launch site): the steam cloud that swallows the pad at ignition,
 * the smoke column a climbing rocket leaves in the sky, the dust of a pad explosion. CPU-simulated (LOCAL positions,
 * shifted on originShift), camera-facing quads with a soft lumpy disc, lit from the sun side, `glow` = exhaust fire
 * light (orange). Capacity CAP; when full, new puffs are dropped (never allocates after init).
 */

const CAP = 640;

export class Clouds {
  readonly mesh: THREE.Mesh;
  private readonly geo: THREE.InstancedBufferGeometry;
  private readonly aPos: THREE.InstancedBufferAttribute;
  private readonly aCol: THREE.InstancedBufferAttribute;
  // sim state (structure of arrays)
  private n = 0;
  private readonly px = new Float32Array(CAP);
  private readonly py = new Float32Array(CAP);
  private readonly pz = new Float32Array(CAP);
  private readonly vx = new Float32Array(CAP);
  private readonly vy = new Float32Array(CAP);
  private readonly vz = new Float32Array(CAP);
  private readonly s0 = new Float32Array(CAP);
  private readonly s1 = new Float32Array(CAP);
  private readonly age = new Float32Array(CAP);
  private readonly life = new Float32Array(CAP);
  private readonly glow = new Float32Array(CAP);
  private readonly shade = new Float32Array(CAP);
  private readonly drag = new Float32Array(CAP);
  private readonly seed = new Float32Array(CAP);
  private readonly mat: THREE.ShaderMaterial;
  /** Wind drift (m/s, LOCAL axes). */
  windX = 2;
  windZ = 0.8;

  constructor() {
    const g = new THREE.InstancedBufferGeometry();
    const base = new THREE.PlaneGeometry(1, 1);
    g.index = base.index;
    g.setAttribute('position', base.getAttribute('position'));
    this.aPos = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4);
    this.aCol = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4);
    this.aPos.setUsage(THREE.DynamicDrawUsage);
    this.aCol.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('iPos', this.aPos);
    g.setAttribute('iCol', this.aCol);
    g.instanceCount = 0;
    this.geo = g;
    this.mat = new THREE.ShaderMaterial({
      name: 'rocket-clouds',
      uniforms: { uNight: GLOBAL_UNIFORMS.uNight, uSunDir: GLOBAL_UNIFORMS.uSunDir },
      transparent: true,
      depthWrite: false,
      fog: false,
      vertexShader: /* glsl */ `
        attribute vec4 iPos;
        attribute vec4 iCol;
        varying vec2 vUv;
        varying vec4 vCol;
        varying float vLit;
        uniform vec3 uSunDir;
        void main() {
          vUv = position.xy * 2.0;
          vCol = iCol;
          vec3 right = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
          vec3 up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
          float rot = iCol.w * 6.2831;
          float c = cos(rot), s = sin(rot);
          vec2 p = vec2(c * position.x - s * position.y, s * position.x + c * position.y);
          vec3 wp = iPos.xyz + (right * p.x + up * p.y) * iPos.w;
          // the sun side of the puff is brighter (screen-space approximation)
          vLit = 0.5 + 0.5 * dot(normalize(right * position.x + up * position.y + vec3(0.0, 0.35, 0.0)), normalize(uSunDir));
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uNight;
        varying vec2 vUv;
        varying vec4 vCol;
        varying float vLit;
        void main() {
          float r = length(vUv);
          float a0 = atan(vUv.y, vUv.x);
          float lump = 0.82 + 0.1 * sin(a0 * 5.0 + vCol.w * 40.0) + 0.08 * sin(a0 * 9.0 - vCol.w * 23.0);
          float d = 1.0 - smoothstep(0.35 * lump, 1.0 * lump, r);
          if (d <= 0.003) discard;
          float shade = vCol.y;
          vec3 lit = vec3(1.0, 0.98, 0.95) * mix(0.72, 1.0, vLit);
          vec3 col = lit * shade;
          col *= mix(1.0, 0.22, uNight);
          col += vec3(1.0, 0.55, 0.22) * vCol.z * (1.0 - r * 0.6);
          gl_FragColor = vec4(col, d * vCol.x);
        }
      `,
    });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    this.mesh.name = 'rocket-clouds';
    this.mesh.userData.owner = 'rocket';
  }

  get count(): number {
    return this.n;
  }

  /** One puff at LOCAL (x, y, z): velocity, size from → to (m), life (s), glow 0..1 (fades fast), shade (1 white, 0.4 grey). */
  add(x: number, y: number, z: number, vx: number, vy: number, vz: number, size0: number, size1: number, life: number, glow = 0, shade = 1, drag = 0.25): void {
    if (this.n >= CAP) return;
    const i = this.n++;
    this.px[i] = x;
    this.py[i] = y;
    this.pz[i] = z;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.vz[i] = vz;
    this.s0[i] = size0;
    this.s1[i] = size1;
    this.age[i] = 0;
    this.life[i] = life;
    this.glow[i] = glow;
    this.shade[i] = shade;
    this.drag[i] = drag;
    this.seed[i] = Math.random();
  }

  /** Room left (callers scale their emission down near the cap). */
  get free(): number {
    return CAP - this.n;
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.n; i++) {
      this.px[i] -= dx;
      this.pz[i] -= dz;
    }
  }

  clear(): void {
    this.n = 0;
    this.geo.instanceCount = 0;
  }

  update(dt: number): void {
    const P = this.aPos.array as Float32Array, C = this.aCol.array as Float32Array;
    let w = 0;
    for (let i = 0; i < this.n; i++) {
      const a = this.age[i] + dt;
      if (a >= this.life[i]) continue;
      const k = Math.exp(-this.drag[i] * dt);
      const vx = this.vx[i] * k + this.windX * (1 - k);
      const vy = this.vy[i] * k;
      const vz = this.vz[i] * k + this.windZ * (1 - k);
      const x = this.px[i] + vx * dt, y = this.py[i] + vy * dt, z = this.pz[i] + vz * dt;
      // compact into slot w
      this.px[w] = x;
      this.py[w] = y;
      this.pz[w] = z;
      this.vx[w] = vx;
      this.vy[w] = vy;
      this.vz[w] = vz;
      this.s0[w] = this.s0[i];
      this.s1[w] = this.s1[i];
      this.age[w] = a;
      this.life[w] = this.life[i];
      this.glow[w] = this.glow[i] * Math.exp(-dt * 1.6);
      this.shade[w] = this.shade[i];
      this.drag[w] = this.drag[i];
      this.seed[w] = this.seed[i];
      const u = a / this.life[i];
      const grow = 1 - (1 - u) * (1 - u);
      const size = this.s0[w] + (this.s1[w] - this.s0[w]) * grow;
      const alpha = Math.min(1, a * 3) * (1 - u * u) * 0.85;
      const o = w * 4;
      P[o] = x;
      P[o + 1] = y;
      P[o + 2] = z;
      P[o + 3] = size;
      C[o] = alpha;
      C[o + 1] = this.shade[w];
      C[o + 2] = this.glow[w];
      C[o + 3] = this.seed[w];
      w++;
    }
    this.n = w;
    this.geo.instanceCount = w;
    if (w > 0) {
      setUpdateRange(this.aPos, w * 4);
      setUpdateRange(this.aCol, w * 4);
      this.aPos.needsUpdate = true;
      this.aCol.needsUpdate = true;
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
