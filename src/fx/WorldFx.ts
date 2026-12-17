import * as THREE from 'three';
import { CONFIG } from '../config';
import { CELL, RAMP } from './textures';
import type { DebrisOpts } from './GpuDebris';
import { type FxKit, count, pick, randDir, rnd, rndS } from './kit';
import { len2 } from '../npc/nogc';

/**
 * One-shot world effects for planes / crashes / water (SPEC-PART2 §7, §8, §11, §12). All momentum-aware: they take
 * the source velocity and particles drag toward the wind. Sizes come from the caller's size/radius parameter.
 */

const _d = new THREE.Vector3();
const _p = new THREE.Vector3();

/** Water impact: plume (height ~ speed²), crown of droplets, mist, splash ring + foam patch. */
export function splash(kit: FxKit, pos: THREE.Vector3, vel: THREE.Vector3, size: number, waterY: number): void {
  const { s, wind } = kit;
  const g = kit.gravity;
  const now = kit.time;
  const S = Math.max(0.3, size);
  const sc = S / 4;
  const speed = vel.length();
  const h = Math.min(90, Math.max(1.2, (speed * speed) / 70)) * Math.min(2.5, Math.max(0.35, Math.sqrt(sc)));
  const vUp = Math.sqrt(2 * Math.abs(g) * h);
  const cs = kit.q * Math.pow(Math.max(0.25, sc), 0.55) * Math.min(2, 0.6 + speed / 60);
  const cap = Math.floor(kit.main.capacity * 0.25);
  const hx = vel.x * 0.25;
  const hz = vel.z * 0.25;
  const air = Math.max(1, vUp * 2 / Math.abs(g));

  // plume: tall column of spray (water sheets + droplets)
  const nPlume = count(46, cs, cap);
  for (let i = 0; i < nPlume; i++) {
    randDir(_d);
    s.reset();
    s.x = pos.x + _d.x * 0.25 * S;
    s.y = waterY + 0.1;
    s.z = pos.z + _d.z * 0.25 * S;
    const up = vUp * rnd(0.45, 1.0);
    s.vx = hx + _d.x * vUp * 0.18;
    s.vy = up;
    s.vz = hz + _d.z * vUp * 0.18;
    s.air(0.45, wind, g);
    s.floor = waterY - 0.2;
    s.life = air * rnd(0.75, 1.05) + 0.4;
    s.size0 = rnd(0.25, 0.4) * S;
    s.size1 = rnd(1.0, 1.7) * S;
    s.rot = rnd(0, 6.28);
    s.spin = rndS() * 0.6;
    s.turb = 0.05 * S;
    s.cell = pick(CELL.WISP, CELL.DUST);
    s.ramp = RAMP.WATER;
    kit.main.emit(s, now);
  }
  // crown: droplets thrown out in a ring
  const nCrown = count(40, cs, cap);
  for (let i = 0; i < nCrown; i++) {
    const a = (i / Math.max(1, nCrown)) * 6.283 + rnd(-0.1, 0.1);
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    s.reset();
    s.x = pos.x + ca * 0.45 * S;
    s.y = waterY + 0.1;
    s.z = pos.z + sa * 0.45 * S;
    const out = vUp * rnd(0.25, 0.5);
    s.vx = hx + ca * out;
    s.vy = vUp * rnd(0.3, 0.65);
    s.vz = hz + sa * out;
    s.air(0.3, wind, g);
    s.floor = waterY - 0.1;
    s.life = air * 0.6 + 0.3;
    s.size0 = s.size1 = rnd(0.12, 0.3) * Math.sqrt(S);
    s.rot = rnd(0, 6.28);
    s.cell = CELL.DROP;
    s.ramp = RAMP.WATER;
    kit.main.emit(s, now);
  }
  // low rolling mist
  const nMist = count(10, cs, cap);
  for (let i = 0; i < nMist; i++) {
    randDir(_d);
    s.reset();
    s.x = pos.x + _d.x * 0.5 * S;
    s.y = waterY + 0.3 * S;
    s.z = pos.z + _d.z * 0.5 * S;
    s.vx = hx * 0.6 + _d.x * 0.6 * S;
    s.vy = rnd(0.2, 0.8) * Math.sqrt(S);
    s.vz = hz * 0.6 + _d.z * 0.6 * S;
    s.air(1.2, wind, 0.1);
    s.floor = waterY;
    s.life = rnd(2.5, 4.5) * Math.pow(Math.max(1, sc), 0.3);
    s.size0 = 0.6 * S;
    s.size1 = rnd(2.2, 3.2) * S;
    s.delay = rnd(0.05, 0.3);
    s.rot = rnd(0, 6.28);
    s.spin = rndS() * 0.2;
    s.cell = pick(CELL.SMOKE_A, CELL.WISP);
    s.ramp = RAMP.MIST;
    kit.main.emit(s, now);
  }
  // expanding splash ring + lingering foam patch on the surface
  s.reset();
  s.x = pos.x;
  s.y = waterY + 0.06;
  s.z = pos.z;
  s.floor = waterY + 0.06;
  s.stretch = -1;
  s.cell = CELL.RING;
  s.ramp = RAMP.FOAM;
  s.size0 = 0.6 * S;
  s.size1 = 5 * S * Math.min(2, 0.6 + speed / 50);
  s.life = 2.2;
  s.rot = rnd(0, 6.28);
  kit.main.emit(s, now);
  foam(kit, pos.x, waterY, pos.z, 2.2 * S, CONFIG.fx.water.foamLife);
}

/**
 * F09 · a water WALL: something long slams into the sea (a ship belly-flop, a jumbo's wings digging in). Spray
 * curtains rise on both sides of the line `center ± axis × halfLen` (axis = unit, horizontal; halfLen 0 = a ring of
 * radius halfWidth), `height` m tall, flung outward, hang and fall back as droplets + rolling mist; splash rings and
 * foam along the footprint. vel = the impactor's velocity (the wall leans with it). H05 ships use it first.
 */
export function waterWall(
  kit: FxKit, center: THREE.Vector3, axis: THREE.Vector3, halfLen: number, halfWidth: number, vel: THREE.Vector3, height: number, waterY: number,
): void {
  const { s, wind } = kit;
  const g = kit.gravity;
  const now = kit.time;
  const h = Math.min(160, Math.max(6, height));
  const vUp = Math.sqrt(2 * Math.abs(g) * h * 1.25);
  const air = Math.max(1.5, (vUp * 2) / Math.abs(g));
  const ring = halfLen < 0.5;
  const perim = ring ? 6.283 * halfWidth : 4 * halfLen + 2 * halfWidth;
  const cs = kit.q * Math.min(3.5, 0.5 + perim / 120);
  const cap = Math.floor(kit.main.capacity * 0.3);
  const ax = ring ? 1 : axis.x, az = ring ? 0 : axis.z;
  // perpendicular (horizontal) of the axis
  const px = -az, pz = ax;
  const hx = vel.x * 0.18, hz = vel.z * 0.18;
  const S = Math.min(4, 0.8 + h / 40);
  const sheet = (out: number, t: number, side: number, upK: number) => {
    // a point on the footprint edge and its outward direction
    let x: number, z: number, ox: number, oz: number;
    if (ring) {
      const a = t * 6.283;
      ox = Math.cos(a);
      oz = Math.sin(a);
      x = center.x + ox * halfWidth;
      z = center.z + oz * halfWidth;
    } else {
      const along = (t * 2 - 1) * halfLen;
      // the ends curl round: outward blends toward the axis near the bow / stern
      const endK = Math.max(0, Math.abs(along) / Math.max(1, halfLen) - 0.8) * 5;
      ox = px * side * (1 - endK * 0.6) + ax * Math.sign(along) * endK * 0.6;
      oz = pz * side * (1 - endK * 0.6) + az * Math.sign(along) * endK * 0.6;
      const ol = Math.sqrt(ox * ox + oz * oz) || 1;
      ox /= ol;
      oz /= ol;
      x = center.x + ax * along + px * side * halfWidth;
      z = center.z + az * along + pz * side * halfWidth;
    }
    s.reset();
    s.x = x + ox * rnd(0, 2);
    s.y = waterY + 0.2;
    s.z = z + oz * rnd(0, 2);
    s.vx = hx + ox * vUp * out;
    s.vy = vUp * upK;
    s.vz = hz + oz * vUp * out;
    return s;
  };
  // the curtain: tall sheets
  const nWall = count(90, cs, cap);
  for (let i = 0; i < nWall; i++) {
    sheet(rnd(0.12, 0.32), Math.random(), i & 1 ? 1 : -1, rnd(0.55, 1.0));
    s.air(0.35, wind, g);
    s.floor = waterY - 0.3;
    s.life = air * rnd(0.8, 1.05) + 0.6;
    s.delay = rnd(0, 0.12);
    s.size0 = rnd(1.2, 2.2) * S;
    s.size1 = rnd(5, 9) * S;
    s.rot = rnd(0, 6.28);
    s.spin = rndS() * 0.4;
    s.turb = 0.08 * S;
    s.cell = pick(CELL.WISP, CELL.DUST);
    s.ramp = RAMP.WATER;
    kit.main.emit(s, now);
  }
  // droplets thrown far out of the curtain
  const nDrop = count(70, cs, cap);
  for (let i = 0; i < nDrop; i++) {
    sheet(rnd(0.3, 0.65), Math.random(), i & 1 ? 1 : -1, rnd(0.35, 0.8));
    s.air(0.2, wind, g);
    s.floor = waterY - 0.1;
    s.life = air * 0.8 + 0.5;
    s.delay = rnd(0, 0.2);
    s.size0 = s.size1 = rnd(0.25, 0.6) * Math.sqrt(S);
    s.rot = rnd(0, 6.28);
    s.cell = CELL.DROP;
    s.ramp = RAMP.WATER;
    kit.main.emit(s, now);
  }
  // the mist the falling curtain leaves on the water (rolls out, lingers)
  const nMist = count(26, cs, cap);
  for (let i = 0; i < nMist; i++) {
    sheet(rnd(0.05, 0.14), Math.random(), i & 1 ? 1 : -1, rnd(0.04, 0.12));
    s.y = waterY + rnd(1, 4) * S;
    s.air(0.9, wind, 0.15);
    s.floor = waterY;
    s.life = rnd(5, 8);
    s.delay = rnd(0.8, 2.2);
    s.size0 = 2.5 * S;
    s.size1 = rnd(9, 15) * S;
    s.rot = rnd(0, 6.28);
    s.spin = rndS() * 0.15;
    s.cell = pick(CELL.SMOKE_A, CELL.WISP);
    s.ramp = RAMP.MIST;
    kit.main.emit(s, now);
  }
  // splash rings racing out + foam on the footprint
  const nRing = ring ? 3 : Math.min(8, 2 + Math.round(halfLen / 40));
  for (let i = 0; i < nRing; i++) {
    const t = nRing > 1 ? i / (nRing - 1) : 0.5;
    const along = ring ? 0 : (t * 2 - 1) * halfLen * 0.85;
    s.reset();
    s.x = center.x + ax * along;
    s.y = waterY + 0.06;
    s.z = center.z + az * along;
    s.floor = waterY + 0.06;
    s.stretch = -1;
    s.cell = CELL.RING;
    s.ramp = RAMP.FOAM;
    s.size0 = halfWidth * 0.8 + 2;
    s.size1 = halfWidth * 3 + h * 1.6;
    s.life = rnd(2.4, 3.4);
    s.delay = ring ? i * 0.35 : rnd(0, 0.25);
    s.rot = rnd(0, 6.28);
    kit.main.emit(s, now);
    foam(kit, s.x, waterY, s.z, halfWidth * 1.6 + 6, CONFIG.fx.water.foamLife * 1.5);
  }
}

export function foam(kit: FxKit, x: number, y: number, z: number, size: number, life: number): void {
  const { s } = kit;
  s.reset();
  s.x = x;
  s.y = y + 0.05;
  s.z = z;
  s.floor = y + 0.05;
  s.stretch = -1;
  s.cell = CELL.DUST;
  s.ramp = RAMP.FOAM;
  s.size0 = size * 0.7;
  s.size1 = size * 1.25;
  s.life = life;
  s.rot = rnd(0, 6.28);
  s.tint(1, 1, 1, 0.9);
  kit.decals.emit(s, kit.time);
}

/** Continuous spray sheet thrown sideways/back by a skimming object (call per frame). */
export function spraySheet(kit: FxKit, pos: THREE.Vector3, vel: THREE.Vector3, intensity: number, acc: { v: number }): void {
  const { s, wind } = kit;
  const g = kit.gravity;
  const k = Math.min(3, Math.max(0, intensity));
  acc.v += CONFIG.fx.water.sheetRate * k * kit.q * kit.dt;
  let n = Math.min(40, Math.floor(acc.v));
  acc.v -= n;
  if (n <= 0) return;
  const hs = len2(vel.x, vel.z) || 1;
  const fx = vel.x / hs;
  const fz = vel.z / hs;
  while (n-- > 0) {
    const side = Math.random() < 0.5 ? -1 : 1;
    const out = rnd(3, 9) * (0.4 + 0.6 * k);
    s.reset().pos(pos);
    s.x += rndS() * 0.5;
    s.z += rndS() * 0.5;
    s.delay = -Math.random() * kit.dt;
    s.vx = vel.x * 0.35 + -fz * side * out;
    s.vy = rnd(2.5, 7) * (0.4 + 0.6 * k);
    s.vz = vel.z * 0.35 + fx * side * out;
    s.air(0.7, wind, g);
    s.floor = pos.y - 0.2;
    s.life = rnd(0.7, 1.3);
    s.size0 = rnd(0.25, 0.45);
    s.size1 = rnd(1.2, 2.2) * (0.6 + 0.4 * k);
    s.rot = rnd(0, 6.28);
    s.spin = rndS();
    s.cell = Math.random() < 0.35 ? CELL.DROP : CELL.WISP;
    s.ramp = RAMP.WATER;
    kit.main.emit(s, kit.time);
  }
}

export function steam(kit: FxKit, pos: THREE.Vector3, size: number): void {
  const { s, wind } = kit;
  const S = Math.max(0.3, size);
  const n = Math.max(1, count(10, kit.q * Math.pow(S, 0.5), 80));
  for (let i = 0; i < n; i++) {
    s.reset().pos(pos);
    s.x += rndS() * 0.5 * S;
    s.z += rndS() * 0.5 * S;
    s.vx = rndS() * 0.6;
    s.vy = rnd(1.8, 3.6) * Math.sqrt(S);
    s.vz = rndS() * 0.6;
    s.air(0.8, wind, 1.4 * Math.sqrt(S));
    s.life = rnd(2, 3.5);
    s.delay = rnd(0, 0.4);
    s.size0 = 0.4 * S;
    s.size1 = rnd(2.2, 3.2) * S;
    s.rot = rnd(0, 6.28);
    s.spin = rndS() * 0.4;
    s.turb = 0.3 * S;
    s.cell = pick(CELL.SMOKE_A, CELL.SMOKE_B);
    s.ramp = RAMP.STEAM;
    kit.main.emit(s, kit.time);
  }
}

/** Bubbles breaking the surface over a sinking piece. */
export function bubbles(kit: FxKit, pos: THREE.Vector3, size: number, waterY: number): void {
  const { s } = kit;
  const S = Math.max(0.2, size);
  const n = Math.max(1, count(5, kit.q * Math.sqrt(S), 30));
  for (let i = 0; i < n; i++) {
    const r = Math.sqrt(Math.random()) * 0.6 * S;
    const a = Math.random() * 6.283;
    s.reset();
    s.x = pos.x + Math.cos(a) * r;
    s.y = waterY + 0.02;
    s.z = pos.z + Math.sin(a) * r;
    s.vy = rnd(0.1, 0.35);
    s.life = rnd(0.35, 0.9);
    s.delay = rnd(0, 0.5);
    s.size0 = rnd(0.08, 0.2) * Math.sqrt(S);
    s.size1 = s.size0 * 1.5;
    s.cell = CELL.DROP;
    s.ramp = RAMP.FOAM;
    kit.main.emit(s, kit.time);
    if (i % 2 === 0) {
      s.vy = 0;
      s.y = waterY + 0.04;
      s.floor = waterY + 0.04;
      s.stretch = -1;
      s.cell = CELL.RING;
      s.size0 = 0.1 * Math.sqrt(S);
      s.size1 = 0.8 * Math.sqrt(S);
      s.life = rnd(0.6, 1.0);
      kit.main.emit(s, kit.time);
    }
  }
}

/** White depressurization mist puff carried by the airflow. */
export function mist(kit: FxKit, pos: THREE.Vector3, vel: THREE.Vector3, size: number): void {
  const { s, wind } = kit;
  const S = Math.max(0.3, size);
  const n = Math.max(2, count(14, kit.q * Math.pow(S, 0.5), 80));
  for (let i = 0; i < n; i++) {
    randDir(_d);
    s.reset().pos(pos);
    s.vx = vel.x * 0.8 + _d.x * 2.5 * S;
    s.vy = vel.y * 0.8 + _d.y * 2.5 * S;
    s.vz = vel.z * 0.8 + _d.z * 2.5 * S;
    s.air(2.2, wind, 0);
    s.life = rnd(1.0, 1.9);
    s.size0 = 0.3 * S;
    s.size1 = rnd(2.0, 3.0) * S;
    s.rot = rnd(0, 6.28);
    s.spin = rndS() * 0.8;
    s.turb = 0.15 * S;
    s.cell = pick(CELL.WISP, CELL.SMOKE_B);
    s.ramp = RAMP.MIST;
    kit.main.emit(s, kit.time);
  }
}

const DEBRIS_TINT: Record<string, number[]> = {
  metal: [0.58, 0.6, 0.64],
  panel: [0.88, 0.88, 0.9],
  paper: [0.96, 0.95, 0.9],
  cushion: [0.32, 0.4, 0.62],
};

const _gpuDeb: DebrisOpts = { position: new THREE.Vector3(), count: 0, speed: 0, spread: 1, size: 0.3, kind: 'metal' };

/** Small non-colliding fragments inheriting the source velocity (fan blades, cowling, panels, paper, cushions). */
export function debrisBurst(
  kit: FxKit,
  o: { position: THREE.Vector3; velocity: THREE.Vector3; count: number; size: number; kind?: 'metal' | 'panel' | 'paper' | 'cushion' },
): void {
  const { s, wind } = kit;
  const kind = o.kind ?? 'metal';
  const tint = DEBRIS_TINT[kind] ?? DEBRIS_TINT.metal;
  const S = Math.max(0.05, o.size);
  const paper = kind === 'paper';
  const floor = kit.ground(o.position.x, o.position.z);
  const nearGround = o.position.y - floor < 60;
  const n = Math.max(1, count(o.count, Math.max(0.5, kit.q), 300));
  const v = o.velocity;
  // Z06: metal / panel bits are real GPU mesh fragments (tumble, bounce twice, settle) when available
  const gd = kit.gpuDebris;
  if (gd && (kind === 'metal' || kind === 'panel')) {
    _gpuDeb.position = o.position;
    _gpuDeb.velocity = v;
    _gpuDeb.count = n;
    _gpuDeb.speed = 9 * Math.min(3, 0.6 + Math.sqrt(S));
    _gpuDeb.size = S * 1.3;
    _gpuDeb.color = kind === 'panel' ? '#e0e0e6' : undefined;
    _gpuDeb.floorY = nearGround ? floor : undefined;
    gd.emit(_gpuDeb, kit.time);
    return;
  }
  for (let i = 0; i < n; i++) {
    randDir(_d);
    const kick = rnd(3, 12) * (paper ? 0.6 : 1) * Math.min(3, 0.6 + Math.sqrt(S));
    s.reset().pos(o.position);
    s.vx = v.x + _d.x * kick;
    s.vy = v.y + _d.y * kick + 2;
    s.vz = v.z + _d.z * kick;
    if (paper) {
      s.air(2.4, wind, kit.gravity * 0.3);
      s.turb = 0.9;
      s.life = rnd(6, 10);
      s.spin = rndS() * 9;
    } else {
      s.air(kind === 'cushion' ? 0.9 : 0.15, wind, kit.gravity);
      s.life = rnd(3, 6);
      s.spin = rndS() * 15;
    }
    s.floor = nearGround ? floor + 0.04 : -1e5;
    s.size0 = s.size1 = S * rnd(0.5, 1.2);
    s.rot = rnd(0, 6.28);
    s.cell = paper ? CELL.LEAF : kind === 'panel' ? pick(CELL.CHIP, CELL.SHARD) : kind === 'cushion' ? CELL.CHIP : pick(CELL.SHARD, CELL.CHIP);
    s.ramp = RAMP.SOLID;
    const sh = rnd(0.75, 1.1);
    s.tint(tint[0] * sh, tint[1] * sh, tint[2] * sh, 1);
    kit.main.emit(s, kit.time);
  }
}

/** Scorch decal on any surface (facades): oriented by the normal. */
export function scorch(kit: FxKit, pos: THREE.Vector3, normal: THREE.Vector3, size: number): void {
  const { s } = kit;
  _p.copy(normal);
  if (_p.lengthSq() < 1e-4) _p.set(0, 1, 0);
  _p.normalize();
  s.reset();
  s.x = pos.x + _p.x * 0.06;
  s.y = pos.y + _p.y * 0.06;
  s.z = pos.z + _p.z * 0.06;
  s.vx = _p.x;
  s.vy = _p.y;
  s.vz = _p.z;
  s.stretch = -2;
  s.cell = CELL.SCORCH;
  s.ramp = RAMP.SCORCH;
  s.size0 = s.size1 = Math.max(0.3, size) * rnd(0.9, 1.1);
  s.life = CONFIG.fx.explosion.scorchLife * 1.5;
  s.rot = rnd(0, 6.28);
  s.tint(0.05, 0.045, 0.04, 0.9);
  kit.decals.emit(s, kit.time);
}

// ═══════════════════════════════ F09 · huge water impacts ═══════════════════════════════

/**
 * F09 · spray CURTAIN: a crescent of tall water sheets thrown ahead of the impact (perpendicular to its travel, arc
 * `arc` m long, ±70° round the horizontal velocity; a vertical hit makes a full ring). The sheets shoot up, HANG
 * (heavy drag, weak gravity: ~hangS s near the top), then the curtain falls back as rain + droplets + rolling mist.
 */
export function curtain(kit: FxKit, pos: THREE.Vector3, vel: THREE.Vector3, arc: number, height: number, waterY: number, hangS: number): void {
  const { s, wind } = kit;
  const g = kit.gravity;
  const now = kit.time;
  const H = Math.min(220, Math.max(5, height));
  const hs = len2(vel.x, vel.z);
  const sp = vel.length();
  // a steep hit throws a ring, a skimming one a crescent ahead of it
  const ring = hs < 0.35 * sp || hs < 3;
  const fx = ring ? 1 : vel.x / hs;
  const fz = ring ? 0 : vel.z / hs;
  const span = ring ? Math.PI : 1.22; // half angle
  const rc = Math.max(2, arc / (2 * span));
  const cs = kit.q * Math.min(3.2, 0.45 + arc / 60);
  const cap = Math.floor(kit.main.capacity * 0.22);
  const S = Math.min(5, 0.7 + H / 30);
  const k = 1.15; // drag: the sheets stop near v0 / k
  const hang = Math.max(0.6, hangS);
  const hx = vel.x * 0.12, hz = vel.z * 0.12;
  const nSheet = count(110, cs, cap);
  for (let i = 0; i < nSheet; i++) {
    const phi = (Math.random() * 2 - 1) * span;
    const c = Math.cos(phi), sn = Math.sin(phi);
    const ox = fx * c - fz * sn;
    const oz = fz * c + fx * sn;
    // the middle of the crescent stands tallest
    const tall = ring ? rnd(0.7, 1.0) : (0.55 + 0.45 * Math.cos(phi * 1.1)) * rnd(0.8, 1.0);
    const r = rc * rnd(0.8, 1.12);
    s.reset();
    s.x = pos.x + ox * r;
    s.y = waterY + 0.3;
    s.z = pos.z + oz * r;
    const up = H * tall * k * 1.08;
    s.vx = hx + ox * up * 0.16;
    s.vy = up;
    s.vz = hz + oz * up * 0.16;
    s.air(k, wind, g * 0.22);
    s.floor = waterY - 0.3;
    s.life = hang + rnd(1.3, 2.2);
    s.delay = rnd(0, 0.15);
    s.size0 = rnd(1.5, 2.5) * S;
    s.size1 = rnd(6, 10) * S;
    s.rot = rnd(0, 6.28);
    s.spin = rndS() * 0.25;
    s.turb = 0.1 * S;
    s.cell = pick(CELL.WISP, CELL.DUST);
    s.ramp = RAMP.WATER;
    kit.main.emit(s, now);
  }
  // the curtain lets go: rain falling out of it over the arc
  const nRain = count(120, cs, cap);
  for (let i = 0; i < nRain; i++) {
    const phi = (Math.random() * 2 - 1) * span;
    const c = Math.cos(phi), sn = Math.sin(phi);
    const ox = fx * c - fz * sn;
    const oz = fz * c + fx * sn;
    const r = rc * rnd(0.85, 1.3);
    const top = H * rnd(0.35, 0.95) * (ring ? 1 : 0.6 + 0.4 * Math.cos(phi));
    s.reset();
    s.x = pos.x + ox * r;
    s.y = waterY + top;
    s.z = pos.z + oz * r;
    s.vx = ox * rnd(1, 4);
    s.vy = rnd(-3, 0);
    s.vz = oz * rnd(1, 4);
    s.air(0.12, wind, g);
    s.floor = waterY - 0.1;
    s.delay = hang * rnd(0.75, 1.25);
    s.life = Math.sqrt((2 * top) / Math.abs(g)) * 1.15 + 0.4;
    s.size0 = s.size1 = rnd(0.25, 0.6) * Math.sqrt(S);
    s.stretch = 0.03;
    s.rot = rnd(0, 6.28);
    s.cell = CELL.DROP;
    s.ramp = RAMP.WATER;
    kit.main.emit(s, now);
  }
  // mist rolling out from the foot when it comes down
  const nMist = count(30, cs, cap);
  for (let i = 0; i < nMist; i++) {
    const phi = (Math.random() * 2 - 1) * span;
    const c = Math.cos(phi), sn = Math.sin(phi);
    const ox = fx * c - fz * sn;
    const oz = fz * c + fx * sn;
    s.reset();
    s.x = pos.x + ox * rc;
    s.y = waterY + rnd(1, 5) * S;
    s.z = pos.z + oz * rc;
    s.vx = ox * rnd(3, 9) * S * 0.5;
    s.vy = rnd(0.2, 1);
    s.vz = oz * rnd(3, 9) * S * 0.5;
    s.air(0.8, wind, 0.1);
    s.floor = waterY;
    s.delay = hang + rnd(0.2, 1.2);
    s.life = rnd(5, 8);
    s.size0 = 3 * S;
    s.size1 = rnd(10, 16) * S;
    s.rot = rnd(0, 6.28);
    s.spin = rndS() * 0.12;
    s.cell = pick(CELL.SMOKE_A, CELL.WISP);
    s.ramp = RAMP.MIST;
    kit.main.emit(s, now);
  }
  // foam where the curtain stood
  foam(kit, pos.x + fx * rc * (ring ? 0 : 0.6), waterY, pos.z + fz * rc * (ring ? 0 : 0.6), rc * (ring ? 2.4 : 1.6) + 6, CONFIG.fx.water.foamLife * 1.6);
}

/**
 * F09 · cataclysm COLUMN: a shaft of water `height` m tall (300–900) rising out of the impact, collapsing into a base
 * surge of mist that rolls out over the sea.
 */
export function column(kit: FxKit, pos: THREE.Vector3, height: number, width: number, waterY: number, n0: number): void {
  const { s, wind } = kit;
  const g = kit.gravity;
  const now = kit.time;
  const H = Math.max(20, height);
  const W = Math.max(5, width);
  const cap = Math.floor(kit.main.capacity * 0.3);
  const vTop = Math.sqrt(2 * Math.abs(g) * H);
  const n = count(n0, kit.q, cap);
  for (let i = 0; i < n; i++) {
    const f = Math.pow(Math.random(), 0.7); // more of them high up: the shaft reads as one wall
    const a = Math.random() * 6.283;
    const rr = W * (0.15 + 0.35 * Math.sqrt(Math.random())) * (0.6 + 0.6 * f);
    s.reset();
    s.x = pos.x + Math.cos(a) * rr;
    s.y = waterY + 1;
    s.z = pos.z + Math.sin(a) * rr;
    const up = vTop * Math.sqrt(f) * rnd(0.92, 1.04);
    s.vx = Math.cos(a) * up * 0.035;
    s.vy = up;
    s.vz = Math.sin(a) * up * 0.035;
    s.air(0.02, wind, g);
    s.floor = waterY - 1;
    s.life = (2 * up) / Math.abs(g) * rnd(0.85, 1.0) + 0.5;
    s.delay = rnd(0, 0.35);
    s.size0 = W * rnd(0.12, 0.22);
    s.size1 = W * rnd(0.45, 0.8) * (0.6 + 0.6 * f);
    s.rot = rnd(0, 6.28);
    s.spin = rndS() * 0.2;
    s.turb = 0.15 * W * 0.1;
    s.cell = pick(CELL.BILLOW, CELL.WISP);
    s.ramp = i % 3 === 0 ? RAMP.MIST : RAMP.WATER;
    kit.main.emit(s, now);
  }
  // base surge: when the column comes down, a wall of mist rolls out over the water
  const tFall = (2 * vTop) / Math.abs(g) * 0.55;
  const nSurge = count(Math.round(n0 * 0.3), kit.q, cap);
  for (let i = 0; i < nSurge; i++) {
    const a = (i / Math.max(1, nSurge)) * 6.283 + rnd(-0.08, 0.08);
    const ca = Math.cos(a), sa = Math.sin(a);
    s.reset();
    s.x = pos.x + ca * W * 0.6;
    s.y = waterY + rnd(3, 12) * (W / 40);
    s.z = pos.z + sa * W * 0.6;
    const out = rnd(45, 80) * Math.min(1.6, Math.sqrt(H / 400));
    s.vx = ca * out;
    s.vy = rnd(0.5, 3);
    s.vz = sa * out;
    s.air(0.35, wind, 0.4);
    s.floor = waterY;
    s.delay = tFall * rnd(0.85, 1.1);
    s.life = rnd(8, 12);
    s.size0 = W * 0.35;
    s.size1 = W * rnd(1.1, 1.7);
    s.rot = rnd(0, 6.28);
    s.spin = rndS() * 0.1;
    s.cell = pick(CELL.BILLOW, CELL.SMOKE_A);
    s.ramp = RAMP.MIST;
    kit.main.emit(s, now);
  }
}

/** F09 · cataclysm DOME: a hemisphere of spray rising to `radius` m round the impact, hanging, then raining down. */
export function dome(kit: FxKit, pos: THREE.Vector3, radius: number, waterY: number, n0: number, mist: boolean): void {
  const { s, wind } = kit;
  const g = kit.gravity;
  const now = kit.time;
  const Rd = Math.max(20, radius);
  const cap = Math.floor(kit.main.capacity * 0.3);
  const k = 0.9;
  const n = count(n0, kit.q, cap);
  for (let i = 0; i < n; i++) {
    // directions over the upper hemisphere, denser near the waterline (the skirt reads best)
    const a = Math.random() * 6.283;
    const el = Math.asin(Math.pow(Math.random(), 1.4)) * 0.95 + 0.06;
    const ce = Math.cos(el), se = Math.sin(el);
    const dx = Math.cos(a) * ce, dy = se, dz = Math.sin(a) * ce;
    const v0 = Rd * k * rnd(0.92, 1.08);
    s.reset();
    s.x = pos.x + dx * Rd * 0.05;
    s.y = waterY + 1 + dy * Rd * 0.05;
    s.z = pos.z + dz * Rd * 0.05;
    s.vx = dx * v0;
    s.vy = dy * v0;
    s.vz = dz * v0;
    s.air(k, wind, g * 0.08);
    s.floor = waterY - 0.5;
    s.life = rnd(4, 6.5);
    s.delay = rnd(0, 0.2);
    s.size0 = Rd * 0.05;
    s.size1 = Rd * rnd(0.16, 0.26);
    s.rot = rnd(0, 6.28);
    s.spin = rndS() * 0.15;
    s.turb = Rd * 0.01;
    s.cell = pick(CELL.WISP, CELL.BILLOW);
    s.ramp = RAMP.WATER;
    kit.main.emit(s, now);
  }
  // the dome comes down as rain from its shell
  const nRain = count(Math.round(n0 * 0.8), kit.q, cap);
  for (let i = 0; i < nRain; i++) {
    const a = Math.random() * 6.283;
    const el = Math.asin(Math.random()) * 0.9 + 0.08;
    const top = Math.sin(el) * Rd;
    s.reset();
    s.x = pos.x + Math.cos(a) * Math.cos(el) * Rd;
    s.y = waterY + top;
    s.z = pos.z + Math.sin(a) * Math.cos(el) * Rd;
    s.vx = Math.cos(a) * rnd(2, 8);
    s.vy = rnd(-4, 0);
    s.vz = Math.sin(a) * rnd(2, 8);
    s.air(0.06, wind, g);
    s.floor = waterY - 0.2;
    s.delay = rnd(1.6, 3.2);
    s.life = Math.sqrt((2 * Math.max(1, top)) / Math.abs(g)) * 1.1 + 0.5;
    s.size0 = s.size1 = rnd(0.8, 2.2) * Math.min(3, Rd / 120);
    s.stretch = 0.05;
    s.rot = rnd(0, 6.28);
    s.cell = CELL.DROP;
    s.ramp = RAMP.WATER;
    kit.main.emit(s, now);
  }
  if (!mist) return;
  // a soft mist veil left hanging where the shell was (High only)
  const nMist = count(Math.round(n0 * 0.25), kit.q, cap);
  for (let i = 0; i < nMist; i++) {
    const a = Math.random() * 6.283;
    const el = Math.random() * 1.2;
    s.reset();
    s.x = pos.x + Math.cos(a) * Math.cos(el) * Rd * 0.9;
    s.y = waterY + Math.sin(el) * Rd * 0.7 + 4;
    s.z = pos.z + Math.sin(a) * Math.cos(el) * Rd * 0.9;
    s.vx = Math.cos(a) * rnd(2, 6);
    s.vy = rnd(-1, 1);
    s.vz = Math.sin(a) * rnd(2, 6);
    s.air(0.5, wind, -0.3);
    s.floor = waterY;
    s.delay = rnd(1.2, 2.6);
    s.life = rnd(9, 14);
    s.size0 = Rd * 0.12;
    s.size1 = Rd * rnd(0.35, 0.5);
    s.rot = rnd(0, 6.28);
    s.spin = rndS() * 0.08;
    s.cell = pick(CELL.SMOKE_A, CELL.WISP);
    s.ramp = RAMP.MIST;
    kit.main.emit(s, now);
  }
}

/** F09 · a tall steam column (hot impactor in water): billows rising for seconds, drifting with the wind. */
export function steamColumn(kit: FxKit, pos: THREE.Vector3, height: number, width: number, waterY: number, n0: number): void {
  const { s, wind } = kit;
  const now = kit.time;
  const H = Math.max(10, height);
  const W = Math.max(3, width);
  const cap = Math.floor(kit.main.capacity * 0.15);
  const n = count(n0, kit.q, cap);
  const rise = H / 9; // terminal climb (m/s): reaches the top in ~9 s
  const k = 0.35;
  for (let i = 0; i < n; i++) {
    const a = Math.random() * 6.283;
    const rr = W * 0.25 * Math.sqrt(Math.random());
    s.reset();
    s.x = pos.x + Math.cos(a) * rr;
    s.y = waterY + 1;
    s.z = pos.z + Math.sin(a) * rr;
    s.vx = Math.cos(a) * rnd(0.5, 2);
    s.vy = rise * rnd(1.2, 2.2);
    s.vz = Math.sin(a) * rnd(0.5, 2);
    s.air(k, wind, rise * k * rnd(0.8, 1.2));
    s.delay = rnd(0, 5);
    s.life = rnd(9, 13);
    s.size0 = W * 0.18;
    s.size1 = W * rnd(0.8, 1.2);
    s.rot = rnd(0, 6.28);
    s.spin = rndS() * 0.12;
    s.turb = W * 0.03;
    s.cell = pick(CELL.BILLOW, CELL.SMOKE_A);
    s.ramp = RAMP.STEAM;
    kit.main.emit(s, now);
  }
}

/**
 * F09 · FISH: silver flapping glints thrown out of a huge impact, raining back with tiny splashes (closed form: each
 * fish's landing ring is spawned now with the delay of its flight, no CPU later).
 */
export function fishBurst(kit: FxKit, pos: THREE.Vector3, n0: number, radius: number, upMax: number, waterY: number, landShare: number): void {
  const { s, wind } = kit;
  const g = Math.abs(kit.gravity);
  const now = kit.time;
  const n = Math.min(120, Math.max(0, Math.round(n0)));
  for (let i = 0; i < n; i++) {
    const a = Math.random() * 6.283;
    const r0 = radius * Math.sqrt(Math.random()) * 0.5;
    const out = rnd(4, 14) + upMax * 0.12;
    const up = rnd(0.45, 1) * upMax;
    const vx = Math.cos(a) * out, vz = Math.sin(a) * out;
    const x0 = pos.x + Math.cos(a) * r0, z0 = pos.z + Math.sin(a) * r0;
    const tf = (2 * up) / g;
    const delay = rnd(0.05, 0.5);
    s.reset();
    s.x = x0;
    s.y = waterY + 0.5;
    s.z = z0;
    s.vx = vx;
    s.vy = up;
    s.vz = vz;
    s.air(0, wind, -g);
    s.floor = waterY - 0.4;
    s.delay = delay;
    s.life = tf + 0.15;
    const L = rnd(0.35, 0.75);
    s.size0 = s.size1 = L;
    s.stretch = 0.012; // a little long along the flight: a fish, not a chip
    s.rot = rnd(0, 6.28);
    s.spin = rndS() * 22; // flapping: the glint flickers as it turns
    s.cell = i & 1 ? CELL.SHARD : CELL.CHIP;
    s.ramp = RAMP.GLINT;
    const sh = rnd(0.85, 1.05);
    s.tint(0.78 * sh, 0.86 * sh, 0.95 * sh, 1);
    kit.main.emit(s, now);
    if (Math.random() > landShare) continue;
    // the plop where it lands
    s.reset();
    s.x = x0 + vx * tf;
    s.y = waterY + 0.05;
    s.z = z0 + vz * tf;
    s.floor = waterY + 0.05;
    s.stretch = -1;
    s.cell = CELL.RING;
    s.ramp = RAMP.FOAM;
    s.size0 = 0.15;
    s.size1 = rnd(1.2, 2);
    s.life = 0.9;
    s.delay = delay + tf;
    kit.main.emit(s, now);
    s.reset();
    s.x = x0 + vx * tf;
    s.y = waterY + 0.1;
    s.z = z0 + vz * tf;
    s.vx = rndS();
    s.vy = rnd(2.5, 4.5);
    s.vz = rndS();
    s.air(0.2, wind, -g);
    s.floor = waterY;
    s.life = 0.7;
    s.delay = delay + tf;
    s.size0 = s.size1 = rnd(0.12, 0.22);
    s.cell = CELL.DROP;
    s.ramp = RAMP.WATER;
    kit.main.emit(s, now);
  }
}
