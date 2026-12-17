import * as THREE from 'three';
import { BS, ST, UNIT, type Block } from './Army';
import { CLASH } from './config';
import type { ClashSystem } from './ClashSystem';

/**
 * T8-N12 · the truce. You scattered too many (or wrecked two siege engines, or asked for it): horns, every fight stops,
 * both armies fall back 40 m, then march into ONE crescent of mixed blocks on an arc round you (banners of both sides
 * side by side, split in both colours), bang their shields in one rhythm (the war drum's beat), and charge you with
 * every catapult re-aimed at you. Get out through the crescent's far side alive (or drop 300 more of them) and they
 * stop, raise their weapons and cheer you: the champion ending (a victory stinger, the cheer, confetti of torn
 * banners). A side you joined skips the truce: it cheers you from where it stands.
 */

const _v = new THREE.Vector3();

export function startTruce(S: ClashSystem): void {
  const A = S.A!;
  if (S.phase === 'truce' || S.phase === 'champion') return;
  S.phase = 'truce';
  S.truceStage = 'back';
  S.truceT = 0;
  S.killsAtTruce = S.playerKills;
  const ctx = S.ctx;
  // every fight stops; everyone backs off
  for (let i = 0; i < A.top; i++) {
    if (A.st[i] === ST.fight || A.st[i] === ST.hunt || A.st[i] === ST.shoot) {
      A.st[i] = ST.form;
      A.foe[i] = -1;
      A.urgent[i] = 1;
    }
  }
  for (const b of A.blocks) {
    if (b.state === BS.gone) continue;
    if (b.side === S.playerSide) {
      S.cheerBlock(b, 6);
      continue;
    }
    // routed blocks rally for this
    if (b.state === BS.rout) {
      b.morale = 0.6;
      for (let i = b.first; i < b.first + b.count; i++) {
        if (A.st[i] === ST.flee) {
          A.st[i] = ST.form;
          A.end[i] = 0;
          A.urgent[i] = 1;
        }
      }
    }
    b.state = BS.back;
    b.st = 0;
    b.target = -1;
  }
  S.R?.setTruce(true);
  S.banners?.setTruce(true);
  // the big moment: a high shot over your shoulder as both armies turn (not while you fly fast)
  if (S.pmode !== 'plane' || S.pspeed < 25) S.startCam('truce');
  _v.set(S.F.cx, S.F.y0 + 3, S.F.cz);
  ctx.audio.cineClash?.horn(_v, 3, true);
  ctx.events.emit('toast', { text: '⚔ TRUCE · both armies turn on YOU', ms: 3600 });
  try {
    ctx.features.music?.stinger('choir', 3);
  } catch {
    /* optional */
  }
}

/** The arc round you: mixed blocks (Iron, Ember, Iron…), cavalry on the tips. */
function formCrescent(S: ClashSystem): void {
  const A = S.A!;
  const px = S.px, pz = S.pz;
  // where the armies are (they come from that side)
  let cx = 0, cz = 0, n = 0;
  for (const b of A.blocks) {
    if (b.state !== BS.back) continue;
    cx += b.ax;
    cz += b.az;
    n++;
  }
  if (n === 0) return;
  cx /= n;
  cz /= n;
  let dx = cx - px, dz = cz - pz;
  const dl = Math.sqrt(dx * dx + dz * dz);
  if (dl < 20) {
    dx = S.F.ax;
    dz = S.F.az;
  } else {
    dx /= dl;
    dz /= dl;
  }
  S.truceX = px;
  S.truceZ = pz;
  S.truceDX = dx;
  S.truceDZ = dz;
  const iron: Block[] = [], ember: Block[] = [], cav: Block[] = [];
  for (const b of A.blocks) {
    if (b.state !== BS.back) continue;
    if (b.unit === UNIT.cavalry) cav.push(b);
    else (b.side === 0 ? iron : ember).push(b);
  }
  const mixed: Block[] = [];
  while (iron.length || ember.length) {
    const a = iron.shift();
    if (a) mixed.push(a);
    const e = ember.shift();
    if (e) mixed.push(e);
  }
  // cavalry at the tips
  const order: Block[] = [];
  const half = Math.ceil(cav.length / 2);
  for (let k = 0; k < half; k++) order.push(cav[k]);
  order.push(...mixed);
  for (let k = half; k < cav.length; k++) order.push(cav[k]);
  const R = CLASH.crescentR;
  const span = 1.45; // ± rad round the armies' direction
  const base = Math.atan2(dx, dz);
  const N = order.length;
  for (let k = 0; k < N; k++) {
    const b = order[k];
    const a = base + (N > 1 ? (k / (N - 1) - 0.5) * 2 * span : 0);
    const rr = R + (b.unit === UNIT.archer ? 30 : 0);
    b.tx = px + Math.sin(a) * rr;
    b.tz = pz + Math.cos(a) * rr;
    b.state = BS.crescent;
    b.st = 0;
  }
}

export function truceStep(S: ClashSystem, h: number): void {
  const A = S.A!;
  const ctx = S.ctx;
  S.truceT += h;
  switch (S.truceStage) {
    case 'back':
      if (S.truceT > 6) {
        formCrescent(S);
        S.truceStage = 'form';
        S.truceT = 0;
      }
      break;
    case 'form': {
      let far = 0;
      for (const b of A.blocks) if (b.state === BS.crescent && (b.ax - b.tx) ** 2 + (b.az - b.tz) ** 2 > 16) far++;
      if (far === 0 || S.truceT > 16) {
        for (const b of A.blocks) if (b.state === BS.crescent) {
          b.state = BS.bang;
          b.st = 0;
        }
        S.truceStage = 'bang';
        S.truceT = 0;
        _v.set(S.truceX, S.F.ground(S.truceX, S.truceZ) + 2, S.truceZ);
        ctx.audio.cineClash?.horn(_v, 1, true);
        try {
          ctx.audio.music?.sceneMood?.('clash', 'war', 3);
        } catch {
          /* optional */
        }
      }
      break;
    }
    case 'bang':
      if (S.truceT > 4.5) {
        S.truceStage = 'charge';
        S.truceT = 0;
        S.siege.allOnPlayer = true;
        S.siege.fireAll(false);
        for (const b of A.blocks) {
          if (b.state !== BS.bang) continue;
          b.state = BS.hunt;
          b.st = 0;
          b.target = -2;
          b.pick = S.t + 1;
        }
        _v.set(S.truceX, S.F.ground(S.truceX, S.truceZ) + 2, S.truceZ);
        ctx.audio.cineClash?.horn(_v, 2, true);
        ctx.audio.cineClash?.roar(1.4);
        ctx.events.emit('toast', { text: '⚔ THEY CHARGE · get out the far side', ms: 3000 });
      }
      break;
    case 'charge': {
      // escaped: far beyond the crescent's centre, away from where they came from, nobody close
      const dx = S.px - S.truceX, dz = S.pz - S.truceZ;
      const out = -(dx * S.truceDX + dz * S.truceDZ);
      let close = Infinity;
      for (const b of A.blocks) {
        if (b.state !== BS.hunt || b.side === S.playerSide) continue;
        const d = (b.ax - S.px) ** 2 + (b.az - S.pz) ** 2;
        if (d < close) close = d;
      }
      const escaped = out > CLASH.crescentR * 0.9 && close > 90 * 90;
      if (escaped || S.playerKills - S.killsAtTruce >= CLASH.championKills) champion(S);
      break;
    }
  }
}

/** They stop, raise their weapons and cheer you. */
export function champion(S: ClashSystem): void {
  const A = S.A!;
  const ctx = S.ctx;
  S.phase = 'champion';
  S.truceStage = '';
  S.siege.allOnPlayer = false;
  for (const b of A.blocks) {
    if (b.state === BS.gone) continue;
    // face you
    const fx = S.px - b.ax, fz = S.pz - b.az;
    const fl = Math.sqrt(fx * fx + fz * fz) || 1;
    b.fx = fx / fl;
    b.fz = fz / fl;
    S.cheerBlock(b, -1);
    for (let i = b.first; i < b.first + b.count; i++) if (A.st[i] === ST.cheer) A.yaw[i] = Math.atan2(S.px - A.x[i], S.pz - A.z[i]);
  }
  const F = S.F;
  // confetti of torn banners in both colours
  for (const b of A.blocks) {
    if (b.state === BS.gone || Math.random() > 0.6) continue;
    _v.set(b.ax, F.ground(b.ax, b.az) + 5, b.az);
    ctx.fx.powder?.(_v, 5, b.side === 0 ? 0x4f86d6 : 0xe8653a, 40, 6, 0.8);
    ctx.fx.debrisBurst?.({ position: _v, velocity: _v.clone().set(0, 6, 0), count: 10, size: 0.25, kind: 'paper' });
  }
  _v.set(S.px, S.py, S.pz);
  ctx.audio.cineClash?.champion(_v);
  try {
    ctx.features.music?.stinger('milestone', 4);
    ctx.audio.music?.sceneMood?.('clash', 'war', 0);
    ctx.audio.music?.victory?.();
  } catch {
    /* optional */
  }
  try {
    ctx.npcs.cheerAway?.(_v, 0, 8, 1500);
  } catch {
    /* optional */
  }
  ctx.events.emit('toast', { text: '🏆 CHAMPION · both armies cheer you', ms: 4500 });
}
