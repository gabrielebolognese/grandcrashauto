import type { GameContext } from './contracts';
import { registerBookmarkPart, registerCodex } from './registry';

/**
 * Z00 · Core content for the god-menu registries, so the Codex (G11) and bookmarks (G14) have the base game from day
 * one: Codex pages for driving, flying, on foot, explode / reset and the map; bookmark parts for the clock, the
 * weather and who / where you are. Owner: T1.
 */
let installed = false;

export function installCoreContent(): void {
  if (installed) return;
  installed = true;
  registerCodex({
    id: 'core.car', title: 'Driving', category: 'Basics', feature: 'core',
    pitch: 'Your car: fast, tough, made to be crashed. Hit the ramps, roll it, launch it off the highway.',
    controls: {
      pc: 'WASD / arrows drive · Space handbrake · Shift turbo · Q/E barrel rolls in the air · H horn · L lights · B look back · C camera',
      pad: 'left stick steer · RT gas · LT brake · A turbo · B handbrake · D-pad ←/→ barrel rolls · D-pad ↑ lights · L3 horn · right stick back = look back · R3 camera · X enter / exit',
      phone: 'left: steering slider (or buttons / tilt in Settings) · right: gas, brake, handbrake, TURBO; FIRE / ALT above the gas (slide up from gas: full speed while firing) · LIGHTS, HORN, LOOK above the brake',
    },
    tryIt: 'become car; day; gas 3; turbo 2',
  });
  registerCodex({
    id: 'core.plane', title: 'Flying', category: 'Basics', feature: 'core',
    pitch: 'Four planes from a prop to a jumbo. Fly them, blow their engines one by one, split them in half.',
    controls: {
      pc: 'W/S pitch · A/D bank · Q/E rudder · Shift/Ctrl throttle · G gear · 1–4 explode engines · M split · T tail · F walk the cabin',
      pad: 'left stick pitch / bank · right stick X rudder · RT/LT throttle · A full power (stopped: AIRBORNE) · B brakes · D-pad ↑ gear · D-pad ←/→ split middle / tail · RB fire (unarmed: next engine) · LB lock (unarmed: switch part) · Y explode',
      phone: 'flight stick on the left, throttle slider on the right with FIRE / ALT above it; GEAR, WINGS, WALK, PART, PLANE, REPLAY beside it; engines above 💥',
    },
    tryIt: 'fly jumbo agl 300; wait 4; engine 1; wait 3; split',
  });
  registerCodex({
    id: 'core.foot', title: 'On foot', category: 'Basics', feature: 'core',
    pitch: 'Step out anywhere, or jump out of a flying plane and skydive down. Self-destruct sends you flying.',
    controls: {
      pc: 'WASD walk · Shift run · Space jump · mouse look (click) · C first / third person · X self-destruct · F get back in your car · in an airliner cabin: E sit, Q window',
      pad: 'left stick walk · right stick look · RT jump · A sprint · B grab · R3 first / third person · RB fire · LB aim · the same in an airliner cabin (D-pad ← window)',
      phone: 'walk stick on the left, drag to look, FIRE / ALT bottom right, GRAB · JUMP · VIEW above them, FLY AGAIN · CAR',
    },
    tryIt: 'fly jumbo agl 700; wait 3; become foot',
  });
  registerCodex({
    id: 'core.explode', title: 'Explode & reset', category: 'Basics', feature: 'core',
    pitch: 'Whatever you are, X blows it up in slow motion. X again (or R) and you are back, repaired.',
    controls: { pc: 'X explode · R reset', pad: 'Y tap explode · hold Y 0.6 s reset', phone: '💥 at the bottom (hold = reset)' },
    tryIt: 'become car; gas 2; wait 1.5; explode',
  });
  registerCodex({
    id: 'core.controls', title: 'Controls', category: 'Basics', feature: 'core',
    pitch: 'One grammar for every machine: FIRE, ALT, BOOST, SPECIAL, GOD. The same key, pad button and thumb spot mean the same thing in a car, a jet, as the hero or on foot.',
    controls: {
      pc: 'Tab god menu · N map · F1 or / Codex · C camera · K slow-mo · X explode · R reset · F enter / exit · LMB or J fire · RMB or I alt (hold: aim / lock / charge) · wheel or [ ] weapons · hold Z wheel · Shift boost · Esc pause · F8 recording mode · hero / plane "down" is also - or PgDn (Ctrl+W closes the tab)',
      pad: 'RB fire · LB alt · A boost · B brake / grab · X enter · Y explode (hold: reset) · RT up / gas · LT down / brake · D-pad ← → ↑ specials · D-pad ↓ weapons (hold: wheel) · L3 horn · R3 camera · View god menu · View + ↑ map · View + ← slow-mo · View + → director · View + ↓ Codex · View + Y Become · View + X spawn again · Menu pause',
      phone: '☰ GOD top-left · MAP top-right · right thumb: FIRE (hold = auto) with ALT above it and the WEAPON chip beside it (long-press = wheel) · up to six mode buttons in fixed spots · 💥 bottom centre (hold = reset) · ⏱ slow-mo and 🎬 director in the top bar',
    },
    actions: ['weapon.fire', 'weapon.alt', 'weapon.wheel', 'god.menu', 'god.codex', 'slowmo.toggle'],
    tryIt: 'become car; spawn damage.gastank x6 ahead 60; gas 4; wait 1; trigger 2',
  });
  registerCodex({
    id: 'core.map', title: 'Map & teleport', category: 'Basics', feature: 'core',
    pitch: 'The whole world on one map: pick a place and you are there.',
    controls: { pc: 'N map', pad: 'View + D-pad up', phone: 'MAP (top right)' },
    tryIt: 'places',
  });

  // Z10 · auto quality governor
  registerCodex({
    id: 'core.autoquality', title: 'Always smooth', category: 'Basics', feature: 'core',
    pitch: "The game trims what you won't miss to keep every crash fluid: far crowds thin, the horizon pulls in a little, the resolution dips. A big blast near you always keeps its full fireball, and recordings are always full quality.",
    controls: {
      pc: 'Settings → Graphics → Auto quality (on by default) · ?debug shows "Q −3 (gpu)"',
      pad: 'Settings → Graphics → Auto quality',
      phone: 'Settings → Graphics → Auto quality',
    },
    tryIt: 'quality governor',
  });

  // ── bookmarks (G14): each part returns the gca lines that recreate it ──
  registerBookmarkPart('core.time', (ctx) => {
    const h = ctx.env.clockHours;
    if (h === undefined || !Number.isFinite(h)) return '';
    const hh = Math.floor(((h % 24) + 24) % 24);
    const mm = Math.floor((h - Math.floor(h)) * 60);
    return `time ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  });
  registerBookmarkPart('core.weather', (ctx) => {
    const w = ctx.settings.values.weather;
    const word: Record<string, string> = { clear: 'clear', fewClouds: 'clouds', cloudy: 'cloudy', overcast: 'overcast', lightRain: 'drizzle', heavyRain: 'rain', storm: 'storm', fog: 'fog', snow: 'snow', sandstorm: 'sandstorm' }; // T3 hook (B05-b): sandstorm
    return word[w] ? `weather ${word[w]}` : '';
  });
  registerBookmarkPart('core.player', (ctx) => playerLine(ctx));
}

/** "become <id>; teleport at X Z [agl A] heading H" for where the player is now (ABSOLUTE coordinates). */
export function playerLine(ctx: GameContext): string {
  if (ctx.game.state !== 'driving' && ctx.game.state !== 'paused') return '';
  const a = ctx.control.active;
  const h = a.handoff({ position: ctx.engine.camera.position.clone(), velocity: ctx.engine.camera.position.clone().set(0, 0, 0), yaw: 0, pitch: 0, agl: 0, grounded: true });
  const o = ctx.origin.offset;
  const heading = ((((Math.PI - h.yaw) * 180) / Math.PI) % 360 + 360) % 360;
  const agl = h.grounded ? '' : ` agl ${Math.round(h.agl)}`;
  return `become ${a.id}; teleport at ${Math.round(h.position.x + o.x)} ${Math.round(h.position.z + o.z)}${agl} heading ${Math.round(heading)}`;
}
