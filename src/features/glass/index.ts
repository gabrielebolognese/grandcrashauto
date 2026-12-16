/**
 * D06 · Glass everywhere: creates `ctx.glass` (= `ctx.features.glass`, src/features/glass/GlassSystem.ts). Every window
 * of the facade-shader buildings (whatever D02 knows: start city, towns, neon metropolis) breaks under blasts (out to
 * 2.5 × r, at the speed of sound), impacts, bullets, beams and quakes, and stays broken (one instanced hole layer).
 * Curtain walls pour glass waterfalls; lit offices glow inside their holes at night. Other lanes: `ctx.glass?.shatterSphere`
 * (shock fronts, sonic booms, dashes), `registerPanes` (greenhouses, shelters, glass bridges), `shardBurst` (crystals).
 */
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { GLASS_DOC } from './agent';
import { GlassSystem } from './GlassSystem';
import './types';
import './config';

let sys: GlassSystem | null = null;

registerFeature({
  name: 'glass',
  ids: ['D06'],
  slot: 'fx',
  order: -4,
  create(ctx) {
    sys = new GlassSystem(ctx);
    ctx.glass = sys;
    return sys;
  },
});

// 'glass' itself belongs to biome-storm (glass scars): its handler routes wave / shoot / blast / stats / restore here (T6 hook)
registerAgentCommand('windows', (args) => (sys ? sys.command(args) : 'error: glass not ready'), GLASS_DOC, { feature: 'glass' });

registerAgentState('glass', () => {
  if (!sys) return null;
  const s = sys.stats;
  return { broken: s.broken, overlays: s.overlays, pending: s.pending, waterfalls: s.waterfalls, panes: s.panes };
});

const WAVE = 'glass wave r 500';
registerGodItem({
  id: 'glass.wave',
  tab: 'world',
  section: 'Destruction',
  label: 'Shatter wave (every window pops)',
  icon: '🪟',
  feature: 'glass',
  kind: 'button',
  onPress: () => void sys?.command(['wave', 'r', '500']),
  command: WAVE,
});

registerCodex({
  id: 'D06',
  title: 'Glass everywhere',
  pitch: 'Shop windows, office towers, greenhouses and crystals all shatter — and stay broken.',
  category: 'Destruction',
  feature: 'glass',
  controls: {
    pc: 'Shoot windows (J / left mouse), explode near them, fly a jet low and fast · Tab ▸ World ▸ Destruction ▸ Shatter wave',
    pad: 'FIRE / EXPLODE near buildings · GOD ▸ World ▸ Destruction',
    phone: 'FIRE, 💥 near buildings · ☰ ▸ World ▸ Destruction',
  },
  tryIt: 'night; teleport city.downtown; wait 2; glass wave r 400',
});
