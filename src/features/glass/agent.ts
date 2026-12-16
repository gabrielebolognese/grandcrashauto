import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { IGlass } from './types';

export const GLASS_DOC =
  'glass wave [r 400] [at X Z] [speed 340] [chance 1] · a speed-of-sound shatter wave from the camera\'s ground point (X Z absolute) · ' +
  'glass shoot [r 3] · breaks the windows at the crosshair · glass blast [r 30] · a shatter sphere at the crosshair · ' +
  'glass stats · glass restore (= damage restore for the windows)';

const _o = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();

function num(s: string | undefined, d: number): number {
  const v = s === undefined ? NaN : parseFloat(s);
  return Number.isFinite(v) ? v : d;
}

/** The point under the crosshair (camera ray vs the world), or 60 m ahead. */
function aimPoint(ctx: GameContext, out: THREE.Vector3, max = 900): boolean {
  const cam = ctx.engine.camera;
  cam.getWorldPosition(_o);
  cam.getWorldDirection(_d);
  const hit = ctx.physics.raycast(_o, _d, max);
  if (hit) {
    out.copy(_o).addScaledVector(_d, hit.toi);
    return true;
  }
  out.copy(_o).addScaledVector(_d, 60);
  return false;
}

export function glassCommand(ctx: GameContext, g: IGlass, args: string[]): string {
  const sub = args[0] ?? 'stats';
  const kv = (k: string, d: number): number => {
    const i = args.indexOf(k);
    return i >= 0 ? num(args[i + 1], d) : d;
  };
  if (sub === 'stats') {
    const s = g.stats;
    return `🪟 ${s.broken} window(s) broken · ${s.overlays} hole(s) drawn · ${s.pending} pending · ${s.faces} face(s) queued · ${s.waterfalls} waterfall(s) · ${s.panes} registered pane(s)`;
  }
  if (sub === 'restore' || sub === 'reset' || sub === 'clear') {
    g.restore();
    return '🪟 every window is whole again';
  }
  if (sub === 'wave') {
    const r = kv('r', 400);
    const ai = args.indexOf('at');
    if (ai >= 0) {
      const x = num(args[ai + 1], NaN), z = num(args[ai + 2], NaN);
      if (!Number.isFinite(x) || !Number.isFinite(z)) return 'error: glass wave at X Z (absolute coordinates)';
      _p.set(x - ctx.origin.offset.x, 0, z - ctx.origin.offset.z);
    } else {
      ctx.engine.camera.getWorldPosition(_p);
    }
    let gy = 0;
    try {
      gy = ctx.world.groundHeightAt(_p.x, _p.z);
    } catch {
      gy = 0;
    }
    _p.y = (Number.isFinite(gy) ? gy : 0) + 2;
    const n = g.shatterSphere(_p, r, { speed: kv('speed', 340), chance: kv('chance', 1), source: 'glass.wave' });
    ctx.cameraRig.shake?.(0.35, 0.8);
    return `🪟 shatter wave r ${r} m from ${Math.round(_p.x + ctx.origin.offset.x)} ${Math.round(_p.z + ctx.origin.offset.z)}: ~${n} window(s) in range, the front reaches the edge in ${(r / Math.max(1, kv('speed', 340))).toFixed(1)} s`;
  }
  if (sub === 'shoot') {
    const hit = aimPoint(ctx, _p);
    if (!hit) return 'error: nothing under the crosshair';
    const n = g.shatterAt(_p, kv('r', 3));
    return `🪟 ${n} window(s) at the crosshair`;
  }
  if (sub === 'blast') {
    aimPoint(ctx, _p);
    const n = g.shatterSphere(_p, kv('r', 30));
    return `🪟 shatter sphere r ${kv('r', 30)} at the crosshair: ~${n} window(s) in range`;
  }
  return `error: ${GLASS_DOC}`;
}
