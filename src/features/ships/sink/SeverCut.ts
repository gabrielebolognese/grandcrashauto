import * as THREE from 'three';
import { len3 } from '../../../core/math';
import type { CutPlane } from '../../sever/clip';
import type { CutRegion } from '../../sever/types';
import { SHIP_SPECS, SHIPS_CFG } from '../config';
import type { GameContext } from '../../../game/contracts';
import type { ShipsSystem } from '../Ships';

/**
 * T6-N07 ask · Sever × ships: a planar cut that crosses a hull across its length snaps the ship in two at the hull joint
 * nearest the cut (`Ships.split`: two free flooding pieces, torn caps, the break set piece). The falling side (the
 * plane normal) gets a momentum-neutral shove apart along the cut normal; a white-hot seam of sparks + steam runs
 * keel → deck along the cut. Planes nearly parallel to the keel (a lengthwise or a horizontal skyline cut) are left to
 * Sever's D01 beam hit.
 */

const _pl = new THREE.Vector3();
const _nl = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _n = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _rv = { x: 0, y: 0, z: 0 };
const _hit = { z: 0, y: 0 };

/** Distance (3D) from a point to the region segment. */
function segDist(r: Readonly<CutRegion>, x: number, y: number, z: number): number {
  const dx = r.bx - r.ax, dy = r.by - r.ay, dz = r.bz - r.az;
  const l2 = dx * dx + dy * dy + dz * dz;
  let t = l2 > 1e-9 ? ((x - r.ax) * dx + (y - r.ay) * dy + (z - r.az) * dz) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return len3(r.ax + dx * t - x, r.ay + dy * t - y, r.az + dz * t - z);
}

/** Hull section index nearest root-space z. */
function station(z: Float32Array, at: number): number {
  let best = 0, bd = Infinity;
  for (let i = 0; i < z.length; i++) {
    const d = Math.abs(z[i] - at);
    if (d < bd) {
      bd = d;
      best = i;
    }
  }
  return best;
}

/**
 * Cut every real ship the plane crosses (LOCAL plane; region = the drawn segment + reach, null = no restriction).
 * Returns the number of ships split.
 */
export function cutShips(ctx: GameContext, sys: ShipsSystem, p: Readonly<CutPlane>, region: Readonly<CutRegion> | null): number {
  let made = 0;
  // snapshot: split() pushes the bow pieces onto recs (never cut a piece made by this same cut)
  const list = sys.recs.slice();
  for (const r of list) {
    if (r.dead) continue;
    const rail = r.rail;
    if (!rail || !rail.body) continue;
    const tpl = rail.tpl;
    const spec = SHIP_SPECS[r.type];
    const hb = spec.B / 2;
    // quick reject: the plane far from the hull's bounding sphere
    const c = rail.curP;
    const R = 0.5 * (tpl.bowZ - tpl.sternZ) + hb + 10;
    if (Math.abs((c.x - p.px) * p.nx + (c.y - p.py) * p.ny + (c.z - p.pz) * p.nz) > R) continue;
    if (region && segDist(region, c.x, c.y, c.z) > region.reach + R) continue;
    // the plane in ship frame
    rail.frame(_pl.set(p.px, p.py, p.pz), _pl);
    _q.copy(rail.curQ).invert();
    _nl.set(p.nx, p.ny, p.nz).applyQuaternion(_q);
    if (Math.abs(_nl.z) < 0.35) continue; // lengthwise / flat: no transverse break (D01 beam hit only)
    // crossing of the centreline at mid-section height (two passes: the height depends on the station)
    const h = tpl.hull;
    if (!h.z.length) continue;
    let y = 0.5 * (h.keelY[0] + h.deckY[0]);
    let zc = 0;
    for (let pass = 0; pass < 2; pass++) {
      zc = _pl.z + (_pl.x * _nl.x + (_pl.y - y) * _nl.y) / _nl.z;
      const k = station(h.z, zc);
      y = 0.5 * (h.keelY[k] + h.deckY[k]);
    }
    const z0 = rail.piece ? rail.piece.z0 : tpl.sternZ;
    const z1 = rail.piece ? rail.piece.z1 : tpl.bowZ;
    const lo = Math.max(z0, tpl.sternZ), hi = Math.min(z1, tpl.bowZ);
    if (!(zc > lo + 1 && zc < hi - 1)) continue;
    _hit.z = zc;
    _hit.y = y;
    // the crossing must be inside the drawn region (a swept wire, a laser line)
    rail.toWorld(_a.set(0, y, zc), _a);
    if (region && segDist(region, _a.x, _a.y, _a.z) > region.reach + hb + 2) continue;
    const u = (zc - tpl.sternZ) / Math.max(1, tpl.bowZ - tpl.sternZ);
    const pieces = sys.split(r.id, u);
    if (!pieces) continue;
    made++;
    seam(ctx, sys, pieces, p, _a, spec.B);
  }
  return made;
}

/** The falling side gets shoved off along the normal (momentum-neutral), a seam of sparks + steam keel → deck. */
function seam(ctx: GameContext, sys: ShipsSystem, pieces: string[], p: Readonly<CutPlane>, at: THREE.Vector3, B: number): void {
  const ra = sys.rec(pieces[0])?.rail;
  const rb = sys.rec(pieces[1])?.rail;
  const ba = ra?.body;
  const bb = rb?.body;
  _n.set(p.nx, 0, p.nz);
  if (_n.lengthSq() > 1e-4 && ba && bb && ba.isDynamic() && bb.isDynamic()) {
    _n.normalize();
    const ta = ba.translation(_rv);
    const sa = (ta.x - at.x) * _n.x + (ta.z - at.z) * _n.z; // + = piece A sits on the falling side
    const fall = sa > 0 ? ba : bb;
    const stay = sa > 0 ? bb : ba;
    const mf = fall.mass(), ms = stay.mass();
    const kick = SHIPS_CFG.severKick;
    if (mf > 0 && ms > 0 && kick > 0) {
      // equal and opposite: Δv_fall = kick · ms / (mf + ms), Δv_stay = −kick · mf / (mf + ms)
      const J = (kick * mf * ms) / (mf + ms);
      fall.applyImpulse({ x: _n.x * J, y: 0, z: _n.z * J }, true);
      stay.applyImpulse({ x: -_n.x * J, y: 0, z: -_n.z * J }, true);
    }
  }
  // the seam: sparks every ~3 m keel → deck across the beam, steam where it meets the sea
  const fx = ctx.fx;
  try {
    const n = Math.min(8, 2 + Math.round(B / 6));
    _b.set(p.nx, p.ny, p.nz);
    for (let i = 0; i < n; i++) {
      const t = n > 1 ? i / (n - 1) - 0.5 : 0;
      const side = ra ? ra.toWorld(_a.set(t * B, _hit.y + (i % 2 ? 0.25 : -0.25) * B * 0.5, _hit.z), _a) : at;
      fx.sparks(side, i % 2 ? _b : _up, 1.4);
    }
    fx.steam?.(at, Math.max(4, B * 0.5));
  } catch {
    /* fx gone */
  }
}
