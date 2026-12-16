import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { playerSource, skySource } from '../weapons/targets';
import type { TargetSource, WeaponDef, WeaponHost, WeaponTarget } from '../weapons/types';

/**
 * S09-b · live air-defence turrets: every turret of a loaded base launches real homing SAMs through X01's projectile
 * pool (`weapons.fireFrom`: muzzle flash, smoke, launch sound, `weaponFired`, proximity fuse, sky-plane part breaks
 * through MissileSystem.strike). Targets: the sky-traffic planes within range (X01's 'sky' source, real planes only)
 * and YOU once the base is alerted (X01's 'player' target: key 'player', so P03 flares (H in a jet) decoy them).
 * Own source instances (not `weapons.targets`, which would ask every source: traffic, buildings…).
 * TODO(S09-b): T7 was asked for `ctx.missiles.addSite / removeSite` (ASK-T5-mxqrudm8); when it lands, hand the turret
 * poses to it (hostileWhen = base.alerted) and keep this as the fallback.
 */

const DEG = Math.PI / 180;
export const SAM_ID = 'bases.sam';

export const SAM_DEF: WeaponDef = {
  id: SAM_ID, name: 'Base SAM', icon: '🚀', hosts: [], category: 'launcher',
  fire: { mode: 'semi', rate: 1, spreadRad: 0.6 * DEG },
  alt: 'none', mag: 2, reloadS: 8,
  projectile: {
    kind: 'homing', speed: 540, boostS: 0.9, life: 16, model: 'missile', trail: 'smoke', flame: 1.3,
    seek: { cone: 55 * DEG, range: 7000, turnRate: 1.45, terminal: 45, fuse: 11, heat: true },
  },
  hit: { kind: 'explosion', radius: 11, impulse: 14000, fx: 'big', dp: 220, warhead: 'medium' },
  aim: 'boresight', color: 0xfff0d0, sound: 'rocket',
  blurb: 'Military base air defence: two-round salvos of heat-seeking SAMs. Flares (H) decoy them.',
};

const ZERO = new THREE.Vector3();

/** A turret's launcher (X01 host): an unparented object placed at the turret head before each launch. */
export interface SamLauncher {
  host: WeaponHost;
}

export class SamBattery {
  private sky: TargetSource | null = null;
  private player: TargetSource | null = null;
  private registered = false;
  private readonly buf: WeaponTarget[] = [];
  private readonly c = new THREE.Vector3();
  readonly stats = { launched: 0, atPlayer: 0, atSky: 0 };

  constructor(private ctx: GameContext) {}

  /** The weapon system is there and our def registered. */
  get ready(): boolean {
    const w = this.ctx.weapons;
    if (!w) return false;
    if (!this.registered) {
      this.registered = true;
      try {
        w.registerWeapon(SAM_DEF);
        this.sky = skySource(this.ctx);
        this.player = playerSource(this.ctx);
      } catch (err) {
        reportError('[bases] SAM setup', err);
        return false;
      }
    }
    return !!this.sky;
  }

  launcher(name: string): SamLauncher {
    const object = new THREE.Object3D();
    object.name = name;
    const tilt = new THREE.Vector3(0, Math.sin(0.45), Math.cos(0.45));
    const host: WeaponHost = {
      id: name, kind: 'turret', team: 'bases', object, aim: 'boresight',
      mounts: [
        { name: 'pod0', local: new THREE.Vector3(1.95, 1.75, 2.3), dir: tilt },
        { name: 'pod1', local: new THREE.Vector3(-1.95, 1.75, 2.3), dir: tilt },
      ],
      velocity: (out) => out.copy(ZERO),
      excludeBody: null,
    };
    return { host };
  }

  /**
   * Targets around a LOCAL point (5 Hz per base): the sky planes within r (+ the player when `withPlayer`).
   * Returns a reused array (copy what you keep).
   */
  gather(x: number, y: number, z: number, r: number, withPlayer: boolean): readonly WeaponTarget[] {
    const out = this.buf;
    out.length = 0;
    if (!this.ready) return out;
    this.c.set(x, y, z);
    try {
      this.sky?.collect(this.c, r, out);
      if (withPlayer) this.player?.collect(this.c, r, out);
    } catch (err) {
      reportError('[bases] SAM targets', err);
      out.length = 0;
    }
    return out;
  }

  /** One SAM from the launcher (placed at `frame`, a LOCAL world matrix) at the target. */
  fire(l: SamLauncher, frame: THREE.Matrix4, t: WeaponTarget): boolean {
    const w = this.ctx.weapons;
    if (!w || !this.ready) return false;
    const o = l.host.object;
    frame.decompose(o.position, o.quaternion, o.scale);
    o.updateMatrixWorld(true);
    try {
      t.refresh?.();
      w.fireFrom(l.host, SAM_ID, { target: t });
    } catch (err) {
      reportError('[bases] SAM launch', err);
      return false;
    }
    this.stats.launched++;
    if (t.key === 'player') this.stats.atPlayer++;
    else this.stats.atSky++;
    return true;
  }
}
