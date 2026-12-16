import type { WeaponDef } from '../weapons/types';

const DEG = Math.PI / 180;

/**
 * P05 · the Mantis's anti-tank missiles (X01 homing projectile, hung on the stub racks: mounts pod3..pod6 carry
 * store 'atgm', so they leave from there). Hold ALT on a vehicle until the box locks, FIRE: it dives onto the roof.
 */
export const ATGM_DEF: WeaponDef = {
  id: 'atgm', name: 'Anti-tank missiles', icon: '🎯', hosts: ['heli', 'ai'], category: 'launcher',
  fire: { mode: 'auto', rate: 1.6, spreadRad: 0.3 * DEG },
  alt: 'lock', mag: 4, reloadS: 7,
  projectile: {
    kind: 'homing', speed: 290, boostS: 0.45, life: 12, model: 'missile', trail: 'smoke',
    seek: { cone: 0.55, range: 4000, turnRate: 2.8, terminal: 55 },
  },
  hit: { kind: 'explosion', radius: 10, impulse: 16000, fx: 'big', dp: 420 },
  lock: { range: 4200, cone: 0.2, time: 0.6, kinds: ['car', 'truck', 'ship', 'heli', 'plane', 'building', 'structure', 'creature'] },
  aim: 'camera', color: 0xffc27a, sound: 'rocket',
  blurb: 'Mantis stub racks: hold ALT on a vehicle until the box locks, FIRE: the missile leaves the rail and dives onto it.',
};
