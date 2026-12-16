import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { createFacadeMaterial } from '../../world/render/materials';
import { HOT_TIME } from './materials';

const NEEDLE = 'vec3 lp = position * scl;';

/**
 * Fracture facade material (D01, used by D01 debris and D02 live buildings): the world's facade shader, but each
 * instance is a PIECE of a parent box. Per-instance attributes on top of the facade's `aStyle aExtra aAccent`
 * (+ instanceColor = wall colour):
 *  - `aPiece.xyz`: where the geometry's origin sits in the parent box frame (x/z centred, y from the parent base).
 *    D01 debris uses a centred unit box (origin = piece centre); D02 uses the world's bottom-anchored unit box
 *    (origin = piece bottom-centre). The instance scale is the piece size.
 *  - `aParent.xyz`: the parent box size (windows, floors and storefronts line up exactly with the intact building).
 *  - `aLook.zw` (optional): hot glow amount + birth time (uTime s), like the debris material.
 * Faces that are NOT on the parent's outer surface shade as bare concrete with dark floor-slab lines.
 * Guarded: if the facade shader no longer contains `vec3 lp = position * scl;`, it returns plain concrete.
 */
export function createFractureFacadeMaterial(): THREE.MeshStandardMaterial {
  const base = createFacadeMaterial();
  const orig = base.onBeforeCompile;
  let ok = false;
  try {
    const probe = {
      vertexShader: THREE.ShaderLib.standard.vertexShader,
      fragmentShader: THREE.ShaderLib.standard.fragmentShader,
      uniforms: {} as Record<string, THREE.IUniform>,
    };
    orig.call(base, probe as unknown as THREE.WebGLProgramParametersWithUniforms, undefined as unknown as THREE.WebGLRenderer);
    ok = probe.vertexShader.includes(NEEDLE) && probe.fragmentShader.includes('float ft = vFace.w;');
  } catch {
    ok = false;
  }
  if (!ok) {
    reportError('[damage] fracture facade: the world facade shader changed (no "vec3 lp = position * scl;"); debris uses plain concrete');
    base.dispose();
    const plain = new THREE.MeshStandardMaterial({ color: 0xa9a39a, roughness: 0.92, metalness: 0 });
    plain.name = 'damage-fracture-fallback';
    return plain;
  }
  base.onBeforeCompile = (shader, renderer) => {
    orig.call(base, shader, renderer);
    applyFracture(shader);
  };
  base.customProgramCacheKey = () => 'damage-fracture-facade-v1';
  base.name = 'damage-fracture-facade';
  return base;
}

/**
 * D02 per-set chunk materials (B27 neon facades…): patch ANY facade-derived material (its vertex shader must contain
 * `vec3 lp = position * scl;` and its fragment `float ft = vFace.w;`, like the world facade) so instances draw a
 * PIECE of a parent box (aPiece / aParent). Mutates and returns `mat` (pass one dedicated to the chunk mesh).
 * Without the needle the material is left as is (chunks then draw their own facade, not aligned).
 */
export function fracturize<T extends THREE.Material>(mat: T, key: string): T {
  const orig = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey?.bind(mat);
  mat.onBeforeCompile = (shader, renderer) => {
    orig.call(mat, shader, renderer);
    if (shader.vertexShader.includes(NEEDLE) && shader.fragmentShader.includes('float ft = vFace.w;')) applyFracture(shader);
  };
  mat.customProgramCacheKey = () => `damage-fracture-${key}|${prevKey ? prevKey() : ''}`;
  return mat;
}

function applyFracture(shader: THREE.WebGLProgramParametersWithUniforms): void {
  {
    shader.uniforms.uDTime = GLOBAL_UNIFORMS.uTime;
    shader.uniforms.uDHot = HOT_TIME;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute vec4 aPiece; attribute vec4 aParent; attribute vec4 aLook;
uniform float uDTime; uniform float uDHot;
varying float vDHeat;`,
      )
      .replace(
        NEEDLE,
        `vec3 lp = position * scl + aPiece.xyz; scl = aParent.xyz;
vDHeat = aLook.z * pow(1.0 - clamp((uDTime - aLook.w) / max(0.1, uDHot), 0.0, 1.0), 1.6);`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vDHeat;')
      .replace(
        '#include <emissivemap_fragment>',
        /* glsl */ `#include <emissivemap_fragment>
{
  // is this fragment on the parent's outer surface? (else: a fracture face → bare concrete + slab lines)
  vec3 hs = vSize * 0.5;
  float eps = 0.035;
  float outer;
  if (ft > 2.5 && ft < 3.5) outer = step(abs(vLocal.z - hs.z), eps);
  else if (ft > 5.5) outer = step(abs(vLocal.z + hs.z), eps);
  else if (ft > 3.5 && ft < 4.5) outer = step(abs(vLocal.x - hs.x), eps);
  else if (ft > 4.5 && ft < 5.5) outer = step(abs(vLocal.x + hs.x), eps);
  else if (ft > 0.5 && ft < 1.5) outer = step(abs(vLocal.y - vSize.y), eps);
  else outer = step(vLocal.y, eps);
  if (outer < 0.5) {
    float n1 = wNoise(vLocal.xz * 2.3 + vLocal.y * 1.7);
    float n2 = wHash13(floor(vLocal * 9.0));
    vec3 conc = vec3(0.6, 0.58, 0.55) * (0.8 + n1 * 0.32 + (n2 - 0.5) * 0.08);
    float rvv = (vLocal.y + baseOff) / floorH;
    float dd = min(fract(rvv), 1.0 - fract(rvv)) * floorH;
    float slab = 1.0 - smoothstep(0.12, 0.32, dd);
    conc = mix(conc, conc * 0.52, slab);
    // soot toward the original wall
    diffuseColor.rgb = conc;
    glassMask = 0.0;
    emis = vec3(0.0);
    roughnessFactor = 0.95;
    metalnessFactor = 0.0;
  }
  float crack = smoothstep(0.4, 0.95, wHash13(floor(vLocal * 2.5)));
  vec3 hotC = mix(vec3(0.9, 0.12, 0.01), vec3(1.0, 0.62, 0.18), clamp(vDHeat * 1.2, 0.0, 1.0));
  totalEmissiveRadiance += hotC * vDHeat * (1.0 + 3.0 * crack) * mix(1.6, 0.7, outer);
  diffuseColor.rgb *= 1.0 - 0.5 * clamp(vDHeat * 1.4, 0.0, 1.0);
}`,
      );
  }
}
