import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../../core/uniforms';

/**
 * V01 · ONE material for every generated vehicle (all defs, all LODs, wheels, detached parts).
 * Geometry attribute aVeh = (paintMask, part bit, quirk mask). Per-instance attributes:
 *  - instanceColor: paint (where paintMask == 1)
 *  - aState (vec4): x char 0..1 · y glass 0 intact / 1 cracked / 2 shattered / 3 crushed flat (V05) · z lights (low byte, LIGHT bits)
 *    + 256 × quirks (QUIRK bits) + 65536 × paint finish (S04-b: FINISH codes, 0 stock) · w part hide mask (bit per part; NEGATIVE = show ONLY those parts → a detached door
 *    is another instance of the SAME mesh)
 *  - aDentP (vec4): 4 packed dent centres (model space, 8 bits per axis over ±8 m) · aDentS (vec4): their depths (m)
 * Lamp lenses (0.25) glow with the head / brake bits and at night; beacon lenses (0.15) flash red/blue/amber.
 */

const VERT_PARS = /* glsl */ `
attribute vec3 aVeh;
#ifdef USE_INSTANCING
attribute vec4 aState;
attribute vec4 aDentP;
attribute vec4 aDentS;
#endif
uniform float fNight;
uniform float fTime;
varying float vPM;
varying float vChar;
varying float vGlass;
varying float vFin;
varying vec3 vFEmit;
varying vec3 vLP;
varying vec3 vLN;
float fleetBit(float v, float bit) { return mod(floor(v / bit + 0.001), 2.0); }
vec3 fleetUnpack(float p) {
  float z = floor(p / 65536.0 + 0.0001);
  float r = p - z * 65536.0;
  float y = floor(r / 256.0 + 0.0001);
  float x = r - y * 256.0;
  return vec3(x, y, z) * (16.0 / 255.0) - 8.0;
}
vec3 fleetDent(vec3 pos, float packed, float depth) {
  if (depth < 0.001) return vec3(0.0);
  vec3 dp = fleetUnpack(packed);
  float d = distance(pos, dp);
  float f = 1.0 - smoothstep(0.0, 0.95, d);
  if (f <= 0.0) return vec3(0.0);
  vec3 dir = normalize(vec3(0.0, 0.75, 0.0) - dp + vec3(0.0, 0.0001, 0.0));
  float crinkle = 0.65 + 0.7 * fract(sin(dot(floor(pos * 9.0), vec3(12.9898, 78.233, 37.719))) * 43758.5453);
  return dir * depth * f * f * crinkle;
}
`;

const VERT_HIDE = /* glsl */ `
#ifdef USE_INSTANCING
{
  float fBit = exp2(floor(aVeh.y + 0.5));
  float fHide = aState.w;
  float fHidden = fHide >= 0.0 ? fleetBit(fHide, fBit) : 1.0 - fleetBit(-fHide, fBit);
  if (aVeh.z > 0.5) {
    int qi = int(floor(aState.z / 256.0 + 0.001));
    if ((qi & int(aVeh.z + 0.5)) == 0) fHidden = 1.0;
  }
  if (aState.y > 1.5 && abs(aVeh.y - 12.0) < 0.5) fHidden = 1.0;
  if (fHidden > 0.5) {
    transformed = vec3(0.0);
  } else {
    transformed += fleetDent(position, aDentP.x, aDentS.x) + fleetDent(position, aDentP.y, aDentS.y)
      + fleetDent(position, aDentP.z, aDentS.z) + fleetDent(position, aDentP.w, aDentS.w);
    // V05 crushed (aState.y 3, a monster truck rolled over it): flattened to 35 % above the sills, bulging out
    if (aState.y > 2.5 && transformed.y > 0.3) {
      transformed.y = 0.3 + (transformed.y - 0.3) * 0.35;
      transformed.xz *= 1.06;
    }
  }
}
#endif
`;

const VERT_COLOR = /* glsl */ `
vPM = aVeh.x;
vLP = position;
vLN = normal;
{
  float lights = 0.0;
  float quirks = 0.0;
  vChar = 0.0;
  vGlass = 0.0;
  vFin = 0.0;
  #ifdef USE_INSTANCING
    vChar = aState.x;
    vGlass = aState.y;
    lights = mod(floor(aState.z + 0.5), 256.0);
    quirks = mod(floor(aState.z / 256.0 + 0.001), 256.0);
    vFin = floor(aState.z / 65536.0 + 0.001);
  #endif
  vec3 paint = vec3(1.0);
  #ifdef USE_INSTANCING_COLOR
    paint = instanceColor.rgb;
  #endif
  // S04-b chrome: the paint becomes a tinted mirror (metal reflects its diffuse colour)
  if (vFin > 4.5) paint = mix(paint, vec3(0.96), 0.6);
  // personality: a mismatched (primer / junkyard red) right front door
  if (abs(aVeh.y - 6.0) < 0.5 && fleetBit(quirks, 8.0) > 0.5) {
    paint = mix(vec3(0.42, 0.44, 0.46), vec3(0.55, 0.1, 0.08), step(0.5, fract(paint.r * 13.7 + paint.g * 7.1)));
  }
  float isPaint = step(0.75, aVeh.x);
  float isGlass = step(0.375, aVeh.x) * (1.0 - isPaint);
  float isLamp = step(0.2, aVeh.x) * (1.0 - step(0.375, aVeh.x));
  float isBeacon = step(0.1, aVeh.x) * (1.0 - step(0.2, aVeh.x));
  vec3 c = color.rgb;
  c = mix(c, paint * color.rgb, isPaint);
  c = mix(c, vec3(0.03, 0.04, 0.05), isGlass);
  float head = fleetBit(lights, 1.0);
  float brake = fleetBit(lights, 2.0);
  float rev = fleetBit(lights, 4.0);
  float beacon = fleetBit(lights, 8.0);
  float rear = step(color.g * 1.8 + 0.05, color.r);
  float blue = step(color.r + 0.2, color.b);
  float frontOn = head * (0.35 + fNight * 2.3) + rev * (1.0 - rear) * 0.0;
  float rearOn = head * (0.25 + fNight * 1.2) + brake * (1.7 + fNight * 1.1);
  vFEmit = isLamp * color.rgb * (fNight * 0.1 + mix(frontOn, rearOn, rear));
  float ph = fract(fTime * 2.3 + blue * 0.5);
  vFEmit += isBeacon * color.rgb * (0.15 + beacon * step(0.5, ph) * (2.4 + fNight * 2.0));
  c *= 1.0 - 0.86 * vChar;
  #ifdef USE_COLOR
    vColor.rgb = c;
  #endif
}
`;

const FRAG_PARS = /* glsl */ `
varying float vPM;
varying float vChar;
varying float vGlass;
varying float vFin;
varying vec3 vFEmit;
varying vec3 vLP;
varying vec3 vLN;
// S04-b paint finish (FINISH codes): stock · gloss · metallic · matte · pearl · chrome
const float FIN_R[6] = float[6](0.3, 0.1, 0.24, 0.84, 0.16, 0.04);
const float FIN_M[6] = float[6](0.32, 0.1, 0.78, 0.0, 0.42, 1.0);
`;

const FRAG_GLASS = /* glsl */ `
if (vPM > 0.375 && vPM < 0.75 && vGlass > 0.5) {
  vec3 an = abs(vLN);
  vec2 q = an.x > an.y && an.x > an.z ? vLP.yz : (an.y > an.z ? vLP.xz : vLP.xy);
  q *= 11.0;
  vec2 cell = floor(q);
  vec2 f = fract(q);
  float h = fract(sin(dot(cell, vec2(12.9898, 78.233))) * 43758.5453);
  float e = min(min(f.x, 1.0 - f.x), min(f.y, 1.0 - f.y));
  diffuseColor.rgb = mix(vec3(0.38, 0.44, 0.5), vec3(0.76, 0.82, 0.86), h) * (e < 0.07 ? 0.4 : 1.0);
}
#ifndef FLAT_SHADED
// S04-b pearl: the colour slides toward its neighbour hue at grazing angles
if (vPM > 0.75 && vFin > 3.5 && vFin < 4.5) {
  float fr = 1.0 - abs(dot(normalize(vViewPosition), normalize(vNormal)));
  diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb.brg * 0.75 + 0.2, fr * fr * 0.6);
}
#endif
`;

const FRAG_FINISH = /* glsl */ `
int fFi = int(clamp(vFin, 0.0, 5.0) + 0.5);
`;

type Shader = THREE.WebGLProgramParametersWithUniforms;
const after = (src: string, chunk: string, code: string) => src.replace(`#include <${chunk}>`, `#include <${chunk}>\n${code}`);

export function createFleetMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.2 });
  mat.name = 'fleet';
  mat.onBeforeCompile = (shader: Shader) => {
    shader.uniforms.fNight = GLOBAL_UNIFORMS.uNight;
    shader.uniforms.fTime = GLOBAL_UNIFORMS.uTime;
    let vs = after(shader.vertexShader, 'common', VERT_PARS);
    vs = after(vs, 'begin_vertex', VERT_HIDE);
    vs = after(vs, 'color_vertex', VERT_COLOR);
    shader.vertexShader = vs;
    let fs = after(shader.fragmentShader, 'common', FRAG_PARS);
    fs = after(fs, 'color_fragment', FRAG_GLASS);
    fs = after(fs, 'roughnessmap_fragment', FRAG_FINISH + 'roughnessFactor = vPM > 0.75 ? mix(FIN_R[fFi], 0.9, vChar) : (vPM > 0.375 ? (vGlass > 0.5 ? 0.5 : 0.04) : (vPM > 0.1 ? 0.14 : mix(0.62, 0.95, vChar)));');
    fs = after(fs, 'metalnessmap_fragment', 'metalnessFactor = vPM > 0.75 ? FIN_M[fFi] * (1.0 - vChar) : (vPM > 0.1 ? 0.0 : 0.08);');
    fs = after(fs, 'emissivemap_fragment', 'totalEmissiveRadiance += vFEmit;');
    shader.fragmentShader = fs;
  };
  mat.customProgramCacheKey = () => 'gca-fleet-v2';
  return mat;
}

/** Shadow depth twin: same part hiding + dents, so detached doors and shattered glass cast no ghost shadows. */
export function createFleetDepthMaterial(): THREE.MeshDepthMaterial {
  const mat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  mat.name = 'fleetDepth';
  mat.onBeforeCompile = (shader: Shader) => {
    let vs = after(shader.vertexShader, 'common', VERT_PARS);
    vs = after(vs, 'begin_vertex', VERT_HIDE);
    shader.vertexShader = vs;
    shader.uniforms.fNight = GLOBAL_UNIFORMS.uNight;
    shader.uniforms.fTime = GLOBAL_UNIFORMS.uTime;
  };
  mat.customProgramCacheKey = () => 'gca-fleet-depth-v2';
  return mat;
}

/** Pack a model-space dent centre (±8 m per axis, 8 bits each) into one float. */
export function packDent(x: number, y: number, z: number): number {
  const q = (v: number) => Math.max(0, Math.min(255, Math.round(((v + 8) / 16) * 255)));
  return q(x) + q(y) * 256 + q(z) * 65536;
}

/** S04-b · Paint finish codes (aState.z / 65536). 0 = the def's stock paint (the pre-S04-b look). */
export const FINISH = { stock: 0, gloss: 1, metallic: 2, matte: 3, pearl: 4, chrome: 5 } as const;
export type FleetFinish = keyof typeof FINISH;
export const FLEET_FINISHES = Object.keys(FINISH) as FleetFinish[];
/** Any finish name (CarBuild's gloss / metallic / matte / pearl / shift too) → code; unknown = stock. */
export function finishCode(f: string | undefined | null): number {
  if (!f) return 0;
  if (f === 'shift') return FINISH.pearl;
  return (FINISH as Record<string, number>)[f] ?? 0;
}
