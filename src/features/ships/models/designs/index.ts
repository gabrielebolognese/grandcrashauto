import type { ShipTypeId } from '../../types';
import type { ShipDesign } from '../design';
import { CARRIER } from './carrier';
import { CONTAINER, TANKER } from './cargo';
import { LINER } from './liner';
import { FERRY, YACHT } from './mid';
import { JETSKI, SPEEDBOAT, TRAWLER } from './small';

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
};
