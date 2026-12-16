import type * as THREE from 'three';
import type { CarVisual } from '../../game/contracts';

/**
 * V08 · Vehicle weapon mounts: the public API (`ctx.features.mounts`). Four mount points found from the driven
 * vehicle's shape (roof, hood, rear, front) + hub spikes and armour plates. Weapons fire through X01 (the car host's
 * gun / store mounts are moved onto the visible hardware); the rear dropper lays X04 mines.
 */

export type RoofHw = 'none' | 'pod' | 'turret';
export type HoodHw = 'none' | 'guns';
export type RearHw = 'none' | 'mines';
export type FrontHw = 'none' | 'plough' | 'spikes';
/** V03 semis: the hitched trailer's roof (a 2nd turret, firing with the roof one). */
export type DeckHw = 'none' | 'turret';
export type MountSlot = 'roof' | 'hood' | 'rear' | 'front' | 'deck' | 'hubs' | 'armour' | 'auto';
export type MountPreset = 'interceptor' | 'wasteland' | 'artillery' | 'sentinel';
export const MOUNT_PRESETS: readonly MountPreset[] = ['interceptor', 'wasteland', 'artillery', 'sentinel'];

/** What one vehicle carries. */
export interface MountLoadout {
  roof: RoofHw;
  hood: HoodHw;
  rear: RearHw;
  front: FrontHw;
  /** Trailer deck (only drawn / firing while a trailer is hitched). */
  deck: DeckHw;
  /** Hub spikes on every wheel. */
  hubs: boolean;
  /** Riveted plates over the windows and sides (glass immune < 80 dp, +300 kg, hp × 2). */
  armour: boolean;
  /** Roof turret tracks the nearest target by itself (hold FIRE: it shoots there). */
  auto: boolean;
}

/** Mount points of a vehicle, root-local (vehicle faces +Z, left = +X, y = 0 on the ground). */
export interface MountFrame {
  /** Hardware scale (vehicle width / CONFIG refWidth, clamped). */
  scale: number;
  /** Body half width, front / rear face z, body bottom y. */
  halfW: number;
  zf: number;
  zr: number;
  bottom: number;
  /** Roof centre (top surface) + the flat roof's length. */
  roof: THREE.Vector3;
  roofLen: number;
  /** Hood mount (on the hood surface, 0.35 × hood length ahead of the cowl). */
  hood: THREE.Vector3;
  /** Rear bumper top at the rear face. */
  rear: THREE.Vector3;
  /** Front bumper centre at the front face, and the nose top height. */
  front: THREE.Vector3;
  noseTop: number;
  /** Greenhouse (armour): cowl / windscreen top / roof rear / rear-glass base z, belt heights front / rear. */
  zCowl: number;
  zAT: number;
  zRoofR: number;
  zRG: number;
  belt: number;
  beltR: number;
  /** Greenhouse side inset at the roof (m). */
  inset: number;
  /** Door zone z range (armour side plates), NaN when unknown. */
  doorF: number;
  doorR: number;
}

export interface IMounts {
  /** The loadout on the driven vehicle (copy). */
  readonly loadout: Readonly<MountLoadout>;
  /** The driven vehicle wears armour plates (V05 reads it: glass, mass, hp). */
  readonly armoured: boolean;
  /** Bolt a preset on the driven vehicle. */
  preset(name: MountPreset): boolean;
  /** One slot: roof none|pod|turret · hood none|guns · rear none|mines · front none|plough|spikes · hubs / armour / auto on|off. */
  set(slot: MountSlot, value: string | boolean): boolean;
  /** Take everything off the driven vehicle. */
  clear(): void;
  /** Mount points of the driven vehicle (null = nothing driven). */
  mountsFor(): MountFrame | null;
  /**
   * Arm an AI fleet vehicle (a FleetVehicleHandle or its id) with a preset ('none' = take it off). It fires at the
   * player from the visible hardware; `chase` = it also hunts you down (R06 police, chaos chases).
   */
  equip(handle: unknown, preset: MountPreset | 'none', o?: { chase?: boolean }): boolean;
  /** Spawn n armed chasers behind the player ('mixed' = one of each preset); returns how many. */
  chase(preset: MountPreset | 'mixed', n: number, defId?: string): number;
  /** Armed AI vehicles alive. */
  readonly armedAi: number;
  // ── garage (slice C): edit a vehicle key's loadout without driving it ('car' = the garage car) ──
  loadoutFor(key: string): Readonly<MountLoadout>;
  setLoadoutFor(key: string, L: MountLoadout, first?: string): void;
  /** `base` with one slot changed (null = invalid value), + the weapon that slot selects first. */
  withSlot(base: Readonly<MountLoadout>, slot: MountSlot, value: string | boolean): { L: MountLoadout; first?: string } | null;
  presetLoadout(name: MountPreset): MountLoadout | null;
  /** The hardware on the garage car's turntable visual (null = off). */
  garagePreview(visual: CarVisual | null, L: Readonly<MountLoadout> | null, paint: string): void;
}

declare module '../../game/features' {
  interface FeatureMap {
    mounts: IMounts;
  }
}

// ── events (module augmentation) ──
declare module '../../core/events' {
  interface GameEvents {
    /** The driven vehicle's hardware changed (key = vehicle id). */
    'mounts.changed': { key: string; loadout: Readonly<MountLoadout> };
    /** The rear dropper laid a mine (position REUSED). */
    'mounts.mineDropped': { position: THREE.Vector3 };
    /** The ram plough launched a vehicle (position REUSED, speed = closing m/s). */
    'mounts.plough': { position: THREE.Vector3; speed: number };
    /** Spikes burst a tyre on another vehicle (position REUSED). */
    'mounts.spikes': { position: THREE.Vector3 };
  }
}
