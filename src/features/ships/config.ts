import { defineFeatureConfig } from '../../game/features';
import type { ShipSpec, ShipTypeId } from './types';

/** SH01 · the fleet table (real proportions, docs/part4/SH01.md). Air draft = height above the water. */
export const SHIP_SPECS: Record<ShipTypeId, ShipSpec> = {
  speedboat: { type: 'speedboat', name: 'Rip Tide 38', kind: 'Offshore speedboat', icon: '🚤', L: 11.6, B: 2.6, T: 0.7, deckB: 2.6, airDraft: 2.4, displacement: 5.5, topSpeed: 120, turnDia: 45, color: '#ff5a4e' },
  jetski: { type: 'jetski', name: 'Skeeter', kind: 'Jet ski', icon: '🛥️', L: 3.3, B: 1.2, T: 0.35, deckB: 1.2, airDraft: 1.2, displacement: 0.45, topSpeed: 105, turnDia: 12, color: '#b6f03c' },
  trawler: { type: 'trawler', name: 'Marnie Gale', kind: 'Stern trawler', icon: '🎣', L: 34, B: 8.5, T: 3.8, deckB: 8.5, airDraft: 16, displacement: 520, topSpeed: 22, turnDia: 140, color: '#e0473a' },
  yacht: { type: 'yacht', name: 'Halcyon Azure', kind: 'Superyacht', icon: '🛥️', L: 92, B: 14, T: 4.2, deckB: 14, airDraft: 24, displacement: 3100, topSpeed: 41, turnDia: 380, color: '#3d5a9e' },
  ferry: { type: 'ferry', name: 'Coastline Spirit', kind: 'Car ferry', icon: '⛴️', L: 186, B: 28, T: 6.6, deckB: 28, airDraft: 42, displacement: 24000, topSpeed: 43, turnDia: 850, color: '#f4f4f4' },
  container: { type: 'container', name: 'Meridian Atlas', kind: 'Container ship', icon: '🚢', L: 300, B: 48, T: 14, deckB: 48, airDraft: 62, displacement: 150000, topSpeed: 44, turnDia: 1100, color: '#4aa3ff' },
  tanker: { type: 'tanker', name: 'Pelican Crown', kind: 'Supertanker (VLCC)', icon: '🛢️', L: 330, B: 60, T: 21, deckB: 60, airDraft: 50, displacement: 340000, topSpeed: 29, turnDia: 1400, color: '#c0392b' },
  liner: { type: 'liner', name: 'Solstice Grandeur', kind: 'Cruise liner', icon: '🛳️', L: 300, B: 38, T: 8.6, deckB: 38, airDraft: 66, displacement: 78000, topSpeed: 41, turnDia: 950, color: '#ffd35a' },
  carrier: { type: 'carrier', name: 'Bastion', kind: 'Aircraft carrier', icon: '⚓', L: 320, B: 40, T: 11, deckB: 76, airDraft: 62, displacement: 95000, topSpeed: 59, turnDia: 1100, color: '#9aa4ad' },
};

export const KN = 0.514444; // m/s per knot

/** CONFIG.features.ships (live in ?debug; read at use time). */
export const SHIPS_CFG = defineFeatureConfig('ships', {
  /** traffic density 0 off · 1 normal · 2 dense (`ships traffic off|on|dense`) */
  traffic: 1,
  /** lanes are gathered within this radius of the camera (m); phones use `radiusPhone` */
  radius: 13000,
  radiusPhone: 9000,
  /** most traffic records kept (nearest first) */
  maxShips: 24,
  maxShipsPhone: 12,
  /** real (kinematic rail) traffic ships at once by quality: low / medium / high (phones: low) */
  nearCap: [2, 4, 6],
  /** spawned ships that may be real at once (beyond: impostors) */
  spawnCap: 12,
  spawnCapPhone: 6,
  /** materialise inside nearBase + nearPerL × L (phones: nearBasePhone + nearPerLPhone × L) */
  nearBase: 900,
  nearPerL: 4,
  nearBasePhone: 600,
  nearPerLPhone: 3,
  /** impostors drawn within (m) */
  farDraw: 16000,
  /** lane ships sail at this share of the top speed (random in the range) */
  laneSpeedMin: 0.7,
  laneSpeedMax: 0.9,
  /** spawned ships: default share of the top speed (0 = anchored) */
  spawnSpeed: 0.6,
  /** crossing rule: the later ship slows to this share until clear */
  crossSlow: 0.3,
  /** LOD switch: lod0 within lod0Base + lod0PerL × L, lod1 within lod1Base + lod1PerL × L (capped below the near radius) */
  lod0Base: 180,
  lod0PerL: 2.6,
  lod1Base: 420,
  lod1PerL: 5.2,
  /** phones / low: one LOD coarser */
  lodBiasPhone: 1,
  /** container tiers drawn on phones / low */
  containerTiersLow: 3,
  /** wave response smoothing τ = waveTau × √L (s) */
  waveTau: 0.11,
  /** gentle natural roll amplitude (deg) on top of the waves, small ships roll more */
  rollDeg: 1.6,
  /** horn volume (0..1) */
  hornVolume: 0.7,
  /** gulls around trawlers */
  gulls: 22,
  /** wakes (1 draw for every ship) */
  wakes: true,
  /** spiral water search for spawns: grid step (m) and reach (m) */
  searchStep: 50,
  searchReach: 3000,
  /** spawn: keep this under the keel (m) */
  keelClear: 2,
});

export type ShipsCfg = typeof SHIPS_CFG;
