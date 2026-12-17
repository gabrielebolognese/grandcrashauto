import { CONFIG } from '../../config';
import { registerSpurSource, type SpurGate, type SpurSource } from '../../highway/net/spurs';
import { peekStripsNear, saltLevelAt, stripEnds, stripsNear, type Strip } from './saltflats';

/**
 * B11 · R01 spur source of the Speed Strips (PURE, worker-safe, ABSOLUTE): both runoff ends of every salt-flat Speed
 * Strip (u = ±14 km) are spur gates, so the road network runs a real road to each end and the strip becomes a through
 * route (keys `g:speed.<stripId>.a|b`, class 'country'). The live module (src/features/biome-saltflats) draws the strip
 * between them and hands the nav its edge. Registered in every thread that builds the network (src/highway/net/net.ts
 * imports this file: T3 hook). `known` asks (main thread) answer from the strip caches only.
 */

const LIST: Strip[] = [];

const SOURCE: SpurSource = (minX, minZ, maxX, maxZ, out: SpurGate[], known) => {
  const seed = CONFIG.game.seed;
  const cx = (minX + maxX) / 2;
  const cz = (minZ + maxZ) / 2;
  const list = known ? peekStripsNear(cx, cz, seed, LIST) : stripsNear(cx, cz, seed, LIST);
  for (const S of list) {
    const e = stripEnds(S);
    const inA = e.ax >= minX && e.ax <= maxX && e.az >= minZ && e.az <= maxZ;
    const inB = e.bx >= minX && e.bx <= maxX && e.bz >= minZ && e.bz <= maxZ;
    if (!inA && !inB) continue;
    const name = 'Speed Strip';
    if (inA) out.push({ key: `g:speed.${S.id}.a`, x: e.ax, z: e.az, y: saltLevelAt(e.ax, e.az, seed), dirX: -S.ux, dirZ: -S.uz, name, cls: 'country' });
    if (inB) out.push({ key: `g:speed.${S.id}.b`, x: e.bx, z: e.bz, y: saltLevelAt(e.bx, e.bz, seed), dirX: S.ux, dirZ: S.uz, name, cls: 'country' });
  }
};
registerSpurSource(SOURCE);
