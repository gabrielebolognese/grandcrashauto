import * as THREE from 'three';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { Handoff, Playable } from '../../game/registry';
import { fleetPlayable } from '../fleet/playable';
import type { SpecialHook, VehicleDef } from '../fleet/types';
import { AbsurdFx } from './AbsurdFx';
import { ABSURD } from './config';
import { ABSURD_DEFS, BALL_TIP, buildBlade, DEF_IDS, type AbsurdCar } from './defs';
import { libMaterial } from '../../core/materials';
import { ballTruckHook } from './specials/balltruck';
import { plowHook } from './specials/plow';
import { FlyingTv, sofaHook } from './specials/sofa';
import { HamsterBall } from './HamsterBall';
import { FreeBalls } from './FreeBalls';
import { Wrecker } from './Wrecker';
import { boomSound } from './sound';
import { jetcarHook } from './specials/jetcar';
import { sledHook } from './specials/sled';
import type { AbsurdHost, ToyHook } from './types';

declare module '../../core/events' {
  interface GameEvents {
    /** V07: a vehicle crossed the sound barrier (LOCAL position). */
    'absurd.sonicBoom': { position: THREE.Vector3; speedKmh: number };
    /** V07: a toy did its thing (chute, chuteTorn, chuteAway, jetBlast, swing, cut, plow, launch…). */
    'absurd.toy': { kind: string; value: number; position: THREE.Vector3 };
  }
}

export type AbsurdKind = AbsurdCar | 'ball';
export const ABSURD_KINDS: readonly AbsurdKind[] = ['sled', 'jetcar', 'balltruck', 'plow', 'ball', 'sofa'];

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _e = new THREE.Vector3();

/**
 * V07 · Absurd vehicles (feature 'absurd'): registers the toy defs + special hooks with V01's fleet, owns the shared
 * FX meshes (AbsurdFx), the HUD meter chip, the generic sonic boom (ANY car crossing 1,235 km/h), the Become /
 * Spawn plumbing (`absurd.<kind>`) and the `absurd` command. The cars are driven by the player vehicle (fleet
 * playables, mode 'car'); the hamster ball is its own playable (slice C).
 */
export class AbsurdSystem implements FeatureSystem, AbsurdHost {
  readonly name = 'absurd';
  readonly fx: AbsurdFx;
  readonly wrecker: Wrecker;
  readonly hamster: HamsterBall;
  /** V07-b: riderless free-rolling Orbit Balls (spawn absurd.ball, `absurd balls`). */
  readonly freeBalls: FreeBalls;
  readonly tv: FlyingTv;
  private bladeMesh: THREE.Mesh | null = null;
  private bladeSeen = false;
  private meterLast = -1;
  time = 0;
  /** The hook of the absurd car being driven now (null = none). */
  live: ToyHook | null = null;
  private playables = new Map<AbsurdKind, Playable>();
  /** `absurd <kind>`: the next enter snaps to the nearest road. */
  snapToRoad = false;
  private chip: HudButtonHandle | null = null;
  private meterIcon = '';
  private meterText = '';
  private meterFrac = -1;
  private meterAt = -1;
  private chipText = '';
  private chipIcon = '';
  // sonic boom
  private armed = true;
  private boomAge = -1; // real s since the last boom (-1 = none)
  private slowLeft = 0;
  booms = 0;
  private speed = 0;
  private offs: (() => void)[] = [];

  constructor(readonly ctx: GameContext) {
    this.fx = new AbsurdFx(ctx);
    this.wrecker = new Wrecker(ctx);
    this.hamster = new HamsterBall(ctx, this);
    this.freeBalls = new FreeBalls(ctx);
    this.tv = new FlyingTv(ctx);
    this.chip = ctx.ui.addButton({
      id: 'absurd.meter', slot: 'chip', label: '', icon: '🚀', modes: ['car', 'ball'], priority: 6,
      visible: () => this.meterAt >= 0 && this.time - this.meterAt < 0.4,
      progress: () => (this.meterAt >= 0 && this.time - this.meterAt < 0.4 ? this.meterFrac : -1),
    });
  }

  // ─────────────────────────────── AbsurdHost ───────────────────────────────
  drivenScale(): number {
    const g = (this.ctx.vehicle as unknown as { gen?: { scale: number } | null }).gen;
    return g?.scale ?? 1;
  }

  meterDue(): boolean {
    if (this.time - this.meterLast < 0.16 && this.meterLast >= 0) {
      this.meterAt = this.time; // still shown
      return false;
    }
    this.meterLast = this.time;
    return true;
  }

  blade(root: THREE.Object3D | null, scale: number, lift: number): void {
    if (!root) {
      if (this.bladeMesh) this.bladeMesh.visible = false;
      return;
    }
    let m = this.bladeMesh;
    if (!m) {
      m = new THREE.Mesh(buildBlade(), libMaterial('vc.flat', this.ctx));
      m.name = 'absurd.blade';
      m.userData.owner = 'absurd';
      m.castShadow = true;
      m.receiveShadow = true;
      this.ctx.engine.scene.add(m);
      this.bladeMesh = m;
    }
    m.visible = true;
    m.quaternion.copy(root.quaternion);
    m.position.set(0, lift * scale, 0).applyQuaternion(root.quaternion).add(root.position);
    m.scale.setScalar(scale);
    this.bladeSeen = true;
  }

  meter(icon: string, frac: number, text: string): void {
    this.meterIcon = icon;
    this.meterFrac = frac;
    this.meterText = text;
    this.meterAt = this.time;
  }

  chuteTorn(): void {
    const v = this.ctx.vehicle;
    if (!v.object) return;
    _p.set(0, 1.1, -5).applyQuaternion(v.object.quaternion).add(v.object.position);
    _v.copy(v.state.velocity).multiplyScalar(0.55);
    this.ctx.fx.debrisBurst?.({ position: _p, velocity: _v, count: 18, size: 0.5, kind: 'paper' });
    this.ctx.events.emit('toast', { text: '🪂 The chute tore off: too fast!' });
  }

  event(kind: string, value: number, position?: THREE.Vector3): void {
    const pos = position ?? this.ctx.vehicle.state.position;
    this.ctx.events.emit('absurd.toy', { kind, value, position: pos.clone() });
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    const fleet = this.ctx.fleet;
    if (fleet) {
      for (const d of ABSURD_DEFS) fleet.registerDef(d);
      const wrap = (make: (def: VehicleDef) => ToyHook) => (_c: GameContext, def: VehicleDef): SpecialHook => {
        const h = make(def);
        this.live = h;
        const dispose = h.dispose;
        h.dispose = () => {
          if (this.live === h) this.live = null;
          dispose?.call(h);
        };
        return h;
      };
      fleet.registerSpecial('absurd.sled', wrap((def) => sledHook(this.ctx, this, def)));
      fleet.registerSpecial('absurd.jetcar', wrap(() => jetcarHook(this.ctx, this)));
      fleet.registerSpecial('absurd.balltruck', wrap(() => ballTruckHook(this.ctx, this, this.wrecker)));
      fleet.registerSpecial('absurd.plow', wrap(() => plowHook(this.ctx, this)));
      fleet.registerSpecial('absurd.sofa', wrap(() => sofaHook(this.ctx, this, this.tv)));
    }
    this.fx.init();
    this.wrecker.init();
    this.hamster.init();
    this.freeBalls.init();
    this.offs.push(
      this.ctx.events.on('carReset', () => {
        this.armed = true;
        // the wrecking ball re-hangs on the reset truck
        if (this.live?.kind === 'balltruck') this.wrecker.remove();
      }),
      this.ctx.events.on('originShift', ({ delta }) => {
        this.wrecker.originShift(delta.x, delta.z);
        this.hamster.originShift(delta.x, delta.z);
        this.freeBalls.originShift(delta.x, delta.z);
      }),
    );
  }

  fixedUpdate(dt: number): void {
    // the wrecking ball: hung from the driven Bramble Swing, or flying free after a cut
    const truck = this.live?.kind === 'balltruck' && this.ctx.game.mode === 'car' ? this.ctx.vehicle.chassis : null;
    if (truck || this.wrecker.exists) this.wrecker.fixedUpdate(dt, truck, this.drivenScale());
    this.tv.step(dt);
    this.freeBalls.fixedUpdate(dt);
    if (this.ctx.control.active === this.hamster) this.hamster.fixedUpdate(dt);
    // the sonic boom: any car (absurd or not) crossing machKmh, rearmed below rearmKmh
    const ctx = this.ctx;
    const v = ctx.vehicle;
    const b = ctx.game.mode === 'car' && v.active && !v.state.exploded ? v.chassis : null;
    if (!b) {
      this.speed = 0;
      return;
    }
    const lv = b.linvel(_rv);
    this.speed = Math.sqrt(lv.x * lv.x + lv.y * lv.y + lv.z * lv.z);
    const kmh = this.speed * 3.6;
    const B = ABSURD.boom;
    if (this.armed && kmh >= B.machKmh) {
      this.armed = false;
      this.boom(kmh);
    } else if (!this.armed && kmh < B.rearmKmh) this.armed = true;
    void dt;
  }

  /** Mach 1: vapour cone, the N-wave, every window within 250 m, a D01 shake, slow-mo, people knocked down. */
  boom(kmh: number): void {
    const ctx = this.ctx;
    const B = ABSURD.boom;
    const st = ctx.vehicle.state;
    const pos = _p.copy(st.position);
    this.booms++;
    this.boomAge = 0;
    ctx.events.emit('absurd.sonicBoom', { position: pos.clone(), speedKmh: kmh });
    ctx.glass?.shatterSphere(pos, B.glassR);
    ctx.damage?.apply({ position: pos.clone(), radius: B.shakeR, impulse: B.shakeImpulse, kind: 'shake', source: 'absurd.sonicBoom', sourceRef: ctx.vehicle });
    try {
      ctx.cameraRig.shake(1.2, 0.9);
    } catch {
      /* camera */
    }
    ctx.game.holdTimeScale('absurd.boom', B.slowmo);
    this.slowLeft = B.slowmoS;
    boomSound(ctx);
    // vapour shed into the air (a ring of mist lagging behind) + a dust ring off the ground
    const fx = ctx.fx;
    _v.copy(st.velocity).multiplyScalar(0.35);
    for (let i = 0; i < 14; i++) {
      const a = (i / 14) * Math.PI * 2;
      _e.set(Math.cos(a) * 2.2, 1 + Math.sin(a) * 1.6, -2).applyQuaternion(ctx.vehicle.object?.quaternion ?? _q0).add(pos);
      fx.mist?.(_e, _v, 2.2);
    }
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2;
      _e.set(pos.x + Math.cos(a) * 7, pos.y, pos.z + Math.sin(a) * 7);
      fx.dust(_e, 1.4, 0xf3ece0);
    }
    ctx.ragdolls?.impulseAt(pos, 40, 7, 0.5);
    ctx.npcs.knockNearest?.(pos, 8, 7);
    ctx.events.emit('bigMoment', { position: pos.clone(), score: 2.2, kind: 'sonicBoom', radius: 40 });
    ctx.events.emit('toast', { text: `💥 SONIC BOOM · ${Math.round(kmh)} km/h` });
  }

  postStep(): void {
    this.wrecker.postStep();
    this.tv.postStep();
    this.freeBalls.postStep();
    this.hamster.postStep();
  }

  update(dt: number, interp = 1): void {
    const ctx = this.ctx;
    this.time += dt;
    this.wrecker.update(interp, this.tipWorld());
    this.tv.update(interp);
    this.freeBalls.update(interp);
    if (ctx.control.active === this.hamster) this.hamster.update(dt, interp);
    if (!this.bladeSeen && this.bladeMesh) this.bladeMesh.visible = false;
    this.bladeSeen = false;
    const real = ctx.engine.realDt;
    if (this.slowLeft > 0 && (this.slowLeft -= real) <= 0) ctx.game.holdTimeScale('absurd.boom', null);
    // vapour cone: the boom envelope (0.8 s), a flicker in the transonic band
    let alpha = 0;
    if (this.boomAge >= 0) {
      this.boomAge += real;
      const a = this.boomAge;
      alpha = a < 0.06 ? a / 0.06 : Math.max(0, 1 - (a - 0.06) / 0.9);
      if (a > 1.2) this.boomAge = -1;
    }
    const kmh = this.speed * 3.6;
    const M = ABSURD.boom.machKmh;
    if (kmh > M - 140 && kmh < M + 90) alpha = Math.max(alpha, 0.32 * (1 - Math.abs(kmh - M) / 140) * (0.6 + 0.4 * Math.sin(this.time * 41)));
    const v = ctx.vehicle;
    if (alpha > 0.01 && v.object && v.active) {
      const g = (v as unknown as { gen?: { def: VehicleDef } | null }).gen;
      const L = g?.def.body.length ?? 4.6;
      const W = g?.def.body.width ?? 1.9;
      const H = g?.def.body.height ?? 1.4;
      if (!this.fx.posedNow) this.fx.pose(v.object, this.drivenScale());
      this.fx.vapourCone(L * 0.18, H * 0.55, Math.max(W, H) * 1.05, L * 1.05, alpha);
    } else this.fx.vapourCone(0, 0, 0, 0, 0);
    this.fx.frame(real);
    this.updateChip();
  }

  private readonly tip = new THREE.Vector3();
  /** The boom tip of the driven ball truck (world, LOCAL), or null. */
  private tipWorld(): THREE.Vector3 | null {
    const root = this.ctx.vehicle.object;
    if (this.live?.kind !== 'balltruck' || !root) return null;
    return this.tip.copy(BALL_TIP).multiplyScalar(this.drivenScale()).applyQuaternion(root.quaternion).add(root.position);
  }

  private updateChip(): void {
    const c = this.chip;
    if (!c) return;
    if (this.meterText !== this.chipText) {
      this.chipText = this.meterText;
      c.setLabel(this.meterText);
    }
    if (this.meterIcon !== this.chipIcon) {
      this.chipIcon = this.meterIcon;
      c.setIcon(this.meterIcon);
    }
  }

  /** `absurd stats` / agent state. */
  stats(): Record<string, unknown> {
    const kmh = this.speed * 3.6;
    const free = this.freeBalls.count ? { freeBalls: this.freeBalls.stats() } : {};
    if (this.ctx.control.active === this.hamster) return { driving: 'ball', booms: this.booms, ...this.hamster.stats(), ...free };
    return { driving: this.live?.kind ?? null, speedKmh: Math.round(kmh), mach: +(this.speed / 343).toFixed(3), booms: this.booms, ...(this.live?.stats() ?? {}), ...free };
  }

  // ─────────────────────────────── playables ───────────────────────────────
  playable(kind: AbsurdKind): Playable {
    let p = this.playables.get(kind);
    if (p) return p;
    if (kind === 'ball') return this.hamster;
    const id = `absurd.${kind}`;
    p = fleetPlayable(this.ctx, DEF_IDS[kind], id);
    const enter = p.enter.bind(p);
    p.enter = (h: Handoff) => enter(this.snapped(h));
    this.playables.set(kind, p);
    return p;
  }

  /** `absurd <kind>`: the enter pose on the nearest road (heading along it). */
  private snapped(h: Handoff): Handoff {
    if (!this.snapToRoad) return h;
    this.snapToRoad = false;
    try {
      const r = this.ctx.world.findRespawn(h.position, h.yaw);
      h.position.set(r.position.x, r.position.y, r.position.z);
      h.yaw = r.yaw;
      h.velocity.set(0, 0, 0);
      h.grounded = true;
      h.agl = 0;
    } catch {
      /* no road: here */
    }
    return h;
  }

  /** `absurd <kind>`: become it on the nearest road. */
  become(kind: AbsurdKind): string {
    if (kind === 'ball') this.hamster.snapToRoad = true;
    else this.snapToRoad = true;
    const id = `absurd.${kind}`;
    const c = this.ctx.control as unknown as { becomeNow?(id: string): string };
    if (c.becomeNow) return c.becomeNow(id);
    void this.ctx.control.become(id);
    return `becoming ${id}`;
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    this.ctx.game.holdTimeScale('absurd.boom', null);
    this.fx.dispose();
    this.wrecker.dispose();
    this.hamster.dispose();
    this.freeBalls.dispose();
    this.tv.dispose();
    if (this.bladeMesh) {
      this.bladeMesh.removeFromParent();
      this.bladeMesh.geometry.dispose();
    }
  }
}

const _q0 = new THREE.Quaternion();
const _rv = { x: 0, y: 0, z: 0 };
