import type { ShipTypeId } from '../../types';
import type { ShipDesign } from '../design';
import { CARRIER } from './carrier';
import { CONTAINER, TANKER } from './cargo';
import { LINER } from './liner';
import { MEGALINER } from './megaliner';
import { DRIFTCITY } from './driftcity';
import { SUPERCARRIER } from './supercarrier';
import { FERRY, YACHT } from './mid';
import { JETSKI, SPEEDBOAT, TRAWLER } from './small';
import { CRUISER, DREADNOUGHT } from './warships';
import { FPSO } from './fpso';

/** SH01 · the nine designs by type. */
export const DESIGNS: Record<ShipTypeId, ShipDesign> = {
  jetski: JETSKI,
  speedboat: SPEEDBOAT,
  trawler: TRAWLER,
  yacht: YACHT,
  ferry: FERRY,
  container: CONTAINER,
  tanker: TANKER,
  liner: LINER,
  carrier: CARRIER,
  megaliner: MEGALINER,
  supercarrier: SUPERCARRIER,
  driftcity: DRIFTCITY,
  dreadnought: DREADNOUGHT,
  cruiser: CRUISER,
  fpso: FPSO,
};
