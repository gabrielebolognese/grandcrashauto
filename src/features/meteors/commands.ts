import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { SkyPlane } from '../../missiles/AirTraffic';
import { registry } from '../../game/registry';
import { playerPose } from '../../game/coreCommands';
import { DEFAULT_AHEAD, MC, METEOR_SIZES, type MeteorSize } from './config';
import type { Meteors } from './Meteors';
import { clamp, groundAt, parseHeading } from './util';

const _p = new THREE.Vector3();
const num = (s: string | undefined): number => (s === undefined ? NaN : parseFloat(s));
const COMPASS = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];

export const METEOR_DOC =
  'meteor [small|big|giant|extinction] [here | ahead N | at <place> | at X Z | on nearest plane | on plane <id> | on me] [from n|ne|e|se|s|sw|w|nw|<deg>] ' +
  '[in S] [angle DEG] [breakup] · a rock from space: a point of light, a burning boulder with a plasma sheath and a smoke ribbon, a sonic boom, ' +
  'then flash + fireball + shock ring + crater + burning ejecta (default: big, 400 m ahead, from in front of the camera, in 8.5 s)';

export const METEORS_DOC =
  'meteors shower [count N] [radius R] [for S] [at <place> | at X Z] [big P] [loop] · rain meteors over the area (default 24 in 30 s within 1.2 km of you, ' +
  'never within 60 m of you) · meteors off (stop the shower) · meteors cancel (every rock in the sky) · meteors status · ' +
  'meteors winter [S] [weight W] | off · the impact-winter sky for S s (default 60): ash lid, dim orange sun, ash falling, the wind drops ' +
  '(an extinction impact starts 80 s of it by itself, a giant 18 s at 0.4)';

/** Resolve `here | ahead N | at <place> | at X Z` into a LOCAL point (y = 0). Returns a label or an "error:". */
function where(ctx: GameContext, w: string[], size: MeteorSize, out: THREE.Vector3): string {
  const me = playerPose(ctx);
  const o = ctx.origin.offset;
  const iAt = w.indexOf('at');
  if (w.includes('here')) {
    out.copy(me.position);
    return 'right here';
  }
  if (iAt >= 0) {
    const ax = num(w[iAt + 1]);
    const az = num(w[iAt + 2]);
    if (Number.isFinite(ax) && Number.isFinite(az)) {
      out.set(ax - o.x, 0, az - o.z);
      return `at ${Math.round(ax)} ${Math.round(az)}`;
    }
    const q = (w[iAt + 1] ?? '').toLowerCase();
    if (!q) return 'error: at <place> or at X Z';
    const place = registry.placesCached(ctx).find((pl) => pl.id === q || pl.id.endsWith('.' + q) || pl.name.toLowerCase().includes(q));
    const poi = place ? null : ctx.nav?.pois.find((pp) => pp.id === q || pp.name.toLowerCase().includes(q));
    if (place) out.set(place.ax - o.x, 0, place.az - o.z);
    else if (poi) out.set(poi.pose.position.x, 0, poi.pose.position.z);
    else return `error: unknown place "${q}" (try: places)`;
    return `at ${place?.name ?? poi?.name ?? q}`;
  }
  const iA = w.indexOf('ahead');
  const d = Math.max(0, iA >= 0 && Number.isFinite(num(w[iA + 1])) ? num(w[iA + 1]) : DEFAULT_AHEAD[size]);
  out.copy(me.position).addScaledVector(me.forward, d);
  return `${Math.round(d)} m ahead`;
}

/** P04: the real sky planes still flying. */
function skyPlanes(ctx: GameContext): SkyPlane[] {
  return (ctx.skyTraffic?.all() ?? []).filter((p) => !p.hit && !p.gone);
}

export function meteorCommand(sys: Meteors | null, w: string[], ctx: GameContext): string {
  if (!sys) return 'error: meteors not ready';
  if (w[0] === 'help' || w[0] === '?') return METEOR_DOC;
  const size = (METEOR_SIZES.find((s) => w.includes(s)) ?? 'big') as MeteorSize;
  const sc = MC.sizes[size];
  const iIn = w.indexOf('in');
  const eta = iIn >= 0 && Number.isFinite(num(w[iIn + 1])) ? num(w[iIn + 1]) : sc.flight;
  const iFrom = w.indexOf('from');
  const from = iFrom >= 0 ? parseHeading(w[iFrom + 1]) : NaN;
  if (iFrom >= 0 && !Number.isFinite(from)) return 'error: from n|ne|e|se|s|sw|w|nw|<deg>';
  const iAng = w.indexOf('angle');
  const angle = iAng >= 0 ? num(w[iAng + 1]) : NaN;
  const breakup = w.includes('breakup') || w.includes('airburst');
  const base = {
    size, eta, from: Number.isFinite(from) ? from : undefined, angle: Number.isFinite(angle) ? angle : undefined,
    breakup: breakup as boolean, source: 'command',
  };
  const fromTxt = Number.isFinite(from) ? ` from the ${COMPASS[Math.round(from / 45) % 8]}` : '';
  // planes: on nearest plane | on plane <id> | on me (your plane when flying)
  const iOn = w.indexOf('on');
  if (iOn >= 0) {
    const what = w[iOn + 1] ?? '';
    if (what === 'me' && ctx.game.mode === 'plane' && ctx.planes.active) {
      const s = ctx.planes.state;
      _p.copy(s.position).addScaledVector(s.velocity, eta);
      const id = sys.drop({ ...base, target: _p, air: true, playerPlane: true });
      return id ? `meteor ${size} #${id} aimed at YOUR plane: it gets there in ${eta.toFixed(1)} s${fromTxt}` : 'error: no meteor slot free';
    }
    if (what === 'me') {
      const id = sys.drop({ ...base, target: playerPose(ctx).position.clone(), homing: true });
      return id ? `meteor ${size} #${id} is hunting YOU: impact in ${eta.toFixed(1)} s${fromTxt} · it leads you and stops tracking ${MC.homingCommit} s before impact: swerve late (red ring = where it lands)` : 'error: no meteor slot free';
    }
    if (what === 'nearest' || what === 'plane') {
      const list = skyPlanes(ctx);
      if (!list.length) return 'error: no sky plane flying (the sky traffic is empty or all hit)';
      let p: SkyPlane | undefined;
      if (what === 'plane' && Number.isFinite(num(w[iOn + 2]))) {
        // any flight of the sky (`traffic` / the map list them): a far one becomes real now
        const q = ctx.skyTraffic?.pin(num(w[iOn + 2]), 90);
        p = q && !q.hit && !q.gone ? q : undefined;
      } else {
        const cam = ctx.engine.camera.position;
        let bd = Infinity;
        for (const x of list) {
          const d = x.pos.distanceTo(cam);
          if (d < bd) {
            bd = d;
            p = x;
          }
        }
      }
      if (!p) return 'error: no such sky plane (gca.json().planes / map lists them)';
      _p.copy(p.pos).addScaledVector(p.vel, eta);
      const id = sys.drop({ ...base, target: _p, air: true, skyPlaneId: p.id });
      return id ? `meteor ${size} #${id} aimed at sky plane #${p.id}${p.name ? ` (${p.name})` : ''}: intercept in ${eta.toFixed(1)} s${fromTxt}, then on to the ground` : 'error: no meteor slot free';
    }
    return 'error: on nearest plane | on plane <id> | on me';
  }
  const label = where(ctx, w, size, _p);
  if (label.startsWith('error')) return label;
  _p.y = groundAt(ctx, _p.x, _p.z);
  const id = sys.drop({ ...base, target: _p });
  if (!id) return 'error: no meteor slot free (cap per quality: low 6, medium 10, high 16)';
  const d = Math.round(ctx.engine.camera.position.distanceTo(_p));
  return `meteor ${size} #${id} incoming ${label}${fromTxt}: impact in ${eta.toFixed(1)} s, ${d} m from the camera · crater Ø ${Math.round(sc.crater * 2)} m${breakup ? ' · will airburst at 2 km' : ''}`;
}

export function meteorsCommand(sys: Meteors | null, w: string[], ctx: GameContext): string {
  if (!sys) return 'error: meteors not ready';
  const a0 = w[0] ?? '';
  if (!a0 || a0 === 'status') return JSON.stringify(sys.status());
  if (a0 === 'help' || a0 === '?') return METEORS_DOC;
  // T7 hook (F16): the shooting-star shower in the sky (no rocks): meteors intense / meteors sky on|intense|off|bolide
  if (a0 === 'intense' || a0 === 'sky' || a0 === 'stars') return ctx.commands.exec(`shootingstars ${a0 === 'intense' ? 'intense' : w.slice(1).join(' ') || 'on'}`);
  if (a0 === 'off' || a0 === 'stop') {
    sys.stopShower();
    return 'meteor shower off (rocks already in the sky still land; "meteors cancel" removes them)';
  }
  if (a0 === 'winter') {
    const a1 = w[1] ?? '';
    if (a1 === 'off' || a1 === 'stop' || a1 === 'clear') {
      sys.winter(0);
      return 'impact winter clearing (6 s)';
    }
    const s = num(a1);
    const secs = Number.isFinite(s) && s > 0 ? Math.min(900, s) : 60;
    const wi = w.indexOf('weight');
    const wv = wi >= 0 ? num(w[wi + 1]) : NaN;
    const weight = Number.isFinite(wv) ? clamp(wv > 1 ? wv / 100 : wv, 0.05, 1) : 1;
    sys.winter(secs, weight);
    return `impact winter for ${secs} s at ${weight}: ash lid, dim orange sun, ash falling, the wind drops (meteors winter off clears it)`;
  }
  if (a0 === 'cancel' || a0 === 'clear') {
    const n = sys.flyingCount;
    sys.cancelAll();
    return `cancelled ${n} meteor(s) and the pending ejecta`;
  }
  if (a0 === 'shower' || a0 === 'rain' || a0 === 'on') {
    const opt = (k: string): number | undefined => {
      const i = w.indexOf(k);
      const v = i >= 0 ? num(w[i + 1]) : NaN;
      return Number.isFinite(v) ? v : undefined;
    };
    const count = opt('count');
    const radius = opt('radius') ?? opt('r');
    const seconds = opt('for') ?? opt('seconds');
    const big = opt('big');
    let center: THREE.Vector3 | null = null;
    if (w.includes('at')) {
      const c = new THREE.Vector3();
      const label = where(ctx, w, 'small', c);
      if (label.startsWith('error')) return label;
      center = c;
    }
    if (w.includes('loop')) {
      if (count !== undefined || radius !== undefined) sys.setShowerParams({ count, radius });
      sys.showerLoop(true);
      return `endless meteor shower around you: ${MC.shower.count} per ${MC.shower.seconds} s within ${MC.shower.radius} m ("meteors off" stops it)`;
    }
    sys.shower({ center, count, radius, seconds, bigShare: big !== undefined ? (big > 1 ? big / 100 : big) : undefined });
    const st = sys.status().shower;
    return `meteor shower: ${st?.total ?? count} meteors over ${seconds ?? MC.shower.seconds} s within ${st?.radius ?? radius} m ${center ? 'of that point' : 'of you (follows you)'}, never closer than ${MC.shower.minDist} m to you`;
  }
  return METEORS_DOC;
}
