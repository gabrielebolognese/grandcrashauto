import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { len2 } from '../../core/math';
import { focusPose } from '../damage/agent';
import type { GasSystem } from './GasSystem';

type GasSys = GasSystem;
import { K_JUNC, K_MAN, K_METER, K_PIPE, K_STATION, K_VALVE, NET_PIPE, S_BURNT, S_HIDDEN } from './Network';

export const GAS_DOC =
  'gas ignite [nearest | here | crosshair | ahead M | <X> <Z>] [max M] (light the gas mains: fire geysers race along the streets, covers fly, cars flip) · ' +
  'gas leak [here | crosshair | ahead M] [small | big] (a leaking valve: wait, then a spark — scrape, turbo, shot, X — sets off a fuel-air blast) · ' +
  'gas lines [on|off] (x-ray of the network) · gas mark [ahead M] (ring over the nearest manhole) · gas spark · gas status · gas restore. ' +
  '`gas <seconds>` still holds the throttle.';
export const PIPE_DOC =
  'pipeline ignite [nearest] (rupture the nearest countryside pipeline: a zipper of fireballs at 150 m/s to the storage spheres) · ' +
  'pipeline sphere (BLEVE the nearest storage sphere) · pipeline go (teleport beside the nearest pipeline) · pipeline status';

const _p = new THREE.Vector3();
const _f = new THREE.Vector3();
const _d = new THREE.Vector3();

function ground(ctx: GameContext, x: number, y: number, z: number): number {
  try {
    const g = ctx.world.groundHeightNear ? ctx.world.groundHeightNear(x, y, z) : ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : y;
  } catch {
    return y;
  }
}

/** Camera ray marched to the ground (LOCAL), ≤ 800 m. */
function crosshair(ctx: GameContext, out: THREE.Vector3): boolean {
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_d);
  out.copy(cam.position);
  for (let s = 0; s < 400; s++) {
    out.addScaledVector(_d, 2);
    const g = ground(ctx, out.x, out.y + 4, out.z);
    if (out.y <= g) {
      out.y = g;
      return true;
    }
  }
  return false;
}

/** Where a command means (LOCAL): here / crosshair / ahead M / X Z (ABSOLUTE) / nearest (= here). */
function where(ctx: GameContext, a: string[], out: THREE.Vector3): string | null {
  focusPose(ctx, out, _f);
  const w = a[0] ?? 'nearest';
  const x = parseFloat(a[0] ?? ''), z = parseFloat(a[1] ?? '');
  if (Number.isFinite(x) && Number.isFinite(z)) {
    const o = ctx.origin.offset;
    out.set(x - o.x, out.y, z - o.z);
    out.y = ground(ctx, out.x, out.y + 50, out.z);
    return null;
  }
  if (w === 'crosshair' || w === 'aim') {
    if (!crosshair(ctx, out)) return 'error: the crosshair is not on the ground';
    return null;
  }
  if (w === 'ahead') {
    const m = parseFloat(a[1] ?? '');
    _f.y = 0;
    if (_f.lengthSq() < 1e-6) _f.set(0, 0, 1);
    _f.normalize();
    out.addScaledVector(_f, Number.isFinite(m) ? m : 40);
    out.y = ground(ctx, out.x, out.y + 10, out.z);
  }
  return null;
}

const fmtAbs = (ctx: GameContext, sys: GasSystem, i: number) => sys.describe(i) + ` (${Math.round(len2(sys.net.ax[i] - ctx.origin.offset.x - ctx.engine.camera.position.x, sys.net.az[i] - ctx.origin.offset.z - ctx.engine.camera.position.z))} m away)`;

export function gasCommand(sys: GasSystem, args: string[], ctx: GameContext): string {
  const sub = (args[0] ?? 'status').toLowerCase();
  const rest = args.slice(1);
  const net = sys.net;
  switch (sub) {
    case 'ignite':
    case 'chain':
    case 'light': {
      const mi = rest.indexOf('max');
      const max = mi >= 0 ? parseFloat(rest[mi + 1] ?? '') : NaN;
      const err = where(ctx, mi >= 0 ? rest.slice(0, mi) : rest, _p);
      if (err) return err;
      const nearestMode = !rest.length || rest[0] === 'nearest';
      const i = sys.nearestNode(_p, nearestMode ? 600 : 80, undefined, 'city');
      if (i < 0) return net.n ? 'error: no gas main near there (streets only: teleport city.downtown, or a town)' : 'error: the gas network is still being laid (wait a second)';
      if (net.state[i] & S_BURNT) return `error: ${sys.describe(i)} already burnt (gas restore)`;
      sys.igniteNode(i, Number.isFinite(max) ? max : undefined);
      return `🔥 gas main lit at ${fmtAbs(ctx, sys, i)} · the front runs at 80 m/s (gas status for frontM)`;
    }
    case 'leak': {
      const size = rest.includes('small') ? 'small' : 'big';
      const err = where(ctx, rest.filter((w) => w !== 'small' && w !== 'big'), _p);
      if (err) return err;
      const id = sys.leak(_p, size);
      return `💨 ${size} gas leak #${id} at ${Math.round(_p.x + ctx.origin.offset.x)} ${Math.round(_p.z + ctx.origin.offset.z)} · the cloud grows for a while; a spark sets it off`;
    }
    case 'lines':
    case 'xray': {
      const on = rest[0] === 'off' ? false : rest[0] === 'on' ? true : !sys.linesOn;
      sys.showLines(on);
      return `gas lines ${on ? 'on' : 'off'}`;
    }
    case 'mark': {
      const err = where(ctx, rest.length ? rest : ['ahead', '40'], _p);
      if (err) return err;
      const i = sys.nearestNode(_p, 120, _p, 'city');
      if (i < 0) return 'error: no manhole near there';
      sys.mark(i, 30);
      return `◎ marked ${fmtAbs(ctx, sys, i)}`;
    }
    case 'spark': {
      focusPose(ctx, _p, _f);
      ctx.events.emit('scrape', { position: _p.clone(), intensity: 1 });
      return 'spark';
    }
    case 'restore':
    case 'repair':
    case 'reset':
      sys.restore();
      return 'gas network restored (covers re-seated, pipes repaired, leaks gone)';
    case 'status':
    case 'stats': {
      const s = sys.stats;
      return JSON.stringify({ nodes: s.nodes, burning: s.burning, frontM: s.frontM, covers: s.covers, leaks: sys.leakStats(), manholes: net.counts.city, valves: net.counts.valves, meters: net.counts.meters, pipelineKm: Math.round(s.pipelines / 100) / 10, stations: s.stations, lines: sys.linesOn });
    }
    default:
      return `error: ${GAS_DOC}`;
  }
}

const ok = (net: GasSys['net'], i: number) => net.kind[i] === K_PIPE && !(net.state[i] & (S_HIDDEN | S_BURNT));

/** The ignition node: `pick` if given (≥ 0), else the nearest intact visible pipe node to ABSOLUTE ax/az. */
function pickPipe(pick: number, net: GasSys['net'], ax: number, az: number): number {
  if (pick >= 0) return pick;
  let best = -1, bd = Infinity;
  for (let i = 0; i < net.n; i++) {
    if (!ok(net, i)) continue;
    const d = (net.ax[i] - ax) ** 2 + (net.az[i] - az) ** 2;
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  return best;
}

/**
 * Filming: a rupture ~1.1–1.6 km up the pipe from the storage station nearest to you (on your side), so the zipper
 * reaches the spheres in ~10 s. -1 when there is no intact station within 20 km.
 */
function pickNearStation(net: GasSys['net'], ax: number, az: number): number {
  let S = -1, bd = 400e6;
  for (const i of net.stations) {
    if (net.state[i] & S_BURNT) continue;
    const d = (net.ax[i] - ax) ** 2 + (net.az[i] - az) ** 2;
    if (d < bd) {
      bd = d;
      S = i;
    }
  }
  if (S < 0) return -1;
  // walk back along the station chain to its pipe node
  let P0 = -1;
  const seenS = new Set<number>([S]);
  const stack = [S];
  while (stack.length && P0 < 0) {
    const s = stack.pop()!;
    for (const j of net.adj[s]) {
      if (net.kind[j] === K_PIPE) P0 = j;
      else if (net.kind[j] === K_STATION && !seenS.has(j)) {
        seenS.add(j);
        stack.push(j);
      }
    }
  }
  if (P0 < 0) return -1;
  // BFS along the pipe (18 m hops): candidates 60–90 hops out, the one nearest to you
  const hop = new Map<number, number>([[P0, 0]]);
  const q = [P0];
  let best = -1, bestD = Infinity, far = P0;
  for (let h = 0; h < q.length && q.length < 6000; h++) {
    const i = q[h];
    const k = hop.get(i)!;
    if (k >= 60 && ok(net, i)) {
      const d = (net.ax[i] - ax) ** 2 + (net.az[i] - az) ** 2;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    if (ok(net, i)) far = i;
    if (k >= 90) continue;
    for (const j of net.adj[i]) {
      if (hop.has(j) || (net.kind[j] !== K_PIPE && net.kind[j] !== K_JUNC)) continue;
      hop.set(j, k + 1);
      q.push(j);
    }
  }
  return best >= 0 ? best : far;
}

export function pipelineCommand(sys: GasSystem, args: string[], ctx: GameContext): string {
  const sub = (args[0] ?? 'status').toLowerCase();
  const net = sys.net;
  focusPose(ctx, _p, _f);
  const o = ctx.origin.offset;
  const ax = _p.x + o.x, az = _p.z + o.z;
  const visible = (1 << K_JUNC) | (1 << K_MAN) | (1 << K_VALVE) | (1 << K_METER);
  switch (sub) {
    case 'ignite':
    case 'rupture':
    case 'light': {
      const i = pickPipe(args[1] === 'here' ? -1 : pickNearStation(net, ax, az), net, ax, az);
      if (i < 0) return net.counts.pipe ? 'error: no intact pipeline near (pipeline status / gas restore)' : 'error: no pipeline generated yet (drive / fly along a highway: pipelines run 25 m beside them)';
      sys.igniteNode(i);
      return `🔥 pipeline ruptured at ${fmtAbs(ctx, sys, i)} · fireballs every 30 m at 150 m/s toward the storage spheres`;
    }
    case 'sphere':
    case 'bleve': {
      let best = -1, bd = Infinity;
      for (const i of net.stations) {
        if (net.state[i] & S_BURNT) continue;
        const d = (net.ax[i] - ax) ** 2 + (net.az[i] - az) ** 2;
        if (d < bd) {
          bd = d;
          best = i;
        }
      }
      if (best < 0) return 'error: no storage sphere generated yet (pipeline go)';
      sys.igniteNode(best);
      return `☢ ${fmtAbs(ctx, sys, best)} goes up`;
    }
    case 'go':
    case 'goto':
    case 'teleport': {
      let best = -1, bd = Infinity;
      for (const i of net.stations) {
        const d = (net.ax[i] - ax) ** 2 + (net.az[i] - az) ** 2;
        if (d < bd) {
          bd = d;
          best = i;
        }
      }
      if (best < 0) best = net.nearest(ax, az, 30000, NET_PIPE, visible | (1 << K_STATION));
      if (best < 0) return 'error: no pipeline generated yet (teleport to a highway first)';
      const tx = Math.round(net.ax[best] + 140), tz = Math.round(net.az[best] + 140);
      return ctx.commands.exec(`teleport at ${tx} ${tz}`) + ` · ${sys.describe(best)} nearby`;
    }
    case 'status':
    case 'stats':
      return JSON.stringify({ pipelineKm: Math.round(net.counts.pipeM / 100) / 10, frames: net.counts.pipe, stations: net.counts.stations, frontM: Math.round(sys.frontM), city: net.n - net.counts.pipe });
    default:
      return `error: ${PIPE_DOC}`;
  }
}

