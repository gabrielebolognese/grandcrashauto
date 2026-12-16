import { reportError } from '../../core/debugOverlay';
import type { HostKind, WeaponDef } from './types';

/**
 * Weapon definitions by id (X01 starter set in defs/starter.ts; X02–X08 / P03 add theirs through
 * ctx.weapons.registerWeapon). Index order = registration order (wheel order, default loadouts).
 */
const list: WeaponDef[] = [];
const byId = new Map<string, WeaponDef>();
const index = new Map<WeaponDef, number>();

export function addWeapon(def: WeaponDef): boolean {
  if (!def?.id) return false;
  const prev = byId.get(def.id);
  if (prev) {
    if (prev === def) return true;
    reportError(`[weapons] duplicate weapon id "${def.id}": the second one is ignored`);
    return false;
  }
  index.set(def, list.length);
  list.push(def);
  byId.set(def.id, def);
  return true;
}

export function weaponDef(id: string): WeaponDef | null {
  return byId.get(id) ?? null;
}

export function weaponIndex(def: WeaponDef): number {
  return index.get(def) ?? -1;
}

export function weaponAt(i: number): WeaponDef | null {
  return list[i] ?? null;
}

export function weaponDefs(): readonly WeaponDef[] {
  return list;
}

/** Every weapon that can be used by this host kind (registration order). */
export function weaponsFor(host: HostKind): WeaponDef[] {
  return list.filter((d) => d.hosts.includes(host));
}
