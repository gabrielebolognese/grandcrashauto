import type { GameContext } from '../../game/contracts';
import { registerCodex, registry, type CodexEntry } from '../../game/registry';

/**
 * G11 · Codex pages for everything that existed before part 4 (driving stunts, planes, their destruction, missiles,
 * the sky, recording mode). Registered at init (live data such as the tower ids is there by then), each only when no
 * other lane registered the same id first (T1's core content owns core.explode). Wording follows the endpoint §4–§6.
 * `caption` is the TRY IT caption's main control per device (module augmentation below; other lanes may set it too).
 */

declare module '../../game/registry' {
  interface CodexEntry {
    /** G11 · The TRY IT caption: the one control to try first, per device ("Hold ALT to charge the Nova Beam"). */
    caption?: { pc?: string; pad?: string; phone?: string };
    /** G11 · Icon of the Codex row (else the first emoji of the title, else by category). */
    icon?: string;
  }
}

const FEATURE = 'codex';

type Entry = Omit<CodexEntry, 'feature'>;

const ENTRIES: Entry[] = [
  {
    id: 'core.explode', title: 'Explode & reset', category: 'Basics', icon: '💥',
    pitch: 'Whatever you are, X blows it up in slow motion. X again (or R) and you are back, repaired.',
    controls: { pc: 'X explode · R reset', pad: 'Y tap explode · hold Y 0.6 s reset', phone: '💥 at the bottom (hold = reset)' },
    caption: { pc: 'Press X to explode, R to reset', pad: 'Tap Y to explode, hold Y to reset', phone: 'Tap 💥 to explode, hold it to reset' },
    tryIt: 'car; gas 3; wait 2; explode; wait 3; reset',
  },
  {
    id: 'core.turbo', title: 'Turbo, jumps & barrel rolls', category: 'Vehicles', icon: '🚀',
    pitch: 'Turbo off a ramp, then roll the car in mid-air. Ramps and mega jumps wait on every highway.',
    controls: {
      pc: 'Shift turbo (hold; the bar refills) · Q / E barrel roll left / right while airborne · Space handbrake · land it, or X mid-air',
      pad: 'A turbo · D-pad ← / → barrel rolls while airborne · B handbrake · Y explode mid-air',
      phone: 'TURBO by the gas pedal · ⟲ / ⟳ ROLL buttons appear while you fly (or the big BARREL ROLL swipe button) · 💥 explode',
    },
    caption: { pc: 'Hold Shift for turbo, Q / E to barrel roll in the air', pad: 'Hold A for turbo, D-pad ← / → to roll in the air', phone: 'Hold TURBO, then tap ⟲ / ⟳ in the air' },
    tryIt: 'teleport jump roll; turbo 4; wait 2.2; barrel left',
  },
  {
    id: 'core.hoodcam', title: 'Hood cam: blinded by your own hood', category: 'Vehicles', icon: '🎥',
    pitch: 'Ride the hood camera with a popped hood and floor it: past ~120 km/h the wind flips the hood up and SLAMS it into the lens (the view jolts, painted metal fills the frame), then you lean out of the driver\'s window to see the road past it, buffeted by the wind. Slow down and it drops back; go faster and it tears off over the roof.',
    controls: {
      pc: 'C cycles chase → hood → orbit · crash the nose (or Tab → Chaos → Vehicles → Wreck my car) to pop the hood · Shift turbo · drag = look around',
      pad: 'R3 cycles the camera · crash the nose to pop the hood · A turbo · right stick looks around',
      phone: 'Camera in the top bar (tap until Hood camera) · crash the nose to pop the hood · TURBO · drag to look around',
    },
    caption: { pc: 'C for the hood cam, then floor it', pad: 'R3 for the hood cam, then floor it', phone: 'Camera → Hood camera, then floor it' },
    tryIt: 'car; teleport highway; cam hood; wreck hood; gas 10; turbo 6; wait 8',
  },
  {
    id: 'core.planes', title: 'Fly any plane', category: 'Air', icon: '✈',
    pitch: 'A prop plane, a private jet, an airliner and a jumbo, all flyable, all breakable, from the first second.',
    controls: {
      pc: 'W/S pitch · A/D bank · Q/E rudder · Shift / Ctrl throttle (or + / −) · B / Space brakes · G gear · F walk the cabin · C camera (cockpit, wing, chase)',
      pad: 'left stick pitch / bank · right stick X rudder · RT / LT throttle · A full power (stopped: AIRBORNE) · B brakes · D-pad ↑ gear · R3 camera',
      phone: 'flight stick on the left, throttle slider on the right · GEAR, WINGS, WALK, PART, PLANE, REPLAY in the right column · PLANE picks another type',
    },
    caption: { pc: 'W/S pitch · A/D bank · Shift / Ctrl throttle', pad: 'Left stick flies · RT / LT throttle', phone: 'Flight stick on the left, throttle on the right' },
    tryIt: 'fly airliner agl 400; wait 3',
  },
  {
    id: 'core.engines', title: 'Blow the engines one by one', category: 'Air', icon: '🔥',
    pitch: 'Pop engine 1, then 2, then 3: fire, smoke, a lurch, a jumbo fighting to stay up, and passengers who notice.',
    controls: {
      pc: '1–4 explode that engine (numbered left to right from the cockpit) · M split the middle · T blow the tail · X everything',
      pad: 'RB (unarmed) the next intact engine · D-pad ← split · D-pad → tail · Y explode',
      phone: 'the engine buttons above 💥 (one per engine) · PART · 💥 explode',
    },
    caption: { pc: 'Press 1–4 to blow an engine', pad: 'RB blows the next engine', phone: 'Tap an engine button above 💥' },
    tryIt: 'fly jumbo; engine 1; wait 3; engine 2; wait 3; engine 3',
  },
  {
    id: 'core.split', title: 'Split the plane in half', category: 'Air', icon: '✂',
    pitch: 'The fuselage tears at the middle, both halves keep their momentum and tumble, burn and slide.',
    controls: {
      pc: 'M split the middle · T blow the tail · V switch the camera between the pieces · C cameras',
      pad: 'D-pad ← split · D-pad → tail · LB (unarmed) switch piece · R3 camera',
      phone: 'PART switches the piece you follow · ✂ WINGS for the wing panel · 💥 explode',
    },
    caption: { pc: 'Press M to split, T for the tail', pad: 'D-pad ← splits, D-pad → the tail', phone: 'PART follows the other half' },
    tryIt: 'fly jumbo agl 22 speed 150; wait 6; pitch up 2; wait 2; split',
  },
  {
    id: 'core.wings', title: 'Break a wing', category: 'Air', icon: '🪽',
    pitch: 'Tear a wing in half or snip the tip: the break burns, the plane rolls into a spin it cannot win.',
    controls: {
      pc: 'the WINGS panel (phone / mouse) · gca: wing left half · wing right far',
      pad: 'Y explode (wings: from the WINGS panel with the mouse or a tap)',
      phone: '✂ WINGS (right column) → pick a wing and how much',
    },
    caption: { pc: 'Watch the spin: X to finish it', pad: 'Watch the spin: Y to finish it', phone: '✂ WINGS tears the other one' },
    tryIt: 'fly airliner agl 700; wing left half',
  },
  {
    id: 'core.cabin', title: 'Walk the cabin', category: 'Air', icon: '🚶',
    pitch: 'Get up in an airliner or a jumbo and walk the aisle while it flies, then while it breaks apart around you.',
    controls: {
      pc: 'F get up / back to the seat · WASD walk · Shift run · Space jump · E sit / grab · Q look out of a window · C first / third person',
      pad: 'X get up / sit · left stick walk · right stick look · A sprint · B grab · RT jump · D-pad ← window',
      phone: 'WALK (right column) · walk stick on the left, drag to look · GRAB · JUMP · VIEW · FLY AGAIN',
    },
    caption: { pc: 'WASD walk · Q window · F back to the seat', pad: 'Left stick walks · D-pad ← window', phone: 'Walk stick on the left · FLY AGAIN to sit' },
    tryIt: 'fly jumbo agl 500; walk; wait 4; split',
  },
  {
    id: 'core.missiles', title: 'Air defence & missiles', category: 'Weapons', icon: '🎯',
    pitch: 'Six turrets in the mountains: Twin, Quad, Octo and Nuke. Pick a sky plane on the map and send a salvo.',
    controls: {
      pc: 'N map → click a plane → SHOOT → click a turret · in the control room: A/D/W or arrows aim · L AUTO LOCK · S fire · C missile cam · BACK leaves',
      pad: 'View + D-pad ↑ map → A on a plane → SHOOT · in the control room: left stick aim · RB fire · B back',
      phone: 'MAP → tap a plane → SHOOT → tap a turret · drag to aim · AUTO LOCK · FIRE · BACK',
    },
    caption: { pc: 'S fires again · C rides the missile', pad: 'RB fires again', phone: 'FIRE again · BACK to your plane' },
    tryIt: 'traffic; shoot nearest from octo all spread',
  },
  {
    id: 'core.ram', title: 'RAM another plane', category: 'Air', icon: '💢',
    pitch: 'Your autopilot hunts a real sky plane and flies straight into it. Both go down, the replay shows both.',
    controls: {
      pc: 'flying: N map → click a plane → RAM IT · fly into any plane yourself',
      pad: 'flying: View + D-pad ↑ map → A on a plane → RAM IT',
      phone: 'flying: MAP → tap a plane → RAM IT',
    },
    caption: { pc: 'Hands off: the autopilot aims', pad: 'Hands off: the autopilot aims', phone: 'Hands off: the autopilot aims' },
    tryIt: 'fly jumbo agl 800; ram nearest',
  },
  {
    id: 'core.nuke', title: 'Nuke', category: 'Destruction', icon: '☢',
    pitch: 'An airburst over any place: the flash, the wave, every plane within 1.8 km and the forest below flattened.',
    controls: {
      pc: 'N map → click a place or a plane → NUKE · C → NUKE CAM rides it in · K slow-mo for the flash',
      pad: 'View + D-pad ↑ map → A on a place → NUKE · View + D-pad ← slow-mo',
      phone: 'MAP → tap a place or a plane → NUKE · ☢ chip = NUKE CAM · ⏱ slow-mo',
    },
    caption: { pc: 'C rides the nuke · K slow-mo', pad: 'View + D-pad ← for slow-mo', phone: '☢ rides the nuke in' },
    tryIt: 'fly airliner agl 2500; nuke downtown',
  },
  {
    id: 'core.watch', title: 'WATCH IT', category: 'Air', icon: '👁',
    pitch: 'Fly in formation beside any sky plane and keep the camera on it: the best seat for its last flight.',
    controls: {
      pc: 'flying: N map → click a plane → WATCH IT · STOP WATCHING (right column) or C',
      pad: 'flying: View + D-pad ↑ map → A on a plane → WATCH IT · B stops',
      phone: 'flying: MAP → tap a plane → WATCH IT · 👁 STOP WATCHING',
    },
    caption: { pc: 'Give it 20 s to settle, then shoot it', pad: 'Give it 20 s to settle', phone: 'Give it 20 s to settle' },
    tryIt: 'fly bizjet agl 1500; watch nearest',
  },
  {
    id: 'core.replay', title: 'Crash replay', category: 'Spectacle', icon: '🎬',
    pitch: 'After a crash, watch it again from the best angles: the pieces, the fire, the plane you hit.',
    controls: {
      pc: 'after a crash: REPLAY · C / V next camera · R restart · Enter or Esc stops',
      pad: 'after a crash: REPLAY · R3 next camera · Y restart · Menu stops',
      phone: '🎬 REPLAY (right column, after a crash) · tap the camera name for the next one',
    },
    caption: { pc: 'C next camera · Esc stops', pad: 'R3 next camera', phone: 'Tap for the next camera' },
    tryIt: 'fly airliner agl 250 over city; wait 4; tail; wait 6; replay',
  },
  {
    id: 'core.towers', title: 'Towers', category: 'Places', icon: '🏰',
    pitch: 'Seven crashable towers around the city, medieval and fantasy: hit one and everything above the hit topples.',
    controls: {
      pc: 'Tab → Teleport → a tower · fly into it, or crash a car or a missile nearby',
      pad: 'View → Teleport → a tower',
      phone: '☰ → Teleport → a tower',
    },
    caption: { pc: 'The autopilot homes on the tower: hold on', pad: 'Hold on: it homes on the tower', phone: 'Hold on: it homes on the tower' },
    tryIt: 'fly airliner agl 150 target tower-sky',
  },
  {
    id: 'core.sky', title: 'Day, night & weather', category: 'World', icon: '⛅',
    pitch: 'Any hour, any sky: clear, fog, rain, snow or a lightning storm, and nights where every fire glows.',
    controls: {
      pc: 'Tab → Time & Weather · ☀ chip in the top bar flips day / night',
      pad: 'View → Time & Weather (LB / RB to the tab)',
      phone: '☰ → Time & Weather · ☀ chip in the top bar',
    },
    caption: { pc: 'Tab → Time & Weather for more', pad: 'View → Time & Weather for more', phone: '☰ → Time & Weather for more' },
    tryIt: 'night; weather storm',
  },
  {
    id: 'core.rec', title: 'Recording mode', category: 'Spectacle', icon: '⏺',
    pitch: 'Shrinks every button into one corner so a screen recording stays clean. The video recorder needs none.',
    controls: { pc: 'F8 on / off', pad: 'Tab → World → ● recording mode (no pad key)', phone: '☰ → World → ● recording mode' },
    caption: { pc: 'F8 turns it off', pad: 'God menu → World turns it off', phone: '☰ → World turns it off' },
    tryIt: 'rec on',
  },
];

/** Register the entries nobody else registered yet (init: imports and every feature's create() ran first). */
export function installCoreEntries(ctx: GameContext): number {
  const have = new Set(registry.codex().map((e) => e.id));
  let n = 0;
  for (const e of ENTRIES) {
    if (have.has(e.id)) continue;
    const entry: CodexEntry = { ...e, feature: FEATURE };
    if (e.id === 'core.towers') entry.tryIt = towersScript(ctx) ?? e.tryIt;
    registerCodex(entry);
    n++;
  }
  return n;
}

/** The nearest tower to the player right now (ids are `tower-<name>`), or null without towers. */
export function nearestTowerId(ctx: GameContext): string | null {
  const ps = ctx.towers?.pois;
  if (!ps?.length) return null;
  let best: string | null = null;
  let bd = Infinity;
  let px = 0;
  let pz = 0;
  try {
    const h = ctx.control.handoff();
    px = h.position.x;
    pz = h.position.z;
  } catch {
    /* not playing yet: from the local origin */
  }
  for (const p of ps) {
    const pos = p.pose?.position;
    if (!pos) continue;
    const d = (pos.x - px) * (pos.x - px) + (pos.z - pz) * (pos.z - pz);
    if (d < bd) {
      bd = d;
      best = p.id;
    }
  }
  return best ?? ps[0].id;
}

function towersScript(ctx: GameContext): string | null {
  const id = nearestTowerId(ctx);
  return id ? `fly airliner agl 150 target ${id}` : null;
}

/** Scripts rebuilt at TRY IT time from live data (the tower nearest to you NOW). */
export function liveScript(ctx: GameContext, id: string): string | null {
  if (id === 'core.towers') return towersScript(ctx);
  return null;
}
