import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { groundAt } from '../meteors/util';
import { HAIL_NAMES, INTENSITIES, STEER_MODES, type Intensity, type SteerMode } from './config';
import type { Supercell } from './Storm';

/** T4-N01 · the `supercell` video-maker command (words arrive lowercased). */

export const SUPERCELL_DOC =
  'supercell [strong|severe|monster] [here | at <place> | X Z | crosshair | over] [hunt|wander|road] — a city-sized thunderstorm forms 3 km upwind of the point (over = right on top) and drifts toward it (12 / 18 / 25 m/s, core 1.2 / 2 / 3 km, anvil 6 / 10 / 15 km); hunt = it chases you (forever), wander = random drift, road = follows the roads. · supercell hail pea|golf|baseball|boulder|auto (force the hail size) · supercell boulder (one ice boulder 40 m ahead) · supercell downburst [here | at <place> | X Z] · supercell tornado [now] (the wall cloud lowers 8 s, then a tornado drops and follows it) · supercell cycle (the wall cloud occludes, rain wraps round it, a new one builds at the next updraft point along the flank) · supercell ride (the hailstone ride: a plane flames out, is let go 2 km up and relights starts for whatever you control) · supercell skip (drop the hailstone now) · supercell end [now] (rains out in 20 s) · supercell status';

const _p = new THREE.Vector3();
const _d = new THREE.Vector3();

/** Crosshair ground point (LOCAL): march the camera ray against the analytic ground, up to 8 km. Null = sky. */
export function crosshairGround(ctx: GameContext, out: THREE.Vector3): THREE.Vector3 | null {
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_d);
  let prev = 0;
  for (let t = 20; t <= 8000; t += t < 400 ? 20 : t < 2000 ? 60 : 160) {
    out.copy(cam.position).addScaledVector(_d, t);
    const g = groundAt(ctx, out.x, out.z);
    if (out.y <= g) {
      // refine between prev and t
      let a = prev, b = t;
      for (let i = 0; i < 8; i++) {
        const m = (a + b) / 2;
        out.copy(cam.position).addScaledVector(_d, m);
        if (out.y <= groundAt(ctx, out.x, out.z)) b = m;
        else a = m;
      }
      out.copy(cam.position).addScaledVector(_d, b);
      out.y = groundAt(ctx, out.x, out.z);
      return out;
    }
    prev = t;
  }
  return null;
}

/** Where a phrase points (LOCAL into out): here, crosshair, X Z, at <place>. Returns the label or null. */
function where(ctx: GameContext, w: string[], out: THREE.Vector3): string | null {
  const me = playerPose(ctx);
  const i = w.indexOf('at');
  if (i >= 0 && w.length > i + 1) {
    const rest = w.slice(i + 1).filter((x) => !(INTENSITIES as readonly string[]).includes(x) && !(STEER_MODES as readonly string[]).includes(x) && x !== 'over');
    const t = ctx.commands.findTarget(rest);
    if (!t) return null;
    const o = ctx.origin.offset;
    out.set(t.x - o.x, 0, t.z - o.z);
    out.y = groundAt(ctx, out.x, out.z);
    return t.name;
  }
  const nums = w.map(Number).filter((n, k) => Number.isFinite(n) && w[k] !== '');
  if (nums.length >= 2) {
    const o = ctx.origin.offset;
    out.set(nums[0] - o.x, 0, nums[1] - o.z);
    out.y = groundAt(ctx, out.x, out.z);
    return `${Math.round(nums[0])} ${Math.round(nums[1])}`;
  }
  if (w.includes('crosshair')) {
    if (crosshairGround(ctx, out)) return 'the crosshair';
  }
  out.copy(me.position);
  return 'here';
}

export function supercellCommand(S: Supercell | null, w: string[], ctx: GameContext): string {
  if (!S) return 'error: the supercell feature is off (?no=supercell)';
  const sub = w[0] ?? '';
  if (sub === 'status' || sub === 'state') return JSON.stringify(S.status());
  if (sub === 'end' || sub === 'off' || sub === 'stop') {
    const now = w[1] === 'now';
    return S.end(now) ? (now ? 'the supercell is gone' : 'the supercell rains out (20 s)') : 'no supercell';
  }
  if (sub === 'hail') {
    const v = w[1] ?? '';
    if (v === 'auto' || v === 'off' || v === '') {
      S.setHail(null);
      return 'hail size: natural (peas at the edge, the biggest in the core)';
    }
    const i = (HAIL_NAMES as readonly string[]).indexOf(v === 'golfball' ? 'golf' : v === 'boulders' ? 'boulder' : v);
    if (i < 0) return `error: hail ${HAIL_NAMES.join('|')}|auto`;
    S.setHail(i);
    return `hail size forced: ${HAIL_NAMES[i]}${S.active ? '' : ' (spawn a supercell to see it)'}`;
  }
  if (sub === 'boulder') {
    const me = playerPose(ctx);
    _p.copy(me.position).addScaledVector(me.forward, 40);
    return S.hail.dropBoulder(_p.x, _p.z, S.cfg().boulder > 0 ? S.cfg().boulder : 1.2) ? 'an ice boulder falls 40 m ahead' : 'error: no boulder';
  }
  if (sub === 'downburst' || sub === 'microburst') {
    const label = w.length > 1 ? where(ctx, w.slice(1), _p) : null;
    if (w.length > 1 && !label) return `error: unknown place "${w.slice(1).join(' ')}"`;
    if (!S.bursts.trigger(label ? _p : null)) return 'error: no supercell (or give a point: supercell downburst here)';
    return `a downburst is falling ${label ? (label === 'here' ? 'on you' : `at ${label}`) : 'out of the rain shaft'}: the outflow rolls out to 2 km`;
  }
  if (sub === 'tornado') return S.tornado(w[1] === 'now');
  if (sub === 'cycle' || sub === 'occlude') return S.occlude();
  if (sub === 'ride') return S.startRide();
  if (sub === 'skip') {
    S.ride.skip();
    return S.ride.busy ? 'the hailstone drops' : 'not riding';
  }
  if ((STEER_MODES as readonly string[]).includes(sub) && w.length === 1 && S.active) {
    S.setMode(sub as SteerMode);
    return `the supercell now ${sub === 'hunt' ? 'hunts you' : sub === 'road' ? 'follows the roads' : sub === 'wander' ? 'wanders' : 'keeps its target'}`;
  }
  // spawn
  const intensity = (w.find((x) => (INTENSITIES as readonly string[]).includes(x)) as Intensity | undefined) ?? 'severe';
  const mode = (w.find((x) => (STEER_MODES as readonly string[]).includes(x)) as SteerMode | undefined) ?? 'target';
  const label = where(ctx, w, _p);
  if (!label) return `error: unknown place "${w.slice(w.indexOf('at') + 1).join(' ')}"`;
  const r = S.spawn({ intensity, at: _p, mode, over: w.includes('over'), source: 'command' });
  return `${r} · target ${label}`;
}
