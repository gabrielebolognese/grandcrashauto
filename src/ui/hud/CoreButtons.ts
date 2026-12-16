import type { HudButtonHandle, HudButtonSpec } from '../../game/contracts';
import { registerGodItem } from '../../game/registry';
import type { UIHost } from '../host';
import { uiSound } from '../widgets';

/** What the core buttons need from the UI layers they replace / drive. */
export interface CoreButtonDeps {
  add(spec: HudButtonSpec): HudButtonHandle;
  /** FlightHud popovers (PLANE picker, WINGS panel). */
  flight: { togglePicker(): void; toggleWings(): void; readonly pickerOpen: boolean; readonly wingsOpen: boolean };
  /** WalkControls holds (on foot the slot buttons drive them, so the walk layer does not overwrite touch.grab/jump). */
  walk: { setHold(kind: 'grab' | 'jump', down: boolean): void };
  /** The big swipe BARREL ROLL button (Stunts) is up: the r4 / r5 roll buttons step aside. */
  rollOffered(): boolean;
}

/**
 * U01 · The core playables' phone buttons in the fixed HUD slots (one grammar, never overlapping), plus MAP and the
 * core chips. In each mode only the owner of that mode's playable assigns r1–r6; for car / plane / foot that is core:
 *  - every mode: MAP (top-right). Chips: ☢ NUKE / 🚀 MISSILE CAM, 🎯 HIT PLANE CAM, 👁 STOP WATCHING (moved from the
 *    plane dock; the cams also join the C camera cycle), ☀ day / night (lowest priority: it yields to feature chips).
 *  - car: r1 LIGHTS, r2 HORN (hold), r3 LOOK BACK (hold), r4 / r5 BARREL L / R (only airborne).
 *  - plane: r1 GEAR, r2 ✂ WINGS, r3 WALK, r4 SWITCH PART, r5 PLANE picker, r6 REPLAY (the old FlightHud dock).
 *  - foot: r1 GRAB (hold), r2 JUMP (hold), r3 VIEW.
 * They all have priority -1: a feature's button for the same slot (a jet's FLARES / SPEED BRAKE, a fleet vehicle's
 * special) replaces them while it is visible.
 * Day / night and ● recording mode are also god-menu items (G01 lists registry.godItems()). Owner: T1.
 */
/** Core's own mode buttons yield their slot to a feature's button while that one is up (V01 specials, P01 jets). */
const CORE = -1;

export function installCoreButtons(host: UIHost, d: CoreButtonDeps): void {
  const { ctx } = host;
  const { add } = d;
  const click = (fn: () => void, sound: 'click' | 'confirm' = 'click') => () => {
    uiSound(sound);
    fn();
  };

  // ── every mode ──
  add({ id: 'core.map', slot: 'map', label: 'Map', icon: '🗺', modes: 'all', action: 'map', onPress: click(() => ctx.nav?.openMap?.()) });

  // ── car ──
  const car = ['car'] as const;
  const air = () => !!ctx.vehicle.state.airborne && !ctx.vehicle.state.exploded && !d.rollOffered();
  add({
    id: 'core.lights', slot: 'r1', priority: CORE, label: 'Lights', icon: '💡', modes: car, action: 'lights',
    onPress: click(() => ctx.input.press('lights')),
    active: () => (ctx.vehicle.state.headlights ?? 'off') !== 'off',
  });
  add({ id: 'core.horn', slot: 'r2', priority: CORE, label: 'Horn', icon: '📯', modes: car, action: 'horn', touchOnly: true, onHold: (on) => (ctx.input.touch.horn = on) });
  add({ id: 'core.lookBack', slot: 'r3', priority: CORE, label: 'Look', icon: '👀', modes: car, action: 'lookBack', touchOnly: true, onHold: (on) => (ctx.input.touch.lookBack = on) });
  add({ id: 'core.barrelL', slot: 'r4', priority: CORE, label: 'Roll', icon: '⟲', modes: car, action: 'barrelLeft', touchOnly: true, visible: air, onPress: click(() => ctx.input.press('barrelLeft')) });
  add({ id: 'core.barrelR', slot: 'r5', priority: CORE, label: 'Roll', icon: '⟳', modes: car, action: 'barrelRight', touchOnly: true, visible: air, onPress: click(() => ctx.input.press('barrelRight')) });

  // ── plane (the old FlightHud dock) ──
  const plane = ['plane'] as const;
  const p = () => ctx.planes;
  const flying = () => !ctx.walker?.active && !p().inCockpitSequence;
  add({
    id: 'core.gear', slot: 'r1', priority: CORE, label: 'Gear', icon: '⚙', modes: plane, action: 'gear',
    visible: () => flying() && !p().crashed,
    onPress: click(() => ctx.input.press('gear')),
    active: () => (p().state?.gear ?? 1) > 0.5,
  });
  add({
    id: 'core.wings', slot: 'r2', priority: CORE, label: 'Wings', icon: '✂', modes: plane,
    visible: () => flying() && !p().crashed && typeof p().breakWing === 'function' && !!p().currentTracked?.body,
    onPress: click(() => d.flight.toggleWings()),
    active: () => d.flight.wingsOpen,
  });
  add({
    id: 'core.walk', slot: 'r3', priority: CORE, label: 'Walk', icon: '🚶', modes: plane, action: 'interact',
    visible: () => !ctx.walker?.active && !!ctx.walker?.canStart(),
    onPress: click(() => ctx.walker.start(), 'confirm'),
  });
  add({
    id: 'core.switchPart', slot: 'r4', priority: CORE, label: 'Part', icon: '⇄', modes: plane, action: 'switchTarget',
    visible: () => !ctx.walker?.active && !!p().canCycleTarget,
    onPress: click(() => p().cycleTarget?.()),
  });
  add({
    id: 'core.planePick', slot: 'r5', priority: CORE, label: 'Plane', icon: '✈', modes: plane,
    visible: () => flying() && typeof p().switchType === 'function',
    onPress: click(() => d.flight.togglePicker()),
    active: () => d.flight.pickerOpen,
  });
  add({
    id: 'core.replay', slot: 'r6', priority: CORE, label: 'Replay', icon: '🎬', modes: plane,
    visible: () => !ctx.walker?.active && !!ctx.replay?.canReplay && !ctx.replay.active,
    onPress: click(() => ctx.replay.start(), 'confirm'),
  });

  // ── on foot ──
  const foot = ['foot'] as const;
  add({ id: 'core.grab', slot: 'r1', priority: CORE, label: 'Grab', icon: '✋', modes: foot, touchOnly: true, onHold: (on) => d.walk.setHold('grab', on) });
  add({ id: 'core.jump', slot: 'r2', priority: CORE, label: 'Jump', icon: '⤒', modes: foot, action: 'up', touchOnly: true, onHold: (on) => d.walk.setHold('jump', on) });
  add({ id: 'core.view', slot: 'r3', priority: CORE, label: 'View', icon: '👁', modes: foot, action: 'camera', onPress: click(() => ctx.walker?.toggleView()) });

  // ── chips: the missile / hit-plane cams (also in the C cycle) and STOP WATCHING ──
  const offer = () => (ctx.replay?.active ? null : (ctx.missiles?.camOffer?.() ?? null));
  const spectate = (kind: 'missile' | 'hit') => () => {
    uiSound('confirm');
    const t = ctx.missiles?.spectate?.(kind);
    if (t) ctx.events.emit('toast', { text: t, ms: 1600 });
  };
  let camM: HudButtonHandle | null = null;
  camM = add({
    id: 'core.missileCam', slot: 'chip', label: 'Nuke cam', icon: '☢', modes: ['car', 'plane'], priority: 30, action: 'camera',
    visible: () => {
      const m = offer()?.missile ?? null;
      if (m && camM) {
        camM.setIcon(m === 'nuke' ? '☢' : '🚀');
        camM.setLabel(m === 'nuke' ? 'Nuke cam' : 'Missile cam');
      }
      return !!m;
    },
    onPress: spectate('missile'),
  });
  add({ id: 'core.hitCam', slot: 'chip', label: 'Hit cam', icon: '🎯', modes: ['car', 'plane'], priority: 29, visible: () => !!offer()?.hit, onPress: spectate('hit') });
  add({
    id: 'core.stopWatch', slot: 'chip', label: 'Stop watching', icon: '👁', modes: ['plane'], priority: 28,
    visible: () => !ctx.replay?.active && !!ctx.missiles?.watchingName,
    onPress: click(() => {
      const t = ctx.missiles?.watchPlane?.(null);
      if (t) ctx.events.emit('toast', { text: t, ms: 1400 });
    }),
  });

  // ── day / night: one tap day → sunset → night (user request); a chip while there is room, and a god-menu item ──
  const dayNight = () => {
    const env = ctx.env;
    if (!env?.setTime) return;
    const hr = env.clockHours ?? 12;
    const next = hr >= 6.5 && hr < 17.5 ? 19.3 : hr >= 17.5 && hr < 21.5 ? 23 : 12;
    env.setTime(next);
    ctx.events.emit('toast', { text: next === 12 ? '☀ Day' : next === 23 ? '🌙 Night' : '🌇 Sunset', ms: 900 });
  };
  let dn: HudButtonHandle | null = null;
  dn = add({
    id: 'core.dayNight', slot: 'chip', label: 'Day / night', icon: '☀', modes: 'all', priority: -10,
    visible: () => {
      const hr = ctx.env?.clockHours ?? 12;
      dn?.setIcon(hr >= 6.5 && hr < 17.5 ? '☀' : hr >= 17.5 && hr < 21.5 ? '🌇' : '🌙');
      return true;
    },
    onPress: click(dayNight),
  });
  registerGodItem({ id: 'core.dayNight', tab: 'time', label: 'Day → sunset → night', icon: '🌗', feature: 'core', kind: 'button', onPress: dayNight, command: 'day · sunset · night' });
  registerGodItem({
    id: 'core.rec', tab: 'world', section: 'Screen', label: 'Recording mode (F8)', icon: '●', feature: 'core', kind: 'toggle',
    get: () => host.recMode,
    set: (v) => host.setRecMode(!!v),
    command: 'rec on · rec off',
  });
}

