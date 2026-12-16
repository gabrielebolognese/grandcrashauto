import { defineFeatureConfig } from '../../game/features';

/** S02 live config: CONFIG.features.airports (read at use time). */
export const AIRPORTS = defineFeatureConfig('airports', {
  /** m: remote airports within this distance of the focus are built and drawn (nearest first). */
  renderRadius: 12000,
  /** Max remote airports drawn at once (far: low mesh + lights + buildings ≈ 3 calls each). */
  maxRendered: 4,
  /** m from the pad: colliders + parked planes (one PlaneVisual per stand, LOD). */
  nearRadius: 3000,
  /** m from the pad: detail mesh (paint, fixtures, fence) instead of the low mesh. */
  detailDist: 1500,
  /** m: lattice cells placed in the background (1 per frame) for lists, places and the map. */
  scanRadius: 30000,
  /** ms per frame for building airports (one ctx.tasks slice: wrapping worker meshes, colliders, parked planes). */
  budgetMs: 1.5,
  /** ms per frame for building airports while the fade covers the screen. */
  budgetFadeMs: 6,
  /** Main-thread fallback (no worker): ms of airport mesh generation per step inside the slice. */
  sliceMs: 1,
  /** S02-b: low quality draws far parked-plane silhouettes only for types at least this long (m): airliner, jumbo. */
  farMinLengthLow: 25,
  /** S02-b: map card "Take off here" / god menu: the plane you take off in when none was flown yet. */
  takeOffDefault: 'viper',
  /** ASK-T1 (Z07-b phone tour): phones (quality.isMobile) draw fewer, closer remote airports: ≤ 2 within 8 km
   *  (2 calls each: low mesh + lights), far parked-plane silhouettes only within 4 km, the detail mesh within 900 m. */
  mobileRenderRadius: 8000,
  mobileMaxRendered: 2,
  mobileFarPlanesRadius: 4000,
  mobileDetailDist: 900,
});
