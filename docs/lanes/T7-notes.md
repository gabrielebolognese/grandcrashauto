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

- **P01 fighter jets** (Viper / Hammerhead / Wraith) are plane types (`JetTypeId`, `JET_TYPES`, `ALL_PLANE_TYPES`,
  `isJet` in `src/plane/types.ts`; `PLANE_TYPES` stays the 4 civil ones for menus/pickers).
  - Models: data in `models/designs.ts` (+ `JetDef` buried engine, `IntakeDef`, `CantedFinDef` twin fins, `vtail`,
    `JetExtras` seat / spine speed brake / hook / rails / bays, `cockpit.single`), pieces in `models/jetparts.ts`
    (nozzle can with petals / serrated lip, intake duct, spine panel surface, rail, hook surface, `buildStore`:
    static pylons + aam / rocketPod / bomb shapes at the non-gun hardpoints, skipped for bay jets; P03: each store
    body is geometry variant 11 + slot (`VAR.store`), hidden by `visual.setStore(hardpoint, shown)`), AB flame shader
    `models/flame.ts` (1 additive cone per engine, child of engineN, warmed in PlaneFactory.warmup). New SurfRoles
    `ruddervator | speedbrake | hook` (visual.setControls `speedBrake`, `hook`). Canopy = its own part `canopy`
    (joint `cockpit|canopy`, loft option `glass: 'skip' | 'only'`), `visual.seat` / `hookPoint` / `hardpoints` (root).
    Jet atlas art: small regions under the registrations (`atlas.ts` JETS).
  - Flight: `CONFIG.planes.<jet>.jet` block (`jetCfg()` / `ceilingOf()` in FlightModel): AB = throttle past 0.92
    (`PlaneSystem.ab`, thrust × abMul, speedPush target vDry = dryTopFrac × top → top with AB), jet roll = RATE
    command (bank captured < 75° on release, else wings level 120°/s; roll held still while pulling = clean loops),
    no pitch limit, gamma hold × cos(bank), qnMax per jet, ceiling 12 km, speed brake extraCd. Twin fins / V-tail =
    2 fin surfaces in FlightModel.
  - PlaneSystem: fallback jet stands (`addJetStands`, 70 m + 45 m beyond the jumbo stand, in AirfieldInfo so they
    shift), parked jets use `CONFIG.planeModels.parkedJetLod`, `startAt` (S02/SH04), `parkAt` (Spawn), `startOnRunway`,
    `setAfterburner`, `speedBrakeFor`, `setHook`, Mach → `sonicBoom` once per crossing, rooster tail (dust / spraySheet
    30 Hz < 60 m > 1000 km/h), cook-off chain on markCrashed (one `cookOff` + `planeExplosion{secondary}` per
    non-gun hardpoint). Events declared in `src/plane/jetEvents.ts`. Wraith flies dark (no nav/strobe/beacon).
  - Feature `src/features/jets/`: Become `plane.<jet>` (group Jets), Spawn `jet.<jet>` (parks the flyable record),
    actions `jets.afterburner` (pad BOOST) + `jets.speedbrake` (pad BRAKE, phone r3), AB chip, red AB zone injected
    into the phone throttle (`.ft-track`), commands `afterburner` (`ab`), `speedbrake`, `hook`, `runway`, agent state
    `jets`, Codex P01. X01 plane host uses `visual.hardpoints` for jets; X01 player target: stealth 1 − 1/lockTime
    (Wraith 2/3 → Lock.ts locks 3× slower), heat 1 with the AB lit.
  - Decisions: speedBrakeCd 0.08 (the spec's 0.035 gave ~3.8 m/s², not its stated ≈ 9 m/s²); the speed push eases off
    while the brake is out; Mach 1 below 200 m AGL = toast + slow-mo 0.35 for 0.9 s + shake (F15 owns cone/boom fx).
- **S02 integration (T5 ask)**: home jets now park in S02's 3 shelters (CityData stands x -2060/-2110/-2160, z -40;
  `addJetStands` only fills in for the temp airfield). `startAt(type, pose, 'ground', { fade, before }): boolean`
  (T5's AirportSystem wrapper passes both via a marked `T7 hook (P01)`; false = busy). **Departure memory**
  (`PlaneSystem.departure`, LOCAL, shifted): every 'parked' start records where it was boarded; startAt marks it
  `remote`. R / respawn → that pose (toast "back at <airport>"), Retry in air → 9 km out on that airport's runway
  (`ctx.airports.nearest/runwayFor`, 450 m over the highest ground on the approach), exit within 30 m of a remote
  departure → the flyable record goes to its home stand (T5's static copy reappears there the next frame).
  `keepDeparture` flag survives respawn/retry/startAt restarts; every other start clears it.
- **Jet blast** `src/plane/JetBlast.ts` (20 Hz from fixedUpdate, one ball query): thrust×spool-weighted nozzle,
  cone len 38·√k (k = thrust/100 kN, ≤ 95 m), throws dynamic bodies (PROP/PARKED/DEBRIS/NPC/PLAYER/PLANE groups, own
  body skipped), wakes kinematic traffic (`features.traffic.wake`) and panics it, dust / spray under the cone.
  `CONFIG.planes.jetBlast`, `planes.jetBlast {reach, thrown}`, agent state `jets.blast`. Props that are still static
  (props module) don't move: they only react to 'explosion' events.

- **P02 SHOOT DOWN** (intercept autopilot): `src/missiles/Intercept.ts` (class `Intercept`, MissileSystem field
  `interceptor`; pure `slotPoint` / `carrot` / `profileSpeed`), `MissileSystem.shootDown(id, {type, slot})` (jet:
  start; civil plane: `switchType` first; car / foot / hero / wreck: `becomeNow('plane.viper')` + `spawnAir` 4 km
  behind → starts in CLOSE), `viewing` includes the CINE, RAM / WATCH IT / spectate stop it. Tunables
  `CONFIG.missiles.intercept`. Phases pursue → close → slot → cine → yours; events `shootdown.phase|kill|breath`.
  - PlaneSystem hook: `autopilot: AutopilotFn` (types.ts `AutopilotCmd` bank / gamma / speed / brake) called every fixed
    step after the ram block with the body pos / vel; it forces assisted flight, `fi.bankCmd`, `model.gammaHold`,
    `apThrottle(v)` (down to idle), `autopilotBrake` → speed brake target. `pilotInput` getter, `autopilotOn`,
    `onCycleIntact` (V on an intact plane). FlightModel `FlightInputs.bankCmd` = bank-angle hold that works for jets
    (their stick is a roll RATE) — the RAM autopilot now uses it too (it used to roll jets endlessly).
  - AirTraffic `pinned` = hard pins (the intercept target): never demoted / recycled while in the set.
  - Feature `src/features/shootdown/`: diamond (10 Hz pick: intercept target > V pick > designated (25 s) > 15° cone,
    a plane within 5° of centre beats V / designated), actions `jet.shootDown` (KeyL, any seated plane) +
    `jet.shootDownPad` (SPECIAL1, jets only via `when`: civil planes keep D-pad ← = explode middle; hold = next
    candidate), phone r1 button (label = type + distance, CANCEL while running, long press = next), CINE letterbox
    (U03 `ui.setCinematic('P02')` when it exists, else own bars + `#ui-root.cine-bars` fades the HUD), radio callouts,
    kill tally (save `shootdown.kills`), command `shootdown` (+ alias `intercept`, `setup` = Codex demo), agent
    state `intercept`, Codex P02, god item Weapons → Jets. Map card "✈ Shoot down" = marked T7 hook in MapScreen.
  - Decision: CLOSE lateral steering is a PD law on the slot line (offset → wanted sideways speed → bank ≤ 50°), not
    the spec's bearing-to-carrot (underdamped at slot distances); the carrot only sets the height. PURSUE → CLOSE also
    needs the flight path within 60° of its line (or < 1.5 km); in CLOSE, > 72° off its line = bankTo(carrot) first.
  - Head-on: the conversion point is lead-compensated (straight line in its frame) + a break-out sideways inside
    passR 2.5 km when < passMin 600 m off its line. Ahead of it flying its way: slow beside its line, let it pass.
  - L while intercepting: retargets onto a plane within 5° of the view centre (label "L → …"), else cancels. TOO LOW
    → a 💥 RAM IT context button for 6 s (`jet.ramOffer`).

- **P04 busy skies** (src/missiles: `SkyFlights.ts`, `SkyImpostors.ts`, `AirTraffic.ts`, `skyTraffic.ts`; feature
  `src/features/skytraffic/`). Three tiers by camera distance: REAL (AirTraffic `SkyPlane`, promote < 6 km / demote >
  7.6 km, cap 6/10/14 + 4 pins), IMPOSTOR (one InstancedMesh per type from `PlaneFactory.impostorGeometry` ~200 tris
  built from the design curves in `plane/models/impostor.ts` + ONE instanced sprite mesh of nav / strobe / beacon /
  landing lights blinking in the shader, ≤ 64 per type within 25 km), DATA (Flight objects, analytic `s = s0 + v(t − t0)`
  along ≤ 4 ABSOLUTE points, profile min(cruise, depAlt + 0.12 s, arrAlt + 0.06 (len − s)) over a terrain floor from
  the pure `sampleTerrain`, ≤ 2 samples / frame). Flights pooled (free list), ids from `SkyFlights.nextId` shared by
  every tier + adopted planes. 4 Hz `manage()`: distances, recycle > 1.2 R, demote / promote nearest first (≤ 3 per
  tick, a full tier swaps its farthest), impostor slots, keep `flights[q] × density` cruise flights (initial fill: home
  airport + seeded 16 km corridor fixes only = deterministic), airports every 2 s, chains.
  - `ctx.skyTraffic` (ISkyTraffic, GameContext augmentation in skyTraffic.ts): byId / all / pin / control (`SkyPlane.ctrl`,
    checked first in fixedUpdate) / markHit / damage / remove / adopt / board / info / route / count / density.
    `missiles.sky` = `flights.list()` (pooled SkyPlaneInfo, rebuilt once per frame via a stamp; + real/dest/flightNo/pax/
    phase). Every action entry point pins (enterControl, ram, nuke, watch, shootDown, strike by id, missile launch,
    control room / ram / watch re-pin while active). `missiles.board(id)`, `missiles.damageSkyPlane(id, part, energy)`
    (HP 75 energy per failure: engines fire → torn off at 3, skin smoke → break at 2, ≥ 6 HP at once = break).
  - Slice C airports: the 3 nearest known airports (S02 `listKnown` = worker results, no placement work; runway from the
    pure `airportSiteById`) within 22 km keep an approach queue (mode 2: 3° glide, flare, touchdown TD 300 m, −2.5 m/s²,
    turn-off leg, parked 60 s if a camera < 800 m) and departures (mode 1: +2.2 m/s², Vr = 0.95 Vapp, 8°, switch to cruise
    past the climb-out point). Airport phases are integrated (`stepAirport`); the real plane is driven by `SkyPlane.kin`
    (velocity = (target − pos)/dt, real ground height under the wheels). Home always lands eastward from the sea and its
    departures turn 70° north (the runway points at downtown towers). Mid-air chain: a plane hit on final →
    `chainFrom` → the one behind gets `hooks.chain` (MissileSystem.debrisRain) 3–7 s later, depth 1 medium / 2 small /
    3 engine fire only.
  - News ticker (the surprise): event `skytraffic.down` → "📰 BREAKING · SW 214 to Cloud Atoll · 168 on board…".
  - **P04-b** (SkyFlights + `SkyFlyover.ts`): Flight mode 3 = VECTORED (integrated both tiers, real ones via `kinFn`):
    pure pursuit along a ≤ 6-point polyline (MAXP 6; carrot 0.9–2.6 km ahead, `TURN` rate per type, banked, vy accel
    limited), ends in `toFinal` (→ mode 2 whose first leg starts where the plane is: no snap) or `cruiseTo` (divert →
    mode 0). Cruise flights with `arrId` join 16 km out (props 9) via `tryJoin` (straight-in cone, else downwind on
    their side → base → FAF → join point `dj`); `slotFor` = behind everything still on final at its eta; > finalMax →
    `reroute` (new seeded destination, also used at every route end near you: nobody vanishes in view). `sequence()`
    (4 Hz): `checkBlock` (you via `playerAt` in any mode, `planes.forEachParked`, breakup pieces ≥ 1.5 t, down sky
    planes; rect |c| < 42 m, a ∈ [−150, len+80], < 60 m up) → arrivals < GA_DECIDE 450 m out go around; gap < 650 m
    → go around, < 0.7 spacing → vCmd 0.86 Vapp. `goAround`: circuit [here, upwind, crosswind, downwind end, FAF, join]
    on `rw.side` (home: north, short upwind), 2nd in a row diverts. Rolling arrivals brake to a stop short of the
    blocker; departures reject the take-off (rotation now at v ≥ Vr: `rotS`). Stream spawner counts joiners and keeps
    off their slots. SkyFlyover: every real airport-phase plane passing < ~330 m × size of the camera roars (synth on
    ctx.audio.ac); a 'blocked' go-around passing < 230 m = set piece (holdTimeScale 'skytraffic.flyover' 0.4 for 1.7 s
    real, shake, vibrate, wake = applyRadialImpulse + dust). Commands `traffic goaround [#]`, `traffic block`; event
    `skytraffic.goAround`; agent state `goArounds`.
  - **P04-b impostor look**: car / foot camera.far = terrainViewDistance × 1.15 + 150 (1.8 / 2.7 / 4.3 km) CLIPPED the
    whole impostor tier and most real sky planes from the ground. SkyImpostors now applies the terrain's radial squash
    (`TERRAIN_UNIFORMS.uTSquash`, fallback 0.6 / 0.86 × far) on the CPU per instance (+ light sprites), hides intact real
    planes beyond the squash start (`SkyPlane.farImp`, 3 % hysteresis) and draws them as impostors at their live pose;
    the impostor material is fog: false with its own haze on the TRUE distance (`iGd.y`, `CONFIG.missiles.traffic.hazeL`
    26 km, × uFogDensity); retractable gear legs (`aGear`) fold into the CoM unless `iGd.x` (gear) is 1; impostors bank
    (`Flight.bank`, Euler z). AirTraffic's bank sign was inverted (left turns banked right): fixed.
  - Map: Board = map action `sky.board` (T2's registerMapAction, from my feature); the pax line on the card = a marked
    T7 hook in MapScreen.fillSky. Commands `traffic` (override of the Agent built-in, alias `sky`: n / all / real /
    count / airports / density / route / info) and `board`; god items World → Sky traffic (density choice, board
    nearest); spawnables `plane.<type>` = pilotless sky planes (adopt); bookmark part; agent state `skytraffic`.

- **X05 AIRSTRIKES** `src/features/airstrikes/` (feature `airstrikes`, slot postVehicle, `ctx.features.airstrikes` =
  { artillery(BarrageOpts), strike(kind, StrikeOpts ABSOLUTE), cancel(), info(), camOn }). One StrikeSound / DangerFlash /
  WhiteFlash shared by the sub-systems (util.ts: playerAt, groundAt/surfaceAt, headingOf). Save `airstrikes` {type, cam}.
  - `Designator.ts`: WeaponDef `designator` (category tool, alt 'mark', aim camera, custom fire, mag 99) + `designate()`
    (X01 ray → D01 raycast → natural-terrain march 900 m..3 km, skipped when looking > 0.15 up). Laser = beam + dancing dot
    drawn into X01's tracer batch via the new `Weapons.addRenderHook` (0 draws). Strike type cycles through the new
    `WeaponDef.onCycle` (X01 `Weapons.cycle(d)`: [ ], phone chip tap, desktop chip click, pad WHEEL tap; the mouse wheel and
    the weapon wheel still switch weapons). Artillery / carpet: FIRE press anchors, the heading follows the view while FIRE
    is held (`Weapons.fireHeld()`), release = call (ground preview line in the tracer batch).
  - `Cruise.ts`: X01 `homing` projectiles (`cruiseMissile`, model `cruise` added to X01 Models in the feature's warmup():
    features init BEFORE X01 (postVehicle < postCamera), so X01's Models don't exist at our init), `flight` hook = terrain
    following on natural heights (+ a WORLD-group ray down at the 1 s point every 0.2 s), pop-up, `steer()` dive. Bearing =
    lowest of 16 × 12 natural samples. Target source `airstrikes.cruise` (lockable 'plane'); blasts within their reach /
    3 gun rounds through one = shot down (`cruiseDown` def). Ship follow via SH01 map markers. Log: impacts + min AGL.
  - `Artillery.ts` (as before) now takes the shared sound / danger, keeps `last`, `impacts()` (along-line log), `nextShell()`.
  - `Carpet.ts`: TODO(P06) adapter: 3 Hammerheads via `skyTraffic.adopt` (one per ctx.tasks slice) + `control()` flying an
    analytic line; bombs (`carpetBomb`, X01 dropped, merge 12) released where their exact fall lands them on the line.
    Duck-typed `ctx.features.bomber.run(...)` takes over once P06 exists.
  - `SkyLance.ts` + `lanceMeshes.ts`: 3 shader meshes (column, shimmer cone, dome with aBase per vertex = ground under
    it) + head sprites in the tracer batch. Descent profile h = hv·(1 − s^1.8), hv clipped to the camera far plane. Heave =
    `applyRadialImpulse` (centre 14 m under the ground, up-bias 1), blast = `fx.blast` huge (radius 60, Δv 70, fireball 34),
    D04 `craters.add` r 45 (summit 70 + dust/rock slides), water = a sea bulge + splash. Cooldown 20 s.
  - `StrikeCam.ts`: CameraOverride (F03 rig), director offered first. Cruise waits (`tick()`) until the lead missile is
    inside the streamed terrain (quality terrainViewDistance × 0.85) — terrain only streams around the player.
    Seeker-feed DOM overlay during the chase (SIGNAL LOST static at the cut). DANGER CLOSE ends on `playerObject` (car /
    plane), 3 s. carReset → stop. Chip button `airstrikes.cam` (slot chip) toggles.
  - X01 additions: `projectile.persist` (survives `clear()` = Reset / Become; cruise / shells / carpet bombs), `onCycle`,
    `cycle()`, `fireHeld()`, `addRenderHook()`; Hitscan.groundFor skips exact queries for projectiles > 25 m over natural
    ground and > 600 m from the camera.
  - Impulses scaled (Δv = impulse / 700): cruise 45 000 (spec 80 000), lance Δv 70 (spec 600 000 = 857 m/s), carpet 26 000.
  - Commands `strike <cruise|artillery|carpet|lance> [here|me|tome|x z|nearest building|place] [heading][length][count][far]`,
    `strike … line`, `strike cancel|log`, `strikecam on|off`, `laser on|off`; map actions line.artillery, line.carpet,
    strike.artillery|cruise|lance|carpet; god Chaos → Airstrikes; spawnables strike.<kind>; Codex X05; fragment X05.md.

- **X06 DOOMSDAY** `src/features/doomsday/` (feature `doomsday`, slot postVehicle order 2, `ctx.features.doomsday` =
  IDoomsday in `types.ts`: nuke(pos, {size, source, air}), fire(kind, at), laserPath(abs pts), empDim/empLive, endFields).
  - `Nuke.ts`: staged nuke on GAME time. F01 `fx.blast` tier nuke with `shock:false` + our own F02 `shockwave.spawn` (reach
    per size, its live wave radius drives tree rings / fires and the logged ring speed); fallback D01 `schedule` annuli. A
    second D01 apply (dp 1e6, falloff none) inside fullRadius. `MissileSystem.nukeBlast` now delegates here; sky planes =
    `MissileSystem.nukeSky(pos, R)` (game-time queue `skyQ`, run in update; NO setTimeout left in the nuke path).
  - `Mushroom.ts`: 1 instanced draw per mushroom, the climb is in the vertex shader (uAge), far-plane squash along the view
    ray, own haze (`hazeL`). Shared geometry + `warm()` base material (never disposed: clones share its program).
  - `Emp.ts`: event `emp`, ABSOLUTE fields, `vehicle.stall` / `planes.blackout`, DOM static (`doomsday.css`). Props hook
    (marked T7 X06) in `src/world/props/NightLights.ts` multiplies lamp dim by `empDim`.
  - `Canisters.ts`: own 16-slot munition pool (X01 `hitscan` per step + exact surface), 1 InstancedMesh + tracer glows.
    `Arsenal.ts`: 7 WeaponDefs (category doomsday, custom fire, alt 'mark' = radius ring in the tracer batch, heights
    sampled with the 10 Hz ray). From plane/jet hosts everything drops.
  - `OrbitalLaser.ts`: weapon (FIRE held, crosshair-steered ≤ 60 m/s) or path mode; D01 'beam' capsules (tick 0.1 s) +
    column capsules (0.2 s); trench = 1 instanced ShaderMaterial batch (scene child, aLife born/seed); D04 'molten'
    craters every 40 m. `laser path A to B` lives in X05's `laser` command (airstrikes/index.ts → doomsday.laserPath).
  - `Fields.ts`: black hole (kinematic knot ≤ 40, burst = F01 huge + ejection), gravity (G09 `gravityZone`, fallback own
    scales), freeze (kinematic + instanced ice shells, lake ice disc + fixed collider, shatter on `damage.hit` / movers
    > 5 m/s / ramming), tornado (F07 spawnable of feature 'tornado' if registered, else own funnel + impulse field).
    Bodies kept as handles; one module-level query callback (no closure per call).
  - Commands `doomsday <kind> <where> [heading]`, `doomsday log|end|clear` (alias `doom`); god Chaos → Doomsday; spawnables
    `doomsday.<kind>`; map actions `doomsday.<kind>` + `line.orbitallaser`; Codex X06; fragment X06.md; agent state.

- **Z02 hitch fixes (T1 ask, hitch tour 2026-12-16)**:
  - Breakup far wrecks: `Assembly.frozen` is a real field now (Fixed body → skipped in fixedUpdate AND postStep:
    Rapier reports a Fixed body as awake, so `isSleeping()` never skipped them — every frozen piece re-queried
    `terrain.waterAt` at 2 Hz, and originShift reset all water caches at once → 50–125 ms after far teleports).
    originShift now SHIFTS the water / ground cache points. `farSweep()` every 15 steps (+ after a shift): pieces >
    `CONFIG.breakup.far.radius` 420 m from the player focus (≈ Game's chain in `playerFocus()`) AND the camera get
    `a.far` (no water / ground queries in the step); resting → `freeze()` in place (`thawable`), moving → `queueFar`
    → ctx.tasks job 'breakup' (one `farCheck` per slice: exact ground + water, freeze when it reaches the ground, removed
    when sunk at sea). Thaw (back to Dynamic) within `thawRadius` 220 m when `terrain.isReady` — only pieces frozen
    where they rested, never retired wrecks or lifted ones. Near ground checks: `groundUnder` cache (1 m / 0.25 s),
    `sunkBelow` re-samples fresh before acting; sleeping pieces never query. Retired pieces still airborne at 20 s
    freeze on their next contact (hard cap 90 s) instead of hanging in the sky. `freeze()` captures the interp twice.
  - `src/missiles/ground.ts`: `naturalHeightAbs` (sampleTerrain with `PAD_STATE.off` → never places airport cells on
    the main thread), `skyGround` / `skySurface` (exact within 320 m of the camera, natural / sea level beyond),
    `nearCamera`. Used by AirTraffic (falling / limping planes, the 2 s cruise-floor look-ahead), SkyFlights
    (terrainFloor; far runway rolls ride `rw.elev`), MissileSystem.groundAt, Intercept.surface, weapons Hitscan (aim
    march = skySurface; projectiles `groundFor(x, z, y)` = exact only within 90 m of the natural height).
  - SkyFlights promotions / demotions are queued (`queueOp`, `Flight.qOp` 1 demote / 2 promote, checked by id at run
    time) and run in a ctx.tasks job 'missiles' (~1 ms per frame, ≥ 1 op); spawn refill 12 flights per tick (was 24).
  - **ASK-T1-mxrd933p** (far teleport into titan land: 'missiles' 1.7 s frame): `SkyFlights.refreshAirports` no longer
    calls `airports.listKnown` — despite "no placement work" it runs every registered external airport source
    (biome-titans branch strips: titansInRect + titanLayout + a terrain probe per city, islands, table) over the whole
    ~130 km square in ONE call. Now: lattice cells via `airportCellKnown` + memo `airportSiteAtCell` (worker-primed
    lookups), HOME_SITE, and external sources in 10 km tiles (`EXT_TILE`) cached in SkyFlights, cold tiles queued
    nearest first and scanned one per ctx.tasks 'missiles' slice (≤ 1 ms, ≥ 1 tile), re-scanned after 60 s. Replacement
    flights no longer sample the terrain floor in `start()` (12 × 2 cold samples per tick): `floorGuess` until the
    round robin samples them. Found with one `profile.mjs --cpu "teleport skyshow.fiesta.giants alt ground"` run; the
    source map of that build sits in %TEMP%/crashgame-smoke-perf-profile (resolve .cpuprofile nodes with
    scripts/perf/sourcemap.mjs `makeResolver` + a fetch stub reading the .map).
  - PlaneSystem.updateBoardCandidate: no per-frame arrays. "planes 18 ms" in the first-jumbo frame = 4 catch-up steps
    after the shader stall T1 fixed (warm group kept), not a one-time build; the lazy InstrumentPanel (first cockpit
    view) is the only lazy build left there.

- **G03 hand-over (T2 ask)**: `PlaneSystem.leaveInSky(next)` hands the REAL airframe (visual + breakup damage + its
  fires) to `ctx.skyTraffic.adopt({ visual, tracked, pilotless, burning })` and emits `'planes.leftBehind' {skyId, type}`
  synchronously (declared in `plane/jetEvents.ts`; T2's LeaveBehind.onHanded attaches its ghost controller). Gate
  `canLeaveBehind()`: active + intact (`!wrecked`) + airborne, agl ≥ 6 and (speed ≥ / agl ≥ CONFIG.features.become
  minSpeed / minAgl), `ctx.features.become?.leaveBehind` (T2 session switch × config; feature absent = old re-park).
  Entry points (explicit, never teleports / `fly` set-ups / the shootdown spawn): `switchType` (always a swap),
  `spawnAir(…, { leaveBehind })` (SkyFlights.board only when you were flying; T1 planePlayable.start hook),
  `backToCar({ leaveBehind })` (T1 planePlayable.exit hook = becomeNow). Swaps that leave skip `fx.clearAll()`. The stand
  gets a fresh visual (`rec.lod = -1`). Airframe trails → `skyFires` (stopped 2 Hz once `skyTraffic.byId` is gone),
  fallen-engine trails → looseFires (wreck schedule), Infinity half-wing stub fires → wreck schedule. `Breakup.handOver`
  = retire + forget hidden + null owners of the main asm; the shed records are budgeted in `PlaneSystem.shed` (wreck keep).
  Also fixed: teardown ends Infinity stub fires of a re-parked (repaired) plane; retireWreck resets `rec.lod`.

- **P03 jet weapons** (feature `src/features/jetweapons/`, slot postCamera order 5 = after X01; spec said postVehicle:
  the gunsight + lead need this frame's camera and X01's aim).
  - Per-part damage = `src/plane/breakup/partDamage.ts` (`PartDamage`, owned by Breakup: `breakup.damagePart / partDamage
    / partHp / markBurning`). HP table per TrackedPlane (index = visual.parts order), thresholds route the player's plane
    through PlaneSystem flows (explodeEngine / breakWing / explodeTail / explodeMiddle / explode), others through
    breakJoints / explodeTotal; `TrackedPlane.onPartDamage(part, 'fire'|'torn'|'break'|'total', side)` (AirTraffic: limp 1
    on fire / torn, markHit + death roll on break). Every tracked plane is a D01 destructible (hp Infinity, noTarget, resist
    bullet 2 / electric 2/3 so dp lands 1:1); resolver ignores `plane.*` sources (own bridged blasts / crashes), own X01
    blasts 30 %. Event `planes.partDamage` (reused payload, `first` = first structural break). MissileSystem listens (pin
    60 s + lastHit = HIT PLANE CAM), X01 overkill (explosive weapons only), JetWeapons kill beat (cannon: slow-mo + "✂ …").
  - `skyTraffic.damage(id, part, energy, kind?)` / `missiles.damageSkyPlane` (kind electric) → damagePart 1:1 (old P04
    failure model kept as `damagePartLegacy`, only without damagePart).
  - X01 changes: plane host kind = 'jet' in jets (own 'jet' loadout), `WeaponMount.store` (fire a store from its
    hardpoints; drops without belly mounts → the lowest mount), ballistic rounds honour `tracerEvery` (F_TRACER + streak
    only on tracers), `seek.fuse`, `hit.warhead` (→ MissileSystem.strike on sky planes), `Weapons.assist/assistDeg/
    aimAssisted` (gunsight lead point; fireDef adds no own lead then), override sky targets refreshed live,
    `Hitscan.groundFor` natural height first (> 90 m above it = no exact query, also near the camera), `weapon` command
    resolves aliases / prefixes (`weapon cannon` = the jet's own gun). Starter `bomb` refined to the P03 500 kg bomb.
  - Cannons are BALLISTIC rounds (not hitscan): the spec's LCOS pip only makes sense with time of flight.
  - Commands `jetweapons setup|incoming|info` (alias jw), `planedamage` (aliases hurt, pdamage; D01's `damage <part> <n>`
    routes there through a marked T7 hook in src/features/damage/agent.ts), `flares [wings]`, `bombcam [off]`.
  - Slice B: X01 `WeaponTarget.refresh()` (live pos / vel, called every step by homing projectiles: sky, player, flare,
    wreck targets set it — before, missiles chased the position at launch); `seek.heat` = heat-seeker: a target leaving
    its cone is lost, re-acquire = max heat × cos (own team skips 'player' and 'flare:player:*'). `Flares.ts` (48-slot
    additive InstancedMesh, targets 'flare:player:<i>' kind 'prop' = not lockable), `heat.ts` (burning breakup pieces at
    body.worldCom). Actions `jet.flares` (KeyH, any plane) + `jet.flaresPad` (SPECIAL2, jets only), r2 FLARES (jets,
    priority 5 over core WINGS). Divert = X01 pool homing projectiles with target key 'player' within 2 km, p 0.75 per
    burst. MISSILE INBOUND caution (4 Hz pool scan). Events `flares`, `bombRelease` (src/features/jetweapons/events.ts).
  - Slice C: `Bombs.ts` (CCIP = analytic linear-drag arc, 8 samples + 5 bisections on skySurface; cluster canister
    opens at 300 m AGL / 2.5 s → 24 'bomblet' X01 thrown projectiles (bounce 0.3) on a 90 × 40 m ellipse; guided bomb
    steering 0.25 rad/s + lift ≤ 0.85 g, terminal 200 m; store reloads aam 6 / emptied pod 10 / bombs 8 s via
    visual.setStore; PlaneSystem cook-off counts only `storeShown` stores). `BombCam.ts` = F03 camera override (we
    call `cameraRig.lateUpdate` while it rides). X01: `alt: 'cam'`, weaponFired `mount` + `team`, `lastSpawned/
    lastSeq`, `isLive(i, seq)`, `removeProjectile(i, seq)`, `hit.merge` (fx merge ring: within r / 0.1 s or > 8 per
    0.25 s (4 low) → D01 damage only).
  - Store visuals cost 0 draw calls: `uStore` (vec4 × 2) in the shared plane shader; T5's static jet copies keep theirs.

- **X02 car missiles** (feature `src/features/carmissiles/`, slot postCamera order 6, `ctx.features.carmissiles`):
  X01 defs `carHoming` / `carSalvo` / `bunkerBuster` (defs.ts, hosts car + truck, all `custom` fire + `projectile.flight`
  hooks into `CarMissiles.ts`). `Rack.ts`: roof rack = 2 meshes (plate + 4-tube box hinged at its rear, one vertex-colour
  material), child of `ctx.vehicle.object`, roof measured once per visual (generated vehicles: `state.rigHeight`; garage
  cars: 3 downward Raycaster rays on the visible body meshes), unfolds (box swings up OUT of the roof, ease-back, clack)
  for X02 ids or any `category: 'launcher'`, folds 2 s after; hidden folded (0 draws). X01's car host has pod..pod4
  mounts that follow the tube mouths (`syncMounts`). Mark.ts = buster mark (ring + cross + 70 m pillar, 1 additive mesh).
  BusterCam.ts = MISSILE CAM override (starts 0.25 into the tip-over, 1.1 s hold + slow-mo, DOM tag `.cm-cam`).
  targets.ts: 'traffic' (R04 sim arrays duck-typed: ABSOLUTE → LOCAL, identity = slot + spawn seed, heavy kinds =
  'truck', live refresh) + 'fleet' (V01 vehicles without a D01 destructible). sound.ts (whine, clack, buster roar, dive
  scream). Logs for the acceptance in `carmissiles info` / agent state (salvo inside40, buster depth + D01 radius from
  `damage.hit`, rear hit). Surprise: COOK-OFF (car explodes with the rack up → 4 seekers leave in every direction).
  Commands `carmissiles setup|info` (aliases cm, missiletruck), `rearlaunch`, `bustercam on|off`; god items Weapons →
  Car missiles; Codex X02; fragment `public/endpoint/features/X02.md`.
  - X01 additions for it (generic, any weapon may use them): `reloadEach` (tube racks: one round per reloadS, fire the
    loaded ones meanwhile; HUD RELOAD only when empty), `projectile.flight(FlightStep)` (per fixed step before the
    guidance: dir / speed / inherit / target / guide=false / detonate), `projectile.flame` (flame size + nozzle offset),
    `projectile.nightFlares` (colours after dark), `hit.penetrate` (m past a building / structure / D01 hull contact),
    `hit.upBias` (`upKick`: extra up Δv + a tip-over torque for PROP/PARKED/DEBRIS/PLAYER bodies), `hit.mergeS`,
    `alt: 'mark'` (+ `w.altHeld()`), `LockSpec` (`rangeByKind`, `style: 'red'`, `losDropS`, `tapToLock` → `w.lockHint` +
    HUD dashed box, tap = `lockTarget`), `w.lockInFlight` (HUD box flashes white), HUD edge arrow for off-screen locks,
    seek tone speeds up with the lock progress, `Models.addModel(id, geo, mat, scale, own, cap)`, saved loadouts keep a
    `known` id list (new weapons join old saves once), agent `trigger tap` on salvo/burst = the whole salvo, car aim
    origin +1.2 m, hybrid aim flips backward while `input.state.lookBack` (B).

- **X04 bombs & explosives** (feature `src/features/explosives/`, slot postCamera order 7, `ctx.features.explosives` =
  IExplosives in `types.ts`: place / detonate / count / clear / dropMine (V08) / barrels; events `explosives.chargePlaced
  | chargeArmed | chargeBeep | detonate | barrel`).
  - Weapons: `c4`, `timedBomb`, `mine` (defs.ts) + the X01 starter `stickyBomb` / `grenadeLauncher` patched in place at
    create (`patchSticky`, `patchGrenade`: the GL's ALT detonates every charge). All `custom` fire → `Explosives.fire`:
    `planPlace` (foot: crosshair surface within 4 m; car: C4 under the car, mines behind it; air: never) else
    `planThrow` (foot: camera aim + 12°, speed × hold power; car: side window on the camera's side = car v + 12 sideways
    + 4 up, or over the roof when the camera looks ahead / back; plane / jet / heli: dropped from the belly) →
    X01 thrown sticky projectile with model `x04.*` (our geometries in X01's Models) → `onStick` → `Charges.add`.
  - `Charges.ts`: SoA registry (cap 64; Float64Array body / collider handles), attached = offset + normal in the body
    frame (followed in postStep; a collider that moved to another body = breakup split → follow its new parent; body
    gone → nearest non-fixed body within 5 m, else F_LOOSE falls + re-sticks), static = LOCAL pos (2 Hz collider
    validity check: streamed-out terrain / disabled building → falls). Timed fuse + 1→8 Hz beeps, mines arm 1.5 s then
    a 10 Hz ball query per mine with closest-approach prediction (0.25 s look-ahead: fast cars can't skip the 3 m
    sphere), bouncing pop, F_WAITME (dropped beside you: waits until you left). Ripple = due times in game time.
    Blasts = `Weapons.damage(…, def, host)` (mines: host null → X01 upKick launches your car too; source
    `weapons.<id>` so X01's overkill echo works). Render: 4 kind meshes + 1 LED mesh (instanceColor, min screen size).
  - `Barrels.ts`: pooled Rapier cylinders (G.PROP, sleeping pyramids), 2 InstancedMeshes (16 nearest cast shadows),
    D01 sphere 0.55 m, hp 30, resist bullet 0.35 / explosion 0.21 (blastResist). NOT D01's `explodes`: our own blast via
    X01 damage() with `hit.merge` 5 (≤ 8 fireballs per 0.25 s; D01's explodes would draw one per barrel). Triggers:
    bullets (1st = leak: flame trail via fx.attachTrail on a pooled proxy Object3D + 1500 N at the hole; 3rd = boom),
    |Δv| > 12 m/s in one step (blast shoves excluded for 3 steps: `grace` set in onHit for explosion kinds → flung
    barrels blow where they LAND), fire / beam / lava hits, 2 s within 2.4 m of a barrel fire puddle (our spot ring).
    20 % → rocket barrels (rotation snapped so the closed bottom leads, thrust along body −Y, spin, CCD; boom on the
    first |Δv| > 6 after 0.35 s or 3 s after burnout).
  - G06 editor (ASK-T2-mxqckhfi, Crates.ts pattern): every barrel spawn is a `BarrelGroup` frame (gp / gq / gs LOCAL;
    each drum keeps its scale-1 offset bx/by/bz + lq) → handle `scaled / rotated / setFrozen / setPose / setScale /
    bounds`. Size lives on the GROUP (r, hh, mass, mk = mass ÷ base, k = linear factor): drums stay round (stack
    radius = min(sx, sz) so neighbours never overlap; a lone barrel = √(sx·sz)), instance matrix stretches the shared
    geometry (geoR / geoHH), colliders via setRadius / setHalfHeight / setMass, D01 setBounds(max(hh, r) + 0.1k).
    Frozen = bodies disabled at their read-back pose, `fixedUpdate` adds dt to `pending` (fuse held), onHit ignored,
    postStep skipped; unfreeze zeroes velocities + lv and gives graceSteps (no false hard-impact kill). Blast scales
    with kb = clamp(k, 0.35, 4): radius × kb, impulse × kb (× kb² was 400 m/s), dp × min(kb, 3), fx tier small → huge,
    merge off from kb 1.7; puddle / scorch / cook reach × kb (spots stride 5 = x y z until reach); leak / rocket force
    × mk. `SpawnAt.owner === 'editor'` → group.editor / Charges.keep: carReset uses `clearLoose()` (R in an editor
    take keeps the layout's barrels, mines, C4); the cap evicts non-editor barrels first.
  - `ChainCam.ts` (CameraOverride, holdTimeScale 0.3 → wide hold 0.48): cuts to a low side shot of the next charge to
    fire (alternating sides of its surface normal), wide on the centroid after the last. DOM tag `.xp-cam`.
  - `Ghost.ts`: placement ghost (one Mesh, geometry swapped per kind) + throw arc (Points, 48 dots, raycast per step
    while FIRE is held). X01 additions for X04 (generic): `fire.throwHold` (semi: fire on release, power 0.6..1,
    FIRE ring = charge, `weapons.throwCharge`), `projectile.onStick(StickInfo)`, `onAlt`, `counter` (chip + phone
    WEAPON label). Commands `place`, `detonate`, `charges`, `barrels`, `chaincam`, `explosives setup|info` (alias x04);
    god Weapons → Explosives; spawnables `explosives.barrel|barrelStack|barrelPyramid|mine|c4`; Codex X04; fragment
    `public/endpoint/features/X04.md`. carReset (R, car teleports) clears charges + barrels (spec); Become keeps them.

- **SH01 ship fleet** `src/features/ships/` (feature `ships`, slot postVehicle) → `ctx.ships` / `ctx.features.ships`
  (IShips in `types.ts`: list / get / spawn / despawn / clearSpawned / nearest / traffic; events `ships.spawned`,
  `ships.horn`, `ships.hit` (D01 → SH03); ShipVisual / ShipPartInfo / HullTable for SH02–SH05).
  - Models `models/`: `kit.ts` (ShipKit: hull loft = stations, superellipse bilge + flare + boot-top bands, bulb,
    transom, bulwark, split into named hull parts; prisms with window coords (aWin s/t), tiers, plates, glows, cargo
    slots, pivots, LOD-2 colliders), `design.ts` (palette, deckPlan, lifeboat, mast, radar), `designs/*.ts` (9 ships),
    `template.ts` (3 LODs merged per type in ROOT space = centre of mass, parts in order → contiguous index ranges per
    part (`ranges`) for SH03 pieces; joints, hull table, instanced cargo / vehicles), `visual.ts` (ShipVisualImpl: 3 LOD
    meshes, per-ship material uniforms: part hide / soot / surfaces radar spin, ferry visor + ramp), `material.ts` (ONE
    ship program, procedural windows by style, night lit share, W04 far squash + aerial haze like the ocean; nav-light
    glow shader with squash; wake shader), `ShipFactory.ts` (all templates built in `ShipsSystem.warmup()` behind the
    loading bar like PlaneFactory; a ctx.tasks prebuild in init is only the fallback).
  - Measured (node bundle of template.ts, `.smoke/t7tpl/`): L / B / T on spec (yacht L +2.6 % = swim platform), waterline
    exact; LOD tris liner 7.7k / container 3.9k + 1,805 boxes (10 tris) / LOD2 ≤ 1.8k; build 26–78 ms per type.
  - Traffic `ShipTraffic.ts`: O01 `shippingInRect` lanes gathered one 8 km cell per task slice (`LaneGatherer`), each lane
    → a stadium LOOP (out on the lane, half turn, return leg 2R to the deep side; port-to-port), ONE type per lane
    (open: container / tanker / liner; coastal: ferry / trawler / yacht / speedboat), 1–2 ships (dense ×2) at fixed
    phases sharing the lane speed (never meet); anchorages (O01 `carrier`) → anchored Bastion; superyacht anchored off
    the Lake City marina (`superyachtAnchorage`). Records are ABSOLUTE; `clock` = game seconds since start (t = 0
    positions are a pure function of the seed).
  - Tiers (`Ships.ts` manage 4 Hz): near (rail) inside 900 + 4L (phone 600 + 3L), caps traffic 2/4/6 by quality,
    spawned 12 (phone 6); far = `Far.ts` one InstancedMesh per type from the LOD2 geometry (noOriginShift, rebuilt per
    frame + on originShift) + ONE wake InstancedMesh for every moving ship. Rail = `ShipRail.ts`: kinematic body, convex
    hull per hull section + cuboids, groups(G.WORLD) like B01's ferry (no G.SHIP exists), tag kind 'misc' material
    'metal' data {ship, part}; wave heave/pitch/roll from env.waveHeightAt at bow/stern/sides eased with τ = 0.11 √L
    (starts from 0: no pop on promotion), natural roll, planing trim, turn heel; D01 destructible (hp ∞, parts = part
    boxes) → `ships.hit`.
  - Rules: crossing lanes → the ship reaching the crossing later (+ its lane-mates) slows to 30 % + one long blast; big
    ships (L ≥ 150) give two long blasts when you cross their bow < 300 m; spawned straight-sailing ships stop before
    shallow water (1 long blast). Horns = synth on ctx.audio.ac delayed by distance / 343 (`Life.ts`), gulls over near
    trawlers (one InstancedMesh, scatter on horn / explosion), yacht pool party = `npcs.createAvatarGroup` (dance /
    cheer / clap / wave) while a yacht is at LOD 0. Speedboats / jet skis: `fx.spraySheet` rooster tail at 30 Hz.
  - Registries: spawnables `ship.<type>` (front: L/2 + beam + 20 m ahead, broadside; spiral water search 50 m grid to
    3 km, toast "No water here…"), places (Superyacht anchorage, Container / Tanker lane, Ferry crossing, Liner route,
    Carrier at anchor: beside the nearest such ship), map markers `ships.traffic` + map action `ships.look` (Watch it),
    god World → Ships (traffic choice, lineup, clear), commands `ships` / `ship` (alias boat), agent state `ships`,
    Codex SH01, fragment `public/endpoint/features/SH01.md`.
- **ASK-T8 ship hooks (SH02/SH03 thin core, 2026-12-16)** for T8's H05-b hero (`hero-planes/shipLink.ts` duck-types them):
  IShips `grab / damage / split / ram` (types.ts: ShipHold, ShipDamageInfo; ShipInfo.state adds held / adrift / beached
  / sinking / ramming; events `ships.split / released / beached / sunk`).
  - `ShipRail.mode`: 'rail' (kinematic on the record) · 'held' (kinematic, the holder writes setNextKinematic*; no
    forces of ours) · 'free' (dynamic). Colliders are density 0 (mass = `ShipFloat.applyMass`). `capture()` in
    postStep feeds the interpolation + the record (ax/az/yaw/v) for held/free. `pinned(r)` (hold / free / wreck) =
    never demoted, never removed by lane sync, never advanced by its record.
  - `ShipFloat.ts` = the free-body hydrostatics SH02 should grow from: ≤ 20 station bins from HullTable, K = weight /
    design displacement (exact draft) + LCB correction δ (design waterline floats level), forces on the centreline at
    the c.o.m. height + an explicit GZ roll righting (GM per type in `SHIP_DRIVE`, capsizes > 70°), drag per hull
    axis, angular damping (ζ), analytic ground (keel + deck edges per station vs 5 samples of `terrain.waterInfo`
    level+ground at 10–20 Hz; NOT world.groundHeightAt: highway decks), flooding per station (Torricelli + spill ×
    sinkSpeed, open faces × openFace, deck awash → plunge), ramming thrust. Real gravity (gravityScale 9.81/14).
    Physics mass capped 40 kt, forces scaled (accelerations exact). One impulse + one torque impulse per step.
  - Lifecycle (`manageFree` 4 Hz): settles (afloat, upright, slow, no holes, 4 s) → back on the rails as 'straight'
    (anchored stays); sunk (deck under) → event, removed once airDraft + H + 15 m deep or 120 s; far free wrecks
    removed after 20 s beyond near + 600 m; ≤ 8 free bodies (phone 4). Hard water slam (> 15 m/s) holes, > 32 m/s
    breaks hulls > 60 m (`breakQ`, split after the frame loop); ground impacts > 9 m/s hole + D01 + fireball > 18.
  - `split`: cut at the hull-section joint nearest `at`; stern piece keeps the rec id + visual (bow parts hidden), bow
    piece = new rec ('wreck') + pooled twin visual; torn caps `models/caps.ts` (`visual.addCap/showBreak`, shared
    double-sided material warmed in init, flickering emissive); v + ω × r per piece ± momentum-neutral kick, torn ends
    sag; floods through the open face; max lineage 4.
  - `ram`: record-level helm (near or far) at vTop × 1.25, turn rate from turnDia; at the shoal (bow depth < 0.9 T)
    a near ship goes free with OVERDRIVE thrust for 7 s and beaches for real (dust, gouges, `terrain.hitTrees`, D01 at
    the bow, 'ships.beached'); a far one stops aground. `ram(id, NaN, NaN)` → 'rejoin' its lane loop (`laneHome`).
  - Commands: `ship drop|split|hole|scuttle|ram|beach|grab|release|sinkspeed`; map actions Beach it / Snap it / Drop it;
    god World → Ships drop / snap / beach / hole the nearest. Never seen in a browser (build-don't-test).

- **SH02 drive any ship** (slice A landed; feature `ships` + a second feature `shipdrive` = postCamera order −2 for the
  camera, registered from `drive.ts`, no `ids`: `ships` claims SH02). Player mode `'ship'` (PlayerModes augmented in
  ships/types.ts; generic input block: moveY = W/S/stick/RT−LT, moveX = rudder, Space read via
  `input.isKeyDown('Space')` = crash stop, boost = OVERDRIVE). Playables `ship.<type>` (Become → Ships).
  - `ShipDynamics.ts` = the drive plugged into ShipFloat (`f.drive`; driven hulls skip ShipFloat's long / lateral / yaw
    drift drags): shaft n slews 1/spool per s, thrust a0·n² (a0 = atanh(0.9)·vTop/a), R(v) = a0·x|x|·(1 + odK·(x−1)+)
    (OVERDRIVE ×4 → ×1.25 top), astern braking solved per type from the stop table (`solveAstern`, 1-D sim, cached),
    rudder = side force at the rudder ∝ v_flow² (prop wash), yaw damping N'·v (N' = 1/(yawT·L), K' = N'/(Ø/2): Ø speed
    independent; small boats capped at latG), lateral resistance at mid-draft (planing boats at the c.o.m. + lean-in),
    planing lift + trim hump (kPitch from ShipFloat), bow thrusters, anchor tether. Exported `addF/addQ/clampA` +
    `FloatStep` from ShipFloat.
  - `ShipController.ts` Helm (telegraph 8 positions + OVERDRIVE flag, small-boat throttle, crash stop, agent holds:
    rudderHold deg / courseYaw / speedHold m/s / overdriveHold). ShipRec: `dyn`, `wheel`, `driver` ('' | player | auto),
    `input`; ShipsSystem.fixedUpdate steps the helm before rail.step. `takeHelm / releaseHelm / poseShip`; manageFree
    skips driven hulls; settled ones drop the drive.
  - `ShipPlayer.ts`: boarding (car: PlaneSystem.shipBoard → BOARD prompt with candidate type `SHIP_BOARD`; foot: T7 hook
    in core footPlayable.interact → `ctx.ships.boardFrom('foot')` + a context button; hero: `boardFrom('hero')` for T8),
    exit F → `become('car')` with handoff = findRespawn shore pose (`exitShore`), R → last safe pose (ABSOLUTE, 5 s),
    X = engine-room blast + hole (TODO(SH03)), horn / anchor actions, phone r1 HORN r2 ANCHOR r3 BOOST r5 EXIT (r4 free
    for SH03), weapons host 'ship', bell + engine drone synth, spray, `ShipAutopilot` (ram / beach runs of your ship).
  - `ShipCam.ts` chase/bridge/bow/orbit/top; C = the rig's mode changing (rig pinned back to chase after each).
    Director `cam` → T7 hook in DirectorFeature.cmdCam → `ships.camView`. Agent text view SHIP line = T7 hook in
    Agent.ts → `ships.helmLine`. `rudder` command overridden (planes: `hold yaw`).
  - shipImpact: ShipRail.impactEvents (contact force events) → core 'contact' → per-frame strongest → event + D01 +
    holes above 40 MJ; your ship: `player.impact` = shake + steel groan synth + slow-mo beat > `ramSlowMJ` 150 MJ.
  - AI (slice B, `Ships.manageAI` 4 Hz): while you drive, real traffic ships within max(aiReach 1.5 km, 2.5 (L1+L2))
    go `driver 'auto'` (cap `aiCap` 2/4/6, phones 2): `aiSteer` = pure pursuit on their loop (local ±150 m search of
    r.s, carrot max(1.2 L, 25 s)), speedHold = vCruise·slow, anchored ones drop their anchor; give way = your ship within
    3 L ahead → 5 short blasts + 0.6 rad to starboard at half speed for 15 s. A kinematic rail ship shoved hard by a free
    hull converts on the spot (`aiHitT` 20 s keeps it over the cap). Out of reach: healthy → toRail + 'rejoin' its lane;
    hurt → kind 'wreck' (manageFree).
  - `Wakes.ts` (slice C): ribbon wakes, ring buffers of ABSOLUTE stern points (48/32/24 by quality, 8/6/4 ships, yours
    first), one mesh (noOriginShift, positions rebuilt per frame from absolute), Kelvin half-width B/2 + tan 19.47°·s,
    wave height per point within 1.6 km, bow sheet quad per ship. SH01's straight V (Far.ts) skips ribboned ships.
  - Touches: beach heel torque (`beachHeelDeg` 10, toward the drift / a random side), funnel attachTrail per funnel (≤ 2,
    setIntensity by engine load), anchor chain = one warmed THREE.Line (12 points), horn answers (the 2 nearest ships, 1–4 s
    later), the engine revs free when the prop is out of the water, small boats reverse at ≈ 20 % (`asternShareSmall`).
  - Decisions: speedboat / jet ski turns are capped at latG 1.3 / 1.6 g (the table's Ø 45 / 12 m would be 5 g at full
    speed); OVERDRIVE = thrust × 4 with a wave-making resistance rise past vTop (odK) so the top is × 1.25; the telegraph
    FLANK is n 1.1 (≈ 102.5 % speed); `ship <type>` now DRIVES (SH01 spawn stays `ship spawn <type>`); `cam` views at a
    helm go through the director hook; no sh02.mjs scenario (user rule: build, don't test).

- **SH03 sinking & breakup** (`src/features/ships/sink/`, owned by ShipsSystem: `sys.sink` = SinkSystem; ids SH03 on the
  `ships` feature). Per-rec state `ShipRec.sink` (SinkState, null until the first hole / fire / flooding) + `ShipRec.root`
  (the original hull id of a piece: R removes the lineage via `removeLineage`).
  - `Flooding.ts` (inside ShipFloat as `f.fl`): port (+X) / starboard compartment per hull section of the body
    (bins → section by z), capacity = vol/2 × perm (0.85 / tanks 0.95 / engine room 0.6, the section under ENGINE_U 0.3).
    Per step: Torricelli holes (lowest hole point hx/hy/hz, both ways), downflooding over the lowest deck corner once the
    STILL level is `downfloodSill` 1.5 m above it (waves over a jet ski never count), bulkhead-crest weir spill fore/aft
    (crest = WL + 75 % freeboard), centreline crest = the DECK + cross-flooding ducts (`crossDuct` × cap^⅔), bilge pumps
    on an intact hull, pieces: `leaky` (crest `pieceCrest` 0.85 H) + torn faces perm 1 (`openFace` × half face, `openK`).
  - ShipFloat: buoyancy is the full shell now; flood water = WEIGHT at each compartment (x = ±hb/2, at the c.o.m. HEIGHT
    like the buoyancy — a low point acts as a pendulum keel because our parts' c.o.m. sits ~18 m above the WL);
    GZ = sin φ (GM − fsK·Σi_fs/∇ + ½ BM tan²(min φ, φdeck)) (1 − (φ/70°)²) (1 − 0.85 awash). `addHoleAt(x,y,z,A)`,
    `seaAt / stillAt` (FloodSea), `repairFlood`, `wm` (structure kg per station), `openEnd` (+1 stern piece / −1 bow).
    Stern pieces of hulls ≥ 120 m run the STERN SEQUENCE (`phase` 1 falls back 4 s with the break 12 % open → 2 rises to
    78° over 14 s → 3 hangs to `hangEnd` (20–40 s) sinking ≤ hangSink 0.25 m/s → 4 slides under); bow pieces under water
    pitch to −diveDeg 40°.
  - `HullBeam.ts` (5 Hz, intact hulls ≥ beamMinL 150 m, not grounded): station loads B − (structure + flood)g balanced
    with d'Alembert inertia, M at each hull joint minus the design still-water M0, strength = types.<id>.hullStrength
    GN·m (`hullStrengthOf`: 5.8 × W·L / liner's) × taper 0.3..1 × weak (blast within 0.25 B → ×0.2 for good) × fire 0.6.
    ratio > 0.8 groan (+ creaks > 0.5), > 1 for breakHold → split; a flooding hull past breakTrimDeg 13° snaps at
    `snapJoint()` (its worst joint if > 90 %, else the joint nearest midships: a long stern half can stand up).
  - `ShipDamage.ts`: `ships.hit` (ShipRail's D01 onHit now carries radius + source) → holes (explosion π(0.25r)² ≤ 60,
    impact/crush/lava amount/60, bullet pinholes, beam slits; fire/lava ignite); own sources `ships.*` ignored, D01's
    bridge of our own planeExplosion ignored for `selfT` 0.5 s. engineRoom (X), tankBlast (once per tank compartment: 120 m
    fireball, 40 m² at the waterline), tanks(), scuttle (two forward sections at the keel, A sized from their capacity:
    `scuttleS` 260 at sinkSpeed 6 → liner 10 m²). Ships.impacts: hole A = clamp(E/4 MJ, 0.1, 40) below the waterline.
  - `Sinking.ts` SinkSystem: beam/groans/snap, fires (≤ firesPerShip 6 / firesMax 12 trails, spread every ~11.5 s p 0.4
    to `neighbours()`, soot over charS 60 s, drowned fires → steam), oil (tankers: a slick per holed tank every 4–6 s),
    hotel lights (`visual.setLit`: flicker as she floods, die after the split / under), stern slam ring, onSplit (states,
    burning parts follow the bow piece, momentum log `lastSplit`), onSunk (Ships.manageFree: shipSink, roar, whirlpool for
    ≥ whirlMinT 20 kt, boilers 6–10 s later when the body holds the engine room), lifeboat + crowd triggers, actions
    scuttle / splitNow / explode / fire / abandon (7 short + 1 long), info() for the agent state. Removal: under > sunkDepth
    80 m or sunkMaxS 150 s. Traffic ships that sank refill their lane after laneRefillS 120 s (≥ 2.5 km from the camera).
  - `ShipBreakup.ts`: BreakCam (F03 override, side-on to the gap, 6 s; not over a director / other override) +
    splitSetPiece (spray wall, engine steam, tear + groan, shipBreak, slow-mo 0.25 × 2.5 s when yours / within 1.5 km + L).
  - `Whirlpool.ts`: ≤ 4 vortices, ONE InstancedMesh (ShaderMaterial foam spiral, flat at the surface + 0.3 m: the ocean
    writes depth, a real funnel would vanish under it), 20 Hz ball query → impulses toward tangential 6 + inward 2 m/s
    (+ a suck-down in the eye) on floating dynamic bodies; `velocityAt` for kinematic things; bubbles, debris pop-up.
  - `Lifeboats.ts`: davit positions from the template (`tpl.boats`, recorded by design.lifeboat at LOD 0) and the new
    `boats` part (liner + ferry only: `tpl.boatsPart`, hidden while the instanced ones run). ONE InstancedMesh on the
    factory's cargoMat (same program as the containers) + one flare mesh. damage.hit → tumble (Rapier body ≤ 6, floats
    keel up). `People.ts` Crowd: one avatar group (≤ 24) on the nearest sinking ship ≥ 60 m within 900 m + L of the
    camera; C03 `ragdolls.launch` jumpers (owner none, lieTime ∞), fallback tumble arc + splash.
  - `sound.ts` SinkSound (groan, creak, tear, boom, roar on ctx.audio.ac, delayed by distance). `events.ts`: shipGroan,
    shipBreak, shipSink, shipFire, shipAbandon.
  - Controls: X engine room (a crashed ship: X = refloat, SH02 rule), 2 scuttle (pad SPECIAL3: hold 1 s = split), 3 split,
    4 abandon, phone r4 SINK (tap / long-press). Commands `ship scuttle|split|explode|fire|abandon|sink`, `abandon ship`,
    `sinkspeed`; god World → Ships (scuttle, engine room, tanker tanks, abandon, sinking speed); Codex SH03; fragment
    `public/endpoint/features/SH03.md`; agent state `ships.sink` + the SH03 fields of `ship`.
  - **Calibration harness** (not in git: `.smoke/t7sink/`): `node .smoke/t7sink/build.mjs` (rolldown + T3's eager-glob
    plugin, stubs terrain / env) then `node .smoke/t7sink/sim.mjs split|scuttle|port|port12|big1|big2|bigport|intact|comps
    <type> [--cfgKey value…]` = ShipFloat + Flooding + HullBeam on a JS rigid body, no browser. Liner today: snap at 13.1°
    after 120 s, stern ~70° for ~25 s, under at ~165 s; 12 m² port hole lists 7–11° ~30 s then rolls over; 2–3 × 60 m²
    capsize in 10–20 s; tanker / ferry / carrier under in 2–4 min (carrier snaps by bending at ~7°).

- **Sever × ships (ASK-T6, T6-N07)** `sink/SeverCut.ts`: `ShipsSystem.cutAt(plane, region?)` (IShips optional `cutAt`),
  registered in Ships.init as Sever adapter kind 'ships' (unregistered in dispose). Plane in the ship frame (`rail.frame`),
  |n·keel| < 0.35 (lengthwise / flat skyline cut) = skipped (Sever's D01 beam hit still holes her); crossing z at
  mid-section height inside the piece's z-range and within region.reach + B/2 of the segment → `split(id, u)` (nearest
  hull joint), then a momentum-neutral impulse `severKick` 1.8 m/s along the horizontal normal (falling side off) +
  spark seam + steam. Command `ship cut [id] [u] [tilt°]` (goes through `ctx.sever.cut` only ['ships']), god World →
  Ships "Sever the nearest ship". Mega ships (mega/) are not cut. Gotcha: Python `open(...,'w')` on Windows writes CRLF:
  pass `newline=''` (or sed -i 's/\r$//' after).
- **SH03-b** (landed v388 / v392 / v398):
  - **3 pieces by bending**: `BREAK_INTO` (config.ts) → `types.<id>.breakInto` (tanker 3, container 3, else 2). Pieces of
    those keep a HullBeam (`pieceK` = `pieceWeak` 0.5 in `weak[]`) when `f.L ≥ beamPieceMinL` 90 m and `piecesOf(root) <
    breakInto`; no second snap within `pieceBreakMinS` 7 s of the piece's break; failsafe |trim| > `pieceBreakTrimDeg`
    26° → `snapJoint(uMid of the piece)`. In practice the stern piece of a ≥ 120 m hull rises (stern sequence) and the
    failsafe / beam snaps it ~8–9 s after the first break; the new stern stub restarts the sequence. Not calibrated
    in `.smoke/t7sink` (build-don't-test): if 3rd breaks come too early / late tune pieceWeak / pieceBreakTrimDeg.
  - **Director** (F03, T2's): `directorTake()` / `splitSetPiece` call `ctx.director.request` only while `director.on`
    (kinds `shipBreak` prefer 'side' 6 s, `shipStern` at the hang (phase 3, `SinkState.hangShot`), `shipSink` orbit);
    took → no BreakCam / own slow-mo (the director slows). Scores `dirBreakScore / dirSternScore / dirSinkScore`.
  - **F11** (T8's files, marked `T7 hook (SH03-b)`): Audio.ts subscribes shipGroan → `cineCreaks.onShipGroan` (new
    method in Creaks.ts: held metal groan, src 2), shipBreak → structCrack + tear + waterRoar + subRumble, shipSink →
    waterRoar + subRumble (all via `later`). SinkSound.groan/tear/roar are silent while `ctx.audio.cineCreaks` exists.
    Ships.split no longer emits `planeBreak`. Events gained `shipGroan.length`, `shipBreak.length/nth`, `containerSpill`.
  - **Spill** `vs/Spill.ts` (SH05's folder; owned by SinkSystem `sink.spill`): hold boxes are per-part InstancedMeshes
    on the visual (`visual.holds`, `hasBox`, `dropBox` = zero matrix + ranged upload, `copyBoxesFrom` for a split's twin,
    `repair()` restores). Loose boxes: 60 pre-created disabled Rapier bodies (quality limit 60/30/16) + 72 ballistic
    slots in ONE InstancedMesh (factory boxGeo + cargoMat = no new program, noOriginShift, slots fixed: 0..59 bodies).
    Buoyancy = O01 `applyBuoyancy` (4 points, waveInfo cached 0.5 s, far > 400 m every other step) + wind leeway; bodies
    ignore WORLD until clear of their hull (`ghost`, re-checked in the piece frame). Triggers: split (bays within
    `spillReach` 14 m, ≤ spillSplit 30 / phone 12 per piece), heel / trim > 20° (top tiers, low side, spillRate × …),
    decks going under (floatOff). Overflow = splash (≤ 7/s). Commands `ship spill [id] [n]`, god button.
  - **Ducks** `vs/Ducks.ts` (the surprise; SH05's): 1 in 40 spilled boxes (`duckChance`) bursts on hitting the sea →
    1,500 (phone 300) ducks, ring of 2 bursts (3,000 instances), InstancedBufferGeometry + ShaderMaterial (all motion
    in the vertex shader: arc → splash → spread → drift → bob → sink after `duckLife` 600 s; `uPush` = the ship you
    drive), warmed via warmMaterials, squeak chorus synth. `ship ducks [id|ahead]`, god button "Rubber ducks!".

- **SH04 mega ships** (ids SH04 on the `ships` feature; `src/features/ships/mega/` + designs `megaliner.ts`,
  `supercarrier.ts`, `driftcity.ts`). ShipTypeIds `megaliner` (Colossus Aurelia 450 m), `supercarrier` (Dominion 420 m),
  `driftcity` (1.6 km); `MEGA_TYPES` / `isMega` in types.ts (never in `ship lineup` / lanes; near cap 2, phones 1).
  - `mega/Homes.ts`: each mega type sails a permanent stadium loop on deep water near a seeded spot (MegaHomes sliced
    spiral search via ctx.tasks, ≤ 1.5 ms/slice; Driftcity seed (20 km, 36 km) → ~38 km out). Ships.manageHomes creates
    'lane' recs with `ancId = 'mega.<type>'` (never swept), `homeOf(type)`; a sunk one returns after `megaReturnS` 180 s
    out of view. Offline check: `node .smoke/t7tpl/b2.mjs home.ts home.mjs && node .smoke/t7tpl/home.mjs`.
  - `mega/Mega.ts` (`sys.mega`): MEGAHORN (megaliner long blast or any blast of yours: delayed camera shake < 1 km,
    glass bursts < 300 m, funnel steam), deck crowds (2 Party groups × 48 on the canyon + waterpark, phones 1).
  - `mega/Carrier.ts` (`sys.mega.carrier`, CarrierDecks): per near supercarrier a Deck (status per park slot: parked /
    taken / burnt / gone), 3 InstancedMeshes (P04 impostorGeometry clone → position + colour only + flat normals on
    libMaterial vc.glossy, instance colour = charring) + blast-deflector panels (1 InstancedMesh), matrices from the
    ship root every frame (noOriginShift). Boarding: ShipPlayer.boardFrom (car via PlaneSystem.shipBoard label
    "JET · …", foot F, phone context JET) → `playerLaunch` → **`PlaneSystem.launchFrom(type, follow)`** (new, T7's
    PlaneSystem: SpawnWhere 'catapult', body KinematicPositionBased while `follow(dt, out)` returns true, then dynamic
    with out.vel, full throttle). Launch phases taxi 3 s (bezier) → hook (JBD up; player: throttle ≥ 0.97 or LAUNCH
    chip; AI auto 0.6 s) → stroke 2.5 s at 30 m/s² → 75 m/s + deck vel. AI jets = sky planes (`skyTraffic.adopt` +
    `control`), deck phases by velocity-onto-pose; wing = leader (climb → orbit 1.2 km ahead → flypast at 60 m) +
    wingmen holding VEE slots (≤ 70 m/s closure); strike = leader to target, peel-off dives, impact deferred to the
    frame (`L.boom`: never `sky.remove` inside its own ctrl). Cook-off: 'blast' / 'planeExplosion' / 'explosion' events
    within 15 m + 0.3 r → burnAt; each = fx.blast medium source 'carrier.cookoff' (NOT 'ships.*': ShipDamage ignores
    those) → D01 → SH03 holes; chain delay 1–3 s; fires (≤ 6) attached to the ship root. Slide past 12° list → falling
    jets (ballistic, splash). Point defence (`defence`): X01 `fireFrom(host 'turret', 'minigun', { at: lead })` 15 Hz.
    R on your carrier (`refloat`) restores the deck.
  - `mega/register.ts`: places ships.megaliner / ships.dominion.deck (ay = deck) / ships.dominion.approach /
    ships.driftcity / ships.driftcity.approach, commands `megahorn`, `carrier launch|strike|defence|cookoff|reset|info`,
    `catapult` (NOT `jet`: wondersUi owns `jet`), god World → Ships items, agent state `mega`, Codex SH04, events
    `carrierLaunch` / `cookOff` (mega/events.ts). Fragment `public/endpoint/features/SH04.md`.
  - Measured offline (`node .smoke/t7tpl/b.mjs && node .smoke/t7tpl/out.mjs megaliner supercarrier driftcity`):
    megaliner LOD tris 20k/6.5k/1.2k, L/T/air exact; supercarrier 3.5k/1.7k/0.9k; driftcity 10k/4.8k/1.8k. One smoke
    boot OK (only error was the `jet` command clash, fixed).

- **SH04-b** (landed v629 / v633 / this one; never seen in a browser, no smoke run):
  - Deck park colliders (`Carrier.syncColliders`): one cuboid per PARKED/BURNT jet on the ship body (density 0, member
    WORLD, filter without PLANE so taxiing / sky jets pass), rebuilt when `rail.body` changes, disabled when gone, moved
    with the slide. Jet boxes from the impostor bbox (`jetBox`).
  - `mega/DeckSound.ts` synth (hookup / stroke / trap / cookoff / topple; distance-delayed like SinkSound). Point-defence
    heads = 1 InstancedMesh (8), yaw/pitch per deck (`tYaw/aYaw`), idle scan, fire gated on alignment ±0.2 rad.
    `mega/Crew.ts` DeckCrew: avatar group (~22, phones 10) on the nearest LOD-0 supercarrier; cheer / run / flinch /
    gone (`onLaunch`, `onBlast`, `reset` on `carrier reset`).
  - Cook-offs: `breakupJet` adopts a pilotless sky plane at the park pose (P04 `adopt`) → `markHit` → `breakup.explodeTotal`
    (3 per 20 s, phones 1, < 900 m); `inCook` keeps the chain at the cook-off rhythm.
  - SH05 arrestor: `PlaneSystem.rideFrom(follow)` (new; kinematic ride like launchFrom). `Carrier.trapCheck` per frame:
    hook auto-down within 2.2 km, wire crossing (prev/cur s on the angled axis `DOMINION.axis`, wires at s 52/64/76/88)
    with wheels < rest + 2.6 m → `engage` (runout 95 − 4(k−1) m, slow-mo hold 'carrier.trap', cable = 2-instance mesh,
    toast grade, `carrierTrap` event); else touchdown < 45 m/s relative → rollout 6 m/s². Stopped + full throttle →
    a player Launch from the stop point (`trapFollow` delegates to `follow`). `carrier land|approach [jet]`: spawnAir
    2.2 km astern + `lso()` autopilot (PlaneSystem.autopilot; handed back on stick input). Not tuned: if traps miss,
    widen `low` in trapCheck or the LSO glide (hT = rest + 0.5 + (96 − s)·0.07).
  - Driftcity towers: design parts t1..t30 (one per tower; districts d*L/R are gone; ship NPART 32 → 64),
    `DRIFT.towers` (filled by the first LOD-0 build: footprint tiers, colour, part, beacon glow index).
    `ShipRail.colliderPart[]` (parallel to colliders). `mega/CityTowers.ts` DriftTowers (`sys.mega.towers`): fallen set
    per rec id (copied on `ships.split`, re-applied to rebuilt rails via `applied` WeakMap), part hide + colliders off,
    beacon glow moved −1e5 on the SHARED glow geometry, stub (rides at once) + 2–7 dynamic DEBRIS cuboids (one
    InstancedMesh, own window shader `gca-drifttower-v1`), ride after 1.5 s slow relative to the ship (root matrix +
    cuboid collider on the ship body), splash + drop under water, domino at 10 Hz, cap 150 / 50 (evicts oldest riding;
    no room = pancake). Triggers: `ships.hit` on a tower part (sum ≥ 90 + 0.8·tall), `blast` / `planeExplosion` ≥ 9 m
    radius near a tower. Commands `driftcity topple|domino|rebuild|info`, god items, agent state `mega.towers`.

- **SH05 planes vs ships** (ids on the `ships` feature via its Codex; files `src/features/ships/vs/`; never seen in a
  browser, no smoke run):
  - Breakup (T7): `shipOf(tag)` = collider data `{ship, part | deckJet}` → surface 'building' (metal), contact normal up
    (manifold, else a ray down onto that collider) → 'runway'; ship point velocity (linvel + ω×r) subtracted from the
    impact / slide velocities (`Assembly.cShip / cRef`). `IBreakup.shipImpact(q: ShipImpactQuery) → keep 0..1` (contracts)
    is called from handleImpact (E > 0.2 MJ); keep > 0 = punch-through: no smash, linvel = keep × vPre (relative), splat
    shatters it, the fireball flies with it.
  - `vs/ShipHits.ts` (`sys.hits`): hole via `sys.damage` (≥ holeMinMJ 6; decks ≥ deckMinMJ 60), split / blastAt by
    hullGJ, punch (part colliders off punchS 1.5 s) or TEAR (top block, E ≥ superGJ × (L/300)²: hidden + colliders off;
    `torn` map re-applied 2 Hz, released when the visual shows it again), two fires + `fx.attachFire` deck patches
    (≤ deckFires 8), heel = angvel kick on the free hull (heelK · E / (20 · disp kg) ≤ 8°) + momentum share, spillNear on
    stacks, deck-jet colliders (`jet:<i>`) → Carrier.ignite. Also: explosions ≥ 6 m radius on container ships spill;
    hero beams summed per ship (1.5 s) past 40 + 1.2 L → split; carReset / cleanup → `reset()`; `applyWave` (E04 / F04
    hook on IShips) schedules a surf per near ship (cripple + push + roll/pitch kick). Config keys in ships/config.ts
    (SH05 block). Event `shipHit` (vs/events.ts, + cableSnap, carrierBolter).
  - `vs/ShipTargets.ts`: aim points (bow / bridge = helmEye / mid / stern / funnel / deckpark / stacks), `ramAim` lead
    pursuit → `MissileSystem.ramShip(fn, name)` (new; IMissiles.ramShip optional; plane `ram` / watch clear it),
    `shipSource` = X01 lock source 'ships' (heat 0.3, registered in ShipHits.init).
  - Arrestor: `vs/Arrestor.ts` = `DECK_GEO` (supercarrier from DOMINION, carrier = Bastion 9° from (−2, −158), wires
    40..76) + `Meatball` (11 glow spheres, 1 instanced draw). The trap code stays in `mega/Carrier.ts` but is generic now:
    `wireDeck()` (nearest wired rail ship ≤ 3.2 km), `restOf(type)` (jets: impostor restH; others PlaneGear.restHeight of
    your visual), `vApp` (jets 68, others 1.3 × stall), snap > SNAP_V 90 m/s or SNAP_E 2.5e8 J (whip render in the cable
    mesh, nearest ≤ 3 parked jets cook off), bolter past last wire + 12, LSO now 3.5° to touchS = wire 3 + 20, sets
    `gearLock = 1` + `planes.approachTarget` (new IPlaneSystem field; nothing consumes it yet). Non-jets / Bastion: full
    throttle after the stop = released (take off yourself). `PlaneSystem.classifyTouchdown`: on a ship tag the sink rate
    / ground speed are relative to the deck (`deckVel`), surface 'runway'.
  - Commands (vs/register.ts): `ramship` / `shootship` (+ T7 hook in Agent.ts: `ram ship …`, `shoot ship …`), `land
    carrier [id|type] [planeType] [manual]` (spawns a Bastion ahead when none is near), `shipwave`; map actions RAM /
    LAND; god items; agent state `shipvs`; Codex SH05; fragment `public/endpoint/features/SH05.md`.

- **X03 guns** (feature `src/features/guns/`, slot postCamera order 4 = after X01; `ctx.features.guns`). GunCore is
  X01's `Weapons.guns` (GunHook in weapons/types.ts): X01 keeps trigger / magazines / heat / mounts; hitscan defs with a
  `gun` block go through `GunCore.shoot` (seeded spread per weapon `Rng.from(seed, hashString(id))`, twinMg 4° auto-aim
  toward target ▸ lock ▸ `soft` (5 Hz `w.targets` scan near the aim ray), one `hs.cast` + `npcs.personRay`, a ring of 128
  rounds landing after dist / 1 km/s (max 0.6 s) → X01 `damage()` → D01 apply {bullet, collider, dp} → `impactFx`).
  EVERY bullet impact (P03 cannons' X01 ballistic rounds too) gets `impactFx`: fx by material (metal sparks w/ target
  velocity, stone dust + debrisBurst chips, glass: D01 material glass/crystal/ice = "D06" else fallback shards, water
  splash, people cloth puff), ≤ 30 fx/s per weapon (`token`), bullet holes on static hits (Decals), ricochets (grazing
  < 20° metal/stone: spark streak + `weaponHit {kind:'ricochet'}` + whine, 30 % → a new F_RICO ray, half dp, ≤ 200 m),
  BREACH (12 spots: seconds of fire within 1.3 m, decaying; ≥ 3 s → D01 'impact' dp 900 r 2.1 + chunks + crunch +
  `guns.breach`), facade WINDOWS (building wall hits above 2.2 m: hash of the ABSOLUTE floor × column cell; glass towers
  92 % / brick 45 % / other 62 % are windows; the first hit bursts it = shards + `glassBreak` + crack-star decal, later
  hits = through the hole), gunfire scares (nearest person within 9 m → `npcs.personAlarm` = they scatter; traffic
  `panic(p, 24)` 4 Hz), tracer embers (0.45 s glow where tracers land).
  - X01 changes (same lane): `alt: 'spin'` + `gun.spinUpS/spinDownS` (SlotState.spin; FIRE or ALT spins, fires from
    `WCFG.spinFireAt` 0.35, rate ramps 25 → 100 %; the FIRE+ALT chord is off for spin guns), overheat = `hotSlot` stays
    locked until `overheatT` ended AND heat ≤ `WCFG.overheatResume` 40 % (it cools while FIRE is held), `prefer(kind, id)`
    (fresh loadouts / an old save the session the weapon joins: car + truck → twinMg, foot → minigun), `moveK` (minigun
    on foot 0.6 while firing: T7 hook in T8's Walker.ts outside speed), `lastShot`, per-gun `gun.zoomFov` (twinMg 0.625
    = 1.6×), `DamageRequest.dp`, gun muzzle flashes + casings via `guns.muzzle` (X01's flash sprites only for non-guns),
    X01 glow sprites skipped where `guns.hasModel(host)`.
  - Defs: starter `mg` (X03 numbers: 900 m, cool 38.4/s, gun block model 'rifle') + `minigun` (hosts foot / hero / heli /
    plane / ship / turret / ai: no longer car) refined in starter.ts; `twinMg` (24/s = 2 × 12 alternating gunL / gunR) +
    `heliGun` in guns/defs.ts.
  - `models.ts` GunModels: hood pair = 2 InstancedMeshes (body ×2, barrels ×2) children of `ctx.vehicle.object`, hood
    measured once per visual (`visual.parts.hood` local box, else 3 down rays, else 62 % of the collider), pivots ±0.62
    hood half-width at 42 % of its length; deploy 0.3 s ease-back (clack) when a car gun FIRES or ALT aims, fold
    `idleS` 3 + `foldDelayS` 2 s after the last shot (clean cars while cruising); each unit yaws
    ±28° / pitches −8…24° toward `w.aimPoint`, recoil per mount, and WRITES X01's car mounts gunL / gunR (root-local
    muzzle). Held (foot): body + barrel meshes (minigun cluster spins 38 rad/s × spin; rifle for mg) written from the
    foot host's view proxy (FP offset (−0.24, −0.26, 0.3) × 0.8, TP (−0.3, −0.3, 0.12)), writes mount `gun`. Heat glow =
    barrel material emissive ramp from 40 % heat.
  - Casings.ts (256 / 160 / 96 ring, CPU ballistics, floor = a 40 m down ray on G.WORLD (roofs, decks) else analytic
    ground; water frees them; one bounce; player-car brass bounces off the hood box first; lie 8 s, shrink 1 s),
    Decals.ts (256 / 128 / 64, procedural hole + soot / glass crack star, grazing = groove, fade in the shader from
    birth, removed on `damage.destroyed` / breach / restore), MuzzleFlash.ts (48, stars 4/5/6/8 spikes stretched along
    the barrel from the side, 40 ms), sound.ts (whine / tink only without F11; ALT spin-up motor; hood clack; breach
    crunch — F11's WeaponSounds voices shots, the minigun stream, brass and ricochet whines when it is on).
  - Commands `guns [info | setup [foot | car | ricochet] [night] | clear | seed]` (alias gun), agent state `guns`
    (stats incl. `last` = the last damage.apply kind / collider / source / dp), Codex X03 (TRY IT `guns setup foot
    night` = rooftop over a road + a `fleet.tanker` below + minigun), god Weapons → Guns, fragment
    `public/endpoint/features/X03.md`.
  - Decision: tracer streaks 7 m (GCFG.tracerLen), not the spec's 1.2 m (at 1 km/s a 1.2 m quad is a dotted line).

- **X07 gravity gun** (feature `src/features/gravitygun/`, slot postCamera order 9, `ctx.features.gravitygun`): X01 def
  `gravityGun` (category tool, hosts foot / hero / heli, alt **'beam'** = new X01 alt kind: phone label BEAM 🧲, chip
  "ALT = BEAM", excluded from the FIRE+ALT chord; `custom` is a no-op: the gun reads `weapons.fireHeld/altHeld` itself).
  - `GravityGun.ts`: seek (ALT held: 10 Hz `hs.cast` from where the aim line passes the muzzle + `npcs.personRay` +
    an assist ball `castShape`; the beam grows at 260 m/s, grab when it reaches the candidate; without ALT a 5 Hz
    highlight), hold = PD impulse per fixed step toward muzzle + aim·(d + r) (ω 6→1.5, ζ 0.8→0.4 by log mass, accel
    ≤ 220, gravityScale 0 + angDamping 2.5 + CCD while held, originals restored on drop), spin (Shift / pad BOOST read
    from `input.state.boost|run`, phone SPIN context button toggles), throw (83→167 m/s by 0–2 s FIRE hold, release
    throws; ≥ 0.9 = `sonicBoom` event + 0.35 s slow-mo hold), thrown records (4 s CCD; a speed drop > 9 m/s in a step
    = D01 `impact` apply dp = ½mΔv²/4000 ≤ 6000 + ragdollHit; charge ≥ 1.8 s into a building/misc/staticProp = punch:
    velocity × 0.82 kept, 3 scheduled applies along the path, ≤ 3 punches). FIRE with nothing held = punt.
  - Beam = X01 render hook (24 `beam` segments core + sheath along a quadratic curve, helix motes, glow sprites):
    0 extra draw calls. Positions interpolated from postStep prev/cur (`weapons.frameAlpha`, new X01 getter).
  - People: T7 hooks in C03 `ragdolls.pin(id, x, y, z, rate, maxV)` (pelvis particles steered, wakes a lying body) +
    `ragdolls.fling(id, v)` (kick). NPCs are knocked loose with `npcs.ragdollHit` (0 velocity, a hop) then
    `ragdolls.nearest` (retried 8 steps). Sky planes: `traffic.markHit` then `AirTraffic.held` (new set: isPinned,
    no wreck timeout, no analytic groundHit while held). Split while held → `recover()` takes the heaviest body near.
  - X01 additions: `WeaponDef.onWheel` (mouse wheel while out), `onCycle(dir, src)` ('pad' = WHEEL tap, 'touch' =
    WEAPON chip), `progress` (FIRE ring), `Weapons.altButtonEl` (phone thumb slide = distance), `frameAlpha`.
  - Pad distance: D-pad ↑ = `gravitygun.far` (foot only: SPECIAL3 is hero forms), D-pad ↓ (WHEEL tap) = closer, wraps.
  - Commands `grab …`, `throw …` (aliases hurl, yeet), `ungrab` (letgo), `gravitygun setup|info` (gg, x07); agent state;
    Codex X07; god Weapons → Gravity gun; fragment `public/endpoint/features/X07.md`.
- **X07-b gravity gun: animals, trees, signs** (same feature):
  - `AnimalGrip.ts`: C05 has no pick/pin API → reads the Herds SoA (public fields) through
    `ctx.features.animals.herdsSys`; T5 hook `Herds.launchOne(i, v)` (launch is private). Pick = ray vs a sphere per
    animal; lift = launchOne (ragdoll row or rigid tumble for chickens / no free row); pin = the 14 Verlet particles'
    common velocity eased toward (target − centroid)·rate (+ host vel, gravity cancelled), spin = ω × r; fling = kick.
    Identity = slot + herd id. Thrown animals have no collider: `stepFlying` sweeps each step's path vs G.WORLD →
    D01 impact + bounce (fully charged into a building = punch through, no bounce).
  - `Uproot.ts`: scatter pine / round / palm. Beam on a trunk collider (ScatterColTag) → T3 hook
    `terrain.breakScatterInstance(cx, cz, t, i, …)` → our `scatterIntercept('pine'|'round'|'palm')` (armed only for that
    call) takes the break → instance gone → own dynamic body (trunk cylinder + crown ball, tagged debris/wood) drawn
    by one InstancedMesh per type (≤ 8, oldest recycled, meshes noOriginShift, matrices from the bodies).
    `damage.restored` (R) clears them (scatter regrows). Geometry = terrain's pure `scatterModels` builders.
  - Heavy props (signs, lamps, city trees): T5 hook `props.topple(item, dir, speed)` (Props → PropPhysics.toppleItem)
    then the normal body grab. Only colliders whose tag data has a `prop` key (isPropTag) are toppled.
  - Commands: `grab cow|sheep|pig|horse|chicken|animal|tree|sign`, `gravitygun farm` (+ god item "8 cows").

- **P05 helicopters** `src/features/heli/` (feature `heli`, postVehicle; camera = second feature `helicam`, postCamera
  order −2; `ctx.features.heli` = HeliApi in `types.ts`; mode `'heli'` augmented there; events `heli.crash |
  bladeStrike | spinOut | partLost`). Mantis AH-6 / Atlas CH-9 / Skyline 4.
  - `models.ts`: GeoBuilder + superellipse `loft()` / `slabYZ` / `slabXZ` / `sphere`; ONE mesh per heli on the shared
    plane program (`createPlaneMaterials`): rotors / tail rotor / chin turret (+ barrel = composed yaw·pitch axis-angle)
    / searchlight / camera ball / Atlas ramp are plane-shader SURFACES (`SURF`), blades = VAR.blades (hidden by
    uFlags.w under the blur disc or when shed), shed stubs VAR.damaged(1), tail rotor VAR.intact(2), boom VAR.intact(3)
    (stub damaged(3)). HeliModel carries colliders (≤ 8 cuboids per part), mounts (X01), eye, door, boomCut, inertia.
  - `visual.ts`: per-instance plane materials + rotor blur discs (one shared ShaderMaterial program, `discMaterial()`
    warmed) + planes' glow program (nav / strobe / beacon / landing) + Skyline "SKYLINE NEWS 4" canvas decal.
  - `Heli.ts`: one dynamic body (setAdditionalMassProperties, density-0 colliders tagged kind 'misc' data {heli, part},
    groups PLAYER when flown / PLANE otherwise). Arcade model per fixed step (spec formula lift, PD attitude ζ 0.8 ω 4.2,
    yaw-rate pedals, heading follows the flight path > 15 m/s, drag from the top speed, an arcade push along the stick
    `cyclicAccel` 9, dash). Assist: vertical-speed controller → collective (hold after 1 s), drift cancel (tilt + push),
    landing flare (sink ≤ 1.2 + 0.55·agl). Ground = a WORLD|PARKED|PLANE ray every 2nd step + waterAt. D01 destructible
    (hp ∞, onHit → part by collider handle else nearest box; blasts spread to rotor / tail). Parts: tail → spin-out,
    engine → autorotation (rpm ODE + assist flare), rotor → shed, cabin → explode. Blade strike = 8 rays per rotor per
    step (STRIKE_GROUPS without NPC / DEBRIS). Crash rules in post() (Δv > 18, touchdown > 6, dunk), armed after 0.6 s.
  - `Blades.ts`: 8 pooled blade bodies (DEBRIS, no PLAYER/PLANE) + 1 InstancedMesh; 2 rays per blade per step for 2 s →
    D01 impact (sliceDamage 320) + `npcs.ragdollHit` every 3rd step.
  - `HeliSystem.ts`: playables (`heli.<type>`), others (parked 'none' / pilotless 'hover' / wrecks, cap `maxOthers` 4;
    helipad helis `pad` not counted), boarding (foot: context FLY IT + T7 hook in footPlayable.interact; car: PlaneSystem
    `heliBoard` = HELI_BOARD candidate like SHIP_BOARD), X01 host 'heli' (+ `atgm` def in defs.ts, prefer heliGun) +
    target source 'helis', downwash (dust / spraySheet ring + applyRadialImpulse PROP|DEBRIS + ragdollHit when very
    low), sound (one rotor voice), HUD, Atlas cargo (ALT with the ramp down: fleet car / god.crate / god.crate-tnt),
    helipads (home CityData + `airports.loaded` remote, ABSOLUTE), heli→heli swap removes the airframe just left,
    leaving in the air = the next controllable starts under the skids.
  - `NewsCam.ts` (the surprise): Skyline G → gimbal camera locked on the crosshair hit (bodies tracked live) else the
    latest news within 5 km, slow zoom, DOM broadcast (LIVE bug, lower third, ticker fed by skytraffic.down /
    planeExplosion / damage.destroyed / blast huge+ / heli.crash / collapse.fall with registry place names, rate
    limited). `Searchlight.ts`: additive cone + ground pool, X01 hitscan 15 Hz, night only (`searchlight on` forces).
  - Commands `heli …`, `collective`, `cyclic`, `yaw` (override: planes fall back to `hold yaw`), `hover`, `dash`,
    `tailrotor off [boom]`, `rotor strike`, `ramp`, `cargo [n]` (alias airdrop; `drop` is neon's), `newscam on|off
    [last|<place>]`, `searchlight`; agent state `heli` (incl. `log` for the acceptance numbers); Codex P05; god World →
    Helicopters + Chaos → Helicopters; fragment `public/endpoint/features/P05.md`.

- **Draw audit (T1 ask, Z03)**: an INTACT plane (no break, every part on the root and visible) draws as ONE mesh at
  every LOD (`PlaneTemplate.mergedLods[0..2]`, root space, built next to the old LOD-2 merge; mesh name stays
  'plane-lod2' for S02 FarPlanes) = 1 main + 1 shadow draw (jumbo was ~28 + 24). Parts take over on showBreak, a
  re-parented part or a hidden part (checked in `visual.update` while merged). Instruments / prop disc / interiors /
  glows / flames stay separate meshes. Sky impostors: ONE `THREE.BatchedMesh` (a geometry per type, cap hidden
  instances each) = 1 multi-draw call; gear + true distance per instance in a float DataTexture
  (`IMPOSTOR_UNIFORMS.uImpGd`, read under USE_BATCHING by instance id). Without WEBGL_multi_draw three would draw it
  per instance, so there the old InstancedMesh per type stays. "share me" on `plane: per-plane uniforms` materials is
  by design (per-plane uniform arrays; one program for all).
- **Z05 graveyard (T1 ask)**: breakup wreck pieces on land become `ctx.physicsBudget` graveyard rubble (owner
  'breakup'). `Breakup.freeze(rt, a, gy)`: a cold piece on land (`onLand`: not entered water / above it) is buried at
  once (`buryNow` → `pb.bury(a.group)` → `dropBuried`: removed flag + group off; postStep removes body + asm); burning
  ones freeze Fixed as before and the far sweep buries them once the fire is out. Near cold resting pieces get
  `pb.track(body, { priority 7, mesh: group, bury, onRemove: dropBuried })` (budget buries after 4 s asleep 60 m+
  away). `Assembly.budget / buried / noBury` (noBury = bury found no visible mesh, never retried). At sea the sinking
  removal is unchanged. `'physicsBudget.cleanup'` (owner null|'breakup') removes every free piece + retired fires.
  removeAsm skips removeBody when the budget already removed the body. Ships (`Ships.buryBeached`): a free hull
  grounded > 0.15, < 1.5 m/s, not under, is buried (lights off, LOD 1, owner 'ships') instead of the far / free-cap
  removal; its visual is never pooled again (graveyard keeps its per-ship material + cap geometries). Cleanup event
  removes free 'wreck' records (not driven / held / the player's).

- **P06 BOMBER RUNS** (feature `src/features/bomber/`, slot postVehicle order 3, `ctx.features.bomber` = { run (X05
  Carpet's duck type: X05 carpet = the bomber now), call(RunOpts ABSOLUTE A→B), cancel, camOn }).
  - Plane type `'bomber'` = `AiPlaneTypeId` / `AI_PLANE_TYPES` (types.ts; NOT in ALL_PLANE_TYPES: never parked, never
    in pickers), `EVERY_PLANE_TYPE` = flyable + AI (PlaneFactory warmup builds it). Every `Record<PlaneTypeId,…>` has a
    `bomber` key (incl. marked hooks in Agent.ts, planePlayable.ts, FlightHud.ts, hero-planes/Carry.ts typeKey →
    airliner). SKY_TYPES includes it (impostor from the horizon; random traffic never picks it: MIX). Design
    `bomberDesign()` (designs.ts: high swept wing via wing.y, 4 wing fans, glazed nose rects, `Design.bay`), bay doors
    = `buildBayDoor` (jetparts.ts) on fuselageCenter, SurfRole `'bay'`, `setControls({ bay })`, a dark well rect under
    them. Atlas: no free region → fin maps to the white strip (y 2..20). CONFIG.planes.bomber (+ `bay` block),
    lodDistance / breakup.maxBodies / audio.plane keys. Offline template check: `.smoke/t7bomber` (rolldown, node).
  - PlaneSystem: `recOf(type)` creates AI records lazily (out of the scene); `placeParked` of an AI type removes it from
    the scene; parked loops / board candidates skip out-of-scene records; respawn of an AI type = air start;
    `bayDoors` (0..1) passed to setControls. TrackedPlane `bayOpen` → partDamage ×bayHitMul on fuselageCenter.
  - AirTraffic `kinematicStep(p, body, turn, alt, speed, dt, climbMax, bankExtra)` (exported). `route.ts`: `RouteCtrl`
    (ABSOLUTE waypoints, cross-track correction, onWaypoint, altAdd) + `SlotFollower` (escort slots) for
    skyTraffic.control — reusable by P08 / Y11.
  - `BomberRun.ts`: geometry / height / bombs (fall = X01 dropped integrator at 60 Hz, drag incl., cached per 5 m),
    releases in the bomber's ctrl step at the exact along-line release point, ghost (analytic) bomber without sky
    traffic, FULL BAY (fx.blast 2× explosionRadius + rings of bomb250 blasts via a pending queue), escorts (Vipers),
    event `bomber.run`. `Dud.ts` (merged mesh + lamp, ticking beeps, DUD_BLAST). `BomberCam.ts` (approach → bay → walk
    → after → dud; crash shot). `Become.ts`: X01 def `bombBay` (hosts plane, custom fire, alt 'detonate' + onAlt =
    doors), phone r1 BAY; P03 sight/CCIP shows for host 'plane' + bombBay (JetWeapons hook).
  - Decisions: spawn 5 km before the release start (spec 12 km = 60 s inbound vs its own "≈ 25 s"); bomb impulse
    30 000 (spec 40 000 = Δv 57); "here" / me / x z = line START, a place = line CENTRED on it.

- **S09 live SAM sites (T5 ask)** `src/missiles/SamSites.ts` (MissileSystem field `sam`, ticked in update): IMissiles
  `addSite?({ id, pos ABSOLUTE, kind duo|quad|octo, hostileWhen?, armedWhen?, name?, onLaunch? })` / `removeSite?(id)`
  (`SamSiteInput` in contracts.ts). 2 Hz: sites within activeR 9 km of the focus fire at you (hostileWhen, ≤ 3 in flight,
  gap 4 s) else the nearest real sky plane ≥ 20 m above within 6 km (one SAM per plane, re-engage 20 s, gap 7 s).
  Rounds = tubes, one reloads every 18 s. A SAM = X01 homing projectile def 'sam' (hosts [], registered lazily, team
  'bases', `seek.heat` → P03 flares divert it, MISSILE INBOUND sees it), `projectile.flight` pop-up (popS) + pitch-over
  (turnS) then guidance. Event `missiles.sam`, toast + vibrate on a launch at you. `CONFIG.missiles.sam`. Command
  `sam [here [calm] | off]`, agent state `sam`, fragment `public/endpoint/features/S09-sam.md`. T5 wires Base.ts.

- **P07 more aircraft** (feature `src/features/aircraft/`, slot postVehicle order 4 + helper `aircraftcam` postCamera
  order −2 for the airship / paraglider cameras; `ctx.features.aircraft` = { cargoFlying, cargoCommand }).
  - Plane types `ExtraPlaneTypeId` 'cargo' | 'seaplane' | 'flyingboat' | 'glider' (`EXTRA_PLANE_TYPES`,
    `SPECIAL_PLANE_TYPES` = AI + extras, `isSpecialPlane` in plane/types.ts: never parked, recOf builds on demand). Every
    `Record<PlaneTypeId,…>` got keys (Agent.ts, FlightHud, planePlayable, Carry.ts = marked T7 hooks; AirTraffic,
    SkyFlights incl. SKY_TYPES / TYPE_IDX 8–11, SkyFlyover, partDamage, atlas). Packhorse = 4 % of the traffic MIX.
  - Designs (models/designs.ts): cargoDesign (high wing, T-tail, 4 wing props with `PropDef.nacelle`, `ramp`),
    seaplaneDesign = `scaleDesign(propDesign(), 1.36)` + float pontoons (`custom` geometry on gearL/R, gearL2/R2 = steerable
    front float wheels), flyingboatDesign (hull, gull wing, 8 props, tip floats on V pylons = `custom` on wingL3/R3,
    2 porthole rows via `win`), gliderDesign (`engines: []`, `noCabin`). New Design fields: `custom`, `ramp`, `floats`,
    `noCabin`; pieces in `models/p07parts.ts` (buildPontoon = loftFuselage on a pontoon profile, buildRamp = SurfRole
    'ramp' hinged at its front, axis −X, buildPropNacelle). template: `propPlane` = nose prop only; prop engines ≥ 5 use
    variant 0 (no torn variant: VAR encodes 4 engines), `buildPropeller(…, engine, bladesVar)`; wingCam fallback for
    non-fan types; template.floats / rampExit → visual.floats / rampExit. setControls `ramp`.
  - PlaneSystem: `rampOpen/rampTarget` (cfg.ramp: openS, dragK × cd0), glider `airbrakeCd × (1 − throttle)`,
    **FloatGear** (`src/plane/FloatGear.ts`, cfg.float: sag/humpG/planeG/planeKmh/latK/rudder/landVs/zeta): sample()
    before model.step, apply() after (FlightModel.step resets forces); onGround = wheels || floats wet;
    `classifyWaterTouchdown` (< landVs, bank < 15° = landing + `planes.splashdown` event, else breakup.crash waterCrash
    and floats off); `TrackedPlane.floating` makes Breakup skip waterStep for the intact body; spray sheets in update;
    `onWater` getter. **liftAt hook** (set by the feature, glider only): the air mass carries the plane up via
    setTranslation(+w·dt) after the step (assists unaffected), `airLift` added to state.verticalSpeed.
  - Feature: `Cargo.ts` (X01 def `cargoBay`, hosts plane: ALT ramp / FIRE drop / onCycle kind / counter; r1 RAMP r2 DROP
    r3 CARGO; cars = fleet.spawn ai none + tumble, crates = god.crate(-tnt), barrels = explosives.barrel, cows = herds
    adapter TODO(C05) (asked T5 for spawnLoose); ≤ 12 live (6 low: the drop waits), ≤ 50 kept, landing = D01 impact
    ∝ ½mv² + dust; physicsBudget.cleanup clears). `WaterFx.ts` (splashdown beat, Leviathan 8-engine chain via fx.blast).
    `Thermals.ts` (1 km cells seeded ABSOLUTE, ridge lift from env.wind, 1-draw Points dust columns, synth vario).
    Thermal autopilot = P02's `planes.autopilot` AutopilotFn (speed 999 → throttle 1 = airbrakes in).
    `Airship.ts` + `AirshipModel.ts` (mode 'airship', playable `aircraft.airship`, group Other): intact = 1 merged mesh,
    first burn splits into 8 cell meshes + gondola; frame mesh (vertex colours per cell range) glows; buoyancy per cell
    (gas × W/8 at each cell, COM 4.5 m below: pendulum), ballast / vent / altitude hold, attitude controllers scaled by
    gas left; D01 'vehicle' with 8 parts; hot hit = ignite → spread 0.75 s, peel 1.2 s, gas gone 3 s; crush = D01 impact
    per cell when the burning frame comes down; storm magnet via `features.stormstrike.strike`; ambient pilotless one
    per 20 km cell (cruise 0.3). `Paraglider.ts` (mode 'paraglider', playable `aircraft.paraglider`): kinematic polar,
    CPU-deformed canopy (brakes), LineSegments, C01 pilot (clip 'sit', aimArm to the toggles), context button 🪂 on foot
    at a 20 m drop. `Chase.ts` = shared chase cam (originShift-safe; rig 'orbit' = slow circle).
  - Commands: `fly cargo|seaplane|flyingboat|glider …` (TYPE_ALIAS hook), `cargo …` / `ramp …` (the heli's own verbs
    delegate while the Packhorse flies; stunts routes `ramp open` → heliramp), `unload [n|all]` (`drop` is neon's),
    `thermal circle|go|off|info` (alias soar), `airship …`, `damage cellN amount [fire]` (marked T7 hook in
    damage/agent.ts → `airship damage`), `paraglide` (alias paraglider). Spawn `aircraft.<type>` (adopt, pilotless),
    `aircraft.airship`. Agent state `aircraft`. Codex P07. Fragment P07.md.
  - Decisions: amphibious float wheels (floats roll on land, the spec's skids would block land take-offs); Leviathan hump
    0.22 g (the spec's 0.3 g > its 8 × 90 kN thrust); dropped items stay after reset / Become (only cleanup / > 50 remove
    them); the paraglider is kinematic (no Rapier body), launch via a context button (F is core interact on foot);
    the airship's lightning magnet is our own timer calling E03 (no target-weight API in E03).
- **P08 AI DOGFIGHTS** (feature `src/features/dogfight/`, slot postVehicle order 8, `ctx.features.dogfight` =
  { start(ax, az, size?, agl?), end, active, line, camOn }). `src/missiles/Dogfight.ts` = the fight (rosters, X01 hosts
  kind 'ai' team red/blue on P01 hardpoints, own WeaponTarget per jet `sky:<id>` with skyId, guns = ballistic rounds via
  `fireFrom(host, cannonXX, {dir})` at rate/3 with skill spread, `aam` at the target, AI flares = jetweapons.flares.eject
  + own 75 % divert of pool homing projectiles whose target.skyId is the jet, stray log = tracked pool slots whose
  target key changed and that died < 60 m from the new one, last stand 25 % ram (hit applied in update via `ramDue`,
  never inside AirTraffic's fixed loop) else C08 `features.reactions.ejectSky(id)`, end rules, pins every 5 s).
  `src/missiles/dogfightAI.ts` = pure `decide()` (10 Hz) + `flyStep()` (own kinematic jet: g-limited turn of the velocity
  vector, ±45°, energy, 150 m floor with 4 s look-ahead; NOT P06's kinematicStep: its pitch clamp is ±17°).
  - Attribution: `planes.partDamage` now carries `ref` = the D01 sourceRef (the X01 WeaponHost that fired; partDamage.ts
    `curRef` around onHit). Fallback: the last fighter that shot at it within 15 s (missile warheads may come via
    MissileSystem.strike without a ref). The player joins the OTHER side on the first hit with `ref.team === 'player'`.
  - `DogfightCam.ts`: CameraOverride; chase pair score closure × (1 − off/90) × near bonus, eye rides the attacker exactly
    (only the LOS dir is smoothed), kill / stand shots, 'wide' fallback; `retakeAt` 9 s after 'replaced'. V = capture-phase
    keydown listener while the cam rolls (V is a core key: can't registerAction it); NEXT PAIR = context slot button.
  - Commands `dogfight …` (alias dogfights), god Chaos → Dogfights (choice size, side, cam toggle, end), spawnable
    `dogfight`, F06 chaos event `dogfight` (minLevel 2), Codex P08, agent state `dogfight`, fragment P08.md, join panel
    (DOM `.df-join`, inline styles, 14 s).

- **X08 WEIRD WEAPONS** (feature `src/features/weirdweapons/`, slot postCamera order 10 = after X01 / X07,
  `ctx.features.weirdweapons` = WeirdWeapons). Five X01 defs (category 'weird', `custom` handlers, mag 999, sound 'none':
  own synth `Sound.ts`), registered in init() only when their dependency exists (C03 ragdolls, V01 fleet, C05 spawnLoose).
  - `Launcher.ts`: ragdoll cannon (`ragdolls.launch`, source 'other' = capBlast 120; ALT charge timed by us:
    `altHoldT` 0–1.5 s → 30–90 m/s, X01 alt 'charge' fires on release; tap = 60), car launcher (`FleetSystem.randomDef`
    + `spawn(id, pose, { ai:'none', velocity })`, angvel tumble, CCD; 1 Hz gate in `fireCar` until FIRE held 1 s, the
    def's rate 5 does the auto), cow catapult (`animals.spawnLoose('cow')`, herd ids FIFO → removeHerd). Spawn point =
    muzzle + dir·(gap + half + host half by kind) (+1.2 m up on vehicles; no no-collide window). Thrown cars: speed drop
    > impactDv → D01 'impact' apply ½mΔv²/3500 at the nose (`weirdweapons.car`); cows swept vs G.WORLD each step.
    `trackDrop(body)` = the same tracking for bodies a popped bubble drops. `cine()` = slow-mo hold
    'weirdweapons.cine' 0.3 for 0.55 s real on a ≥ 1500 dp hit within 90 m (not agent / filming), ≥ 5 s apart.
  - `Bubbles.ts`: SoA (24), one InstancedMesh (thin-film ShaderMaterial, noOriginShift, warmed), wrap = gravity scale
    floatGravity −0.45 (spec −0.25 only rises 1.6 m/s: decision) + damping 1.5 + bob impulse, pop on dv > popDv,
    8 s, `weaponHit` / `damage.hit` near it (not our own sources). People: `ragdolls.pin` of the pelvis on a rising
    target; walking NPCs knocked (`ragdollHit`) then found by `ragdolls.nearest` (ST_SEEK). Animals: X07's AnimalGrip
    (lift + pin). Ball query uses one bound visitor (no closure per query).
  - `SizeRay.ts`: zap = beam 0.6 s then apply. Fleet → `FleetVehicle.editorRescale` (≤ 10×, V01 clamp; mass is V01's
    def.mass·s³, NOT capped at 400 t), animals → `Herds.scl[i]` (giants ≥ 2.5× tracked: 10 Hz landing / tumble crush +
    walking stomp D01 applies), people → T7 hook `ragdolls.rescale(id, s)` in C03 system.ts (ACTIVE bodies only).
    Own vehicle → toast. ALT edge toggles grow/shrink (X01 alt 'none'); new X01 `WeaponDef.altText`
    (phone ALT label + chip "ALT = …", Weapons.syncButtons / Hud.altChip).
  - `models.ts`: one merged vc.glossy mesh per weapon at the 'pod' mount looking at `w.aimPoint` (×2.2 on cars/trucks,
    ×3 ship), recoil kick. Commands `bubble …`, `size …` (alias resize), `weird setup|farm|clear|info` (x08); Codex X08;
    god Weapons → Weird weapons; fragment X08.md. Never seen in a browser (build-don't-test, no smoke run).
  - **X08-c sky planes**: `AirTraffic.rescale(p, s)` (intact only; s clamped so mass = visual.mass·s³ ∈ 50 kg–400 t →
    a jumbo can barely grow, a prop ~7×): removes + rebuilds part cuboids (h, centre × s), additional mass × s³,
    inertia × s⁵, CCD below 0.5, root scale, `breakup.track()` again (fresh rt + PartDamage), pinned 180 s (a demotion
    to data forgets the size; pooled visuals reset to 1 in spawnAt / remove). LOD distance ÷ scale. Breakup:
    `getStructure(visual)` caches per visual AND root scale (`Structure.scale`; lengths × s, areas × s², mass / fuel /
    volume × s³, joints × s); wreck piece groups get the scale; `trail()` divides fire offsets (body units) by the
    target's scale (fx attaches in the object frame). PartDamage HP × s² (0.05–25), D01 radius × s. SizeRay: kind
    'plane' (z.sky id), aim ray falls back to a 3 km PLANE-only cast (`WW.planeRange`) when nothing is within 150 m;
    commands `size grow|shrink plane [times n]` (nearest real one), `size #id s` (absolute).
- **Y01 SKYSHOT CANNON** `src/features/carcannon/` (feature `carcannon`, slot postVehicle, `ctx.features.carcannon` =
  CarCannon; helper feature `carcannon-cam` (postCamera, no ids) calls `cameraRig.lateUpdate` while CANNON CAM rides).
  - `Cannon.ts`: model = 5 meshes (base / turntable yaw / barrel under a trunnion pivot (pitch) + recoil slide / breech
    door / beacon), vc.glossy merged geometry SHARED by every cannon (refcounted), 2 parentless static colliders (pad
    cylinder, ramp slab). Frame: group at the turntable centre rotated by restYaw (+Z = rest barrel dir, ramp climbs from
    −Z into the breech at restPitch 8°). Helpers boreAt / breechSeat / mouthAtRest / rampFoot / operatorPad (LOCAL).
  - Fixed cannons built in init (or the first update once `world.data` exists): biggest 'park' wander area (rest yaw →
    concert stage), airport = runway[0] middle + width/2 + 95 m on the side away from the terminal (clamped to bounds).
    Places via a `registerPlace` provider (`skyshot-park|airport`, at the ramp foot). Spawnable `carcannon.skyshot`
    (Machines, slope < 8°, max 3).
  - `CarCannon.ts` state machine per operation: pick (U02 `map.pickPoint`) → manual (cancelled pick: steer/throttle or
    moveX/moveY swing + range, DOM ladder) → aim (yaw 25°/s, pitch 12°/s) → ready → count (3-2-1, game time) → salvo /
    flight. Player held by a per-fixed-step PIN (gravityScale 0, setTranslation/Rotation, zero vel) in the breech (ammo
    me) or on the operator pad (other ammo); walker via `placeAt`. Drive-in = car within 4 m of the rest breech mouth;
    F in car mode through the `ctx.carInteract` chain; LOAD/EXIT context button (car + foot). Input = X01 controls
    LENT: new `Weapons.lend(lender | null, owner)` / `lendLabels()` keep weapon.fire / alt / wheel live + phone FIRE /
    ALT / WEAPON visible with our labels, the weapons hold fire and leave the presses (we read `ctx.input` in
    postVehicle, before X01). Hold FIRE through the countdown = salvo (6 random cars, jittered 60 m, each its own arc
    at the barrel's pitch).
  - `Shot.ts` (Shots): flights keep ABSOLUTE muzzle / target, LOCAL arc = abs − origin.offset per step. Trajectory
    keeper = VELOCITY servo (arc velocity + clamp((arc − pos)·2, 30 m/s)) — decision: the spec's ≤ 3 m/s² force can't
    beat ~100 m/s² of drag at 400 m/s. Impact = dv beyond gravity > 28 m/s after a step ('contact'), under
    `world.groundHeightAt` ('ground'), or t > T + 0.25 ('end'); logged in `cannon info` (miss m, paths). Ragdolls ride
    C03 `pin` toward the next arc point (limbs dangle); cows only get the launch velocity (no keeper, C05 has no API).
    Tanker = V03 `spawnAi('tanker', …, 0, false)` rig, both bodies carried, impact = `fv.explode()` (V03 tanker boom).
    Own MissileFx instance (ribbon restarted every 34 s: MAX_PTS ≈ 40 s), F15 `trackSupersonic` per flight.
    Impact: D01 'impact' apply (radius clamp(√E/400, 6, 40), dp E/15000 ≤ 6000) + `fx.blast` (damage false) + D04
    crater + dust / debris; then vehicle.explode / fleet explode.
  - Streaming: Z09 `prepare(target, 300 m)` at fire; `game.setFocusOverride(lead pos)` while CANNON CAM rides non-me
    ammo (and for you on foot); your car carries the focus itself. CannonCam = F03 override (aim → chase → apex side
    shot + `game.slowMo(0.3, 1.5)` → ground cam beside/past the target last 2 s → 3.5 s hold), `shift()` for the origin.
  - Commands `cannon park|airport|nearest|fire at …|target|ammo|arc|off|info` (aliases skyshot, carcannon),
    `cannoncam on|off`; god Chaos → Skyshot Cannon; Codex Y01; fragment Y01.md; agent state `carcannon`.

- **Y11 JUMBO FORMATION** (feature `src/features/formation/`, slot postVehicle order 4, `ctx.features.formation` =
  { call(FormationOpts ABSOLUTE), lead, cancel, camOn }). SHARED module for SH04 / Y14: `shapes.ts` (pure slot tables,
  slot = r right / u up / b back in the leader frame, slot 0 = leader) + `Follower.ts` (`followCtrl(leader, slot)` →
  `{ fn: SkyCtrl, slot (mutable), floorY, err }`, rotates the slot by the leader's FULL quat; `PoseHistory` = ABSOLUTE
  ring buffer for lagged leaders). NOT built: `followPlayer(slot)` (Y14's JOIN via planes.ramTarget) — Y14 adds it.
  - `JumboFormation.ts`: a VIRTUAL leader (ABSOLUTE state) stepped in the feature's fixedUpdate (postVehicle runs
    BEFORE missiles/AirTraffic, so followers read this step's pose); the leader jet is just slot 0's follower (shoot it,
    the formation flies on). Adopt 1 plane per ctx.tasks slice. Break `breakDist` out: aims topology-kept over
    max(60, tr), impact times leader first + gapS; `diveStep` (rate-limited turn, speed for the time) flags `due`, the
    crash runs in update (markHit + body vel × 0.12 + explodeTotal({maxBodies})). Budget: 4 Hz, the `full` nearest the
    camera get fullCap 12, others cheapCap 1 (written on `tracked.maxBodies` so physical crashes obey too). Domino:
    planeExplosion queued → wing damage (skyTraffic.damage) on members in reach; a member hit in formation explodes
    0.35–1 s later with p 0.65. LEAD IT = skyTraffic.board(slot-0-nearest member), slots re-centred on it, pose = your
    plane 0.6 s ago carried forward along its velocity; you crash → they dive on your crash point; you leave → 'leave'.
  - Breakup: `explodeTotal(plane, { maxBodies })` + `TrackedPlane.maxBodies` (Breakup.maxBodies honours it, min 1).
  - `FormationCam.ts`: head → cockpit (rear-centre jet) → side → impact (slow-mo first impact) → crane; flyby: pass lens.
  - No pad button for LEAD IT (SPECIAL1 is taken in car + plane modes = boot error): the context button covers pads.
- **Y14 SKY SHOWS** (feature `src/features/skyshow/`, slot postVehicle order 5, `ctx.features.skyshow` = { fiestas, shows };
  never seen in a browser except one boot smoke: no shader errors). Commands `fiesta …` (T3's farmland owns `balloons` /
  `balloon` = its balloon morning: a marked T7 hook in biome-farmland/index.ts hands the fiesta words over), `airshow …`,
  `pyro`; `watch airshow` = T7 hook in Agent.ts `watch`. Map action `skyshow.join` (plane card of a team member).
  - `balloons/Fiesta.ts`: fiestas in ABSOLUTE coords (no originShift handler), phases flat → inflating → ready → flying →
    landing → down → wreck (relaunch) / tethered (glow) / pierced / burning. Analytic hits each fixed step: player plane +
    every `skyTraffic.all()` plane = OBB (pose + dims) vs envelope spheres (specials 1–3, SPECIAL_SPHERES) + basket
    sphere; engine thrustPoint inside a sphere = ingest (`planes.explodeEngine` / `skyTraffic.damage(id, part, 70)`);
    breakup pieces (> 12 m/s, r from mass) and the hero (non car/plane modes) = spheres. Fiesta AABB broad phase.
    Fire spread every frame from burning ones (25 m, 2–4 s fuse); tanks = explosionEx 'secondary' + planeExplosion.
    3 hits in 0.6 s = holdTimeScale('skyshow', 0.4) 1.3 s real (cooldown 20 s). Crew = ctx.ragdolls.launch (cap 14 / 10 s).
    Fixed site (0, −2600) auto-created within 18 km (so it exists from boot near the city), dropped beyond 24 km.
  - `balloons/BalloonMesh.ts`: ONE InstancedMesh of envelopes (lathe 24 × 15, Lambert + onBeforeCompile: iState =
    inflate / deflate / glow / burn, iMisc = pattern / seed, iColA–C), 4 special InstancedMeshes (cow / whale / teapot /
    hotdog, vertex colours, `#define BSPECIAL`), baskets merged + instanced (vc.flat), flames = instanced billboards.
    No LOD1 (60 × 670 tris = 40k, within budget); no shadows (the morph would need a custom depth material).
  - `airshow/Program.ts` (pure): show frame x = u along the crowd line, y = h, z = w toward the crowd. Path (lines, arcs,
    polylines by arc length, extrapolated past both ends), `pathFrame` (up = accel + g ⊥ F: loops go inverted by
    themselves), manoeuvres = formation slots round a leader path (rigid, `rollAt` = barrel roll) or own paths (heart
    lobes from the parametric heart, bomb-burst rays, mirror / opposition pairs) + smoke windows + pyro cue.
  - `airshow/Team.ts`: members = skyTraffic adopt + pin + control; my fixedUpdate (before AirTraffic) evaluates every
    role's pose for the END of the step, the ctrl sets linvel = Δ/dt + rotation (slot error ≈ 0, `slotErr` in state).
    Between manoeuvres: 2-part Hermite connectors from the REAL states (reversal = wingover up + away from the crowd).
    A member hit/gone → escape connector (9 s out + up), then `rebuild` (roles = order among survivors) and re-form.
    JOIN: auto (behind the lead 3 s), chip, map action, `airshow join`; holdPlayer() writes the player's body linvel /
    rotation onto the left-wing slot (blend 2.5 s) after planes' model.step; pilotInput > 0.55 leaves.
  - `SmokeRibbons.ts`: one mesh, 20 ribbons × 256 (128 low) ABSOLUTE points, CPU camera-facing strips each frame.
  - Teleport "Air show (city beach)" (place `skyshow.airshow`) starts Sunburst Nine on `teleport.arrived`. Beach show
    centre (0, 640) ABSOLUTE, crowd north (S = (0, −1)).
  - **Y14-b** `sites.ts`: BIOME_FIESTAS (valley = alpine → savanna/jungle fallback, lowest flat 5×5 pick; violet glow
    24; giants = titans → candy/mushrooms, ×3, 16 balloons; neon = neon/neoncity/neontitan, palette `synth`, glow).
    `fiestaSite()` = terrain.findBiome (cached) + `pickField` (cached per site). Place provider (ids
    `skyshow.fiesta.<key>`, cached 4 s). index `biomeSites()` 1 Hz round robin (one findBiome per tick, maxKm dropKm+4),
    `Fiesta.site` key ('sunrise' = the fixed one; replaces `find(q => q.fixed)`), `goSite` / `ascendKey` (40 s) =
    dawn site lifts off on arrival. Commands `fiesta sites`, `fiesta go <key>`; god choice "Go to a biome fiesta".
  - `ShowSound.ts` (TODO(F11): T8 may take it over): synth on ctx.audio.ac (same trick as SkyFlyover): burner bed (sum
    of lit burners by distance, 20 Hz, fwump on sharp rises = the glow pulse), `Fiestas.sound` hook (ignite whoomph,
    wave cheer), balloonHit rip, per-team formation pass roar (tca < 0.9 s, < 260 / 170 m, `SCFG.sound`), crowds via
    `crowds2.cheer` / `npcStartled` events on airshowCue. Runs in uiUpdate (mutes the bed when not simulating).
  - Grandstand = C04 stadium crowd area (`Team.area`, removed in remove()).
  - Not built: `scripts/scenarios/y14.mjs` (user rule), show path tuning in a browser (never looked at: build-don't-test;
    the code read found nothing wrong), terrain floor for shows spawned over mountains (`airshow here` in the valley
    can fly the 300 m bomb-burst exits into peaks).

- **T7-N03 HIVEMIND** (feature `src/features/hivemind/`, slot postCamera order 11, `ctx.features.hivemind` = Hive; never
  seen in a browser: build-don't-test, no smoke run). X01 def `hive` (all hosts, fire 'semi' custom, alt **'beam'** =
  out of the FIRE+ALT chord, altText PAINT; onWheel / onCycle = mode; counter = icon + live drones).
  - `Swarm.ts`: SoA flock per hive (Float32 pos/vel/offsets/seeds, Uint8 state/group, Int16 target / slot), states DOCK FLY
    STAGE DIVE FORM LIFT LIFTGO INTER FALL SPENT HOME DUEL. Shared grid hash (4096 cells × 3 m, head/next tables, one
    swarm steps at a time), separation + alignment (≤ 14 neighbours). The SwarmWorld (Hive) gives casePos / hostVel /
    fwd: the Hive rewrites them per swarm (player frame, then each hostile's hunt point) and restores the player frame.
  - Attack = `Swarm.attack(targets, w, all)`: share by `HCFG.share`, targets with want 0 skipped (only FRESH painted
    targets get drones: `attackPainted(false, true)`), STAGE orbit then DIVE; building faces = `HiveTarget.face` (fc,
    normal, lateral, top/bottom): dive heights spread top → bottom over `frontS`. Planes: aim = `parts[oz]` (root-space,
    engines first) × root.matrixWorld; hit = `skyTraffic.damage(id, part, skyEnergy)` per drone.
  - Rays: own Hitscan instance (reused Ray), only DIVE drones within 100 m of their aim, every 2nd step, cap
    `raysPerStep`. `Hits.ts` coalesces per step (1.5 m, ∛n radius), ≤ 24 D01 applies, ≤ 2 F01 blasts (the rest pooled
    flashes in our sprite batch), 1 `fx.flash` per 0.12 s on the centroid.
  - Render: 2 draws (sprite batch premultiplied ONE/ONE_MINUS_SRC_ALPHA: LED additive + dark disc by day; near bodies
    InstancedMesh vc.flat ≤ 160). Positions extrapolated back by (1 − alpha)/60.
  - Keys 0 / 5 / 6 (`;` = T2 wrath, `'` = livefeeds: taken), pad recall = SPECIAL3 in mode 'car' only (taken in foot /
    hero / plane / heli / ship). Phone RECALL = context slot.
  - Hostiles: `hive hostile` / `war` / `city`; drones die on hitscan / beam `weaponFired` rays (perp < 1.6 m) and on any
    non-hivemind `damage.hit` blast radius. Escort intercepts X01 pool projectiles of non-player hosts (rocket / homing /
    ballistic…).
  - **N03-b**: S09 SAMs and P08 dogfight AAMs ARE X01 pool rounds (hosts team 'bases' / 'red' / 'blue'); MissileSystem's
    own `missiles` list is only the player's launcher shots at sky planes (never a threat). Escort: `targets[i].key ===
    'player'` = threat → range `interceptRangeThreat` 1.5 km, 6 drones, steals a non-threat slot when all 12 are busy;
    others only while closing on you. Swarm INTER: fuse = `interceptFuse` + round speed × dt × 1.2 (a 640 m/s SAM moved
    past the old 4 m test), lead = meet time d / (drone + round speed). Kill toast + `saves` / `intercepts` in info.
  - People lift: `startLift` tries `npcs.personRay`, then `ragdolls.rayHit`, then the body; `grabPeople` knocks everyone
    within `liftPeopleR` (hop 2.5 m/s), collects ≤ 6 C03 ids with 9 `ragdolls.nearest` probes (retries 12 steps while
    the bodies spawn), `stepPeople` pins each pelvis to a sway ring under the goal (`ragdolls.pin` rate 2.4, ≤ 34 m/s +
    host speed); `throwPeople` = `fling` (adds: carry velocity subtracted).
  - **N03-c (tuned on paper, still never seen)**: the old show (200 m shape, centre 150 m up, 260 m out) spanned
    +14°..+43° from a chase cam whose top edge is ≈ +22° (camera 6.3 m back / 1.7 up looking ~9° down): half off
    screen. `Hive.fitShow()` now frames every shape from its bounds (`formBounds`) + live FOV / aspect / pitch: on the
    horizontal view line, D = max(showAhead, width fit showFit, height between max(3°, frame bottom) and frame top −
    4° (≤ 35°)), bottom ≥ showClear 35 m over the ground (2 passes step back over hills), centred on the view line.
    Anchored shows (`over <place>`, spawnable) keep x/z, bottom 35 m over ground / roof. Auto shows re-frame in front
    of the camera on every new shape; leaving show mode forgets the placement. Text is 1.5 × wider. FORM drones get
    the spin velocity as feed-forward (the galaxy's rim lagged 15 m behind its slots), race out at ≤ formTransit 2.2 ×
    maxSpeed when > 40 m from the slot (~5 s to a 600 m show), sphere spins about the vertical (`showSpinAxis`).
    Lights: min size in CSS px (`lightMinPx` 4, live FOV) instead of 3.5 mrad (1–2 px on a phone). Murmuration
    anchor moved 24 m AHEAD + 13 up (was 14 behind = behind the chase camera, the flock was invisible while
    driving), blobPerSqrt 1.0. Still to do by eye some day: colours / day darkness disc, murmuration size.

- **T7-N02 HALCYON** (feature `src/features/halcyon/`, slot postVehicle order 13 + helper `halcyoncam` postCamera −2;
  `ctx.features.halcyon` = HalcyonApi; mode `'halcyon'` + events `halcyon.pod|fall|impact|hostile` in config.ts; never
  seen in a browser: the one smoke run timed out on its first screenshot, SwiftShader slow, no Halcyon code reached).
  - `model.ts`: Geo builder (non-indexed, flat, vertex colours; `hex()` = Z-prism), 5 hull SECTIONS (z ranges) merged
    into `intact` (2.4k tris) + per-section lights (MeshBasic emissive.neon); pod (2 ducts), fan, flak head, heli,
    crew, impostor (216 tris). Ship frame +Z bow, +X port, origin = COM, deck top y 8. Kit ≈ 60 ms cold (node), built
    in one ctx.tasks slice at init.
  - `Halcyon.ts`: one dynamic body (mass massT × massScale, priority Infinity in the budget), colliders member WORLD
    (walkers / wheels / rays stand on it) filtering out WORLD (passes through terrain + buildings: contact is our own
    keel-point check + WORLD rays down while falling / low). Tags `{ship:'halcyon:<id>', part}` → breakup treats it as
    a metal ship (SH05 shipImpact ignores unknown ids). Flight = lift min(want, Σspool × fanMax × W/6) at the COM +
    vertical drag (sinkAtFull), thrusters along the heading, attitude PD toward a TARGET set by dead pods (CFG.list
    8/25/40°, pitchPerPod) — not lift-at-pod torques (that version flips: pendulum too weak). Pod: hp, burning (< 55 %
    → spool down), lost (tear-off → Fall PodPiece), off (abandon timers). D01 'vehicle' with 8 parts (6 pods, island,
    hull), explosions × blastMul 6. AI: racetrack ABSOLUTE ends (4 km each way), hostile = broadside at 1.6 km, doom =
    fly there (doomStep in index.ts: within 900 m → abandon('doom')), fall guidance steers the impact onto the doom.
  - `Deck.ts`: deck items deck-local, slide past slideDeg (gravity in the deck frame), overboard = ballistic world
    object (jets → fx.blast medium at the ground). `DeckPilot`: trap = PlaneSystem.rideFrom when the plane is over the
    deck within rest + 2.5 m, sink < trapSink, |vrel| < trapRel; phases trap (28 m/s²) → stop (ship heaveTo) → taxi
    (3 s to the nearest bow CAT) → hook → stroke (catA to catV); launchFrom for F next to a parked jet (T7 hook in
    footPlayable.interact) and `catapult` (T7 hook in ships/mega/register.ts asks features.halcyon first).
  - `Fall.ts`: PodPiece (ballistic, trail, blast at the ground), split = 5 Sections with point velocities v + ω×r,
    KINEMATIC bodies integrated by us (gravity, bounce, μ = ploughMu slide, settle flat; island cartwheels), D01
    impact at the leading edge every 0.1 s (ploughR / ploughDp), gouge + dust, 5 staggered huge blasts, water = sink
    stern-up; rest 90 s → `physicsBudget.bury(group)`.
  - `Fighters.ts`: deck jets as adopted sky planes + control: launch stroke (setTranslation per step), escort orbit
    1.2 km / hostile lead pursuit + CANNON_OF guns via fireFrom. `System.ts`: kit / materials / 6 InstancedMeshes for
    every ship (pods, fans, flak, jets = Viper impostor geometry, helis, crew), impostor squashed inside camera.far
    (same trick as P04-b) with Lambert haze (emissive = fog colour), patrol (1, desktop high 2; 9–16 km out after 20 s),
    flak bursts (own pending list, D01 explosion), downwash < 500 m AGL, X01 host 'halcyon' (kind 'ship') + defs
    `halcyonFlak` (custom wall) / `halcyonBattery` (6-seeker salvo) registered on the first update, target source
    'halcyon' (each alive pod, kind 'plane'), playable `halcyon`, `jumpToEscort` (context button while falling).
  - Keys (mode halcyon): G scramble, H horn, 1 2 3 4 T V cut pods (5 / 6 / 0 are hivemind's in every mode), X =
    playable.explode = abandon (again = cut next), pad SPECIAL1/2, hold SPECIAL3. C cycles chase/bridge/deck/belly by
    watching cameraRig.mode change (ignored for 0.6 s after taking the helm).
  - Decisions: one missile sets a pod alight (blastMul 6, pod HP 2400); teleport / car / foot onto a moving deck =
    the ship stops dead (setLinvel 0) and holds station while you're aboard; sections are kinematic (dynamic 120 t
    boxes jam on static buildings); deck helis are visual, abandon spawns real P05 helis via their spawnables.
  - **N02-b polish**: P02 SHOOT DOWN takes external targets: `Intercept.sources` (InterceptSource get / list, NEGATIVE
    ids), `Intercept.target(id)` (sky plane or external, refreshed) + `lookOf(t)` (diamond / lens / pipper point) +
    `externals(out)`; `find()` stays sky-only (replay coSubject). `halcyon/Target.ts`: id −1000 − ship id, slot ref =
    ship-local (pod.x ± 70 outboard, pod.y + 32, stern − 40) so the sight line clears the pod behind (1/5, 2/6 share a
    line), pod = first healthy (kept while intercepted), hit = that pod burning / lost / falling → SPLASH. Command
    `shootdown halcyon`. Torn pods hitting the ground (Fall.podDown → throwBlades) throw 6 × 9 m blades through
    `ctx.features.heli.blades` (new optional HeliApi member; pool of 8 shared with helis; camera < 1.5 km). Crew → C03
    ragdolls (`ctx.ragdolls.launch`, look 'crew', owner none, lieTime ∞) via `Deck.ragdoll / blastCrew`: overboard,
    pod fire (70 m), strut blast (45 m), impact (everyone left, thrown forward); far from the camera the instanced
    figures go on. Night: `ImpLights.ts` Points child of each impostor (~70 dots, own ShaderMaterial per ship for the
    pod mask `uPod[6]`, System keeps a never-disposed warm copy), visible only when uNight > 0.1.
  - Tuning (by reading, never seen): attitude PD signs / list 8-25-40° / trap gates checked consistent; numbers left.
  - Follow-ups: cargo-ramp car boarding; see it in a browser (slot height vs the hull wake, blade size 9 m, dot px 3.2).
- **T7-N01 DREADNOUGHT** (feature `src/features/dreadnought/`, slot postVehicle order 2 = after `ships`; ids T7-N01;
  `ctx.features.dreadnought` = DreadApi { fleetSalvo, bombard, squadron, list }). Landed v905 (one smoke run: boots).
  - Ship types `dreadnought` (Tempest 270 m) + `cruiser` (Corsair 190 m) added to SH01 (types `WAR_TYPES` / `isWarship`,
    SHIP_SPECS / SHIP_DRIVE / HORN_HZ / ALIAS; designs `ships/models/designs/warships.ts` with `WAR_LAYOUT`: mounts in
    DESIGN space (ring centre on top of the barbette; magazine `magY`), flak tub points, torpedo mounts). Barbettes are
    parts `turretA..C` (kind misc); the rotating houses + barrels are NOT in the merged mesh: Dread.render draws them
    for every warship in 2 InstancedMeshes (LOD 2 keeps a crude static house in the design instead).
  - New ShipRec driver `'fleet'` (Ships.ts): SH02's manageAI leaves those hulls alone; `takeHelm(r, 'fleet')`.
  - `Dread.ts` DreadSystem: War per real warship (sync every frame from sys.recs), orders per battery (ABSOLUTE aim or
    live Tgt led by vel × tof; holdUntil = time on target; until extends by the reload left), turret train / elevate
    (far ships 4 Hz), ripple fire, recoil impulse at the turret (Δv share × physMass, free bodies only), muzzle fx +
    waterRing fan, impacts (fx.blast with a fireball budget per 0.3 s, rest = damage.apply + fx.explosion; water =
    waterImpact + nearMiss → ships.damage), direct hits (probe = OBB-ish test in root space + superAt part boxes; belt
    angle vs penetrateDeg; penetrating → ships.damage + blast + magazineCheck), magazine detonation (pending 0.4 s,
    blast huge + 3 explosionEx + mushroom plume + split + thrown turret drawn with the same instances + slow-mo hold
    'dreadnought.mag'), flak (proximity 32 m on sky planes → skyTraffic.damage random part 70), star shells
    (parachute, borrowLight), Corsair torpedoes (surface runners, 25 % split), ram split (shipImpact ≥ 300 MJ),
    loadout swap (setLoadout('ship', …) at a warship helm, restored on leaving).
  - `Ballistics.ts`: drag table per (speed, k) + secant refine against dy. k = 2e-5 (NOT the spec's 1.2e-4: that gives
    12.7 km max; 2e-5 gives 34 km at ~40°, ~85 s flights at max range, ~30–40 s at 15–18 km).
  - `Shells.ts`: Float32Array pool (stride 16), 1 instanced streak draw (instance colours), surface resampled only when
    low / every 300 m, W.hitscan near the camera, `probe` hook for ships / flak / star.
  - `RangeFinder.ts`: CameraOverride at the director (helm + (0, 9, −5)), own yaw/pitch from input lookX/Y + its own
    pointermove (RMB held without pointer lock), farRay march (skySurface, 1.8 % steps), mark ABSOLUTE (+ t: LMB uses it
    for 30 s), ellipse LineLoop, DOM `dn-rf fade-cine`. `Cams.ts`: ShellCam (ride → wide at tof − 3.2 s), TurretCam (G),
    WideCam. `Squadron.ts`: AI 4 Hz (leader crosses the T, followers keep station astern, shore look-ahead, spread
    3 × 0.7^n, flood 40 % away / 70 % scuttle via `ship scuttle`), bombard (findSea ring + peak check, 3×3 raster).
  - Controls: G turret cam (pad L3 HORN), V next target, **B fleet salvo** (pad BRAKE): Digit5/6/7 are taken in 'all'
    modes (hivemind / portals); phone SALVO is **r6** (r3 is SH02's BOOST without visible()). Commands dreadnought
    (alias tempest), dread, broadside, salvo fleet, squadron, bombard, battleline; place `dreadnought.battleline`
    (findSea from (0,0)); spawnables dreadnought.cruisers / dreadnought.battleline; god chaos/world items; Codex T7-N01.

- **B15 FLOATING ISLES** (moved from T3; def `src/terrain/biomes/defs/b15-isles.ts`, live feature `src/features/biome-isles/`
  = `isles`, slot postVehicle order 13, `ctx.features.isles` = IslesSystem). Pure layout `layout.ts` (imports only
  terrain/gen/noise: the def's height runs it in the workers): isle candidates per 700 m cell (R 30–300, top 200–1,500,
  kind 1 Chain Cathedral 12 chains / 2 inverted pyramid / 3 stone arch), `spireAt` (abyss needles, never under an isle).
  - Def height: THE EDGE keys off the def's own weight `g.w` (sstep around `ISLE.edgeW` 0.8 ± 0.008 ≈ 200 m wide drop:
    the biome blend itself is ~9 km wide), plateau = temperate × 0.25/0.7 capped, abyss −800 + spires. Seas/lakes/rivers 0.
  - Live: validity = `sampleBiome` weight ≥ 0.86 at the centre + 4 rim points (memo). N nearest (4/6/8) within 2.6 km get
    real meshes (`geo.ts buildIsle`: polar top grid + jagged underside + roots + roads/streams ribbons + cottages /
    chapel / arch / lighthouse ≥ 1,380 m) built in ctx.tasks; colliders = ONE kinematic body per near isle (trimesh of
    shell + buildings, chain capsules attached) within 1.6 km. Far isles = ONE instanced impostor mesh; trees / falls /
    links / iron rods / planks = one InstancedMesh each (`Inst`, rebuilt when dirty, all `noOriginShift`, LOCAL
    matrices rewritten on originShift). Cloud sea `cloudsea.ts` (disc at −150, +80 in fog, isle shadows).
  - Chains: links within 380 m of the camera, rods beyond; hp 6,000 (explosion / weaponHit / `impact` on the capsule tag
    `{isles:'chain'}` / planeImpact). ≥ half cut → `startDrift` (tilt toward the cut side, drift toward the neighbour,
    sink, remaining chains snap one by one), `contacts` 7.5 Hz → `collide` (explosion event, dust, debrisBurst, slow-mo
    0.3, grind sound, the hit isle comes loose: dominoes) → `sinkIsle` under the sea. Fates per isle key for the session.
  - Bridges: symmetric rule `neighbours()` (among the 2 nearest of either end, gap 25–450 m, Δtop ≤ 80); pads at ρ 0.86
    (inside the rim lip); kinematic body with cuboid planks; `breakBridge` → two kinematic halves swinging about the pads.
  - Kill: car / foot below −200 m in the isles → reset after 2.6 s; a puff + cloud crater when anything plunges.
  - Commands `isles status|go [car|air|jumbo|hero] [high|cathedral|pyramid|arch]|cut|bridge drop|restore` (NOT `isle`:
    islands owns that alias), `edge go [car|air|hero]`; `isles go car` primes the isle (sync mesh + collider, pinned 20 s).
  - **B15-b** (2026-12-17): cottages left the merged isle mesh → `IsleBuild.houses` (x, base y, z, half w/h/d, yaw, wall
    colour), instanced `walls` (ic.flat + instance colours) + `roofs` (vc.flat), one cuboid collider each on the isle
    body. Sliding: `Live.sl` (dx, dz, speed, friction, dy per tree-then-cottage, isle frame) stepped in `slide()` while
    drifting (gravity in the isle frame, tan(tilt) > mu, kinetic 0.6 mu; `jolt()` on collisions); over the rim → a
    faller (SoA `fall`, stride 19, LOCAL, shifted on originShift, ≤ 96) drawn into the same trees / walls / roofs Insts;
    `Fate.gone` keeps slid items gone for the session. `debris.ts` DebrisPool: ONE dynamic body per slot, parked
    disabled and re-used (links 20 cuboids, rocks 16 balls sized by slot), cleared on 'physicsBudget.cleanup'.
    `swifts.ts`: flocks × 14 birds (2/4/6 by quality, only with ≥ 2 near isles), ABSOLUTE legs between near isles
    (dip under rims, S-curve), wingbeat = instance x-scale; `scatter()` on every isles blast + `isles scatter`.
  - **B15 gap pass** (2026-12-17, queue re-run; never seen in a browser): `traffic.ts` IsleTraffic = the falling sky
    road. Rail graph = the isles' dirt roads (pad → centre, geo.ts ribbon wobble tapered to 0 at the pad) + decks:
    legs OUT / DECK / IN / TURN (quadratic Bézier at the centre, hairpin 9 m past it at a dead end). ≤ 16 cars
    (IC.trafficLow/Med/High 4/8/12, 1 bus), KINEMATIC rails (follow only same-direction cars → no deadlocks; wrecks +
    the player block), go DYNAMIC (setBodyType + physicsBudget.track onRemove) on impact tag `{isles:'car', c}`,
    player proximity at > 4 m/s, weaponHit ≤ 3 m, blasts (kick), isle drift, bridge break (slow-mo 0.35 × 1.8 s +
    toast when near). Below sea − 30 → `carPuff` (splash + dust + whump). Spawns only on `routable` bridges (deck
    body + both isle bodies), all at once after 6 s without rail cars, else out of the frustum / > 480 m.
    `isles bridge drop` fills the bridge with 4 cars and breaks it 2.5 s later (`now` skips). `isles traffic
    [fill n|on|off]`. `isleGraph()` = R01's hook. Marked hooks: islands `isle cut|snap|bridge …` → `isles …`,
    bridges (S08) `bridge drop|break|blow` → `isles bridge drop` while `features.isles.here > 0.5`.
- **F17 FLY THROUGH CLOUDS** (moved from T3; env module): `Clouds.ts` storm-cell slots FIRST in the instance buffer
  (2 × 110 zero-scale puffs, cloud height > 1.5 km = `vCell`), `aCarve` per-instance carve (tunnels, 64 max, heal 60 s),
  `uHoles[16]` blast holes (LOCAL, `shift()` on originShift), `uCloudFlash`, `probe()` (inside / near / h / cell; carve +
  holes counted). `cloudFlight.ts` = wisps (1 instanced draw, 80/50/0), turbulence on `planes.currentTracked.body`,
  tunnel on exit > 50 m/s, auto storm cells (stormEffective > 0.5), flashes, blast holes, `cloud` events.
  `CloudDeck.ts` = the sea of clouds (1,050–1,300 m, mode auto ≥ 0.85 cover / on / off, wake 8 points, 8 holes, ring
  hole + Wilson sphere for nukes). Env: `uDeckHide` fades the dome's deck above it; shaded whiteout; droplets 0.7.
  `env.insideStormCell(p)` = E03's hook. Commands `clouds …` in `src/features/clouds/`.
  F17 queue re-run (2026-12-17): the [ ] F17 line was a duplicate of the IN reassignment task (already landed v933);
  gap pass only: probe near shell = clamp(speed × 1.6, 120, 420) m (wisps ≥ 1.3 s before entry), turbulence on the
  heli (`features.heli.active.body`) and the flying hero (`hero.state.velocity.y`, not knock(): it tumbles + drops the
  autopilot), hail rattle synth inside cells (`CloudFlight.hail`, one looped click buffer, lazy). F16 / F18 / B15 queue
  lines are the same duplicates (landed v923–v961): mark them done with a gap pass, don't rebuild.
- **F16 SKY SPECTACLE** (moved from T3; env module `src/world/env/spectacle/`): SKY_UNIFORMS uAurora/uAuroraStorm/
  uAuroraDetail, uEclipse/uEclipseDir/uCorona/uDiamond/uEclipseSweep, uMoonTint, uRays, uComet/uCometDir/uCometTail.
  GLSL in shaders.ts (`ovAurora` rewritten = W07's weight OR F16's, `ovComet`, `ovRays`, sweep in skyExtras) + Sky.ts
  (eclipse occlusion, corona, prominences, diamond bead, moon tint). Presets `eclipse` / `lunarEclipse` / `auroraStorm`
  (pushed with handles). `Meteors.ts` (24 GPU-animated streaks, attributes written at spawn only), `Rainbow.ts`
  (camera-centred sphere, premultiplied blend), god rays = BloomPost `setRays` pass (High) / sky fan (Medium).
  Commands in `src/features/spectacle/`: aurora, shootingstars (+ `meteors intense|sky …` = T7 hook in T4's meteors
  commands), skyeclipse (+ `eclipse solar|lunar|stop` = T7 hook in T2's timeweather `eclipse`), rainbow, godrays, comet.
  F16 queue re-run (2026-12-17, duplicate line) gap pass: Rainbow sphere radius 0.5·far → 150 m as `full` → 1 (the
  circle closes over the land from the air, your own plane still in front); `Spectacle.auroraNow` + a T7 hook in
  Environment.envNeedsRefresh (PMREM every 4 s while aurora > 0.3, not Low: lakes' reflections follow the curtains);
  `npcStartled {scream: false}` at the camera (AGL < 60 m) on totality / a bolide (the crowd calls out).
- **F18 BIOLUMINESCENT SEAS** (moved from T3; env `src/world/env/biolum.ts`): R8 field 256² / 1,024 m (Low 128² / 768)
  recentred in 64 m steps, decay τ 4 s, stamps (wakes, waterEntry, planeImpact water, surface explosions → rings,
  `waterDisturb` event), droplets + fish (1 draw each, GPU-animated), leviathan SDF in the ocean shader. Ocean FRAG
  `bioEmission` added after envHaze. F18-b: `src/world/env/biolumWater.ts` `patchBiolumWater(shader, foam, caps)` =
  the same emission (own uniform names, no leviathan) hooked into T3's lake + river materials (src/terrain/material.ts,
  2 marked lines, injected before `<aomap_fragment>`). CONFIG.env.ocean.biolum default now 1 (auto: 35 % of 8 km cells in rings 1–3 +
  Neon lakes). Commands `biolum …` in `src/features/biolum/`.
  F18 queue re-run (2026-12-17, duplicate line): gap pass only: `lightning` on water (|y − level| < 3) → 80 m ring
  (25 m/s × 3.2 s) + droplets; D01 `damage.hit` surface 'water' → stamp r = clamp(radius, 2, 30) (+ ring when ≥ 8 m).

- **T7-N06 GYRE gunship** (feature `src/features/gyre/`, slot postCamera order −1 = before X01 so X01's aim sees our camera;
  `ctx.features.gyre` = GyreSystem / GyreApi in `types.ts`; mode `'gyre'` augmented there; events `gyre.fired`, `gyre.fall`).
  - Plane type `'gyre'` = ExtraPlaneTypeId (EXTRA_PLANE_TYPES; aircraft/index.ts skips it in its `plane.<t>` loop: the
    playable is `gyre`, mode 'gyre'). Every `Record<PlaneTypeId,…>` got a gyre key (same marked hook lines as P07).
    `gyreDesign()` = `scaleDesign(cargoDesign(), 1.2)` + custom radome / sensor ball / 3 gun barrels; `GYRE_PORTS` /
    `GYRE_TURRET` exported from designs.ts (DESIGN space; root = design − com, com = design eye − visual.cockpitEye).
  - `Gunship.ts`: one gunship (player or AI) = `skyTraffic.adopt` + `skyTraffic.control` kinematic circle (yaw = the
    orbit parameter, pos = C + r(−cos yaw, sin yaw): the centre is on the LEFT = the guns' side; bank −atan(v²/gr);
    linvel = analytic + 2.5/s correction; snap if > 400 m off). Centre ABSOLUTE (slews ≤ slewLock), alt above the
    centre's ground, floor ground + 600, smoothed wind offset, sink (1 engine), fall spiral (r·e^(−t/7), vy 35+14t).
    `solveBallistic` = X01's integrator (60 Hz semi-implicit, drag) iterated on the miss; lead = aimVel × tof (3 loops).
    `fire()` → `weapons.spawnProjectile` with inherit = plane vel; solved once per control step (stamp).
  - `guns.ts`: X01 defs gyre.gatling / cannon / howitzer (HostKind `'gyre'` added to weapons/types.ts), all `custom`
    → `GUNSHIPS.get(host.id).fire()`. alt 'mark' + altText = the zoom label (ALT edge = zoom step, read via altHeld()).
  - `System.ts`: playable (enter = the Become point is the orbit centre; exit → handoff = crosshair ground point; F =
    bail → become('foot') from `visual.rampExit`, the gunship becomes an AI one), crosshair = ABSOLUTE ground point
    moved by look deltas in metres-per-pixel at the slant range, clamped ±25° around the centre; sensor ray 10 Hz
    (X01 hitscan; aim = collider hit else ground point); views via cameraRig.mode changes (C) sensor/outside(ChaseCam
    from aircraft)/wing/ground; long fall (holdTimeScale 'gyre.fall' 0.35, 6 s real), release at 200 m AGL (markHit),
    impact = fx.blast r 40 once. Pointer lock requested on a canvas click in the sensor view. AI brain 2 Hz (X01
    targets within 700 m: moving cars 25 mm, parked / people / ground planes 40 mm, buildings 105 mm; AI gatling 24/s).
  - `Thermal.ts` (canvas `style.filter`, nobody else uses it; scanline DOM on desktop high), heat blobs = one additive
    instanced billboard ShaderMaterial (min pixel size), sources = X01 `targets()` minus buildings + `npcs.crowdSpots()` +
    blast / planeExplosion flowers. `Brass.ts` one InstancedMesh, analytic drag fall. `Threat.ts`: own 'gyre.sam' def
    (flight hook: pop-up, detonate within 32 m → engine damage), S09 base SAMs closing < 70 m on the gunship are
    neutralised (target null, life 0) and converted into an engine hit (else their warhead = instant break, no long
    fall). Flares = jetweapons.flares.eject + divert like Dogfight. `sound.ts` drone / buzz / thump / crack.
  - Commands `gyre …` (alias gunship), agent state `gyre`, Codex T7-N06, god Chaos ▸ Airstrikes (become, Air defences),
    spawnable `gyre.ai` (Planes), map action `gyre.orbit`. Fragment `public/endpoint/features/T7-N06.md`.
  - Never seen in a browser (build-don't-test; one smoke run = boot only): tune turret/ports positions vs the scaled
    fuselage, the mouse metres-per-pixel feel, blob sizes, brass sizes, fall spiral numbers. Trains: `gyre lock nearest
    train` reads `features.rails.trains[].cars[0].pos` duck-typed (R03 has no public train list).

- **T7-N05 MAYDAY** (feature `src/features/mayday/`, slot postVehicle order 14; `ctx.features.mayday` = MaydaySystem
  (implements MaydayApi in `types.ts`); events `mayday.touchdown`, `mayday.done`). Never seen in a browser.
  - Hooks (mine): `PlaneSystem.failures: PlaneFailures | null` (plane/types.ts: ctl, lag, yaw, slip, thrust, gearFreeFall,
    gearS, drag; reset by every startFlight) applied in fixedUpdate (engine target/thrust × thrust, speedPush share ×
    thrust, stick lag + controlScale × ctl / yaw, `slipTorque` PD on beta, extraCd += drag = the glide AP's spoilers, gear
    speed = gearS); `toggleGear` with failures + gearLock = locked-up gear (G drops it, hydraulics: never back up);
    classifyTouchdown: with failures, sink > 4 or crab > 25° (and < 8) → breakup.hardLanding (gear folds);
    `PlaneSystem.exitHook` (F after the stop = evacuate). `Breakup.slideHook(plane)`: hardLanding reports
    **'bellySlide'** (new CrashOutcome, add-only) with no fire / no crack; handleImpact turns a < 8 m/s, < 20° bank
    groundCrash into the belly path; mayday airframes take half impact damage; ditching thresholds relaxed (×1.35 speed,
    20° bank, 8 m/s).
  - `Failures.ts` (engines = explodeEngine(i, true) on all; tail = fin hidden + showBreak caps + smoke trail, NOT a
    breakup tail loss), `Sites.ts` (ABSOLUTE; highway graph straight runs ≤ 500 edges per refresh, city boulevards, water
    along 12 bearings via terrain.waterAt, stadium/park/beach via commands.findTarget cached 12 s, airports.nearest
    runway; feasibility = need (via FAF) / (h × ld × wind)), `Glide.ts` (toFix → orbit (too high) → final → flare;
    "YOUR AIRCRAFT" at 150 m but flies on until pilotInput > 0.15), `Scar.ts` Ribbon = independent quads ring, 1 draw,
    mesh-local verts (no shift handler), used for the scar (1 400 quads) and the green site ribbon, `Evac.ts` (8 slides
    instanced + 4 rafts instanced, one avatar group sized by quality: 120 / 80 / 40), `Radio.ts` (captions + synth
    crackle / chime / whoop / RAT whine), `Hud.ts` + `mayday.css`, `Cam.ts` LowCam override, `System.ts` (Run per
    mayday: player + one AI; slideStep = μ governor + steering torque + meter; floatStep = 3 buoyancy stations as
    impulses + water drag + flooding; slideFx per frame = sparks 30 Hz / scar / D01 sweep every 4 m (source
    'plane.mayday' so P03 ignores it, skip kind 'plane') + traffic.blast/panic + ragdolls.throwAt + fuelFire trail).
  - AI: `skyTraffic.pin` + `control` (kinematicStep glide; slide / ditch kinematic 0.25 m above the surface: no contact)
    with `tracked.onCrash` swapped to a no-op while it slides (restored at the end / blast). Stopped AI planes without
    a blast are held still and `sky.remove`d once the camera is 1.5 km away (`parked`).
  - Radio key: ` is core's debug key (all modes) → capture-phase keydown while a mayday flies + registered `Home`;
    pad SPECIAL3 (gear's core button, gated by `when`); phone r5 📻 RADIO, r3 🛟 EVACUATE (priority 2).
  - Follow-ups / tune by eye: meter rates (meterLatG 60 / meterYaw 40), μ governor, float draft, slide sizes vs doors,
    the spiral-down spoiler drag (0.05), AI glide speeds. PlaneRig treats 'bellySlide' as a 'wide' crash shot (our LowCam
    overrides it at touchdown).

- **T7-N04 ABYSS** (feature `src/features/abyss/`, slot postVehicle order 15 + helper `abysscam` postCamera −2; ids T7-N04;
  `ctx.features.abyss` = AbyssSystem / AbyssApi). Never seen in a browser (build-don't-test, no smoke run).
  - Mode `'sub'` (PlayerModes in abyss/types.ts, generic input block). Playables `sub.marlin` / `sub.kraken` (Become ▸
    Ships). Boarding: spawnable `sub.surfacing` = a parked visual-only sub; F beside it → T7 hook in ShipPlayer.boardFrom
    (`features.abyss.boardNear`) + car BOARD prompt (`boardLabel` in the shipBoard.near hook).
  - `models.ts`: own lathe-hull designs (NOT SH01 ShipTypeIds: decided against adding 'marlin' | 'kraken' to ShipTypeId,
    the sub is no SH01 ship: no ShipFloat / rails / lanes); 1 merged vc.glossy hull + 1 emissive glow + Kraken's 16 hatch
    lids (1 InstancedMesh, child of root).
  - `SubDynamics.ts`: SubSim (pure; AI hunters use it too) + PlayerSub (dynamic body, rotations locked, linvel written
    every step, pose read back in postStep → BodyInterpolator; analytic seabed from terrain.waterInfo).
  - Underwater view: `Underwater.ts` (camera below any sea / lake surface, ANY mode) writes `env.underwater` {k, far,
    light, color}; Environment.applyUnderwater (end of update, before writeGlobals) = fog / background / sun + hemi dim /
    sky dome + clouds + precip hidden / `ocean.setUnder`. Ocean materials are now `side: DoubleSide`: back faces are
    discarded unless `uUnder.x` (Snell's window shader at the end of FRAG). Light mesh = god-ray cone + caustic net (1
    draw), particles (1 draw). Audio: T7 hook in Audio.applyMix caps `duck.cutoff` by `features.abyss.muffleHz`.
  - Torpedoes.ts = one Float32Array pool (torpedo / wire / charge / decoy / mine) + 1 instanced draw + 1 wake draw;
    `subs: SubTarget[]` (index 0 = the player, hunters reuse slots, keys interned 'sub:i' / 'decoy:i').
    KeelBreak.ts: `ships.grab` → kinematic lift 2.2 m over 0.55 s (slow-mo 0.3) → `release` (−3.5 m/s) → `split` 0.3 s
    later; < 60 m or near the ends: 40 m² hole.
  - Silos.ts: X01 defs `sub.missile` / `sub.missileNuke` (homing + flight hook: pop 1 s → climb to apex → dive);
    weapon defs in System.defs(): `sub.torpedo`, `sub.wire`, `sub.silo1/4/16`, `sub.decoy`, `sub.mine` (host kind 'sub'
    added to HostKind). The nuke = `weaponHit` listener → doomsday.nuke.
  - Commands: `sub …` (alias submarine), `torpedo`, `hunters`, `subcam`, `wrecks` (`silo` / `silos` are farmland's
    words → the salvo is `sub silo N <words>`). God: Chaos ▸ Airstrikes "Sea-launched strike" (+ nuke, hold), World ▸ Ships
    hunters / surfacing sub. Places: `abyss.wrecks`, `abyss.harbour` (provider).
  - Tune by eye later: fog colours (TURQ / INK in Underwater.ts), light cone intensity (uLight.x 0.18), Snell window
    smoothstep (0.6, 0.7), sub turn rates, breach speed, hunters' charge depth error.
  - Landed v1061 / v1067 (one smoke run: boots, no page errors). Map action `abyss.strike` (Sea-launched strike here),
    periscope zoom T / phone chip ZOOM, ALT opens the periscope unless a WIRE torpedo runs (then ALT steers it).
    The camera shake: rig shakes are overwritten in mode 'sub' → `torps.shake` / the keelBreak listener drive SubCam.
  - Follow-ups (not built): ship propellers churning seen from below; Dread squadrons (not only the hunter group) turning
    on a ping; a dip blur when the chase cam crosses the surface; the crush as an SH03-style split (now a squash of the
    hull mesh); the towed sonar array line; Kraken in the harbour place only teleports (the `sub kraken harbour` command
    surfaces the boat there).

- **T7-N09 SEARCHLIGHT / AIR RAID** (feature `src/features/searchlight/`, slot postVehicle order 16 + helper
  `searchlightcam` postCamera −2 (the flak gun camera before X01); ids T7-N09; `ctx.features.searchlight` =
  SearchlightSystem (SearchlightApi in `types.ts`); mode `'flak'`; events `searchlight.phase|cut|coned`). Landed
  v1119 / v1121 / v1127 + this one. Never seen in a browser (build-don't-test, no smoke run).
  - `Raid.ts` director (ABSOLUTE centre, phases sirens 20 s → defences → stream at 90 s, `quick` = straight to the
    stream with balloons up + the first wave 3.6 km out; max 15 min; dawn 6.2 h only after a night it made). Sites from
    CityData buildings (tallest roofs) else ground rings. Sirens = F11 `audio.cineSirens.exodusRaid(posts)` (T8's
    towers), synth fallback in `sound.ts`. Owns `TargetList` (pooled, keys: bombers 100000 + i, sky ids, player −1),
    rebuilt every frame (also around a manned flak gun without a raid: `gunAt`). Flak damage: impostor bomber HP,
    sky planes `skyTraffic.damage(nearestPart)`, you `breakup.damagePart` + shrapnel ticks, heli `damageHeli`.
    Pathfinder flares (the surprise) when a wave is 2.5 km out. Glare = DOM `.sl-glare` (mix-blend screen).
  - `squash.ts`: everything is 600–3 600 m up, beyond car/foot camera.far on low/medium → the terrain's radial squash
    (TERRAIN_UNIFORMS, else from cam.far like SkyImpostors) in the shaders (`uSq`, `sqMv`) and on the CPU
    (`squashPoint`) for instanced balloons / bombers / cable vertices.
  - Draws: `Sprites.ts` (puffs, flashes, glows, flares, fires: premultiplied alpha, 1 draw), `Lights.ts` beams (1, open
    cone ShaderMaterial, additive, fog off) + lamps (1), `Flak.ts` guns (1), `Stream.ts` bomber impostors (1, PlaneFactory
    `impostorGeometry('bomber')` stripped like Carrier), `Balloons.ts` balloons (1, instance colours) + winch trucks (1) +
    cables AND falling ropes in ONE LineSegments (1) = 8. Flak tracer streams / cut spark lines / flak-gun shells go into
    X01's tracer batch (`addRenderHook`).
  - `Stream.ts`: SoA ABSOLUTE bombers (no shift needed), real tier = `skyTraffic.adopt('bomber') + control` (straight,
    kinematicStep), nearest ≤ 6 / 3 within 2.5 km horizontal of the camera, pinned every 5 s, demoted by `remove`.
    Real ones drop X01 `bomb250` (spawnProjectile); impostors schedule cheap ground blasts (1 F01 blast / 0.28 s, the rest
    damage.apply only). Release = P06 `simFall` throw. Raider box: `leader` + `inBox` + `box` slots, `stick` = keep
    releasing.
  - `Balloons.ts` states up / drag / burn / gone / loose; `Cables.ts` 20 Hz wing test in the PLANE frame (cable point at
    the plane's height, now vs pos − vel·dt; crossing of the mean wing-part z inside half-span, |dy| < 6): you →
    `PlaneSystem.breakWing(side, < 60 % ? 'half' : 'far')`, sky → markHit + `breakJoints` of the outermost wing joint
    inboard of the cut (else the root). Heli rotor (player only), hero snaps. `raid cut nearest` MOVES the nearest
    balloon's winch 3 s ahead of the plane (8 m right of its track): the cut on demand. `FallingCable.ts` verlet 48
    nodes, 30 Hz, pull-only constraints, ground via groundHeightAt only for low nodes, roofs via a 64 m grid of CityData
    boxes, slices = D01 'impact' (Δv clamp(v²/40, 6, 30), r 3) + `features.traffic.blast`, yank at 2 s (winch tips over:
    visual + D01).
  - `FlakGun.ts` playable `searchlight.flak` (Become ▸ Other): takes the nearest quad battery (`manned` = AI skips it)
    or `flak.addBattery` on the nearest roof; own lamp `lights.addLight` (mode 2 manual); X01 defs
    `searchlight.quad40` / `searchlight.flak88` (hosts 'turret', custom fire → own shell pool, alt 'mark' = our zoom);
    proximity + altitude-band fuse → `flak.burst(…, 0)`. Lead ring DOM `.sl-lead` (green within 1.1°). C cycles views
    by watching cameraRig.mode (gyre trick). `Raid.onRebuilt` re-takes a gun when a raid starts / ends under you.
  - `Raider.ts` playable `searchlight.raider` (Become ▸ Planes) = a wrapper of `planePlayable(ctx, 'bomber')` that
    rewrites the handoff to 7 km out at stream height before `inner.enter`, then spawns the box; `weaponFired`
    'bombBay' → `stream.dropAll()`. `Cams.ts` CameraOverride views roof / cone / curtain / street.
  - Commands `raid …` (alias airraid), `flak …`; god Chaos ▸ Air raid (start, night, dawn, end, parts, gun, lead); map
    action `searchlight.raid`; chip 🚨 + DOM menu (man a gun, watch, lead, end); Codex T7-N09; fragment T7-N09.md.
  - Decisions: reused P06's Stormcrow as the stream bomber (no second bomber design: same impostor / real / bay code);
    no 2D grid for the cable test (40 cables × ≤ 20 planes brute force with an xz reject).
  - **N09-b** (never seen in a browser): `NightFighters.ts` (owned by Raid: `raid.fighters`) = P08 pilots WITHOUT P08's
    Dogfight (own decide at 10 Hz, P08 `flyStep` + `newPilot`, X01 host kind 'ai' team 'raid', `fireFrom` cannon rounds
    + one `aam` at the player). Bombers: coned first, blind-spot approach 220 m below / 260 m behind, gun run, break
    (`passT`); impostor hits analytic (`fighterHit` × range × skill → `raid.hitTarget`), real ones half that + the real
    rounds. Return fire = own tracer streaks (X01 render hook) + 4 % lucky hits (`skyTraffic.damage` nearestPart).
    Kept out of the raid TargetList (`owns`): no flak / lights on them. Launched in enterStream (config `fighters`,
    pairs 2 / phones 0), `raid fighters on|off|hunt`, god toggles Night fighters / hunt you. Sprites: exhaust + blinking
    wingtips. Cables: `testHelis` = every P05 heli (`features.heli.helis`, rotorD / 2 disc), `testHive` = every swarm
    drone (centroid reject, ≤ 3 snaps / tick). AI helis are raid targets too (key `HELI_KEY` 200000 + id →
    `damageHeli(part, e, id)`). Beams: `Lights.cloudBase()` per frame = F17 deck bottom (band = half its thickness,
    `uCut` dims above it) else CONFIG.env.clouds base × cover; low / phones no boost (env has no cloud-base uniform:
    we read the deck object). Places hook in `god/tabs/teleport.ts` (city cards → extra 🚨 → `searchlight.raidPlace`,
    teleports you when > 3 km).
  - Tune by eye later: beam levels (beamNight 0.13 / cloudBoost 2.2 / cloudCut 0.8), catch radius 60 m, puff sizes
    9 / 16, flak σ, bomber HP 260 vs dmg 34 / 95 vs fighterDmg 16, glare (max 0.7 now), rope slice rate, lamp drum,
    balloon envelope 7 m, the fighters' pass geometry (run from 700 m, break 2.5–4 s).

- **T7-N08 WILDCAT oil fields** (feature `src/features/wildcat/`, slot postVehicle order 16, ids T7-N08;
  `ctx.features.wildcat` = WildcatSystem / WildcatApi). Never seen in a browser (one smoke boot: no errors).
  - `Fields.ts` FieldIndex: field 1 = spiral search around (0, 350 + 7000) for depth 60–300 (sync, boot); then one
    candidate per 12 km cell, checked on ctx.tasks (depth, `oceanDistanceAbs` > 3 km, lanes via
    `shippingInRectSteps` ±1 km). Records ABSOLUTE, mutable state on the record (a burning field keeps burning while
    not built). `scan` every 2 s (±2 cells), realise ≤ 8 km (2, phones 1), drop > 9.5 km; `ensure()` pins 15 s.
  - `Rig.ts` + `rigGeometry.ts` (own GeoBuilder: flat vc boxes / beams / lattices): root (scene child, origin shifts it;
    `place()` re-derives it from ABSOLUTE on originShift too) → pivot (topple hinge) → body. Legs: lower (seabed →
    buckle line `hinge` 44 m down) 12 instances, upper main 4 (on body), upper wellheads 8. Modules 0 C drilling
    (wellbay + flare boom), 1 B process (+ bridges + crane pedestal), 2 A quarters + helideck. Derrick, crane (slews),
    lights (emissive.neon, night only), flare flame (shared `flameMaterial`, bent by `env.wind`). ~10 task slices.
    Colliders: `colliders.addStatic('wildcat')` main (removed at topple) + wellheads. D01 parts in damage points
    (legs 1600, wellbay 320, flare 260, derrick 500, decks 1200 / quarters 700): the spec's 1.2e6-style hp would never
    break with X01 dp (rocket 160): DECISION.
  - System.ts: gas phase (plume = segment source→downwind centre, r 15 + 22 t ≤ 180; sparks = `explosion` / `blast` /
    `damage.hit` inside, the flare tip, a burning sea, 4–8 s) → `vce()` (fx.blast huge sourceRef field so the rig's own
    parts skip it, 7 fireballs, flash, slow-mo < 2 km, DOM orange flash `.wildcat-flash`, sky planes + player plane /
    heli damage) → fire column (ShaderMaterial cone on rig.root at the wellbay, drops pool, F10 smoke plume, D01 fire
    ticks, column hits at 2 Hz) → sea (disc ShaderMaterial, noOriginShift, ABSOLUTE centre, grows 2 m/s while fed,
    burns out 90 s; tufts relaid at 2 Hz around the camera; ships inside → `sink.fire`, once per ship id).
    `quietT` = our own blasts never snuff our own column (the VCE centre can sit within 15 m of the base).
    Snuff = explosion / blast radius ≥ 12 within 15 + 0.15 r of the wellbay. A snuffed well with wellOpen → 'gas' again
    with no auto timer / flare (only a NEW spark).
  - `Topple.ts`: kinematic deck body (mainBoxes), crates = D01 debris, derrick tears at 12°, impact at 55°: slow-mo,
    splashes, F02 shockwave (`features.shockwave.spawn`), `ships.applyWave` ×3, D01 'flood', 3 scripted wreck pieces
    (attach() the module meshes into groups, sink 60–120 s, fire trails). ToppleCam = F03 override 'wildcat.topple'.
  - `Pipeline.ts`: traced toward (0, 0) every 50 m until depth < 3 (≤ 300 pts), merged beams, visible only with the
    camera under water / mode 'sub'. 6 D01 valves → `rupture(vi)` → boiling sea (froth disc + bubble puffs).
    **ShipFloat hook**: `FLOAT_HOOKS.aerated(x, z)` (ShipFloat.ts, multiplies the shell buoyancy; set by wildcat's
    create); rail ships inside are `cripple()`d so they go free and sink.
  - `Life.ts`: FPSO (`fpso` ShipTypeId, design `models/designs/fpso.ts`, `isMoored()` keeps it out of the lineup;
    tables: SHIP_SPECS, SHIP_DRIVE, HORN_HZ, BREAK_INTO 3, DESIGNS, alias) + shuttle tanker anchored astern + hose Line
    (snaps > rest + 80 m → slick / fuelFire), 2 trawlers anchored (NOT circling: no circling helm in SH02; follow-up),
    a P05 'heli.atlas' spawned through the registry spawnable on the helideck once the deck colliders exist (< 420 m),
    12 crew (avatar group) wander, run to the lifeboat stations at the first explosion and vanish there.
    `shipFire` on the FPSO / tanker feeds the sea 60 s.
  - Controls: `wildcat.well` keys IntlBackslash (`<`, Italian keyboard) + NumpadMultiply (KeyY is Become's in every
    mode), `wildcat.wellPad` SPECIAL3 only in car / foot / heli (every other mode has an UNGATED SPECIAL3), context
    button WELL ⚠. God Chaos ▸ Oil field (9), places wildcat.field / wildcat.night (`teleport.arrived` id → setTime 23),
    map markers `wildcat.fields` (kind 'vehicle', ref = FieldRec) + actions wildcat.fly / wildcat.blow, command
    `wildcat` (aliases oilfield, rig), views.ts WildcatCam (`wildcat view`), agent state `wildcat`.
  - **N08-b** (2026-12-17):
    - Sea feeding: `WildcatSystem.feedSea(ax, az, size, burning, why)` (nearest field whose sea edge + 120 m, or
      platform 1.5 km, reaches the point; area-additive radius, centre leans toward the spill). Sources: SH03 event
      `shipSlick` (NEW, emitted in `OilSpill.leak`, declared in ships/sink/events.ts), X04 `explosives.barrel` over open
      sea (y < 12), the hose snap. Unlit = SHEEN: `FieldRec.seaSheenT` (WC.sheenS 240 s, seaBurn ≤ 0.05 holds the disc);
      any spark inside (onSpark, not our own `quietT` blasts) → `lightSheen` (medium blast + toast). Commands
      `wildcat sheen|slick [m]`; agent fields[].sheen / joins.
    - Supply boats (Life.steerBoats, 4 Hz): `ShipsSystem.takeHelm(r, 'fleet')` (SH02's AI leaves 'fleet' alone; a
      driven hull is pinned = never demoted, so the helm is only held within WC.boatHelmDist 3 km of the camera, then
      `releaseHelm`), pure pursuit on a circle (R 330 / 440, ±dir, carrot θ ± 0.32), `wheel.courseYaw/speedHold`. Gas →
      run to 700 m; fire / burning sea → bow-on fire station at max(230, seaR + 60 ≤ 600) + water-cannon arcs = wildcat
      Puffs with the NEW per-puff gravity arg (`spawn(..., grav)`). driver ≠ 'fleet' (you boarded) → left alone forever.
    - `Shuttle.ts` (owned by Life): P05 Atlas via `HeliSystem.spawnOther` (cast of ctx.features.heli), phases pad →
      lift → out → (coastLand → coast) → away → in → descend; tiny autopilot writes `h.input` (cyclic = speed
      feed-forward/vTop + 0.06 × velocity error, up/down for altitude, yaw only < 14 m/s). Coast = 16 bearings × 300 m
      march of `naturalHeightAbs` on ctx.tasks. Parked = pilot 'none' + `pad` + freeze when no collider (P05's
      freezeCheck wakes it); arriving without deck colliders = removed ("landed as data"). Scrambles at the alarm.
      `wildcat shuttle`; agent `wildcat.shuttle`.
    - `Evac.ts` (owned by Life; replaced Life's crew code): module A's 6 lifeboats moved OUT of the merged module
      geometry (`lifeboatStations(D)` in rigGeometry; davits stay) into one InstancedMesh (vc.flat) child of rig.root:
      stowed = (pivot.matrix · body.matrix) · stow, launched = root-frame pose (swing 1.8 s → free fall nose-down →
      splash → buoyant bob → steer for swimmers (pickup 7 m) → 450 m out). Crew: 2 per boat, i % 4 = 3 jumpers (+ anyone
      whose boat left / 16 s late / at a topple) → root-frame ballistic ('flail') → swim (y −1.25, 'wave'). Blast
      within r + 10 capsizes a boat; sprinkler steam in a burning sea. `wildcat abandon`; agent `wildcat.evac`.
    - Draw audit (by reading): calm field near ≈ 13 own draws (3 leg meshes, 3 modules, derrick, crane, wellheads,
      flare, hose, lifeboats, crew; + lights at night, column / sea / boil when active) + the ships' own. Puffs / Drops /
      Tufts now hide (and skip uploads) when empty (were 3 always-on draws), crane hidden > 2.5 km, hose > 3 km,
      stowed lifeboats > 2 km.
  - Follow-ups: `perf.prewarm` key 'wildcat' still has no owner; tune by eye (boat circle radii vs the FPSO 700 m
    off, the heli autopilot gains, swimmers' depth vs the avatar height, monitor arc range).

- **T7-N07 LEVIATHAN** (feature `src/features/leviathan/`, slot postVehicle order 17 + helper `leviathancam` postCamera −2;
  ids T7-N07; `ctx.features.leviathan` = LeviathanSystem (LeviathanApi in `types.ts`); mode `'wig'`; events
  `leviathan.skip|wreck|ashore|beached`). Landed v1201 + this one. Never seen in a browser (build-don't-test).
  - Decisions: OWN model (`model.ts`, PartGeo kit: lofted hull stations with a planing step, wings, T-tail, tubes,
    turret) instead of a P01 design + `ExtraPlaneTypeId`: the craft is no PlaneSystem plane (no Record hooks needed).
    Intact = 1 merged vc.glossy mesh + 2 nacelle rows (rotate for PAR) + turret head = 4 draws. Body = KINEMATIC
    (position based) driven by `WigSim` (pure, `Wig.ts`): a 500 t dynamic body would jam on static buildings; the
    kinematic hull shoves every loose body. Colliders member G.PLANE, filter excludes WORLD (no static pairs).
  - `Wig.ts`: lift ½ρv²·S·CL(α)·(1 + kGE·g(h/b)), h = mean float height over water+waves / ground (4 samples per step:
    2 floats, nose keel, the step). Over land the cushion leaks (ge × 0.15, PAR aug × 0.3, trim −1°) → she settles
    and SLIDES (landfall = slide, not a crash). Attitude = rate-limited autopilot (cushion trim kH/kV; Space / Ctrl
    command pitch; out of the cushion rates drop + coordinated turns). Skip window: step contact with pitch −2°…−9°
    at > 250 km/h; nose-dig check is −6 m (else a −5° dip noses in before the step touches). Forced skip (command)
    holds −3.5° for 3 bounces (vy ≥ 16 × 0.72ⁿ). Wave drag below 3 m × (1 + 2·sea), storm slams every ~2 s.
  - `Leviathan.ts` Craft (player / AI / retired hulk): Sampler (waterInfo level cached 4 Hz / 40 m; groundHeightAt per
    sample; env.waveHeightAt), D01 'vehicle' hp ∞ + own hp in onHit (sources `leviathan.*` ignored), 30 Hz spray /
    foam emitters, 10 Hz `Wake.walls` + `Wake.blast` + `Ashore.sweep` / nose probe (building or a cliff > 6 m = breakup),
    `Pieces.ts` breakup (5 parts + 8 engines, visual objects integrated here: water skips → float → sink; land → rest
    → `physicsBudget.bury`). `Foam.ts` = additive fading quad ring (1 draw, re-tinted 5 Hz). Trench = mayday `Ribbon`.
  - Wake walls: ships via `ctx.ships.list()` → rail ships `grab` + `release(linvel, roll ω = k·(up × n))`, free hulls
    setAngvel/Linvel, 4 s cooldown per ship. Loose bodies: ball query 40 m per tip.
  - Weapons: HostKind `'wig'` (weapons/types.ts). `leviathan.cannon` ballistic 'camera' aim from 2 turret mounts;
    `leviathan.missile` custom → pairs of `leviathan.skimmer` (homing def + `flight` hook: 6 m over water / ground + 20,
    fan closing with distance, waterline terminal). `weaponHit` → `ships.damage` 40 m², 2nd hit splits container /
    tanker / ferry / trawler / yacht / cruiser. AI crafts = X01 target source 'leviathan' (kind 'ship').
  - Keys: **K and J are global (slow-mo / fire)** → salvo = **V** (pad SPECIAL1, r4), beach = **B** (pad SPECIAL2, r5);
    r1 CLIMB / r2 DIVE / r3 BLOW (onHold). Shift (BOOST) = PAR blow, also lifts the throttle to 90 % below 60 m/s.
  - Landfall cut (the surprise touch): the player's 'ashore' event switches the camera to the BEACH ground cam (planted
    ahead on the shore, +4 m) letterboxed (`setCinematic('leviathan')`) for 4.5 s real, then back to the previous view.
  - AI: patrol count by `ships.traffic` (1 normal / 2 dense; phones only dense), 9 km ring, land look-ahead 2 Hz;
    assault = 3.5 km out on the line camera → nearest sea, hHold 3 → settles on the beach → slides at you.
  - Follow-ups / tune by eye: lift / trim numbers (cruise h, lift-off ~180 km/h with blow), spray intensities, foam
    widths, the beach cam lead, turret aim feel, the slide length (μ + 0.03·v plough + D01 slowdown), an impostor for far
    AI (now the full mesh, ≤ 2), nav lights / engine glow at night, a slipway model at the base place.

## Gotchas
- **Rapier getters take a target** (`translation/rotation/linvel/angvel(target)`; Rapier writes x/y/z(/w) into it, a
  THREE.Vector3 / Quaternion works too): no target = a new object per call. NOGC-T7 (2026-12-16) moved every per-frame
  T7 site to module temps (`nogc.mjs --list --mine --manual`: 0 per-frame left; the 54 left are crash / explode /
  switch paths + the breakup harness). Rule used: `_rt/_rv/_rr` = read at once, never kept across a call; a value that
  stays alive across calls gets its own function-private temp (PlaneSystem / AirTraffic `fixedUpdate` `_ft/_fv`,
  FlightModel.step `_sr/_slv/_sav`). Never STORE a getter result in a field (copy it).
- **Rapier 0.21 handles are bit-cast doubles** (index | generation << 32 as f64: 5e-324…): NEVER store them in an
  Int32Array / Uint32Array (truncates to 0 → `getRigidBody(0)` = some other body). X01's Projectiles `col` /
  `stuckBody` were Int32Array (hitscan hits resolved to collider 0, stuck stickies followed body 0): now Float64Array.
  Also never call `world.getRigidBody(-1)` / `getCollider(-1)`: -1's low bits are 0 → index 0. Guard `>= 0`.
- P04: sky planes used to fly with the GEAR DOWN (the visual's rest pose; AirTraffic never called setControls):
  `AirTraffic.setGear` now sets gear / flaps / landing lights, only on change.
- P04: the merged LOD 2 is 1.5k–7k triangles per type: never instance it for impostors (×64 per type).
- P04: `SkyPlane.flight` must be nulled whenever its Flight is killed / unlinked (Flights are pooled and reused);
  `SkyPlane.gone` marks despawned planes (stale refs: missiles in flight, delayed nuke hits check it).
- Weapon blasts WITH F01 (live since v43): `Weapons.damage` → `ctx.fx.blast` with impulse = Δv (impulse /
  impulsePerDv), dp, sourceRef = host, collider, dir, normal, and a PINNED look (`FX_BLAST_TIER` + `FX_FIREBALL` × cbrt
  G09 k; radius = damage reach only — by radius alone a 7 m rocket reads 'small' = no shader fireball). blast applies
  D01 once, shakes (d/343 s) and booms: never add our own shake/sound on that path. D01's self-hit guard needs a
  destructible with `spec.owner === host`: nothing sets that yet (own-vehicle hits are D01's call).
- Weapon blasts without D01: `fx.explosionEx` + `planeExplosion {kind:'missile'}` (NOT the legacy `explosion`
  event: Audio.onExplosion silences the player car and CameraRig starts the car-death cinematic within 12 m;
  asked T8 + T2 to fix that before D01 bridges blasts to `explosion`). Radial push is our own (`radialPush`, own
  vehicle at 30 %, planes excluded: they break through the breakup system).
- Mouse wheel: NOT a registered key (core Input would tap AND the camera would zoom). WeaponInput claims the wheel
  in the capture phase while armed and cycles; Alt + wheel passes through to the camera zoom.
- Mouse0/Mouse2 are claimed in every mode (`modes: 'all'`): U01 moves orbit-drag to the middle button.
- Action ids follow the X01 spec (`weapon.fire`, `weapon.alt`, `weapon.next`, `weapon.prev`, `weapon.wheel`;
  HUD ids `weapon.fire/alt/weapon`), not `weapons.*`.
- Sky-plane damage = P03 part HP (`skyPartHp` / `WCFG.skyPartHp` only matter on the no-P03 fallback paths).
- **`missiles.damageSkyPlane(id, part, energy)` is E03's energy hook** (E03 duck-types it): it is P03's damagePart,
  1:1, kind 'electric'. Never give another method that name.
- P03 part damage ignores D01 applies whose source starts with `plane.` (the planes' own bridged blasts / crashes):
  otherwise an engine blast would chew its own wing. A new weapon / hazard source must NOT start with "plane.".
- Nothing on screen was verified by a smoke run (lead rule): HUD slot layout is U01's; crosshair/lock box are DOM.
- **A feature ID belongs to ONE `registerFeature`** (`[registry] feature ID … claimed by both` = console error on
  every boot). A helper feature that only adds a second slot (`shipdrive` = the ships' postCamera camera) declares no
  `ids`; the main feature (`ships`: SH01–SH03) owns them and the Codex entries. A made-up id ('SH02-cam') would show
  up in G11's "Missing" list instead.
- **Never `backdrop-filter` (incl. `var(--glass-blur)`) in any T7 CSS**: over the WebGL canvas it forces a read-back
  every frame → smoke.mjs screenshots time out and EVERY lane's `--smoke` land fails (T2 ask, 2026-12-16:
  `.wpn-chip` had it; now `--glass-strong` + a white hairline border). Use near-opaque backgrounds instead.

- **`fx.flash(x, y, z, peak, decay, distance)`: decay is a RATE (1/s)**, I = peak·e^(−decay·t) until < 0.5. T7 called it
  with seconds (0.1 → lights burning ~30 s, hogging the 10-slot light pool): fixed in Weapons (rocket launch 9),
  CarMissiles (10 / 11 / 10), Barrels 10, Bombs 5, JetWeapons 3.3. Guns' night strobe: 28.

- **Python on Windows writes CRLF** in text mode (`open(p, 'w')`): git normalizes on commit, but use
  `open(p, 'w', encoding='utf-8', newline='')` for scripted edits so working copies of other lanes' files don't flip.

## Decisions
- `impulse` in WeaponDef is N·s-scale (bullet 600, rocket 9000); D01 Δv = impulse / `impulsePerDv` (700).
  `hit.dp` = damage points for D01 (bullet 8).
- Reserve ammo is always infinite; the god toggle is "Bottomless magazines" (no reloads).

- P01: claiming pad BOOST (A) + BRAKE (B) in plane mode (U01 table) turns off the legacy pad A brake (moved to B
  via `speedBrakeHeld && onGround`) and the pad A jump while walking a cabin (Input claims are per mode) → T1/U01.
- P01: ControlManager.active lazily creates a planePlayable for any plane type (T7 hook) — jets were falling back to
  the car playable before.
- X02: the car launchers aim with the car's hybrid aim (nose ± 8° toward the camera), not the camera ray: the lock
  cone (25°) sits around the nose, look back (B) flips it behind. Buster impulse 45 000 (Δv 64 m/s), not the spec's
  300 000 (= 430 m/s Δv, five nukes). Salvo = a marching carpet of 4 pairs (pair members 7 m / 0.15 s apart merge in X01: merge 11 m / 0.22 s → 4 fireballs, every rocket
  still damages + kicks); merged blasts skip the legacy explosion event, so X02 calls `features.traffic.blast` per
  salvo hit itself. TRY IT tankers = V03's `truck convoy 3 tanker` (70–154 m ahead, not 500 m; R04 convoy fallback).

- X04: impulses = the X04 table ÷ 2 (sticky 12 500, C4 20 000, timed 30 000, mine 15 000, grenade 9 000, barrel
  17 500; Δv = impulse / 700): the table's sticky at Δv 36 m/s would throw a bus 60 m up. Barrel chains are paced by
  damage leverage (blastResist / blastDp) + landing booms + fire cook-offs, not one wave. C4 ripple = our own game-time
  queue (equivalent to D01 schedule, but keeps the fx). Charges are not physical bodies (no colliders).

## Follow-ups
- **INVENT round 3 (2026-12-17)**: specs T7-N07 Leviathan (ground-effect sea-skimmer, mode 'wig', cushion lift
  formula, PAR blow, skip / cartwheel, beach slide through town with D01 wing capsules), T7-N08 Wildcat (offshore oil
  fields: rigs, blowout gas → vapour cloud → fire column, burning-sea disc, topple, pipeline rupture = aerated water
  buoyancy ×0.55 via a ShipFloat multiplier, "snuff it" with a big charge; new FPSO ship design), T7-N09 Searchlight
  (air raid: searchlights coning, scheduled flak bursts (no shell sim), balloon cables cut wings at the crossing span,
  falling verlet cable, bomber stream on P04, flak gun mode 'flak', raider mode) queued.
- **INVENT round 2 (2026-12-17)**: specs T7-N04 Abyss (submarines, new mode 'sub', underwater view, keel-break
  torpedoes, Kraken silos), T7-N05 Mayday (failures, landing sites, belly slide = new CrashOutcome 'bellySlide',
  evacuation, AI maydays), T7-N06 Gyre (orbiting gunship, mode 'gyre', sensor cam, 25/40/105 mm, thermal = CSS filter
  on the canvas + instanced heat blobs) queued. Key notes: in plane mode every letter + 1–9 is taken (Hive owns 5/0
  for 'all', god tools 6–9 raw), so Mayday's radio is Backquote with a `when`; new modes ('sub', 'gyre') read
  W/S/A/D/Space/Ctrl/Shift from the generic block instead of registering them.
- **B15/F16/F17/F18 (2026-12-17, never seen in a browser)**: tune by eye: Edge width (ISLE.edgeBand), isle colours, chain
  link scale, falls alpha, cloud-sea amp; F17 wisp density / turbulence numbers; F16 aurora brightness, corona size,
  rainbow intensity; F18 glow strength. Not built: R01 roads over the isle graph, W04 far impostors (own instanced
  tier instead); F16 G10 ground sweep stays G10's own (not synced). B15-b (never seen): swift size (×2.2) / speeds,
  slide friction range (slideMuMin/Max), rock / link densities; F18-b lake/river foam weights in the two hook lines.
- T7-N01 open (never seen in a browser): turret house / barrel scale vs the barbettes, the ring y values in
  WAR_LAYOUT (hand-computed from the sheer curves), flak tub heights, recoil feel (recoilDv 0.4), AI engagement
  geometry (shore look-ahead flips sides), far-city D01 damage when the city is not streamed (shell cam only shows it).
  Not built: Spawn ▸ Ships squadron spawnables return a handle of the first ship only; no P03 WreckPiece for the thrown
  turret (own ballistic instance); star-shell sprite is the streak instance (no billboard).
- Y11 open (never seen in a browser: build-don't-test, no smoke run, no y11.mjs): tune FCFG (rise, dive rate 0.5/1.4
  rad/s in diveStep, domino energy 1800 vs real part HP, cam distances). Formation shots far from you show unstreamed
  terrain (eyes kept under the jets looking up). F11 should cap plane engine voices (20 jumbos). `followPlayer` for Y14.

- Y01 open (never seen in a browser: build-don't-test): tune the cannon look (Cannon.ts geometry), breechSeat height
  (`BORE_R - 1.0` under the axis), the pad pin height (+0.75), CannonCam framing (CC.camBack / camUp, apex side 70 m,
  ground cam 34 m side + 46 m past). Park placement = park centre (trees may poke through the ramp). Not built:
  scripts/scenarios/y01.mjs (lead rule), cow keeper (needs a C05 velocity API), the walker on the ramp collider (LOAD
  button covers foot), Y07 space view for absurd shots (camera far plane only).
- X08 open (never seen in a browser): tune CONFIG.features.weirdweapons (impactJPerDp, float numbers, crushK), the
  models' look / grip offsets (models.ts), the bubble shader. X08-c built (never seen in a browser: check a giant plane's
  pieces / fires line up, airport-phase giants sink their belly into the runway). Not built: the 400 t
  mass cap on fleet giants (V01 owns the mass), scripts/scenarios/x08.mjs (lead rule), screams for fired people (C03 voice).
- P06 open (never seen in a browser; one smoke boot OK): tune the bomber's look (designs.ts bomberDesign: wing y /
  sweep, nacelle positions, glazing rects), BOMBER CAM framing (config cam.*, BomberCam.compose), escort slot feel.
  Not built: BOMBER CAM in the C camera cycle (U01 spectator rule), r2 BOMBER CAM while Become-played, Y11 formation
  slots for escorts (own SlotFollower), scripts/scenarios/p06.mjs (lead rule). Fireballs: bomb250 merge 31 m / 0.2 s =
  every other bomb shares a fireball (≤ 30 per run); lower it if the walk looks gappy.
- P05 open (never flown in a browser: build-don't-test; the one smoke run booted to driving with no heli errors): tune
  CONFIG.features.heli (attOmega / yawGain / cyclicAccel / drift gains / downwashShove, crash thresholds), the models'
  proportions (models.ts stations), disc look (visual.ts DISC_FS), NEWS CAM zoom speed (NewsCam.update `push`, 0.45
  ease) and slew scale. Not built: LODs (one mesh, ≤ 6k tris), sound for more than one heli, `scripts/scenarios/
  p05.mjs` (lead rule), the camera rig's own 'heli' preset (T2) — HeliCam drives it. Atlas has no real tail: its
  "tailRotor" part = aft-rotor sync (spin-out), "tailBoom" = aft pylon (a debris chunk flies, nothing hides).
- X07 open (never seen in a browser: build-don't-test): tune CONFIG.features.gravitygun (omega / zeta by mass, beam look
  in GravityGun.curve, punch numbers; X07-b animalRate / animalMaxV / animalSpin / animalImpactV / ripKick, tree masses
  in Uproot SHAPE). Not built: biome tree models (B03 foliage keys) and D01-registered destructibles without a Rapier
  body (neon forest / titan trees) stay anchored; C05 may replace AnimalGrip with a real pick/pin API (TODO there);
  P05 heli host (def lists 'heli'); x07.mjs scenario (lead rule).
- X06 open (never seen in a browser: build-don't-test, no smoke run): tune CONFIG.features.doomsday (mushroom look in
  Mushroom.ts VS/FS + puffs, laser width / dp / decal look, black-hole k / swirl / knot radius, freeze shell padding,
  tornado lift / swirl). Not built: C03 ragdolls freezing mid-pose (no C03 freeze API; asked T8), car headlights off by
  EMP beyond the stall's lamp flicker, per-weapon wheel PAGE (X01 wheel pages by registration order), x06.mjs (lead rule).
  Black-hole pull of people = C03 impulseAt with negative strength + negative upBias (works with C03 as of today).
- SH03 open (never seen in a browser: build-don't-test, calibrated offline in `.smoke/t7sink`): tune downflood / sill /
  spillOpen / crossDuct (list vs capsize), breakTrimDeg / hullStrength, the stern sequence (sternRiseS / sternDeg /
  hang*), whirlpool look (FRAG in Whirlpool.ts), lifeboat sizes. Not built: sh03.mjs scenarios (lead rule). The crowd's
  avatar group is created at the first sinking ship near you (one shader compile then).
- SH03-b open (never seen in a browser): piece-beam timing (pieceWeak / pieceBreakTrimDeg / pieceBreakMinS), loose box
  feel (spillRate, boxLeeway, ghost check), duck size / spread (duckSize, burst speeds in Ducks.burst). Ducks ride the
  still level + a sine (no ocean waves in their shader): in storms they clip waves. The whirlpool pulls loose box bodies
  (any floating dynamic body) but not ballistic boxes or ducks. Ferry cars don't spill (SH05: `ctx.cars.instancingGeometry`).
  (SH05 built on top: see the SH05 entry.)
- SH02 open (never seen in a browser: build-don't-test): tune CONFIG.features.ships SH02 knobs if driving feels off —
  types.<id>.drive (a / stop / spool / slew / planing / planeFrom / latG), yawT (yaw lag), wash, latLin / latQuad,
  leanDeg, beachHeelDeg, anchor*, aiReach / aiCap. `ship test stop` prints model vs table (+ `run` measures in game).
  Hero boarding (T8 H06): `ctx.ships.boardFrom('hero')` (asked T8). Exit on foot onto a moving deck needs walker support
  (we exit to the car on the shore road). Ferry ramp: a car within 30 m of a ferry boards it (no drive-up ramp physics).
- ASK-T8 ship hooks open (never seen in a browser): tune CONFIG.features.ships free-ship numbers (groundSink /
  groundZeta for landings, drag*, zeta*, splitKick / splitSag, ramThrust / ramPushS for how far a beaching ship ploughs).
- SH01 open (never seen in a browser: the one smoke run hit main's "screenshot 01-start: renderer too slow" failure,
  same as T1's health277 at 13:39 — no page / shader errors): tune hull curves / colours / window styles if they look
  off (designs/*.ts, material.ts WIN_STYLES); wake length / foam (Far.ts wakeAt, WAKE_FRAG); LOD distances
  (CONFIG.features.ships lod0* / lod1*). Not built yet: torn hull caps (`showBreak` is a no-op → SH03), ferry cars use a
  local unit-car geometry (not `ctx.cars.instancingGeometry`), ship-specific D01 resist, the B01 Halcyon ferry still runs
  T3's local adapter (their TODO(SH01): spawn our `ferry` through `ctx.ships`), carriers are anchored (SH04 may move
  them), scripts/scenarios/sh01.mjs not written (lead rule). X02 `carmissiles/targets.ts` TODO(SH01) and
  hero-beams TODO(SH03) can now read `ctx.ships.list()`.
- X04 open (never seen in a browser: build-don't-test): tune CONFIG.features.explosives (barrels.blastResist /
  blastDp / impactDv for the pyramid chain length, rocketForce / rocketSpin for the ~60 m rocket flight, window throw
  numbers, ledPerM). People stuck with charges: when an NPC ragdolls its body goes → the charge re-attaches within 5 m
  or falls (C03 `ragdolls.pointOf` not there yet: asked T8). V08's rear mine dropper calls
  `ctx.features.explosives.dropMine(at, velocity?)` (told T6). x04.mjs scenario not written (lead rule).
- **U02 map API (T2, v141) — use it when building these:** `registerMapMarkers({ id: 'ships.traffic', kind: 'ship',
  feature, list(ctx) => MapMarker[] })` from `src/ui/map/live.ts` (ABSOLUTE ax/az, heading deg 0 = north, length m,
  speed m/s, icon, sub, hit = sinking, ref) for SH01 ships → hull glyphs + wakes + tappable 'ship' targets (meteor.here,
  nuke.here and my `strike.artillery` "Shell it" already accept 'ship'); SH01/SH05 add Ram / Bomb with
  `registerMapAction({ targets: ['ship'] })`. P06 bomber: `ctx.features.map.pickLine(cb, { maxPoints: 2 })` + a
  `registerMapAction({ targets: ['line'] })` (t.points ABSOLUTE) next to Meteor rain / Strafe run / 🎯 Artillery;
  X06 laser path: `pickLine` (≤ 64 points); `pickPoint(cb, { title, icon })`, `pickTarget(kinds, cb)` (cb(null) =
  cancelled; the map closes before cb).
- **X05 open** (never seen in a browser: build-don't-test): tune CONFIG.features.airstrikes (cruise agl / look* / popDist /
  diveDeg / turnRate, lance domeH / heaveDv / dv / fireball, carpet alt / speed / approach, cam chaseBack / sideOff /
  lanceDist). **P06 must take over the carpet type**: give `ctx.features.bomber` a `run({ ax, az, heading, length, name })`
  returning a report and Carpet.call routes there (delete the Hammerhead adapter then). The cruise chase cam only starts
  inside the streamed terrain (≈ 1.5–3.7 km out by quality); the 6 km leg before it stays with your camera.
- P02 open: handover selects `cannon*` → `minigun` → `mg` (< 600 m) / `aam` → `homing`: P03's ids slot in by prefix;
  P03 gunsight lead pip (the breath beat uses its own 1.2° pipper test, 1 km/s rounds); F11 heartbeat cue (local
  synth now, TODO(F11) in Intercept.thump); F12 auto replay pass on `shootdown.kill`; never flown in a browser (build-don't-test): tune
  CONFIG.missiles.intercept if the slot keeping oscillates (kLat / kVel / kLead / kInt).
- P01 open: C08 ejection (`canopy` part + joint,
  `visual.seat`), F15 vapour cone on `sonicBoom`, F11 jet sounds (CONFIG.audio.plane.viper/hammerhead/wraith exist).
- G03 hand-over open (never seen in a browser): T2 may now drop its fresh-airframe path (its 30 m dedupe stays safe). A
  becomeNow swap to the SAME plane type is a no-op in planePlayable (no ghost). Hidden debris parts on a handed airframe
  still get a sky collider (AirTraffic.spawnAt only skips parts off the root): harmless, invisible.
- SH05 open (never seen in a browser, no smoke run, no sh05.mjs scenario: lead rule): tune punchFrac / superGJ / heelK
  (does a 230 m/s jumbo come out of the liner's far side? does she heel 3–8°? the heel is an angvel kick sized by a
  guessed roll period 0.65 B), whether Rapier's raycast vehicle really uses the deck body's velocity for wheel friction
  (a plane released on a moving deck should stay put; if it slides aft, add the deck velocity in PlaneGear), the
  meatball size / place (DECK_GEO lensS / lensOff), the whip arc (renderWhip). Not built: ferry cars spilling
  (`ctx.cars.instancingGeometry`), a generic `approachTarget` consumer in PlaneSystem for non-carrier decks (yacht
  helipad, ferry car deck: any deck works physically, there's just no assist), F11 sounds for cableSnap / bolter /
  shipHit (DeckSound.trap reused), C03 crew ragdolls on a wire snap (the crew flinches).
- SH04 open (never seen in a browser beyond one smoke boot): tune the catapult feel (TAXI_S / STROKE_S / END_SPEED in
  Carrier.ts; the jet's rest height uses the impostor geometry's min y, may float / sink a little), the vee
  (VEE slots, leader orbit radius / speeds in `fly`), MEGAHORN shake numbers, Driftcity looks (tower palette, harbour).
  Still not built: sh04.mjs scenarios (lead rule), AI jets trapping (only yours), crew ragdolls (they just vanish
  inside a fireball), far impostors still show toppled Driftcity towers (Far.ts has no part hide).
- P04/P05 from T5 (S02): `ctx.airports` (list / nearest(ax,az,kind?) / runwayFor(id) / flyAt / resolve / data), events
  `airports.loaded {id, kind, data}` / `airports.unloaded {id}`, pure `airportsNear(ax, az, r)` in
  `src/features/airports/gen.ts` (sky traffic routes between real airports). T5's remote statics are boarded through
  our `startAt`; its TODO(P01) adapter below the hook is dead code now (T5 may delete it).
- P03 open (never seen in a browser, no smoke run): tune CONFIG.features.jetweapons (assistDeg, pipDeg, flares kick /
  drag, killBeat) and the angel-wings kicks in JetWeapons.ejectPair if they look off. AAMs should lock ships only below
  4 km (heat 0.3) once SH01 ships exist (X01 Lock has no per-kind range yet). P08 AI jets: fireFrom(host, 'aam',
  { target }) + their own flares (Flares.eject is generic; keys 'flare:<owner>:<i>' for non-player flares). F11:
  play `flares` / `bombRelease` / `lockTone`. The gun-kill beat + overkill echo may stack slow-mo: watch for it.
- P04 open: never seen in a browser (build-don't-test; P04-b had no smoke run either) — if circuits look wrong tune
  CIRC_W / CIRC_UP / TURN / the pursuit lookahead (SkyFlights.stepVector), go-around drama GA_DECIDE; impostor strobe
  sizes (LIGHT_VERT px). Sky planes still don't collide with cars (their collider filter has no G.PLAYER; the car's has
  no G.PLANE): a rolling airliner can't plough into your car — it brakes instead. Contrails for high cruise flights
  would sell "contrail-height jumbos" (not built). chaos 'falling plane' (T4) + stormstrike still read traffic.planes
  (TODO(P04) there is theirs to swap to ctx.skyTraffic; asked T4 / T8 / T2). Other far objects (missiles, wrecks,
  fx) are still clipped beyond camera.far from the ground: the squash trick in SkyImpostors.put is the pattern.
- E03 (T4) still calls `(P as any).blackout?.(…)` with a TODO(T7): it can call `ctx.planes.blackout?.(s)` now.
- X03 open (never seen firing in a browser; the one smoke run booted to driving with no shader / guns errors): tune
  CONFIG.features.guns (tracerLen, windows chances, breach seconds / dp, ricochet continueP, hood pivots in
  models.measureHood, held offsets in GunModels.update, casings size). Asked T5: `TrafficApi.shoot?(col, dp, at, dir)`
  so bullets wear R04 traffic cars down (GunCore.impactFx already calls it, TODO(R04)); fleet (V01) tankers already
  leak / burn from D01 bullets. P05 heli: `heliGun` + `minigun` are ready for a 'heli' host (door gun: mount named
  `gun*`). C01 hand bone: the held gun rides the foot view proxy (third person it floats at the right hip; turning the
  avatar toward the aim is T8's). x03.mjs not written (lead rule).
- X02 open (never seen in a browser: build-don't-test): rack proportions / roof height on odd vehicles (tune in
  Rack.ts; CONFIG.features.carmissiles), the buster profile (above / tipS / hang; `trig` = 1.3 × height over the mark; the tip-over noses up 12° for its first third, then pitches over at 2.6 rad/s),
  whether the phone tap box is above U01's touch layer (z-index), SH01 ships as targets (`ctx.ships.list()`, TODO in
  targets.ts), V08 per-vehicle mounts (`VehicleDef.mounts.roof` unused yet), x02.mjs scenario not written (lead rule).
- ASK-T1 phone sky (Z07/Z03 audit): SkyFlights reads the REAL-plane tier at use time (4 Hz manage): phones get
  `count[level] × traffic.phoneCount` (0.5, ≥ 2) seats, promote < `phonePromoteR` 2.5 km, demote > `phoneDemoteR`
  3.3 km (realCap / promoteR / demoteR in SkyFlights). A tier that shrinks (quality drop) demotes its farthest extras
  (`Flight.overCap`), so qualityChanged needs no handler. Replacement spawns still keep the desktop demoteR ring.

- P07 open (never flown in a browser; one smoke boot OK, no P07 errors): tune the four designs' looks (designs.ts
  cargo / flyingboat proportions, pontoon profile in p07parts.ts), CONFIG.planes.<type> flight numbers, float feel
  (CONFIG.planes.seaplane/flyingboat.float: sag, humpG, planeG, latK, rudder, zeta), CONFIG.features.aircraft (cargo
  backSpeed / tumble / dp, thermals strength / ridgeK, airship controller gains in Airship.ts fixedUpdate, paraglider
  polar). Not built: the paraglider X01 host, scripts/scenarios/p07.mjs (lead rule), C05 spawnLoose switch
  (TODO(C05) in Cargo.ts: still not on main 2026-12-17). The Leviathan's engines 5–8 have no torn variant.
- **P07-b** (2026-12-17): `LakeHoppers.ts` = Gullwing lake traffic: `skyTraffic.adopt` (real sky plane) +
  `skyTraffic.control` with our own kinematic controller (ABSOLUTE state, no originShift handler; writes rotation +
  the linvel that lands it on the state like SkyFlights.kinFn). Phases arrive (race-track by vector field: outbound
  leg 900 m to the side to 2.8 km out, intercept) → final (4° feed-forward glide + flare −0.8 m/s, go-around rules) →
  roll → taxi U-turn → dwell → takeoff → climb → nextLake (2.5–12 km, else the same one). Lakes R ≥ 165 within 5 km
  (`lakesInRect`), cap quality 1/2/3 × density, despawn > 7 km. `tracked.floating` while < 12 m over the water (no
  ditching outcome), cleared when hit. Cfg `CONFIG.features.aircraft.lakePlanes`. Command `seaplanes` (alias
  lakeplanes). Airship: `cabinGeometry()` (AirshipModel) mesh per ship shown in the gondola view = camera rig 'hood'
  (C from chase) in `AirshipSystem.camera`; X01 host 'airship' mode, kind 'heli', aim 'camera', guns at the doors.
  Never seen in a browser: tune VAPP/GLIDE/rest (float height) in LakeHoppers, the cabin layout / eye (G.z1 − 3.3).

- P08 open (never seen in a browser: build-don't-test, no smoke run, no p08.mjs scenario): tune CONFIG.features.dogfight
  (ai.* gains, gunDeg / spread, lock times, cam back / up / side / holdS). Not built: DOGFIGHT CAM in the C camera cycle
  (no spectator-cycle API found), pad SPECIAL2 = next pair (SPECIAL2 is P03's jet.flaresPad in plane mode: boot error;
  the context button covers pads), the real-sky-plane cap "dogfight first" (fighters are adopted + pinned on top of the
  traffic tier), AI bomb cook-off on kills (cook-off chain is the player's only), the G13 Try-this presets were not run.

## Z08 leak guard (ASK from T1, 2026-12-17)
- `leakWatch` (core/leakWatch, no-op without ?debug/?leak) wired: `planes.visual` (PlaneFactory.create → released in
  PlaneVisualImpl.dispose), `breakup.piece` (free Assembly → released in removeAsm / dropBuried), `ships.<type>`
  (ShipFactory.create → released in ShipVisualImpl.dispose / buryBeached; pooled visuals stay "in use"), `ships.rail`
  (ShipRail ctor/dispose), `ships.rec` (newRec / remove). Check: `mem alive` after `cleanup`.

## ASK-T1 Z08-d · bomber run leak (2026-12-17)
- `BomberRuns.spawn()` first ctx.tasks job now checks `r.over` itself (no adopt after a cancel).
- `cancel(remove)` / `cancelRun(r)` / private `removePlanes(r)`: despawn (spawnable `bomber.run`, = 'despawn all')
  and `physicsBudget.cleanup` take the bomber + escorts out with `skyTraffic.remove` (control null first) instead of
  the 20 s pinned fly-away. `bomber cancel` (command) keeps the cinematic fly-away. Despawn now ends only ITS run.

## ASK-T2 · T2-N05 plane rewind (2026-12-17)
- `PlaneSystem.rewindable` (IRewindable, 24 floats, section "ASK-T2 · T2-N05 rewind" above flightSnapshot), exposed by
  `planePlayable` (`get rewindable`, T7 hook in T1's file) → every `plane.<type>` playable (core, jets, bomber, P07).
  Block: flags (body · structurally intact · onGround · crashed), type index (ALL_PLANE_TYPES), ABSOLUTE pos (the ring
  doesn't shift owner blocks), quat, linvel, angvel (frozenAt-aware), throttle, gearPos/Target, flaps/Target, engine-ok
  mask, avg spool, airborneT, afterburner. No fuel: the plane system has no fuel model (fuelKg = blast size only).
- Rebuild: sample intact + now wrecked / torn / split / an engine dead that was alive → `rewindRebuild` = startFlight
  'air' at the pose (keepDeparture), then the wreck the teardown retired (matched by old `tracked`) is dropped with its
  pieces + fires (dropWreck) and the looseFires retireWreck pushed are stopped. Happens while scrubbing too (like T2's
  car fallback), once per crossing. Engines dead at the cursor die again quietly ('destroyed', no blast). Event
  `planes.rewound {type}`. Released at the present after a rebuild = the plane stays whole (same as the car).
- Not covered: airship / paraglider / heli playables (other modes), partial damage at the cursor (a plane already
  missing parts at the cursor keeps today's damage; only pose/controls rewind). Never run in a browser.

## ASK-T6 · Y08 magnet heli hook (2026-12-17)
- `ctx.features.heli.active: HeliHook | null` (types.ts, getter in HeliSystem "HeliApi" section): `{ id, type, body,
  hookLocal (body-local belly point = (0, bottomY - 0.1, 0)), mass (body.mass() || spec.mass), vel, heading, root
  (interpolated visual root), place(pos, yaw, vel) }`. null when no player heli / crashed / lostBlades / no body.
  ONE reused object refreshed per read (no alloc): read at use time; `id` changes when the player swaps helis.
- T6's magnet still duck-casts `HeliSystem.playerHeli` (their file, TODO(Y08)); they switch over. Phone WINCH ▼
  shares slot r6 with heli.special (priority 2) while a magnet hangs: fine as long as theirs has `visible()`.

## U03 HUD classes (ASK from T1, v767)
- Decision: X01 keeps its OWN crosshair / lock box (core `ctx.ui.setReticle` has no hit flash, heat, zoom ring,
  convergence point, lock labels, tap-to-lock box or off-screen edge arrow). Don't also drive core's reticle from X01 /
  P03 or two crosshairs show. T1's hud.css already hides `.wpn-root` / `.wpn-chip` in cinematic and fades the chip when idle.
- Opted in: P03 gunsight canvas `gsight fade-cine`, ships HUD `shp-hud fade-cine` + `shp-hint fade-ext`,
  X01 `wpn-hint fade-ext`. Missile / bomb cam overlays (as-cam, cm-cam, xp-cam, as-seeker, dd-static…) are left
  WITHOUT classes on purpose: they are the cinematic content and stay visible under the letterbox.

## ASK-T2 · T2-N10 sky-plane size API (2026-12-17)
- `ctx.skyTraffic.setScale?(id, s)` / `scaleOf?(id)` (skyTraffic.ts, SkyFlights "ISkyTraffic"): pin 3 min + promote,
  then `AirTraffic.rescale`. Event `skyTraffic.scaled {id, scale}`. Command `traffic size <#|nearest> [0.05..24]`.
- `AirTraffic.rescale` now takes ANY size in `SKY_SCALE_MIN..MAX` (0.05..24); only the MASS clamps (50 kg–400 t,
  inertia = I0 × m/m0 × s²), colliders ≥ 4 cm half extent, contact threshold follows the clamped mass. The size is
  stored on `Flight.scale` and re-applied in `promote()` (reset in `start()`). `skyScale(p)` helper exported.
- Shrunk planes (< ×0.6) and rams: `MissileSystem.smallRams` (fixed step) = swept closest approach of your plane vs
  each shrunk sky plane within its size + ¼ of your span → `collide()`. Collide / debrisRain blasts and smoke-trail
  sizes (`trailSize`) scale; weapons target radius + Intercept spanOf follow the size.
- T8 hook in aerofx (2 lines): contrail exhaust points × root scale, vapour-cone / boom subject radius × scale.
  Ribbon WIDTH is a per-kind shader uniform in src/fx/AeroFx.ts (T8): per-ribbon width not done.
- T2's god-size matcher still calls `traffic.rescale` directly (works; their file, they switch when they want).

## Z04 · Impostors & giant LOD (moved from T1, 2026-12-17)
- **Decision: no second far render pass.** W04 already draws the whole horizon through the far squash
  (`src/terrain/horizon.ts`: vertices past 0.6 × camera far pulled inside it, monotonic depth, aerial haze) and every
  horizon owner (terrain ring, ocean, giants, wonders, neon city, biomes) is built on it. A FAR layer + second pass
  would mean re-homing all of them and a 2nd scene traversal on phones. Z04's machinery uses the same squash instead:
  `addTerrainFar(shader)` (terrain/material.ts) on its materials, `FAR_SQUASH_PARS` + `HAZE_AMOUNT_PARS` in the card
  shader → nothing it draws is clipped, at any distance, for one instance in an existing draw.
- `src/core/Lod.ts` = `ctx.lod` (ILod, optional GameContext member, created by feature `src/features/lod/`, evaluated
  in its uiUpdate = after the camera): `add({ owner, ax, ay, az (ABSOLUTE), radius, near?, mid?, far?, impostor?,
  material?, yaw?, scale?, nearMax?, force?, centerY?, onLevel? })`, `update`, `remove`, `setSilhouette`, `levelOf`,
  `bakeImpostor(kind, object)` (Promise), `impostorReady`, `material` (default: vertex colours + far squash/haze; a
  missing `color` attribute is ADDED to the caller's geometry), `enabled`, `tint`, `forceAll`, `stats`. Spec numbers
  (full 220 / mid 60 / far 12 / cull 1.5 px, ±12 %, every 4th frame staggered) live in `CONFIG.features.lod`. Cull
  past `quality.farViewKm` × clamp(radius / 250, 1, 2) (the spec's 25 km wonder on medium's 20 km needed it).
  mid / far = one Z03 InstancedPool per geometry + material (frustumCulled off: squash), disposed when unused.
  Quality presets got `lodBias` 0.8 / 1 / 1.25 (src/config.ts).
- `src/core/Impostor.ts` (ImpostorAtlas, owned by the service): pages = WebGLRenderTarget(size², count 2) MRT
  (albedo+alpha, normal from screen derivatives), 16 × 16 grid (row = kind, col = elev × 8 + az; 128 px views at
  2048, 64 at 1024), bake = GLSL3 ShaderMaterial swapped onto the borrowed object (4 views per ctx.tasks slice, the
  object's parent / transform restored after EVERY slice), cell via `rt.viewport/scissor` (NOT renderer.setViewport:
  that multiplies by the canvas DPR). Cards: InstancedBufferGeometry quad, `iPos` LOCAL (noOriginShift, rewritten
  in onOriginShift from Float64 ABSOLUTE copies), `iCard` (row, radius, yaw, birth → 0.45 s dither fade-in),
  upright billboard, 4-tap view cross-fade, live sun on the baked normal, terrain haze.
- `src/features/lod/`: `skyline.ts` `Skyline` (any city: SkylineBox = a world BoxPart fits) + `homeCitySkyline`
  (World `layout.boxParts` ABSOLUTE, D02 set 'city', `buildings.hiddenLots` for restore): tall parts merged, inset
  boxes, vertex shader collapses boxes nearer than cut0 × camera far and dithers to cut1 (per-building hand-off with
  the real ones), night window grid → averaged glow when sub-pixel, 'citydamage.down' → stump (in-place y edit +
  addUpdateRange). The LOD entry exists only while some box can be past the cut. Public API
  `ctx.features.lod.skyline(owner, boxes, opts)` → handle { fell, stand, count, dispose } (nobody uses it yet: neon
  city has its own skyline). `demo.ts` Lantern Spire (`lod demo [km|x z|clear]`, 4 max, streamed cylinder collider,
  target provider 'spire'). Commands `lod [stats|on|off|force <lvl>|tint|demo|skyline [on|off|fell]]`, agent state
  `lod`, `?lod` (tint) / `?lod=<level>` (spire 3 km ahead forced to it). Fragment `public/endpoint/features/Z04.md`.
- The one smoke run (`--params lod=imp`): no shader / page errors; the spire is NOT visible from the ground at 3 km on
  medium: the W04 near haze is ~98 % there (as for the terrain). It reads from altitude (haze × exp(−h/2600)).
- Follow-ups: nobody registers content with ctx.lod yet (wonders / ships / sky traffic have their own far tiers);
  ships' far tier (Far.ts, LOD2 meshes) could become impostor cards past ~6 km; Z10's governor may lower `lodBias`.

## ASK-T8 · missile trails on Z06 shared ribbons (2026-12-17)
- `src/missiles/MissileFx.ts` now takes `(scene, fx?)`; MissileSystem + carcannon Shot pass `ctx.fx`. Live smoke =
  `fx.ribbon` kind 'smoke' (width 1.25·k, nuke 2.2·k, life 3.2 / 5) + a short additive 'tracer' ribbon (hot exhaust
  streak, 0.2 s / nuke 0.32 s) per missile: a salvo adds 0 draw calls (fx-ribbons is one draw for all). 2 ribbon slots
  per missile (quality `trails` cap, default 96).
- The path is still recorded (CPU arrays) so `replayAt` draws the trail exactly as it was: the per-trail strip mesh is
  built LAZILY in the replay (or live when `open()` = -1: ribbons off / full → old pre-Z06 path). One shared strip
  material (`getStripMat`), warmed at MissileSystem init (`missileFxWarmItems`). The crash replay's uCut hides the
  ribbon segments born in the replayed window, so there's no double trail.
- Not switched: `src/features/weapons/Trails.ts` (X01 rockets) is already one pooled draw call; meteors' Trail.ts is
  F04's. Edge: fx.clearAll / quality resize frees ribbon ids while a missile flies → its pushes may land on another
  owner's new trail until the missile ends (Ribbons has no generation counter; harmless visually).

## IN-my19c4vy26 / FR-0013 (weapon blasts in water started a tsunami, 2026-12-24)
- Cause: E04 listened to `damage.hit` on water with radius ≥ 30 m; bunker busters (32 / 45), the sky lance (60), a ship's
  magazine (110) pass that. `TC.minBlastR` is 250 now = nukes only (Sunbreaker 280, full 700). `tsunami auto on|off` = `TC.sources`.
  A plane crash ≥ 5 GJ at sea still starts one (E04 spec): `tsunami auto off` for such a scene.
- Pale sheets, read from the code: the tsunami ring passing under a low camera; F02's band over water (foam colour, full alpha)
  and its steep quads between a bridge deck (`groundHeightAt` answers the deck) and the sea. Now `SHOCK.water` (alpha 0.35, fade
  25 → 115 m from the camera) and no band where the height jumps next to water (`writeRing`); no wet puffs within 60 m of the
  camera, no lens dust over water.
- T8's fx, small hooks: `WaterRings` fades 3 → 24 m, `ParticlePool` WATER / MIST sprites > 4 m fade by their size, F01 'small' blasts
  now splash (class 'splash', one ring; not when crowded).
- The scene in FR-0013.md was not filmed (build rule).

## IN-my1a3kkn27 / FR-0014 (`airship off`, 2026-12-24)
- `AirshipSystem.setAmbient(on)` flips `ACFG.airship.ambient`; an ambient ship = `cruise > 0` and not the player's (Become zeroes
  cruise, `spawn` / `airship …` ships have 0), so off leaves scene-made ones alone. God item `aircraft.noAirship`.
- The FR-0009 batch reset restores CONFIG and god switches, so no `filming.reset` handler. Keep `on|off` in the command doc: the
  reset reads it as a setting and then does not run `airship off` as a "stop".

## IN-my1pdncw38 / FR-0025 (`hit me`, 2026-12-24)
- `src/features/planehit/` (postCamera): `Plume.ts` = analytic puffs in the frame of the burning part (world particles are 5 m behind per
  film frame at 144 m/s), one shader, uMode 0 = the hit, 1 = the canopy wash (cockpit view only). `index.ts` = slots (3), glance, command.
- Sound + fireball = `planeExplosion` with `replay: true`: audio, fx play it, every damage / push / director / log handler skips it. Keep its
  radius < 4.5 (F01 `decorate` adds a shock ring above that, which shoves the plane). The film log has its own `planehit.hit` hook.
- The glance turns `engine.camera` after the rig (absolute: from where it looks now to the part), only in view 'cockpit' without an override.
- `blast … here visual` in flight calls `ctx.features.planehit.fromBlast` (hook in T8's blast command).
- Smoke run seen (flash over the canopy, chase view, smoke past the canopy). Headless at ~1 fps a frame gives features dt 0.1 but physics one
  step: visual clocks run up to 6× ahead of the flight there, so a "1 s later" shot shows the effect several seconds old. Film mode is exact.
  The full 2 s look at the wing and the plume at true airspeed (now from `state.velocity`) were not seen after the last change.

## IN-my1qbwj439 / FR-0026 (hits on a structure over water, 2026-12-24)
- `src/fx/water/standing.ts`: `onStructure(ctx, p)` = water under p AND a solid collider (building / staticProp / road / ground) between p and
  the water, or a wall within 1.5 m. Ships are tagged 'misc', so they still splash. Colliders stream (450 m): a far roof is not seen.
  **Ask before the damage** (it removes the roof): `blastAt` and D01 `applyAt` ask first, the answer is memoised for the frame (uTime + exact
  position). `wasStructure` = the same for replays. `mostlyLand(x, z, r)` = a pond for a blast of that size (nukes).
- Users: `Fx.blastSurface` (`surf.over`, surface null like a high roof on land), `Fx.explode`, D01 `surfaceOf` ('air'), F02 spawn, O01
  `damBurst` + `lightRing`, waterfx steam / nuke hole.
- `WaterRings`: per centre 32 bearings feel for the bank ahead of the front (64 `waterAt` per frame for all rings); what is not known to be water
  is not drawn, `waveAt` is 0 behind the bank, `bankAt` drives the shore spray (amp × bank / 40 m). The mask is `uRM` (64 vec4 uniforms).
  Every `fx.waterRing` caller gets it: a ring whose centre is on dry land is invisible.
- `splash clear` = `WaterFxSystem.calm()`; `tsunami stop`, `shockwave clear`, `cleanup` clear the rings too.
- Smoke run: boots on High, no shader / page error (the ring mesh is a warm-up mesh, so its new program was compiled); its screenshot timed out
  (machine 87 % busy), so nothing was seen on screen: neither the planner's garage-on-a-pond scene nor waves ending at a bank.
