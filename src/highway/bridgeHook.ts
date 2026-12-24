import type * as THREE from 'three';
import type { BridgePlan } from './net/bridgePlan';
import type { EdgeRoute } from './net/route';

/**
 * S08 · breakable bridges: what Highways hands the `bridges` feature (src/features/bridges) for every streamed chunk
 * that holds breakable bridge pieces (bridgePlan.ts). Highways keeps drawing the intact bridge in its merged chunk
 * meshes; the feature registers the pieces with D03, hides a piece's vertices when it goes (`tags` = per-vertex piece
 * / pier tag, −1 = static road) and draws the falling / fallen pieces itself.
 */
export interface BridgeChunkMesh {
  mesh: THREE.Mesh;
  /** per-vertex tag (bridgePlan: piece k = k, pier j = PIER_TAG + j, −1 = static) */
  tags: Int32Array;
  kind: 'main' | 'neon' | 'lamp' | 'flash';
}

export interface BridgeChunk {
  readonly key: string;
  readonly r: EdgeRoute;
  /** rows [i0, i1] of the route (quads i0 … i1−1 belong to this chunk) */
  readonly i0: number;
  readonly i1: number;
  readonly plan: BridgePlan;
  readonly meshes: BridgeChunkMesh[];
  /** collider handles per tag, set when the chunk gets its body (a new map for every new body), null without one */
  cols: Map<number, number[]> | null;
  /** the feature's own state */
  user: unknown;
}

export interface BridgeHooks {
  /** chunk built (meshes in the scene) */
  built(c: BridgeChunk): void;
  /** chunk got its fixed body: `c.cols` holds the per-tag collider handles */
  body(c: BridgeChunk): void;
  /** chunk about to unload (meshes still there) */
  unload(c: BridgeChunk): void;
  /** FR-0006: a route was registered (its chunks are not built): remembered damage goes back on it (`down` rows) */
  routed?(r: EdgeRoute): void;
}

/** Installed by the `bridges` feature (null = no breakable bridges: chunks are plain). */
export const BRIDGE_HOOK: { h: BridgeHooks | null } = { h: null };
