import { prism, type GiantModel, type GiantPart } from '../giants/models';

/**
 * B13 · the crystal fields' own landmarks (PURE data, W05 lattice + W04 runtime), spread into `LANDMARK_MODELS`
 * (sites/models.ts), types appended in landmarkTypes.ts. Every prism is a crystal part (glossy facets, sun sparkle,
 * dusk glow, the resonance rings); they shatter into the shard rain and start a resonance chain (biome-crystals).
 *  - `lm.prism` "The Prism": one 340 m clear quartz crystal (≈ 400 m at its scale) with a flat hexagonal top facet you
 *    can land a plane on, three small crystals at its foot.
 *  - `lm.singingRing`: twelve 60–115 m crystals standing in a 300 m circle, leaning out, cyan / magenta in turn.
 *  - `lm.crystalCathedral`: a nave of five pairs of prisms leaning into pointed arches, a 230 m spire at the crossing,
 *    four corner spires.
 * Base centre at the origin, +Y up, local +Z = the front.
 */

function thePrism(): GiantModel {
  const parts: GiantPart[] = [{ k: 'blob', c: [0, -8, 0], s: [78, 24, 72], seg: 1, color: 0xd8d4e4, jitter: 0.3, col: false }];
  // the body: a straight quartz hex prism; the top facet = a very flat hexagonal cap (landable)
  parts.push({ k: 'tube', a: [0, -24, 0], b: [0, 150, 0], r0: 47, r1: 46, seg: 6, color: 0xb8e4f4, glow: 0.35, crystal: true });
  parts.push({ k: 'tube', a: [0, 149, 0], b: [0, 334, 0], r0: 46, r1: 44, seg: 6, color: 0xeefaff, glow: 0.5, crystal: true });
  parts.push({ k: 'lathe', c: [0, 334, 0], prof: [0, 5, 44, 0, 44, -1], seg: 6, color: 0xffffff, glow: 0.8, crystal: true });
  prism(parts, 58, 20, 0.3, 0.42, 70, 11, 0, false);
  prism(parts, -50, 34, 2.5, 0.5, 52, 9, 1, false);
  prism(parts, -18, -60, 4.4, 0.38, 84, 12, 2, false);
  return { height: 340, radius: 55, parts, glowAt: [0, 330, 0], glowColor: 0xe8fcff, glowSize: 240, material: 'crystal', surface: 'glass', lieDrop: 30 };
}

function singingRing(): GiantModel {
  const parts: GiantPart[] = [{ k: 'torus', c: [0, 0.6, 0], s: [150, 2.2, 0], seg: 36, color: 0xbff6ff, glow: 1, minor: true, col: false }];
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    const h = 60 + ((i * 7) % 5) * 13;
    prism(parts, Math.cos(a) * 150, Math.sin(a) * 150, a, 0.14, h, 7 + (h - 60) * 0.06, i % 2, true);
  }
  // the heart: a low quartz cluster in the middle
  prism(parts, 0, 0, 0.7, 0.05, 26, 6, 3, true);
  return { height: 120, radius: 165, parts, glowAt: [0, 60, 0], glowColor: 0x9af4ff, glowSize: 320, material: 'crystal', surface: 'glass', lieDrop: 8 };
}

function crystalCathedral(): GiantModel {
  const parts: GiantPart[] = [{ k: 'blob', c: [0, -6, 0], s: [110, 18, 150], seg: 1, color: 0xd8d4e4, jitter: 0.25, col: false }];
  // the nave: five pointed arches of paired prisms leaning in (along local Z), magenta / cyan in turn
  for (let i = 0; i < 5; i++) {
    const z = -100 + i * 50;
    const h = 120 - Math.abs(i - 2) * 14;
    for (const side of [-1, 1]) {
      const bx = side * 46;
      const L = Math.sqrt(44 * 44 + h * h);
      parts.push({ k: 'tube', a: [bx, -8, z], b: [side * 3, h, z], r0: 8, r1: 6.5, seg: 6, color: side < 0 ? 0x1fa8d0 : 0xa01f9a, glow: 0.4, crystal: true });
      parts.push({ k: 'cone', a: [side * 3, h - 1, z], b: [-side * 6, h + L * 0.12, z], r0: 6.5, seg: 6, color: 0xf4eeff, glow: 0.8, crystal: true, col: false });
    }
  }
  // the crossing spire + four corner spires
  prism(parts, 0, 10, 0, 0.02, 200, 18, 2, true);
  prism(parts, 70, -110, 0.8, 0.12, 110, 11, 0, true);
  prism(parts, -70, -110, 2.4, 0.12, 104, 11, 1, true);
  prism(parts, 70, 120, 5.5, 0.12, 98, 10, 1, true);
  prism(parts, -70, 120, 3.9, 0.12, 116, 11, 0, true);
  return { height: 245, radius: 130, parts, glowAt: [0, 210, 10], glowColor: 0xff9af0, glowSize: 260, material: 'crystal', surface: 'glass', lieDrop: 20 };
}

/** B13: spread into LANDMARK_MODELS (sites/models.ts). */
export const B13_LANDMARK_MODELS: Record<string, GiantModel> = {
  'lm.prism': thePrism(),
  'lm.singingRing': singingRing(),
  'lm.crystalCathedral': crystalCathedral(),
};
