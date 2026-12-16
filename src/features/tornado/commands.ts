import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { playerPose } from '../../game/coreCommands';
import { groundAt } from '../meteors/util';
import { TC, TORNADO_SIZES, type TornadoSize } from './config';
import type { TornadoSystem } from './Tornado';

export const TORNADO_DOC =
  'tornado [small|big|monster] [here | ahead N | at <place> | at X Z] [chase] [fire] · a funnel drops out of a dark wall cloud and touches down ' +
  '(default: big, 400 m ahead, wandering). It lifts cars (yours too), debris, people, cows into a spiral and flings them out at the ceiling ' +
  '(small 120 m / big 300 m / monster 600 m) to land far away; "chase" = it follows you (0.8 × your speed, ≤ 25 m/s); "fire" = a firenado ' +
  '(it also turns into one by itself after 2 s over a fire). X Z are ABSOLUTE. · tornado steer <place> (head for a place: city, airport, highway…) · ' +
  'tornado chase|wander (every live tornado) · tornado ignite (firenado now) · tornado off (rope out, 5 s) · tornado off now · tornado status';

const num = (s: string | undefined): number => (s === undefined ? NaN : parseFloat(s));

/** Where to spawn: LOCAL point (y = ground). Returns a label or "error: …". */
function where(ctx: GameContext, w: string[], out: THREE.Vector3): string {
  const me = playerPose(ctx);
  const o = ctx.origin.offset;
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
    const words = w.slice(iAt + 1).filter((x) => !TORNADO_SIZES.includes(x as TornadoSize) && x !== 'chase' && x !== 'fire' && x !== 'wander');
    if (!words.length) return 'error: at <place> or at X Z';
    const t = ctx.commands.findTarget(words);
    if (!t) return `error: unknown place "${words.join(' ')}" (try: places)`;
    out.set(t.x - o.x, 0, t.z - o.z);
    return `at ${t.name}`;
  }
  const iA = w.indexOf('ahead');
  const d = Math.max(0, iA >= 0 && Number.isFinite(num(w[iA + 1])) ? num(w[iA + 1]) : TC.ahead);
  out.copy(me.position).addScaledVector(me.forward, d);
  return `${Math.round(d)} m ahead`;
}

const _at = new THREE.Vector3();

export function tornadoCommand(sys: TornadoSystem | null, w: string[], ctx: GameContext): string {
  if (!sys) return 'error: tornado not ready';
  const a0 = w[0] ?? '';
  if (a0 === 'help' || a0 === '?') return TORNADO_DOC;
  if (a0 === 'status') return JSON.stringify(sys.status());
  if (a0 === 'off' || a0 === 'end' || a0 === 'stop' || a0 === 'clear') {
    const now = w.includes('now');
    const n = sys.endAll(now);
    return n ? `${n} tornado${n > 1 ? 'es' : ''} ${now ? 'gone' : 'roping out (5 s): everything they hold falls'}` : 'no tornado to end';
  }
  if (a0 === 'steer' || a0 === 'go') {
    const words = w.slice(1);
    if (!words.length) return 'error: tornado steer <place>';
    const t = ctx.commands.findTarget(words);
    if (!t) return `error: unknown place "${words.join(' ')}" (try: places)`;
    return sys.steer(t.x, t.z) ? `tornadoes heading for ${t.name}` : 'error: no tornado (tornado big ahead 400 first)';
  }
  if ((a0 === 'chase' || a0 === 'wander') && w.length === 1 && sys.count > 0) {
    const n = sys.setChase(a0 === 'chase');
    return `${n} tornado${n > 1 ? 'es' : ''} ${a0 === 'chase' ? 'now chasing you' : 'wandering'}`;
  }
  if (a0 === 'ignite' || a0 === 'firenado') {
    const n = sys.ignite();
    return n ? `${n} firenado${n > 1 ? 's' : ''}: orange pillars of fire, burning trails` : 'error: no tornado (tornado monster ahead 320 fire)';
  }
  const size = (TORNADO_SIZES.find((s) => w.includes(s)) ?? 'big') as TornadoSize;
  const label = where(ctx, w, _at);
  if (label.startsWith('error')) return label;
  _at.y = groundAt(ctx, _at.x, _at.z);
  const chase = w.includes('chase');
  const fire = w.includes('fire') || w.includes('firenado');
  const id = sys.spawn({ at: _at, size, chase, fire, source: 'command' });
  const c = TC.sizes[size];
  return `${fire ? 'FIRENADO' : 'tornado'} #${id} (${size}) touching down ${label}: core ${c.rc} m, wind ${c.vmax} m/s, lifts to ${c.ceiling} m, ${c.life} s` +
    `${chase ? ' · chasing you' : ' · wandering'} · "tornado off" ropes it out`;
}
