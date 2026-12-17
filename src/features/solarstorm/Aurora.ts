import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { G, groups } from '../../core/Physics';
import { CONFIG } from '../../config';
import { SS } from './config';
import { isMobileDevice } from '../../core/Quality';

/**
 * T4-N05 · Day aurora curtains: 6–10 rippling sheets of light hanging from 6–10 km down to a few hundred metres
 * (Low aurora: 120 m over the roofs), green at the hem, magenta at the top. ONE merged mesh (1 draw): every sheet is a
 * strip of (segs + 1) × (ROWS + 1) vertices whose polyline lives in a float texture (ABSOLUTE points relative to an
 * anchor) → LOCAL in the vertex shader through `uShift` (anchor + drift − origin offset): no rebuilds, origin-shift
 * free. Additive, depth-tested, no depth writes; beyond the far plane the depth is clamped (it stays on the sky).
 * The CPU mirrors the shader's fold so the player's crossing test hits the sheet you see.
 */

const ROWS = 7;
const MAX_SHEETS = 10;

const VERT = /* glsl */ `
precision highp float;
uniform sampler2D uPts;
uniform vec2 uShift;
uniform float uTime;
uniform float uFold;
uniform float uDrop;
uniform vec4 uSheet[${MAX_SHEETS}];
attribute vec3 aSV;
varying float vV;
varying float vS;
varying float vI;
varying float vDist;
void main() {
  int i = int(aSV.x + 0.5);
  int j = int(aSV.y + 0.5);
  float v = aSV.z;
  int last = textureSize(uPts, 0).x - 1;
  vec4 P = texelFetch(uPts, ivec2(j, i), 0);
  vec4 A = texelFetch(uPts, ivec2(max(j - 1, 0), i), 0);
  vec4 B = texelFetch(uPts, ivec2(min(j + 1, last), i), 0);
  vec2 tg = B.xy - A.xy;
  tg /= max(length(tg), 1e-3);
  vec2 nrm = vec2(-tg.y, tg.x);
  vec4 S = uSheet[i];
  float s = float(j) * S.x;
  float k = 0.55 + 0.45 * v;
  float fold = (sin(s * 0.0011 + uTime * 0.35 + S.z) + 0.35 * sin(s * 0.0037 - uTime * 0.9 + S.z * 2.0)) * uFold * k;
  float bot = P.z + uDrop + sin(s * 0.004 + uTime * 0.6 + S.z) * 25.0;
  float top = P.w + uDrop * 0.4;
  float y = mix(bot, top, pow(v, 1.7));
  vec3 wp = vec3(P.x + uShift.x + nrm.x * fold, y, P.y + uShift.y + nrm.y * fold);
  float endF = smoothstep(0.0, 3.0, float(j)) * smoothstep(0.0, 3.0, float(last - j));
  vV = v;
  vS = s;
  vI = S.y * endF;
  vDist = distance(cameraPosition, wp);
  vec4 clip = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
}
`;

const FRAG = /* glsl */ `
precision highp float;
uniform float uTime;
uniform float uI;
uniform float uDay;
varying float vV;
varying float vS;
varying float vI;
varying float vDist;
float h1(float x) { return fract(sin(x * 127.1) * 43758.5453); }
float n1(float x) { float i = floor(x); float f = fract(x); f = f * f * (3.0 - 2.0 * f); return mix(h1(i), h1(i + 1.0), f); }
void main() {
  float r = pow(n1(vS * 0.022 + uTime * 0.12), 2.0) * 1.5 + pow(n1(vS * 0.085 - uTime * 0.35), 3.0) * 0.9;
  float hem = exp(-vV * 16.0);
  float body = exp(-vV * 2.4) * smoothstep(0.0, 0.012, vV);
  float a = (body * (0.25 + r) + hem * (0.6 + r) * 1.4) * vI * uI;
  a *= mix(1.0, 0.4, smoothstep(15000.0, 60000.0, vDist)) * smoothstep(10.0, 140.0, vDist);
  vec3 c = mix(vec3(0.05, 1.0, 0.32), vec3(0.95, 0.15, 0.8), smoothstep(0.2, 0.7, vV));
  c = mix(c, vec3(1.0, 0.3, 0.35), smoothstep(0.75, 1.0, vV) * 0.5);
  c = mix(c, vec3(0.45, 1.0, 0.6), hem * 0.25);
  gl_FragColor = vec4(c * a * uDay, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();

export class Aurora {
  readonly mesh: THREE.Mesh;
  private readonly mat: THREE.ShaderMaterial;
  private readonly geo: THREE.BufferGeometry;
  private readonly tex: THREE.DataTexture;
  private readonly tdata: Float32Array;
  readonly segs: number;
  /** Live sheets (≤ MAX_SHEETS). */
  n = 0;
  /** ABSOLUTE anchor of the texture's points. */
  ax = 0;
  az = 0;
  driftX = 0;
  driftZ = 0;
  /** Drift direction (unit) of the storm wind. */
  private wx = 0.8;
  private wz = 0.6;
  /** 0..1 shown. */
  level = 0;
  target = 0;
  /** Metres the sheets hang above their place (3000 → 0 as they come down). */
  drop = 3000;
  dropTarget = 3000;
  time = 0;
  low = false;
  private readonly sheet: THREE.Vector4[];
  private readonly segLen = new Float64Array(MAX_SHEETS);
  private readonly phase = new Float64Array(MAX_SHEETS);

  constructor(private readonly ctx: GameContext) {
    this.segs = Math.max(4, Math.min(48, Math.round(SS.segs)));
    const W = this.segs + 1;
    this.tdata = new Float32Array(W * MAX_SHEETS * 4);
    this.tex = new THREE.DataTexture(this.tdata, W, MAX_SHEETS, THREE.RGBAFormat, THREE.FloatType);
    this.tex.magFilter = THREE.NearestFilter;
    this.tex.minFilter = THREE.NearestFilter;
    this.tex.generateMipmaps = false;
    this.tex.needsUpdate = true;
    // geometry: one strip per sheet slot
    const nv = MAX_SHEETS * W * (ROWS + 1);
    const sv = new Float32Array(nv * 3);
    const pos = new Float32Array(nv * 3);
    let v = 0;
    for (let i = 0; i < MAX_SHEETS; i++)
      for (let r = 0; r <= ROWS; r++)
        for (let j = 0; j < W; j++) {
          sv[v * 3] = i;
          sv[v * 3 + 1] = j;
          sv[v * 3 + 2] = r / ROWS;
          v++;
        }
    const idx: number[] = [];
    for (let i = 0; i < MAX_SHEETS; i++) {
      const b = i * W * (ROWS + 1);
      for (let r = 0; r < ROWS; r++)
        for (let j = 0; j < this.segs; j++) {
          const a = b + r * W + j;
          idx.push(a, a + 1, a + W, a + 1, a + W + 1, a + W);
        }
    }
    this.geo = new THREE.BufferGeometry();
    this.geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.geo.setAttribute('aSV', new THREE.BufferAttribute(sv, 3));
    this.geo.setIndex(idx);
    this.geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.sheet = [];
    for (let i = 0; i < MAX_SHEETS; i++) this.sheet.push(new THREE.Vector4(100, 0, 0, 0));
    this.mat = new THREE.ShaderMaterial({
      name: 'solarstorm.aurora',
      uniforms: {
        uPts: { value: this.tex },
        uShift: { value: new THREE.Vector2() },
        uTime: { value: 0 },
        uFold: { value: SS.fold },
        uDrop: { value: 3000 },
        uI: { value: 0 },
        uDay: { value: 1 },
        uSheet: { value: this.sheet },
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      side: THREE.DoubleSide,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      fog: false,
    });
    this.mesh = new THREE.Mesh(this.geo, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    this.mesh.renderOrder = 4;
    this.mesh.userData.owner = 'solarstorm';
    this.mesh.userData.noOriginShift = true;
    ctx.engine.scene.add(this.mesh);
    try {
      warmMaterials(ctx, [{ material: this.mat, geometry: this.geo }]);
    } catch {
      /* best effort */
    }
  }

  /** Deal the sheets around an ABSOLUTE point (the player): the nearest two pass almost overhead. */
  deal(cx: number, cz: number, low: boolean, windDeg?: number): void {
    const ctx = this.ctx;
    const phone = isMobileDevice() || ctx.quality.level === 'low';
    this.n = Math.min(MAX_SHEETS, Math.max(1, Math.round(phone ? SS.sheetsPhone : SS.sheets)));
    this.low = low;
    this.ax = cx;
    this.az = cz;
    this.driftX = 0;
    this.driftZ = 0;
    const wd = windDeg ?? Math.random() * 360;
    this.wx = Math.sin((wd * Math.PI) / 180);
    this.wz = -Math.cos((wd * Math.PI) / 180);
    const W = this.segs + 1;
    const T = this.tdata;
    const off = ctx.origin.offset;
    const base = Math.random() * Math.PI * 2;
    for (let i = 0; i < MAX_SHEETS; i++) {
      const S = this.sheet[i];
      if (i >= this.n) {
        S.set(100, 0, 0, 0);
        for (let j = 0; j < W; j++) T.fill(0, (i * W + j) * 4, (i * W + j) * 4 + 4);
        continue;
      }
      // the first two cross the sky near the player, the rest fill the ring
      const ring = i < 2 ? rr(SS.ringR[0], SS.ringR[0] * 3) : rr(SS.ringR[0] * 2, SS.ringR[1]);
      const ang = base + (i / this.n) * Math.PI * 2 + rr(-0.4, 0.4);
      const mx = Math.sin(ang) * ring, mz = Math.cos(ang) * ring;
      // roughly tangential to the ring (east-west-ish arcs like the real ovals), with a bend
      const hd = ang + Math.PI / 2 + rr(-0.5, 0.5);
      const len = i < 2 ? rr(SS.sheetLen[0] * 2, SS.sheetLen[1]) : rr(SS.sheetLen[0], SS.sheetLen[1]);
      const bend = rr(-0.9, 0.9);
      const seg = len / this.segs;
      this.segLen[i] = seg;
      this.phase[i] = Math.random() * 20;
      S.set(seg, 1, this.phase[i], 0);
      let x = mx - (Math.sin(hd) * len) / 2, z = mz - (Math.cos(hd) * len) / 2;
      const topY = rr(SS.top[0], SS.top[1]);
      for (let j = 0; j < W; j++) {
        const f = j / this.segs;
        const h = hd + bend * (f - 0.5) + Math.sin(f * 7 + i) * 0.12;
        if (j > 0) {
          x += Math.sin(h) * seg;
          z += Math.cos(h) * seg;
        }
        const lx = cx + x - off.x, lz = cz + z - off.z;
        let gy = 0;
        try {
          const g = ctx.world.groundHeightAt(lx, lz);
          if (Number.isFinite(g)) gy = Math.max(0, g);
        } catch {
          /* no ground */
        }
        let bot: number;
        if (low) bot = this.roofAt(lx, lz, gy) + SS.lowClear;
        else bot = gy + rr(SS.bottom[0], SS.bottom[1]);
        const k = (i * W + j) * 4;
        T[k] = x;
        T[k + 1] = z;
        T[k + 2] = bot;
        T[k + 3] = Math.max(bot + 2000, topY);
      }
      // the hem must stay smooth along the sheet: relax the bottom once (roofs jump)
      for (let j = 1; j < W - 1; j++) {
        const k = (i * W + j) * 4;
        T[k + 2] = Math.max(T[k + 2], (T[k - 4 + 2] + T[k + 4 + 2]) * 0.5 - 10);
      }
    }
    this.tex.needsUpdate = true;
  }

  /** Re-deal only the bottoms (Low aurora toggled). */
  setLow(low: boolean): void {
    if (this.n <= 0) {
      this.low = low;
      return;
    }
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    this.low = low;
    const W = this.segs + 1;
    const T = this.tdata;
    for (let i = 0; i < this.n; i++)
      for (let j = 0; j < W; j++) {
        const k = (i * W + j) * 4;
        const lx = this.ax + this.driftX + T[k] - off.x, lz = this.az + this.driftZ + T[k + 1] - off.z;
        let gy = 0;
        try {
          const g = ctx.world.groundHeightAt(lx, lz);
          if (Number.isFinite(g)) gy = Math.max(0, g);
        } catch {
          /* no ground */
        }
        T[k + 2] = low ? this.roofAt(lx, lz, gy) + SS.lowClear : gy + rr(SS.bottom[0], SS.bottom[1]);
      }
    this.tex.needsUpdate = true;
  }

  /** Highest roof near a LOCAL point: one physics ray (buildings near the player), else a district guess. */
  private roofAt(lx: number, lz: number, gy: number): number {
    const ctx = this.ctx;
    const off = ctx.origin.offset;
    const B = CONFIG.world.cityBounds;
    const axp = lx + off.x, azp = lz + off.z;
    let roof = gy + (axp > B.minX - 200 && axp < B.maxX + 200 && azp > B.minZ - 200 && azp < B.maxZ + 200 ? SS.roofCity : SS.roofElse);
    try {
      _o.set(lx, 1500, lz);
      _d.set(0, -1, 0);
      const hit = ctx.physics.raycast(_o, _d, 1500, groups(G.ALL, G.WORLD));
      if (hit) roof = Math.max(roof, 1500 - hit.toi);
    } catch {
      /* no physics */
    }
    return roof;
  }

  update(dt: number): void {
    const k = 1 - Math.exp(-dt * 0.35);
    this.level += (this.target - this.level) * k;
    if (Math.abs(this.target - this.level) < 0.002) this.level = this.target;
    this.drop += (this.dropTarget - this.drop) * (1 - Math.exp(-dt * 0.12));
    this.time += dt;
    this.driftX += this.wx * SS.drift * dt;
    this.driftZ += this.wz * SS.drift * dt;
    const on = this.level > 0.002 && this.n > 0;
    this.mesh.visible = on;
    if (!on) return;
    const off = this.ctx.origin.offset;
    const U = this.mat.uniforms;
    (U.uShift.value as THREE.Vector2).set(this.ax + this.driftX - off.x, this.az + this.driftZ - off.z);
    U.uTime.value = this.time;
    U.uDrop.value = this.drop;
    U.uFold.value = SS.fold;
    U.uI.value = this.level * SS.intensity;
    const night = this.ctx.env.nightFactor ?? 0;
    U.uDay.value = 0.85 + 0.75 * (1 - night);
  }

  /** CPU copy of the shader's fold (v = the height fraction). */
  private foldAt(i: number, j: number, v: number): number {
    const s = j * this.segLen[i];
    const ph = this.phase[i];
    const t = this.time;
    return (Math.sin(s * 0.0011 + t * 0.35 + ph) + 0.35 * Math.sin(s * 0.0037 - t * 0.9 + ph * 2)) * SS.fold * (0.55 + 0.45 * v);
  }

  /**
   * The segment a→b (ABSOLUTE x/z, absolute y at b) crosses a sheet between its hem and its top: returns the sheet,
   * else −1. Also reports via `near` the horizontal distance to the nearest sheet whose hem is above y (for "under").
   */
  cross(ax0: number, az0: number, bx: number, bz: number, y: number, near: { d: number; hem: number }): number {
    near.d = 1e9;
    near.hem = 0;
    if (this.n <= 0 || this.level < 0.15) return -1;
    const W = this.segs + 1;
    const T = this.tdata;
    const ox = this.ax + this.driftX, oz = this.az + this.driftZ;
    let hitSheet = -1;
    for (let i = 0; i < this.n; i++) {
      let px = 0, pz = 0;
      for (let j = 0; j < W; j++) {
        const k = (i * W + j) * 4;
        const jA = Math.max(0, j - 1), jB = Math.min(W - 1, j + 1);
        let tx = T[(i * W + jB) * 4] - T[(i * W + jA) * 4], tz = T[(i * W + jB) * 4 + 1] - T[(i * W + jA) * 4 + 1];
        const tl = Math.sqrt(tx * tx + tz * tz) || 1;
        tx /= tl;
        tz /= tl;
        const bot = T[k + 2] + this.drop;
        const top = T[k + 3] + this.drop * 0.4;
        const v = Math.max(0, Math.min(1, (y - bot) / Math.max(1, top - bot)));
        const f = this.foldAt(i, j, Math.pow(v, 1 / 1.7));
        const qx = ox + T[k] - tz * f, qz = oz + T[k + 1] + tx * f;
        if (j > 0) {
          // horizontal distance of b to this segment (the "under it" test)
          const sx = qx - px, sz = qz - pz;
          const L2 = sx * sx + sz * sz || 1;
          const u = Math.max(0, Math.min(1, ((bx - px) * sx + (bz - pz) * sz) / L2));
          const dx = bx - (px + sx * u), dz = bz - (pz + sz * u);
          const d = Math.sqrt(dx * dx + dz * dz);
          if (d < near.d) {
            near.d = d;
            near.hem = bot;
          }
          if (hitSheet < 0 && y > bot - 20 && y < top && segHit(ax0, az0, bx, bz, px, pz, qx, qz)) hitSheet = i;
        }
        px = qx;
        pz = qz;
      }
    }
    return hitSheet;
  }

  /** 0..1: how much of the sky overhead is curtain (for the green cast). */
  overhead(px: number, pz: number): number {
    if (this.n <= 0) return 0;
    const W = this.segs + 1;
    const T = this.tdata;
    const ox = this.ax + this.driftX, oz = this.az + this.driftZ;
    let best = 1e9;
    for (let i = 0; i < this.n; i++)
      for (let j = 0; j < W; j += 2) {
        const k = (i * W + j) * 4;
        const dx = ox + T[k] - px, dz = oz + T[k + 1] - pz;
        const d = dx * dx + dz * dz;
        if (d < best) best = d;
      }
    const d = Math.sqrt(best);
    return Math.max(0.25, 1 - d / 6000) * this.level;
  }

  /** Distance (m) from an ABSOLUTE point to the sheets' anchor (re-deal when far). */
  anchorDist(px: number, pz: number): number {
    const dx = px - this.ax - this.driftX, dz = pz - this.az - this.driftZ;
    return Math.sqrt(dx * dx + dz * dz);
  }

  /** A point on sheet i's hem near the player (ABSOLUTE) for sparks / the status. */
  hemPoint(i: number, j: number, out: THREE.Vector3): THREE.Vector3 {
    const W = this.segs + 1;
    const k = (i * W + Math.max(0, Math.min(W - 1, j))) * 4;
    return out.set(this.ax + this.driftX + this.tdata[k], this.tdata[k + 2] + this.drop, this.az + this.driftZ + this.tdata[k + 1]);
  }

  hide(): void {
    this.level = 0;
    this.target = 0;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
    this.tex.dispose();
  }
}

function rr(a: number, b: number): number {
  return a + Math.random() * (b - a);
}

/** 2D segment intersection (p1→p2 against p3→p4). */
function segHit(x1: number, z1: number, x2: number, z2: number, x3: number, z3: number, x4: number, z4: number): boolean {
  const d = (x2 - x1) * (z4 - z3) - (z2 - z1) * (x4 - x3);
  if (Math.abs(d) < 1e-9) return false;
  const u = ((x3 - x1) * (z4 - z3) - (z3 - z1) * (x4 - x3)) / d;
  const v = ((x3 - x1) * (z2 - z1) - (z3 - z1) * (x2 - x1)) / d;
  return u >= 0 && u <= 1 && v >= 0 && v <= 1;
}
