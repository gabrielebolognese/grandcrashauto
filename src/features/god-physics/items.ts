import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerGodItem } from '../../game/registry';
import { PHYS } from './config';
import { PRESETS, presetDef } from './presets';
import type { PhysicsSliders } from './PhysicsSliders';
import type { SliderKey } from './types';

/**
 * G09 · the God menu page: World → Physics (G01 renders GodItems; `god/tabs/physics.ts` orders them and draws the
 * live banner). Presets = one choice row of chips, seven sliders (drag; arrows / pad ←→ nudge), the gravity-zone
 * row (drops a bubble where the crosshair points: the menu closes so you watch it land) and Reset to Earth.
 */

const NAME = 'physicsSliders';
const SECTION = 'Physics';

export const PHYS_ITEM_ORDER = [
  'physics.preset', 'physics.gravity', 'physics.time', 'physics.explosion', 'physics.floppy', 'physics.debris', 'physics.chaos',
  'physics.bounce', 'physics.zone', 'physics.reset',
];

interface SliderSpec {
  key: SliderKey;
  label: string;
  icon: string;
  example: string;
}

const SLIDERS: SliderSpec[] = [
  { key: 'gravity', label: 'Gravity (× Earth)', icon: '🌙', example: 'physics gravity 0.17' },
  { key: 'time', label: 'Time (× speed)', icon: '⏱', example: 'physics time 0.6' },
  { key: 'explosion', label: 'Explosion power', icon: '💥', example: 'physics explosion 2.5' },
  { key: 'floppy', label: 'Ragdoll floppiness', icon: '🪆', example: 'physics floppy 1' },
  { key: 'debris', label: 'Debris lifetime (s)', icon: '🧱', example: 'physics debris 30' },
  { key: 'chaos', label: 'Chaos rate (× events)', icon: '🌋', example: 'physics chaos 2' },
  { key: 'bounce', label: 'Bounce (0 = off)', icon: '🏀', example: 'physics bounce 0.85' },
];

const ZONE_CHIPS = [
  { value: '0.17', label: '🌙 ×0.17' },
  { value: '0', label: '🫧 ×0' },
  { value: '-0.1', label: '⬆ ×−0.1' },
  { value: '3', label: '🏋️ ×3' },
  { value: 'off', label: '✕ Off' },
];

const _at = new THREE.Vector3();

/** Drop a zone at the crosshair (LOCAL point from the camera ray) or end them all. Returns the toast line. */
export function zoneAtCrosshair(ctx: GameContext, sys: PhysicsSliders, v: string): string {
  if (v === 'off') {
    const n = sys.zoneCount;
    sys.clearZones();
    return n ? `🫧 ${n} gravity zone${n > 1 ? 's' : ''} off: everything comes down` : 'no gravity zones';
  }
  const scale = Number(v);
  if (!Number.isFinite(scale)) return 'error: zone scale';
  const hit = sys.crosshair(_at);
  const r = PHYS.zone.radius;
  sys.gravityZone(_at, r, scale, PHYS.zone.seconds > 0 ? PHYS.zone.seconds : undefined, { source: 'god' });
  return `🫧 Gravity ×${fmtScale(scale)} · ${r} m bubble ${hit ? 'at the crosshair' : 'ahead'}`;
}

export const fmtScale = (s: number): string => (s < 0 ? `−${Math.abs(s)}` : String(s));

export function registerPhysicsItems(get: () => PhysicsSliders | null, ctxOf: () => GameContext | null): void {
  registerGodItem({
    id: 'physics.preset', tab: 'world', section: SECTION, label: 'World preset', icon: '🎬', feature: NAME, kind: 'choice',
    options: PRESETS.map((p) => ({ value: p.id, label: `${p.icon} ${p.name}` })),
    get: () => {
      const s = get();
      return s && !s.tweaked ? s.presetId : '';
    },
    set: (v) => {
      const s = get();
      if (!s || !s.preset(String(v))) return;
      const P = presetDef(String(v));
      ctxOf()?.events.emit('toast', { text: P ? `${P.icon} ${P.name}: ${P.blurb}` : s.summary(), ms: 3600 });
    },
    command: 'physics preset moon',
  });
  for (const sl of SLIDERS) {
    const r = PHYS.ranges[sl.key];
    registerGodItem({
      id: `physics.${sl.key}`, tab: 'world', section: SECTION, label: sl.label, icon: sl.icon, feature: NAME, kind: 'slider',
      min: r?.min ?? 0, max: r?.max ?? 1, step: r?.step ?? 0.01,
      get: () => get()?.goal[sl.key] ?? 0,
      set: (v) => get()?.set({ [sl.key]: Number(v) }),
      command: sl.example,
    });
  }
  registerGodItem({
    id: 'physics.zone', tab: 'world', section: SECTION, label: 'Gravity zone at the crosshair (150 m)', icon: '🫧', feature: NAME, kind: 'choice',
    options: ZONE_CHIPS,
    get: () => '',
    set: (v) => {
      const s = get();
      const ctx = ctxOf();
      if (!s || !ctx) return;
      ctx.events.emit('toast', { text: zoneAtCrosshair(ctx, s, String(v)), ms: 2600 });
    },
    command: 'gravityzone crosshair scale -0.1',
  });
  registerGodItem({
    id: 'physics.reset', tab: 'world', section: SECTION, label: 'Reset to Earth', icon: '🌍', feature: NAME, kind: 'button',
    onPress: () => {
      const s = get();
      if (!s) return;
      s.resetEarth();
      ctxOf()?.events.emit('toast', { text: '🌍 Earth: every physics value back to stock', ms: 2400 });
    },
    command: 'physics preset earth',
  });
}
