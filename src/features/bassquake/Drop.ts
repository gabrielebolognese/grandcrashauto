import * as THREE from 'three';
import { BQ } from './config';
import { DECK_H, DECK_Z, type Site } from './Site';
import type { BassquakeSystem } from './BassquakeSystem';

/**
 * T8-N11 · THE DROP as a physical thing, scaled by the volume knob (1..11):
 *  1–5  cosmetic: the dust ring, the crowd jumps as one, lasers / beams / flames / CO2 / confetti, towers sway;
 *  6–9  + an F02 shock front from the stage (cars rock on their springs, loose props tip, nearby windows crack),
 *         streetlights within ~1 km stutter on the beat;
 *  10–11 WEAPON: D01 'impact' from every live tower (the stage spared), an F02 'huge' front, every window within
 *         400 m blows out, car alarms ring out in a 343 m/s ring to 1 km, fences fall, food trucks tip, the front rows
 *         go up (C03 bodies + GPU arcs), the camera shakes when the wave reaches it, a sky-wide flash at night.
 * reach (m) = BQ.reachAt5 × vol / 5.
 */

const _p = new THREE.Vector3();
const _q = new THREE.Vector3();

export function reachOf(vol: number): number {
  return BQ.reachAt5 * (vol / 5);
}

export function dropPulse(S: BassquakeSystem, n: number): void {
  const ctx = S.ctx;
  const site: Site = S.site;
  const vol = S.volume;
  const reach = reachOf(vol);
  const k11 = (vol / 11) * (vol / 11);
  S.show?.drop(vol);
  S.wreck.pulse(0.25 + vol * 0.07);
  ctx.audio.cineBassquake?.dropRoar();
  site.toWorld(0, 0.5, DECK_Z - 6, _p);
  const cam = ctx.engine.camera.position;
  const camD = cam.distanceTo(_p);
  // the camera feels the bass when the wave gets to it
  const shake = vol >= 10 ? 0.5 : vol >= 6 ? 0.22 : 0.08;
  if (camD < 400 + vol * 60) S.later(camD / 343, () => ctx.cameraRig.blastShake?.(shake * Math.max(0.2, 1 - camD / 1200), 0.5 + vol * 0.05, vol >= 10 ? 3 : 1));
  const sw = ctx.features.shockwave;
  if (vol >= 6 && sw) {
    try {
      if (vol >= 10) {
        sw.spawn({ position: _q.copy(_p), tier: 'huge', reach: Math.max(320, reach * 2.6), dv: 6 + 10 * k11, source: 'bassquake', damage: true, inner: 0 });
      } else {
        sw.spawn({ position: _q.copy(_p), tier: 'medium', reach: reach * 1.6, dv: 1.5 + (vol - 5) * 0.9, source: 'bassquake', damage: false });
      }
    } catch {
      /* F02 optional */
    }
    try {
      sw.surge?.(_p.x, _p.z, BQ.lampReach * (vol / 11), 1.2 + vol * 0.1, vol >= 10 ? 1 : 0.5);
    } catch {
      /* optional */
    }
  }
  if (vol >= 10) {
    // D01 from each live tower (the stage itself is spared)
    const D = ctx.damage;
    if (D) {
      for (let i = 0; i < 6; i++) {
        if (!S.wreck.towerAlive[i]) continue;
        const tp = site.towerP[i];
        site.toWorld(tp.x, 3, tp.z - 6, _q);
        try {
          D.apply({ position: _q, radius: reach, impulse: BQ.impulse11 * k11, kind: 'impact', source: 'bassquake.drop', skip: (h) => S.wreck.isStage(h), legacyEvent: i === 0 });
        } catch {
          /* optional */
        }
      }
    }
    try {
      ctx.glass?.shatterSphere(_q.copy(_p), BQ.glassWeapon, { speed: 343, chance: 0.9, source: 'bassquake' });
    } catch {
      /* D06 optional */
    }
    S.wreck.weaponPulse(reach);
    S.crowd?.frontRows(Math.min(60, reach * 0.45), 7 + 4 * k11, ctx.quality.isMobile ? 4 : BQ.ragdollsPerDrop);
    S.crowd?.throwSurfer();
    S.alarmRing(_p.x, _p.z);
    const night = S.night();
    try {
      site.toWorld(0, 40, DECK_Z, _q);
      ctx.fx.flash?.(_q.x, _q.y, _q.z, 260 * (0.4 + night), 2.2, 900);
    } catch {
      /* optional */
    }
    if (camD < 600 && !ctx.ui.cinematic) ctx.game.slowMo(0.45, 1.3);
    ctx.audio.cineBassquake?.scream(_p, 20);
  } else if (vol >= 6) {
    // nearby windows crack (F02 did the reach); the front rows jump higher (GPU energy)
    site.toWorld(0, DECK_H, DECK_Z, _q);
  }
  S.drops = n;
}
