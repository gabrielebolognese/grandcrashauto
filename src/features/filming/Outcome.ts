/**
 * FR-0027 · what a take left broken: `outcome` in events.json, the `outcome` command. The recorder's
 * `--like <rehearsal>.events.json` compares two of them. Read once at the end of a take (it allocates).
 */
import type { GameContext } from '../../game/contracts';
import { takeSeed } from '../../core/take';
import type { FleetVehicle } from '../fleet/FleetVehicle';

export interface FilmOutcome {
  seed: number | null;
  /** City / town buildings hit hard enough to come apart: floors gone of all, down = nothing stands. ABSOLUTE place. */
  buildings: { name: string; x: number; z: number; floors: number; of: number; down: boolean }[];
  /** Garages, bridges, towers, chimneys: pieces broken off or fallen, of all. */
  structures: { name: string; x: number; z: number; down: number; of: number }[];
  /** Spawned cars and trucks in spawn order: paint, wrecked or not. */
  vehicles: { id: string; paint: string; wrecked: boolean }[];
}

const MAX_VEHICLES = 100;
const place = (a: { x: number; z: number }, b: { x: number; z: number }): number => a.x - b.x || a.z - b.z;

export function readOutcome(ctx: GameContext): FilmOutcome {
  const vehicles = ((ctx.fleet as unknown as { vehicles?: FleetVehicle[] } | undefined)?.vehicles ?? []).slice(0, MAX_VEHICLES);
  return {
    seed: takeSeed(),
    buildings: (ctx.cityDamage?.broken?.() ?? []).sort(place),
    structures: (ctx.collapse?.broken?.() ?? []).sort(place),
    vehicles: vehicles.map((v) => ({ id: v.def.id, paint: '#' + v.paintHex().toString(16).padStart(6, '0'), wrecked: v.dead })),
  };
}

export function outcomeText(o: FilmOutcome): string {
  const b = o.buildings.map((x) => `${x.name} at ${x.x} ${x.z}: ${x.down ? 'down' : `${x.floors} of ${x.of} floors gone`}`);
  const s = o.structures.map((x) => `${x.name} at ${x.x} ${x.z}: ${x.down} of ${x.of} pieces down (${Math.round((100 * x.down) / x.of)} %)`);
  const v = o.vehicles.map((x) => `${x.id} ${x.paint}${x.wrecked ? ' wrecked' : ''}`);
  return `outcome (${o.seed === null ? 'no seed' : `seed ${o.seed}`})\n  buildings: ${b.join(' · ') || 'none broken'}\n  structures: ${s.join(' · ') || 'none broken'}\n  vehicles: ${v.join(' · ') || 'none spawned'}`;
}
