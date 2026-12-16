import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { focusPose } from '../damage/agent';
import { WILDFIRE } from './config';
import type { WildfireSystem } from './WildfireSystem';

export const BURN_DOC =
  'burn ahead 80 r 30 · burn at X Z r 50 (X Z absolute) · burn here r 20 · burn line 300 [ahead 120] (a wall of fire across the view) · ' +
  'burn ring 60 (a ring of fire around you) · burn whirl (a fire whirl in the largest fire) · burn out (every fire out, scars stay) · ' +
  'burn clear (fires + scars gone) · burn wind 12 [N|NE|…|deg] / burn wind off (fire weather: the fire\'s own wind) · burn stats';

const _p = new THREE.Vector3();
const _f = new THREE.Vector3();
const HEAD: Record<string, number> = { n: 0, north: 0, ne: 45, e: 90, east: 90, se: 135, s: 180, south: 180, sw: 225, w: 270, west: 270, nw: 315 };

const num = (s: string | undefined): number => {
  const v = parseFloat(s ?? '');
  return Number.isFinite(v) ? v : NaN;
};

function stats(sys: WildfireSystem): string {
  const s = sys.info();
  return `burning ${s.burning} · burnt ${s.burnt} · clusters ${s.clusters} · whirls ${s.whirls}${s.whirl ? ' (one spinning now)' : ''} · cells ${s.cells} · queued ${s.queued} · smoke columns ${s.columns} · scars ${s.scars} · wind ${s.wind} m/s${WILDFIRE.windOverride > 0 ? ' (fire weather)' : ''}`;
}

/** `burn …` (args = the words after the verb, lowercased). */
export function runBurnCommand(ctx: GameContext, sys: WildfireSystem, args: string[]): string {
  const a = args.map((s) => s.toLowerCase());
  const sub = a[0] ?? '';
  const off = ctx.origin.offset;
  if (sub === 'stats' || sub === 'status' || sub === 'info') return stats(sys);
  if (sub === 'out' || sub === 'extinguish' || sub === 'stop') {
    const n = sys.putOutAll();
    return `🧯 ${n} burning cell(s) put out (black scars stay; burn clear removes them) · ${stats(sys)}`;
  }
  if (sub === 'clear' || sub === 'reset') {
    sys.clearAll();
    return '🧹 every fire, scar and smoke column gone';
  }
  if (sub === 'wind') {
    const w = a[1] ?? '';
    if (w === 'off' || w === '0' || w === 'weather') {
      WILDFIRE.windOverride = 0;
      return '🌬️ fire weather off: the fire follows the weather\'s wind again';
    }
    const v = num(w);
    if (!Number.isFinite(v) || v < 0) return `error: burn wind <m/s> [N|NE|…|deg] | burn wind off`;
    let deg = NaN;
    const d = a[2];
    if (d !== undefined) deg = HEAD[d] ?? num(d);
    if (!Number.isFinite(deg)) {
      const ew = ctx.env.wind;
      deg = ew && ew.x * ew.x + ew.z * ew.z > 0.25 ? ((Math.atan2(ew.x, -ew.z) * 180) / Math.PI + 360) % 360 : WILDFIRE.windDirDeg;
    }
    WILDFIRE.windOverride = Math.min(40, v);
    WILDFIRE.windDirDeg = ((deg % 360) + 360) % 360;
    return `🌬️ fire weather: ${WILDFIRE.windOverride} m/s toward ${Math.round(WILDFIRE.windDirDeg)}° (fronts run downwind, whirls from ${WILDFIRE.whirl.minWind} m/s)`;
  }
  focusPose(ctx, _p, _f);
  if (sub === 'whirl' || sub === 'tornado') {
    return sys.forceWhirl(_p.x + _f.x * 60 + off.x, _p.z + _f.z * 60 + off.z);
  }

  let r = NaN, ahead = NaN, atX = NaN, atZ = NaN, line = NaN, ring = NaN, intensity = 1;
  let here = false;
  for (let i = 0; i < a.length; i++) {
    const w = a[i];
    if (w === 'ahead') ahead = num(a[++i]);
    else if (w === 'r' || w === 'radius' || w === 'size') r = num(a[++i]);
    else if (w === 'at') {
      atX = num(a[++i]);
      atZ = num(a[++i]);
    } else if (w === 'here' || w === 'under') here = true;
    else if (w === 'line' || w === 'wall' || w === 'front') {
      const v = num(a[i + 1]);
      line = Number.isFinite(v) ? v : 300;
      if (Number.isFinite(v)) i++;
    } else if (w === 'ring' || w === 'circle') {
      const v = num(a[i + 1]);
      ring = Number.isFinite(v) ? v : 60;
      if (Number.isFinite(v)) i++;
    }
    else if (w === 'intensity' || w === 'i') intensity = Math.max(0, Math.min(1, num(a[++i]) || 1));
    else if (Number.isFinite(num(w)) && !Number.isFinite(r)) r = num(w);
    else if (w) return `error: unknown word "${w}" · ${BURN_DOC}`;
  }
  const fmt = (x: number, z: number) => `abs ${Math.round(x)} ${Math.round(z)}`;
  // a ring of fire around you
  if (Number.isFinite(ring)) {
    const R = Math.max(16, Math.min(400, ring));
    const n = Math.max(8, Math.round((2 * Math.PI * R) / 12));
    let cells = 0;
    for (let k = 0; k < n; k++) {
      const t = (k / n) * Math.PI * 2;
      cells += sys.igniteAbs(_p.x + Math.cos(t) * R + off.x, _p.z + Math.sin(t) * R + off.z, 8, intensity, 'command');
    }
    return cells ? `🔥 a ring of fire ${Math.round(R)} m around you (${cells} cells lit)` : 'error: nothing to burn around here (water, roads, bare rock or sand)';
  }
  let cx: number, cz: number;
  if (Number.isFinite(atX) && Number.isFinite(atZ)) {
    cx = atX;
    cz = atZ;
  } else if (here) {
    cx = _p.x + off.x;
    cz = _p.z + off.z;
  } else {
    const d = Number.isFinite(ahead) ? ahead : Number.isFinite(line) ? 120 : 100;
    cx = _p.x + _f.x * d + off.x;
    cz = _p.z + _f.z * d + off.z;
  }
  // a wall of fire across the view (perpendicular to where you look)
  if (Number.isFinite(line)) {
    const L = Math.max(30, Math.min(1500, line));
    const n = Math.max(3, Math.round(L / 12));
    let cells = 0;
    for (let k = 0; k < n; k++) {
      const t = (k / (n - 1) - 0.5) * L;
      cells += sys.igniteAbs(cx - _f.z * t, cz + _f.x * t, 8, intensity, 'command');
    }
    return cells ? `🔥 a ${Math.round(L)} m wall of fire across the view at ${fmt(cx, cz)} (${cells} cells lit; it runs downwind, stops at roads / rivers)` : `error: nothing to burn there (${fmt(cx, cz)}: water, roads, bare rock or sand?)`;
  }
  const R = Number.isFinite(r) ? Math.max(2, Math.min(150, r)) : 30;
  const cells = sys.igniteAbs(cx, cz, R, intensity, 'command');
  if (!cells) return `error: nothing new to burn at ${fmt(cx, cz)} (already burning / burnt?)`;
  return `🔥 fire lit at ${fmt(cx, cz)} r ${Math.round(R)} m (${cells} cells queued: water, roads, bare rock and sand won't catch) · watch it run with the wind: burn stats`;
}
