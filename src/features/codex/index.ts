/**
 * G11 · Codex: how to play (T2). The in-game manual that can never go stale: every feature registers a page next to
 * its code (registerCodex: title, pitch, controls per device, actions, TRY IT); F1 or / (pad View + D-pad ↓, phone
 * ☰ → Codex) opens it in the god menu: categories, search, live keys of the device you use, NEW since your last
 * visit, and TRY IT drops you into a scene with the controls in about two seconds. SURPRISE TOUR plays n random
 * TRY IT scenes back to back as a self-running trailer. See Codex.ts, entries.ts (pre-part-4 pages), keys.ts,
 * god/tabs/codex.ts (the pages in the god menu), docs/part4/G11.md.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registry } from '../../game/registry';
import './config';
import { Codex, type CodexApi } from './Codex';

const NAME = 'codex';

declare module '../../game/features' {
  interface FeatureMap {
    codex: CodexApi;
  }
}

declare module '../../core/events' {
  interface GameEvents {
    /** A TRY IT ran (the Codex page, `try <id>`, a SURPRISE TOUR scene). */
    'codex.tried': { id: string; script: string };
    /** SURPRISE TOUR: a scene started (on) / the tour ended (on false, scene 0). */
    'codex.tour': { on: boolean; scene: number; of: number; id: string };
  }
}

let sys: Codex | null = null;

registerFeature({
  name: NAME,
  ids: ['G11'],
  slot: 'postCamera',
  create: (ctx) => {
    sys = new Codex(ctx);
    // `try` replaces core's fallback (core's commands exist before features are created: register here, not at import)
    registerAgentCommand('try', (args) => tryCmd(args), 'try <codexId | title> · run the Codex TRY IT demo of any feature (try h02 · try split · try core.nuke): the menu closes, the scene is set up behind the warp, the main control is captioned; returns the script it ran. If unsure how to show a feature, try <id>', { feature: NAME, override: true });
    return sys;
  },
});

registerCodex({
  id: 'G11',
  title: 'Codex',
  pitch: 'Every feature, how to play it on your device, and a TRY IT button.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'F1 or / · type to search · ↑/↓ entries · Enter opens · T = TRY IT · Esc back / close · 🎬 SURPRISE TOUR first in the list',
    pad: 'View + D-pad ↓ · D-pad browse · A open · X TRY IT · B back',
    phone: '☰ → Codex · tap an entry · big TRY IT at the bottom of the page',
  },
  actions: ['god.codex'],
  tryIt: 'codex tour 3',
});

// ─────────────────────────────── video maker ───────────────────────────────
function tryCmd(args: string[]): string {
  const q = args.join(' ').trim();
  if (!q) {
    const all = registry.codex().filter((e) => e.tryIt);
    return `try <codexId>: ${all.map((e) => `${e.id} (${e.title})`).join(' · ') || 'no Codex entries yet'}`;
  }
  if (!sys) return 'error: the Codex is off (?no=codex)';
  return sys.tryIt(q, { fresh: true });
}

function listLine(q: string): string {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = registry
    .codex()
    .filter((e) => {
      if (!terms.length) return true;
      const hay = `${e.id} ${e.title} ${e.category} ${e.pitch} ${e.controls?.pc ?? ''} ${e.controls?.pad ?? ''} ${e.controls?.phone ?? ''}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    })
    .slice()
    .sort((a, b) => (a.category < b.category ? -1 : a.category > b.category ? 1 : a.title < b.title ? -1 : 1));
  if (!hits.length) return `nothing in the Codex matches "${q}"`;
  const lines = [`CODEX ${terms.length ? `"${q}" · ` : ''}${hits.length} page${hits.length > 1 ? 's' : ''} (try <id> runs one)`];
  for (const e of hits) lines.push(`  ${e.id.padEnd(16)} ${e.title}${sys?.isNew(e.id) ? ' · NEW' : ''}${e.tryIt ? '' : ' · (no TRY IT)'} [${e.category}]`);
  return lines.join('\n');
}

function codexCmd(args: string[]): string {
  const s = sys;
  if (!s) return 'error: the Codex is off (?no=codex)';
  const sub = args[0] ?? '';
  switch (sub) {
    case '':
    case 'list':
      return listLine(args.slice(1).join(' '));
    case 'open':
    case 'page':
      return s.open(args.slice(1).join(' ') || undefined);
    case 'close':
      s.close();
      return 'Codex closed';
    case 'tour': {
      if (args[1] === 'new') return s.tourNew();
      const n = parseInt(args[1] ?? '', 10);
      const seed = parseInt(args[2] ?? '', 10);
      return s.tour(Number.isFinite(n) ? n : undefined, Number.isFinite(seed) ? seed : undefined);
    }
    case 'stop':
      if (!s.touring) return 'no tour running';
      s.stopTour('stop');
      return 'tour stopped';
    case 'new': {
      const all = registry.codex().filter((e) => s.isNew(e.id));
      return all.length ? `NEW since the last visit: ${all.map((e) => `${e.id} (${e.title})`).join(' · ')}` : 'nothing new since the last visit';
    }
    case 'missing': {
      const m = s.missing();
      return m.length ? `feature ids without a Codex page: ${m.map((x) => `${x.id} (${x.feature})`).join(' · ')}` : 'every feature id has a Codex page';
    }
    case 'keys':
    case 'show': {
      const e = s.entry(args.slice(1).join(' '));
      if (!e) return `error: codex ${sub} <id>`;
      const d = s.device();
      return [`${e.id} · ${e.title} [${e.category}]`, e.pitch, `PC: ${e.controls.pc}`, `Pad: ${e.controls.pad}`, `Phone: ${e.controls.phone}`, `caption (${d}): ${s.mainControl(e, d)}`, e.tryIt ? `TRY IT: ${e.tryIt}` : 'no TRY IT'].join('\n');
    }
    default:
      return listLine(args.join(' '));
  }
}

registerAgentCommand(
  'codex',
  (args) => codexCmd(args),
  'codex [search] · every Codex page (id, title, NEW) · codex open <id> (the page in the god menu, for filming it) · codex close · codex show <id> (the page as text) · codex tour [n] [seed] (SURPRISE TOUR: n random TRY IT scenes, 20 s each, title cards, slow-mo on the big hit; same seed = same reel) · codex tour new (WHAT’S NEW: every page added since the last visit, as a reel) · codex stop · codex new · codex missing',
  { feature: NAME },
);

registerAgentState(NAME, (ctx: GameContext) => (ctx.features.codex ? sys?.json() ?? null : null));
