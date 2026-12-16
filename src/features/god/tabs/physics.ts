import type { GameContext } from '../../../game/contracts';
import { PHYS_ITEM_ORDER } from '../../god-physics/items';
import { presetDef } from '../../god-physics/presets';
import type { Card, TabLive } from '../model';

/**
 * G01 × G09 · World tab: the Physics page leads it (SECTION_RANK), its cards in a fixed order (preset row, the seven
 * sliders, the zone row, Reset), a live banner on top (which world you are in, what differs from Earth) and the tab
 * pill names the preset. Reads `ctx.features.physicsSliders` (feature off → plain cards, no banner).
 */

export function decoratePhysicsCard(c: Card): void {
  const i = PHYS_ITEM_ORDER.indexOf(c.id);
  if (i >= 0) c.rank = i;
  if (c.id === 'physics.preset') c.hay += ' moon blockbuster glass feather heavy metal rubber earth gravity world';
  if (c.id === 'physics.zone') c.hay += ' gravity zone bubble antigravity reverse float';
}

export function physicsLive(ctx: GameContext): TabLive | null {
  const s = ctx.features.physicsSliders;
  if (!s) return null;
  const P = presetDef(s.presetId);
  if (s.earth) {
    return {
      icon: '🌍',
      title: 'EARTH',
      text: 'Every physics value is stock. Pick a world below, drag a slider, or drop a gravity zone at the crosshair',
      accent: '#8fd0ec',
    };
  }
  const custom = !P || s.presetId === 'earth';
  const title = custom ? 'CUSTOM WORLD' : `${P.name.toUpperCase()}${s.tweaked ? ' (TWEAKED)' : ''}`;
  return { icon: custom ? '⚙️' : P.icon, title, text: s.differences(), accent: custom ? '#b8a6e8' : P.color };
}

export function physicsBadge(ctx: GameContext): string {
  const s = ctx.features.physicsSliders;
  if (!s || s.earth) return '';
  const P = presetDef(s.presetId);
  if (P && s.presetId !== 'earth') return s.tweaked ? `${P.name}*` : P.name;
  return s.zoneCount && sameEarth(s) ? `${s.zoneCount} zone${s.zoneCount > 1 ? 's' : ''}` : 'custom';
}

function sameEarth(s: NonNullable<GameContext['features']['physicsSliders']>): boolean {
  return s.differences(false) === '';
}
