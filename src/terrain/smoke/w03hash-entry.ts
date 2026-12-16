// Entry for w03hash.mjs (bundled by rolldown, run in Node). Not part of the game bundle.
// Hashes chunk / tile / scatter / ring builds at fixed places in every ring: the W03 temperate move must keep them
// byte-identical while every biome def still uses the temperate defaults.
import { CONFIG } from '../../config';
import { buildChunk } from '../gen/chunk';
import { buildScatter } from '../gen/scatter';
import { buildTile } from '../gen/tile';
import { BIOME_FLAGS } from '../biomes/registry';
import { MODEL_KEYS } from '../gen/scatterTypes';

function hash(...arrs: ArrayBufferView[]): string {
  let x = 2166136261 >>> 0;
  for (const a of arrs) {
    const u = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    for (let i = 0; i < u.length; i++) x = Math.imul(x ^ u[i], 16777619) >>> 0;
  }
  return x.toString(16).padStart(8, '0');
}

export async function main(argv: string[]): Promise<void> {
  const seed = CONFIG.game.seed;
  const force = argv[0] && argv[0] !== '-' ? argv[0] : '';
  if (force) (CONFIG.terrain.rings as { force: string }).force = force;
  const out: Record<string, string> = {};
  const t0 = performance.now();
  // ring 0 (the acceptance chunk), ring 1 (6 km E), ring 2 (20 km N), ring 3 (45 km NE), ring 4 (90 km E)
  const chunks: [number, number][] = [[15, -24], [47, -10], [2, -160], [250, -250], [700, 30], [-60, -40]];
  for (const [cx, cz] of chunks) {
    const c = buildChunk(cx, cz, seed);
    out[`chunk ${cx},${cz}`] = hash(c.heights, c.surf, c.biome, c.flat);
    const s = buildScatter(cx, cz, seed);
    // legacy layout: the first 16 type counts (biome model types appended after them are all 0 unless forced)
    out[`scatter ${cx},${cz}`] = hash(force ? s.counts : s.counts.subarray(0, 16), s.mats, s.cols, s.ranks);
    if (force) out[`models ${cx},${cz}`] = Array.from(s.counts).map((n, i) => (n ? `${MODEL_KEYS[i]}:${n}` : '')).filter(Boolean).join(' ');
  }
  const tiles: [number, number, number][] = [[1, 14, -20], [0, 30, -48], [2, 10, -40], [3, 20, -20], [4, 40, -10], [2, 120, 10]];
  for (const [l, tx, tz] of tiles) {
    const t = buildTile(l, tx, tz, seed);
    out[`tile ${l}:${tx},${tz}`] = hash(t.positions, t.colors, t.normals, t.snow, t.index);
  }
  console.log(JSON.stringify(out, null, 1));
  console.log(`ms ${(performance.now() - t0).toFixed(0)} needMix ${BIOME_FLAGS.needMix}`);
}
