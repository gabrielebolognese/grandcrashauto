import { BS, MODE, ST, UNIT, hash1 } from './Army';
import { CLASH } from './config';
import type { ClashSystem } from './ClashSystem';

/**
 * T8-N12 · the front. Soldiers of opposite sides within `meleeRange` pair up (nearest enemy in the 4 m grid, a ring of
 * at most `pairSearch` searches per step) and play fight cycles: every 0.6–1.4 s an exchange resolves (the loser falls
 * with a chance by unit type and morale, or both go again). The first touch of two blocks ripples down their front
 * ranks (a few thrown, more knocked flat), the very first one of the battle is the slow-motion moment. Cavalry at
 * speed trample whoever is in their way.
 */

let cursor = 0;

function fallP(unit: number): number {
  return unit === UNIT.shield ? CLASH.fallShield : unit === UNIT.spear ? CLASH.fallSpear : unit === UNIT.archer ? CLASH.fallArcher : CLASH.fallCavalry;
}

export function meleeStep(S: ClashSystem, h: number): void {
  const A = S.A!, F = S.F;
  if (S.phase !== 'charge') return;
  const t = S.t;
  const top = A.top;
  let exchanges = 0;
  // 1 · resolve the pairs (once per pair, from the lower index)
  for (let i = 0; i < top; i++) {
    if (A.st[i] !== ST.fight) continue;
    const f = A.foe[i];
    if (f < 0 || A.foe[f] !== i || A.st[f] !== ST.fight) {
      A.st[i] = ST.form;
      A.foe[i] = -1;
      A.urgent[i] = 1;
      continue;
    }
    if (f < i) continue;
    A.tm[i] -= h;
    if (A.tm[i] > 0) continue;
    exchanges++;
    const bi = A.blocks[A.blk[i]], bf = A.blocks[A.blk[f]];
    const pi = fallP(A.unit[i]) * (1.25 - bi.morale * 0.5) * 0.5;
    const pf = fallP(A.unit[f]) * (1.25 - bf.morale * 0.5) * 0.5;
    const r = Math.random();
    let loser = -1, winner = -1;
    if (r < pi) {
      loser = i;
      winner = f;
    } else if (r < pi + pf) {
      loser = f;
      winner = i;
    }
    if (loser < 0) {
      A.tm[i] = CLASH.fightMin + Math.random() * (CLASH.fightMax - CLASH.fightMin);
      continue;
    }
    const dx = A.x[loser] - A.x[winner], dz = A.z[loser] - A.z[winner];
    const d = Math.sqrt(dx * dx + dz * dz) || 1;
    S.credit(loser, false);
    A.fall(loser, t, CLASH.bodyFade, 1.2, dx / d, dz / d);
    // the winner looks for the next one
    A.st[winner] = ST.form;
    A.foe[winner] = -1;
    A.urgent[winner] = 1;
  }
  S.clang(exchanges);
  // 2 · new pairs (ring) + cavalry trample
  const n = Math.min(top, CLASH.pairSearch);
  const r2 = CLASH.meleeRange * CLASH.meleeRange;
  const head = F.head, gn = F.gn, gm = F.gm;
  for (let k = 0; k < n; k++) {
    if (cursor >= top) cursor = 0;
    const i = cursor++;
    const s = A.st[i];
    if (s !== ST.form && s !== ST.hunt && s !== ST.shoot) continue;
    const b = A.blocks[A.blk[i]];
    if (!b.near || b.state === BS.rout || b.state === BS.cheer) continue;
    const x = A.x[i], z = A.z[i];
    const ci = F.cellI(x), cj = F.cellJ(z);
    if (ci < 0 || cj < 0 || ci >= gn || cj >= gm) continue;
    const side = A.side[i];
    const cav = A.unit[i] === UNIT.cavalry;
    const vx = A.vx[i], vz = A.vz[i];
    const fast = cav && vx * vx + vz * vz > 36;
    let best = -1, bd = r2;
    for (let dj = -1; dj <= 1; dj++) {
      const jj = cj + dj;
      if (jj < 0 || jj >= gm) continue;
      for (let di = -1; di <= 1; di++) {
        const ii = ci + di;
        if (ii < 0 || ii >= gn) continue;
        let j = head[jj * gn + ii];
        while (j >= 0) {
          if (A.side[j] !== side) {
            const sj = A.st[j];
            if (sj === ST.form || sj === ST.hunt || sj === ST.shoot || (fast && sj === ST.fight)) {
              const qx = A.x[j] - x, qz = A.z[j] - z;
              const d = qx * qx + qz * qz;
              if (fast && d < 3.4) {
                // the horse goes through: thrown over and down
                const sp = Math.sqrt(vx * vx + vz * vz);
                S.credit(j, false);
                A.fly(j, vx * 0.55 + (Math.random() - 0.5) * 3, 3 + Math.random() * 3 + sp * 0.12, vz * 0.55 + (Math.random() - 0.5) * 3);
              } else if (d < bd && sj !== ST.fight) {
                bd = d;
                best = j;
              }
            }
          }
          j = A.next[j];
        }
      }
    }
    if (best < 0 || fast) continue;
    pair(S, i, best, t);
  }
}

function pair(S: ClashSystem, i: number, j: number, t: number): void {
  const A = S.A!;
  A.st[i] = ST.fight;
  A.st[j] = ST.fight;
  A.foe[i] = j;
  A.foe[j] = i;
  const lo = i < j ? i : j;
  A.tm[lo] = CLASH.fightMin + Math.random() * (CLASH.fightMax - CLASH.fightMin);
  A.mode[i] = MODE.fight;
  A.mode[j] = MODE.fight;
  A.urgent[i] = 1;
  A.urgent[j] = 1;
  const bi = A.blocks[A.blk[i]], bj = A.blocks[A.blk[j]];
  if (!bi.contact || !bj.contact) {
    const x = (A.x[i] + A.x[j]) / 2, z = (A.z[i] + A.z[j]) / 2;
    if (!bi.contact) ripple(S, bi.id, x, z, t);
    if (!bj.contact) ripple(S, bj.id, x, z, t);
    S.onFirstContact(x, z);
  }
}

/** Block k's first touch: its front ranks near the point buckle (a few thrown back and up, more knocked flat). */
function ripple(S: ClashSystem, k: number, x: number, z: number, t: number): void {
  const A = S.A!;
  const b = A.blocks[k];
  b.contact = true;
  void t;
  const R2 = (b.hw + 8) * (b.hw + 8);
  let thrown = 0;
  for (let i = b.first; i < b.first + b.count; i++) {
    if (A.st[i] !== ST.form || A.sv[i] > 3) continue;
    const dx = A.x[i] - x, dz = A.z[i] - z;
    if (dx * dx + dz * dz > R2) continue;
    const r = hash1(i, t * 3.1);
    if (r < 0.05 && thrown < 12) {
      thrown++;
      S.credit(i, false);
      A.fly(i, -b.fx * (2 + r * 40) + (Math.random() - 0.5) * 2, 3.5 + Math.random() * 3, -b.fz * (2 + r * 40) + (Math.random() - 0.5) * 2);
    } else if (r < 0.3) {
      A.st[i] = ST.down;
      A.tm[i] = 0.8 + Math.random() * 1.8;
      A.mode[i] = MODE.fallen;
      A.urgent[i] = 1;
    }
  }
  const sx = x, sz = z;
  S.contactDust(sx, sz, b.hw * 2);
}
