import type { Handoff, PlayableDef } from '../../game/registry';
import { BECOME } from './config';
import { len2 } from '../../core/math';

/**
 * G03 · The Become rules (spec table), applied to the hand-off BEFORE the new playable's enter():
 *  - into anything that flies (`def.air`): lifted to max(agl, its minimum: planes 300 m, jets 200 m, helicopters 30 m),
 *    at max(|v|, cruise) along your heading, level (the hero instead hovers: v × 0.3);
 *  - into anything on the ground from more than `fallAgl` (30 m) up: same position and velocity (cars fall with their
 *    momentum, on foot = skydive);
 *  - an altitude chip (500 m · 3 km · 10 km) overrides the height ("drop from there" for ground vehicles).
 * Pure: reads the hand-off and the target's def, writes the result; the caller passes `agl` / `speed` to
 * ControlManager (Z00) and lifts cars back into the air after the vehicle's reset snapped them down.
 */

export type RuleKind = 'ground' | 'lift' | 'air' | 'hover' | 'fall' | 'skydive' | 'drop';

export interface RuleOut {
  /** Height above the ground to arrive at (undefined = keep yours). */
  agl?: number;
  /** Horizontal speed along your heading (undefined = keep your velocity as it is). */
  speed?: number;
  /** It arrives off the ground (a car is lifted back to the hand-off pose after its reset). */
  airborne: boolean;
  rule: RuleKind;
}

/** Characters / heroes that fly hover where you were instead of flying on at cruise. */
export const isHoverer = (d: PlayableDef): boolean => (d.mode as string) === 'hero' || (d.group === 'Characters' && !!d.air);

/** Minimum height above the ground a flying playable starts at (rules table, never below its own def.minAgl). */
export function minAglOf(d: PlayableDef): number {
  const g = d.group === 'Planes' ? BECOME.minAglPlane : d.group === 'Jets' ? BECOME.minAglJet : d.group === 'Helicopters' ? BECOME.minAglHeli : 0;
  return Math.max(g, d.minAgl ?? 0);
}

/**
 * The rules for one swap. `h` = where you are now (LOCAL; not modified), `to` = what you become, `chip` = an altitude
 * chip in m above the ground (null = here).
 */
export function applyRules(h: Handoff, to: PlayableDef, chip: number | null, out: RuleOut): RuleOut {
  const vh = len2(h.velocity.x, h.velocity.z);
  const chipOn = chip !== null && Number.isFinite(chip);
  let agl = chipOn ? Math.max(0, chip!) : h.agl;
  out.agl = chipOn ? agl : undefined;
  out.speed = undefined;
  if (to.air) {
    if (isHoverer(to)) {
      out.agl = chipOn ? agl : undefined;
      out.speed = vh * BECOME.heroKeep;
      out.airborne = agl > 0.5;
      out.rule = 'hover';
      return out;
    }
    const min = minAglOf(to);
    const lifted = agl < min;
    if (lifted) agl = min;
    out.agl = lifted || chipOn ? agl : undefined;
    const cruise = to.cruise ?? 0;
    // from the ground (or slow): cruise; in the air: keep your speed, at least cruise, at most airSpeedMax × cruise
    out.speed = cruise > 0 ? Math.min(Math.max(vh, cruise), cruise * BECOME.airSpeedMax) : vh > 1 ? vh : undefined;
    out.airborne = true;
    out.rule = lifted || h.grounded ? 'lift' : 'air';
    return out;
  }
  if (chipOn) {
    out.airborne = agl > 0.5;
    out.rule = agl > 0.5 ? 'drop' : 'ground';
    return out;
  }
  if (agl > BECOME.fallAgl) {
    out.airborne = true;
    out.rule = to.mode === 'foot' ? 'skydive' : 'fall';
    return out;
  }
  out.airborne = !h.grounded && agl > 0.5;
  out.rule = 'ground';
  return out;
}

/** One line per rule (agent report, endpoint table). */
export const RULE_TEXT: Record<RuleKind, string> = {
  ground: 'same place, same speed',
  lift: 'lifted into the air at cruise, level',
  air: 'same sky, same speed',
  hover: 'hovering where you were',
  fall: 'falling with your momentum',
  skydive: 'skydiving',
  drop: 'dropped from there',
};
