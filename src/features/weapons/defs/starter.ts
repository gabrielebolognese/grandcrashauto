import type { HostKind, WeaponDef } from '../types';

const ALL: HostKind[] = ['car', 'truck', 'plane', 'jet', 'heli', 'ship', 'foot', 'hero', 'turret', 'ai'];
const DEG = Math.PI / 180;

/**
 * X01 starter weapons (all available from the first second). X03 (guns), X04 (explosives), X02 (car missiles),
 * P03 (jet weapons) refine / add more through ctx.weapons.registerWeapon.
 */
export const STARTER_WEAPONS: WeaponDef[] = [
  {
    // X03: GunCore fires it (seeded spread, delayed hits, ricochets, holes, brass); the car shows the hood pair
    id: 'mg', name: 'Machine gun', icon: '🔫', hosts: ALL, category: 'gun',
    fire: { mode: 'auto', rate: 12, spreadRad: 0.6 * DEG },
    alt: 'zoom', mag: 60, reloadS: 1.6, heatMax: 96, coolPerS: 38.4,
    projectile: { kind: 'hitscan', speed: 1000, life: 2, model: 'bullet', tracerEvery: 3, range: 900 },
    hit: { kind: 'bullet', radius: 0.4, impulse: 600, fx: 'sparks', dp: 8 },
    gun: { calibre: 7.6, casings: 'right', model: 'rifle', zoomFov: 0.625 },
    color: 0xffe9b0, sound: 'mg', blurb: 'Tracer stream, 12 rounds a second. Chews glass, cars and wings.',
  },
  {
    id: 'rocket', name: 'Rocket launcher', icon: '🚀', hosts: ALL, category: 'launcher',
    fire: { mode: 'auto', rate: 2, spreadRad: 0.25 * DEG },
    alt: 'zoom', mag: 4, reloadS: 2.2,
    projectile: { kind: 'rocket', speed: 160, boostS: 0.3, life: 7, model: 'rocket', trail: 'smoke' },
    hit: { kind: 'explosion', radius: 7, impulse: 9000, fx: 'medium', dp: 160 },
    color: 0xffb46a, sound: 'rocket', blurb: 'Straight, fast, loud. Two a second.',
  },
  {
    // X03: whirs up for half a second (ALT spins it without firing), then 40 rounds a second; you walk at 60 %
    id: 'minigun', name: 'Minigun', icon: '🌀', hosts: ['foot', 'hero', 'heli', 'plane', 'ship', 'turret', 'ai'], category: 'gun',
    fire: { mode: 'auto', rate: 40, spreadRad: 1.2 * DEG },
    alt: 'spin', mag: 400, reloadS: 3, heatMax: 480, coolPerS: 192,
    projectile: { kind: 'hitscan', speed: 1000, life: 2, model: 'bullet', tracerEvery: 3, range: 800 },
    hit: { kind: 'bullet', radius: 0.4, impulse: 500, fx: 'sparks', dp: 6 },
    gun: { calibre: 7.6, nightTracerEvery: 1, casings: 'right', model: 'minigun', moveK: 0.6, spinUpS: 0.5, spinDownS: 1.4 },
    color: 0xffa24a, sound: 'minigun', blurb: 'Whirs up for half a second, then 40 rounds a second of orange tracers. Mind the barrel glow.',
  },
  {
    id: 'homing', name: 'Seeker missiles', icon: '🎯', hosts: ALL, category: 'launcher',
    fire: { mode: 'auto', rate: 2, spreadRad: 0.5 * DEG },
    alt: 'lock', mag: 4, reloadS: 3,
    projectile: {
      kind: 'homing', speed: 230, boostS: 0.6, life: 14, model: 'missile', trail: 'smoke',
      seek: { cone: 0.6, range: 3000, turnRate: 2.4, terminal: 45 },
    },
    hit: { kind: 'explosion', radius: 9, impulse: 12000, fx: 'big', dp: 260 },
    lock: { range: 3200, cone: 0.22, time: 0.7, kinds: ['plane', 'heli', 'car', 'truck', 'ship', 'building', 'structure', 'creature', 'animal', 'prop', 'person'] },
    color: 0xffc27a, sound: 'rocket', blurb: 'Hold ALT on a target until the box turns green, then fire: it follows.',
  },
  {
    id: 'grenadeLauncher', name: 'Grenade launcher', icon: '🧨', hosts: ALL, category: 'explosive',
    fire: { mode: 'auto', rate: 1.5, spreadRad: 0.6 * DEG },
    alt: 'none', mag: 6, reloadS: 2.5,
    projectile: { kind: 'thrown', speed: 40, gravity: 1, drag: 0.02, life: 8, model: 'grenade', fuseS: 2.5, bounce: 0.45 },
    // X04: r 7 / 9 000 (the X04 table's 18 000 halved: Δv = impulse / 700); fx merge so a barrel field stays readable
    hit: { kind: 'explosion', radius: 7, impulse: 9000, fx: 'medium', dp: 160, merge: 4 },
    color: 0x9fe07a, sound: 'thump', blurb: 'Lobbed arcs that bounce once and go off.',
  },
  {
    id: 'stickyBomb', name: 'Sticky bombs', icon: '🧲', hosts: ALL, category: 'explosive',
    fire: { mode: 'semi', rate: 3, spreadRad: 0.4 * DEG },
    alt: 'detonate', mag: 8, reloadS: 2,
    projectile: { kind: 'thrown', speed: 24, gravity: 1, drag: 0.02, life: 600, model: 'charge', sticky: true },
    // X04: r 8 / 12 500 (the X04 table's 25 000 halved); X04 takes the stuck charge over (src/features/explosives)
    hit: { kind: 'explosion', radius: 8, impulse: 12500, fx: 'medium', dp: 220, merge: 3 },
    color: 0xff5a4a, sound: 'thump', blurb: 'Throw up to 8 onto anything (a bus, a plane), ALT blows them all.',
  },
  {
    id: 'laser', name: 'Heat laser', icon: '🔆', hosts: ALL, category: 'weird',
    fire: { mode: 'auto', rate: 20, spreadRad: 0 },
    alt: 'zoom', mag: 200, reloadS: 1.5, heatMax: 160, coolPerS: 45,
    projectile: { kind: 'beam', speed: 0, life: 0, range: 1200 },
    hit: { kind: 'beam', radius: 0.6, impulse: 260, fx: 'sparks', dp: 12 },
    color: 0x7ff0ff, sound: 'beam', blurb: 'A continuous beam: it cuts, scorches and leaves the ground burning.',
  },
  {
    // P03 refined it: the 500 kg bomb (drag k 0.02/s, nose follows the velocity, blast r 32, 60 000 impulse, 400 part damage)
    id: 'bomb', name: 'Bombs (500 kg)', icon: '💣', hosts: ['plane', 'jet', 'heli', 'car', 'truck', 'ship', 'hero', 'ai'], category: 'air',
    fire: { mode: 'semi', rate: 1.5, spreadRad: 0 },
    alt: 'cam', mag: 6, reloadS: 3,
    projectile: { kind: 'dropped', speed: 2, gravity: 1, drag: 0.02, life: 60, model: 'bomb' },
    hit: { kind: 'explosion', radius: 32, impulse: 60000, fx: 'huge', dp: 400 },
    color: 0xffd08a, sound: 'launcher', blurb: 'A 500 kg bomb: wobbles off the pylon with your speed, the HUD line shows where it lands.',
  },
];
