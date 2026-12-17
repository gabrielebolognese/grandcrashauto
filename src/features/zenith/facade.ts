import * as THREE from 'three';
import { addTerrainFar } from '../../terrain/material';
import { H_ROOF, LOBE_A, N_MOD } from './gen';

/**
 * T5-N12 · Zenith facade: ONE material for the whole tower (one draw). Per vertex `aFac` = (perimeter metres, kind,
 * module, _). The vertex shader applies the module's matrix (uMod[module]: sway shear while standing, a rigid pose
 * while it falls); the fragment shader draws the curtain wall (mullions, spandrels, lit offices at night), the broken
 * panels (uMask: 256 angle cells × 256 height cells of 4 m) and, at night, the LED screen: 360 × 400 pixels round
 * the three lobes (ambient waves, the chaos ticker from a 1024 × 16 canvas, the ⚠ countdown, a 24 × 24 silhouette).
 * Kinds: 0 glass curtain · 1 concrete · 2 steel · 3 deck paving · 4 beacon · 5 dark steel · 6 paint (vertex colour).
 */

export const MASK_W = 256;
export const MASK_H = 256;
export const TICK_W = 1024;
export const TICK_H = 16;
export const SIL = 24;

export interface FacadeUniforms {
  uMod: { value: THREE.Matrix4[] };
  uMask: { value: THREE.DataTexture };
  uTicker: { value: THREE.CanvasTexture | THREE.DataTexture };
  uSil: { value: THREE.DataTexture };
  uLed: { value: number };
  uLedMode: { value: number };
  uScroll: { value: number };
  uSilT: { value: number };
  uAlarm: { value: number };
  uBeacon: { value: number };
  uBeaconCol: { value: THREE.Color };
  uZTime: { value: number };
}

export function makeUniforms(): FacadeUniforms {
  const mods: THREE.Matrix4[] = [];
  for (let i = 0; i < N_MOD; i++) mods.push(new THREE.Matrix4());
  const mask = new THREE.DataTexture(new Uint8Array(MASK_W * MASK_H), MASK_W, MASK_H, THREE.RedFormat, THREE.UnsignedByteType);
  mask.magFilter = THREE.NearestFilter;
  mask.minFilter = THREE.NearestFilter;
  mask.wrapS = THREE.RepeatWrapping;
  mask.needsUpdate = true;
  const sil = new THREE.DataTexture(new Uint8Array(SIL * SIL), SIL, SIL, THREE.RedFormat, THREE.UnsignedByteType);
  sil.magFilter = THREE.NearestFilter;
  sil.minFilter = THREE.NearestFilter;
  sil.needsUpdate = true;
  let ticker: THREE.CanvasTexture | THREE.DataTexture;
  if (typeof document !== 'undefined') {
    const cv = document.createElement('canvas');
    cv.width = TICK_W;
    cv.height = TICK_H;
    ticker = new THREE.CanvasTexture(cv);
  } else ticker = new THREE.DataTexture(new Uint8Array(TICK_W * TICK_H * 4), TICK_W, TICK_H);
  ticker.magFilter = THREE.NearestFilter;
  ticker.minFilter = THREE.NearestFilter;
  ticker.generateMipmaps = false;
  ticker.wrapS = THREE.RepeatWrapping;
  return {
    uMod: { value: mods },
    uMask: { value: mask },
    uTicker: { value: ticker },
    uSil: { value: sil },
    uLed: { value: 0 },
    uLedMode: { value: 0 },
    uScroll: { value: 0 },
    uSilT: { value: 0 },
    uAlarm: { value: 0 },
    uBeacon: { value: 0 },
    uBeaconCol: { value: new THREE.Color(0xff2a2a) },
    uZTime: { value: 0 },
  };
}

const VERT_PARS = /* glsl */ `
attribute vec4 aFac;
uniform mat4 uMod[${N_MOD}];
varying vec4 vZFac;
varying vec3 vZLoc;
`;

const a01 = (a: number) => (Math.atan2(Math.sin(a), Math.cos(a)) / (Math.PI * 2) + 0.5).toFixed(5);

const FRAG_PARS = /* glsl */ `
uniform sampler2D uMask;
uniform sampler2D uTicker;
uniform sampler2D uSil;
uniform float uLed;
uniform float uLedMode;
uniform float uScroll;
uniform float uSilT;
uniform float uAlarm;
uniform float uBeacon;
uniform vec3 uBeaconCol;
uniform float uZTime;
// uNight comes with the terrain haze pars (addTerrainFar)
varying vec4 vZFac;
varying vec3 vZLoc;
float zHash(float n) { return fract(sin(n) * 43758.5453); }
// distance in LED pixels (360 round) from the nearest lobe axis, and which lobe
vec2 zLobe(float a) {
  float best = 1e3; float k = 0.0;
  float L[3] = float[3](${a01(LOBE_A[0])}, ${a01(LOBE_A[1])}, ${a01(LOBE_A[2])});
  for (int i = 0; i < 3; i++) {
    float d = (fract(a - L[i] + 0.5) - 0.5) * 360.0;
    if (abs(d) < abs(best)) { best = d; k = float(i); }
  }
  return vec2(best, k);
}
vec3 zLedColor(float px, float py, float a) {
  float t = uZTime;
  vec3 c = 0.5 + 0.5 * cos(6.2831 * (vec3(0.0, 0.33, 0.67) + px * 0.0035 + py * 0.0025 - t * 0.05));
  float band = smoothstep(0.35, 1.0, 0.5 + 0.5 * sin(py * 0.045 - t * 1.4 + px * 0.017));
  c *= 0.25 + 0.75 * band;
  vec2 lb = zLobe(a);
  if (uLedMode > 0.5 && uLedMode < 1.5) {
    // alarm: red pulses + a giant warning triangle on every lobe
    float flash = 0.55 + 0.45 * step(0.5, fract(t * 2.0));
    c = vec3(0.9, 0.06, 0.04) * (0.25 + 0.2 * sin(py * 0.2 - t * 9.0)) ;
    float dy = py - 270.0;
    float hw = (64.0 - dy) * 0.62;
    if (dy > 0.0 && dy < 64.0 && abs(lb.x) < hw) {
      float inner = (54.0 - (dy - 6.0)) * 0.62 - 6.0;
      bool edge = dy < 6.0 || abs(lb.x) > inner;
      bool mark = abs(lb.x) < 3.0 && ((dy > 22.0 && dy < 44.0) || (dy > 12.0 && dy < 17.0));
      c = edge ? vec3(1.0, 0.12, 0.05) * flash : mark ? vec3(0.05) : vec3(1.0, 0.85, 0.1) * flash;
    }
  }
  if (uSilT > 0.01) {
    float sx = lb.x / 2.2 + 12.0, sy = (py - 120.0) / 2.2;
    if (sx >= 0.0 && sx < 24.0 && sy >= 0.0 && sy < 24.0) {
      float on = texture2D(uSil, vec2((sx) / 24.0, (sy) / 24.0)).r;
      c = mix(c, mix(vec3(0.02, 0.05, 0.12), vec3(1.0, 0.95, 0.8), on), uSilT);
    }
  }
  if (py >= 236.0 && py < 252.0) {
    float tx = mod(px + uScroll, 1024.0);
    float on = texture2D(uTicker, vec2((tx + 0.5) / 1024.0, (251.0 - py + 0.5) / 16.0)).r;
    c = mix(c * 0.12, uLedMode > 0.5 && uLedMode < 1.5 ? vec3(1.0, 0.2, 0.1) : vec3(1.0, 0.86, 0.35), on);
  } else if (py >= 233.0 && py < 255.0) c *= 0.1;
  return c;
}
`;

const FRAG_MAIN = /* glsl */ `
float zKind = floor(vZFac.y + 0.5);
float zRough = roughness;
float zMetal = metalness;
vec3 zEmit = vec3(0.0);
if (zKind < 0.5) {
  float u = vZFac.x;
  float h = vZLoc.y;
  float fl = fract(h / 5.1);
  float mu = fract(u / 1.7);
  float ang = atan(vZLoc.z, vZLoc.x) / 6.2831853 + 0.5;
  float broken = texture2D(uMask, vec2(ang, h / ${H_ROOF.toFixed(1)})).r;
  bool frame = fl < 0.15 || mu < 0.06 || mu > 0.975;
  float fin = step(0.92, fract(u / 13.6));
  if (frame || fin > 0.5) {
    diffuseColor.rgb = vec3(0.80, 0.82, 0.86);
    zRough = 0.32; zMetal = 0.85;
  } else {
    float tint = 0.04 * sin(h * 0.013 + u * 0.05);
    diffuseColor.rgb = vec3(0.12 + tint, 0.22 + tint, 0.30);
    zRough = 0.05; zMetal = 0.95;
    float cell = zHash(floor(u / 1.7) * 7.31 + floor(h / 5.1) * 131.7);
    zEmit = vec3(1.0, 0.8, 0.52) * step(0.64, cell) * uNight * 0.7 * (1.0 - uLed);
  }
  if (uLed > 0.001) {
    float px = floor(ang * 360.0);
    float py = floor(h / 2.55);
    vec2 cuv = vec2(fract(ang * 360.0), fract(h / 2.55));
    float dotm = smoothstep(0.55, 0.2, length(cuv - 0.5));
    vec3 led = zLedColor(px, py, ang);
    zEmit = mix(zEmit, led * (0.35 + 1.9 * dotm), uLed);
    diffuseColor.rgb *= 1.0 - 0.75 * uLed;
  }
  if (broken > 0.5) { diffuseColor.rgb = vec3(0.025, 0.027, 0.03); zRough = 1.0; zMetal = 0.0; zEmit = vec3(0.0); }
} else if (zKind < 1.5) {
  float fl = fract(vZLoc.y / 5.1);
  diffuseColor.rgb *= 0.92 + 0.08 * step(0.85, fl);
  zRough = 0.85; zMetal = 0.0;
} else if (zKind < 2.5) {
  zRough = 0.3; zMetal = 0.9;
  float rung = step(0.85, fract(vZLoc.y / 6.0));
  diffuseColor.rgb *= 0.85 + 0.25 * rung;
} else if (zKind < 3.5) {
  zRough = 0.8; zMetal = 0.0;
  vec2 g = fract(vZLoc.xz / 3.0);
  diffuseColor.rgb *= 0.9 + 0.1 * step(0.94, max(g.x, g.y));
} else if (zKind < 4.5) {
  zEmit = uBeaconCol * (0.3 + 9.0 * uBeacon);
  zRough = 0.4; zMetal = 0.0;
} else if (zKind < 5.5) {
  zRough = 0.45; zMetal = 0.7;
} else {
  zRough = 0.6; zMetal = 0.1;
}
`;

/** The tower material (fog off: terrain haze + W04 far squash, never clipped by the far plane). */
export function makeFacadeMaterial(U: FacadeUniforms): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.2, fog: false });
  mat.name = 'zenith.facade';
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, U);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT_PARS}`)
      .replace(
        '#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>
mat4 zM = uMod[int(aFac.z + 0.5)];
objectNormal = normalize(mat3(zM) * objectNormal);`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
vZLoc = transformed;
vZFac = aFac;
transformed = (zM * vec4(transformed, 1.0)).xyz;`,
      );
    addTerrainFar(shader);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_PARS}`)
      .replace('#include <color_fragment>', `#include <color_fragment>\n${FRAG_MAIN}`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = zRough;')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = zMetal;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += zEmit;');
  };
  mat.customProgramCacheKey = () => 'zenith-facade-v1';
  return mat;
}

/** Shadow depth with the same module transforms. */
export function makeDepthMaterial(U: FacadeUniforms): THREE.MeshDepthMaterial {
  const mat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  mat.name = 'zenith.depth';
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uMod = U.uMod;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\nattribute vec4 aFac;\nuniform mat4 uMod[${N_MOD}];`)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed = (uMod[int(aFac.z + 0.5)] * vec4(transformed, 1.0)).xyz;');
  };
  mat.customProgramCacheKey = () => 'zenith-depth-v1';
  return mat;
}

// ─────────────────────────────── mask / ticker / silhouette writers ───────────────────────────────

/** Mark the panel at tower-local angle (rad) / height (m) broken (r = cells around it). Returns true if it changed. */
export function breakPanel(U: FacadeUniforms, ang: number, h: number, r = 0): boolean {
  if (h < 0 || h > H_ROOF) return false;
  const d = U.uMask.value.image.data as Uint8Array;
  const cx = Math.floor((Math.atan2(Math.sin(ang), Math.cos(ang)) / (Math.PI * 2) + 0.5) * MASK_W);
  const cy = Math.floor((h / H_ROOF) * MASK_H);
  let changed = false;
  for (let dy = -r; dy <= r; dy++) {
    const y = cy + dy;
    if (y < 0 || y >= MASK_H) continue;
    for (let dx = -r; dx <= r; dx++) {
      if (dx * dx + dy * dy > r * r + 0.5) continue;
      const x = (((cx + dx) % MASK_W) + MASK_W) % MASK_W;
      const i = y * MASK_W + x;
      if (d[i] !== 255) {
        d[i] = 255;
        changed = true;
      }
    }
  }
  return changed;
}

/** A full ring of panels at height h (implosion window rings). */
export function breakRing(U: FacadeUniforms, h: number, rows = 1): void {
  const d = U.uMask.value.image.data as Uint8Array;
  const cy = Math.floor((h / H_ROOF) * MASK_H);
  for (let y = Math.max(0, cy - rows + 1); y <= Math.min(MASK_H - 1, cy); y++) d.fill(255, y * MASK_W, (y + 1) * MASK_W);
}

export function clearMask(U: FacadeUniforms): void {
  (U.uMask.value.image.data as Uint8Array).fill(0);
  U.uMask.value.needsUpdate = true;
}

/** Draw the ticker text (white on black, pixel font) into the canvas; returns its width in pixels. */
export function writeTicker(U: FacadeUniforms, text: string): number {
  const tex = U.uTicker.value;
  if (!(tex instanceof THREE.CanvasTexture)) return 0;
  const cv = tex.image as HTMLCanvasElement;
  const g = cv.getContext('2d');
  if (!g) return 0;
  g.fillStyle = '#000';
  g.fillRect(0, 0, TICK_W, TICK_H);
  g.fillStyle = '#fff';
  g.font = 'bold 14px monospace';
  g.textBaseline = 'middle';
  const w = Math.min(TICK_W, Math.ceil(g.measureText(text).width) + 40);
  // repeat to fill the strip (it wraps round the tower)
  for (let x = 4; x < TICK_W; x += w) g.fillText(text, x, TICK_H / 2 + 1);
  tex.needsUpdate = true;
  return w;
}

/** 24 × 24 silhouette from a set of side-profile points (z forward, y up), normalized to the box. */
export function writeSilhouette(U: FacadeUniforms, pts: ArrayLike<number>, n: number): void {
  const d = U.uSil.value.image.data as Uint8Array;
  d.fill(0);
  let z0 = Infinity, z1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const z = pts[i * 2], y = pts[i * 2 + 1];
    if (z < z0) z0 = z;
    if (z > z1) z1 = z;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  const span = Math.max(z1 - z0, y1 - y0, 0.01);
  for (let i = 0; i < n; i++) {
    const x = Math.floor(((pts[i * 2] - z0) / span) * 21) + 1;
    const y = Math.floor(((pts[i * 2 + 1] - y0) / span) * 21) + 1;
    if (x >= 0 && x < SIL && y >= 0 && y < SIL) d[y * SIL + x] = 255;
  }
  // fill vertical gaps (a solid shape from scattered vertices): every column from its lowest to its highest pixel
  for (let x = 0; x < SIL; x++) {
    let lo = -1, hi = -1;
    for (let y = 0; y < SIL; y++)
      if (d[y * SIL + x]) {
        if (lo < 0) lo = y;
        hi = y;
      }
    if (lo >= 0) for (let y = lo; y <= hi; y++) d[y * SIL + x] = 255;
  }
  U.uSil.value.needsUpdate = true;
}

export function disposeUniforms(U: FacadeUniforms): void {
  U.uMask.value.dispose();
  U.uTicker.value.dispose();
  U.uSil.value.dispose();
}
