import { reportError } from '../../core/debugOverlay';
import { registerGodItem } from '../../game/registry';
import type { ChaosCombo, ChaosEventDef } from './types';

/**
 * F06 · Chaos catalogue registry (Z00 style). Any feature adds its disaster from its own folder:
 *   import { registerChaosEvent } from '../chaos/registry';
 *   registerChaosEvent({ id: 'tornado', title: 'Tornado', icon: '🌪️', feature: 'tornado', weight: 2, minLevel: 2,
 *     cooldown: 60, place: 'land', needs: (ctx) => !!ctx.features.tornado, run: (ctx, w) => … });
 * Safe at import time (before the director exists). A duplicate id is a boot error unless `override: true`
 * (F13 replacing the built-in quake fallback). Each entry gets a "Trigger now" button in Tab → Chaos.
 */

const events: ChaosEventDef[] = [];
const combos: ChaosCombo[] = [];
let version = 0;
/** The director's trigger (set when it exists): god-menu buttons call it. */
let triggerHook: ((id: string) => void) | null = null;

export function registerChaosEvent(def: ChaosEventDef): void {
  if (!def || typeof def.id !== 'string' || !/^[a-z0-9-]+$/.test(def.id) || typeof def.run !== 'function') {
    reportError('[chaos] registerChaosEvent: needs { id (lowercase word), title, run }', def?.id);
    return;
  }
  const i = events.findIndex((e) => e.id === def.id);
  if (i >= 0) {
    if (!def.override) {
      reportError(`[chaos] duplicate chaos event "${def.id}" from "${events[i].feature}" and "${def.feature}" (pass override: true to replace)`);
      return;
    }
    events[i] = def; // the god item keeps calling the trigger hook by id: nothing else to swap
    version++;
    return;
  }
  events.push(def);
  version++;
  if (def.menu === false) return;
  registerGodItem({
    id: `chaos.event.${def.id}`,
    tab: 'chaos',
    section: 'Trigger now',
    label: def.title,
    icon: def.icon,
    feature: 'chaos',
    kind: 'button',
    onPress: () => triggerHook?.(def.id),
    command: `chaos event ${def.id}`,
  });
}

export function registerChaosCombo(c: ChaosCombo): void {
  if (!c || !c.id || typeof c.run !== 'function') {
    reportError('[chaos] registerChaosCombo: needs { id, a, b, run }', c?.id);
    return;
  }
  if (combos.some((x) => x.id === c.id)) {
    reportError(`[chaos] duplicate chaos combo "${c.id}"`);
    return;
  }
  combos.push(c);
  version++;
}

export function setChaosTriggerHook(fn: ((id: string) => void) | null): void {
  triggerHook = fn;
}

export const chaosRegistry = {
  get version(): number {
    return version;
  },
  events(): readonly ChaosEventDef[] {
    return events;
  },
  event(id: string): ChaosEventDef | undefined {
    const q = id.toLowerCase();
    return events.find((e) => e.id === q) ?? events.find((e) => e.id.startsWith(q) || e.title.toLowerCase().includes(q));
  },
  combos(): readonly ChaosCombo[] {
    return combos;
  },
};
