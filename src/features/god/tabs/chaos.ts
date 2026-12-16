import type { GameContext } from '../../../game/contracts';
import { chaosRegistry } from '../../chaos/registry';
import { LEVEL_LABELS } from '../../chaos/types';
import type { Card, TabLive } from '../model';

/**
 * G01 × F06 · The Chaos tab. The director's controls lead (level, how often, everything at once, stop, ticker), the
 * "Trigger now" cards climb from Lively to Apocalypse with a level badge and colour (faded when the event has nothing
 * to work with here), a live banner on top says what the director is doing, and the tab button shows the level.
 * Everything goes through F06's public API (`ctx.features.chaos`) and its catalogue registry: with the chaos feature
 * off (?no=chaos) the tab is plain cards.
 */

/** Director controls in this order; anything else in that section follows by name. */
const DIRECTOR_ORDER = ['chaos.level', 'god.chaosRate', 'chaos.all', 'chaos.stop', 'chaos.ticker'];
/** Calm → Apocalypse. */
const LEVEL_ACCENT = ['#9ee0c8', '#ffe39a', '#ffb38a', '#ff7a6b', '#e2536a'] as const;
const LEVEL_ICON = ['🕊️', '🌤️', '🔥', '💥', '🌋'] as const;
const EVENT_PREFIX = 'chaos.event.';

/** Called per Chaos-tab card while the tab's cards are built (once per menu open). */
export function decorateChaosCard(c: Card, ctx: GameContext): void {
  const i = DIRECTOR_ORDER.indexOf(c.id);
  if (i >= 0) {
    c.rank = i;
    return;
  }
  if (!c.id.startsWith(EVENT_PREFIX)) return;
  const id = c.id.slice(EVENT_PREFIX.length);
  const def = chaosRegistry.events().find((e) => e.id === id);
  if (!def) return;
  const lv = Math.max(1, Math.min(4, Math.round(Number(def.minLevel) || 1)));
  const name = LEVEL_LABELS[lv];
  let ok = true;
  try {
    ok = !def.needs || !!def.needs(ctx);
  } catch {
    ok = false;
  }
  c.rank = lv;
  c.badge = name;
  c.accent = LEVEL_ACCENT[lv];
  c.dim = !ok;
  c.detail =
    `${def.title}. Starts by itself from ${name} up (Chaos level, above); do it now and the director places it near ` +
    `you, in view, and the news ticker names it.${ok ? '' : ' Nothing for it to work with here right now: try it somewhere else.'}`;
  c.hay += ` ${name.toLowerCase()} trigger now disaster`;
}

/** The banner on top of the Chaos tab: level, next event, what is running, the rate. null = no chaos feature. */
export function chaosLive(ctx: GameContext): TabLive | null {
  const c = ctx.features.chaos;
  if (!c) return null;
  const lv = Math.max(0, Math.min(4, c.level | 0));
  const rate = Number(c.rateScale);
  const parts: string[] = [];
  if (lv === 0) parts.push('The world is quiet. Pick a level, or set anything off right now');
  else if (!(rate > 0)) parts.push('Rate ×0: nothing starts by itself');
  else {
    const n = c.nextIn;
    if (n !== null) parts.push(`Next event in ${Math.max(1, Math.ceil(n))} s${ctx.input.enabled ? '' : ' (after you close this)'}`);
  }
  const run = c.running;
  if (run.length) {
    const names = run.slice(0, 2).map((r) => r.def.title).join(', ');
    parts.push(`${run.length} running: ${names}${run.length > 2 ? ` +${run.length - 2}` : ''}`);
  }
  if (lv > 0 && rate > 0 && Math.abs(rate - 1) > 0.001) parts.push(`rate ×${+rate.toFixed(2)}`);
  return { icon: LEVEL_ICON[lv], title: LEVEL_LABELS[lv].toUpperCase(), text: parts.join(' · '), accent: LEVEL_ACCENT[lv] };
}

/** The Chaos tab button's pill: the level while chaos is on. */
export function chaosBadge(ctx: GameContext): string {
  const lv = ctx.features.chaos?.level ?? 0;
  return lv > 0 ? LEVEL_LABELS[lv] ?? '' : '';
}

/** "How often" slider (Chaos → Chaos director): F06's rate multiplier, 0–3 (also scales F05's ambient strikes). */
export function chaosRate(ctx: GameContext | null): number {
  const v = Number(ctx?.features.chaos?.rateScale);
  return Number.isFinite(v) ? v : 1;
}

export function setChaosRate(ctx: GameContext | null, v: number): void {
  const c = ctx?.features.chaos;
  if (c) c.rateScale = Math.max(0, Math.min(3, Number(v) || 0));
}
