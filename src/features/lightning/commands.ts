import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { extendLightning, extendLightningState, extendLightningTarget } from '../stormstrike/commands';
import { LC } from './config';
import type { Lightning } from './Lightning';
import { heroMode, rr } from './util';

const _p = new THREE.Vector3();
const _f = new THREE.Vector3();
const _a = new THREE.Vector3();
const _d = new THREE.Vector3();

const num = (s: string | undefined): number => (s === undefined ? NaN : parseFloat(s));

/** Horizontal camera forward (unit XZ). */
function forward(ctx: GameContext, out: THREE.Vector3): THREE.Vector3 {
  ctx.engine.camera.getWorldDirection(out);
  out.y = 0;
  if (out.lengthSq() < 1e-6) out.set(0, 0, 1);
  return out.normalize();
}

/**
 * F05 words in E03's `lightning …` command (one handler, E03's table): `around`, `ball`, `burst`, and strike targets
 * `crowd | tree | parked`, `car` when you are not in one, `me` as the hero.
 */
export function installLightningCommands(get: () => Lightning | null): void {
  extendLightning('around', (w, ctx) => {
    const L = get();
    if (!L) return 'error: lightning around me not ready';
    let on: boolean | null = null;
    let rate = NaN;
    for (let i = 0; i < w.length; i++) {
      const x = w[i];
      if (x === 'on' || x === '1' || x === 'true') on = true;
      else if (x === 'off' || x === '0' || x === 'false') on = false;
      else if (x === 'toggle') on = !L.around;
      else if (x === 'rate') rate = num(w[++i]);
      else if (x === 'now') {
        L.am.strikeSoon();
        return 'one strike around you now';
      } else if (Number.isFinite(num(x))) rate = num(x);
    }
    if (Number.isFinite(rate)) L.aroundRate = rate;
    if (on !== null) L.around = on;
    else if (Number.isFinite(rate)) L.around = true;
    if (on === true) ctx.events.emit('toast', { text: `⚡ Lightning around you: ${LC.aroundRate}/min`, ms: 1400 });
    const cap = ctx.quality.isMobile && LC.aroundRate > LC.phoneMaxRate ? ` (phone cap ${LC.phoneMaxRate}/min)` : '';
    return `lightning around ${L.around ? 'on' : 'off'} · ${LC.aroundRate}/min${cap}`;
  });

  extendLightning('ball', (w, ctx) => {
    const L = get();
    if (!L) return 'error: lightning not ready';
    const S = ctx.features.stormstrike;
    if (!S) return 'error: lightning not ready';
    S.playerPos(_p);
    forward(ctx, _f);
    const where = w[0] ?? 'ahead';
    let dir: THREE.Vector3 | null = null;
    let label: string;
    if (where === 'here') {
      // beside you, rolling past
      const side = Math.random() < 0.5 ? -1 : 1;
      _a.set(_p.x - _f.z * side * 12 + _f.x * 6, 0, _p.z + _f.x * side * 12 + _f.z * 6);
      dir = _d.set(_f.x * 0.3 + _f.z * side * 0.9, 0, _f.z * 0.3 - _f.x * side * 0.9);
      label = 'beside you';
    } else if (where === 'ahead' || where === 'front') {
      const n = Number.isFinite(num(w[1])) ? Math.max(5, Math.min(400, num(w[1]))) : 30;
      _a.set(_p.x + _f.x * n, 0, _p.z + _f.z * n);
      // across the view, drifting a little toward you: it crosses the frame
      const side = Math.random() < 0.5 ? -1 : 1;
      dir = _d.set(_f.z * side - _f.x * 0.25, 0, -_f.x * side - _f.z * 0.25);
      label = `${Math.round(n)} m ahead`;
    } else {
      const x = num(w[where === 'at' ? 1 : 0]);
      const z = num(w[where === 'at' ? 2 : 1]);
      if (!Number.isFinite(x) || !Number.isFinite(z)) return 'error: lightning ball [here|ahead N|<x> <z>]';
      const o = ctx.origin.offset;
      _a.set(x - o.x, 0, z - o.z);
      label = `at ${Math.round(x)} ${Math.round(z)}`;
    }
    _a.y = S.targeting.ground(_a.x, _a.z);
    if (!L.ball(_a, dir)) return 'error: ball lightning is off on low quality';
    return `ball lightning ${label}: rolls ~${Math.round(LC.ballSpeed * LC.ballLife)} m for ${LC.ballLife} s, then detonates`;
  });

  extendLightning('burst', (w) => {
    const L = get();
    if (!L) return 'error: lightning not ready';
    const n = Number.isFinite(num(w[0])) ? num(w[0]) : 5;
    const s = Number.isFinite(num(w[1])) ? num(w[1]) : 10;
    L.burst(n, s);
    return `lightning burst: ${Math.round(n)} strikes around you in ${s} s`;
  });

  const crowd = (_rest: string[], sup: boolean) => {
    const L = get();
    if (!L) return 'error: lightning not ready';
    const r = L.strikeCrowd(sup);
    return r || `bolt into the crowd${sup ? ' · SUPERBOLT' : ''}: x-ray, then they fly`;
  };
  extendLightningTarget('crowd', crowd);
  extendLightningTarget('people', crowd);
  const tree = (_rest: string[], sup: boolean) => get()?.strikeTree(sup) ?? 'error: lightning not ready';
  extendLightningTarget('tree', tree);
  extendLightningTarget('trees', tree);
  extendLightningTarget('parked', (_rest, sup) => get()?.strikeOtherCar(sup) ?? 'error: lightning not ready');
  // `car`: yours when you drive (E03), else the nearest parked / traffic car
  extendLightningTarget('car', (_rest, sup, ctx) => (ctx.game.mode === 'car' && ctx.vehicle.active ? null : get()?.strikeOtherCar(sup) ?? null));
  // `me` as the hero: absorbed, ki charged (else E03's: your plane / car / beside you)
  extendLightningTarget('me', (_rest, sup, ctx) => (heroMode(ctx) ? get()?.strikeHero(sup) ?? null : null));

  extendLightningState(() => get()?.state() ?? null);
}

/** A ball lightning ahead of the player (god-menu button). */
export function ballAhead(L: Lightning, ctx: GameContext, dist = 30): boolean {
  const S = ctx.features.stormstrike;
  if (!S) return false;
  S.playerPos(_p);
  forward(ctx, _f);
  _a.set(_p.x + _f.x * dist, 0, _p.z + _f.z * dist);
  _a.y = S.targeting.ground(_a.x, _a.z);
  const side = Math.random() < 0.5 ? -1 : 1;
  _d.set(_f.z * side - _f.x * rr(0.1, 0.4), 0, -_f.x * side - _f.z * rr(0.1, 0.4));
  return L.ball(_a, _d);
}
