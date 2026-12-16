// Entry for islandbench.mjs (bundled by rolldown, run in Node). Not part of the game bundle.
// O02: island placement around the start (counts by type, names, home volcano), a coarse ASCII map, sampling cost.
import { CONFIG } from '../../config';
import { newInfo, sampleTerrain } from '../gen/height';
import { homeVolcano, ISLAND_STATS, islandByKey, islandSample, islandsNear, newIsleHit } from '../gen/islands';
import { rawHeight } from '../gen/height';
import { seaSigned } from '../gen/geo';

const INFO = newInfo();

function arg(argv: string[], k: string, d: number): number {
  const i = argv.indexOf('--' + k);
  return i >= 0 ? Number(argv[i + 1]) : d;
}

export async function main(argv: string[]): Promise<void> {
  const seed = arg(argv, 'seed', CONFIG.game.seed);
  CONFIG.game.seed = seed;
  const R = arg(argv, 'r', 25000);
  const cx = arg(argv, 'cx', 0);
  const cz = arg(argv, 'cz', 0);
  if (argv.includes('--pads')) {
    // O02-b: every resort pad level + on land (sampleTerrain over the 2 × 0.44 km site frame), quays ≥ 18 m deep
    const list = islandsNear(cx, cz, R, 400, seed);
    let bad = 0;
    for (const { island: I, dist } of list) {
      if (I.pad) {
        const P = I.pad;
        const th = P.yaw - Math.PI / 2, c = Math.cos(th), sn = Math.sin(th);
        let lo = 1e9, hi = -1e9;
        for (let x = -1000; x <= 1000; x += 25)
          for (let z = -220; z <= 220; z += 20) {
            const h = sampleTerrain(P.ax + x * c + z * sn, P.az - x * sn + z * c, INFO, seed);
            if (h < lo) lo = h;
            if (h > hi) hi = h;
          }
        const ok = lo > 1 && hi - lo < 0.05 && Math.abs(lo - (P.elevation - 0.3)) < 0.05;
        if (!ok) bad++;
        console.log(`${ok ? 'ok ' : 'BAD'} resort ${I.key} ${I.name} ${Math.round(dist)} m · pad ${lo.toFixed(2)}..${hi.toFixed(2)} (elev ${P.elevation.toFixed(2)}) · A ${Math.round(I.R * I.elong)} B ${Math.round(I.R)}`);
      }
      const Q = I.harbour;
      if (Q) {
        const tx = -Q.nz, tz = Q.nx;
        const deck = sampleTerrain(Q.ax + Q.nx * -2, Q.az + Q.nz * -2, INFO, seed);
        let dmin = 1e9;
        for (const s of [-45, 45]) dmin = Math.min(dmin, -sampleTerrain(Q.ax + tx * s + Q.nx * 28, Q.az + tz * s + Q.nz * 28, INFO, seed));
        const ok = Math.abs(deck - Q.deck) < 0.1 && dmin >= 18;
        if (!ok) {
          bad++;
          const H = newIsleHit();
          const bx = Q.ax + Q.nx * 28, bz = Q.az + Q.nz * 28;
          const ih = islandSample(bx, bz, seed, H);
          console.log(`   isle ${ih.toFixed(1)} quay ${!!H.quay} coast ${H.coast.toFixed(0)} raw ${rawHeight(bx, bz, INFO, seed).toFixed(1)} c ${seaSigned(bx, bz, seed).c.toFixed(0)}`);
        }
        console.log(`${ok ? 'ok ' : 'BAD'} quay ${I.type} ${I.key} · deck ${deck.toFixed(2)} · berth depth ${dmin.toFixed(1)}`);
      }
    }
    console.log(`${bad} bad`);
    return;
  }
  const ki = argv.indexOf('--key');
  if (ki >= 0) {
    const I = islandByKey(argv[ki + 1], seed);
    console.log(JSON.stringify(I, (k, v) => (typeof v === 'number' ? Math.round(v * 100) / 100 : v)));
    if (!I) return;
    const H = newIsleHit();
    for (const [ox, oz] of [[0, 0], [50, 0], [0, 50], [I.R * 0.5, 0], [I.R, 0]]) {
      const x = I.ax + ox, z = I.az + oz;
      const ih = islandSample(x, z, seed, H);
      const raw = rawHeight(x, z, INFO, seed);
      const st = sampleTerrain(x, z, INFO, seed);
      console.log(`  +${ox},${oz}: isle ${ih.toFixed(1)} code ${H.code} q ${H.q.toFixed(2)} coast ${H.coast.toFixed(0)} | raw ${raw.toFixed(1)} | sample ${st.toFixed(1)} isle ${INFO.isle} c ${seaSigned(x, z, seed).c.toFixed(0)}`);
    }
    return;
  }
  const t0 = performance.now();
  const hv = homeVolcano(seed);
  const list = islandsNear(cx, cz, R, 200, seed);
  const t1 = performance.now();
  console.log(`seed ${seed} · home volcano ${hv ? `${Math.round(hv.x)} ${Math.round(hv.z)}` : 'none'} · ${list.length} islands within ${R / 1000} km (${(t1 - t0).toFixed(1)} ms)`);
  const byType: Record<string, number> = {};
  for (const { island: I, dist } of list) {
    byType[I.type] = (byType[I.type] ?? 0) + 1;
    if (argv.includes('--list') || list.indexOf(list.find((e) => e.island === I)!) < 14)
      console.log(`  ${I.key.padEnd(8)} ${I.name.padEnd(20)} ${I.type.padEnd(12)} ${(dist / 1000).toFixed(1)} km  R ${Math.round(I.R)}  peak ${Math.round(I.peak)}  land ${Math.round(I.land)}${I.home ? ' HOME' : ''}${I.forced ? ' forced' : ''} ring ${I.ring} ${I.biome}`);
  }
  console.log('by type', byType);
  // check: the terrain really rises at the centres (sampleTerrain)
  let bad = 0;
  for (const { island: I } of list.slice(0, 40)) {
    let top = -1e9;
    if (I.type === 'archipelago' && I.islets) {
      for (let k = 0; k < I.islets.length; k += 4) top = Math.max(top, sampleTerrain(I.islets[k], I.islets[k + 1], INFO, seed));
    } else if (I.type === 'volcanic') {
      for (let a = 0; a < 6; a++) top = Math.max(top, sampleTerrain(I.ax + Math.cos(a) * I.craterR, I.az + Math.sin(a) * I.craterR, INFO, seed));
    } else if (I.type === 'sandbar') {
      const v = I.bend * I.R * -0.33;
      top = sampleTerrain(I.ax - v * I.sr, I.az + v * I.cr, INFO, seed);
    } else top = sampleTerrain(I.ax, I.az, INFO, seed);
    if (top < 0.5) {
      bad++;
      console.log(`  !! ${I.key} ${I.type} top ${top.toFixed(1)} (expected land)`);
    } else if (argv.includes('--tops')) console.log(`  ${I.key} ${I.type} top ${top.toFixed(1)} isle ${INFO.isle} coast ${INFO.coast.toFixed(0)}`);
  }
  console.log(`land check: ${bad} bad of ${Math.min(40, list.length)}`);
  // ASCII map
  if (argv.includes('--map')) {
    const size = arg(argv, 'size', 80);
    const step = arg(argv, 'step', 600);
    for (let j = 0; j < size; j++) {
      let row = '';
      const az = cz + (j - size / 2 + 0.5) * step;
      for (let i = 0; i < size; i++) {
        const ax = cx + (i - size / 2 + 0.5) * step;
        const h = sampleTerrain(ax, az, INFO, seed);
        row += INFO.isle ? (h > 0 ? 'avscr'[INFO.isle - 1] : '~') : h > 0 ? '#' : h > -10 ? '-' : ' ';
      }
      console.log(row);
    }
  }
  // sampling cost over the sea (islands on / off / on, one process)
  const N = 200000;
  for (const on of [true, false, true, false]) {
    CONFIG.terrain.islands.on = on;
    let s = 0;
    const tA = performance.now();
    for (let k = 0; k < N; k++) {
      const ax = -12000 + (k % 400) * 60;
      const az = 3000 + Math.floor(k / 400) * 30;
      s += sampleTerrain(ax, az, INFO, seed);
    }
    const tB = performance.now();
    console.log(`sea samples, islands ${on ? 'on ' : 'off'}: ${(((tB - tA) * 1000) / N).toFixed(3)} µs/sample (checksum ${s.toFixed(0)})`);
  }
  CONFIG.terrain.islands.on = true;
  console.log(ISLAND_STATS);
}
