/**
 * S01 · Megastructures: kilometre-scale wonders (stone arch, pyramids, Sentinels, the space-elevator tether, ring
 * walls, monolith fields) placed by the structure lattice, streamed by `structures`, visible from tens of km,
 * crashable and able to come down in stages. Places (Teleport → Wonders), `wonders` commands, Codex, god items.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem, registerPlace, type PlaceDef } from '../../game/registry';
import { aimOf, KIND_LABEL, kindOf, WONDER_KINDS } from './gen';
import { bearingOf, compassOf, hasModel, KIND_WORDS, WondersSystem } from './Wonders';
import './gen';
import { len2 } from '../../core/math';

const NAME = 'wonders';

declare module '../../game/features' {
  interface FeatureMap {
    wonders: WondersSystem;
  }
}

let sys: WondersSystem | null = null;

registerFeature({
  name: NAME,
  // the 'structures' host feature claims S01 (its perf owner → T4); a feature ID may have only one owner
  ids: ['S01-wonders'],
  slot: 'postVehicle',
  order: 2,
  create(ctx: GameContext) {
    sys = new WondersSystem(ctx);
    ctx.features.wonders = sys;
    return sys;
  },
});

// ── Teleport → Wonders: each wonder's gate, facing it (G02 offers ground / 500 m / 3 km / 10 km) ──
registerPlace(Object.assign((_ctx: GameContext): PlaceDef[] => (sys ? sys.places() : []), { feature: NAME }));

// ── Codex ──
registerCodex({
  id: 'S01',
  title: 'Megastructures',
  pitch: 'Kilometre-scale wonders. Fly through them, then bring them down.',
  category: 'Places',
  feature: NAME,
  controls: {
    pc: 'Tab → Teleport → Wonders (ground, 500 m, 3 km). Fly under the arch, ram it, or put a missile into its keystone.',
    pad: 'GOD → Teleport → Wonders. Fire at the keystone, the neck of a Sentinel, the tether 3 km up.',
    phone: '☰ GOD → Teleport → Wonders, or tap a wonder pin on the Map. FIRE at the weak spot.',
  },
  tryIt: 'wonders try',
});

// ── video maker ──
const DOC =
  'wonders [km] [kind] · nearest wonders: id name kind distance bearing state · wonders go <id|kind> [ground|500|3000|10000] · ' +
  'wonders hit <id|kind> [keystone|head|neck|top|base|N] (break a section: the collapse plays out) · wonders reset [id|kind] · ' +
  'wonders try [kind] (a Viper 3 km out at 900 m, heading for it) · wonders stats · targets: fly jumbo target arch in 15';

registerAgentCommand(
  NAME,
  (args, _raw, ctx) => {
    if (!sys) return 'error: wonders feature off';
    const w0 = args[0] ?? '';
    if (w0 === 'help') return DOC;
    if (w0 === 'stats') {
      const st = ctx.features.structures?.stats;
      return JSON.stringify({ live: sys.live.size, dust: sys.dust.count, streamer: st ?? null });
    }
    if (w0 === 'reset' || w0 === 'restore' || w0 === 'rebuild') {
      const site = args.length > 1 && args[1] !== 'all' ? sys.resolve(args.slice(1)) : null;
      const n = sys.resetAll(site ?? undefined);
      return `rebuilt ${n} wonder${n === 1 ? '' : 's'}${site ? ` (${site.name})` : ''}`;
    }
    if (w0 === 'go' || w0 === 'teleport') {
      const hw = ['ground', '500', '3000', '10000'];
      const h = args.find((a) => hw.includes(a));
      const site = sys.resolve(args.slice(1).filter((a) => !hw.includes(a)));
      if (!site) return 'error: no such wonder (wonders lists them)';
      sys.invalidatePlaces(); // the place list is cached 2 s and cachedOnly: rebuild it now that the site is settled
      return ctx.commands.exec(`map go wonder-${site.key}${h ? ` ${h}` : ''}`);
    }
    if (w0 === 'hit' || w0 === 'break' || w0 === 'fell') {
      const parts = ['keystone', 'head', 'neck', 'top', 'base', 'foot', 'gate', 'body'];
      const part = args.find((a, i) => i > 0 && (parts.includes(a) || /^\d+$/.test(a))) ?? (w0 === 'fell' ? 'base' : '');
      const site = sys.resolve(args.slice(1).filter((a) => a !== part));
      if (!site) return 'error: no such wonder (wonders lists them)';
      return sys.hit(site, part);
    }
    if (w0 === 'try') {
      const site = sys.resolve([args[1] ?? 'arch']);
      if (!site) return 'error: no wonder nearby';
      const kind = kindOf(site.type);
      const a = aimOf(kind, site.seed, site.yaw, site.gate, site.ax, site.az);
      // 3 km out along the gate line, 900 m up, heading for the opening / the aim point
      const g = site.gate ?? { ax: site.ax + 3000, az: site.az, heading: 270 };
      const dx = g.ax - site.ax, dz = g.az - site.az;
      const l = len2(dx, dz) || 1;
      const reach = 3000 + (kind === 'arch' ? 0 : 1200);
      const sx = site.ax + a.x + (dx / l) * reach, sz = site.az + a.z + (dz / l) * reach;
      const heading = bearingOf(site.ax + a.x - sx, site.az + a.z - sz);
      const agl = kind === 'arch' ? 900 : Math.max(300, Math.min(1500, a.y));
      return ctx.commands.run(`fly viper agl ${agl} heading ${heading} at ${sx.toFixed(0)} ${sz.toFixed(0)}`) + ` · ${site.name} dead ahead`;
    }
    // list
    const km = parseFloat(args.find((a) => /^\d+(\.\d+)?$/.test(a)) ?? '');
    const kw = args.map((a) => KIND_WORDS[a]).find(Boolean);
    const list = sys.nearest(Number.isFinite(km) ? km : 60, kw);
    if (!list.length) return `no wonders within ${Number.isFinite(km) ? km : 60} km${kw ? ` (${kw})` : ''}`;
    const kinds = new Set(list.map((e) => kindOf(e.site.type)));
    return [
      `${list.length} wonders within ${Number.isFinite(km) ? km : 60} km (${kinds.size} kinds; wonders go <id> · wonders hit <id> · fly jumbo target <kind|id>):`,
      ...list.slice(0, 10).map((e) => {
        const s = e.site;
        const w = sys!.live.get(s.key);
        return `wonder-${s.key} · ${s.name} · ${kindOf(s.type)} · ${(e.d / 1000).toFixed(1)} km ${compassOf(e.dx, e.dz)} (${bearingOf(e.dx, e.dz)}°) · ${w ? w.stateText() : 'not loaded'}`;
      }),
    ].join('\n');
  },
  DOC,
  { feature: NAME, aliases: ['wonder'] },
);

registerAgentState(NAME, () => {
  if (!sys) return null;
  let collapsing = 0;
  let nearest: { id: string; kind: string; km: number; state: string } | null = null;
  let bd = Infinity;
  const f = sys.focusAbs();
  for (const w of sys.live.values()) {
    if (w.active) collapsing++;
    const d = len2(w.site.ax - f.x, w.site.az - f.z);
    if (d < bd) {
      bd = d;
      nearest = { id: `wonder-${w.site.key}`, kind: w.kind, km: Math.round(d / 100) / 10, state: w.stateText() };
    }
  }
  return { loaded: sys.live.size, collapsing, nearest, dust: sys.dust.count, kinds: WONDER_KINDS.filter(hasModel) };
});

// ── god menu ──
registerGodItem({
  id: 'wonders.reset', tab: 'world', section: 'Wonders', label: 'Rebuild every wonder', icon: '🏛️', feature: NAME, kind: 'button',
  onPress: () => {
    sys?.resetAll();
  },
  command: 'wonders reset',
});
registerGodItem({
  id: 'wonders.fell', tab: 'chaos', section: 'Wonders', label: 'Bring down the nearest wonder', icon: '🏚️', feature: NAME, kind: 'button',
  onPress: () => {
    const s = sys?.resolve(['nearest']);
    if (s && sys) sys.ctx.events.emit('toast', { text: sys.hit(s, '') });
  },
  command: 'wonders hit nearest',
});

export { KIND_LABEL };
