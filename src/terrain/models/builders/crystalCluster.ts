import { defineModelBuilder } from '../parts';
import { pushPrism, soupGeometry, type PrismSoup } from '../crystalPrism';

/**
 * B13 · crystal cluster (`builder: 'crystalCluster'`): 3–7 hexagonal prisms leaning out of one foot, pointed tips,
 * a colour gradient per prism from the recipe's part colours: parts[0] = foot (deep), parts[1] = body, parts[2] = tip
 * (defaults cyan). The tallest prism is `recipe.height` tall. LOD 0: 7 prisms · 1: 5 · 2: 3 (4 sides).
 */
export default defineModelBuilder('crystalCluster', (recipe, lod, rand) => {
  const P = recipe.parts ?? [];
  const foot = P[0]?.color ?? 0x1fa8d0;
  const body = P[1]?.color ?? 0x5ff0ff;
  const tip = P[2]?.color ?? 0xe8fcff;
  const H = recipe.height;
  const n = lod === 2 ? 3 : lod === 1 ? 5 : 7;
  const seg = lod === 2 ? 4 : 6;
  const o: PrismSoup = { pos: [], col: [] };
  for (let s = 0; s < n; s++) {
    const h = H * (s === 0 ? 1 : 0.3 + 0.45 * rand());
    const r = h * (0.085 + 0.035 * rand());
    const L = h - r * 2.2;
    const tilt = s === 0 ? 0.06 : 0.3 + 0.5 * rand();
    const yaw = rand() * Math.PI * 2;
    const off = s === 0 ? 0 : H * (0.05 + 0.08 * rand());
    const ax = Math.sin(tilt) * Math.cos(yaw);
    const az = Math.sin(tilt) * Math.sin(yaw);
    pushPrism(o, Math.cos(yaw) * off, -r * 0.6, Math.sin(yaw) * off, ax, Math.cos(tilt), az, Math.max(r, L), r, seg, foot, body, tip, 2.2, 0.88, rand() * 1.0);
  }
  return soupGeometry(o);
});
