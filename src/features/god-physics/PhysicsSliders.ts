import type * as THREE from 'three';
import { CONFIG } from '../../config';
import type { FeatureSave } from '../../core/Save';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { Badge, type BadgeHost } from './Badge';
import { PHYS } from './config';
import { Knobs } from './knobs';
import { EARTH, findPreset, NO_EXTRAS, presetDef, PRESETS, sameExtras, sameValues, SLIDER_KEYS } from './presets';
import { PhysicsSound } from './Sound';
import { Tuner } from './Tuner';
import type { GravityZoneInfo, GravityZoneOpts, IPhysicsSliders, PhysicsExtras, PresetId, SliderKey, SliderValues } from './types';
import { Zones } from './Zones';

/**
 * G09 · Physics sliders (T2). One object owns the seven world values (gravity, time, explosion power, ragdoll
 * floppiness, debris lifetime, chaos rate, bounce) + the preset extras, persists them (`ctx.save.feature`), eases
 * presets in over CONFIG tweenS (real time: works behind the god menu's slow-mo) and pushes them out:
 *  - knobs.ts: numbers in CONFIG other modules read at use time (gravity for the world / planes / ships, breakup blast
 *    energy and bounce, ragdoll launch / flail / limp / restitution, D02 debris + building health, glass…),
 *  - `game.holdTimeScale('physics', t)` (null at 1: F08 / the god menu still win with their lower holds),
 *  - F06's `rateScale` (and adopts it back when `chaos rate N` / the Chaos tab slider move it),
 *  - Tuner.ts: bounce + drag on bodies that already exist, Zones.ts: gravity zones, Badge.ts: the top-bar chip.
 * Consumers read `ctx.physicsSliders?.values.<x>` at use time (D01 explosion / debris / bounce, X01 explosion).
 */

interface SaveShape {
  v: number;
  values: SliderValues;
  preset: PresetId;
}

const SAVE_DEFAULTS: SaveShape = { v: 1, values: { ...EARTH }, preset: 'earth' };
const smooth = (k: number): number => k * k * (3 - 2 * k);

export class PhysicsSliders implements FeatureSystem, IPhysicsSliders, BadgeHost {
  readonly name = 'physicsSliders';
  /** Live values (what everything reads; tweened). */
  readonly values: SliderValues = { ...EARTH };
  /** Where the tween goes (what is saved). */
  private readonly target: SliderValues = { ...EARTH };
  private readonly from: SliderValues = { ...EARTH };
  private tweenT = -1;
  private curPreset: PresetId = 'earth';
  private extrasLive: PhysicsExtras = { ...NO_EXTRAS };
  private readonly knobs = new Knobs();
  private readonly tuner: Tuner;
  private readonly zonesSys: Zones;
  private readonly badgeUi: Badge;
  private readonly sound: PhysicsSound;
  private zoneOffT = 0;
  private store: FeatureSave<SaveShape> | null = null;
  private saveT = -1;
  private chaosT = 0;
  private chaosWritten = NaN;
  private timeWritten = 1;
  private ready = false;
  private readonly payload: { values: Readonly<SliderValues>; preset: PresetId };
  private offReset: (() => void) | null = null;
  /** Bumps on every change (badge, god menu banner). */
  version = 0;
  /** Stats (agent state). */
  changes = 0;

  constructor(private readonly ctx: GameContext) {
    this.payload = { values: this.values, preset: 'earth' };
    this.tuner = new Tuner(ctx, (kind) => this.defaultRestitution(kind));
    this.zonesSys = new Zones(ctx);
    this.badgeUi = new Badge(ctx, this);
    this.sound = new PhysicsSound(ctx);
  }

  // ─────────────────────────────── API ───────────────────────────────
  get bounce(): number | null {
    return this.values.bounce > 0 ? this.values.bounce : null;
  }

  get presetId(): PresetId {
    return this.curPreset;
  }

  get tweaked(): boolean {
    const P = presetDef(this.curPreset);
    return !!P && !sameValues(this.target, P.values);
  }

  get extras(): Readonly<PhysicsExtras> {
    return this.extrasLive;
  }

  get earth(): boolean {
    return this.zonesSys.count === 0 && sameValues(this.values, EARTH) && sameValues(this.target, EARTH) && sameExtras(this.extrasLive, NO_EXTRAS);
  }

  get zones(): readonly GravityZoneInfo[] {
    return this.zonesSys.list();
  }

  get zoneCount(): number {
    return this.zonesSys.count;
  }

  /** Values the sliders are heading to (the live ones lag during a preset's tween). */
  get goal(): Readonly<SliderValues> {
    return this.target;
  }

  gravityAt(x: number, y: number, z: number): number {
    return this.zonesSys.gravityAt(x, y, z);
  }

  zoneScale(): number {
    const l = this.zonesSys.list();
    return l.length ? l[l.length - 1].scale : 1;
  }

  set(p: Partial<SliderValues>, tween = false): void {
    let any = false;
    for (const k of SLIDER_KEYS) {
      const raw = p[k];
      if (raw === undefined) continue;
      const v = clampKey(k, Number(raw));
      if (!Number.isFinite(v)) continue;
      this.target[k] = v;
      if (!tween) {
        this.values[k] = v;
        this.from[k] = v;
      }
      any = true;
    }
    if (!any) return;
    if (tween) this.startTween();
    else this.changed();
  }

  preset(name: string, quiet = false): boolean {
    const P = findPreset(name);
    if (!P) return false;
    this.curPreset = P.id;
    this.extrasLive = { ...P.extras };
    for (const k of SLIDER_KEYS) this.target[k] = P.values[k];
    this.startTween();
    this.badgeUi.flash();
    if (!quiet) this.sound.preset(P.id);
    return true;
  }

  resetEarth(quiet = false): void {
    this.zonesSys.clear();
    this.preset('earth', quiet);
  }

  gravityZone(center: THREE.Vector3, radius: number, scale: number, seconds?: number, opts?: GravityZoneOpts): number {
    const id = this.zonesSys.add(center, radius, scale, seconds, opts);
    this.version++;
    return id;
  }

  removeZone(id: number): void {
    this.zonesSys.remove(id);
    this.version++;
  }

  clearZones(): void {
    this.zonesSys.clear();
    this.version++;
  }

  /** Crosshair point (LOCAL) for the zone button / command. */
  crosshair(out: THREE.Vector3): boolean {
    return this.zonesSys.crosshair(out, null);
  }

  /** One line for toasts / the command. */
  summary(): string {
    const v = this.target;
    const P = presetDef(this.curPreset);
    const head = P && this.curPreset !== 'earth' ? `${P.icon} ${P.name}${this.tweaked ? ' (tweaked)' : ''}` : this.earth ? '🌍 Earth' : '🌍 custom';
    const parts = [
      `gravity ${r2(v.gravity)} g`,
      `time ×${r2(v.time)}`,
      `explosions ×${r2(v.explosion)}`,
      `floppy ${r2(v.floppy)}`,
      `debris ${Math.round(v.debris)} s`,
      `chaos ×${r2(v.chaos)}`,
      `bounce ${v.bounce > 0 ? r2(v.bounce) : 'off'}`,
    ];
    const x = this.extrasLive;
    if (x.buildingHealth !== 1) parts.push(`buildings ${Math.round(x.buildingHealth * 100)} % health`);
    if (x.glassBreak !== 1) parts.push(`glass ×${r2(x.glassBreak)}`);
    if (x.drag !== 1) parts.push(`drag ×${r2(x.drag)}`);
    if (x.bodyCaps !== 1) parts.push(`body caps ×${r2(x.bodyCaps)}`);
    const z = this.zonesSys.count;
    if (z) parts.push(`${z} gravity zone${z > 1 ? 's' : ''}`);
    return `${head} · ${parts.join(' · ')}`;
  }

  /** What differs from Earth, short (the God menu banner): '' when every value is stock (and no zone, withZones). */
  differences(withZones = true): string {
    const v = this.target;
    const parts: string[] = [];
    if (v.gravity !== EARTH.gravity) parts.push(`gravity ${r2(v.gravity)} g`);
    if (v.time !== EARTH.time) parts.push(`time ×${r2(v.time)}`);
    if (v.explosion !== EARTH.explosion) parts.push(`explosions ×${r2(v.explosion)}`);
    if (v.floppy !== EARTH.floppy) parts.push(v.floppy > EARTH.floppy ? `floppy ${r2(v.floppy)}` : `stiff ${r2(v.floppy)}`);
    if (v.debris !== EARTH.debris) parts.push(`debris ${Math.round(v.debris)} s`);
    if (v.chaos !== EARTH.chaos) parts.push(`chaos ×${r2(v.chaos)}`);
    if (v.bounce > 0) parts.push(`bounce ${r2(v.bounce)}`);
    const x = this.extrasLive;
    if (x.buildingHealth !== 1) parts.push(`buildings ${Math.round(x.buildingHealth * 100)} %`);
    if (x.glassBreak !== 1) parts.push(`glass ×${r2(x.glassBreak)}`);
    if (x.drag !== 1) parts.push(`drag ×${r2(x.drag)}`);
    if (x.bodyCaps !== 1) parts.push(`bodies ×${r2(x.bodyCaps)}`);
    const z = withZones ? this.zonesSys.count : 0;
    if (z) parts.push(`${z} gravity zone${z > 1 ? 's' : ''}`);
    return parts.join(' · ');
  }

  json(): unknown {
    return {
      preset: this.curPreset,
      tweaked: this.tweaked,
      earth: this.earth,
      values: { ...this.values },
      goal: { ...this.target },
      tweening: this.tweenT >= 0,
      bounce: this.bounce,
      extras: { ...this.extrasLive },
      gravity: { world: r2(CONFIG.physics.gravity), planes: r2(CONFIG.planes.gravity) },
      timeScale: r2(this.ctx.engine.timeScale),
      zones: this.zonesSys.list(),
      tuner: { active: this.tuner.active, touched: this.tuner.touched, tuned: this.tuner.tuned },
      knobs: this.knobs.changed(),
      changes: this.changes,
    };
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  init(): void {
    this.zonesSys.init();
    try {
      this.store = this.ctx.save.feature<SaveShape>('physicsSliders', SAVE_DEFAULTS);
      const d = this.store.data;
      const P = presetDef(String(d.preset)) ?? presetDef('earth')!;
      this.curPreset = P.id;
      this.extrasLive = { ...P.extras };
      const sv = (d.values ?? {}) as Partial<SliderValues>;
      for (const k of SLIDER_KEYS) {
        const v = clampKey(k, Number(sv[k] ?? EARTH[k]));
        this.target[k] = this.values[k] = this.from[k] = Number.isFinite(v) ? v : EARTH[k];
      }
    } catch {
      this.store = null;
    }
    this.ready = true;
    // boot: the saved world at once (no tween), and every boot value captured first
    this.push();
    this.saveT = -1;
    // R / Explode-reset ends the zones (the slider values stay)
    const onReset = (e: { keepScene?: boolean }): void => {
      if (!e.keepScene && this.zonesSys.count) this.clearZones();
    };
    const offA = this.ctx.events.on('resetRequested', onReset);
    const offB = this.ctx.events.on('carReset', onReset);
    // zones hum in and collapse with a whump (one whump when several end together)
    const offC = this.ctx.events.on('physicsSliders.zone', (e) => {
      if (e.on) this.sound.zoneOn(e.scale);
      else if (this.zoneOffT <= 0) {
        this.zoneOffT = 0.25;
        this.sound.zoneOff();
      }
    });
    this.offReset = () => {
      offA();
      offB();
      offC();
    };
  }

  update(dt: number): void {
    this.zonesSys.update(dt, this.ctx.engine.realDt);
  }

  uiUpdate(realDt: number): void {
    if (!this.ready) return;
    if (this.tweenT >= 0) this.stepTween(realDt);
    this.tuner.update(realDt);
    this.zonesSys.updateDomes(realDt);
    if (this.zoneOffT > 0) this.zoneOffT -= realDt;
    this.badgeUi.update();
    // adopt rate changes made elsewhere (`chaos rate N`, the Chaos tab slider, G13 snapshots): one persistence source
    this.chaosT -= realDt;
    if (this.chaosT <= 0) {
      this.chaosT = 1;
      const c = this.ctx.features.chaos;
      const r = c ? Number(c.rateScale) : NaN;
      if (Number.isFinite(r) && this.tweenT < 0 && Math.abs(r - this.chaosWritten) > 1e-6) {
        this.chaosWritten = r;
        this.target.chaos = this.values.chaos = this.from.chaos = clampKey('chaos', r);
        this.changed(false);
      }
    }
    if (this.saveT >= 0) {
      this.saveT -= realDt;
      if (this.saveT < 0) this.save();
    }
  }

  dispose(): void {
    this.offReset?.();
    this.offReset = null;
    this.zonesSys.dispose();
    this.tuner.dispose();
    this.knobs.restore();
    this.ctx.game.holdTimeScale('physics', null);
    this.badgeUi.dispose();
    if (this.ctx.physicsSliders === this) this.ctx.physicsSliders = undefined;
  }

  // ─────────────────────────────── internals ───────────────────────────────
  private startTween(): void {
    for (const k of SLIDER_KEYS) this.from[k] = this.values[k];
    this.tweenT = 0;
    this.version++;
    if (!(PHYS.tweenS > 0)) this.stepTween(1);
  }

  private stepTween(realDt: number): void {
    const T = Math.max(0.001, PHYS.tweenS);
    this.tweenT += realDt;
    const k = Math.min(1, this.tweenT / T);
    if (k >= 1) {
      for (const key of SLIDER_KEYS) this.values[key] = this.target[key];
      this.tweenT = -1;
    } else {
      const s = smooth(k);
      for (const key of SLIDER_KEYS) this.values[key] = this.from[key] + (this.target[key] - this.from[key]) * s;
    }
    this.changed();
  }

  /** Values moved: push them out, emit, schedule a save. */
  private changed(save = true): void {
    if (!this.ready) return;
    this.push();
    this.changes++;
    if (save) this.saveT = 0.5;
  }

  private push(): void {
    const v = this.values;
    this.knobs.apply(v, this.extrasLive);
    const t = v.time;
    if (t !== this.timeWritten) {
      this.timeWritten = t;
      this.ctx.game.holdTimeScale('physics', Math.abs(t - 1) < 1e-6 ? null : t);
    }
    const c = this.ctx.features.chaos;
    if (c && v.chaos !== this.chaosWritten) {
      this.chaosWritten = v.chaos;
      c.rateScale = v.chaos;
    }
    this.tuner.set(v.bounce, this.extrasLive.drag);
    this.payload.preset = this.curPreset;
    this.version++;
    this.ctx.events.emit('physicsTuned', this.payload);
  }

  private save(): void {
    const s = this.store;
    if (!s) return;
    const v = this.target;
    const p = this.curPreset;
    s.update((d) => {
      d.v = 1;
      d.values = { gravity: v.gravity, time: v.time, explosion: v.explosion, floppy: v.floppy, debris: v.debris, chaos: v.chaos, bounce: v.bounce };
      d.preset = p;
    });
  }

  /** What a collider gets back when its creator had already applied the bounce (D01 debris, wreck pieces). */
  private defaultRestitution(kind: string): number {
    if (kind === 'wreck') {
      const b = this.knobs.boot('breakup.restitution');
      return Number.isFinite(b) ? b : 0;
    }
    if (kind === 'debris') {
      const dmg = CONFIG.features.damage as { debris?: { restitution?: number } } | undefined;
      const r = Number(dmg?.debris?.restitution);
      return Number.isFinite(r) ? r : 0.12;
    }
    return 0.18;
  }

  /** Preset list for menus / docs. */
  static presets(): typeof PRESETS {
    return PRESETS;
  }
}

function clampKey(k: SliderKey, v: number): number {
  if (!Number.isFinite(v)) return NaN;
  const r = PHYS.ranges[k];
  if (!r) return v;
  return Math.max(r.min, Math.min(r.max, v));
}

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

export { clampKey };
