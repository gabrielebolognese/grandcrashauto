import * as THREE from 'three';
import { G, groups } from '../../core/Physics';
import { playerPose } from '../../game/coreCommands';
import type { GameContext } from '../../game/contracts';
import { registry } from '../../game/registry';
import type { ChaosDirector } from './ChaosDirector';
import { CC } from './config';
import { groundAt } from './place';
import { chaosRegistry } from './registry';
import { LEVEL_IDS, LEVEL_LABELS, type ChaosLevel } from './types';

const num = (s: string | undefined): number => (s === undefined ? NaN : parseFloat(s));
const _d = new THREE.Vector3();

export const CHAOS_DOC =
  'chaos <calm|lively|wild|mayhem|apocalypse|0..4> · the chaos level (events near you, in view, a news ticker names each one) · ' +
  'chaos event <id> [variant] [ahead N | at X Z | at <place> | here | near | crosshair] · start one now (chaos list for the ids; ' +
  'variants: meteor small|big|giant|extinction, gasmain <count>, lightning super, plane|skyfall airliner|jumbo|bizjet|prop|viper|staged|flight) · chaos list · chaos all (one of everything, staggered) · ' +
  'chaos stop (end running + pending events) · chaos off (= calm + stop) · chaos ticker on|off · chaos rate <0..3> (× event rate, G09) · chaos status';

export const TICKER_DOC = 'ticker on|off · the chaos news ticker (= chaos ticker on|off): hide it for clean footage';

function levelOf(w: string | undefined): ChaosLevel | -1 {
  if (w === undefined) return -1;
  const i = (LEVEL_IDS as readonly string[]).indexOf(w);
  if (i >= 0) return i as ChaosLevel;
  const n = Number(w);
  return Number.isInteger(n) && n >= 0 && n <= 4 ? (n as ChaosLevel) : -1;
}

/** Where the camera looks: physics ray (2 km), else march the ground height. LOCAL. */
function crosshair(ctx: GameContext, out: THREE.Vector3): boolean {
  const cam = ctx.engine.camera;
  cam.getWorldDirection(_d);
  try {
    const hit = ctx.physics.raycast(cam.position, _d, 2000, groups(G.ALL, G.WORLD | G.PROP | G.PARKED));
    if (hit) {
      out.copy(cam.position).addScaledVector(_d, hit.toi);
      return true;
    }
  } catch {
    /* physics busy */
  }
  for (let t = 20; t < 4000; t += 25) {
    out.copy(cam.position).addScaledVector(_d, t);
    if (out.y <= groundAt(ctx, out.x, out.z)) return true;
  }
  return false;
}

/**
 * Parse `[variant] [ahead N | at X Z | at <place> | here | near | crosshair]`. Returns the LOCAL point (or null for
 * "let the director place it"), near flag, variant, or an error.
 */
function parseWhere(ctx: GameContext, w: string[]): { at: THREE.Vector3 | null; near: boolean; variant: string; label: string } | string {
  let at: THREE.Vector3 | null = null;
  let near = false;
  let variant = '';
  let label = '';
  const o = ctx.origin.offset;
  for (let i = 0; i < w.length; i++) {
    const a = w[i];
    if (a === 'at') {
      const x = num(w[i + 1]), z = num(w[i + 2]);
      if (Number.isFinite(x) && Number.isFinite(z)) {
        at = new THREE.Vector3(x - o.x, 0, z - o.z);
        label = `at ${Math.round(x)} ${Math.round(z)}`;
        i += 2;
        continue;
      }
      const q = w[i + 1];
      if (!q) return 'error: at X Z or at <place>';
      const place = registry.placesCached(ctx).find((pl) => pl.id === q || pl.id.endsWith('.' + q) || pl.name.toLowerCase().includes(q));
      const poi = place ? null : ctx.nav?.pois.find((pp) => pp.id === q || pp.name.toLowerCase().includes(q));
      if (place) at = new THREE.Vector3(place.ax - o.x, 0, place.az - o.z);
      else if (poi) at = new THREE.Vector3(poi.pose.position.x, 0, poi.pose.position.z);
      else return `error: unknown place "${q}" (try: places)`;
      label = `at ${place?.name ?? poi?.name ?? q}`;
      i += 1;
      continue;
    }
    if (a === 'ahead') {
      const d = Number.isFinite(num(w[i + 1])) ? num(w[i + 1]) : 300;
      if (Number.isFinite(num(w[i + 1]))) i++;
      const me = playerPose(ctx);
      at = me.position.clone().addScaledVector(me.forward, Math.max(0, d));
      label = `${Math.round(d)} m ahead`;
      continue;
    }
    if (a === 'here' || a === 'me') {
      at = playerPose(ctx).position.clone();
      label = 'right here';
      continue;
    }
    if (a === 'near') {
      near = true;
      label = 'around you';
      continue;
    }
    if (a === 'crosshair' || a === 'aim') {
      const p = new THREE.Vector3();
      if (!crosshair(ctx, p)) return 'error: the crosshair is on the sky';
      at = p;
      label = 'at the crosshair';
      continue;
    }
    if (!variant) variant = a;
  }
  return { at, near, variant, label };
}

function list(sys: ChaosDirector): string {
  const rows = sys.catalog().map((e) => `${e.icon} ${e.id} (${e.title}, from ${LEVEL_LABELS[e.minLevel]}${e.ready ? '' : ', not available'}${e.cooldownLeft ? `, cooldown ${e.cooldownLeft} s` : ''})`);
  return `chaos events: ${rows.join(' · ')}`;
}

function status(sys: ChaosDirector): string {
  const s = sys.state();
  const run = (s.running as { id: string; x: number; z: number; t: number }[]).map((r) => `${r.id} ${r.t} s`).join(', ') || 'none';
  return `chaos ${String(s.name)} (level ${String(s.level)}) · running: ${run} · next in ${s.next === null ? '-' : `${String(s.next)} s`}${s.paused ? ' (paused)' : ''} · rate ×${CC.rateScale} · ticker ${CC.ticker ? 'on' : 'off'} · started ${String(s.started)}, combos ${String(s.combos)}`;
}

export function chaosCommand(sys: ChaosDirector | null, w: string[], ctx: GameContext): string {
  if (!sys) return 'error: chaos director not created';
  const sub = w[0];
  if (!sub || sub === 'status') return status(sys);
  const lvRaw = levelOf(sub);
  if (lvRaw !== -1) {
    const lv: ChaosLevel = lvRaw;
    sys.setLevel(lv);
    return `chaos ${LEVEL_IDS[lv]}: ${CC.levels[lv]?.rate ?? 0} events/min, up to ${CC.levels[lv]?.maxConcurrent ?? 0} at once${lv === 4 ? ', the sky goes red' : ''}`;
  }
  if (sub === 'off') {
    sys.setLevel(0);
    sys.stopAll();
    return 'chaos off: calm, every running event stopped';
  }
  if (sub === 'list') return list(sys);
  if (sub === 'stop' || sub === 'clear') {
    sys.stopAll();
    return `chaos events stopped (level stays ${LEVEL_IDS[sys.level]})`;
  }
  if (sub === 'all' || sub === 'everything' || sub === 'fireall') {
    const n = sys.fireAll();
    return n ? `${n} chaos events queued, 0.75 s apart` : 'error: no chaos event can run here';
  }
  if (sub === 'ticker') return tickerCommand(sys, w.slice(1));
  if (sub === 'rate') {
    const v = num(w[1]);
    if (!Number.isFinite(v)) return `chaos rate ×${CC.rateScale}`;
    sys.rateScale = v;
    return `chaos rate ×${CC.rateScale}`;
  }
  if (sub === 'event' || sub === 'trigger' || chaosRegistry.event(sub)) {
    const args = sub === 'event' || sub === 'trigger' ? w.slice(1) : w;
    const id = args[0];
    if (!id) return `error: chaos event <id> · ${list(sys)}`;
    const def = chaosRegistry.event(id);
    if (!def) return `error: no chaos event "${id}" · ${list(sys)}`;
    const wh = parseWhere(ctx, args.slice(1));
    if (typeof wh === 'string') return wh;
    const r = sys.trigger(def.id, { at: wh.at, near: wh.near, variant: wh.variant });
    if (r) return r;
    const last = sys.running[sys.running.length - 1];
    const off = ctx.origin.offset;
    const where = last ? ` at ${Math.round(last.position.x + off.x)} ${Math.round(last.position.z + off.z)} (${last.where.label}, ${Math.round(last.where.dist)} m from you)` : '';
    return `${def.icon} ${def.title}${wh.variant ? ` (${wh.variant})` : ''}${where}`;
  }
  return `error: ${CHAOS_DOC}`;
}

export function tickerCommand(sys: ChaosDirector | null, w: string[]): string {
  if (!sys) return 'error: chaos director not created';
  const v = w[0];
  if (v === 'on' || v === 'off') sys.ticker = v === 'on';
  else if (v === 'toggle' || v === undefined) sys.ticker = !sys.ticker;
  else return `error: ${TICKER_DOC}`;
  return `chaos ticker ${sys.ticker ? 'on' : 'off'}`;
}
