import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { FeatureSave } from '../../core/Save';
import type { FireHandle, GameContext, TrailHandle } from '../../game/contracts';
import { findPlayable } from '../../game/control/ControlManager';
import { blankHandoff } from '../../game/control/carPlayable';
import { registry, type Handoff, type PlayableDef, type PlayableGroup } from '../../game/registry';
import { cloneBuild, type CarModelId } from '../../vehicle/CarBuild';
import { halfLengthOf, halfWidthOf, heightOver, leaveCarTwin, leaveWreck, spotBeside, type CarTwin } from './cars';
import { BECOME } from './config';
import { applyRules, RULE_TEXT, type RuleKind, type RuleOut } from './rules';
import { SwapFx } from './SwapFx';
import { len3 } from '../../core/math';

/**
 * G03 · Become anything, the swap. One path for the command, the god menu's Become tab and the quick list:
 * resolve the name → where you are (Z00 hand-off) → the rules (rules.ts: lift into the air, fall, hover, altitude
 * chips) → leave-behind (a car-mode → car-mode swap at speed leaves your old car's fleet twin rolling on; an exploded
 * car stays a burnt-out wreck where it lies; planes are handed over by the plane system itself) → Z00 ControlManager
 * swaps the controllable → a fresh car never stands in the wreck you left (a free spot beside it) → cars that should
 * be in the air are lifted back after their reset → the swap moment (flash, shimmer shell, whoomp, FOV punch, camera
 * eases from the old view) → recents (quick list) → a car you left mid-air gets a 👁 WATCH IT offer (director follow).
 */

export interface BecomeOpts {
  /** Altitude chip, m above the ground (null / undefined = here). */
  agl?: number | null;
  /** Forced speed (m/s) along your heading. */
  speed?: number;
  /** Always leave the old one behind (even slow) · never leave it (it parks / goes home). */
  keep?: boolean;
  drop?: boolean;
  /** No toast (scripts that toast themselves). */
  quiet?: boolean;
}

/** A recent / favourite pick: playable id + altitude chip (null = here). */
export interface Pick {
  id: string;
  agl: number | null;
}

export interface BecomeSave {
  recent: Pick[];
  /** Pinned combos (quick list ★ / `become pin`). */
  fav: Pick[];
}

export const BECOME_SAVE: BecomeSave = { recent: [], fav: [] };

const GROUP_ACCENT: Partial<Record<PlayableGroup, string>> = {
  Cars: '#ffb38a', Trucks: '#ffe39a', Machines: '#ffe39a', Planes: '#8fd0ec', Jets: '#5cc8d6', Helicopters: '#9ee0c8',
  Ships: '#5cc8d6', Characters: '#f39ac2', Other: '#b8a6e8',
};

/** Other lanes name kinds differently in recipes ("jet.viper", "car.taxi", "truck.tanker"): kind → registry prefixes. */
const KIND_ALIASES: Record<string, string[]> = {
  jet: ['plane'], fighter: ['plane'], plane: ['jet'], car: ['fleet'], vehicle: ['fleet'], truck: ['trucks', 'fleet'],
  trucks: ['fleet'], heli: ['helicopter', 'helis'], helicopter: ['heli', 'helis'], ship: ['ships', 'boat'], boat: ['ship', 'ships'],
  hero: ['heroes', 'char'], character: ['char', 'hero'],
};

/** id / alias / name → a registered playable ("jumbo" → plane.jumbo, "jet.viper" → plane.viper, "taxi" → fleet.taxi). */
export function resolvePlayable(q: string): PlayableDef | undefined {
  const s = q.toLowerCase().trim().replace(/\s+/g, ' ');
  if (!s) return undefined;
  const exact = registry.playable(s);
  if (exact) return exact;
  const dot = s.indexOf('.');
  if (dot > 0) {
    const rest = s.slice(dot + 1);
    for (const k of KIND_ALIASES[s.slice(0, dot)] ?? []) {
      const d = registry.playable(`${k}.${rest}`);
      if (d) return d;
    }
  }
  const all = registry.playables();
  const tail = dot > 0 ? s.slice(dot + 1) : s;
  const seg = all.find((p) => p.id.slice(p.id.lastIndexOf('.') + 1) === tail);
  if (seg) return seg;
  const named = all.find((p) => p.name.toLowerCase() === s || p.name.toLowerCase().startsWith(s + ' ('));
  if (named) return named;
  return findPlayable(s);
}

const KMH = 3.6;
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _spot = new THREE.Vector3();
const _off = new THREE.Vector3();

/** Flames carried over onto a wreck you left (a trail dying down into V01's smoulder; a plain fire without trails). */
interface Burn {
  twin: CarTwin;
  h: FireHandle;
  trail: TrailHandle | null;
  proxy: THREE.Object3D;
  t: number;
  t0: number;
}
/** Rapier writes velocities into this (no allocation per frame). */
const _lv = { x: 0, y: 0, z: 0 };

export class Swapper {
  readonly fx: SwapFx;
  readonly store: FeatureSave<BecomeSave>;
  /** The garage model the player vehicle wears when it is not your garage build (car.<model>), else null. */
  carModel: CarModelId | null = null;
  swaps = 0;
  lastRule: RuleKind | '' = '';
  lastFrom = '';
  /** Cars left rolling (fleet twins) and wrecks left lying, newest last. */
  readonly twins: CarTwin[] = [];
  /** Burnt-out wrecks left this session (Become out of an exploded car). */
  wrecks = 0;
  private readonly burns: Burn[] = [];
  private readonly h0: Handoff = blankHandoff();
  private readonly h1: Handoff = blankHandoff();
  private readonly h2: Handoff = blankHandoff();
  private readonly r: RuleOut = { airborne: false, rule: 'ground' };
  private readonly camFrom = { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), fov: 60 };
  private readonly at = new THREE.Vector3();
  // WATCH IT (a car you left in the air): the director follows a proxy we move every frame
  private readonly proxy = new THREE.Object3D();
  private watchPos: (() => THREE.Vector3 | null) | null = null;
  private watchVel: (() => THREE.Vector3 | null) | null = null;
  private watchUntil = 0;
  private realT = 0;

  constructor(private readonly ctx: GameContext) {
    this.fx = new SwapFx(ctx);
    this.store = ctx.save.feature<BecomeSave>('become', BECOME_SAVE);
    this.proxy.name = 'become.watchProxy';
  }

  init(): void {
    this.fx.init();
  }

  dispose(): void {
    this.fx.dispose();
    this.stopBurns();
    this.twins.length = 0;
    this.watchPos = this.watchVel = null;
  }

  /** What you are now (car.<model> for a garage model you became, else Z00's active playable). */
  currentId(): string {
    const { ctx } = this;
    const a = ctx.control?.active;
    if (!a) return 'car';
    if (ctx.game.mode === 'car' && a.id === 'car' && this.carModel) {
      if (ctx.vehicle.build?.model === this.carModel) return `car.${this.carModel}`;
      this.carModel = null;
    }
    return a.id;
  }

  onCarModel(model: CarModelId): void {
    this.carModel = model;
  }

  /** The garage drove a new build in: it is yours again. */
  garageReset(): void {
    this.carModel = null;
  }

  // ─────────────────────────────── the swap ───────────────────────────────
  private turn = 0;

  become(q: string, o: BecomeOpts = {}): string {
    const { ctx } = this;
    const def = resolvePlayable(q);
    if (!def) {
      const some = registry.playables().slice(0, 14).map((p) => p.id).join(', ');
      return `error: nothing called "${q}" to become. Try: ${some}… ("playables" lists them all)`;
    }
    // T1 hook (Z12): its code loads on first use: fetch it, then swap (unless you changed into something else meanwhile)
    const lazy = ctx.lazy;
    const need = lazy?.playableNeeds(def);
    const turn = ++this.turn;
    if (lazy && need) {
      lazy.announce(def);
      void lazy.load(need, () => {
        if (turn !== this.turn) return;
        const r = this.become(def.id, o);
        if (r.startsWith('error')) ctx.events.emit('toast', { text: r, ms: 2400 });
      });
      return `becoming ${def.name}: loading, one moment`;
    }
    const st = ctx.game.state;
    if (st === 'paused') ctx.game.resume();
    else if (st !== 'driving') ctx.game.play();
    if (ctx.game.state !== 'driving') return 'error: cannot take control now';
    if (ctx.features.teleport?.busy) return 'error: a teleport is landing: try again in a second';
    const active = ctx.control.active;
    const cur = this.currentId();
    const chip = o.agl !== undefined && o.agl !== null && Number.isFinite(o.agl) ? Math.max(0, o.agl) : null;
    if (def.id === cur && chip === null && o.speed === undefined && !active.crashed) {
      if (!o.quiet) ctx.events.emit('toast', { text: `${def.icon} You are already ${def.name}`, ms: 1300 });
      return `already ${def.name}: nothing changed (add a height: become ${def.id} agl 3000)`;
    }
    // 1. where you are, and the view before the swap
    const h = ctx.control.handoff(this.h0);
    const cam = ctx.engine.camera;
    this.camFrom.pos.copy(cam.position);
    this.camFrom.quat.copy(cam.quaternion);
    this.camFrom.fov = cam.fov;
    const f = active.focus;
    this.at.copy(f ?? h.position);
    const prevMode = ctx.game.mode;
    const leftSize = prevMode === 'plane' ? 16 : prevMode === 'car' ? 2.6 : prevMode === 'foot' ? 1.1 : 3;
    // 2. the rules
    const r = applyRules(h, def, chip, this.r);
    if (o.speed !== undefined && Number.isFinite(o.speed)) r.speed = Math.max(0, o.speed);
    // 3. leave-behind: a car-mode swap would teleport the one vehicle you drive → its fleet twin rolls on instead.
    //    An exploded car (into a car from anything: right away, or later from foot / a plane) stays a burnt-out wreck
    //    where it lies instead of turning into the new car (spec: "fresh controllable, wreck stays").
    const fast = h.velocity.length() > BECOME.minSpeed || h.agl > BECOME.minAgl;
    let twin: CarTwin | null = null;
    const veh = ctx.vehicle;
    const rig = !!veh.playable?.id.startsWith('trucks.'); // a semi + trailer: the trailer hangs on the rig (no twin)
    if (def.mode === 'car' && BECOME.leaveBehind && !o.drop && !rig && veh.active) {
      if (veh.state.exploded) {
        if (BECOME.wreckStays) twin = leaveWreck(ctx);
      } else if (prevMode === 'car' && (fast || o.keep)) twin = leaveCarTwin(ctx, halfLengthOf(ctx, def.id));
    }
    // planes: the plane system reads leaveBehind / minSpeed / minAgl at the hand-over (session override for keep / drop)
    const saved = { lb: BECOME.leaveBehind, ms: BECOME.minSpeed, ma: BECOME.minAgl };
    if (o.drop) BECOME.leaveBehind = false;
    if (o.keep) {
      BECOME.leaveBehind = true;
      BECOME.minSpeed = 0;
      BECOME.minAgl = 0;
    }
    // 4. Z00 swaps the controllable
    let rep: string;
    let backToGarage = false;
    try {
      if (def.id === 'car' && this.carModel && ctx.game.mode === 'car' && ctx.vehicle.active && !ctx.vehicle.playable) {
        // same vehicle, your garage build again (Z00 sees "already the car": it only re-places it)
        ctx.vehicle.applyBuild(cloneBuild(ctx.save.data.garage.current));
        backToGarage = true;
      }
      const cm = ctx.control as { becomeNow?: (id: string, o?: object) => string };
      const opts = { agl: r.agl, speed: r.speed };
      if (cm.becomeNow) rep = cm.becomeNow(def.id, opts);
      else {
        void ctx.control.become(def.id, opts);
        rep = `becoming ${def.name}`;
      }
    } catch (err) {
      rep = `error: ${(err as Error)?.message ?? err}`;
    } finally {
      BECOME.leaveBehind = saved.lb;
      BECOME.minSpeed = saved.ms;
      BECOME.minAgl = saved.ma;
    }
    if (rep.startsWith('error')) {
      twin?.handle.despawn();
      return rep;
    }
    if (def.mode === 'car' && !def.id.startsWith('car.')) this.carModel = null;
    if (backToGarage) {
      this.carModel = null;
      rep = `you are now ${def.name}`;
      ctx.events.emit('controlChanged', { id: def.id, mode: def.mode });
      if (!o.quiet) ctx.events.emit('toast', { text: `${def.icon} ${def.name}`, ms: 1300 });
    }
    // 5. a fresh car never stands in the wreck you left; cars that belong in the air: the vehicle's reset put them on
    //    the ground, lift them back
    const fin = this.finalHandoff(h, r);
    if (twin?.wreck) this.besideWreck(twin, def, fin, r, chip);
    if (def.mode === 'car' && r.airborne) this.liftCar(fin);
    if (twin) {
      this.twins.push(twin);
      while (this.twins.length > 4) this.twins.shift();
      if (twin.wreck) {
        this.wrecks++;
        this.burnOn(twin);
      }
    }
    // 6. the swap moment
    this.fx.play(this.at, leftSize, GROUP_ACCENT[def.group]);
    // you acted: a director shot hands the camera back (its own cancel: it resets its phase); the ease starts from
    // the frame that was on screen. Other overrides (free cam / photo mode) stay: the ease waits under them.
    if (ctx.director?.shot) ctx.director.cancel();
    ctx.cameraRig.swapEase?.(this.camFrom, BECOME.easeS, BECOME.punchFov, BECOME.punchS);
    ctx.events.emit('vibrate', { pattern: [14, 40, 22] });
    this.swaps++;
    this.lastRule = r.rule;
    this.lastFrom = cur;
    this.pushRecent(def.id, chip);
    ctx.events.emit('become.swapped', { from: cur, to: def.id, rule: r.rule, agl: Math.round(chip ?? fin.agl) });
    // 7. the car you left in the air: WATCH IT
    this.offerCar(prevMode, def, twin, h);
    const lb = twin ? (twin.wreck ? ` · your burnt-out ${twin.name} stays where it lies` : ` · your old car rolls on (${twin.name})`) : '';
    return `${rep} · ${RULE_TEXT[r.rule]}${r.speed !== undefined ? ` at ${Math.round(r.speed * KMH)} km/h` : ''}${lb}`;
  }

  /** The hand-off as Z00 applies agl / speed (for the car lift). */
  private finalHandoff(h: Handoff, r: RuleOut): Handoff {
    const o = this.h1;
    o.position.copy(h.position);
    o.velocity.copy(h.velocity);
    o.yaw = h.yaw;
    o.pitch = h.pitch;
    o.agl = h.agl;
    o.grounded = h.grounded;
    if (r.agl !== undefined) {
      o.position.y += r.agl - h.agl;
      o.agl = r.agl;
      o.grounded = r.agl <= 0.5;
    }
    if (r.speed !== undefined) o.velocity.set(Math.sin(h.yaw) * r.speed, h.velocity.y, Math.cos(h.yaw) * r.speed);
    return o;
  }

  /**
   * The fresh car never stands in the wreck you left (they would be pushed apart violently). Near the ground (a
   * wreck lying or just thrown up by its blast): a free spot beside it, its heading, standing still (or at the asked
   * speed), through Z00's place (a semi brings its trailer); the report says 'ground'. An exploded car falling from
   * higher up (> fallAgl): a car width to its right, same momentum, both fall. Arriving elsewhere (a drop from the
   * sky, far away on foot) = nothing to do.
   */
  private besideWreck(w: CarTwin, def: PlayableDef, fin: Handoff, r: RuleOut, chip: number | null): void {
    const { ctx } = this;
    if (ctx.game.mode !== 'car' || !ctx.vehicle.active) return;
    const hl = halfLengthOf(ctx, def.id);
    const hw = halfWidthOf(ctx, def.id);
    const reach = Math.max(w.halfLength, w.halfWidth) + Math.max(hl, hw) + BECOME.carGap;
    if (fin.position.distanceToSquared(w.position) > reach * reach) return;
    const yaw = w.yaw;
    if (r.airborne && (chip !== null || heightOver(ctx, w.position) > BECOME.fallAgl)) {
      const side = w.halfWidth + hw + BECOME.wreckGap;
      fin.position.x -= Math.cos(yaw) * side;
      fin.position.z += Math.sin(yaw) * side;
      return; // liftCar puts it there
    }
    let yawP = yaw;
    if (!spotBeside(ctx, w, yaw, hl, hw, _spot)) {
      // nothing free beside it (a roof, a ledge, a jam): the game's own respawn point, a car length on if that is the wreck
      try {
        const rp = ctx.world.findRespawn(w.position, yaw);
        _spot.set(rp.position.x, rp.position.y, rp.position.z);
        yawP = rp.yaw;
      } catch {
        _spot.copy(w.position);
      }
      const dx = _spot.x - w.position.x;
      const dz = _spot.z - w.position.z;
      if (dx * dx + dz * dz < reach * reach) {
        _spot.x += Math.sin(yawP) * reach;
        _spot.z += Math.cos(yawP) * reach;
        _spot.y = this.groundY(_spot.x, _spot.z);
      }
    }
    const p = this.h2;
    p.position.set(_spot.x, _spot.y + 0.05, _spot.z);
    p.yaw = yawP;
    p.pitch = 0;
    p.agl = 0;
    p.grounded = false; // the surface the ray found (a deck, a bridge), not world.groundHeightAt's lowest one
    const sp = r.speed;
    if (sp !== undefined) p.velocity.set(Math.sin(yawP) * sp, 0, Math.cos(yawP) * sp);
    else p.velocity.set(0, 0, 0);
    try {
      ctx.control.place(p);
    } catch {
      return; // it stays where Z00 put it
    }
    r.airborne = false;
    r.rule = 'ground';
    fin.position.copy(p.position);
    fin.velocity.copy(p.velocity);
    fin.yaw = yawP;
    fin.agl = 0;
    fin.grounded = true;
  }

  // ─────────────────────────────── the flames carry over ───────────────────────────────
  /** The wreck you left burns on where it lies (it was on fire a second ago), dying down into V01's embers + smoke. */
  private burnOn(w: CarTwin): void {
    const { ctx } = this;
    const T = BECOME.wreckBurnS;
    if (!(T > 0) || !w.handle.alive) return;
    while (this.burns.length >= 2) this.stopBurn(this.burns.shift()!);
    const d = w.handle.def;
    const s = w.halfLength / Math.max(0.5, d.body.length * 0.5);
    const proxy = new THREE.Object3D();
    proxy.name = 'become.wreckFire';
    this.poseProxy(proxy, w);
    ctx.engine.scene.add(proxy);
    _off.set(0, d.body.height * 0.45 * s, d.body.length * 0.22 * s); // the engine bay
    const size = Math.max(0.8, s) * (d.body.length > 6 ? 1.4 : 1);
    const trail = ctx.fx.attachTrail?.(proxy, _off, { fire: 1, smoke: 1, size }) ?? null;
    const h = trail ?? ctx.fx.attachFire(proxy, _off, size);
    const t = trail ? T : T * 0.6;
    this.burns.push({ twin: w, h, trail, proxy, t, t0: t });
  }

  private poseProxy(p: THREE.Object3D, w: CarTwin): void {
    const hd = w.handle as unknown as { position: THREE.Vector3; quaternion?: THREE.Quaternion };
    p.position.copy(hd.position);
    if (hd.quaternion) p.quaternion.copy(hd.quaternion);
  }

  private stepBurns(dt: number): void {
    for (let i = this.burns.length - 1; i >= 0; i--) {
      const b = this.burns[i];
      b.t -= dt;
      const hd = b.twin.handle;
      // out when burnt down, gone, or repaired (fleet repair / restoreAll: dead again false)
      if (b.t <= 0 || !hd.alive || (hd as unknown as { dead?: boolean }).dead === false) {
        this.stopBurn(b);
        this.burns.splice(i, 1);
        continue;
      }
      this.poseProxy(b.proxy, b.twin);
      if (b.trail) {
        const k = b.t / b.t0;
        b.trail.setIntensity(k * k, 0.35 + 0.65 * k);
      }
    }
  }

  private stopBurn(b: Burn): void {
    b.h.stop();
    b.proxy.removeFromParent();
  }

  private stopBurns(): void {
    for (const b of this.burns) this.stopBurn(b);
    this.burns.length = 0;
  }

  /** Cars dropped from a height (G02's lift): set the chassis back to the hand-off pose + velocity after the reset. */
  private liftCar(h: Handoff): void {
    const { ctx } = this;
    if (ctx.game.mode !== 'car') return;
    const b = ctx.vehicle.chassis;
    if (!b || !b.isEnabled()) return; // still frozen until the terrain is there: it lands on the ground instead
    try {
      b.setTranslation({ x: h.position.x, y: h.position.y, z: h.position.z }, true);
      b.setLinvel({ x: h.velocity.x, y: h.velocity.y, z: h.velocity.z }, true);
    } catch {
      /* body gone */
    }
  }

  // ─────────────────────────────── recents / favourites ───────────────────────────────
  private pushRecent(id: string, agl: number | null): void {
    this.store.update((d) => {
      d.recent = [{ id, agl }, ...d.recent.filter((p) => p.id !== id || p.agl !== agl)].slice(0, 16);
    });
  }

  isPinned(id: string, agl: number | null): boolean {
    return this.store.data.fav.some((p) => p.id === id && p.agl === agl);
  }

  /** ★ a combo for the quick list (again = unpin). Returns the new state. */
  togglePin(id: string, agl: number | null): boolean {
    const on = !this.isPinned(id, agl);
    this.store.update((d) => {
      d.fav = d.fav.filter((p) => !(p.id === id && p.agl === agl));
      if (on) d.fav.unshift({ id, agl });
      d.fav = d.fav.slice(0, 16);
    });
    return on;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number, realDt: number): void {
    this.realT += realDt;
    this.fx.update(realDt);
    if (this.burns.length) this.stepBurns(dt);
    // twins: parked once they stopped (they sleep), forgotten once gone
    for (let i = this.twins.length - 1; i >= 0; i--) {
      const t = this.twins[i];
      const hd = t.handle;
      if (!hd.alive) {
        this.twins.splice(i, 1);
        continue;
      }
      const b = hd.body;
      const lv = b ? b.linvel(_lv) : null;
      const sp = lv ? len3(lv.x, lv.y, lv.z) : 0;
      t.still = sp < 0.8 ? t.still + dt : 0;
      if (t.still > 2) {
        hd.setAi('parked');
        this.twins.splice(i, 1);
      }
    }
    // WATCH IT proxy follows the car
    if (this.watchPos) {
      const p = this.watchPos();
      if (p) this.proxy.position.copy(p);
      if (this.realT > this.watchUntil + 120) this.watchPos = this.watchVel = null; // long over
    }
  }

  originShift(dx: number, dz: number): void {
    for (const t of this.twins) {
      t.position.x -= dx;
      t.position.z -= dz;
    }
    this.proxy.position.x -= dx;
    this.proxy.position.z -= dz;
  }

  clear(): void {
    this.fx.clear();
    this.stopBurns();
  }

  // ─────────────────────────────── WATCH IT (a car you left mid-air) ───────────────────────────────
  private offerCar(prevMode: string, def: PlayableDef, twin: CarTwin | null, h: Handoff): void {
    const { ctx } = this;
    const d = ctx.director;
    if (!d?.offer || !d.follow || prevMode !== 'car' || h.agl < 6) return;
    // h.agl is measured to the LOWEST ground (a street under a deck): a twin / wreck on a bridge is not in the air
    if (twin && heightOver(ctx, twin.position) < 6) return;
    let pos: () => THREE.Vector3 | null;
    let vel: () => THREE.Vector3 | null;
    if (twin) {
      const hd = twin.handle;
      pos = () => (hd.alive ? hd.position : null);
      vel = () => {
        const b = hd.alive ? hd.body : null;
        if (!b) return null;
        const lv = b.linvel(_lv);
        return _w.set(lv.x, lv.y, lv.z);
      };
    } else if (def.mode !== 'car' && ctx.vehicle.active) {
      // you left the real car (into a jet, on foot…): it flies on by itself
      pos = () => (ctx.vehicle.active ? ctx.vehicle.state.position : null);
      vel = () => (ctx.vehicle.active ? ctx.vehicle.state.velocity : null);
    } else return;
    const p0 = pos();
    if (!p0) return;
    this.proxy.position.copy(p0);
    this.watchPos = pos;
    this.watchVel = vel;
    const eta = this.predictLanding(_v.copy(p0), vel());
    const seconds = Math.min(9, Math.max(3, (eta > 0 ? eta : 4) + 1.5));
    this.watchUntil = this.realT + seconds;
    d.offer({ id: 'become.car', label: 'WATCH IT', icon: '👁', seconds, run: () => this.watchCar() });
  }

  /** Follow the car you left down to where it lands (director). */
  watchCar(): string {
    const { ctx } = this;
    const d = ctx.director;
    const pos = this.watchPos;
    const vel = this.watchVel;
    if (!d?.follow || !pos || !vel) return 'error: no car of yours in the air';
    const p = pos();
    if (!p) return 'error: it is gone';
    d.offer?.(null, 'become.car');
    this.proxy.position.copy(p);
    return d.follow({
      subject: this.proxy,
      size: 5,
      kind: 'car',
      maxSeconds: 20,
      predict: (out) => {
        const q = pos();
        if (!q) return -1;
        out.copy(q);
        return this.predictLanding(out, vel());
      },
      alive: () => {
        const q = pos();
        if (!q) return false;
        if (q === ctx.vehicle.state.position && ctx.vehicle.state.exploded) return false;
        return q.y - this.groundY(q.x, q.z) > 1.6;
      },
      velocity: (out) => {
        const v = vel();
        return v ? out.copy(v) : null;
      },
    });
  }

  /** Ballistic landing of a point at `p` moving at `v` (writes the landing into p, returns game s; -1 = unknown). */
  private predictLanding(p: THREE.Vector3, v: THREE.Vector3 | null): number {
    if (!v) return -1;
    const g = Math.abs(CONFIG.physics.gravity) || 9.81;
    let t = 0;
    let gy = this.groundY(p.x, p.z);
    for (let i = 0; i < 3; i++) {
      // y(t) = p.y + v.y t − g t² / 2 = gy
      const a = 0.5 * g;
      const b = -v.y;
      const c = gy - p.y;
      const disc = b * b - 4 * a * c;
      if (disc < 0) return -1;
      t = (-b + Math.sqrt(disc)) / (2 * a);
      if (!(t > 0)) return -1;
      gy = this.groundY(p.x + v.x * t, p.z + v.z * t);
    }
    p.set(p.x + v.x * t, gy, p.z + v.z * t);
    return t;
  }

  private groundY(x: number, z: number): number {
    try {
      const g = this.ctx.world.groundHeightAt(x, z);
      return Number.isFinite(g) ? g : 0;
    } catch {
      return 0;
    }
  }
}
