import type { WeaponDef, WeaponFireContext } from '../weapons/types';
import { GCFG } from './config';
import type { Gunship } from './Gunship';

const DEG = Math.PI / 180;

/** Host id → gunship (the player's and every AI one): X01 calls the custom handler with the host that fired. */
export const GUNSHIPS = new Map<string, Gunship>();
/** The sensor zoom label for the ALT button / chip ("ZOOM 6×"), set by the system. */
export const zoomText = { v: 'ZOOM' };

function fire(idx: number) {
  return (w: WeaponFireContext): void => {
    const g = GUNSHIPS.get(w.host.id);
    if (g) g.fire(idx, w.def);
  };
}

/**
 * T7-N06 · the three side guns (X01 defs, host kind 'gyre'; `custom` fire = the gunship's ballistic solver puts every
 * round on the crosshair point, led by the target's velocity × time of flight). Rounds are X01 ballistic projectiles
 * (one pool, the tracer batch, D01 / F01 on impact). ALT = the sensor zoom (the system reads it: 2× · 6× · 20×).
 */
export function gyreDefs(): WeaponDef[] {
  const alt = 'mark' as const;
  const altText = () => zoomText.v;
  return [
    {
      id: 'gyre.gatling', name: '25 mm gatling', icon: '⁂', hosts: ['gyre'], category: 'gun',
      fire: { mode: 'auto', rate: GCFG.gatlingRate, spreadRad: 0.12 * DEG },
      alt, altText, mag: 1000, reloadS: 4, heatMax: 900, coolPerS: 120,
      projectile: { kind: 'ballistic', speed: GCFG.gatlingSpeed, gravity: 1, drag: 0.02, life: 5, model: 'bullet', tracerEvery: 3, streak: 26 },
      hit: { kind: 'bullet', radius: 2, impulse: 2600, fx: 'sparks', dp: 60, merge: 8, mergeS: 0.25, upBias: 0.6 },
      color: 0xffb060, sound: 'none',
      custom: fire(0),
      blurb: 'A 1 000-round river of sparks: hose a street, cars flip after ~20 hits.',
    },
    {
      id: 'gyre.cannon', name: '40 mm autocannon', icon: '◉', hosts: ['gyre'], category: 'gun',
      fire: { mode: 'auto', rate: GCFG.cannonRate, spreadRad: 0.08 * DEG },
      alt, altText, mag: 4, reloadS: 1.1, heatMax: 60, coolPerS: 8,
      projectile: { kind: 'ballistic', speed: GCFG.cannonSpeed, gravity: 1, drag: 0.015, life: 8, model: 'bullet', tracerEvery: 1, streak: 18 },
      hit: { kind: 'explosion', radius: 6, impulse: 9000, fx: 'small', dp: 160, merge: 4, upBias: 0.5 },
      color: 0xffd28a, sound: 'none',
      custom: fire(1),
      blurb: 'Clip after clip of four: bursts that walk through car parks.',
    },
    {
      id: 'gyre.howitzer', name: '105 mm howitzer', icon: '⬤', hosts: ['gyre'], category: 'gun',
      fire: { mode: 'semi', rate: 1 / GCFG.howitzerReload, spreadRad: 0 },
      alt, altText, mag: 1, reloadS: GCFG.howitzerReload, heatMax: 0,
      projectile: { kind: 'ballistic', speed: GCFG.howitzerSpeed, gravity: 1, drag: GCFG.howitzerDrag, life: 16, model: 'bullet', tracerEvery: 1, streak: 9, persist: true },
      hit: { kind: 'explosion', radius: 22, impulse: 40000, fx: 'huge', dp: 2600, upBias: 0.4 },
      color: 0xffe0b0, sound: 'none',
      custom: fire(2),
      blurb: 'One shell every 6 s, 6–10 s of flight (countdown on the crosshair): folds a tower.',
    },
  ];
}
