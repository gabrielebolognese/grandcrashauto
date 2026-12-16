import type { WeaponDef } from '../weapons/types';

const DEG = Math.PI / 180;

/**
 * X03 gun defs (X01 registry). `mg` and `minigun` are X01 starter ids refined in place (defs/starter.ts: X03 numbers +
 * their `gun` blocks); P03's cannons stay ballistic rounds (their impacts and flashes go through GunCore).
 */
export const GUN_DEFS: WeaponDef[] = [
  {
    // two hood guns chattering in alternation (rate = both: 2 × 12), a 4° nudge toward the target nearest the aim
    id: 'twinMg', name: 'Twin hood guns', icon: '🔫', hosts: ['car', 'truck', 'ai', 'turret'], category: 'gun',
    fire: { mode: 'auto', rate: 24, spreadRad: 0.5 * DEG },
    alt: 'zoom', mag: 200, reloadS: 2, heatMax: 192, coolPerS: 76.8,
    projectile: { kind: 'hitscan', speed: 1000, life: 2, model: 'bullet', tracerEvery: 3, range: 900 },
    hit: { kind: 'bullet', radius: 0.4, impulse: 700, fx: 'sparks', dp: 8 },
    gun: { calibre: 7.6, casings: 'right', model: 'hood', autoAimDeg: 4, zoomFov: 0.625 },
    aim: 'hybrid', color: 0xfff0c8, sound: 'mg',
    blurb: 'Two machine guns pop out of the hood and chatter in alternation. ALT = look further ahead.',
  },
  {
    // P05's door / chin turret (and any AI / turret through fireFrom): heavy rounds, long reach
    id: 'heliGun', name: 'Heli gun', icon: '🚁', hosts: ['heli', 'ai', 'turret'], category: 'gun',
    fire: { mode: 'auto', rate: 15, spreadRad: 0.4 * DEG },
    alt: 'zoom', mag: 300, reloadS: 3, heatMax: 150, coolPerS: 60,
    projectile: { kind: 'hitscan', speed: 1000, life: 2.5, model: 'bullet', tracerEvery: 3, range: 1500 },
    hit: { kind: 'bullet', radius: 0.6, impulse: 2500, fx: 'sparks', dp: 20 },
    gun: { calibre: 20, casings: 'down', model: 'none', zoomFov: 0.5 },
    aim: 'camera', color: 0xffc27a, sound: 'cannon',
    blurb: 'The helicopter turret: 15 heavy rounds a second that punch through cars.',
  },
];
