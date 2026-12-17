import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import { addUpdateRange, setUpdateRange } from '../../core/nogc';
import { warmMaterials } from '../../core/warm';

/**
 * T8-N09 · every jumper's coloured smoke in ONE ribbon mesh (1 draw) + the night flares / LED glows in ONE points mesh
 * (1 draw). Per jumper: a ring of P stored points; each SEGMENT owns 4 vertices (both endpoints: position + birth),
 * so ring wrap needs no cross-links; one extra "tip" segment per jumper runs from the newest stored point to the HEAD,
 * which the vertex shader reads from a small float texture (row 0: head xyz + state, row 1: colour) rewritten every
 * frame (≈ 6 kB) — no per-frame vertex upload besides the few new points. Camera-facing quads, width grows with age,
 * alpha fades, wind drift × age, up to 2 jet wakes swirl the smoke around the jet's path (vortex + sink).
 * LOCAL positions; the mesh is noOriginShift and `shift()` moves the stored points.
 */
const VERT = /* glsl */ `
precision highp sampler2D;
attribute vec4 aCorner; // end (0/1), side (±1), jumper index, tip (1 = end 1 is the head)
attribute vec4 aP0;     // endpoint 0 xyz, birth
attribute vec4 aP1;     // endpoint 1 xyz, birth
uniform sampler2D uHeads;
uniform float uTime;
uniform float uLife;
uniform float uWidth;
uniform float uGrow;
uniform float uCamFar;
uniform vec3 uWind;
uniform float uWindK;
uniform vec3 uWakeA[2];
uniform vec3 uWakeB[2];
uniform vec2 uWakeT[2]; // age (s, < 0 off), strength
varying float vA;
varying float vK;
varying vec3 vC;
varying float vSide;
varying float vD;
varying vec3 vW;

vec3 wake(vec3 p, float age) {
  for (int i = 0; i < 2; i++) {
    float t = uWakeT[i].x;
    if (t < 0.0 || t > 6.0) continue;
    vec3 a = uWakeA[i], b = uWakeB[i];
    vec3 ab = b - a;
    float L2 = max(dot(ab, ab), 1.0);
    float u = clamp(dot(p - a, ab) / L2, 0.0, 1.0);
    vec3 c = a + ab * u;
    vec3 r = p - c;
    float d = length(r);
    // only smoke that existed when the jet went through (older than the wake) twists
    if (d > 40.0 || age < t) continue;
    vec3 ax = ab * inversesqrt(L2);
    float env = smoothstep(0.0, 0.6, t) * (1.0 - smoothstep(4.0, 6.0, t)) * uWakeT[i].y;
    float th = 3.2 * exp(-d / 9.0) * min(t, 2.5) * env;
    float cs = cos(th), sn = sin(th);
    vec3 rr = r * cs + cross(ax, r) * sn + ax * dot(ax, r) * (1.0 - cs);
    p = c + rr * (1.0 + 0.25 * env * exp(-d / 14.0));
    p.y -= 7.0 * exp(-d / 16.0) * min(t, 4.0) * 0.25 * env;
  }
  return p;
}

void main() {
  int j = int(aCorner.z + 0.5);
  vec4 head = texelFetch(uHeads, ivec2(j, 0), 0);
  vec4 col = texelFetch(uHeads, ivec2(j, 1), 0);
  bool tip = aCorner.w > 0.5;
  vec3 p0 = aP0.xyz;
  float b0 = aP0.w;
  vec3 p1 = tip ? head.xyz : aP1.xyz;
  float b1 = tip ? uTime : aP1.w;
  bool e1 = aCorner.x > 0.5;
  vec3 p = e1 ? p1 : p0;
  float birth = e1 ? b1 : b0;
  float age = uTime - birth;
  float k = age / uLife;
  // a segment dies with its older end (end 0); not emitting tip / unset: collapse ALL its corners off-screen
  if (b0 < 0.0 || uTime - b0 >= uLife || (tip && abs(head.w - 1.0) > 0.25)) {
    gl_Position = vec4(0.0, 0.0, -2.0, 1.0);
    vA = 0.0;
    return;
  }
  p += uWind * uWindK * age;
  p = wake(p, age);
  vec3 q0 = wake(p0 + uWind * uWindK * (uTime - b0), uTime - b0);
  vec3 q1 = wake(p1 + uWind * uWindK * (uTime - b1), uTime - b1);
  vec3 tg = q1 - q0;
  tg = dot(tg, tg) > 1e-6 ? normalize(tg) : vec3(0.0, 1.0, 0.0);
  vec3 toCam = normalize(cameraPosition - p);
  vec3 sd = cross(tg, toCam);
  sd = dot(sd, sd) > 1e-6 ? normalize(sd) : vec3(1.0, 0.0, 0.0);
  float dist = length(cameraPosition - p);
  // min angular width so far trails still read as coloured threads
  float w = max(uWidth * (0.45 + uGrow * age) * col.w, dist * 0.0016);
  p += sd * aCorner.y * w * 0.5;
  vec4 mv = viewMatrix * vec4(p, 1.0);
  float d = length(mv.xyz);
  float lim = uCamFar * 0.95;
  if (d > lim) mv.xyz *= lim / d;
  gl_Position = projectionMatrix * mv;
  k = clamp(k, 0.0, 1.0);
  vA = (1.0 - k) * (1.0 - k) * smoothstep(0.0, 0.12, age + 0.02);
  vK = k;
  vC = col.rgb;
  vSide = aCorner.y;
  vD = dist;
  vW = p;
}
`;

const FRAG = /* glsl */ `
uniform float uNight;
uniform float uLed;
uniform float uAlpha;
uniform vec3 uSunColor;
uniform vec3 uFogColor;
uniform float uFogFar;
${HAZE_AMOUNT_PARS}
varying float vA;
varying float vK;
varying vec3 vC;
varying float vSide;
varying float vD;
varying vec3 vW;
void main() {
  if (vA < 0.004) discard;
  float e = 1.0 - vSide * vSide;
  float a = vA * e * uAlpha;
  // fresh smoke is the suit colour, older smoke whitens into the sky
  vec3 base = mix(vC, vec3(0.96), vK * 0.55);
  vec3 col = base * (uSunColor * 0.8 + vec3(0.22, 0.23, 0.3));
  // night: ember streaks (hot head → orange → dark), LED looks glow in the stream colour
  vec3 ember = mix(vec3(1.0, 0.85, 0.55), vec3(0.9, 0.25, 0.05), smoothstep(0.0, 0.35, vK)) * (1.6 - 1.4 * vK);
  vec3 nightCol = mix(base * vec3(0.08, 0.09, 0.13), mix(ember, vC * 1.4, 0.35), uLed);
  col = mix(col, nightCol, uNight);
  float hz = hazeAmount(vD * 0.4, cameraPosition.y, vW.y, uFogFar);
  col = mix(col, uFogColor, hz * 0.8 * (1.0 - uNight * uLed * 0.6));
  a *= 1.0 - 0.5 * hz;
  gl_FragColor = vec4(col, min(a, 0.92));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const PVERT = /* glsl */ `
precision highp sampler2D;
attribute vec2 aIdx; // jumper, kind (0 = ankle flare, 1 = suit LED)
uniform sampler2D uHeads;
uniform float uTime;
uniform float uScale;
uniform float uCamFar;
varying vec3 vC;
varying float vF;
void main() {
  int j = int(aIdx.x + 0.5);
  vec4 head = texelFetch(uHeads, ivec2(j, 0), 0);
  vec4 col = texelFetch(uHeads, ivec2(j, 1), 0);
  if (head.w < 0.5) { gl_Position = vec4(0.0, 0.0, -2.0, 1.0); gl_PointSize = 0.0; return; }
  vec3 p = head.xyz + vec3(0.0, aIdx.y > 0.5 ? 0.9 : 0.15, 0.0);
  vec4 mv = viewMatrix * vec4(p, 1.0);
  float d = length(mv.xyz);
  float lim = uCamFar * 0.95;
  if (d > lim) mv.xyz *= lim / d;
  gl_Position = projectionMatrix * mv;
  float fl = 0.75 + 0.25 * sin(uTime * 31.0 + aIdx.x * 7.1) * sin(uTime * 17.0 + aIdx.x);
  float sz = aIdx.y > 0.5 ? 1.4 : 2.2 * fl;
  gl_PointSize = clamp(uScale * sz / max(d, 1.0), 1.5, 48.0);
  vC = aIdx.y > 0.5 ? col.rgb * 1.6 : vec3(1.0, 0.62, 0.3) * (1.5 + fl);
  vF = aIdx.y;
}
`;

const PFRAG = /* glsl */ `
uniform float uOn;
varying vec3 vC;
varying float vF;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float r = length(c) * 2.0;
  float g = exp(-r * r * 3.5);
  if (g < 0.01) discard;
  gl_FragColor = vec4(vC * g * uOn, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class Trails {
  readonly mesh: THREE.Mesh;
  readonly points: THREE.Points;
  private readonly geo: THREE.BufferGeometry;
  private readonly pgeo: THREE.BufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly pmat: THREE.ShaderMaterial;
  private readonly heads: THREE.DataTexture;
  private readonly hd: Float32Array;
  private readonly p0: THREE.BufferAttribute;
  private readonly p1: THREE.BufferAttribute;
  /** Per jumper: ring cursor, newest stored point (x y z birth), points stored. */
  private readonly cur: Int16Array;
  private readonly last: Float32Array;
  private readonly stored: Uint8Array;
  readonly P: number;
  private readonly S: number; // segments per jumper (P ring + 1 tip)
  private readonly u = {
    uHeads: { value: null as THREE.DataTexture | null },
    uTime: { value: 0 },
    uLife: { value: 6 },
    uWidth: { value: 1.1 },
    uGrow: { value: 0.9 },
    uAlpha: { value: 0.55 },
    uWindK: { value: 1 },
    uCamFar: { value: 20000 },
    uLed: { value: 0 },
    uWakeA: { value: [new THREE.Vector3(), new THREE.Vector3()] },
    uWakeB: { value: [new THREE.Vector3(), new THREE.Vector3()] },
    uWakeT: { value: [new THREE.Vector2(-1, 0), new THREE.Vector2(-1, 0)] },
  };
  private readonly pu = { uOn: { value: 0 }, uScale: { value: 600 } };
  private nextWake = 0;

  constructor(ctx: GameContext, readonly cap: number, points: number) {
    this.P = points;
    this.S = points + 1;
    const nv = cap * this.S * 4;
    const corner = new Float32Array(nv * 4);
    const idx = new Uint32Array(cap * this.S * 6);
    for (let j = 0; j < cap; j++)
      for (let s = 0; s < this.S; s++) {
        const seg = j * this.S + s;
        const v = seg * 4;
        for (let c = 0; c < 4; c++) {
          const o = (v + c) * 4;
          corner[o] = c >> 1; // end
          corner[o + 1] = c & 1 ? 1 : -1; // side
          corner[o + 2] = j;
          corner[o + 3] = s === this.S - 1 ? 1 : 0;
        }
        const i = seg * 6;
        idx[i] = v;
        idx[i + 1] = v + 1;
        idx[i + 2] = v + 2;
        idx[i + 3] = v + 1;
        idx[i + 4] = v + 3;
        idx[i + 5] = v + 2;
      }
    const g = new THREE.BufferGeometry();
    g.setAttribute('aCorner', new THREE.BufferAttribute(corner, 4));
    const a0 = new Float32Array(nv * 4).fill(-1);
    const a1 = new Float32Array(nv * 4).fill(-1);
    this.p0 = new THREE.BufferAttribute(a0, 4).setUsage(THREE.DynamicDrawUsage);
    this.p1 = new THREE.BufferAttribute(a1, 4).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aP0', this.p0);
    g.setAttribute('aP1', this.p1);
    // no 'position': indexed draw (count = index), bounds set by hand, the shader reads aP0 / aP1 / the head texture
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.setDrawRange(0, idx.length);
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.geo = g;
    this.hd = new Float32Array(cap * 2 * 4);
    this.heads = new THREE.DataTexture(this.hd, cap, 2, THREE.RGBAFormat, THREE.FloatType);
    this.heads.minFilter = this.heads.magFilter = THREE.NearestFilter;
    this.heads.needsUpdate = true;
    this.u.uHeads.value = this.heads;
    const G = GLOBAL_UNIFORMS;
    this.mat = new THREE.ShaderMaterial({
      name: 'skyrecord-trails',
      uniforms: {
        ...this.u,
        uWind: G.uWind, uNight: G.uNight, uSunColor: G.uSunColor, uFogColor: G.uFogColor, uFogFar: G.uFogFar,
        uTHaze: HORIZON_UNIFORMS.uTHaze, uHHaze: HORIZON_UNIFORMS.uHHaze,
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    this.mesh.name = 'skyrecord-trails';
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'skyrecord';
    this.mesh.visible = false;
    // flares + LEDs
    const pi = new Float32Array(cap * 2 * 2);
    for (let j = 0; j < cap; j++) {
      pi[j * 4] = j;
      pi[j * 4 + 1] = 0;
      pi[j * 4 + 2] = j;
      pi[j * 4 + 3] = 1;
    }
    const pg = new THREE.BufferGeometry();
    pg.setAttribute('aIdx', new THREE.BufferAttribute(pi, 2));
    pg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(cap * 2 * 3), 3));
    pg.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
    this.pgeo = pg;
    this.pmat = new THREE.ShaderMaterial({
      name: 'skyrecord-flares',
      uniforms: { uHeads: this.u.uHeads, uTime: this.u.uTime, uCamFar: this.u.uCamFar, ...this.pu },
      vertexShader: PVERT,
      fragmentShader: PFRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.points = new THREE.Points(pg, this.pmat);
    this.points.frustumCulled = false;
    this.points.renderOrder = 3;
    this.points.name = 'skyrecord-flares';
    this.points.userData.noOriginShift = true;
    this.points.userData.owner = 'skyrecord';
    this.points.visible = false;
    this.cur = new Int16Array(cap);
    this.last = new Float32Array(cap * 4);
    this.stored = new Uint8Array(cap);
    ctx.engine.scene.add(this.mesh, this.points);
    warmMaterials(ctx, [
      { material: this.mat, geometry: g },
      { material: this.pmat, points: true, geometry: pg },
    ]);
  }

  /** Forget every trail (a new record). */
  reset(): void {
    (this.p0.array as Float32Array).fill(-1);
    (this.p1.array as Float32Array).fill(-1);
    setUpdateRange(this.p0, this.p0.array.length);
    setUpdateRange(this.p1, this.p1.array.length);
    this.p0.needsUpdate = this.p1.needsUpdate = true;
    this.cur.fill(0);
    this.stored.fill(0);
    this.hd.fill(0);
    this.heads.needsUpdate = true;
    for (const w of this.u.uWakeT.value) w.x = -1;
  }

  /** Colour (linear-ish sRGB 0..1) and width multiplier for a jumper. */
  setColor(j: number, hex: number, width = 1): void {
    const o = (this.cap + j) * 4;
    this.hd[o] = ((hex >> 16) & 255) / 255;
    this.hd[o + 1] = ((hex >> 8) & 255) / 255;
    this.hd[o + 2] = (hex & 255) / 255;
    this.hd[o + 3] = width;
  }

  /** The head this frame: state 0 hidden, 1 smoking, 2 glow only (canopy: flares / LEDs, no smoke). */
  head(j: number, x: number, y: number, z: number, state: number): void {
    const o = j * 4;
    this.hd[o] = x;
    this.hd[o + 1] = y;
    this.hd[o + 2] = z;
    this.hd[o + 3] = state;
  }

  /** Store a trail point at the head (call every `step` s while smoking). time = trail clock. */
  push(j: number, x: number, y: number, z: number, time: number): void {
    const S = this.S;
    const L = this.last;
    const lo = j * 4;
    if (this.stored[j] > 0) {
      // ring segment from the previous newest point to this one
      const s = this.cur[j];
      this.writeSeg(j * S + s, L[lo], L[lo + 1], L[lo + 2], L[lo + 3], x, y, z, time);
      this.cur[j] = (s + 1) % this.P;
    }
    if (this.stored[j] < 255) this.stored[j]++;
    L[lo] = x;
    L[lo + 1] = y;
    L[lo + 2] = z;
    L[lo + 3] = time;
    // the tip: newest point → head (end 1 from the texture)
    this.writeSeg(j * S + S - 1, x, y, z, time, x, y, z, time);
  }

  /** Stop a jumper's trail (no new points; the tip hides with head state ≠ 1). */
  stop(j: number): void {
    this.stored[j] = 0;
  }

  private writeSeg(seg: number, x0: number, y0: number, z0: number, b0: number, x1: number, y1: number, z1: number, b1: number): void {
    const a = this.p0.array as Float32Array;
    const b = this.p1.array as Float32Array;
    const v = seg * 4;
    for (let c = 0; c < 4; c++) {
      const o = (v + c) * 4;
      a[o] = x0;
      a[o + 1] = y0;
      a[o + 2] = z0;
      a[o + 3] = b0;
      b[o] = x1;
      b[o + 1] = y1;
      b[o + 2] = z1;
      b[o + 3] = b1;
    }
    addUpdateRange(this.p0, v * 4, 16);
    addUpdateRange(this.p1, v * 4, 16);
  }

  /** A jet went through: its path segment (LOCAL) swirls the smoke for ~6 s. */
  wake(ax: number, ay: number, az: number, bx: number, by: number, bz: number, strength = 1): void {
    const i = this.nextWake;
    this.nextWake = (i + 1) % 2;
    this.u.uWakeA.value[i].set(ax, ay, az);
    this.u.uWakeB.value[i].set(bx, by, bz);
    this.u.uWakeT.value[i].set(0, strength);
  }

  /** Per frame: clock, look, uploads. */
  update(time: number, dt: number, camFar: number, led: number, flares: boolean, visible: boolean): void {
    const T = this.u;
    T.uTime.value = time;
    T.uCamFar.value = camFar;
    T.uLed.value = led;
    for (const w of T.uWakeT.value) if (w.x >= 0) w.x = w.x > 8 ? -1 : w.x + dt;
    this.pu.uOn.value = flares ? 1 : 0;
    this.mesh.visible = visible;
    this.points.visible = visible && flares;
    this.heads.needsUpdate = true;
  }

  /** Look tuning (config at use time). */
  look(life: number, width: number, grow: number, alpha: number, windK: number, pointScale: number): void {
    const T = this.u;
    T.uLife.value = life;
    T.uWidth.value = width;
    T.uGrow.value = grow;
    T.uAlpha.value = alpha;
    T.uWindK.value = windK;
    this.pu.uScale.value = pointScale;
  }

  shift(dx: number, dz: number): void {
    for (const arr of [this.p0.array as Float32Array, this.p1.array as Float32Array])
      for (let o = 0; o < arr.length; o += 4) {
        if (arr[o + 3] < 0) continue;
        arr[o] -= dx;
        arr[o + 2] -= dz;
      }
    for (let j = 0; j < this.cap; j++) {
      this.last[j * 4] -= dx;
      this.last[j * 4 + 2] -= dz;
    }
    for (const v of this.u.uWakeA.value) {
      v.x -= dx;
      v.z -= dz;
    }
    for (const v of this.u.uWakeB.value) {
      v.x -= dx;
      v.z -= dz;
    }
    setUpdateRange(this.p0, this.p0.array.length);
    setUpdateRange(this.p1, this.p1.array.length);
    this.p0.needsUpdate = this.p1.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.points.removeFromParent();
    this.geo.dispose();
    this.pgeo.dispose();
    this.mat.dispose();
    this.pmat.dispose();
    this.heads.dispose();
  }
}
