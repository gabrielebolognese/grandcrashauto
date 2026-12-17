import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { WATER_COLORS } from '../../world/env/waterColors';

// T4-N09: the ice bowl's colours (linear)
const ICE_DEEP = new THREE.Color(0.32, 0.55, 0.68);
const ICE_MID = new THREE.Color(0.62, 0.8, 0.9);
const ICE_SHALLOW = new THREE.Color(0.88, 0.95, 1.0);
import { MC } from './config';
import type { MawShape } from './shape';

/**
 * T4-N02 · the Maw's look, 3 draw calls:
 *  1. the funnel: a lathe (segs × rings + a 3-ring throat tube) whose vertex shader computes the SAME surface as
 *     shape.ts from uniforms (spin-up / drain / origin shifts = uniform writes, never a re-upload); spiral foam streaks
 *     advected by ω(r) = vt(r)/r (two cross-faded phases so the differential rotation never winds the pattern too
 *     tight), fresnel sky, sun glints, depth-darkening to near black at the throat, the dark tube below it;
 *  2. the mist: ≤ 64 camera-facing soft puffs spiralling up out of the throat (one InstancedMesh, alpha in the colour);
 *  3. the spray rings: a white crest band on the rim, the refill ring wave of a drained lake, the Blowhole's boil
 *     (one InstancedMesh, ≤ 4 instances).
 * Everything is LOCAL with an identity model matrix and `noOriginShift` (the owner shifts its numbers).
 */

const NOISE = /* glsl */ `
float h2(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float n2(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h2(i), h2(i + vec2(1, 0)), f.x), mix(h2(i + vec2(0, 1)), h2(i + vec2(1, 1)), f.x), f.y);
}`;

const FUNNEL_VS = /* glsl */ `
uniform vec4 uC;  // cx, still, cz, spin
uniform vec4 uS;  // R, r0, Dfull, Rout
uniform vec4 uDA; // dip A radius, dip A depth (current), lip (current), exponent
uniform vec4 uDB; // dip B x, z, radius, depth (current)
varying vec3 vWorld;
varying vec3 vN;
varying float vDepth;
varying float vThroat;
varying float vDist;
${FAR_SQUASH_PARS}
float dipB(vec2 p) {
  if (uDB.w <= 0.0) return 0.0;
  vec2 e = p - uDB.xy;
  float w = clamp(1.0 - dot(e, e) / (uDB.z * uDB.z), 0.0, 1.0);
  return uDB.w * w * w;
}
float rel(float r) {
  float R = uS.x, r0 = uS.y, D = uS.z * uC.w;
  float f = r <= r0 ? -D : (r >= R ? 0.0 : -D * (1.0 - pow(clamp((r - r0) / (R - r0), 0.0, 1.0), uDA.w)));
  float w = clamp(1.0 - r * r / (uDA.x * uDA.x), 0.0, 1.0);
  float q = (r - R) / (0.035 * R);
  return min(f, -uDA.y * w * w) + uDA.z * exp(-q * q);
}
void main() {
  float u = position.y;
  vec2 dir = position.xz;
  float R = uS.x, r0 = uS.y, Rout = uS.w;
  float D = uS.z * uC.w;
  vec2 c = uC.xz;
  float r;
  float y;
  if (u >= 0.0) {
    r = r0 + (Rout - r0) * pow(u, 1.7);
    vec2 p = c + dir * r;
    float base = uC.y - dipB(p);
    y = base + rel(r);
    float dr = max(0.5, r * 0.01);
    float ra = max(r0, r - dr);
    float dydr = (rel(r + dr) - rel(ra)) / (r + dr - ra);
    vN = normalize(vec3(-dydr * dir.x, 1.0, -dydr * dir.y));
    vDepth = clamp((base - y) / max(1.0, D), 0.0, 1.0);
    vThroat = 0.0;
  } else {
    float k = -u / 0.15;
    r = r0 * (1.0 - 0.3 * k);
    vec2 p = c + dir * r;
    y = uC.y - dipB(p) + rel(r0) - k * (60.0 + 0.3 * D);
    vN = vec3(-dir.x, 0.0, -dir.y);
    vDepth = 1.0;
    vThroat = k;
  }
  vec4 wp = modelMatrix * vec4(c.x + dir.x * r, y, c.y + dir.y * r, 1.0);
  vWorld = wp.xyz;
  vec4 mv = viewMatrix * wp;
  vDist = length(mv.xyz);
  gl_Position = projectionMatrix * farSquash(mv);
}`;

const FUNNEL_FS = /* glsl */ `
uniform vec4 uC;
uniform vec4 uS;
uniform vec4 uF; // clock, Γ, direction sign, alpha
uniform vec3 uDeep;
uniform vec3 uMid;
uniform vec3 uShallow;
uniform vec3 uGlow;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uNight;
uniform vec3 uFogColor;
uniform float uFogFar;
varying vec3 vWorld;
varying vec3 vN;
varying float vDepth;
varying float vThroat;
varying float vDist;
${HAZE_AMOUNT_PARS}
${NOISE}
float pat(float th, float lr) {
  vec2 cs = vec2(cos(th), sin(th));
  float nz = n2(cs * 5.0 + vec2(lr * 7.0, -lr * 5.0));
  float a1 = 0.5 + 0.5 * sin(th * 9.0 + lr * 14.0 + nz * 4.0);
  float a2 = 0.5 + 0.5 * sin(th * 23.0 - lr * 31.0 + nz * 6.0);
  float n3 = n2(cs * 17.0 + vec2(lr * 25.0, lr * 9.0));
  return a1 * 0.5 + a2 * 0.25 + n3 * 0.4;
}
void main() {
  vec3 n = normalize(vN);
  if (!gl_FrontFacing) n = -n;
  vec3 V = normalize(cameraPosition - vWorld);
  vec2 d = vWorld.xz - uC.xz;
  float r = max(length(d), 1.0);
  float R = uS.x;
  float spin = uC.w;
  float th = atan(d.y, d.x);
  float vt = min(uF.y / (6.2831853 * r), 45.0) * spin;
  float om = uF.z * vt / r;
  float T = 14.0;
  float t1 = mod(uF.x, T);
  float t2 = mod(uF.x + 0.5 * T, T);
  float w1 = 1.0 - abs(2.0 * t1 / T - 1.0);
  float lr = log(r);
  float p = pat(th - om * t1, lr) * w1 + pat(th - om * t2 + 1.7, lr) * (1.0 - w1);
  float steep = clamp(1.0 - n.y, 0.0, 1.0);
  float day = 1.0 - 0.8 * uNight;
  // body: turquoise where the water is thin on the rim, deep blue down the wall, near black at the throat
  vec3 body = mix(uMid, uDeep, smoothstep(0.02, 0.35, vDepth));
  body = mix(body, uShallow, smoothstep(0.9, 1.0, r / R) * 0.35);
  body *= mix(1.0, 0.05, smoothstep(0.4, 1.0, vDepth));
  float lam = max(0.0, dot(n, uSunDir));
  vec3 col = body * (0.45 + 0.75 * lam) * day;
  float fres = pow(1.0 - max(dot(n, V), 0.0), 4.0);
  col = mix(col, uFogColor * 1.05 * (0.35 + 0.65 * day), fres * 0.45 * (1.0 - vDepth * 0.7));
  vec3 Hh = normalize(uSunDir + V);
  col += uSunColor * pow(max(dot(n, Hh), 0.0), 120.0) * 1.6 * day * (1.0 - vDepth);
  // foam: streaks wound by the flow, thicker on the steep inner wall and on the rim crest
  float foam = smoothstep(0.62, 0.92, p) * (0.3 + 0.7 * smoothstep(0.05, 0.6, steep)) * spin;
  float rq = (r - R) / (0.03 * R);
  float rim = exp(-rq * rq) * (0.6 + 0.4 * n2(vec2(cos(th), sin(th)) * 40.0 + vec2(uF.x * 0.7, 0.0)));
  foam = max(foam, rim * smoothstep(0.0, 0.3, spin));
  foam *= 1.0 - smoothstep(0.55, 0.95, vDepth);
  vec3 white = vec3(0.93, 0.96, 1.0) * (0.55 + 0.45 * lam) * (0.25 + 0.75 * day);
  col = mix(col, white, clamp(foam, 0.0, 1.0));
  // the throat: black, with a deep glow in fantasy seas (uGlow = 0 on Earth)
  col = mix(col, uGlow * (0.4 + 0.6 * vThroat), smoothstep(0.6, 1.0, vDepth) * step(0.001, dot(uGlow, uGlow)));
  col *= 1.0 - vThroat * 0.9;
  float hz = hazeAmount(vDist, cameraPosition.y, vWorld.y, uFogFar);
  col = mix(col, uFogColor, hz);
  float a = (1.0 - smoothstep(R * 1.01, uS.w, r)) * uF.w;
  a = max(a, foam * uF.w * (1.0 - smoothstep(R, uS.w, r)));
  if (a < 0.01) discard;
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const MIST_VS = /* glsl */ `
varying vec2 vUv;
varying float vA;
varying float vDist;
${FAR_SQUASH_PARS}
void main() {
  vUv = uv;
  vA = 1.0;
  #ifdef USE_INSTANCING_COLOR
    vA = instanceColor.r;
  #endif
  vec3 c = vec3(0.0);
  float s = 1.0;
  #ifdef USE_INSTANCING
    c = (instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
    s = length(instanceMatrix[0].xyz);
  #endif
  vec4 mv = viewMatrix * modelMatrix * vec4(c, 1.0);
  mv.xy += position.xy * s;
  vDist = length(mv.xyz);
  gl_Position = projectionMatrix * farSquash(mv);
}`;

const MIST_FS = /* glsl */ `
uniform float uNight;
uniform vec3 uFogColor;
uniform vec3 uSunColor;
varying vec2 vUv;
varying float vA;
varying float vDist;
void main() {
  vec2 q = vUv * 2.0 - 1.0;
  float d = dot(q, q);
  if (d > 1.0) discard;
  float a = (1.0 - d) * (1.0 - d) * vA;
  float day = 1.0 - 0.75 * uNight;
  vec3 col = mix(uFogColor, vec3(0.94, 0.96, 1.0), 0.6) * (0.3 + 0.7 * day) * mix(vec3(1.0), uSunColor, 0.25);
  gl_FragColor = vec4(col, a * 0.55);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const RING_VS = /* glsl */ `
varying vec2 vUv;
varying vec3 vI;
varying float vDist;
${FAR_SQUASH_PARS}
void main() {
  vUv = uv;
  vI = vec3(1.0);
  #ifdef USE_INSTANCING_COLOR
    vI = instanceColor;
  #endif
  vec4 w = vec4(position, 1.0);
  #ifdef USE_INSTANCING
    w = instanceMatrix * w;
  #endif
  vec4 mv = viewMatrix * modelMatrix * w;
  vDist = length(mv.xyz);
  gl_Position = projectionMatrix * farSquash(mv);
}`;

const RING_FS = /* glsl */ `
uniform float uClock;
uniform float uNight;
uniform vec3 uFogColor;
varying vec2 vUv;
varying vec3 vI;
varying float vDist;
${NOISE}
void main() {
  float v = vUv.y;
  float t = uClock * (0.6 + vI.z);
  float nz = n2(vec2(vUv.x * 96.0 + t * 3.0 * vI.y, v * 4.0 - t * 1.8)) * 0.65 + n2(vec2(vUv.x * 260.0 - t * 5.0, v * 9.0 - t * 3.0)) * 0.35;
  float a = pow(1.0 - v, 1.3) * smoothstep(0.25 + v * 0.45, 0.75 + v * 0.2, nz + 0.25) * vI.x;
  a *= smoothstep(0.0, 0.08, v + 0.02);
  if (a < 0.01) discard;
  float day = 1.0 - 0.75 * uNight;
  vec3 col = mix(uFogColor, vec3(0.95, 0.97, 1.0), 0.75) * (0.3 + 0.7 * day);
  gl_FragColor = vec4(col, clamp(a, 0.0, 1.0));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const MAX_RINGS = 4;
const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _c = new THREE.Color();

/** One unit funnel lathe: position = (cos a, u, sin a), u ∈ [-0.15, 0) throat tube, [0, 1] the wall. */
function funnelGeometry(segs: number, rings: number): THREE.BufferGeometry {
  const throat = 3;
  const nr = rings + throat;
  const pos = new Float32Array(segs * nr * 3);
  let k = 0;
  for (let j = 0; j < nr; j++) {
    const u = j < throat ? -0.15 * (1 - j / throat) : (j - throat) / (rings - 1);
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      pos[k++] = Math.cos(a);
      pos[k++] = u;
      pos[k++] = Math.sin(a);
    }
  }
  const idx = new Uint32Array(segs * (nr - 1) * 6);
  k = 0;
  for (let j = 0; j < nr - 1; j++) {
    for (let i = 0; i < segs; i++) {
      const i2 = (i + 1) % segs;
      const a = j * segs + i, b = j * segs + i2, c = (j + 1) * segs + i, d = (j + 1) * segs + i2;
      idx[k++] = a;
      idx[k++] = c;
      idx[k++] = b;
      idx[k++] = b;
      idx[k++] = c;
      idx[k++] = d;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
  return g;
}

/** A unit open band: radius 1, y 0 → 1, uv.x around (0..1), uv.y up. */
function ringGeometry(segs: number): THREE.BufferGeometry {
  const pos = new Float32Array((segs + 1) * 2 * 3);
  const uv = new Float32Array((segs + 1) * 2 * 2);
  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    for (let j = 0; j < 2; j++) {
      const k = i * 2 + j;
      const out = 1 + j * 0.06; // the crest leans outward a little
      pos[k * 3] = Math.cos(a) * out;
      pos[k * 3 + 1] = j;
      pos[k * 3 + 2] = Math.sin(a) * out;
      uv[k * 2] = i / segs;
      uv[k * 2 + 1] = j;
    }
  }
  const idx: number[] = [];
  for (let i = 0; i < segs; i++) {
    const a = i * 2, b = i * 2 + 1, c = (i + 1) * 2, d = (i + 1) * 2 + 1;
    idx.push(a, c, b, b, c, d);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e9);
  return g;
}

interface Puff {
  a: number;
  r: number;
  h: number;
  vh: number;
  size: number;
  life: number;
  t: number;
}

export class FunnelView {
  readonly funnel: THREE.Mesh;
  readonly mist: THREE.InstancedMesh;
  readonly rings: THREE.InstancedMesh;
  private readonly fMat: THREE.ShaderMaterial;
  private readonly mMat: THREE.ShaderMaterial;
  private readonly rMat: THREE.ShaderMaterial;
  private fGeo: THREE.BufferGeometry;
  private readonly mGeo: THREE.PlaneGeometry;
  private readonly rGeo: THREE.BufferGeometry;
  private readonly puffs: Puff[] = [];
  private nRings = 0;
  private segKey = '';
  readonly uC = new THREE.Vector4();
  readonly uS = new THREE.Vector4(1, 0.06, 0, 1.15);
  readonly uDA = new THREE.Vector4(1, 0, 0, 0.45);
  readonly uDB = new THREE.Vector4();
  readonly uF = new THREE.Vector4(0, 1, 1, 0);
  readonly uGlow = new THREE.Color(0, 0, 0);

  constructor(private ctx: GameContext) {
    const G = GLOBAL_UNIFORMS;
    const horizon = { uTSquash: HORIZON_UNIFORMS.uTSquash, uTHaze: HORIZON_UNIFORMS.uTHaze, uHHaze: HORIZON_UNIFORMS.uHHaze };
    this.fMat = new THREE.ShaderMaterial({
      name: 'maw.funnel',
      vertexShader: FUNNEL_VS,
      fragmentShader: FUNNEL_FS,
      transparent: true,
      depthWrite: true,
      side: THREE.DoubleSide,
      uniforms: {
        uC: { value: this.uC },
        uS: { value: this.uS },
        uDA: { value: this.uDA },
        uDB: { value: this.uDB },
        uF: { value: this.uF },
        uDeep: { value: WATER_COLORS.deep },
        uMid: { value: WATER_COLORS.mid },
        uShallow: { value: WATER_COLORS.shallow },
        uGlow: { value: this.uGlow },
        uSunDir: G.uSunDir,
        uSunColor: G.uSunColor,
        uNight: G.uNight,
        uFogColor: G.uFogColor,
        uFogFar: G.uFogFar,
        ...horizon,
      },
    });
    this.mMat = new THREE.ShaderMaterial({
      name: 'maw.mist',
      vertexShader: MIST_VS,
      fragmentShader: MIST_FS,
      transparent: true,
      depthWrite: false,
      uniforms: { uNight: G.uNight, uFogColor: G.uFogColor, uSunColor: G.uSunColor, uTSquash: HORIZON_UNIFORMS.uTSquash },
    });
    this.rMat = new THREE.ShaderMaterial({
      name: 'maw.spray',
      vertexShader: RING_VS,
      fragmentShader: RING_FS,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      uniforms: { uClock: { value: 0 }, uNight: G.uNight, uFogColor: G.uFogColor, uTSquash: HORIZON_UNIFORMS.uTSquash },
    });
    const [segs, rings] = this.segsFor();
    this.segKey = `${segs}x${rings}`;
    this.fGeo = funnelGeometry(segs, rings);
    this.funnel = new THREE.Mesh(this.fGeo, this.fMat);
    this.funnel.name = 'maw.funnel';
    this.funnel.frustumCulled = false;
    this.funnel.renderOrder = -9; // right after the ocean grid (-10)
    this.funnel.visible = false;
    this.funnel.userData.noOriginShift = true;
    this.funnel.userData.owner = 'maw';
    this.mGeo = new THREE.PlaneGeometry(1, 1);
    this.mist = new THREE.InstancedMesh(this.mGeo, this.mMat, MC.mist.high);
    this.mist.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MC.mist.high * 3), 3);
    this.mist.count = 0;
    this.mist.name = 'maw.mist';
    this.mist.frustumCulled = false;
    this.mist.renderOrder = 2;
    this.mist.visible = false;
    this.mist.userData.noOriginShift = true;
    this.mist.userData.owner = 'maw';
    this.rGeo = ringGeometry(160);
    this.rings = new THREE.InstancedMesh(this.rGeo, this.rMat, MAX_RINGS);
    this.rings.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX_RINGS * 3), 3);
    this.rings.count = 0;
    this.rings.name = 'maw.spray';
    this.rings.frustumCulled = false;
    this.rings.renderOrder = 1;
    this.rings.visible = false;
    this.rings.userData.noOriginShift = true;
    this.rings.userData.owner = 'maw';
    for (let i = 0; i < MC.mist.high; i++) this.puffs.push({ a: 0, r: 0, h: 0, vh: 0, size: 1, life: 1, t: 1 });
  }

  private segsFor(): [number, number] {
    const q = this.ctx.quality;
    const lvl = q.isMobile ? 'low' : (q.level as string);
    return MC.segs[lvl] ?? MC.segs.medium;
  }

  init(): void {
    const scene = this.ctx.engine.scene;
    scene.add(this.funnel, this.mist, this.rings);
    try {
      warmMaterials(this.ctx, [
        { material: this.fMat, geometry: this.fGeo },
        { material: this.mMat, instanced: 'color', geometry: this.mGeo },
        { material: this.rMat, instanced: 'color', geometry: this.rGeo },
      ]);
    } catch {
      /* best effort */
    }
  }

  /** Quality changed: a new lathe resolution (cheap, rare). */
  requality(): void {
    const [segs, rings] = this.segsFor();
    const key = `${segs}x${rings}`;
    if (key === this.segKey) return;
    this.segKey = key;
    const old = this.fGeo;
    this.fGeo = funnelGeometry(segs, rings);
    this.funnel.geometry = this.fGeo;
    old.dispose();
  }

  /** T4-N09 Deep Freeze: ice colours instead of the sea's (uniform values only: no recompile). */
  setIce(on: boolean): void {
    const u = this.fMat?.uniforms;
    if (!u) return;
    u.uDeep.value = on ? ICE_DEEP : WATER_COLORS.deep;
    u.uMid.value = on ? ICE_MID : WATER_COLORS.mid;
    u.uShallow.value = on ? ICE_SHALLOW : WATER_COLORS.shallow;
  }

  /** Write the funnel's uniforms from the live shape (+ clock, Γ, direction, alpha). */
  setShape(s: MawShape, spin: number, Dfull: number, clock: number, gamma: number, dirSign: number, alpha: number): void {
    this.uC.set(s.cx, s.still, s.cz, spin);
    this.uS.set(s.R, s.r0, Dfull, s.aR);
    this.uDA.set(s.aR, s.aD, s.lip, s.e);
    this.uDB.set(s.bx, s.bz, s.bR, s.bD);
    this.uF.set(clock, gamma, dirSign, alpha);
    this.funnel.visible = alpha > 0.005;
  }

  hide(): void {
    this.funnel.visible = false;
    this.mist.visible = false;
    this.mist.count = 0;
    for (const p of this.puffs) p.t = p.life;
  }

  /**
   * Mist puffs spiralling up out of the throat (LOCAL throat centre x, y (throat bottom), z; r0; strength 0..1;
   * angular speed rad/s). Matrices rewritten per frame (≤ 64).
   */
  updateMist(dt: number, x: number, y: number, z: number, r0: number, depth: number, strength: number, om: number): void {
    const q = this.ctx.quality;
    const cap = Math.min(this.puffs.length, q.isMobile ? MC.mist.low : ((MC.mist as Record<string, number>)[q.level] ?? MC.mist.medium));
    const m = this.mist;
    if (strength <= 0.01) {
      m.visible = false;
      m.count = 0;
      return;
    }
    let n = 0;
    const top = depth + 160;
    for (let i = 0; i < cap; i++) {
      const p = this.puffs[i];
      p.t += dt;
      if (p.t >= p.life) {
        // reborn in the throat
        p.a = Math.random() * Math.PI * 2;
        p.r = r0 * (0.3 + Math.random() * 0.8);
        p.h = Math.random() * depth * 0.3;
        p.vh = 6 + Math.random() * 10;
        p.size = r0 * (0.6 + Math.random() * 0.9);
        p.life = (top / p.vh) * (0.6 + Math.random() * 0.5);
        p.t = Math.random() * p.life * 0.2;
      }
      p.h += p.vh * dt;
      p.a += om * dt * (1.2 - Math.min(1, p.h / top));
      p.r += dt * (0.6 + p.h * 0.012);
      const k = p.t / p.life;
      const alpha = strength * Math.min(1, k * 5) * (1 - k) * (1 - k);
      if (alpha < 0.01) continue;
      _p.set(x + Math.cos(p.a) * p.r, y + p.h, z + Math.sin(p.a) * p.r);
      const sz = p.size * (1 + k * 2.2);
      _s.set(sz, sz, sz);
      _m.compose(_p, _q.identity(), _s);
      m.setMatrixAt(n, _m);
      _c.setRGB(alpha, 0, 0);
      m.setColorAt(n, _c);
      n++;
    }
    m.count = n;
    m.visible = n > 0;
    if (n) {
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
  }

  /** Begin a frame of spray rings. */
  beginRings(clock: number): void {
    this.nRings = 0;
    this.rMat.uniforms.uClock.value = clock;
  }

  /** One crest band: LOCAL centre (x, base y, z), radius, height, alpha, swirl speed sign / amount, ripple speed. */
  ring(x: number, y: number, z: number, radius: number, height: number, alpha: number, swirl: number, speed: number): void {
    if (this.nRings >= MAX_RINGS || alpha < 0.01 || radius < 1) return;
    _p.set(x, y, z);
    _s.set(radius, height, radius);
    _m.compose(_p, _q.identity(), _s);
    this.rings.setMatrixAt(this.nRings, _m);
    _c.setRGB(alpha, swirl, speed);
    this.rings.setColorAt(this.nRings, _c);
    this.nRings++;
  }

  endRings(): void {
    const r = this.rings;
    r.count = this.nRings;
    r.visible = this.nRings > 0;
    if (this.nRings) {
      r.instanceMatrix.needsUpdate = true;
      if (r.instanceColor) r.instanceColor.needsUpdate = true;
    }
  }

  dispose(): void {
    this.funnel.removeFromParent();
    this.mist.removeFromParent();
    this.rings.removeFromParent();
    this.fGeo.dispose();
    this.mGeo.dispose();
    this.rGeo.dispose();
    this.mist.dispose();
    this.rings.dispose();
    this.fMat.dispose();
    this.mMat.dispose();
    this.rMat.dispose();
  }
}
