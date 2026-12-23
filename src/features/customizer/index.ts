/**
 * C02 · Character customizer: make your own person in a minute (body, face, hair, outfit, extras, colours, a cape
 * that flutters, an aura colour), save up to 12, share a code ("GCAC1-…", `?char=` in the URL), become them on foot
 * or as the hero, and CRASH TEST them. See docs/part4/C02.md. Parts / cape live in src/npc (model, material,
 * appearance); default looks in ctx.characters (setDefaultLook).
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlayable, registry } from '../../game/registry';
import { lookToCode, lookHeight, randomLook, type Appearance } from '../../npc/appearance';
import './config';
import type { CustomizerApi, CustomizerSystem, CzSave, LookTarget } from './CustomizerSystem';

const NAME = 'customizer';

declare module '../../game/features' {
  interface FeatureMap {
    customizer: CustomizerApi;
  }
}

let sys: CustomizerSystem | null = null;
let roll: typeof import('./CustomizerSystem').rollRng | null = null; // comes with the chunk

registerFeature({
  name: NAME,
  ids: ['C02'],
  slot: 'postCamera',
  order: 2,
  load: 'firstUse', // Z12: the editor, its preview and the crash test are their own chunk …
  // … but a character you wear (saved, or a ?char= link) is on from the first frame
  bootIf: (params, ctx) => {
    if (params.has('char')) return true;
    const d = ctx.save.feature<CzSave>('customizer', { slots: [], current: null, player: null, hero: null }).data;
    return !!(d.player || d.hero);
  },
  module: async () => {
    const [{ CustomizerSystem, rollRng }, { Editor }] = await Promise.all([import('./CustomizerSystem'), import('./Editor')]);
    roll = rollRng;
    return {
      default: (ctx: GameContext) => {
        sys = new CustomizerSystem(ctx);
        sys.editorHost = new Editor(ctx, sys);
        ctx.features.customizer = sys;
        return sys;
      },
    };
  },
});

// ── Become: "Me: <name>" (on foot) and "Hero: <name>" wear the working look, then hand over to the core walker / H01 ──
registerPlayable({
  id: 'me',
  name: 'Me: my character',
  icon: '🧑',
  group: 'Characters',
  mode: 'foot',
  feature: NAME,
  get: (ctx) => {
    if (sys) sys.use(sys.current(), 'player');
    const foot = registry.playable('foot');
    if (!foot) throw new Error('walking is not available');
    return foot.get(ctx);
  },
});
registerPlayable({
  id: 'me.hero',
  name: 'Hero: my character',
  icon: '🦸',
  group: 'Characters',
  mode: 'hero',
  feature: NAME,
  needs: ['hero'],
  air: true,
  get: (ctx) => {
    if (sys) sys.use(sys.current(), 'hero');
    const hero = registry.playable('hero');
    if (!hero) throw new Error('the hero feature is off');
    return hero.get(ctx);
  },
});

registerCodex({
  id: 'C02',
  title: 'Make your character',
  pitch: 'Body, face, hair, outfit, cape, aura: build someone, share the code, become them.',
  category: 'People',
  feature: NAME,
  icon: '🧑',
  controls: {
    pc: 'Tab → Become → My characters → Character editor · drag the preview to turn it, wheel zooms · tabs Body / Face / Hair / Outfit / Extras / Colours / Aura (Q / E switch) · Save · Become · Become hero · Share code · Paste code · Randomize · CRASH TEST · Esc closes',
    pad: 'GOD → Become → My characters · D-pad moves between controls · A changes · LB / RB switch tabs · right stick turns the preview · B closes',
    phone: '☰ GOD → Become → My characters · drag the preview (pinch zooms) · tabs as chips, big swatches in the bottom sheet · Save / Become / Share stay pinned at the bottom',
  },
  caption: { pc: 'Tab → Become → Character editor', pad: 'GOD → Become → My characters', phone: '☰ → Become → My characters' },
  tryIt: 'look edit random',
});

const DOC =
  'look [status] · your character (C02): look edit [new|random|<code|name>] opens the editor · look random [seed] (wear a random character on foot and as the hero; prints its code) · look use <code|slot name|#> [me|hero] (default both) · look me <code|name> · look hero <code|name> · look share (the code of the current look) · look list (saved slots) · look save [name] · look name <name> · look reset [me|hero] (back to the stock walker / Kestrel) · look crash (CRASH TEST: a hatchback hits your character in slow motion) · look close';

function describe(a: Appearance): string {
  return `"${a.name || 'unnamed'}" ${lookHeight(a).toFixed(2)} m · ${lookToCode(a)}`;
}

function lookCommand(args: string[], raw: string, ctx: GameContext): string {
  const s = sys;
  if (!s) return 'error: the customizer feature is off';
  // codes are case-sensitive: the original words of the command
  const words = raw.trim().split(/\s+/).slice(1);
  const sub = (args[0] ?? 'status').toLowerCase();
  const rest = words.slice(1);
  const whoOf = (w: string | undefined): LookTarget | null => (w === 'me' || w === 'foot' || w === 'player' ? 'player' : w === 'hero' ? 'hero' : w === 'both' ? 'both' : null);
  switch (sub) {
    case 'status':
    case 'show': {
      const p = ctx.characters?.defaultLook?.('player');
      const h = ctx.characters?.defaultLook?.('hero');
      return `current ${describe(s.current())} · on foot: ${p ? `"${p.name || '?'}"` : 'stock'} · hero: ${h ? `"${h.name || '?'}"` : 'Kestrel'} · ${s.slots().length} saved${s.isOpen ? ' · editor open' : ''}`;
    }
    case 'edit':
    case 'open':
    case 'editor': {
      const w = rest.join(' ');
      if (!w) return s.openEditor();
      if (w.toLowerCase() === 'new') return s.openEditor('new');
      if (w.toLowerCase() === 'random') return s.openEditor('random');
      const l = s.find(w);
      return l ? s.openEditor(l) : `error: no saved character or code "${w}"`;
    }
    case 'close':
      s.close();
      return 'editor closed';
    case 'random': {
      const seed = rest[0] !== undefined && Number.isFinite(Number(rest[0])) ? Number(rest[0]) : undefined;
      const l = randomLook(roll!(seed));
      s.use(l, whoOf(rest[seed !== undefined ? 1 : 0]?.toLowerCase()) ?? 'both');
      return `wearing ${describe(l)}`;
    }
    case 'use':
    case 'wear':
    case 'me':
    case 'hero': {
      let who: LookTarget = sub === 'me' ? 'player' : sub === 'hero' ? 'hero' : 'both';
      const ws = rest.slice();
      const last = whoOf(ws[ws.length - 1]?.toLowerCase());
      if (last && ws.length > 1) {
        who = last;
        ws.pop();
      }
      const w = ws.join(' ');
      if (!w) return 'error: look use <code|slot name|#>';
      const l = s.find(w);
      if (!l) return `error: no saved character or code "${w}" (look list)`;
      s.use(l, who);
      return `wearing ${describe(l)} ${who === 'both' ? 'on foot and as the hero' : who === 'player' ? 'on foot' : 'as the hero'}`;
    }
    case 'share':
    case 'code':
      return lookToCode(s.current());
    case 'list': {
      const sl = s.slots();
      if (!sl.length) return 'no saved characters yet (look save [name])';
      return sl.map((x, i) => `${i + 1}. ${x.name} · ${x.code}`).join('\n');
    }
    case 'save': {
      const l = s.current();
      if (rest.length) l.name = rest.join(' ').slice(0, 24);
      return s.saveLook(l);
    }
    case 'name': {
      const l = s.current();
      if (!rest.length) return 'error: look name <name>';
      l.name = rest.join(' ').slice(0, 24);
      s.use(l, 'both');
      return `renamed: ${describe(l)}`;
    }
    case 'reset': {
      const who = whoOf(rest[0]?.toLowerCase()) ?? 'both';
      s.reset(who);
      return `back to ${who === 'hero' ? 'Kestrel' : who === 'player' ? 'the stock walker' : 'the stock walker and Kestrel'}`;
    }
    case 'crash':
    case 'crashtest':
      return s.crashTest();
    default: {
      // a bare code / slot name = use it
      const l = s.find(words.join(' '));
      if (l) {
        s.use(l, 'both');
        return `wearing ${describe(l)} on foot and as the hero`;
      }
      return `error: unknown "look ${sub}". ${DOC}`;
    }
  }
}

registerAgentCommand('look', lookCommand, DOC, { feature: NAME });

registerAgentState('look', (ctx) => {
  if (!sys) return null;
  const c = sys.current();
  return {
    name: c.name ?? null,
    code: lookToCode(c),
    onFoot: ctx.characters?.defaultLook?.('player')?.name ?? null,
    hero: ctx.characters?.defaultLook?.('hero')?.name ?? null,
    open: sys.isOpen,
    slots: sys.slots().length,
  };
});
