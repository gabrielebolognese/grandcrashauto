import { MIL_HANGAR, MIL_HANGARS } from '../../world/gen/airportSite';

/**
 * S09 · Military bases: the PURE layout (ABSOLUTE metres, no three.js). A base is laid around an S02 `military`
 * airport site (its pad already carries the 3 km runway, 5 hardened shelters, the apron, tower, barracks, fuel farm,
 * helipads, fence and gate): this adds the compound around it in the free parts of the pad, in the SITE FRAME
 * (x' along the runway A→B, z' across, landside / gate toward +z'): 3 arched hangars with a jet inside (stands come
 * from airportSite.ts `MIL_HANGARS`), 6 watchtowers, 2 radars, 4 air-defence turrets, 2 bunkers, 3 bermed ammo dumps,
 * 3 fuel bladders, a gatehouse and 10 tank spots in the park by the gate.
 * World yaw of a site-frame yaw yl: th + yl with th = siteYaw − π/2 (yl 0 faces +z').
 */

export interface BaseSiteIn {
  id: string;
  name: string;
  ax: number;
  az: number;
  /** Runway heading (world yaw A→B). */
  yaw: number;
  elevation: number;
  seed: number;
}

/** A placed thing: ABSOLUTE centre on the ground, world yaw. */
export interface BasePose {
  ax: number;
  az: number;
  yaw: number;
}

export interface BaseHangar extends BasePose {
  /** The jet parked inside (ABSOLUTE). */
  jx: number;
  jz: number;
}

export interface BaseLayout {
  id: string;
  /** "Fort <name>". */
  name: string;
  siteName: string;
  ax: number;
  az: number;
  /** Site-frame rotation th (world yaw of +z'). */
  th: number;
  /** Ground level of the pad (m, LOCAL y = ABSOLUTE y). */
  E: number;
  /** Inside the gate, facing into the base. */
  gate: BasePose;
  hangars: BaseHangar[];
  towers: BasePose[];
  radars: BasePose[];
  turrets: BasePose[];
  bunkers: BasePose[];
  dumps: BasePose[];
  bladders: BasePose[];
  tanks: BasePose[];
  gatehouse: BasePose;
}

export const HANGAR = MIL_HANGAR;

const T_TOWERS: [number, number][] = [[-1640, 285], [-1640, -285], [1640, 285], [1640, -285], [-640, 292], [620, 292]];
const T_RADARS: [number, number][] = [[1570, 60], [-950, 40]];
const T_TURRETS: [number, number][] = [[-1350, -282], [1350, -282], [-500, 285], [1500, 150]];
const T_BUNKERS: [number, number][] = [[1460, 235], [-1000, 245]];
const T_DUMPS: [number, number][] = [[800, 222], [1020, 222], [1240, 222]];
const T_BLADDERS: [number, number][] = [[1120, 40], [1160, 40], [1200, 40]];
const T_TANKS: [number, number][] = [[300, 225], [240, 225], [180, 225], [120, 225], [60, 225], [300, 275], [240, 275], [180, 275], [120, 275], [60, 275]];

/** "Brightvale Air Force Base" → "Fort Brightvale". */
export function fortName(siteName: string): string {
  const core = siteName.replace(/\s*(Air Force Base|Military Air Base|Air Base)\s*$/i, '').trim();
  return `Fort ${core || siteName}`;
}

export function baseLayout(s: BaseSiteIn): BaseLayout {
  const th = s.yaw - Math.PI / 2;
  const c = Math.cos(th), sn = Math.sin(th);
  const X = (x: number, z: number) => s.ax + x * c + z * sn;
  const Z = (x: number, z: number) => s.az - x * sn + z * c;
  const pose = (x: number, z: number, yl = 0): BasePose => ({ ax: X(x, z), az: Z(x, z), yaw: th + yl });
  const list = (t: [number, number][], yl = 0) => t.map(([x, z]) => pose(x, z, yl));
  return {
    id: s.id,
    name: fortName(s.name),
    siteName: s.name,
    ax: s.ax,
    az: s.az,
    th,
    E: s.elevation,
    gate: pose(400, 286, Math.PI),
    // door toward −z' (the apron): the hangar frame's +z is its back wall
    hangars: MIL_HANGARS.map((h) => ({ ...pose(h.x, h.z, 0), jx: X(h.x, h.z - 4), jz: Z(h.x, h.z - 4) })),
    towers: list(T_TOWERS),
    // turrets / radars face the runway (−z')
    radars: list(T_RADARS, Math.PI),
    turrets: list(T_TURRETS, Math.PI),
    // bunker doors and dump openings face the runway side (−z')
    bunkers: list(T_BUNKERS, Math.PI),
    dumps: list(T_DUMPS, Math.PI),
    bladders: list(T_BLADDERS),
    tanks: list(T_TANKS, Math.PI),
    gatehouse: pose(415, 298),
  };
}
