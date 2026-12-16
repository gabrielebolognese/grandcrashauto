/**
 * Optional ITerrain members added by T3 features (module augmentation: contracts.ts stays add-only/untouched).
 * All coordinates LOCAL (absolute = local + ctx.origin.offset), like the rest of ITerrain.
 */
declare module '../game/contracts' {
  interface ITerrain {
    /**
     * W01 / G07 flat worlds: `true` pauses terrain streaming, hides tiles, distant ring, scatter and coast features
     * and removes the heightfield colliders; `false` resumes and rebuilds around the focus.
     */
    setSuspended?(on: boolean): void;
    /** W01: signed distance to the nearest sea (m, > 0 on land, < 0 offshore), its cliffiness, noise-sea flag. */
    seaDistance?(x: number, z: number): { c: number; cliff: number; noise: boolean };
  }
}

export {};
