import { defineFeatureConfig } from '../../game/features';

/** G14 · Bookmark tunables: CONFIG.features.bookmarks (live in ?debug; read at use time). */
export const BM = defineFeatureConfig('bookmarks', {
  /** Saved bookmarks kept (newest first). */
  maxSaved: 50,
  /** "On the edge" bookmarks reopen at this time scale until the first tap / key / pad press. */
  edgeScale: 0.05,
  /** …or until this many real seconds passed. */
  edgeMaxS: 30,
  /** Real seconds of the ramp back to full speed when you unleash it. */
  unleashS: 0.35,
  /** Longest wait for a teleport line to arrive before the rest of the script runs anyway (real s; slow phones / busy machines stream for > 15 s). */
  teleportWaitS: 40,
  /** Run `despawn all` / `cleanup` (when those commands exist: G04 / Z05) before loading. */
  clearStage: true,
});
