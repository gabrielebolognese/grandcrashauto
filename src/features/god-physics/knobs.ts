import { CONFIG } from '../../config';
import type { PhysicsExtras, SliderValues } from './types';

/**
 * G09 · the config values the sliders drive. Every knob is a number somewhere in CONFIG (core sections or another
 * feature's `CONFIG.features.<name>` block, all read at use time by their owners): its BOOT value is captured once
 * (first apply, after every module defined its config) and the knob writes f(boot, values, extras). Stock values give
 * f = boot exactly (× 1, √1, max(b, …) skipped), so Earth restores every boot value bit for bit. A knob writes only
 * when its own result changes, so ?debug edits survive until the slider that drives them moves. Missing paths (a
 * feature that is not built) are skipped.
 */

type F = (boot: number, v: Readonly<SliderValues>, x: Readonly<PhysicsExtras>) => number;

interface KnobDef {
  path: string;
  f: F;
}

interface Knob {
  path: string;
  obj: Record<string, unknown>;
  key: string;
  boot: number;
  f: F;
  last: number;
}

/** Floppiness → flail drive stiffness (0 = 2×, 0.5 = stock, 1 = no drive: limp). */
const stiff = (f: number): number => (f <= 0.5 ? 1 + (0.5 - f) * 2 : (1 - f) * 2);
/** Floppiness → impact speed that knocks a body limp (0 = 2.5× tougher, 1 = 0.35×). */
const limp = (f: number): number => (f <= 0.5 ? 1 + (0.5 - f) * 3 : 1 - (f - 0.5) * 1.3);
const on = (v: Readonly<SliderValues>): boolean => v.bounce > 0;

const DEFS: KnobDef[] = [
  // ── gravity: the arcade world, planes keep their ratio (gravityScale = planes / |physics| stays 0.70), ships keep
  //    theirs, D02's pancake collapses fall with the world ──
  { path: 'physics.gravity', f: (b, v) => b * v.gravity },
  { path: 'planes.gravity', f: (b, v) => b * v.gravity },
  { path: 'features.ships.gravity', f: (b, v) => b * v.gravity },
  { path: 'features.citydamage.pancake.g', f: (b, v) => b * v.gravity },
  // ── explosion power (D01 / X01 read values.explosion themselves): plane breakup blast energy × p, people fly
  //    faster (√p on the launch speed and its cap) ──
  { path: 'breakup.blast.k', f: (b, v) => b * v.explosion },
  { path: 'breakup.blast.groundMax', f: (b, v) => b * Math.sqrt(v.explosion) },
  { path: 'features.ragdolls.blastK', f: (b, v) => b * Math.sqrt(v.explosion) },
  { path: 'features.ragdolls.capBlast', f: (b, v) => b * Math.sqrt(v.explosion) },
  // ── debris lifetime (D01 reads values.debris at creation): D02 building chunks pass their own life, sky-traffic wrecks ──
  { path: 'features.citydamage.debrisLife', f: (b, v) => (b * v.debris) / 8 },
  { path: 'missiles.traffic.wreckKeepS', f: (b, v) => (b * v.debris) / 8 },
  // ── ragdoll floppiness (C03) ──
  { path: 'features.ragdolls.flailK', f: (b, v) => b * stiff(v.floppy) },
  { path: 'features.ragdolls.limpImpact', f: (b, v) => b * limp(v.floppy) },
  // ── bounce: ragdolls (restitution, and slower hits bounce too), plane wreck pieces (no more dig-in smash, no
  //    energy guard eating the rebound). D01 debris read `bounce` at creation; live colliders: Tuner.ts ──
  { path: 'features.ragdolls.restitution', f: (b, v) => (on(v) ? Math.max(b, v.bounce) : b) },
  { path: 'features.ragdolls.bounceMin', f: (b, v) => (on(v) ? b * (1 - 0.8 * v.bounce) : b) },
  { path: 'breakup.restitution', f: (b, v) => (on(v) ? Math.max(b, v.bounce) : b) },
  { path: 'breakup.guardRestitution', f: (b, v) => (on(v) ? Math.max(b, v.bounce) : b) },
  { path: 'breakup.smash.maxRebound', f: (b, v) => (on(v) ? Math.max(b, 80 * v.bounce) : b) },
  { path: 'breakup.smash.keepTangentHi', f: (b, v) => (on(v) ? b + (0.92 - b) * v.bounce : b) },
  { path: 'breakup.smash.keepTangentLo', f: (b, v) => (on(v) ? b + (0.85 - b) * v.bounce : b) },
  // ── preset extras: Glass City (D02 chunk health, glass breaks from further), Feather World (people drift),
  //    Heavy Metal (more debris bodies on desktop + Z05 body caps: maxActiveBodies / maxBodies / debrisBodies /
  //    ragdolls / graveyard) ──
  { path: 'features.citydamage.activateDp', f: (b, _v, x) => b * x.buildingHealth },
  { path: 'features.citydamage.hp.concrete', f: (b, _v, x) => b * x.buildingHealth },
  { path: 'features.citydamage.hp.brick', f: (b, _v, x) => b * x.buildingHealth },
  { path: 'features.citydamage.hp.storefront', f: (b, _v, x) => b * x.buildingHealth },
  { path: 'features.citydamage.hp.glass', f: (b, _v, x) => b * x.buildingHealth },
  { path: 'features.citydamage.hp.core', f: (b, _v, x) => b * x.buildingHealth },
  { path: 'features.citydamage.hp.attach', f: (b, _v, x) => b * x.buildingHealth },
  { path: 'features.damage.resist.glass.explosion', f: (b, _v, x) => b * x.glassBreak },
  { path: 'features.damage.resist.glass.impact', f: (b, _v, x) => b * x.glassBreak },
  { path: 'features.damage.resist.glass.bullet', f: (b, _v, x) => b * x.glassBreak },
  { path: 'features.damage.resist.glass.shake', f: (b, _v, x) => b * x.glassBreak },
  { path: 'features.shockwave.glassDv', f: (b, _v, x) => b / x.glassBreak },
  { path: 'features.ragdolls.airDrag', f: (b, _v, x) => b * x.drag },
  { path: 'features.damage.debris.bodies.high', f: (b, _v, x) => Math.round(b * x.bodyCaps) },
  { path: 'physics.budget.capScale', f: (b, _v, x) => b * x.bodyCaps },
];

export class Knobs {
  private knobs: Knob[] | null = null;

  /** Resolve every path and capture the boot values (once). */
  private resolve(): Knob[] {
    if (this.knobs) return this.knobs;
    const out: Knob[] = [];
    for (const d of DEFS) {
      const parts = d.path.split('.');
      let obj: unknown = CONFIG;
      for (let i = 0; i < parts.length - 1 && obj; i++) obj = (obj as Record<string, unknown>)[parts[i]];
      const key = parts[parts.length - 1];
      if (!obj || typeof obj !== 'object') continue;
      const boot = (obj as Record<string, unknown>)[key];
      if (typeof boot !== 'number' || !Number.isFinite(boot)) continue;
      out.push({ path: d.path, obj: obj as Record<string, unknown>, key, boot, f: d.f, last: NaN });
    }
    return (this.knobs = out);
  }

  /** Write every knob whose result changed. No allocations after the first call. */
  apply(v: Readonly<SliderValues>, x: Readonly<PhysicsExtras>): void {
    const ks = this.resolve();
    for (let i = 0; i < ks.length; i++) {
      const k = ks[i];
      let val = k.f(k.boot, v, x);
      if (!Number.isFinite(val)) val = k.boot;
      if (val === k.last) continue;
      k.last = val;
      k.obj[k.key] = val;
    }
  }

  /** Boot value of a path (NaN when unknown): agent state / tests. */
  boot(path: string): number {
    const k = this.resolve().find((q) => q.path === path);
    return k ? k.boot : NaN;
  }

  /** Put every boot value back (dispose: the feature is unloaded). */
  restore(): void {
    for (const k of this.knobs ?? []) {
      k.obj[k.key] = k.boot;
      k.last = k.boot;
    }
  }

  /** Knobs whose live value differs from boot (agent state). */
  changed(): { path: string; boot: number; now: number }[] {
    const out: { path: string; boot: number; now: number }[] = [];
    for (const k of this.resolve()) {
      const now = Number(k.obj[k.key]);
      if (now !== k.boot) out.push({ path: k.path, boot: k.boot, now: Math.round(now * 1000) / 1000 });
    }
    return out;
  }

  get count(): number {
    return this.resolve().length;
  }
}
