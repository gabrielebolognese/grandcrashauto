import { CITY } from './config';

/**
 * D02 support rule (pure; LiveBuilding.failingSlab and D07's demolition preview run the SAME code): a slab's support
 * share = perimeter chunks alive × (1 − coreShare) + cores alive × coreShare (only perimeter or only cores: that share
 * alone). It fails under CITY.supportFail.
 */
export function slabSupport(perimAlive: number, perimTotal: number, coreAlive: number, coreTotal: number): number {
  const coreK = Math.max(0, Math.min(1, CITY.coreShare));
  if (coreTotal > 0 && perimTotal > 0) return (1 - coreK) * (perimAlive / perimTotal) + coreK * (coreAlive / coreTotal);
  if (perimTotal > 0) return perimAlive / perimTotal;
  if (coreTotal > 0) return coreAlive / coreTotal;
  return 1;
}

/** True when a slab with these chunk counts fails (no structural chunks at all = nothing to fail). */
export function slabFails(perimAlive: number, perimTotal: number, coreAlive: number, coreTotal: number): boolean {
  if (perimTotal + coreTotal === 0) return false;
  return slabSupport(perimAlive, perimTotal, coreAlive, coreTotal) < CITY.supportFail;
}
