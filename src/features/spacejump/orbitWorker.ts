import { CONFIG } from '../../config';
import { genTerrainTile } from '../../ui/map/tileGen';
import * as TH from '../../terrain/gen/height';
import { PAD_STATE } from '../airports/padHook';

/**
 * Y07 · orbital ground worker: the U02 map tile generator (`genTerrainTile`, biome colours + water + hillshade) for the
 * orbital texture ('tile'), and the orbital mesh ('mesh'): a (N+1)² height grid from the seeded terrain at ~512 m
 * spacing (water at its surface), normals, and a skirt of rings out to the horizon. ABSOLUTE in, mesh-local out.
 */
interface InitMsg {
  type: 'init';
  seed: number;
  coast?: Record<string, number>;
  waterLevel?: number;
  rings?: Record<string, unknown>;
}
interface TileMsg {
  type: 'tile';
  id: number;
  level: number;
  tx: number;
  tz: number;
  size: number;
}
interface MeshMsg {
  type: 'mesh';
  id: number;
  cx: number;
  cz: number;
  n: number;
  half: number;
  rOut: number;
  rings: number;
}

const post = (msg: unknown, transfer: Transferable[] = []) => (self as unknown as { postMessage(m: unknown, t: Transferable[]): void }).postMessage(msg, transfer);

type Info = Record<string, number>;
const TH_ = TH as unknown as Record<string, unknown>;

function buildMesh(m: MeshMsg): { pos: Float32Array; nor: Float32Array; idx: Uint32Array } {
  const N = m.n;
  const V = N + 1;
  const H = m.half;
  const s = (2 * H) / N;
  const wl = CONFIG.world.waterLevel ?? 0;
  const sample = typeof TH_.sampleTerrain === 'function' ? (TH_.sampleTerrain as (x: number, z: number, o: Info, seed?: number) => number) : null;
  const info: Info | null = typeof TH_.newInfo === 'function' ? (TH_.newInfo as () => Info)() : null;
  const hg = new Float32Array(V * V);
  PAD_STATE.off++; // airport pads are sub-texel at 512 m: natural ground (and far cheaper)
  try {
    for (let j = 0; j < V; j++) {
      const az = m.cz - H + j * s;
      for (let i = 0; i < V; i++) {
        const ax = m.cx - H + i * s;
        let h = 0;
        try {
          if (sample && info) {
            h = sample(ax, az, info, CONFIG.game.seed);
            const lake = info.lake;
            if (lake === lake && h < lake) h = lake;
            else if (h < wl && (info.coast ?? 0) < 60) h = wl;
          } else h = TH.baseHeight(ax, az);
        } catch {
          h = wl;
        }
        hg[j * V + i] = Number.isFinite(h) ? Math.max(h, wl - 5) : wl;
      }
    }
  } finally {
    PAD_STATE.off--;
  }
  const K = m.rings;
  const per = 4 * N;
  const nv = V * V + per * K;
  const pos = new Float32Array(nv * 3);
  const nor = new Float32Array(nv * 3);
  for (let j = 0; j < V; j++) {
    for (let i = 0; i < V; i++) {
      const k = j * V + i;
      const o = k * 3;
      pos[o] = -H + i * s;
      pos[o + 1] = hg[k];
      pos[o + 2] = -H + j * s;
      const hl = hg[j * V + Math.max(0, i - 1)];
      const hr = hg[j * V + Math.min(N, i + 1)];
      const hu = hg[Math.max(0, j - 1) * V + i];
      const hd = hg[Math.min(N, j + 1) * V + i];
      const nx = (hl - hr) / (2 * s);
      const nz = (hu - hd) / (2 * s);
      const il = 1 / Math.sqrt(nx * nx + 1 + nz * nz);
      nor[o] = nx * il;
      nor[o + 1] = il;
      nor[o + 2] = nz * il;
    }
  }
  // the perimeter of the grid, in order (a closed loop of 4N vertices)
  const ring0 = new Uint32Array(per);
  let q = 0;
  for (let i = 0; i < N; i++) ring0[q++] = i; // j = 0
  for (let j = 0; j < N; j++) ring0[q++] = j * V + N; // i = N
  for (let i = N; i > 0; i--) ring0[q++] = N * V + i; // j = N
  for (let j = N; j > 0; j--) ring0[q++] = j * V; // i = 0
  const base = V * V;
  for (let k = 1; k <= K; k++) {
    const t = Math.pow(k / K, 1.6);
    for (let p = 0; p < per; p++) {
      const src = ring0[p] * 3;
      const px = pos[src];
      const pz = pos[src + 2];
      const d = Math.sqrt(px * px + pz * pz) || 1;
      const r = d + (m.rOut - d) * t;
      const o = (base + (k - 1) * per + p) * 3;
      pos[o] = (px / d) * r;
      pos[o + 1] = wl + (pos[src + 1] - wl) * Math.max(0, 1 - t * 4);
      pos[o + 2] = (pz / d) * r;
      nor[o + 1] = 1;
    }
  }
  const idx = new Uint32Array(6 * N * N + 6 * per * K);
  let w = 0;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const a = j * V + i;
      const b = a + 1;
      const c = a + V;
      const d = c + 1;
      idx[w++] = a;
      idx[w++] = c;
      idx[w++] = b;
      idx[w++] = b;
      idx[w++] = c;
      idx[w++] = d;
    }
  }
  for (let k = 1; k <= K; k++) {
    for (let p = 0; p < per; p++) {
      const p1 = (p + 1) % per;
      const a = k === 1 ? ring0[p] : base + (k - 2) * per + p;
      const b = k === 1 ? ring0[p1] : base + (k - 2) * per + p1;
      const c = base + (k - 1) * per + p;
      const d = base + (k - 1) * per + p1;
      idx[w++] = a;
      idx[w++] = c;
      idx[w++] = b;
      idx[w++] = b;
      idx[w++] = c;
      idx[w++] = d;
    }
  }
  return { pos, nor, idx };
}

self.onmessage = (e: MessageEvent<InitMsg | TileMsg | MeshMsg>) => {
  const m = e.data;
  if (m.type === 'init') {
    CONFIG.game.seed = m.seed;
    if (m.coast) Object.assign(CONFIG.world.coast, m.coast);
    if (typeof m.waterLevel === 'number') CONFIG.world.waterLevel = m.waterLevel;
    if (m.rings && CONFIG.terrain?.rings) Object.assign(CONFIG.terrain.rings, m.rings);
    return;
  }
  try {
    if (m.type === 'tile') {
      const px = genTerrainTile(m);
      post({ type: 'tile', id: m.id, pixels: px.buffer }, [px.buffer]);
    } else if (m.type === 'mesh') {
      const g = buildMesh(m);
      post({ type: 'mesh', id: m.id, pos: g.pos.buffer, nor: g.nor.buffer, idx: g.idx.buffer }, [g.pos.buffer, g.nor.buffer, g.idx.buffer]);
    }
  } catch (err) {
    post({ type: 'error', id: m.id, msg: String((err as Error)?.message ?? err) });
  }
};
