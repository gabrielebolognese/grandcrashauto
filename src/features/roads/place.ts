import type { GameContext } from '../../game/contracts';
import { blankHandoff } from '../../game/control/carPlayable';
import type { Highways } from '../../highway/Highways';
import { laneStart, laneWOf, lanesAt, type EdgeRoute } from '../../highway/net/route';
import { leaveFlatWorld } from '../../world/flat';

/**
 * At full cover: the car on route r at station s, lane side (+1 along +s), at speed (the deck streamed behind the
 * fade). G07: from a flat world, Earth comes back first (the network resumes, then the flush builds the deck).
 */
export function placeOn(ctx: GameContext, hw: Highways, r: EdgeRoute, s: number, side: 1 | -1, speed: number): void {
  leaveFlatWorld(ctx);
  const lanes = lanesAt(r, s);
  const laneIdx = Math.max(0.5, Math.min(lanes - 0.5, Math.round(lanes / 2) - 0.5));
  const l = side * (laneStart(r.cls) + laneIdx * laneWOf(r.cls));
  const i = Math.max(0, Math.min(r.n, Math.round(s / r.ds)));
  const o = ctx.origin.offset;
  const x = r.x[i] - r.tz[i] * l - o.x, z = r.z[i] + r.tx[i] * l - o.z;
  const y = hw.roadY(r, s, l) + 0.7;
  const yaw = Math.atan2(r.tx[i] * side, r.tz[i] * side);
  hw.debugFlush(1500, x, z); // the deck + its colliders there, behind the fade
  const hd = blankHandoff();
  hd.position.set(x, y, z);
  hd.yaw = yaw;
  hd.grounded = true;
  hd.agl = 0;
  hd.velocity.set(Math.sin(yaw) * speed, 0, Math.cos(yaw) * speed);
  ctx.control.place(hd);
  ctx.fx.clearAll();
}
