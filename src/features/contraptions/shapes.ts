import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { GLOBAL_UNIFORMS } from '../../core/uniforms';

/**
 * G08 · Unit geometries, canvas textures and materials of the contraption pieces (all generated in code, original
 * looks). Every geometry is centred on its origin at unit size: instances scale it to the piece's edges.
 *  - domino: an ivory tile with real pips (4 faces in one atlas, picked per instance through `aTile`), tinted by the
 *    instance colour (rainbow walls keep their pips); the thin edges use the plain strip of the atlas.
 *  - pin: a lathed bowling pin (white, two red neck stripes), 1 m tall.
 *  - barrel: ribbed steel drum (plain, tinted) and the red explosive drum with a hazard band (own texture).
 *  - crate: an explosive crate (hazard frame, ⚠ face), flashes through its instance colour while the fuse burns.
 *  - tower: a box whose window grid keeps a constant size at any instance scale (UVs from the instance scale), lit
 *    windows glow at night (emissive × uNight).
 *  - cow: a blocky cannon cow (Friesian patches), 2.3 m long.
 */

export const DOMINO_TILES = 4;
const ATLAS_W = 1024;
const FACE_W = 224;

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  return [c, g];
}

function tex(c: HTMLCanvasElement, repeat = false): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.needsUpdate = true;
  return t;
}

/** Pip layouts on a 3 × 3 grid (index 0..8, row-major), for 0–6. */
const PIPS: number[][] = [[], [4], [0, 8], [0, 4, 8], [0, 2, 6, 8], [0, 2, 4, 6, 8], [0, 2, 3, 5, 6, 8]];
const TILE_FACES: [number, number][] = [
  [6, 6],
  [5, 3],
  [4, 1],
  [2, 5],
];

function dominoAtlas(): THREE.CanvasTexture {
  const [c, g] = canvas(ATLAS_W, 256);
  g.fillStyle = '#fbf7ec';
  g.fillRect(0, 0, ATLAS_W, 256);
  for (let k = 0; k < DOMINO_TILES; k++) {
    const x0 = k * FACE_W;
    // soft bevel frame
    g.strokeStyle = 'rgba(120,110,95,0.45)';
    g.lineWidth = 6;
    g.strokeRect(x0 + 6, 6, FACE_W - 12, 244);
    // centre bar + brass spinner
    g.fillStyle = '#2a2622';
    g.fillRect(x0 + 22, 124, FACE_W - 44, 8);
    g.fillStyle = '#c9a24a';
    g.beginPath();
    g.arc(x0 + FACE_W / 2, 128, 7, 0, Math.PI * 2);
    g.fill();
    const [a, b] = TILE_FACES[k];
    for (const [half, n] of [
      [0, a],
      [1, b],
    ] as [number, number][]) {
      const y0 = half === 0 ? 14 : 136;
      for (const p of PIPS[n]) {
        const cx = x0 + 40 + (p % 3) * ((FACE_W - 80) / 2);
        const cy = y0 + 18 + Math.floor(p / 3) * 34;
        g.fillStyle = '#1d1a17';
        g.beginPath();
        g.arc(cx, cy, 13, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = 'rgba(255,255,255,0.18)';
        g.beginPath();
        g.arc(cx - 3, cy - 4, 4, 0, Math.PI * 2);
        g.fill();
      }
    }
  }
  return tex(c);
}

function barrelTexture(explosive: boolean): THREE.CanvasTexture {
  const [c, g] = canvas(256, 256);
  // v = 0 at the bottom of the canvas texture's flipY → draw top-down: canvas y 0 = barrel top
  const body = explosive ? '#d8352a' : '#ffffff';
  g.fillStyle = body;
  g.fillRect(0, 0, 256, 256);
  // vertical brushed streaks
  for (let i = 0; i < 90; i++) {
    g.fillStyle = `rgba(${explosive ? '60,0,0' : '0,0,0'},${0.03 + Math.random() * 0.05})`;
    g.fillRect(Math.random() * 256, 0, 1 + Math.random() * 2, 256);
  }
  // two rolling ribs
  for (const y of [70, 186]) {
    g.fillStyle = 'rgba(0,0,0,0.28)';
    g.fillRect(0, y - 5, 256, 10);
    g.fillStyle = 'rgba(255,255,255,0.25)';
    g.fillRect(0, y - 5, 256, 3);
  }
  if (explosive) {
    // hazard band between the ribs: yellow / black diagonal stripes, a flame mark front and back
    g.save();
    g.beginPath();
    g.rect(0, 98, 256, 60);
    g.clip();
    g.fillStyle = '#ffd23a';
    g.fillRect(0, 98, 256, 60);
    g.fillStyle = '#1b1b1b';
    for (let x = -80; x < 300; x += 28) {
      g.beginPath();
      g.moveTo(x, 98);
      g.lineTo(x + 14, 98);
      g.lineTo(x + 14 + 60, 158);
      g.lineTo(x + 60, 158);
      g.closePath();
      g.fill();
    }
    g.restore();
    for (const cx of [64, 192]) {
      g.fillStyle = '#fff4e0';
      g.beginPath();
      g.arc(cx, 40, 17, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = '#d8352a';
      g.beginPath();
      g.moveTo(cx, 26);
      g.quadraticCurveTo(cx + 13, 40, cx + 6, 52);
      g.quadraticCurveTo(cx, 46, cx - 6, 52);
      g.quadraticCurveTo(cx - 13, 40, cx, 26);
      g.fill();
    }
  } else {
    g.fillStyle = 'rgba(0,0,0,0.12)';
    g.fillRect(0, 0, 256, 8);
    g.fillRect(0, 248, 256, 8);
  }
  return tex(c);
}

function crateTexture(): THREE.CanvasTexture {
  const [c, g] = canvas(256, 256);
  g.fillStyle = '#e4572e';
  g.fillRect(0, 0, 256, 256);
  // planks
  for (let y = 0; y < 256; y += 42) {
    g.fillStyle = 'rgba(0,0,0,0.16)';
    g.fillRect(0, y, 256, 3);
  }
  // hazard frame
  g.save();
  g.beginPath();
  g.rect(0, 0, 256, 256);
  g.rect(30, 30, 196, 196);
  g.clip('evenodd');
  g.fillStyle = '#ffd23a';
  g.fillRect(0, 0, 256, 256);
  g.fillStyle = '#1b1b1b';
  for (let x = -256; x < 512; x += 36) {
    g.beginPath();
    g.moveTo(x, 0);
    g.lineTo(x + 18, 0);
    g.lineTo(x + 18 + 256, 256);
    g.lineTo(x + 256, 256);
    g.closePath();
    g.fill();
  }
  g.restore();
  // ⚠ triangle
  g.fillStyle = '#fff4e0';
  g.beginPath();
  g.moveTo(128, 62);
  g.lineTo(196, 182);
  g.lineTo(60, 182);
  g.closePath();
  g.fill();
  g.fillStyle = '#1b1b1b';
  g.fillRect(121, 96, 14, 52);
  g.beginPath();
  g.arc(128, 164, 8, 0, Math.PI * 2);
  g.fill();
  return tex(c);
}

/** One window cell (glass + frame), tiled by the shader. Alpha channel unused; .emissive = the lit mask. */
function windowTextures(): [THREE.CanvasTexture, THREE.CanvasTexture] {
  const [c, g] = canvas(128, 128);
  const [e, ge] = canvas(128, 128);
  g.fillStyle = '#d9d2c5';
  g.fillRect(0, 0, 128, 128);
  ge.fillStyle = '#000';
  ge.fillRect(0, 0, 128, 128);
  // 2 × 2 windows per cell (a cell = 2 floors × 2 bays)
  for (let i = 0; i < 2; i++)
    for (let j = 0; j < 2; j++) {
      const x = 10 + i * 64;
      const y = 12 + j * 64;
      const grad = g.createLinearGradient(x, y, x + 44, y + 40);
      grad.addColorStop(0, '#7fb3cf');
      grad.addColorStop(1, '#3d6a86');
      g.fillStyle = grad;
      g.fillRect(x, y, 44, 40);
      g.fillStyle = 'rgba(255,255,255,0.35)';
      g.fillRect(x + 4, y + 4, 10, 32);
      if ((i + j * 3) % 3 !== 1) {
        ge.fillStyle = (i + j) % 2 ? '#ffd28a' : '#ffe9b8';
        ge.fillRect(x, y, 44, 40);
      }
    }
  return [tex(c, true), tex(e, true)];
}

// ─────────────────────────────── geometries ───────────────────────────────

/** Bowling pin profile (radius, y) for a 1 m pin with the base at y = 0. */
const PIN_PROFILE: [number, number][] = [
  [0, 0],
  [0.1, 0],
  [0.115, 0.03],
  [0.16, 0.14],
  [0.19, 0.28],
  [0.185, 0.36],
  [0.15, 0.47],
  [0.095, 0.58],
  [0.078, 0.64],
  [0.085, 0.7],
  [0.11, 0.8],
  [0.112, 0.86],
  [0.09, 0.94],
  [0.05, 0.985],
  [0, 1],
];

function pinGeometry(): THREE.BufferGeometry {
  const pts = PIN_PROFILE.map(([r, y]) => new THREE.Vector2(r, y));
  const g = new THREE.LatheGeometry(pts, 14);
  g.translate(0, -0.5, 0);
  const pos = g.getAttribute('position');
  const col = new Float32Array(pos.count * 3);
  const red = new THREE.Color(0xd23a2e);
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i) + 0.5;
    const stripe = (y > 0.6 && y < 0.635) || (y > 0.665 && y < 0.7);
    col[i * 3] = stripe ? red.r : 1;
    col[i * 3 + 1] = stripe ? red.g : 1;
    col[i * 3 + 2] = stripe ? red.b : 1;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.computeVertexNormals();
  return g;
}

function cowGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const white = new THREE.Color(0xf4efe6);
  const black = new THREE.Color(0x1f1c1a);
  const pink = new THREE.Color(0xe8a0a0);
  const horn = new THREE.Color(0xd8cfb8);
  const box = (w: number, h: number, d: number, x: number, y: number, z: number, c: THREE.Color) => {
    const b = new THREE.BoxGeometry(w, h, d);
    b.translate(x, y, z);
    const n = b.getAttribute('position').count;
    const arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      arr[i * 3] = c.r;
      arr[i * 3 + 1] = c.g;
      arr[i * 3 + 2] = c.b;
    }
    b.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    parts.push(b.index ? b.toNonIndexed() : b);
  };
  // body (z = forward), patches, head, legs, udder, tail, horns
  box(0.9, 0.75, 1.6, 0, 0.15, 0, white);
  box(0.92, 0.5, 0.55, 0, 0.3, 0.25, black);
  box(0.6, 0.45, 0.5, 0.17, 0.05, -0.45, black);
  box(0.5, 0.5, 0.55, 0, 0.35, 1.0, white);
  box(0.52, 0.22, 0.25, 0, 0.36, 1.06, black);
  box(0.36, 0.22, 0.16, 0, 0.2, 1.3, pink);
  box(0.08, 0.16, 0.08, 0.2, 0.65, 1.0, horn);
  box(0.08, 0.16, 0.08, -0.2, 0.65, 1.0, horn);
  for (const [x, z] of [
    [0.3, 0.55],
    [-0.3, 0.55],
    [0.3, -0.6],
    [-0.3, -0.6],
  ])
    box(0.18, 0.62, 0.18, x, -0.5, z, x > 0 && z < 0 ? black : white);
  box(0.3, 0.14, 0.3, 0, -0.27, -0.35, pink);
  box(0.06, 0.55, 0.06, 0, 0.05, -0.83, white);
  const g = mergeGeometries(parts, false)!;
  for (const p of parts) p.dispose();
  g.computeVertexNormals();
  return g;
}

// ─────────────────────────────── materials ───────────────────────────────

export interface KitLooks {
  dominoGeo: THREE.BufferGeometry;
  dominoMat: THREE.MeshStandardMaterial;
  pinGeo: THREE.BufferGeometry;
  pinMat: THREE.MeshStandardMaterial;
  barrelGeo: THREE.BufferGeometry;
  barrelMat: THREE.MeshStandardMaterial;
  barrelXMat: THREE.MeshStandardMaterial;
  crateGeo: THREE.BufferGeometry;
  crateMat: THREE.MeshStandardMaterial;
  towerGeo: THREE.BufferGeometry;
  towerMat: THREE.MeshStandardMaterial;
  cowGeo: THREE.BufferGeometry;
  cowMat: THREE.MeshStandardMaterial;
  /** Vertex-coloured static builds (ramps, loops, half-pipes, trampolines, cannons). */
  staticMat: THREE.MeshStandardMaterial;
  textures: THREE.Texture[];
}

export function makeLooks(): KitLooks {
  const textures: THREE.Texture[] = [];
  const atlas = dominoAtlas();
  textures.push(atlas);
  // the instanced `aTile` attribute (which pip face) is added by the piece pool (sized to its capacity)
  const dominoGeo = new THREE.BoxGeometry(1, 1, 1);
  const dominoMat = new THREE.MeshStandardMaterial({ map: atlas, roughness: 0.38, metalness: 0.02 });
  dominoMat.name = 'kit.domino';
  dominoMat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aTile;')
      .replace(
        '#include <uv_vertex>',
        `#include <uv_vertex>
#ifdef USE_MAP
  vMapUv = abs(normal.z) > 0.5 ? vec2((aTile * ${FACE_W.toFixed(1)} + uv.x * ${FACE_W.toFixed(1)}) / ${ATLAS_W.toFixed(1)}, uv.y) : vec2(0.95, uv.y);
#endif`,
      );
  };
  dominoMat.customProgramCacheKey = () => 'kit.domino.v1';

  const pinGeo = pinGeometry();
  const pinMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.22, metalness: 0.02 });
  pinMat.name = 'kit.pin';

  const barrelGeo = new THREE.CylinderGeometry(1, 1, 1, 16, 1, false);
  const bt = barrelTexture(false);
  const bx = barrelTexture(true);
  textures.push(bt, bx);
  const barrelMat = new THREE.MeshStandardMaterial({ map: bt, roughness: 0.45, metalness: 0.55 });
  barrelMat.name = 'kit.barrel';
  const barrelXMat = new THREE.MeshStandardMaterial({ map: bx, roughness: 0.4, metalness: 0.35 });
  barrelXMat.name = 'kit.barrel.x';

  const crateGeo = new THREE.BoxGeometry(1, 1, 1);
  const ct = crateTexture();
  textures.push(ct);
  const crateMat = new THREE.MeshStandardMaterial({ map: ct, roughness: 0.7, metalness: 0.05 });
  crateMat.name = 'kit.crate';

  const towerGeo = new THREE.BoxGeometry(1, 1, 1);
  const [wt, we] = windowTextures();
  textures.push(wt, we);
  const towerMat = new THREE.MeshStandardMaterial({ map: wt, emissiveMap: we, emissive: new THREE.Color(0xffc979), emissiveIntensity: 0.05, roughness: 0.55, metalness: 0.15 });
  towerMat.name = 'kit.tower';
  towerMat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader.replace(
      '#include <uv_vertex>',
      `#include <uv_vertex>
#ifdef USE_INSTANCING
  vec3 kitSc = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
#else
  vec3 kitSc = vec3(1.0);
#endif
  vec2 kitFace = abs(normal.x) > 0.5 ? kitSc.zy : abs(normal.z) > 0.5 ? kitSc.xy : vec2(0.0);
#ifdef USE_MAP
  vMapUv = uv * kitFace / vec2(7.0, 7.0);
#endif
#ifdef USE_EMISSIVEMAP
  vEmissiveMapUv = uv * kitFace / vec2(7.0, 7.0);
#endif`,
    );
  };
  towerMat.customProgramCacheKey = () => 'kit.tower.v1';

  const cowGeo = cowGeometry();
  const cowMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8, metalness: 0 });
  cowMat.name = 'kit.cow';

  // procedural builds: double-sided so a wrong winding never shows a hole (flat-shaded soup)
  const staticMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.06, side: THREE.DoubleSide });
  staticMat.name = 'kit.static';
  return { dominoGeo, dominoMat, pinGeo, pinMat, barrelGeo, barrelMat, barrelXMat, crateGeo, crateMat, towerGeo, towerMat, cowGeo, cowMat, staticMat, textures };
}

/** Night glow of the tower windows (material-level, once per frame). */
export function updateLooks(l: KitLooks): void {
  const n = GLOBAL_UNIFORMS.uNight?.value ?? 0;
  l.towerMat.emissiveIntensity = 0.04 + 1.3 * (typeof n === 'number' ? n : 0);
}
