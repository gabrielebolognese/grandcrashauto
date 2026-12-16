import { registry, type CodexEntry } from '../../../game/registry';
import { accentOf, hayOf, type BuildEnv, type Card } from '../model';

/**
 * G01 · Codex tab: every Codex entry (Z00 `registerCodex`) by category. A tap opens its page in the detail strip
 * (pitch, controls for PC / pad / phone with your device first, TRY IT). TODO(G11): NEW badges, live key names,
 * surprise tour, F1 straight to the Codex.
 */

/** G11's fixed category order (unknown categories after, by name). */
const ORDER = ['God mode', 'Basics', 'Travel', 'World', 'Biomes', 'Places', 'Roads', 'Vehicles', 'Air', 'Weapons', 'Destruction', 'Hero', 'People', 'Spectacle', 'Camera & time', 'Controls'];

export function codexCards(env: BuildEnv): Card[] {
  const out: Card[] = [];
  for (const e of registry.codex()) {
    const group = e.category || 'Other';
    const i = ORDER.indexOf(group);
    const card: Card = {
      key: `codex:${e.id}`,
      tab: 'codex',
      id: e.id,
      group,
      groupRank: i >= 0 ? i : 50,
      icon: iconOf(e),
      name: e.title,
      hint: e.pitch,
      detail: e.pitch,
      kind: 'codex',
      feature: e.feature,
      hay: hayOf(e.title, e.id, group, e.pitch, e.controls?.pc, 'codex how to'),
      codexId: e.id,
      badge: /^[A-Z]{1,2}\d{2}$/.test(e.id) ? e.id : undefined,
      accent: accentOf(group),
      command: () => (e.tryIt ? `try ${e.id.toLowerCase()}` : ''),
      run: () => (e.tryIt ? env.ctx.commands.run(`try ${e.id.toLowerCase()}`) : `error: ${e.title} has no TRY IT`),
    };
    out.push(card);
  }
  return out;
}

/** A Codex page icon: the first emoji of the title / pitch, else by category. */
function iconOf(e: CodexEntry): string {
  const m = /\p{Extended_Pictographic}/u.exec(`${e.title} ${e.controls?.phone ?? ''}`);
  if (m) return m[0];
  const c = (e.category || '').toLowerCase();
  if (c.includes('basic')) return '🎮';
  if (c.includes('travel') || c.includes('place')) return '🗺';
  if (c.includes('weapon')) return '🚀';
  if (c.includes('camera') || c.includes('time')) return '🎬';
  if (c.includes('destruct')) return '💥';
  if (c.includes('air')) return '✈';
  if (c.includes('world') || c.includes('biome')) return '🌍';
  if (c.includes('hero')) return '⚡';
  if (c.includes('people')) return '🧍';
  return '📖';
}
