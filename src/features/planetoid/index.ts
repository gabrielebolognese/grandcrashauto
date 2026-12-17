/**
 * T2-N14 · Pocket planets (T2): tiny worlds 500 m – 1.2 km across with radial gravity. Drive around the whole thing in
 * half a minute, turbo off the equator kicker into ORBIT, jump to Twin's moon, watch explosions build a glittering
 * debris ring, crack the core into 12 glowing plates and slam them back together.
 * Files: Planetoid.ts (enter / leave through the G02 warp + the shared Earth suspend, queries, orbit assist, launcher,
 * camera up frame), Planet.ts (seeded icosphere, plates, roads, kickers, town, lake, moon), shape.ts (the surface
 * function), mesh.ts (material with seam glow + core light, builders, icosphere), Gravity.ts (radial impulses, tether,
 * ring tagging, re-entry trails), Ring.ts (Kepler shard pool), Crack.ts (crack / reform), Sound.ts, config.ts.
 * Docs: docs/part4/T2-N14.md, endpoint fragment public/endpoint/features/T2-N14.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerBookmarkPart, registerCodex, registerGodItem } from '../../game/registry';
import { registerSkyPreset } from '../../world/env/skyOverride';
import { PL, PLANET_KINDS, PLANETS, planetKindOf } from './config';
import { Planetoid, type PlanetApi } from './Planetoid';

const NAME = 'planetoid';

declare module '../../game/features' {
  interface FeatureMap {
    planetoid: PlanetApi;
  }
}

let sys: Planetoid | null = null;

registerFeature({
  name: NAME,
  ids: ['T2-N14'],
  slot: 'preVehicle',
  create(ctx: GameContext) {
    sys = new Planetoid(ctx);
    const s = sys;
    try {
      ctx.ui.addButton({
        id: 'planetoid.chip',
        slot: 'chip',
        label: 'Planet',
        icon: '🪐',
        modes: 'all',
        priority: 20,
        visible: () => s.active,
        onPress: () => void ctx.features.god?.open('world'),
      });
    } catch {
      /* ui */
    }
    return sys;
  },
});

// ── the sky out there: deep space at a low sun, stars, a ringed planet hanging over the horizon ──
registerSkyPreset({
  id: 'planetoid.space',
  label: '🪐 Space',
  mode: 'replace',
  sunElevation: 6,
  colors: {
    zenith: '#03040c', skyMid: '#0c1030', horizon: '#3a2a5a', glow: '#ff9a5a', fog: '#15142a', ground: '#0a0a18',
    hemiSky: '#8a8ad0', hemiGround: '#3a2a4a', cloudLit: '#ffb08a', cloudShade: '#2a2040', sunColor: '#ffd2a0',
  },
  numbers: { stars: 1, glowStrength: 1.1, hemiIntensity: 0.85, envIntensity: 0.8, exposure: 1.05, sunDisk: 1 },
  light: { azimuthDeg: 250, elevationDeg: 24, color: '#ffe2bf', intensity: 0.9, shadow: 0.8 },
  glowDir: { azimuthDeg: 250, elevationDeg: 4 },
  weatherCeil: { cover: 0.05, rain: 0, storm: 0, fog: 0 },
  cloudsMul: 0,
  fogFarMul: 1.6,
  features: { ringedPlanet: 1 },
  planet: { azimuthDeg: 40, elevationDeg: 28, radiusDeg: 6 },
});

// ── god menu: World → Pocket planets ──
const SEC = 'Pocket planets';
for (const k of PLANET_KINDS) {
  const P = PLANETS[k];
  registerGodItem({
    id: `planetoid.${k}`,
    tab: 'world',
    section: SEC,
    label: `${P.name} (R ${P.R} m${P.moon ? ' + moon' : ''})`,
    icon: P.icon,
    feature: NAME,
    kind: 'button',
    onPress: () => void toast(sys?.enter(k)),
    command: `planet ${k}`,
  });
}
registerGodItem({ id: 'planetoid.crack', tab: 'world', section: SEC, label: 'Crack the core', icon: '🌋', feature: NAME, kind: 'button', onPress: () => void toast(sys?.crack()), command: 'planet crack' });
registerGodItem({ id: 'planetoid.reform', tab: 'world', section: SEC, label: 'Reform', icon: '🧲', feature: NAME, kind: 'button', onPress: () => void toast(sys?.reform()), command: 'planet reform' });
registerGodItem({ id: 'planetoid.orbit', tab: 'world', section: SEC, label: 'Put me in orbit', icon: '🛰', feature: NAME, kind: 'button', onPress: () => void toast(sys?.orbit()), command: 'planet orbit' });
registerGodItem({ id: 'planetoid.ring', tab: 'world', section: SEC, label: 'Debris ring', icon: '💫', feature: NAME, kind: 'button', onPress: () => void toast(sys?.ring()), command: 'planet ring' });
registerGodItem({ id: 'planetoid.earth', tab: 'world', section: SEC, label: 'Back to Earth', icon: '🌍', feature: NAME, kind: 'button', onPress: () => void toast(sys?.leave()), command: 'planet leave' });

function toast(r: string | undefined): void {
  if (!r || !sys) return;
  (sys as unknown as { ctx: GameContext }).ctx.events.emit('toast', { text: r.startsWith('error: ') ? r.slice(7) : r, ms: 2200 });
}

// ── commands ──
const DOC =
  'planet pebble|town|twin (a pocket planet: Pebble R 250 m, Townlet R 600 m with a town, Twin R 400 m + a moon 1.4 km away; you arrive on the north pole in what you drive, planes 150 m up) · ' +
  'planet leave (alias "earth": back exactly where you left) · planet crack (2 s rumble, the planet bursts into 12 glowing plates drifting apart around a lava core) · planet reform (3 s pull back + slam) · ' +
  'planet orbit [alt] (your vehicle in a circular orbit, default 60 m up; S / brake = retro burn) · planet ring [n] (seed the debris ring) · planet gravity <m/s²> · planet (state)';

registerAgentCommand(
  'planet',
  (w) => {
    const s = sys;
    if (!s) return 'error: pocket planets are off (?no=planetoid)';
    const v = (w[0] ?? '').toLowerCase();
    const num = Number(w[1]);
    switch (v) {
      case '':
      case 'status':
      case 'state':
        return JSON.stringify(s.json());
      case 'list':
        return PLANET_KINDS.map((k) => `${PLANETS[k].icon} planet ${k}: ${PLANETS[k].name}, ${PLANETS[k].blurb}`).join('\n');
      case 'leave':
      case 'earth':
      case 'off':
      case 'back':
        return s.leave();
      case 'crack':
      case 'break':
      case 'core':
        return s.crack();
      case 'reform':
      case 'fix':
      case 'heal':
        return s.reform();
      case 'orbit':
        return s.orbit(Number.isFinite(num) ? Math.max(15, Math.min(1500, num)) : undefined);
      case 'ring':
      case 'debris':
        return s.ring(Number.isFinite(num) ? Math.max(1, Math.min(3000, num)) : undefined);
      case 'gravity':
      case 'g':
        return s.gravity(Number.isFinite(num) ? num : undefined);
      default: {
        const k = planetKindOf(v);
        if (!k) return `error: ${DOC}`;
        return s.enter(k);
      }
    }
  },
  DOC,
  { feature: NAME, aliases: ['planets'] },
);

registerAgentState(NAME, () => sys?.json() ?? { active: false });

registerBookmarkPart(NAME, () => (sys?.active && sys.kind ? `planet ${sys.kind}` : ''));

// ── Codex ──
registerCodex({
  id: 'T2-N14',
  title: 'Pocket planets',
  pitch: 'A whole world 500 m wide. Drive off the edge into orbit.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Tab → World → Pocket planets: 🪐 Pebble, 🏘 Townlet, 🌗 Twin · drive, fly, turbo and shoot as everywhere · turbo off the yellow equator kicker at ~180 km/h = ORBIT (S = retro burn to come down) · 🌋 Crack the core / 🧲 Reform / 🌍 Back to Earth in the same list, or the 🪐 chip in the top bar',
    pad: 'GOD → World → Pocket planets → A on one · turbo (A) off the equator kicker = orbit, LT = retro burn · the same list cracks / reforms / goes home',
    phone: '☰ GOD → World → Pocket planets → tap one · TURBO off the equator kicker = orbit, BRAKE = retro burn · tap the 🪐 chip for crack / reform / back to Earth',
  },
  actions: ['god.menu'],
  tryIt: 'planet pebble; wait 2; planet orbit',
  caption: { pc: 'Tab → World → Pocket planets → Pebble', pad: 'GOD → World → Pocket planets', phone: '☰ → World → Pocket planets' },
  icon: '🪐',
});

void PL;
