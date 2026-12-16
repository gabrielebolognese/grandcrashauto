/**
 * Terrain codes shared by every generator (PURE leaf module: no imports, so biome defs, temperate.ts and biome.ts
 * can all use them without import cycles). biome.ts re-exports them for older importers.
 */

/** Ground cover codes (chunk `biome` bytes, `terrain.biomeAt()` names). APPEND ONLY: saved/streamed data uses them. */
export const BIOME = {
  ocean: 0, beach: 1, dunes: 2, cliffs: 3, suburbs: 4, farmland: 5, meadow: 6, forest: 7, pine: 8,
  rockyHills: 9, alpine: 10, rock: 11, snow: 12, lake: 13, road: 14, river: 15,
  // W03: covers of the weird biomes (river took 15 in W01, so the W03 list starts at 16)
  salt: 16, ice: 17, lava: 18, crystal: 19, ash: 20, candy: 21, bone: 22, grid: 23, voxel: 24, mud: 25,
  desert: 26, jungle: 27, savanna: 28, tundra: 29, violet: 30, fungus: 31, glass: 32, metal: 33, cloud: 34, neon: 35,
} as const;
export const BIOME_NAMES = [
  'ocean', 'beach', 'dunes', 'cliffs', 'suburbs', 'farmland', 'meadow', 'forest', 'pine',
  'rockyHills', 'alpine', 'rock', 'snow', 'lake', 'road', 'river',
  'salt', 'ice', 'lava', 'crystal', 'ash', 'candy', 'bone', 'grid', 'voxel', 'mud',
  'desert', 'jungle', 'savanna', 'tundra', 'violet', 'fungus', 'glass', 'metal', 'cloud', 'neon',
];

/** Surface codes (map to core SurfaceMaterial names via SURF_NAMES). APPEND ONLY. */
export const SURF = { grass: 0, sand: 1, rock: 2, snow: 3, dirt: 4, gravel: 5, asphalt: 6, glass: 7, metal: 8, concrete: 9, wood: 10 } as const;
export const SURF_NAMES = ['grass', 'sand', 'rock', 'snow', 'dirt', 'gravel', 'asphalt', 'glass', 'metal', 'concrete', 'wood'] as const;

/** Corridor carve kinds (see carve.ts). */
export const CARVE = { none: 0, road: 1, cut: 2, fill: 3, bridge: 4, tunnel: 5 } as const;
