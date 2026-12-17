import * as THREE from 'three';
import { G, groups } from '../../core/Physics';
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { groundAt } from '../meteors/util';
import { QC, type SinkSize } from './config';
import type { QuakeSystem } from './Quake';

export const QUAKE_DOC =
  'quake [4..9] [here | ahead N | at <place> | at X Z | crosshair] [for S] · an earthquake of magnitude M (default ' +
  `${QC.defaultMag}) under the point (default: right here): 2 s of tremor, then the strong shaking (cars bounce and slide, ` +
  'lamp posts fall, people stumble, buildings shed chunks and the weak ones collapse one by one, windows burst), then a ' +
  'decaying tail; duration 8 + 3·(M−4) s unless "for S". M ≥ 7: a fault crack tears through the epicentre at 300 m/s ' +
  '(0.6–2.5 km: potholes, gas mains igniting, water-main geysers, a 1.5 m step on open terrain) and 1–3 aftershocks of ' +
  'M−2 follow within a minute; M ≥ 8: cars on grass / sand sink (liquefaction); 30 % end with a sinkhole near you. ' +
  'A bare number ≤ 1.5 is an intensity (M = 6 + 3·k). X Z are ABSOLUTE. · quake stop · quake status ' +
  '({active, magnitude, a (g at the camera), phase, bodies, collapsed, faults, geysers, sinkholes})';

export const SINK_DOC =
  'sinkhole [small|big|giant|<radius m>] [here | under car | ahead N | at <place> | at X Z | crosshair] · the ground ' +
  'opens: a ring of cracks (0–1.5 s), the disc sags and everything slides in (1.5–3 s), then it collapses into a black ' +
  'pit (radius small 12 / big 30 / giant 70 m; default big at the crosshair, else 60 m ahead): cars, props and you fall ' +
  'in (bodies 25 m down are gone, you reset), rim buildings lean in and fall, windows burst, a dust plume rises. On open ' +
  'terrain it is a real bowl you can drive out of. X Z are ABSOLUTE. · sinkhole clear (close every pit) · sinkhole status';

const num = (s: string | undefined): number => (s === undefined ? NaN : parseFloat(s));
const _d = new THREE.Vector3();
const _at = new THREE.Vector3();

/** Where the camera looks (physics ray 3 km, else march the ground). LOCAL. */
export function crosshair(ctx: GameContext, out: THREE.Vector3): boolean {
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
  for (let t = 10; t < 6000; t += t < 800 ? 10 : 50) {
    out.copy(cam.position).addScaledVector(_d, t);
    if (out.y <= groundAt(ctx, out.x, out.z)) return true;
  }
  return false;
}

const SKIP = new Set(['here', 'crosshair', 'aim', 'for', 'under', 'car', 'me', 'small', 'big', 'giant', 'ahead', 'at']);

/** LOCAL point for the words, or an error string. `dflt` = what no location word means. */
function where(ctx: GameContext, w: string[], out: THREE.Vector3, dflt: 'here' | 'crosshair'): string {
  const o = ctx.origin.offset;
  const me = playerPose(ctx);
  const iAt = w.indexOf('at');
  if (iAt >= 0) {
    const ax = num(w[iAt + 1]), az = num(w[iAt + 2]);
    if (Number.isFinite(ax) && Number.isFinite(az)) {
      out.set(ax - o.x, 0, az - o.z);
      return `at ${Math.round(ax)} ${Math.round(az)}`;
    }
    const words = w.slice(iAt + 1).filter((x) => !SKIP.has(x) && !Number.isFinite(num(x)));
    if (!words.length) return 'error: at <place> or at X Z';
    const t = ctx.commands.findTarget(words);
    if (!t) return `error: unknown place "${words.join(' ')}" (try: places)`;
    out.set(t.x - o.x, 0, t.z - o.z);
    return `at ${t.name}`;
  }
  const iA = w.indexOf('ahead');
  if (iA >= 0) {
    const d = Number.isFinite(num(w[iA + 1])) ? num(w[iA + 1]) : 60;
    out.copy(me.position).addScaledVector(me.forward, d);
    return `${Math.round(d)} m ahead`;
  }
  if (w.includes('here') || w.includes('under') || w.includes('me') || (dflt === 'here' && !w.includes('crosshair') && !w.includes('aim'))) {
    out.copy(me.position);
    return w.includes('under') ? 'right under you' : 'right here';
  }
  if (crosshair(ctx, out)) return 'at the crosshair';
  out.copy(me.position).addScaledVector(me.forward, 60);
  return '60 m ahead';
}

export function quakeCommand(sys: QuakeSystem | null, w: string[], ctx: GameContext): string {
  if (!sys) return 'error: quakes not ready';
  const a0 = w[0] ?? '';
  if (a0 === 'help' || a0 === '?') return QUAKE_DOC;
  if (a0 === 'status') return JSON.stringify(sys.status());
  if (a0 === 'stop' || a0 === 'off' || a0 === 'end' || a0 === 'clear') {
    const n = sys.stopAll();
    return n ? `${n} quake${n > 1 ? 's' : ''} stopped` : 'no quake running';
  }
  // numbers: magnitude (or intensity ≤ 1.5), then seconds (also after "for")
  let mag = NaN, secs = NaN;
  const iFor = w.indexOf('for');
  if (iFor >= 0) secs = num(w[iFor + 1]);
  const iAt = w.indexOf('at'), iA = w.indexOf('ahead');
  for (let i = 0; i < w.length; i++) {
    if (i === iFor + 1 && iFor >= 0) continue;
    if (iAt >= 0 && i > iAt) break;
    if (iA >= 0 && i === iA + 1) continue;
    const v = num(w[i]);
    if (!Number.isFinite(v)) continue;
    if (!Number.isFinite(mag)) mag = v <= 1.5 ? 6 + 3 * Math.max(0, v) : v;
    else if (!Number.isFinite(secs)) secs = v;
  }
  if (!Number.isFinite(mag)) mag = QC.defaultMag;
  const label = where(ctx, w, _at, 'here');
  if (label.startsWith('error')) return label;
  const [m0, m1] = QC.mag;
  mag = Math.max(m0, Math.min(m1, mag));
  sys.start({ magnitude: mag, position: _at, seconds: Number.isFinite(secs) ? secs : undefined, source: 'command' });
  const dur = Number.isFinite(secs) ? secs : QC.durBase + QC.durPerMag * (mag - 4);
  return `earthquake M ${mag.toFixed(1)} ${label}: ${Math.round(dur)} s${mag >= QC.fault.minMag ? ', a fault crack tears open, aftershocks follow' : ''} · "quake status" follows it`;
}

export function sinkCommand(sys: QuakeSystem | null, w: string[], ctx: GameContext): string {
  if (!sys) return 'error: quakes not ready';
  const a0 = w[0] ?? '';
  if (a0 === 'help' || a0 === '?') return SINK_DOC;
  if (a0 === 'status') return JSON.stringify(sys.status().sinkholes);
  if (a0 === 'clear' || a0 === 'off' || a0 === 'close' || a0 === 'stop') {
    const n = sys.clearPits();
    return n ? `${n} pit${n > 1 ? 's' : ''} closed` : 'no sinkhole open';
  }
  let size: SinkSize | number = w.includes('small') ? 'small' : w.includes('giant') ? 'giant' : 'big';
  const iA = w.indexOf('ahead'), iAt = w.indexOf('at');
  for (let i = 0; i < w.length; i++) {
    if (i === iA + 1 && iA >= 0) continue;
    if (iAt >= 0 && i > iAt) break;
    const v = num(w[i]);
    if (Number.isFinite(v)) {
      size = v;
      break;
    }
  }
  const label = where(ctx, w, _at, 'crosshair');
  if (label.startsWith('error')) return label;
  _at.y = groundAt(ctx, _at.x, _at.z);
  const id = sys.sinkhole(_at, size, 'command');
  if (id < 0) return 'error: no ground there (water?)';
  const r = typeof size === 'number' ? size : QC.sinkhole.sizes[size];
  return `sinkhole #${id} ${label}: radius ${Math.round(r)} m, it caves in in ${QC.sinkhole.collapseS} s · "sinkhole status"`;
}
