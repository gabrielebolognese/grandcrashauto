import * as THREE from 'three';
import { G, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { groundAt } from '../meteors/util';
import { SC, type SlideKind } from './config';
import type { SlidesSystem } from './Slides';

export const SLIDE_DOC =
  'slide [crosshair | here | ahead N | at <place> | at X Z | X Z] [snow|rock] [small|big|face] · release an avalanche (snow) or a landslide ' +
  '(rock) at the point, snapped to the steepest slope within 300 m (default: the crosshair; the kind follows the snow line). ' +
  'Snow: a crack races sideways across the slab, it lets go, blocks tumble and a powder cloud up to 150 m tall races down at up to ' +
  '80 m/s; rock: boulders the size of vans bounce down (real ones near you) under brown dust. The front crushes trees, chalets, ' +
  'people and carries cars; it stops in a 2–8 m deposit that buries the road (and your car: hold throttle to dig out, R frees you). ' +
  '"face" = the whole face: 3–5 slides chaining along the ridge. X Z are ABSOLUTE. · slide try (a car below a snow face, face release in 6 s) · ' +
  'slide auto on|off (off: blasts, crashes and quakes release none, for a clean film) · slide status ({active:[{kind, speed, distM, width}], deposits}) · slide off (end every slide; deposits stay until God → World → Restore)';

const num = (s: string | undefined): number => (s === undefined ? NaN : parseFloat(s));
const _d = new THREE.Vector3();
const _at = new THREE.Vector3();

/** Where the camera looks: physics ray (3 km), else march the ground height. LOCAL. */
function crosshair(ctx: GameContext, out: THREE.Vector3): boolean {
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_d);
  try {
    const hit = ctx.physics.raycast(cam.position, _d, 3000, groups(G.ALL, G.WORLD));
    if (hit) {
      out.copy(cam.position).addScaledVector(_d, hit.toi);
      return true;
    }
  } catch {
    /* physics busy */
  }
  for (let t = 20; t < 8000; t += t < 1000 ? 20 : 60) {
    out.copy(cam.position).addScaledVector(_d, t);
    if (out.y <= groundAt(ctx, out.x, out.z)) return true;
  }
  return false;
}

/** LOCAL point for the words, or an error string. */
function where(ctx: GameContext, w: string[], out: THREE.Vector3): string {
  const o = ctx.origin.offset;
  const me = playerPose(ctx);
  if (w.includes('here')) {
    out.copy(me.position);
    return 'right here';
  }
  const iAt = w.indexOf('at');
  if (iAt >= 0) {
    const ax = num(w[iAt + 1]), az = num(w[iAt + 2]);
    if (Number.isFinite(ax) && Number.isFinite(az)) {
      out.set(ax - o.x, 0, az - o.z);
      return `at ${Math.round(ax)} ${Math.round(az)}`;
    }
    const words = w.slice(iAt + 1).filter((x) => !WORDS.has(x));
    if (!words.length) return 'error: at <place> or at X Z';
    const t = ctx.commands.findTarget(words);
    if (!t) return `error: unknown place "${words.join(' ')}" (try: places)`;
    out.set(t.x - o.x, 0, t.z - o.z);
    return `at ${t.name}`;
  }
  const iA = w.indexOf('ahead');
  if (iA >= 0) {
    const d = Number.isFinite(num(w[iA + 1])) ? num(w[iA + 1]) : 400;
    out.copy(me.position).addScaledVector(me.forward, d);
    return `${Math.round(d)} m ahead`;
  }
  // bare "X Z"
  const nums = w.map(num).filter((v) => Number.isFinite(v));
  if (nums.length >= 2) {
    out.set(nums[0] - o.x, 0, nums[1] - o.z);
    return `at ${Math.round(nums[0])} ${Math.round(nums[1])}`;
  }
  if (!crosshair(ctx, out)) return 'error: the crosshair is on the sky (aim at a slope)';
  return 'at the crosshair';
}

const WORDS = new Set(['snow', 'rock', 'avalanche', 'landslide', 'small', 'big', 'face', 'crosshair', 'aim', 'here']);

export function slideCommand(sys: SlidesSystem | null, w: string[], raw: string, ctx: GameContext): string {
  if (!sys) return 'error: slides not ready';
  const a0 = w[0] ?? '';
  if (a0 === 'help' || a0 === '?') return SLIDE_DOC;
  if (a0 === 'status') return JSON.stringify(sys.status());
  if (a0 === 'off' || a0 === 'stop' || a0 === 'clear' || a0 === 'end') {
    const n = sys.stopAll();
    return n ? `${n} slide${n > 1 ? 's' : ''} ended (deposits stay until God → World → Restore)` : 'no slide running';
  }
  if (a0 === 'auto') {
    if (w[1] === 'on' || w[1] === 'off') sys.auto = w[1] === 'on';
    else if (w[1]) return 'error: slide auto on | off';
    return sys.auto ? 'slide auto on: blasts, crashes and quakes on steep slopes release slides' : 'slide auto off: only your own slide commands release slides';
  }
  const first = raw.trim().toLowerCase().split(/\s+/)[0] ?? '';
  let kind: SlideKind | null = w.includes('snow') || w.includes('avalanche') ? 'snow' : w.includes('rock') || w.includes('landslide') ? 'rock' : null;
  if (!kind && first === 'avalanche') kind = 'snow';
  if (!kind && first === 'landslide') kind = 'rock';
  if (a0 === 'try') return sys.tryIt(kind);
  const label = where(ctx, w, _at);
  if (label.startsWith('error')) return label;
  const o = ctx.origin.offset;
  const ax = _at.x + o.x, az = _at.z + o.z;
  if (w.includes('face')) return `${sys.face(ax, az, kind)} (${label})`;
  const W = w.includes('small') ? 120 : w.includes('big') ? 420 : undefined;
  const r = sys.start({ ax, az, kind: kind ?? undefined, width: W, snap: SC.snapR, source: 'command' });
  if (typeof r === 'string') return `error: ${r}`;
  const s = sys.slides.find((x) => x.id === r);
  return s
    ? `${s.kind === 'snow' ? 'avalanche' : 'landslide'} #${r} ${label}: ${Math.round(s.W)} m wide, slab ${Math.round(s.L)} m long, ${s.depth.toFixed(1)} m deep` +
        `${s.kind === 'snow' ? `, the crack runs for ${s.crackS.toFixed(1)} s` : ''} · "slide status" follows it`
    : `slide #${r} ${label}`;
}
