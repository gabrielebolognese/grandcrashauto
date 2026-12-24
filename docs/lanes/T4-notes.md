# T4 · Wonders & disasters: lane notes

The memory of this terminal across sessions. Every session reads it first and updates it before finishing.
Keep it short and current: what exists and where, gotchas, decisions, follow-ups. Remove what's stale.

## Built
- **T4-N09 Deep Freeze** — `src/features/deepfreeze/` (feature `deepfreeze`, fx slot order 7, ids ['T4-N09']; API
  `ctx.features.deepfreeze` = DeepFreeze (Freeze.ts): `start(strength, LOCAL at, f0?) / thaw(flash) / freezeTheWave(LOCAL
  beach) / cleanup / status / waveTarget`; events `deepfreeze.phase`, `deepfreeze.wave`; command `deepfreeze …`
  (aliases polarblast, iceage: `freeze` is god-stasis'); chaos 'deepfreeze'; E08 act "THE COLD" (A[4] − 8, lvl ≥ 2)).
  - The frozen SEA is the ocean grid itself: **T4 hook in T3's src/world/env/Ocean.ts** (`FREEZE_GLSL/UNIFORMS/TOP` from
    deepfreeze/hooks.ts: disc x z LOCAL r amount → B08 sea-ice shading without leads, waves + O01 dips flattened, lift
    0.35, grey slush band). Physics = SeaIce.ts: toroidal 13×13 grid of 24 m cuboid tiles (parentless, moved with
    setTranslation, enabled where waterInfo sea/lake under the tile ∩ disc), chained `SEA_ICE.solidAt/groundAt` (B08
    hooks: buoyancy / water / deep-water reset see ice), grip layer (0.35 on tiles, 0.6 snowy land inside), pressure
    ridges (ABSOLUTE 260 m lattice, ridge pool instances + one convexHull prism collider each).
  - Bodies.ts: ball query (PROP|PARKED|NPC|DEBRIS) round the player ≤ 220 m, slow 0.6 s → FIXED, shell = 1 InstancedPool
    (rounded faceted block scaled to the collider box); shatter = proximity of your vehicle (closing > 6 m/s), any D01
    hit (`damage.hit` listener), horn ring, flash thaw; chain to neighbours; `spent` set stops re-freezing. People =
    `npcs.freezePeople` + `ragdolls.freezeWithin` (1e5 s), thaw via `ragdolls.thawWithin(…, shatter)`.
  - IceWave.ts: E04 exports added (`Wave.crest/setFrozen`, `TsunamiSystem.liveIds/freeze/resume/crest`; crest valid 1 =
    open front, 2 = surge front). Curl profile table PS/PY (clockwise: inward normal = (dy, −ds)), 9 m stations, slabs
    per 27 m strip streamed via `colliders.addStatic('deepfreeze.wave')`. Thaw cracks it at 35 %, resume(0.7).
  - ShipLock.ts: `ships.grab` (held kinematic) + crust heap in the ridge pool; thaw = `hold.release`. Maw: `freeze(on)`
    (T4 own: held shape, no forces, ice colours via Funnel.setIce). Eruption: `crust(ax, az, r)`. Snow = GLOBAL uSnow /
    uSnowLine written after env (max / lerp). Sky preset `deepfreeze` + `env.setParticleOverride` snow = diamond dust.
- **T4-N01 Supercell** — `src/features/supercell/` (feature `supercell`, fx slot order 3, ids ['T4-N01']; API
  `ctx.features.supercell` = Supercell (Storm.ts): `spawn({intensity, at LOCAL, mode, yaw?, over?, back?}) / end(now) /
  setMode / steerTo(abs) / setHail(0..3|null) / tornado(instant) / startRide / coreAt / stageAt / updraft / inInflow /
  status`, `.bursts.trigger(local?)`, `.hail.dropBoulder(x, z, size)`, `.ride.skip()`).
  - Storm position / heading ABSOLUTE (no shift handler needed); hail SoA + ride shell pieces LOCAL (shifted in the
    `originShift` handler). Core = storm centre; updraft / wall cloud = right flank 0.45 R, rear 0.2 R; inflow band =
    [R, R + 1 km] ahead (dot > 0.2). Auto-ride needs: in the band, grounded or AGL < 400, moving toward the core
    > 6 m/s for 2 s (so a hunting storm rolling over a parked player never lifts it), 60 s cooldown, god toggle.
  - Cloud.ts: 4 meshes, all opaque DoubleSide except the shafts (depth clamped to the far plane, `noOriginShift`,
    LOCAL uniforms): tower+anvil lathe from a PROFILE table (core weight, anvil weight, height fraction, kind), shelf =
    one arc tube mesh (not instanced), wall cloud + funnel stub lathe, 4 billboard shafts (slot 3 = downburst bomb).
  - Hail.ts: visual stones 1 InstancedMesh (octahedra, direct matrix writes), rays with an own RAPIER.Ray (≤ 24/frame),
    player-car dents via `PlayerVehicle.dentBody` + `damage.breakGlass` (duck-typed private), boulders = Rapier balls
    (CCD, tracked with onRemove, 1 InstancedMesh), impact = sudden decel or ground → D01 crush + D04 crater + D06
    shardBurst. Carpet = RGBA vertex-colour grid round the PLAYER (snapped, keeps snow on recentre), grip through the
    thin-ice `addIceGripLayer` (no T6 hook needed).
  - Downburst.ts: ring = 1 instanced torus ShaderMaterial; felling = `terrain.blastTrees` along radial lines (≤ 4/frame),
    pushes = D01 annulus 'impact' every 0.4 s, plane shear on `planes.body` (private, duck-typed) + sky traffic
    `damage` + `markHit` (≤ 2 per burst).
  - Ride.ts: car = T6 `lockTo` (CrashLab's lock), plane = P01 `rideFrom` (catapult follow), others `control.place`
    per step; camera = `cameraRig.setOverride`; DOM veil / frost / flash overlay (class keep, z 40); car `invincible`
    during it, `wreckCommand('fix')` after. Fall lands 250 m downwind of the lift point (streamed ground). carReset aborts.
  - sound.ts synthesised (bed, hiss, rattle, wind loops; ticks / thud / boom / creak buffers). Sky preset `supercell`.
  - Extra touch: rooster tails of ice behind the car on the hail carpet (Hail.tyreSpray). E08 Apocalypse act 1 forms a
    severe / monster supercell 5–8 km out heading over the centre (`stop()` rains it out).
  - Registered: command `supercell` (alias stormcell), spawnables `supercell.strong|severe|monster` (group Storms), god
    items (Chaos → Supercell), chaos `supercell` (Mayhem+, 4–8 km, hunts at Apocalypse when near), Codex T4-N01,
    action `supercell.skip` (pad INTERACT, gated) + context button SKIP (touch).
  - N01-b polish: hail stones spawn 55 % within 35 m of the camera + speed streaks; `Hail.panic` (npcs.scare waves
    golf+, traffic.panic baseball+), `roofTiles` (CHIP/SOLID terracotta|slate by 12 m cell hash), headlight pops via a
    T6 hook `Headlights.broken[2]` (src/vehicle/Headlights.ts, marked; cleared on carReset + ride fix via `fixLamps`).
    Downburst `fan()` reads D05 `ctx.fire.grid` clusters (duck-typed, ABSOLUTE) → spot fires ahead + embers. Cyclic
    wall cloud: `Storm.cycle / occlude()` (rope-out → 10 s occlusion with shaft 2 wrapped round the old point → next
    CYCLES offset, 14 s reform; `supercell cycle`, god item). Ride: `Cloud.hole()` (uHole: discard on anvil kinds 2–3,
    sunlit rim) + `env.cloudHole` at the pop, F17 deck hole on the way down; planes: own `PlaneFailures` (thrust 0)
    + compressor-stall bangs, released 2.2 km AGL nose-down at 1.45 × stall (relVel/relYaw via rideFrom's false
    return), staggered relight over 3.5 s, then failures cleared if still ours. Shelf noise seam fixed.
  - Follow-ups (unverified in a browser, user rule): every shader's look, hail density on a real GPU, ride camera
    framing, carpet z-fighting, the lens emissive stays lit on a popped headlight (only the spot dies), no F11
    cineGround crunch, a released plane's recoverability (jumbo at 2.2 km nose-down).

- **T4-N02 The Maw** — `src/features/maw/` (feature `maw`, preVehicle, ids ['T4-N02']; API `ctx.features.maw` = MawSystem:
  `open(localX, localZ, size) / close(s) / endNow / startDrain / spout / feed(n) / escape / setBlowhole / status`).
  - `shape.ts` = THE surface (pure): base = still − dipB (drain) ; rel(r) = min(funnel, −dipA) + lip. Funnel.ts's vertex
    shader computes the same from uniforms (uC/uS/uDA/uDB), FunnelCollider samples it (trimesh 48×20 via
    `colliders.addStatic('maw')`, member WORLD / filter ~WORLD so ship hulls never touch it, rebuilt on shape steps).
  - Hooks in T3 files (both marked `T4 hook (T4-N02)`): Ocean.ts `uMawHole` (= `OCEAN_HOLE` in maw/hooks.ts, the ocean
    grid discards inside the rim; the funnel mesh draws there), Terrain.waterInfo → `MAW_WATER.fn` (inside the rim the
    level = the wall − 1.2 m and the current = the vortex: ships / buoyancy / planes float IN the funnel, cars drive ON
    it). Tyre grip on the wall through thin-ice's `addIceGripLayer` (else the wheels read 'water': grip 0.45 + 5 m/s² drag).
  - A W06 crater (rim 0) under every Maw so the seabed, its heightfield colliders and the car's kill floor sit below the
    funnel; lakes cap it at ~0 m absolute (cells under −3.2 m are not drawn → a drained bed would show the void) and cap
    the funnel depth to it. Craters stay after close (invisible under water).
  - Flow: 4 Hz ball query (1.3 R) → 64/40/24 nearest to the camera, impulses k·m·(v* − v); ships ≤ 8 freed with
    grab+release, mass capped 5e6, heel torque; long hulls `ships.split(id, 0.5)` at the lip; throat = setEnabled(false)
    → Blowhole queue (Blowhole.ts) → re-enabled + launched 60–90 m/s up with a cataclysm column (`events: false`, else
    E04 makes a tsunami). Player car: 2 s DOM dark dive (held at the throat) → launched 77 m/s out of the Blowhole.
  - Drain.ts: dip slot 1 (radius 3 × lake R, 0.6 m/s, ≤ 60 m = O01's clamp), BatchedMesh bed props + cuboid colliders,
    refill 12 s + converging spray ring → 'huge' column. Funnel fades as a lake empties (spinE). Dip slot 0 = the sea
    sag round the rim; both re-issued every frame (LOCAL) — a tsunami (E04) fights for the same 2 slots.
  - Registered: command `maw` (alias whirlpool), god items maw.whirl/maw/abyss/drain/blowhole/spout/feed/close, spawnable
    `maw`, chaos `maw` (Wild+, water 600–3000 m, closes after 70 s), Codex T4-N02, places `maw` / `blowhole` (provider),
    targets maw/whirlpool/throat/blowhole, context button ESCAPE (touch). carReset closes it ONLY when it has you
    (teleports emit carReset too).
  - Follow-ups (unverified in a browser, user rule): shader look, wall drivability (grip 0.95, collider friction 0.12),
    ship heel / split feel, lake drains on real lakes; no far decal LOD (> 3 km the funnel itself draws), no fantasy
    throat glow (uGlow wired, never set), no ragdoll C03 launch for people (bodies only), F06 chaos lives in index.ts.

- **F13 Earthquakes & sinkholes** — `src/features/quake/` (feature `quake`, preVehicle). `Quake.ts` QuakeSystem
  (phases P/S/tail, a = 0.4 g·10^(0.5(M−7))/(1+d/2 km); nearest ≤ 20/40/60 dynamic bodies round the PLAYER rescanned
  every 0.5 s, oscillating shoves + jolts in fixedUpdate; D01 'shake' every 0.5 s (glass, D02 chunks, E05 slides react);
  weak lots → `cityDamage.collapse` one per 1.5 s; liquefaction = parked/prop bodies set kinematic + lowered, R releases;
  aftershocks / surprise sinkhole via a pending queue; emits `quake`, `heavy.quake` (parking alarms + E05), `bigMoment`,
  F02 shockwave). `Fault.ts` (one ribbon mesh per crack revealed by draw range, segments ordered by distance from the
  epicentre; effects per point passed; W06 trenches outside flat zones; geysers in the fx main pool). `Sinkhole.ts`
  (fake pit = InstancedMesh void discs, noOriginShift + matrices from ABSOLUTE; swallowed bodies lose G.WORLD in their
  collider filters, originals kept in Float64Arrays; 25 m down → setEnabled(false), the player → requestReset; real W06
  bowl on open unpaved terrain, 6 crater cuts summing to 0.45 r). `sound.ts` own rumble bed + F11 `cineGround` tear/crunch.
  Hooks: T2 `CameraRig.vibrate(amount, s)` (+ optional `ICameraRig.vibrate`), T6 `PlayerVehicle.groundless(on)` (+
  optional `IPlayerVehicle.groundless`; reset() clears it). Chaos: overrides catalog's 'quake' (imports catalog first),
  adds 'sinkhole' (road, minLevel 2).
- **O03 Easter-egg islands** — `src/features/eggs/` (feature `eggs`, postVehicle order 4, ids ['O03']).
  - Pure placement + island masks: T4 hook section "O03 · egg slots" in T3's `src/terrain/gen/islands.ts` (`EggSite`,
    `eggSlots(seed)` = the 8: slot k at 9 + 3.5·k km on a seeded bearing, spiral-snapped (500 m steps, ≤ 10 km) to sea
    ≥ 1.5 km + land offshore, clear of city front / ferry line / airport / home volcano / each other; `eggsInRect` adds
    rare repeats beyond 45 km (12 km cells, chance 0.15, same kind ≥ 40 km: lower hash roll gives way)). O02 islands keep
    clear (`eggRoom` in candAt + buildIsland's space). `islandSample` evaluates eggs first (EGG_NB per 4 km cell, built
    in `neighbourhood()`), so height.ts / shading / colliders / horizon see them. Masks + layout numbers in
    `eggs/gen.ts` (import-free: workers load it): plateaus (isle codes 2–5 for the look; code 5 + k = 1 = pale strip,
    no scatter), car outline SDF (wheel / windshield lagoons, roof), UFO crater mesa (top 14), duck viewing islet.
    DEVIATION: `islandsInRect` does NOT return eggs (other consumers switch on O02 types): use `eggsInRect`.
  - Live: `system.ts` (far silhouettes ≤ 800 tris per egg within 13 km, near model built via ctx.tasks within 3.5 km,
    dropped past ×1.3 → comes back intact, first-sighting toast < 2 km + saved `seen`), `egg.ts` (base: anchor, egg
    frame = three rotation.y = yaw, fixedBox / fixedMesh colliders, EggBatch), `paint.ts` (Painter: flat vertex-colour
    primitives, `at(m, fn)` sub-model placement; EggBatch = matte / gold / glow BatchedMeshes, parts = instances that
    move together, glow tint via setColorAt), `models.ts` + `far.ts`, `aim.ts` (pure aim points + arrival poses),
    `surfaceNets.ts`, `sound.ts` (squeak / strike / UFO hum / clack, synthesised), `config.ts` (CONFIG.features.eggs).
  - Builders `build/*`: duck (1 buoyant body, tether, righting torque, D01 launch), bowling (lane deck + gutter + wedge
    hull colliders: terrain colliders only exist near the player; ball fixed until a car is within r + 4.5 m or a D01
    hit > 50 → dynamic + launched at `ballLaunch`; pins asleep, `onFreeze: () => false`, thawNear as the ball arrives;
    STRIKE toast + slow-mo), domino (1 InstancedMesh; bodies ≤ 1.5 km created 40/frame, floor cylinder collider;
    hand-off kick when a domino passes 19° keeps ~7/s; scripted pivot wave beyond; one D01 destructible knocks over
    everything in a blast's reach), skull (surface nets 6 m visual ~25k tris + 11 m trimesh collider with wider
    tunnels; yaw faces the `fly … target` default approach: south when az > 150 else east; eyes flare on a pass),
    pyramid (D03 register, 5 segments, stageDelay), dummy (D03 column 6 segs, gold), ufo (D01 sum ≥ 2000 or car ram →
    3 s power-up → F01 huge 'neon' blast + own green ring/dome meshes + applyRadialImpulse + W06 crater 46 m → halves
    part and sink), car (2 lighthouse D03 columns, taillights / plate glow).
  - Hooks in other lanes' files: `PlaceDef.category` += 'egg' (src/game/registry.ts), Teleport CATEGORIES 'Easter
    eggs' (teleport/places.ts) + CAT_WORDS egg/eggs (teleport/commands.ts).
  - Commands `eggs [list] | reset [id] | go <kind> | hit <kind>`; state `gca.json().features.eggs`; target provider
    (duck skull bowling/pins pyramid ufo/saucer dummy domino "car island"; `target car` alone stays the player's car);
    aim provider (live duck height). The one smoke run (default city drive): no page errors (workers fine).

- **E03 Lightning vs planes** — `src/features/stormstrike/` (the shared strike core for F05, E01, E08, B25).
  - `BoltPool.ts`: ONE draw call for every bolt + the St. Elmo corona. Region 0 = corona (rebuilt ~25×/s), regions
    1..6 = bolts. Indexed ribbon strips; the vertex shader faces them to the camera, floors width to pixels, adds the
    per-slot attach offset (bolt stays on a 250 m/s wingtip) and clamps depth so the far plane never clips a bolt.
    Per-slot uniforms (alpha / leader grow / tip / colour) animate leader + 3–5 return strokes without re-uploading.
    `aA.z < 0` = soft glow blob (lit cloud patch at the origin, impact glow, corona halo, sprite head).
    `onStroke(slot, k, end, energy)` fires on each return stroke (k = 0 → impact).
  - `StormStrike.ts`: the system + public API `ctx.features.stormstrike` (`strike(o)`, `strikePlayer`,
    `strikeCrosshair`, `sprite`, `magnet`, `rate`, `status()`, `pool`, `targeting`, `planes`). Storm scheduler
    (`env.stormEffective` ≥ 0.3, yields to B25 via `ctx.features.biomeStorm.realmWeight > 0.5`), magnet scheduler
    (3–6 s, any weather), red sprites above 3 km, St. Elmo warnings (≤ 3 pending, corona on the closest), impacts
    applied on the first return stroke (flash, fx light < 600 m, shake < 800 m, `lightning` thunder event).
    Events: `strike {position, target, part?, superbolt}`, `strikeWarning {position, seconds, player}`.
  - `PlaneStrike.ts`: part charges per TrackedPlane (WeakMap), exposure weights (charged parts re-attract ×2),
    failure table → existing plane flows (explodeEngine / breakWing / breakJoints / explodeTail / explodeMiddle /
    explode). Engines: fire → re-hit fans the fire → 3rd failure tears it off. Sky planes via P04 `ctx.skyTraffic`
    (`byId`; `sky(id, true)` = `pin` for one-off API strikes, never per frame) and its HP model (`damage(id, part,
    charge × 100)`): E03's own failure table only runs for your plane. Jolt torque + slow-mo on hits.
  - `Targeting.ts`: height − 0.5·distance over buildings (CityData), towers (`ctx.towers.list`), D01 `query`,
    terrain trees (T3 `terrain.treesNear`, circle ≤ 48 m: a tree can't win beyond 2× its height), sky traffic, player
    car, crowds (`npcs.crowdSpots`), roof/parked-car ray, water, ground. `treeAt(x, z, r, out, w)` = tree target.
    Tree targets: kind = sub = `'tree'`, position = the crown's tip, height = the tree's (foot = y − height), ref null
    (the struck tree is felled at impact, so chains / re-picks find the next one).
  - `Outcomes.ts`: car stall → 2nd hit explodes (`game.explodeOrReset`), crowds (`npcs.xray?` + NpcSystem hook),
    towers (30 % top blows via legacy `explosion` event), roofs, water ring (fx glow pool) + stunned fish, ground
    fulgurite (fx decal pool) + trees split & burning (`terrain.blastTrees` + `fx.fuelFire`), radial shock;
    `case 'tree'`: crown sparks, ground effects at the foot (F05 takes the felling via TOOK.TREES).
  - `commands.ts`: `lightning strike|magnet|rate|sprite|status`; agent words arrive lowercased (part names mapped back).
  - Env members it uses are W07's now (`stormEffective` = max(world storm, sky-preset storm floor), `addFlash`,
    `suppressAmbientLightning`, `lightningRate`; T3 replaced the old T4 hook, no T4 code left in src/world/env). W07
    adds (lightningRate − 1)× extra bolts through `strike({ source: 'sky' })` unless `biomeStorm.realmWeight > 0.5`.
    Hook in another lane's file: `src/npc/NpcSystem.ts` (`strike` event knocks people flying via `onExplosion`).

- **F05 Lightning strikes** — `src/features/lightning/` (order 1 in the fx slot: after stormstrike).
  - Installs itself as E03's outcome **layer** (`stormstrike.layer`): runs on every ground impact BEFORE E03's
    outcomes and returns a `TOOK` mask (people / car / trees / hero) so E03 skips those parts. `strike` event has
    `deferPeople` (F05 x-rays first, knocks 0.22 s later) and `source` ('around', 'chain', 'command', 'storm', …).
  - `AroundMe.ts`: scheduler (8/min, 2–30, phones ≤ 10, + `chaosRate` for F06), 6 candidates over 6 frames,
    60 % cone strikes, ring 40–400 m (300–2500 flying), crowd ×1.5 / car ×1.3, lightning rod (tallest tower in ring,
    3/(3+6) share, glows), `burst(n, s)`, plane strikes via `strikePlayer` when flying.
  - `Outcomes.ts`: people via the `lightning.zap` event (NpcSystem T4 hook lists pelvis positions → XRay skeletons,
    then knocks), car electrics (sparks ×3, alarm via `lightning.sfx` → Audio T4 hook, lights/turbo via PlayerVehicle
    internals until T6's `vehicle.zap`), trees (blastTrees + D05 `fire.ignite` / fuelFire + bark chips), hero
    (`hero.charge?(1)` + aura), Lichtenberg burn figure (glow + decal pools), chains (`Targeting.pick` `exclude`;
    trees continue a chain but never start one), tree hits (`treeHit(foot, sup, h)`: blastTrees centred 0.6 m BESIDE
    the trunk so it topples across the view + `trunkScar` spiral of current down the trunk, steam + pop; slow-mo < 60 m),
    blasts (F01 `fx.blast` tier small/medium, ball = style 'neon'; fallback explosionEx + legacy event).
  - `BallLightning.ts` (≤ 2 orbs, glow pool + pooled fx light), `XRay.ts` (1 InstancedMesh, +1 draw while visible).
  - Uses landed APIs: C01 `npcs.xray` (dark bodies), T6 `vehicle.stall` (E03; F05 then leaves the headlights alone and
    only drains the turbo), T5 `features.traffic.wake(handle)` (struck traffic car coasts to a stop) + `panic(p, r)`,
    D01 `damage.apply/query` (electric damage; lightning rod also picks D01 structures/wonders ≥ 30 m).
  - Sounds: `lightning.sfx` {alarm | pop | zap} → Audio T4 hook (zap = a train of Sfx.pop crackles; F11 may replace).
  - E03 additions it uses: `StrikeOptions.exact`, `arc()` (BoltKind 'arc': no flash/thunder/impact), `playerPos()`,
    command extensions `extendLightning / extendLightningTarget / extendLightningState` (stormstrike/commands.ts).

- **F04 Meteorites** — `src/features/meteors/` (fx slot, order 2). API `ctx.features.meteors`: `drop({ target, size,
  from?, angle?, eta?, breakup?, air?, skyPlaneId?, playerPlane?, homing? })`, `shower({ center?, radius, count,
  seconds, bigShare, giantShare })`, `showerLoop(on)` (god toggle), `stopShower`, `cancel(id)`, `cancelAll`, `status()`.
  - `Meteors.ts`: object pool of 16 rocks on an ANALYTIC ARC (exact ETA: `arcAt(u)`; circle through S and T bulging up
    by `curve`°; past T → free flight under gravity). Fixed-step `collide()`: ground/water height (sampled every 6th
    step above 900 m AGL), ONE Rapier ray (WORLD) per step, sky planes (`ctx.skyTraffic.all()`; P04 `damage` 900 /
    8000, plane-aimed drops `pin` the flight 90 s) + your plane
    (segment-point distance), the player on foot/hero (`control.active.focus`). Plane / homing rocks re-aim by sliding
    S/O/T together (`reaim`). Impact → `fx.blast` (source 'chaos.meteor'), `ctx.craters?.add` (D04, duck-typed) else
    fallback (scorch decals + molten glow + D01 rubble rim piles for big+), `fx.plume?` (F10), water fallback
    (`fx.splash/steam` unless `CONFIG.features.waterfx`), ejecta (SoA, 64, ballistic; small blast ≤ 6/s + mini crater),
    car launch on near miss, `meteorImpact`. Airburst (big/giant only, random drops): fragments = free-flight rocks.
  - `skies.ts` (W07 presets, registered on import): `meteorSky` (replace, sun el 2°) = an extinction rock's last
    `skyOrangeS` s; `aimMeteorSky(dir)` rewrites the preset's `light` / `glowDir` az/el EVERY FRAME (W07 reads preset
    fields at use time: registered by reference) → the rock is the key light, shadows sweep away from it. Weight =
    skyK through W07's `env.skyOverride.setHandleWeight` (duck-typed, throttled Δ 0.01: W07's lookup is a find()).
    `impactWinter` (tint: ash lid, dim orange sun ×0.18 disk, ash precip 0.6, weatherCeil wind 3.5) via `ImpactWinter`
    (one handle, max weight, hold extends, release 25 s): extinction [1, 80 s], giant [0.4, 18 s] (`MC.winter`), API
    `meteors.winter(s, w)` (E08 aftermath / E09 should call it), command `meteors winter [S] [weight W] | off`, god item.
    The old fallback sky-glow dome is gone (W07 is core: the push always works).
  - `MeteorMesh.ts` (rocks InstancedMesh + sheath instanced streak/head + extinction sky-glow dome), `Trail.ts` (all
    ribbons in ONE mesh, collapsed pairs between ribbons). Everything depth-clamped (`clip.z ≤ w`) and drawn in the
    transparent pass so 10 km rocks are never clipped nor painted over by the sky.
  - F03 director: `ctx.director.request({ subject: m.proxy, predictedAt: eta })` for called rocks (proxy = invisible
    Object3D under a `meteors.proxies` group, detached on landing); shower big ones emit `bigMoment` instead.
    `predictedAt` = seconds from now (F03's meaning).
  - Sounds: `meteors.sfx` {roar | boom | airburst} → Audio/Sfx T4 hook (`meteorRoar`, `meteorBoom`). The boom
    fallback stops once `CONFIG.features.cinesound.sonicBoom` exists (F11 plays the typed `sonicBoom` event).
  - Extra touch: `meteor big on me` hunts you (leads your car, re-aims until 2 s out) + pulsing impact ring. Hunting / plane-aimed rocks never ask the director (you need your camera to dodge).
  - W06 bowls: while D04 `ctx.craters` is absent, `crater()`'s fallback first cuts a heightfield crater
    (`cutBowl`: big / giant / extinction, not fragments; 'big' spends a token, 1 per 5 s, ≤ 6) so the decals and
    rubble sit on its floor / rim. Inside the city / airport flat zones W06 ignores modifiers (decals only).
  - `?meteortest` URL flag drops 3 rocks + a mini shower 1 s after autostart (the F04 smoke run used it: no page /
    shader errors, the director held its "WAITING FOR IT" anticipation shot on the rocks). Far rocks read as white
    points; ribbons + streaks now have pixel-width floors so the trail reads from 5–10 km.

- **F06 Chaos director** — `src/features/chaos/` (postVehicle slot). API `ctx.features.chaos` (`level`, `setLevel`,
  `rateScale` (G09 writes it), `trigger(id, {at, near, variant})`, `fireAll()` (E08), `stopAll()`, `news(text, tag)`
  (Y13 shares the ticker), `running`, `nextIn`), plus `placer` (used by custom placers in catalog.ts).
  - `registry.ts`: `registerChaosEvent(def)` / `registerChaosCombo(c)` (import from `../chaos/registry`; `override:
    true` replaces an entry: F13 must replace the built-in `quake`, D08 `gasmain`, Y02 `rain`). Each entry auto-adds
    a "Trigger now" god item `chaos.event.<id>`.
  - `ChaosDirector.ts`: chaos clock = game time while `state === 'driving' && input.enabled && !replay.active` (god
    menu / Codex block input → paused). Poisson gaps clamped by minGap (phones ×2 at Mayhem+), first event within
    `firstEventS[level]`, weighted pick (×2 for the level that introduces an event), `start()` = place → run → running
    list (duration / alive()) → `chaosEvent` → ticker → combos. Timelines via `o.after(s, at, fn)` (ABSOLUTE coords,
    pause with the clock, survive R). R (`carReset`) drops `pending` only. F05 `chaosRate` set per frame (F05 inits
    after us), 0 while paused. `?chaos=<level|all>` URL param.
  - `place.ts`: Placer (band 150–900 / 300–2500 flying, 70 % in the 100° camera cone, ≥ 40 m), `sampleRoad` = ONE
    weighted-reservoir scan of `world.data.roads` + `highways.graph` per placement, `nearestRoad`, `walkRoad` (walks
    across junctions onto the straightest edge), made-up street names (`roadName`), biome / district labels, arrows.
  - `catalog.ts`: lightning, storm (F05 burst), meteor, shower, plane + skyfall (→ `fallingPlane.ts`), gasmain (fallback chain: F01 medium + D01 debris manhole cover + flame jet +
    fuelFire + scorch every 25 m / 0.4 s along `walkRoad`), tanker (fleet boxtruck slewed across the lanes + huge blast
    + fire river), rain (fleet), pileup (traffic.spawnJam + blasts), quake (fallback: fissure decals, D01 'shake'
    pulses, radial jolts, car bucks, camera shake, gas mains under the city), airport (`airport ignite`), collapse
    (D01 'building' | 'structure' | 'wonder': today W02 border spires + airport fuel tanks; buildings when D02
    registers them), nuke (Apocalypse, 1.8–3.2 km). Combos: meteor→tanker/pileup,
    lightning→falling plane, plane→gasmain (its impact = `until − 12`: keep the plane run's duration = eta + 12).
  - `fallingPlane.ts` (`fallingPlanes(ctx)`, updated first thing in the director's update, disposed with it): P04
    sky traffic. `candidates()` scores every flight of `missiles.sky` (any tier, cruise only, 6–24 s out, heading
    error, big types, in view) + a ground-clearance check of the curve, then `skyTraffic.pin`; none → `stage()` =
    `skyTraffic.adopt` an airliner (jumbo at Mayhem+) out of view (diagonal from behind one side; `near`: across your
    road, ~40 m up over it). `control(id, fly)`: cubic Hermite from its pose to the target, ABSOLUTE x/z, T from the
    arc length (3 passes) → exact ETA; linvel = (next curve point − body)/dt, attitude from the curve (coordinated
    bank from the lateral accel, rate-limited roll, wobble, slip toward the dead engine), control surfaces, gear +
    flaps + flickering landing lights at s > 0.78. Story via `skyTraffic.damage` (engine fire at 0, torn off at 0.45,
    2nd engine at 0.66). HANDOFF 0.22 s before the ground → `markHit` (physics/breakup crash); crash detected per
    frame (`p.down` / under ground + 5 / 40 s) → huge blast at the impact height, fire river + scorch down the skid,
    D04 crater (duck-typed), 2 delayed tank blasts (ABSOLUTE queue). Variants: plane type | staged | flight.
    `effects.ts`: `boom`, `scorch`, `quality` shared by catalog + fallingPlane (no import cycle).
  - `sky.ts`: registers W07's `apocalypse` preset on import (tint 0.92, E08's colours, `clampSunElevation [-90, 9]` =
    a low blood-red sun all day, fire underglow, ash 0.3) and pushes it at weight `CC.skyTint` while the level is
    Apocalypse (`k` τ 2.5 s still drives mood.ts). Leaving the level after ≥ `CC.aftermath[1]` s (while driving) →
    `meteors.winter(CC.aftermath[0] = 45, 0.85)`. `mood.ts`: embers + ash around the camera (fx pools), EMERGENCY ALERT.
  - `Ticker.ts` + `chaos.css`: one DOM line, queue of 4, hidden in rec mode / `chaos ticker off`; phones: under the
    top bar (the bottom centre is the RESET button).
  - The one F06 smoke run (`--params chaos=all --mobile`): no page errors on desktop or phone, ticker + director
    filmed the events. It showed the linear-space gotcha below (the red sky read pastel at 80 %).

- **S01 Megastructures** — `src/features/structures/` (generic) + `src/features/wonders/`.
  - `structures/types.ts` (StructureType / StructureSite contract, pure), `structures/lattice.ts` (minimal pure
    `sitesInRect`: one jittered lattice per type, seeded chance, W02 ring range, `accept` → base height, airports win,
    guaranteed annulus sites first, then type priority; memoized per (type, cell)), `structures/Streamer.ts` (feature
    `structures` ids ['S01'], postVehicle order −5, dispose beyond 1.3 × view, hides everything when
    `terrain.suspended` (G07)). `registerStructureBuilder(typeId, …)`.
  - Z02 (ASK from T1, hitch tour: one 270 ms frame on arrival 60 km out = the COLD lattice scan in update()): every
    heavy step runs in ONE `ctx.tasks.enqueue('structures', step)` job (2 ms/frame, 6 ms behind the fade). update()
    only times the 0.5 s rescan + focus jumps (> 2 km restarts the scan at once) and drops far records. The scan
    (`scanJob`) walks every cell within max(view, `warmRadius` 72 km) nearest first (cell-centre distance, reused
    typed arrays): `cellSiteCached` (2 map lookups) else `yield* cellSiteJob` (lattice.ts: yields after every memo
    miss = one candidate's terrain probes, ~1–3 ms; `survivesJob` is the sliced overlap verdict, `survives` drains
    it; `memoGen` aborts stale jobs). Sites in view become pending records as soon as they are known; builds step
    nearest-first with half the slice while a scan runs. Abandoned builds get `job.return(null)` → Wonders.build's
    `finally` disposes the partial Wonder (before: a mesh added mid-build leaked when its site left the range).
    `settledRadius()` = radius around the focus where cachedOnly queries are exact (0 until a scan completes).
  - Lattice readers that must never stall: `sitesInRect(…, cachedOnly = true)` (no terrain probes). Wonders.places()
    uses it (Teleport menu / map / director); `resolve()` (`wonders go|hit|try`, `target arch`) goes through
    `nearestQuick` (settled radius first, full sync search only when nothing matches) + `siteByKey` for keys;
    `wonders go` calls `invalidatePlaces()` before `map go`. Wonder colliders: ≤ 8 new per wonder per frame
    (`COLLIDERS_PER_FRAME`, arriving next to a tether / ring wall built 60+ hulls in one frame). Ring-wall model
    yields every 4 arcs. Fixed: settle()'s shared AIRPORTS scratch was never emptied (grew forever).
  - Feature ids: `structures` ['S01'] (T1's ask: perf owners map to lanes by ids), `wonders` ['S01-wonders'] (a
    feature ID may have one owner: registerFeature reports duplicates), fragment renamed S01-wonders.md (health
    matches 'S01' by the 'S01-' prefix). The structures folder's header comment names the Codex (health regex).
  - `wonders/gen.ts`: pure dimensions + the 6 lattice types (arch r1–2 / 24 km, pyramid r2–3, sentinel r2–4, tether
    r3–4 + guaranteed 14–20 km, ring wall r3, monoliths r2–3; guaranteed arch 7–10.5 km, sentinel 12.5–16.5, pyramid
    21–26.5) + `aimOf()` (pure aim point). Models in `wonders/models/*.ts` are generators yielding per section.
  - `Wonder.ts`: one BatchedMesh per wonder (1 draw; every section an instance with mid + far-box geometry ids,
    `setGeometryIdAt` for LOD), fixed colliders within `colliderDist` (cuboid or `hull` convex hull), ONE D01
    destructible (kind 'wonder', centre = AIM point so lock-on missiles home on the keystone, a part per section,
    hp ∞, owner = the Wonder → its own crush never hits it). Kinematic collapse (D03 fallback): hinge groups (sag →
    torque-driven fall, ω ≤ 25°/s, members released tip-first), free bodies (gravity × gScale, tumble, ground contact
    from the box's lowest point), rolling boulders (`rollR`), riders (`attach`: eyes ride the hood), pose anims
    (`turn`), timers. Generic plan = topple whatever lost its support path (`rests`); the arch has its own (runs
    anchored at a foot sag about the stub's intrados edge).
  - `plans.ts`: monolith dominoes (rows radiate from the centre), tether (pods ping-pong at 40 m/s on the standing
    ribbon; a cut sends the top up with gScale < 0 and drops the rest in coils), ring-wall breach chain, Sentinel
    awakening (eyes flare → head turns 2.6 s → crack → hood falls, lands, rolls; `kindHit` on the head).
  - `Wonders.ts` (feature `wonders`, postVehicle order 2): builders, landing show (dust ring + column, D01 crush,
    `blastTrees`, shake delayed by d/343, `wonders.sfx` → Audio T4 hook), roll show, places (`wonder-<key>` = the
    GATE viewpoint ~7 km out, arrive heading → it), `findTarget` / `aimAt`, `hit()` (weak spot per kind), `?wondertest`.
  - `material.ts`: ONE shader for stone/metal/glow (aMat.x glow, aMat.y metal, ≥ 1.5 = ribbon with a ~1.5 px width
    floor below 16 km), section-space masonry + weathering, the terrain's depth squash (TERRAIN_UNIFORMS.uTSquash:
    order with the far terrain is kept), giant-scale haze (WONDERS.haze; max 0.8 in clear air, fog swallows).
  - `Dust.ts`: ≤ 256 km-scale puffs, 1 instanced draw, squashed + hazed like the wonders, CPU sim, origin-shifted.
  - F06 `collapse` chaos event on a wonder → `wonders.hitOwner()` (staged collapse from the weak spot).
  - **D03 decision (ASK-T6-mxq0t8zz):** wonders stay OFF `ctx.collapse` (km pieces tumble free, kind plans, own D01
    handle with weak spots / resist / keystone aim; D03.register always adds its own D01 destructible = a duplicate).
    D03's conventions on our engine instead (`WONDERS.d03`): `Wonder.stageGroup` = D03's stageDelay rule for
    `stageKinds` (pyramid only: statues / monoliths keep the rigid topple + dominoes), hinge tip past Mach 1 →
    `host.boom` (vapour, F02 air ring, `collapse.boom`, toast), `WondersSystem.beat` on landings ≥ 120 m (F02 ring,
    `collapse.impact`, bigMoment, one slow-mo dip per collapse < 4 km; `uiUpdate` releases the hold).
  - The one S01 smoke run (`--params wondertest --scenario idle --seconds 80`): no page / shader errors; the
    pyramid's stepped silhouette and the tether line read on the horizon. At ~10 fps the game ran ≈ real time, so
    by the screenshot the jet had flown past the collapsed arch.

- **B23 Neon realm** — def `src/terrain/biomes/defs/b23-neon.ts`, pure kit `src/terrain/neon/{kit,districts}.ts`
  (palette, `neonDistrictAt` Voronoi 2.5 km cells, salt 6100, colouring (i + 2j + k) mod 5 = all five within ~1.5
  cells; shared with B26 / B27 / W07), grid shader `src/terrain/neon/shader.ts` spliced into T3's terrain material
  (`st == 2` branch + NEON_UNIFORMS: beat, drop ripple `uGridWave`, burn mask window, `uNeonOrigin` = offset mod 3200).
  Live module `src/features/biome-neon/` (feature `neon`, fx slot order 5):
  - `realm.ts` system: blasts ≥ 30 m in a neon-sky biome → the drop (flash + ripple + glitch + surge + sfx); every
    ground blast burns the grid; `near` (biomeWeightNear 9 km, refreshed 1 s and on teleports) gates the kit.
  - `sky.ts` NeonSky: W07 owns the neon night (env preset `neon`: palette, retro sun pulsing on `NEON_UNIFORMS.uNeonBeat`,
    ringed planet, square stars, district tint + rain; reads `CONFIG.features.neon.sky` on|off|auto). NeonSky only
    mirrors `env.sky.weights.neon` (biome, forced or pushed: `biomesky force neon` wakes the realm anywhere) + the
    camera district for realm.ts. The billboards / palette adapter / env hooks were deleted (ASK-T3-mxq3gqdz).
  - `gen.ts`: pure lattice — dense 1.5 km cells (pyramid 40 % / arch 12 % / ring 20 %, footprint inside the cell),
    landmark 24 km cells (Grand Pyramid; Sun Gate 4 km W; Lightwell 4 km E; Ring Road 6.5 km S, R 1.5 km, deck 55 m up).
  - `kit.ts` + `materials.ts`: instanced tubes (core + additive halo, pixel-width floor), glass bodies (fake sky
    reflection), tori rings (spin in the shader), Ring Road deck (lanes + 60 m/s pulses); colliders + D01 for pyramids
    ≤ 2.5 km, road decks/walls ≤ R + 3 km; shatter → sticks + F01 neon blast + slow-mo; deck segments break into
    D01 debris slabs. `sticks.ts`: GPU-ballistic pool (anchor-relative). `whales.ts`: one instanced LineSegments.
    `trails.ts`, `fences.ts` (road graph, snap = sticks + sparks + E03 `arc` + F05 zap sfx), `burn.ts`, `glitch.ts`
    (overlay + F01 `kit.haze.punch` duck-typed), `beat.ts`.
  - Fly-throughs: rings (plane-side flip inside the hoop), arches + the Sun Gate (flare = instance colours held
    white, restored by the next rebuild), the Lightwell (white-out + glitch, 3 s cooldown). Ring Road arrival:
    `neon.ringRoad` place sets `ay` (deck + 5 m); kit + realm rescan for 4 frames after any >400 m focus jump so the
    deck colliders exist before the car lands. D01 `onDestroyed` → shatter in a microtask (never inside D01's loop).
  - The one B23 smoke run (`--params biome=neon --seconds 6`, slice 1 only): no page / shader errors (terrain grid
    branch, sky adapter, retro sun, drop path). It showed the muddy pink→green sky lerp (fixed: hue at the base
    luminance) and far too dense pylons (now 0.14/ha). Slices 2–4 shaders are unverified in a browser.
  - Commands `neon district drop pyramid whale`; places `neon.district.*`, `neon.grandPyramid|sunGate|lightwell|ringRoad`;
    `findTarget` / `towers.aimAt` wrapped on the first update (after the wonders' wrap); Codex B23; fragment B23.md.
  - Hooks in other lanes' files: Environment.ts (`skyHook`, `rainHook`), material.ts (grid branch + uniforms),
    world/index.ts (`world.district`), Audio.ts (`neon.sfx`: kick / tick / drop / chime oscillators).

- **B16 Titan trees** — def `src/terrain/biomes/defs/b16-titans.ts` (forest floor, root ridges, scatter, sky/weather
  data, `giants: []` = W04's default titan giants OFF), pure kit `src/terrain/titans/`: `lattice.ts` (hash lattice,
  3.5 km cells, root ridges `titanGround`; imports ONLY noise: the def imports it while the biome registry is still
  initialising), `gen.ts` (main thread: biome test via `sampleBiome` → `titanCell`, per-titan `titanLayout`: limbs,
  clusters, roots, ring / limb / strip / top decks, buildings; `titansPossibleInRect` ring gate), `mesh.ts` (Geo kit:
  every part has position/normal/color/aMat/aBark), `city.ts` (decks, 6 building recipes, far city crown). Builders
  `src/terrain/models/builders/{titanTree,titanLimb,canopyDeck}.ts` (recipe wrappers). Live module
  `src/features/biome-titans/` (feature `titans`, postVehicle order 3, `ctx.features.titans` = the TitansSystem):
  - `Titans.ts`: sliced lattice scan (ctx.tasks 'titans', restarts on > 5 km jumps), recs, band choice, near builds
    ('titans.near'), the big moments (landShow / trunkDown / crackStart / dominoes), persistence (`wrecked` map until a
    world restore), `findTarget` / `towers.aimAt` wrap (canopy, titan, trunk, crown, eldest, airstrip, names),
    `?titantest` (the chain after autostart).
  - `bands.ts`: far + mid = 2 BatchedMeshes (pools of instances re-pointed with setGeometryIdAt; no culling/sorting),
    true per-titan layout in every band. `material.ts`: one MeshStandard patch (bark grooves / moss, leaf clumps, city
    windows lit at night, glow), W04 FAR_SQUASH uniforms + W04 `hazeAmount`.
  - `near.ts` NearTitan: ONE BatchedMesh (trunk+crown+ring/top decks, roots, each limb+clusters+deck, building
    recipes, lift parts), fixed colliders (hull frusta, capsules, deck slabs, buildings ≤ 36 near the focus; root/limb
    capsules crossing the spiral road are left out = tunnels), D01 part 0 trunk base 400k, parts 1..n limbs 60k
    (impact ×4). FELL: crack 2.4 s → rod topple (start speed bisected so it lands in T s), body kinematic while
    falling, buildings detach past 15°, landing show, settle. SNAP: hinge → free tumble → spear into the ground, tears
    lower limbs. Strip limb / fall → S02 `drop` (T5 hook).
  - `spiralRoad.ts` (helix 12 %, root-gap ramp, flare onto the lowest ring deck, 300 m chunks ≤ 380 m from the focus:
    1 merged mesh + trimesh colliders), `lift.ts` (kinematic platform, gangways, cables = D01 target; parts are
    instances of the near BatchedMesh), `leaves.ts` (300-leaf GPU-analytic storm, CPU twin only for plane hits, DOM
    windscreen splat).
  - Commands `titans [n] | fell | go | snap | info | restore`, `limb snap`, `canopy go`, `airstrip go`, `spiral go`,
    `lift go|cut|status`, `leafstorm`. Places titans.canopy / airstrip / spiral / floor / eldest. Codex B16.
  - Hooks in T5 files: airports/gen.ts `airportPadSegments` + highway/net/spurs.ts skip kind 'branch' (no ground
    formation / road spur 1.5 km up), AirportSystem `drop` / `undrop`. S02 branch sites come from
    `registerAirportSource` in index.ts (MAIN THREAD only on purpose: workers never see them).
  - **W06 scars** (ASK-T3-mxq1fr5z, `scar.ts`, config `titans.scar`): `fell()` samples the fall line (8 points), lands
    the trunk on the natural ground, plans a bed (trench where the underside comes within `plough` × depth, from
    ≥ 3.4 R0 to the trunk top) + a crown crater (centred 0.9 rc past the trunk top so its rim never props the trunk),
    then lands it again with them dug; NearTitan cuts them `lead` s before the landing (`terrain.addModifier`,
    ABSOLUTE pivot = site + pivot). Long limbs punch pits (≤ 4 per titan) in `landLimb`. `titans restore` leaves the
    scars (no per-modifier removal). **Landing geometry fixed:** the trunk hinges at its front edge (axis c = 0.75 R0
    above the pivot after the topple) → θ = atan2(x, a + rr) + asin(c / √((a + rr)² + x²)); the old atan2(x, a + rr)
    stood a fallen titan ~7° nose-up with its crown ~400 m in the air on flat ground. Max tilt π/2 + 0.3.
  - The one B16 smoke run (`--params titantest --scenario idle --seconds 100`): booted clean, no page errors, teleported
    ~290 km north; it caught the `titan` command clash with W04 (fixed: verbs under `titans`). Later changes
    (bands → BatchedMesh, lift in the batch, W04 haze) are unverified in a browser.
  - **B16-b road link:** the spiral road's PATH is pure + sliced now: `src/terrain/titans/road.ts` (`roadPathJob`
    yields every N terrain probes, `titanRoad` / `titanRoadJob` memoized per thread and per `titanMemoGen`,
    `spiralFoot`). `src/terrain/titans/spurs.ts` = an R01 `registerSpurSource` (gates `g:titan.<key>` at every city
    titan's ramp foot, dir = down the ramp; `g:tl.<key>.<a|b>` = landmark road ends). Registered in EVERY thread by a
    T5 hook line in `src/highway/net/net.ts`. Main thread `known` queries read only memos: `titanCellKnown`,
    `titanLandmarkCellKnown`, `titanRoadKnown` (the titans scan + `Titans.stepRoads` fill them: ≤ 4 paths per sliced
    job, city titans within `roadReach` 10 km). NearTitan's build `yield*`s the same job (no more 150 probes in one
    step); the places list only lists the spiral road once its path is known (placeCache not stored while incomplete).
  - **B16-b landmarks** (pure: `src/terrain/titans/landmarks.ts`, imports only noise + lattice: the def uses it):
    they live in the titan lattice's EMPTY cells (no titan candidate; chance 0.45; bridge 0.4 / stump 0.3 / gate 0.3),
    absolute design level `designLevel()` (the def's slow height terms at the centre). The def (`b16-titans.ts`) calls
    `landmarkGround(ax, az, seed, hNat)` (bench along the bridge + gorge cut, stump floor + keyhole, gate road strip;
    blended, × the forest fade), `landmarkClear` (scatter masks) and `landmarkShadeCode` (arena floor colour) + a
    dedicated glowing-mushroom rule for arena floors. Acceptance (`gen.ts titanLandmarkCell`, worker-safe): titans
    biome weight ≥ 0.85 at the footprint's extremes + dry (no sea / lake / river). A rejected candidate keeps its
    harmless ground (a ravine, a clearing). Live: `lmSystem.ts` (records from the titans scan `scanCell`, sliced builds
    within `lmNear` 4/5.5/7.5 km, `carPose` / `airPose` / `aim`, D01, destruction, persistence `wrecked` by part
    name → final matrix), builders `lmBridge.ts` (rim + span pieces of a trunk segment posed by `fallMatrix` (now in
    `fall.ts`), frustum-hull colliders, deck on the spine, stubs, moss, the broken-off root end), `lmStump.ts` (28
    wall sections = parts, bowl trimesh, kickers, roots, entrance road), `lmGate.ts` (arch halves, braided roots,
    vines, glow fungus, humps, road), `deck.ts` (road ribbon + trimesh), `lmModel.ts` (one BatchedMesh per landmark,
    fixed body, per-part colliders, piece bodies), `lmWreck.ts` (Piece: hinge φ'' = 3g/2L·sin(θ0+φ) → tear-off free
    fall → lands; colliders ride a kinematic body so cars go down with the bridge deck).
  - Commands: `titans landmarks`, `titans bridge|arena|gate [go|air|inside] [car]`, `titans bridge|gate break`,
    `titans arena break [n]`; places `titans.bridge|arena|rootgate`; aim words `fallen bridge`, `stump`, `root gate`;
    event `titans.landmark`; `?lmtest` runs the chain (go + break each).
  - **D03 cuts (ASK-T6-mxq0t8zz):** NearTitan draws the trunk as BANDS (`trunkBandGeo` in terrain/titans/mesh.ts:
    trunkGeo's rings restricted to a y-range + `heartCap` splinter caps, hidden inside the trunk while it stands):
    foot (−0.03…`cut.lo` H), `cut.bands` cut bands up to `cut.hi` H, the upper trunk, + the crown blobs as their own
    instance (index nb). `registerD03()` = ONE D03 structure (segment per standing band, crown on top; hull + ring-deck
    colliders per band; hp ∞ except the cut bands). `d03Write` stores `bandPose[k]` (titan frame = T(−b0)·m·T(0,−ym,0));
    `poseOf(band)` = bandPose for bands ≥ `cut` (lowest band D03 moved), else the trunk pose — limbs (socket band),
    buildings (`Bld.band`), the lift (`liftBand`), inCrown, snap/nearestLimb all go through it. onFall: colliders +
    D01 parts of riders go, lift cut, strip dropped, road `cutAbove(stumpY)`; while falling buildings detach past
    detachTilt (velocity from bandPrev); onLand: the rest let go (still), lying limb capsules on the wreck body, host
    `cutDown` (crown crater W06 + leaves + titans.impact + persistence + far-band `top`). Our base fell unregisters D03
    first; a cut titan's `fell` = D03 `topple` from band 1. Persistence `wrecked.cut` (TitanCut: band poses, hidden,
    strip) → `applyCut` on rebuild (static boxes + capsules, D03 only for the stump). bands.ts draws a cut titan as a
    stump segment + the lying top (`cutY`, `top`). Base fell sonic boom: crown tip (max crown blob top) × ω > 340.
    Command `titans cut [target] [low|mid|high|0.xx|N%] [dir]`, event `titans.cut`.
  - **Tremors** (ASK-T3-mxpzxcjx, config `titans.tremor`): `TitansSystem.tremor(posLOCAL, reach, k, what, except)`
    listens to W04 `giantImpact`, other titans' `titans.impact` and F04 `meteorImpact` (big+, not fragments). Every
    BUILT standing titan within reach (trunk-surface distance) gets a ground wave d / 1.6 km/s later (≤ 8 pending,
    one per titan, the stronger wins): crown leaf burst on the blow's side, groan, `NearTitan.shed(n, ux, uz, kick,
    weak)` kicks up to 9 buildings (edge-most + facing the blow) off the decks through the normal `detachBld` free
    fall, and snaps limbs whose D01 hp < 45 % limbHp. Shed building indices persist in `wrecked.shed` (hidden on a
    rebuild, cleared by restore). Camera shake if you're on / under the city, toast. Command `titans tremor [city|
    nearest|<key>] [m] [meteor]` (huge F01 blast or a giant meteor with breakup off, on the camera's side).
    Far/mid-band titans don't react (no per-building data there).
  - The one B16-b smoke run (`--params lmtest --scenario idle --seconds 300`): no page / console errors; forest
    terrain with the landmark shaping generated in the workers; found Braanor's Fall 368 m from the teleport, built,
    broke it; the Root Gate built + broke (director wide shot of the dust wall). The arena steps did not fit in the
    300 s window (SwiftShader ≈ 0.15× real time): the stump builder / topple are unverified in a browser.

- **E01 Volcano eruption** — `src/features/eruption/` (feature `eruption`, fx slot order 3, ids ['E01'];
  `ctx.features.eruption` = the EruptionSystem: `erupt / stop / restore / status / volcanoes / raise / bomb`).
  - `volcanoes.ts`: VolcanoSource. **B09 hasn't landed** → `LocalVolcanoes` RAISES cones with W06 modifiers (3 stacked
    mounds R / 0.55R / 0.28R × 0.45 / 0.35 / 0.25 H = concave stratovolcano + a crater; sizes small/big/huge in
    `EC.raise`), refused within R of the city / airport flat zones. `B09Volcanoes` duck-types `ctx.features.volcanoes`
    (`near/get/setState/ventPoints/fallLines/blowApart`, records ABSOLUTE; TODO(B09) types) and wins when present.
    Fall lines: `fallLinesJob` (8 rim lines, steepest descent smoothed with the heading, 140 m steps, stops on flats /
    water / 10 km) sliced through `ctx.tasks('eruption')`, started at raise / unrest. `blowApart` (local) = 2 craters
    (0.38R × 0.55H + inner 0.2R × 0.25H: a bowl, not a central bump). `heal(id)` re-adds W06-evicted mods (cap 96).
    A full world restore (`damage.restored` without `near`) clears W06 mods → the raised cones + records go.
  - `Eruption.ts`: one Run per eruption: unrest (shake, steam from vents, slope dust, rockfall rollers, glow ×3, groans via
    `wonders.sfx`, rumble via `meteors.sfx` roar) → [silence (paroxysm) → detonate] / blast (F01 'ash', F02 ring,
    slow-mo < 10 km, director) → plinian (column front `top` += jet·(1 − top/hc)^0.55, fountain in the fx glow pool,
    bombs with downwind bias, ash lightning) → collapse (Flows) → waning → cooldown (rest 8–15 min for chaos).
    Limits: 1 paroxysm, ≥ 'eruption' exclusive within 30 km, ≤ 2 runs (phones 1): a new one ends the oldest. Triggers:
    `damage.hit` radius ≥ 45 in a crater (≥ 300 → paroxysm), `meteorImpact` big+, chaos `eruption` + `volcanobirth`
    (Mayhem+: raise + erupt), god items (Chaos → Volcano), spawnables `volcano.raise` / `volcano.wake`.
    W07 `volcanic` sky pushed under the umbrella (one handle, weight via `env.skyOverride.setHandleWeight`).
    Extra touch: planes in the cloud: bolts go for your plane (E03 `strikePlayer`, 40 %), ash chokes engines
    (`ashEngine` s, then 2×), bombs / ejecta that pass within r + 14 m hit it. `?eruptiontest` = fast paroxysm.
  - `AshPuffs.ts`: ONE billboard draw for column / umbrella / flows / steam / dust + additive glows (premultiplied,
    `aR.y` = additive), sorted far → near every frame (Float64 keys = quantised depth·1024 + index, unused = Infinity),
    squashed + hazed like the wonders (TERRAIN_UNIFORMS.uTSquash, WONDER_UNIFORMS.uWHaze). Kind 1 = column puff,
    kinematic from its Plume (vent, top, hc, wind aloft: the column bends downwind; past ck·hc it spreads radially =
    umbrella); `release(p)` turns them into free puffs. Plume `used` (allocated) vs `on` (lit at the blast).
    Lightning light = per-plume flash position + intensity (vertex Gaussian). Caps 96 / 200 / 480.
  - `Bombs.ts`: SoA pool 200 (bomb / roller / ejecta) drawn with F04's `MeteorMesh(cap, 'eruption')` + `Trail({rib 48…})`
    (both now take capacity + name: my meteors refactor). Ground cached per bomb, re-sampled near the ground. Physical
    bombs = Rapier balls (≤ 8 / phones 3, density capped at 60 t). Ejecta → `damage.rubble.addPile` + debris bursts.
  - `Flows.ts`: ≤ 16 lobes on fall lines (ABSOLUTE fronts), v' = g(sinθ − 0.03cosθ) − 0.0004v² (the spec's 0.002 drag
    capped flows at ~50 m/s: decision), width 300→900, puffs every 120 m, D01 'lava' every 0.25 s (its damage.hit
    reaches terrain.breakAt = flattened forest; legacy event ≤ 1/s per lobe within 1.2 km so people fly), car shoved +
    rolled, plane inside 1.5 s → engine. Over water: 1.5 km steam surge.
  - E03 addition: `stormstrike.ashBolt(from, to, ground?, width?)` (violet COL_ASH; crawler = no impact; ground = bolt
    kind without outcomes). Commands `erupt …`, `eruption status|stop|restore|volcanoes|raise|go|bomb` (NOT `volcano` /
    `volcanoes`: B09 owns those names). Codex E01, fragment E01.md.
  - **E01-b island surprise** (B09 / O02 / E04 had NOT landed: built on local adapters):
    - Islands: `LocalVolcanoes.raise(…, 'island')` (EC.raise.island R 1500, H 950 over the seabed) in the sea / a big
      lake; `rec.island` = water at ≥ 6 of 8 points at 1.05 R; ISLE_NAMES. `EruptionSystem.seaSpot()` (fan ahead, then
      8 rings × 16 to 28 km; footprint = water at the centre + 8 points at 0.75 R). `O02Volcanoes` (volcanoes.ts) duck-
      types `islandsInRect` on `ctx.terrain` or `ctx.features.islands` (type 'volcanic' → rec, source 'o02'); O02 is live
      (v450): records give craterR / rimY / floorY (m above sea level) directly, probes only as fallback. Home volcano
      'Sulphurcrown' (seed 1337, ~-3591 9867 abs) always exists; T3's dormant steam plume keeps going during eruptions.
      VolcanoRec.source ('b09'|'o02'|'local') picks the run's source (`srcOf`; step() refreshes via `r.src.get`).
    - `Slide.ts` FlankSlide (paroxysm of an island, or any cone with sea/lake (not river) within seaReach 1.8 R and
      ≥ 10 m deep 350–600 m beyond the shore; `eruption flank` = quick): sliced plan (16 azimuths, camera / hint side
      wins, shore refined, old surface sampled on 3 lines BEFORE the W06 scar) → crack (dust jets, crack sfx, director
      on the shore) → go: W06 trench (0.85 T) + head crater, ≈ 90 chunks (1 instanced draw, own rock shader with
      FAR_SQUASH + hazeAmount) ride the OLD surface sunk 0.6 T into the channel (ramps to 0 past the shore: no gap
      under the blocks, no vanishing into the seabed), g·gK(sin − μcos), μ grows toward the back (the slab stretches),
      tumble, lateral spread; entry = past the old shoreline AND moving (> 4 m/s): splashes, spray dome, O01 dip (slot
      1, 6 s), `env.addHotSpot`, slow-mo < 8 km; wave at 30 % in or 1.2 s → `onWave`; islets 3 s later (W06 mounds
      depth + 10–34 m where 0.5 < depth < 140); scar glow + steam 70 s; settle shrink at 75 s.
    - `RingWave.ts` = the LOCAL E04 adapter (TODO(E04)): `EruptionSystem.launchWave` calls `ctx.features.tsunami.spawn
      ({x, z, A0})` (LOCAL assumed) when it exists, else this. 128 samples (round-robin 24 waterInfo/frame, other water
      bodies at another level = land), c = √(g·d)·1.6 ∈ [25, 140], A = A0·√(R0/r)·(d0/d)^¼ ≤ 0.8d + 4; landfall →
      splash/spray/boom/`eruption.landfall`, surge inland (runup ≤ 1.5 km, stops where the ground climbs above
      2.8·A), D01 'flood' ≤ 6/s near the camera, car shove (`pushPlayer`), drawdown via `env.setWaterDip` slot 0 + a
      director 'witness' shot + "RUN" toast; `heightAt(ax, az)` (pumice ride it). Ring mesh: 128 × 9 verts rebuilt per
      frame, renderOrder −9 (after the ocean), dFdx normals, WATER_COLORS by reference.
    - `Pumice.ts`: ≤ 16 rafts × 36 rocks, ONE instanced draw, raft frames in uniform arrays (uRaftA/B), ABSOLUTE
      centres; wind × 0.06 + decaying outward spread; strand on land (1 s water check); 10 min life. Spawns: paroxysm of
      an island (9 rafts after 6 s), its eruption (3 after 25 s), the slab entry (3), `eruption pumice`.
    - Flows: plane charring (`planes.visual.setCharred('*', v)`, +0.2/s, own accumulator; a new visual resets the
      charring + the engine loss).
    - Commands: `erupt island [scale]`, `eruption raise island`, `eruption go beach|… island`, `eruption flank [me]`,
      `eruption wave [A0] [ahead|at]`, `eruption pumice [n]`, `eruption sea`. God items, spawnable `volcano.island`,
      chaos `islandparoxysm` (Mayhem+). Events `eruption.flank`, `eruption.landfall`. Unverified in a browser (user
      rule: no smoke): the three new shaders (slide rocks, ring wave, pumice) and the look of the slide.

- **E02 Dive into the volcano** — inside E01's folder: `craterDive.ts` (CraterDive = `sys.dive`; EruptionSystem forwards
  init / update / fixedUpdate / clear / dispose), `LavaLakes.ts`, `LavaBlobs.ts`, `HeatScreen.ts`, `diveCommands.ts`.
  - Lava lakes (local adapter, TODO(B09): B09 records are skipped, B09 draws its own + owns `lavaSurfaceAt`): ONE
    instanced disc draw at lavaY (the part outside the lake hides under the crater walls), crust plates / cracks / shore
    line / upwelling relative to the lake centre (no origin jumps), far squash + haze, 2 impact-ring slots (uHitA/B),
    halo via `AshPuffs.glow`. Lake radius measured from the live terrain (6 azimuths × bisection, one lake per frame).
  - Local craters are deeper now (W06 crater depth 0.85 cr) and lava fills 30 % (lavaY = floor + 0.3 (rim − floor)):
    lake ≈ 0.6 cr wide, ~48 m deep on a big cone. O02 records use the same 0.3.
  - Zone / heat / updraft per spec (config `EC.dive`); heat also starts `heatAbove` 120 m over the rim so the shimmer
    begins at the rim. Sky / shimmer / vignette follow the CAMERA's air, charring / engine fires / flicker the plane's.
    Engine fire: heat > 0.7 for 2 s OR a deep-heat dose ∫2.2·max(0, heat − 0.45) ≥ 1 (a dive is too short for the
    2 s rule; a rim-level skim stays under it), then every 3 s. Charring 0.15·heat/s (spec), then 1 over 3 s at contact.
  - Contact: part boxes (root-space boxes rotated by the body) under the lake surface → crown (LavaBlobs + fx glow
    spray), steam, F01 'ash' blast (source `eruption.dive`), coloured kit flash, lake ring, all engines `explodeEngine`
    BEFORE `breakup.crash(groundCrash)` (a wrecked plane ignores engine blasts), charring ramp, 3 attachTrail fires.
    Cars: `vehicle.explode()`. Lava physics = impulses only (horizontal drag, vertical relax to −2 m/s with gravity
    carried, held still after 8 s). Answer: `erupt(id, scale, 0, { unrestS })`; spit on E01's `eruptionStage` blast
    (or our own timer when the volcano was already erupting); 3 dives / 2 min = paroxysm; cars get coughed back too.
  - `craterEnter` is emitted locally while B09 is absent (same type as B09's spec, so the augmentations merge).
  - `craterdive` autopilot: chains `planes.autopilot` (see gotcha), approach → gate (rim + 50) → slope 0.5 rad, plus
    terminal guidance impulses in fixedUpdate (bends the path, keeps the speed, lifts over the rim crest); `skim`
    holds whatever path the updraft gives (volcano elevator). Places provider "Crater rim · <name>" (`eruption.rim.<id>`).
  - Try this! `volcano` preset (T2 file, T4 hook): gated on `craterdive`, place `volcano go air` if B09 else
    `eruption go air`, escalateAfter 38 (the climax escalates the dive's answer into a paroxysm).
  - Unverified in a browser (user rule: no smoke): the lake shader, the blob look, the autopilot geometry.

- **B26 Neon titan forest** — def `src/terrain/biomes/defs/b26-neontitan.ts` (dark floor, ground style `veins` =
  the mycelium fallback (vertex colour = dimmed grove colour, the veins glow with it), per-grove glowing fungi +
  light-reeds, light rivers via `water.glow: 3`, `sky: { preset: 'neon', forceNight: true }`, `live: 'neonforest'`;
  W04's neonTitan rule kept as a placeholder `chance: 0, reach: 1` so B14's `late` giant salts don't shift), pure
  sites/layouts `src/terrain/neontitan/gen.ts` (MAIN THREAD: imports field/height/carve; 700 m cells p 0.55,
  jitter 0.72 + symmetric 420 m spacing rule, salts 4700+, 4 km uniform-block skip, ground / water / slope /
  `fetchCorridors` acceptance, Heart Tree per 20 km cell (3 km, others keep 1.2 km away), grove = B23 district),
  live module `src/features/neonforest/` (feature `neonforest`, postVehicle order 2, ids ['B26']):
  - `NeonForest.ts`: sliced scan (ctx.tasks 'neonforest', nearest cells first, heart cells first), records stay
    while damaged. THREE representations, TIME-based dithered cross-fades (`aTr.xy` = start game-time, dir ±1:
    complementary Bayer cells; both instances of a swap start the same frame): impostors (1 draw, procedural
    ellipse tiers + trunk + vines in the fragment shader), LOD1 (1 draw, ~640 tris, tier data in instance attrs
    aT0..aT2), full model in fixed SLOT BLOCKS of 6 part meshes (trunk segs TB 8, roots 12, tiers 6, pods 32,
    vines+stalks 120, mushrooms 12 per slot; hidden = zero matrix). All meshes in ONE top-level group (core shifts
    it); instances written as abs − (origin + group pos); `rebaseIfFar` past 40 km. `Pool` = instanced attrs +
    one dirty range per frame (setUpdateRange).
  - Physics for the nearest standing titans (≤ 6, 1.5 km): one fixed body (trunk cylinder per D03 segment, the
    heart's core band left open, tier slabs, outer root-leg capsules, mushroom stems), D01 canopy (tiers + pods,
    resist crush 0.002) + D01 trunk (100 m bands, bandHp 900, owns the trunk colliders, resist crush 1e-6 +
    minAmount tiny → onHit counts crush blows: 3 × 0.4 = domino) and ONE D03 structure (stump, cut, A, cut, B, cut,
    C; hp ∞, NO colliders handed to D03 (D01 colliderMap is one destructible per handle: the trunk D01 must own
    them); we disable falling segments' colliders in onFall). A dead band → `st.breakSegment(cut below it, hit)`
    (falls away from the hit). `fell()` = `topple(dir, { segment: 1 })`; `t.pin` keeps physics while D03 has the
    request queued. Fall: parts ride their segment (SEGD = now · rest⁻¹), parasols fold by the top's tilt, vines hang
    in world space; landing: F02 ring + grove-coloured glow ring + pods pop along the log + tiers burst into petals.
  - `petals.ts` (≤ 256 gliders, CPU leaf sim, ABSOLUTE), `pollen.ts` (fx glow pool cloud + ignition wave; blasts
    and E03 `strike` set it off), HeartTrigger in index.ts (core fly-in: slow-mo, flash, forest-wide wave
    `uNFHeart`, pod cascade, B23 `features.neon.drop` + `neon.sfx` drop).
  - Pods are ball colliders (weapons only hit colliders) bound with the tier slabs to the canopy D01; collider kinds
    `colKind` (0 trunk → trunk D01, 1 tier / 2 pod → canopy D01, 3 root, 4 mushroom), `colPod` (pod → its collider,
    disabled on pop). Branches 4–6 pods (chain ≥ 4), ≤ 30 pods per titan (PB 32: last slot = the heart's core).
  - Extras: pod halo InstancedMesh sharing the pod buffers (no-bloom tiers only, +1 draw), vine whip (uNFWhip from the
    focus velocity), root feet + mushrooms sampled on the real ground, stump drawn 0.06 H below the base (aTr.w),
    neon `huge` blast at the cut when a fall starts, B23 bass drop on landings (pod blasts capped < 30 m so chains
    don't strobe it), the heart keeps a full slot out to lod1 + an impostor beacon (aTr.w = 1), LOD1 / impostor
    tiers pack petal count + droop into the fractions of aT* (floor = metres), F06 chaos event `titanfall`.
  - Commands `neonforest …` (+ `pods pop`), `fell … [towards road]`, `podpop` (`pods` is B14's!), places
    neonforest.<colour>/heart, god items (Chaos → Neon titan forest), phone context button FELL TITAN, Codex B26,
    `?nftest`.
  - The one B26 smoke run (`--params nftest --scenario idle --seconds 70`): caught a fragment shader using a
    vertex-only function (impostor `nfTrunkR`) + the `pods` command clash (both fixed); the run ended inside the
    teleport warp, so the LOD0 / LOD1 / petal / pod shaders are UNVERIFIED in a browser (re-read for cross-stage
    symbols when editing: VERT_LIB and FRAG_LIB are separate).

- **B27 Neon metropolis** — def `src/terrain/biomes/defs/b27-neoncity.ts` (flat glass floor METRO_Y = 6 within R + 1.5 km of
  every ring-4 / ring-3 W02 lattice point, mesas beyond; seas / lakes / rivers 0; grid ground; B23's palm / pylon /
  shard models (now exported from b23-neon.ts) out in the plains only), pure lattice `src/terrain/neoncity/lattice.ts`
  (mirrors W02's `site()` formula; gen.ts flags `latticeMismatch` if W02 changes it), live module
  `src/features/neoncity/` (feature `neoncity`, postVehicle order 4, ids ['B27'], `ctx.features.neoncity` = NeonCity):
  - `gen.ts` (pure, main thread: asks W02 `siteOf` + `sampleBiome`): metros on B27 site centres (R 6–10 km, memo per
    site), expressways (ring 0.28R lvl 0 / 30 m, ring 0.62R lvl 1 / 55 m, 4 diameters lvl 1 / 2 (55 / 80 m) ramping down
    over the last 500 m; resampled every 50 m), `genCell` per 1 km cell (district grids rotated per B23 district cell,
    blocks 120–220 m, blocks never straddle a district border / plaza / plant / way / R01 corridor; 1–4 lots;
    h = 150 + 1050(1 − d/R)^1.6 ± 20 %; yaw = −gridRot (three's Ry maps +X to (cos, −sin))).
  - `Towers.ts` TowerRenderer: 5 kind meshes (full models ≤ near 1.8 / 1.2 / 0.8 km) + far tapered boxes (≤ 8 / 5 / 3
    km), rebuilt on camera move 70 m / turn 7° (widened frustum, cell box test first), root re-based on every rebuild.
    `geometry.ts`: unit geometries carry `aFace` (u, v, unit face width, unit section height) + `aSec` (base, flag 0
    facade / 1 roof / 2 glow band / 3 spire): the shader (`materials.ts`) turns them into metric neon edges + windows
    (5 patterns: EQUALIZER, rain, scanner, ripple, offices). Twist / halo ring precession in the vertex shader (the
    halo ring is stored in WIDTH units and rotated in metric space). FAR_SQUASH + `hazeAmount` (emissive fades slower).
  - `Ways.ts`: decks / piers / caps in ONE instanced mesh, streaks (≤ 2048) in ONE mesh animated from a float
    DataTexture (one row per way, points relative to the metro centre, `uMetro` LOCAL per frame), deck colliders
    ≤ 650 m, D03 chain SECTIONS of 16 spans (fixed boundaries, register < 1 km / drop > 1.9 km, colliders pinned while
    registered, a section with a fallen span never re-registers), `hide` window uniform for the real cars.
  - `Billboards.ts` (rooftop / wall / 8 plaza screens, 5 invented contents, D01 120 dp, glitch → tear → `Pixels.ts`
    GPU-ballistic cube burst + the frame as ONE D01 debris slab), `Holograms.ts` (koi lemniscate, jellyfish circle,
    dancer = 14 capsule bones FK on the CPU, `uBones` mat4 array; fly-through capsules → B23 `NeonGlitch.fire(s, false)`
    (glitch-only option added), `hologramHit`), `Power.ts` (reactor + 6 substations ONE mesh, D01 2600 / 320 dp,
    blackout wave / city blackout; the uniforms ARE B23's `NEON_UNIFORMS.uNeonCut / uNeonCutB / uNeonCity`, so the grid
    ground goes dark too), `Drones.ts` (morph A → B in the shader, fallen drones keep A = B = hit point + fall time),
    `Columns.ts` (needle / twisted / ring: D01 handle with 8 parts until a part dies → `collapse.column` + topple away
    from the hit; pieces = the tower shader's CLIP variant, DoubleSide, aClip + dying-edge time in aTw.w),
    `RealCars.ts` (≤ 12 dynamic cuboids driven along the lane each fixed step; > 6 m/s off the line = wreck).
  - D02: slabs + ziggurats register per cell (set `nc-<serial>`, lot id = serial·4096 + index, neon facade material =
    world facade + district edge glow scaled by aExtra.y so D02's slab flicker kills the neon); `citydamage.down` → F_DOWN
    persists until a world restore. Colliders: tower hulls / cuboids ≤ 1.5 km (time-sliced 0.9 ms / frame).
  - Commands `neoncity goto|status|restore|topple|hologram|blackout|droneshow`, `powercut`, `droneshow`, `hologram`;
    `blackout` is T7's avionics command (src/plane/Blackout.ts): a T4 hook there hands `blackout here|city|reactor|
    restore|<x> <z>` on to `powercut` (the old duplicate registration silently dropped one of the two).
  - The one B27 smoke run (`?nctest`, medium): +~100 draws whole scene / 249k tris, no page errors; caught the koi
    shader's `patch` (GLSL ES 3 reserved word → renamed) and the `blackout` clash (both fixed after it). Re-read GLSL
    for reserved words (patch, sample, input, output, filter, active, common, smooth, flat, half…).
    places `neoncity.plaza|top|expressway|powerplant|district.<colour>`; god items Chaos → Neon metropolis; Codex B27;
    events `blackout`, `hologramHit`, `neoncity.billboard`; `?nctest` runs the whole chain after autostart.
  - B27-b: `CellClient.ts` + `cellWorker.ts` (module worker, same pattern as airports/placeClient): the live city's
    cells in batches of 6 (≤ 2 in flight; failed batches → main thread in the same tasks job; worker dead → old
    one-cell-per-frame path), skyline summaries one at a time (2 failures → main-thread 1 ms slices). The worker
    re-derives the Metro from (k, i, j) and syncs seed + `terrain.rings.force` per message; a metroKey mismatch = null.
    `Skyline.ts` SkylineRenderer: 8 tallest towers per cell (`gen.ts` `addToSkyline` / `metroCells`), ONE InstancedMesh
    sharing the far-LOD tower material (same program), cities within 12 / 22 / 36 km of their edge, draws what the
    live renderer does not (beyond its draw radius, not-yet-generated cells, other cities; F_DOWN skipped), hidden
    while `terrain.suspended`. F06 chaos event `blackout` in `chaos.ts` (substation in front of you blows; `reactor`
    variant / 25 % at Mayhem+). T5 hook in `src/highway/style/neonMaterial.ts` (`nRoadPower`): the R02 neon roads read
    `NEON_UNIFORMS.uNeonCut/uNeonCutB/uNeonCity` and go dark with the city. None of it was run in a browser.

- **B25 Storm realm** — def `src/terrain/biomes/defs/b25-storm.ts` (black gloss plains, basalt ridges, mesas, fulgurite
  fields with glass veins (style crystal), scorched ground + glass Lichtenberg streaks around lightning trees, the Glass
  Bowl in the height; scatter: fulgurite builder `src/terrain/models/builders/fulgurite.ts` (glass, shatter), dead trees
  (foliage + topple so E03 / F05 treat them as trees), rods, scrap, dark boulders; `giants: []`), pure kit
  `src/terrain/storm/kit.ts` (palette, lattices: bowl 14 km, tree 10 km, tesla 8 km, anvil 1.6 km; salts 6501–6531;
  `treeDist` leaves its site in TREE_HIT). Live module `src/features/biome-storm/` (feature name **`biomeStorm`** =
  `ctx.features.biomeStorm`, fx slot order 6, ids ['B25']):
  - `core.ts`: `realmWeightAt`, `stormCoreAt` (0 outside, (w − 0.5)·0.8 in the blend, 0.4 + 0.6·margin/2 km inside),
    RealmCore = `realmWeight` (E03 + W07 defer > 0.5), the realm scheduler (0.8–2.5 s / max(0.35, core) / E03 rate,
    ≤ 3 s; superbolt 1/8; 14 % your plane; 25 % a road rod ahead; else `targeting.pick` around a random point → exact
    strike), the tree timer (2–3.8 s), E03 target provider (`targeting.providers`, E03 hook added: sources = tesla
    heads, anvils (floating: bolt from above), tree crowns, road rods + scatter rods / fulgurites via scatterNear),
    F05 `ballRate` = 4 inside (F05 field added).
  - `glass.ts` (W06 `glass` craters r 40–100, ≤ 40, re-light the nearest at the cap, fx-pool rim/floor glow 20 s,
    steam, F02 ring, flash) + T4 hooks in T3's `src/terrain/gen/mods.ts` (`modGlass`) and `gen/biome.ts` (blue glass +
    crystal style). `reactions.ts`: fulgurite glow wave (fx glow pool, birth `delay` = d / 260 m/s, no draw call).
  - `arcs.ts` ArcMesh: 16 slots, CPU camera-facing ribbons (core + halo), ONE draw, persistent arcs (gates) + timed.
  - `models.ts`: ONE MeshStandardMaterial patch (`aGlow` vec4 per vertex, `aFlash` per instance) + geometries
    (tesla section near/far + head, anvil, tree section + glass branch, road rod). Instance matrices are relative to
    each top-level group/mesh position (core shifts them).
  - `tesla.ts`: lines (kit) accepted when both ends are in the realm, 6 exponential-taper sections + head per tower
    (3 draws), physics + ONE D03 column within 1.6 km (hp `teslaSegHp` 6000/section; spec's 120,000 is unreachable),
    D03 frames drawn (head = crown segment), zaps every 2–4 s within 400 m (your plane: real E03 bolt from the head,
    4 s cooldown), overload (topple / 2 strikes in 10 s / command) → nova (F01 storm medium, D01 electric 60 m) →
    neighbours arc 0.8 s → blow both ways, ≤ 8, stump bolt 0.3 s later, D03 topple (built on demand ≤ 9 km, `pinT`).
  - `anvils.ts`: 1 draw, colliders + D01 (`anvilHp` 4000, electric × 0.05) within 2.5 km, drop = own kinematic fall
    (g × 1.4, tumble, crater cut 0.6 s ahead, F01 huge storm + F02 huge + debris, director request with a proxy),
    landed anvils stay (colliders, `landed` map). Gates: pairs < 600 m (PAIR_OFFS), nearest ≤ 8 (low 4) get a
    persistent arc; crossing = segment-segment distance < `gateR` 55 m, `inside` latch + 1.5 s cooldown → one E03 bolt.
  - `tree.ts`: 5 D03 sections + ~32 instanced branches (roots too) riding their section (F · T(−rest centre) · B · M),
    hotTarget = random glass tip / crown, strike flare + arc down the trunk + foot ring, fell via D03 (`treeSegHp` 14k).
  - `roads.ts`: rods every 100 m on highway edges within 1.4 km (alternating shoulders), 1 draw; `wall.ts`: wall cloud
    shell (cylinder arc around the nearest storm site through its border on your side, own shader, depth-clamped),
    only beyond ring-4 radius − 120 km. Draws: arcs 1 + tesla 3 + anvils 1 + trees 2 + rods 1 + wall 1.
  - Commands `storm …`, `tesla …`, `anvilgate` (alias gate), `anvil`, `lightningtree` (alias stormtree; `tree` is T3's
    alias of `trees`), `glass`; places storm.tree / tesla / anvilGate / bowl; target words anvilgate / anvil / tesla /
    lightning tree + aim provider; god items Chaos → Storm realm; Codex B25; `?stormtest`.
  - The one B25 smoke run (`--params stormtest --scenario idle --seconds 200`): no page / shader errors, the realm
    rendered (anvils, bolts, E03 tail fire on the jet). The later chain steps' results were not logged in time.

- **F07 Tornadoes** — `src/features/tornado/` (feature `tornado`, preVehicle slot, ids ['F07']; API `ctx.features.tornado`
  = TornadoSystem: `spawn({at, size, chase, fire, yaw}) / end(id?) / endAll(now?) / steer(ax, az) / setChase / ignite /
  positionOf / status`). Config `CONFIG.features.tornado` (config.ts: sizes table, coreK, inflow, updraft, caps…).
  - `Tornado.ts`: twisters in ABSOLUTE x/z (nothing to shift), y eased to ground / water. Fixed step: path (wander noise,
    chase = 0.8 × player speed 6–25 m/s, steer), scan every 0.25 s (ONE reused `RAPIER.Ball(3 rc)`, module-level visitor:
    dynamic → candidates, kinematic → `traffic.wake`, fixed `prop` tags in the core → `props.topple`), captured SoA list
    (nearest first, cap 40/20/12, kept while inside 3·rc(h) below ceiling + 80), the rest pushed horizontally. Vortex:
    wind(h) with the funnel's radius profile + bend, impulses (W − v)·k·m·dt, tumble torque about the tangent, fling at
    the ceiling (setLinvel tangential + 0.3 outward + flingUp 18) then a 7 s cooldown ring. Ragdolls + C05 animals at
    10 Hz through `field()` (hooks below). Damage tick 0.5 s: D01 'impact' (smooth, 1.5 rc, push false) + 'fire' when a
    firenado, `npcs.shock(base, 0.9 rc)` (people → ragdolls, crowds flee), `traffic.panic`, `terrain.hitTrees` box along
    the path, `blastTrees(0.5 rc)` 1×/s for big+. Firenado: `ctx.fire.at()` at 5 points or a legacy `explosion` < 6 s old
    within 1.4 rc for 2 s → 20 s (refreshes; `fire` word = forever): fuelFire + `fire.ignite` every 30 m, flames on
    lifted bodies. Waterspout = `waterAt > ground` (white look, vapour skirt). Junk: D01 `debris.burst` 2/s at the base
    (real bodies → they get captured). Player plane in the funnel: wind + angvel jolts, D01 hits (jumbo 30 %/s).
    Player car flung → `holdTimeScale('tornado', 0.45)` 1.4 s, toasts (fling height, landing distance), bigMoment.
    Roar = re-triggered `meteors.sfx` roar (2.6 s every 2 s, gain by distance) until F11. Sky = W07 preset `tornado`
    (sky.ts) weighted by camera distance; `env.holdWeather('tornado','storm')` while any lives. Cloud bolts via E03
    `arc` (70 %) / `strike` beside the funnel (30 %) every 4–8 s. R (`carReset`) = endAll(now).
  - `Funnel.ts`: ONE instanced draw for every shell of every tornado (InstancedBufferGeometry, 3 × 3 instances, 1.5k
    tris per shell) + ONE for every wall-cloud disc; `noOriginShift`, rewritten per frame. Periodic value noise (no seam),
    fresnel edges, wonders' haze (`WONDER_UNIFORMS.uWHaze`), depth clamp. Quality: low/phones 1 shell, medium 2, high 3.
    Shader clock = the tornado system's own fixed-step time % 1800 (precision).
  - Hooks (marked `T4 hook (F07)`): `ragdolls.vortex(cx, cz, r, field)` (ragdolls/system.ts + types.ts),
    `animals.vortex(...)` (AnimalsSystem.ts → Herds.ts + types.ts): field(x, y, z, vx, vy, vz, out) → velocity change.
  - Registered: spawnables `tornado.small|big|monster` (how 'front' → 400 m ahead), god items (Chaos → Tornado: size
    choice, 400 m ahead, chase toggle, FIRENADO, end), chaos event `tornado` (Wild+, variant = size), Codex F07, command
    `tornado` (aliases tornadoes, twister), agent state `tornado`. Unverified in a browser (user rule): the two shaders.
  - F07 follow-ups: F11 should replace the re-triggered `meteors.sfx` roar with a positional freight-train loop (+ the
    Doppler moo of lifted cows); F03 could take a lifted cow as a subject (C05 has no per-animal Object3D handle yet);
    `scripts/scenarios/f07.mjs` + the G13 `tornado-farm` preset run skipped (user rule); the funnel / wall-cloud shaders
    and the acceptance numbers (car > 100 m in 10 s, lands > 400 m away) are unmeasured.

- **E05 Avalanches & landslides** — `src/features/slides/` (feature `slides`, fx slot order 4, ids ['E05'];
  `ctx.features.slides` = SlidesSystem: `start / face / status / stopAll / tryIt`).
  - `Slide.ts` (pool of 5, all arrays allocated once, everything ABSOLUTE): crown (33 pts, crack strip), front (16 pts:
    fall line blended with heading, a = g(sinθ − μcosθ) − 0.0015v², 12 Hz, speed coherence + min spacing, stops flat /
    friction / water / 4 km / 150 s). The PATH is recorded every 0.25 s (Float32, relative to the crown); the slab is
    SEEDED as synthetic snapshots before t = 0 (crown → toe at seedSpeed), so a block is just (lateral u, lag τ) and
    sits at path(t − τ): no per-block ground queries; after the stop it rests at `restTime(b)` (pile-up on the lobe,
    `blift` lifts it onto the new mound).
  - `Slides.ts`: triggers (D01 `damage.hit` ground explosion ≥ 8 / impact ≥ 8 → 5×5 slope fit; ≥ 60 m → `face()`;
    `shake` ≥ 120 m, `heavy.quake`, `eruptionStage` unrest/blast → 15 % rolls), crack → release (whoomp, director /
    bigMoment, face slow-mo) → flow (puffs via a 2nd E01 AshPuffs instance: new `brown` tint channel aR.w, roar via
    `meteors.sfx`, shake) → damage every 0.2 s (D01 crush with `innerRadius: 0.5` so D04 doesn't dent the slope,
    one cached RAPIER.Ball push scan: bodies carried + tumbled, traffic wake, props topple, ragdolls/animals via the
    F07 `vortex` hooks) → stop: W06 mounds `slide: 1|2` (T4 hook in T3's terrain/gen/mods.ts `modSlide` + biome.ts:
    packed snow / rubble look, covers roads), D01 rubble piles for rock, burial (dome mesh, fixedUpdate holds the car on
    the surface, 3 s throttle digs out, R / modeChanged frees). Physical boulders (≤ 8/4/0, phones 2) promoted from
    rock blocks within 260 m, removed after 25 s / 700 m (frozen in place as a drawn block). Whiteout DOM + 30 %
    engine flame-out for planes in the powder. Water entry → splashes + `eruption.tsunami()` (E04 or E01's ring).
  - Draws: blocks 1 (E01 rock shader, now exported from eruption/Slide.ts), puffs 1, crack 1 (+ dome while buried).
  - Commands `slide …` (aliases slides / avalanche / landslide), spawnables `slides.avalanche|landslide`, chaos event
    `avalanche` (own placer: steepest of 40 probes in the band), god items Chaos → Avalanches & landslides, Codex E05
    (TRY IT `slide try snow`: sliced ctx.tasks search near you, else findBiome alpine/arctic; car 700 m below; face 6 s).
  - Unverified in a browser (user rule, no smoke): the look of the crack strip / blocks / powder, the acceptance numbers
    (1 km run, car ≥ 30 m) on real alpine slopes (B04 hasn't landed: its def is still W03 defaults, so steep snow faces
    depend on the generic relief). `scripts/scenarios/e05.mjs` skipped (user rule).

- **E08 Apocalypse button** — `src/features/apocalypse/` (feature `apocalypse`, postCamera slot, ids ['E08'];
  `ctx.features.apocalypse` = ApocalypseSystem: `start / stop / skip / status / arm / cancelCountdown`).
  - `Apocalypse.ts`: entries `{t, label, kind (cost class), halve?, keep?, run(half) → '' | 'quiet' | 'error: …'}` built
    per run (`build()`), scanned every update on GAME time; act = index in `AC.acts` (0 omen … 5 aftermath, 6 end →
    `finish()`). Budget = ledger of {cost, until} (`AC.cost` / `AC.life`), cap per tier (phone/low 6, medium 10, high 16)
    − the frame-time guard; a blocked entry waits `maxWait` 4 s then halves (shower) or drops (→ `skipped`). Dynamic
    entries (`add()` inside a run: falling sky planes, volcano eruptions) push onto the same array. `keep` entries (sky,
    omens, lightning rate) also run when `skip` jumps past them. Centre ABSOLUTE; positions made LOCAL when an entry fires.
  - Calls: W07 `pushSkyOverride('apocalypse')` (F06's preset in chaos/sky.ts), F11 `sound raid on|off|auto` +
    `sound apocalypse|stinger` via ctx.commands, F06 `chaos.trigger('quake'|'gasmain'|'collapse'|'skyfall'|'nuke', {at})`
    as the generic fallback (F13 / D08 / D03 override those entries), E03 `stormstrike.strike` (walking lightning) +
    `rate ×3`, F04 `drop` / `shower` / `winter`, F07 `spawn`, P04 `pin` + `markHit`, E01 `volcanoes` / `erupt` /
    `tsunami` (E04 when it lands), X06 `doomsday.nuke` (else `missiles.nuke`, else the chaos nuke), F03 `director.request`.
    `quake` / `moonfall` commands are tried first if they exist (F13 / E09 syntax from the spec: `quake K S`,
    `moonfall X Z 3 25`); else the moonfall = an F04 extinction rock from the omen moon's bearing (eta 25).
  - `Omen.ts`: ONE draw (8 + 130 verts): black sun + corona (on `SKY_UNIFORMS.uSkySun`, lifted 11° on its bearing at
    night), omen moon (mottled, Voronoi cracks glowing with `crackTarget`, a chunk cap vanishing with `chunkTarget`),
    sky seam (great circle A→B, opens from the middle). Directions only, on a sphere at 0.9 × far, depth-clamped,
    renderOrder −8, premultiplied blend (ONE, ONE_MINUS_SRC_ALPHA). Targets smoothed in uiUpdate (real time).
  - `Titles.ts` + `apocalypse.css`: letterbox, act cards, confirm countdown (3 s + CANCEL) now only behind
    `apocalypse arm …` (film shot); the god-menu item uses G01 `hold: 2` (T2 added it, v576) and starts directly. God items Chaos → Apocalypse (start, level, finale, titles, end), map action
    `apocalypse.here`, command `apocalypse` (aliases armageddon, endoftheworld), agent state, Codex, fragment E08.md.
  - Unverified in a browser (user rule): the Omen shader, the act pacing and the budget numbers on a phone.

- **B17 Bone wastes** — def `src/terrain/biomes/defs/b17-bones.ts` (ash dunes across `duneWind(seed)`, cracked pans
  `panMask` (2 m terraces), basalt mesas (80 m terraces), dry gullies = W06 `canyon(…, { rivers: false })` (rivers 0,
  lakes 0, seas 0.3), tar bowls 1.5 m, the Spine Bridge pad + gorge; scatter via new builders
  `src/terrain/models/builders/{vertebra,ribcage,skull,skeleton}.ts` on the leaf `src/terrain/models/boneGeo.ts`
  (tube / blob / vertebra / skull with socket holes `skullHole` / `skullSocket`); a dig-camp cluster). Pure kit
  `src/terrain/bones/kit.ts` (salts 6700+): species layouts (`skeletonLayout(0..2)` + the bridge `3`, MODEL space, +X =
  head, BoneDef: kind vert / arc (Bézier P0..P3, P0 = attachment) / long / skull / deck, `on` = what it hangs on,
  `anchor`, `grounded`, `holds` = the vertebra a leg holds), `bonesFarModel(species, band)` (W04 mid / far models),
  `speciesOfCell` (one species per W04 5 km cell: the three rules' `accept` agree), Spine Bridge lattice
  (`bridgeCell/bridgeNear/bridgeGround`, 14 km cells), tar pits (`tarAt/tarPitsInRect`, 640 m cells, pans only).
  - W04 rules: leviathan replaces ribGiant in place (non-late), titanbeast + skywing are `late` (no other biome's ids
    shift; W05 landmark ids DO shift by 2, accepted like B14). `collider/breaks: 'none'`, `proxyHide` = `BONES_PROXY`
    (W04 draws only beyond it), `ruinable: true` + a 1-line **T4 hook in T3's Giants.ts `markRuin`** (non-extra
    ruinable sites can be marked ruins: a slumped skeleton leaves the skyline).
  - Live `src/features/biome-bones/` (feature `bones`, postVehicle order 6): `skeletons.ts` (sites from
    `giants.near()` (yaw = W04's hash from the id, scale = height / layout height) + accepted bridges, one sliced build
    at a time ('bones' task), ≤ 120 capsules within 1.5 km over all skeletons (refresh 0.4 s), ONE D01 handle per
    skeleton (box bound, hp ∞, noTarget, NO collider binding: hits resolved per bone by capsule distance, × `hitMul` 40),
    rib bells, chains (`startChain` → `fallVert` → neighbours by spine order |Δi| = 1 queued 0.15–0.4 s, stop at
    anchors / grounded, ≤ 40), slump (3 ribs lost within ±2 vertebrae), legs (`checkAnchor`), landings (dust, boom via
    `wonders.sfx`, D01 crush skipping our own handle, shake), ruin at 15 vertebrae down, `wrecked` persistence per
    site key, the Skull Arena hulks (6 D01 debris boxes)); `skeleton.ts` NearSkeleton (ONE BatchedMesh: shared vertebra
    + skull geometries, a unique tube per arc / long bone / deck slab, rel frame = world axes around the base; drape:
    spine offsets smoothed ±3, rib tips / feet sunk 16–22 m into the real ground; anims: drop / fold (about the end in
    the ground, top swings where it leans = ribs fold in) / ride (bridge decks + ribs follow their vertebra); colliders
    capsule / cuboid (decks, socket plates) / trimesh (the hollow Titanbeast skull = arena)); `tar.ts` (disc InstancedMesh
    + bubble shader, fossils, car drag + swallow → requestReset, fires / geyser on `blast`); `plumes.ts` (ash plumes in
    the shared WonderDust (cap / colour / `lift` / `wind` added to src/features/wonders/Dust.ts), ash slump = D01
    rubble pile); `material.ts` (bone detail + FAR_SQUASH + haze + night phosphor `BONE_UNIFORMS`).
  - **T4 hook in T8's Audio.ts** (`bones.sfx`: bell = 4 sine partials 1 / 2.76 / 5.4 / 8.9, crack, groan).
  - Commands `bones`, `ribs go [air]`, `spine go [car|air]`, `skeleton collapse|list|go`, `tarpit [go|ignite|erupt]`;
    places bones.cathedral / skullArena / spineBridge; target words ribs / skull / spine bridge / tar; aim provider
    (cage at 45 % height); god items Chaos → Bone wastes; Codex B17; fragment B17.md; `?bonestest`.
  - **Rib Organ** (the surprise): going > 25 m/s within 45 m of a rib / tusk / finger / leg rings it (pitch snapped
    to A minor pentatonic, 1.2 s per bone) and flashes it (instance colour × up to 2.4, 0.7 s): a slalom plays a tune.
    Speed = the focus' ABSOLUTE displacement per 0.1 s (any mode). Low quality hides every 2nd standing rib > 1 km.
  - The one B17 smoke run (`--params bonestest --scenario idle --seconds 240`): boot clean, no page / shader errors, the
    orange sky + ash over the wastes; the queued chain's results were not logged, so the near build, drape, collapse,
    arena trimesh and the tar shader are UNVERIFIED in a browser (re-read before changing them).

- **B17-b Bone wastes extras** (all in `src/features/biome-bones/`, unverified in a browser: user rule):
  - `weeping.ts` WeepingFalls: every Leviathan skull weeps from both sockets (`skullSocket` × the skull's `rest`), ONE
    instanced draw = strip + pool disc in one template (`aPart.z` = kind), the vertex shader throws the parabola
    (aO socket+width, aD dir/v0/fall time, aE on/surge/poolR/seed), mist = 2nd WonderDust 'bones.mist' (same program).
    `damage.hit` near a socket → sob (surge 10 s); skull gone → falls drain; curtain crossing → fx.splash + toast.
    LOCAL sockets cached: `shift()` on originShift. Stand-in for B06's waterfall builder (never built).
  - `arena.ts` SkullDerby: a synthetic S01 site (`type 'arena.derby'`, key `bones-derby-<site>`, name 'Skull Arena')
    fed to `ctx.features.arenas.build(site)` (duck-typed: ArenaSystem is the feature object) via ctx.tasks; gate (+Z)
    faces the skull's open back, floor = max ground over the ring. `Skeletons.skullArenaHook` suppresses the old D01
    hulks (still the fallback without S06 or for skulls < 330 m). Dropped with its skeleton (`job.return()` → S06's
    finally{} disposes half-built arenas).
  - `toll.ts` TollGates: 3.5 km lattice (salt 6801), cell middle bones ≥ 0.6, nearest straight 'road' corridor segment
    with bones ≥ 0.8 → gate (ABSOLUTE, yaw = road dir). ≤ 2 built within 1.5 km, ONE BatchedMesh each (bone material:
    warm program; instance 0 = gate, 1 = boom rotated about its pivot), cuboid colliders (booth, tusk feet). Slow →
    lift; > 9 m/s crossing the boom line → smash (4 D01 'bone' cylinders with your velocity, slow-mo 0.35 for 0.7 s
    real, chord via `bones.sfx` bells, regrow 25 s); blast ≤ 40 m → wreck until world restore.
  - `farplumes.ts` FarPlumes (F10 stand-in, `fx.plume` taken first when it exists): 8 sprites per plume, ≤ 8 plumes,
    one draw, 150–420 m cross-fade with the WonderDust puffs, merges within 150 m.
  - `sound.ts` BoneSound (uiUpdate, every state; `ctx.audio.ac` → destination like S06's sound): moaningWind (2 gliding
    Q14 bands), ashHiss, rib whistle (nearest standing rib ≤ 260 m, 4 Hz scan, pitch = pentatonic(bellK/len) × 8),
    Weeping roar. `BC.soundVolume` × ambienceVolume.
  - Commands `tollgate [go|smash]`, `weepingskull [go [air]|sob]`, `bones weep|toll|derby`; places
    `bones.weepingSkull`, `bones.tollGate` (known gates only: no sync road search in the place list); target words
    weeping / tears / toll; god items Weeping Skull / Crash the bone toll gate / Derby in the Skull Arena.

- **B18 Pastel Sugarlands** — def `src/terrain/biomes/defs/b18-candy.ts` (ring 3, 120°, name 'Pastel Sugarlands'), pure kit
  `src/terrain/candy/kit.ts` (salts 6900+: palette `CANDY`, `SODA` flavours + `sodaFlavour(seed, lakeKey)`, `fizzField`
  (1 lake in 5), `plainLevel`, cake lattice 7 km `cakeSite / cakeAt / CAKE_HIT / tierR / tierTop / cakeWobble /
  cakesInRect` (46 % of cells, 16 % of those = the Great Layer Cake 1.2 km / 6 tiers / cherry), globe lattice 15 km
  `globeSite / globeNear / globeGround / globePadLevel` (never within cake R·1.4 + 480 m; 300 m pad)), geometry leaf
  `src/terrain/models/candyGeo.ts` (`Acc` with optional `aGlow`, `swirlDisc`, `tube`, `lathe`, `ball`, `box`,
  `caneStripe`, `LOLLY`, `lollipopDiscGeometry`: builders AND live code import it), builders `lollipop / gumdrop /
  candyCane / cupcakeHouse / gumballGlobe` (the village gumball machine) `/ licoriceArch`.
  - Def: height = plain + smooth dune swells (× (1 − cake footprint)) + cake tiers + globe pad. Shade: tier walls =
    sponge bands with cream / jam stripes + icing drips (angle noise), ledges icing + sprinkles (crystal style),
    cherry, cream apron, chocolate banks (`g.river < 90`), lake-shore foam, the pad's checkerboard. `water` colours are
    CHOCOLATE (rivers / seas: the camera biome's water colours apply to every lake and river); lakes ×2.5 get the live
    soda overlay. Scatter 9 rules (8 = licorice arch, appended: salts of 0–7 unchanged), clusters sugarVillage /
    cottonFarm, `giants: []`, `road: { id: 'candy' }` (R02 preset), townStyle candy, explosionStyle candy.
  - Hooks in T3 files: `scatterRules.ts lookOfRecipe` (every non-foliage `candy.*` model breaks into candy chips),
    `Scatter.ts wobbleNear` + `wobbleInstance(…, cap = 24)` and `Terrain.ts scatterWobble` (the jelly wobble, ≤ 64).
  - Live `src/features/biome-candy/` (feature `candy` = `ctx.features.candy`, postVehicle order 7, config
    `CONFIG.features.candy` = `CC`): `soda.ts` (candy lakes within 9 km, time-budgeted lattice scan, ONE merged overlay
    mesh with the terrain's exact 48-gon + `lakeWobble`, bubble / foam shader on ABSOLUTE cells, 4 `uErupt` boil slots;
    records (cooldowns) live in `recs`), `geysers.ts` (≤ 24 instanced foam columns, push = cached Rapier ball scan +
    `thawNear`, `fields()` = Fizz Lakes within 3 km spout + erupt every 50–80 s), `lolly.ts` (`scatterIntercept
    ('candy.lollipop')` → rolling Rapier cylinder discs ≤ 16, ω = (v × up) / r), `jelly.ts` (blasts → `scatterWobble`
    on 6 squashy models), `gumballs.ts` (GumballGlobe: one set of meshes re-posed on the nearest accepted globe,
    fill sphere shader = packed balls + `uFill` drain, transparent fresnel glass, fixed body + D01 hp 2600, shatter =
    D06 shardBurst + 240 own panes + slow-mo; GumballFlood: 1,500 / low 400 balls, matrices written straight into the
    buffer, 121² height grid sliced cell by cell ≤ 0.8 ms/frame, ≤ 64 / 16 nearest are Rapier balls, freeze at 30 s,
    LOD geometry swap at 450 m, culled as one pile after freezing), `cake.ts` (squish meter Σ blast reach ≥ 40 at a
    cake's foot → collapse: tier pieces slide / tilt / drop toward the blow with D01 crush, W06 `flatten` stump + two
    `slide: 1` mounds cut at 0.4 s, E05 `slides.start({ kind: 'snow' })` = the frosting avalanche at 1.4 s, collapsed
    until world restore), `lighthouse.ts` (waffle-cone lighthouses on ~1 soda lake in 3: tower / lamp / night beam =
    3 instanced draws, D01 hp 900 within 1.2 km, destroyed until restore), `sound.ts` (fizz / squeak / pop / globe /
    slump one-shots on `ctx.audio.ac`).
  - The one B18 smoke run (`--params candytest --scenario idle --seconds 200`, medium): no page / shader errors, 91
    draws whole scene; the shot shows dunes, swirl lollipops, jelly cubes, sprinkles and the lime Fizz Lake overlay.
    The queued chain after `soda go car` (geyser, globe, gumballs, cake collapse) was not logged: the geyser / globe
    fill / glass / cake-piece shaders are UNVERIFIED in a browser (re-read before changing them).
  - Commands `candy …`, `soda go [fizz] [car|air]`, `geyser`, `cake go [great] [air|top]`, `cake collapse`,
    `globe go [air]`, `gumballs`; places `candy.soda-lake / fizz-lake / cake-mountain / gumball-globe` (`teleport
    gumball-globe` resolves by id tail); target words soda / cake / globe / gumball + aim provider (middle of the glass);
    god items Chaos → Pastel Sugarlands; Codex B18; fragment B18.md; `?candytest` runs the chain after autostart.

- **B19 Megastructure wastes** — def `src/terrain/biomes/defs/b19-mega.ts` (ring 3, 240°, base plain 240 m so the 200 m
  trenches keep their floors above the sea), pure lattice `src/terrain/gen/walls.ts` (salts 7100+, no field import:
  the caller passes the biome `accept`): two line families ~60° apart (`wallFamilies`), line k at `lineOffset` (9–14 km
  apart), 500 m panels (`panelAt`: height 3,000 ± 400 wander, buttress every 4th, seeded gate 7 %, breach 1.2 %,
  junction cut + tower centre), `panelsInRect` (f,k,p triples), `junctionsInRect`, `wallGatesInRect` (for R01),
  ground helpers for the def (`wallLineDist`, `trenchCut` midway trenches, `gridBlock` plateaus 60–240 m / reservoirs
  on family 0's 2.4 km grid), `ARCOLOGY` dims + `ARCOLOGY_PROXY` 6 km. Def giants: rule 0 replaced in place
  (`megaSlab`, shatter 150k), late `megaSlabWide` (float 5–40 m: hums), late `megaArcology` / `megaArcologyTall` =
  far PROXIES (`proxyHide` 6 km, `ruinable`, collider/breaks none). Road style `{ id: 'mega', … }` (R02 data).
  Live `src/features/biome-mega/` (feature `mega` = `ctx.features.mega`, postVehicle order 8, config `MC`):
  - `walls.ts` WallSystem: active while `biomeWeightNear('mega', 30 km)`; sliced 'mega' task scan (panels ≤ 5 km
    first, then the view = W04 horizon clamped 30–90 km, low 18 km), recs Map keyed `f.k.p` (biome check margin-cached
    along lines, ground = 3 × `baseHeight`, y0 = min − 40). ONE InstancedMesh (unit boxes, `aSlab` = kind / crack /
    seed / lit) for panels (≤ 12 km one by one, 2 km groups ≤ 30 km, 4 km beyond), stumps (3 jagged steps at a breach /
    biome end), buttresses, crenellations + antenna forests + gate hazard frames (≤ 3.2 km), junction towers, fallen
    slabs + stumps + rubble. Translations relative to an ABSOLUTE anchor (mesh at anchor − offset: shift-free).
    Colliders (≤ 1.5 km, ≤ 60) + one D01 handle per standing panel (hp ∞, own HP 300k, base hits ×1.6, neighbours
    30 %); falls queued from D01 callbacks (`toFall`) and started in update. Fall = scripted angle (25 s, 0.25 linear +
    0.75 exponential), kinematic body on the pivot (base edge on the fall side), lands as a lying slab collider.
    Road gates: `isOnHighway` sampled along near panels' base lines (8 m) → extra gate holes (rate-limited per panel).
  - `sirens.ts`: beacons = ONE Points (≤ 48k, along-line phase so no seams, depth squash, pixel floor), 4 chase slots
    (`uChase` lineId / t0 / start / w) racing 2 km/s for 14 km; horns per buttress every 2 km scheduled at
    (front time + distance / 343) through WebAudio; searchlights = ONE additive instanced cone draw (≤ 8, low 2) on the
    nearest buttress tops, sweeping at night, tracking the falling top edge on a breach.
  - `material.ts`: ONE MeshStandard patch for walls / arcologies / crawlers (kinds 0 panel · 1 buttress · 2 tower ·
    3 metal · 4 hazard · 5 rubble · 6 machine steel; windows on 40 m bands, pour lines, joints, cracks, haze + uTSquash
    like S01). `crawler.ts`: 5 km lattice (salt 7200), ≤ 14 km drawn as 2 instanced draws (boxes + cylinders), wake =
    shudder 3 s → 150 m kinematic move 18 s (sparks, rust plates, D01 impact ahead) → boom collapse 3.2 s → whine →
    F01 huge 150 m + fuelFire, burnt hulk persists (`woken`). `arcology.ts`: near arcologies from `giants.near` (yaw =
    hash2(seed, cell, 4000 + rule + 106), scale = height / ARCOLOGY.height), drawn only within 6 km of the CAMERA (W04's
    proxy beyond: no overlap), tiers pancake (12 % in 1.6 s, 1.1 s apart upward, 60 % chance per tier downward), dust
    curtains, D01 parts per tier (200k each), `planeImpact` inside a tier → collapse, `giants.markRuin` when done.
    `sound.ts`: horns, klaxon, grind, whine, hovering-monolith hum loop.
  - Show (index.ts): fall start = base dust, groan, director request on a proxy riding the top edge, toast; top edge
    > 343 m/s → `sonicBoom` event + crack; landing = 8 dust impacts + rolling dust wall along ±d, D01 crush along the
    slab, F02 'huge', `collapse.impact`, `bigMoment`, delayed shake, slow-mo < 5 km, neighbours hurt 30 % (dominoes).
  - Commands: `mega [status|go|restore]`, `wall go [air|gate|tower]`, `panel drop [nearest] [toward]` (= `wallpanel` /
    `breach`; **T4 hook in T1's src/agent/Agent.ts** built-in `panel` case forwards non on/off words), `crawler
    go|wake|list`, `arcology go|collapse [tier N]`, `monolith go`; agent state key **`wastes`** ('mega' = T7's mega
    ships); places mega.long-wall / wall-gate / junction-tower / dead-crawler; target words wall / panel / crawler; god
    items Chaos → Megastructure wastes; Codex B19; fragment B19.md; `?megatest`.
  - The one B19 smoke run (`--params megatest --scenario idle --seconds 150`, medium): no page / shader errors, 64 draws;
    the shot shows a wall with its slot windows + pour lines and a crawler (yellow steel + boom) in the haze. `panel`
    still hit the built-in then (fixed after: the Agent.ts hook), so the fall / sirens / arcology pancake / crawler wake
    are UNVERIFIED in a browser (re-read before changing them).

- **B21 Giant's table** — def `src/terrain/biomes/defs/b21-table.ts` (FLOOR 40 m dead flat, plank seams / board ends /
  walnut frame between 6 km parquet panels, raised fringed rugs, `gloss` style; scatter crumbs / coins / buttons /
  marbles / clips / threads / dust bunnies; `giants: []`; road `tape` data for R02; sky clamps the sun ≤ 28°), PURE
  lattice `src/terrain/gen/roomsets.ts` (salts 7300+, NO field import: the def uses it; `roomSet(i, j)` memo per
  thread, `roomSetsInRect`, `floorProbe` (rug / plank / seam / frame for height + shade), `rugRaiseIn`; ROOM dims, RK
  kinds, items ABSOLUTE with Euler YXZ + per-axis scale, GROUPS = what falls together and are CONTIGUOUS item ranges:
  group 0 = the table (top, 4 legs, mat, saucer, cup, coffee, cutlery, pencil, crumbs); new table items must be added
  before the next group is created). Live module `src/features/biome-table/` (feature `table`, postVehicle order 9,
  ids ['B21'], `ctx.features.table` = TableSystem in system.ts; index.ts = commands / places / S02 / Codex):
  - `furniture.ts`: sliced scan ('table' task: cells nearest first, sets generated + accepted inside the job: 9
    sampleBiome at the table + a 2.7 km ring, pure B21 only), ONE BatchedMesh (kit.ts near + far geometry per kind,
    perObjectFrustumCulled off: whole sets culled behind the camera > 7 km, instance per visible item, matrices
    relative to an ABSOLUTE anchor, rebased > 30 km), parentless fixed colliders per group near the focus (table top =
    `ground` for landings; chairs' legs within 950 m), one D01 handle per group (table: 4 leg parts 300k HP). D01
    callbacks only QUEUE (system.pending): falls unregister handles, never inside D01's loop. Instance writes go
    through `putMatrix` / `putColor` (pooled texel update ranges on BatchedMesh's private data textures: a
    setMatrixAt alone re-uploads the whole ~0.5 MB matrix texture).
  - `material.ts`: one MeshStandard patch, `aMat` (kind, param, tinted); the batching colour is DATA (rgb tint / domino
    pips / 8, a = flash), three's vColor × batching colour undone in color_vertex; glow kind × tint sum (lamp out = 0).
  - `falls.ts` (rod dynamics θ'' = 3g·2.5/2L sin θ, kinematic box rides it, stacks fan out, tips > 343 m/s → sonicBoom;
    ball rolls), `dominoes.ts` (trigger at 18°, push 0.15 rad/s ≈ 2 s a tile, lean caps on the next, last crushes the
    toy; low = every 2nd tile, trigger 42°), `cards.ts` (story-ordered ~20 s flutter), `spill.ts` (cup tip, lake
    drain, wave / curtain / puddle = 3 ShaderMaterials from uniforms, noOriginShift, LOCAL each frame; pushes dynamic
    bodies via a cuboid intersection; toys + crumbs ride the front and fall 1 km), `collapse.ts` (2 legs → tilt on the
    other two → edge slam → slide flat; rides captured poses; S02 `drop('tt.<key>')`, `undrop` on restore),
    `ambient.ts` RoomLife (clock pendulum 60 s / hands = game clock / ticks / hourly strikes, teapot steam, lamp glow
    via props `addLampSource` + additive floor light pools), `sound.ts` (one-shots + room bed / creaks / murmurs / fly).
  - S02: every standing accepted table's placemat = `registerAirportSource` site `tt.<i>_<j>` kind 'branch' at the
    top (main thread only). `tabletop go [jet]` = prepare + `airports.flyAt`.
  - Commands `table [status|go air|top|floor|collapse|clock|teapot|tower|restore]` (aliases gianttable, room),
    `tabletop go`, `dominoes`, `cards`, `cup` (alias coffee), **`tabletopple`** (T1 renamed it: `topple` is D03's alias;
    D03's `topple chair|books|lamp|clock|toy|ball|teapot` forwards here). Places table.top / cup / dominoes / cards /
    clock|teapot|tower; target words; god items Chaos → Giant's table; Codex B21; fragment B21.md; events table.fall /
    dominoes / cards / spill / collapse.
  - Unverified in a browser (user rule, no smoke run): every shader (furniture patch incl. domino pips / card faces,
    wave, curtain, puddle, lamp pools), the LOD / squash at 30–40 km, the BatchedMesh colour data path, S02 on the
    table top (a plane parked on the placemat), the scan's first-arrival cost.

- **B22 Voxel lands** — def `src/terrain/biomes/defs/b22-voxel.ts` (ring 4, 90°; terraced block hills from a
  coordinates-only `land()` + `terraces(h, 12, 1)`, Pixel Tower pads, Stair Mountains via `stairHeight`; shade gives
  TOP colours for ny ≥ 0.5 and WALL colours (soil / stone) for ny < 0.5 (the mesher asks with 0.25); rivers 0, lakes
  1.6, seas 0.5; W04 giants `voxelIsle` (float 260–340) + `voxelTree` registered in the def, both `late: true`; sky
  `pixelSky: 1` + `starSquare: 1`; road data `{ id: 'voxel', … }` for R02), pure grid kit `src/terrain/gen/voxel.ts`
  (NO imports: VOX_COL 4, walls at ABSOLUTE 4k − 1, tops at 4n + 0.5, `voxQuant / voxCol / voxCentre / voxBlend /
  terraces / voxHash`, lattices `stairSite / stairHeight / stairsInRect` (salts 7400+), `towerSite / towersInRect /
  nearTower` (7500+)).
  - T4 hooks in T3 files: `gen/height.ts` (sampleTerrain: a uniform voxel gen rect samples each point at its column
    centre and quantises; elsewhere voxel weight > 0.4 → `voxelHeight` resamples the column centre (`voxBusy` guards
    the recursion) and blends `voxBlend(w)`; `lakeAtCell` snaps voxel lake levels to 4 m multiples; exported
    `genRectBiome()`), `gen/tile.ts` (a uniform-voxel near tile → `gen/voxelTile.ts`), `material.ts` (ground style 3 =
    4 m block seams / tone / top bevels from ABSOLUTE positions), env `skyTypes.ts` (`pixelSky`), `skyOverride.ts`
    (copied + summed into `SKY_UNIFORMS.uPixelSky`), `shaders.ts`, `Sky.ts` (8 flat bands, square sun, square moon),
    `Clouds.ts` (box geometry swapped in while uPixelSky > 0.5, puffs snapped to a 40 m grid, flat normals). E03
    `BoltPool.displace` makes stepped 6 m staircase bolts while uPixelSky > 0.5 (own code).
  - **Mesher** `src/terrain/gen/voxelTile.ts`: columns 4 m (L0) / 8 m (L1) / 16 m (L2), `CONFIG.terrain.voxelMaxLevel`
    (2; the live module sets 1 on low at create / qualityChanged: workers only read it at init). TileManager's
    BatchedMesh slot is FIXED (smooth grid: 1,221 verts / 6,912 indices): tops are greedy-merged (equal height,
    colour within 7), walls merged along runs; over budget → retried with 2× columns, then null (smooth mesher). Tile
    edges cut columns in two (both tiles sample the same column centre: no crack), skirts on all 4 edges.
  - Live `src/features/biome-voxel/` (feature `voxel` = `ctx.features.voxel`, fx slot order 6, ids ['B22'], config
    `CONFIG.features.voxel` = `VC`): `cubes.ts` CubeSystem (ONE InstancedMesh of a 44-tri chamfered cube, flying
    slots [0, 224) then persistent [224, 224 + 2,192): cap 2,000 / low 600, oldest out = its column's TOP cube;
    ≤ 48 / low 20 Rapier boxes for blasts within 170 m of the camera, rest analytic with wall bounce; 4 m cubes
    stack on a per-column Map (ABSOLUTE keys) and slump to a neighbour lower by ≥ 4 m; pile cells 16 m → Rapier
    heightfield 4×4 through the column tops (≤ 40 within 380 m); rain anchors ≤ 64 reused within 230 m;
    `floorAt` = ground or pile top), `towers.ts` PixelTowers (chunks of 16 m = 4×4×4 cubes, `towerLayout`, ONE
    InstancedMesh + seam shader `voxel-chunk-v1` with night windows; D01 per tower within 2 km (part per chunk,
    hp 170 / base 260, bullets × 0.15); cuboid colliders within 1.3 km; D01 callbacks only QUEUE; support wave =
    chunks with no alive chunk overlapping below fall 0.12 s per round; falls are analytic, shatter on landing into
    14 cubes + D01 crush; broken set per tower key until `damage.restored` without `near`; slow-mo for the big one),
    `ripple.ts` BlockRipples (square shockwave rings of 4 m blocks, blasts ≥ 10 m in voxel land), `pops.ts`
    BlockPops (`scatterIntercept` on voxel.tree / tallTree / stone / house / tower / well → real cubes),
    `sound.ts` (pentatonic plucks + clack per landing ≤ 14/s, rain sparkle, tower groan).
  - Blast rule: any `blast` with style 'voxel' (the biome's explosionStyle, blast.voxel anywhere, cuberain) throws
    min(80, 3R) cubes; R ≥ 25 rains onto anchors; 6 ≤ R < 57 in voxel land cuts a W06 crater (token bucket 4, +1 / 3 s;
    D04 cuts ≥ 57 itself). Settled cubes within 0.6 R fly again (whole columns, top first).
  - Commands `cuberain [r] [here|ahead N|at X Z|pile]` (alias cubeblast), `cubes [status|clear|go]`, `tower [go [big]
    [air|car|hero] | fall | status]` (alias pixeltower), `voxel [status|go|stair [top|car]|lake]` (alias voxels);
    places voxel.stair-mountain / cube-lake / pixel-tower; target words pile / stair / pixel tower (tower / castle
    only near the voxel lands); aim provider = 55 % of a tower's height; god items Chaos → Voxel lands; Codex B22;
    fragment B22.md; agent state key `voxel`; events `voxel.cubes`, `bigMoment` kinds voxel.rain / voxel.tower.
  - Unverified in a browser (user rule, no smoke run): every new shader (ground voxel seams, chunk seams + windows,
    banded sky / square sun / moon, cube clouds), the mesher budget fallback rate, pile drivability (45° max between
    column centres), the tower support wave, cube rain arcs.

- **B20 Clockwork plains** — def `src/terrain/biomes/defs/b20-clockwork.ts` (ring 3, 300°; plain at CW.plain = 230 m
  so the 200 m wheel slots keep floors above the sea; ± 2 m swells, two machined groove families; shade zones from the
  probe: riveted steel roads + brass edges + timing marks, pits, slots / canyons (banded iron walls, oil floors),
  anvil plates with hazard rings, plinths; scatter tufts / bolts / rivets / cogs (`builder: 'gear'` =
  `src/terrain/models/builders/gear.ts`) / scrap / glow lamps; road data `{ id: 'clockwork' }` for R02; `giants: []`),
  PURE layout `src/terrain/gen/mechanisms.ts` (salts 7700+, imports only Rng: NO field import): regular 2 km cells
  (2–6 mechanisms, footprints INSIDE their cell → height() checks one cell + one landmark), 6 km landmark cells
  (clock / pendulumroad / mainspring / orrery / gearbridge), kinds MK (turntable, cogwheel, piston, pendulum,
  drawbridge, clock, mainspring, orrery, road), meshing via `master/ratio/off` (θB = off + ratio·θA), pure motion
  `gearAngle / pistonLift / pendulumAngle / bridgeAngle` + `…DownIn / bridgeRiseIn`, `mechProbe` (ground + zone for
  the def), `mechsInRect`. Variants: PISTON_R × PISTON_STROKE (vi = r·3 + s), PEND_L (bob radius fixed per L).
  Live `src/features/biome-clockwork/` (feature `clockwork`, postVehicle order 10, config `CC`):
  - `kit.ts`: every part as flat geometry + `aMat` (kind, param, glow); conventions in its header (turntable top at 0,
    cogwheel axle = local Y, pendulum arm swings about local Z, leaf along +Z, clock / spring height 1).
  - `material.ts`: one patched MeshStandard (brass patina, copper, verdigris, steel, rust iron, clock face / glow ×
    night, hazard stripes; batching colour = rgb tint (signals) + a = overclock heat) + far squash + haze (B21 style).
  - `mechanisms.ts` MechSystem: sliced 'clockwork' scan (cells + landmarks nearest first, accept = pure B20 at the
    centre + 4 points), TWO BatchedMeshes (static frames: texel-range writes; moving parts: every matrix each frame
    from the pure pose), kinematic bodies within physDist (≤ 30, nearest first; `prepare(rec)` pins one for 12 s —
    teleports onto turntables use it), parentless fixed colliders for frames / towers; crush rule (piston query
    cylinder in the last 2 m → D01 impact r 4 / 6e5 once per stroke + squeeze out; bob ball query → D01 by speed +
    swat; slot cuboid → grind). Mechanism clock `T` in fixedUpdate × gearSpeed; `extra` / `frozen` per chain root.
  - `overclock.ts`: ramp ×3, heat tint, sparks, cascade by distance (teeth = D01 debris wedges ≤ 40 near the camera,
    broken geometry swap `ttx*/cogx*`, piston jam + small blast, bridge slam), the runaway wheel (scripted roll over
    `terrain.heightAt`, crush every 0.15 s, falls flat), seize = frozen until restore.
  - `system.ts` ClockworkSystem: strike of twelve (clockHours crossing 12 / 24 while near: bells ×12, pistons slam via
    `slamT`, shake, radial hop, steam ring), signals (green / red from the pure phase), steam vents (160 m lattice,
    free static parts), 3 tick tempos + hum, Mainspring D01 handle (hp ∞, onHit queues the overclock), director proxy.
  - Commands `clockwork [status|go|tower|orrery|gearbridge|cogwheel|fell|strike|restore]`, `pendulum go`, `mainspring go`,
    `overclock [here]`, `gears <0..3>`, `phase`, `piston [go|bus]`, `turntable go`; places clockwork.*; god World →
    Gear speed + Chaos → Clockwork plains; Codex B20; fragment B20.md; agent state `clockwork`; events
    `clockwork.crush / overclock / strike` (types.ts).
  - Clock towers: D01 handle within 2.5 km (hp towerHp × H / 300) → `toFall` queue → rod-dynamics topple about the
    base edge (moving twin `clockm`, the static tower + hands hidden), landing = dust + D01 crush down its length,
    a last bell, 8–13 rolling brass gear debris (D01 cylinders); `clockwork fell [toward]`; restore raises them.
  - `breaks.ts`: D01 handles (metal, owner `CLOCK_OWNER`) on gears / presses / pendulums within breakDist 1.4 km:
    gear → `oc.shed` (12 teeth max), press → jam + small blast, pendulum → rod snaps (`pendr*` stump geometry, bob =
    a D01 debris cylinder with the swing velocity, `Rec.snapped`). The machine's own crushes / swats pass
    `sourceRef: CLOCK_OWNER` (a press never breaks on the car it flattens); the runaway wheel and tower landings don't.
  - Turntable ride assist (`rideStep`, fixed step): bodies on a disc slower than `rideSlip` 6 m/s relative to its
    surface are eased to ω × r (+ yaw rate) at `rideGrip` 3/s; faster ones keep their motion (the fling).
    Overclock races every clock tower's hands (`handExtra`); seizing freezes them (`handFrozen`) until restore.
    D01 calibration: dp = impulse (Δv m/s) × kindScale (explosion 12): a medium blast ≈ 240 dp.
  - The ONE smoke run (`--params clocktest --scenario idle --seconds 150`, medium; `?clocktest` = `day; pendulum go
    car` after 4 s): no page errors, 94 draws / 423k tris whole scene; the shot shows Pendulum Road, the arches and
    two swinging verdigris bobs. It also revealed the terrain offset (fixed after: `Rec.y`). Unverified: turntable
    riding (Rapier vehicle friction on a kinematic disc), the crush squeeze, overclock / roll / tower fall, night.

- **B24 Upside-down lands** — def `src/terrain/biomes/defs/b24-upsidedown.ts` (ring 4, 270°; ground only: meadow
  50–300 m via `upsideGround`, Mirror Hills, spring pools carved at the up-fall sites, the plates' shade BAKED into
  shade() (× 0.6 + lilac under a plate, only where g.w > 0.3: no T3 terrain-shader hook needed), lakes 2, scatter
  round / pine / flowers / glow `shadecap` / rock / `cairn`, sky `rainUp: true`, `giants: []`), PURE layout
  `src/terrain/gen/ceiling.ts` (imports only noise.ts; salts 7900+): plates per 6 km cell (`plateAt` memo, outline
  `plateEdge/plateRadius`, `hangDepth` underside relief ≤ 760 m, `topY`), peaks per plate (`makePeak`, tip clamp ≥ 250 m
  over meadow + 45 m slack + mirror hills; kind 0 / 1 Longest Spike 2.4 km / 2 Mirror peak / 3 cathedral spire),
  cities on 1 plate in 3 (`makeCity`: blocks on a 170 m grid, deck + 2 pylons + 1–2 towers), springs per 1 km cell
  (`springAt`, kept under a plate, not under a peak / mirror hill), `platesNear` (3×3, one-entry cache), `plateOver`,
  `platesInRect`, `springsInRect`, `mirrorHillAt`.
  - Live `src/features/biome-upsidedown/` (feature `upsidedown`, postVehicle order 12, config `UC`): `ceiling.ts`
    Ceiling (scan per 1.5 km, biome check = any of 9 footprint points `regionAt` dominant; near shells ≤ 3/2/1 per
    quality built sliced by `PlateBuilder` (geo.ts, radial closed shell, hanging-forest instances sampled on the
    underside); mid / far shells merged into ONE mesh (signature rebuild); peaks two instanced bands; forest + cloud
    fringe instanced; plate trimesh (MID shell) + peak hulls within 2.2 km tagged 'building'/rock; D01 root handles
    (owner `ROOT_OWNER`) within 3.5 km → `pendingDrops`), `cities.ts` (towers / decks+pylons / spires instanced,
    pylons D01 → both gone = the block falls as one rigid piece (analytic, g × 1.15, cap 170 m/s), impales (sink
    22–34 % / 70 % in water), crater on tall ones, landed towers redrawn as charred plain boxes = lights die; state
    per plate key in `broken` until restore), `drop.ts` (fall → impale 10 % → split → topple about the break with
    rod dynamics × toppleBoost → slam: trench + crush + shockwave; hull colliders; ≤ 4 kept), `upfalls.ts` (ribbon +
    pool ONE instanced ShaderMaterial, mist + top spray WonderDust, lift in fixedUpdate: Rapier cylinder query,
    velocity-targeted 26 m/s up ≤ 18 m/s² over g, released above 230 m), `shade.ts` (W07 tint preset
    `upsidedown.shade` mul sunIntensity under a plate; ≤ 8 additive shafts in gaps near plate rims, faded near the
    camera), `material.ts` (one flat MeshStandard, aKind 1 facade windows / 2 roof lamps / 3 glow, far squash + haze;
    NO env wet patch: the geometries have no normals), `system.ts` (activation 24 km, echoes queue, queued
    drops from far away, `?upsidetest`).
  - T4 hooks: T6's `src/features/citydamage/index.ts` (`city go|drop` → `invcity …`), T3's `src/world/env/Precip.ts`
    (`PRECIP_UNIFORMS.uRainUp`: rain velocity × −1, no splashes; the feature writes the camera biome weight).
  - Commands `upsidedown [status|go [air|jumbo|hero|car]|restore]` (aliases upsidedownlands, ceiling), `spike [drop
    [nearest|longest|mirror]|go|status]`, `invcity [go|drop|status]`, `upfall [go|status]`; places upsidedown.*;
    target words spike / hanging peak / invcity / inverted city / upfall; aim provider = peak roots / under a city;
    god Chaos → Upside-down lands; Codex B24; fragment B24.md; agent state `upsidedown`.
  - The ONE smoke run (`--params upsidetest --scenario idle --seconds 150`, medium): no page / shader errors, the shot
    showed plates, hanging relief + forests, ribbons, pools; shafts were blinding and puffs 80 tris → fixed after
    (shafts × 0.18 + camera fade, ico detail 0). Unverified: drops, city fall, the lift, night windows, shafts after
    the fix, rain up.

- **E04 Tsunami** — `src/features/tsunami/` (feature `tsunami`, fx order 4, ids ['E04']; API `ctx.features.tsunami`
  = the system: `spawn({ x, z, A0, R0?, abs?, source? })` LOCAL unless `abs` → "ok:"/"error:" string, `heightAt(ax, az)`
  ABSOLUTE, `active`, `status()`, `stopAll()`).
  - `Wave.ts`: one wave, ABSOLUTE centre + per-sample data, strips noOriginShift rebuilt per frame (origin-shift safe).
    n samples (256/192/128, phones ≤ 160), 10 Hz round-robin probes (64 waterInfo, 32 ground), samples die on another
    bodyId (lakes / rivers = land; NOT the level: O01 dips change `waterInfo.level`). Open: c = √(g·d)·speedK 2.4,
    A = A0·√(400/r)·shoal, cap 0.8·max(d, 45) + 4 (the wall stands up to ~40 m near shore). Landfall → shadow (keeps
    moving, diffraction revive 300 m past with 0.55 × neighbours' A) + a per-azimuth surge: v0 = 6 + 1.1·A (≤ 48),
    × (1 − climb/Ru), Ru = 2.8·A, ≤ 2.5 km → hold 12–20 s → backwash 40 % for 15 s. Profiles: swell ↔ breaking
    (curling lip) blended by steepness (A/depth). Drawdown: shore found by marching from the camera toward the source,
    dip via env.setWaterDip (own slot per wave). D01 'flood' + npcs.ragdollHit + ragdolls.throwAt at surge fronts.
  - `Tsunami.ts`: ≤ 2 waves (mega A0 ≥ 150 one), sources (damage.hit water r ≥ 30 → A0 = 6·(r/30)^0.8; meteorImpact
    giant+ / planeImpact water ≥ 5 GJ → 0.9·E_MJ^¼) queued from handlers, merge within 1.5 km / 4 s (bigger wins).
    Riders: every 0.1 s ≤ 40 dynamic bodies near the camera from ≤ 12 ball queries per wave (thawNear + traffic wake),
    each fixed step Δv toward the flow ≤ 0.7·v/s, cross-flow damped, lift while covered (land) / above-level share
    (sea). Events `tsunami {phase…}` + `tsunami.start` (first drawdown / landfall: E06 exodus evacuates the shore).
  - `WaveMesh.ts`: one ShaderMaterial kind per strip type (ring / surge uMud = 1), warmed with the aW geometry.
  - Commands `tsunami <here|crosshair|ahead|nearest-sea|x z> [small|big|mega|A0]`, `status`, `stop`; god items Chaos →
    Tsunami; spawnable `tsunami` (Disasters); chaos `tsunami` (Mayhem+); Codex E04. E01 `launchWave` uses it (falls
    back to RingWave on an error string); pumice ride `tsunami.heightAt`.
  - Unverified in a browser (user rule): the curl / surge shader look, real sea depths near the start beach (the
    nearest-sea pick prefers the deepest of 32 points at 6 km), car push distance (acceptance ≥ 50 m), scenario
    `scripts/scenarios/e04.mjs` skipped (user rule).
- **E06 Glacier calving** — `src/features/ice/` (feature `ice`, fx order 6, ids ['E06']; API `ctx.features.ice` =
  IceSystem: `calve / collapse / raise / status`). Commands `calve`, `shelf`, `glacier` (T6's Thin Ice owns `ice`).
  - `gen.ts` (pure, ABSOLUTE): B08's `iceCliffsInRect` does NOT exist (B08 is a W02 stub) → own lattice: 4 km cells
    (salt 6060), arctic weight ≥ 0.55 at a shore found by a Newton walk on W01 `coastDistance` (`toShore`), open sea
    ahead. `layoutJob` (sliced): front frame = three Ry(yaw) (+x along, +z SEAWARD = D01's part convention), columns
    20–38 m, per column the shore by bisection along the normal, 3 serac rows + a sloping tongue (row 3, hp ∞), shelf
    1 in 3 (`Rng.from(seed, hash, 6)` first draw) clipped to open sea, egg 25 % (`Rng.from(seed, hash, 8)`).
    `shelfCells` = jittered-grid Voronoi by half-plane clipping with edge labels (−2 landward edge, −1 sea/sides).
    `raiseDef` (IceSystem) puts a front on the nearest shore of ANY point (skips the city ±500 m, slides ±700 m along).
  - `Front.ts`: ONE BatchedMesh per front (+ crack ribbons child mesh, + clear-ice shell when a secret floats). Poses
    in MESH space (mesh.position moves with the origin → no shift handler). Static colliders (groups WORLD) while
    intact; moving ice = groups(WORLD|DEBRIS, ALL & ~WORLD): never touches terrain / the glacier (a column pivoting
    about a buried base would be shot out of the heightfield) but carries cars, hits other bergs. Calving: D01 part
    destroyed (serac hp 140 = one rocket; a column behind a standing one redirects to the front one) → queue
    (staggered) → crack (sound, dust, cyan ribbon on the face behind, shudder 1–2 s) → kinematic topple about the
    sea-side base edge (θ'' = 1.5·g·sinθ/h from θ0 0.1) → at 1.2 rad a dynamic berg with ω×r (onCalve 'fall': F09
    waterImpact 'huge' (NOT cataclysm: E04 would add a 2nd wave), E04 `tsunami.spawn` A0 4–12, roar, slow-mo < 1.6 km).
    Bergs: `applyBuoyancy` with a 2–4-per-axis point grid (8 corners give ~no freeboard), caps physical 12/6/3 →
    `demote` to kinematic bob/drift, > 36 → `sink`. Shelf: D01 parts = cells (hp ∞), onHit radius ≥ 30 / nuke /
    acc ≥ 2400 → `collapse` (microtask): Dijkstra crack times on the cell graph, ribbons per edge (3 jagged segs, grow
    from the earlier side), cells separate 1.2–2 s later: nearest N (precomputed at collapse) dynamic + edge push 6 s,
    the rest kinematic floes (drift τ 60 s, tilt to 5–35° about up × drift). Egg rises 3 s in (kinematic, shell mesh).
    Glow = BatchedMesh instance colour ALPHA > 1 (vIceGlow in the patched MeshStandard), env.patchMaterial 'ground'.
  - `IceSystem.ts`: sliced scan (ctx.tasks 'ice', 1.5 s / 600 m moves), build ≤ 4.2 km, drop > 6.5 km (`keep` 20–30 s
    for command arrivals), memory per front (calved columns, shelfGone, secret) until `damage.restored` (no near) /
    `glacier restore`; ambient calving (natural fronts ≤ 3 km, 40–120 s); hidden warm-up meshes (batched ice, cracks,
    clear) for the boot warm frames; `?icetest` chain. Chaos `calving` (Wild+, needs a built front near).
- **ASK-T5-mxr4ft9z · cachedOnly corridor queries on the main thread** (T5's `corridorsInRect(…, { cachedOnly,
  misses, missKeys })`: never routes a cold edge / places an airport cell / settles an S01 site). B27 `genCell(m, i, j,
  seed, q?)` takes the query (q.misses > 0 = provisional = a SUPERSET of the exact towers). NeonCity's main-thread job
  regenerates a provisional cell after warming (`routeMissesJob(missKeys)` or `warmRegionJob` when airport cells
  miss), exact sync after 3 tries; `ensureCells` (teleports) adds only complete cells, provisional ones go to
  `urgent` (worker batch first); the job now empties `queue` when done (a restart must not resend the city). Skyline
  main-thread fallback + index.ts `cellAt` memo use cachedOnly (memo skips provisional). `warmRegionJob`'s 60 s
  "recently warmed" skip now verifies with a cachedOnly query and re-routes LRU-evicted routes (`routeMissesJob`,
  exported). T3 hooks: `fetchCorridors` accepts a CorridorQuery; giants' main-thread `giantsAround(…, peek)` uses
  `{ cachedOnly }` instead of the routes-only CorridorPeek (no airport/S01 work either). Still sync on cold routes:
  neonforest `nearestRoad` (fell-onto-highway command) and bones toll gates (`corridorsInRect` per 2.2 km cell).

- **E07 Lava meets the sea** — `src/features/lava/` (feature `lava`, fx order 4 = after E01, ids ['E07'],
  `ctx.features.lava` = LavaSystem). Contact: local until B09 offers addLavaSurface (E07-b below).
  - `LavaSystem.ts`: ≤ 4 sources (5th freezes the oldest: slot gen bump), ≤ 12 lobes (6 / source), all ABSOLUTE.
    10 Hz lobe step: central-difference gradient (s = 10 m) of `world.groundHeightAt`, 55/45 inertia, v = k√sinθ·rate
    clamped [vFlat, vMax], width toward w0..w1 by flatness, rise > 2.5 m ahead = pond (spreads, stops after 20+ s),
    ridge (both ±43° probes 1.2 m under straight-on) splits, drop > 4 m/tick = lavafall (glows + falling spatter).
    Water (`terrain.waterInfo` depth > 0.6) → Entry: littoral blasts every 0.5–2 s (E01 AshPuffs plume / spatter with
    buoy −9.8, `eruption.bomb()`, D01 explosion r 12, flash, shake, car launch ≤ 26 m), steady steam + glow, bubbles,
    `env.addHotSpot` every 12 s, delta = W06 mounds (shade 1, top level + 2, depth from the CURRENT height so they
    stack; a new one each 0.45 r of tip travel; ≤ 12 / entry, ≤ 40 in all). Contact: `LavaMesh.hotAt` (row scan)
    → car drag + fuelFire + `game.explodeOrReset` after 3 s; plane low over lava → engines 0/1. Plume turbulence on
    `planes.currentTracked.body` + whiteout div. E01 `eruptionStage` 'waning' → 2–4 flank sources. Full
    `damage.restored` → clearAll.
  - `LavaMesh.ts`: ONE ring buffer of rows (5 verts across, rows 1024/1536/2560, phones low), rows link to the row
    behind (index quads written with the row; recycling cuts the follower loose), `owner[]` = lobe uid (a lobe whose
    head row was recycled restarts its strip). `aLava` = (side, birth on the lava clock, tag = gen·4 + slot);
    `uFed[slot]` = (fed, gen): fed channels age ×0.12. Top-level mesh moved by core: vertices = local − mesh.position.
    Shader: abs coords mod 4096, discard lobed edges, fresh → crust (3–13 s) → basalt (35–90 s), far squash + haze,
    lifted 0.003·distance over coarse far tiles. Unverified in a browser (no smoke run, user rule).
  - D01 trick: front / steam applies pass `innerRadius: 0.01` so D04 treats them as fronts (no molten crater / W06 cut
    every 0.5 s — W06 caps 96 mods and would evict volcanoes + deltas).
  - Commands `lava <here|crosshair|X Z> [rate] [s]`, `lava island` (TRY IT: raises an E01 island if none, become
    heli.mantis + teleport off the coast), `lava stop [last|now]`, `lava clear`, `lava status`; spawnable `lava.flow`
    (Spawn → Volcano); god items Chaos → Volcano; Codex E07; fragment E07.md.
  - Deviation: scenario e07.mjs skipped.
- **E07-b** (same folder; B09 still NOT landed when built):
  - B09 contact: `LavaSystem.publish()` looks up `ctx.features.volcanoes.addLavaSurface?(provider, 'lava')` every 1 s
    (duck-typed `B09LavaLike`; provider = `surfaceAt(ax, az)` → hot surface y | null, ABSOLUTE x/z; return value: a
    remover function, else `removeLavaSurface(provider)`). Published → local `contact()` stops (B09's rules). Re-publishes
    if `ctx.features.volcanoes` changes. When B09 lands: check its real signature against this (`lava status` →
    `b09Contact`).
  - `LavaChunks.ts`: cooled rows (effective age ≥ `mergeAge` 125 s, every `mergeEvery` 0.5 s, ring order = oldest
    first) copy into static per-source chunks (key = tag gen·4+slot, same material, birth −1e6 → basalt, Uint16,
    doubling to 8192 rows, ≤ 8 chunks: oldest evicted; a full chunk's successor duplicates the shared row → no seam).
    Ring row owner −1 = MERGED: its ring quads zeroed (one idx upload range per pass), vertices stay until the ring
    recycles the slot (the hot follower still draws to them). `used` counts unmerged rows only. The merge pass also
    rebuilds the hot rows' ABSOLUTE bbox (hotAt / hotNear early-out).
  - `LavaShimmer.ts`: ONE instanced draw (cap 20/40/64), ABSOLUTE positions in the shader (− uOrigin, `noOriginShift`),
    birth/life on the lava clock; additive wavy streaks. Spawned from `mesh.hotNear` (rows < `shimmerAge` within
    1.1 km of the camera, list refreshed every 0.5 s).
  - `CanopyDrops.ts`: DOM droplets (28, Web Animations, blown outward from the centre), `fade-cine`. Plume → `rain()`
    (speed from the plane's ground speed), shore blast < `dropsNear` m from the camera / car launch → `splash()`.

- **E09 Moonfall** — `src/features/moonfall/` (feature `moonfall`, fx order 8, ids ['E09']; `ctx.features.moonfall` =
  MoonfallSystem: `start({ax, az, sizeKm, eta, label})` ABSOLUTE → "ok:"/"error:", `cancel()`, `respawnRim()`,
  `status(full)`, `flying`, `eta`).
  - `path.ts` MoonPath: ABSOLUTE, analytic in game time. Start S = camera + moon dir (offset onto the chunk spot of the
    disc) × startKm (380); s0 = |S − T|. crack (≤ 12 % ETA) sits at S; approach s = s0·e^(−k t) to sF = finalSpeed ·
    finalT (log-linear = steady angular growth); final = cubic Hermite (start slope = k·finalT ≤ 2.5, end endSpeedK).
    dir(s) blends T→S into the entry direction u (S's bearing, elevation clamped 35–60°) between s0 and 60 km.
  - `Fragment.ts`: rock (IcosahedronGeometry(1, 7) = 1280 tris, merged + displaced, fissure + entry-heat shader lit
    by `SKY_UNIFORMS.uSkySun`), plasma shell (same geo ×1.3, additive, stretched back along the motion), the moon
    overlay (quad at 0.9·far, depth-clamped, renderOrder −7, premultiplied: phase like Sky.ts, cracks + the chunk gap).
    Sky-space proxy: drawn at dp = 0.7·far along the true direction × dp/dTrue when farther (no pop), resolved in
    the rock/shell `onBeforeRender` for the RENDER camera (director / photo cams move the camera after features update).
  - The one E09 smoke run (`--params moonfalltest`): no page / shader errors; SwiftShader ran game time at ~0.17×, so
    the screenshots only reached the approach (a bright speck near the view centre); impact visuals unverified.
  - Moon source (`pickMoon`): E08's omen moon when active (we draw no overlay, E08 draws its crack/chunk), the sky's
    moon when `uMoon > 0.05` and up (overlay tracks live `uMoonDir` = the clock moves it), else our own moon over the
    target (28° up, in view of a chase cam). DECISION: our own overlay instead of a W07 `uOvMoonCrack` preset feature (no T3 file touched;
    the day sky has no moon to crack). Touch: after a 'real'-moon impact the moon keeps its glowing wound at night until
    a world restore (`scar`).
  - `Puffs.ts`: ONE instanced draw for trail (CPU ring, ≤ 400), fireball dome/column/cap, base surge, ejecta streaks
    (ballistic, g 22, apex ~20 km), cancel burst shards; all relative to `uAnchor` (impact point, rewritten each
    frame from ABSOLUTE), analytic from `uImpact`; uploads only the written instance range (core/nogc).
  - `Crater.ts`: LavaCore (polar grid conformed to W06's bowl h − depth·(1 − u²), Voronoi crust cooling over
    lavaCoolS, dim glow kept) + Whiteout (DOM, z 6).
  - `presets.ts`: W07 `moonfall` (replace; `aimMoonSky(dir, wind)` mutates light/glowDir/weatherFloor.wind per frame).
    Weight 0.2 over the approach, → 1 in the entry; after impact aimed at the rising fireball, 1 for 8 s then out over
    30 s; F04 `meteors.winter(180)` at +4 s.
  - Impact steps (one per frame): F01 nuke blast (radius R = 1.3·D) → F02 ring (reach 40 km — F02 caps at 20 km —,
    speed 3000) → W06 crater (r D, depth 0.2 D, rim 0.04 D; `flat` = W06 ignored it: city/airport) + D01 crush r D →
    tsunami mega (water) / lava core → bigMoment → F10 mushroom plume → winter. Rock rain = F04 `drop`s from the
    crater's bearing (45 % within 3 km of you). Player: inside R → destroyed at d/3000 s + `director.cut` 12 s +
    context button RESPAWN AT THE CRATER RIM (`moonfall rim`); < 15 km → car impulse ∝ 1/d / plane joints facing it.
  - Tides (last 30 s): G09 `gravityZone(T, 10 km, 0.7)`, wind floor, `npcStartled` every 3 s, shakes; sounds via
    existing T4 events (`wonders.sfx` groan = the crack, `meteors.sfx` roar / airburst). `moonfall.start` event = E06
    exodus. `?moonfalltest` = moonfall 5 km ahead, 3 km, 20 s after autostart.

- **T4-N03 Bloom** — `src/features/bloom/` (feature `bloom`, postVehicle, ids ['T4-N03']; API `ctx.features.bloom` =
  BloomSystem: `plant(localX, localZ, size, color, {dormant})`, `dormant(absX, absZ, R, color)` (natural landmark
  fields for biomes), `resonate(id?)`, `clearAll`, `status`). `Field.ts` = one field as SoA arrays in ABSOLUTE coords:
  sliced generator (ctx.tasks 'bloom', runs while the seed falls): D02 `forEachSection` pre-pass (footprint grid →
  no spires inside buildings; each lot = an impale cluster + LotRef with its own arrival), crown + root cluster, hex
  lattice (cell ≥ 9 m, grows so the count fits the field's share of the pool), clusters / ramps (lean 58–72°, r 3.4–5,
  sunk so the up-face meets the ground), floes on deep water; arrival = d / lobe speed (12 lobes, ×1.4 on asphalt,
  grade penalty) → `order`; 64 m tiles (`all` + `col` = collider-eligible, `tileK` = index in the streamed entry).
  `Bloom.ts`: front pointer + growers (≤ 400/250/120), tile registered on its first spire (`colliders.addStatic` builds
  every collider disabled, enabled as spires finish via `collidersOf(entry)[tileK]`; stumps `setHalfExtents` in place)
  + D01 'structure' per tile (owner = the system; my own applies pass `sourceRef: this` so they never hit my tiles;
  onHit queues into a Float32 ring, processed in update → `breakSpire`: stump + dynamic top piece in the
  'bloom.piece' pool, ≤ 24, shatters on landing). 4 Hz candidate scan (`forEachRigidBody`, 64 near the front) →
  launch along the axis / skewer (KinematicPositionBased, released on stump / shatter / clear). Resonance: horn
  (car `input.state.horn`, SING `context` button = `singHeld`, `bloom sing` = `singCmd`; both set `input.touch.horn` in
  a car), `damage.hit` (source 'bloom*' ignored), red-line revving; shatter chain sorted by distance from the trigger,
  crown last → 3 scripted segments (crush on landing). Shader: `SING_UNIFORMS.uSingF[3]` (LOCAL centre, radius, sing)
  instead of a per-instance attribute (InstancedPool bands only carry matrix + colour). `Seed.ts` (seed mesh + streak
  particles, crack star mesh per field, additive), `sound.ts` (BloomVoices: crackle bed + chord nodes, one-shots).
  Chaos entry 'bloom' (Wild+), spawnable 'bloom.seed', god items bloom.patch/bloom/plague/resonate/freeze/color/clear,
  target provider words `bloom` / `crown`, aim provider = crown tip within 80 m.

- **T4-N05 Solar storm** — `src/features/solarstorm/` (feature `solarstorm`, fx order 6, ids ['T4-N05']; API
  `ctx.features.solarstorm` = SolarStorm: `start(flare|storm|carrington)`, `end(now?)`, `setLow(on)`, `running`, `phase`,
  `darkLive` / `lampDim(x, z)` (LOCAL), `watchStation()`, `status()`, `.cascade.start(localPt?, here)`,
  `.sats.drop(ax, az, size, flightS)`, `.station.launch(ax, az, seconds)`; event `solarstorm.phase`).
  - Phases flare (addFlash + W07 `solarstorm` copper preset 0.6) → arrival (static bed + own DOM static overlay, inline
    styles, class keep) → main (curtains come down, cascades, satellites, sky-traffic engine fails, Carrington station at
    +10 s) → fade (curtains rise, `cascade.restore`) → idle (`GRID RESTORED` chip). Green cast = preset
    `solarstormaurora` (weight = `aurora.overhead()`), F16 `spectacle.aurora = 'storm'` for the night dome (restored).
  - `Aurora.ts`: ONE mesh, (segs+1)×8 verts per sheet; polylines in a 25×10 RGBA32F texture (x, z rel. to an ABSOLUTE
    anchor, hem y, top y), `uShift` = anchor + drift − origin (no shift handler). Fold = sin formula mirrored on the CPU
    (`foldAt`) for the player's segment-crossing test (`cross`). Depth clamped to the far plane. W07's own aurora is
    × night by design (skyOverride.ts:890): no day aurora through presets.
  - `Cascade.ts`: candidates = CityData.props streetlights / traffic lights, S05 town lamps (`t.L.lamps`, ABSOLUTE),
    S11 `linesNear` pylons, else poles along your heading. Dark grid = Map of Smi cell keys (16 m nodes, 400 m district
    sweep) read by the **T4 hook in T5's src/world/props/NightLights.ts** (lamp() + the pooled-light update). Towns black
    out through `towns.cutPower` (restored in sweep order); `ctx.features.power` is the PowerSystem (`breakPylonCmd`).
  - `Satellites.ts`: analytic straight path from 55 km at 25° from the west, S(u) eased; fragments after 30 km; near
    (≤ 3 km) landings = F01 small blast + D04 crater + fuelFire + tracked bodies (InstancedPools `solarstorm.sat` /
    `solarstorm.panels`, wing wobble impulses in fixedUpdate).
  - `Station.ts`: BatchedMesh (truss, core, 8 wings; `userData.warmup`), path integrated backward from touchdown
    (~100 s, ~220 km out; a shorter countdown plays it faster), break at 70 km, clusters dive steeper (h × (1 − 0.95 f))
    and burst at 6 km, wings land as streamed tilted cuboids (ramps), core skips (`SS.skips`), trench + crush chain + hulk.
  - `Streaks.ts`: instanced ribbon (head/tail per instance), satellites + plasma sheaths, 1 draw.
  - E08 hook in Apocalypse.ts: act 0 +6 s starts a storm (level 3 Carrington); `stop()` ends it. `?solarstormtest` =
    Carrington + cascade + satellite + station 10 s right after autostart (the one smoke run: no errors, chip seen).

- **T4-N06 Skybreak** — `src/features/skybreak/` (feature `skybreak`, fx order 5, ids ['T4-N06']; API
  `ctx.features.skybreak` = SkybreakSystem: `crack(localX, localZ, size, {target, plan, dir})`, `pane(x, z, plan)`,
  `heal()`, `clearAll()`, `climb()` (async), `holePoint(out)` ABSOLUTE, `holeOpen`, `outside`, `keepHole`, `nightUp`,
  `status()`).
  - Shell = sphere radius S (4 km) around the break's GROUND centre C (ABSOLUTE), impact dir d0 = up. `cells.ts`: a
    jittered-grid Voronoi in the azimuthal-equidistant plane of d0 (q = θ / cellRad); the SAME integer hash in JS
    (Math.imul) and GLSL (uint) → the shader's cells and the CPU pane polygons match exactly. Cells packed (i+16) +
    (j+16)·32, open state in a 32×32 RGBA8 texture (`Shell.setOpen`).
  - `Shell.ts`: cap mesh (polar grid, dir computed in the vertex shader from the frame uniforms) forced to the far
    plane, transparent, renderOrder −7, premultiplied: crack web (Voronoi borders + radial cracks, grows with uGrow)
    + the void (stars/nebula by VIEW direction) in open cells. `outer` = the dome from outside (only when the camera
    is above S inside an open cell), real depth, open cells discarded.
  - `Panes.ts`: ONE draw for every pane: merged triangle soup, 144 verts per slot (≤ 12-gon slab), pose in a 4×N
    RGBA32F texture (pos LOCAL + quat), sky face = env `skyColor` + `cloudDeck` along the original direction (GLSL_ENV_PARS),
    night face = SPACE_GLSL. No shadows (custom vertex shader, no depth material).
  - Fall is analytic: loosen 1.3 s (30 m inward) → y = y0 − vt²/g ln cosh(g t / vt) (g 50, vt 450 ≈ 14 s from 3.6 km,
    NOT the spec's 70 m/s terminal = ~50 s), drift + wind, spin about Y, tilt eased to the plan (flat sky-up / edge /
    plant). Targeted panes bend their drift onto the target. Landing: groundAt + one physics ray for flat panes (roofs).
    Slices: D02 `forEachSection` candidates gathered at detach (tallest per lot ≥ 28 m) → `cityDamage.collapse(set,
    lot, cut slab)` (D03 topples tall ones) + glass + D01 crush. Planted: `colliders.addStatic('skybreak')` cuboid +
    D01 'glass' handle (hit ≥ 350 → queued shatter), W06 trench, ≤ 12 (oldest shatters).
  - `ShardRiver.ts`: 3 rivers × 3.2k (phones 1.5k) instanced shards, 1 draw, analytic paths (uniform arrays, LOCAL
    from ABSOLUTE per frame), heal streams them to the hole. Grip −20 % via `addIceGripLayer` while one lives; tyre
    glitter on the fx glow pool (≤ 4 per 0.1 s).
  - Outside: camera-based visuals (`skybreakspace` W07 replace preset, outer dome, veil + chime, silence pad); plane
    body soft ceiling in fixedUpdate (planes only: hero / others pass freely). Climb: `control.become('plane.viper')`
    + `control.place` under the hole + `planes.autopilotGamma` each fixed step until outside / pilot input > 0.35.
  - E08 hook in Apocalypse.ts: skycrack finale runs `skybreak shatter|crack here` (sky shards off), moonfall finale
    cracks the sky 9 s after impact (level ≥ 2). Chaos 'skybreak' (Wild+, weight 0.3, 1–3 km). `?skybreaktest` = a
    crack 300 m ahead + a river + the outer dome for 3 s right after autostart (the one smoke run: no shader errors,
    river + HOLE chip seen).

- **T4-N04 Rift** — `src/features/rift/` (feature `rift`, preVehicle order 3, ids ['T4-N04']; API `ctx.features.rift` =
  RiftSystem: `open(localX, localZ, size, {dirX, dirZ, city, sea, source})`, `freeze(on?)`, `close(all?)`, `clearAll()`,
  `narrowest()` (ABSOLUTE), `status()`, `run` (JUMP IT state), events `rift.open|sea|fall|deck|close|run`).
  - The gap is ANALYTIC (`hooks.ts`): per rift an ABSOLUTE frame (anchor, unit axis), [s0, s1], centre c(s) = 3 sines,
    width = Wnow · smoothstep((clock − |s|/seam) / T) · taper(s), per-side jag hash per `cell` m (float32-exact CPU twin
    with Math.fround). Uniform arrays `RIFT_UNIFORMS` (2 slots) shared by: **T3 hook in src/world/env/wet.ts** (road /
    ground / foliage patched materials DISCARD inside the gap: terrain, city ground, roads, decks, trees vanish),
    **T3 hook in Ocean.ts** (discard), **T3 hook in Terrain.waterInfo** (`RIFT_WATER.fn`: no water over the gap except
    the fill), and the chasm mesh. No CPU rebuilds: widening / closing / origin shifts = uniform writes.
  - `Chasm.ts`: ONE mesh per rift (kinds: 6-row walls, magma floor, light seam, fill water, falls sheets, side cracks);
    vertex shader places everything from the same GLSL as the discard, so wall tops sit on the hole edge (0.2 m
    overlap). Static attributes = ground heights sampled once (centre + final lip per side). farSquash + hazeAmount.
  - `RiftSystem.ts`: sampling sliced through `ctx.tasks` (1.6 ms, coarse terrain > 2.5 km), then mesh + F13 quake +
    map stroke overlay. Bodies: 10 Hz Rapier cuboid query along the axis round the player (±650 m) → in the gap (≥ 3.2
    m, < 2.5 m above `groundHeightNear`) → WORLD filter bit off (player: `vehicle.groundless`) → wall clamp + bounce
    each frame → magma splash at −380 m / 9.5 s (moved −2000 m, disabled). Edge band 25 m push 0.2 g while widening.
    4 Hz per-64 m-segment thresholds near the player: lip dust, road slabs (D01 debris), blastTrees, D02 lots queue
    (collapse one / 0.5 s); decks found by `highways.roadHeightAt` at sampling → D01 crush + slabs. Sea: the nearest
    coast going out from the origin = one inflow; falls + fill (−400 → −60 m over 90 s) + steam columns + boat pull.
    Rift Run: 15 Hz forward scan for the crossing, ring + chip/context JUMP IT, in-air clear prediction → slowMo 0.3 +
    `under` camera override; landing on the far side → toast + `rift.run`. Close: 3 s, rubble InstancedMesh (≤ 300),
    D01 impact sweep, quake, bodies above −40 m thrown up. W06 trenches once fully open (outside flat zones, ≤ 14).
  - Chaos 'rift' (Wild+, across your heading, 1–3 km); E08 hook in Apocalypse.ts act 2 + 9 s `rift rift city sea`.
    `?rifttest` = a half-open crack (sea on) 120 m ahead after autostart.

## Gotchas
- `land.mjs --id X` records the land under X: leave `--id` out (default = the current task id) or `task.mjs done`
  refuses ("has not landed yet").
- Python on Windows writes CRLF in text mode: always `open(p, 'w', encoding='utf8', newline='\n')`.
- `IFx.sparks` / `IFx.flash` interfaces lack the impl's extra params (inherit velocity, colour): call through a cast.
- Agent `run()` lowercases every word before handing args to a registered command.
- SwiftShader smoke runs at ~0.15× real time: sim-time acceptance (e.g. "4 hits in 30 s") can't be measured there.
- `visual.setCharred(part, v)` sets an absolute value: keep your own accumulated charring.
- The legacy `explosion` event dips the car audio; the camera's death cinematic is now only for your own car's death
  (camera fix 2026-12-16). Prefer F01 `ctx.fx.blast({ tier, style, source })`: it applies D01 damage, emits `blast`
  + the legacy event, plays the tiered boom and the delayed shake.
- Feature create/init order = (slot, order, name): use `order` to run after a feature you depend on.
- `RAPIER.Ray` / shapes: create lazily (feature constructors run before the physics WASM is initialised).
- SwiftShader smoke runs skip the warm-up shader compile: a smoke run cannot validate a new ShaderMaterial unless it
  is drawn; re-read GLSL carefully (`#include <tonemapping_fragment>` + `<colorspace_fragment>` at the end).
- `fx.blast({ velocity })` may keep the vector: pass a fresh / constant one, never a reused temp.
- AirTraffic's own steering banks with Euler z = +atan(turn·v/g) (left wing UP in a left turn); fallingPlane.ts
  derives its bank from first principles (left = +X, Euler z < 0 = left wing down).
- Typed events now on main: `bigMoment` (F03, no extra keys allowed), `sonicBoom { position, velocity }` (jets).
- D03 (`ctx.collapse`): `register()` ALWAYS adds its own D01 destructible (one part per segment): an owner with its own
  D01 handle gets two. Its kinematic hinge keeps the pivot on the support edge: a block shorter than its pivot is high
  swings past hanging, tears off, drops and lands standing on its tip (keep D03 cut zones low on tall things).
  `unregister()` writes null for falling members (ignore writes while unregistering). Writes arrive in D03's update
  (postVehicle −5): read them in your own update. Its crush sweep skips only its own handle: it crushes yours.

- `planes.autopilot` is owned by MissileSystem's interceptor (set ONCE at its init, returns false when idle): never
  overwrite it for good — wrap it while yours flies and restore it (E02 `CraterDive.engage/releaseAp`).
- Game overwrites `ctx.features[<feature name>]` with the created system: the system itself must be the public
  API (a separate api object assigned in create() is lost).
- A biome def must never import (directly or not) `terrain/gen/field.ts`: field.ts reads BIOMES at module top level
  and the registry evaluates the defs first → TDZ crash depending on import order. Keep def helpers dependency-free.
- `titan` is W04's alias of `giant` (src/features/giants): a duplicate command name drops the second registrant's
  WHOLE command (aliases included). T3 dropped the alias in W04-b, T1's ASK put it back on purpose (v243): it stays,
  B16 verbs live under `titans …`, and `giant … tree | titan-<i>_<j>` fells B16 titans through T3's
  src/features/giants/titans.ts (W04 × B16 dominoes both ways).
- W06 `terrain.addModifier` (crater / trench / mound, ABSOLUTE): profiles SUM where they overlap (two abutting
  capsules = a pothole at the joint), ≤ 96 live (the oldest goes, silently): rate-limit repeated sources. Main-thread
  height queries see a cut at once; tiles / collider chunks regenerate in the workers (cut ~0.5 s ahead of an impact).
- Colours are LINEAR in three.js: a 50–80 % lerp toward a saturated colour still reads pastel after the sRGB
  output. Lerp to (near) 100 % or use absolute dark targets when you want a mood shift (F06 sky.ts).
- Sky moods go through W07 presets now (`registerSkyPreset` from src/world/env/skyOverride.ts + `env.pushSkyOverride`):
  never tint env's uniforms after the fact. Preset objects are read every frame by reference (mutate `light` /
  `glowDir` for a moving light). Agent words + the God-menu sky choice are lowercased: camelCase ids resolve through
  the T4 hook `presetId()` in T3's src/features/biomesky/index.ts.

- Command names: aliases are often registered through variables (D03 collapse owns `topple`): before naming a command
  run `registry` / grep the alias arrays, a duplicate is a boot error (T1 renamed B21's `topple` → `tabletopple`).
- A D01 callback (onHit / onPartDestroyed / onDestroyed) must not unregister handles or start things that do: queue
  and handle it in your update (B21 system.pending, B19 toFall).

- **The terrain adds an offset AFTER a def's height()** (gen/height.ts sampleTerrain inland: `h = beach (≤ 2.4) +
  (land + cliffBoost) · t`, cliffBoost = nearest coast's cliffiness × 15–37 m on 900 m noise, far inland too): a live
  module must never place things at the def's designed level. Sample `terrain.heightAt` once at a FLAT point of the
  thing's own pad (B20 `MechSystem.groundOf` → `Rec.y`; the B20 smoke showed the plain at 260 m, not 230). B21's
  fixed ROOM.floor items may suffer the same (unchecked).

## Decisions
- Lead rule (2026-12-16): build, don't test — typecheck is the gate, ≤ 1 smoke per task, land with `--no-smoke`.
- Event names `strike` / `strikeWarning` (spec names, not namespaced). Superbolt chance 1/30 (B25 passes its own).
- Engines take ×1.6 charge per bolt (P03's "electric × 1.5 on engines" spirit) so an engine can catch fire on 1 hit.

## Follow-ups

- T4-N04 follow-ups: unverified in a browser beyond the smoke shot (wall look / strata, magma bloom, the falls sheets,
  ring framing, under-cam framing, the clear prediction feel). Not built: plane canyon run (no wall colliders; planes'
  crash detection may read the terrain height inside the gap), D03 offset-pivot topples (lots use D02 collapse), the
  far half of a deck hanging down (decks just end: discard + D01 crush), road markings / non-patched decals float
  over the gap, rails only through D01, no heat-haze sprite band, the lane tilt is physical only (no camera tilt:
  T2's setTilt belongs to god-tilt), void cap not needed (the discard does it).

- T4-N05 follow-ups: unverified in a browser beyond one smoke shot (curtain brightness by day, crossing feel, skip
  arcs, wing ramps). Not built: neon B23 / B27 districts' violent flicker beyond the shared lamp flicker, traffic lights
  dying (no props API), city building windows going dark (D02 / world own them), W06 crater per core touchdown is
  r 20 only (no 25 m-wide path cut between touchdowns: D01 crush chain + D02 collapse at touchdowns instead), satellites
  use 1 bus model (not 3 kinds), engine "cough" = spool dip + 2 s avionics blackout (P01 has no relight API).

- T4-N06 follow-ups: E08's Omen seam is NOT reused as the first crack (own radial cracks); the soft ceiling only
  holds planes; panes cast no shadows; the sky face matches the dome only seen from near C; crowds just get
  `npcStartled` (no look-up pose); C03 ragdolls only via D01 impact; planted panes outlive their break (heal flies
  them to their old home); unverified in a browser beyond the smoke shot (web look from the ground, slicing, outside).

- T4-N03 follow-ups: unverified in a browser (user rule: no smoke): spire shader look, ramp drivability (collider =
  rotated cuboid, friction 1.1), launch strength, skewer pose (car keeps its rotation). Not built: crystal statues
  (C01 frozen pose), F14 stinger, D03 offset-pivot slide for impaled towers (uses `cityDamage.collapse` at 45 % of the
  slabs), deck piercing rules (spires use the LOWEST ground under decks), B18 / B23 natural blooms (API `dormant` is
  there, nobody calls it yet), neon-realm emissive-only variant (colour 'neon' is just a palette).

- F13 follow-ups: `scripts/scenarios/f13.mjs` skipped (user rule); unverified in a browser (shove strength `bodyK`,
  camera `camK`, D01 `dmgK` calibration vs D02 overkill 1400). Not built: the swallowed bus (wait for an R04 bus on a
  giant road sinkhole), tower sway / D03 lean, F02 foliage shake, ragdolls (C03 verlet) are only knocked, not pulled
  into the pit; fake pits read as a black disc (no pit walls).

- E06 follow-ups: B08 `iceCliffsInRect` (replace the lattice in gen.ts, TODO(E06/B08)); `scripts/scenarios/e06.mjs`
  skipped (user rule); crash ≥ 50 MJ is only the accumulated D01 damage (no own crash energy); cells/bergs ignore
  terrain contact (shallow water: they sink into the seabed out of sight); no F11 creak hooks (own synth sounds).

- B24 follow-ups: `scripts/scenarios/b24.mjs` skipped (user rule). Spec deviations: own analytic falls instead of
  W04 scripted falls / D03 pieces (blocks fall rigid), no T3 shade-mask shader (baked in the def), no
  `terrain/models/builders/{ceilingPlate,hangingPeak,invertedBlock}.ts` (the live module draws all), hp scaled to D01
  calibration (root 2,400 × len/1,400, pylon 700; spec 250k / 80k), `city` is D02's command (hooked). Up-falls rise from
  their own spring pools (real lakes get none). Hanging forest is not breakable (no scatter); plates never break. F11
  bed 'echoWind' / 'farFalls', F14 'inverted-waltz' data only (crack / land / groan via `wonders.sfx`). R02 road style
  'upsidedown' (T5). A blast on a hanging tree / the plate's underside does nothing yet (W03 breakAt is ground scatter).

- B20 follow-ups: `scripts/scenarios/b20.mjs` skipped (user rule). W04 far bands for clock towers / big wheels not
  registered (drawn to 10 km / 7.5 medium only). Mechanisms ignore highways (a highway may carve through a slot or
  pit); R01 could route around `mechsInRect` footprints. F11 ambience beds 'ticking' / 'machineHum' and F14
  'clockwork-march' are data only (sound.ts plays its own ticks / hum). Clock towers have no D01 collapse yet (W05's
  clockTower landmarks do). NPC ragdoll squash pose (C03) not wired: D01 impact only. Copper-green rivers = bank tint.

- O03: unverified in a browser (user rule): skull SDF look + tunnel alignment with the real autopilot, domino chain
  rate (acceptance ≥ 250/300 in 60 s), duck bob amplitude, UFO crater flooding (needs the ocean to draw below 0 inside
  a W06 crater), lane / car-island shading. `scripts/scenarios/o03.mjs` skipped (user rule). Spec deviations: the
  ball's release is proximity / D01 based (no 2e6 N·s contact impulse), pyramid uses D03 register (staged) instead of
  S01's Wonder engine, skull has no destruction. Ideas: skull jaw drop (D01 part), 🥚 map icon variant (U02 draws the
  per-egg icons), director shots for STRIKE / the UFO ring, F11 proper sounds.

- B22 follow-ups: R02 (T5) should render the def's `road: { id: 'voxel' … }` (slab roads, white pixel dashes, cube
  posts); F11 / F14: bed softWind, birds 0.4, night crickets, music 'pixel-meadow' (data only); C05 voxel look hint
  not set (no field for it); the cube bridge over a lake is NOT built; far Pixel Towers beyond 8.5 km are not drawn
  (W05's voxelTower landmarks carry the far silhouettes; a W04 `registerFarModel` would stop the pop-in);
  `voxelMaxLevel` changes after boot don't reach the workers (needs a WorkerPool config resend);
  `scripts/scenarios/b22.mjs` skipped (user rule).

- B21 follow-ups: R01 roads around the legs / floor groups (ASKED T5: roomSetsInRect obstacles); W05's table
  candidates (stele / invertedPyramid in T3's BIOME_LANDMARKS) still place there (our clock / teapot / tower are
  our own lattice); the spec's `terrain/models/builders/{table,…}.ts` were not needed (the live kit draws all);
  `scripts/scenarios/b21.mjs` skipped (user rule); low quality keeps 40 cards (spec: 20); real pooled fx lights for
  lamps not used (glow sprites + floor pools instead); the cup's collider stays upright after a spill; a toy mid-air
  when its table collapses freezes there.

- E05: when B04 lands (alpine def, `biome-alpine/avalanche.ts`, cable cars): its cable-car cables could snap on a
  `slide` event (B04 hook, optional); TRY IT could teleport to its pass road. F11 should replace the re-triggered
  `meteors.sfx` roar of slides with a proper rumble loop. E04: `eruption.tsunami()` already prefers `tsunami.spawn`.
- B17: R02 roads routed through the cages (T5) still open. Toll-gate placement calls `corridorsInRect` on the main
  thread (one 2.2 km cell per ctx.tasks call): if `perf hitches` names `bones` on arrival, move it to a worker.
- B26's def carries W04's giant rule since W04-b (`giants: [GIANT_RULES.neonTitan]`; B19 replaced its monolith rule in place; B17 now has its own three skeleton rules,
  src/terrain/giants/models.ts): when building those biomes, keep them, replace them with own rules, or set
  `giants: []` (the B16 pattern) if the biome draws its own giants. W04 does fell / dominoes / shatter / D01 /
  colliders for rule giants; `registerGiantModel(key, model)` adds a model; `giantCandidates(biomeKey, minX, minZ,
  maxX, maxZ, seed, out)` (src/terrain/giants/gen.ts, terrain-free) is the height()-safe query for ground shaping
  around rule giants (B16 uses its own `titanGround` instead). W04 × B16 dominoes both ways live in T3's
  src/features/giants/titans.ts (never add a W04 rule to B16). E01 calderas / E05 slide mounds / E09 moonfall:
  cut W06 modifiers (see the gotcha).
- B19 follow-ups: W04 `shape: 'wall'` NOT built (the walls are our own instancing; the W04 far band never sees them:
  W04's horizon ring / haze could adopt them). R01 (T5) should route roads through `wallGatesInRect` (we cut road
  gates where highways already cross, so nothing is blocked today). D07 (T6) charges only know D02 buildings: wall
  panels / arcology tiers have D01 handles (owner = WallSystem / Arcologies) a charge could hit through `damage.apply({
  target })`. F11 ambience bed 'concreteWind' / 'lowDrone' and F14 'brutal-drone' are data only. Arcology / crawler /
  monolith far LOD at night: W04 glow points only. `scripts/scenarios/b19.mjs` skipped (user rule).
- B16: the whole-tree fell stays ours (scars must be planned before the landing; D03 lands blocks with jitter). The
  cuts are D03's. Unverified in a browser (user rule: no smoke): the band seams / heartwood caps, the stump drop
  (≈ the broken band's height, ~4 s) and the lean-on-stump landing. Landmark pieces (lmWreck) could move to D03 too.
  W05: when its `sitesInRect` lands, the def's `landmarks` list names
  `titans.fallenBridge|stumpArena|rootGate`: either register thin StructureTypes that defer to the titan lattice or
  keep them out of W05's 3 km guarantee (they already fill the forest's empty cells). Spurs can still route through a
  neighbouring titan's roots (country roads already can: T5 corridor avoidance of titan trunks would fix both).
  Landmarks don't check road corridors (a country road may cross an arena: rare, accepted). Landmarks have no far
  LOD (built within 4 / 5.5 / 7.5 km, nothing beyond): a W04 `registerFarModel` silhouette would stop the pop-in.
- B26: asked T3 (water.glow → emissive river strips: the light rivers are only tinted until then) and T5
  (corridorsInRect threw on the main thread in the smoke run → titans may then ignore highways). A real 'mycelium'
  ground style (Worley cell edges) would replace the 'veins' fallback (T3). Fallen logs are only drawn within
  fallenKeep 9 km (records > ~60 km away regrow); a falling titan that gets no slot (all taken) is invisible.
  `scripts/scenarios/b26.mjs` skipped (user rule). Unverified in a browser: every B26 shader but the impostor.
- B23: R02/R04 (asked T5): neon road style + dark traffic. F14: `features.music.beatPhase()` is read by beat.ts.
  W04/W05 may adopt gen.ts' lattices (far glow points, landmark density). Roads can still cross a pyramid (no pure
  corridor query is cheap on the main thread). Hologram palm flicker shader + halo shells for scatter recipes would
  need Scatter.ts support (T3). `scripts/scenarios/b23.mjs` skipped (user rule: no scenario scripts).
- S01 Z02: not measured after the change (user rule: no smoke): T1's next hitch tour shows whether the 60 km arrival
  is clean. Possible leftovers: the BatchedMesh's first upload (one frame, 'upload'), `nearest()` sync searches for
  names / kinds beyond 72 km (commands only), Wonders.init's 60 km warm (behind the loading screen).
- S01: switch `Wonders.wrapAgent()` (runtime wrap of `ctx.commands.findTarget` + `ctx.towers.aimAt`, TODO(Z00)) to
  T1's `registerAimProvider` / target provider once they land (asked T1). D03: register wonders with
  `ctx.collapse` (segments/links, `chain()` for the tether) and keep plans.ts as the fallback. W04: hand the far
  boxes to `terrain.giants?.registerFarModel` + use its horizon haze. W05: adopt its `sitesInRect` (keep the
  StructureSite shape) and let the terrain flatten `pad`s (pyramid has one declared). R01: road spurs to the gates.
  D03: decided (see S01 above): no registration; if D03 ever gets a `damage: false` / external-D01 option, the
  generic plan (pyramid / statue bodies) could move onto it.

- E08 follow-ups: when G01 gets a hold-to-confirm flag on god buttons, swap the countdown for it; E09 `moonfall`
  command syntax must match `moonfall X Z 3 25` (or change Apocalypse.ts' MOONFALL entry); F14 music should listen to
  the `apocalypse` event (cut at start, stinger at act 2); the sky shards are plain F04 rocks (no white-violet tint
  option in `drop` yet); `scripts/scenarios/e08.mjs` skipped (user rule).
  B26 / B27: keep `sky: { preset: 'neon' }`. E09 now registers `moonfall X Z 3 25` (E08's syntax: x z size eta).
- E09 follow-ups: the +12 m tide on the fragment side is NOT built (O01 `env.setWaterDip` clears on depth ≤ 0: needs a
  T3 "raise" option); F02 caps a ring's reach at 20 km (spec 40 km); `scripts/scenarios/e09.mjs` skipped (user rule);
  the fireball / ejecta / moon overlay are unverified on a GPU (one SwiftShader smoke run with `?moonfalltest`).
- Asked T7 for `planes.blackout?(s)` (nose strike) and T6 for `vehicle.stall?(s)` (car strike); E03 already calls them.
- F05: T6 `vehicle.zap?(s)` still pending (treesNear landed and is used: Targeting + `lightning strike tree`).
- B25 follow-ups: `scripts/scenarios/b25.mjs` skipped (user rule). Tesla buzz / 'tempest' music need F11 / F14
  (data in the def). Puddle flashes = the env flash on the mirror water only. R02 (T5) could render the storm road
  style (black wet asphalt, cyan studs) from the def's `road` data; our rods stand on the shoulders already. Unverified
  in a browser: the tesla chain, anvil drop, gates, tree fall, wall cloud (the smoke run ended before them).
- F06 follow-ups: F07 tornado / F13 sinkhole+quake / E01 / E04 / E05 register their own chaos entries (+ combos:
  tornado × fire = firenado, lightning × tornado debris); E08 calls `chaos.fireAll()`.
- E01 follow-ups: when B09 lands, switch `B09Volcanoes` duck typing to its real types (field names, `near()` ABSOLUTE?)
  and drop the local raise from `erupt nearest` if B09 volcanoes are within reach (it already prefers them). O02 is
  checked (v450, `ctx.terrain.islandsInRect`, real crater fields used). **E04** landed: RingWave.ts stays only as the fallback when the tsunami feature is off (`?no=tsunami`).
  E02 should reuse `eruption.bomb()` / `erupt(id, …)`; F11 rumble when it lands (now meteors.sfx roar + wonders.sfx
  groans). D04 craters for bomb impacts are duck-typed (none until D04).
- E02 when B09 lands: check the duck-typed hooks against B09's real API (`volcanoes.lavaSurfaceAt / claim / release`,
  called from craterDive.ts; `craterEnter` is then B09's, ours stops while `b09.available`), keep LavaLakes for raised
  cones + O02 islands only. `scripts/scenarios/e02.mjs` skipped (user rule: no scenario scripts).
- F04 waits on: D04 `ctx.craters` (then the fallback crater code goes quiet by itself), F10 `fx.plume`, F09
  (`CONFIG.features.waterfx` → our water fallback stops), G01/G04 god menu (spawnables `meteor.*` + chaos items are registered).
- B27 follow-ups: traffic-network integration of the expressways (T5 lanes) would replace RealCars' lane following;
  cars spawn per streak index order (not nearest first); the needle's D03 segments are upright boxes (no yaw);
  skyline at > 36 km would need W04's horizon ring; `scripts/scenarios/b27.mjs` skipped (user rule).

- B18: per-lake water tints (O01 / T3) would replace soda.ts' overlay; the chocolate river's `sink 0.3` (V01 per-river
  surface) and "rain falls as sprinkles" (env) are not done; the candy factory is not an S07 sugar-dust chain site; the
  lighthouses have no topple animation (they burst); the Great Layer Cake / Gumball Globe / licorice arch / Fizz Lake are live-module or scatter
  things, not W05 landmark types (W05's own 'lollipop' landmark is the 150 m lollipop). `scripts/scenarios/b18.mjs`
  skipped (user rule). Globes are drawn only within 16 km (no far LOD beyond).

- **ASK-T1-mxr31e5j (Z09-f teleport timing): lazy place providers** — `src/features/structures/lazyPlaces.ts`.
  - `lazyPlaces({ feature, reuse, maxAge?, ready?, steps })`: the provider ALWAYS answers its cached list (ABSOLUTE
    places, valid from the old neighbourhood; [] before the first search) and queues the search as a generator
    (`steps(ctx, ax, az)`, `yield` between expensive sub-searches) in ctx.tasks (owner = feature, priority -1, tracked
    by TaskHandle because features `tasks.cancel(NAME)` their own owner). The job waits on `arrivalHold(ctx)`
    (streaming.quiet / fade + 2.5 s), runs ≤ 2 ms (≥ 1 step), and after a step > 12 ms every lazy search cools 2× that
    (≤ 400 ms) so cold steps don't chain. Empty result keeps the old list, retried after 30 s. `invalidate()` (also
    legal from inside the search: titans' spiral-road-pending) / `now(ctx)` (sync, unused so far). `drain(gen)` runs
    a step generator synchronously (commands).
  - Converted: bones (findSites once per search instead of 4×), neonforest (`findSiteJob` / `partnerJob` / `cellJob`
    yield per cold titan cell; `findSite` = drain), eruption (maxAge 20 s replaces the rimY key), clockwork
    (`mech.findJob` / `system.findJob` yield per lattice cell), neon (districts + landmarks merged into ONE provider),
    voxel (`towers.heightOf`: no far groundHeightAt for the blurb), neoncity (invalidated when `sys.metro` changes),
    candy, mega, storm, table, upsidedown (steps use the live focus inside, yields between finds), titans, eggs.
  - `arrivalHold` also gates bones' toll-gate cell queue (one cold cell = corridorsInRect of 2 km, ~1 s) and the S01
    structure scan's cold cells beyond `ARRIVAL_NEAR` 8 km (Streamer `parked` flag ends the slice).
  - Not mine: W04 `giants` provider (G.list → ensureAround → giantsAround 9 km sync) — its owner can wrap it with
    lazyPlaces. Single cold steps (findBiome, giants ensureAround, corridors) are still atomic: they now land after the
    arrival, one per frame with gaps, instead of inside it.
  - Gotcha: python `open(..., 'w')` on Windows writes CRLF: pass `newline='\n'` (or `sed -i 's/\r$//'`).

- **ASK-T1-mxr2b6m4 (Z09-e teleport timing: 'structures' 0.3–0.8 s / hop, 'neonforest' 2 s)**: the cold atomic step was
  `corridorsInRect` (every highway / country route around a far point + airport cells + pad lattices) reached through
  far builder ground probes (`terrain.heightAt` / `world.groundHeightAt` beyond the colliders) and B26's
  `fetchCorridors` site test. Fix = do the same work first in slices:
  - `structures/warmRegion.ts` `warmRegionJob(rect)` (pure): airport cells → `allEdgesNearRect` → each missing route via
    the sliced `routeGen` + `storeRoute` (shared cache) → each pad feature's PadSegments, a yield between pieces; 60 s
    per-rect memo. `structures/warmAirports.ts` = the airport-cell part (own file: lattice.ts imports it, warmRegion
    imports the pad gens, which import lattice.ts → TDZ cycle).
  - Streamer: every build = `warmThenBuild` (site ± radius + 300 warmed, then the builder: covers other lanes' builders
    too); during `arrivalHold` only sites ≤ `BUILD_NEAR` 3 km start. lattice.ts `candidateJob` warms the airport
    cells (radius + 3.4 km) before a cold `settle`.
  - neontitan/gen.ts: `ntCellJob` / `heartCellJob(i, j, warm)` (sync `ntCell` / `heartCell` drain the same core with
    no warm; gen stays feature-import-free: the warm fn is a parameter). NeonForest scan: one cold cell per slice,
    cold cells > 4 km wait for `arrivalHold` (`parked` ends the slice), a 2 km jump drops the running scan + old titans.
  - Still atomic: one route's own `routeGen` steps are fine; `allEdgesNearRect` cold junctions and a pad lattice's cold
    cell are single steps (ms-scale). Far wonder runtime collapses (`Wonder.groundAt`) still read cold corridors.

- **ASK-T1-mxr3fqxe (Z09-g profile)**: its bones / neonforest / neoncity stacks predate v873 (old line numbers):
  those providers were already lazy. Left: wonder `accept` probes → `airportPadBlend` placing cold 9 km airport cells
  around every candidate. `lattice.ts settle()` now runs `family === 'wonder'` accepts with `PAD_STATE.off` (natural
  heights): identical verdicts, since every wonder probe lies inside its radius and a site within radius + 400 of a
  pad + blend is rejected by the airport check right after. Keep new wonder accepts' probes inside `radius`.
  meteors / chaos `at <place>` use `registry.placesCached`. Still atomic: T3's `giants.ensureAround` (one step of
  bones' lazy search, after the arrival hold).

- **ASK-T1-mxr54ybz (Z09-h GPU teleport timing: biomeStorm 2 s, wonders.solid compile, structures per hop, bones 842 ms)**:
  - B25: `biome-storm/lazy.ts` `LazyCells<T>` (map + queue + ONE ctx.tasks job, priority -1, ≤ 1.5 ms + one cell per
    turn, nearest first): tesla / anvils / trees scans only READ made cells (`lazy.get` → undefined = queued); the
    job sets `made`, the owner rescans ≤ 3×/s from its last scan point. Anvils skip cells whose centre is > R + C.
    Physics builds (tesla towers, anvils, trees) are limited to ONE per frame each. Wall's `findBiome('storm', 120 km)`
    runs in a task. Perf spans `biomeStorm.core|tesla|anvils|trees|rods|wall`. Commands right after a storm teleport
    (`tesla topple nearest`) need the near cells made: a second or two (nearest first).
  - S01 wonders: hidden one-instance `BatchedMesh` (`wonders-warmup`, `userData.warmup`, batching colour, shadow
    caster, attrs position/normal/color/aMat) added in `Wonders.warmup()`: core/warm.ts has no BatchedMesh variant.
  - S01 Streamer: a jump no longer disposes every far structure in update(): they leave `live` into `dropQ`, disposed
    in the task slices (`drainDrops`, ≥ 1 per slice, half the budget). Spans `structures.drop|scan|cells` and
    `structures.build:<type>` (names the lane builder of a long step in `perf hitches`). Not measured (user rule).
  - B17: place search no longer calls `giants.ensureAround` (every W04 rule, 9 km, one step): **T4 hook in T3's
    `src/terrain/giants/gen.ts`** `giantRuleSitesJob(want, cx, cz, r, seed, out)` (peek mode, yields per computed cell),
    bones rules only → `skel.sitesFromRecords(recs, giantRules(), …)` (shares `pushSkel` / `pushBridges` with
    `sitesAround`). Commands' `findSites` still use the sync ensureAround (commands may block).

- **ASK-T1-mxr5wql0 (Z09-i GPU teleport timing: clockwork 613 ms, neonforest 946 / 734 ms, neon 382 ms, eruption.dive 387 ms)**:
  - Spans everywhere (names = what `perf hitches` now shows): `clockwork.near|overclock|mech|show|breaks|vents` (system)
    + `clockwork.scan|refresh|phys|towers|moving` (MechSystem); `neonforest.scan|drop|lod|colliders|falls|pods|timers|
    petals|hooks|flush|warm`; `neon.sky|beat|burn|near|kit|whales|trails|fences` (realm) + `neon.scan|rebuild|colliders|
    rings|arches|sticks` (kit); `eruption.diveNear|diveLakes|diveBlobs` inside `eruption.dive`.
  - Clockwork: the scan is a generator (`scanJob`); before the first mechanism of a 2 km cell that would be accepted
    (`wouldAccept`) it `yield* warmRegionJob(cell ± 700)` (landmarks: around the mechanism) so `groundOf` →
    `terrain.heightAt` finds the corridors cached; cells > 4 km wait for `arrivalHold`; a 4 km jump drops the running
    scan (task closure checks `job !== scanGen`). `findJob` (lazy places / commands) warms the same way. Vents don't
    build during the arrival hold.
  - NeonForest: `farReach` uses pure `sampleTerrain` (no carve) instead of `world.groundHeightAt` under the camera.
    `Tree.warm` 0/1/2: `warmTree(t)` = one ctx.tasks job (warmRegionJob site ± 450 → layout → rootFeet → shroomFeet);
    lodPass gives a full-model slot only to warm trees, ONE new slot per pass (the low tree stands in meanwhile);
    colliderPass builds physics only for warm trees.
  - Neon kit: while an arrival still fills cells (`pending`), a changed signature rebuilds only every 3rd scan (grands /
    Ring Road decks are complete from the first scan).
  - Eruption: LavaLakes measure (≈ 60 crater probes) waits for a sliced `warmRegionJob` around the crater ('eruption'
    task, priority -1). Not sliced: `sys.volcanoes()` (B09 / O02 `near` with new-rec groundAbs probes): the
    `eruption.diveNear` span will say if it is the culprit.

- **ASK-T1-mxrd92xi (Z09-p GPU teleport timing: neonforest.scan 0.4–1.2 s, neon.kit 795 ms, bones.toll 833 ms)**:
  found with ONE `profile.mjs --cpu` run over the 4 hops (the culprits were NOT the scans' own code):
  - `warmRegionJob` step 2 (`allEdgesNearRect`) was one unsliced call: country junctions (~0.3 s) + spur gates =
    S01 gated-site placement (~0.5 s, mostly cold airport cells) + Narrows cells. New `warmEdgeListJob` (same file)
    warms them one piece per step first (`getCNode` / `presentIncidentC` per country cell, `cellSiteJob` per gated
    type's lattice cell padded by spur length + gate reach, `narrowsCellCompute` per cell). Helps EVERY warmRegionJob
    user (structures, clockwork, eruption, neonforest, toll gates).
  - Cold 9 km airport cells get placed INSIDE `sampleTerrain` / `baseHeight` probes (~0.1 s each). B26: `NTWarm`
    (terrain/neontitan/gen.ts) has an optional `airports` warm run before `groundPre`; NeonForest passes `NT_WARM`
    (warmRegionJob + warmAirportsJob).
  - Neon kit: `neonScanWarm(rect, deadline)` (biome-neon/gen.ts) = airport cells under each cold grand (± 8.5 km) →
    the grand → airport cells under the rect, ≤ 2 ms per frame (6 behind the fade), one piece at least; the lists
    keep their old contents until it is done; then `neonItemsInRect(…, deadline)` (time budget, no 60-cell count).
    Risk: a teleport straight onto the Ring Road gets its deck colliders only once the warm is done (≈ the arrival).
  - Toll gates: `cellJob` = warmRegionJob(cell ± 1100) → cachedOnly `corridorsInRect` (misses → `routeMissesJob`,
    3 tries, then the sync query); the task steps it ≤ 1.5 ms per call. Commands' `findNear` stay sync.
  - Profiling tip: profile.mjs resolves source maps over HTTP while the run lives; to re-analyse a .cpuprofile later,
    load the maps from `%TEMP%/crashgame-smoke-perf-profile/assets/*.js.map`.

- **ASK-T1-mxrih38l (Z09-s GPU teleport timing: neonforest.scan 460 / 127 ms frames, neon.kit 217 ms)**: ONE
  `profile.mjs --gpu --cpu "teleport sky.neon-border alt 500"` run: EVERY long scan step was one cold 9 km airport cell
  placed on the main thread by `warmAirportsJob` (30–120 ms: `placeInCell` → `clearOfHighways` builds the cold highway
  lattice), reached through the Heart cells' `groundAtJob` and warmRegion's gated-site `cellSiteJob`.
  - `structures/warmAirports.ts`: `AIRPORT_PREFETCH.fn` (installed by `installAirportPrefetch(ctx)` from the structures
    Streamer, NeonForest and the neon kit) sends the cold cells to the S02-b placement worker (`ctx.airports.prefetchCells`,
    ≤ 2 in flight) and the job yields while it works; a silent worker for 15 s or no worker → the old main-thread path.
    `warmWaitTick()` changes on each such wait: slice loops (NeonForest scan + warmTree, Streamer scan + builds,
    lazyPlaces) end their slice instead of spinning their budget. Every warmRegionJob user benefits.
  - biome-neon/gen.ts `airportsWarm` (kit `neonScanWarm`) asks the same worker (the kit stays `pending` meanwhile).
  - NeonForest: cold Heart cells (20 km lattice) whose tree can't be within ARRIVAL_NEAR wait for `arrivalHold`
    (`heartCellKnown` in neontitan/gen.ts); the scan task aborts itself when the camera jumped (teleport while update()
    doesn't run); jump threshold = max(2 km, 0.3 × reach) so a fast plane keeps its (now longer) scan.
  - Profiling tool: `.smoke/t4/an.mjs` / `tot.mjs` (bursts + call trees under a needle, maps from the temp build dir).
  - Not measured after the fix (user rule). Possible leftovers: country junction steps in warmEdgeListJob (≤ ~50 ms
    over many steps), the kit's grand placement probes.

- T4-N09 follow-ups: unverified in a browser (user rule): ocean disc look, wave sweep orientation / collider fit,
  shell sizes, ridge feel. Not built: Parting (N08) `freeze?(on)` (N08 not built yet: add it there), frozen ships heel
  (held at their current pose only), P04 AI planes' HP loss, NPC traffic headlights, D02 façade frost overlay (roof snow
  via uSnow only), D03 'ice' collapse look, T6-N05 floes on thaw (the ice retreats from the edge instead), ragdoll
  4-piece burst (C03 shatter = shards + pop). Bodies inside the ice wave's volume stay FIXED (no visibility pass).
  One smoke run (v1208): boots clean, ocean shader compiles with the hook. ASKED T3: B10 swamp's `liftbridge` alias
  'lift' kills B16 titans' `lift` command (boot error overlay).
- INVENT (2026-12-17): specced + queued T4-N07 Landfall (hurricane: surge flood grid + waterInfo layer, roofs, the
  eye), T4-N08 Parting (sea split: extends the Maw hooks to lists `OCEAN_HOLES` / `WATER_LAYERS`, keep old names as
  aliases), T4-N09 Deep Freeze (frost front, sea ice, brittle frozen bodies, `tsunami.freeze/resume` ice wave). N08 and
  N09 share the hook-list extension: whoever builds first adds it in `maw/hooks.ts` + the marked T3 lines.
- **IN-my1a9uil28 / FR-0015 `autoslowmo off` = no automatic slow-mo at all**: gate in core Game.ts (`setAutoSlowMo / autoSlowMo`),
  driven by F08's saved switch (SlowMo re-syncs it per frame: film.reset rewrites saves). Off → `game.slowMo()` is ignored unless its
  3rd argument `asked` is true (agent `slowmo`), and `holdTimeScale` holds < 1 of owners NOT in `src/game/timeOwners.ts` don't count.
  Unlisted owner = automatic: add an owner there only for a menu / rewind / a speed the player asked for. Also gated:
  `SlowMo.hitStop` (unless bullet time is on), both replay clocks. Left: the customizer's crash test shares the 'customizer' owner
  (menu, stays slow). Typechecked only, not run in a browser.
- **IN-my1bml3u32 / FR-0019 `reset` = only the car, `teleport` = at rest**: `game.requestReset({ keepScene: true })` → `carReset` / `resetRequested`
  carry `keepScene`; every disaster / projectile listener skips its clear on it (a NEW one must too: `(e) => void (e.keepScene || clear())`),
  and Game calls `fx.carMoved()` instead of `fx.clearAll()`. Callers with keepScene: agent `reset`, auto-reset, falls / sinking. Full clear:
  R, buttons, `reset all`, film.reset. Teleport: `opts.rest` (set by the command unless `speed` / `roll`; Try presets and the menu's
  `… roll` still roll in; Nav / API calls never set it); hops < `TP.sameSceneM` keep the fx. Typechecked only, not run in a browser.
- **IN-my1bxqf633 / FR-0020 damage on the dam before it breaks** (T5's `src/features/dams/`): `Wounds.ts` (one per built dam) listens through
  DamSystem to `damage.hit`, projects the hit on the arch (m along it × m under the crest), counts a dose per block like D01 (linear falloff,
  concrete resist; D01 measures AABBs, so it is close, not equal) and paints a 1024 × 128 RGBA field (R soot, G cracks, B holes, A wet; created on
  the first hit). `woundMaterial.ts` draws it: one material per dam, ONE program (key 's08-dam|fr20-wounds'), geometry attribute `aTier`,
  column = gl_InstanceID. No extra draw calls. Clears on D03 restore, `damage.onRestore`, `dam reset`. `dam strength` re-registers the dams
  (hp is fixed at registration). Film log: `dam_damage` + `collapse` (hook in filming/Log.ts). Left: a dam unloaded beyond 7.5 km comes back
  whole, scars and breach alike (bridges remember, FR-0006: `bridges/Memory.ts` is the pattern); rewind does not take scars back.
- FR-0020: one smoke run: boots clean, the wound program compiles. The LOOK on the wall (sizes, contrast at film distance) was never seen: tune woundMaterial.ts / Wounds.wound() if a take shows it too weak.
