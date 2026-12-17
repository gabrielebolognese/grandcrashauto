import * as THREE from 'three';
import { sharedMaterial } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';
import type { GameContext } from '../../game/contracts';
import { worksKit } from '../works/kit';
import { GeoB } from '../works/geo';

/**
 * T5-N07 · shared geometries + materials of every Sea Tube (built once, never disposed: tubes share them).
 * Segment frame: x lateral (symmetric; instance scale x = W / KW), y up from the road centreline, z ∈ [0, 1] along
 * the tube (instance scale z = the segment's length). Materials: the works vertex-colour material (lining, shell,
 * gallery frame, vent islands, towers), `light` (unlit strips + lamps + exit signs × instance colour = section power),
 * `glass` (acrylic: tinted, fresnel, per-instance crack `aCrack`), `fan` (jet fans: blades spin in the vertex shader
 * while the instance's `aRun` is 1), `sig` (lane signals: green arrows / red X, unlit).
 */
export const KW = 15.45; // design half width of the bore pair (halfPavedMax(3 lanes) + 0.4)
export const KH = 8.7; // crown height
/** the lining profile (chunkBuild's tunnel arch): right → left over the top */
export const PROF: [number, number][] = [[1, -0.6], [1, 1.1], [1, 5.2], [0.72, 7.6], [0.32, KH], [-0.32, KH], [-0.72, 7.6], [-1, 5.2], [-1, 1.1], [-1, -0.6]];
export const SHELL = { x: KW + 1.3, y0: -1.6, y1: KH + 1.4 };

export interface TubeKit {
  mat: THREE.MeshStandardMaterial;
  light: THREE.MeshBasicMaterial;
  glass: THREE.MeshStandardMaterial;
  fan: THREE.MeshStandardMaterial;
  sig: THREE.MeshBasicMaterial;
  /** concrete segment: twin-bore lining + centre wall + outer shell + joint collar + door / niche */
  bore: THREE.BufferGeometry;
  /** gallery segment frame: low walls, centre wall, steel ribs every 1/20, base */
  gallery: THREE.BufferGeometry;
  /** one glass pane group (unit z): the arch over both bores (x ∈ ±KW, outside the centre wall) */
  pane: THREE.BufferGeometry;
  /** light strips + ceiling lamps + exit signs of one segment (unit z) */
  lights: THREE.BufferGeometry;
  /** a jet fan (2.4 m long, Ø 1.2 m), origin at its centre, axis z */
  fanGeo: THREE.BufferGeometry;
  /** lane signal box faces −z: arrow / cross */
  arrow: THREE.BufferGeometry;
  cross: THREE.BufferGeometry;
  /** vent tower: 40 m, origin at its foot (y = 0), white with a coral crown */
  tower: THREE.BufferGeometry;
}

const K = {
  tile: [0.96, 0.92, 0.84] as const,
  band: [1.0, 0.47, 0.4] as const,
  wall: [0.86, 0.84, 0.8] as const,
  ceil: [0.36, 0.37, 0.4] as const,
  shell: [0.62, 0.62, 0.6] as const,
  shellTop: [0.55, 0.57, 0.55] as const,
  collar: [0.48, 0.47, 0.46] as const,
  steel: [0.42, 0.45, 0.5] as const,
  dark: [0.08, 0.08, 0.09] as const,
  green: [0.2, 0.85, 0.4] as const,
  door: [0.3, 0.62, 0.42] as const,
  white: [0.95, 0.96, 0.97] as const,
  rock: [0.42, 0.4, 0.38] as const,
  slab: [0.74, 0.72, 0.68] as const,
  pad: [0.3, 0.32, 0.35] as const,
  yellow: [0.98, 0.78, 0.1] as const,
  coral: [1.0, 0.47, 0.4] as const,
};

/** inward lining quads of the profile between z0 and z1 (x scaled by w), colours per profile edge */
function lining(b: GeoB, z0: number, z1: number, cols: readonly (readonly number[])[], from = 0, to = PROF.length - 1): void {
  for (let q = from; q < to; q++) {
    const [xa, ya] = PROF[q], [xb, yb] = PROF[q + 1];
    b.quad([xa * KW, ya, z0], [xb * KW, yb, z0], [xb * KW, yb, z1], [xa * KW, ya, z1], cols[q]);
  }
}

function boreGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  const cols = [K.wall, K.tile, K.wall, K.ceil, K.ceil, K.ceil, K.wall, K.tile, K.wall];
  lining(b, 0, 1, cols);
  // coral band on both walls (just inside the lining)
  for (const sd of [1, -1]) {
    const x = sd * (KW - 0.03);
    if (sd > 0) b.quad([x, 2.2, 0], [x, 2.6, 0], [x, 2.6, 1], [x, 2.2, 1], K.band);
    else b.quad([x, 2.6, 0], [x, 2.2, 0], [x, 2.2, 1], [x, 2.6, 1], K.band);
  }
  // centre wall (between the bores): both faces + top
  for (const sd of [1, -1]) {
    const x = sd * 0.45;
    if (sd > 0) b.quad([x, -0.6, 0], [x, -0.6, 1], [x, KH, 1], [x, KH, 0], K.wall);
    else b.quad([x, -0.6, 1], [x, -0.6, 0], [x, KH, 0], [x, KH, 1], K.wall);
    const xb = sd * 0.47;
    if (sd > 0) b.quad([xb, 2.2, 1], [xb, 2.6, 1], [xb, 2.6, 0], [xb, 2.2, 0], K.band);
    else b.quad([xb, 2.2, 0], [xb, 2.6, 0], [xb, 2.6, 1], [xb, 2.2, 1], K.band);
  }
  // outer shell (faces out): sides + roof, joint collars at both ends
  const X = SHELL.x, Y0 = SHELL.y0, Y1 = SHELL.y1;
  b.quad([X, Y0, 0], [X, Y1, 0], [X, Y1, 1], [X, Y0, 1], K.shell);
  b.quad([-X, Y0, 1], [-X, Y1, 1], [-X, Y1, 0], [-X, Y0, 0], K.shell);
  b.quad([X, Y1, 0], [-X, Y1, 0], [-X, Y1, 1], [X, Y1, 1], K.shellTop);
  b.quad([X, Y0, 1], [-X, Y0, 1], [-X, Y0, 0], [X, Y0, 0], K.shell);
  // open ends: the concrete ring between lining and shell (seen only at a floated segment / a broken joint)
  for (const z of [0, 1]) {
    const P = (x: number, y: number) => [x, y, z];
    b.quad(P(KW, Y0), P(X, Y0), P(X, Y1), P(KW, Y1), K.collar);
    b.quad(P(-X, Y0), P(-KW, Y0), P(-KW, Y1), P(-X, Y1), K.collar);
    b.quad(P(-KW, KH), P(KW, KH), P(KW, Y1), P(-KW, Y1), K.collar);
    b.quad(P(-KW, Y0), P(KW, Y0), P(KW, -0.6), P(-KW, -0.6), K.collar);
  }
  // joint collars: a ring band around the shell at both ends
  for (const z of [0.004, 0.996]) {
    b.box(0, Y1 + 0.12, z, X + 0.25, 0.12, 0.004, K.collar);
    b.box(0, Y0 - 0.12, z, X + 0.25, 0.12, 0.004, K.collar);
    for (const sd of [1, -1]) b.box(sd * (X + 0.12), (Y0 + Y1) / 2, z, 0.12, (Y1 - Y0) / 2, 0.004, K.collar);
  }
  // emergency niche + cross-passage door at mid segment (each bore side of the centre wall + the outer wall niche)
  for (const sd of [1, -1]) {
    b.box(sd * 0.5, 1.2, 0.5, 0.05, 1.2, 0.006, K.door); // door
    b.box(sd * 0.52, 2.65, 0.5, 0.04, 0.18, 0.004, K.green); // EXIT sign (lit by the lights mesh too)
    b.box(sd * (KW - 0.1), 1.4, 0.25, 0.06, 1.3, 0.012, K.dark); // niche
  }
  return b.geometry();
}

function galleryGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  // low concrete walls up to 1.1 m + the floor edge
  for (const sd of [1, -1]) {
    const x = sd * KW;
    if (sd > 0) b.quad([x, -0.6, 0], [x, 1.1, 0], [x, 1.1, 1], [x, -0.6, 1], K.tile);
    else b.quad([x, -0.6, 1], [x, 1.1, 1], [x, 1.1, 0], [x, -0.6, 0], K.tile);
    const xo = sd * SHELL.x;
    if (sd > 0) b.quad([xo, SHELL.y0, 0], [xo, 1.1, 0], [xo, 1.1, 1], [xo, SHELL.y0, 1], K.shell);
    else b.quad([xo, SHELL.y0, 1], [xo, 1.1, 1], [xo, 1.1, 0], [xo, SHELL.y0, 0], K.shell);
    // sill (top of the low wall, outside the glass)
    b.quad([x, 1.1, 0], [xo, 1.1, 0], [xo, 1.1, 1], [x, 1.1, 1], K.collar);
  }
  b.quad([SHELL.x, SHELL.y0, 1], [-SHELL.x, SHELL.y0, 1], [-SHELL.x, SHELL.y0, 0], [SHELL.x, SHELL.y0, 0], K.shell);
  // centre wall (steel-clad here) + its cap
  for (const sd of [1, -1]) {
    const x = sd * 0.45;
    if (sd > 0) b.quad([x, -0.6, 0], [x, -0.6, 1], [x, KH, 1], [x, KH, 0], K.steel);
    else b.quad([x, -0.6, 1], [x, -0.6, 0], [x, KH, 0], [x, KH, 1], K.steel);
  }
  b.box(0, KH + 0.25, 0.5, 0.6, 0.25, 0.5, K.steel);
  // steel ribs every 1/20 of the segment, following the arch (outside the glass by 5 cm)
  const N = 20;
  for (let k = 0; k <= N; k++) {
    const z = k / N;
    const w = k === 0 || k === N ? 0.012 : 0.0025;
    for (let q = 1; q < PROF.length - 2; q++) {
      const [xa, ya] = PROF[q], [xb, yb] = PROF[q + 1];
      const ga = [xa * (KW + 0.15), ya + (ya > 5 ? 0.12 : 0), z], gb = [xb * (KW + 0.15), yb + (yb > 5 ? 0.12 : 0), z];
      barZ(b, ga, gb, 0.16, w, K.steel);
    }
  }
  return b.geometry();
}

/** A bar a → b in the x/y plane with half thickness t (in that plane) and half depth dz along z. */
function barZ(b: GeoB, a: number[], c: number[], t: number, dz: number, k: readonly number[]): void {
  const dx = c[0] - a[0], dy = c[1] - a[1];
  const L = Math.sqrt(dx * dx + dy * dy) || 1;
  const nx = (-dy / L) * t, ny = (dx / L) * t;
  const z0 = a[2] - dz, z1 = a[2] + dz;
  const A0 = [a[0] - nx, a[1] - ny], A1 = [a[0] + nx, a[1] + ny], C0 = [c[0] - nx, c[1] - ny], C1 = [c[0] + nx, c[1] + ny];
  b.quad([A1[0], A1[1], z0], [C1[0], C1[1], z0], [C1[0], C1[1], z1], [A1[0], A1[1], z1], k);
  b.quad([A0[0], A0[1], z1], [C0[0], C0[1], z1], [C0[0], C0[1], z0], [A0[0], A0[1], z0], k);
  b.quad([A0[0], A0[1], z0], [C0[0], C0[1], z0], [C1[0], C1[1], z0], [A1[0], A1[1], z0], k);
  b.quad([A1[0], A1[1], z1], [C1[0], C1[1], z1], [C0[0], C0[1], z1], [A0[0], A0[1], z1], k);
}

function paneGeometry(): THREE.BufferGeometry {
  // the arch from the sill (1.1 m) over the top to the other sill: inner face only (double-sided material)
  const pos: number[] = [];
  const uv: number[] = [];
  let u = 0;
  const seg: number[] = [0];
  for (let q = 1; q < PROF.length - 2; q++) {
    const [xa, ya] = PROF[q], [xb, yb] = PROF[q + 1];
    u += Math.sqrt((xb - xa) * (xb - xa) * KW * KW + (yb - ya) * (yb - ya));
    seg.push(u);
  }
  for (let q = 1; q < PROF.length - 2; q++) {
    const [xa, ya] = PROF[q], [xb, yb] = PROF[q + 1];
    const ua = seg[q - 1] / u, ub = seg[q] / u;
    const A = [xa * (KW + 0.05), ya, 0], B = [xb * (KW + 0.05), yb, 0], Cc = [xb * (KW + 0.05), yb, 1], D = [xa * (KW + 0.05), ya, 1];
    pos.push(...A, ...B, ...Cc, ...A, ...Cc, ...D);
    uv.push(ua, 0, ub, 0, ub, 1, ua, 0, ub, 1, ua, 1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(uv), 2));
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

function lightsGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  const strip = [1.0, 0.86, 0.62] as const;
  // wall strips (both outer walls + both faces of the centre wall), facing into the bores
  for (const sd of [1, -1]) {
    const x = sd * (KW - 0.06);
    if (sd > 0) b.quad([x, 4.75, 0], [x, 5.05, 0], [x, 5.05, 1], [x, 4.75, 1], strip);
    else b.quad([x, 5.05, 0], [x, 4.75, 0], [x, 4.75, 1], [x, 5.05, 1], strip);
    const xc = sd * 0.5;
    if (sd > 0) b.quad([xc, 4.75, 1], [xc, 5.05, 1], [xc, 5.05, 0], [xc, 4.75, 0], strip);
    else b.quad([xc, 4.75, 0], [xc, 5.05, 0], [xc, 5.05, 1], [xc, 4.75, 1], strip);
  }
  // ceiling lamps: two rows per bore, every 1/20
  for (let k = 0; k < 20; k++) {
    const z = (k + 0.5) / 20;
    for (const x of [-0.62 * KW, -0.3 * KW, 0.3 * KW, 0.62 * KW]) b.box(x, 8.0 - Math.abs(x) * 0.02, z, 0.35, 0.06, 0.003, strip);
  }
  // exit signs (green) by the doors + niches
  for (const sd of [1, -1]) {
    b.box(sd * 0.53, 2.65, 0.5, 0.03, 0.17, 0.0035, K.green);
    b.box(sd * (KW - 0.12), 3.0, 0.25, 0.03, 0.17, 0.0035, K.green);
  }
  return b.geometry();
}

function fanGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  const R = 0.62, N = 10;
  const spin: number[] = [];
  const pushSpin = (v: number, count: number) => {
    for (let i = 0; i < count; i++) spin.push(v);
  };
  for (let i = 0; i < N; i++) {
    const a0 = (i / N) * Math.PI * 2, a1 = ((i + 1) / N) * Math.PI * 2;
    const p = (a: number, z: number) => [Math.cos(a) * R, Math.sin(a) * R, z];
    b.quad(p(a0, -1.2), p(a1, -1.2), p(a1, 1.2), p(a0, 1.2), K.steel);
  }
  pushSpin(0, b.pos.length / 3);
  // mount
  b.box(0, R + 0.25, 0, 0.12, 0.25, 0.6, K.dark);
  pushSpin(0, b.pos.length / 3 - spin.length);
  // blades (both ends)
  for (const z of [-1.0, 1.0]) for (let k = 0; k < 4; k++) {
    const a = (k / 4) * Math.PI * 2;
    const ca = Math.cos(a), sa = Math.sin(a);
    const P = (r: number, w: number) => [ca * r - sa * w, sa * r + ca * w, z];
    b.quad(P(0.05, -0.08), P(0.58, -0.14), P(0.58, 0.14), P(0.05, 0.08), K.dark);
  }
  pushSpin(1, b.pos.length / 3 - spin.length);
  const g = b.geometry();
  g.setAttribute('aSpin', new THREE.BufferAttribute(new Float32Array(spin), 1));
  return g;
}

function signalGeometry(cross: boolean): THREE.BufferGeometry {
  const b = new GeoB();
  b.box(0, 0, 0.12, 0.6, 0.6, 0.1, K.dark);
  const k = cross ? ([3.2, 0.25, 0.2] as const) : ([0.3, 2.6, 0.45] as const);
  if (cross) {
    for (const s of [1, -1]) {
      const a = [-0.42, -0.42 * s, 0], c = [0.42, 0.42 * s, 0];
      barZ(b, a, c, 0.07, 0.01, k);
    }
  } else {
    barZ(b, [0, 0.42, 0], [0, -0.3, 0], 0.07, 0.01, k);
    barZ(b, [-0.3, -0.04, 0], [0, -0.42, 0], 0.07, 0.01, k);
    barZ(b, [0.3, -0.04, 0], [0, -0.42, 0], 0.07, 0.01, k);
  }
  return b.geometry();
}

function towerGeometry(): THREE.BufferGeometry {
  const b = new GeoB();
  const H = 40;
  // tapered square shaft in 4 drums, louvre bands, coral crown
  for (let k = 0; k < 4; k++) {
    const y0 = (k * H) / 4, y1 = ((k + 1) * H) / 4 - 0.4;
    const w = 4.2 - k * 0.35;
    b.box(0, (y0 + y1) / 2, 0, w, (y1 - y0) / 2, w, K.white);
    b.box(0, y1 + 0.2, 0, w + 0.15, 0.2, w + 0.15, K.slab);
    for (let l = 0; l < 3; l++) b.box(0, y0 + 2.5 + l * 2.4, 0, w + 0.05, 0.35, w + 0.05, K.collar);
  }
  b.box(0, H + 1.2, 0, 3.2, 1.2, 3.2, K.coral);
  b.box(0, H + 2.6, 0, 2.2, 0.2, 2.2, K.white);
  return b.geometry();
}

function lightMaterial(): THREE.MeshBasicMaterial {
  return sharedMaterial('seatube.light', () => new THREE.MeshBasicMaterial({ vertexColors: true }));
}

function glassMaterial(): THREE.MeshStandardMaterial {
  return sharedMaterial('seatube.glass', () => {
    const m = new THREE.MeshStandardMaterial({ color: 0x9fe6dc, roughness: 0.04, metalness: 0.25, transparent: true, opacity: 0.16, side: THREE.DoubleSide, depthWrite: false });
    m.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aCrack;\nvarying float vCrack;\nvarying vec2 vGUv;\nvarying vec3 vVd;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvCrack = aCrack;\nvGUv = uv;')
        .replace('#include <fog_vertex>', '#include <fog_vertex>\nvVd = normalize(-mvPosition.xyz);');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uTime;\nvarying float vCrack;\nvarying vec2 vGUv;\nvarying vec3 vVd;')
        .replace(
          '#include <opaque_fragment>',
          `// fresnel: the acrylic reads at grazing angles; cracks: a star of bright lines that spreads with aCrack
  float fr = pow(1.0 - abs(dot(normalize(normal), vVd)), 3.0);
  vec2 p = vec2(vGUv.x * 26.0, vGUv.y * 6.0);
  vec2 c = vec2(13.0, 3.0);
  vec2 d = p - c;
  float ang = atan(d.y, d.x);
  float rays = abs(sin(ang * 7.0 + floor(length(d) * 0.7) * 1.7));
  float ring = abs(fract(length(d) * 0.9) - 0.5);
  float crack = vCrack * (step(rays, 0.06 + 0.05 * vCrack) + step(ring, 0.03) * step(length(d), 9.0 * vCrack)) * step(length(d), 3.0 + 14.0 * vCrack);
  outgoingLight = mix(outgoingLight, vec3(0.92, 0.98, 1.0), clamp(crack, 0.0, 1.0));
  diffuseColor.a = clamp(diffuseColor.a + fr * 0.45 + crack * 0.8 + vCrack * 0.12, 0.0, 1.0);
  #include <opaque_fragment>`,
        );
    };
    m.customProgramCacheKey = () => 'seatube.glass';
    return m;
  });
}

function fanMaterial(): THREE.MeshStandardMaterial {
  return sharedMaterial('seatube.fan', () => {
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.6, metalness: 0.3 });
    m.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = GLOBAL_UNIFORMS.uTime;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nuniform float uTime;\nattribute float aSpin;\nattribute float aRun;')
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
  if (aSpin > 0.5) {
    float a = uTime * 14.0 * aRun;
    float cs = cos(a), sn = sin(a);
    transformed.xy = vec2(cs * transformed.x - sn * transformed.y, sn * transformed.x + cs * transformed.y);
  }`,
        );
    };
    m.customProgramCacheKey = () => 'seatube.fan';
    return m;
  });
}

function sigMaterial(): THREE.MeshBasicMaterial {
  return sharedMaterial('seatube.sig', () => new THREE.MeshBasicMaterial({ vertexColors: true }));
}

let kit: TubeKit | null = null;

export function tubeKit(ctx: GameContext): TubeKit {
  if (kit) return kit;
  const fanGeo = fanGeometry();
  fanGeo.setAttribute('aRun', new THREE.InstancedBufferAttribute(new Float32Array(1).fill(1), 1));
  const pane = paneGeometry();
  pane.setAttribute('aCrack', new THREE.InstancedBufferAttribute(new Float32Array(1), 1));
  kit = {
    mat: worksKit(ctx).mat,
    light: lightMaterial(),
    glass: glassMaterial(),
    fan: fanMaterial(),
    sig: sigMaterial(),
    bore: boreGeometry(),
    gallery: galleryGeometry(),
    pane,
    lights: lightsGeometry(),
    fanGeo,
    arrow: signalGeometry(false),
    cross: signalGeometry(true),
    tower: towerGeometry(),
  };
  warmMaterials(ctx, [
    { material: kit.mat, instanced: true, geometry: kit.bore, shadow: true },
    { material: kit.light, instanced: 'color', geometry: kit.lights },
    { material: kit.glass, instanced: true, geometry: kit.pane },
    { material: kit.fan, instanced: true, geometry: kit.fanGeo },
    { material: kit.sig, instanced: true, geometry: kit.arrow },
  ]);
  return kit;
}

/** Vent island (merged, ABSOLUTE-free: centred at the origin, y = 0 at the water surface): rock-armour ring, concrete
 *  platform (+3 m), helipad, hatch, shaft housing; `depth` = water depth under it (the base reaches the floor). */
export function islandGeometry(b: GeoB, ox: number, oy: number, oz: number, depth: number, yaw: number): void {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const P = (x: number, y: number, z: number) => [ox + x * cy + z * sy, oy + y, oz - x * sy + z * cy];
  const R0 = 34, R1 = 26, N = 18;
  const top = 3;
  for (let i = 0; i < N; i++) {
    const a0 = (i / N) * Math.PI * 2, a1 = ((i + 1) / N) * Math.PI * 2;
    const c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
    // rock-armour slope (from the floor to the platform edge, jittered by colour)
    const k = i % 3 === 0 ? K.rock : i % 3 === 1 ? ([0.5, 0.48, 0.45] as const) : ([0.36, 0.35, 0.34] as const);
    b.quad(P(c0 * (R0 + depth * 0.6), -depth, s0 * (R0 + depth * 0.6)), P(c1 * (R0 + depth * 0.6), -depth, s1 * (R0 + depth * 0.6)), P(c1 * R1, top - 0.6, s1 * R1), P(c0 * R1, top - 0.6, s0 * R1), k);
    // platform top + edge
    b.tri(P(0, top, 0), P(c1 * R1, top, s1 * R1), P(c0 * R1, top, s0 * R1), K.slab);
    b.quad(P(c0 * R1, top - 0.6, s0 * R1), P(c1 * R1, top - 0.6, s1 * R1), P(c1 * R1, top, s1 * R1), P(c0 * R1, top, s0 * R1), K.collar);
  }
  // helipad (dark disc + yellow ring + H), off to one side
  const hx = 0, hz = -13;
  for (let i = 0; i < 16; i++) {
    const a0 = (i / 16) * Math.PI * 2, a1 = ((i + 1) / 16) * Math.PI * 2;
    b.tri(P(hx, top + 0.04, hz), P(hx + Math.cos(a1) * 8, top + 0.04, hz + Math.sin(a1) * 8), P(hx + Math.cos(a0) * 8, top + 0.04, hz + Math.sin(a0) * 8), K.pad);
    b.quad(P(hx + Math.cos(a0) * 7.2, top + 0.06, hz + Math.sin(a0) * 7.2), P(hx + Math.cos(a0) * 7.8, top + 0.06, hz + Math.sin(a0) * 7.8), P(hx + Math.cos(a1) * 7.8, top + 0.06, hz + Math.sin(a1) * 7.8), P(hx + Math.cos(a1) * 7.2, top + 0.06, hz + Math.sin(a1) * 7.2), K.yellow);
  }
  const H = (x0: number, z0: number, x1: number, z1: number) => b.quad(P(x0, top + 0.08, z0), P(x0, top + 0.08, z1), P(x1, top + 0.08, z1), P(x1, top + 0.08, z0), K.white);
  H(-2.4, -16, -1.6, -10);
  H(1.6, -16, 2.4, -10);
  H(-1.6, -13.4, 1.6, -12.6);
  // access hatch + a small control house with a coral roof
  const box = (x: number, y: number, z: number, hx2: number, hy: number, hz2: number, k: readonly number[]) => {
    const c = P(x, y, z);
    b.box(c[0], c[1], c[2], hx2, hy, hz2, k);
  };
  box(12, top + 0.3, 8, 1.2, 0.3, 1.2, K.steel);
  box(-12, top + 2, 10, 4, 2, 3, K.white);
  box(-12, top + 4.2, 10, 4.4, 0.25, 3.4, K.coral);
}
