import * as THREE from 'three';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';

/**
 * T2-N17 · clipboard looks. A paste is ONE mesh drawing the clip's merged geometry (clip space, attribute `aChunk` =
 * the scan-grid cell of each vertex, `aCol` = RGBA8 colour + emissive mask) through a per-paste float texture of
 * chunk matrices (4 texels per cell, world LOCAL): broken chunks move on their own bodies and the whole paste stays
 * one draw (+ its shadow). The program is shared by every paste (same onBeforeCompile source + cache key); each
 * paste owns its material instance (its texture, its reveal height). The mesh sits at the origin, `noOriginShift`:
 * the matrices are rewritten from the bodies (and shifted with them).
 */

export interface PasteUniforms {
  uChunks: { value: THREE.DataTexture };
  uReveal: { value: number };
  uScan: { value: number };
  uNight: { value: number };
}

const VERT_DECL = /* glsl */ `
uniform highp sampler2D uChunks;
attribute float aChunk;
attribute vec4 aCol;
varying vec4 vCbCol;
varying float vCbY;
mat4 cbChunk(float i) {
  int x = int(i + 0.5) * 4;
  return mat4(texelFetch(uChunks, ivec2(x, 0), 0), texelFetch(uChunks, ivec2(x + 1, 0), 0),
              texelFetch(uChunks, ivec2(x + 2, 0), 0), texelFetch(uChunks, ivec2(x + 3, 0), 0));
}
`;

const VERT_BEGIN = /* glsl */ `
vec3 transformed = (cbChunk(aChunk) * vec4(position, 1.0)).xyz;
vCbCol = aCol;
vCbY = position.y;
`;

const FRAG_DECL = /* glsl */ `
uniform float uReveal;
uniform float uScan;
uniform float uNight;
varying vec4 vCbCol;
varying float vCbY;
`;

const FRAG_COLOR = /* glsl */ `
if (vCbY > uReveal) discard;
diffuseColor.rgb *= vCbCol.rgb;
`;

const FRAG_EMISSIVE = /* glsl */ `
totalEmissiveRadiance += vCbCol.rgb * vCbCol.a * (0.25 + uNight * 1.8);
totalEmissiveRadiance += vec3(0.35, 0.95, 1.4) * uScan * smoothstep(2.5, 0.0, uReveal - vCbY);
`;

function patchStandard(this: THREE.Material, shader: THREE.WebGLProgramParametersWithUniforms): void {
  const u = this.userData.cb as PasteUniforms;
  shader.uniforms.uChunks = u.uChunks;
  shader.uniforms.uReveal = u.uReveal;
  shader.uniforms.uScan = u.uScan;
  shader.uniforms.uNight = u.uNight;
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', `#include <common>\n${VERT_DECL}`)
    .replace('#include <beginnormal_vertex>', 'vec3 objectNormal = mat3(cbChunk(aChunk)) * normal;')
    .replace('#include <begin_vertex>', VERT_BEGIN);
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', `#include <common>\n${FRAG_DECL}`)
    .replace('#include <color_fragment>', FRAG_COLOR)
    .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${FRAG_EMISSIVE}`);
}

const DEPTH_FRAG_DECL = /* glsl */ `
uniform float uReveal;
varying float vCbY;
`;

function patchDepth(this: THREE.Material, shader: THREE.WebGLProgramParametersWithUniforms): void {
  const u = this.userData.cb as PasteUniforms;
  shader.uniforms.uChunks = u.uChunks;
  shader.uniforms.uReveal = u.uReveal;
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', `#include <common>\n${VERT_DECL}`)
    .replace('#include <begin_vertex>', VERT_BEGIN);
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', `#include <common>\n${DEPTH_FRAG_DECL}`)
    .replace('#include <clipping_planes_fragment>', '#include <clipping_planes_fragment>\nif (vCbY > uReveal) discard;');
}

/** A chunk-matrix texture for `cells` cells (identity matrices). */
export function chunkTexture(cells: number): THREE.DataTexture {
  const n = Math.max(1, cells);
  const data = new Float32Array(n * 16);
  for (let i = 0; i < n; i++) {
    const o = i * 16;
    data[o] = 1;
    data[o + 5] = 1;
    data[o + 10] = 1;
    data[o + 15] = 1;
  }
  const t = new THREE.DataTexture(data, n * 4, 1, THREE.RGBAFormat, THREE.FloatType);
  t.minFilter = THREE.NearestFilter;
  t.magFilter = THREE.NearestFilter;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
}

/** The paste's material pair (colour + shadow depth) around its own uniforms. */
export function pasteMaterials(tex: THREE.DataTexture): { mat: THREE.MeshStandardMaterial; depth: THREE.MeshDepthMaterial; u: PasteUniforms } {
  const u: PasteUniforms = { uChunks: { value: tex }, uReveal: { value: 1e6 }, uScan: { value: 0 }, uNight: GLOBAL_UNIFORMS.uNight };
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.86, metalness: 0.04, flatShading: true });
  mat.userData.cb = u;
  mat.onBeforeCompile = patchStandard;
  mat.customProgramCacheKey = () => 'clipboard.paste.1';
  mat.name = 'clipboard.paste';
  const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  depth.userData.cb = u;
  depth.onBeforeCompile = patchDepth;
  depth.customProgramCacheKey = () => 'clipboard.depth.1';
  depth.name = 'clipboard.depth';
  return { mat, depth, u };
}

// ─────────────────────────────── ghost / hologram ───────────────────────────────
export interface GhostUniforms {
  uAlpha: { value: number };
  uTint: { value: THREE.Color };
  uTime: { value: number };
}

/** Additive hologram of a clip (position + aCol, ordinary model matrix): the paste preview and the copy lift-off. */
export function ghostMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'clipboard.ghost',
    uniforms: { uAlpha: { value: 0.5 }, uTint: { value: new THREE.Color(0x66e0ff) }, uTime: GLOBAL_UNIFORMS.uTime },
    vertexShader: /* glsl */ `
      attribute vec4 aCol;
      varying vec3 vC;
      varying vec3 vW;
      void main() {
        vC = aCol.rgb;
        vec4 w = modelMatrix * vec4(position, 1.0);
        vW = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uAlpha;
      uniform vec3 uTint;
      uniform float uTime;
      varying vec3 vC;
      varying vec3 vW;
      void main() {
        vec3 n = normalize(cross(dFdx(vW), dFdy(vW)));
        float rim = 0.35 + 0.65 * pow(1.0 - abs(n.y), 2.0);
        float lines = 0.55 + 0.45 * step(0.5, fract(vW.y * 0.5 - uTime * 1.5));
        vec3 c = mix(uTint, vC, 0.35) * rim * lines;
        gl_FragColor = vec4(c * uAlpha, 1.0);
      }`,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
}

/** Box frame lines + faint faces + the scanner plane. */
export function boxLineMaterial(): THREE.LineBasicMaterial {
  return new THREE.LineBasicMaterial({ color: 0x7ff0ff, transparent: true, opacity: 0.95, depthTest: false, depthWrite: false, name: 'clipboard.box' });
}

export function boxFaceMaterial(): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({ color: 0x3fc8ff, transparent: true, opacity: 0.08, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, name: 'clipboard.boxface' });
}

export function scanMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'clipboard.scan',
    uniforms: { uAlpha: { value: 1 }, uTint: { value: new THREE.Color(0x7ff6ff) }, uTime: GLOBAL_UNIFORMS.uTime },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */ `
      uniform float uAlpha;
      uniform vec3 uTint;
      uniform float uTime;
      varying vec2 vUv;
      void main() {
        vec2 g = abs(fract(vUv * 24.0 + vec2(0.0, uTime * 0.6)) - 0.5);
        float grid = smoothstep(0.46, 0.5, max(g.x, g.y));
        float edge = smoothstep(0.42, 0.5, max(abs(vUv.x - 0.5), abs(vUv.y - 0.5)));
        float a = (0.16 + grid * 0.5 + edge * 0.8) * uAlpha;
        gl_FragColor = vec4(uTint * a, 1.0);
      }`,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
}

/** Opaque flat-lit clip material for the thumbnail camera (position + aCol). */
export function thumbMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'clipboard.thumb',
    vertexShader: /* glsl */ `
      attribute vec4 aCol;
      varying vec4 vC;
      varying vec3 vW;
      void main() {
        vC = aCol;
        vec4 w = modelMatrix * vec4(position, 1.0);
        vW = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */ `
      varying vec4 vC;
      varying vec3 vW;
      void main() {
        vec3 n = normalize(cross(dFdx(vW), dFdy(vW)));
        float l = 0.45 + 0.55 * max(0.0, dot(n, normalize(vec3(0.5, 0.8, 0.35))));
        vec3 c = vC.rgb * l + vC.rgb * vC.a * 0.4;
        gl_FragColor = vec4(pow(c, vec3(1.0 / 2.2)), 1.0);
      }`,
  });
}

/** A 3-vertex stand-in with the clip attribute set (program keys). */
export function sampleGeometry(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(new Int8Array([0, 127, 0, 0, 127, 0, 0, 127, 0]), 3, true));
  g.setAttribute('aCol', new THREE.BufferAttribute(new Uint8Array(12), 4, true));
  g.setAttribute('aChunk', new THREE.BufferAttribute(new Uint16Array(3), 1));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e-3);
  return g;
}

let warmed = false;
let warmKeep: THREE.Material[] = [];

/** Compile every clipboard program up front (kept alive for the session: a disposed warm material drops its program). */
export function warmClipboard(ctx: GameContext, extra: THREE.Material[]): void {
  if (warmed) return;
  warmed = true;
  const geo = sampleGeometry();
  const tex = chunkTexture(1);
  const { mat, depth } = pasteMaterials(tex);
  warmKeep = [mat, depth, ...extra];
  try {
    warmMaterials(ctx, [{ material: mat, shadow: true, geometry: geo }, ...extra.map((m) => ({ material: m, geometry: m instanceof THREE.LineBasicMaterial || m instanceof THREE.MeshBasicMaterial ? undefined : geo, line: m instanceof THREE.LineBasicMaterial }))]);
  } catch {
    /* warm is best effort */
  }
  // the custom depth program compiles in the boot warm frames through an opt-in hidden caster
  const m = new THREE.Mesh(geo, mat);
  m.customDepthMaterial = depth;
  m.castShadow = true;
  m.frustumCulled = false;
  m.visible = false;
  m.userData.warmup = true;
  m.userData.owner = 'clipboard';
  m.userData.noOriginShift = true;
  m.name = 'clipboard.warm';
  ctx.engine.scene.add(m);
}

export function warmKept(): number {
  return warmKeep.length;
}
