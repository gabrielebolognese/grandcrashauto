import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { len2 } from '../../core/math';
import { SKY_UNIFORMS } from '../../world/env/shaders';

/**
 * E08 · the omens in the sky, ONE draw call (no lights, no textures): the eclipsed sun (a black disc with a white
 * corona and streamers), the omen moon (pale, mottled, cracks glowing molten as `crack` grows, a chunk breaking away
 * with `chunk`) and the sky crack (a white-violet seam along a great circle that opens from its middle with `seam`).
 * Everything sits on a sphere at 0.9 × the far plane around the camera (directions only: no origin shift needed),
 * depth-clamped and drawn in the transparent pass right after the sky dome, so terrain and clouds of geometry still
 * cover it. Premultiplied blending: rgb adds (corona, seam), alpha darkens (black sun, moon body).
 */

const SEAM_N = 64;

const VERT = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uMoonDir;
uniform vec3 uSeamA;
uniform vec3 uSeamB;
uniform float uSunR;
uniform float uMoonR;
uniform float uSeamW;
uniform float uSeamK;
uniform float uDist;
varying vec3 vK;
void main() {
  float kind = position.x;
  vec2 uv = position.yz;
  vec3 wp;
  if (kind < 1.5) {
    bool sun = kind < 0.5;
    vec3 dir = sun ? uSunDir : uMoonDir;
    float ext = sun ? 3.4 : 1.3;
    float r = (sun ? uSunR : uMoonR) * ext;
    vec3 up0 = abs(dir.y) > 0.98 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0);
    vec3 rt = normalize(cross(up0, dir));
    vec3 up = cross(dir, rt);
    wp = cameraPosition + normalize(dir + (rt * uv.x + up * uv.y) * r) * uDist;
    vK = vec3(uv * ext, kind);
  } else {
    float t = uv.x;
    float om = acos(clamp(dot(uSeamA, uSeamB), -0.999, 0.999));
    vec3 d = normalize(sin((1.0 - t) * om) * uSeamA + sin(t * om) * uSeamB);
    vec3 n = normalize(cross(uSeamA, uSeamB));
    // it opens from the middle outwards
    float open = clamp(uSeamK * 1.6 - abs(t - 0.5) * 2.0 * 0.6, 0.0, 1.0);
    float w = uSeamW * (0.25 + 0.75 * open) * (4.0);
    wp = cameraPosition + normalize(d + n * uv.y * w) * uDist;
    vK = vec3(t, uv.y, 2.0 + open);
  }
  vec4 clip = projectionMatrix * viewMatrix * vec4(wp, 1.0);
  clip.z = min(clip.z, clip.w * 0.999999);
  gl_Position = clip;
}
`;

const FRAG = /* glsl */ `
uniform float uTime;
uniform float uSunK;
uniform float uMoonK;
uniform float uCrack;
uniform float uChunk;
uniform float uSeamK;
varying vec3 vK;

float omHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
vec2 omHash2(vec2 p) { return fract(sin(vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)))) * 43758.5453); }
float omNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(omHash(i), omHash(i + vec2(1.0, 0.0)), f.x), mix(omHash(i + vec2(0.0, 1.0)), omHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
// Voronoi: x = F1, y = F2 − F1 (crack lines where small), z = cell hash
vec3 omCells(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  float f1 = 8.0;
  float f2 = 8.0;
  float id = 0.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      vec2 g = vec2(float(x), float(y));
      vec2 o = omHash2(i + g);
      float d = length(g + o - f);
      if (d < f1) { f2 = f1; f1 = d; id = omHash(i + g + 7.7); }
      else if (d < f2) { f2 = d; }
    }
  }
  return vec3(f1, f2 - f1, id);
}

void main() {
  vec3 col = vec3(0.0);
  float a = 0.0;
  if (vK.z < 0.5) {
    // ── the eclipsed sun ──
    if (uSunK < 0.002) discard;
    vec2 p = vK.xy;
    float r = length(p);
    if (r > 3.4) discard;
    float ang = atan(p.y, p.x);
    float body = 1.0 - smoothstep(0.985, 1.02, r);
    float streak = 0.55 + 0.45 * sin(ang * 5.0 + 0.7 + uTime * 0.05) * sin(ang * 11.0 - uTime * 0.08) + 0.35 * omNoise(vec2(ang * 3.0, uTime * 0.1));
    float outside = smoothstep(0.98, 1.03, r);
    float corona = outside * exp(-(r - 1.0) * 2.6 / max(0.25, streak)) * 1.8;
    float ring = exp(-pow((r - 1.02) * 26.0, 2.0)) * 5.0;
    float edge = 1.0 - smoothstep(2.6, 3.4, r);
    col = vec3(1.0, 0.96, 0.9) * (corona + ring) * edge * uSunK;
    a = body * uSunK;
  } else if (vK.z < 1.5) {
    // ── the omen moon ──
    if (uMoonK < 0.002) discard;
    vec2 p = vK.xy;
    float r = length(p);
    if (r > 1.3) discard;
    float disc = 1.0 - smoothstep(0.985, 1.0, r);
    float limb = sqrt(max(0.0, 1.0 - r * r));
    float maria = omNoise(p * 2.3 + 3.1) * 0.6 + omNoise(p * 6.0) * 0.4;
    vec3 surf = vec3(0.92, 0.84, 0.8) * (0.55 + 0.35 * maria) * (0.35 + 0.65 * limb) * 1.4;
    vec3 c = omCells(p * 3.4 + 1.7);
    vec2 o = vec2(0.32, -0.28);
    float reach = uCrack * 2.1 - length(p - o) + (c.z - 0.5) * 0.25;
    float crack = (1.0 - smoothstep(0.0, 0.05 + 0.04 * uCrack, c.y)) * smoothstep(0.0, 0.12, reach);
    float pulse = 0.75 + 0.25 * sin(uTime * 3.0 + c.z * 12.0);
    vec3 lava = vec3(4.0, 1.1, 0.25) * crack * pulse;
    // the chunk: the lower-right cap, its edge following the cracks
    float cut = dot(p, vec2(0.62, -0.78)) + (c.x - 0.3) * 0.18;
    float inChunk = step(0.38, cut);
    float rim = (1.0 - smoothstep(0.0, 0.05, abs(cut - 0.38))) * step(0.001, uChunk) * disc;
    float gone = inChunk * smoothstep(0.0, 1.0, uChunk);
    float body = disc * (1.0 - gone);
    col = (surf * body + lava * body + vec3(5.0, 1.6, 0.4) * rim) * uMoonK;
    a = body * uMoonK;
    // a faint red halo
    float halo = (1.0 - disc) * exp(-(r - 1.0) * 9.0) * 0.4;
    col += vec3(1.0, 0.35, 0.2) * halo * uMoonK;
  } else {
    // ── the sky crack ──
    float open = vK.z - 2.0;
    if (uSeamK < 0.002 || open < 0.001) discard;
    float t = vK.x;
    float jag = (omNoise(vec2(t * 46.0, 1.3)) - 0.5) * 0.35 + (omNoise(vec2(t * 160.0, uTime * 0.6)) - 0.5) * 0.12;
    float s = abs(vK.y - jag) * 4.0; // 1 = the core's edge
    float core = 1.0 - smoothstep(0.55 * open, 1.0 * open + 0.05, s);
    float glow = exp(-s * 1.4 / max(0.15, open)) * 0.9;
    float flick = 0.85 + 0.15 * sin(uTime * 7.0 + t * 40.0);
    col = (vec3(1.6, 1.5, 2.2) * core * 3.0 + vec3(0.62, 0.38, 1.0) * glow * 2.2) * flick * uSeamK;
    a = 0.0;
  }
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const _v = new THREE.Vector3();

export class Omen {
  readonly mesh: THREE.Mesh;
  private readonly mat: THREE.ShaderMaterial;
  private readonly geo: THREE.BufferGeometry;
  private readonly U: Record<string, THREE.IUniform>;
  /** Targets (0..1) and their smoothed values. */
  sunTarget = 0;
  moonTarget = 0;
  crackTarget = 0;
  chunkTarget = 0;
  seamTarget = 0;
  /** Fade time constant (s) toward the targets. */
  tau = 2;
  private time = 0;
  readonly moonDir = new THREE.Vector3(0, 0.3, -1).normalize();
  readonly seamA = new THREE.Vector3(1, 0.1, 0).normalize();
  readonly seamB = new THREE.Vector3(-1, 0.1, 0.2).normalize();
  private sunEl = 0.2;
  sunR = 0.03;
  moonR = 0.05;

  constructor(private readonly ctx: GameContext) {
    const pos: number[] = [];
    const idx: number[] = [];
    const quad = (kind: number) => {
      const b = pos.length / 3;
      pos.push(kind, -1, -1, kind, 1, -1, kind, 1, 1, kind, -1, 1);
      idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    };
    quad(0);
    quad(1);
    const b = pos.length / 3;
    for (let i = 0; i <= SEAM_N; i++) {
      const t = i / SEAM_N;
      pos.push(2, t, -1, 2, t, 1);
      if (i < SEAM_N) {
        const k = b + i * 2;
        idx.push(k, k + 2, k + 1, k + 1, k + 2, k + 3);
      }
    }
    this.geo = new THREE.BufferGeometry();
    this.geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    this.geo.setIndex(idx);
    this.U = {
      uSunDir: { value: new THREE.Vector3(0, 1, 0) },
      uMoonDir: { value: this.moonDir },
      uSeamA: { value: this.seamA },
      uSeamB: { value: this.seamB },
      uSunR: { value: 0.03 },
      uMoonR: { value: 0.05 },
      uSeamW: { value: 0.012 },
      uDist: { value: 1000 },
      uTime: { value: 0 },
      uSunK: { value: 0 },
      uMoonK: { value: 0 },
      uCrack: { value: 0 },
      uChunk: { value: 0 },
      uSeamK: { value: 0 },
    };
    this.mat = new THREE.ShaderMaterial({
      uniforms: this.U,
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      blendSrcAlpha: THREE.ZeroFactor,
      blendDstAlpha: THREE.OneFactor,
      side: THREE.DoubleSide,
      toneMapped: true,
      fog: false,
    });
    this.mesh = new THREE.Mesh(this.geo, this.mat);
    this.mesh.name = 'apocalypse.omen';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -8; // first of the transparent pass: meteors, puffs, mushrooms draw over it
    this.mesh.visible = false;
    this.mesh.userData.owner = 'apocalypse';
    this.mesh.userData.noOriginShift = true; // placed around the camera in the shader
  }

  init(): void {
    this.ctx.engine.scene.add(this.mesh);
    warmMaterials(this.ctx, [{ material: this.mat, geometry: this.geo }]);
  }

  /** Point the moon (and so the moonfall) at a compass bearing (deg, 0 = north = −Z) and elevation (deg). */
  setMoon(bearingDeg: number, elDeg: number): void {
    dirOf(bearingDeg, elDeg, this.moonDir);
  }

  /** The seam runs between two bearings at a low elevation, arching high overhead. */
  setSeam(bearingA: number, bearingB: number, elDeg: number): void {
    dirOf(bearingA, elDeg, this.seamA);
    dirOf(bearingB, elDeg, this.seamB);
  }

  /** A point on the seam (t 0..1) as a direction. */
  seamDir(t: number, out: THREE.Vector3): THREE.Vector3 {
    const A = this.seamA, B = this.seamB;
    const om = Math.acos(Math.max(-0.999, Math.min(0.999, A.dot(B))));
    const s = Math.sin(om);
    return out.copy(A).multiplyScalar(Math.sin((1 - t) * om) / s).addScaledVector(B, Math.sin(t * om) / s).normalize();
  }

  get active(): boolean {
    return this.mesh.visible;
  }

  /** Every frame (real time: the omens keep moving in slow-mo). */
  update(realDt: number): void {
    const U = this.U;
    const k = 1 - Math.exp(-realDt / Math.max(0.05, this.tau));
    const s = this.step('uSunK', this.sunTarget, k);
    const m = this.step('uMoonK', this.moonTarget, k);
    this.step('uCrack', this.crackTarget, k);
    this.step('uChunk', this.chunkTarget, k);
    const c = this.step('uSeamK', this.seamTarget, k);
    const on = s > 0.002 || m > 0.002 || c > 0.002;
    this.mesh.visible = on;
    if (!on) return;
    this.time = (this.time + realDt) % 3600;
    U.uTime.value = this.time;
    const cam = this.ctx.engine.camera as THREE.PerspectiveCamera;
    U.uDist.value = Math.max(500, (cam.far || 20000) * 0.9);
    U.uSunR.value = this.sunR;
    U.uMoonR.value = this.moonR;
    // the black sun: exactly over the sky's sun disc while it is up, else on its bearing 11° up (an omen rises at night too)
    _v.copy(SKY_UNIFORMS.uSkySun.value);
    if (_v.y < -0.02) {
      const h = Math.max(1e-4, len2(_v.x, _v.z));
      const el = this.sunEl;
      _v.set((_v.x / h) * Math.cos(el), Math.sin(el), (_v.z / h) * Math.cos(el));
    }
    (U.uSunDir.value as THREE.Vector3).copy(_v).normalize();
  }

  private step(name: string, target: number, k: number): number {
    const u = this.U[name];
    let v = (u.value as number) + (target - (u.value as number)) * k;
    if (Math.abs(target - v) < 0.002) v = target;
    u.value = v;
    return v;
  }

  /** Fade everything out (stop, restore): `tau` sets how fast. */
  clear(): void {
    this.sunTarget = this.moonTarget = this.crackTarget = this.chunkTarget = this.seamTarget = 0;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}

/** Direction for a compass bearing (0 = north = −Z, 90 = east = +X) and an elevation (deg). */
export function dirOf(bearingDeg: number, elDeg: number, out: THREE.Vector3): THREE.Vector3 {
  const az = (bearingDeg * Math.PI) / 180;
  const el = (elDeg * Math.PI) / 180;
  return out.set(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));
}

/** Compass bearing (deg) of a horizontal direction. */
export function bearingOf(dx: number, dz: number): number {
  const b = (Math.atan2(dx, -dz) * 180) / Math.PI;
  return b < 0 ? b + 360 : b;
}
