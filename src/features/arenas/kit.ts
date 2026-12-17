import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { patchChainMaterial } from '../chain/farMaterial';
import { Geo } from '../farms/models';
import { STADIUM, rowDepth, rowTop } from './gen';

/**
 * S06 · Shared render kit for every arena: materials (one program each, per-arena clones share it: same patch code →
 * same program key; only the uniforms differ) and the unit geometries. Solid materials are MeshStandard + vertex
 * colours + W04 far squash / haze (chain's patch: stadiums are seen from kilometres away) + the floodlight term (at
 * night everything inside the bowl is lit by `uFlood`, the share of floodlights still burning).
 *  - stand: instanced; a vertex coloured pure white takes the instance colour (the seat colour of that stand);
 *  - props: batched (towers, heads, ball, goals, cables, scoreboard frame, barriers…); a vertex coloured pure white is a
 *    LAMP: it glows (emissive ∝ its instance colour = the lamp level);
 *  - crowd: one instanced quad per fan, billboarded on Y in the vertex shader, the person drawn analytically in the
 *    fragment shader (head, torso, raised arms), seated / standing / cheering / the wave / panic jitter; each fan rides
 *    its stand section through a matrix texture (a section that topples carries its fans);
 *  - glow: additive halos at the floodlight heads + light pools on the ground.
 */

export type Flood = { value: number };

type Patch = (shader: THREE.WebGLProgramParametersWithUniforms) => void;

function compose(mat: THREE.Material, key: string, fn: Patch): void {
  const prev = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey;
  mat.onBeforeCompile = (shader, renderer) => {
    prev.call(mat, shader, renderer);
    fn(shader);
  };
  mat.customProgramCacheKey = () => {
    let k = '';
    try {
      k = prevKey.call(mat);
    } catch {
      /* default */
    }
    return k + '|' + key;
  };
}

const FLOOD_FRAG = /* glsl */ `
#include <emissivemap_fragment>
totalEmissiveRadiance += diffuseColor.rgb * vec3(0.93, 0.98, 1.06) * uFlood * uNight;
`;

/** The flood term (+ optional seat / lamp masks). Program keys: 'arena-bowl' | 'arena-stand' | 'arena-props'. */
function patchArena(mat: THREE.MeshStandardMaterial, kind: 'bowl' | 'stand' | 'props', flood: Flood): void {
  patchChainMaterial(mat, `arena-${kind}-v1`);
  compose(mat, `arena-flood-${kind}`, (shader) => {
    shader.uniforms.uFlood = flood;
    shader.uniforms.uNight = GLOBAL_UNIFORMS.uNight;
    let vs = shader.vertexShader;
    let fs = shader.fragmentShader;
    fs = fs.replace('#include <common>', '#include <common>\nuniform float uFlood;\n#ifndef ARENA_NIGHT\n#define ARENA_NIGHT\n#endif\n');
    // chain's patch already declares uNight in the fragment; declare it only if missing
    if (!/uniform float uNight;/.test(fs)) fs = fs.replace('#include <common>', '#include <common>\nuniform float uNight;');
    fs = fs.replace('#include <emissivemap_fragment>', FLOOD_FRAG);
    if (kind === 'stand') {
      vs = vs.replace(
        '#include <color_vertex>',
        /* glsl */ `
vColor = vec4(1.0); // T1 hook (HEALTH-923-b): r187's vColor is a vec4 (vec3 assigns failed to compile)
#ifdef USE_COLOR
  vColor.rgb = color.rgb;
#endif
#ifdef USE_INSTANCING_COLOR
  if (min(min(color.r, color.g), color.b) > 0.985) vColor.rgb = instanceColor.rgb;
#endif
`,
      );
    } else if (kind === 'props') {
      vs = vs.replace('#include <common>', '#include <common>\nvarying float vLamp;');
      vs = vs.replace('#include <color_vertex>', '#include <color_vertex>\n#ifdef USE_COLOR\nvLamp = step(0.985, min(min(color.r, color.g), color.b));\n#else\nvLamp = 0.0;\n#endif');
      fs = fs.replace('#include <common>', '#include <common>\nvarying float vLamp;');
      fs = fs.replace(FLOOD_FRAG, FLOOD_FRAG + '\ntotalEmissiveRadiance += diffuseColor.rgb * vLamp * (0.7 + 2.6 * uNight);\n');
    }
    shader.vertexShader = vs;
    shader.fragmentShader = fs;
  });
}

export function makeSolid(kind: 'bowl' | 'stand' | 'props', flood: Flood): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: kind === 'bowl' ? 0.9 : 0.75, metalness: kind === 'props' ? 0.18 : 0.04 });
  mat.name = `arena-${kind}`;
  // bowl + stands: revolved / instanced shells seen from both sides (keep it in the factory: the program key includes it)
  if (kind !== 'props') mat.side = THREE.DoubleSide;
  patchArena(mat, kind, flood);
  return mat;
}

// ─────────────────────────────── crowd cards ───────────────────────────────
export interface CrowdUniforms {
  uTime: { value: number };
  uNight: { value: number };
  uFlood: Flood;
  /** x = wave head angle (rad), y = wave strength 0..1. */
  uWave: { value: THREE.Vector2 };
  uWaveW: { value: number };
  uCheer: { value: number };
  uPanic: { value: number };
  /** Section ride-along matrices: 4 RGBA texels per row (columns of the arena-local delta matrix). */
  uSecTex: { value: THREE.DataTexture };
  uHome: { value: THREE.Color };
  uAway: { value: THREE.Color };
  uCard: { value: THREE.Vector2 };
}

const CROWD_VS = /* glsl */ `
#include <common>
#include <fog_pars_vertex>
attribute vec4 aSeat;   // arena-local seat base (x y z), w = home share 0..1 (which shirts this block wears)
attribute vec4 aInfo;   // x = section row, y = seat angle around the bowl (rad), z = random 0..1, w = row height 0..1
attribute float aVis;   // 1 shown, 0 hidden (ragdolled / gone)
uniform float uTime;
uniform float uNight;
uniform float uFlood;
uniform vec2 uWave;
uniform float uWaveW;
uniform float uCheer;
uniform float uPanic;
uniform sampler2D uSecTex;
uniform vec3 uHome;
uniform vec3 uAway;
uniform vec2 uCard;
varying vec2 vUv;
varying vec2 vSize;
varying vec3 vShirt;
varying vec3 vSkin;
varying vec3 vHair;
varying vec3 vLegs;
varying float vArms;
varying float vLight;

float hsh(float n) { return fract(sin(n * 91.3458) * 47453.5453); }

void main() {
  float r = aInfo.z;
  float row = aInfo.x;
  mat4 sec = mat4(
    texelFetch(uSecTex, ivec2(0, int(row)), 0),
    texelFetch(uSecTex, ivec2(1, int(row)), 0),
    texelFetch(uSecTex, ivec2(2, int(row)), 0),
    texelFetch(uSecTex, ivec2(3, int(row)), 0));
  // the wave: a gaussian of the angular distance to the wave head
  float da = aInfo.y - uWave.x;
  da = mod(da + PI, 2.0 * PI) - PI;
  float wave = uWave.y * exp(-da * da / (uWaveW * uWaveW));
  float cheer = uCheer * (0.55 + 0.45 * sin(uTime * (6.0 + r * 5.0) + r * 31.0));
  float up = clamp(max(wave, max(cheer, uPanic * (0.6 + 0.4 * r))), 0.0, 1.0);
  float bob = sin(uTime * (1.6 + r * 2.2) + r * 40.0) * 0.035;
  float hop = max(wave * 0.35, cheer * 0.42 * max(0.0, sin(uTime * (8.0 + r * 4.0) + r * 17.0)));
  vec3 base = aSeat.xyz + vec3(0.0, bob + hop, 0.0);
  base.x += sin(uTime * 11.0 + r * 90.0) * 0.18 * uPanic;
  base.z += cos(uTime * 9.0 + r * 70.0) * 0.18 * uPanic;
  vec4 wb = sec * vec4(base, 1.0);
  vec4 world = modelMatrix * wb;
  vec3 toCam = cameraPosition - world.xyz;
  toCam.y = 0.0;
  float tl = max(length(toCam), 1e-3);
  vec3 right = vec3(toCam.z, 0.0, -toCam.x) / tl;
  float h = mix(1.0, 1.62, up);
  vec2 size = uCard * vec2(1.0, h) * aVis * step(0.001, sec[1][1] * sec[1][1] + sec[0][0] * sec[0][0]);
  // far fans grow a little (they stay readable as a crowd from the blimp shot)
  float grow = 1.0 + clamp((tl - 120.0) / 900.0, 0.0, 1.0) * 0.6;
  vSize = max(size, vec2(1e-4));
  size *= grow;
  vec3 wp = world.xyz + right * (position.x * size.x) + vec3(0.0, position.y * size.y, 0.0);
  vec4 mvPosition = viewMatrix * vec4(wp, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  vUv = vec2(position.x, position.y);
  vArms = smoothstep(0.35, 0.85, max(wave, cheer));
  // looks: shirt from the team share (home / away / neutral pastel), skin + hair from the seed
  float t = hsh(r * 13.1 + 1.7);
  vec3 pastel = vec3(0.55 + 0.45 * hsh(r + 3.1), 0.55 + 0.45 * hsh(r + 5.3), 0.55 + 0.45 * hsh(r + 7.7));
  vShirt = t < aSeat.w ? uHome : (t < aSeat.w + (1.0 - aSeat.w) * 0.8 ? uAway : pastel);
  vShirt *= 0.82 + 0.3 * hsh(r + 9.9);
  float sk = hsh(r + 2.2);
  vSkin = mix(vec3(0.98, 0.78, 0.62), vec3(0.36, 0.22, 0.14), sk * sk);
  vHair = mix(vec3(0.05, 0.04, 0.035), vec3(0.62, 0.46, 0.25), hsh(r + 4.4) * hsh(r + 6.6));
  vLegs = mix(vec3(0.16, 0.2, 0.32), vec3(0.42, 0.4, 0.36), hsh(r + 8.8));
  float sun = 1.0 - uNight * 0.86;
  vLight = sun * (0.78 + 0.22 * aInfo.w) + uFlood * uNight * 1.05;
  #include <fog_vertex>
}
`;

const CROWD_FS = /* glsl */ `
#include <common>
#include <fog_pars_fragment>
varying vec2 vUv;
varying vec2 vSize;
varying vec3 vShirt;
varying vec3 vSkin;
varying vec3 vHair;
varying vec3 vLegs;
varying float vArms;
varying float vLight;

void main() {
  // the person in metres, origin at the bottom centre of the card: seated (1.1 m card) or standing (1.8 m, legs)
  vec2 p = vec2(vUv.x * vSize.x, vUv.y * vSize.y);
  float H = vSize.y;
  float ax = abs(p.x);
  vec2 hd = p - vec2(0.0, H - 0.16);
  vec3 col;
  if (dot(hd, hd) < 0.0144) {
    col = hd.y > 0.035 ? vHair : vSkin;
  } else if (p.y > H - 0.9 && p.y < H - 0.29 && ax < 0.21 - max(0.0, p.y - (H - 0.38)) * 0.9) {
    col = vShirt;
  } else if (vArms > 0.01 && ax > 0.17 && ax < 0.27 && p.y > H - 0.42 && p.y < H - 0.42 + 0.4 * vArms) {
    col = p.y > H - 0.5 + 0.4 * vArms ? vSkin : vShirt;
  } else if (H > 1.3 && p.y < H - 0.9 && ax > 0.025 && ax < 0.17) {
    col = vLegs;
  } else {
    discard;
  }
  gl_FragColor = vec4(col * vLight, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}
`;

/** Identity rows for `rows` sections (RGBA32F, 4 × rows). */
export function makeSectionTexture(rows: number): THREE.DataTexture {
  const data = new Float32Array(rows * 16);
  for (let r = 0; r < rows; r++) {
    const o = r * 16;
    data[o] = 1;
    data[o + 5] = 1;
    data[o + 10] = 1;
    data[o + 15] = 1;
  }
  const tex = new THREE.DataTexture(data, 4, rows, THREE.RGBAFormat, THREE.FloatType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

/** Write a section's delta matrix (column-major) into its row. */
export function writeSection(tex: THREE.DataTexture, row: number, m: THREE.Matrix4 | null): void {
  const d = tex.image.data as Float32Array;
  const o = row * 16;
  if (o + 16 > d.length) return;
  if (!m) d.fill(0, o, o + 16);
  else for (let k = 0; k < 16; k++) d[o + k] = m.elements[k];
  tex.needsUpdate = true;
}

export function makeCrowdMaterial(u: CrowdUniforms): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog]) as Record<string, THREE.IUniform>,
    vertexShader: CROWD_VS,
    fragmentShader: CROWD_FS,
    fog: true,
    side: THREE.DoubleSide,
  });
  // the shared / per-arena uniform objects (merge() cloned the fog ones; ours are referenced)
  Object.assign(mat.uniforms, u);
  mat.name = 'arena-crowd';
  return mat;
}

export function crowdUniforms(flood: Flood, rows: number): CrowdUniforms {
  return {
    uTime: GLOBAL_UNIFORMS.uTime,
    uNight: GLOBAL_UNIFORMS.uNight,
    uFlood: flood,
    uWave: { value: new THREE.Vector2(0, 0) },
    uWaveW: { value: 0.32 },
    uCheer: { value: 0 },
    uPanic: { value: 0 },
    uSecTex: { value: makeSectionTexture(rows) },
    uHome: { value: new THREE.Color(0xff7a6b) },
    uAway: { value: new THREE.Color(0x5cc8d6) },
    uCard: { value: new THREE.Vector2(0.78, 1.12) },
  };
}

let cardGeo: THREE.InstancedBufferGeometry | null = null;
/** The card quad: x ∈ [-0.5, 0.5], y ∈ [0, 1] (the billboard happens in the shader). */
export function crowdGeometry(count: number): THREE.InstancedBufferGeometry {
  if (!cardGeo) {
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, 0, 0.5, 0, 0, 0.5, 1, 0, -0.5, 1, 0], 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    cardGeo = g;
  }
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', cardGeo.getAttribute('position'));
  g.setIndex(cardGeo.getIndex());
  g.instanceCount = count;
  return g;
}

// ─────────────────────────────── glow (halos + light pools) ───────────────────────────────
const GLOW_VS = /* glsl */ `
#include <common>
attribute vec4 aG;    // arena-local centre xyz, w = size (m)
attribute vec4 aG2;   // rgb colour, w = kind (0 halo billboard, 1 ground pool, 2 spark dot)
attribute float aLvl; // level 0..n
uniform float uNight;
varying vec2 vQ;
varying vec3 vC;
void main() {
  vec4 c = modelMatrix * vec4(aG.xyz, 1.0);
  vec3 wp;
  float lvl = aLvl * (aG2.w > 0.5 && aG2.w < 1.5 ? uNight : 0.28 + 0.72 * uNight);
  if (aG2.w > 0.5 && aG2.w < 1.5) {
    wp = c.xyz + vec3(position.x * aG.w, 0.0, position.y * aG.w);
  } else {
    vec3 toCam = cameraPosition - c.xyz;
    float d = max(length(toCam), 1e-3);
    vec3 f = toCam / d;
    vec3 r = normalize(cross(vec3(0.0, 1.0, 0.0), f) + vec3(1e-4, 0.0, 0.0));
    vec3 u = cross(f, r);
    // halos never shrink below a few pixels (the heads read from kilometres away)
    float s = max(aG.w, d * 0.012);
    wp = c.xyz + (r * position.x + u * position.y) * s + f * min(6.0, d * 0.2);
  }
  vQ = position.xy * 2.0;
  vC = aG2.rgb * lvl;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`;
const GLOW_FS = /* glsl */ `
varying vec2 vQ;
varying vec3 vC;
void main() {
  float r2 = dot(vQ, vQ);
  if (r2 > 1.0) discard;
  float a = (1.0 - r2);
  a *= a;
  gl_FragColor = vec4(vC * a, 1.0);
}
`;

let glowMat: THREE.ShaderMaterial | null = null;
export function glowMaterial(): THREE.ShaderMaterial {
  if (glowMat) return glowMat;
  glowMat = new THREE.ShaderMaterial({
    uniforms: { uNight: GLOBAL_UNIFORMS.uNight },
    vertexShader: GLOW_VS,
    fragmentShader: GLOW_FS,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
    side: THREE.DoubleSide,
  });
  glowMat.name = 'arena-glow';
  return glowMat;
}

let glowQuad: THREE.BufferGeometry | null = null;
export function glowGeometry(cap: number): THREE.InstancedBufferGeometry {
  if (!glowQuad) {
    const q = new THREE.BufferGeometry();
    q.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3));
    q.setIndex([0, 1, 2, 0, 2, 3]);
    glowQuad = q;
  }
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', glowQuad.getAttribute('position'));
  g.setIndex(glowQuad.getIndex());
  g.setAttribute('aG', new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4));
  g.setAttribute('aG2', new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4));
  const lvl = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1);
  lvl.setUsage(THREE.DynamicDrawUsage);
  g.setAttribute('aLvl', lvl);
  g.instanceCount = 0;
  return g;
}

// ─────────────────────────────── unit geometries ───────────────────────────────
export const PAL = {
  concrete: 0xd9d2c5,
  concreteDark: 0xb9b2a6,
  facade: 0xf3e6d0,
  facadeBand: 0x9ec7d8,
  roof: 0xf4f1ea,
  roofUnder: 0xc9c4bb,
  seat: 0xffffff, // pure white = the stand's seat colour (instance colour)
  lamp: 0xffffff, // pure white on props = a lamp (emissive)
  steel: 0xc6cbd2,
  steelDark: 0x8d939c,
  grassA: 0x4f9a5a,
  grassB: 0x5dab66,
  line: 0xf4f2ea,
  apron: 0x3f7f4a,
  plaza: 0xd9d2c5,
  plazaDark: 0xc7bfb0,
  board: 0x2a2d35,
  ball: 0xf2f0ea,
  asphalt: 0x4a4d57,
  kerbR: 0xd9534f,
  kerbW: 0xf2f0ea,
  gravel: 0xe0cfa8,
  dirt: 0x9a7552,
  tyre: 0x2a2a2e,
  armco: 0xbfc4cb,
};

/**
 * One stand section, unit width along X (x ∈ [-0.5, 0.5]), the pitch side at z = 0, rising toward +z: front wall,
 * a walkway, 28 rows (risers in the seat colour, concrete treads), the back wall / outer facade with window bands,
 * and a roof canopy cantilevered over the rows. Origin = front-bottom-centre.
 */
export function standSectionGeometry(): THREE.BufferGeometry {
  const S = STADIUM;
  const g = new Geo();
  const x0 = -0.5, x1 = 0.5;
  // front wall (facing −z, the pitch)
  g.rectZ(x1, 0, x0, S.wallH, 0, PAL.concrete, -1);
  // walkway
  g.quad([x0, S.wallH, 0], [x0, S.wallH, S.walk], [x1, S.wallH, S.walk], [x1, S.wallH, 0], PAL.concreteDark);
  for (let r = 0; r < S.rows; r++) {
    const z0 = S.walk + S.rowD * r, z1 = z0 + S.rowD;
    const y0 = S.wallH + S.rowH * r, y1 = y0 + S.rowH;
    // riser (faces −z): the seat backs = the seat colour
    g.quad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], PAL.seat);
    // tread (faces +y)
    g.quad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], r % 2 ? PAL.concrete : PAL.concreteDark);
  }
  const zTop = S.walk + S.rowD * S.rows;
  const yTop = S.wallH + S.rowH * S.rows;
  // parapet + back wall top
  g.quad([x1, yTop, zTop], [x0, yTop, zTop], [x0, S.backH, zTop], [x1, S.backH, zTop], PAL.concrete);
  g.quad([x0, S.backH, zTop], [x0, S.backH, S.depth], [x1, S.backH, S.depth], [x1, S.backH, zTop], PAL.concreteDark);
  // outer facade (faces +z): pastel with two glazed bands
  const bands = [[0, 3.5, PAL.facade], [3.5, 5.2, PAL.facadeBand], [5.2, 13, PAL.facade], [13, 14.6, PAL.facadeBand], [14.6, 23, PAL.facade], [23, 24.6, PAL.facadeBand], [24.6, S.backH, PAL.facade]] as const;
  for (const [a, b, c] of bands) g.rectZ(x0, a, x1, b, S.depth, c, 1);
  // underside / sides: the side faces as one strip per row (a solid block, open sections show it)
  const side = (x: number, dir: number) => {
    const col = PAL.concreteDark;
    const strip = (za: number, zb: number, ya: number) => {
      if (dir > 0) g.quad([x, 0, zb], [x, 0, za], [x, ya, za], [x, ya, zb], col);
      else g.quad([x, 0, za], [x, 0, zb], [x, ya, zb], [x, ya, za], col);
    };
    strip(0, S.walk, S.wallH);
    for (let r = 0; r < S.rows; r++) strip(S.walk + S.rowD * r, S.walk + S.rowD * (r + 1), S.wallH + S.rowH * (r + 1));
    strip(zTop, S.depth, S.backH);
  };
  side(x1, 1);
  side(x0, -1);
  // roof canopy: a slab from the back over the rows (underside darker), with a fascia
  const ry = S.roofY, rt = S.roofT, rf = S.roofFrom;
  g.quad([x0, ry + rt, rf], [x0, ry + rt, S.depth + 1], [x1, ry + rt, S.depth + 1], [x1, ry + rt, rf], PAL.roof);
  g.quad([x0, ry, S.depth + 1], [x0, ry, rf], [x1, ry, rf], [x1, ry, S.depth + 1], PAL.roofUnder);
  g.rectZ(x1, ry, x0, ry + rt, rf, PAL.facadeBand, -1);
  g.rectZ(x0, ry, x1, ry + rt, S.depth + 1, PAL.roof, 1);
  // two roof posts at the back (x = ±0.45)
  g.box(-0.48, S.backH, S.depth - 1.2, -0.42, ry, S.depth - 0.6, PAL.steel);
  return g.build();
}

/** A floodlight mast segment (tapered square lattice look), height h, base half width w0 → top w1. Origin = centre. */
export function mastGeometry(h: number, w0: number, w1: number): THREE.BufferGeometry {
  const g = new Geo();
  const y0 = -h / 2, y1 = h / 2;
  const P = (sx: number, sz: number, top: boolean) => [sx * (top ? w1 : w0), top ? y1 : y0, sz * (top ? w1 : w0)];
  const faces: [number, number, number, number][] = [[1, 1, 1, -1], [1, -1, -1, -1], [-1, -1, -1, 1], [-1, 1, 1, 1]];
  for (const [ax, az, bx, bz] of faces) g.quad(P(ax, az, false), P(bx, bz, false), P(bx, bz, true), P(ax, az, true), PAL.steel);
  // cross bracing look: darker diagonal bands
  for (let k = 0; k < 3; k++) {
    const t0 = k / 3, t1 = t0 + 0.06;
    const ya = y0 + h * t0, yb = y0 + h * t1;
    const wa = w0 + (w1 - w0) * t0 + 0.04, wb = w0 + (w1 - w0) * t1 + 0.04;
    g.quad([wa, ya, wa], [wa, ya, -wa], [wb, yb, -wb], [wb, yb, wb], PAL.steelDark);
    g.quad([-wa, ya, -wa], [-wa, ya, wa], [-wb, yb, wb], [-wb, yb, -wb], PAL.steelDark);
    g.quad([-wa, ya, wa], [wa, ya, wa], [wb, yb, wb], [-wb, yb, wb], PAL.steelDark);
    g.quad([wa, ya, -wa], [-wa, ya, -wa], [-wb, yb, -wb], [wb, yb, -wb], PAL.steelDark);
  }
  return g.build();
}

/** The floodlight head: a 14 × 7 m lamp bank facing +z (tilted down), lamps pure white (they glow). Origin = centre. */
export function headGeometry(): THREE.BufferGeometry {
  const g = new Geo();
  const W = 7, H = 3.5, T = 0.8;
  g.box(-W, -H, -T, W, H, 0, PAL.steelDark);
  // 6 × 3 lamps on the +z face
  for (let i = 0; i < 6; i++)
    for (let j = 0; j < 3; j++) {
      const cx = -W + (i + 0.5) * ((2 * W) / 6), cy = -H + (j + 0.5) * ((2 * H) / 3);
      g.box(cx - 0.95, cy - 0.85, 0, cx + 0.95, cy + 0.85, 0.25, PAL.lamp);
    }
  // service platform + rail
  g.box(-W, -H - 0.4, -2.2, W, -H - 0.2, 0.3, PAL.steel);
  return g.build();
}

/** Unit box (centre origin) for cables / beams / generic boxes. */
export function unitBox(hex: number): THREE.BufferGeometry {
  const g = new Geo();
  g.box(-0.5, -0.5, -0.5, 0.5, 0.5, 0.5, hex);
  return g.build();
}

/** A low-poly ball (radius 1, scaled by the instance). */
export function ballGeometry(): THREE.BufferGeometry {
  const ico = new THREE.IcosahedronGeometry(1, 1);
  const src = ico.index ? ico.toNonIndexed() : ico;
  const n = src.getAttribute('position').count;
  const col = new Float32Array(n * 3);
  const c = new THREE.Color();
  for (let i = 0; i < n; i++) {
    c.setHex(Math.floor(i / 3) % 5 === 0 ? 0x2a2a2e : PAL.ball);
    col[i * 3] = c.r;
    col[i * 3 + 1] = c.g;
    col[i * 3 + 2] = c.b;
  }
  src.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  src.deleteAttribute('uv');
  return src;
}

/** A goal frame (7.32 × 2.44 m, depth 2 m) opening toward +z. Origin = goal line centre on the ground. */
export function goalGeometry(): THREE.BufferGeometry {
  const g = new Geo();
  const w = 3.66, h = 2.44, d = 2, t = 0.06;
  const C = 0xf0eee8;
  g.box(-w - t, 0, -t, -w + t, h + t, t, C);
  g.box(w - t, 0, -t, w + t, h + t, t, C);
  g.box(-w - t, h - t, -t, w + t, h + t, t, C);
  // net frame (back + roof stays)
  g.box(-w - t / 2, 0, -d - t / 2, -w + t / 2, h * 0.7, -d + t / 2, 0xd8d6d0);
  g.box(w - t / 2, 0, -d - t / 2, w + t / 2, h * 0.7, -d + t / 2, 0xd8d6d0);
  g.box(-w, h * 0.7 - t / 2, -d - t / 2, w, h * 0.7 + t / 2, -d + t / 2, 0xd8d6d0);
  // net panels (thin, light)
  g.quad([w, 0, -d], [-w, 0, -d], [-w, h * 0.7, -d], [w, h * 0.7, -d], 0xe8e6e0, 0.92);
  g.quad([-w, h * 0.7, -d], [-w, h, 0], [w, h, 0], [w, h * 0.7, -d], 0xe8e6e0, 0.95);
  return g.build();
}

/** The scoreboard frame (W × H × T, centre origin); the screens are a separate mesh. */
export function boardGeometry(): THREE.BufferGeometry {
  const g = new Geo();
  const w = STADIUM.boardW / 2 + 0.6, h = STADIUM.boardH / 2 + 0.6, t = STADIUM.boardT / 2;
  g.box(-w, -h, -t, w, h, t, PAL.board);
  // top crown with 4 lamps (pure white: they glow)
  g.box(-w, h, -t * 0.6, w, h + 0.8, t * 0.6, PAL.steelDark);
  for (let k = 0; k < 4; k++) {
    const x = -w + 2 + k * ((2 * w - 4) / 3);
    g.box(x - 0.5, h + 0.8, -0.4, x + 0.5, h + 1.4, 0.4, PAL.lamp);
  }
  return g.build();
}

/** Seat point of a stand row (section-local: x across [-w/2, w/2], depth d, height y). */
export function seatPoint(r: number): { d: number; y: number } {
  return { d: rowDepth(r), y: rowTop(r) };
}
