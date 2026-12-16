import type { JetTypeId } from '../../plane/types';
import type { HostKind, WeaponDef } from '../weapons/types';

const DEG = Math.PI / 180;
/** Jets first; AI hosts (P08 dogfights, air-defence) fire them through fireFrom. */
const JET: HostKind[] = ['jet', 'ai'];
/** Stores any plane can carry (god mode: civil planes and helis get heat-seekers and pods too). */
const AIR: HostKind[] = ['jet', 'plane', 'heli', 'ai'];

/**
 * The jet cannons: real ballistic rounds (1,050 m/s + the jet's own speed, gravity), so the gunsight's lead pip is
 * where they actually go. A tracer every 3rd round, spread 0.25°, 2 km, overheat after 6 s of continuous fire.
 */
function cannon(id: string, name: string, rate: number, dp: number, mag: number, impulse: number, color: number, blurb: string): WeaponDef {
  return {
    id, name, icon: '🔥', hosts: JET, category: 'gun',
    fire: { mode: 'auto', rate, spreadRad: 0.25 * DEG },
    alt: 'zoom', mag, reloadS: 3, heatMax: Math.round(rate * 6), coolPerS: rate * 0.7,
    projectile: { kind: 'ballistic', speed: 1050, gravity: 1, drag: 0, life: 2, model: 'bullet', tracerEvery: 3, streak: 15, range: 2000 },
    hit: { kind: 'bullet', radius: 0.5, impulse, fx: 'sparks', dp },
    aim: 'boresight', color, sound: 'cannon', blurb,
  };
}

/** P03 · the jet weapon defs (X01 registry). `bomb` is X01's starter def, refined to the P03 500 kg bomb there. */
export const JET_WEAPONS: WeaponDef[] = [
  cannon('cannon20', 'Cannon 20 mm', 50, 6, 500, 900, 0xffd27a, 'Viper gun: 50 rounds a second, golden tracers. Put the pip on the target.'),
  cannon('cannon25', 'Cannon 25 mm', 33, 9, 400, 1200, 0xffa060, 'Wraith gun: 33 heavy rounds a second, orange tracers.'),
  cannon('cannon30', 'Cannon 30 mm', 20, 16, 300, 1800, 0xff6a3a, 'Hammerhead buzz-saw: 20 shells a second that chew wings off.'),
  {
    id: 'aam', name: 'Heat-seekers', icon: '🎯', hosts: AIR, category: 'launcher',
    fire: { mode: 'semi', rate: 1.2, spreadRad: 0.2 * DEG },
    alt: 'lock', mag: 4, reloadS: 6,
    projectile: {
      kind: 'homing', speed: 850, boostS: 0.6, life: 14, model: 'missile', trail: 'ribbon',
      seek: { cone: 30 * DEG, range: 3000, turnRate: 1.1, terminal: 60, fuse: 9, heat: true },
    },
    hit: { kind: 'explosion', radius: 9, impulse: 12000, fx: 'big', dp: 160, warhead: 'medium' },
    lock: { range: 8000, cone: 2.5 * DEG, time: 1, kinds: ['plane', 'heli', 'ship'] },
    aim: 'boresight', color: 0xffe2b8, sound: 'rocket',
    blurb: 'Hold ALT on a plane: the growl turns into a steady tone = locked. Fire: it leaves the rail and curls after it.',
  },
  {
    id: 'rocketPod', name: 'Rocket pods', icon: '🚀', hosts: AIR, category: 'launcher',
    fire: { mode: 'auto', rate: 10, spreadRad: 0.8 * DEG },
    alt: 'zoom', mag: 38, reloadS: 10,
    projectile: { kind: 'rocket', speed: 650, boostS: 0.25, life: 6, model: 'rocket', trail: 'none' },
    hit: { kind: 'explosion', radius: 6, impulse: 6000, fx: 'medium', dp: 60 },
    aim: 'boresight', color: 0xffc27a, sound: 'rocket', blurb: 'Hold FIRE: a pod ripples 19 rockets in under two seconds.',
  },
  {
    id: 'clusterBomb', name: 'Cluster bomb', icon: '🎆', hosts: AIR, category: 'air',
    fire: { mode: 'semi', rate: 1, spreadRad: 0 },
    alt: 'cam', mag: 2, reloadS: 8,
    projectile: { kind: 'dropped', speed: 2, gravity: 1, drag: 0.02, life: 60, model: 'bomb' },
    hit: { kind: 'explosion', radius: 14, impulse: 24000, fx: 'big', dp: 260 },
    color: 0xffd08a, sound: 'launcher', blurb: 'Bursts open 300 m over the ground: 24 bomblets bounce and pop in a rolling 90 m carpet.',
  },
  {
    // the cluster's submunition: never in a loadout (hosts []), spawned by the opening canister (Bombs.ts)
    id: 'bomblet', name: 'Bomblet', icon: '•', hosts: [], category: 'air',
    fire: { mode: 'semi', rate: 1, spreadRad: 0 },
    alt: 'none', mag: 1, reloadS: 0,
    projectile: { kind: 'thrown', speed: 0, gravity: 1, drag: 0.06, life: 20, model: 'grenade', bounce: 0.3 },
    hit: { kind: 'explosion', radius: 7, impulse: 7000, fx: 'medium', dp: 90, merge: 15 },
    color: 0xffb070, sound: 'none',
  },
  {
    id: 'guidedBomb', name: 'Guided bomb', icon: '🛰️', hosts: AIR, category: 'air',
    fire: { mode: 'semi', rate: 1, spreadRad: 0 },
    alt: 'lock', mag: 2, reloadS: 8,
    projectile: { kind: 'dropped', speed: 2, gravity: 1, drag: 0.015, life: 90, model: 'bomb' },
    hit: { kind: 'explosion', radius: 38, impulse: 70000, fx: 'huge', dp: 450 },
    lock: { range: 9000, cone: 6 * DEG, time: 0.8, kinds: ['building', 'structure', 'car', 'truck', 'ship', 'prop', 'creature', 'animal', 'person', 'plane'] },
    color: 0xffe0a0, sound: 'launcher', blurb: 'Hold ALT on something on the ground to lock it (or just drop it on the impact cross): it glides there, steering.',
  },
];

/** The gun of each jet (its loadout swaps to it). */
export const CANNON_OF: Record<JetTypeId, string> = { viper: 'cannon20', hammerhead: 'cannon30', wraith: 'cannon25' };
/** Every P03 store id (cycle order inside a jet: its own stores first, then these). */
export const JET_STORES = ['aam', 'rocketPod', 'bomb', 'clusterBomb', 'guidedBomb'];
