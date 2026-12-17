import * as THREE from 'three';
import { VIEWS } from './Cam';
import type { FlattenerSystem } from './FlattenerSystem';
import type { RollerCam, RollerSize } from './types';

export const FLATTENER_DOC =
  'flattener [tamper|mega] [here|<place>] (become a road roller: mega = the 60 m Flattener; it starts just behind you, so you drive over your own car) · ' +
  'flattener ai [here|<place>] (an AI Flattener drives forward along the road) · flattener parade (5 Flatteners down the nearest highway, toward you: abreast, or staggered ranks on a narrow road) · ' +
  'flattener drum (uncouple the drum: it rolls on its own; again = winch it back) · flattener runaway (a Flattener on the steepest slope nearby drops its drum) · ' +
  'flattener gas V (−1…1, autopilot throttle; gas off = your keys) · flattener steer V · flattener vibro S (S seconds of VIBRO) · flattener whistle · flattener size (Tamper ⇄ Flattener) · ' +
  'flattener cam chase|drum|rear|top · flattener peel [R] (a gust lifts every sticker within R m, default 300) · flattener pancake me · flattener pump · ' +
  'flattener clear (stickers + ironed road) · flattener status';

function becomeNow(sys: FlattenerSystem, size: RollerSize): string {
  const ctl = sys.ctx.control as unknown as { becomeNow?(id: string): string };
  const id = `flattener.${size}`;
  if (ctl.becomeNow) {
    const r = ctl.becomeNow(id);
    if (typeof r === 'string' && r.startsWith('error')) return r;
  } else void sys.ctx.control.become(id);
  return '';
}

function placeWords(w: string[], from: number): string {
  return w.slice(from).filter((x) => x !== 'here').join(' ').trim();
}

export function flattenerCommand(sys: FlattenerSystem, args: string[]): string {
  const raw = args.map((a) => String(a));
  const w = raw.map((a) => a.toLowerCase());
  const verb = w[0] ?? 'mega';
  const ctx = sys.ctx;
  const s = sys.player;
  switch (verb) {
    case 'tamper':
    case 'mega':
    case 'flattener':
    case 'here': {
      const size: RollerSize = verb === 'tamper' ? 'tamper' : 'mega';
      const place = placeWords(raw, verb === 'here' ? 0 : 1);
      if (place) {
        // teleport first, then board once the world is there
        return ctx.commands.run(`teleport ${place}; wait 2; become flattener.${size}`);
      }
      const r = becomeNow(sys, size);
      return r || `you drive the ${size === 'mega' ? 'Flattener (60 m)' : 'Tamper (12 t)'}: W/S, A/D, hold Space VIBRO${size === 'mega' ? ', hold G drum' : ''}`;
    }
    case 'ai': {
      const place = placeWords(raw, 1);
      if (place) return ctx.commands.run(`teleport ${place}; wait 2; flattener ai`);
      return sys.spawn('mega', null, true) ? 'an AI Flattener rolls forward, whistling' : 'error: spawn failed';
    }
    case 'parade': {
      const h = ctx.control.handoff();
      return sys.parade(h.position, h.yaw);
    }
    case 'runaway': {
      const h = ctx.control.handoff();
      return sys.runawayOnSlope(h.position);
    }
    case 'drum':
    case 'uncouple':
    case 'couple':
    case 'recouple': {
      if (!s) return 'error: no Flattener (flattener mega first)';
      if (s.drum) return sys.recouple(s);
      return sys.uncouple(s);
    }
    case 'gas':
    case 'steer': {
      if (!s) return 'error: not in a roller';
      const v = w[1] === 'off' ? null : THREE.MathUtils.clamp(parseFloat(w[1] ?? '1'), -1, 1);
      if (v !== null && !Number.isFinite(v)) return 'error: gas V (−1…1) | gas off';
      if (verb === 'gas') sys.gasCmd = v;
      else sys.steerCmd = v;
      return `${verb} ${v === null ? 'off' : v}`;
    }
    case 'vibro': {
      if (!s) return 'error: not in a roller';
      const t = parseFloat(w[1] ?? '3');
      sys.vibroCmd = Number.isFinite(t) ? Math.max(0, Math.min(60, t)) : 3;
      return `VIBRO ${sys.vibroCmd} s`;
    }
    case 'whistle':
    case 'horn':
      if (!s) return 'error: not in a roller';
      sys.whistleNow(s);
      return 'WHEEEEEEP';
    case 'size':
    case 'swap':
      return sys.swapSize();
    case 'cam': {
      const v = w[1] as RollerCam;
      if (!VIEWS.includes(v)) return `error: cam ${VIEWS.join('|')}`;
      sys.cam.setView(v);
      return `cam ${v}`;
    }
    case 'peel':
    case 'gust': {
      const r = parseFloat(w[1] ?? '');
      const p = ctx.control.handoff().position;
      const cam = ctx.engine.camera;
      const dir = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion).setY(0).normalize();
      let n = 0;
      // several waves: the gust peels up to the flutter cap, the rest follow as sheets land
      n += sys.peel(p, Number.isFinite(r) ? r : 300, dir);
      return `${n} stickers peel up and flutter (${sys.stickers.count} on the ground)`;
    }
    case 'pancake':
      sys.pancake(true);
      return sys.pancaked ? 'your car is a pancake (3 horn taps or R = pump)' : 'error: no car to pancake';
    case 'pump':
      sys.pancake(false);
      return 'PFOOMP';
    case 'clear':
      sys.clear();
      return 'stickers and the ironed road cleared';
    case 'status':
    case 'stats':
      return JSON.stringify(sys.stats);
    default:
      return `error: ${FLATTENER_DOC}`;
  }
}
