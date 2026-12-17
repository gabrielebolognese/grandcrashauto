import { defineFeatureConfig } from '../../game/features';

/** T2-N13 · Petrify: CONFIG.features.petrify (live in ?debug; read at use time). Metres, seconds, newtons. */
export const PF = defineFeatureConfig('petrify', {
  /** Radius presets (mouse wheel while F6 is held / pad D-pad ↑↓ / phone long-press); phones max radiusPhoneMax. */
  radii: [10, 25, 50, 100, 200] as number[],
  radius: 50,
  radiusPhoneMax: 100,
  /** The pulse shell sweeps to the radius in this many REAL seconds; conversions per frame. */
  waveSeconds: 0.35,
  perFrame: 48,
  /** Aim: camera ray reach (m); nothing hit = this far ahead. */
  aimRange: 2000,
  aimDefault: 80,
  /** Bodies per pulse (the farthest stay as they are past the cap). */
  maxPerPulse: 400,
  /** Statue groups at once (high / low / phones): over it the oldest shatters itself. */
  maxGroups: 12,
  maxGroupsLow: 8,
  maxGroupsPhone: 6,
  /** Merge a group of more than mergeMin visuals into one mesh, mergeDelay s after the pulse; max vertices per merge. */
  mergeMin: 12,
  mergeDelay: 1,
  mergeMaxVerts: 900000,
  /** Contact force (N) that shatters a statue, per material. */
  breakForce: { glass: 25000, ice: 60000, marble: 140000, gold: 400000 } as Record<string, number>,
  /** Gold dents first: this many hits over the threshold before it bursts. */
  goldHits: 2,
  /** Neighbours within this gap (m) of a shattered statue crack too, with this chance; per frame cap. */
  crackGap: 2,
  crackChance: 0.4,
  crackPerFrame: 10,
  /** Shards: live ballistic shards (high / low / phones), per statue (× its size), real bodies per burst. */
  shards: 3000,
  shardsLow: 1200,
  shardsPhone: 600,
  shardsPer: 90,
  realPerBurst: 24,
  realPerBurstLow: 12,
  realPerBurstPhone: 8,
  realMax: 120,
  /** Shard life (s, game time): gold coins carpet the street longer. */
  shardLife: 9,
  coinLife: 60,
  /** Stored velocity × this goes into the shards (plus the hit push). */
  shardKeep: 0.3,
  /** Thaw: crust crack crawl (real s), stored velocity × thawKeep. */
  thawCrack: 0.4,
  thawKeep: 1,
  /** Frozen fireballs: explosion record window (s), lumps per fireball, collider = one ball per lump up to this many. */
  fireWindow: 4,
  lumpsMin: 12,
  lumpsMax: 40,
  lumpColliders: 24,
  /** Midas touch: relative speed (m/s) that converts what the car touches, conversions per second. */
  midasSpeed: 4,
  midasRate: 2,
  /** A group of at least this many objects = hit-stop + a director orbit. */
  bigGroup: 20,
  hitStop: 0.12,
  /** Plaques drawn within this distance (m). */
  plaqueRange: 300,
  /** Sky planes stay pinned (s, refreshed). */
  skyPin: 900,
  /** C03 people (flying, lying and standing: X06 ice held for the session in the material's tint) + C05 herd animals. */
  people: true,
  peopleMax: 64,
  animals: true,
  /** Packed sRGB tint of people / animals per material. */
  tints: { marble: 0xefe9df, gold: 0xffcf5a, glass: 0xbfe6ff, ice: 0xdff3ff } as Record<string, number>,
  /** Live F01 puffs, fireballs and fires inside the sphere vanish (the sculpture replaces them). */
  clearFx: true,
  /** "Me too": the orbit camera around your statue (m, rad/s real time, fov). */
  meOrbitRadius: 11,
  meOrbitSpeed: 0.24,
  meOrbitFov: 48,
  /** Size ray on a statue (the whole group scales about its base): limits. */
  sizeMin: 0.25,
  sizeMax: 12,
});

export type PetMat = 'marble' | 'gold' | 'glass' | 'ice';
export const MATS: readonly PetMat[] = ['marble', 'gold', 'glass', 'ice'];
export const MAT_ICON: Record<PetMat, string> = { marble: '🗿', gold: '🏆', glass: '💎', ice: '🧊' };
export const MAT_INDEX: Record<PetMat, number> = { marble: 0, gold: 1, glass: 2, ice: 3 };

export function isMat(s: string): s is PetMat {
  return s === 'marble' || s === 'gold' || s === 'glass' || s === 'ice';
}
