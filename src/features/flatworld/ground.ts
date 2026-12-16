import * as THREE from 'three';
import { warmMaterials, type WarmItem } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { FLAT, FLAT_KINDS, type FlatKind } from './config';

/**
 * G07 · the flat floor: ONE camera-following plane (64 × 64 quads, denser under you, scaled to the camera's far
 * plane, `noOriginShift`: placed every frame) with one MeshStandardMaterial per kind (lit, shadowed, fogged, env
 * reflections) whose look is a fragment patch (`onBeforeCompile`, one program per kind, compiled on first use behind
 * the warp). Patterns use `uFlatOff` = origin.offset − the flat centre (metres from the centre, exact in float64,
 * small in the shader), so they never jump on origin shifts. + a cyclorama band (studio white sweep / grid horizon
 * line / night sodium haze) and the night asphalt lamp posts (2 instanced draws).
 */

export const FLAT_UNIFORMS = {
  uFlatOff: { value: new THREE.Vector2() },
  uFlatTime: { value: 0 },
  /** Green grid ripples: xy = centre (pattern coords), z = start time, w = strength (0 = off). */
  uRip: { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] },
  /** x = ring speed (m/s), y = life (s). */
  uRipK: { value: new THREE.Vector2(140, 5) },
  /** Ice: crack decals xy (pattern coords), z = radius (m), w = 1 cracked / 2 broken (open water). */
  uIce: { value: Array.from({ length: 12 }, () => new THREE.Vector4()) },
  /** High quality salt / night: the planar mirror (linear HDR) and world → its projective uv. */
  uRefl: { value: null as THREE.Texture | null },
  uReflMatrix: { value: new THREE.Matrix4() },
};

const COMMON = /* glsl */ `
varying vec3 vFlatW;
float flatNoiseM(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  vec2 k = vec2(127.1, 311.7);
  float a = fract(sin(dot(mod(i, 289.0), k)) * 43758.5453);
  float b = fract(sin(dot(mod(i + vec2(1.0, 0.0), 289.0), k)) * 43758.5453);
  float c = fract(sin(dot(mod(i + vec2(0.0, 1.0), 289.0), k)) * 43758.5453);
  float d = fract(sin(dot(mod(i + vec2(1.0, 1.0), 289.0), k)) * 43758.5453);
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
#ifdef FLAT_REFL
varying vec4 vReflUv;
uniform sampler2D uRefl;
// the planar mirror at this fragment (a thin rippling water film: a few cm of wobble)
vec3 flatMirror(vec2 p) {
  vec2 uv = vReflUv.xy / vReflUv.w;
  uv += (vec2(flatNoiseM(p * 0.9), flatNoiseM(p * 0.9 + 7.3)) - 0.5) * 0.006;
  return texture2D(uRefl, uv).rgb;
}
#endif
uniform vec2 uFlatOff;
uniform float uFlatTime;
uniform vec4 uRip[4];
uniform vec2 uRipK;
uniform vec4 uIce[12];
float flatHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float flatNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = flatHash(i), b = flatHash(i + vec2(1.0, 0.0)), c = flatHash(i + vec2(0.0, 1.0)), d = flatHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
// lines every s m, w m wide, on one axis: anti-aliased, never wider than they are, the average far away (no moire)
float flatLine(float p, float s, float w) {
  float fw = max(fwidth(p), 1e-5);
  float d = abs(fract(p / s + 0.5) - 0.5) * s;
  float wd = max(w, fw);
  float a = 1.0 - smoothstep(wd * 0.5 - fw * 0.5, wd * 0.5 + fw * 0.5, d);
  a *= clamp(w / fw, 0.0, 1.0);
  return mix(a, w / s, smoothstep(0.12, 0.5, fw / s));
}
// hexagon metric: 0 at the cell centre, 0.5 on the edge; g = offset from the centre
float flatHex(vec2 p, out vec2 cell) {
  const vec2 s = vec2(1.0, 1.7320508);
  vec2 a = mod(p, s) - s * 0.5;
  vec2 b = mod(p - s * 0.5, s) - s * 0.5;
  vec2 g = dot(a, a) < dot(b, b) ? a : b;
  cell = p - g;
  vec2 q = abs(g);
  return max(dot(q, s * 0.5), q.x);
}
// voronoi edge distance (F2 - F1) and the nearest cell id
vec2 flatVoronoi(vec2 p, out vec2 id) {
  vec2 n = floor(p);
  vec2 f = fract(p);
  float f1 = 8.0, f2 = 8.0;
  id = n;
  for (int j = -1; j <= 1; j++)
    for (int i = -1; i <= 1; i++) {
      vec2 g = vec2(float(i), float(j));
      vec2 o = vec2(flatHash(n + g), flatHash(n + g + 17.31));
      vec2 r = g + o - f;
      float d = dot(r, r);
      if (d < f1) { f2 = f1; f1 = d; id = n + g; } else if (d < f2) f2 = d;
    }
  return vec2(sqrt(f1), sqrt(f2));
}
`;

/** Per kind: sets diffuseColor.rgb / roughnessFactor / metalnessFactor, adds totalEmissiveRadiance. p = pattern m. */
const SURFACE: Record<FlatKind, string> = {
  studio: /* glsl */ `
    diffuseColor.rgb = vec3(0.905, 0.905, 0.89);
    roughnessFactor = 0.86;
    metalnessFactor = 0.0;
  `,
  salt: /* glsl */ `
    {
      vec2 cell;
      float jit = flatNoise(p * 0.31);
      float e = flatHex(p / 2.6 + jit * 0.08, cell);
      float ridge = smoothstep(0.39 - jit * 0.04, 0.5, e);
      float tone = flatHash(cell);
      diffuseColor.rgb = mix(vec3(0.86, 0.84, 0.8) * (0.96 + 0.06 * tone), vec3(0.97, 0.96, 0.94), ridge);
      // a thin film of water on the crust: a mirror between the ridges
      float wet = smoothstep(0.35, 0.75, flatNoise(p * 0.013) * 0.7 + flatNoise(p * 0.05) * 0.3);
      roughnessFactor = mix(mix(0.12, 0.025, wet), 0.6, ridge);
      metalnessFactor = mix(mix(0.55, 0.9, wet), 0.0, ridge);
#ifdef FLAT_REFL
      // the real mirror: everything on the flat (cars, planes, people) reflected upside down in the film
      float ndv = clamp(normalize(cameraPosition - vFlatW).y, 0.0, 1.0);
      float F = 0.45 + 0.55 * pow(1.0 - ndv, 4.0);
      float mirror = mix(0.55 + 0.4 * wet, 0.12, ridge);
      diffuseColor.rgb *= 1.0 - mirror * 0.8;
      metalnessFactor = mix(metalnessFactor, 0.0, mirror);
      roughnessFactor = mix(roughnessFactor, 1.0, mirror);
      totalEmissiveRadiance += flatMirror(p) * mirror * F;
#endif
    }
  `,
  grid: /* glsl */ `
    {
      diffuseColor.rgb = vec3(0.003, 0.022, 0.024);
      roughnessFactor = 0.32;
      metalnessFactor = 0.2;
      float minor = max(flatLine(p.x, 10.0, 0.07), flatLine(p.y, 10.0, 0.07));
      float major = max(flatLine(p.x, 100.0, 0.32), flatLine(p.y, 100.0, 0.32));
      float rip = 0.0;
      for (int i = 0; i < 4; i++) {
        vec4 r = uRip[i];
        float age = uFlatTime - r.z;
        if (r.w > 0.0 && age > 0.0 && age < uRipK.y) {
          float R = age * uRipK.x;
          float d = abs(length(p - r.xy) - R);
          rip += r.w * exp(-d * d / (30.0 + R * 0.4)) * (1.0 - age / uRipK.y);
        }
      }
      float pulse = 0.5 + 0.5 * sin(length(p) * 0.018 - uFlatTime * 1.1);
      vec3 lineCol = vec3(0.12, 1.0, 0.72);
      float lines = minor * 0.5 + major * 1.7;
      totalEmissiveRadiance += lineCol * lines * (0.8 + 0.35 * pulse + rip * 4.0) + lineCol * rip * 0.18;
    }
  `,
  ice: /* glsl */ `
    {
      vec2 id;
      vec2 v = flatVoronoi(p / 9.0, id);
      float crack = 1.0 - smoothstep(0.0, 0.035, v.y - v.x);
      vec2 id2;
      vec2 v2 = flatVoronoi(p / 2.2 + 31.0, id2);
      float fine = (1.0 - smoothstep(0.0, 0.05, v2.y - v2.x)) * 0.5;
      float frost = smoothstep(0.45, 0.85, flatNoise(p * 0.09) * 0.6 + flatNoise(p * 0.6) * 0.4);
      vec3 deep = vec3(0.34, 0.55, 0.72) * (0.92 + 0.16 * flatHash(id));
      diffuseColor.rgb = mix(deep, vec3(0.86, 0.92, 0.96), frost * 0.85);
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.12, 0.26, 0.38), max(crack * 0.7, fine * 0.35));
      roughnessFactor = mix(0.05, 0.55, frost);
      metalnessFactor = mix(0.25, 0.0, frost);
      // impact cracks: radial fracture lines around each decal; broken = a square hole with a ragged edge (the
      // floor is cut away: black water and the floating plates show through)
      for (int i = 0; i < 12; i++) {
        vec4 c = uIce[i];
        if (c.w <= 0.0) continue;
        vec2 d = p - c.xy;
        if (c.w > 1.5) {
          float edge = c.z + (flatNoise(p * 0.45 + c.xy) - 0.5) * 1.6 + (flatNoise(p * 2.1) - 0.5) * 0.4;
          if (max(abs(d.x), abs(d.y)) < edge) discard;
        }
        float r = length(d);
        if (r > c.z * 1.6) continue;
        float ang = atan(d.y, d.x);
        float spokes = pow(abs(sin(ang * 7.0 + flatHash(c.xy) * 6.28 + r * 0.05)), 60.0);
        float rings = 1.0 - smoothstep(0.0, 0.25, abs(fract(r / (c.z * 0.33)) - 0.5) * c.z * 0.33 * 0.5);
        float k = (1.0 - smoothstep(c.z * 0.9, c.z * 1.6, r));
        float lines = max(spokes, rings * 0.6) * k;
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.05, 0.16, 0.26), lines * 0.85);
        roughnessFactor = mix(roughnessFactor, 0.7, lines);
      }
    }
  `,
  night: /* glsl */ `
    {
      float grain = flatNoise(p * 3.3) * 0.5 + flatNoise(p * 0.8) * 0.5;
      float pud = smoothstep(0.52, 0.68, flatNoise(p * 0.043) * 0.65 + flatNoise(p * 0.19) * 0.35);
      diffuseColor.rgb = vec3(0.02, 0.021, 0.024) * (0.75 + 0.5 * grain) * (1.0 - 0.45 * pud);
      roughnessFactor = mix(0.3 + grain * 0.12, 0.03, pud);
      metalnessFactor = mix(0.0, 0.35, pud);
      // lane paint: dashed white every 40 m (6 m on, 6 m off), a solid double yellow every 240 m
      float dash = step(0.5, fract(p.y / 12.0));
      float white = flatLine(p.x, 40.0, 0.16) * dash;
      float yel = max(flatLine(p.x - 0.22, 240.0, 0.14), flatLine(p.x + 0.22, 240.0, 0.14));
      float wear = 0.75 + 0.25 * flatNoise(p * 1.7);
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.75, 0.75, 0.72) * wear, white * (1.0 - yel));
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.8, 0.5, 0.04) * wear, yel);
      roughnessFactor = mix(roughnessFactor, 0.55, max(white, yel) * (1.0 - pud));
      // sodium pools under the lamps (posts on the lane lines every 40 m, every 60 m along them; heads reach +x)
      vec2 lc = vec2(floor(p.x / 40.0 + 0.5) * 40.0 + 1.3, floor(p.y / 60.0 + 0.5) * 60.0);
      vec2 dl = p - lc;
      float d2 = dot(dl, dl);
      float pool = exp(-d2 / 110.0) * 0.55 + exp(-d2 / 520.0) * 0.16;
      totalEmissiveRadiance += vec3(1.0, 0.6, 0.28) * pool * (0.55 + 0.9 * pud);
#ifdef FLAT_REFL
      // puddles mirror the lamps, the cars and their lights
      float ndv = clamp(normalize(cameraPosition - vFlatW).y, 0.0, 1.0);
      float F = 0.3 + 0.7 * pow(1.0 - ndv, 4.0);
      float mirror = pud * (1.0 - max(white, yel) * 0.7) * 0.9 + 0.06;
      roughnessFactor = mix(roughnessFactor, 1.0, pud);
      metalnessFactor = mix(metalnessFactor, 0.0, pud);
      totalEmissiveRadiance += flatMirror(p) * mirror * F;
#endif
    }
  `,
};

function makeMaterial(kind: FlatKind, refl = false): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, metalness: 0 });
  m.name = `flatworld.${kind}${refl ? '.mirror' : ''}`;
  if (refl) m.defines = { FLAT_REFL: '' };
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, FLAT_UNIFORMS);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vFlatW;\n#ifdef FLAT_REFL\nvarying vec4 vReflUv;\nuniform mat4 uReflMatrix;\n#endif')
      .replace(
        '#include <project_vertex>',
        '#include <project_vertex>\n  vFlatW = (modelMatrix * vec4(transformed, 1.0)).xyz;\n#ifdef FLAT_REFL\n  vReflUv = uReflMatrix * vec4(vFlatW, 1.0);\n#endif',
      );
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\n' + COMMON)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n  {\n    vec2 p = vFlatW.xz + uFlatOff;\n${SURFACE[kind]}\n  }`);
  };
  m.customProgramCacheKey = () => `flatworld-${kind}${refl ? '-mirror' : ''}`;
  return m;
}

/** Kinds that get the planar mirror on high quality. */
const MIRROR_KINDS: ReadonlySet<FlatKind> = new Set<FlatKind>(['salt', 'night']);
const _rp = new THREE.Vector3();
const _cp = new THREE.Vector3();
const _rm = new THREE.Matrix4();
const _la = new THREE.Vector3();
const _tg = new THREE.Vector3();
const _sz = new THREE.Vector2();
const _n = new THREE.Vector3(0, 1, 0);
const _pl = new THREE.Plane();
const _cl = new THREE.Vector4();
const _qv = new THREE.Vector4();

/**
 * G07 · the planar mirror (high quality, salt + night): the scene rendered once more from the camera mirrored in the
 * floor (y = 0) into a half-size linear HDR target, oblique near plane on the floor (nothing below it), the shadow map
 * reused. The floor samples it projectively (uReflMatrix). Port of three's Reflector maths.
 */
class FlatMirror {
  private rt: THREE.WebGLRenderTarget | null = null;
  private cam = new THREE.PerspectiveCamera();

  constructor(private ctx: GameContext) {}

  render(floor: THREE.Object3D): void {
    const { ctx } = this;
    const renderer = ctx.engine.renderer;
    const camera = ctx.engine.camera;
    const size = renderer.getDrawingBufferSize(_sz);
    const w = Math.max(64, Math.round(size.x * 0.5));
    const h = Math.max(64, Math.round(size.y * 0.5));
    if (!this.rt) {
      this.rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: true });
      this.rt.texture.name = 'flatworld.mirror';
      FLAT_UNIFORMS.uRefl.value = this.rt.texture;
    } else if (this.rt.width !== w || this.rt.height !== h) this.rt.setSize(w, h);
    camera.updateMatrixWorld();
    _cp.setFromMatrixPosition(camera.matrixWorld);
    if (_cp.y <= 0.05) return; // under the floor: nothing to mirror
    // the camera mirrored in y = 0: position, look-at point and up all flip their y (a proper rotation: lookAt)
    _rm.extractRotation(camera.matrixWorld);
    _la.set(0, 0, -1).applyMatrix4(_rm).add(_cp);
    const v = this.cam;
    v.position.set(_cp.x, -_cp.y, _cp.z);
    v.up.set(0, 1, 0).applyMatrix4(_rm).reflect(_n);
    _tg.set(_la.x, -_la.y, _la.z);
    v.lookAt(_tg);
    v.far = camera.far;
    v.near = camera.near;
    v.updateMatrixWorld();
    v.projectionMatrix.copy(camera.projectionMatrix);
    v.projectionMatrixInverse.copy(camera.projectionMatrixInverse);
    _rp.set(_cp.x, 0, _cp.z);
    // world → mirror uv (before the oblique clip changes the projection)
    const tm = FLAT_UNIFORMS.uReflMatrix.value;
    tm.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
    tm.multiply(v.projectionMatrix).multiply(v.matrixWorldInverse);
    // oblique near plane = the floor (Lengyel)
    _pl.setFromNormalAndCoplanarPoint(_n, _rp).applyMatrix4(v.matrixWorldInverse);
    _cl.set(_pl.normal.x, _pl.normal.y, _pl.normal.z, _pl.constant);
    const e = v.projectionMatrix.elements;
    _qv.set((Math.sign(_cl.x) + e[8]) / e[0], (Math.sign(_cl.y) + e[9]) / e[5], -1, (1 + e[10]) / e[14]);
    _cl.multiplyScalar(2 / _cl.dot(_qv));
    e[2] = _cl.x;
    e[6] = _cl.y;
    e[10] = _cl.z + 1;
    e[14] = _cl.w;
    // render: the floor hidden, the shadow map reused, the post chain's target restored
    const prevTarget = renderer.getRenderTarget();
    const prevShadow = renderer.shadowMap.autoUpdate;
    const prevXr = renderer.xr.enabled;
    floor.visible = false;
    renderer.xr.enabled = false;
    renderer.shadowMap.autoUpdate = false;
    renderer.setRenderTarget(this.rt);
    renderer.clear();
    renderer.render(ctx.engine.scene, v);
    renderer.setRenderTarget(prevTarget);
    renderer.shadowMap.autoUpdate = prevShadow;
    renderer.xr.enabled = prevXr;
    floor.visible = true;
  }

  dispose(): void {
    this.rt?.dispose();
    this.rt = null;
    FLAT_UNIFORMS.uRefl.value = null;
  }
}

// ─────────────────────────────── cyclorama ───────────────────────────────
const CYC_VERT = /* glsl */ `
varying float vH;
void main() {
  vH = position.y;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const CYC_FRAG = /* glsl */ `
uniform vec3 uCol;
uniform float uMode;
uniform float uAlpha;
varying float vH;
void main() {
  float a;
  if (uMode < 0.5) a = 1.0 - smoothstep(0.0, 1.0, vH);              // studio: the white sweep fading up
  else if (uMode < 1.5) a = exp(-vH * vH * 900.0) + exp(-vH * 60.0) * 0.25; // grid: a glowing horizon line
  else a = (1.0 - smoothstep(0.0, 0.7, vH)) * 0.55;                // night: sodium haze over the lamp field
  gl_FragColor = vec4(uCol, a * uAlpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const CYC_MODE: Record<FlatKind, { mode: number; color: number; alpha: number; height: number } | null> = {
  studio: { mode: 0, color: 0xf6f6f4, alpha: 1, height: 0.11 },
  salt: null,
  grid: { mode: 1, color: 0x3dffc8, alpha: 1.6, height: 0.06 },
  ice: null,
  night: { mode: 2, color: 0x5a3416, alpha: 1, height: 0.08 },
};

export class FlatGround {
  readonly mesh: THREE.Mesh;
  readonly mats: Record<FlatKind, THREE.MeshStandardMaterial>;
  private cyc: THREE.Mesh;
  private cycMat: THREE.ShaderMaterial;
  private poles: THREE.InstancedMesh;
  private heads: THREE.InstancedMesh;
  private poleMat: THREE.MeshStandardMaterial;
  private headMat: THREE.MeshBasicMaterial;
  private lampX = NaN;
  private lampZ = NaN;
  private kind: FlatKind = 'studio';
  private warmed = false;
  /** High quality salt / night: mirror variants of their materials + the extra pass. */
  private mirrorMats: Partial<Record<FlatKind, THREE.MeshStandardMaterial>> = {};
  private mirror: FlatMirror;
  private mirrorOn = false;
  private warmQ: WarmItem[] = [];

  constructor(private ctx: GameContext) {
    // plane: 64 × 64 quads in [-1, 1], pulled toward the middle (r^2.2) so the quads under you are small
    const n = FLAT.quads;
    const g = new THREE.PlaneGeometry(2, 2, n, n).rotateX(-Math.PI / 2);
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      const r = Math.max(Math.abs(x), Math.abs(z));
      const k = r > 1e-6 ? Math.pow(r, 1.2) : 0;
      pos.setXYZ(i, x * k, 0, z * k);
    }
    g.deleteAttribute('uv');
    g.computeBoundingSphere();
    this.mats = {} as Record<FlatKind, THREE.MeshStandardMaterial>;
    for (const k of FLAT_KINDS) this.mats[k] = makeMaterial(k);
    for (const k of MIRROR_KINDS) this.mirrorMats[k] = makeMaterial(k, true);
    this.mirror = new FlatMirror(ctx);
    this.mesh = new THREE.Mesh(g, this.mats.studio);
    this.mesh.name = 'flatworld-ground';
    this.mesh.receiveShadow = true;
    this.mesh.castShadow = false;
    this.mesh.frustumCulled = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.owner = 'flatworld';
    this.mesh.visible = false;

    // cyclorama: an open cylinder (radius 1, y 0..1) around the camera
    const cg = new THREE.CylinderGeometry(1, 1, 1, 96, 1, true).translate(0, 0.5, 0);
    this.cycMat = new THREE.ShaderMaterial({
      vertexShader: CYC_VERT,
      fragmentShader: CYC_FRAG,
      uniforms: { uCol: { value: new THREE.Color() }, uMode: { value: 0 }, uAlpha: { value: 1 } },
      transparent: true,
      depthWrite: false,
      side: THREE.BackSide,
      fog: false,
    });
    this.cycMat.name = 'flatworld.cyc';
    this.cyc = new THREE.Mesh(cg, this.cycMat);
    this.cyc.name = 'flatworld-cyc';
    this.cyc.frustumCulled = false;
    this.cyc.renderOrder = -1;
    this.cyc.userData.noOriginShift = true;
    this.cyc.userData.owner = 'flatworld';
    this.cyc.visible = false;

    // night asphalt lamp posts: pole + arm (lit metal) and the heads (HDR white: bloom), one instance per lamp
    const pole = new THREE.CylinderGeometry(0.09, 0.14, 8, 6, 1).translate(0, 4, 0);
    const arm = new THREE.BoxGeometry(1.5, 0.1, 0.12).translate(0.7, 7.95, 0);
    const poleGeo = mergeTwo(pole, arm);
    this.poleMat = new THREE.MeshStandardMaterial({ color: 0x2a2c31, roughness: 0.45, metalness: 0.7 });
    this.poleMat.name = 'flatworld.pole';
    const headGeo = new THREE.BoxGeometry(0.7, 0.14, 0.34).translate(1.3, 7.85, 0);
    this.headMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(4.2, 2.6, 1.3), fog: true });
    this.headMat.name = 'flatworld.lamp';
    const offs = this.lampOffsets();
    this.poles = new THREE.InstancedMesh(poleGeo, this.poleMat, offs.length);
    this.heads = new THREE.InstancedMesh(headGeo, this.headMat, offs.length);
    const m = new THREE.Matrix4();
    for (let i = 0; i < offs.length; i++) {
      m.makeTranslation(offs[i][0], 0, offs[i][1]);
      this.poles.setMatrixAt(i, m);
      this.heads.setMatrixAt(i, m);
    }
    for (const im of [this.poles, this.heads]) {
      im.frustumCulled = false;
      im.userData.noOriginShift = true;
      im.userData.owner = 'flatworld';
      im.visible = false;
    }
    this.poles.castShadow = true;
    this.poles.name = 'flatworld-lamps';
    this.heads.name = 'flatworld-lamp-heads';
    ctx.engine.scene.add(this.mesh, this.cyc, this.poles, this.heads);
  }

  /** Lamp offsets (m) around the snapped cell: every 40 m across, 60 m along, within lampRadius. */
  private lampOffsets(): [number, number][] {
    const R = this.ctx.quality.level === 'low' ? Math.min(FLAT.lampRadius, 420) : FLAT.lampRadius;
    const step = FLAT.lampStep;
    const out: [number, number][] = [];
    for (let i = -Math.ceil(R / 40); i <= Math.ceil(R / 40); i++)
      for (let j = -Math.ceil(R / step); j <= Math.ceil(R / step); j++) {
        const x = i * 40;
        const z = j * step;
        if (x * x + z * z <= R * R) out.push([x, z]);
      }
    return out;
  }

  /**
   * The other looks compile ONE program per frame from the first entry on (no 10-program stall): under the warp
   * cover, which G02 holds until the frames are calm again (≤ 3 s). The active look compiles on its first frame.
   */
  warmOthers(extra: THREE.Material[] = []): void {
    if (this.warmed) return;
    this.warmed = true;
    const g = this.mesh.geometry as THREE.BufferGeometry;
    const q = this.warmQ;
    for (const k of FLAT_KINDS) if (k !== this.kind) q.push({ material: this.mats[k], geometry: g });
    if (this.ctx.quality.level === 'high') for (const m of Object.values(this.mirrorMats)) if (m) q.push({ material: m, geometry: g });
    q.push({ material: this.cycMat }, { material: this.poleMat, instanced: true, shadow: true }, { material: this.headMat, instanced: true });
    for (const m of extra) q.push({ material: m, instanced: true, shadow: true });
  }

  private stepWarm(): void {
    const it = this.warmQ.shift();
    if (it) warmMaterials(this.ctx, [it]);
  }

  /** The mirror variant on high quality (salt, night), else the plain look. */
  private wantMirror(): boolean {
    return FLAT.mirror && MIRROR_KINDS.has(this.kind) && this.ctx.quality.level === 'high';
  }

  private pickMaterial(): void {
    this.mirrorOn = this.wantMirror();
    this.mesh.material = (this.mirrorOn ? this.mirrorMats[this.kind] : null) ?? this.mats[this.kind];
  }

  setKind(kind: FlatKind): void {
    this.kind = kind;
    this.pickMaterial();
    const c = CYC_MODE[kind];
    if (c) {
      this.cycMat.uniforms.uMode.value = c.mode;
      (this.cycMat.uniforms.uCol.value as THREE.Color).set(c.color);
      this.cycMat.uniforms.uAlpha.value = c.alpha;
      this.cycMat.blending = c.mode === 1 ? THREE.AdditiveBlending : THREE.NormalBlending;
    }
    this.lampX = NaN;
  }

  setVisible(on: boolean): void {
    this.mesh.visible = on;
    this.cyc.visible = on && !!CYC_MODE[this.kind];
    const lamps = on && this.kind === 'night';
    this.poles.visible = lamps;
    this.heads.visible = lamps;
  }

  /** Per frame: follow the camera (snapped), scale to the far plane, lamps by their cell. off = pattern offset. */
  update(off: THREE.Vector2): void {
    const cam = this.ctx.engine.camera;
    const s = FLAT.snap;
    const R = Math.min(FLAT.maxRadius, cam.far * 0.985);
    this.mesh.position.set(Math.round(cam.position.x / s) * s, 0, Math.round(cam.position.z / s) * s);
    this.mesh.scale.set(R, 1, R);
    this.mesh.updateMatrix();
    const c = CYC_MODE[this.kind];
    if (c && this.cyc.visible) {
      const r = R * 0.9;
      this.cyc.position.set(cam.position.x, -r * 0.004, cam.position.z);
      this.cyc.scale.set(r, r * c.height, r);
    }
    if (this.poles.visible) {
      // lamps sit at pattern (40 i, 60 j): world = pattern − off
      const lx = Math.round((cam.position.x + off.x) / 40) * 40 - off.x;
      const lz = Math.round((cam.position.z + off.y) / FLAT.lampStep) * FLAT.lampStep - off.y;
      if (Math.abs(lx - this.lampX) > 0.01 || Math.abs(lz - this.lampZ) > 0.01) {
        this.lampX = lx;
        this.lampZ = lz;
        this.poles.position.set(lx, 0, lz);
        this.heads.position.set(lx, 0, lz);
      }
    }
    if (this.warmQ.length) this.stepWarm();
    // the planar mirror (quality can change any time: swap the variant)
    if (this.wantMirror() !== this.mirrorOn) this.pickMaterial();
    if (this.mirrorOn && this.mesh.visible) this.mirror.render(this.mesh);
  }

  dispose(): void {
    for (const o of [this.mesh, this.cyc, this.poles, this.heads]) o.removeFromParent();
    this.mesh.geometry.dispose();
    for (const k of FLAT_KINDS) this.mats[k].dispose();
    for (const m of Object.values(this.mirrorMats)) m?.dispose();
    this.mirror.dispose();
    this.cyc.geometry.dispose();
    this.cycMat.dispose();
    this.poles.geometry.dispose();
    this.heads.geometry.dispose();
    this.poleMat.dispose();
    this.headMat.dispose();
    this.poles.dispose();
    this.heads.dispose();
  }
}

/** Merge two non-indexed-compatible geometries (positions + normals) into one. */
function mergeTwo(a: THREE.BufferGeometry, b: THREE.BufferGeometry): THREE.BufferGeometry {
  const A = a.index ? a.toNonIndexed() : a;
  const B = b.index ? b.toNonIndexed() : b;
  const out = new THREE.BufferGeometry();
  for (const name of ['position', 'normal']) {
    const x = A.getAttribute(name) as THREE.BufferAttribute;
    const y = B.getAttribute(name) as THREE.BufferAttribute;
    const arr = new Float32Array(x.array.length + y.array.length);
    arr.set(x.array as Float32Array, 0);
    arr.set(y.array as Float32Array, x.array.length);
    out.setAttribute(name, new THREE.BufferAttribute(arr, 3));
  }
  out.computeBoundingSphere();
  return out;
}
