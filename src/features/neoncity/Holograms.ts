import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../terrain/horizon';
import type { Metro } from './gen';
import { NC_UNIFORMS } from './materials';

/**
 * B27 · Hologram creatures: a 200 m koi swimming a figure-eight between the downtown towers, a 150 m jellyfish drifting
 * high over the city (tentacles to 240 m), a 400 m dancer looping an original dance on the plaza. One additive mesh
 * each (low-poly; the koi undulates, the jellyfish pulses and trails, the dancer is 14 capsule "bones" posed on the
 * CPU (forward kinematics, 14 matrices per frame) and skinned rigidly in the vertex shader). Fresnel rims, climbing
 * scanlines, flicker; a fly-through or a blast scatters them where they were hit. Off on low quality.
 */

export const HOLO_KINDS = ['koi', 'jellyfish', 'dancer'] as const;
export type HoloKind = (typeof HOLO_KINDS)[number];
const SCALE = [200, 150, 400];
const NB = 14;

const VERT = /* glsl */ `
${FAR_SQUASH_PARS}
attribute vec2 aK;
uniform float uPhase;
uniform mat4 uBones[${NB}];
varying vec3 vN;
varying vec3 vWorld;
varying vec3 vObj;
varying float vK;
varying float vPart;
varying float vDist;
void main() {
  vec3 p = position;
  vec3 n = normal;
  float part = aK.y;
#if CREATURE == 0
  // koi (unit length along +Z, nose at +0.5): a wave running to the tail, fins flapping
  float u = p.z + 0.5;
  float amp = 0.075 * pow(1.05 - u, 1.7);
  float ph = u * 6.5 - uPhase * 5.0;
  p.x += sin(ph) * amp;
  n.x -= cos(ph) * amp * 6.5 * n.z * 0.5;
  if (part > 0.5 && part < 1.5) p.x += sin(uPhase * 5.0 - 1.2) * 0.05 * (0.6 - u);
  if (part > 1.5) p.y += sin(uPhase * 3.0 + p.x * 20.0) * 0.02 * abs(p.x);
#elif CREATURE == 1
  // jellyfish: the bell pulses, the arms and tentacles trail and sway
  if (part < 0.5) {
    float pul = 1.0 + 0.13 * sin(uPhase * 2.1 - p.y * 4.0);
    p.xz *= pul;
    p.y *= 1.0 + (1.0 - pul) * 0.9;
  } else {
    float d = max(0.0, -p.y);
    float k = part > 1.5 ? 1.0 : 0.6;
    p.x += sin(d * 3.2 - uPhase * 1.6 + aK.x * 6.0) * 0.07 * d * k;
    p.z += cos(d * 2.7 - uPhase * 1.2 + aK.x * 4.0) * 0.07 * d * k;
  }
#else
  int bi = int(part + 0.5);
  mat4 B = uBones[bi];
  p = (B * vec4(p, 1.0)).xyz;
  n = mat3(B) * n;
#endif
  vObj = position;
  vK = aK.x;
  vPart = part;
  vec4 wp = modelMatrix * vec4(p, 1.0);
  vWorld = wp.xyz;
  vN = normalize(mat3(modelMatrix) * n);
  vDist = length(wp.xyz - cameraPosition);
  gl_Position = projectionMatrix * farSquash(viewMatrix * wp);
}
`;

const FRAG = /* glsl */ `
${HAZE_AMOUNT_PARS}
uniform float uTime;
uniform float uBeat;
uniform float uFogFar;
uniform vec3 uColA;
uniform vec3 uColB;
uniform vec4 uHit;
uniform float uHitR;
uniform float uPower;
varying vec3 vN;
varying vec3 vWorld;
varying vec3 vObj;
varying float vK;
varying float vPart;
varying float vDist;
float h1(float n) { return fract(sin(n * 12.9898 + 4.1414) * 43758.5453); }
float h2(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
void main() {
  vec3 N = normalize(vN);
  vec3 V = normalize(cameraPosition - vWorld);
  float fres = pow(1.0 - abs(dot(N, V)), 2.2);
  vec3 base = mix(uColA, uColB, clamp(vK, 0.0, 1.0));
#if CREATURE == 0
  // koi patches: white body, orange-red islands
  float koiSpot = smoothstep(0.05, 0.35, sin(vObj.z * 23.0 + sin(vObj.x * 31.0 + vObj.y * 17.0) * 2.0) * sin(vObj.z * 9.0 + 1.3 + vObj.y * 6.0));
  base = mix(vec3(1.0, 0.95, 0.92), vec3(1.0, 0.32, 0.08), koiSpot);
  if (vPart > 0.5) base = mix(base, uColA, 0.5);
#endif
  float scan = 0.55 + 0.45 * step(0.5, fract(vWorld.y * 0.3 - uTime * 0.9));
  float band = smoothstep(0.93, 1.0, fract(vWorld.y * 0.0035 - uTime * 0.12));
  float flick = 0.82 + 0.18 * step(0.07, h1(floor(uTime * 14.0)));
  vec3 c = base * (0.06 + 1.5 * fres) * scan * flick * (1.0 + 0.4 * uBeat) + base * band * 0.7;
  // hit: the hologram scatters into noisy blocks around the hit point for 1.5 s
  float ht = uTime - uHit.w;
  if (ht >= 0.0 && ht < 1.5) {
    float hd = length(vWorld - uHit.xyz);
    float k = (1.0 - smoothstep(0.0, uHitR * (0.4 + ht * 1.5), hd)) * (1.0 - ht / 1.5);
    float blk = step(0.45, h2(floor(vWorld.xy * 0.08) + floor(uTime * 24.0)));
    c = mix(c, vec3(1.0, 0.25, 0.9) * blk * 1.8 + vec3(0.1, 1.0, 1.0) * (1.0 - blk) * 0.6, k);
  }
  float hz = hazeAmount(vDist, cameraPosition.y, vWorld.y, uFogFar);
  gl_FragColor = vec4(c * uPower * (1.0 - 0.75 * hz), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

class Geo {
  pos: number[] = [];
  nor: number[] = [];
  k: number[] = [];
  idx: number[] = [];
  v(x: number, y: number, z: number, nx: number, ny: number, nz: number, k: number, part: number): number {
    this.pos.push(x, y, z);
    this.nor.push(nx, ny, nz);
    this.k.push(k, part);
    return this.pos.length / 3 - 1;
  }
  tri(a: number, b: number, c: number): void {
    this.idx.push(a, b, c);
  }
  /** Capsule along +Y or −Y (dir) from y0, length L, radius r, in bone `part`; k = colour coordinate. */
  capsule(cx: number, cy: number, cz: number, L: number, r: number, dir: number, part: number, k0: number, k1: number, seg = 8, rings = 3): void {
    const base = this.pos.length / 3;
    const rows: { y: number; rr: number; ny: number; k: number }[] = [];
    for (let i = 0; i <= rings; i++) {
      const a = (i / rings) * Math.PI * 0.5;
      rows.push({ y: -Math.cos(a) * r, rr: Math.sin(a) * r, ny: -Math.cos(a), k: k0 });
    }
    rows.push({ y: L, rr: r, ny: 0, k: k1 });
    for (let i = 1; i <= rings; i++) {
      const a = (i / rings) * Math.PI * 0.5;
      rows.push({ y: L + Math.sin(a) * r, rr: Math.cos(a) * r, ny: Math.sin(a), k: k1 });
    }
    for (const row of rows) {
      for (let j = 0; j <= seg; j++) {
        const t = (j / seg) * Math.PI * 2;
        const sx = Math.sin(t);
        const sz = Math.cos(t);
        const nl = Math.sqrt(1 - row.ny * row.ny);
        this.v(cx + sx * row.rr, cy + dir * row.y, cz + sz * row.rr, sx * nl, dir * row.ny, sz * nl, row.k, part);
      }
    }
    const W = seg + 1;
    for (let i = 0; i < rows.length - 1; i++) {
      for (let j = 0; j < seg; j++) {
        const a = base + i * W + j;
        const b = a + W;
        if (dir > 0) {
          this.tri(a, b, a + 1);
          this.tri(b, b + 1, a + 1);
        } else {
          this.tri(a, a + 1, b);
          this.tri(b, a + 1, b + 1);
        }
      }
    }
  }
  geometry(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('aK', new THREE.Float32BufferAttribute(this.k, 2));
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    return g;
  }
}

/** Koi: unit length along +Z (nose +0.5), body + forked tail + dorsal / pectoral fins (≈ 450 tris). */
function koiGeo(): THREE.BufferGeometry {
  const g = new Geo();
  const RINGS = 18;
  const SEG = 10;
  const base = 0;
  for (let i = 0; i <= RINGS; i++) {
    const u = i / RINGS; // 0 tail → 1 nose
    const z = u - 0.5;
    const r = 0.115 * Math.pow(Math.sin(Math.PI * (0.06 + 0.9 * u)), 0.75) + 0.008;
    for (let j = 0; j <= SEG; j++) {
      const t = (j / SEG) * Math.PI * 2;
      const nx = Math.sin(t);
      const ny = Math.cos(t);
      g.v(nx * r * 0.72, ny * r, z, nx, ny, 0, u, 0);
    }
  }
  const W = SEG + 1;
  for (let i = 0; i < RINGS; i++) {
    for (let j = 0; j < SEG; j++) {
      const a = base + i * W + j;
      const b = a + W;
      g.tri(a, a + 1, b);
      g.tri(b, a + 1, b + 1);
    }
  }
  // forked tail fin (double-sided: both windings)
  const fan = (pts: [number, number, number][], part: number) => {
    const c = g.v(pts[0][0], pts[0][1], pts[0][2], 1, 0, 0, 0, part);
    for (let i = 1; i < pts.length - 1; i++) {
      const a = g.v(pts[i][0], pts[i][1], pts[i][2], 1, 0, 0, 0.1, part);
      const b = g.v(pts[i + 1][0], pts[i + 1][1], pts[i + 1][2], 1, 0, 0, 0.1, part);
      g.tri(c, a, b);
      g.tri(c, b, a);
    }
  };
  fan([[0, 0, -0.45], [0, 0.03, -0.5], [0, 0.17, -0.74], [0, 0.07, -0.66], [0, 0, -0.62], [0, -0.07, -0.66], [0, -0.17, -0.74], [0, -0.03, -0.5]], 1);
  // dorsal fin along the back
  fan([[0, 0.1, 0.2], [0, 0.11, 0.18], [0, 0.17, 0.08], [0, 0.15, -0.05], [0, 0.1, -0.12]], 1);
  // pectoral fins
  fan([[0.07, -0.05, 0.25], [0.2, -0.09, 0.18], [0.16, -0.08, 0.1], [0.07, -0.06, 0.15]], 2);
  fan([[-0.07, -0.05, 0.25], [-0.2, -0.09, 0.18], [-0.16, -0.08, 0.1], [-0.07, -0.06, 0.15]], 2);
  return g.geometry();
}

/** Jellyfish: bell (lathe) + 4 frilled arms + 12 tentacles; bell top at y 0.35, tentacles to −1.6 (≈ 560 tris). */
function jellyGeo(): THREE.BufferGeometry {
  const g = new Geo();
  const prof: [number, number][] = [[0.001, 0.36], [0.17, 0.34], [0.32, 0.28], [0.43, 0.17], [0.5, 0.04], [0.46, -0.01]];
  const SEG = 18;
  const base = g.pos.length / 3;
  for (let i = 0; i < prof.length; i++) {
    const [r, y] = prof[i];
    const pr = prof[Math.max(0, i - 1)];
    const nx0 = prof[Math.min(prof.length - 1, i + 1)];
    const ty = nx0[1] - pr[1];
    const tr = nx0[0] - pr[0];
    const nl = Math.sqrt(ty * ty + tr * tr) || 1;
    for (let j = 0; j <= SEG; j++) {
      const t = (j / SEG) * Math.PI * 2;
      g.v(Math.sin(t) * r, y, Math.cos(t) * r, (Math.sin(t) * -ty) / nl, tr / nl, (Math.cos(t) * -ty) / nl, (0.36 - y) * 0.6, 0);
    }
  }
  const W = SEG + 1;
  for (let i = 0; i < prof.length - 1; i++) {
    for (let j = 0; j < SEG; j++) {
      const a = base + i * W + j;
      const b = a + W;
      g.tri(a, b, a + 1);
      g.tri(b, b + 1, a + 1);
    }
  }
  // ribbons hanging down (double-sided strips)
  const ribbon = (x: number, z: number, len: number, wid: number, ax: number, az: number, part: number, k: number, n: number) => {
    const b0 = g.pos.length / 3;
    for (let i = 0; i <= n; i++) {
      const y = -len * (i / n);
      const fr = part === 1 ? 1 + 0.6 * Math.sin(i * 1.7) : 1;
      const w = wid * fr * (1 - 0.6 * (i / n));
      g.v(x - ax * w, y, z - az * w, az, 0, -ax, 0.3 + 0.7 * (i / n), part);
      g.v(x + ax * w, y, z + az * w, az, 0, -ax, 0.3 + 0.7 * (i / n), part);
      if (i < n) {
        const a = b0 + i * 2;
        g.tri(a, a + 2, a + 1);
        g.tri(a + 1, a + 2, a + 3);
        g.tri(a, a + 1, a + 2);
        g.tri(a + 1, a + 3, a + 2);
      }
    }
    void k;
  };
  for (let k = 0; k < 4; k++) {
    const t = (k / 4) * Math.PI * 2 + 0.4;
    ribbon(Math.sin(t) * 0.08, Math.cos(t) * 0.08, 1.0, 0.05, Math.cos(t), -Math.sin(t), 1, k, 10);
  }
  for (let k = 0; k < 12; k++) {
    const t = (k / 12) * Math.PI * 2;
    ribbon(Math.sin(t) * 0.44, Math.cos(t) * 0.44, 1.6, 0.009, Math.cos(t), -Math.sin(t), 2, k, 10);
  }
  return g.geometry();
}

// dancer bones: 0 hips, 1 torso, 2 head, 3 upper arm L, 4 forearm L, 5 upper arm R, 6 forearm R, 7 thigh L, 8 shin L,
// 9 thigh R, 10 shin R, 11 coat flare, 12 ponytail, 13 static (projector)
const BONE_LEN = [0.1, 0.27, 0.08, 0.15, 0.15, 0.15, 0.15, 0.23, 0.24, 0.23, 0.24, 0.2, 0.16, 0];

/** Fly-through capsule of each bone along its local Y: [from, to] (unit). */
const BONE_ENDS: readonly [number, number][] = [[0, 0.02], [0, BONE_LEN[1]], [0.03, 0.12], [0, -BONE_LEN[3]], [0, -BONE_LEN[4]], [0, -BONE_LEN[5]], [0, -BONE_LEN[6]], [0, -BONE_LEN[7]], [0, -BONE_LEN[8]], [0, -BONE_LEN[9]], [0, -BONE_LEN[10]], [0, -BONE_LEN[11]], [0, -BONE_LEN[12]]];

/** Dancer: 14 parts in their bones' local frames (unit height ≈ 1, facing +Z) + the projector ring (≈ 1,100 tris). */
function dancerGeo(): THREE.BufferGeometry {
  const g = new Geo();
  g.capsule(0, 0, 0, 0.02, 0.07, 1, 0, 0.35, 0.4, 10, 2); // hips (a squat capsule)
  g.capsule(0, 0.02, 0, BONE_LEN[1] - 0.04, 0.072, 1, 1, 0.4, 0.75, 10, 3); // torso
  g.capsule(0, 0.03, 0, 0.03, 0.058, 1, 2, 0.85, 1, 10, 3); // head (+ neck)
  g.capsule(0, 0, 0, BONE_LEN[3], 0.026, -1, 3, 0.7, 0.6, 8, 2);
  g.capsule(0, 0, 0, BONE_LEN[4], 0.022, -1, 4, 0.6, 0.55, 8, 2);
  g.capsule(0, 0, 0, BONE_LEN[5], 0.026, -1, 5, 0.7, 0.6, 8, 2);
  g.capsule(0, 0, 0, BONE_LEN[6], 0.022, -1, 6, 0.6, 0.55, 8, 2);
  g.capsule(0, 0, 0, BONE_LEN[7], 0.04, -1, 7, 0.35, 0.2, 8, 2);
  g.capsule(0, 0, 0, BONE_LEN[8], 0.032, -1, 8, 0.2, 0.05, 8, 2);
  g.capsule(0, 0, 0, BONE_LEN[9], 0.04, -1, 9, 0.35, 0.2, 8, 2);
  g.capsule(0, 0, 0, BONE_LEN[10], 0.032, -1, 10, 0.2, 0.05, 8, 2);
  // the coat flare: an open cone from the hips down (bone 11), double-sided
  {
    const b0 = g.pos.length / 3;
    const SEG = 14;
    for (let i = 0; i <= 1; i++) {
      const y = -i * BONE_LEN[11];
      const r = 0.075 + i * 0.12;
      for (let j = 0; j <= SEG; j++) {
        const t = (j / SEG) * Math.PI * 2;
        g.v(Math.sin(t) * r, y, Math.cos(t) * r, Math.sin(t), 0.4, Math.cos(t), 0.38 - i * 0.15, 11);
      }
    }
    for (let j = 0; j < SEG; j++) {
      const a = b0 + j;
      const b = a + SEG + 1;
      g.tri(a, b, a + 1);
      g.tri(b, b + 1, a + 1);
      g.tri(a, a + 1, b);
      g.tri(b, a + 1, b + 1);
    }
  }
  g.capsule(0, 0, 0, BONE_LEN[12], 0.018, -1, 12, 0.95, 0.8, 6, 2); // ponytail
  // projector: a flat ring of light on the plaza + a faint cone up to the hips (static bone 13)
  {
    const b0 = g.pos.length / 3;
    const SEG = 32;
    for (let j = 0; j <= SEG; j++) {
      const t = (j / SEG) * Math.PI * 2;
      g.v(Math.sin(t) * 0.22, 0.002, Math.cos(t) * 0.22, 0, 1, 0, 0, 13);
      g.v(Math.sin(t) * 0.26, 0.002, Math.cos(t) * 0.26, 0, 1, 0, 0, 13);
    }
    for (let j = 0; j < SEG; j++) {
      const a = b0 + j * 2;
      g.tri(a, a + 1, a + 2);
      g.tri(a + 1, a + 3, a + 2);
    }
  }
  return g.geometry();
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();

/** Pose of the dancer (radians / unit lengths), filled by the dance. */
interface Pose {
  yaw: number;
  drop: number;
  sway: number;
  roll: number;
  lean: number;
  bend: number;
  twist: number;
  nod: number;
  raiseL: number;
  fwdL: number;
  elbowL: number;
  raiseR: number;
  fwdR: number;
  elbowR: number;
  legL: number;
  outL: number;
  kneeL: number;
  legR: number;
  outR: number;
  kneeR: number;
}
const newPose = (): Pose => ({ yaw: 0, drop: 0, sway: 0, roll: 0, lean: 0, bend: 0, twist: 0, nod: 0, raiseL: 0, fwdL: 0, elbowL: 0, raiseR: 0, fwdR: 0, elbowR: 0, legL: 0, outL: 0, kneeL: 0, legR: 0, outR: 0, kneeR: 0 });
const POSE_KEYS = Object.keys(newPose()) as (keyof Pose)[];

/**
 * The dance (original): four bars on a loop — the wave (arms ripple, hips sway), the reach (V-arms, knee pumps), the
 * spin (a full turn, arms wide, the coat flaring), the call (one arm pumping skyward, hips popping). b = beat count.
 */
function dance(b: number, out: Pose): Pose {
  const bar = Math.floor(b / 4) % 4;
  const f = b - Math.floor(b);
  const beat = Math.floor(b) % 4;
  const s = Math.sin(b * Math.PI);
  const pump = Math.exp(-f * 5);
  for (const k of POSE_KEYS) out[k] = 0;
  out.drop = 0.025 * pump;
  if (bar === 0) {
    out.sway = 0.05 * s;
    out.roll = -0.1 * s;
    out.bend = 0.12 * s;
    out.raiseL = 1.5 + 0.7 * Math.sin(b * Math.PI + 0.0);
    out.elbowL = 0.8 + 0.6 * Math.sin(b * Math.PI + 1.2);
    out.raiseR = 1.5 + 0.7 * Math.sin(b * Math.PI + 1.6);
    out.elbowR = 0.8 + 0.6 * Math.sin(b * Math.PI + 2.8);
    out.kneeL = 0.2 + 0.15 * Math.max(0, s);
    out.kneeR = 0.2 + 0.15 * Math.max(0, -s);
    out.nod = 0.15 * pump;
  } else if (bar === 1) {
    const up = beat % 2 === 0 ? 1 : 0.4;
    out.raiseL = 2.5 * up + 0.3;
    out.raiseR = 2.5 * up + 0.3;
    out.fwdL = 0.3;
    out.fwdR = 0.3;
    out.elbowL = 0.25;
    out.elbowR = 0.25;
    out.drop = 0.06 * pump;
    out.kneeL = 0.2 + 0.7 * pump;
    out.kneeR = 0.2 + 0.7 * pump;
    out.legL = 0.35 * pump;
    out.legR = 0.35 * pump;
    out.lean = 0.12 * pump;
    out.nod = 0.25 * pump;
  } else if (bar === 2) {
    out.yaw = ((b % 4) / 4) * Math.PI * 2;
    out.raiseL = 1.55;
    out.raiseR = 1.55;
    out.elbowL = 0.15;
    out.elbowR = 0.15;
    out.twist = 0.2 * Math.sin(b * Math.PI * 0.5);
    out.legL = 0.15;
    out.outL = 0.1;
    out.kneeL = 0.15;
    out.kneeR = 0.35;
    out.roll = 0.08;
  } else {
    out.raiseR = 2.6 + 0.35 * pump;
    out.elbowR = 0.15 + 0.4 * (1 - pump);
    out.fwdR = 0.2;
    out.raiseL = 0.9;
    out.elbowL = 2.0;
    out.fwdL = -0.5;
    out.sway = 0.07 * (beat % 2 === 0 ? 1 : -1) * (1 - pump * 0.5);
    out.roll = -0.15 * (beat % 2 === 0 ? 1 : -1);
    out.kneeL = 0.25 + 0.3 * pump;
    out.kneeR = 0.1;
    out.outR = 0.18;
    out.nod = -0.2 * pump;
    out.bend = -0.1 * (beat % 2 === 0 ? 1 : -1);
  }
  return out;
}

interface Creature {
  kind: HoloKind;
  mesh: THREE.Mesh;
  mat: THREE.ShaderMaterial;
  scale: number;
  /** Path anchor (ABSOLUTE) + altitude (abs y). */
  ax: number;
  az: number;
  ay: number;
  phase: number;
  inside: boolean;
  cool: number;
}

export interface HoloHit {
  kind: HoloKind;
  /** LOCAL point. */
  x: number;
  y: number;
  z: number;
}

export class Holograms {
  readonly creatures: Creature[] = [];
  private bones: THREE.Matrix4[] = [];
  private pose = newPose();
  private pose2 = newPose();
  /** Dancer joint frames (LOCAL, for fly-through capsules): origin + end per bone. */
  private capA = new Float32Array(NB * 3);
  private capB = new Float32Array(NB * 3);
  metro: Metro | null = null;
  enabled = true;
  hits = 0;

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    for (let i = 0; i < NB; i++) this.bones.push(new THREE.Matrix4());
    const cols: [number, number][] = [
      [0xff8a3a, 0xfff2e8],
      [0xff4fd0, 0x34e8ff],
      [0x8a5bff, 0x34e8ff],
    ];
    for (let k = 0; k < 3; k++) {
      const kind = HOLO_KINDS[k];
      const geo = k === 0 ? koiGeo() : k === 1 ? jellyGeo() : dancerGeo();
      const mat = new THREE.ShaderMaterial({
        name: `neoncity.holo.${kind}`,
        defines: { CREATURE: k },
        uniforms: {
          uTime: GLOBAL_UNIFORMS.uTime,
          uFogFar: GLOBAL_UNIFORMS.uFogFar,
          uTSquash: HORIZON_UNIFORMS.uTSquash,
          uTHaze: HORIZON_UNIFORMS.uTHaze,
          uHHaze: HORIZON_UNIFORMS.uHHaze,
          uBeat: NC_UNIFORMS.uBeat,
          uPhase: { value: 0 },
          uBones: { value: this.bones },
          uColA: { value: new THREE.Color(cols[k][0]).convertSRGBToLinear().multiplyScalar(1.6) },
          uColB: { value: new THREE.Color(cols[k][1]).convertSRGBToLinear().multiplyScalar(1.6) },
          uHit: { value: new THREE.Vector4(0, -1e6, 0, -100) },
          uHitR: { value: SCALE[k] * 0.6 },
          uPower: { value: 1 },
        },
        vertexShader: VERT,
        fragmentShader: FRAG,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        fog: false,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = `neoncity.holo.${kind}`;
      mesh.frustumCulled = false;
      mesh.visible = false;
      mesh.renderOrder = 4;
      mesh.userData.perfOwner = 'neoncity';
      // positioned every frame from ABSOLUTE paths: core must not shift it
      mesh.userData.noOriginShift = true;
      mesh.scale.setScalar(SCALE[k]);
      this.ctx.engine.scene.add(mesh);
      this.creatures.push({ kind, mesh, mat, scale: SCALE[k], ax: 0, az: 0, ay: 0, phase: 0, inside: false, cool: 0 });
    }
  }

  materials(): { material: THREE.Material; geometry: THREE.BufferGeometry }[] {
    return this.creatures.map((c) => ({ material: c.mat, geometry: c.mesh.geometry }));
  }

  setMetro(m: Metro | null): void {
    this.metro = m;
    if (!m) return;
    for (const c of this.creatures) {
      c.ax = m.ax;
      c.az = m.az;
      c.ay = m.y + (c.kind === 'koi' ? 360 : c.kind === 'jellyfish' ? 620 : 0);
    }
    // the dancer stands on the plaza, a little off the centre, away from the reactor
    const d = this.creatures[2];
    const dx = m.ax - m.plantX;
    const dz = m.az - m.plantZ;
    const l = Math.sqrt(dx * dx + dz * dz) || 1;
    d.ax = m.ax + (dx / l) * 60;
    d.az = m.az + (dz / l) * 60;
  }

  /**
   * Bring one creature to an ABSOLUTE point (hologram <kind> here): the koi's figure-eight is re-anchored so it swims
   * through the point at its height ~8 s from now, the jellyfish's circle so its bell drifts in just above it, the
   * dancer stands on the floor there.
   */
  moveTo(kind: HoloKind, tx: number, ty: number, tz: number): void {
    const c = this.creatures.find((x) => x.kind === kind);
    if (!c) return;
    if (kind === 'koi') {
      // the lemniscate passes through its anchor at θ = 0: start 200 m before it
      c.phase = 1 - 0.0188;
      c.ax = tx;
      c.az = tz;
      c.ay = ty - 70 * Math.sin(0.7);
    } else if (kind === 'jellyfish') {
      const th = c.phase * Math.PI * 2;
      c.ax = tx - Math.sin(th) * 1000;
      c.az = tz - Math.cos(th) * 1000;
      c.ay = ty + 60;
    } else {
      c.ax = tx;
      c.az = tz;
      c.ay = this.metro?.y ?? ty;
    }
  }

  /** Per frame. Returns a fly-through hit (or null). fx/fy/fz + px/py/pz = the focus now / last frame (LOCAL). */
  update(dt: number, power: number, offX: number, offZ: number, fx: number, fy: number, fz: number, px: number, py: number, pz: number): HoloHit | null {
    const m = this.metro;
    const on = !!m && this.enabled && this.ctx.quality.level !== 'low';
    let hit: HoloHit | null = null;
    for (const c of this.creatures) {
      c.mesh.visible = on;
      if (!on) continue;
      c.mat.uniforms.uPower.value = power;
      c.cool = Math.max(0, c.cool - dt);
      if (c.kind === 'koi') {
        // figure-eight between the downtown towers (~9 km loop at ~25 m/s: one lap in 6 min)
        c.phase += dt * 0.0028;
        const th = c.phase * Math.PI * 2;
        const A = 1700;
        const x = A * Math.sin(th);
        const z = A * Math.sin(th) * Math.cos(th);
        const dxp = A * Math.cos(th);
        const dzp = A * Math.cos(2 * th);
        const y = c.ay + 70 * Math.sin(2 * th + 0.7);
        const dy = 140 * Math.cos(2 * th + 0.7);
        const yaw = Math.atan2(dxp, dzp);
        const sp = Math.sqrt(dxp * dxp + dzp * dzp) || 1;
        const pitch = -Math.atan2(dy, sp);
        const bank = Math.max(-0.5, Math.min(0.5, -Math.sin(th) * 0.35));
        c.mesh.position.set(c.ax + x - offX, y, c.az + z - offZ);
        c.mesh.quaternion.setFromEuler(_e.set(pitch, yaw, bank, 'YXZ'));
        c.mat.uniforms.uPhase.value += dt * 1.0;
      } else if (c.kind === 'jellyfish') {
        // a slow 1 km circle (~9 m/s)
        c.phase += dt * 0.0015;
        const th = c.phase * Math.PI * 2;
        const r = 1000;
        c.mesh.position.set(c.ax + Math.sin(th) * r - offX, c.ay + 90 * Math.sin(th * 3) + 25 * Math.sin(c.mat.uniforms.uPhase.value * 2.1), c.az + Math.cos(th) * r - offZ);
        c.mesh.quaternion.setFromEuler(_e.set(0.08 * Math.sin(th * 5), th * 0.3, 0.06 * Math.cos(th * 4), 'YXZ'));
        c.mat.uniforms.uPhase.value += dt;
      } else {
        c.phase += dt * (100 / 60);
        dance(c.phase, this.pose);
        // cross-fade into the next bar over its last beat
        const bf = c.phase % 4;
        if (bf > 3) {
          dance(Math.floor(c.phase / 4) * 4 + 4, this.pose2);
          const w = (bf - 3) * (bf - 3) * (3 - 2 * (bf - 3));
          for (const k of POSE_KEYS) if (k !== 'yaw') this.pose[k] += (this.pose2[k] - this.pose[k]) * w;
        }
        this.poseDancer(this.pose);
        c.mesh.position.set(c.ax - offX, c.ay, c.az - offZ);
        c.mesh.quaternion.identity();
        c.mat.uniforms.uPhase.value = c.phase;
      }
      c.mesh.updateMatrixWorld();
      // fly-through: inside the body now, not last frame
      const ins = this.inside(c, fx, fy, fz);
      if (ins && !c.inside && c.cool <= 0) {
        c.cool = 0.8;
        this.hits++;
        c.mat.uniforms.uHit.value.set(fx, fy, fz, GLOBAL_UNIFORMS.uTime.value);
        hit = { kind: c.kind, x: fx, y: fy, z: fz };
      }
      c.inside = ins;
    }
    return hit;
  }

  /** A blast scatters every creature it reaches (LOCAL). */
  disturb(x: number, y: number, z: number, radius: number): void {
    for (const c of this.creatures) {
      if (!c.mesh.visible) continue;
      const p = c.mesh.position;
      if ((p.x - x) ** 2 + (p.y - y) ** 2 + (p.z - z) ** 2 > (radius + c.scale) ** 2) continue;
      c.mat.uniforms.uHit.value.set(x, y, z, GLOBAL_UNIFORMS.uTime.value);
    }
  }

  private inside(c: Creature, x: number, y: number, z: number): boolean {
    const M = c.mesh.matrixWorld;
    const S = c.scale;
    if (c.kind === 'koi') {
      _a.set(0, 0, 0.5).applyMatrix4(M);
      _b.set(0, 0, -0.55).applyMatrix4(M);
      return segDist2(x, y, z, _a, _b) < (0.12 * S) ** 2;
    }
    if (c.kind === 'jellyfish') {
      _a.set(0, 0.17, 0).applyMatrix4(M);
      if ((x - _a.x) ** 2 + (y - _a.y) ** 2 + (z - _a.z) ** 2 < (0.46 * S) ** 2) return true;
      _a.set(0, 0, 0).applyMatrix4(M);
      _b.set(0, -1.4, 0).applyMatrix4(M);
      return segDist2(x, y, z, _a, _b) < (0.3 * S) ** 2;
    }
    // dancer: one capsule per bone (posed this frame)
    const o = c.mesh.position;
    for (let i = 0; i < 13; i++) {
      _a.set(this.capA[i * 3] * S + o.x, this.capA[i * 3 + 1] * S + o.y, this.capA[i * 3 + 2] * S + o.z);
      _b.set(this.capB[i * 3] * S + o.x, this.capB[i * 3 + 1] * S + o.y, this.capB[i * 3 + 2] * S + o.z);
      const r = (i === 0 || i === 1 ? 0.085 : i === 2 ? 0.07 : i >= 7 && i <= 11 ? 0.05 : 0.035) * S;
      if (segDist2(x, y, z, _a, _b) < r * r) return true;
    }
    return false;
  }

  /** Forward kinematics → the 14 bone matrices (dancer space, unit height) + the capsule end points. */
  private poseDancer(P: Pose): void {
    const B = this.bones;
    const hipY = 0.5 - P.drop;
    // hips
    _q.setFromEuler(_e.set(0, P.yaw, P.roll, 'YXZ'));
    B[0].compose(_p.set(P.sway, hipY, 0), _q, _s);
    // torso
    _m.makeRotationFromEuler(_e.set(P.lean, P.twist, P.bend, 'YXZ'));
    B[1].copy(B[0]).multiply(_m);
    // head on the torso top
    _m.makeRotationFromEuler(_e.set(P.nod, 0, 0)).setPosition(0, BONE_LEN[1], 0);
    B[2].copy(B[1]).multiply(_m);
    // arms: shoulders at the torso top ±0.11 (left = +X), hanging down (−Y) at raise 0
    _m.makeRotationFromEuler(_e.set(-P.fwdL, 0, P.raiseL, 'XYZ')).setPosition(0.105, BONE_LEN[1] - 0.03, 0);
    B[3].copy(B[1]).multiply(_m);
    _m.makeRotationFromEuler(_e.set(-P.elbowL, 0, 0)).setPosition(0, -BONE_LEN[3], 0);
    B[4].copy(B[3]).multiply(_m);
    _m.makeRotationFromEuler(_e.set(-P.fwdR, 0, -P.raiseR, 'XYZ')).setPosition(-0.105, BONE_LEN[1] - 0.03, 0);
    B[5].copy(B[1]).multiply(_m);
    _m.makeRotationFromEuler(_e.set(-P.elbowR, 0, 0)).setPosition(0, -BONE_LEN[5], 0);
    B[6].copy(B[5]).multiply(_m);
    // legs: hip joints ±0.055, hanging down; knees bend backward
    _m.makeRotationFromEuler(_e.set(-P.legL, 0, P.outL, 'XYZ')).setPosition(0.055, -0.01, 0);
    B[7].copy(B[0]).multiply(_m);
    _m.makeRotationFromEuler(_e.set(P.kneeL, 0, 0)).setPosition(0, -BONE_LEN[7], 0);
    B[8].copy(B[7]).multiply(_m);
    _m.makeRotationFromEuler(_e.set(-P.legR, 0, -P.outR, 'XYZ')).setPosition(-0.055, -0.01, 0);
    B[9].copy(B[0]).multiply(_m);
    _m.makeRotationFromEuler(_e.set(P.kneeR, 0, 0)).setPosition(0, -BONE_LEN[9], 0);
    B[10].copy(B[9]).multiply(_m);
    // the coat flares out with the spin and the sway
    const fl = 1 + 0.6 * Math.abs(Math.sin(P.yaw)) + Math.abs(P.sway) * 3;
    _m.makeScale(fl, 1, fl);
    B[11].copy(B[0]).multiply(_m);
    // ponytail: from the back of the head, swinging behind the motion
    _m.makeRotationFromEuler(_e.set(0.5 + P.nod * 2 + Math.abs(P.drop) * 8, 0, -P.roll * 2 - P.sway * 4)).setPosition(0, 0.08, -0.04);
    B[12].copy(B[2]).multiply(_m);
    B[13].identity();
    // capsule ends for the fly-through test (dancer space, unit scale)
    const ends = BONE_ENDS;
    for (let i = 0; i < 13; i++) {
      _m2.copy(B[i]);
      _a.set(0, ends[i][0], 0).applyMatrix4(_m2);
      _b.set(0, ends[i][1], 0).applyMatrix4(_m2);
      this.capA[i * 3] = _a.x;
      this.capA[i * 3 + 1] = _a.y;
      this.capA[i * 3 + 2] = _a.z;
      this.capB[i * 3] = _b.x;
      this.capB[i * 3 + 1] = _b.y;
      this.capB[i * 3 + 2] = _b.z;
    }
  }

  dispose(): void {
    for (const c of this.creatures) {
      c.mesh.removeFromParent();
      c.mesh.geometry.dispose();
      c.mat.dispose();
    }
    this.creatures.length = 0;
  }
}

function segDist2(x: number, y: number, z: number, a: THREE.Vector3, b: THREE.Vector3): number {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const abz = b.z - a.z;
  const l2 = abx * abx + aby * aby + abz * abz;
  let t = l2 > 1e-9 ? ((x - a.x) * abx + (y - a.y) * aby + (z - a.z) * abz) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const qx = a.x + abx * t - x;
  const qy = a.y + aby * t - y;
  const qz = a.z + abz * t - z;
  return qx * qx + qy * qy + qz * qz;
}
