import type * as THREE from 'three';
import type { DamageMaterial } from '../damage/types';
import type { StructureSite } from '../structures/types';
import type { WonderKind } from './gen';

/**
 * S01 · What a wonder generator hands to the runtime (Wonder.ts). Frame: origin = the site's base centre
 * (ABSOLUTE ax, ay, az), axes = world axes (the site yaw is baked into the section poses), so gravity is −Y and a
 * section's world position = root + pos.
 */

export type SectionRole = 'keystone' | 'head' | 'eyes' | 'neck' | 'base' | 'gate' | 'station' | 'pod' | 'body' | 'arm';

export interface SectionSpec {
  /** Rest pose of the section frame in the wonder frame. */
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  /** Instance scale (shared geometries: monolith slabs, ring-wall arcs). */
  scale?: THREE.Vector3;
  /** Oriented box in the section frame (UNSCALED geometry units × scale): centre offset + half extents (m). */
  boxOff: THREE.Vector3;
  half: THREE.Vector3;
  /** Convex hull points (section frame, unscaled; x y z …) for the collider + D01 part, else the box. */
  hull?: Float32Array;
  /** Geometry indices into WonderModel.geos: [mid, far]. */
  geo: [number, number];
  hp: number;
  /** Relative mass (megatonnes of stone): landing energy, dust and shake scale with it. */
  mass: number;
  material: DamageMaterial;
  role?: SectionRole;
  /** Visual only: no collider (eyes, tether above 12 km, climber pods). */
  noCollider?: boolean;
  /** Not a D01 part (never hit directly; falls with what holds it). */
  noPart?: boolean;
  /** Instance tint (sRGB hex), default white. */
  tint?: number;
  /** Sections it rests on (-1 = the ground). */
  rests: number[];
  /** Grouping (statue index, slab index, tier). */
  group?: number;
}

export interface WonderModel {
  kind: WonderKind;
  site: StructureSite;
  geos: THREE.BufferGeometry[];
  sections: SectionSpec[];
  /** Horizontal bounding radius around the origin (m) and top height above the base (m). */
  radius: number;
  height: number;
  /** Aim point in the wonder frame (agent `target`, the director). */
  aim: THREE.Vector3;
  /** Kind-specific data the collapse plan reads. */
  data: Record<string, number>;
}

/** Ground height at an ABSOLUTE point (m): the final terrain (Wonder passes ctx.terrain.heightAt). */
export type GroundFn = (ax: number, az: number) => number;

/** Generators yield between sections (the streamer slices builds at ~3 ms per frame). */
export type ModelJob = Generator<void, WonderModel, void>;
