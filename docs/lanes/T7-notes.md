# T7 · Air, sea & weapons: lane notes

The memory of this terminal across sessions. Every session reads it first and updates it before finishing.
Keep it short and current: what exists and where, gotchas, decisions, follow-ups. Remove what's stale.

## Built
- **X01 weapon system** `src/features/weapons/` (Z00 feature `weapons`, slot postCamera) → `ctx.weapons` +
  `ctx.features.weapons` (IWeapons in `types.ts`; GameContext + GameEvents augmented there: `weaponFired`,
  `weaponHit`, `lockTone`, `weaponSwitched`).
  - `Weapons.ts`: host providers per mode (`hosts.ts`: car / plane / foot = mode 'foot' or walker out of a plane in
    'ground'|'fall'), loadouts per HostKind (default = every registered weapon whose `hosts` include it; last
    loadout + current saved with `ctx.save.feature('weapons')`), fire modes auto/semi/burst/salvo/charge, alt
    zoom/lock/charge/detonate, heat + overheat, magazines (rhythm only; god toggle `bottomless`), FIRE+ALT chord
    "everything at once" (only when both pressed within 0.35 s), aim camera/boresight/hybrid + agent override,
    damage routing (`damage()`), overkill echo (slow-mo when one shot downs something ≥ 10× its blast: sky planes
    now, D01 `damage.destroyed` later).
  - Projectiles: SoA pool `Projectiles.ts` (cap 512, quality limit 160/256/512 via `pool.limit`), kinds hitscan
    (ray at fire time, hit applied when the tracer arrives), rocket, homing (shared `src/missiles/guidance.ts`),
    thrown (bounce / fuse / sticky to bodies), dropped, ballistic, beam (laser: one ray per tick, 20 Hz).
  - Render: `Tracers.ts` 1 draw call (streaks, flames, muzzle flashes, beams = negative width → constant), `Models.ts`
    one InstancedMesh per model (rocket/missile reuse `missileModel` geometry), `Trails.ts` pooled smoke ribbons
    in ONE mesh (8 max, quality cap `ribbons`).
  - `Hitscan.ts` one reused RAPIER.Ray + analytic ground march; `Lock.ts`; `Wheel.ts` (hold Z / pad WHEEL hold /
    phone long-press on the WEAPON slot; `holdTimeScale('weapons.wheel', 0.3)`, not in agent/film mode); `Hud.ts` +
    `weapons.css` (crosshair at the projected aim point, lock box, desktop chip + hint); phone FIRE/ALT/WEAPON are
    Z00 slot buttons (`ui.addButton` in the Weapons constructor, touchOnly). `Sound.ts` tiny synth on the game's
    AudioContext (`ctx.audio.ac`, private field read by cast).
  - Target sources (`targets.ts`): sky planes, parked cars (CityData), buildings (CityData), player (for AI hosts;
    the player's own lock/seekers skip key 'player').
  - Starter weapons `defs/starter.ts`: mg, rocket, minigun, homing, grenadeLauncher, stickyBomb, laser, bomb.
  - Agent: `weapon`, `trigger`, `aim`, `loadout` + `gca.json().features.weapons` (`agent.ts`). Codex + god items
    (bottomless, everything at once, clear, next, loadout presets per host) in `codex.ts`. Endpoint fragment
    `public/endpoint/features/X01.md` + a Weapons table in endpoint §6. Scenario `scripts/scenarios/x01.mjs`
    (written, never run: lead rule "build, don't test").
- `src/missiles/guidance.ts` (`steer()`), used by MissileSystem.fly and homing projectiles.
- `MissileSystem.strike(plane|id, pos, part, warhead)`: public warhead hook (= P03's `strike`; X01 calls it).
- **Avionics blackout** (T4 ask for E03's nose/radome strike) `src/plane/Blackout.ts` + `blackout.css`:
  `planes.blackout(s)` (0 = power back; a longer one restarts it), `PlaneState.blackout` = seconds left, event
  `planeBlackout {seconds, fresh}`. Cockpit glass: `PlaneInstruments.power` → `InstrumentPanel.dead()/rebooting()`
  (red SPD/ALT/HDG/V/S fail flags) + dark/sputter brightness in `visual.update`. Stall warning muted while blind,
  weapons `Lock` drops/blocks locks for plane/jet hosts, chip state BLACKOUT. Full-screen tear/scanlines/CRT sweep
  overlay prepended to #ui-root; the flight HUD (T1's FlightHud) is styled from blackout.css off `#ui-root.pbo-on`
  (no T1 file touched). Synth zap/boot on `ctx.audio.ac`. Command `blackout [s]|off`, agent state
  `planes.blackout`, god item Chaos → Planes. Fragment `public/endpoint/features/E03-blackout.md`.

## Gotchas
- Weapon blasts without D01: `fx.explosionEx` + `planeExplosion {kind:'missile'}` (NOT the legacy `explosion`
  event: Audio.onExplosion silences the player car and CameraRig starts the car-death cinematic within 12 m;
  asked T8 + T2 to fix that before D01 bridges blasts to `explosion`). Radial push is our own (`radialPush`, own
  vehicle at 30 %, planes excluded: they break through the breakup system).
- Mouse wheel: NOT a registered key (core Input would tap AND the camera would zoom). WeaponInput claims the wheel
  in the capture phase while armed and cycles; Alt + wheel passes through to the camera zoom.
- Mouse0/Mouse2 are claimed in every mode (`modes: 'all'`): U01 moves orbit-drag to the middle button.
- Action ids follow the X01 spec (`weapon.fire`, `weapon.alt`, `weapon.next`, `weapon.prev`, `weapon.wheel`;
  HUD ids `weapon.fire/alt/weapon`), not `weapons.*`.
- Sky-plane bullet damage accumulates per part (`skyPartHp` 90 dp) then breaks joints (`strike(…, 'small')`).
- **`missiles.damageSkyPlane` is RESERVED for E03's energy hook `damageSkyPlane(id, part, energy)`.** E03 duck-types
  it: as soon as ANY method of that name exists on ctx.missiles, E03 calls it with (id, part, charge×100) and skips
  its own lightning failure table on sky planes. X01 once named its warhead hook that → lightning on sky planes ran
  with garbage args (fixed: renamed to `strike`). P03/P04: add it with exactly that signature (→ damagePart, 1:1,
  kind 'electric').
- Nothing on screen was verified by a smoke run (lead rule): HUD slot layout is U01's; crosshair/lock box are DOM.

## Decisions
- `impulse` in WeaponDef is N·s-scale (bullet 600, rocket 9000); D01 Δv = impulse / `impulsePerDv` (700).
  `hit.dp` = damage points for D01 (bullet 8).
- Reserve ammo is always infinite; the god toggle is "Bottomless magazines" (no reloads).

## Follow-ups
- When D01 lands: its `apply` path is already wired (legacyEvent for blasts); drop the planeExplosion fallback only
  if it double-reacts; P03 makes planes D01 destructibles → remove the sky-plane special case in `Weapons.damage`.
- P03/P04: `missiles.damageSkyPlane(id, part, energy)` → `breakup.damagePart` (E03 delegates automatically).
- E03 (T4) still calls `(P as any).blackout?.(…)` with a TODO(T7): it can call `ctx.planes.blackout?.(s)` now.
- X02/X03/X04/P03 add weapons with `ctx.weapons.registerWeapon` (they join loadouts automatically) or refine the
  starter defs (same lane).
