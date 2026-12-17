import * as THREE from 'three';
import { sharedMaterial } from '../../core/materials';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { FAR_SQUASH_PARS, HORIZON_UNIFORMS } from '../horizon';

/**
 * B06 · the SHARED WATERFALL BUILDER (B15 "into the void" and B24 "upward" reuse it: build a path, call addRibbon
 * with a negative speed to flow up). Everything is written into one merged buffer (WaterBuf) so a whole set of falls,
 * pools and creeks is ONE draw call with ONE program (`fallsWaterMaterial`), and every mist puff of every fall is one
 * instanced draw (`MistBuf` + `mistMaterial`). Coordinates are relative to the owner's anchor (put the mesh at the
 * anchor's LOCAL position: core shifts top-level meshes on originShift). The patterns come from the uvs (metres along /
 * across), never from the world position, so origin shifts never make them jump.
 *
 * Kinds (aW.x): 0 = falling water (foam streaks rushing along the path, see-through edges, a white boil at the foot),
 * 1 = pool (jade, foam rings around the impact: uv = metres from the pool centre, aW.w = foam radius), 2 = creek /
 * outflow (jade, foam streaks drifting downstream: uv = metres across / along). aW.y = speed (m/s along the path; < 0
 * flows backward = up), aW.z = seed, aW.w = ribbon width (kind 0) or foam radius (kind 1) or 0.
 */

export interface WaterBuf {
  pos: number[];
  uv: number[];
  w: number[];
  idx: number[];
}

export function newWaterBuf(): WaterBuf {
  return { pos: [], uv: [], w: [], idx: [] };
}

/**
 * A ribbon along a centreline: `P` = xyz triplets (n points), `hw` = half width per point (m), across = the horizontal
 * unit vector to the ribbon's right (ax, az), `cols` quads across. `bulge` (m) pushes the middle columns out along
 * `out` (ox, oy, oz unit) for a little volume (a curtain's belly). v = arc length (m), u = metres across.
 */
export function addRibbon(b: WaterBuf, P: ArrayLike<number>, n: number, hw: ArrayLike<number>, ax: number, az: number, cols: number, kind: number, speed: number, seed: number, bulge = 0, ox = 0, oy = 0, oz = 0): void {
  if (n < 2) return;
  const base = b.pos.length / 3;
  let v = 0;
  let wMax = 0;
  for (let i = 0; i < n; i++) wMax = Math.max(wMax, 2 * hw[i]);
  for (let i = 0; i < n; i++) {
    if (i > 0) {
      const dx = P[i * 3] - P[i * 3 - 3];
      const dy = P[i * 3 + 1] - P[i * 3 - 2];
      const dz = P[i * 3 + 2] - P[i * 3 - 1];
      v += Math.sqrt(dx * dx + dy * dy + dz * dz);
    }
    const w = hw[i];
    for (let c = 0; c <= cols; c++) {
      const t = c / cols;
      const s = (t - 0.5) * 2 * w;
      const belly = bulge * (1 - (2 * t - 1) * (2 * t - 1)) * (i / (n - 1));
      b.pos.push(P[i * 3] + ax * s + ox * belly, P[i * 3 + 1] + oy * belly, P[i * 3 + 2] + az * s + oz * belly);
      // u in metres from the left edge of the WIDEST row (the streaks keep their scale), v in metres along
      b.uv.push(wMax * 0.5 + s, v);
      b.w.push(kind, speed, seed, kind === 0 ? wMax : 0);
    }
  }
  const row = cols + 1;
  for (let i = 0; i + 1 < n; i++) {
    for (let c = 0; c < cols; c++) {
      const a = base + i * row + c;
      const d = a + row;
      b.idx.push(a, d, a + 1, a + 1, d, d + 1);
    }
  }
}

/** A flat pool disc (rings × segs) at height y, uv = metres from its centre, foam within `foam` m of (fx, fz) offset. */
export function addDisc(b: WaterBuf, cx: number, y: number, cz: number, r: number, rings: number, segs: number, seed: number, foam: number, fx = 0, fz = 0): void {
  const base = b.pos.length / 3;
  b.pos.push(cx, y, cz);
  b.uv.push(-fx, -fz);
  b.w.push(1, 0, seed, foam);
  for (let k = 1; k <= rings; k++) {
    const rr = (r * k) / rings;
    for (let s = 0; s < segs; s++) {
      const a = (s / segs) * Math.PI * 2;
      const wob = k === rings ? 1 + 0.06 * Math.sin(a * 3 + seed * 7) + 0.04 * Math.sin(a * 7 + seed) : 1;
      const x = Math.cos(a) * rr * wob;
      const z = Math.sin(a) * rr * wob;
      b.pos.push(cx + x, y, cz + z);
      b.uv.push(x - fx, z - fz);
      b.w.push(1, 0, seed, foam);
    }
  }
  for (let s = 0; s < segs; s++) b.idx.push(base, base + 1 + ((s + 1) % segs), base + 1 + s);
  for (let k = 1; k < rings; k++) {
    const r0 = base + 1 + (k - 1) * segs;
    const r1 = base + 1 + k * segs;
    for (let s = 0; s < segs; s++) {
      const s1 = (s + 1) % segs;
      b.idx.push(r0 + s, r0 + s1, r1 + s, r1 + s, r0 + s1, r1 + s1);
    }
  }
}

/** The merged geometry of a buffer (Uint32 index when needed). */
export function waterGeometry(b: WaterBuf): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(b.pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(b.uv, 2));
  g.setAttribute('aW', new THREE.Float32BufferAttribute(b.w, 4));
  g.setIndex(b.idx);
  g.computeBoundingSphere();
  return g;
}

const NOISE_GLSL = /* glsl */ `
float wfHash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float wfNoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(wfHash(i), wfHash(i + vec2(1.0, 0.0)), u.x), mix(wfHash(i + vec2(0.0, 1.0)), wfHash(i + vec2(1.0, 1.0)), u.x), u.y);
}
`;

const WATER_VERT = /* glsl */ `
attribute vec4 aW;
varying vec2 vUv;
varying vec4 vW;
varying float vDist;
${FAR_SQUASH_PARS}
void main() {
  vUv = uv;
  vW = aW;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vDist = length(mv.xyz);
  gl_Position = projectionMatrix * farSquash(mv);
}
`;

const WATER_FRAG = /* glsl */ `
uniform float uTime;
uniform float uNight;
uniform vec3 uSunColor;
uniform vec3 uFogColor;
uniform float uFogNear;
uniform float uFogFar;
varying vec2 vUv;
varying vec4 vW;
varying float vDist;
${NOISE_GLSL}
void main() {
  float kind = vW.x;
  float sp = vW.y;
  float seed = vW.z;
  vec3 col;
  float a;
  vec3 jadeHi = vec3(0.34, 0.70, 0.60);
  vec3 jadeLo = vec3(0.11, 0.37, 0.35);
  if (kind < 0.5) {
    // falling water: two layers of streaks rushing down, see-through, lacy edges
    float w = max(vW.w, 1.0);
    float e = clamp(vUv.x / w, 0.0, 1.0);
    float s1 = wfNoise(vec2(vUv.x * 0.55 + seed * 13.0, vUv.y * 0.09 - uTime * sp * 0.09));
    float s2 = wfNoise(vec2(vUv.x * 1.9 - seed * 7.0, vUv.y * 0.3 - uTime * sp * 0.3));
    float s3 = wfNoise(vec2(vUv.x * 5.0 + seed, vUv.y * 0.9 - uTime * sp * 0.9));
    float foam = smoothstep(0.32, 0.9, s1 * 0.55 + s2 * 0.35 + s3 * 0.2);
    float edge = smoothstep(0.0, 0.14, e) * smoothstep(1.0, 0.86, e);
    float lace = smoothstep(0.25, 0.6, s2 + edge * 0.6);
    col = mix(vec3(0.66, 0.84, 0.80), vec3(0.97, 0.99, 1.0), 0.35 + 0.65 * foam);
    a = edge * lace * (0.5 + 0.5 * foam);
  } else if (kind < 1.5) {
    // pool: jade, foam boiling in rings around the impact (uv = metres from it), drifting cells farther out
    float r = length(vUv);
    float fr = max(vW.w, 1.0);
    float n = wfNoise(vUv * 0.12 + vec2(uTime * 0.05, -uTime * 0.04) + seed);
    float n2 = wfNoise(vUv * 0.45 - vec2(uTime * 0.21, uTime * 0.17));
    float ring = 0.5 + 0.5 * sin(r * 0.35 - uTime * 3.0 + n * 4.0);
    float boil = smoothstep(fr * 1.6, fr * 0.2, r) * (0.55 + 0.45 * ring) * smoothstep(0.2, 0.7, n2 + 0.3);
    col = mix(jadeLo, jadeHi, n * 0.7 + 0.15);
    col = mix(col, vec3(0.94, 0.98, 0.97), clamp(boil, 0.0, 1.0));
    a = 0.84 + 0.14 * boil;
  } else {
    // creek / outflow: jade with foam streaks drifting downstream (uv = metres across / along)
    float n = wfNoise(vec2(vUv.x * 0.35 + seed, (vUv.y - uTime * sp) * 0.08));
    float n2 = wfNoise(vec2(vUv.x * 1.2 - seed, (vUv.y - uTime * sp * 1.2) * 0.3));
    float foam = smoothstep(0.62, 0.95, n * 0.6 + n2 * 0.5);
    col = mix(jadeLo, jadeHi, 0.3 + 0.6 * n);
    col = mix(col, vec3(0.9, 0.97, 0.95), foam * 0.8);
    a = 0.82;
  }
  // light: sun tint by day, cool and dim at night
  col *= mix(vec3(1.0), uSunColor, 0.25) * (1.0 - 0.72 * uNight);
  float f = smoothstep(uFogNear, uFogFar, vDist);
  col = mix(col, uFogColor, f);
  gl_FragColor = vec4(col, a * (1.0 - f * 0.6));
}
`;

/** The shared water program (falls + pools + creeks of every owner). */
export function fallsWaterMaterial(): THREE.ShaderMaterial {
  return sharedMaterial(
    'b06.fallsWater',
    () =>
      new THREE.ShaderMaterial({
        uniforms: {
          uTime: GLOBAL_UNIFORMS.uTime,
          uNight: GLOBAL_UNIFORMS.uNight,
          uSunColor: GLOBAL_UNIFORMS.uSunColor,
          uFogColor: GLOBAL_UNIFORMS.uFogColor,
          uFogNear: GLOBAL_UNIFORMS.uFogNear,
          uFogFar: GLOBAL_UNIFORMS.uFogFar,
          uTSquash: HORIZON_UNIFORMS.uTSquash,
        },
        vertexShader: WATER_VERT,
        fragmentShader: WATER_FRAG,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        fog: false,
      }),
  );
}

// ─────────────────────────────── mist ───────────────────────────────

/** Instanced mist puffs: m0 = (x, y, z, size) relative to the anchor, m1 = (phase, rate 1/s, spread m, rise m). */
export interface MistBuf {
  m0: number[];
  m1: number[];
}

export function newMistBuf(): MistBuf {
  return { m0: [], m1: [] };
}

/** `count` puffs around (x, y, z): cloud size (m), drift spread / rise (m), cycle rate. Deterministic from `seed`. */
export function addMist(b: MistBuf, x: number, y: number, z: number, count: number, size: number, spread: number, rise: number, rate: number, seed: number, jx = 0, jz = 0): void {
  let s = (Math.floor(seed * 1e6) >>> 0) || 1;
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = 0; i < count; i++) {
    b.m0.push(x + (rnd() - 0.5) * 2 * jx, y + rnd() * size * 0.3, z + (rnd() - 0.5) * 2 * jz, size * (0.6 + 0.8 * rnd()));
    b.m1.push(rnd(), rate * (0.7 + 0.6 * rnd()), spread * (0.5 + rnd()), rise * (0.6 + 0.8 * rnd()));
  }
}

/** The instanced mist geometry (a unit quad × the puffs). */
export function mistGeometry(b: MistBuf): THREE.InstancedBufferGeometry {
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  g.setAttribute('aM0', new THREE.InstancedBufferAttribute(new Float32Array(b.m0.length ? b.m0 : [0, 0, 0, 0]), 4));
  g.setAttribute('aM1', new THREE.InstancedBufferAttribute(new Float32Array(b.m1.length ? b.m1 : [0, 0, 0, 0]), 4));
  g.instanceCount = b.m0.length / 4;
  return g;
}

const MIST_VERT = /* glsl */ `
attribute vec4 aM0;
attribute vec4 aM1;
uniform float uTime;
varying vec2 vUv;
varying float vAlpha;
varying float vDist;
varying vec3 vViewDir;
${FAR_SQUASH_PARS}
void main() {
  float t = fract(uTime * aM1.y + aM1.x);
  float ang = aM1.x * 41.0;
  vec3 c = aM0.xyz + vec3(cos(ang), 0.0, sin(ang)) * aM1.z * (0.25 + t) + vec3(0.0, aM1.w * t * (1.2 - 0.4 * t), 0.0);
  float size = aM0.w * (0.45 + 1.3 * t);
  vec4 mv = modelViewMatrix * vec4(c, 1.0);
  mv.xy += position.xy * size;
  vDist = length(mv.xyz);
  // world-space view direction of this fragment (the rainbow is an angle off the antisolar point)
  vViewDir = (vec4(mv.xyz, 0.0) * viewMatrix).xyz;
  vUv = uv;
  vAlpha = sin(3.14159 * t) * (0.6 - 0.25 * t);
  gl_Position = projectionMatrix * farSquash(mv);
}
`;

const MIST_FRAG = /* glsl */ `
uniform float uNight;
uniform vec3 uSunColor;
uniform vec3 uSunDir;
uniform float uRain;
uniform vec3 uFogColor;
uniform float uFogNear;
uniform float uFogFar;
varying vec2 vUv;
varying float vAlpha;
varying float vDist;
varying vec3 vViewDir;
${NOISE_GLSL}
// spectral band 0 (violet, inner) .. 1 (red, outer)
vec3 wfSpectrum(float t) {
  float h = (1.0 - t) * 0.78;
  return clamp(vec3(abs(h * 6.0 - 3.0) - 1.0, 2.0 - abs(h * 6.0 - 2.0), 2.0 - abs(h * 6.0 - 4.0)), 0.0, 1.0);
}
void main() {
  vec2 p = vUv - 0.5;
  float d = length(p) * 2.0;
  float n = wfNoise(vUv * 3.0 + vAlpha * 2.0);
  float a = vAlpha * (1.0 - smoothstep(0.3 + 0.25 * n, 1.0, d));
  // fade the puffs that sit right on the camera (no sprite walls in the face)
  a *= smoothstep(4.0, 22.0, vDist);
  vec3 col = vec3(0.93, 0.97, 0.96) * mix(vec3(1.0), uSunColor, 0.3) * (1.0 - 0.75 * uNight);
  // B06 touch: RAINBOWS in the spray. The primary bow sits 40.5–42.3 deg from the antisolar point (violet inside,
  // red outside), a fainter reversed secondary at 50–53 deg; only with the sun up, low enough, and not in rain
  vec3 vd = normalize(vViewDir);
  float ang = degrees(acos(clamp(dot(vd, -uSunDir), -1.0, 1.0)));
  float sunUp = smoothstep(0.0, 0.08, uSunDir.y) * (1.0 - smoothstep(0.55, 0.72, uSunDir.y)) * (1.0 - uNight) * (1.0 - 0.8 * uRain);
  float p1 = (ang - 40.4) / 2.0;
  float bow1 = smoothstep(0.0, 0.15, p1) * smoothstep(1.0, 0.85, p1);
  float p2 = 1.0 - (ang - 50.0) / 3.2;
  float bow2 = smoothstep(0.0, 0.15, p2) * smoothstep(1.0, 0.85, p2) * 0.45;
  vec3 bow = wfSpectrum(clamp(p1, 0.0, 1.0)) * bow1 + wfSpectrum(clamp(p2, 0.0, 1.0)) * bow2;
  float bw = (bow1 + bow2) * sunUp;
  col = mix(col, col * 0.55 + bow * 1.15, bw * 0.85);
  a *= 1.0 + bw * 0.9;
  float f = smoothstep(uFogNear, uFogFar, vDist);
  col = mix(col, uFogColor, f);
  if (a < 0.004) discard;
  gl_FragColor = vec4(col, a);
}
`;

/** The shared mist program. */
export function mistMaterial(): THREE.ShaderMaterial {
  return sharedMaterial(
    'b06.fallsMist',
    () =>
      new THREE.ShaderMaterial({
        uniforms: {
          uTime: GLOBAL_UNIFORMS.uTime,
          uNight: GLOBAL_UNIFORMS.uNight,
          uSunColor: GLOBAL_UNIFORMS.uSunColor,
          uSunDir: GLOBAL_UNIFORMS.uSunDir,
          uRain: GLOBAL_UNIFORMS.uRain,
          uFogColor: GLOBAL_UNIFORMS.uFogColor,
          uFogNear: GLOBAL_UNIFORMS.uFogNear,
          uFogFar: GLOBAL_UNIFORMS.uFogFar,
          uTSquash: HORIZON_UNIFORMS.uTSquash,
        },
        vertexShader: MIST_VERT,
        fragmentShader: MIST_FRAG,
        transparent: true,
        depthWrite: false,
        fog: false,
      }),
  );
}
