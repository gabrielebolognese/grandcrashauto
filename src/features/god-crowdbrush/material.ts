import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { makeNpcMaterial, type NpcUniforms } from '../../npc/material';
import { BONE, PIVOTS } from '../../npc/rig';
import { REGION } from '../../npc/model';

/**
 * G05 · The painted people's materials. T8's static-crowd material (NPC_STATIC: the clip runs from uNpcTime in the
 * vertex shader, zero CPU) plus per-instance MOTION, also pure GPU, so a marching column or a panicking mob costs no
 * CPU either:
 *   iMoveA = (mode, t0, a, b) · iMoveB = (c, d, e, f)
 *   mode 0 still · 1 march: ping-pong along the facing, L = a m at v = b m/s from t0, slope c (dy per m)
 *   2 loop (panic / parade ring): an ellipse around the instance origin (the stroke centre) in its rotated frame,
 *     semi-axes a (local X) and b (local Z), angle c + d·(t − t0), ground plane y += e·dx + f·dz, facing the tangent
 *   3 run: straight along the facing, a m at b m/s from t0 (then stands still), slope c
 * The body turns in its own space (extra yaw) and the offset is taken back into instance space, so lighting, fog,
 * shadows and the dither fade all stay right. `evalMove` (Crowd.ts) is the same maths on the CPU (hits).
 */

const PD_PARS = /* glsl */ `
attribute vec4 iMoveA;
attribute vec4 iMoveB;
void pdMove(inout vec3 p, inout vec3 n) {
  float mode = iMoveA.x;
  if (mode < 0.5) return;
  float t = max(uNpcTime - iMoveA.y, 0.0);
  mat3 im = mat3(instanceMatrix);
  float s2 = dot(im[0], im[0]);
  float sc = sqrt(s2);
  vec3 rt = im[0] / sc;
  vec3 fw = im[2] / sc;
  vec3 off = vec3(0.0);
  float yaw = 0.0;
  if (mode < 1.5) {
    float L = max(iMoveA.z, 0.5);
    float u = mod(t * iMoveA.w, 2.0 * L);
    float s = u < L ? u : 2.0 * L - u;
    float w = min(0.7, L * 0.4);
    yaw = 3.14159265 * (smoothstep(L - w, L, u) + smoothstep(2.0 * L - w, 2.0 * L, u));
    off = fw * s;
    off.y += iMoveB.x * s;
  } else if (mode < 2.5) {
    float a = iMoveA.z;
    float b = iMoveA.w;
    float u = iMoveB.x + iMoveB.y * t;
    float cu = cos(u);
    float su = sin(u);
    off = rt * (a * cu) + fw * (b * su);
    off.y += iMoveB.z * off.x + iMoveB.w * off.z;
    float sg = iMoveB.y < 0.0 ? -1.0 : 1.0;
    yaw = atan(-a * su * sg, b * cu * sg);
  } else {
    float s = min(t * iMoveA.w, iMoveA.z);
    off = fw * s;
    off.y += iMoveB.x * s;
  }
  float cy = cos(yaw);
  float sy = sin(yaw);
  p = vec3(p.x * cy + p.z * sy, p.y, -p.x * sy + p.z * cy);
  n = vec3(n.x * cy + n.z * sy, n.y, -n.x * sy + n.z * cy);
  p += (transpose(im) * off) / s2;
}
`;

const HOOK_FROM = 'npcSkin(npcP, objectNormal); npcColor();';
let warned = false;

/** T8's static crowd material + the G05 motion block (own program: '…-g05'). */
export function makePaintedMaterial(uniforms: NpcUniforms, rigid: boolean): THREE.MeshStandardMaterial {
  const mat = makeNpcMaterial(uniforms, rigid, true);
  const base = mat.onBeforeCompile;
  const key = mat.customProgramCacheKey();
  mat.defines = { ...(mat.defines ?? {}), NPC_PAINTED: '' };
  mat.onBeforeCompile = (shader, renderer) => {
    base.call(mat, shader, renderer);
    const vs = shader.vertexShader;
    if (!vs.includes(HOOK_FROM)) {
      if (!warned) {
        warned = true;
        reportError('[crowdbrush] the NPC shader changed: painted people stand still (G05 motion hook not found)');
      }
      shader.vertexShader = vs.replace('void main() {', PD_PARS + '\nvoid main() {');
      return;
    }
    shader.vertexShader = vs
      .replace('void main() {', PD_PARS + '\nvoid main() {')
      .replace(HOOK_FROM, HOOK_FROM + ' pdMove(npcP, objectNormal);');
  };
  mat.customProgramCacheKey = () => `${key}-g05`;
  return mat;
}

/** Soft blob shadows that move with their person (same iMove maths, offset after instancing). */
export function makePaintedBlobMaterial(uniforms: NpcUniforms): THREE.ShaderMaterial {
  const mat = new THREE.ShaderMaterial({
    uniforms: THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      { uColor: { value: new THREE.Color(0x2a2850) }, uOpacity: { value: 0.4 } },
    ]),
    vertexShader: /* glsl */ `
      attribute float iShadow;
      attribute vec4 iMoveA;
      attribute vec4 iMoveB;
      uniform float uNpcTime;
      varying vec2 vUv;
      varying float vA;
      #include <common>
      #include <fog_pars_vertex>
      void main() {
        vUv = uv;
        vA = iShadow;
        vec4 wp = instanceMatrix * vec4(position, 1.0);
        float mode = iMoveA.x;
        if (mode > 0.5) {
          float t = max(uNpcTime - iMoveA.y, 0.0);
          vec3 rt = normalize(instanceMatrix[0].xyz);
          vec3 fw = normalize(instanceMatrix[2].xyz);
          vec3 off = vec3(0.0);
          if (mode < 1.5) {
            float L = max(iMoveA.z, 0.5);
            float u = mod(t * iMoveA.w, 2.0 * L);
            float s = u < L ? u : 2.0 * L - u;
            off = fw * s;
            off.y += iMoveB.x * s;
          } else if (mode < 2.5) {
            float u = iMoveB.x + iMoveB.y * t;
            off = rt * (iMoveA.z * cos(u)) + fw * (iMoveA.w * sin(u));
            off.y += iMoveB.z * off.x + iMoveB.w * off.z;
          } else {
            float s = min(t * iMoveA.w, iMoveA.z);
            off = fw * s;
            off.y += iMoveB.x * s;
          }
          wp.xyz += off;
        }
        vec4 mvPosition = modelViewMatrix * wp;
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uOpacity;
      varying vec2 vUv;
      varying float vA;
      #include <common>
      #include <fog_pars_fragment>
      void main() {
        vec2 d = vUv * 2.0 - 1.0;
        float r = dot(d, d);
        float a = (1.0 - smoothstep(0.08, 1.0, r)) * uOpacity * vA;
        gl_FragColor = vec4(uColor, a);
        #include <colorspace_fragment>
        #include <fog_fragment>
      }`,
    transparent: true,
    depthWrite: false,
    fog: true,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  // the shared skin's clock (same object the NPC system writes every frame: no per-frame copies)
  mat.uniforms.uNpcTime = uniforms.uNpcTime;
  return mat;
}

/**
 * The far "stick" LOD (beyond farDist, e.g. a word read from 400 m up): 7 rigid boxes (head, torso, hips, legs, arms)
 * = 84 triangles instead of ~290, skinned by the same shader (NPC_RIGID: one bone per vertex, region colours).
 */
export function buildStick(): THREE.BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const skin: number[] = [];
  const part: number[] = [];
  const idx: number[] = [];
  const box = (cx: number, cy: number, cz: number, hx: number, hy: number, hz: number, bone: number, region: number) => {
    // 6 faces × 4 vertices, outward normals
    const faces: [number, number, number, number[][]][] = [
      [1, 0, 0, [[1, -1, -1], [1, 1, -1], [1, 1, 1], [1, -1, 1]]],
      [-1, 0, 0, [[-1, -1, 1], [-1, 1, 1], [-1, 1, -1], [-1, -1, -1]]],
      [0, 1, 0, [[-1, 1, -1], [-1, 1, 1], [1, 1, 1], [1, 1, -1]]],
      [0, -1, 0, [[-1, -1, 1], [-1, -1, -1], [1, -1, -1], [1, -1, 1]]],
      [0, 0, 1, [[1, -1, 1], [1, 1, 1], [-1, 1, 1], [-1, -1, 1]]],
      [0, 0, -1, [[-1, -1, -1], [-1, 1, -1], [1, 1, -1], [1, -1, -1]]],
    ];
    for (const [nx, ny, nz, vs] of faces) {
      const v0 = pos.length / 3;
      for (const [sx, sy, sz] of vs) {
        pos.push(cx + sx * hx, cy + sy * hy, cz + sz * hz);
        nor.push(nx, ny, nz);
        skin.push(bone, bone, 1, region);
        part.push(0);
      }
      idx.push(v0, v0 + 1, v0 + 2, v0, v0 + 2, v0 + 3);
    }
  };
  const sh = PIVOTS[BONE.UArmL][0];
  const hip = PIVOTS[BONE.ULegL][0];
  box(0, 1.64, 0.01, 0.1, 0.12, 0.11, BONE.Head, REGION.skin);
  box(0, 1.23, 0, 0.17, 0.22, 0.11, BONE.Chest, REGION.top);
  box(0, 0.93, 0, 0.155, 0.09, 0.1, BONE.Pelvis, REGION.bottom);
  box(hip, 0.47, 0, 0.065, 0.43, 0.075, BONE.ULegL, REGION.bottom);
  box(-hip, 0.47, 0, 0.065, 0.43, 0.075, BONE.ULegR, REGION.bottom);
  box(sh, 1.14, 0, 0.045, 0.28, 0.05, BONE.UArmL, REGION.sleeve);
  box(-sh, 1.14, 0, 0.045, 0.28, 0.05, BONE.UArmR, REGION.sleeve);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('aSkin', new THREE.Float32BufferAttribute(skin, 4));
  g.setAttribute('aPart', new THREE.Float32BufferAttribute(part, 1));
  g.setIndex(idx);
  return g;
}
