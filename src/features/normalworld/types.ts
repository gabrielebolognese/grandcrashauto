/** FR-0011 · `film normalworld on`: public API (ctx.features.normalworld). */
export interface NormalWorldApi {
  /** The far fantasy scenery is out of the picture. */
  readonly on: boolean;
  set(on: boolean): void;
}

declare module '../../game/features' {
  interface FeatureMap {
    normalworld: NormalWorldApi;
  }
}
