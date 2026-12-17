import * as THREE from 'three';
import type { DamageInput } from '../damage/types';
import { MODE, ST } from './Army';
import { CLASH } from './config';
import type { ClashSystem } from './ClashSystem';

/**
 * T8-N12 · you as the third side. Whatever you are sweeps through the ranks every frame (the tide rule: within body
 * radius + 2.5 m of a body moving faster than 4 m/s = struck: a GPU arc with your velocity and spin, the nearest few
 * per frame as C03 ragdolls; just outside it = knocked flat, they get up), a jet's low pass knocks a lane flat, the
 * hero's speed throws them. Every D01 hit in the field (rockets, bombs, punches, the Nova Beam, bullets, boulders) flings
 * by distance; F02 shock fronts knock rings of them over (the petals of the hero's landing).
 */

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();

/** Your sweep this frame. */
export function playerStep(S: ClashSystem, dt: number): void {
  if (dt <= 0) return;
  const px = S.px, pz = S.pz;
  const sx = Number.isFinite(S.prevX) ? S.prevX : px, sz = Number.isFinite(S.prevZ) ? S.prevZ : pz;
  S.prevX = px;
  S.prevZ = pz;
  // a teleport is not a sweep
  if ((px - sx) ** 2 + (pz - sz) ** 2 > 60 * 60) return;
  const mode = S.pmode;
  let r = 2.3;
  if (mode === 'plane') {
    if (S.pagl > 28 || S.pspeed < 30) return;
    // the low pass: the jet's wake knocks a lane flat, the airframe itself throws whoever it touches
    knockLane(S, sx, sz, px, pz, S.pagl < 10 ? 12 : 7);
    if (S.pagl > 6) return;
    r = 5;
  } else if (mode === 'hero') {
    if (S.pagl > 4) return;
    r = 1.2;
  } else if (mode === 'foot') r = 0.6;
  else if (S.ownBody) r = S.target.r - 0.4;
  sweepBody(S, sx, sz, px, S.py, pz, S.pvx, S.pvz, r, true);
}

/** One swept mover (segment s → p, body radius r, velocity v). byPlayer = kills count as yours. */
export function sweepBody(S: ClashSystem, sx: number, sz: number, px: number, py: number, pz: number, vx: number, vz: number, r: number, byPlayer: boolean): void {
  const A = S.A!, F = S.F;
  const speed = Math.sqrt(vx * vx + vz * vz);
  if (speed < CLASH.hitSpeed) return;
  const R = r + CLASH.hitPad;
  const i0 = F.cellI(Math.min(sx, px) - R), i1 = F.cellI(Math.max(sx, px) + R);
  const j0 = F.cellJ(Math.min(sz, pz) - R), j1 = F.cellJ(Math.max(sz, pz) + R);
  if (i1 < 0 || j1 < 0 || i0 >= F.gn || j0 >= F.gm) return;
  const a0 = Math.max(0, i0), a1 = Math.min(F.gn - 1, i1), b0 = Math.max(0, j0), b1 = Math.min(F.gm - 1, j1);
  if ((a1 - a0 + 1) * (b1 - b0 + 1) > 600) return;
  const ex = px - sx, ez = pz - sz;
  const el2 = ex * ex + ez * ez;
  const ux = vx / speed, uz = vz / speed;
  const ps = S.playerSide;
  let hits = 0;
  for (let j = b0; j <= b1; j++) {
    for (let ii = a0; ii <= a1; ii++) {
      let i = F.head[j * F.gn + ii];
      while (i >= 0) {
        const nxt = A.next[i];
        if (A.standing(i)) {
          const ax = A.x[i] - sx, az = A.z[i] - sz;
          let k = el2 > 1e-6 ? (ax * ex + az * ez) / el2 : 0;
          if (k < 0) k = 0;
          else if (k > 1) k = 1;
          const qx = A.x[i] - (sx + ex * k), qz = A.z[i] - (sz + ez * k);
          const d = Math.sqrt(qx * qx + qz * qz);
          const dy = A.y[i] - py;
          if (d < R && dy > -3 - r * 0.3 && dy < 3.5) {
            const nl = d || 1;
            const nx = d > 1e-3 ? qx / nl : -uz, nz = d > 1e-3 ? qz / nl : ux;
            const own = byPlayer && ps >= 0 && A.side[i] === ps;
            if (own) {
              // your own side jumps aside
              if (A.st[i] !== ST.down) knock(S, i, nx * 3, nz * 3, 0.6);
            } else if (d < r) {
              hits++;
              S.credit(i, byPlayer);
              const up = 3 + Math.random() * 5 + speed * 0.12;
              const fx = vx * (0.7 + 0.4 * Math.random()) + nx * 3, fz = vz * (0.7 + 0.4 * Math.random()) + nz * 3;
              if (!(S.ragLeft > 0 && Math.random() < 0.6 && launch(S, i, fx, up, fz, 'car'))) {
                A.fly(i, nx * speed * 0.45 + vx * 0.5, up * 0.85, nz * speed * 0.45 + vz * 0.5);
              } else S.ragLeft--;
            } else if (A.st[i] !== ST.down) knock(S, i, nx * speed * 0.2, nz * speed * 0.2, 1.4);
          }
        }
        i = nxt;
      }
    }
  }
  if (hits > 0) {
    _v.set(px, py, pz);
    S.hitSound(_v, hits);
  }
}

/** Knocked flat (not dead): gets up after `t` s (+ a little). */
function knock(S: ClashSystem, i: number, vx: number, vz: number, t: number): void {
  const A = S.A!;
  const f = A.foe[i];
  if (f >= 0 && A.foe[f] === i) {
    A.foe[f] = -1;
    if (A.st[f] === ST.fight) A.st[f] = ST.form;
  }
  A.foe[i] = -1;
  A.st[i] = ST.down;
  A.tm[i] = t + Math.random() * 1.5;
  A.mode[i] = MODE.fallen;
  A.yaw[i] = Math.atan2(vx, vz) + Math.PI;
  A.urgent[i] = 1;
}

/** The jet's wake: a lane of knocked-flat soldiers along the segment. */
function knockLane(S: ClashSystem, sx: number, sz: number, px: number, pz: number, R: number): void {
  const A = S.A!, F = S.F;
  const i0 = Math.max(0, F.cellI(Math.min(sx, px) - R)), i1 = Math.min(F.gn - 1, F.cellI(Math.max(sx, px) + R));
  const j0 = Math.max(0, F.cellJ(Math.min(sz, pz) - R)), j1 = Math.min(F.gm - 1, F.cellJ(Math.max(sz, pz) + R));
  if (i1 < i0 || j1 < j0 || (i1 - i0 + 1) * (j1 - j0 + 1) > 900) return;
  const ex = px - sx, ez = pz - sz;
  const el2 = ex * ex + ez * ez || 1;
  for (let j = j0; j <= j1; j++) {
    for (let ii = i0; ii <= i1; ii++) {
      let i = F.head[j * F.gn + ii];
      while (i >= 0) {
        const nxt = A.next[i];
        if (A.standing(i) && A.st[i] !== ST.down) {
          let k = ((A.x[i] - sx) * ex + (A.z[i] - sz) * ez) / el2;
          if (k < 0) k = 0;
          else if (k > 1) k = 1;
          const qx = A.x[i] - (sx + ex * k), qz = A.z[i] - (sz + ez * k);
          if (qx * qx + qz * qz < R * R) knock(S, i, qx, qz, 1.6);
        }
        i = nxt;
      }
    }
  }
}

/** Soldier i becomes a C03 ragdoll (false: no body free, use the GPU arc). */
export function launch(S: ClashSystem, i: number, vx: number, vy: number, vz: number, source: 'car' | 'blast' | 'hero' | 'other'): boolean {
  const R = S.ragdollApi();
  if (!R) return false;
  const A = S.A!;
  const looks = S.looks[A.side[i]];
  let id = -1;
  try {
    id = R.launch({
      look: looks.length ? looks[(A.seed[i] * looks.length) | 0] : undefined,
      seed: (A.seed[i] * 1e6) | 0,
      from: { x: A.x[i], y: A.y[i], z: A.z[i], yaw: A.yaw[i], clip: 'run', t: A.seed[i] },
      velocity: _v2.set(vx, vy, vz),
      spin: _v.set((Math.random() - 0.5) * 8, (Math.random() - 0.5) * 4, (Math.random() - 0.5) * 8),
      source,
      soot: A.soot[i] > 0.02 ? A.soot[i] : undefined,
    });
  } catch {
    id = -1;
  }
  if (id < 0) return false;
  S.ragdolls++;
  A.kill(i);
  return true;
}

/**
 * A radial hit (blast / impact / crush / shake…): within R × 0.6 thrown outward by distance (the nearest few as C03
 * bodies), out to R knocked flat; soot for fire / explosions. byPlayer = kills count as yours.
 */
export function radial(S: ClashSystem, x: number, y: number, z: number, R: number, impulse: number, kind: string, byPlayer: boolean, soot: number): number {
  const A = S.A!;
  if (!(R > 0)) return 0;
  const R2 = R * R, inner = R * 0.62;
  const vmax = Math.min(48, 6 + impulse * 1.4);
  let n = 0, rag = CLASH.blastRagdolls;
  const ps = S.playerSide;
  const top = A.top;
  for (let i = 0; i < top; i++) {
    const s = A.st[i];
    if (s === ST.none || s === ST.fly) continue;
    const dx = A.x[i] - x, dz = A.z[i] - z;
    if (dx > R || dx < -R || dz > R || dz < -R) continue;
    const dy = A.y[i] - y;
    const d2 = dx * dx + dz * dz + dy * dy * 0.5;
    if (d2 > R2) continue;
    const d = Math.sqrt(d2);
    if (soot > 0) {
      const sk = soot * Math.min(1, 1.25 * (1 - d / R));
      if (sk > A.soot[i]) {
        A.soot[i] = sk;
        A.urgent[i] = 1;
      }
    }
    const l = Math.sqrt(dx * dx + dz * dz) || 1;
    const ux = dx / l, uz = dz / l;
    if (s === ST.fallen) {
      // the dead are thrown too (a blast in a field of bodies)
      if (d < inner) A.fly(i, ux * vmax * 0.5 * (1 - d / R), vmax * 0.3 * (1 - d / R) + 2, uz * vmax * 0.5 * (1 - d / R));
      continue;
    }
    if (d < inner) {
      const k = 1 - d / inner;
      const sp = 4 + vmax * k * (0.7 + 0.5 * Math.random());
      const own = byPlayer && A.side[i] === ps;
      S.credit(i, byPlayer && !own);
      n++;
      if (rag > 0 && launch(S, i, ux * sp, sp * (0.5 + 0.4 * Math.random()), uz * sp, kind === 'explosion' ? 'blast' : 'other')) rag--;
      else A.fly(i, ux * sp, sp * (0.5 + 0.4 * Math.random()), uz * sp);
    } else if (s !== ST.down) knock(S, i, ux, uz, 1.5 + Math.random() * 2);
  }
  // morale: a blast in the ranks shakes every block near it
  const bR = (R * 2 + 20) ** 2;
  for (const b of A.blocks) if ((b.ax - x) ** 2 + (b.az - z) ** 2 < bR) b.morale -= CLASH.moraleBlast * Math.min(1, R / 10);
  if (n > 0) S.hitSound(_v.set(x, y, z), n);
  return n;
}

/** A beam (Nova Beam…): a furrow along the segment, soldiers flung along it. */
function beam(S: ClashSystem, sx: number, sy: number, sz: number, dx: number, dy: number, dz: number, len: number, radius: number, byPlayer: boolean): void {
  const A = S.A!;
  const dl = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
  dx /= dl;
  dy /= dl;
  dz /= dl;
  const r = Math.max(2, radius) + 1.5;
  let rag = CLASH.blastRagdolls, n = 0;
  const top = A.top;
  for (let i = 0; i < top; i++) {
    const s = A.st[i];
    if (s === ST.none || s === ST.fly || s === ST.fallen) continue;
    const qx = A.x[i] - sx, qy = A.y[i] + 1 - sy, qz = A.z[i] - sz;
    const k = qx * dx + qy * dy + qz * dz;
    if (k < 0 || k > len) continue;
    const ex = qx - dx * k, ey = qy - dy * k, ez = qz - dz * k;
    if (ex * ex + ey * ey + ez * ez > r * r) continue;
    S.credit(i, byPlayer);
    n++;
    const sp = 18 + Math.random() * 14;
    const hl = Math.sqrt(ex * ex + ez * ez) || 1;
    const vx = dx * sp + (ex / hl) * 6, vz = dz * sp + (ez / hl) * 6, vy = 5 + Math.random() * 6;
    A.soot[i] = Math.max(A.soot[i], 0.85);
    if (rag > 0 && launch(S, i, vx, vy, vz, 'hero')) rag--;
    else A.fly(i, vx, vy, vz);
  }
  if (n > 0) S.hitSound(_v.set(sx, sy, sz), n);
}

/** A bullet: the soldier nearest the point drops. */
function bullet(S: ClashSystem, x: number, y: number, z: number, radius: number, byPlayer: boolean): void {
  const A = S.A!, F = S.F;
  const c = F.cell(x, z);
  if (c < 0) return;
  const R = radius + 0.8;
  const ci = F.cellI(x), cj = F.cellJ(z);
  let best = -1, bd = R * R;
  for (let dj = -1; dj <= 1; dj++) {
    const jj = cj + dj;
    if (jj < 0 || jj >= F.gm) continue;
    for (let di = -1; di <= 1; di++) {
      const ii = ci + di;
      if (ii < 0 || ii >= F.gn) continue;
      let i = F.head[jj * F.gn + ii];
      while (i >= 0) {
        const dx = A.x[i] - x, dz = A.z[i] - z, dy = A.y[i] + 1 - y;
        const d = dx * dx + dz * dz + dy * dy * 0.3;
        if (d < bd) {
          bd = d;
          best = i;
        }
        i = A.next[i];
      }
    }
  }
  if (best < 0) return;
  S.credit(best, byPlayer);
  A.fall(best, S.t, CLASH.bodyFade, 0.8, A.x[best] - x, A.z[best] - z);
}

/** Every D01 hit in the field. */
export function onDamage(S: ClashSystem, inp: Readonly<DamageInput>): void {
  const A = S.A;
  if (!A || A.top === 0) return;
  const p = inp.position;
  const F = S.F;
  // outside the battle's box: nothing to do
  if (F.cell(p.x, p.z) < 0 && F.cell(p.x + inp.radius, p.z) < 0 && F.cell(p.x - inp.radius, p.z) < 0) return;
  const src = inp.source ?? '';
  const byPlayer = !src.startsWith('clash.') && src !== 'tide';
  const kind = inp.kind;
  if (kind === 'beam' && inp.dir) {
    beam(S, p.x, p.y, p.z, inp.dir.x, inp.dir.y, inp.dir.z, inp.length ?? 60, inp.radius, byPlayer);
    return;
  }
  if (kind === 'bullet') {
    bullet(S, p.x, p.y, p.z, inp.radius, byPlayer);
    return;
  }
  if (kind === 'flood') return;
  // dedupe a D01 blast and its legacy echo
  if (S.t - S.lastBlastT < 0.05 && (p.x - S.lastBlastX) ** 2 + (p.z - S.lastBlastZ) ** 2 < 4) return;
  S.lastBlastT = S.t;
  S.lastBlastX = p.x;
  S.lastBlastZ = p.z;
  const R = Math.min(400, inp.radius * (kind === 'explosion' ? 1.6 : 1.25));
  const soot = kind === 'explosion' || kind === 'fire' || kind === 'lava' ? 1 : kind === 'electric' ? 0.6 : 0;
  radial(S, p.x, p.y, p.z, R, inp.impulse ?? 10, kind, byPlayer, soot);
}

/** An F02 shock front: everyone within its reach is knocked flat, the ring of the hero's landing like petals. */
export function onShock(S: ClashSystem, pos: THREE.Vector3, reach: number): void {
  const A = S.A;
  if (!A || A.top === 0 || !(reach > 0)) return;
  const R = Math.min(300, reach), R2 = R * R;
  for (let i = 0; i < A.top; i++) {
    const s = A.st[i];
    if (s !== ST.form && s !== ST.fight && s !== ST.hunt && s !== ST.shoot && s !== ST.cheer) continue;
    const dx = A.x[i] - pos.x, dz = A.z[i] - pos.z;
    const d2 = dx * dx + dz * dz;
    if (d2 > R2) continue;
    knock(S, i, dx, dz, 1.2 + Math.sqrt(d2) / R + Math.random());
  }
}
