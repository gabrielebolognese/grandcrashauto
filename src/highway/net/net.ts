import { edgeDesc, edgesNearRect, type EdgeDesc, type EdgeRef, type MNode } from './lattice';
import { countryEdgeDesc, countryEdgesNearRect, nodeAny } from './country';
import { gateNode, spurEdgeDesc, spursNearRect } from './spurs';
import { isNarrowsBridgeKey, narrowsEdgeDesc, narrowsEdgesNearRect, narrowsNode } from './narrows';
import { causewayEdgeDesc, causewayEdgesNearRect, causewayNode, isCausewayKey } from './causeways';
import { isPassKey, passEdgeDesc, passEdgesNearRect, passNode } from './pass';
// R01-c: structure-site gates (S01 / W05 sitesInRect) register as a spur source in every thread that builds the net
import './siteGates';
// ASK-T4 (B19): the seeded great-wall gates are spur-gate pairs (a through road per gate)
import './wallGates';
// T4 hook (B16-b): titan spiral-road feet (+ B16 landmark gates) register as a worker-safe spur source in every thread
import '../../terrain/titans/spurs';
// T3 hook (B05-b): both ends of every desert salt highway are spur gates (worker-safe spur source)
import '../../terrain/gen/desertSpurs';
// T3 hook (B11): both runoff ends of every salt-flat Speed Strip are spur gates (worker-safe spur source)
import '../../terrain/gen/saltflatSpurs';
// T5-N03: container terminal gates (megaports) are worker-safe spur gates
import './portGates';
// T5-N08: Gridlock Gate toll plazas split their routes (TOLL_HOOK cuts) in every thread
import './tollgate';

/**
 * R01 · one entry point for every road class (PURE, worker-safe): highway lattice edges (+ the R01-b mega-bridge),
 * country roads (+ their T-links into highway junctions), site spurs and (R01-b) the Narrows crossings. Keys: highway
 * "i,j>i,j+1" / "xN>0,1", country "c3,4>c4,4" / "2,1>c5,3" (a T-link from highway junction 2,1), spurs
 * "g:apt.3_-2>c5,3" (gate → junction; R01-c sites "g:site.arch-2_1>c9,4"), Narrows bridges "g:nw.<id>.a>g:nw.<id>.b"
 * (their bridgeheads are spur gates).
 */

/** True for country / spur edge keys (they contain a country junction "c…" or start with "g:"). */
export function isMinorKey(key: string): boolean {
  return key.charCodeAt(0) === 99 || key.indexOf('>c') >= 0 || key.startsWith('g:');
}

/** Descriptor of any edge key (null when the edge does not exist). */
export function edgeDescAny(key: string): EdgeDesc | null {
  if (isNarrowsBridgeKey(key)) return narrowsEdgeDesc(key);
  if (isCausewayKey(key)) return causewayEdgeDesc(key);
  if (isPassKey(key)) return passEdgeDesc(key); // T5-N09
  if (key.startsWith('g:')) return spurEdgeDesc(key);
  if (isMinorKey(key)) return countryEdgeDesc(key);
  return edgeDesc(key);
}

/** Any network node: highway, country junction, site gate or Narrows bridgehead. */
export function nodeAnyNet(key: string): MNode | null {
  return key.startsWith('g:') ? gateNode(key) ?? narrowsNode(key) ?? causewayNode(key) ?? passNode(key) : nodeAny(key);
}

export interface NetQuery {
  /** include country roads (default true) */
  country?: boolean;
  /** include site spurs and the Narrows crossings (default true) */
  spurs?: boolean;
  /** spurs: only sites that are already known (main thread: never run a site placement) */
  known?: boolean;
  /** each class on its own: a class whose query throws is reported here and skipped (the others still come back);
   * without it a throw propagates */
  onError?: (cls: string, err: unknown) => void;
}

/** Present edges of every class near an ABSOLUTE rectangle. */
export function allEdgesNearRect(minX: number, minZ: number, maxX: number, maxZ: number, reach: number, q?: NetQuery): EdgeRef[] {
  const out: EdgeRef[] = [];
  const add = (cls: string, fn: () => EdgeRef[]) => {
    if (!q?.onError) {
      for (const e of fn()) out.push(e);
      return;
    }
    try {
      for (const e of fn()) out.push(e);
    } catch (err) {
      q.onError(cls, err);
    }
  };
  add('highways', () => edgesNearRect(minX, minZ, maxX, maxZ, reach));
  if (q?.country !== false) {
    add('country roads', () => countryEdgesNearRect(minX, minZ, maxX, maxZ, reach));
    if (q?.spurs !== false) {
      add('spurs', () => spursNearRect(minX - reach, minZ - reach, maxX + reach, maxZ + reach, !!q?.known));
      add('narrows', () => narrowsEdgesNearRect(minX - reach, minZ - reach, maxX + reach, maxZ + reach, !!q?.known));
      add('causeways', () => causewayEdgesNearRect(minX - reach, minZ - reach, maxX + reach, maxZ + reach, !!q?.known));
      add('passes', () => passEdgesNearRect(minX - reach, minZ - reach, maxX + reach, maxZ + reach, !!q?.known)); // T5-N09
    }
  }
  return out;
}
