/**
 * R05 · Stunt ramps (PURE: no three.js, no DOM): the stunt-park layout shared by the geometry, the colliders and the
 * assists, and the aimed-launch-ramp solver (ballistic + glide model with the vehicle's CONFIG constants).
 * ABSOLUTE coordinates everywhere; same seed → same ramps.
 */
import { CONFIG } from '../../config';
import { hash32 } from '../../core/rng';
import { countryEdgesNearRect, nodeAny } from '../../highway/net/country';
import { edgesNearRect, getNode, nearHome } from '../../highway/net/lattice';
import { baseHeight, coastDistance, lakeLevelAt } from '../../terrain/gen/height';

// ─────────────────────────────── stunt park layout (park frame) ───────────────────────────────
// u along the road's travel direction, v away from the road (right of u), y up from the pad surface.
export const LAYOUT = {
  slab: { u0: -112, u1: 112, v0: -0.7, v1: 118 },
  loop: { u: -10, R: 14, W: 7, v0: 24, v1: 34, frame: 17, frame2: 41 },
  half: { u0: -100, u1: -40, v: 88, flat: 4, r: 8, deck: 2.5 },
  cork: { u0: -18, u1: 27, v: 88, W: 8, H: 5, bank: 120 },
  kick1: { u: -95, v: 58, w: 5, len: 10, h: 1.6, lip: 18 },
  launch: { u: -45, v: 58, w: 6, len: 14, h: 3.2, lip: 26 },
  pit: { u0: -26, u1: 14, v0: 50, v1: 66 },
  mound: { u0: 18, u1: 50, v: 58, w: 12, h: 2.2 },
  kick2: { u: -100, v: 108, w: 5, len: 9, h: 1.2, lip: 14 },
  step: { u: -45, v: 108, w: 7, len: 10, h: 3, lip: 32, pu0: -24, pu1: 16, pv0: 101, pv1: 115, ph: 6, du1: 46 },
} as const;

/** Curved kicker profile: y(x) = h·(x/len)^p with the lip slope tan(lipDeg) at x = len. */
export function rampP(len: number, h: number, lipDeg: number): number {
  return Math.max(1.05, (len * Math.tan((lipDeg * Math.PI) / 180)) / h);
}

/** Corkscrew centre height / bank (rad) at t ∈ [0, 1] along it. */
export function corkAt(t: number, out: { y: number; bank: number }): { y: number; bank: number } {
  const C = LAYOUT.cork;
  const tt = Math.max(0, Math.min(1, t));
  out.y = C.H * tt * tt * (1.6 - 0.6 * tt);
  out.bank = ((C.bank * Math.PI) / 180) * Math.pow(tt, 1.3);
  return out;
}

// ─────────────────────────────── aimed launch ramps ───────────────────────────────
export const AIM = {
  /** ramp: lip 30°, 20 m high, 80 m long, 12 m wide */
  lipDeg: 30,
  h: 20,
  len: 80,
  w: 12,
  /** straight run-up (m) before the toe, grade ≤ 4 % */
  run: 600,
  grade: 0.04,
  /** design speed at the toe (m/s, turbo) */
  speed: 85,
  /** landing radius around the target (m) */
  radius: 40,
  /** max deck height above the ground along the run-up (piers) */
  maxPier: 45,
  /** rigged share */
  rigged: 0.2,
};

export interface AimTarget {
  key: string;
  name: string;
  /** 'Wonder' | landmark label ('Radio mast'…) */
  label: string;
  ax: number;
  ay: number;
  az: number;
  /** 2 ramps for wonders, 1 for landmarks */
  want: number;
}

export interface AimedRamp {
  id: string;
  target: AimTarget;
  /** travel direction (unit, ABSOLUTE xz) and yaw (THREE: forward = (sin, cos)) */
  dx: number;
  dz: number;
  yaw: number;
  /** toe (ramp start) on the ground, lip = toe + dir · len */
  toeX: number;
  toeZ: number;
  toeY: number;
  lipX: number;
  lipZ: number;
  lipY: number;
  /** run-up deck: y(d) = toeY + grade · d for d m back from the toe (d ∈ [0, run]) */
  grade: number;
  /** predicted horizontal range lip → impact and flight time */
  range: number;
  flightT: number;
  rigged: boolean;
}

/** Natural ground (the structures' probe height; the run-up stands on piers above it). */
export function groundH(ax: number, az: number): number {
  return baseHeight(ax, az, CONFIG.game.seed);
}

function dryAt(ax: number, az: number): boolean {
  if (coastDistance(ax, az, CONFIG.game.seed) < 60) return false;
  const l = lakeLevelAt(ax, az, CONFIG.game.seed);
  return !(l === l);
}

const SEG_DIST = (px: number, pz: number, ax: number, az: number, bx: number, bz: number): number => {
  const vx = bx - ax, vz = bz - az;
  const vv = vx * vx + vz * vz;
  const t = vv > 1e-9 ? Math.max(0, Math.min(1, ((px - ax) * vx + (pz - az) * vz) / vv)) : 0;
  const dx = ax + vx * t - px, dz = az + vz * t - pz;
  return Math.sqrt(dx * dx + dz * dz);
};

/** Road chords (highway + country) that pass within `clear` m of the segment A→B (sampled every 40 m). */
function clearOfRoads(ax: number, az: number, bx: number, bz: number): boolean {
  try {
    const minX = Math.min(ax, bx), maxX = Math.max(ax, bx), minZ = Math.min(az, bz), maxZ = Math.max(az, bz);
    const L = Math.sqrt((bx - ax) ** 2 + (bz - az) ** 2);
    const n = Math.max(1, Math.ceil(L / 40));
    const test = (A: { x: number; z: number } | null, B: { x: number; z: number } | null, clear: number): boolean => {
      if (!A || !B) return true;
      for (let k = 0; k <= n; k++) {
        const px = ax + ((bx - ax) * k) / n, pz = az + ((bz - az) * k) / n;
        if (SEG_DIST(px, pz, A.x, A.z, B.x, B.z) < clear) return false;
      }
      return true;
    };
    for (const e of edgesNearRect(minX - 500, minZ - 500, maxX + 500, maxZ + 500, 0)) if (!test(getNode(e.a), getNode(e.b), 150)) return false;
    for (const e of countryEdgesNearRect(minX - 300, minZ - 300, maxX + 300, maxZ + 300, 0)) if (!test(nodeAny(e.a), nodeAny(e.b), 90)) return false;
  } catch {
    return false;
  }
  return true;
}

/**
 * The car's flight off a lip (2-D: x along the travel direction, y up), the vehicle's glide model while the turbo
 * lasts (lift ∝ v² up to CONFIG.vehicle.glide.maxLift of the weight, glide drag, the turbo push toward turbo top
 * speed) then plain drag. `hit(x, y)` returns true when the arc meets the ground. Returns the impact x / time.
 */
export function flyArc(vLip: number, lipDeg: number, y0: number, turboS: number, hit: (x: number, y: number, t: number) => boolean, out: { x: number; t: number; hit: boolean }): { x: number; t: number; hit: boolean } {
  const V = CONFIG.vehicle;
  const g = Math.abs(CONFIG.physics.gravity);
  const Gl = V.glide;
  const ref = Gl.refKmh / 3.6;
  const top = 89;
  const th = (lipDeg * Math.PI) / 180;
  let vx = vLip * Math.cos(th), vy = vLip * Math.sin(th);
  let x = 0, y = y0, t = 0;
  const dt = 0.05;
  out.hit = false;
  for (let k = 0; k < 900; k++) {
    const sp = Math.sqrt(vx * vx + vy * vy);
    let ax = 0, ay = -g;
    if (t < turboS) {
      ay += Math.min(Gl.maxLift, Gl.liftAtRef * (vx / ref) * (vx / ref)) * g;
      ax -= (Gl.drag / 1000) * sp * vx;
      ay -= (Gl.drag / 1000) * sp * vy;
      ax += V.turbo.accel * Math.max(0, Math.min(1, (top - vx) / Math.max(0.5, V.turbo.fadeSpeed)));
    } else {
      ax -= 0.0003 * sp * vx;
      ay -= 0.0003 * sp * vy;
    }
    vx += ax * dt;
    vy += ay * dt;
    x += vx * dt;
    y += vy * dt;
    t += dt;
    if ((k & 1) === 1 && hit(x, y, t)) {
      out.hit = true;
      break;
    }
  }
  out.x = x;
  out.t = t;
  return out;
}

/** Turbo seconds in the air from a full charge (drain × airDrain). */
export function turboAirS(): number {
  const T = CONFIG.vehicle.turbo;
  return T.drainTime / Math.max(0.1, T.airDrain);
}

/** Launch speed at the lip after climbing the ramp at the design speed (turbo pushing). */
export function lipSpeed(v = AIM.speed): number {
  return Math.sqrt(Math.max(100, v * v - 2 * Math.abs(CONFIG.physics.gravity) * AIM.h * 0.55));
}

const ARC = { x: 0, t: 0, hit: false };

/**
 * Aimed ramps for one target (generator: yields after each heading tried, ~1–3 ms). Up to `target.want` ramps:
 * 16 headings (seeded start), for each the lip is placed so the predicted impact lands on the target (3 range
 * iterations), the arc must clear the terrain until the last 60 m, the run-up (600 m, grade ≤ 4 %, deck ≤ 45 m over
 * the ground, dry start ≤ 6 m above it) must miss every road chord, the home city and the target's own footprint.
 */
export function* solveAimedGen(T: AimTarget): Generator<void, AimedRamp[], void> {
  const out: AimedRamp[] = [];
  const seed = CONFIG.game.seed;
  const h0 = hash32(seed, Math.round(T.ax), Math.round(T.az), 9071);
  const a0 = (((h0 >>> 0) % 3600) / 3600) * Math.PI * 2;
  const turboS = turboAirS();
  const vLip = lipSpeed();
  for (let a = 0; a < 16 && out.length < T.want; a++) {
    yield;
    const psi = a0 + (a * Math.PI * 2) / 16;
    const dx = Math.sin(psi), dz = Math.cos(psi);
    // a second ramp must come from a clearly different direction
    if (out.some((o) => o.dx * dx + o.dz * dz > 0.5)) continue;
    let R = 900;
    let ok = false;
    let toeX = 0, toeZ = 0, toeY = 0, lipX = 0, lipZ = 0, lipY = 0, flightT = 0;
    for (let it = 0; it < 4; it++) {
      lipX = T.ax - dx * R;
      lipZ = T.az - dz * R;
      toeX = lipX - dx * AIM.len;
      toeZ = lipZ - dz * AIM.len;
      toeY = groundH(toeX, toeZ) + 0.05;
      lipY = toeY + AIM.h;
      const blocked = { v: false };
      flyArc(vLip, AIM.lipDeg, lipY, turboS, (x, y) => {
        if (y <= T.ay) return true;
        // terrain along the arc (every ~10 m) until the last 60 m before the target
        if (R - x > 60) {
          const gy = groundH(lipX + dx * x, lipZ + dz * x);
          if (y < gy + 3) {
            blocked.v = true;
            return true;
          }
        }
        return false;
      }, ARC);
      if (blocked.v) break;
      flightT = ARC.t;
      const err = ARC.x - R;
      R = ARC.x;
      if (Math.abs(err) < 12) {
        ok = true;
        break;
      }
    }
    if (!ok || R < 300 || R > 2400) continue;
    // recompute the pose at the converged range
    lipX = T.ax - dx * R;
    lipZ = T.az - dz * R;
    toeX = lipX - dx * AIM.len;
    toeZ = lipZ - dz * AIM.len;
    toeY = groundH(toeX, toeZ) + 0.05;
    lipY = toeY + AIM.h;
    // the ramp itself stands on its own skirt: the ground under it within ±14 m of the toe level
    let bad = false;
    for (let k = 1; k <= 4 && !bad; k++) {
      const gy = groundH(toeX + dx * k * 20, toeZ + dz * k * 20);
      if (gy > toeY + (AIM.h * k) / 4 - 1 || gy < toeY - 14) bad = true;
    }
    if (bad) continue;
    // run-up deck: the lowest grade ≥ −4 % that stays above the ground, ≤ +4 %
    let kMin = -AIM.grade;
    const gs: number[] = [];
    for (let d = 20; d <= AIM.run; d += 20) {
      const gy = groundH(toeX - dx * d, toeZ - dz * d);
      gs.push(gy);
      const need = (gy + 0.45 - toeY) / d;
      if (need > kMin) kMin = need;
    }
    if (kMin > AIM.grade) continue;
    for (let i = 0; i < gs.length && !bad; i++) {
      const d = 20 * (i + 1);
      if (toeY + kMin * d - gs[i] > AIM.maxPier) bad = true;
    }
    const sx = toeX - dx * AIM.run, sz = toeZ - dz * AIM.run;
    if (bad || toeY + kMin * AIM.run - gs[gs.length - 1] > 6) continue;
    if (!dryAt(sx, sz) || !dryAt(toeX, toeZ)) continue;
    if (nearHome(sx, sz, 900) || nearHome(lipX, lipZ, 900)) continue;
    if (!clearOfRoads(sx - dx * 30, sz - dz * 30, lipX + dx * 20, lipZ + dz * 20)) continue;
    const id = `aim-${T.key}-${out.length}`;
    const rigged = (((hash32(seed, h0, out.length, 4417) >>> 0) % 1000) / 1000) < AIM.rigged;
    out.push({ id, target: T, dx, dz, yaw: Math.atan2(dx, dz), toeX, toeZ, toeY, lipX, lipZ, lipY, grade: kMin, range: R, flightT, rigged });
  }
  return out;
}

/** Synchronous solve (commands behind a fade). */
export function solveAimed(T: AimTarget): AimedRamp[] {
  const it = solveAimedGen(T);
  for (;;) {
    const r = it.next();
    if (r.done) return r.value;
  }
}

/**
 * R05 aim assist (shared with T5-N06's gap jump): the horizontal acceleration (m/s², capped at `aMax`) that moves the
 * ballistic landing point of a body at (px, py, pz) with velocity (vx, vy, vz) onto the target (tx, ty, tz) under
 * gravity g. Writes `out.x / out.z`, returns the predicted time of flight (s, ≥ 0.6).
 */
export function homingAccel(px: number, py: number, pz: number, vx: number, vy: number, vz: number, tx: number, ty: number, tz: number, g: number, aMax: number, out: { x: number; z: number }): number {
  const h = Math.max(0, py - ty);
  const tF = Math.max(0.6, (vy + Math.sqrt(Math.max(0, vy * vy + 2 * g * h))) / g);
  const ex = tx - (px + vx * tF), ez = tz - (pz + vz * tF);
  let ax = (2 * ex) / (tF * tF), az = (2 * ez) / (tF * tF);
  const a = Math.sqrt(ax * ax + az * az);
  if (a > aMax) {
    ax *= aMax / a;
    az *= aMax / a;
  }
  out.x = ax;
  out.z = az;
  return tF;
}
