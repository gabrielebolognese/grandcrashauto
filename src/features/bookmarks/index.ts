/**
 * G14 · Bookmarks & share links (T2; slice A landed with G02-b): save any moment (where, as what, how fast, the clock,
 * the weather and every registered bookmark part) as a gca script, compressed into a code and a link that opens the
 * game straight into it. "On the edge" bookmarks reopen frozen at 5 % behind ⏸ TAP TO UNLEASH. The god menu's
 * Teleport tab lists them (src/features/god/tabs/teleport.ts, group "Bookmarks": save cards + one card per bookmark
 * with Copy link / Share / Delete). Files: Bookmarks.ts (capture, load runner, edge freeze, links), codec.ts
 * (bm1 / bm0 codes), bookmarks.css. Docs: docs/part4/G14.md, endpoint fragment public/endpoint/features/G14.md.
 * Every bookmark is also a 🔖 pin on the map (registry place 'bm.<hash>'; its card's primary action Open moment).
 * Not yet: thumbnails.
 */
import type { GameContext } from '../../game/contracts';
import { registerFeature } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerPlace } from '../../game/registry';
import { registerMapAction } from '../../ui/map/actions';
import { distanceLabel } from '../teleport/places';
import { Bookmarks, type BookmarkEntry, type BookmarksApi } from './Bookmarks';
import { codeOf, decode, decodeSync } from './codec';
import { BM } from './config';

const NAME = 'bookmarks';

declare module '../../game/features' {
  interface FeatureMap {
    bookmarks: BookmarksApi;
  }
}

let sys: Bookmarks | null = null;

registerFeature({
  name: NAME,
  ids: ['G14'],
  slot: 'postCamera',
  create(ctx: GameContext) {
    sys = new Bookmarks(ctx);
    return sys;
  },
});

const DOC =
  'bookmark [list] · bookmark save [name] [edge] (→ code + url; edge = it reopens frozen at 5 % until a press) · ' +
  'bookmark load <code | link | name | #n | last> [hold S] (teleport + become + time + weather + every part; takes 1–3 s; hold = an edge freeze lets go after S real s) · ' +
  'bookmark script <code | name | #n | last> (the plain gca script inside) · bookmark code <name | #n | last> · ' +
  'bookmark delete <name | #n | all> · bookmark unleash (release an edge freeze) · links: <game url>?autostart#bm=<code>';

function ago(t: number): string {
  const s = Math.max(0, Date.now() / 1000 - t);
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

function line(ctx: GameContext, e: BookmarkEntry, i: number): string {
  const tags = [e.edge ? '⏸ edge' : '', e.got ? 'received' : ''].filter(Boolean).join(' · ');
  return `#${i + 1} ${e.icon} ${e.name} · ${distanceLabel(ctx, e.ax, e.az)} · ${ago(e.t)}${tags ? ` · ${tags}` : ''}`;
}

function bookmarkCommand(b: Bookmarks, args: string[], raw: string, ctx: GameContext): string {
  // codes and names keep their case: read them from the raw text (the language lowercases `args`)
  const words = String(raw ?? '').trim().split(/\s+/).slice(1);
  const sub = args[0] ?? 'list';
  const rest = words.slice(1).join(' ').trim();
  switch (sub) {
    case 'list':
    case 'ls': {
      const list = b.list();
      if (!list.length) return 'no bookmarks yet: bookmark save [name] [edge] (or Tab → Teleport → Bookmarks → 📌 Save this moment)';
      return [`${list.length} bookmark${list.length === 1 ? '' : 's'} (newest first) · bookmark load <#n | name | last>:`, ...list.map((e, i) => line(ctx, e, i))].join('\n');
    }
    case 'save':
    case 'add':
    case 'new': {
      if (codeOf(rest)) return importCode(b, rest);
      let name = rest;
      let edge = false;
      const m = /(?:^|\s)(edge|⏸)$/i.exec(name);
      if (m) {
        edge = true;
        name = name.slice(0, m.index).trim();
      }
      const r = b.save(name || undefined, edge);
      if (typeof r === 'string') return r;
      return [
        `saved "${r.name}" as #1${r.edge ? ' (on the edge: it reopens frozen)' : ''}`,
        `code: ${r.code}`,
        `url: ${b.link(r)}`,
        '(a shorter bm1 code is ready a moment later: bookmark code last)',
      ].join('\n');
    }
    case 'load':
    case 'open':
    case 'go': {
      // "… hold 3": an edge freeze lets go by itself after 3 real seconds (filming)
      const m = /\s*\bhold\s+(\d+(?:\.\d+)?)\s*s?$/i.exec(rest);
      const ref = (m ? rest.slice(0, m.index) : rest).trim();
      return b.load(ref || 'last', m ? { hold: Number(m[1]) } : undefined);
    }
    case 'script':
    case 'show': {
      const e = b.find(rest || 'last');
      if (e) return `"${e.name}"${e.edge ? ' (edge)' : ''}:\n${e.s}`;
      const code = codeOf(rest);
      if (!code) return `error: no bookmark "${rest}" and no code in it`;
      const p = decodeSync(code);
      if (p) return `"${p.n}":\n${p.s}`;
      return importCode(b, code);
    }
    case 'code':
    case 'link':
    case 'url': {
      const e = b.find(rest || 'last');
      return e ? `"${e.name}"\ncode: ${e.code}\nurl: ${b.link(e)}` : `error: no bookmark "${rest || 'last'}" (bookmark list)`;
    }
    case 'delete':
    case 'remove':
    case 'del':
    case 'rm':
      return rest ? b.remove(rest) : 'error: bookmark delete <name | #n | all>';
    case 'unleash':
    case 'release':
    case 'play':
      return b.unleash() ? 'unleashed: full speed again' : 'nothing is frozen on the edge';
    case 'edge':
    case 'freeze':
      // inside a loading script it is handled by the loader (after the teleport); typed directly: freeze now
      b.freezeEdge(rest || 'this moment');
      return `frozen on the edge at ${Math.round(100 * BM.edgeScale)} % time: any key / tap / button (or bookmark unleash) lets it go`;
    default: {
      // "bookmark <code | name>" = load it
      if (codeOf(words.join(' ')) || b.find(words.join(' '))) return b.load(words.join(' '));
      return `error: ${DOC}`;
    }
  }
}

/** A bm1 code is decoded asynchronously: it lands in the list (received) and `bookmark script last` shows it. */
function importCode(b: Bookmarks, text: string): string {
  const code = codeOf(text);
  if (!code) return 'error: no code in it (bm0. / bm1.)';
  const have = b.find(code);
  if (have) return `"${have.name}" is already #${b.list().indexOf(have) + 1}:\n${have.s}`;
  decode(code).then(
    (p) => b.adopt(p, code),
    (err) => b.note(`⚠ Broken bookmark: ${(err as Error)?.message ?? err}`),
  );
  return 'decoding (compressed code): it joins the list in a moment as #1 · run `bookmark script last` to read it';
}

registerAgentCommand('bookmark', (args, raw, c) => (sys ? bookmarkCommand(sys, args, raw, c) : 'error: bookmarks are off (?no=bookmarks)'), DOC, {
  feature: NAME,
  aliases: ['bookmarks', 'bm'],
});

registerCodex({
  id: 'G14',
  title: 'Bookmarks & share links',
  pitch: 'Save any moment and send it: they open your exact scene.',
  category: 'God mode',
  feature: NAME,
  controls: {
    pc: 'Tab → Teleport → Bookmarks · 📌 Save this moment (⏸ Save on the edge = it reopens frozen) · click one to go · 🔗 Copy link',
    pad: 'View → Teleport → Bookmarks · A save / go · X copy link',
    phone: '☰ → Teleport → Bookmarks · SAVE · tap one to go · 📤 SHARE sends the link',
  },
  actions: ['god.menu'],
  tryIt: 'become plane.jumbo agl 400; wait 1; bookmark save jumbo demo edge; wait 1; bookmark load last',
  caption: { pc: 'Tab → Teleport → Bookmarks', pad: 'View → Teleport → Bookmarks', phone: '☰ → Teleport → Bookmarks' },
  icon: '📌',
});

registerAgentState(NAME, () => sys?.json() ?? { count: 0 });

// 🔖 pins on the map (and `places custom`, `teleport bm.<id>`, `fly … target <name>`)
registerPlace(() => sys?.places() ?? []);

// the pin's card: replay the whole moment (time, weather, what you were, spawns, every part), not just the spot
registerMapAction({
  id: 'bookmark.open',
  label: (t) => (sys?.byPlaceId(t.id ?? '')?.edge ? 'Open moment ⏸' : 'Open moment'),
  icon: '🔖',
  targets: ['place'],
  feature: NAME,
  order: 0,
  primary: true,
  tone: 'primary',
  toast: 'errors',
  aliases: ['open', 'moment'],
  doc: 'a bookmark pin: load the whole saved moment (G14), not just the spot',
  when: (t) => !!t.id && t.id.startsWith('bm.') && !!sys?.byPlaceId(t.id),
  run: (t) => {
    const e = sys?.byPlaceId(t.id ?? '');
    return e && sys ? sys.load(e.code) : 'error: that bookmark is gone';
  },
});
