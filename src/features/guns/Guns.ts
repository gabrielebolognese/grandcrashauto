import * as THREE from 'three';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { Casings } from './Casings';
import { GCFG } from './config';
import { Decals } from './Decals';
import { GUN_DEFS } from './defs';
import { GunCore } from './GunCore';
import { GunModels } from './models';
import { MuzzleFlash } from './MuzzleFlash';
import { GunSound } from './sound';
import type { Weapons } from '../weapons/Weapons';

const _v = new THREE.Vector3();

declare module '../../core/events' {
  interface GameEvents {
    /** X03: sustained fire broke a wall open (LOCAL position). */
    'guns.breach': { position: THREE.Vector3; weapon: string };
  }
}

/**
 * X03 · GUNS (feature `guns`, slot postCamera order 4: after X01 so its aim and host are this frame's). Registers the
 * gun defs with X01, plugs GunCore in as `Weapons.guns` (X01 keeps trigger / magazines / heat / mounts), and runs the
 * pieces: brass (Casings), bullet holes (Decals), muzzle stars (MuzzleFlash), the hood pair + held guns (GunModels),
 * the synth (GunSound). See docs/part4/X03.md.
 */
export class Guns implements FeatureSystem {
  readonly name = 'guns';
  w: Weapons | null = null;
  core: GunCore | null = null;
  casings: Casings | null = null;
  decals: Decals | null = null;
  flash: MuzzleFlash | null = null;
  models: GunModels | null = null;
  readonly sound: GunSound;
  private offs: (() => void)[] = [];
  private inited = false;
  private warmed = false;

  constructor(readonly ctx: GameContext) {
    this.sound = new GunSound(ctx);
    // X01 is created first (order 0): our defs join its registry now, so saved loadouts resolve them
    const w = ctx.weapons as Weapons | undefined;
    if (w && typeof w.registerWeapon === 'function') {
      this.w = w;
      for (const d of GUN_DEFS) w.registerWeapon(d);
      // the car starts on the twin hood guns, on foot on the minigun (fresh loadouts; old saves switch once)
      w.prefer('car', 'twinMg');
      w.prefer('truck', 'twinMg');
      w.prefer('foot', 'minigun');
    }
  }

  init(): void {
    if (this.inited) return;
    this.inited = true;
    const { ctx } = this;
    const w = this.w;
    if (!w) return;
    const q = this.qualityCaps();
    this.casings = new Casings(ctx, w.hs, Math.max(96, GCFG.casings.high | 0));
    this.decals = new Decals(ctx, Math.max(64, GCFG.decals.high | 0));
    this.flash = new MuzzleFlash(ctx, 48);
    this.models = new GunModels(ctx);
    this.casings.setLimit(q.casings);
    this.decals.setLimit(q.decals);
    this.core = new GunCore(ctx, w, this.casings, this.decals, this.flash, this.models, this.sound);
    w.guns = this.core;
    this.casings.onLand = (p, speed) => {
      if (speed > 0.8) this.sound.tink(p);
    };
    this.models.onClack = () => {
      const o = ctx.vehicle.object;
      if (o) this.sound.clack(o.getWorldPosition(_v));
    };
    this.warm();
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', ({ delta }) => {
        this.core?.shift(delta.x, delta.z);
        this.casings?.shift(delta.x, delta.z);
        this.decals?.shift(delta.x, delta.z);
        this.flash?.shift(delta.x, delta.z);
      }),
      ev.on('qualityChanged', () => {
        const c = this.qualityCaps();
        this.casings?.setLimit(c.casings);
        this.decals?.setLimit(c.decals);
      }),
      // Reset clears brass, holes and pending hits (Become keeps the holes in the walls)
      ev.on('carReset', (e) => void (e.keepScene || this.clearAll())),
      ev.on('damage.destroyed', (e) => {
        if (e?.position) this.decals?.removeNear(e.position, Math.max(2, (e.size ?? 2) * 1.1));
      }),
      ev.on('damage.restored', (e) => {
        if (!e?.near) this.decals?.clear();
        else this.decals?.removeNear(e.near, e.radius ?? 50);
      }),
    );
  }

  /** Every new material compiles behind the loading bar (after boot: in the background at once). */
  private warm(): void {
    if (this.warmed || !this.models || !this.casings || !this.decals || !this.flash) return;
    this.warmed = true;
    try {
      warmMaterials(this.ctx, [
        ...this.models.warmItems(),
        { material: this.casings.material, instanced: true, geometry: this.casings.mesh.geometry },
        { material: this.decals.material, geometry: this.decals.mesh.geometry },
        { material: this.flash.material, geometry: this.flash.mesh.geometry },
      ]);
    } catch {
      /* warm-up is best effort */
    }
  }

  private qualityCaps(): { casings: number; decals: number } {
    const lvl = (this.ctx.quality.level as string) ?? 'medium';
    const C = GCFG.casings as Record<string, number>, D = GCFG.decals as Record<string, number>;
    return { casings: C[lvl] ?? C.medium ?? 160, decals: D[lvl] ?? D.medium ?? 128 };
  }

  /** Brass, holes, rounds in flight, sparks (R, `guns clear`). */
  clearAll(): void {
    this.core?.clear();
    this.casings?.clear();
    this.decals?.clear();
    this.models?.hide();
  }

  fixedUpdate(): void {
    if (this.ctx.game.state !== 'driving' || this.ctx.replay?.active) return;
    this.core?.step();
  }

  update(dt: number): void {
    const { ctx } = this;
    const w = this.w;
    const core = this.core;
    if (!w || !core) return;
    const realDt = ctx.engine.realDt;
    const driving = ctx.game.state === 'driving';
    core.scanSoft(realDt, driving ? w.current : null);
    this.models?.update(realDt, w);
    this.casings?.update(dt);
    const D = GCFG.decals;
    this.decals?.update(w.clock, D.lifeS, D.fadeS);
    this.flash?.render(w.clock, GCFG.flash.life);
    // the minigun's motor: pitch = spin, louder while it pours (with F11 playing the guns: only the ALT spin-up
    // before the first round, F11 voices the stream and its wind-down)
    const s = w.slot;
    let spin = driving && s?.def.gun?.spinUpS ? (s.spin ?? 0) : 0;
    const firing = w.clock - w.lastShot < 0.25;
    if (this.sound.f11 && (w.clock - w.lastShot < 1.8 || !w.altHeld())) spin = 0;
    const host = w.host;
    this.sound.motorLevel(spin, firing, host ? host.object.getWorldPosition(_v) : null);
  }

  /** Stats for the agent / acceptance logs (cheap). */
  info(): Record<string, unknown> {
    const w = this.w;
    const core = this.core;
    const s = w?.slot;
    const D = GCFG.decals;
    return {
      weapon: w?.current?.id ?? null,
      host: w?.host?.kind ?? null,
      spin: s?.spin !== undefined ? Math.round(s.spin * 100) / 100 : null,
      heat: s?.def.heatMax ? Math.round((s.heat / s.def.heatMax) * 100) / 100 : null,
      overheated: (w?.overheatT ?? 0) > 0,
      inFlight: core?.live ?? 0,
      casings: this.casings?.live ?? 0,
      casingsLanded: this.casings?.landed ?? 0,
      holes: this.decals && w ? this.decals.count(w.clock, D.lifeS) : 0,
      hoodGuns: this.models ? Math.round(this.models.deploy * 100) / 100 : 0,
      held: this.models?.heldOn ?? false,
      softTarget: core?.soft?.label ?? null,
      ...(core?.stats ?? {}),
    };
  }

  dispose(): void {
    for (const f of this.offs) f();
    this.offs = [];
    if (this.w && this.w.guns === this.core) this.w.guns = null;
    this.casings?.dispose();
    this.decals?.dispose();
    this.flash?.dispose();
    this.models?.dispose();
    this.sound.dispose();
  }
}
