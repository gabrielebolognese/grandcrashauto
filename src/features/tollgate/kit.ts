import * as THREE from 'three';
import { sharedMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { patchChainMaterial } from '../chain/farMaterial';
import { worksKit } from '../works/kit';
import { GeoB } from '../works/geo';

/**
 * T5-N08 · shared geometries + materials of every toll plaza (built once, never disposed: plazas share them).
 *  - `mat`: the works vertex-colour material (flat, double-sided, W04 squash; the colour (1, 0.98, 0.9) glows at
 *    night): the merged plaza mesh, booths, arms, canopy parts (instance colours).
 *  - `led`: LED lane signals (green arrow / red X / amber CASH) chosen per instance (`aLed`), unlit, flicker modes.
 *  - `jam`: the dormant holiday jam: one instanced car whose stop-and-go creep, paint, size, roof box, wobble and brake
 *    lights all come from the vertex shader (uJam clock + per-slot `aSlot`): zero CPU per frame.
 */
export interface TollKit {
  mat: THREE.MeshStandardMaterial;
  led: THREE.MeshBasicMaterial;
  jam: THREE.MeshStandardMaterial;
  /** camera flashes of the people filming you (additive points) */
  flash: THREE.PointsMaterial;
  /** unit box x,z ∈ [−0.5, 0.5], y ∈ [0, 1], white (instance colours) */
  block: THREE.BufferGeometry;
  /** toll booth: 1 m wide (x), 3.2 m long (z), 2.9 m tall, origin on the ground at its centre */
  booth: THREE.BufferGeometry;
  /** barrier arm: hinge at the origin, pole along +x (unit length: scale x = reach), yellow / black stripes */
  arm: THREE.BufferGeometry;
  /** LED signal box 2.6 × 1.3 × 0.35, centre origin, face toward −z; symbols tagged by `aSym` */
  ledBox: THREE.BufferGeometry;
  /** jam car (~40 tris), origin on the ground at its centre, nose +z; `aJp` part codes */
  car: THREE.BufferGeometry;
}

/** Jam clock + numbers: x = time (s), y = 1 / cycle, z = 1 / wave length, w = spacing (m). */
export const JAM_U = { uJam: { value: new THREE.Vector4(0, 1 / 12, 1 / 60, 10) }, uTollT: { value: 0 } };

export const TC = {
  cream: [0.96, 0.9, 0.78] as const,
  coral: [1.0, 0.47, 0.4] as const,
  glass: [0.2, 0.34, 0.4] as const,
  glow: [1.0, 0.98, 0.9] as const, // glows at night (works material)
  concrete: [0.76, 0.74, 0.7] as const,
  kerb: [0.86, 0.85, 0.82] as const,
  asphalt: [0.2, 0.205, 0.225] as const,
  paint: [0.93, 0.93, 0.9] as const,
  yellow: [0.98, 0.78, 0.1] as const,
  black: [0.06, 0.06, 0.07] as const,
  steel: [0.5, 0.52, 0.55] as const,
  dark: [0.1, 0.1, 0.11] as const,
  white: [1, 1, 1] as const,
  green: [0.35, 0.62, 0.38] as const,
};

function boothGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  b.box(0, 0.15, 0, 0.55, 0.15, 1.75, TC.concrete); // plinth
  b.box(0, 0.8, 0, 0.5, 0.5, 1.6, TC.cream); // lower walls
  b.box(0, 1.7, 0, 0.5, 0.4, 1.6, TC.glass); // the window band
  b.box(0, 2.18, 0, 0.5, 0.08, 1.6, TC.glow); // light strip (glows at night)
  b.box(0, 2.5, 0, 0.72, 0.24, 1.95, TC.coral, TC.cream); // roof band
  // the booth attendant's counter flap on the lane side
  b.box(-0.56, 1.25, 0.3, 0.06, 0.05, 0.4, TC.cream);
  return b.geometry();
}

function armGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  const N = 8;
  for (let k = 0; k < N; k++) {
    const x0 = k / N, x1 = (k + 1) / N;
    b.box((x0 + x1) / 2, -0.06, 0, (x1 - x0) / 2, 0.06, 0.06, k % 2 ? TC.black : TC.yellow);
  }
  b.box(-0.04, -0.12, 0, 0.05, 0.12, 0.12, TC.steel); // counterweight stub
  return b.geometry();
}

function ledGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  b.box(0, -0.65, 0, 1.3, 0.65, 0.17, TC.dark);
  const nFrame = b.pos.length / 3;
  const z = -0.18;
  const G3 = [0.25, 2.6, 0.55] as const, R3 = [2.8, 0.18, 0.12] as const, A3 = [2.4, 1.5, 0.2] as const;
  const sym: number[] = new Array(nFrame).fill(0);
  const quad = (pts: number[][], c: readonly number[], s: number) => {
    b.quad([pts[0][0], pts[0][1], z], [pts[1][0], pts[1][1], z], [pts[2][0], pts[2][1], z], [pts[3][0], pts[3][1], z], c);
    for (let i = 0; i < 6; i++) sym.push(s);
  };
  // 1 · green arrow pointing down at the lane (shaft + head)
  quad([[-0.12, -0.15], [0.12, -0.15], [0.12, -0.7], [-0.12, -0.7]], G3, 1);
  quad([[-0.42, -0.65], [0.42, -0.65], [0, -1.15], [0, -1.15]], G3, 1);
  // 2 · red X
  const bar = (a: number) => {
    const c = Math.cos(a), s = Math.sin(a), L = 0.5, w = 0.09;
    const P = (x: number, y: number) => [x * c - y * s, -0.65 + x * s + y * c];
    quad([P(-L, -w), P(L, -w), P(L, w), P(-L, w)], R3, 2);
  };
  bar(Math.PI / 4);
  bar(-Math.PI / 4);
  // 3 · amber CASH: a coin (octagon fan) with three bars beside it
  for (let k = 0; k < 8; k++) {
    const a0 = (k / 8) * Math.PI * 2, a1 = ((k + 1) / 8) * Math.PI * 2, r = 0.38;
    quad([[-0.6, -0.65], [-0.6 + Math.cos(a0) * r, -0.65 + Math.sin(a0) * r], [-0.6 + Math.cos(a1) * r, -0.65 + Math.sin(a1) * r], [-0.6, -0.65]], A3, 3);
  }
  for (let k = 0; k < 3; k++) quad([[0, -0.38 - k * 0.27], [0.95, -0.38 - k * 0.27], [0.95, -0.5 - k * 0.27], [0, -0.5 - k * 0.27]], A3, 3);
  const g = b.geometry();
  g.setAttribute('aSym', new THREE.BufferAttribute(new Float32Array(sym), 1));
  return g;
}

/** Jam car: aJp 0 = fixed colour, 1 = paint, 2 = roof box (variant), 3 = tail light, 4 = headlight. */
function carGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  const jp: number[] = [];
  const tag = (n0: number, v: number) => {
    for (let i = n0; i < b.pos.length / 3; i++) jp.push(v);
  };
  let n0 = 0;
  // body (paint) + dark skirt
  b.box(0, 0.38, 0, 0.88, 0.32, 2.2, TC.white);
  tag(n0, 1);
  n0 = b.pos.length / 3;
  b.box(0, 0.12, 0, 0.84, 0.12, 2.0, TC.black);
  tag(n0, 0);
  n0 = b.pos.length / 3;
  // cabin (tapered: glass sides, paint roof)
  {
    const y0 = 0.7, y1 = 1.32, zf0 = 0.75, zf1 = 0.2, zr0 = -1.45, zr1 = -1.05, w0 = 0.84, w1 = 0.7;
    const F0L = [w0, y0, zf0], F0R = [-w0, y0, zf0], R0L = [w0, y0, zr0], R0R = [-w0, y0, zr0];
    const F1L = [w1, y1, zf1], F1R = [-w1, y1, zf1], R1L = [w1, y1, zr1], R1R = [-w1, y1, zr1];
    b.quad(F0R, F0L, F1L, F1R, TC.glass); // windscreen
    b.quad(R0L, R0R, R1R, R1L, TC.glass); // rear window
    b.quad(F0L, R0L, R1L, F1L, TC.glass); // left
    b.quad(R0R, F0R, F1R, R1R, TC.glass); // right
    tag(n0, 0);
    n0 = b.pos.length / 3;
    b.quad(F1R, F1L, R1L, R1R, TC.white); // roof
    tag(n0, 1);
    n0 = b.pos.length / 3;
  }
  // roof box (variant)
  b.box(0, 1.32, -0.45, 0.45, 0.2, 0.85, TC.dark);
  tag(n0, 2);
  n0 = b.pos.length / 3;
  // tail lights + headlights (quads on the end faces)
  b.quad([0.8, 0.5, -2.21], [0.45, 0.5, -2.21], [0.45, 0.64, -2.21], [0.8, 0.64, -2.21], [0.55, 0.04, 0.03]);
  b.quad([-0.45, 0.5, -2.21], [-0.8, 0.5, -2.21], [-0.8, 0.64, -2.21], [-0.45, 0.64, -2.21], [0.55, 0.04, 0.03]);
  tag(n0, 3);
  n0 = b.pos.length / 3;
  b.quad([0.45, 0.5, 2.21], [0.8, 0.5, 2.21], [0.8, 0.62, 2.21], [0.45, 0.62, 2.21], [0.9, 0.9, 0.85]);
  b.quad([-0.8, 0.5, 2.21], [-0.45, 0.5, 2.21], [-0.45, 0.62, 2.21], [-0.8, 0.62, 2.21], [0.9, 0.9, 0.85]);
  tag(n0, 4);
  const g = b.geometry();
  g.setAttribute('aJp', new THREE.BufferAttribute(new Float32Array(jp), 1));
  return g;
}

function blockGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  b.box(0, 0.5, 0, 0.5, 0.5, 0.5, TC.white);
  return b.geometry();
}

function ledMaterial(): THREE.MeshBasicMaterial {
  return sharedMaterial('tollgate.led', () => {
    const m = new THREE.MeshBasicMaterial({ vertexColors: true });
    m.onBeforeCompile = (shader) => {
      shader.uniforms.uTollT = JAM_U.uTollT;
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
attribute float aSym;
attribute float aLed;
uniform float uTollT;`,
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
{
  // aLed: 0 dark, 1 arrow, 2 X, 3 CASH; +4 = flickering (smoke / dying power)
  float st = aLed;
  float flick = 1.0;
  if (st > 3.5) {
    st -= 4.0;
    flick = step(0.45, fract(sin(floor(uTollT * 9.0) * 12.9898 + float(gl_InstanceID) * 78.233) * 43758.5453));
  }
  if (aSym > 0.5 && (abs(aSym - st) > 0.1 || flick < 0.5)) transformed = vec3(0.0);
}`,
        );
    };
    m.customProgramCacheKey = () => 'tollgate.led';
    return m;
  });
}

function jamMaterial(): THREE.MeshStandardMaterial {
  return sharedMaterial('tollgate.jam', () => {
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.42, metalness: 0.15 });
    m.onBeforeCompile = (shader) => {
      shader.uniforms.uJam = JAM_U.uJam;
      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
attribute float aJp;
attribute vec4 aSlot;
uniform vec4 uJam;
varying float vTail;
varying float vHead;
float jh(float n) { return fract(sin(n) * 43758.5453123); }`,
        )
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
// aSlot: x = jam coordinate u (m, grows toward the gate), y = slot index in its lane, z = hidden, w = lane
float jc = uJam.x * uJam.y + aSlot.x * uJam.z;
float cyc = floor(jc / 3.0);
float f3 = jc - cyc * 3.0;
float jk = floor(f3);
float jf = f3 - jk;
float jg = smoothstep(0.0, 0.35, jf);
float jid = aSlot.y - cyc + aSlot.w * 7919.0;
float h1 = jh(jid * 12.9898), h2 = jh(jid * 78.233 + 1.7), h3 = jh(jid * 37.719 + 4.1), h4 = jh(jid * 93.989 + 2.3);
// size class: hatch / sedan / SUV / van
vec3 sc = h2 < 0.35 ? vec3(0.95, 0.96, 0.86) : h2 < 0.7 ? vec3(1.0, 1.0, 1.0) : h2 < 0.9 ? vec3(1.06, 1.22, 1.06) : vec3(1.08, 1.42, 1.12);
if (aJp > 1.5 && aJp < 2.5 && h3 > 0.32) transformed = vec3(0.0);
transformed *= sc;
transformed.x += (h4 - 0.5) * 0.7;
transformed.z += (jk + jg) / 3.0 * uJam.w;
if (aSlot.z > 0.5) transformed = vec3(0.0);
vTail = aJp > 2.5 && aJp < 3.5 ? (jf < 0.35 ? 0.25 : 1.0) : 0.0;
vHead = aJp > 3.5 ? 1.0 : 0.0;
#ifdef USE_COLOR
if (aJp > 0.5 && aJp < 1.5) {
  float pk = floor(h1 * 10.0);
  vec3 paint = pk < 1.0 ? vec3(0.92, 0.92, 0.9) : pk < 2.0 ? vec3(0.08, 0.08, 0.09) : pk < 3.0 ? vec3(0.6, 0.62, 0.65)
    : pk < 4.0 ? vec3(0.75, 0.1, 0.08) : pk < 5.0 ? vec3(0.1, 0.22, 0.55) : pk < 6.0 ? vec3(0.95, 0.42, 0.35)
    : pk < 7.0 ? vec3(0.4, 0.75, 0.62) : pk < 8.0 ? vec3(0.95, 0.8, 0.35) : pk < 9.0 ? vec3(0.35, 0.55, 0.8) : vec3(0.82, 0.8, 0.74);
  vColor.rgb *= paint;
}
#endif`,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
varying float vTail;
varying float vHead;`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
totalEmissiveRadiance += vec3(1.0, 0.06, 0.03) * vTail * (0.5 + 3.0 * uNight) + vec3(1.0, 0.95, 0.8) * vHead * (0.1 + 2.5 * uNight);`,
        );
    };
    m.customProgramCacheKey = () => 'tollgate.jam';
    patchChainMaterial(m, 'tollgate.jam'); // declares uNight + the W04 far squash / haze
    return m;
  });
}

let kit: TollKit | null = null;

export function tollKit(ctx: GameContext): TollKit {
  if (kit) return kit;
  kit = {
    mat: worksKit(ctx).mat,
    led: ledMaterial(),
    jam: jamMaterial(),
    flash: sharedMaterial('tollgate.flash', () => new THREE.PointsMaterial({ color: 0xffffff, size: 1.6, sizeAttenuation: true, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false })),
    block: blockGeometry(),
    booth: boothGeometry(),
    arm: armGeometry(),
    ledBox: ledGeometry(),
    car: carGeometry(),
  };
  // (instanced warm-ups need the instance attributes: the LED / jam geometries carry theirs at build time)
  const ledG = kit.ledBox.clone();
  ledG.setAttribute('aLed', new THREE.InstancedBufferAttribute(new Float32Array(1), 1));
  const carG = kit.car.clone();
  carG.setAttribute('aSlot', new THREE.InstancedBufferAttribute(new Float32Array(4), 4));
  warmMaterials(ctx, [
    { material: kit.mat, instanced: 'color', geometry: kit.block, shadow: true },
    { material: kit.mat, instanced: true, geometry: kit.booth, shadow: true },
    { material: kit.led, instanced: true, geometry: ledG },
    { material: kit.jam, instanced: true, geometry: carG, shadow: true },
    { material: kit.flash, points: true },
  ]);
  void GLOBAL_UNIFORMS;
  return kit;
}
