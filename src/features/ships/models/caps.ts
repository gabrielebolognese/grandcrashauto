import * as THREE from 'three';
import type { ShipTemplate } from './template';

/**
 * SH03 (thin) · torn hull caps: where a ship snapped, a jagged cross-section closes the open hull shell (the ship
 * material is single-sided: without it you would look through the hull). Dark scorched interior, rust edge, deck
 * plates as lighter stripes, some decks still lit (a flickering warm glow from the shared material's emissive).
 * ~40 triangles per cap, one shared material (warmed at init), geometry owned by the visual that shows it.
 */

let MAT: THREE.MeshStandardMaterial | null = null;

/** The shared cap material (vertex colours, double sided, warm emissive that Ships flickers). */
export function capMaterial(): THREE.MeshStandardMaterial {
  if (!MAT) {
    MAT = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.88,
      metalness: 0.3,
      emissive: new THREE.Color(0xff8a3a),
      emissiveIntensity: 0.12,
      side: THREE.DoubleSide,
    });
    MAT.name = 'ships.cap';
  }
  return MAT;
}

/** Hull table values at a root-space z (linear between stations). */
function sectionAt(tpl: ShipTemplate, z: number): { keel: number; deck: number; hb: number } {
  const h = tpl.hull;
  const n = h.z.length;
  if (!n) return { keel: -tpl.spec.T, deck: tpl.deckY, hb: tpl.spec.B / 2 };
  if (z <= h.z[0]) return { keel: h.keelY[0], deck: h.deckY[0], hb: h.halfBreadth[0] };
  for (let i = 1; i < n; i++) {
    if (z <= h.z[i]) {
      const u = (z - h.z[i - 1]) / Math.max(1e-3, h.z[i] - h.z[i - 1]);
      return {
        keel: h.keelY[i - 1] + (h.keelY[i] - h.keelY[i - 1]) * u,
        deck: h.deckY[i - 1] + (h.deckY[i] - h.deckY[i - 1]) * u,
        hb: h.halfBreadth[i - 1] + (h.halfBreadth[i] - h.halfBreadth[i - 1]) * u,
      };
    }
  }
  return { keel: h.keelY[n - 1], deck: h.deckY[n - 1], hb: h.halfBreadth[n - 1] };
}

function rng(seed: number): () => number {
  let s = (seed >>> 0) || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 100000) / 100000;
  };
}

/**
 * The cap of the cut at root-space `zCut`; `facing` +1 = the open end looks toward +Z (the stern piece's torn bow end),
 * −1 toward −Z. Torn plates stick out up to 2.5 m along `facing`.
 */
export function buildCapGeometry(tpl: ShipTemplate, zCut: number, facing: 1 | -1, seed: number): THREE.BufferGeometry {
  const r = rng(seed * 7919 + Math.round(zCut * 10));
  const { keel, deck, hb } = sectionAt(tpl, zCut);
  const H = Math.max(1, deck - keel);
  const w = Math.max(0.4, hb * 1.02);
  const bil = Math.min(w * 0.45, H * 0.3);
  // outline (x, y): keel flat → bilge → side → deck edge → across the deck → back down the other side
  const pts: [number, number][] = [];
  const nb = 3;
  pts.push([-w + bil, keel], [0, keel], [w - bil, keel]);
  for (let i = 1; i <= nb; i++) {
    const a = (i / (nb + 1)) * Math.PI * 0.5;
    pts.push([w - bil + Math.sin(a) * bil, keel + bil - Math.cos(a) * bil]);
  }
  const sideN = Math.max(2, Math.round(H / 3));
  for (let i = 0; i <= sideN; i++) pts.push([w, keel + bil + ((H - bil) * i) / sideN]);
  const deckN = Math.max(2, Math.round((2 * w) / 4));
  for (let i = 1; i < deckN; i++) pts.push([w - (2 * w * i) / deckN, deck]);
  for (let i = sideN; i >= 0; i--) pts.push([-w, keel + bil + ((H - bil) * i) / sideN]);
  for (let i = nb; i >= 1; i--) {
    const a = (i / (nb + 1)) * Math.PI * 0.5;
    pts.push([-(w - bil + Math.sin(a) * bil), keel + bil - Math.cos(a) * bil]);
  }
  const pos: number[] = [];
  const col: number[] = [];
  const nor: number[] = [];
  const interior = [0.07, 0.055, 0.05];
  const rust = [0.32, 0.11, 0.05];
  const push = (x: number, y: number, z: number, c: number[]) => {
    pos.push(x, y, z);
    col.push(c[0], c[1], c[2]);
    nor.push(0, 0, facing);
  };
  const cx = 0;
  const cy = keel + H * 0.45;
  const cz = zCut - facing * 0.6;
  const n = pts.length;
  const jag: number[] = [];
  for (let i = 0; i < n; i++) jag.push(facing * (0.3 + r() * 2.2) * (r() < 0.25 ? 0.2 : 1));
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[j];
    // inward jitter so the torn edge isn't a clean line
    const k0 = 1 - r() * 0.06;
    const k1 = 1 - r() * 0.06;
    push(cx, cy, cz, interior);
    push(x0 * k0, cy + (y0 - cy) * k0, zCut + jag[i], rust);
    push(x1 * k1, cy + (y1 - cy) * k1, zCut + jag[j], rust);
  }
  // deck plates in section: lighter stripes, a few still lit (warm)
  const decks = Math.max(1, Math.floor((H - 1.5) / 2.9));
  for (let d = 1; d <= decks; d++) {
    const y = keel + 1.2 + d * 2.9;
    if (y > deck - 0.4) break;
    const lit = r() < 0.45;
    const c = lit ? [1.0, 0.72, 0.38] : [0.42, 0.38, 0.34];
    const x = w * 0.94;
    const z = cz + facing * 0.45;
    const t = lit ? 0.55 : 0.22;
    push(-x, y, z, c);
    push(x, y, z, c);
    push(x, y + t, z, c);
    push(-x, y, z, c);
    push(x, y + t, z, c);
    push(-x, y + t, z, c);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}
