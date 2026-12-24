import * as THREE from 'three';
import type { GameContext } from '../../../game/contracts';
import { registerCodex } from '../../../game/registry';
import type { FleetVehicle } from '../FleetVehicle';
import { PART, type SpecialHook, type VehicleDef } from '../types';
import { Dummies } from './Dummies';
import { electricHook } from './Electric';
import { iceCreamHook, Jingle, SprinkleBomb } from './IceCream';
import { hasSiren, Sirens } from './Siren';
import { TowHook } from './TowHook';
import { CANNON_ID, WaterCannon } from './WaterCannon';

/**
 * V02 · Vehicle specials (V01 `registerSpecial` hooks, activated by `def.special`): 'siren' (police, ambulance),
 * 'firetruck' (siren + water cannon), 'tow', 'dummies' (school bus), 'icecream', 'electric' (hypercar whine). Plus the
 * per-instance side for spawned vehicles: sirens in traffic, the jingle of the nearest ice-cream van, sprinkle bombs and
 * dummy bursts when spawned ones blow up. Owned by FleetSystem (update / uiUpdate / originShift / dispose).
 */

declare module '../../../core/events' {
  interface GameEvents {
    /** V02: a siren switched on / off (F11 can voice it; the fleet has a WebAudio fallback). */
    'fleet.siren': { on: boolean; position: THREE.Vector3 };
    /** V02: the tow truck hooked / released a car. */
    'fleet.tow': { on: boolean; position: THREE.Vector3 };
    /** V02: crash-test dummies left a school bus. */
    'fleet.dummies': { count: number; position: THREE.Vector3 };
    /** V02: an ice-cream van went up in a sprinkle bomb. */
    'fleet.sprinkles': { position: THREE.Vector3 };
  }
}

export interface SpecialsHost {
  readonly ctx: GameContext;
  readonly vehicles: readonly FleetVehicle[];
  registerSpecial(id: string, make: (ctx: GameContext, def: VehicleDef) => SpecialHook): void;
  extinguishNear(p: THREE.Vector3, r: number): number;
}

/** Several hook parts as one SpecialHook (the fire truck = siren + cannon). */
function combine(...hs: SpecialHook[]): SpecialHook {
  const lab = hs.find((h) => h.label)?.label;
  const icon = hs.find((h) => h.icon)?.icon;
  const s1 = hs.find((h) => h.onSpecial)?.onSpecial;
  const s2 = hs.find((h) => h.onSpecial2)?.onSpecial2;
  return {
    label: lab,
    icon,
    onSpecial: s1,
    onSpecial2: s2,
    fixedUpdate: (dt, host) => {
      for (const h of hs) h.fixedUpdate?.(dt, host);
    },
    update: (dt) => {
      for (const h of hs) h.update?.(dt);
    },
    dispose: () => {
      for (const h of hs) h.dispose?.();
    },
  };
}

const _p = new THREE.Vector3();

export class FleetSpecials {
  readonly sirens: Sirens;
  readonly tow: TowHook;
  readonly dummies: Dummies;
  readonly jingle: Jingle;
  readonly bomb: SprinkleBomb;
  readonly cannon: WaterCannon;
  private iceDriven: 'on' | 'off' | 'boom' = 'off';
  private iceNear: FleetVehicle | null = null;
  private frame = 0;

  constructor(private readonly host: SpecialsHost) {
    const ctx = host.ctx;
    this.sirens = new Sirens(ctx);
    this.tow = new TowHook(ctx, host);
    this.dummies = new Dummies(ctx);
    this.jingle = new Jingle(ctx);
    this.bomb = new SprinkleBomb(ctx);
    this.cannon = new WaterCannon(ctx, host);
    host.registerSpecial('siren', (_c, def) => this.sirens.hook(def));
    host.registerSpecial('firetruck', (_c, def) => combine(this.sirens.hook(def), this.cannon.hook(def)));
    host.registerSpecial('tow', (_c, def) => this.tow.hook(def));
    host.registerSpecial('dummies', (_c, def) => this.dummies.hook(def));
    host.registerSpecial('icecream', (c) => iceCreamHook(c, this.bomb, (st) => this.onIceDriven(st)));
    host.registerSpecial('electric', (c) => electricHook(c));
    registerCodexEntries();
  }

  init(): void {
    this.cannon.register();
  }

  private onIceDriven(st: 'on' | 'off' | 'boom'): void {
    if (st === 'boom' && this.iceDriven === 'on') this.jingle.windDown(0.1);
    this.iceDriven = st;
  }

  /** A spawned fleet vehicle came to life. */
  onSpawn(v: FleetVehicle): void {
    if (hasSiren(v.def)) this.sirens.add(v);
  }

  /** A spawned fleet vehicle was destroyed (FleetVehicle.onDestroyed). */
  onDeath(v: FleetVehicle): void {
    const sp = v.def.special;
    if (sp === 'icecream') {
      _p.set(0, v.colY + 1.2 * v.scale, 0).applyQuaternion(v.quaternion).add(v.position);
      this.bomb.burst(_p, v.preVel, v.scale);
      v.hidePart(PART.extras);
      if (v === this.iceNear) this.jingle.windDown(0.08 * this.nearGain(v));
    } else if (sp === 'dummies') {
      this.dummies.burstFrom(v.def, v.position, v.quaternion, v.scale, v.preVel);
    }
  }

  private nearGain(v: FleetVehicle): number {
    const d = v.position.distanceTo(this.host.ctx.engine.camera.position);
    const k = Math.max(0, 1 - d / 70);
    return k * k;
  }

  update(dt: number, realDt: number): void {
    this.sirens.update(realDt);
    this.cannon.update(dt, realDt);
    this.bomb.update(dt);
    this.dummies.update();
    // the jingle: the driven van, else the nearest spawned one within 70 m
    if (++this.frame % 15 === 0) {
      let best: FleetVehicle | null = null;
      let bd = 70 * 70;
      const cam = this.host.ctx.engine.camera.position;
      for (const v of this.host.vehicles) {
        if (v.def.special !== 'icecream' || !v.alive || v.dead) continue;
        const d = v.position.distanceToSquared(cam);
        if (d < bd) {
          bd = d;
          best = v;
        }
      }
      this.iceNear = best;
    }
    let gain = 0;
    if (this.iceDriven === 'on') gain = 0.1;
    else if (this.iceNear && this.iceNear.alive && !this.iceNear.dead) gain = 0.1 * this.nearGain(this.iceNear);
    this.jingle.set(gain, realDt);
  }

  /** Every frame in every state: silence the loops while paused / in the garage (update does not run then). */
  uiUpdate(realDt: number): void {
    const st = this.host.ctx.game.state;
    if (st !== 'paused' && st !== 'garage') return;
    this.sirens.silence(realDt);
    this.jingle.set(0, realDt);
    this.cannon.silence();
  }

  shift(dx: number, dz: number): void {
    this.bomb.shift(dx, dz);
    this.cannon.shift(dx, dz);
  }

  /** `fleet siren|tow|spray|sprinkle …` */
  command(sub: string, args: string[]): string {
    const ctx = this.host.ctx;
    if (sub === 'siren') {
      const a = args[1] ?? 'toggle';
      const on = a === 'on' ? true : a === 'off' ? false : !(this.sirens.allOn || this.sirens.drivenOn);
      const n = this.sirens.setAll(on, this.host.vehicles);
      return `sirens ${on ? 'on' : 'off'} (${n} vehicle${n === 1 ? '' : 's'}: police, ambulances, fire trucks)`;
    }
    if (sub === 'tow') {
      const def = (ctx.vehicle as { defId?: string | null }).defId;
      if (def !== 'tow' || ctx.game.mode !== 'car') return 'error: drive the tow truck first (become fleet.tow), back up to a car, then fleet tow';
      return this.tow.toggle();
    }
    if (sub === 'spray') {
      const s = parseFloat(args[1] ?? '');
      return this.cannon.spray(Number.isFinite(s) ? s : 4);
    }
    if (sub === 'sprinkle') {
      // the sprinkle bomb on its own, 25 m ahead (filming)
      const cam = ctx.engine.camera;
      cam.getWorldDirection(_p);
      _p.y = 0;
      _p.normalize().multiplyScalar(25).add(cam.position);
      try {
        const g = ctx.world.groundHeightAt(_p.x, _p.z);
        if (Number.isFinite(g)) _p.y = g + 2;
      } catch {
        /* keep camera height */
      }
      this.bomb.burst(_p, new THREE.Vector3());
      return 'sprinkle bomb 25 m ahead';
    }
    return `error: unknown fleet special "${sub}"`;
  }

  get stats(): Record<string, number | boolean> {
    return {
      sirens: this.sirens.count, towing: !!this.tow.joint, towed: this.tow.towed, dummiesLaunched: this.dummies.launched,
      sprinkleBombs: this.bomb.bursts, sprinkles: this.bomb.alive, spraying: this.cannon.active,
      water: Math.round(this.cannon.tank), soaks: this.cannon.hits, firesOut: this.cannon.extinguished,
    };
  }

  clear(): void {
    this.tow.detach('');
    this.bomb.clear();
    this.cannon.clear();
    this.dummies.clear();
    this.sirens.setAll(false, []);
  }

  dispose(): void {
    this.clear();
    this.sirens.dispose();
    this.jingle.teardown();
    this.bomb.dispose();
    this.cannon.dispose();
  }
}

let codexDone = false;
function registerCodexEntries(): void {
  if (codexDone) return;
  codexDone = true;
  registerCodex({
    id: 'V02-siren', title: 'Sirens & light bars', category: 'Vehicles', feature: 'fleet',
    pitch: 'Police cars wail, ambulances go hi-lo, the fire truck growls. The light bars flash red and blue, and with one command every service vehicle in town lights up.',
    controls: { pc: 'V in the police car, ambulance or fire truck', pad: 'SPECIAL2 (D-pad →)', phone: 'SIREN button (right column)' },
    actions: ['fleet.special'],
    tryIt: 'become fleet.police; fleet spawn police x3 ahead 30 ai cruise speed 14; fleet siren on',
  });
  registerCodex({
    id: 'V02-cannon', title: 'Fire truck water cannon', category: 'Vehicles', feature: 'fleet',
    pitch: 'A 60 m arc of water from the roof monitor: aim with the camera. It shoves cars, bowls people over, flips light things and puts out burning wrecks and wildfires in clouds of steam. 40 s of water, refills in 20 s.',
    controls: { pc: 'J or left mouse while driving the fire truck (aim with the mouse / camera)', pad: 'FIRE', phone: 'the big FIRE button' },
    tryIt: `become fleet.firetruck; fleet spawn sedan x4 ahead 30; fleet explode all; wait 2; fleet spray 6`,
  });
  registerCodex({
    id: 'V02-tow', title: 'Tow truck', category: 'Vehicles', feature: 'fleet',
    pitch: 'Back up to any car and hook it on a real rope: it rolls behind you, swings wide in the turns, and the rope snaps if you yank it too hard. Tow a burning wreck through traffic and its fire spreads to whatever it hits.',
    controls: { pc: 'G hooks / unhooks the car behind you', pad: 'SPECIAL1 (D-pad ←)', phone: 'HOOK button' },
    actions: ['fleet.special2'],
    tryIt: 'become fleet.tow; fleet spawn sedan behind 9; wait 1; fleet tow; gas 3',
  });
  registerCodex({
    id: 'V02-dummies', title: 'School bus of crash-test dummies', category: 'Vehicles', feature: 'fleet',
    pitch: '20 yellow test dummies ride the Marlin Scholar. Take it off a jump and they bail out through the windows mid-air; crash it or blow it up and they all fly.',
    controls: { pc: 'Tab ▸ Become ▸ Trucks ▸ Marlin Scholar · X explodes it', pad: 'GOD ▸ Become', phone: '☰ ▸ Become' },
    tryIt: 'teleport jump roll; become fleet.schoolbus; gas 6; turbo 3; wait 4; slowmo 0.3; wait 3',
  });
  registerCodex({
    id: 'V02-icecream', title: 'Ice-cream van (sprinkle bomb)', category: 'Vehicles', feature: 'fleet',
    pitch: 'The Vesta Scoop plays its music-box jingle until you blow it up: then it goes off in a pastel cloud of sprinkles and spinning waffle cones, and the tune winds down.',
    controls: { pc: 'Tab ▸ Become ▸ Cars ▸ Vesta Scoop · X explodes it', pad: 'GOD ▸ Become', phone: '☰ ▸ Become' },
    tryIt: 'fleet spawn icecream ahead 25; wait 3; fleet explode',
  });
}

export { CANNON_ID };
