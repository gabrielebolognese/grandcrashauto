# T7 · Air, sea & weapons: lane notes

The memory of this terminal across sessions. Every session reads it first and updates it before finishing.
Keep it short and current: what exists and where, gotchas, decisions, follow-ups. Remove what's stale.

## Built
- **X01 weapon system** `src/features/weapons/` → `ctx.weapons` (IWeapons in `types.ts`, GameContext + GameEvents
  augmented there: `weaponFired`, `weaponHit`, `lockTone`, `weaponSwitched`).
  - `Weapons.ts` system: host providers per mode (`hosts.ts`: car / plane / foot; foot = walker 'ground'|'fall'),
    loadouts per HostKind (default = every registered weapon whose `hosts` include it; persisted via
    `featureSave` → Z00 `ctx.save.feature`, in-memory until then), fire modes auto/semi/burst/salvo/charge, alt
    zoom/lock/charge/detonate, heat + overheat, magazines (rhythm only), FIRE+ALT chord "everything at once"
    (only when both pressed within 0.35 s), aim camera/boresight/hybrid + agent override, damage routing.
  - Projectiles: SoA pool `Projectiles.ts` (cap 512, quality limit 160/256/512 via `pool.limit`), kinds hitscan
    (ray at fire time, hit applied when the tracer arrives), rocket, homing (shared `src/missiles/guidance.ts`),
    thrown (bounce / fuse / sticky to bodies), dropped, ballistic, beam (laser: ray per tick).
  - Render: `Tracers.ts` 1 draw call (streaks, flames, muzzle flashes, beam mode = negative width), `Models.ts`
    one InstancedMesh per model (rocket/missile reuse `missileModel` geometry), `Trails.ts` pooled smoke ribbons
    in ONE mesh (8 max).
  - `Hitscan.ts` one reused RAPIER.Ray + analytic ground march; `Lock.ts`; `Wheel.ts` (hold Z / pad D-pad↓ hold /
    phone long-press); `Hud.ts` + `weapons.css` (crosshair at projected aim point, lock box, chip, phone FIRE/ALT/
    WEAPON); `Sound.ts` tiny synth on the game's AudioContext (`ctx.audio.ac`, private field read by cast).
  - Starter weapons `defs/starter.ts`: mg, rocket, minigun, homing, grenadeLauncher, stickyBomb, laser, bomb.
  - Agent: `weapon`, `trigger`, `aim`, `loadout` + `gca.json().features.weapons` (`agent.ts`). Codex + god items
    `codex.ts`. Endpoint fragment `public/endpoint/features/X01.md` + a Weapons table in endpoint §6.
- `src/missiles/guidance.ts` (`steer()`), used by MissileSystem.fly and homing projectiles.
- `MissileSystem.damageSkyPlane(plane|id, pos, part, warhead)`: public weapon hook (P03 replaces with per-part HP).

## Gotchas
- **Z00 adapter**: `src/features/weapons/z00.ts` (registries, agent bridge wrapping `agent.exec/json` on the
  instance, featureSave) and `input.ts` (own key/mouse/pad listeners; forwards to `ctx.input.registerAction` if it
  exists). Until Z00 feature discovery lands, **MissileSystem constructs and drives the weapon system**
  (`weaponsSys`, marked TODO(Z00)). When Z00 lands: add `registerFeature({ name:'weapons', ids:['X01'],
  slot:'postCamera', create: createWeapons })` in `index.ts` AND remove the MissileSystem bridge in the same commit
  (else it is created twice). Replace z00.ts bodies with re-exports of the real registry functions.
- Slot is `postCamera` (not the spec's postVehicle): aim ray + crosshair need this frame's camera.
- Weapon blasts before D01: `fx.explosionEx` + `planeExplosion {kind:'missile'}` (NOT the legacy `explosion` event:
  Audio.onExplosion silences the player car and CameraRig starts the car-death cinematic within 12 m). Radial push
  is our own (`radialPush`, own vehicle at 30 %, planes excluded).
- Mouse wheel is claimed (capture phase) while armed → Alt+wheel zooms the camera. Left-drag still orbits too
  until U01's `mouseClaimed(0)`.
- Pad map is U01's (FIRE RB, ALT LB, WHEEL D-pad↓): today those also roll the car / rudder until U01 remaps.
- Phone FIRE cluster positions are interim CSS per mode (`.m-car/.m-plane/.m-foot`), not U01 slots yet; never
  verified on screen (lead rule: build, don't test).
- Sky-plane bullet damage accumulates per part (`skyPartHp` 90 dp) then breaks joints (`damageSkyPlane 'small'`).

## Decisions
- `impulse` in WeaponDef is N·s-scale (bullet 600, rocket 9000); D01 Δv = impulse / `impulsePerDv` (700).
  `hit.dp` = damage points for D01 (bullet 8).
- God toggle is "Bottomless magazines" (`bottomless`), since reserve ammo is always infinite.

## Follow-ups
- When Z00 lands: switch to registerFeature/registry/registerAction/ui.addButton (see Gotchas).
- When D01 lands: drop the planeExplosion fallback (core.apply with legacyEvent handles it); P03 makes planes D01
  destructibles → remove the sky-plane special case in `Weapons.damage`.
- Ask T8/F11 to play weapon sounds from `weaponFired`/`weaponHit`/`lockTone` (then `CONFIG.features.weapons.sound=false`).
- G01 god-menu "Weapons" page: per-host loadout picker (registerGodItem items exist for bottomless / everything at
  once / clear / next).
