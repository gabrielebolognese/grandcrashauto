/**
 * T7-N07 · LEVIATHAN: the 500-tonne ground-effect sea-skimmer (mode 'wig'). Skims 4 m over the waves at 450 km/h on
 * the cushion of air under its stubby wings, digs a 300 m spray tunnel taking off on the PAR blow, rolls small boats
 * over with its wingtip walls, skips like a flat stone (or cartwheels into a breakup), slides ashore through the beach
 * town on its belly, and ripples six sea-skimming missiles. AI patrols + the beach assault. See docs/part4/T7-N07.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, registerPlayable, registerSpawnable, type PlaceDef } from '../../game/registry';
import { CONFIG } from '../../config';
import { LeviathanSystem } from './System';
import { LEV_CAMS, type LevCamMode } from './types';
import './types';

const NAME = 'leviathan';
const DEG = Math.PI / 180;
let sys: LeviathanSystem | null = null;

registerFeature({ name: NAME, ids: ['T7-N07'], slot: 'postVehicle', order: 17, create: (ctx) => (sys = new LeviathanSystem(ctx)) });
// the Leviathan cameras (a second slot of the feature, no ids: T7-N07 is claimed by `leviathan`)
registerFeature({
  name: 'leviathancam',
  slot: 'postCamera',
  order: -2,
  create: (ctx) => ({
    name: 'leviathancam',
    init() {},
    update() {
      sys?.camera(ctx.engine.realDt);
    },
  }),
});

registerPlayable({
  id: 'leviathan', name: 'Leviathan (500 t sea-skimmer)', icon: '🐋', group: 'Planes', mode: 'wig', feature: NAME,
  get: () => {
    if (!sys) throw new Error('the leviathan feature is off');
    return sys.getPlayable();
  },
});

registerSpawnable({
  id: 'leviathan.patrol', name: 'Leviathan (AI patrol)', icon: '🐋', group: 'Ships', feature: NAME, cost: { bodies: 1, draws: 4 }, footprint: 400,
  spawn: (_at, ctx) => {
    const S = sys;
    if (!S) return null;
    const rep = S.spawnAi('patrol');
    ctx.events.emit('toast', { text: rep.replace(/^error:\s*/, '⚠ '), ms: 2200 });
    if (rep.startsWith('error')) return null;
    const a = S.ais[S.ais.length - 1];
    return {
      get alive() {
        return !a.craft.removed;
      },
      get position() {
        return a.craft.removed ? null : a.craft.model.root.position;
      },
      despawn: () => a.craft.remove(),
    };
  },
});

registerSpawnable({
  id: 'leviathan.assault', name: 'Leviathan beach assault (comes ashore toward you)', icon: '🏖', group: 'Ships', feature: NAME, cost: { bodies: 1, draws: 4 }, footprint: 400,
  spawn: (_at, ctx) => {
    const S = sys;
    if (!S) return null;
    const rep = S.spawnAi('assault');
    ctx.events.emit('toast', { text: rep.replace(/^error:\s*/, '⚠ '), ms: 2600 });
    if (rep.startsWith('error')) return null;
    const a = S.ais[S.ais.length - 1];
    return {
      get alive() {
        return !a.craft.removed;
      },
      get position() {
        return a.craft.removed ? null : a.craft.model.root.position;
      },
      despawn: () => a.craft.remove(),
    };
  },
});

/** The Leviathan base: open water off the airport's coast (searched once, ABSOLUTE, cached). */
let BASE: { ax: number; az: number } | null | undefined;
function base(ctx: GameContext): { ax: number; az: number } | null {
  if (BASE !== undefined) return BASE;
  const S = sys;
  if (!S) return null;
  const o = ctx.origin.offset;
  const ab = (CONFIG.world as unknown as { airportBounds?: { minX: number; maxX: number; minZ: number; maxZ: number } }).airportBounds;
  const cx = ab ? (ab.minX + ab.maxX) / 2 : -3000, cz = ab ? (ab.minZ + ab.maxZ) / 2 : 0;
  const f = S.findSea(cx - o.x, cz - o.z, 12000, 10);
  BASE = f ? { ax: f.x + o.x, az: f.z + o.z } : null;
  return BASE;
}

registerPlace((ctx: GameContext): PlaceDef[] => {
  const b = base(ctx);
  if (!b) return [];
  return [{ id: 'leviathan.base', name: 'Leviathan base (off the airport coast)', icon: '🐋', category: 'site', feature: NAME, ax: b.ax, az: b.az, blurb: 'Open water by the airport: `leviathan base` puts you at the Leviathan\'s helm here.' }];
});

registerGodItem({
  id: 'leviathan.assault', tab: 'chaos', section: 'Airstrikes', label: 'Leviathan beach assault (a 500 t sea-skimmer comes ashore at you)', icon: '🏖', feature: NAME, kind: 'button',
  onPress: () => sys?.toast(sys.spawnAi('assault'), 2600),
  command: 'leviathan ai assault',
});
registerGodItem({
  id: 'leviathan.patrol', tab: 'world', section: 'Ships', label: 'AI Leviathan patrol (skims the outer sea)', icon: '🐋', feature: NAME, kind: 'button',
  onPress: () => sys?.toast(sys.spawnAi('patrol'), 2200),
  command: 'leviathan ai patrol',
});

// ─────────────────────────────── codex ───────────────────────────────
registerCodex({
  id: 'T7-N07', title: 'Leviathan', pitch: 'Half plane, half ship, all trouble: skim the waves at 450 km/h, then keep going up the beach.', category: 'Vehicles', feature: NAME,
  controls: {
    pc: 'Become → Planes → Leviathan (starts on the nearest sea). W/S throttle, A/D turn (in the cushion: flat; above one wingspan: banked and heavy), Space climb out of the cushion, Ctrl dive (dip at speed = SKIP like a flat stone; hold it = cartwheel), hold Shift = PAR BLOW (the engines swing down and lift her out of the water: the spray tunnel), LMB / J fire (twin 23 mm tail turret, 360°), wheel / [ ] = cannon ⇄ sea-skimmers, hold RMB / I = lock a ship, V = SALVO all six, B = BEACH MODE (aims at the nearest coast and floors it: she slides ashore through the town), C views (chase low · cockpit · wingtip · side · beach), X scuttle, R a fresh one, F swim.',
    pad: 'Left stick throttle + turn, A climb, B dive, BOOST = PAR blow, FIRE / ALT (lock), WHEEL weapon, SPECIAL1 salvo, SPECIAL2 beach mode, CAM views.',
    phone: 'Move stick (up / down = throttle, sideways = turn), drag to look, CLIMB / DIVE / BLOW (hold), SALVO, BEACH ⤴, FIRE / ALT / the weapon chip.',
  },
  actions: ['leviathan.salvo', 'leviathan.beach', 'weapon.fire', 'weapon.alt'],
  tryIt: 'leviathan here; leviathan beach downtown',
});

// ─────────────────────────────── video maker ───────────────────────────────
function placeWords(ctx: GameContext, words: string[]): { ax: number; az: number; name: string } | null {
  const f = ctx.commands?.findTarget?.(words);
  return f ? { ax: f.x, az: f.z, name: f.name ?? words.join(' ') } : null;
}

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    const S = sys;
    if (!S) return 'error: the leviathan feature is off';
    const a0 = (args[0] ?? 'here').toLowerCase();
    const rest = args.slice(1);
    const run = (p: Promise<string>, now: string) => {
      void p.then((r) => S.toast(r, 1600));
      return now;
    };
    switch (a0) {
      case 'here':
        return run(S.become(), '🐋 becoming the Leviathan on the nearest sea…');
      case 'base': {
        const b = base(ctx);
        if (!b) return 'error: no open water off the airport';
        return run(S.become({ ax: b.ax, az: b.az }), '🐋 to the Leviathan base…');
      }
      case 'throttle':
      case 'thr':
        return S.throttle(+(rest[0] ?? 1));
      case 'blow':
        return S.blow(rest[0] !== 'off');
      case 'height':
      case 'alt':
        return S.height(+(rest[0] ?? 4) || 4);
      case 'heading':
      case 'hdg': {
        if (!rest.length || rest[0] === 'off') return S.heading(null);
        const deg = +rest[0];
        if (Number.isFinite(deg)) return S.heading((180 - deg) * DEG);
        const t = placeWords(ctx, rest);
        if (!t) return `error: no place "${rest.join(' ')}"`;
        const c = S.player;
        if (!c) return 'error: not in the Leviathan';
        const o = ctx.origin.offset;
        return S.heading(Math.atan2(t.ax - o.x - c.sim.pos.x, t.az - o.z - c.sim.pos.z)) + ` → ${t.name}`;
      }
      case 'beach': {
        if (!rest.length) return S.beach();
        const t = placeWords(ctx, rest);
        if (!t) return `error: no place "${rest.join(' ')}"`;
        return S.beach(t);
      }
      case 'skip':
        return S.skip();
      case 'salvo': {
        const n = rest.length && Number.isFinite(+rest[0]) ? +rest[0] : 6;
        const words = rest.length && Number.isFinite(+rest[0]) ? rest.slice(1) : rest;
        return S.salvo(n, words);
      }
      case 'view':
      case 'cam': {
        const m = (rest[0] ?? 'chase') as LevCamMode;
        if (!LEV_CAMS.includes(m)) return `error: leviathan view ${LEV_CAMS.join('|')}`;
        return S.view(m);
      }
      case 'ai': {
        const m = rest[0] ?? 'patrol';
        if (m !== 'patrol' && m !== 'assault' && m !== 'off') return 'error: leviathan ai patrol|assault|off';
        return S.spawnAi(m);
      }
      case 'info':
        return JSON.stringify(S.info());
      default: {
        // x z (ABSOLUTE) or place words: Become on the nearest sea there
        const x = +args[0], z = +args[1];
        if (Number.isFinite(x) && Number.isFinite(z)) return run(S.become({ ax: x, az: z }), `🐋 becoming the Leviathan near ${x} ${z}…`);
        const t = placeWords(ctx, args);
        if (!t) return `error: no place "${args.join(' ')}" (leviathan here|base|<place>|x z · throttle · blow · height · heading · beach · skip · salvo · view · ai · info)`;
        return run(S.become({ ax: t.ax, az: t.az }), `🐋 becoming the Leviathan on the sea nearest ${t.name}…`);
      }
    }
  },
  'leviathan [here|base|<place words>|x z] · Become the 500 t ground-effect sea-skimmer on the nearest sea · leviathan throttle 0..1 · leviathan blow on|off (PAR: lifts her out of the water) · leviathan height m (2–600: cushion autopilot, > 44 m = heavy) · leviathan heading <deg>|<place> · leviathan beach [<place>] (fly at the coast and slide ashore through the town) · leviathan skip · leviathan salvo [n] [nearest ship|<ship type>|#id|<place>] · leviathan view chase|cockpit|wingtip|side|beach · leviathan ai patrol|assault|off · leviathan info (T7-N07)',
  { feature: NAME, aliases: ['wig', 'ekranoplan'] },
);

registerAgentState(NAME, () => sys?.info() ?? null);
