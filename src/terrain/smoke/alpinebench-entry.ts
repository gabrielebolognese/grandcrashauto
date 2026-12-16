// Entry for alpinebench.mjs (bundled by rolldown, run in Node). Not part of the game bundle.
// B04 sites with the alps forced: node src/terrain/smoke/alpinebench.mjs [cells=6] [zones|-] [i0=5] [j0=-8]
import { CONFIG } from '../../config';
import { resetHeightCaches } from '../gen/height';
import { ALPINE_SITES, avalancheZonesInRect, resortSite } from '../gen/alpineSites';
import { installAlpineSites } from '../gen/alpineSitesSampler';

export async function main(args: string[]): Promise<void> {
  const n = Number(args[0]) || 6;
  (CONFIG.terrain.rings as { force: string }).force = 'alpine';
  resetHeightCaches();
  installAlpineSites();
  const seed = CONFIG.game.seed;
  const i0 = Number(args[2] ?? 5), j0 = Number(args[3] ?? -8);
  let found = 0, jumps = 0, cables = 0, t = 0;
  for (let j = j0; j < j0 + n; j++) {
    for (let i = i0; i < i0 + n; i++) {
      const t0 = performance.now();
      const s = resortSite(i, j, seed);
      t += performance.now() - t0;
      if (!s) continue;
      found++;
      if (s.jump) jumps++;
      if (s.cable) cables++;
      const J = s.jump, K = s.cable;
      console.log(`${s.key} ${s.name} @${Math.round(s.x)},${Math.round(s.z)} y${Math.round(s.y)} chalets ${s.chalets.length}` +
        (J ? ` · jump tower ${J.tower.toFixed(0)} lip ${J.lipH.toFixed(0)} fall ${J.fall.toFixed(0)}` : ' · no jump') +
        (K ? ` · cable ${K.span.toFixed(0)} m, +${(K.py - K.vy).toFixed(0)} m, drop ${K.drop.toFixed(0)}, pylons ${[1, 2, 3].map((q) => (K.sup[q * 4 + 3] - K.sup[q * 4 + 2]).toFixed(0)).join('/')}` : ' · no cable'));
    }
  }
  console.log(`resorts ${found}/${n * n} cells (${ALPINE_SITES.resort.cell} m) · jumps ${jumps} · cables ${cables} · ${(t / (n * n)).toFixed(1)} ms/cell`);
  if (args.includes('zones')) {
    const t0 = performance.now();
    const c = ALPINE_SITES.resort.cell;
    const z = avalancheZonesInRect(i0 * c, j0 * c, i0 * c + 6000, j0 * c + 6000, seed);
    console.log(`zones in 6×6 km: ${z.length} · ${(performance.now() - t0).toFixed(0)} ms · e.g. ${z.slice(0, 4).map((q) => `${q.deg.toFixed(0)}° ${q.len} m drop ${q.drop.toFixed(0)}`).join(' | ')}`);
  }
}
