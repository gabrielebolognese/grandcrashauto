import type { HostKind, StickInfo, WeaponDef, WeaponFireContext } from '../weapons/types';

/** What the X04 weapon defs call into (the feature). Kinds: 0 sticky, 1 c4, 2 timed, 3 mine (-1 = every charge). */
export interface DefHooks {
  fire(kind: number, f: WeaponFireContext): void;
  stick(s: StickInfo): boolean;
  detonate(kind: number): void;
  label(kind: number): string;
}

/** Everything a player can be (no turrets / AI: they have no hands to place a charge with). */
const HOSTS: HostKind[] = ['car', 'truck', 'plane', 'jet', 'heli', 'ship', 'foot', 'hero'];

/**
 * X04 weapons (X01 defs). Impulses on the X01 scale, the X04 table halved (see config.ts). All of them throw / place
 * through `custom` (X04 decides: place within reach, under the car, out of the window, dropped from the air) and fly
 * as X01 'thrown' sticky projectiles whose `onStick` hands them to X04's charge registry; ALT (`onAlt`) detonates.
 */
export function explosiveDefs(h: DefHooks): WeaponDef[] {
  return [
    {
      id: 'c4', name: 'C4 charges', icon: '🧱', hosts: HOSTS, category: 'explosive',
      fire: { mode: 'semi', rate: 4, spreadRad: 0, throwHold: 1 },
      alt: 'detonate', mag: 10, reloadS: 1.2,
      projectile: { kind: 'thrown', speed: 16, gravity: 1, drag: 0.05, life: 600, model: 'x04.c4', sticky: true, onStick: (s) => h.stick(s) },
      hit: { kind: 'explosion', radius: 10, impulse: 20000, fx: 'big', dp: 300, merge: 3.5 },
      color: 0xffd08a, sound: 'none',
      blurb: 'Place up to 10 (within 4 m, under the car, dropped from a plane), then ALT: they ripple off in order.',
      custom: (f) => h.fire(1, f), onAlt: () => h.detonate(1), counter: () => h.label(1),
    },
    {
      id: 'timedBomb', name: 'Timed bombs', icon: '⏱️', hosts: HOSTS, category: 'explosive',
      fire: { mode: 'semi', rate: 2.5, spreadRad: 0, throwHold: 1 },
      alt: 'detonate', mag: 6, reloadS: 1.6,
      // life = the 5 s fuse: one still flying when it runs out goes off in the air
      projectile: { kind: 'thrown', speed: 20, gravity: 1, drag: 0.03, life: 5, model: 'x04.timed', sticky: true, onStick: (s) => h.stick(s) },
      hit: { kind: 'explosion', radius: 14, impulse: 30000, fx: 'big', dp: 450, merge: 5 },
      color: 0xff7a6b, sound: 'none',
      blurb: 'Throw or place: 5 seconds of an accelerating beep, then a big one. ALT sets them off early.',
      custom: (f) => h.fire(2, f), onAlt: () => h.detonate(2), counter: () => h.label(2),
    },
    {
      id: 'mine', name: 'Mines · proximity', icon: '⭕', hosts: HOSTS, category: 'explosive',
      fire: { mode: 'semi', rate: 4, spreadRad: 0 },
      alt: 'detonate', mag: 20, reloadS: 1.5,
      projectile: { kind: 'thrown', speed: 10, gravity: 1, drag: 0.05, life: 600, model: 'x04.mine', sticky: true, onStick: (s) => h.stick(s) },
      // up-bias: whatever rolls over it goes UP
      hit: { kind: 'explosion', radius: 7, impulse: 15000, fx: 'medium', dp: 200, upBias: 1, merge: 3 },
      color: 0x9ee0c8, sound: 'none',
      blurb: 'Drop up to 20 (behind the car, at your feet, out of a plane). They arm with a click and launch anything that rolls over them.',
      custom: (f) => h.fire(3, f), onAlt: () => h.detonate(3), counter: () => h.label(3),
    },
  ];
}

/** The X01 starter sticky bomb becomes an X04 charge (thrown from the window / hand, follows what it sticks to). */
export function patchSticky(d: WeaponDef, h: DefHooks): void {
  d.fire = { ...d.fire, throwHold: 1 };
  d.projectile = { ...d.projectile, model: 'x04.sticky', onStick: (s) => h.stick(s) };
  d.blurb = 'Throw up to 8 onto anything (a bus, a bridge pillar, a cow, an airliner\'s belly), ALT blows them all.';
  d.custom = (f) => h.fire(0, f);
  d.onAlt = () => h.detonate(0);
  d.counter = () => h.label(0);
}

/** The grenade launcher's ALT sets off every live charge (a handy detonator while you lob grenades). */
export function patchGrenade(d: WeaponDef, h: DefHooks): void {
  d.alt = 'detonate';
  d.onAlt = () => h.detonate(-1);
}
