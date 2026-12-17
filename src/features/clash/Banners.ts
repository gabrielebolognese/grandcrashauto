import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { BS, type Army } from './Army';

/**
 * T8-N12 · one banner per block (ONE draw call): a pole + a cloth whose vertices wave in the vertex shader (wind ripple
 * travelling out from the pole), the side's emblem cut in the fragment (Iron: a ring and a bar; Ember: a flame). A
 * routed block drops its banner (it tips over and lies). In the truce every banner is split in both colours.
 */

const VERT_PARS = /* glsl */ `
attribute float aCloth;
attribute vec2 aUv;
uniform float uTT;
varying vec2 vUv;
varying float vCloth;
varying float vSide;
`;
const VERT = /* glsl */ `
{
  vUv = aUv;
  vCloth = aCloth;
  vSide = instanceColor.r;
  if (aCloth > 0.5) {
    float u = aUv.x;
    float ph = uTT * 5.0 + float(gl_InstanceID) * 1.7;
    transformed.z += sin(ph - u * 5.0) * 0.32 * u + sin(ph * 1.7 - u * 9.0 + aUv.y * 3.0) * 0.08 * u;
    transformed.y -= u * u * 0.12;
  }
}
`;
const FRAG_PARS = /* glsl */ `
uniform float uTruce;
uniform vec3 uBan[2];
uniform vec3 uEmb[2];
varying vec2 vUv;
varying float vCloth;
varying float vSide;
`;
const FRAG = /* glsl */ `
{
  if (vCloth > 0.5) {
    int s = vSide > 0.5 ? 1 : 0;
    vec3 base = uBan[s];
    vec3 emb = uEmb[s];
    vec2 q = vUv - vec2(0.5, 0.52);
    bool mark = false;
    if (s == 0) { float r = length(q * vec2(1.0, 1.45)); mark = (r > 0.17 && r < 0.25) || (abs(q.x) < 0.035 && abs(q.y) < 0.3); }
    else { float w = 0.2 - q.y * 0.45 + sin(q.y * 18.0) * 0.03; mark = abs(q.x) < w * 0.6 && q.y > -0.28 && q.y < 0.3; }
    if (uTruce > 0.5 && vUv.x + vUv.y * 0.7 > 0.85) { base = uBan[1 - s]; emb = uEmb[1 - s]; }
    vec3 c = mark ? emb : base;
    if (vUv.y < 0.08 || vUv.y > 0.92) c = emb * 0.9;
    diffuseColor.rgb = c;
  } else {
    diffuseColor.rgb = vec3(0.33, 0.23, 0.14);
  }
}
`;

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _y = new THREE.Vector3(0, 1, 0);
const _c = new THREE.Color();

function bannerGeometry(): THREE.BufferGeometry {
  const pos: number[] = [], nor: number[] = [], cloth: number[] = [], uv: number[] = [];
  const v = (x: number, y: number, z: number, nx: number, ny: number, nz: number, c: number, u: number, w: number) => {
    pos.push(x, y, z);
    nor.push(nx, ny, nz);
    cloth.push(c);
    uv.push(u, w);
  };
  // the pole: a thin square post 5.2 m (+ a crossbar)
  const post = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number) => {
    const F = [
      [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]],
      [[x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1]],
      [[x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0]],
      [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0]],
    ];
    for (const f of F) {
      const n = f[4];
      for (const k of [0, 1, 2, 0, 2, 3]) v(f[k][0], f[k][1], f[k][2], n[0], n[1], n[2], 0, 0, 0);
    }
  };
  post(-0.045, 0.045, 0, 5.2, -0.045, 0.045);
  post(-0.03, 1.75, 4.95, 5.02, -0.03, 0.03);
  // the cloth: 8 × 4 quads, 1.7 × 1.2 m hanging from the crossbar, double-sided (both windings)
  const NX = 8, NY = 4, W = 1.7, H = 1.2, top = 4.95;
  for (let j = 0; j < NY; j++) {
    for (let i = 0; i < NX; i++) {
      const u0 = i / NX, u1 = (i + 1) / NX, w0 = j / NY, w1 = (j + 1) / NY;
      const P = (u: number, w: number) => [0.05 + u * W, top - (1 - w) * H, 0, u, w];
      const a = P(u0, w0), b = P(u1, w0), c = P(u1, w1), d = P(u0, w1);
      for (const q of [a, b, c, a, c, d]) v(q[0], q[1], q[2], 0, 0, 1, 1, q[3], q[4]);
      for (const q of [a, c, b, a, d, c]) v(q[0], q[1], q[2], 0, 0, -1, 1, q[3], q[4]);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('aCloth', new THREE.Float32BufferAttribute(cloth, 1));
  g.setAttribute('aUv', new THREE.Float32BufferAttribute(uv, 2));
  return g;
}

export class Banners {
  readonly mesh: THREE.InstancedMesh;
  private geo: THREE.BufferGeometry;
  private mat: THREE.MeshLambertMaterial;
  private U = {
    uTT: { value: 0 },
    uTruce: { value: 0 },
    uBan: { value: [new THREE.Vector3(0.2, 0.33, 0.62), new THREE.Vector3(0.75, 0.16, 0.1)] },
    uEmb: { value: [new THREE.Vector3(0.86, 0.88, 0.92), new THREE.Vector3(0.98, 0.74, 0.25)] },
  };

  constructor(ctx: GameContext, cap: number, parent: THREE.Object3D) {
    this.geo = bannerGeometry();
    const mat = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide });
    mat.name = 'clash-banner-v1';
    const U = this.U;
    mat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\n' + VERT_PARS)
        .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + VERT);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\n' + FRAG_PARS)
        .replace('#include <color_fragment>', '#include <color_fragment>\n' + FRAG);
    };
    mat.customProgramCacheKey = () => 'clash-banner-v1';
    this.mat = mat;
    const m = new THREE.InstancedMesh(this.geo, mat, cap);
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    // side in instanceColor.r (0 iron / 1 ember): the shader picks the palette
    for (let k = 0; k < cap; k++) m.setColorAt(k, _c.setRGB(0, 0, 0));
    m.count = 0;
    m.frustumCulled = false;
    m.castShadow = true;
    m.name = 'clash.banners';
    m.userData.owner = 'clash';
    m.userData.noOriginShift = true;
    parent.add(m);
    this.mesh = m;
    try {
      warmMaterials(ctx, [{ material: mat, instanced: 'color', geometry: this.geo }]);
    } catch {
      /* best effort */
    }
  }

  setTruce(on: boolean): void {
    this.U.uTruce.value = on ? 1 : 0;
  }

  /** Per frame: one banner per block (front-centre, a little behind the first rank). */
  update(A: Army, t: number, dt: number, ground: (x: number, z: number) => number): void {
    this.U.uTT.value = t;
    const m = this.mesh;
    let n = 0;
    for (const b of A.blocks) {
      if (n >= m.instanceMatrix.count) break;
      if (b.state === BS.gone) continue;
      const want = b.bannerDrop || b.state === BS.rout || b.alive === 0 ? 1 : 0;
      b.banner += Math.sign(want - b.banner) * Math.min(Math.abs(want - b.banner), dt * (want ? 0.8 : 2));
      const back = Math.min(3.5, b.depth * 0.35);
      const x = b.ax - b.fx * back, z = b.az - b.fz * back;
      const y = ground(x, z) + (b.unit === 3 ? 1.0 : 0.4);
      // the cloth flies downwind of the march: face the block's right so it streams sideways
      _q.setFromAxisAngle(_y, Math.atan2(b.fx, b.fz) + Math.PI / 2);
      _m.compose(_p.set(x, y + Math.sin(t * 3 + b.id) * 0.06, z), _q, _s);
      if (b.banner > 0) {
        const k = b.banner * b.banner;
        _m2.makeRotationZ(-k * 1.45);
        _m.multiply(_m2);
      }
      m.setMatrixAt(n, _m);
      _c.setRGB(b.side, 0, 0);
      m.setColorAt(n, _c);
      n++;
    }
    m.count = n;
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.dispose();
    this.geo.dispose();
    this.mat.dispose();
  }
}
