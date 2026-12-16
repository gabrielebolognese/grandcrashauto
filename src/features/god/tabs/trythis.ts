import { CONFIG } from '../../../config';
import { hayOf, type BuildEnv, type Card } from '../model';

/**
 * G01 × G13 · The "Try this!" row, the first section of the Chaos tab: big gradient cards, one per ready-made
 * disaster (G13's `ctx.features.trythis`), led by ↻ Again (the last one), 🎬 the Director's pick (the remix of the day)
 * and 🔀 Remix (two presets fused; its command shows the exact next one). Presets whose features are missing are
 * hidden (greyed "coming soon" in ?debug); with fewer than two presets the row links SURPRISE ME instead of Remix.
 */

export const TRY_GROUP = 'Try this!';
const RANK = -0.5;

export function tryThisCards(env: BuildEnv, surprise: () => string): Card[] {
  const api = env.ctx.features.trythis;
  if (!api) return [];
  const out: Card[] = [];
  const base = (id: string, rank: number, icon: string, name: string, hint: string, from: string, to: string): Card => ({
    key: `chaos:${id}`,
    tab: 'chaos',
    id,
    group: TRY_GROUP,
    groupRank: RANK,
    rank,
    icon,
    name,
    hint,
    kind: 'go',
    feature: 'trythis',
    hay: hayOf(name, hint, 'try this preset scene disaster ready made', id),
    accent: from,
    art: { from, to },
    goLabel: 'Try this!',
    command: () => '',
    run: () => '',
  });

  const last = api.last;
  if (last) {
    const c = base('try.again', 0, '↻', `Again: ${last.title}`, 'the last one, from the top', last.gradient[0], last.gradient[1]);
    c.detail = `${last.title} once more, from the warp. (${last.command})`;
    c.badge = 'AGAIN';
    c.command = () => 'preset again';
    c.run = () => api.run('again');
    out.push(c);
  }
  const list = api.list();
  const pick = list.length >= 2 ? api.pick() : null;
  if (pick) {
    const c = base('try.pick', 1, pick.icon, "Director's pick", pick.title.replace(/^Director's pick:\s*/, ''), pick.gradient[0], pick.gradient[1]);
    c.detail = `Today's remix (it changes at midnight): ${pick.title.replace(/^Director's pick:\s*/, '')}. Place, time and weather from one card, the machine and the ending from another, plus a chaos event.`;
    c.badge = 'TODAY';
    c.command = () => 'preset pick';
    c.run = () => api.run('pick');
    out.push(c);
  }
  if (list.length >= 2) {
    const peek = () => api.peekRemix();
    const p = peek();
    if (p) {
      const c = base('try.remix', 2, '🔀', 'REMIX', p.title, '#ff7a6b', '#b8a6e8');
      c.detail = 'Two presets fused into a new one: place, time and weather from the first, the machine and the ending from the second, plus one chaos event a few seconds after GO. Never the same as your last five; the command below replays this exact one.';
      c.badge = 'NEW EVERY TIME';
      c.command = () => peek()?.command ?? 'preset remix';
      c.run = () => api.run('remix');
      out.push(c);
    }
  } else {
    // fewer than two presets here: the row still offers a disaster
    const c = base('try.surprise', 2, '🎲', 'Surprise me instead', 'a random place, machine and burst of chaos', '#ff7a6b', '#ffe39a');
    c.detail = 'Remix needs two ready-made scenes; this build has fewer. SURPRISE ME rolls a place, a machine and a burst of things to crash into.';
    c.command = () => 'surprise';
    c.run = surprise;
    out.push(c);
  }
  list.forEach((p, i) => {
    const c = base(`try.${p.id}`, 10 + i, p.icon, p.title, p.blurb, p.gradient[0], p.gradient[1]);
    c.detail = `${p.blurb}. ${p.aim} About ${p.length} s; if you just watch, it ends in destruction on its own.${p.upgraded ? ` (Now with ${p.upgraded}.)` : ''}`;
    c.badge = `~${p.length} s`;
    // its feature (or an upgrade) landed since you last looked: NEW (G01's pill) / UPGRADED until you run it
    if (p.fresh && p.upgraded) c.badge = '✨ UPGRADED';
    else if (p.fresh) c.fresh = true;
    c.hay = hayOf(p.title, p.blurb, p.id, p.tags.join(' '), 'try this preset scene disaster');
    c.command = () => p.command;
    c.run = () => api.run(p.id);
    out.push(c);
  });
  const debug = typeof location !== 'undefined' && /[?&]debug\b/.test(location.search);
  const showSoon = debug || !!(CONFIG.features.trythis as { showMissing?: boolean } | undefined)?.showMissing;
  if (showSoon) {
    api.soon().forEach((p, i) => {
      const c = base(`try.${p.id}`, 100 + i, p.icon, p.title, `coming soon · needs ${p.missing.join(', ')}`, p.gradient[0], p.gradient[1]);
      c.dim = true;
      c.badge = 'SOON';
      c.detail = `${p.blurb}. Coming soon: it needs ${p.missing.join(', ')} (shown because of ?debug).`;
      c.command = () => p.command;
      c.run = () => api.run(p.id);
      out.push(c);
    });
  }
  return out;
}
