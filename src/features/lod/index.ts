/**
 * Z04 · Impostors & giant LOD: the feature face of the core LOD service (src/core/Lod.ts = ctx.lod, src/core/Impostor.ts).
 * Creates ctx.lod, evaluates it once per rendered frame (uiUpdate: after the camera), re-bases the impostor cards on
 * origin shifts, draws the home city's far skyline (skyline.ts, D02 "the skyline remembers"), the `lod` command
 * (stats / on / off / tint / demo / skyline), the `?lod` tint and gca.json().features.lod.
 * Decision (T7, 2026-12-17): no second "far pass": W04 already renders the horizon through the far squash (vertices
 * past 0.6 × camera far pulled inside it, monotonic depth, haze) and every horizon owner (terrain ring, ocean, giants,
 * wonders, biomes) is built on it. ctx.lod's default material and the impostor cards use that same squash, so a card
 * or a far mesh 40 km out costs one instance in an existing draw, with no extra scene traversal on phones.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerTargetProvider } from '../../game/registry';
import { LOD_NAMES, LodService } from '../../core/Lod';
import { LOD } from './config';
import { CitySkyline } from './skyline';
import { SpireDemo } from './demo';

const NAME = 'lod';

class LodFeature implements FeatureSystem {
  readonly name = NAME;
  readonly service: LodService;
  readonly skyline: CitySkyline;
  readonly demo: SpireDemo;
  private offs: (() => void)[] = [];

  constructor(private ctx: GameContext) {
    this.service = new LodService(ctx, () => LOD);
    ctx.lod = this.service;
    this.skyline = new CitySkyline(ctx);
    this.demo = new SpireDemo(ctx);
  }

  init(): void {
    const { ctx } = this;
    this.offs.push(ctx.events.on('originShift', () => this.service.onOriginShift()));
    try {
      if (typeof location !== 'undefined' && new URLSearchParams(location.search).has('lod')) this.service.tint = true;
    } catch {
      /* no location */
    }
    this.skyline.init();
  }

  uiUpdate(realDt: number): void {
    if (this.ctx.engine.view.scene !== this.ctx.engine.scene) return; // garage: another scene is drawn
    this.service.tick(performance.now() / 1000);
    this.skyline.tick(realDt);
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs.length = 0;
    this.demo.dispose();
    this.skyline.dispose();
    this.service.dispose();
    if (this.ctx.lod === this.service) this.ctx.lod = undefined;
  }
}

let sys: LodFeature | null = null;
registerFeature({ name: NAME, ids: ['Z04'], slot: 'fx', order: 50, create: (ctx) => (sys = new LodFeature(ctx)) });

function statsLine(): string {
  if (!sys) return 'lod: off';
  const s = sys.service.stats;
  const lv = s.levels.map((n, i) => `${LOD_NAMES[i]} ${n}`).join(' · ');
  const im = s.impostor;
  return (
    `lod ${sys.service.enabled ? 'on' : 'OFF'}${sys.service.tint ? ' (tint)' : ''}: ${s.entries} entries (${lv}), ${s.pools} pools, ` +
    `eval ${s.evalMs.toFixed(3)} ms · impostors ${im.baked}/${im.kinds} kinds baked, ${im.cards} cards, ${im.pages} atlas page(s), bake ${im.bakeMs.toFixed(0)} ms total · ` +
    `skyline ${sys.skyline.count} boxes ${sys.skyline.shown ? 'shown' : 'idle'}, ${sys.skyline.felled} felled · demo spires ${sys.demo.count}` +
    (sys.demo.count ? ` (levels ${sys.demo.levels().map((l) => LOD_NAMES[+l] ?? l).join(', ')})` : '')
  );
}

registerAgentCommand(
  NAME,
  (args) => {
    if (!sys) return 'error: lod feature off (?no=lod)';
    const a = (args[0] ?? 'stats').toLowerCase();
    const s = sys.service;
    switch (a) {
      case 'stats':
      case 'info':
        return statsLine();
      case 'on':
      case 'off':
        s.enabled = a === 'on';
        return statsLine();
      case 'tint': {
        const v = (args[1] ?? '').toLowerCase();
        s.tint = v === 'on' ? true : v === 'off' ? false : !s.tint;
        return `lod tint ${s.tint ? 'on (mid green · far amber · impostor magenta)' : 'off'}`;
      }
      case 'demo': {
        const v = (args[1] ?? '').toLowerCase();
        if (v === 'clear') return `removed ${sys.demo.clear()} spire(s)`;
        if (args.length >= 3 && Number.isFinite(+args[1]) && Number.isFinite(+args[2])) return sys.demo.place(undefined, { x: +args[1], z: +args[2] });
        const km = v ? parseFloat(v) : undefined;
        return sys.demo.place(Number.isFinite(km as number) ? km : undefined);
      }
      case 'skyline': {
        const v = (args[1] ?? '').toLowerCase();
        if (v === 'on' || v === 'off') LOD.skyline.on = v === 'on';
        else if (v === 'fell') {
          const lot = args[2] !== undefined ? parseInt(args[2], 10) : undefined;
          const r = sys.skyline.debugFell(Number.isFinite(lot as number) ? lot : undefined);
          return r < 0 ? 'no such lot on the skyline' : `lot ${r} felled on the far skyline`;
        }
        return `skyline ${LOD.skyline.on ? 'on' : 'off'}: ${sys.skyline.count} boxes, ${sys.skyline.shown ? 'drawn now' : 'nothing past the far plane'}, ${sys.skyline.felled} felled`;
      }
      default:
        return 'usage: lod [stats|on|off|tint [on|off]|demo [km | x z | clear]|skyline [on|off|fell [lot]]]';
    }
  },
  'lod [stats|on|off|tint|demo [km|x z|clear]|skyline [on|off|fell]] · Z04 LOD + impostors: stats per level, freeze LOD (off = finest), ' +
    'tint levels, place the Lantern Spire test landmark km ahead (default 25), the home city far skyline',
  { feature: NAME },
);

registerAgentState(NAME, () => {
  if (!sys) return null;
  const s = sys.service.stats;
  return {
    on: sys.service.enabled, entries: s.entries, levels: s.levels.slice(), pools: s.pools, evalMs: +s.evalMs.toFixed(3),
    impostors: { kinds: s.impostor.kinds, baked: s.impostor.baked, cards: s.impostor.cards, pages: s.impostor.pages },
    skyline: { boxes: sys.skyline.count, shown: sys.skyline.shown, felled: sys.skyline.felled },
    spires: sys.demo.levels().map((l) => LOD_NAMES[+l] ?? l),
  };
});

// `fly jet target spire` / `teleport spire`: the nearest Lantern Spire
registerTargetProvider((words, ctx) => {
  if (!sys || !sys.demo.count || !words.some((w) => w === 'spire' || w === 'lantern')) return null;
  const cam = ctx.engine.camera.position, o = ctx.origin.offset;
  const p = sys.demo.nearest(cam.x + o.x, cam.z + o.z);
  return p ? { x: p.x, z: p.z, name: 'Lantern Spire' } : null;
}, NAME);
