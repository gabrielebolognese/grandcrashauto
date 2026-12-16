/**
 * H03 · Rush combos: what other modules may read (`ctx.features.heroCombos`): the director / F12 replay / Y13 stats.
 * LOCAL coordinates; values are live (read, don't keep).
 */
export interface HeroCombosApi {
  /** 'idle' | 'fight' | 'launched' | 'follow' | 'watch' | 'rush'. */
  readonly state: string;
  /** Hits in the current (or last) chain. */
  readonly hits: number;
  /** '' | 'CLEAN' | 'BRUTAL' | 'STORM'. */
  readonly rank: string;
  /** What the chain is on ('car', 'truck', 'person', a plane / ship name, 'building'…), '' = none. */
  readonly targetLabel: string;
  /** Metres the last Storm Rush sent its target (grows while it flies). */
  readonly lastRushDistance: number;
  readonly stats: { chains: number; hits: number; best: number; hammers: number; rushes: number; launches: number };
}

declare module '../../game/features' {
  interface FeatureMap {
    heroCombos: HeroCombosApi;
  }
}
