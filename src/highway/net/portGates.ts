import { portsInRect, DECK_Y, type PortSite } from '../../features/ports/gen';
import { registerSpurSource } from './spurs';

/**
 * T5-N03 · Megaport gates → R01 spur gates (PURE, worker-safe, ABSOLUTE): every container terminal's back gate gets
 * an access road (`g:port.<ci>_<cj>`) to the nearest junction inland. The port list is one cached O01 harbour lookup
 * per 8 km cell, so `known` (main thread) queries are as cheap as worker ones.
 */
const LIST: PortSite[] = [];

registerSpurSource((minX, minZ, maxX, maxZ, out) => {
  try {
    portsInRect(minX - 2000, minZ - 2000, maxX + 2000, maxZ + 2000, LIST);
    for (const P of LIST) {
      const g = P.gate;
      if (g.ax < minX || g.ax > maxX || g.az < minZ || g.az > maxZ) continue;
      out.push({ key: `g:port.${P.id}`, x: g.ax, z: g.az, y: DECK_Y, dirX: g.dirX, dirZ: g.dirZ, name: P.name, lin: 40 });
    }
  } catch {
    /* never break the network */
  }
});
