import { defineFeatureConfig } from '../../game/features';

/** G01 · God menu tunables: CONFIG.features.god (live in ?debug; read at use time). */
export const GOD = defineFeatureConfig('god', {
  /** World time scale while the menu is open (World tab "Freeze while open" makes it 0). */
  menuTimeScale: 0.15,
  /** Close the menu after a card did its thing (the World tab's "Stay open after action" overrides it per player). */
  closeAfterAction: true,
  /** Phone sheet: rows of tiles per group (2 = two rows that swipe sideways). */
  cardsPerRowPhone: 2,
  /** Open / close animation (ms) and the time-scale ramp back to 1 on close (real seconds). */
  openMs: 180,
  closeRampS: 0.2,
  /** Recent row length per tab. */
  recentMax: 8,
  /** Search: results per tab shown before "+N more". */
  searchPerTab: 24,
  /** Phone: long-press a card (ms) = select it (options + command) without running it. */
  longPressMs: 420,
});
