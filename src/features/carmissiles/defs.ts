import type { FlightStep, HostKind, WeaponDef, WeaponFireContext } from '../weapons/types';

const DEG = Math.PI / 180;
/** Every car and truck (V08 will hang them on other vehicle classes; P05's heli reuses carHoming via fireFrom). */
const CAR: HostKind[] = ['car', 'truck'];
export const CAR_MISSILE_IDS = ['carHoming', 'carSalvo', 'bunkerBuster'] as const;
export type CarMissileId = (typeof CAR_MISSILE_IDS)[number];

/** The feature side of the three launchers (custom fire from the roof rack, scripted flights). */
export interface MissileHooks {
  fireHoming(fc: WeaponFireContext): void;
  fireSalvo(fc: WeaponFireContext): void;
  fireBuster(fc: WeaponFireContext): void;
  flyHoming(f: FlightStep): void;
  flyBuster(f: FlightStep): void;
}

/**
 * X02 · the three car launchers (X01 weapon defs). Damage: X01 `impulse` is N·s-scale (÷ 700 = D01's Δv m/s):
 * homing 20 000 → 29 m/s (a tanker going up), salvo 9 000 → 13 m/s + up-bias 0.6 (cars flip), buster 45 000 → 64 m/s
 * (the spec's 300 000 would be a 430 m/s Δv, five nukes: capped just short of a nuke's 80).
 */
export function carMissileDefs(h: MissileHooks): WeaponDef[] {
  return [
    {
      id: 'carHoming', name: 'Homing missiles', icon: '🎯', hosts: CAR, category: 'launcher',
      fire: { mode: 'auto', rate: 4, spreadRad: 0 },
      alt: 'lock', mag: 4, reloadS: 1.5, reloadEach: true,
      projectile: {
        kind: 'homing', speed: 320, boostS: 0.4, life: 10, model: 'carMissile', trail: 'ribbon', flame: 0.8,
        seek: { cone: 35 * DEG, range: 2500, turnRate: 3, terminal: 25, fuse: 4 },
        flight: (f) => h.flyHoming(f),
      },
      hit: { kind: 'explosion', radius: 9, impulse: 20000, fx: 'big', dp: 260, warhead: 'small' },
      lock: {
        range: 1500, rangeByKind: { plane: 4000, heli: 4000, ship: 4000 }, cone: 25 * DEG, time: 0.8,
        kinds: ['car', 'truck', 'building', 'structure', 'ship', 'plane', 'heli', 'creature'], style: 'red', losDropS: 0.5, tapToLock: true,
      },
      color: 0xff7a6b, sound: 'rocket',
      blurb: 'Four lock-on missiles off the roof: hold ALT until the box goes solid red, fire, it arcs over the traffic and finds it. Hold B (look back) and fire: it loops over you onto whatever chases you.',
      custom: (fc) => h.fireHoming(fc),
    },
    {
      id: 'carSalvo', name: 'Rocket salvo', icon: '🎆', hosts: CAR, category: 'launcher',
      fire: { mode: 'salvo', rate: 1, perShot: 8, salvoS: 1.2, spreadRad: 0 },
      alt: 'zoom', mag: 8, reloadS: 6,
      projectile: { kind: 'rocket', speed: 300, boostS: 0.25, life: 5, model: 'rocket', trail: 'none', nightFlares: [0xff7a6b, 0x9ee0c8, 0xffe39a] },
      hit: { kind: 'explosion', radius: 6, impulse: 9000, fx: 'medium', dp: 140, merge: 11, mergeS: 0.22, upBias: 0.6 },
      color: 0xffb46a, sound: 'rocket',
      blurb: 'Eight rockets rippled in 1.2 s carpet a 30 × 40 m ellipse around the crosshair: cars flip. At night they burn coral, mint and butter.',
      custom: (fc) => h.fireSalvo(fc),
    },
    {
      id: 'bunkerBuster', name: 'Bunker buster', icon: '☄️', hosts: CAR, category: 'launcher',
      fire: { mode: 'semi', rate: 1, spreadRad: 0 },
      alt: 'mark', mag: 1, reloadS: 6,
      projectile: { kind: 'rocket', speed: 180, boostS: 1, life: 30, model: 'buster', trail: 'ribbon', flame: 2.1, flight: (f) => h.flyBuster(f) },
      hit: { kind: 'explosion', radius: 45, impulse: 45000, fx: 'huge', dp: 1800, penetrate: 6 },
      color: 0xffd23f, sound: 'launcher',
      blurb: 'One huge, slow missile: hold ALT to put the red mark on a roof, fire: it climbs, hangs, tips over and dives straight through it.',
      custom: (fc) => h.fireBuster(fc),
    },
  ];
}
