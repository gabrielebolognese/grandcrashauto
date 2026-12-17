import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { addUpdateRange } from '../../core/nogc';
import { envUniforms, GLSL_ENV_PARS } from '../../world/env/shaders';
import { SPACE_GLSL } from './cells';

/**
 * T4-N06 · every pane of sky in ONE draw: a merged triangle soup with a fixed block of vertices per slot (≤ MAXV-gon
 * slabs, rewritten when a slot gets a new pane), each vertex tagged with its slot; the slot's pose (LOCAL position +
 * quaternion) lives in a 4 × N float texture written every frame. Two-sided shader: the outward face (local +Y) is the
 * night (stars + nebula from the pane's own sky direction), the inward face is THE SKY that was there (env's
 * `skyColor` + cloud deck along the original direction: seamless when it detaches), glowing glass edges, a fresnel
 * sheen. Depth beyond the far plane is clamped (panes still in the dome draw over the void behind them).
 */

export const MAXV = 12;
const VPS = MAXV * 12; // vertices per slot (top fan 3n, bottom fan 3n, sides 6n)

const VERT = /* glsl */ `
uniform sampler2D uPaneTex;
attribute vec3 aDir;
attribute vec4 aInfo;
varying vec3 vDir;
varying vec3 vN;
varying vec3 vW;
varying vec4 vInfo;
varying float vFade;
vec3 qrot(vec4 q, vec3 v) {
  vec3 t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}
void main() {
  int slot = int(aInfo.x + 0.5);
  vec4 t0 = texelFetch(uPaneTex, ivec2(0, slot), 0);
  vec4 t1 = texelFetch(uPaneTex, ivec2(1, slot), 0);
  vInfo = aInfo;
  vDir = aDir;
  vFade = t0.w;
  if (t0.w < 0.01) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vN = vec3(0.0, 1.0, 0.0);
    vW = vec3(0.0);
    return;
  }
  vec3 wp = t0.xyz + qrot(t1, position);
  vN = qrot(t1, normal);
  vW = wp;
  vec4 clip = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  clip.z = min(clip.z, clip.w * 0.999998);
  gl_Position = clip;
}
`;

const FRAG = /* glsl */ `
${GLSL_ENV_PARS}
${SPACE_GLSL}
varying vec3 vDir;
varying vec3 vN;
varying vec3 vW;
varying vec4 vInfo;
varying float vFade;
void main() {
  if (vFade < 0.01) discard;
  vec3 d = normalize(vDir);
  vec3 n = normalize(vN);
  vec3 v = normalize(cameraPosition - vW);
  float side = vInfo.y;
  float rimK = vInfo.z; // 0 at the polygon rim … 1 at the centre
  float fr = pow(1.0 - abs(dot(n, v)), 4.0);
  vec3 col;
  if (side < 0.5) {
    // the night side
    col = sbSpace(d, uTime) * 1.4;
    col += vec3(0.55, 0.8, 1.3) * (1.0 - smoothstep(0.0, 0.07, rimK)) * 1.6;
    col += vec3(0.35, 0.45, 0.8) * fr * 0.5;
  } else if (side < 1.5) {
    // the sky that was there
    vec3 sd = d;
    sd.y = max(sd.y, 0.02);
    sd = normalize(sd);
    col = skyColor(sd);
    vec3 deck;
    float c = cloudDeck(sd, deck);
    col = mix(col, deck, c * 0.85);
    col += vec3(0.9, 0.95, 1.0) * fr * 0.35;
    col += vec3(0.8, 0.95, 1.2) * (1.0 - smoothstep(0.0, 0.05, rimK)) * 1.2;
  } else {
    // the glass edge
    float sh = 0.75 + 0.25 * sin(uTime * 5.0 + vW.y * 0.05 + d.x * 40.0);
    col = vec3(0.75, 0.95, 1.25) * 1.6 * sh + vec3(0.6, 0.8, 1.0) * fr;
  }
  // haze when the pane is low and far
  float dist = length(cameraPosition - vW);
  float fk = smoothstep(uFogNear, uFogFar * 1.2, dist) * (1.0 - smoothstep(700.0, 2200.0, vW.y)) * 0.75;
  col = mix(col, uFogColor, fk);
  gl_FragColor = vec4(col * vFade, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class Panes {
  readonly mesh: THREE.Mesh;
  readonly mat: THREE.ShaderMaterial;
  readonly geo: THREE.BufferGeometry;
  readonly tex: THREE.DataTexture;
  private readonly tdata: Float32Array;
  private readonly pos: THREE.BufferAttribute;
  private readonly nor: THREE.BufferAttribute;
  private readonly dir: THREE.BufferAttribute;
  private readonly info: THREE.BufferAttribute;

  constructor(private readonly ctx: GameContext, readonly slots: number) {
    const n = slots * VPS;
    this.geo = new THREE.BufferGeometry();
    this.pos = new THREE.BufferAttribute(new Float32Array(n * 3), 3);
    this.nor = new THREE.BufferAttribute(new Float32Array(n * 3), 3);
    this.dir = new THREE.BufferAttribute(new Float32Array(n * 3), 3);
    this.info = new THREE.BufferAttribute(new Float32Array(n * 4), 4);
    for (const a of [this.pos, this.nor, this.dir, this.info]) a.setUsage(THREE.DynamicDrawUsage);
    const inf = this.info.array as Float32Array;
    for (let s = 0; s < slots; s++) for (let k = 0; k < VPS; k++) inf[(s * VPS + k) * 4] = s;
    this.geo.setAttribute('position', this.pos);
    this.geo.setAttribute('normal', this.nor);
    this.geo.setAttribute('aDir', this.dir);
    this.geo.setAttribute('aInfo', this.info);
    this.geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.tdata = new Float32Array(4 * slots * 4);
    this.tex = new THREE.DataTexture(this.tdata, 4, slots, THREE.RGBAFormat, THREE.FloatType);
    this.tex.magFilter = THREE.NearestFilter;
    this.tex.minFilter = THREE.NearestFilter;
    this.tex.generateMipmaps = false;
    this.tex.needsUpdate = true;
    this.mat = new THREE.ShaderMaterial({
      name: 'skybreak.panes',
      uniforms: { ...envUniforms(), uPaneTex: { value: this.tex } },
      vertexShader: VERT,
      fragmentShader: FRAG,
      side: THREE.DoubleSide,
      fog: false,
    });
    this.mesh = new THREE.Mesh(this.geo, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.userData.owner = 'skybreak';
    this.mesh.userData.noOriginShift = true;
    ctx.engine.scene.add(this.mesh);
    try {
      warmMaterials(ctx, [{ material: this.mat, geometry: this.geo }]);
    } catch {
      /* best effort */
    }
  }

  /**
   * Write slot s's slab: polygon (x, z pairs in the pane frame, CCW seen from +Y), per-vertex original sky directions
   * (dirs: x, y, z per polygon vertex) and the centroid's direction. Thickness t (local Y ±t/2).
   */
  setShape(s: number, poly: Float64Array, nv: number, dirs: Float64Array, cdir: Float64Array, t: number): void {
    const P = this.pos.array as Float32Array;
    const N = this.nor.array as Float32Array;
    const D = this.dir.array as Float32Array;
    const I = this.info.array as Float32Array;
    let v = s * VPS;
    const h = t / 2;
    const put = (x: number, y: number, z: number, nx: number, ny: number, nz: number, dx: number, dy: number, dz: number, side: number, rim: number) => {
      P[v * 3] = x;
      P[v * 3 + 1] = y;
      P[v * 3 + 2] = z;
      N[v * 3] = nx;
      N[v * 3 + 1] = ny;
      N[v * 3 + 2] = nz;
      D[v * 3] = dx;
      D[v * 3 + 1] = dy;
      D[v * 3 + 2] = dz;
      I[v * 4 + 1] = side;
      I[v * 4 + 2] = rim;
      v++;
    };
    for (let k = 0; k < nv; k++) {
      const k2 = (k + 1) % nv;
      const ax = poly[k * 2], az = poly[k * 2 + 1], bx = poly[k2 * 2], bz = poly[k2 * 2 + 1];
      // top (night, +Y): CCW seen from +Y in (x, z) → triangle (c, b, a) faces +Y with x right, z down… DoubleSide anyway
      put(0, h, 0, 0, 1, 0, cdir[0], cdir[1], cdir[2], 0, 1);
      put(bx, h, bz, 0, 1, 0, dirs[k2 * 3], dirs[k2 * 3 + 1], dirs[k2 * 3 + 2], 0, 0);
      put(ax, h, az, 0, 1, 0, dirs[k * 3], dirs[k * 3 + 1], dirs[k * 3 + 2], 0, 0);
      // bottom (sky, −Y)
      put(0, -h, 0, 0, -1, 0, cdir[0], cdir[1], cdir[2], 1, 1);
      put(ax, -h, az, 0, -1, 0, dirs[k * 3], dirs[k * 3 + 1], dirs[k * 3 + 2], 1, 0);
      put(bx, -h, bz, 0, -1, 0, dirs[k2 * 3], dirs[k2 * 3 + 1], dirs[k2 * 3 + 2], 1, 0);
      // side quad
      let nx = bz - az, nz = -(bx - ax);
      const nl = Math.sqrt(nx * nx + nz * nz) || 1;
      nx /= nl;
      nz /= nl;
      const da = k * 3, db = k2 * 3;
      put(ax, h, az, nx, 0, nz, dirs[da], dirs[da + 1], dirs[da + 2], 2, 0);
      put(bx, h, bz, nx, 0, nz, dirs[db], dirs[db + 1], dirs[db + 2], 2, 0);
      put(bx, -h, bz, nx, 0, nz, dirs[db], dirs[db + 1], dirs[db + 2], 2, 0);
      put(ax, h, az, nx, 0, nz, dirs[da], dirs[da + 1], dirs[da + 2], 2, 0);
      put(bx, -h, bz, nx, 0, nz, dirs[db], dirs[db + 1], dirs[db + 2], 2, 0);
      put(ax, -h, az, nx, 0, nz, dirs[da], dirs[da + 1], dirs[da + 2], 2, 0);
    }
    // unused vertices of the block: degenerate
    const end = (s + 1) * VPS;
    for (; v < end; v++) {
      P[v * 3] = P[v * 3 + 1] = P[v * 3 + 2] = 0;
    }
    const start = s * VPS;
    addUpdateRange(this.pos, start * 3, VPS * 3);
    addUpdateRange(this.nor, start * 3, VPS * 3);
    addUpdateRange(this.dir, start * 3, VPS * 3);
    addUpdateRange(this.info, start * 4, VPS * 4);
  }

  /** Slot pose (LOCAL), fade 0 = hidden. */
  setPose(s: number, x: number, y: number, z: number, q: THREE.Quaternion, fade: number): void {
    const T = this.tdata;
    const o = s * 16;
    T[o] = x;
    T[o + 1] = y;
    T[o + 2] = z;
    T[o + 3] = fade;
    T[o + 4] = q.x;
    T[o + 5] = q.y;
    T[o + 6] = q.z;
    T[o + 7] = q.w;
  }

  hide(s: number): void {
    this.tdata[s * 16 + 3] = 0;
  }

  commit(any: boolean): void {
    this.mesh.visible = any;
    if (any) this.tex.needsUpdate = true;
  }

  dispose(): void {
    this.ctx.engine.scene.remove(this.mesh);
    this.geo.dispose();
    this.mat.dispose();
    this.tex.dispose();
  }
}
