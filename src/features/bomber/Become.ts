import * as THREE from 'three';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import { CONFIG } from '../../config';
import type { WeaponDef, WeaponFireContext } from '../weapons/types';
import type { Weapons } from '../weapons/Weapons';
import type { StrikeSound } from '../airstrikes/sound';
import { BOMB250 } from './defs';

/**
 * P06 · BECOME THE BOMBER (Become → Planes → Stormcrow B-12). Its weapon is the BOMB BAY (X01 def `bombBay`, hosts
 * 'plane'; selected the moment you fly the Stormcrow): ALT (I / right mouse / pad ALT / phone ALT or the r1 BAY
 * button) opens / closes the clamshell doors (0.9 s), FIRE held streams 250 kg bombs from the bay (6.7 a second,
 * 60 in the bay, 20 s to reload). FIRE with the doors shut opens them first. P03's sight shows the CCIP fall line
 * while the bay is selected. Any other plane with the bomb bay selected drops them from its belly (no doors).
 */

export class BecomeBomber {
  /** Doors wanted open (0 / 1) while you fly the Stormcrow. */
  private want = 0;
  private flying = false;
  private btn: HudButtonHandle | null = null;
  private hinted = false;
  private n = 0;
  /** s spent trying to select the bay (X01's host may still be the car's for a frame or two). */
  private selectT = 99;
  readonly def: WeaponDef;

  constructor(private ctx: GameContext, private sound: StrikeSound) {
    this.def = {
      id: 'bombBay', name: 'Bomb bay', icon: '💣', hosts: ['plane'], category: 'air',
      fire: { mode: 'auto', rate: 6.7, spreadRad: 0 }, alt: 'detonate', mag: 60, reloadS: 20,
      projectile: { ...BOMB250.projectile },
      hit: { ...BOMB250.hit },
      color: 0xffc290, sound: 'none',
      blurb: 'The Stormcrow\'s bay: ALT opens / closes the doors, hold FIRE to walk a string of 250 kg bombs (CCIP line on the sight).',
      custom: (w) => this.fire(w),
      onAlt: () => this.toggle(),
    };
    // phone: r1 BAY while you fly the Stormcrow
    this.btn = ctx.ui.addButton({
      id: 'bomber.bay', slot: 'r1', label: 'BAY', icon: '🚪', modes: ['plane'], priority: 6, touchOnly: true,
      visible: () => this.flying, active: () => this.want > 0, onPress: () => this.toggle(),
    });
  }

  init(): void {
    (this.ctx.weapons as Weapons | undefined)?.registerWeapon(this.def);
  }

  private get planes(): { bayDoors?: number; currentTracked?: { bayOpen?: number } | null } {
    return this.ctx.planes as unknown as { bayDoors?: number; currentTracked?: { bayOpen?: number } | null };
  }

  toggle(): void {
    if (!this.flying) return;
    this.want = this.want > 0 ? 0 : 1;
    this.ctx.events.emit('toast', { text: this.want ? '🚪 Bay doors opening' : '🚪 Bay doors closing', ms: 900 });
  }

  private fire(w: WeaponFireContext): void {
    const { ctx } = this;
    const P = ctx.planes;
    const bomber = this.flying;
    if (bomber && (this.planes.bayDoors ?? 0) < 0.6) {
      if (this.want < 1) this.toggle();
      return;
    }
    const W = ctx.weapons as Weapons | undefined;
    if (!W) return;
    // from the bay (the Stormcrow: 3.4 m under its centre, along the bay) or the belly mount of any other plane
    if (bomber && P.visual) {
      _p.set(0, -3.4, 2.5 - (this.n % 5) * 1.6);
      P.visual.root.localToWorld(_p);
    } else _p.copy(w.muzzle);
    w.host.velocity(_v);
    _d.set(0, -1, 0);
    W.spawnProjectile({ weapon: BOMB250, position: _p, dir: _d, inherit: _v, speed: 1, exclude: w.host.excludeBody ?? undefined, host: w.host });
    this.n++;
    if (this.n % 6 === 1) {
      const g = ctx.world.groundHeightAt?.(_p.x, _p.z) ?? 0;
      const h = Math.max(10, _p.y - g);
      _a.set(_p.x + _v.x * Math.sqrt((2 * h) / Math.abs(CONFIG.physics.gravity)), g, _p.z + _v.z * Math.sqrt((2 * h) / Math.abs(CONFIG.physics.gravity)));
      this.sound.whistle(_a, Math.sqrt((2 * h) / Math.abs(CONFIG.physics.gravity)));
    }
  }

  update(dt: number): void {
    const { ctx } = this;
    const P = ctx.planes;
    const flying = ctx.game.mode === 'plane' && P.active && !P.crashed && P.currentType === 'bomber';
    if (flying !== this.flying) {
      this.flying = flying;
      this.want = 0;
      if (flying) {
        this.selectT = 0;
        if (!this.hinted) {
          this.hinted = true;
          ctx.events.emit('toast', { text: '💣 Stormcrow B-12 · ALT (I / right mouse) = bay doors · hold FIRE = bombs', ms: 3600 });
        }
      }
    }
    if (!flying) return;
    if (this.selectT < 2) {
      this.selectT += dt;
      const W = ctx.weapons as Weapons | undefined;
      if (W?.host?.kind === 'plane') {
        if (W.current?.id === this.def.id || W.select(this.def.id)) this.selectT = 99;
      }
    }
    const pl = this.planes;
    const cur = pl.bayDoors ?? 0;
    const doorS = Math.max(0.1, CONFIG.planes.bomber.bay.doorS);
    pl.bayDoors = THREE.MathUtils.clamp(cur + Math.sign(this.want - cur) * (dt / doorS), 0, 1);
    if (pl.currentTracked) pl.currentTracked.bayOpen = pl.bayDoors;
  }

  dispose(): void {
    this.btn?.remove();
    this.btn = null;
  }
}

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _d = new THREE.Vector3();
const _a = new THREE.Vector3();
