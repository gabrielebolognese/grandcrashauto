/**
 * O03 · Easter-egg islands (T4). Eight hand-designed islands in every world: Duck, Skull, Bowling, Pyramid, Crashed UFO,
 * Golden Dummy, Domino, Car. Placement + island masks are PURE (src/terrain/gen/islands.ts egg slots + ./gen.ts), the
 * live models / physics / destruction stream in here (./system.ts, ./build/*). Teleport → Easter eggs, the Codex,
 * `eggs` command, `target <egg>` / `fly … target <egg>`.
 */
import { lazyPlaces, type PlaceSteps } from '../structures/lazyPlaces';
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerAimProvider, registerCodex, registerGodItem, registerPlace, registerTargetProvider, type PlaceDef } from '../../game/registry';
import { CONFIG } from '../../config';
import { eggSlots, eggsInRect, type EggSite } from '../../terrain/gen/islands';
import { EGG_INFO, EGG_KINDS, type EggKind } from './gen';
import { eggAbs, eggAim, eggArrival, eggDir } from './aim';
import { EggsSystem, NAME } from './system';
import './config';

declare module '../../game/features' {
  interface FeatureMap {
    eggs: EggsSystem;
  }
}

let sys: EggsSystem | null = null;
registerFeature({ name: NAME, ids: ['O03'], slot: 'postVehicle', order: 4, create: (ctx) => (sys = new EggsSystem(ctx)) });

// ─────────────────────────────── helpers ───────────────────────────────
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
function compass(dx: number, dz: number): string {
  const deg = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360;
  return COMPASS[Math.round(deg / 45) % 8];
}

function playerAbs(ctx: GameContext): { x: number; z: number } {
  const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
  const o = ctx.origin.offset;
  return { x: f.x + o.x, z: f.z + o.z };
}

/** The egg a word names: 'skull', 'egg-skull', 'skull island', a repeat id; nearest of that kind (the eight first). */
function siteOf(ctx: GameContext, words: readonly string[]): EggSite | null {
  if (!words.length) return null;
  let w = words.join(' ').toLowerCase().trim();
  w = w.replace(/\s+(island|isle|egg)$/, '').replace(/^(the|egg)[\s.-]+/, '').replace(/^egg-/, '');
  const alias: Record<string, EggKind> = {
    duck: 'duck', 'rubber duck': 'duck', skull: 'skull', bowling: 'bowling', ball: 'bowling', pins: 'bowling', strike: 'bowling',
    pyramid: 'pyramid', ufo: 'ufo', saucer: 'ufo', 'crashed ufo': 'ufo', dummy: 'dummy', 'golden dummy': 'dummy', gold: 'dummy',
    domino: 'domino', dominoes: 'domino', dominos: 'domino', car: 'car', 'car island': 'car',
  };
  const seed = CONFIG.game.seed;
  const direct = [...eggSlots(seed)].find((E) => E.id === words[0] || E.id === `egg-${w}`);
  if (direct) return direct;
  const kind = alias[w];
  if (!kind) {
    // a repeat id: egg-<kind>-<ci>_<cj>
    const m = /^([a-z]+)-(-?\d+)_(-?\d+)$/.exec(w);
    if (m && (EGG_KINDS as readonly string[]).includes(m[1])) {
      const p = playerAbs(ctx);
      return eggsInRect(p.x - 80000, p.z - 80000, p.x + 80000, p.z + 80000, seed).find((E) => E.id === `egg-${w}`) ?? null;
    }
    return null;
  }
  // the nearest of that kind among the eight + repeats within 30 km
  const p = playerAbs(ctx);
  let best: EggSite | null = null;
  let bd = Infinity;
  for (const E of eggsInRect(p.x - 30000, p.z - 30000, p.x + 30000, p.z + 30000, seed)) {
    if (E.kind !== kind) continue;
    const d = (E.ax - p.x) ** 2 + (E.az - p.z) ** 2;
    if (d < bd) {
      bd = d;
      best = E;
    }
  }
  return best ?? eggSlots(seed).find((E) => E.kind === kind) ?? null;
}

function placeOf(E: EggSite): PlaceDef {
  const I = EGG_INFO[E.kind];
  const [x, z, fx, fz] = eggArrival(E.kind);
  const a = eggAbs(E, x, z);
  const f = eggDir(E, fx, fz);
  return {
    id: E.id,
    name: I.name,
    icon: I.icon,
    category: 'egg',
    feature: NAME,
    ax: a.x,
    az: a.z,
    yaw: Math.atan2(f.x, f.z),
    blurb: `easter egg · ${I.blurb}`,
    arrive: { heading: Math.round(((Math.atan2(f.x, -f.z) * 180) / Math.PI + 360) % 360) },
  };
}

// ─────────────────────────────── registrations ───────────────────────────────
// ASK-T1-mxr31e5j: answered from the cache; the 60 km repeat search runs in ctx.tasks after the arrival (lazyPlaces)
let placesSeed = CONFIG.game.seed;
const eggPlaces = lazyPlaces({
  feature: NAME,
  reuse: 5000,
  ready: () => {
    if (placesSeed !== CONFIG.game.seed) {
      placesSeed = CONFIG.game.seed;
      eggPlaces.invalidate();
    }
    return true;
  },
  steps: function* (_ctx: GameContext, ax: number, az: number): PlaceSteps {
    const seed = CONFIG.game.seed;
    const out = eggSlots(seed).map(placeOf);
    yield;
    // rare repeats you are near (within 30 km)
    for (const E of eggsInRect(ax - 30000, az - 30000, ax + 30000, az + 30000, seed)) if (E.slot < 0) out.push(placeOf(E));
    return out;
  },
});
registerPlace(eggPlaces);

registerTargetProvider((words, ctx) => {
  const w0 = words[0] ?? '';
  // cheap reject: only words that can name an egg
  if (!/duck|skull|bowling|ball|pins|strike|pyramid|ufo|saucer|dummy|gold|domino|car|egg/.test(w0)) return null;
  if (w0 === 'car' && words.length === 1) return null; // `target car` = the player's car elsewhere: say "car island"
  const E = siteOf(ctx, words);
  if (!E) return null;
  const [x, , z] = eggAim(E.kind);
  const a = eggAbs(E, x, z);
  return { x: a.x, z: a.z, name: EGG_INFO[E.kind].name };
}, NAME);

registerAimProvider((ax, az) => {
  const seed = CONFIG.game.seed;
  for (const E of eggsInRect(ax - 2000, az - 2000, ax + 2000, az + 2000, seed)) {
    const [x, y, z] = eggAim(E.kind);
    const a = eggAbs(E, x, z);
    if ((a.x - ax) ** 2 + (a.z - az) ** 2 < 160 * 160) {
      // a live duck bobs and flies: aim at where it is
      if (E.kind === 'duck' && sys) {
        const r = sys.recs.get(E.id);
        const p = r?.egg?.built ? r.egg.livePos() : null;
        if (p) return p.y + 40;
      }
      return y;
    }
  }
  return null;
}, NAME);

registerCodex({
  id: 'eggs',
  title: 'Easter-egg islands',
  pitch: 'Eight ridiculous islands hidden in the seas: a 120 m rubber duck, a skull you can fly through, a bowling lane with 50 m pins, a domino spiral, a crashed UFO (do not poke it)… Find them, then wreck them.',
  category: 'World',
  feature: NAME,
  controls: {
    pc: 'Tab → Teleport → Easter eggs (no new keys)',
    pad: 'GOD → Teleport → Easter eggs',
    phone: '☰ GOD → Teleport → Easter eggs · 🥚 pins on the Map',
  },
  tryIt: 'fly viper target domino in 9 agl 80',
});

registerGodItem({
  id: 'eggs.reset', tab: 'world', section: 'Easter eggs', label: 'Rebuild easter eggs', icon: '🥚', feature: NAME, kind: 'button',
  onPress: () => void sys?.reset(), command: 'eggs reset',
});

// ─────────────────────────────── commands ───────────────────────────────
const DOC = 'eggs [list] · eggs reset [id|kind] · eggs go <kind> · eggs hit <kind> — the 8 easter-egg islands (duck skull bowling pyramid ufo dummy domino car): id, distance, bearing, state';

function listEggs(ctx: GameContext): string {
  const p = playerAbs(ctx);
  const seen = sys?.seenKinds() ?? [];
  const lines: string[] = [];
  const seed = CONFIG.game.seed;
  const all = [...eggSlots(seed)];
  for (const E of eggsInRect(p.x - 20000, p.z - 20000, p.x + 20000, p.z + 20000, seed)) if (E.slot < 0) all.push(E);
  for (const E of all) {
    const I = EGG_INFO[E.kind];
    const dx = E.ax - p.x;
    const dz = E.az - p.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    const r = sys?.recs.get(E.id);
    const egg = r?.egg?.built ? r.egg : null;
    const state = egg ? (egg.wrecked ? 'wrecked' : 'intact') : 'intact';
    const det = egg?.detail();
    lines.push(`${I.icon} ${E.id} = ${I.name} · ${(d / 1000).toFixed(1)} km ${compass(dx, dz)} · ${state}${det ? ` (${det})` : ''}${egg ? '' : ' · not loaded'}${seen.includes(E.kind) ? ' · seen' : ''}`);
  }
  return `${all.length} easter eggs (teleport <id>):\n${lines.join('\n')}`;
}

registerAgentCommand(
  'eggs',
  (args, _raw, ctx) => {
    if (!sys) return 'error: eggs feature not running';
    const sub = args[0] ?? 'list';
    if (sub === 'list' || sub === 'ls') return listEggs(ctx);
    if (sub === 'reset') {
      const E = args[1] ? siteOf(ctx, args.slice(1)) : null;
      if (args[1] && !E) return `error: unknown egg "${args.slice(1).join(' ')}"`;
      const n = sys.reset(E?.id);
      return n ? `rebuilt ${n} egg${n > 1 ? 's' : ''}${E ? ` (${EGG_INFO[E.kind].name})` : ''}` : 'nothing loaded to rebuild (eggs rebuild by themselves when you leave and come back)';
    }
    if (sub === 'go') {
      const E = siteOf(ctx, args.slice(1));
      if (!E) return `error: eggs go <${EGG_KINDS.join('|')}>`;
      return ctx.commands.run(`teleport ${E.id}`);
    }
    if (sub === 'hit') {
      const E = siteOf(ctx, args.slice(1));
      if (!E) return `error: eggs hit <${EGG_KINDS.join('|')}>`;
      const r = sys.recs.get(E.id);
      if (!r?.egg?.built) return `error: ${EGG_INFO[E.kind].name} is not loaded here (eggs go ${E.kind} first, then wait ~2 s)`;
      return r.egg.hit();
    }
    return `error: ${DOC}`;
  },
  DOC,
  { feature: NAME },
);

registerAgentState(NAME, (ctx) => {
  if (!sys) return null;
  const p = playerAbs(ctx);
  const seed = CONFIG.game.seed;
  return eggSlots(seed).map((E) => {
    const r = sys!.recs.get(E.id);
    const egg = r?.egg?.built ? r.egg : null;
    return {
      id: E.id,
      kind: E.kind,
      ax: Math.round(E.ax),
      az: Math.round(E.az),
      km: Math.round(Math.sqrt((E.ax - p.x) ** 2 + (E.az - p.z) ** 2) / 100) / 10,
      state: egg?.wrecked ? 'wrecked' : 'intact',
      loaded: !!egg,
      detail: egg?.detail() ?? '',
    };
  });
});

