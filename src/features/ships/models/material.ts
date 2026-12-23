import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../../core/uniforms';
import { FAR_SQUASH_PARS, HAZE_AMOUNT_PARS, HORIZON_UNIFORMS } from '../../../terrain/horizon';
import type { BakeHook } from '../../../core/Impostor';

/**
 * SH01 · the ship material: ONE MeshStandardMaterial program for every ship, every LOD (all parts of a ship are
 * merged in one geometry: part id in aFx.w), plus its instanced variants (far impostors; containers / deck cars with
 * instance colours). Vertex attributes (the plane GeoBuilder format):
 *   aWin = window coordinates (s along the wall, t up from the tier floor, m; t ≥ 90 = no windows)
 *   aRM  = roughness, metalness
 *   aFx  = (surface id: radar spin / bow visor / stern ramp, window style, emissive code, part id)
 * Fragment: procedural windows / balcony doors per style (lit at random by night: the liner's 2,000 lit windows),
 * per-part soot (SH03), self-lit surfaces (atrium, pool). Far: W04's radial squash + aerial haze on the TRUE
 * distance (same as the ocean and the terrain, so a ship 8 km out sits on the squashed sea and fades with it).
 */

/** SH04-b: 64 (Driftcity = 6 sections + 30 towers, each its own part so one can topple) */
export const NPART = 64;
export const NSURF = 4;
export const NSTYLE = 8;

export interface ShipUniforms {
  uPartOff: { value: THREE.Vector4[] };
  uChar: { value: THREE.Vector4[] };
  uSurfA: { value: THREE.Vector4[] };
  uSurfP: { value: THREE.Vector4[] };
  /** x = window seed, y = lit share multiplier, z = -, w = - */
  uShip: { value: THREE.Vector4 };
}

/** Window styles (index = aFx.y): pitch s, pitch t, half width, half height | lit share, -, corner, centre lift. */
export const WIN_STYLES: readonly [number, number, number, number, number, number, number, number][] = [
  [1, 1, 0, 0, 0, 0, 0, 0], // 0 none
  [2.8, 2.8, 0.55, 0.42, 0.38, 0, 0.12, 0.25], // 1 cabin (deckhouses)
  [3.1, 2.9, 1.18, 0.95, 0.62, 0, 0.08, 0.15], // 2 balcony doors (liner)
  [2.2, 2.7, 1.02, 0.72, 0.55, 0, 0.05, 0.25], // 3 continuous glass band (yacht)
  [1.5, 2.6, 0.62, 0.55, 0.85, 0, 0.06, 0.35], // 4 bridge
  [2.3, 2.6, 0.36, 0.36, 0.45, 0, 0.36, 0.2], // 5 porthole
  [2.5, 2.8, 1.0, 0.66, 0.55, 0, 0.1, 0.25], // 6 ferry saloon
  [1.7, 2.6, 0.42, 0.4, 0.5, 0, 0.08, 0.3], // 7 island (carrier)
];

export function makeShipUniforms(seed = 0): ShipUniforms {
  const v4 = (n: number) => Array.from({ length: n }, () => new THREE.Vector4(0, 0, 0, 0));
  return {
    uPartOff: { value: v4(NPART / 4) },
    uChar: { value: v4(NPART / 4) },
    uSurfA: { value: v4(NSURF).map((v) => v.set(0, 1, 0, 0)) },
    uSurfP: { value: v4(NSURF) },
    uShip: { value: new THREE.Vector4(seed, 1, 0, 0) },
  };
}

const WIN_A = WIN_STYLES.map((s) => new THREE.Vector4(s[0], s[1], s[2], s[3]));
const WIN_B = WIN_STYLES.map((s) => new THREE.Vector4(s[4], s[5], s[6], s[7]));

const VERT_PARS = /* glsl */ `
attribute vec2 aWin;
attribute vec2 aRM;
attribute vec4 aFx;
varying vec2 vWin;
varying vec2 vRM;
varying float vStyle;
varying float vEm;
varying float vChar;
varying vec3 vPPos;
varying vec3 vTWorld;
varying float vTDist;
uniform vec4 uPartOff[${NPART / 4}];
uniform vec4 uChar[${NPART / 4}];
uniform vec4 uSurfA[${NSURF}];
uniform vec4 uSurfP[${NSURF}];
uniform vec4 uHHaze;
${FAR_SQUASH_PARS}
vec3 shRot(vec3 v, vec3 k, float a) {
  float c = cos(a), s = sin(a);
  return v * c + cross(k, v) * s + k * dot(k, v) * (1.0 - c);
}
vec3 shipDeform(vec3 p, inout vec3 n) {
  int pid = int(aFx.w + 0.5);
  int sid = int(aFx.x + 0.5);
  if (sid > 0) {
    vec4 A = uSurfA[sid - 1];
    vec4 P = uSurfP[sid - 1];
    p = P.xyz + shRot(p - P.xyz, A.xyz, A.w);
    n = shRot(n, A.xyz, A.w);
  }
  vChar = uChar[pid >> 2][pid & 3];
  if (uPartOff[pid >> 2][pid & 3] > 0.5) p = vec3(0.0);
  vPPos = p;
  return p;
}
`;

const VERT_END = /* glsl */ `
{
  vec4 tw = vec4(transformed, 1.0);
  #ifdef USE_INSTANCING
    tw = instanceMatrix * tw;
  #endif
  tw = modelMatrix * tw;
  vTWorld = tw.xyz;
  vTDist = length(mvPosition.xyz);
  if (uHHaze.w > 0.5 && vTDist > uTSquash.x) gl_Position = projectionMatrix * farSquash(mvPosition);
}
`;

const FRAG_PARS = /* glsl */ `
varying vec2 vWin;
varying vec2 vRM;
varying float vStyle;
varying float vEm;
varying float vChar;
varying vec3 vPPos;
varying vec3 vTWorld;
varying float vTDist;
uniform vec4 uWinA[${NSTYLE}];
uniform vec4 uWinB[${NSTYLE}];
uniform vec4 uShip;
uniform float uNight;
uniform vec3 uFogColor;
uniform float uFogFar;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
${HAZE_AMOUNT_PARS}
float shHash(vec2 p) {
  p = fract(p * vec2(0.1031, 0.1030));
  p += dot(p, p.yx + 33.33);
  return fract((p.x + p.y) * p.x);
}
float shNoise(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  float a = shHash(i.xy + i.z * 17.0), b = shHash(i.xy + vec2(1.0, 0.0) + i.z * 17.0);
  float c = shHash(i.xy + vec2(0.0, 1.0) + i.z * 17.0), d = shHash(i.xy + vec2(1.0, 1.0) + i.z * 17.0);
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float shRRect(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
vec3 shipHaze(vec3 col) {
  float d = vTDist;
  vec3 V = (vTWorld - cameraPosition) / max(d, 1e-3);
  float hz = hazeAmount(d, cameraPosition.y, vTWorld.y, uFogFar);
  vec3 hazeCol = uFogColor + uSunColor * pow(max(dot(V, uSunDir), 0.0), 6.0) * (1.0 - uNight) * 0.2;
  return mix(col, hazeCol, clamp(hz, 0.0, 1.0));
}
`;

const FRAG_COLOR = /* glsl */ `
float shWinM = 0.0;
float shLit = 0.0;
float shCharM = 0.0;
if (vWin.y < 90.0 && vStyle > 0.5) {
  int st = int(vStyle + 0.5);
  vec4 A = uWinA[st];
  vec4 B = uWinB[st];
  vec2 fw = fwidth(vWin);
  float aa = max(max(fw.x, fw.y), 1e-4);
  vec2 cell = floor(vWin / A.xy);
  vec2 f = vWin - (cell + 0.5) * A.xy - vec2(0.0, B.w);
  float m = 1.0 - smoothstep(-aa, aa, shRRect(f, A.zw, B.z));
  float far = smoothstep(A.z * 0.3, A.z * 1.1, aa);
  float avg = (4.0 * A.z * A.w) / (A.x * A.y);
  shWinM = mix(m, avg * 0.9, far);
  float h = shHash(cell + vec2(uShip.x, uShip.x * 0.37));
  float share = B.x * uShip.y;
  shLit = mix(step(h, share), share, far);
  vec3 glass = mix(vec3(0.035, 0.05, 0.075), vec3(0.12, 0.17, 0.24), shHash(cell * 1.7 + 3.1));
  diffuseColor.rgb = mix(diffuseColor.rgb, glass, shWinM);
}
if (vChar > 0.002) {
  float nz = shNoise(vPPos * 0.35) * 0.6 + shNoise(vPPos * 1.9) * 0.4;
  diffuseColor.rgb *= mix(1.0, 0.36 + 0.22 * nz, clamp(vChar * 1.6, 0.0, 1.0));
  shCharM = smoothstep(0.35, 0.85, vChar * 1.2 + 0.12 - nz * 0.6);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.03, 0.026, 0.022), shCharM);
}
`;

const FRAG_RM = /* glsl */ `
float roughnessFactor = roughness * mix(mix(vRM.x, 0.1, shWinM), 0.95, shCharM);
float metalnessFactor = metalness * mix(vRM.y, 0.4, shWinM) * (1.0 - shCharM);
`;

const FRAG_EMISSIVE = /* glsl */ `
{
  float nk = smoothstep(0.12, 0.55, uNight) * (1.0 - shCharM);
  totalEmissiveRadiance += shWinM * shLit * vec3(1.0, 0.76, 0.46) * nk * 1.15;
  if (vEm > 0.5 && vEm < 1.5) totalEmissiveRadiance += diffuseColor.rgb * nk * 0.95;
  else if (vEm > 1.5 && vEm < 2.5) totalEmissiveRadiance += diffuseColor.rgb * (0.22 + 0.6 * nk);
  else if (vEm > 2.5) totalEmissiveRadiance += diffuseColor.rgb * nk * 2.2;
}
`;

// T1 hook (TODO-Z04): how a ship bakes into an impostor card: windows averaged to their share of the wall + night glow
const SHIP_BAKE: BakeHook = {
  key: 'ship',
  vertPars: 'attribute vec2 aWin;\nattribute vec4 aFx;\nvarying vec2 vBWin;\nvarying vec2 vBFx;',
  vertMain: 'vBWin = aWin;\nvBFx = aFx.yz;',
  fragPars: `varying vec2 vBWin;\nvarying vec2 vBFx;\nuniform vec4 uWinA[${NSTYLE}];\nuniform vec4 uWinB[${NSTYLE}];`,
  fragMain: /* glsl */ `
if (vBWin.y < 90.0 && vBFx.x > 0.5) {
  int st = int(vBFx.x + 0.5);
  vec4 A = uWinA[st];
  float avg = min(1.0, 3.6 * A.z * A.w / (A.x * A.y));
  c = mix(c, vec3(0.078, 0.11, 0.158), avg);
  glow = avg * uWinB[st].x;
}
if (vBFx.y > 0.5) glow = max(glow, 0.5);
`,
  uniforms: { uWinA: { value: WIN_A }, uWinB: { value: WIN_B } },
};

function patchVertex(src: string): string {
  return src
    .replace('#include <common>', '#include <common>\n' + VERT_PARS)
    .replace(
      '#include <beginnormal_vertex>',
      '#include <beginnormal_vertex>\nvec3 shDef = shipDeform(position, objectNormal);\nvWin = aWin;\nvRM = aRM;\nvStyle = aFx.y;\nvEm = aFx.z;',
    )
    .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed = shDef;')
    .replace('#include <fog_vertex>', '#include <fog_vertex>\n' + VERT_END);
}

function patchFragment(src: string): string {
  return src
    .replace('#include <common>', '#include <common>\n' + FRAG_PARS)
    .replace('#include <color_fragment>', '#include <color_fragment>\n' + FRAG_COLOR)
    .replace('#include <roughnessmap_fragment>', FRAG_RM)
    .replace('#include <metalnessmap_fragment>', '')
    .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n' + FRAG_EMISSIVE)
    .replace('#include <opaque_fragment>', '#include <opaque_fragment>\ngl_FragColor.rgb = shipHaze(gl_FragColor.rgb);');
}

/** A ship material bound to `U` (per ship: its own part / char / surface uniforms; one shared program). */
export function createShipMaterial(U: ShipUniforms, name = 'ships.hull'): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 1, envMapIntensity: 1, fog: false });
  m.name = name;
  m.onBeforeCompile = (shader) => {
    const G = GLOBAL_UNIFORMS;
    Object.assign(shader.uniforms, U, {
      uWinA: { value: WIN_A },
      uWinB: { value: WIN_B },
      uNight: G.uNight,
      uFogColor: G.uFogColor,
      uFogFar: G.uFogFar,
      uSunDir: G.uSunDir,
      uSunColor: G.uSunColor,
      uTSquash: HORIZON_UNIFORMS.uTSquash,
      uTHaze: HORIZON_UNIFORMS.uTHaze,
      uHHaze: HORIZON_UNIFORMS.uHHaze,
    });
    shader.vertexShader = patchVertex(shader.vertexShader);
    shader.fragmentShader = patchFragment(shader.fragmentShader);
  };
  m.customProgramCacheKey = () => 'gca-ship-v1';
  m.userData.z04Bake = SHIP_BAKE;
  return m;
}

// ─────────────────────────────── nav / deck light glows ───────────────────────────────

/** Light kinds: 0 directional nav (sidelights, masthead, stern), 1 strobe, 2 red beacon, 3 all-round (anchor, deck). */
export interface ShipGlow {
  pos: THREE.Vector3;
  color: readonly [number, number, number];
  kind: 0 | 1 | 2 | 3;
  size: number;
  phase: number;
  dir: THREE.Vector3;
}

const GLOW_VERT = /* glsl */ `
attribute vec2 aCorner;
attribute vec4 aKind;
attribute vec3 aDir;
attribute vec3 color;
uniform vec4 uOn;
uniform float uTime;
uniform float uNight;
uniform vec4 uHHaze;
${FAR_SQUASH_PARS}
varying vec2 vUv;
varying vec3 vCol;
varying float vA;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  float kind = aKind.x;
  float t = uTime + aKind.z;
  float night = clamp(uNight, 0.0, 1.0);
  float on = kind < 0.5 ? uOn.x : (kind < 1.5 ? uOn.y : (kind < 2.5 ? uOn.z : uOn.w));
  float inten = 1.0;
  float dayK = 0.0;
  if (kind > 0.5 && kind < 1.5) {
    float ph = mod(t, 1.4);
    inten = step(ph, 0.06);
    dayK = 0.8;
  } else if (kind > 1.5 && kind < 2.5) {
    float ph = mod(t, 2.0);
    inten = 0.15 + 0.85 * smoothstep(0.0, 0.25, ph) * (1.0 - smoothstep(0.7, 1.1, ph));
    dayK = 0.35;
  }
  vec3 vdir = normalize(-mv.xyz);
  if (kind < 0.5) {
    vec3 d = normalize(normalMatrix * aDir);
    inten *= smoothstep(-0.05, 0.3, dot(d, vdir));
  }
  float dist = max(-mv.z, 0.01);
  float size = max(aKind.y * mix(0.8, 1.3, night), dist * mix(0.0022, 0.0042, night));
  vA = on * inten * mix(dayK, 1.6, smoothstep(0.08, 0.45, night));
  mv.xy += aCorner * size;
  if (uHHaze.w > 0.5) mv = farSquash(mv);
  gl_Position = vA < 0.002 ? vec4(2.0, 2.0, 2.0, 1.0) : projectionMatrix * mv;
  vUv = aCorner;
  vCol = color;
}
`;

const GLOW_FRAG = /* glsl */ `
varying vec2 vUv;
varying vec3 vCol;
varying float vA;
void main() {
  float r2 = dot(vUv, vUv);
  if (r2 > 1.0) discard;
  float core = exp(-r2 * 26.0);
  float halo = exp(-r2 * 5.0) * 0.5;
  vec3 c = vCol * (halo + core * 1.6) + vec3(core * 0.8);
  gl_FragColor = vec4(c * vA, 1.0);
}
`;

export interface ShipGlowMaterial {
  mat: THREE.ShaderMaterial;
  uOn: { value: THREE.Vector4 };
}

export function createShipGlowMaterial(): ShipGlowMaterial {
  const uOn = { value: new THREE.Vector4(1, 1, 1, 1) };
  const mat = new THREE.ShaderMaterial({
    uniforms: { uOn, uTime: GLOBAL_UNIFORMS.uTime, uNight: GLOBAL_UNIFORMS.uNight, uTSquash: HORIZON_UNIFORMS.uTSquash, uHHaze: HORIZON_UNIFORMS.uHHaze },
    vertexShader: GLOW_VERT,
    fragmentShader: GLOW_FRAG,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
  });
  mat.name = 'ships.glow';
  return { mat, uOn };
}

/** Billboard quads for a list of lights (root space). */
export function buildShipGlowGeometry(lights: readonly ShipGlow[]): THREE.BufferGeometry {
  const n = lights.length;
  const pos = new Float32Array(n * 12);
  const corner = new Float32Array(n * 8);
  const kind = new Float32Array(n * 16);
  const dir = new Float32Array(n * 12);
  const col = new Float32Array(n * 12);
  const idx: number[] = [];
  const C = [-1, -1, 1, -1, 1, 1, -1, 1];
  for (let i = 0; i < n; i++) {
    const l = lights[i];
    for (let k = 0; k < 4; k++) {
      const v = i * 4 + k;
      pos.set([l.pos.x, l.pos.y, l.pos.z], v * 3);
      corner.set([C[k * 2], C[k * 2 + 1]], v * 2);
      kind.set([l.kind, l.size, l.phase, 0], v * 4);
      dir.set([l.dir.x, l.dir.y, l.dir.z], v * 3);
      col.set([l.color[0], l.color[1], l.color[2]], v * 3);
    }
    const b = i * 4;
    idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('aCorner', new THREE.BufferAttribute(corner, 2));
  g.setAttribute('aKind', new THREE.BufferAttribute(kind, 4));
  g.setAttribute('aDir', new THREE.BufferAttribute(dir, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setIndex(idx);
  g.computeBoundingSphere();
  if (g.boundingSphere) g.boundingSphere.radius += 4;
  return g;
}

// ─────────────────────────────── wakes ───────────────────────────────

const WAKE_VERT = /* glsl */ `
attribute vec2 aUv;
attribute vec4 iWake; // x speed 0..1, y length (m), z phase, w = stern half-width / end half-width
uniform vec4 uHHaze;
${FAR_SQUASH_PARS}
varying vec2 vUv;
varying vec4 vW;
varying float vD;
void main() {
  vec3 p = position;
  p.x *= mix(iWake.w, 1.0, sqrt(clamp(-p.z, 0.0, 1.0)));
  vec4 wp = modelMatrix * instanceMatrix * vec4(p, 1.0);
  vec4 mv = viewMatrix * wp;
  vD = length(mv.xyz);
  if (uHHaze.w > 0.5) mv = farSquash(mv);
  gl_Position = projectionMatrix * mv;
  vUv = aUv;
  vW = iWake;
}
`;

const WAKE_FRAG = /* glsl */ `
uniform float uTime;
uniform float uNight;
varying vec2 vUv;
varying vec4 vW;
varying float vD;
float wkHash(vec2 p) { return fract(sin(dot(p, vec2(41.3, 289.1))) * 43758.5453); }
float wkNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(wkHash(i), wkHash(i + vec2(1.0, 0.0)), f.x), mix(wkHash(i + vec2(0.0, 1.0)), wkHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  // vUv.x = across (-1 port arm … 1 starboard arm, 0 = centre), vUv.y = 0 at the stern … 1 at the wake's end
  float along = vUv.y;
  float sp = vW.x;
  if (sp < 0.02) discard;
  float L = vW.y;
  float s = along * L;
  // Kelvin arms: bright edges, a churned centre strip (prop wash) narrowing with distance
  float edge = smoothstep(0.62, 0.97, abs(vUv.x)) * (1.0 - smoothstep(0.97, 1.0, abs(vUv.x)));
  float wash = 1.0 - smoothstep(0.0, mix(0.22, 0.08, along), abs(vUv.x));
  float n = wkNoise(vec2(vUv.x * 9.0, s * 0.11 - uTime * 0.6 + vW.z)) * 0.6 + wkNoise(vec2(vUv.x * 23.0, s * 0.37 - uTime * 1.3)) * 0.4;
  float foam = max(edge * (0.55 + 0.45 * n), wash * (0.35 + 0.75 * n) * (1.0 - along * 0.6));
  float fade = (1.0 - smoothstep(0.35, 1.0, along)) * smoothstep(0.0, 0.03, along);
  float a = foam * fade * sp * (1.0 - smoothstep(9000.0, 16000.0, vD));
  if (a < 0.01) discard;
  vec3 col = mix(vec3(0.92, 0.97, 1.0), vec3(0.32, 0.38, 0.46), smoothstep(0.3, 0.9, uNight));
  gl_FragColor = vec4(col, a * 0.85);
}
`;

export function createWakeMaterial(): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: { uTime: GLOBAL_UNIFORMS.uTime, uNight: GLOBAL_UNIFORMS.uNight, uTSquash: HORIZON_UNIFORMS.uTSquash, uHHaze: HORIZON_UNIFORMS.uHHaze },
    vertexShader: WAKE_VERT,
    fragmentShader: WAKE_FRAG,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  mat.name = 'ships.wake';
  return mat;
}

/**
 * Unit wake: from the stern (z 0) back to z −1, x ∈ [−1, 1] (the instance scales x by the end half-width, z by the
 * length; the vertex shader narrows it to the beam at the stern: the Kelvin V).
 */
export function buildWakeGeometry(): THREE.BufferGeometry {
  const rows = 14;
  const cols = 6;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  for (let r = 0; r <= rows; r++) {
    const t = r / rows;
    const along = t * t;
    for (let c = 0; c <= cols; c++) {
      const u = (c / cols) * 2 - 1;
      pos.push(u, 0, -along);
      uv.push(u, along);
    }
  }
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * (cols + 1) + c;
      const b = a + 1;
      const d = a + cols + 1;
      const e = d + 1;
      idx.push(a, b, d, b, e, d); // faces +Y
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aUv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}
