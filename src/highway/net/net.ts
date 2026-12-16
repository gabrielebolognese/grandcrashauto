import { edgeDesc, edgesNearRect, type EdgeDesc, type EdgeRef, type MNode } from './lattice';
import { countryEdgeDesc, countryEdgesNearRect, nodeAny } from './country';
import { gateNode, spurEdgeDesc, spursNearRect } from './spurs';

/**
 * R01 · one entry point for every road class (PURE, worker-safe): highway lattice edges, country roads (+ their
 * T-links into highway junctions) and site spurs. Keys: highway "i,j>i,j+1" / "xN>0,1", country "c3,4>c4,4" /
 * "2,1>c5,3" (a T-link from highway junction 2,1), spurs "g:apt.3_-2>c5,3" (gate → junction).
 */

/** True for country / spur edge keys (they contain a country junction "c…" or start with "g:"). */
export function isMinorKey(key: string): boolean {
  return key.charCodeAt(0) === 99 || key.indexOf('>c') >= 0 || key.startsWith('g:');
}

/** Descriptor of any edge key (null when the edge does not exist). */
export function edgeDescAny(key: string): EdgeDesc | null {
  if (key.startsWith('g:')) return spurEdgeDesc(key);
  if (isMinorKey(key)) return countryEdgeDesc(key);
  return edgeDesc(key);
}

/** Any network node: highway, country junction or site gate. */
export function nodeAnyNet(key: string): MNode | null {
  return key.startsWith('g:') ? gateNode(key) : nodeAny(key);
}

export interface NetQuery {
  /** include country roads (default true) */
  country?: boolean;
  /** include site spurs (default true) */
  spurs?: boolean;
  /** spurs: only sites that are already known (main thread: never run a site placement) */
  known?: boolean;
}

/** Present edges of every class near an ABSOLUTE rectangle. */
export function allEdgesNearRect(minX: number, minZ: number, maxX: number, maxZ: number, reach: number, q?: NetQuery): EdgeRef[] {
  const out = edgesNearRect(minX, minZ, maxX, maxZ, reach);
  if (q?.country !== false) {
    for (const e of countryEdgesNearRect(minX, minZ, maxX, maxZ, reach)) out.push(e);
    if (q?.spurs !== false) for (const e of spursNearRect(minX - reach, minZ - reach, maxX + reach, maxZ + reach, !!q?.known)) out.push(e);
  }
  return out;
}
