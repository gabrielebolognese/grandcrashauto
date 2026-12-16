import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../core/uniforms';
import type { GameContext } from '../game/contracts';
import { defineFeatureConfig } from '../game/features';
import { HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../terrain/horizon';
import { addUpdateRange, setUpdateRange } from '../core/nogc';

/**
 * F15 · Contrails & sonic booms: the renderer half (owner T8, created by Fx). The logic (who emits, Mach, the boom
 * carpet, commands) is src/features/aerofx. Everything here is preallocated:
 *  - RibbonSet `trails` (contrails + coloured smoke trails) and `vortices` (wingtip spirals): one draw call each. Each
 *    ribbon is a ring buffer of SEGMENTS (4 own vertices each: both endpoints carry their own birth / tangent), so a
 *    strip can stop and restart anywhere without a smear, a segment dies with its older endpoint, and the newest
 *    segment ("tip") is rewritten every frame from the last point to the emitter (no gap behind the engines).
 *    Positions are LOCAL in the buffer (mesh `noOriginShift`), shifted by −delta on originShift.
 *  - Vapour cones (2 slots, shared geometry): a flickering white shroud around the fuselage near Mach 1.
 *  - Shimmer rings (4 slots): the conical ring snapping off the plane at the boom (additive, chromatic fringe).
 * Ribbons are camera-facing in the vertex shader, widen / fade / drift with the wind by age, are lit by the sun colour
 * (pink at sunset), hazed like the far plumes and squashed into the far plane like them (contrails 10 km away read).
 */

export type ContrailMode = 'auto' | 'on' | 'off';
export type SmokeColor = 'off' | 'white' | 'red' | 'blue' | 'rainbow';
export const SMOKE_COLORS: readonly SmokeColor[] = ['off', 'white', 'red', 'blue', 'rainbow'];

/** Ribbon kinds (aB.w in the shader). */
export const RK = { contrail: 0, white: 1, red: 2, blue: 3, rainbow: 4, vortexL: 5, vortexR: 6 } as const;

export const AERO = defineFeatureConfig('aerofx', {
  /** auto = altitude / thrust rule · on = every flying plane above 150 m AGL · off. */
  contrails: 'auto' as ContrailMode,
  /** Air-show smoke from your plane's engines at any altitude. */
  smoke: 'off' as SmokeColor,
  /** Contrail altitude (m above sea level, game-scaled); snow / tundra biomes or falling snow: snowAlt. */
  minAlt: 2200,
  snowAlt: 900,
  /** Sky traffic cruises lower than real airliners (1.3–2.6 km): their trails start here (decision F15). */
  skyMinAlt: 1600,
  /** Engine spool / throttle needed. */
  minThrust: 0.3,
  contrailLife: 90,
  contrailW0: 0.6,
  contrailW1: 40,
  contrailAlpha: 0.72,
  smokeLife: 20,
  smokeAlpha: 0.9,
  /** Min on-screen width (rad of view, × distance) so far trails stay a hairline instead of vanishing. */
  minAngularWidth: 0.0011,
  /** Emission interval (s) at the top quality (lower tiers stretch it to keep the life). */
  interval: 0.15,
  vortexG: 2.5,
  vortexAoa: 10,
  vortexLife: 1.5,
  vapourMin: 0.88,
  vapourMinHumid: 0.85,
  vapourMax: 1.03,
  vapourAlpha: 0.5,
  ringAlpha: 0.9,
  ringLife: 0.7,
  /** Boom carpet (per 0.25 s while M > 1): alarms / startle / dust ≥ alarmP · glass + D01 impacts ≥ glassP · knocks,
   *  facades blown out, props tumble ≥ knockP (overpressure p = (60 / max(h, 30))^0.75 · (M − 1)^0.125). */
  carpet: { interval: 0.25, samples: 8, alarmP: 0.15, glassP: 0.3, knockP: 0.6, maxAgl: 4000, widthK: 0.6 },
  /** Ribbons / segments per quality tier. */
  ribbons: { high: 8, medium: 6, low: 3 } as Record<string, number>,
  points: { high: 600, medium: 400, low: 200 } as Record<string, number>,
  /** Wingtip vortices off on this tier. */
  vortexOffLow: true,
});

const MAX_RIBBONS = 8;
const MAX_POINTS = 600;
const VORTEX_RIBBONS = 2;
const VORTEX_POINTS = 96;

const NOISE = /* glsl */ `
float aHash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float aNoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(aHash(i), aHash(i + vec2(1.0, 0.0)), f.x), mix(aHash(i + vec2(0.0, 1.0)), aHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
`;

const SQUASH = /* glsl */ `
  float d = length(mv.xyz);
  if (uTHaze.z > 0.5 && d > uTSquash.x) {
    float d2 = uTSquash.x + (uTSquash.y - uTSquash.x) * (1.0 - exp(-(d - uTSquash.x) / uTSquash.z));
    mv.xyz *= d2 / d;
    d = d2;
  }
  float lim = uCamFar * 0.95;
  if (d > lim) mv.xyz *= lim / d;
`;

const RIBBON_VERT = /* glsl */ `
attribute vec4 aTan; // tangent xyz, life
attribute vec4 aB;   // birth, segment birth (older endpoint), side ±1, kind
uniform float uClock;
uniform vec3 uWind;
uniform float uCamFar;
uniform vec3 uTSquash;
uniform vec4 uTHaze;
uniform vec4 uC; // contrail w0, w1, alpha, min angular width
uniform float uSmokeA;
varying float vA;
varying float vV;
varying float vK;
varying float vB;
varying float vD;
varying vec3 vW;
void main() {
  float life = aTan.w;
  float age = uClock - aB.x;
  if (life <= 0.0 || uClock - aB.y > life || age < -0.25) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); vA = 0.0; return; }
  age = max(age, 0.0);
  float t = clamp(age / life, 0.0, 1.0);
  float k = aB.w;
  float w; float a; float drift; float rise;
  if (k < 0.5) {
    w = mix(uC.x, uC.y, pow(t, 0.55));
    a = uC.z * smoothstep(0.04, 0.45, age) * (1.0 - smoothstep(0.5, 1.0, t)) * mix(1.0, 0.4, sqrt(t));
    drift = 1.0; rise = -0.08;
  } else if (k < 4.5) {
    w = mix(1.1, 13.0, pow(t, 0.5));
    a = uSmokeA * smoothstep(0.0, 0.12, age) * (1.0 - smoothstep(0.3, 1.0, t));
    drift = 0.7; rise = 0.18;
  } else {
    w = mix(0.16, 0.8, t);
    a = 0.6 * smoothstep(0.0, 0.05, age) * (1.0 - t) * (1.0 - t);
    drift = 0.12; rise = 0.0;
  }
  vec3 p = position + uWind * (age * drift);
  p.y += age * rise;
  vec3 T = normalize(aTan.xyz + vec3(0.0, 1e-5, 0.0));
  if (k > 4.5) {
    // wingtip vortex: the stream spirals around its own core, opening as it ages
    vec3 b1 = normalize(cross(T, abs(T.y) < 0.95 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));
    vec3 b2 = cross(T, b1);
    float spin = k < 5.5 ? 1.0 : -1.0;
    float ph = spin * (age * 15.0 + aB.x * 9.0);
    p += (b1 * cos(ph) + b2 * sin(ph)) * (0.3 + age * 0.85);
  }
  vec3 V = p - cameraPosition;
  float dist = length(V);
  vec3 sd = cross(T, V / max(dist, 1e-3));
  float sl = length(sd);
  sd = sl > 1e-3 ? sd / sl : vec3(1.0, 0.0, 0.0);
  float wd = max(w, dist * uC.w);
  a *= mix(1.0, w / wd, 0.55);
  p += sd * (aB.z * wd * 0.5);
  vec4 mv = viewMatrix * vec4(p, 1.0);
  ${SQUASH}
  gl_Position = projectionMatrix * mv;
  vA = a;
  vV = aB.z;
  vK = k;
  vB = aB.x;
  vD = dist;
  vW = p;
}
`;

const RIBBON_FRAG = /* glsl */ `
uniform float uNight;
uniform vec3 uSunColor;
uniform vec3 uFogColor;
uniform float uFogFar;
${HAZE_AMOUNT_PARS}
${NOISE}
varying float vA;
varying float vV;
varying float vK;
varying float vB;
varying float vD;
varying vec3 vW;
vec3 hue(float h) { return clamp(abs(fract(h + vec3(0.0, 0.6667, 0.3333)) * 6.0 - 3.0) - 1.0, 0.0, 1.0); }
void main() {
  if (vA < 0.003) discard;
  float e = 1.0 - vV * vV;
  float n = aNoise(vec2(vB * 2.7, vV * 1.6 + 3.0)) * 0.6 + aNoise(vec2(vB * 9.0, vV * 4.0)) * 0.4;
  float a = vA * e * e * (0.6 + 0.6 * n);
  vec3 base = vec3(1.0);
  if (vK > 1.5 && vK < 2.5) base = vec3(1.0, 0.2, 0.16);
  else if (vK > 2.5 && vK < 3.5) base = vec3(0.16, 0.4, 1.0);
  else if (vK > 3.5 && vK < 4.5) base = mix(hue(fract(vB * 0.3)), vec3(1.0), 0.12);
  else if (vK > 0.5 && vK < 1.5) base = vec3(0.95);
  // sun-lit vapour: warm (pink / orange) at sunset, lavender in the shade side, dark at night
  vec3 col = base * (uSunColor * (0.78 + 0.2 * n) + vec3(0.2, 0.22, 0.3));
  col = mix(col, base * vec3(0.06, 0.07, 0.11), uNight * 0.88);
  float hz = hazeAmount(vD * 0.35, cameraPosition.y, vW.y, uFogFar);
  col = mix(col, uFogColor, hz * 0.85);
  a *= 1.0 - 0.45 * hz;
  gl_FragColor = vec4(col, min(a, 0.95));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const CONE_VERT = /* glsl */ `
uniform float uCamFar;
uniform vec3 uTSquash;
uniform vec4 uTHaze;
varying vec3 vN;
varying vec3 vW;
varying vec3 vL;
void main() {
  vL = position;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vW = wp.xyz;
  vN = normalize(mat3(modelMatrix) * normal);
  vec4 mv = viewMatrix * wp;
  ${SQUASH}
  gl_Position = projectionMatrix * mv;
}
`;

const CONE_FRAG = /* glsl */ `
uniform float uAlpha;
uniform float uClock;
uniform float uSeed;
uniform float uMode; // 0 vapour cone, 1 shimmer ring (k in uProg)
uniform float uProg;
uniform float uNight;
uniform vec3 uSunColor;
${NOISE}
varying vec3 vN;
varying vec3 vW;
varying vec3 vL;
void main() {
  vec3 V = normalize(cameraPosition - vW);
  float fres = 1.0 - abs(dot(normalize(vN), V));
  float ang = atan(vL.y, vL.x);
  float z = vL.z; // -0.5 back .. 0.5 front
  if (uMode < 0.5) {
    float a = uAlpha * (0.22 + 0.78 * pow(fres, 1.4));
    a *= smoothstep(-0.5, -0.05, z) * (1.0 - smoothstep(0.32, 0.5, z));
    float n = aNoise(vec2(ang * 2.5 + uSeed, z * 7.0 - uClock * 11.0)) * 0.65 + aNoise(vec2(ang * 7.0 - uSeed, z * 15.0 + uClock * 5.0)) * 0.35;
    a *= 0.35 + 0.9 * n;
    a *= 0.82 + 0.18 * sin(uClock * 47.0 + uSeed * 13.0);
    if (a < 0.004) discard;
    vec3 col = mix(vec3(0.7, 0.77, 0.9), uSunColor * 1.05 + vec3(0.12), 0.35 + 0.5 * n);
    col = mix(col, vec3(0.08, 0.09, 0.13), uNight * 0.8);
    gl_FragColor = vec4(col, min(a, 0.9));
  } else {
    // shimmer ring: a thin bright band with a rainbow fringe, fading as it opens
    float bz = z * 6.0;
    float band = exp(-bz * bz);
    float k = uProg;
    float a = uAlpha * band * (1.0 - k) * (1.0 - k) * (0.4 + 0.6 * pow(fres, 0.8));
    a *= 0.7 + 0.3 * aNoise(vec2(ang * 9.0 + uSeed, uClock * 6.0));
    if (a < 0.004) discard;
    vec3 fringe = clamp(abs(fract(z * 2.2 + 0.5 + vec3(0.0, 0.6667, 0.3333)) * 6.0 - 3.0) - 1.0, 0.0, 1.0);
    vec3 col = mix(vec3(0.95, 0.98, 1.0), fringe, 0.35) * mix(1.4, 0.6, uNight);
    gl_FragColor = vec4(col * a, 1.0);
  }
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/** One preallocated set of ribbons (ring buffers of segments). */
export class RibbonSet {
  readonly mesh: THREE.Mesh;
  readonly n: number;
  readonly cap: number;
  private readonly pos: Float32Array;
  private readonly tan: Float32Array;
  private readonly b: Float32Array;
  private readonly aPos: THREE.BufferAttribute;
  private readonly aTan: THREE.BufferAttribute;
  private readonly aB: THREE.BufferAttribute;
  private readonly head: Int32Array;
  private readonly has: Uint8Array;
  private readonly tip: Uint8Array;
  /** x y z tx ty tz birth per ribbon. */
  private readonly last: Float32Array;
  private readonly kind: Float32Array;
  private readonly life: Float32Array;
  /** Clock time until which something may still be drawn. */
  aliveUntil = -1;
  /** Segments written since start (stats). */
  written = 0;

  constructor(n: number, cap: number, material: THREE.ShaderMaterial, name: string) {
    this.n = n;
    this.cap = cap;
    const verts = n * cap * 4;
    this.pos = new Float32Array(verts * 3);
    this.tan = new Float32Array(verts * 4);
    this.b = new Float32Array(verts * 4);
    const g = new THREE.BufferGeometry();
    this.aPos = new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.aTan = new THREE.BufferAttribute(this.tan, 4).setUsage(THREE.DynamicDrawUsage);
    this.aB = new THREE.BufferAttribute(this.b, 4).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.aPos);
    g.setAttribute('aTan', this.aTan);
    g.setAttribute('aB', this.aB);
    const idx = verts > 65535 ? new Uint32Array(n * cap * 6) : new Uint16Array(n * cap * 6);
    for (let s = 0, o = 0; s < n * cap; s++) {
      const v = s * 4;
      idx[o++] = v;
      idx[o++] = v + 2;
      idx[o++] = v + 1;
      idx[o++] = v + 1;
      idx[o++] = v + 2;
      idx[o++] = v + 3;
    }
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
    this.head = new Int32Array(n);
    this.has = new Uint8Array(n);
    this.tip = new Uint8Array(n);
    this.last = new Float32Array(n * 7);
    this.kind = new Float32Array(n);
    this.life = new Float32Array(n);
    const m = new THREE.Mesh(g, material);
    m.name = name;
    m.frustumCulled = false;
    m.renderOrder = 3;
    m.visible = false;
    m.userData.noOriginShift = true;
    m.userData.owner = 'aerofx';
    m.userData.warmup = true;
    this.mesh = m;
  }

  /** Is ribbon r emitting a strip right now? */
  active(r: number): boolean {
    return this.has[r] === 1;
  }

  kindOf(r: number): number {
    return this.kind[r];
  }

  /** Start a new strip on ribbon r (ends the previous one where it was). */
  start(r: number, kind: number, life: number): void {
    this.stop(r);
    this.kind[r] = kind;
    this.life[r] = life;
  }

  /** End the strip: the tip segment stays as the last real segment. */
  stop(r: number): void {
    if (this.tip[r]) this.head[r] = (this.head[r] + 1) % this.cap;
    this.tip[r] = 0;
    this.has[r] = 0;
  }

  /** A new permanent point (LOCAL) with its travel direction. */
  point(r: number, x: number, y: number, z: number, tx: number, ty: number, tz: number, now: number): void {
    if (this.has[r]) {
      this.writeSeg(r, this.head[r], x, y, z, tx, ty, tz, now);
      this.head[r] = (this.head[r] + 1) % this.cap;
      this.written++;
    }
    this.tip[r] = 0;
    const o = r * 7;
    const L = this.last;
    L[o] = x;
    L[o + 1] = y;
    L[o + 2] = z;
    L[o + 3] = tx;
    L[o + 4] = ty;
    L[o + 5] = tz;
    L[o + 6] = now;
    this.has[r] = 1;
  }

  /** The emitter now (rewritten every frame): last point → here. */
  moveTip(r: number, x: number, y: number, z: number, tx: number, ty: number, tz: number, now: number): void {
    if (!this.has[r]) return;
    this.writeSeg(r, this.head[r], x, y, z, tx, ty, tz, now);
    this.tip[r] = 1;
  }

  private writeSeg(r: number, s: number, x: number, y: number, z: number, tx: number, ty: number, tz: number, now: number): void {
    const L = this.last;
    const o = r * 7;
    const v0 = (r * this.cap + s) * 4;
    const life = this.life[r];
    const kind = this.kind[r];
    const segBirth = L[o + 6];
    for (let v = 0; v < 4; v++) {
      const A = v < 2;
      const i = v0 + v;
      const p3 = i * 3;
      const p4 = i * 4;
      this.pos[p3] = A ? L[o] : x;
      this.pos[p3 + 1] = A ? L[o + 1] : y;
      this.pos[p3 + 2] = A ? L[o + 2] : z;
      this.tan[p4] = A ? L[o + 3] : tx;
      this.tan[p4 + 1] = A ? L[o + 4] : ty;
      this.tan[p4 + 2] = A ? L[o + 5] : tz;
      this.tan[p4 + 3] = life;
      this.b[p4] = A ? segBirth : now;
      this.b[p4 + 1] = segBirth;
      this.b[p4 + 2] = v & 1 ? 1 : -1;
      this.b[p4 + 3] = kind;
    }
    addUpdateRange(this.aPos, v0 * 3, 12);
    addUpdateRange(this.aTan, v0 * 4, 16);
    addUpdateRange(this.aB, v0 * 4, 16);
    const until = now + life;
    if (until > this.aliveUntil) this.aliveUntil = until;
  }

  shift(dx: number, dz: number): void {
    const P = this.pos;
    for (let i = 0; i < P.length; i += 3) {
      P[i] -= dx;
      P[i + 2] -= dz;
    }
    for (let r = 0; r < this.n; r++) {
      this.last[r * 7] -= dx;
      this.last[r * 7 + 2] -= dz;
    }
    setUpdateRange(this.aPos, P.length);
  }

  clear(): void {
    for (let i = 3; i < this.tan.length; i += 4) this.tan[i] = 0;
    for (let r = 0; r < this.n; r++) {
      this.has[r] = 0;
      this.tip[r] = 0;
    }
    setUpdateRange(this.aTan, this.tan.length);
    this.aliveUntil = -1;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
  }
}

/** Bell-shaped shroud along +Z (z −0.5 back wide .. +0.5 front tight), unit radius at the back. */
function coneGeometry(ringMode: boolean): THREE.BufferGeometry {
  const seg = 28;
  const rows = ringMode ? 5 : 8;
  const pos: number[] = [];
  const idx: number[] = [];
  for (let j = 0; j <= rows; j++) {
    const z = -0.5 + j / rows;
    const r = ringMode ? 1 - 0.18 * (z + 0.5) : 0.35 + 0.65 * Math.pow(1 - (z + 0.5), 1.5);
    for (let i = 0; i <= seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      pos.push(Math.cos(a) * r, Math.sin(a) * r, z);
    }
  }
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < seg; i++) {
      const a = j * (seg + 1) + i;
      const b = a + seg + 1;
      idx.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

interface ConeSlot {
  mesh: THREE.Mesh;
  mat: THREE.ShaderMaterial;
  /** Target / current alpha. */
  want: number;
  cur: number;
  /** Frame the owner last set it (released when stale). */
  owner: number;
  touched: boolean;
}

interface RingSlot {
  mesh: THREE.Mesh;
  mat: THREE.ShaderMaterial;
  t: number;
  life: number;
  r0: number;
  r1: number;
  len: number;
  live: boolean;
  vx: number;
  vy: number;
  vz: number;
}

const _z = new THREE.Vector3(0, 0, 1);
const _d = new THREE.Vector3();

export class AeroFx {
  readonly trails: RibbonSet;
  readonly vortices: RibbonSet;
  /** Fx-side clock (game time: slow motion slows the ageing). */
  clock = 0;
  private readonly clockU = { value: 0 };
  private readonly camFar = { value: 10000 };
  private readonly cU = { value: new THREE.Vector4(0.6, 40, 0.72, 0.0011) };
  private readonly smokeA = { value: 0.9 };
  private readonly ribbonMat: THREE.ShaderMaterial;
  private readonly coneGeo: THREE.BufferGeometry;
  private readonly ringGeo: THREE.BufferGeometry;
  private readonly cones: ConeSlot[] = [];
  private readonly rings: RingSlot[] = [];
  private readonly root = new THREE.Group();
  /** Stats for aero status. */
  vapourShown = false;
  ringsSpawned = 0;

  constructor(private ctx: GameContext) {
    const G = GLOBAL_UNIFORMS;
    this.ribbonMat = new THREE.ShaderMaterial({
      name: 'fx-aero-ribbon',
      uniforms: {
        uClock: this.clockU, uWind: G.uWind, uCamFar: this.camFar, uTSquash: HORIZON_UNIFORMS.uTSquash,
        uTHaze: HORIZON_UNIFORMS.uTHaze, uHHaze: HORIZON_UNIFORMS.uHHaze, uC: this.cU, uSmokeA: this.smokeA,
        uNight: G.uNight, uSunColor: G.uSunColor, uFogColor: G.uFogColor, uFogFar: G.uFogFar,
      },
      vertexShader: RIBBON_VERT,
      fragmentShader: RIBBON_FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
    });
    this.trails = new RibbonSet(MAX_RIBBONS, MAX_POINTS, this.ribbonMat, 'fx-aero-trails');
    this.vortices = new RibbonSet(VORTEX_RIBBONS, VORTEX_POINTS, this.ribbonMat, 'fx-aero-vortices');
    this.coneGeo = coneGeometry(false);
    this.ringGeo = coneGeometry(true);
    this.root.name = 'fx-aero';
    this.root.userData.noOriginShift = true;
    this.root.userData.owner = 'aerofx';
    for (let i = 0; i < 2; i++) {
      const mat = this.coneMaterial(0, i);
      const mesh = new THREE.Mesh(this.coneGeo, mat);
      mesh.name = 'fx-aero-vapour';
      mesh.frustumCulled = false;
      mesh.renderOrder = 4;
      mesh.visible = false;
      mesh.userData.warmup = i === 0;
      this.root.add(mesh);
      this.cones.push({ mesh, mat, want: 0, cur: 0, owner: -1, touched: false });
    }
    for (let i = 0; i < 4; i++) {
      const mat = this.coneMaterial(1, i);
      const mesh = new THREE.Mesh(this.ringGeo, mat);
      mesh.name = 'fx-aero-ring';
      mesh.frustumCulled = false;
      mesh.renderOrder = 5;
      mesh.visible = false;
      mesh.userData.warmup = i === 0;
      this.root.add(mesh);
      this.rings.push({ mesh, mat, t: 0, life: 1, r0: 1, r1: 1, len: 1, live: false, vx: 0, vy: 0, vz: 1 });
    }
  }

  private coneMaterial(mode: number, i: number): THREE.ShaderMaterial {
    const G = GLOBAL_UNIFORMS;
    return new THREE.ShaderMaterial({
      name: mode ? 'fx-aero-ring' : 'fx-aero-vapour',
      uniforms: {
        uAlpha: { value: 0 }, uClock: this.clockU, uSeed: { value: i * 3.7 + mode * 1.3 }, uMode: { value: mode },
        uProg: { value: 0 }, uNight: G.uNight, uSunColor: G.uSunColor, uCamFar: this.camFar,
        uTSquash: HORIZON_UNIFORMS.uTSquash, uTHaze: HORIZON_UNIFORMS.uTHaze,
      },
      vertexShader: CONE_VERT,
      fragmentShader: CONE_FRAG,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.DoubleSide,
      blending: mode ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
  }

  init(): void {
    const scene = this.ctx.engine.scene;
    scene.add(this.trails.mesh);
    scene.add(this.vortices.mesh);
    scene.add(this.root);
  }

  /** Ribbons usable on this tier (trails). */
  get ribbonCount(): number {
    return Math.min(MAX_RIBBONS, AERO.ribbons[this.ctx.quality.level] ?? 6);
  }

  /** Points per ribbon on this tier. */
  get pointCount(): number {
    return Math.min(MAX_POINTS, AERO.points[this.ctx.quality.level] ?? 400);
  }

  get vortexEnabled(): boolean {
    return !(AERO.vortexOffLow && this.ctx.quality.level === 'low');
  }

  /**
   * Vapour cone slot `slot` (0 player, 1 anything else) this frame: LOCAL centre, travel direction (unit), back radius,
   * length, alpha target (fades in 0.2 s / out 0.4 s). Not called in a frame = fades out.
   */
  vapour(slot: number, x: number, y: number, z: number, dx: number, dy: number, dz: number, radius: number, length: number, alpha: number): void {
    const c = this.cones[slot];
    if (!c) return;
    c.touched = true;
    c.want = alpha;
    c.mesh.position.set(x, y, z);
    _d.set(dx, dy, dz);
    if (_d.lengthSq() > 1e-6) c.mesh.quaternion.setFromUnitVectors(_z, _d.normalize());
    c.mesh.scale.set(radius, radius, length);
  }

  /** A shimmer ring snapping off at a boom (LOCAL), opening backward along -dir. */
  ring(x: number, y: number, z: number, dx: number, dy: number, dz: number, radius: number): void {
    let s = this.rings[0];
    for (const r of this.rings) {
      if (!r.live) {
        s = r;
        break;
      }
      if (r.t > s.t) s = r;
    }
    s.live = true;
    s.t = 0;
    s.life = AERO.ringLife;
    s.r0 = radius;
    s.r1 = radius * 7;
    s.len = radius * 2.4;
    _d.set(dx, dy, dz);
    if (_d.lengthSq() < 1e-6) _d.set(0, 0, 1);
    _d.normalize();
    s.vx = _d.x;
    s.vy = _d.y;
    s.vz = _d.z;
    s.mesh.position.set(x, y, z);
    s.mesh.quaternion.setFromUnitVectors(_z, _d);
    s.mesh.visible = true;
    this.ringsSpawned++;
  }

  update(dt: number): void {
    this.clock += dt;
    this.clockU.value = this.clock;
    this.camFar.value = this.ctx.engine.camera.far;
    const C = this.cU.value;
    C.set(AERO.contrailW0, AERO.contrailW1, AERO.contrailAlpha, AERO.minAngularWidth);
    this.smokeA.value = AERO.smokeAlpha;
    this.trails.mesh.visible = this.clock < this.trails.aliveUntil;
    this.vortices.mesh.visible = this.clock < this.vortices.aliveUntil;
    let shown = false;
    for (const c of this.cones) {
      if (!c.touched) c.want = 0;
      c.touched = false;
      const rate = c.want > c.cur ? dt / 0.2 : dt / 0.4;
      c.cur = c.want > c.cur ? Math.min(c.want, c.cur + rate) : Math.max(c.want, c.cur - rate);
      c.mat.uniforms.uAlpha.value = c.cur;
      c.mesh.visible = c.cur > 0.01;
      if (c.mesh.visible) shown = true;
    }
    this.vapourShown = shown;
    for (const r of this.rings) {
      if (!r.live) continue;
      r.t += dt;
      const k = r.t / r.life;
      if (k >= 1) {
        r.live = false;
        r.mesh.visible = false;
        continue;
      }
      const e = 1 - (1 - k) * (1 - k) * (1 - k);
      const rad = r.r0 + (r.r1 - r.r0) * e;
      r.mesh.scale.set(rad, rad, r.len * (1 + 2 * e));
      // it stays where the air was: the plane flies on out of it
      r.mat.uniforms.uProg.value = k;
      r.mat.uniforms.uAlpha.value = AERO.ringAlpha;
    }
  }

  shift(dx: number, dz: number): void {
    this.trails.shift(dx, dz);
    this.vortices.shift(dx, dz);
    for (const c of this.cones) {
      c.mesh.position.x -= dx;
      c.mesh.position.z -= dz;
    }
    for (const r of this.rings) {
      r.mesh.position.x -= dx;
      r.mesh.position.z -= dz;
    }
  }

  /** Remove every trail / cone / ring now (command `contrails clear`). */
  clear(): void {
    this.trails.clear();
    this.vortices.clear();
    for (const r of this.rings) {
      r.live = false;
      r.mesh.visible = false;
    }
  }

  dispose(): void {
    this.trails.dispose();
    this.vortices.dispose();
    this.ribbonMat.dispose();
    for (const c of this.cones) c.mat.dispose();
    for (const r of this.rings) r.mat.dispose();
    this.coneGeo.dispose();
    this.ringGeo.dispose();
    this.root.removeFromParent();
  }
}
