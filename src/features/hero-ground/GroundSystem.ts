import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import { G, RAPIER, groups } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { DamageInput, DestructibleHandle } from '../damage/types';
import type { GameContext, HudButtonHandle } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { CityDamage } from '../citydamage/CityDamage';
import { HIP } from '../hero/Controller';
import { HeroSystem } from '../hero/HeroSystem';
import type { HeroActionId, HeroCamMode, HeroCameraFn, HeroPower } from '../hero/types';
import { Cracks } from '../hero-forms/Cracks';
import { addRadialPetal } from '../hero-forms/Radial';
import { AimRing } from './AimRing';
import { GB } from './config';
import { Pits } from './Pit';
import { Slab } from './Slab';
import { type SlabLotIn, treeGeometry } from './SlabMesh';

const NAME = 'heroGround';
const UP = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _p = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _e = new THREE.Euler();
const RAY_G = groups(G.PLAYER, G.WORLD | G.PLANE);
const _ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
const smooth = (x: number) => {
  const t = clamp(x, 0, 1);
  return t * t * (3 - 2 * t);
};

type AimSrc = 'key' | 'touch' | 'pad' | 'petal';
type Pending = { kind: 'throw' | 'shatter' | 'slam' | 'drop' | 'surf'; words: string[]; secs: number };

/** Not-building destructibles only (props on the cut line / inside the ring break, the lots are handled apart). */
const SKIP_BUILDINGS = (h: DestructibleHandle): boolean => {
  const k = h.spec.kind;
  return k === 'building' || k === 'structure' || k === 'wonder' || k === 'vehicle' || k === 'trailer';
};

/**
 * T8-N04 · GROUNDBREAKER: Kestrel tears a disc of the world (30–140 m: base → Atlas) out of the ground with whatever
 * stands on it, holds it overhead, throws it (impact = D01 + blast + shockwave + crater + boulders), shatters it into a
 * rock rain, slams it back down as a raised plateau, sets it down gently, or SURFS it through the sky. A HeroPower
 * (priority 30: above Atlas's 25, it only claims while aiming / lifting / holding / surfing) + the feature system
 * (ALL stepping in the feature fixedUpdate: after the hero's controller step, and thrown slabs fly on after Become).
 */
export class GroundSystem implements FeatureSystem {
  readonly name = NAME;
  readonly phone: boolean;
  // ── aim ──
  aiming = false;
  private aimSrc: AimSrc | null = null;
  private aimT = 0;
  aimR = GB.rBase;
  readonly aimC = new THREE.Vector3();
  private aimOk = true;
  private aimRefresh = 0;
  private readonly ring: AimRing;
  // ── the slab being lifted / held / surfed / settled ──
  slab: Slab | null = null;
  private liftT = 0;
  private liftAtlas = false;
  private punched = false;
  private sampleDone = false;
  private readonly heroFrom = new THREE.Vector3();
  private readonly stand = new THREE.Vector3();
  private readonly heroTo = new THREE.Vector3();
  private readonly liftFrom = new THREE.Vector3();
  private readonly camSide = new THREE.Vector3();
  private readonly camFrom = new THREE.Vector3();
  private camFromOn = false;
  private liftYaw = 0;
  // hold
  private readonly heroPrevV = new THREE.Vector3();
  private readonly heroAcc = new THREE.Vector3();
  private readonly tilt = new THREE.Vector2();
  private holdT = 0;
  charging = false;
  private chargeT0 = 0;
  // settle (slam / drop)
  private settleMode: 'slam' | 'drop' = 'drop';
  private readonly setFrom = new THREE.Vector3();
  private readonly setTo = new THREE.Vector3();
  private readonly setQ0 = new THREE.Quaternion();
  private readonly setQ1 = new THREE.Quaternion();
  // surf
  private surfYaw = 0;
  private surfSpeed = 0;
  private surfVy = 0;
  private surfBank = 0;
  private surfAuto = -1;
  private surfRam = false;
  private surfT = 0;
  private readonly camPos = new THREE.Vector3();
  private readonly camLook = new THREE.Vector3();
  private camSnap = true;
  private camBefore: HeroCamMode | null = null;
  // the rest
  readonly thrown: Slab[] = [];
  readonly plateaus: Slab[] = [];
  readonly pits: Pits;
  private readonly cracks = new Cracks();
  private treeGeo: THREE.BufferGeometry | null = null;
  private pending: Pending[] = [];
  private slowT = -1;
  private impactSlowT = -1;
  private extOn = false;
  private camOn = false;
  private upDownAt = -1;
  private upPrev = false;
  private padPrev = false;
  /** The pad chord's D-pad ↑ release must not change the form: swallowed until then (engine time). */
  private padUntil = -1;
  private touchHeld = false;
  private keyPrev = false;
  private removePower: (() => void) | null = null;
  private offs: (() => void)[] = [];
  private btns: HudButtonHandle[] = [];
  private readonly damageIn: DamageInput = { position: new THREE.Vector3(), radius: 1, impulse: 1, kind: 'impact', source: 'hero.ground' };
  last = '';
  stats = { lifts: 0, throws: 0, impacts: 0, shatters: 0, slams: 0, drops: 0, surfs: 0, boulders: 0, lots: 0, cars: 0, people: 0, fails: 0 };

  readonly power: HeroPower = {
    id: NAME,
    priority: 30,
    onAction: (a, ph) => this.onAction(a, ph),
    onReset: () => this.onReset(),
    onHardReset: () => this.clearAll(),
    command: (args, raw) => (args[0] === 'slab' ? this.command(args.slice(1), raw) : null),
    status: (out) => {
      out.slab = this.slab ? { phase: this.slab.phase, r: Math.round(this.slab.r) } : null;
    },
  };

  constructor(readonly ctx: GameContext) {
    this.phone = !!ctx.quality?.isMobile;
    this.ring = new AimRing(ctx);
    this.pits = new Pits(ctx);
    this.registerInput();
    // phones: H04's POWER radial gets a SLAB petal (auto-aim at the screen centre for 2 s, then the lift)
    addRadialPetal({ id: 'slab', label: 'SLAB', icon: '⛰', color: '#c98a4a', pick: () => this.beginAim('petal') });
  }

  hero(): HeroSystem | null {
    const h = this.ctx.features.hero;
    return h instanceof HeroSystem ? h : null;
  }
  private atlasGiant(): boolean {
    return !!this.ctx.features.heroAtlas?.giant;
  }
  /** The biggest slab the current form can tear out. */
  formMax(): number {
    const h = this.hero();
    let r = GB.rBaseMax;
    if (this.atlasGiant()) r = GB.rAtlas;
    else {
      const f = h?.state.form ?? 'base';
      r = f === 'gold' ? GB.rGold : f === 'blue' ? GB.rBlue : f === 'violet' ? GB.rViolet : GB.rBaseMax;
    }
    return this.phone ? Math.min(r, GB.phoneMax) : r;
  }
  get busy(): boolean {
    return !!this.slab;
  }
  get holding(): boolean {
    return this.slab?.phase === 'hold';
  }
  get surfing(): boolean {
    return this.slab?.phase === 'surf';
  }

  // ───────────────────────────── lifecycle ─────────────────────────────
  init(): void {
    const ctx = this.ctx;
    this.treeGeo = treeGeometry();
    ctx.engine.scene.add(this.ring.mesh, this.cracks.mesh);
    this.cracks.mesh.userData.owner = NAME;
    try {
      warmMaterials(ctx, [{ material: this.ring.material, geometry: this.ring.mesh.geometry }, { material: this.pits.material }, { material: this.cracks.material }]);
    } catch (err) {
      reportError('[heroGround] warm-up failed', err);
    }
    this.offs.push(
      ctx.events.on('originShift', ({ delta }) => this.shift(delta.x, delta.z)),
      ctx.events.on('damage.restored', (e) => this.onRestored(e.near ?? null, e.radius)),
      ctx.events.on('physicsBudget.cleanup', () => this.clearAll()),
      ctx.events.on('stateChanged', ({ to }) => {
        if (to !== 'driving' && to !== 'paused') this.endAim();
      }),
    );
    this.attach();
  }

  private attach(): void {
    const h = this.hero();
    if (!h || this.removePower) return;
    this.removePower = h.addPower(this.power);
  }

  dispose(): void {
    this.clearAll();
    for (const f of this.offs) f();
    this.offs = [];
    for (const b of this.btns) b.remove();
    this.btns = [];
    const rp = this.removePower;
    this.removePower = null;
    rp?.();
    this.ring.dispose();
    this.cracks.dispose();
    this.pits.dispose();
    this.treeGeo?.dispose();
    this.treeGeo = null;
    this.ctx.tasks?.cancel(NAME);
  }

  private shift(dx: number, dz: number): void {
    this.aimC.x -= dx;
    this.aimC.z -= dz;
    this.ring.shift(dx, dz);
    for (const v of [this.heroFrom, this.stand, this.heroTo, this.liftFrom, this.camFrom, this.setFrom, this.setTo, this.camPos, this.camLook]) {
      v.x -= dx;
      v.z -= dz;
    }
    this.slab?.shift(dx, dz);
    for (const s of this.thrown) s.shift(dx, dz);
    for (const s of this.plateaus) s.shift(dx, dz);
    this.pits.shift(dx, dz);
  }

  // ───────────────────────────── input ─────────────────────────────
  private registerInput(): void {
    const { input, ui } = this.ctx;
    const H = ['hero'] as const;
    input.registerAction('heroGround.lift', { label: 'Groundbreaker: hold = aim the ring (bigger the longer you hold), release = tear the ground out', keys: ['KeyT'], modes: H, kind: 'hold' });
    const add = (b: HudButtonHandle | null | undefined) => b && this.btns.push(b);
    add(ui.addButton({
      id: 'heroGround.slab', slot: 'r5', label: 'SLAB', icon: '⛰', modes: H, touchOnly: true, priority: 4,
      visible: () => {
        const h = this.hero();
        return !!h && h.active && (this.aiming || (!this.slab && h.state.agl <= GB.maxAgl));
      },
      onHold: (d) => (this.touchHeld = d),
      active: () => this.aiming,
      progress: () => (this.aiming ? clamp((this.aimT - GB.holdMin) / (GB.holdMax - GB.holdMin), 0, 1) : -1),
    }));
    add(ui.addButton({
      id: 'heroGround.drop', slot: 'r5', label: 'DROP', icon: '⤓', modes: H, touchOnly: true, priority: 4,
      visible: () => this.holding,
      onPress: () => this.say(this.settle('drop')),
    }));
    add(ui.addButton({
      id: 'heroGround.surf', slot: 'context', label: 'SURF', icon: '🏄', modes: H, priority: 12,
      visible: () => this.holding,
      onPress: () => this.say(this.surf(-1)),
    }));
    add(ui.addButton({
      id: 'heroGround.ram', slot: 'context', label: 'RAM', icon: '⬇', modes: H, priority: 12,
      visible: () => this.surfing,
      onPress: () => this.ram(),
    }));
  }

  private onAction(a: HeroActionId, ph: 'press' | 'release'): boolean {
    const s = this.slab;
    if ((a === 'formNext' || a === 'orb') && ((this.aiming && this.aimSrc === 'pad') || this.ctx.engine.time < this.padUntil)) return true;
    if (!s) return false;
    switch (s.phase) {
      case 'lift':
      case 'settle':
        // a lift / set-down in progress swallows the hero's actions
        return a !== 'form1' && a !== 'form2' && a !== 'form3' && a !== 'formNext';
      case 'hold':
        if (a === 'fire') {
          if (ph === 'press') {
            if (!this.charging) {
              this.charging = true;
              this.chargeT0 = this.ctx.engine.time;
            }
            return true;
          }
          if (this.charging) {
            this.charging = false;
            this.say(this.throwSlab(clamp((this.ctx.engine.time - this.chargeT0) / GB.chargeS, 0, 1), null));
          }
          return true;
        }
        if (a === 'alt') {
          if (ph === 'press') this.say(this.shatterHeld());
          return true;
        }
        if ((a === 'slam' || a === 'grab') && ph === 'press') {
          this.say(this.settle('slam'));
          return true;
        }
        if (a === 'interact' && ph === 'press') {
          this.say(this.settle('drop'));
          return true;
        }
        return false;
      case 'surf':
        if ((a === 'slam' || a === 'grab') && ph === 'press') {
          this.ram();
          return true;
        }
        if (a === 'interact' && ph === 'press') {
          this.hopOff();
          return true;
        }
        return false;
      default:
        return false;
    }
  }

  /** Per frame (every state): the T key / touch / pad chord, Space taps, timers, the ring. */
  uiUpdate(realDt: number): void {
    const ctx = this.ctx;
    const h = this.hero();
    const active = !!h && h.active && (ctx.game.mode as string) === 'hero' && ctx.game.state === 'driving';
    // slow-mo holds run on real time
    if (this.slowT >= 0) {
      this.slowT -= realDt;
      if (this.slowT < 0) ctx.game.holdTimeScale(NAME, null);
    }
    if (this.impactSlowT >= 0) {
      this.impactSlowT -= realDt;
      if (this.impactSlowT < 0) ctx.game.holdTimeScale(`${NAME}.impact`, null);
    }
    this.cracks.update(realDt);
    // the held groan
    const s = this.slab;
    const lvl = s && (s.phase === 'hold' || s.phase === 'lift' || s.phase === 'surf') ? 1 : 0;
    ctx.audio.cineGround?.hold(lvl, s ? clamp(this.tilt.length() * 4 + (this.charging ? 0.5 : 0), 0, 1) : 0);
    if (!active || !h) {
      if (this.aiming) this.endAim();
      this.keyPrev = false;
      this.padPrev = false;
      return;
    }
    // ── start / feed / release the aim ──
    const inp = ctx.input;
    const key = inp.held('heroGround.lift');
    const pad = inp.padDown('DOWN') && inp.padDown('SPECIAL3');
    if (!this.aiming && !this.slab) {
      if (key && !this.keyPrev) this.beginAim('key');
      else if (pad && !this.padPrev) this.beginAim('pad');
      else if (this.touchHeld) this.beginAim('touch');
    }
    this.keyPrev = key;
    this.padPrev = pad;
    if (this.aiming) {
      this.aimT += realDt;
      const src = this.aimSrc;
      const held = src === 'key' ? key : src === 'pad' ? inp.padDown('SPECIAL3') : src === 'touch' ? this.touchHeld : this.aimT < GB.holdMax;
      const r0 = GB.rBase, r1 = this.formMax();
      this.aimR = this.aimT <= GB.holdMin ? r0 : r0 + (r1 - r0) * clamp((this.aimT - GB.holdMin) / (GB.holdMax - GB.holdMin), 0, 1);
      this.aimRefresh -= realDt;
      if (this.aimRefresh <= 0) {
        this.aimRefresh = 0.05;
        this.findAim(this.aimC);
        this.aimOk = this.groundOk(this.aimC.x, this.aimC.z);
      }
      this.ring.show(this.aimC, this.aimR, this.aimOk, realDt);
      if (!held) this.releaseAim();
    }
    // ── Space / RT tap while holding = jump on (surf); held = fly up as usual ──
    const up = inp.state.up > 0.5;
    const now = ctx.engine.time;
    if (up && !this.upPrev) this.upDownAt = now;
    if (!up && this.upPrev && this.holding && now - this.upDownAt < 0.25) this.say(this.surf(-1));
    this.upPrev = up;
  }

  private say(msg: string): void {
    if (!msg) return;
    this.last = msg;
    if (msg.startsWith('error:') || msg.startsWith('⛰')) this.ctx.events.emit('toast', { text: msg.replace(/^error: /, '⛰ '), ms: 1800 });
  }

  // ───────────────────────────── aim ─────────────────────────────
  beginAim(src: AimSrc): void {
    const h = this.hero();
    if (!h || !h.active || this.slab) return;
    if (this.ctx.features.heroAtlas && this.ctx.features.heroAtlas.phase !== 'idle' && !this.atlasGiant()) return;
    this.aiming = true;
    this.aimSrc = src;
    this.aimT = 0;
    this.aimRefresh = 0;
    this.aimR = GB.rBase;
    this.findAim(this.aimC);
    this.aimOk = this.groundOk(this.aimC.x, this.aimC.z);
  }

  private endAim(): void {
    if (this.aimSrc === 'pad') this.padUntil = this.ctx.engine.time + 0.6;
    this.aiming = false;
    this.aimSrc = null;
    this.ring.hide();
  }

  private releaseAim(): void {
    const c = _p.copy(this.aimC);
    const r = this.aimR;
    const ok = this.aimOk;
    this.endAim();
    if (!ok) {
      this.failSoft(c);
      return;
    }
    this.say(this.startLift(c, r));
  }

  /** The ground point under the crosshair (camera ray marched against the analytic ground), else ahead of the hero. */
  private findAim(out: THREE.Vector3): void {
    const ctx = this.ctx;
    const h = this.hero();
    const cam = ctx.engine.camera;
    cam.getWorldPosition(_a);
    cam.getWorldDirection(_d);
    const w = ctx.world;
    const g = (x: number, z: number) => {
      const y = w.groundHeightAt(x, z);
      return Number.isFinite(y) ? y : 0;
    };
    const hp = h ? h.state.position : _a;
    const maxT = GB.aimReach + _a.distanceTo(hp);
    let t0 = 0;
    let hit = -1;
    for (let t = 3; t <= maxT; t += 3 + t * 0.03) {
      const x = _a.x + _d.x * t, y = _a.y + _d.y * t, z = _a.z + _d.z * t;
      if (y < g(x, z)) {
        hit = t;
        break;
      }
      t0 = t;
    }
    if (hit > 0) {
      let lo = t0, hi = hit;
      for (let i = 0; i < 6; i++) {
        const m = (lo + hi) / 2;
        const x = _a.x + _d.x * m, y = _a.y + _d.y * m, z = _a.z + _d.z * m;
        if (y < g(x, z)) hi = m;
        else lo = m;
      }
      out.set(_a.x + _d.x * hi, 0, _a.z + _d.z * hi);
    } else {
      const yaw = h ? h.state.yaw : 0;
      const k = this.aimR * 1.2 + 8;
      out.set(hp.x + Math.sin(yaw) * k, 0, hp.z + Math.cos(yaw) * k);
    }
    // within reach of the hero
    const dx = out.x - hp.x, dz = out.z - hp.z;
    const d = len2(dx, dz);
    if (d > GB.aimReach) {
      out.x = hp.x + (dx / d) * GB.aimReach;
      out.z = hp.z + (dz / d) * GB.aimReach;
    }
    out.y = g(out.x, out.z);
  }

  /** Land under the point (no lake / sea / deep water). */
  private groundOk(x: number, z: number): boolean {
    const ctx = this.ctx;
    try {
      if (ctx.world.isDeepWater(x, z)) return false;
      const wy = ctx.terrain?.waterAt?.(x, z);
      if (wy !== null && wy !== undefined && wy > ctx.world.groundHeightAt(x, z) + 0.3) return false;
    } catch {
      /* world */
    }
    return true;
  }

  /** "Nothing to grab here": the hero punches a splash instead. */
  private failSoft(c: THREE.Vector3): void {
    const ctx = this.ctx;
    this.stats.fails++;
    try {
      _v.set(0, 18, 0);
      ctx.fx.splash?.({ position: c, velocity: _v, size: 8 });
    } catch {
      /* fx */
    }
    this.hero()?.strike?.('hammer');
    this.say('⛰ nothing to grab here (water): find solid ground');
  }

  // ───────────────────────────── lift ─────────────────────────────
  /** Start tearing out a slab of radius r centred at c (LOCAL ground point). */
  startLift(c: THREE.Vector3, r: number): string {
    const ctx = this.ctx;
    const h = this.hero();
    if (!h || !h.active) return 'error: become the hero first (become hero)';
    if (this.slab) return 'error: already holding a slab (throw / shatter / slam / drop it first)';
    if (!this.groundOk(c.x, c.z)) {
      this.failSoft(c);
      return 'error: nothing to grab here (water)';
    }
    const R = clamp(r, 15, this.phone ? GB.phoneMax : GB.rAtlas);
    const slab = new Slab(ctx, c.x, c.z, R, this.phone);
    this.slab = slab;
    this.liftT = 0;
    this.punched = false;
    this.sampleDone = false;
    this.liftAtlas = this.atlasGiant();
    // sample the ground ring by ring in ≤ 2 ms slices while he dives
    ctx.tasks?.enqueue(NAME, () => (this.slab === slab ? (this.sampleDone = slab.sm.sampleRing()) : true), 5);
    if (!ctx.tasks) while (!slab.sm.sampleRing());
    // the dive: to the rim facing him, fist first
    const hp = h.state.position;
    this.heroFrom.copy(hp);
    let dx = hp.x - c.x, dz = hp.z - c.z;
    const d = len2(dx, dz);
    if (d < 1) {
      dx = -Math.sin(h.state.yaw);
      dz = -Math.cos(h.state.yaw);
    } else {
      dx /= d;
      dz /= d;
    }
    const k = h.scale?.() ?? 1;
    this.stand.set(c.x + dx * (R + 2), 0, c.z + dz * (R + 2));
    this.stand.y = this.ground(this.stand.x, this.stand.z) + HIP * k;
    this.liftYaw = Math.atan2(-dx, -dz);
    this.heroTo.set(c.x, slab.sm.y0 + Math.max(7, R * 0.12) * (this.liftAtlas ? 0 : 1), c.z);
    if (!this.liftAtlas) {
      h.external?.(NAME, true);
      this.extOn = true;
      _a.set(c.x, slab.sm.y0, c.z);
      h.strike?.('hammer', this.liftYaw, _a.set(this.stand.x - dx * 2, this.stand.y - HIP, this.stand.z - dz * 2));
    } else {
      h.pose?.('powerUp', false);
    }
    h.ctl.state.grabbing = true;
    // the lift camera: low, wide, from where the camera is now
    const cam = ctx.engine.camera;
    cam.getWorldPosition(this.camFrom);
    this.camSide.set(this.camFrom.x - c.x, 0, this.camFrom.z - c.z);
    if (this.camSide.lengthSq() < 1) this.camSide.set(dx, 0, dz);
    this.camSide.normalize();
    this.camFromOn = true;
    if (!h.cameraBusy) {
      h.cameraOverride(this.liftCam);
      this.camOn = true;
    }
    this.stats.lifts++;
    this.pending.length = 0;
    return `⛰ tearing out a ${Math.round(R)} m slab`;
  }

  private ground(x: number, z: number): number {
    const g = this.ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  }

  /** The fist hits: cracks, the rim breaks, the gather pass, the pit. */
  private punch(s: Slab): void {
    const ctx = this.ctx;
    this.punched = true;
    if (!this.sampleDone) {
      ctx.tasks?.flush(NAME);
      while (!s.sm.sampleRing());
      this.sampleDone = true;
    }
    const off = ctx.origin.offset;
    const c = s.pit;
    const R = s.r;
    // ── what comes along ──
    const lots: SlabLotIn[] = [];
    const cd = ctx.features.citydamage;
    let lotsFound = 0;
    if (cd instanceof CityDamage) {
      const seen = new Set<string>();
      const ids: [string, number][] = [];
      cd.forEachSection(c, R * 1.2, (set, id) => {
        const key = `${set}/${id}`;
        if (seen.has(key)) return;
        seen.add(key);
        ids.push([set, id]);
      });
      lotsFound = ids.length;
      const maxLots = this.phone ? 2 : 6;
      const acx = c.x + off.x, acz = c.z + off.z;
      let collapses = 0;
      for (const [set, id] of ids) {
        const lot = cd.lotOf(set, id);
        if (!lot || lot.live || lot.ruined) continue;
        const hw = lot.w / 2, hd = lot.d / 2;
        let inside = true;
        let anyIn = false;
        for (let k = 0; k < 4; k++) {
          const lx = k & 1 ? hw : -hw, lz = k & 2 ? hd : -hd;
          const x = lot.ax + lot.cos * lx + lot.sin * lz - acx, z = lot.az - lot.sin * lx + lot.cos * lz - acz;
          const dd = len2(x, z);
          if (dd > R * 0.9) inside = false;
          if (dd < R) anyIn = true;
        }
        if (inside && lots.length < maxLots) {
          const taken = cd.takeLot(set, id);
          if (!taken) continue;
          const y0 = s.sm.y0;
          lots.push({
            secs: taken.secs.map((q) => ({
              x: q.ax - acx, y: q.y - y0, z: q.az - acz, w: q.w, h: q.h, d: q.d, yaw: q.yaw, color: q.color, accent: q.accent,
              style: q.style, seed: q.seed, floorH: q.floorH, baseOff: q.baseOff, groundH: q.groundH, lit: q.lit,
            })),
            roofs: taken.roofs.map((q) => ({ x: q.ax - acx, y: q.y - y0, z: q.az - acz, w: q.w, d: q.d, h: q.h, yaw: q.yaw, color: q.color })),
            tanks: taken.tanks.map((q) => ({ x: q.ax - acx, y: q.y - y0, z: q.az - acz, r: q.r, h: q.h, color: q.color })),
            wall: taken.wall,
          });
        } else if ((anyIn || inside) && collapses < 4) {
          // cut by the rim (or one too many): it topples into the pit
          try {
            cd.collapse(set, id);
            collapses++;
          } catch {
            /* d02 */
          }
        }
      }
    }
    this.stats.lots += lots.length;
    const cb = CONFIG.world.cityBounds, ab = CONFIG.world.airportBounds;
    const ax = c.x + off.x, az = c.z + off.z;
    const flat = lotsFound > 0 || (ax >= cb.minX && ax <= cb.maxX && az >= cb.minZ && az <= cb.maxZ) || (ax >= ab.minX && ax <= ab.maxX && az >= ab.minZ && az <= ab.maxZ);
    // trees: the real ones in the ring are knocked flat, a copy rides the slab
    let trees = 0;
    try {
      trees = ctx.terrain?.blastTrees?.(c, R * 0.95) ?? 0;
    } catch {
      trees = 0;
    }
    trees = Math.min(this.phone ? 12 : 40, Math.round(trees * 0.7));
    // props on the cut line and inside break (not the buildings: D02 / the slab own those)
    const D = ctx.damage;
    const di = this.damageIn;
    if (D) {
      try {
        di.radius = R * 0.9;
        di.impulse = 4;
        di.kind = 'impact';
        di.skip = SKIP_BUILDINGS;
        di.position.copy(c);
        di.position.y += 1;
        D.apply(di);
        di.radius = 6;
        di.impulse = 10;
        for (let k = 0; k < 10; k++) {
          const a = (k / 10) * Math.PI * 2;
          di.position.set(c.x + Math.sin(a) * R, 0, c.z + Math.cos(a) * R);
          di.position.y = this.ground(di.position.x, di.position.z) + 1;
          D.apply(di);
        }
      } catch (err) {
        reportError('[heroGround] rim damage failed', err);
      }
      di.skip = undefined;
    }
    // the slab: mesh + body + riders
    s.build(lots, this.treeGeo ?? treeGeometry(), trees, flat);
    s.riders.gather(s.P, s.Q, R, s.topAt);
    this.stats.cars += s.riders.carN;
    this.stats.people += s.riders.pN;
    s.pour = GB.pourS;
    // the pit; cars parked along the edge lurch and slide toward it
    this.pits.open(c.x, c.y, c.z, R, s.sm.rim, flat);
    try {
      ctx.physics.applyRadialImpulse(c, R + 16, -7, G.PARKED | G.PROP, 0.15, R + 1);
    } catch {
      /* physics */
    }
    // fx: cracks racing out, dust round the rim, the tear, slow-mo, shake, people scream
    _a.set(c.x, c.y, c.z);
    this.cracks.start(_a, R + 4 + R * 0.25, 0xffa040, 1.1, 2.5, 25);
    for (let k = 0; k < 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      _b.set(c.x + Math.sin(a) * R, 0, c.z + Math.cos(a) * R);
      _b.y = this.ground(_b.x, _b.z) + 1;
      try {
        ctx.fx.dust(_b, 2, 0x8a6a4a);
      } catch {
        /* fx */
      }
    }
    try {
      ctx.features.shockwave?.spawn({ position: _a, tier: R >= 80 ? 'medium' : 'small', source: 'hero.ground', damage: false });
    } catch {
      /* f02 */
    }
    ctx.audio.cineGround?.tear(_a, R / 60);
    (ctx.npcs as unknown as { scare?(p: THREE.Vector3, r: number): void }).scare?.(_a, R * 3);
    ctx.game.holdTimeScale(NAME, GB.slowmo);
    this.slowT = GB.slowmoS;
    const h = this.hero();
    h?.shake?.(clamp(0.4 + R / 150, 0, 1));
    h?.fovPunch?.(6);
    ctx.events.emit('vibrate', { pattern: [80, 40, 200] });
    ctx.events.emit('heroGround.event', { kind: 'tear', position: _a, r: R });
    this.stinger(R >= 80 ? 'swell' : 'auto');
  }

  /** Lift timeline (fixed step, game time). */
  private stepLift(dt: number): void {
    const s = this.slab!;
    const h = this.hero();
    this.liftT += dt;
    const t = this.liftT;
    const dive = this.liftAtlas ? 0.05 : GB.diveS;
    // hero dive
    if (h && this.extOn && !this.punched) {
      const u = smooth(t / dive);
      _p.lerpVectors(this.heroFrom, this.stand, u * u);
      _v.copy(this.stand).sub(this.heroFrom).multiplyScalar(2 * u / Math.max(0.05, dive));
      h.setPose?.(_p, _v, Math.max(0, _p.y - HIP - this.ground(_p.x, _p.z)));
    }
    if (!this.punched) {
      if (t < dive) return;
      this.punch(s);
      this.liftFrom.copy(s.P);
      this.liftFrom.y = s.sm.y0;
      if (h && !this.liftAtlas) h.pose?.('heroLand', false);
    }
    const tp = t - dive;
    const tHeave = GB.heaveS, tHang = tHeave + GB.hangS, tRise = tHang + GB.riseS;
    const R = s.r;
    // where it must end: over the hero's hands
    this.holdTarget(_b);
    if (tp < tHang) {
      // heave 2 m with a jolt, hang trembling
      const u = clamp(tp / tHeave, 0, 1);
      const over = 1 + 0.25 * Math.sin(u * Math.PI);
      const jit = (tp < tHeave ? 0.25 : 0.12) * (1 + R / 80);
      _p.copy(this.liftFrom);
      _p.y += GB.heave * smooth(u) * over + (Math.random() - 0.5) * jit;
      _p.x += (Math.random() - 0.5) * jit * 0.5;
      _p.z += (Math.random() - 0.5) * jit * 0.5;
      _e.set((Math.random() - 0.5) * 0.004, 0, (Math.random() - 0.5) * 0.004);
      _q.setFromEuler(_e);
      s.moveTo(_p, _q, dt);
      if (h && this.extOn) h.setPose?.(this.stand, _v.set(0, 0, 0), 0);
    } else {
      // rise: up and over the hero's hands; he flies in under its centre
      const u = smooth((tp - tHang) / GB.riseS);
      _a.copy(this.liftFrom);
      _a.y += GB.heave;
      _p.lerpVectors(_a, _b, u);
      _p.y += Math.sin(u * Math.PI) * R * 0.12;
      _e.set(Math.sin(tp * 2.1) * 0.02 * (1 - u), 0, Math.cos(tp * 1.7) * 0.02 * (1 - u));
      _q.setFromEuler(_e);
      s.moveTo(_p, _q, dt);
      if (h && this.extOn) {
        _w.lerpVectors(this.stand, this.heroTo, smooth((u - 0.45) / 0.5));
        _v.copy(this.heroTo).sub(this.stand).multiplyScalar(1 / GB.riseS);
        h.setPose?.(_w, _v, Math.max(0, _w.y - HIP - this.ground(_w.x, _w.z)));
        if (u > 0.05) h.pose?.('raiseOrb', false);
      }
      if (tp >= tRise) this.beginHold();
    }
    s.stepRiders(dt, false);
    // people at the rim lose their grip one by one while it rises
    if (this.punched && tp > GB.heaveS && s.riders.rimDrop(dt, s.P, s.Q, s.v, s.w, 0.35, s.rimFn) > 0)
      this.ctx.events.emit('npcStartled', { position: _p.copy(s.P), count: 1, scream: true, level: 1.2 });
    this.pourStep(s, dt);
  }

  /** The hold point: the top centre so the underside's apex sits just above his hands. */
  private holdTarget(out: THREE.Vector3): THREE.Vector3 {
    const h = this.hero();
    const s = this.slab!;
    if (!h) return out.copy(s.P);
    h.handPosition(_a, false);
    h.handPosition(_d, true);
    out.addVectors(_a, _d).multiplyScalar(0.5);
    out.y += -s.minY + 1;
    return out;
  }

  private beginHold(): void {
    const s = this.slab!;
    const h = this.hero();
    s.phase = 'hold';
    s.t = 0;
    this.holdT = 0;
    this.tilt.set(0, 0);
    if (h) {
      if (this.extOn) {
        h.external?.(NAME, false);
        this.extOn = false;
      }
      this.heroPrevV.copy(h.state.velocity);
      h.limit?.(NAME, GB.carrySpeed);
      h.pose?.('raiseOrb', false);
      // pull the camera back to the far chase (40 m): the slab fills the sky otherwise
      if (!this.liftAtlas) {
        this.camBefore = h.cam.mode;
        if (h.cam.mode !== 'far') h.cam.set('far');
      }
      h.ctl.state.grabbing = true;
      // the phone's r3 says SLAM while a slab is held
      h.grabLabel('SLAM', '⤓');
    }
    this.endCam();
    this.ctx.events.emit('heroGround.event', { kind: 'lift', position: s.P, r: s.r });
    if (!this.phone && this.stats.lifts <= 2)
      this.ctx.events.emit('toast', { text: '⛰ Left mouse: throw (hold = harder) · Right mouse: shatter · Q: slam · Space: surf it · F: set it down', ms: 5000 });
    // queued command beats
    const p = this.pending.shift();
    if (p) this.runPending(p);
  }

  private runPending(p: Pending): void {
    switch (p.kind) {
      case 'throw':
        this.say(this.throwWords(p.words));
        break;
      case 'shatter':
        this.say(this.shatterHeld());
        break;
      case 'slam':
        this.say(this.settle('slam'));
        break;
      case 'drop':
        this.say(this.settle('drop'));
        break;
      case 'surf':
        this.say(this.surf(p.secs));
        break;
    }
  }

  // ───────────────────────────── hold ─────────────────────────────
  private stepHold(dt: number): void {
    const s = this.slab!;
    const h = this.hero();
    if (!h || !h.active) {
      this.breakHeld();
      return;
    }
    this.holdT += dt;
    s.t += dt;
    this.holdTarget(_b);
    // spring 3 Hz toward the hands, damped relative to the hero's motion (no lag at speed)
    const om = 2 * Math.PI * GB.holdHz;
    const hv = h.state.velocity;
    _a.copy(_b).sub(s.P).multiplyScalar(om * om);
    _w.copy(hv).sub(s.v).multiplyScalar(2 * GB.holdDamp * om);
    _a.add(_w);
    _v.copy(s.v).addScaledVector(_a, dt);
    _p.copy(s.P).addScaledVector(_v, dt);
    // wobble: lean against his acceleration + a slow sway
    this.heroAcc.copy(hv).sub(this.heroPrevV).divideScalar(Math.max(1e-3, dt));
    this.heroPrevV.copy(hv);
    const k = GB.wobble;
    const tx = clamp(this.heroAcc.z * k, -0.3, 0.3) + Math.sin(this.holdT * 1.3) * 0.015;
    const tz = clamp(-this.heroAcc.x * k, -0.3, 0.3) + Math.cos(this.holdT * 1.1) * 0.015;
    this.tilt.x += (tx - this.tilt.x) * Math.min(1, dt * 4);
    this.tilt.y += (tz - this.tilt.y) * Math.min(1, dt * 4);
    _q.setFromEuler(_e.set(this.tilt.x, 0, this.tilt.y));
    s.moveTo(_p, _q, dt);
    s.stepRiders(dt, true);
    this.pourStep(s, dt);
  }

  /** Dirt + gravel pouring off the underside (and clods into the pit). */
  private pourStep(s: Slab, dt: number): void {
    if (s.pour <= 0) return;
    s.pour -= dt;
    const rate = this.phone ? GB.pourPhone : GB.pour;
    const n = rate * dt * clamp(s.pour / GB.pourS + 0.3, 0, 1);
    if (Math.random() > n) return;
    const a = Math.random() * Math.PI * 2, u = 0.3 + Math.random() * 0.65;
    const rim = s.rimAt(Math.sin(a), Math.cos(a));
    const depth = (GB.rimDepth + (GB.coreDepth - GB.rimDepth) * (1 - u * u)) * s.r;
    s.toWorld(Math.sin(a) * rim * u, -depth, Math.cos(a) * rim * u, _p);
    try {
      this.ctx.fx.dirtFall?.(_p, s.v, Math.max(3, Math.round(n * 6)), Math.max(0.25, s.r * 0.008), Math.random() < 0.5 ? 0x6a4a30 : 0x8f6440);
    } catch {
      /* fx */
    }
  }

  // ───────────────────────────── throw / shatter / break ─────────────────────────────
  private throwWords(words: string[]): string {
    const h = this.hero();
    if (!h) return 'error: the hero is off';
    let at: THREE.Vector3 | null = null;
    if (words.length) {
      const name = h.lookWords?.(words, _w);
      if (!name) return `error: no target "${words.join(' ')}"`;
      at = _w;
    }
    return this.throwSlab(0.55, at);
  }

  /** Throw the held slab at the crosshair (or `at`, LOCAL). charge 0..1 = harder and flatter, end over end. */
  throwSlab(charge: number, at: THREE.Vector3 | null): string {
    const ctx = this.ctx;
    const s = this.slab;
    const h = this.hero();
    if (!s || s.phase !== 'hold' || !h) return 'error: no slab held';
    // the aim point
    if (!at) {
      const tg = h.aimNow?.() ?? h.target;
      if (tg && tg.distance > s.r * 0.6) at = _w.copy(tg.point);
      else {
        ctx.engine.camera.getWorldDirection(_d);
        at = _w.copy(s.P).addScaledVector(_d, 1200);
      }
    }
    const base = this.atlasGiant() ? GB.throwAtlas : GB.throwBase;
    const speed = base * (1 - GB.throwCharge + 2 * GB.throwCharge * charge) * Math.sqrt(Math.max(1, h.damageScale?.() ?? 1)) ** 0.5;
    _d.copy(at).sub(s.P);
    const horiz = len2(_d.x, _d.z);
    _v.copy(_d).normalize().multiplyScalar(speed);
    // lob so it arrives (gravity), flatter when charged (faster)
    const tof = horiz / Math.max(10, len2(_v.x, _v.z));
    if (tof < 8) _v.y += 0.5 * Math.abs(CONFIG.physics.gravity) * tof;
    // spin: a flat discus, or end over end when charged
    if (charge < 0.5) {
      s.spin = 'discus';
      _a.set(0, (Math.random() < 0.5 ? -1 : 1) * GB.discusSpin, 0);
    } else {
      s.spin = 'tumble';
      _a.set(_v.z, 0, -_v.x).normalize().multiplyScalar(GB.tumbleSpin);
    }
    this.endHold();
    s.toDynamic(_v, _a);
    s.phase = 'thrown';
    s.t = 0;
    this.slab = null;
    // cap: the oldest thrown slab breaks early
    const max = this.phone ? GB.maxThrownPhone : GB.maxThrown;
    while (this.thrown.length >= max) {
      const o = this.thrown.shift()!;
      this.impact(o, o.P, false);
    }
    this.thrown.push(s);
    h.strike?.('uppercut', Math.atan2(_v.x, _v.z));
    h.fovPunch?.(8);
    h.shake?.(0.35);
    ctx.audio.cineGround?.whoosh(s.P, s.r / 60);
    ctx.events.emit('heroGround.event', { kind: 'throw', position: s.P, r: s.r });
    this.stats.throws++;
    return `thrown: a ${Math.round(s.r)} m slab at ${Math.round(speed)} m/s (${s.spin}${s.standing ? `, ${s.standing} buildings on it` : ''})`;
  }

  /** ALT: the held slab explodes overhead into its boulders: a rock rain forward. */
  shatterHeld(): string {
    const ctx = this.ctx;
    const s = this.slab;
    const h = this.hero();
    if (!s || (s.phase !== 'hold' && s.phase !== 'surf') || !h) return 'error: no slab held';
    ctx.engine.camera.getWorldDirection(_d);
    _d.y = Math.max(0.15, _d.y + 0.25);
    _d.normalize();
    if (s.phase === 'surf') this.endSurf();
    else this.endHold();
    const g = Math.abs(CONFIG.physics.gravity);
    const D = ctx.damage;
    const n = s.shatter(_d, GB.shatterSpeed, (pos, vel, size) => {
      // a D01 impact where each boulder comes down (ballistic, ground under the landing point)
      if (!D) return;
      const gy = this.ground(pos.x + vel.x * 3, pos.z + vel.z * 3);
      const dh = Math.max(0, pos.y - gy);
      const tl = (vel.y + Math.sqrt(vel.y * vel.y + 2 * g * dh)) / g;
      const x = pos.x + vel.x * tl, z = pos.z + vel.z * tl;
      try {
        D.schedule({ position: new THREE.Vector3(x, this.ground(x, z) + 0.5, z), radius: 3 + size, impulse: 12, kind: 'impact', source: 'hero.ground' }, tl);
      } catch {
        /* d01 */
      }
    });
    this.stats.boulders += n;
    this.stats.shatters++;
    this.slab = null;
    try {
      ctx.fx.blast?.({ position: _p.copy(s.P), tier: 'small', damage: false, fireball: s.r * 0.15, source: 'hero.ground', fires: false, chunks: false });
    } catch {
      /* fx */
    }
    ctx.audio.cineGround?.crunch(s.P, s.r / 50);
    h.strike?.('hook');
    h.shake?.(0.6);
    h.fovPunch?.(10);
    this.slowDip(0.35, 0.5);
    ctx.events.emit('heroGround.event', { kind: 'shatter', position: s.P, r: s.r });
    return `shattered: ${n} boulders raining forward`;
  }

  /** The held slab breaks where it is (R / the hero gone). */
  private breakHeld(): void {
    const s = this.slab;
    if (!s) return;
    if (s.phase === 'surf') this.endSurf();
    else this.endHold();
    this.endLift();
    this.slab = null;
    if (s.geo) {
      this.stats.boulders += s.shatter(null, 0, null);
      this.ctx.audio.cineGround?.crunch(s.P, s.r / 70);
    } else s.dispose();
  }

  /** A thrown / surfed slab hits something: D01 + blast + shockwave + crater + boulders. */
  impact(s: Slab, at: THREE.Vector3, loud = true): void {
    const ctx = this.ctx;
    const i = this.thrown.indexOf(s);
    if (i >= 0) this.thrown.splice(i, 1);
    const R = s.r;
    const speed = s.v.length();
    const pos = _b.copy(at);
    const gy = this.ground(pos.x, pos.z);
    const water = ctx.terrain?.waterAt?.(pos.x, pos.z) ?? null;
    const onWater = water !== null && water > gy + 1 && pos.y < water + R * 0.4;
    if (loud) {
      if (onWater) {
        try {
          ctx.fx.waterImpact?.({ position: pos, velocity: s.v, size: R, cls: R >= 60 ? 'cataclysm' : 'huge', source: 'hero.ground' });
        } catch {
          /* fx */
        }
        ctx.events.emit('heroGround.event', { kind: 'water', position: pos, r: R });
      } else {
        pos.y = Math.max(gy, Math.min(pos.y, gy + R * 0.5));
        const D = ctx.damage;
        try {
          if (D) {
            const di = this.damageIn;
            di.position.copy(pos);
            di.radius = R * 1.4;
            di.impulse = clamp(10 + speed * 0.35, 12, 60);
            di.kind = 'impact';
            di.skip = undefined;
            D.apply(di);
          }
        } catch (err) {
          reportError('[heroGround] impact damage failed', err);
        }
        try {
          ctx.fx.blast?.({ position: _p.copy(pos), tier: R >= 60 ? 'huge' : 'medium', damage: false, radius: R * 1.2, fireball: R * 0.22, source: 'hero.ground', fires: false });
        } catch {
          /* fx */
        }
        try {
          const off = ctx.origin.offset;
          const ax = pos.x + off.x, az = pos.z + off.z;
          const cb = CONFIG.world.cityBounds;
          const city = s.flatZone || (ax >= cb.minX && ax <= cb.maxX && az >= cb.minZ && az <= cb.maxZ);
          ctx.craters?.add({ position: _p.set(pos.x, gy, pos.z), radius: R * 0.6, kind: 'crater', cut: !city, source: 'hero.ground' });
        } catch {
          /* d04 */
        }
        try {
          ctx.fx.plume?.({ position: _p.set(pos.x, gy, pos.z), kind: 'dust', height: Math.min(1200, R * 4), width: R * 2, life: 60, source: 'hero.ground' });
        } catch {
          /* f10 */
        }
      }
      ctx.audio.cineGround?.crunch(pos, R / 40);
      const cam = ctx.engine.camera.position;
      const dist = cam.distanceTo(pos);
      if (dist < 900) this.slowDip(0.4, 0.55);
      const h = this.hero();
      if (h?.active) h.shake?.(clamp(1.2 - dist / 900, 0.2, 1));
      // the impact frame for the giant ones
      if (R >= 120) {
        try {
          ctx.fx.flash?.(pos.x, pos.y + R * 0.3, pos.z, 6, 4, R * 6);
        } catch {
          /* fx */
        }
      }
      ctx.events.emit('vibrate', { pattern: [60, 30, 260] });
      ctx.events.emit('heroGround.event', { kind: 'impact', position: pos, r: R });
      if (dist < 2500) this.stinger(R >= 100 ? 'choir' : 'hit');
    }
    const n = s.shatter(null, 0, null);
    this.stats.boulders += n;
    this.stats.impacts++;
  }

  /** F14: a music stinger on the big beats (no-op when the music is off). */
  private stinger(kind: string): void {
    try {
      this.ctx.features.music?.stinger(kind, 3);
    } catch {
      /* f14 */
    }
  }

  private slowDip(scale: number, realS: number): void {
    this.ctx.game.holdTimeScale(`${NAME}.impact`, scale);
    this.impactSlowT = Math.max(this.impactSlowT, realS);
  }

  /** Thrown slabs: riders, spin break-offs, impacts (speed drop, the analytic floor, water), timeout. */
  private stepThrown(s: Slab, dt: number): void {
    if (!s.readBody()) {
      const i = this.thrown.indexOf(s);
      if (i >= 0) this.thrown.splice(i, 1);
      s.dispose();
      return;
    }
    s.t += dt;
    s.stepRiders(dt, true);
    this.pourStep(s, dt);
    if (s.standing && s.w.length() * s.r > GB.breakRim) s.queueBreakAll();
    const speed = s.v.length();
    s.upOf(_a);
    const upY = Math.abs(_a.y);
    const low = s.P.y - (-s.minY * upY + s.r * Math.sqrt(Math.max(0, 1 - upY * upY)));
    const gy = this.ground(s.P.x, s.P.z);
    const water = this.ctx.terrain?.waterAt?.(s.P.x, s.P.z) ?? null;
    let hit = false;
    if (s.lastSpeed > GB.minImpact && speed < s.lastSpeed * (1 - GB.dropK)) hit = true;
    else if (low < gy - 0.5 && s.v.y <= 0) hit = true;
    else if (water !== null && water > gy + 1 && low < water) hit = true;
    s.lastSpeed = speed;
    if (hit) {
      // the contact point: below the centre, a little along the motion
      _p.copy(s.P);
      _p.y = Math.max(gy, low);
      if (speed > 1) _p.addScaledVector(s.v, (s.r * 0.3) / speed);
      this.impact(s, _p);
      return;
    }
    if (s.t > 25 || s.P.y < -2000) this.impact(s, s.P, false);
  }

  // ───────────────────────────── slam / drop → plateau ─────────────────────────────
  /** Q: drive it back down (earthquake, a tilted raised plateau) · F: set it down gently. */
  settle(mode: 'slam' | 'drop'): string {
    const s = this.slab;
    if (!s || s.phase !== 'hold') return 'error: no slab held';
    this.endHold();
    s.phase = 'settle';
    s.t = 0;
    this.settleMode = mode;
    this.setFrom.copy(s.P);
    this.setQ0.copy(s.Q);
    const gy = this.ground(s.P.x, s.P.z);
    // the top ends raised above the street (a new ramp), slammed ones tilted
    this.setTo.set(s.P.x, gy + s.r * (mode === 'slam' ? 0.16 : 0.1), s.P.z);
    if (mode === 'slam') {
      const a = Math.random() * Math.PI * 2, tilt = (4 + Math.random() * 6) * (Math.PI / 180);
      this.setQ1.setFromAxisAngle(_a.set(Math.cos(a), 0, Math.sin(a)), tilt);
    } else this.setQ1.identity();
    const h = this.hero();
    if (h) {
      h.strike?.(mode === 'slam' ? 'hammer' : 'jabR');
      if (mode === 'slam') h.fovPunch?.(6);
    }
    return mode === 'slam' ? '⛰ SLAM: driving it back into the ground' : 'setting it down';
  }

  private stepSettle(dt: number): void {
    const s = this.slab!;
    s.t += dt;
    const dur = this.settleMode === 'slam' ? GB.slamS : 1.5;
    const u = clamp(s.t / dur, 0, 1);
    const e = this.settleMode === 'slam' ? u * u * u : smooth(u);
    _p.lerpVectors(this.setFrom, this.setTo, e);
    _q.slerpQuaternions(this.setQ0, this.setQ1, e);
    s.moveTo(_p, _q, dt);
    s.stepRiders(dt, false);
    this.pourStep(s, dt);
    if (u >= 1) this.landSettle(s);
  }

  private landSettle(s: Slab): void {
    const ctx = this.ctx;
    const slam = this.settleMode === 'slam';
    this.slab = null;
    s.toPlateau();
    // plateau cap: the oldest goes
    const max = this.phone ? GB.maxPlateausPhone : GB.maxPlateaus;
    while (this.plateaus.length >= max) this.plateaus.shift()!.dispose();
    this.plateaus.push(s);
    const gy = this.ground(s.P.x, s.P.z);
    _p.set(s.P.x, gy + 0.5, s.P.z);
    const R = s.r;
    if (slam) {
      // the earthquake ring: F13's quake when it exists, else a D01 shake ring + F02 + craters on the rim
      const quake = (ctx.features as unknown as Record<string, { quake?: (c: THREE.Vector3, r: number, k: number) => unknown } | undefined>).quake;
      let done = false;
      try {
        if (quake?.quake) {
          quake.quake(_p, R * GB.quakeK, 0.6);
          done = true;
        }
      } catch {
        done = false;
      }
      const D = ctx.damage;
      if (D && !done) {
        try {
          const di = this.damageIn;
          di.position.copy(_p);
          di.radius = R * GB.quakeK;
          di.impulse = 9;
          di.kind = 'shake';
          di.skip = undefined;
          D.apply(di);
          di.kind = 'impact';
        } catch {
          /* d01 */
        }
      }
      try {
        ctx.features.shockwave?.spawn({ position: _p, tier: R >= 80 ? 'huge' : 'medium', source: 'hero.ground', damage: true, strength: 0.8 });
      } catch {
        /* f02 */
      }
      try {
        ctx.ragdolls?.ringImpulse?.(_p, R, R * GB.quakeK, 6, 0.8);
        ctx.npcs && (ctx.npcs as unknown as { ragdollBlast?(c: THREE.Vector3, r: number, s: number): number }).ragdollBlast?.(_p, R * 1.6, 7);
      } catch {
        /* c03 */
      }
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2 + Math.random() * 0.3;
        _b.set(s.P.x + Math.sin(a) * R * 1.05, 0, s.P.z + Math.cos(a) * R * 1.05);
        _b.y = this.ground(_b.x, _b.z) + 1;
        try {
          ctx.fx.dust(_b, 2, 0x8a6a4a);
          ctx.craters?.mark(_b, 4 + R * 0.04, 'dirt');
        } catch {
          /* fx */
        }
      }
      ctx.audio.cineGround?.crunch(_p, R / 35);
      this.hero()?.shake?.(1);
      this.slowDip(0.45, 0.45);
      ctx.events.emit('vibrate', { pattern: [200, 60, 300] });
      ctx.events.emit('heroGround.event', { kind: 'slam', position: _p, r: R });
      this.stinger('hit');
      this.stats.slams++;
    } else {
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        _b.set(s.P.x + Math.sin(a) * R, 0, s.P.z + Math.cos(a) * R);
        _b.y = this.ground(_b.x, _b.z) + 1;
        try {
          ctx.fx.dust(_b, 1.2, 0x8a6a4a);
        } catch {
          /* fx */
        }
      }
      ctx.audio.cineGround?.crunch(_p, R / 120);
      this.hero()?.shake?.(0.35);
      ctx.events.emit('heroGround.event', { kind: 'drop', position: _p, r: R });
      this.stats.drops++;
    }
  }

  // ───────────────────────────── surf ─────────────────────────────
  /** Jump on top and ride it (`secs` > 0 = autopilot for that long: straight with gentle turns). */
  surf(secs: number): string {
    const s = this.slab;
    const h = this.hero();
    if (!s || s.phase !== 'hold' || !h) return 'error: no slab held (lift one first: hold T)';
    if (this.atlasGiant()) return 'error: Atlas is too big to surf it (shrink first, then tear one out)';
    this.endHold();
    s.phase = 'surf';
    s.t = 0;
    this.surfT = 0;
    this.surfYaw = h.state.yaw;
    this.surfSpeed = Math.max(GB.surfMin, len2(h.state.velocity.x, h.state.velocity.z));
    this.surfVy = 4;
    this.surfBank = 0;
    this.surfAuto = secs > 0 ? secs : -1;
    this.surfRam = false;
    h.external?.(NAME, true);
    this.extOn = true;
    h.pose?.('guard', false);
    h.ctl.state.grabbing = false;
    this.camSnap = true;
    if (!h.cameraBusy || this.camOn) {
      h.cameraOverride(this.surfCam);
      this.camOn = true;
    }
    h.blinkTo?.(s.toWorld(0, s.topAt(0, 0) + HIP * (h.scale?.() ?? 1), 0, _p), { punch: 4 });
    this.ctx.events.emit('heroGround.event', { kind: 'surf', position: s.P, r: s.r });
    this.stats.surfs++;
    return secs > 0 ? `surfing for ${secs} s (autopilot)` : '🏄 surfing: W / S speed, A / D bank, Space climb, Ctrl dive, Shift boost, Q ram down, F hop off';
  }

  ram(): void {
    if (!this.surfing) return;
    this.surfRam = true;
    this.hero()?.fovPunch?.(8);
  }

  /** F while surfing: hop off, the slab flies on as a thrown body. */
  private hopOff(): void {
    const s = this.slab;
    if (!s || s.phase !== 'surf') return;
    this.endSurf();
    _a.set(0, 0, 0);
    s.toDynamic(s.v, _a.set(0, 0.4, 0));
    s.phase = 'thrown';
    s.t = 0;
    this.slab = null;
    this.thrown.push(s);
    const h = this.hero();
    if (h) {
      _p.copy(h.state.position);
      _p.y += 6;
      h.teleport(_p, _v.copy(s.v).multiplyScalar(0.6).setY(12));
    }
  }

  private stepSurf(dt: number): void {
    const s = this.slab!;
    const h = this.hero();
    const ctx = this.ctx;
    if (!h || !h.active) {
      this.breakHeld();
      return;
    }
    this.surfT += dt;
    s.t += dt;
    const st = ctx.input.state;
    let mx = st.moveX, my = st.moveY, up = st.up, down = st.down;
    let boost = st.boost;
    if (this.surfAuto > 0) {
      mx = Math.sin(this.surfT * 0.45) * 0.45;
      my = 0.4;
      up = 0;
      down = 0;
      boost = false;
      if (this.surfT >= this.surfAuto) this.surfAuto = -1;
    }
    // speed
    const target = boost ? GB.surfBoost : my > 0.2 ? GB.surfMax : my < -0.2 ? GB.surfMin : GB.surfCruise;
    const ds = target - this.surfSpeed;
    this.surfSpeed += clamp(ds, -GB.surfAccel * dt, GB.surfAccel * dt * (boost ? 2 : 1));
    // bank + turn (moveX + = right: yaw decreases)
    const bankT = -mx * GB.surfBankDeg * (Math.PI / 180);
    this.surfBank += (bankT - this.surfBank) * Math.min(1, dt * 3);
    this.surfYaw += this.surfBank * GB.surfTurn * dt * (1 + this.surfSpeed / 60);
    // vertical: climb / dive / altitude hold, nose-down when slow, the ram
    let vyT = up > 0.3 ? GB.surfClimb : down > 0.3 ? -GB.surfDive : -3 * clamp(1 - this.surfSpeed / GB.surfMin, 0, 1);
    if (this.surfRam) vyT = -70;
    this.surfVy += (vyT - this.surfVy) * Math.min(1, dt * (this.surfRam ? 4 : 1.8));
    const fx = Math.sin(this.surfYaw), fz = Math.cos(this.surfYaw);
    _v.set(fx * this.surfSpeed, this.surfVy, fz * this.surfSpeed);
    _p.copy(s.P).addScaledVector(_v, dt);
    // keep it off the ground unless ramming
    const gy = this.ground(_p.x, _p.z);
    const minTop = gy - s.minY + 4;
    if (!this.surfRam && _p.y < minTop) {
      _p.y += (minTop - _p.y) * Math.min(1, dt * 3);
      this.surfVy = Math.max(this.surfVy, 0);
    }
    const pitch = -Math.atan2(this.surfVy, Math.max(5, this.surfSpeed)) * 0.6;
    Slab.yawPitchRoll(this.surfYaw, pitch, this.surfBank, _q);
    // what's ahead: buildings / terrain (rays at the rim) → impact
    const hitSpeed = len2(this.surfSpeed, this.surfVy);
    if (this.surfAhead(s, _p, fx, fz, dt) || (this.surfRam && _p.y + s.minY * 0.8 < gy) || _p.y + s.minY * 0.3 < gy) {
      if (hitSpeed > GB.surfImpact || this.surfRam) {
        s.v.copy(_v);
        this.crashSurf(s);
        return;
      }
    }
    s.moveTo(_p, _q, dt);
    s.stepRiders(dt, true);
    s.riders.flee(dt, s.P, s.Q, s.v, s.w, s.rimFn, s.topAt);
    this.pourStep(s, dt);
    // the hero rides at the centre, in the slab's frame
    const k = h.scale?.() ?? 1;
    s.toWorld(0, s.topAt(0, 0) + HIP * k, 0, _a);
    h.setPose?.(_a, _v, Math.max(0, _a.y - HIP * k - gy));
    h.bodyFrame?.(s.Q, 0, this.surfBank * 0.4);
  }

  /** Three rays at the rim along the motion (buildings, terrain colliders, planes). */
  private surfAhead(s: Slab, P: THREE.Vector3, fx: number, fz: number, dt: number): boolean {
    const world = this.ctx.physics.world;
    const R = s.r;
    // terrain under the leading rim
    const lx = P.x + fx * R, lz = P.z + fz * R;
    if (this.ground(lx, lz) > P.y + s.minY * 0.25) return true;
    if (!world) return false;
    const len = this.surfSpeed * dt * 2 + 2;
    for (let k = -1; k <= 1; k++) {
      const ox = P.x + fx * R * 0.95 - fz * k * R * 0.6, oz = P.z + fz * R * 0.95 + fx * k * R * 0.6;
      _ray.origin.x = ox;
      _ray.origin.y = P.y + 1.5;
      _ray.origin.z = oz;
      _ray.dir.x = fx;
      _ray.dir.y = 0;
      _ray.dir.z = fz;
      try {
        if (world.castRay(_ray, len, true, undefined, RAY_G)) return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  private crashSurf(s: Slab): void {
    const h = this.hero();
    this.endSurf();
    this.slab = null;
    if (h) {
      _a.copy(s.v).multiplyScalar(-0.25);
      _a.y = 28;
      h.knock(_a);
    }
    s.lastSpeed = s.v.length();
    _p.copy(s.P);
    _p.y = Math.max(this.ground(_p.x, _p.z), _p.y + s.minY);
    this.impact(s, _p);
  }

  private endSurf(): void {
    const h = this.hero();
    if (h) {
      h.bodyFrame?.(null);
      h.pose?.(null);
      if (this.extOn) h.external?.(NAME, false);
    }
    this.extOn = false;
    this.endCam();
  }

  // ───────────────────────────── cameras ─────────────────────────────
  private readonly liftCam: HeroCameraFn = (_dt, out) => {
    const s = this.slab;
    if (!s || s.phase !== 'lift') return false;
    const R = s.r;
    const t = this.liftT;
    _a.copy(this.liftFrom.lengthSq() > 0 && this.punched ? this.liftFrom : s.pit);
    _p.copy(_a).addScaledVector(this.camSide, R * 1.6 + 30);
    _p.y = _a.y + R * 0.28 + 8 + Math.max(0, s.P.y - _a.y) * 0.5;
    const gy = this.ground(_p.x, _p.z) + 3;
    if (_p.y < gy) _p.y = gy;
    if (this.camFromOn) {
      const u = smooth(t / 0.6);
      _p.lerpVectors(this.camFrom, _p, u);
      if (u >= 1) this.camFromOn = false;
    }
    _b.copy(s.P);
    _b.y += R * 0.12;
    out.position.copy(_p);
    _m.lookAt(_p, _b, UP);
    out.quaternion.setFromRotationMatrix(_m);
    out.fov = 58;
    return true;
  };

  private readonly surfCam: HeroCameraFn = (dt, out) => {
    const s = this.slab;
    if (!s || s.phase !== 'surf') return false;
    const R = s.r;
    const fx = Math.sin(this.surfYaw), fz = Math.cos(this.surfYaw);
    // a wide 3/4 chase framing the hero and the whole slab
    _p.set(s.P.x - fx * (R * 1.5 + 26) - fz * R * 0.55, s.P.y + R * 0.55 + 12, s.P.z - fz * (R * 1.5 + 26) + fx * R * 0.55);
    _b.set(s.P.x + fx * R * 0.5, s.P.y + R * 0.08, s.P.z + fz * R * 0.5);
    if (this.camSnap) {
      this.camPos.copy(_p);
      this.camLook.copy(_b);
      this.camSnap = false;
    } else {
      const k = 1 - Math.exp(-dt * 4);
      this.camPos.lerp(_p, k);
      this.camLook.lerp(_b, 1 - Math.exp(-dt * 6));
    }
    out.position.copy(this.camPos);
    _m.lookAt(this.camPos, this.camLook, UP);
    out.quaternion.setFromRotationMatrix(_m);
    out.fov = 62 + 10 * clamp(this.surfSpeed / GB.surfBoost, 0, 1);
    return true;
  };

  private endCam(): void {
    if (!this.camOn) return;
    this.camOn = false;
    this.hero()?.cameraOverride(null);
  }

  private endHold(): void {
    const h = this.hero();
    this.charging = false;
    if (h && this.camBefore) {
      if (h.cam.mode === 'far' && this.camBefore !== 'far') h.cam.set(this.camBefore);
      this.camBefore = null;
    }
    if (h) {
      h.limit?.(NAME, null);
      h.pose?.(null);
      h.ctl.state.grabbing = false;
      h.grabLabel(null);
    }
  }

  private endLift(): void {
    const h = this.hero();
    if (h && this.extOn) {
      h.external?.(NAME, false);
      h.pose?.(null);
      h.ctl.state.grabbing = false;
    }
    this.extOn = false;
    this.endCam();
  }

  // ───────────────────────────── steps ─────────────────────────────
  fixedUpdate(dt: number): void {
    try {
      const s = this.slab;
      if (s) {
        if (s.phase === 'lift') this.stepLift(dt);
        else if (s.phase === 'hold') this.stepHold(dt);
        else if (s.phase === 'surf') this.stepSurf(dt);
        else if (s.phase === 'settle') this.stepSettle(dt);
      }
      for (let i = this.thrown.length - 1; i >= 0; i--) {
        const t = this.thrown[i];
        if (t) this.stepThrown(t, dt);
      }
    } catch (err) {
      reportError('[heroGround] step failed', err);
      this.breakHeld();
    }
  }

  update(dt: number, alpha: number): void {
    const s = this.slab;
    if (s && s.geo) s.render(alpha);
    for (const t of this.thrown) if (t.geo) t.render(alpha);
    this.pits.update(dt);
  }

  // ───────────────────────────── resets ─────────────────────────────
  /** R / Become away: whatever he holds breaks apart where it is. */
  private onReset(): void {
    this.endAim();
    if (this.slab) {
      if (this.slab.phase === 'lift' && !this.punched) {
        this.endLift();
        this.slab.dispose();
        this.slab = null;
      } else this.breakHeld();
    }
    this.endLift();
    this.endHold();
  }

  private onRestored(near: THREE.Vector3 | null, radius: number | undefined): void {
    if (near && radius !== undefined) {
      for (let i = this.plateaus.length - 1; i >= 0; i--) {
        const p = this.plateaus[i];
        if (len2(p.P.x - near.x, p.P.z - near.z) <= radius + p.r) {
          p.dispose();
          this.plateaus.splice(i, 1);
        }
      }
      this.pits.clear(near, radius);
      return;
    }
    this.clearAll();
  }

  /** Everything goes: held, thrown, plateaus, pit discs. */
  clearAll(): number {
    let n = 0;
    this.endAim();
    if (this.slab) {
      const s = this.slab;
      if (s.phase === 'surf') this.endSurf();
      this.endLift();
      this.endHold();
      s.dispose();
      this.slab = null;
      n++;
    }
    for (const t of this.thrown) t.dispose();
    n += this.thrown.length;
    this.thrown.length = 0;
    for (const p of this.plateaus) p.dispose();
    n += this.plateaus.length;
    this.plateaus.length = 0;
    this.pits.clear();
    this.ctx.tasks?.cancel(NAME);
    this.ctx.game.holdTimeScale(NAME, null);
    this.ctx.game.holdTimeScale(`${NAME}.impact`, null);
    this.slowT = -1;
    this.impactSlowT = -1;
    return n;
  }

  // ───────────────────────────── commands / state ─────────────────────────────
  command(args: string[], raw: string): string {
    void raw;
    const sub = (args[0] ?? '').toLowerCase();
    const rest = args.slice(1);
    const s = this.slab;
    const lifting = s?.phase === 'lift';
    const queue = (kind: Pending['kind'], secs = -1): string | null => {
      if (!lifting) return null;
      this.pending.push({ kind, words: rest, secs });
      return `queued: ${kind} when the lift ends`;
    };
    switch (sub) {
      case 'throw':
        return queue('throw') ?? this.throwWords(rest);
      case 'shatter':
        return queue('shatter') ?? this.shatterHeld();
      case 'slam':
        if (this.surfing) {
          this.ram();
          return 'ramming it down';
        }
        return queue('slam') ?? this.settle('slam');
      case 'drop':
        return queue('drop') ?? this.settle('drop');
      case 'surf': {
        const secs = Number(rest[0]);
        const v = Number.isFinite(secs) && secs > 0 ? secs : 12;
        return queue('surf', v) ?? this.surf(v);
      }
      case 'clear':
        return `cleared ${this.clearAll()} slabs / plateaus`;
      case 'status':
        return JSON.stringify(this.agentState());
      default:
        break;
    }
    // hero slab [radius] [here|<place>]
    let words = args;
    let r = this.formMax();
    const n = Number(words[0]);
    if (words.length && Number.isFinite(n)) {
      r = n;
      words = words.slice(1);
    }
    const h = this.hero();
    if (!h) return 'error: the hero feature is off';
    if (!h.active) return 'error: become the hero first (become hero)';
    const c = _w;
    if (!words.length || words[0] === 'here') this.findAim(c);
    else {
      const tgt = this.ctx.commands.findTarget(words);
      if (!tgt) return `error: no place "${words.join(' ')}"`;
      const off = this.ctx.origin.offset;
      c.set(tgt.x - off.x, 0, tgt.z - off.z);
      c.y = this.ground(c.x, c.z);
      // far: he flies there first (a teleport beside the ring)
      const hp = h.state.position;
      const d = len2(c.x - hp.x, c.z - hp.z);
      if (d > r + 120) {
        const dx = (hp.x - c.x) / d, dz = (hp.z - c.z) / d;
        _p.set(c.x + dx * (r + 40), 0, c.z + dz * (r + 40));
        _p.y = this.ground(_p.x, _p.z) + 6;
        h.teleport(_p);
        h.look?.(_a.copy(c));
      }
    }
    return this.startLift(c, r);
  }

  agentState(): Record<string, unknown> {
    const s = this.slab;
    return {
      phase: s ? s.phase : this.aiming ? 'aim' : 'idle',
      aimR: this.aiming ? Math.round(this.aimR) : null,
      held: s ? { r: Math.round(s.r), buildings: s.standing, trees: s.treesN, cars: s.riders.carN, people: s.riders.livePeople(), y: Math.round(s.P.y) } : null,
      surfSpeed: this.surfing ? Math.round(this.surfSpeed) : null,
      thrown: this.thrown.length,
      plateaus: this.plateaus.length,
      pits: this.pits.count,
      formMax: this.formMax(),
      stats: { ...this.stats },
      last: this.last,
    };
  }
}
