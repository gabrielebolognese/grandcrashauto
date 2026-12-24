# T5 · Roads, cities & places: lane notes

The memory of this terminal across sessions. Every session reads it first and updates it before finishing.
Keep it short and current: what exists and where, gotchas, decisions, follow-ups. Remove what's stale.

## Built
- **R04 Dense traffic** (`src/features/traffic/`, feature `traffic`, slot preVehicle, `ctx.features.traffic`):
  - `Lanes.ts` LaneNetwork: city RoadGraph edges + streamed highway EdgeRoutes resampled uniformly in ABSOLUTE
    Float64 (origin shifts never touch them). Road → Lanes (right-hand traffic, `lat` = right of travel), Junctions
    (city node ids `n<id>`, lattice keys `h<key>`; highway city exits merge into the city node). Spatial grid +
    `project(ax, az, maxD, fn)`. `signalState()` = the props' traffic-light phase (same hash/cycle, on `uTime`).
  - `TrafficSim.ts` SoA (cap 780): IDM + reaction delay (weather-scaled, TTC < 1.1 s = reflex), MOBIL-lite, signals,
    stop-sign grants, zipper merges, turning Bézier curves, panic/reverse/U-turn, crashes (→ physical within 380 m,
    else virtual wreck), horn cascade, spawning by lane-length density inside `rEff` (car cap), despawn, wreck towing.
  - `TrafficPhysics.ts` kinematic pool (nearest cars, predictive wake when the player closes in), dynamic conversion,
    rest → frozen wrecks (body freed), blasts (velocity kicks), crunch → `parkedCarHit` sounds + damage.
    Z05 (ASK-T1): dynamic slots are `physicsBudget.track`ed (owner 'traffic', pri 6, ONE options object per pooled
    slot): budget `onFreeze` → our `freezeSlot` (body-less static wreck, body back to the pool, return true);
    `onRemove` (cleanup) drops the slot WITHOUT pooling + `sim.remove`; `releaseSlot` UNTRACKS (else cleanup would
    delete a pooled body). `physicsBudget.cleanup` event → `clearWrecks()`. No `bury` (BatchedMesh, no per-car mesh).
    C05 animals have no Rapier bodies (custom quad ragdolls): nothing to track. No T5 code caches city building
    collider handles (T1 streams them now; only D02 citydamage looks them up).
  - `TrafficRender.ts` ONE BatchedMesh for near cars (multi-draw; per-instance RGBA: paint + state code bits
    brake/lights/indL/indR/flash/char×32) + 2 InstancedMesh far silhouettes + night beams (high). ~3–4 draws.
  - `kinds.ts`/`models.ts`: hero cars via `ctx.cars.instancingGeometry`, procedural van/bus/box/semi/tanker/carrier
    (+ carrierEmpty after a spill). TODO(V01): `fleet.batch(defId)` / `fleet.spawn` when T6 lands V01.
  - `TrafficSystem.ts` glue + API (wake, queryNear, panic, blast, spawnJam, spawnConvoy, pileupSetup, clearWrecks),
    carrier spill, tanker roulette (leak → fuel trail → r32 blast), secondary booms (budgeted), PILEUP ×N slow-mo.
  - Commands `cars`, `jam`, `convoy`, `pileup`; state `features.traffic`; god items World→Traffic; spawnables
    `traffic.*`; Codex R04; events `traffic.crash`, `traffic.honk` (F11 can play honks).
  - Old `src/highway/Traffic.ts` deleted; Highways exposes `trafficRoutes()`. The old settings toggle maps to light/off.
- **S02 Airports everywhere** (feature `airports`, slot postVehicle, `ctx.airports` = `ctx.features.airports`):
  - `src/world/gen/airportSite.ts` PURE `generateAirportSite(kind, ax, az, yaw, E, seed)` → AirportModel (ABSOLUTE):
    site frame x' along the runway A→B (yaw = runway heading), z' across, landside +z'. Kinds hub / regional / desert /
    military / altiport (sloped `PROFILE`) / island / branch. Tables shared with the lattice: `SITE_SIZE`, `RUNWAYS`
    (z', len, w, x offset), `CAR_PARK`, `PROFILE`, `STAND_BOX`. Stands for every type incl. viper/hammerhead/wraith
    (shelters = open-front arches) and `heli` pads. `tanks` + `vehicles` lists feed the runtime (ApronLife).
  - `src/features/airports/gen.ts` PURE lattice (9 km cells, 12 jittered tries, flattest of 6 headings, terraces up
    to ±42/52 m, 320 m from highway node-to-node lines, altiport ledge search in mountain cells): `airportSiteAtCell`,
    `airportSitesInRect`, `airportsNear(ax, az, r)` (P04), `airportSiteById`, `HOME_SITE`, `registerAirportSource`
    (O02/B16 pure sources, ids `isl.*` / `br.*`), terrain hooks `airportPadBlend` + `airportPadSegments`,
    `insideAirportPad` (highway planner avoids pads).
  - Terrain: `src/features/airports/padHook.ts` (no imports) breaks the cycle: `height.ts` sampleTerrain calls
    `PAD_HOOK.fn` (marked T5 hook), gen.ts installs it at load. `terrainSample.H()` and placement run with
    `PAD_STATE.off` (natural terrain) so the highway network never depends on pads. Corridor strips (gravel, no trees).
  - `AirportSystem.ts`: cell scan (30 km; S02-b: cells placed in `placeWorker.ts` via `placeClient.ts`, ≤ 2 in
    flight, results primed into gen.ts's memo with `primeAirportCell`; main-thread fallback 1 cell / 3 fast frames),
    ≤ 4 rendered within 12 km (far job: model → AirportRenderer deferred steps), near ≤ 3 km (site body: sloped slab
    pieces, lots, solids, cylinders; ApronLife; a static PlaneVisual per stand with LOD + fixed colliders + D01
    destructible that wrecks). Boarding: wraps `planes.board` + injects `planes.boardCandidate`; starts through
    P01's public `startAt(type, pose, 'ground', { before })` inside OUR fade (`fadeThen`), the pose computed at full
    black (origin-shift safe); T7's departure memory makes R respawn on that stand. `flyAt(type, ref, extra, fade)`,
    `takeOff(ref, type?)` (fade + runway, toast "Cleared for take-off"), `takeOffType` (save `airports.takeOffType`,
    follows the last plane flown), `runwayFor` (into the wind; altiport = downhill), places provider
    (`airport-<id>`, `airport-<id>-rwy`), `ignite`, state (+ `far`, `placement`).
  - `FarPlanes.ts` (S02-b): rendered-but-not-near airports get instanced silhouettes, ONE InstancedMesh per plane type
    for all far airports (the type's merged LOD-2 mesh found as child 'plane-lod2' of a throwaway PlaneVisual, damage
    variants aFx.y 5–8 + interior aFx.z < −0.5 stripped, position/normal/colour only, shared MeshStandardMaterial,
    instanceColor). Types build one per frame; boot warm-up mesh compiles the program. Every silhouette is a D01
    destructible (no body): far chains cook off (fuelFire ≤ 3 per airport, toast), wrecked stands are kept in
    `SiteRt.wrecked` (shared with the near statics: a far wreck arrives as a wreck, `wreckStatic(sp, quiet)`, no
    handle; `onDamageRestore` brings those back). Low quality draws only types ≥ 25 m.
  - Map "Take off here" (S02-b): U02 already pins every registered place (`airport-<id>`); T5 hook in
    `src/ui/map/MapScreen.ts` (pill above the card, F / pad RB) calls `ctx.airports.takeOffLabel/takeOff`
    (TODO(U02): move to `registerMapAction` when it exists).
  - `ApronLife.ts`: instanced tanks / fuel trucks / carts / windsocks (prop material + aTint/aInst), colliders on the
    site body, D01 `explodes` (tank r85, truck r26) → chain into the parked planes (STATIC_DMG r24–80), finale slow-mo.
  - `AirportRenderer` (src/world/render): bounds/elevation/render-origin per site, oriented + sloped grass, `pave()`
    sloped decals (`y1`), rotated/open arches, sloped fences ([x0,z0,x1,z1,y0,y1]), `buildStep()` time slicing.
  - Home airport: + 3 jet shelters (x −2060/−2110/−2160, z −40) + helipad; `airfieldFromCity` keeps known types only;
    `core/shiftData.ts` hook shifts `helipads` / `gate`. Agent hook: `fly <type> at <airport>` in `cmdFly`.
  - Commands `airports`, `airport info|go|fly|board|ignite|takeoff`; god items Chaos → Airports (finale), World →
    Airports (take off at the nearest, take-off plane choice); Codex S02; events
    `airports.loaded` / `airports.unloaded`; endpoint `public/endpoint/features/S02.md`.
  - **S02 perf (ASK from T1, Z01 run: airports p95 128.7 ms city-drive → 4.2; flight-low 17.7 → 4.8, SwiftShader):**
    `src/world/render/airportGeo.ts` (PURE, worker-safe) = the airport mesh code (low / detail / lights → typed
    arrays + bounds) as a generator (`airportGeoSteps`, yields every ~96 decals / 24 boxes / 24 fence panels / 8k
    vertices of conversion). `placeWorker.ts` `'build'` message: `generateAirportSite` + `buildAirportGeo`, transfers
    the arrays, sends a SLIM model (no paved/decals/lights/fence/arches/islands, collide-only solids/cylinders).
    `AirportRenderer` opts `geo` (wrap arrays, no copy) / `sliceMs` (fallback), ONE shared lights material
    (`airportLightMaterial`). AirportSystem: `plan()` per frame (cheap: start/drop jobs, urgent = player on the pad →
    finish now), jobs run in ONE `ctx.tasks` slice ('airports', `budgetMs` 1.5 / `budgetFadeMs` 6); far jobs yield
    `WAIT` while the worker builds (≤ 1 build in flight; error / 20 s timeout → main-thread build); `rt.sync`
    (ensureReady / urgent) never waits. `buildPhysics` is a generator (24 colliders per step, body owned at once).
    FarPlanes builds types as task slices from `planeModels.template(type)` (merged + gear + dims, no throwaway
    visual). `ApronLife.warm` at boot. Spans: `airports.scan|plan|build|statics|far|farBuild`. State `builds`.

- **R01 Endless road network** (pure net in `src/highway/net/`, feature `roads` in `src/features/roads/`):
  - `lattice.ts` highways in ALL directions: junction (i,j) exists iff its low-point search finds dry land
    (`dryLand`: W01 `seaC` ≥ nodeMinSea, not in a lake / river, ≥ nodeClear from city + home airport); negative node
    cache. Edge water rule `chordWater` (> maxWaterCrossing m of sea/lake → edge absent, rescue picks another).
    Lake City shore nodes stay special for row 0 i ≤ 2 / column −1 j ≤ 2 (old coastlines are exact there); trunks:
    row 0 east, column −1 north, column 0 north (forced). `EdgeRef.water`, `EdgeEnd.trim`, `EdgeClass` + country/spur.
  - `route.ts`: per-sample water (`wl`, sea/lake/river via `waterLevelAt`), deck targets seaDeck 15 / riverDeck 7,
    sky-high hump up to skyDeck 55 over ≥ 320 m of open water (not on the legacy `ref.sea` Coastal Bridge).
    Class-aware: `laneStart/laneWOf/outerOf(cls)`, `halfPavedMax(lanes, cls)`; minor roads: G 9.5 %, no tunnels /
    galleries, bridgeDrop 14, smaller smoothing; `highwaysAround` routes nearby highways INLINE (time-sliced) →
    `makeAvoid` DP cost + `findCrossings` → overpass (forced bridge, `noPier` ranges) or underpass under viaducts.
    Highways get `countryAvoid` (keep 110 m off country junctions, one junction per generator step).
  - `country.ts`: 1.6 km offset lattice `c<i>,<j>` (hwClear from highway junctions/chords, airports, home), chance
    0.55 + rescue, T-links (`teeLinks(hKey)`: best country junction each side, ≥ 30° off the highway line),
    `cNodeFrame` (straightest pair through, side roads ≥ 45° off with `trim`), `cNodeY`, `countryEdgeDesc`.
  - `spurs.ts`: gates from S02 airports (`airportGate`, `knownAirportSitesInRect` on the main thread) +
    `registerSpurSource` for W05/S01 → nearest country junction (highway fallback) within 3 km, grade-checked.
  - `net.ts`: `edgeDescAny`, `nodeAnyNet`, `allEdgesNearRect` (corridors skip country on rects > 24 km: map tiles).
  - `chunkBuild.ts` country path: dashed centre line, guard posts, curve chevrons (R < 220 m), single-column piers,
    lay-bys, `trimPads`; highway rail/median gaps at T-junction nodes (`teeDirsAt`). Country chunks 2× chunkLen.
  - `Highways.ts`: country scan job (`countryScanIter`, one junction per step, pre-warms CR+800+2·teeReach+cell),
    spurs only between scans, per-class unregister radii, far ribbon (country ≤ 3 km), graph edges `kind street2` +
    `net`/`style` (world/types RoadEdge add-only), `nearestRoad/roadY/routeCounts`, debugFlush re-plans every 100 ms.
  - Traffic (R04 Lanes) class-aware lanes; spurs excluded from `trafficRoutes()`.
  - Commands `roads`, `drive road …` (override of the built-in `drive`, plain `drive` = back in the car), `route`;
    god items World → Roads; Codex R01; junction cards on highways; endpoint `public/endpoint/features/R01.md`.

- **R01-b Sky-high bridges, spur rail gaps, country chunk groups** (pure net + Highways + feature `roads`):
  - S08 hook `megaBridgeFor(seaId)` in `lattice.ts` (PURE, memoized, ~40 junction builds once): the ONE mega-bridge
    per big sea = narrowest crossing ≤ `megaMaxLen` 20 km through the lobe's MIDDLE half (lattice columns / rows
    walked from each `CONFIG.terrain.geo` lobe centre over the sea, `seaWalk`), never through home, water ≥ 5 km and
    ≥ 60 % of the chord. Halcyon only. Seed default: `-1,2>-5,2` (15.9 km chord, 16.3 km route, deck 55 m, 93 %
    bridge, 8 kickers on it, a 600 m cable-stayed navigation span at L/2 via the same `pylons` / `skyPylons()`).
    `incident()` appends it for both junctions (trunk, forced, `EdgeRef.mega`),
    `edgesNearRect` adds it when its bbox meets the rect. Highways init skips it in the synchronous pre-route.
  - `narrows.ts` (PURE): every W01 STRAIT (`straitsInRect`, isthmuses skipped) → `NarrowsCrossing` = two bridgeheads on
    dry land along the axis at D0 = half + 61/(0.85·G) + 170 (+150 m steps), id `nw_i_j_k`, names "The <Bird>
    Narrows". Bridge edge `g:nw.<id>.a>g:nw.<id>.b` (class country, forced, `EdgeRef.sky` {x, z, half, main}); the
    bridgeheads are SPUR GATES (`registerSpurSource`, `SpurGate.cls = 'country'` → through road, traffic) so spurs.ts
    joins each to the nearest junction in front. `net.ts` dispatches `isNarrowsBridgeKey` first; `nodeAnyNet` falls
    back to `narrowsNode`. Cells (4096 m, W01's) are memoized per thread; main thread = `known` only.
  - W01's narrows search costs up to ~40 ms per shore cell (1.7 ms avg) → `src/highway/netWorker.ts` +
    `NetClient.ts` (≤ 2 cells in flight, primes `primeNarrowsCell`, main-thread fallback 1 cell / 0.6 s without
    workers, idle-closes after 45 s). Highways.refresh asks for cells within `narrows.radius` 7 km, routes the known
    bridges within CR. TODO(W05): a 'sites' message in the same worker for `sitesInRect` gates.
  - route.ts: `sky` tent (flat skyDeck over the channel ± half, 0.9·G ramps → viaducts), `EdgeRoute.pylons` (main
    span = sMid ± main, `noPier` there), plan.ts skips the lateral DP (dead straight). chunkBuild `skyPylons()`:
    A-frame pylons (lower legs + cuboid colliders, leaning upper legs via `prism()`), fans of stays, cross/mid beams,
    crown + coral cap + a blinking beacon (`out.flash`). Height `pylonHeightOf` (route.ts) = max(48, 0.22 × span).
    Far ribbon: sky routes use the highway far radius + slim pylon silhouettes.
  - Rail gaps: spurs.ts records highway-junction spurs (`hwJoins`, filled in `spurOf`) → `spurDirsAt(hKey)`;
    chunkBuild `teeSides` ORs them with `teeDirsAt`. Highways.register of a `g:` route ending at a highway junction
    → `reopenJunction` unloads that junction's built end chunks without a body (they rebuild with the gap).
  - Country chunk groups: minor chunks keep `geo` arrays (main GeoBuf only; lamp/flash stay per chunk) and draw
    through `GroupRec` merged meshes per 1024 m cell (anchor = cell centre, y 0). `groupDirty` SPLICES its job at
    index 1 (never sort `jobs` inside a job: runJobs shifts jobs[0]). Shadows per group (any member < 320 m).
  - Feature `roads`: `drive road bridge|narrows|halcyon` (`driveSky`/`placeOn`: route computed behind the fade),
    `roads` 🌉 line, Teleport places `bridge-halcyon` (city-side junction, facing the sea) + `bridge-<id>` (4 nearest
    known Narrows bridgeheads), god items World → Roads (Halcyon / nearest sky-high), Codex `R01b`, POIs
    `hw-mega-halcyon` / `hw-narrows-<id>`. Endpoint: R01.md "Halcyon Bridge" / "Narrows" sections.

- **R01-c Site spurs + wonder viewpoints** (pure net + Highways + feature `roads`):
  - `src/highway/net/siteGates.ts` (PURE): spur source over `sitesInRect` (S01's `src/features/structures/lattice.ts`
    today; W05 keeps the name) per 4096 m gate cell (sites in cell ± max declared `gate.dist` + 80). Only types that
    DECLARE `gate` get a spur; gate key `g:site.<site key>`, y = natural H, skipped when wet / near home / on an
    airport pad. Families wonder / landmark → `SpurGate.vista` = site centre → `EdgeRef.vista`. Imported by net.ts
    (every thread) and side-imports `features/wonders/gen` (types in the workers). `busy` guard: a road query made
    from inside site placement sees no site spurs (no recursion when W05 keeps landmarks off corridors).
  - netWorker.ts `'sites'` message, NetClient `request(kind, i, j)` (narrows + sites share ≤ 2 in flight),
    Highways `requestCells(kind…)` within SR + maxLen + 200; `known` = primed cells only. `debugStats` net counters.
  - route.ts: `VISTA_R` 12 / `VISTA_OFF` 5 → flat corridor pad behind the gate end. chunkBuild (`cls === 'spur'`):
    `vistaEnd()` turning circle (fan + trimesh), kerb, parapet arc with cuboid colliders, 2 telescopes, bench,
    brown "VIEWPOINT · name" board; `siteSign()` board 22 m in from the junction ("name · 2.4 km", blue airports /
    brown wonders). SignAtlas style 3 = brown.
  - Feature `roads`: `drive road vista|viewpoint|wonder` (nearest wonder within 30 km by gate, gate cell + spur +
    route computed behind the fade, `hw.ensureRoute`, car 480 m out driving in), `roads` 🔭 line, god item
    World → Roads, Codex `R01c`, endpoint R01.md "Roads to the wonders", arrival card "🔭 Viewpoint · name"
    (RoadsSystem.update, within 40 m of the gate end, re-armed 400 m back).

- **Island causeways (ASK-T3-mxqpr96k, O02 × R01 × S08)** (`src/highway/net/causeways.ts`, PURE, + feature `roads`):
  - Per O02 island cell (`islandAtCell`, 4 km): seeded roll `chance` 0.3 (hash of the island centre), not the home
    volcano; target = centre (archipelago: the 2 islets with the largest `seaC`); march along the `seaC` gradient to the
    W01 mainland shore S, island shore E = first H ≥ 1.2 ≥ 100 m past the mainland along S→target, gap ≤ `maxGap` 1500;
    island end I 20–100 m inland (off airport pads), mainland end M 70–560 m behind S (dryLand 50, H ≥ 2, not home).
  - Edge `g:cw.<key>.i>g:cw.<key>.m` (cls spur, forced, `EdgeRef.causeway` + `vista` = island centre → chunkBuild's
    turning circle + "VIEWPOINT · <island>" board at I). M = spur gate (registerSpurSource) → spurs.ts joins it.
    net.ts dispatches `isCausewayKey` before spurs; `nodeAnyNet` falls back to `causewayNode`; allEdgesNearRect adds
    them (terrain corridors too). plan.ts: straight (no DP). route.ts: `cwy` = low deck `deck` 4.5 m over sea (also
    the waterLift minimum), humpback arch `hump` 17 m ± `humpHalf` over the middle of the longest water run.
  - netWorker / NetClient kind `'causeways'` (one Causeway | null per island cell, primed); Highways requests cells
    within `causeway.radius` 9 km and routes the edges within CR. `CONFIG.highway.causeway`.
  - Feature `roads`: `drive road causeway|island`, `roads` 🏝️ line, places `causeway-<key>`, god World → Roads, Codex
    `R01d`, cards on rolling on / "Welcome to <island>". Endpoint R01.md "Island causeways".
- **R02 Biome road styles** (style data + render in `src/highway/style/`, player side in feature `roads`:
  `src/features/roads/styles.ts`; neon = slice 1, ASK-T4-mxpyd9yr):
  - `styles.ts` PURE: `RoadStyle` (every spec field + verge/skirt/structure, `look` = pavement variant, `accent` = 2nd
    pattern colour, `glow`, data-only `lanes`, `corrugation`), presets asphalt / neon / ice / crystal / candy / bone /
    chain / timber, ALIAS biome keys (arctic→ice, crystals→crystal, bones→bone, isles→chain, titans→timber, neontitan /
    neoncity→neon). `roadStyle(id)` memoized + `applyRef` (W03 `BiomeDef.road`: numeric surface/asphalt = pavement,
    string surface/tyres = tyre surface, line/centre/edges, shoulder hex = verge, barrier|rails, bridge|bridges,
    lamps|lights, lightColor…; unknown values ignored). `LOOK_VARIANT` (neon 0, candy 1, ice 2, crystal 3, plank 4, paint
    −1), aNeon code = kind (0 pave, 1 tube, 2 lamp, 3 solid) + 4 minor + 8 fork + 16 × variant. `CHAIN_BRIDGE` /
    `chainHeightAt` (shared with BridgeSystem).
  - `neonMaterial.ts` = THE styled road material (still `mats.neon`, one program): variant 0 = neon (unchanged), 1..4 in
    `styleSurf()` (candy stripes / banded canes, ice cells + cracks + frost, crystal facets + glowing seams + lines +
    sparkles + fracture net `uSCrack`, plank boards). Periodic cell noise (`sCell(p, per)`): s wrapped at 1800 m, world
    xz via `uSOrig` = origin offset mod 4096 → no jumps at origin shifts / wraps. Vertex sway for chain bridges (variant
    4 + aNeon.z < 0 = sway weight, `uWind`). `uSParam` = sway (0 on low), anim, matte (low: crystal matte).
    `crackRoads(ax, az, r, life)` module function (NeonRoadFx instance). NO non-ASCII in GLSL strings.
  - chunkBuild: `palOf(style, key)` for every style (asphalt → PAL_DEFAULT identity), pattern looks go through
    neonPavement / neonCountryPavement (`rowVar`, `rowCol`, `cv` colour override in `dist()`), painted pavement takes
    per-row `rowPal(i)` (R02 transitions: 200 m smoothstep blend toward the style at each junction `r.styleA/styleB`,
    route.ts; neon never blends). `deckVar`: plank/chain bridges → plank deck, ice → ice deck via `styledRow`.
    Barriers `barrierSeg` (snowPoles, candyCane, crystal, chainRail, posts, flags, none; rib = rail + `rib()`), same
    cuboid colliders as the guardrail. Country `countryMarker`. Lamps `styleLamp` (lollipop, crystalGlow, mushroom).
    Bridges: `archRow` (crystal blocks in the styled mesh / bone in main, per bay from `bayOf` = run.supRow), `icicles`,
    `chainDeckRow` (styled, swaying: underside, beams, handrail, hangers, main chains via `neonTube(…, hh fn, bottom, v)`)
    + `chainTowers` (static, lanterns), timber trestle X-bracing in `pier()`. Helpers `sc/sBox/sPrism/sDisc`, `prism(…, gb)`.
    Road collider tag material = style.surface. Chain-bridge rows skip median + streetlights (they'd float).
  - Highways: styled mesh casts shadows unless neon; `roadSurfaceAt(x, z)` (IHighways optional) ← World.surfaceAt (ice →
    snow, crystal → glass, chain → wood); far ribbon `farStyleCols`.
  - BridgeSystem: `styleDebris` (crystal / bone / ice / wood / neon / candy debris + D03 debrisLook), crystal `shatter()`
    in onFall (glassBreak shards + crystal debris + fracture flare + toast), `crystalBlast` on `explosion` (fracture net),
    stand-ins collapse crystal arch blocks (code 51 / 55) so they burst instead of riding down; chain bridges: `addChains`
    = 2 D01 targets per bay (CHAIN_HP 90) → `chainCut` (both sides → breakSegment the bay's deck pieces).
  - Commands `roadstyle`, `drive style <id> [bridge] [speed N]` (bridge: 140 m before the longest span; far case routes
    up to 10 candidate edges to find one with a bridge). God items World → Roads: "Drive a biome road style" (choice),
    Neon run, Crystal-arch bridge, Chain bridge. Codex `R02` "Biome road styles". Endpoint `features/R02.md`.
  - `voxel` preset (B22, ASK-T4-mxqyd4tt): `RoadStyle.dash: 'pixels'` (ref `dash` hex = centre colour, `dashStyle`) →
    chunkBuild `pixelDash(sa, sb, l, c)` = 4 × 0.6 m quads every 12 m, 3 cm up (highway separators + country centre
    line; the painted dash columns go plain) + a ±4 % per-row slab checker on lane columns. Barrier `'cubes'` (ref
    `posts: 'cube'`; `postColor` hex → `structure` for every ref): stacked cream cubes + red accent reflector, same
    guardrail collider; country `countryMarker` case too. God choice + `drive style voxel` + Codex line.
- **R04 crush (ASK-T8-mxq965n6)**: `TrafficApi.crush(colliderHandle, maxMassKg?)` = V05's FleetVehicle.crush look on
  traffic. `sim.crushed` (Uint8Array: the Uint16 flags word is full), `CRUSH` {sill 0.3, k 0.35, bulge 1.06} in kinds.ts
  (shader + collider read it). TrafficSystem.crushCar: dead (dmg ≥ 5 → no boom / leak; spill + onHeavyHit skip crushed),
  `phys.crush(i)` (wake / body back, `shape()` = low box, same mass), > 420 m without a body → flat virtual wreck, fx =
  glassBreak + dust + parkedCarHit + `traffic.crash` (F11: stuck horn / alarm) + panic. Render: state + `S_CRUSH` 65536
  (lights / brake / blinkers off, neon ×0.15, no underglow); shader squash after begin_vertex + normals after
  beginnormal_vertex; `makeTrafficDepthMaterial()` = shadow twin (near mesh + towns' Cars batch; near mesh now
  `userData.warmup`). `cars crush [n] [r]` = staggered queue (`pendingCrush`, seed-checked), god World → Traffic →
  Flatten. T5 hooks in T6's `heavy/Crush.ts` (step: parked branch; sweep: non-fleet colliders). Town parked cars: CarRec
  `crush()` = D01 owner (H03 fold finds it), silent kill, restore un-crushes. H03 still casts `TrafficCrush` (T8 may drop it).
- **R04 under fire (ASK-T7-mxqbl6yy, X03 guns)**: `TrafficApi.shoot(colliderHandle, dp, atLOCAL?, dir?)` (GunCore.impactFx
  calls it for every round on a `parkedCar` collider). `CONFIG.features.traffic.shoot`: dmg += dp / 200 / armour (heavy
  2.5, tanker 1.4); stages glass 0.12 (shards + `glassBreak`) → smoke 0.35 (`smokers` list, hood puffs, v0f × 0.6) →
  fire 0.7 (`burners`: ≤ 2 `fx.attachFire` on 3 `traffic-burn-proxy` objects, `stall()` = F_PANIC|F_HAZARD panicT 40
  no reverse, horn stuck, cook-off boom 4–7 s) → boom ≥ 1; tankers `startLeak` at 0.6. Low hit (< 0.6 m) on a light
  car > 9 m/s within 400 m: 25 % `phys.spinOut(i, side)` (wake + lateral lurch + yaw + sometimes roll). Never wakes
  otherwise. `pendingBoom` entries carry `seed` (slot reuse) + `keep` (shot cars wait for the budget, blast chains still
  drop). Slow-mo `beat()` (8 s cooldown, in front of the camera): tanker boom ≤ 320 m, spin-out ≤ 140 m.
  - Far cars: `weaponFired` → `phys.addRay` (ABS ring of 8) → `markHot` per step: cars within halfL + 1.5 + t × 0.035 of
    the aim line (≤ 1.6 km) get `hotT` (1.6 s) + `hotW` (0 = aimed: `markAimed` from shots / target `refresh`);
    `assign()` gives up to `hotCap` (8/16/24) extra KINEMATIC bodies to the best ones (frozen F_PHYS wrecks too, at their
    pose; near cars keep their normal slot). `makePhysical` refuses beyond 430 m (`PHYS_FAR2`): no ground there.
    `blast()` converts a kinematic slot of an F_PHYS wreck to dynamic.
  - Weapons target source `'traffic'` (`ctx.weapons.registerTargetSource`): one TrafficTarget per slot + seed (new
    object on reuse), kind car / truck, heat 0.4–0.55, burning 1; `refresh` → live pos + `markAimed`. Lock-on, homing
    seekers, `aim nearest car|truck`, the twin MG nudge and T6's auto turret now see traffic. Command `cars aim <kind>`
    (`aimTraffic` → `weapons.aimAt`), Codex R04b, state `features.traffic.shot`, endpoint R04.md "Traffic under fire".
- **R04 neon traffic**: `Road.neon` (Lanes, from the route style); TrafficRender state += 256 × (1 + district),
  paint = district colour; shader: dark glass body, `aEdge` (kinds.ts `addEdges`: barycentric corner + per-triangle
  feature-edge mask: boundary / crease > 32° / paint-glass-lamp boundary, welded at 1 mm) → glowing outlines + rim;
  underglow pools (1 additive InstancedMesh ≤ 40, medium+ quality, `glowOn`); state `features.traffic.neon`.
- **Live map marks (ASK from T2, U02 chaos layer)**: `src/world/liveMarks.ts` `LiveMarks(ctx, hz, keep)`: keyed glow +
  label on `ctx.features.map.mark` (`set(key, kind, ax, az, r, label)` cheap any time, pushed on change at ≤ hz and
  refreshed before `keep` s expire; `clear(key)`, `clearAll()` on dispose/restore, `ring()` one-off; call `update()`
  per frame). Users: AirportSystem (`airport:<id>`: bounds of what went up, label `Name · ⛽3 ✈️5 🚚1`, 'chain' 6 s
  after the last blast, then 'fire' to 110 s; fed by ApronLife `onBurn`, `wreckStatic`, FarPlanes `onWreck(…, ax, az)`;
  cleared on D01 restore / unload; state `airports.burning`), TrafficSystem (`tanker:<i>` 'fire' countdown
  `⛽ TANKER 4 s` following the truck; `traffic:pileup` ≥ 5 cars, 'chain' → 'blast' 8 s after the last crash, gone at
  40 s; TrafficSim keeps ABSOLUTE `pileupX0/Z0/X1/Z1`, crashes > 500 m off the centre don't grow it).
  **S07 / S12 must use it:** chain sites `chain:<siteKey>` ('chain' while nodes explode, 'fire' while burning,
  label `Refinery · 12/40`); launch sites `rocket:<siteKey>` kind 'rocket', label `T-42` (countdown from T-60) /
  `LIFT-OFF` / climbing; explosions themselves already ring on the map (explosion / blast / damage.destroyed events).
- **C05 Animals** (`src/features/animals/`, feature `animals`, slot postVehicle, `ctx.features.animals` = AnimalsApi):
  - Birds (ASK-T8-mxpx12my): `birdMath.ts` = the flight function TWICE (GLSL + TS mirror, keep them op-for-op
    identical): murmurations, circling gulls / pigeons, goose V's, ground blend, 3 scatter slots. `Birds.ts` ONE
    instanced draw (CAP 2400, ≤ 8 flocks = uniform arrays), knock = CPU fall written once to aKnockA/B, sweeps hit birds,
    bird strikes (`planes.explodeEngine`, `skyTraffic.damage`). Ambient life in AnimalsSystem (plazas, beaches, coast,
    dusk murmuration, geese). F02 hook `ShockwaveSystem.birds(w)` (also calls `ringLaunch` for herds, tiers ≥ medium).
  - Herds: `species.ts` (9 species data, looks/patterns, `DEFAULT_FAUNA` per biome key for biomes without `fauna`),
    `clips.ts` (ONE 14-bone quad rig, per-species pivots `RIGS`, procedural PoseFns baked into one RGBA32F texture,
    C01 row layout; `clipRows`), `model.ts` (lofted low-poly meshes ~560 tris, regions in aSkin.w, box LOD, rigid
    chicken with parts), `material.ts` (MeshStandard flatShading + own skinning, iAnimA/iAnimB/iLook, live rows,
    patterns on bind-space position, eyeshine at night, CHICKEN define = vertex-shader peck/flap/walk, blob shadows),
    `QuadRag.ts` (local verlet quad ragdolls, 14 particles; TODO(C03) quad template), `Herds.ts` (SoA cap 640, herds with
    pen rect / pasture circle + 9×9 ground grid (5×5 far), boids 2/6/10/30 Hz, stampedes, car sweep hits (mass-ratio
    momentum loss + D01 nose damage + slow-mo), rigid tumbles beyond the ragdoll rows, get-up blend from the live row,
    coop burst, fences via `farms.breakFences`, people via `npcs.ragdollHit`, dust, wild herds per 640 m cell),
    `voices.ts` (moo / oink / baa / neigh / bleat / bellow / cluck / thud / hoof rumble on `ctx.audio.ac`).
  - API: addHerd (S03 calls it per pen), removeHerd, herdCount, herds, stampedeAt, launchAt, ringLaunch + the bird
    calls. Events `animals.stampede|hit|coop` (+ birds' knock / birdStrike / scatter). Reactions: `explosion` +
    `damage.hit` (explosion = launch + stampede, impact / beam / bullet = direct hits, others scare), `horn` (alert
    100 m, stampede 40 m), `heroLand` (ring of airborne animals), `carReset` (stand up).
  - Commands `animals herd|stampede|launch|calm|wild|list|clear …` (+ birds), spawnables `animals.herd.<species>` +
    birds, god World → Animals, Codex C05 "Animals" + C05b "Birds", state `features.animals` {total, ragdolls, flocks…}.
  - Petrify (T2-N13-b hook, T2 owns the herd side: `Herds.stone` Uint8Array, launch un-stones). Birds (ASK-T2-mxreawxg,
    T5): `Birds.petrify` knocks the birds in the radius with char = -1 (aSlot.y < 0 = stone in the shader: `uStoneCol`
    = last petrify tint, no flap, slow spin, hidden on landing) + `stoneHits` queue (≤ 16, LOCAL, shifted) → debris +
    dust + `animals.knock {source:'petrify'}` at the flock's landing time. unpetrify does not touch birds (they fell).

- **Z02 perf (ASK-T1-mxpwvikp, hitch tour)**:
  - Highways: jobs run as ONE `ctx.tasks` slice 'highways' (`CONFIG.highway.buildBudgetMs` 2 / `buildBudgetFadeMs` 6);
    the old 120 ms "jump" budget is gone. `runJobs` picks the MIN-pri job every step (queue / drop from inside jobs is
    safe now; no `jobs.sort`, no `splice(1)`), a job yielding `WAIT` is skipped for the rest of the pass.
    `netScanIter` replaces the synchronous `edgesNearRect(RR)` in refresh (pass 1 junctions range+2 rings, pass 2
    `incident` range+1 ring, ≤ 0.5 ms steps, then edgesNearRect = memo hits). `leftArea()` (focus > 1.5 km from the
    last scan) drops the old scans / far job / route jobs beyond 1.7·RR and re-ranks route jobs (`Job.seg/extra`).
  - Airport cells: `NetClient` kind `'airport'` (own in-flight budget of 2) → netWorker `airportSiteAtCell` →
    `primeAirportCell`. `airportGate(rect)` (WAIT, ≤ 4 s) before country junctions (cscan, per node ± 1 km) and before
    every route job (edge bbox ± 0.5·len + 2 km); `airportCellKnown` in gen.ts. Sync flushes (`warmup`,
    `debugFlush`) set `flushing` → gates pass (main-thread placement as before).
  - `isReady(x, z, r)` (IHighways optional, LOCAL): no net scan (outside the city) / route job within r + 600 m /
    unbuilt or body-less chunk within r; asking PINS the point (2 s): its chunks get colliders even beyond physRadius.
    T5 hook in `src/features/teleport/Teleporter.ts` `ready()`: ground vehicle arrivals on a road wait for it.
  - `onOriginShift`: plain loops (every graph / POI point is its own object by construction). Far ribbon signature is
    a numeric hash sum (`RouteRec.hash`); far job closures hoisted. planGen yields every DP station.
  - Traffic allocations (node probe `.smoke/r04h/alloc.ts` sim, `ralloc.ts` sim + render, inspector sampling heap
    profiler, warm up ≥ 60 s before trusting it): ~3 MB/s → ~50 kB/s. Rules learnt: NO `Math.hypot` in per-frame code
    (boxes its result), no double args / returns across calls TurboFan may not inline (idm / desiredSpeed /
    stopDistance pass through fields `iV iV0 iGap iVl → iAcc`, `dsOut`, `sdEnd → sdOut`; `net.sigTime` +
    `signalStateAt`), `pose` + `Lanes.lanePoint` have the sample math written out (keep in step with `Lanes.sample`),
    `sim.halfL[i]` (set by `setKind`). TrafficRender writes instance matrices element by element (YXZ / quaternion
    basis), caches the far linear paint (`linPaint`), `uploadFirst()` keeps ONE update range per attribute and makes
    its `clearUpdateRanges` a no-op (three's `length = 0` frees the array, the next push allocates).
  - Airports: an on-pad urgent build runs whole only behind a fade (else 6 ms slices).
  - Traffic (2nd pass, from the browser tour): `Lanes.projectQ(fn(r))` takes its query in `qx qz qR` and hands the
    hit in `hitS hitL hitD` (obstacles go in through `oX oZ oVX oVZ oHalf oWid`); TrafficPhysics reuses `_tv/_rv`
    for Rapier; sim refresh sums `inLen` locally and keeps its candidate arrays (`nCand`); refill ≤ 40 cars / step.
  - Hitch tour 2026-12-16 (GPU, loaded machine, calm p50 50 ms): no highways / airports system hitches left
    (highways ≤ 7 ms behind the fade, out of the origin-shift top listeners); the tour's 10 s alloc window is JIT
    warm-up (traffic ~2 MB/s there, ~40 kB/s steady in the node probe); three's renderBufferDirect (T1) leads.

- **S07 Chain-reaction sites** (`src/features/chain/`, feature `chain`, slot fx, `ctx.features.chain`: ChainApi):
  - `gen.ts` PURE (imported by `highway/net/siteGates.ts` → every thread): node kind table `CHAIN_KINDS` (tank, sphere,
    column, pipe, pump, buriedTank, crate, shed, magazine, transformer, boiler, canopy, tower + silo / ammo for S03 /
    S09), `SITE_SIZE` (half extents + target chain length), 4 S01 structure types `chain.refinery|depot|fireworks|power`
    (family 'place', guarantees 2.6–17 km, `accept`: dry, flat, clear of highway + country CHORDS, near coast / river)
    with `gate` (R01-c spurs reach them), `chainPadSegments` → `highway/net/corridors.ts` = level gravel yard, no trees.
  - `layouts.ts` (pure data): parts (unit shapes BOX CYL SPH TANK TOWER PRISM, site frame) + nodes; `gasStation(out)`,
    `fuelDump`; `ignitionGraph` (box-to-box gaps, pipes sampled along their axis) + `chainEstimate` (shortest fuse
    paths) → pacing = target / estimate. Probe: `.smoke/s07/graph.ts` (rolldown build.mjs) prints reach / depth per kind.
  - `render.ts` ONE InstancedMesh per shape for every site (6 draws), ABSOLUTE translations kept → rebase > 4 km.
  - `Chain.ts` engine: S01 builders (`buildLattice`, sliced), gas stations from Highways (`addGasStation` on chunk build,
    `removeGasStation` on unload; chunkBuild's rest stop emits `out.gas` instead of the canopy / pumps / their colliders),
    spawned dumps (`chain dump`, spawnable `chain.dump`, ≤ 4). Every node = D01 handle (owner = node; blasts pass
    sourceRef = node); ignition: hit ≥ 25 % hp, fire / lava, death, graph edge within igniteR (p), burning node within
    8 m. Blasts via `fx.blast` (F01, damage first), cap 3 big / 8 small per s (`takeSlot`), wrecks (squashed tank,
    topple / drop / collapse anims), pools, plates, frisbee roofs, rubble. Colliders parentless within 500 m (tasks).
    Restore ONLY through the D01 restore hook (`chains reset` → `damage.restoreAll({near})`): D01 auto-restores keep
    burnt sites burnt. Map marks `chain:<key>` via LiveMarks.
  - `Shells.ts` fireworks: CPU shells (≤ 512) + one ParticlePool sharing fx's glow material/root (SHOCK ramp = white,
    tint = colour), coloured `particleKit.flash` (pooled lights), `chain.sfx` → T5 hook in `src/audio/Audio.ts`.
  - Commands `chains`, `chain ignite|go|watch|reset|dump|info`, `watch chain` (exec wrapper), findTarget wrapper
    (`target refinery|fireworks|gas station|power plant`), places `chain-<key>` (💥, category site), god items World →
    Chain sites + Chaos → Night sky show / Fuel dump, Codex S07, state `features.chains`.

- **S07-b Chain sites far view** (same feature `chain`; files far.ts, farMaterial.ts, glows.ts, plumes.ts):
  - `farMaterial.ts` `patchChainMaterial(mat, key)`: W04 FAR_SQUASH + `hazeAmount` (fog: false), on the NEAR material
    too (render.ts): near sites now render to their build radius (no far-plane clip) in the terrain's haze, so the
    hand-over to the far silhouette at the unload distance (1.3 × view) is seamless.
  - `far.ts` ChainFar: every lattice site (`chainSitesInRect` cachedOnly, camera-centred) within `CHAIN.far.radius`
    (8 / 12 / 15 km) gets a FarRec: layout parts that read from afar (`isFar`: towers, tanks, spheres, CYL ≥ 14 m
    upright, BOX ≥ 4 m tall and ≥ 90 m², PRISM ≥ 150 m²) as instances of ONE BatchedMesh (low-poly unit shapes,
    per-instance colour, perObjectFrustumCulled OFF: the squash moves vertices inside the far plane), noOriginShift
    (rewritten on originShift). Hidden while the near site is up (`nearChanged` from populate / disposeSite). ≤ 2 new
    recs per refresh (1 s or 350 m). Burnt look from the memo; live falls animate (towers 6 s, columns 2.6 s).
  - `glows.ts` ChainGlows: ONE instanced additive quad draw (pixel floor `uPxK`): beacons (red, blink in sync per
    site, on tower rims / CYL ≥ `beaconMinH`), the flare flame (fades in beyond 2.2–3.2 km: the fx flame owns the
    near view), fire glows under columns, far flashes (kind 3, CPU-driven level/size). Low quality by day: not drawn
    unless something burns.
  - `plumes.ts` ChainPlumes (F10 stand-in, TODO(F10)): ≤ 8 columns, one instanced draw, climb 40 s, lean with uWind,
    hold per kind (`CHAIN.plume.hold`) after the last `touch`, fade 60 s; per-fragment near fade 150–450 m. If
    `fx.plume` exists it is called once per chain instead (kind 'smoke') and nothing is drawn.
  - Burn memory (`ChainSystem.memory`, `BurnMemo`): written in disposeSite (`remember`), applied quietly in populate
    (`applyMemo`: gone nodes get no D01 handle until a restore registers them; recent → pool fires), cleared by
    `forget` (restoreSite, onDamageRestore incl. unloaded memos in range, `chains reset`), cap `CHAIN.memory` 64.
  - Remote chains (`RemoteChain`, pure `chainSchedule` + `bestStartOf` in layouts.ts): a site left mid-chain or lit
    with `chain burn` keeps blowing on schedule into its memo (far flashes, `chain.sfx` 'far' booms via my Audio.ts
    hook, map 'chain' marks); coming back hands it over (`applyMemo` queues the next 3 nodes in `catching`).
  - Commands `chain far`, `chain burn <id|kind|all>`; state `features.chains.far`; god item Chaos → Set every chain
    site in view ablaze; endpoint S07.md "Seen from 15 km" + "Count your crimes" scene.

- **S08 slice A · breakable bridges (ASK-T6-mxq0t93u, D03 `ctx.collapse`)** (feature `bridges`, slot postVehicle
  order 5, after D03):
  - `src/highway/net/bridgePlan.ts` PURE (memo per route): runs (K_BRIDGE spans), piers (the R01 rule moved here:
    chunkBuild draws its piers from `rowPier`), supports in order (abutments, piers, Narrows/Halcyon pylons = anchors),
    deck pieces ≤ `CONFIG.highway.bridges.pieceLen` (26 m) cut at supports AND chunk boundaries (`chunkRowsOf(r)` =
    Highways' split: a piece lives in one chunk), `rowPiece`, `PIER_TAG + j`. Not breakable: < minLen, kickers / mega
    jumps / rest stops on it.
  - chunkBuild: GeoBuf per-vertex tags (`enableTags` / `tag` / `tagArray`) on main, neon, lamp of chunks with pieces:
    pavement rows (4 variants), median (split at piece boundaries), bridge parapets / fascia / soffit / neon tubes,
    piers, streetlights, gantries. Colliders with `seg`: one road trimesh per piece (the main trimesh skips those rows),
    parapet cuboids per piece, median, pier columns, gantry posts.
  - `src/highway/bridgeHook.ts` `BRIDGE_HOOK` (built / body / unload) ← Highways (country chunks with pieces keep their
    own main mesh, not grouped). `EdgeRoute.down` (runtime rows down) → `roadHeightAt` / `isOnHighway` /
    `findRespawn` skip them (World.groundHeightAt under a fallen span = valley / sea floor: D03 lands pieces there).
    `Highways.setRouteClosed(key, on)` = nav closure (edge speed 1 km/h + graphVersion++).
  - `BridgeSystem.ts`: ONE D03 `register()` structure per (chunk, run): deck pieces chained to their neighbours inside a
    span (0.4 a side, end pieces on the span supports: a lost pier or a shot-out piece fails the span; a hole folds it
    in a V), real piers (`pierHp`), invisible COPIES of the span supports standing in neighbour chunks (hp ∞, broken
    by propagation when the real pier goes: `piers` map, flushed in update), tiny abutment / anchor boxes. Spec
    `group: route#run`, `riders: true`. write(i, m): hide the piece's vertices (degenerate runs, originals saved) +
    stand-in + rows down; alive again = restore (unhide). onFall: hide NOW, traffic `dropCars`, fracture debris + dust,
    slow-mo breath when it is your deck, bigMoment, map ring 'collapse', toast. Splash when a piece crosses `r.wl`.
  - `StandIns.ts`: ONE BatchedMesh (position / normal / colour; grows: optimize → setGeometrySize), geometry copied
    from the saved chunk vertices into the segment's rest frame (neon pavement → dark glass), root top-level, rebased
    beyond 4 km, hidden dummy instance for the warm frames.
  - Traffic (R04): `Lanes.bridgeChanged(rt)` closes lanes over down rows ± 18 m (`lane.base` = closures without gaps);
    `TrafficSystem.dropCars(pos, r, kick)` (near cars physical, far ones removed: no floating virtual wrecks).
  - D03 hooks in T6's files (marked `T5 hook (S08)`): `extentAlong` (oriented hinge extent: the AABB put the hinge of
    a diagonal span ~9 m inside it), StructureSpec `group` / `riders` (the sweep skips same-group structures and rides
    vehicles / people instead of crushing them; the landing still crushes).
  - Commands `bridges`, `bridge break [ahead|nearest|n]`, `bridge unzip [n]`, `bridge go [speed N]`, `bridges reset`;
    findTarget `bridge|viaduct|pier`; god World → Bridges; Codex S08; state `features.bridges`; endpoint S08.md.

- **S08 slices B + C · suspension bridges, breakable pylons, dams + floods**:
  - Pylons: `bridgePlan` gives every R01-b pylon (Narrows / Halcyon) a PIER id (`pierPylon` / `pylonPier`, never in
    `rowPier`: no plain pier drawn) when `CONFIG.highway.bridges.pylonsBreak`; chunkBuild tags the whole tower (legs,
    stays / cables, hangers, beams, crown) `PIER_TAG + pj` + leg colliders `seg`; BridgeSystem `pylonBox` (feet → crown),
    `BRIDGES.pylonHp` 1000. Only breakable runs (the Halcyon run has kickers → its towers stay). `bridge break pylon`,
    targets `pylon|bridge tower`, god World → Bridges (Topple / Drive onto a sky-high crossing).
  - Suspension: route.ts `isSuspension(r)` (main span ≥ 500 m = the Halcyon, else a coin on the route key) →
    `pylonHeightOf` = max(70, 0.3 × span); chunkBuild `suspension()`: twin-leg portal towers, parabola main cables
    (tower top → 3 m over the deck at mid-span), hangers every 12 m, self-anchored back-stays 0.35 × span outside.
  - Dams (feature `dams`, `src/features/dams/`): `gen.ts` PURE (`damOfLakeSteps` generator + memo, `damSitesInRect`,
    `floodPathSteps`, `damWhy` debug). Site = W01 lake whose outlet (biggest fall 0.6–1.8 km out) walks downhill ≥ 40 m;
    the dam sits at the walk point with the tallest wall whose valley sides reach crest − 15 (then − 40) within 450 m;
    reservoir strip (lake → dam, half widths to the level). Lowland lakes near the start (levels 37–95 m) → dams
    44–78 m tall, 9 within 40 km, nearest "Pine Water Dam" ~5 km NE (spec said 120–250 m / drop 120: not reachable
    here). `Dam.ts` 24 cols × 2 D03 segments (2 InstancedMeshes, unit trapezoid prisms), one fixed body of cuboids bound
    to the segments, reservoir plane; `DamSystem.ts` sliced lake-cell scan (22 km, 1 ms/frame), build ≤ 6 km, crack →
    pressure (`pressureS` widens to `breachCols`) → breach when 2 adjacent columns are open → flood path job (2 ms
    slices) → Flood; drain: env `setWaterDip` disc on the lake (ocean grid) + T3's 'terrain.lake' polygon y (scene search
    every 2 s while drained) + reservoir plane; refill on restore. `Flood.ts`: ONE mesh, vertices from a 256×2 float
    path texture in the vertex shader (72 trail + 54 front rows × 17), patched with chain's far squash; front fx every
    0.1 s (radial push behind the wall, blastTrees, traffic blast, D01 'flood', animals, spray, 'collapse.impact' roar),
    starves 90 s after the lake is empty; `FloodCam` override (`watch flood`). Commands `dams`, `dam break|go|watch|
    reset`, `watch flood` (exec wrapper), places `dam-<lakeKey>` (🏞️ site), targets `dam`, god World → Dams + Chaos →
    Floods, Codex S08b, state `features.dams`, endpoint S08.md "Dams & valley floods".
- **FR-0006 broken bridges stay broken** (`src/features/bridges/Memory.ts` + BridgeSystem "damage outlives streaming"):
  - Causes found in the code (not reproduced in a browser): `unload` dropped all piece state; D01 only knows loaded
    pieces, so hits before the chunk was built (or > 950 m from the focus) did nothing; the far ribbon ignored `down`.
  - `mem` (route key → `run@i0` → damaged pieces, ABSOLUTE, matched back by rest position) + `BlastLog` (ring of 2048
    `damage.hit` ≥ `logMinDp`; `since` = log position a chunk already took). `recall` (section built) / `evalChunk` (chunk
    not loaded: an unregistered D03 `Structure` for the arithmetic) share `layout` + `settle`: broken pieces gone,
    unsupported ones laid on `r.g`, no live fall. `syncRoute` rebuilds `r.down` / `r.downPylons` from both.
  - Hooks: `BRIDGE_HOOK.routed` (route registered), `collapse.settled(h)`, `craters.cratersNear`, `damage` command default
    branch → `features.bridges.query` (query.ts: `damage <target | X Z> [expect broken|whole]`).
  - Gotchas: `breakSegment` lands on the next fixed step (ask `damage` a moment later); chain-bridge chains keep no
    hit points across streaming (dropped spans do). Untested in a browser (user rule).
- **S08-b polish** (v511):
  - Tags: tower beacons (`out.flash` GeoBuf, BridgeChunkMesh kind 'flash') carry PIER_TAG + pj; suspension main cables
    + hangers carry `CABLE_TAG + pj` (bridgePlan, 1 << 22) so they can vanish without the tower.
  - Main spans (both supports = pylon piers, `mainSpan()`): pieces are HUNG (link a −1, strength 1), not chained.
    `towerDown` (from onFall of a real pylon) queues `snap` zip entries outward from the tower, `BRIDGES.unzipS` 0.3 s
    apart (cable-stayed: only that tower's half; suspension: whole span) + `cutCables` (hide cable tags in every chunk
    of the route, 4 verlet ropes). Pylon restore → `restoreCables` (unhide, drop queued snaps).
  - `Ropes.ts`: 8 pooled ropes × 12 points, ONE InstancedMesh (noOriginShift, points shifted on originShift), pinned at a
    standing tower's saddle, floor = min route ground, water drag, 16 s life.
  - SH05: `shipImpact` (≥ `shipRamJ` 2 MJ near a water pier) + a 4 Hz poll of ships in state ramming / driven / adrift /
    spawned (bow + quarter point in the pier box) → `ram()` (breakSegment with the bow direction, ships.damage hole,
    fx, slow-mo, event `bridges.ram`). Command `bridge ram [type]` (nearest ship ≤ 3 km else spawns one 400 m off,
    broadside) + god item.
  - Flood water: `src/features/dams/floodHook.ts` FLOOD_HOOK ← T5 hook in `Terrain.waterInfo` (last line). Flood builds
    a nearest-sample raster per flood (≤ 160k cells) and raises `out` to the shader's surface (kind 'river', bodyId
    'flood', current = front speed). The player's car floats via T3's WaterSystem; other dynamic bodies get lift +
    current drag in the 0.1 s front tick (`floatFn`, ≤ 48).
  - Dam far LOD: `dams.far` InstancedMesh (kit.mat, 16 dams × 32 cols) of not-built known dams within `farR` 20 km,
    re-picked every 1.5 s / on build changes / origin shifts.

- **S03 Big farms** (`src/features/farms/`, feature `farms`, slot postVehicle, `ctx.features.farms` = FarmsApi):
  - `gen.ts` PURE: OWN 1.2 km lattice (`farmAtCell`, `farmCellJob` sliced, `farmsInRect`, `farmByKey`, guaranteed
    `farm-g` 3–6 km from the centre), `StructureSite` shape + `kind` big / ranch (types `farm.big` / `farm.ranch`, NOT
    registered with S01: its streamer settles every type to 72 km and its memo caps at 30k). Weights: farmland 1,
    savanna 0.5 (ranch), lakecity 0.3. `settle`: dry, ≤ 10 m over ±85 m, farm mask, no river, airport pads, S01 sites
    (±7 km), highway chords ≥ 430 m / country ≥ 240 m (LAST); faces the nearest country chord, dirt `track` ≤ 900 m.
    Neighbours < 520 m: lower rank wins. `layoutFarm` (site frame +Z = front): barn, 2–4 silos, house, shed, wind pump,
    troughs, lamps, coop, machines, pens (species + counts), fence polylines, bales in wheat / fallow drifts.
    `farmPadSegments` → `highway/net/corridors.ts` (level gravel yard + track; main thread cachedOnly, rects > 6 km skip).
    `fieldFuelAt` (D05 data: yard = 0, else B02's table). Main-thread `warmDeps`: waits ≤ 4 s for airport cells (worker),
    settles S01 cells via `cellSiteJob` before a settle; `farmJobWaiting()` (read-and-clear) ends the slice.
  - `models.ts` procedural geometry (Geo builder; windings checked: beam v = d × u, wheels / bales outward), `render.ts`
    ONE BatchedMesh (28 geometries incl. LOD boxes; far squash + haze via chain's `patchChainMaterial`; perObject
    culling OFF), `Glows.ts` ONE additive draw (embers ring buffer, GPU ballistic with drag + wind; static lamp slots ×
    uNight), `Bales.ts` InstancedMesh + ≤ 160 sleeping bodies within 300 m (D01 `pushBody`, burn ~20 s, burst),
    `Fences.ts` InstancedMesh panels (no colliders: player sweep ≥ 7 m/s, `damage.hit` blasts, `breakFences` API).
  - `Farm.ts`: LOD instances far, full detail < 950 m (stays detailed while broken), D03 structures registered for
    every LOADED farm (barn 12 segs + links, house 4, shed 5, silo 3-seg columns hp ∞, wind pump 2 segs + crown), silo
    D01 handles (hp 600 → fuse 0.6–1.8 s → `fx.blast` dp 900 r 30, roof flies (own ballistic), `topple` toward the
    next silo 65 %, embers, field ring of fires 5.5 s later), machines D01 (static) or V04 spawn (`fleet.tractor` /
    `fleet.combine` when they exist, within 420 m), colliders < 420 m (tag 'building': car impacts become D01 hits),
    prep job (bale / fence ground heights sliced), herds via `ctx.features.animals.addHerd?` (C05), night glows.
  - `FarmSystem.ts`: scan + builds + prep in ONE ctx.tasks job 'farms' (1.5 / 6 ms); slow-mo + `SILO CHAIN ×n` toast +
    LiveMarks `farm:<key>`; `fieldRing` (ctx.fire?.ignite duck-typed, else fx.fuelFire + D01 fire pulses + bales).
  - Commands `farms [go|ignite|reset|find]` (alias `farm`), targets `farm|silo|barn|farm-<id>` (findTarget + towers.aimAt
    wrappers; re-wraps once if B02 wrapped later), places `farm-<i>_<j>` + `farm-g` (🚜, category site), god World →
    Farms + Chaos → Harvest moon, Codex S03, state `features.farms`, events `farms.fall`, `farms.silo`.

- **G07 flat worlds (ASK-T2-mxq5129p)**: `src/world/flat.ts` `earthHidden(ctx)` (flatworld.active or Terrain
  suspended: poll it, act on the edge), `leaveFlatWorld(ctx)` (= `flatworld.restoreEarth()`, call at FULL COVER in
  own-fade Earth placements: `placeOn`, `drive road` go, AirportSystem.startAt go; G02 teleports do it themselves),
  `flatHint(ctx)` (suffix for "nothing near you" errors). Users: traffic (enterFlat: cars / leaks / booms / queued
  blasts / blocks cleared, fixedUpdate + postStep paused, refill on return; jam / convoy / pileup refuse), animals
  (ambient flocks removed, no ambient spawns; spawned flocks fly), chain (gas sites hidden, hidden sites hold
  fuses + catches + columns, remote blasts silent), chain far + farms (now via the helper), bridges (StandIns root
  hidden), roads cards off, Highways (rest-stop ambient NPC spots removed / re-added via `addAmbient(c)`, debugFlush
  no-op while suspended). Endpoint lines in R01 / R04 / S02 / C05 fragments.

- **S05 Towns & villages** (`src/features/towns/`, feature `towns`, slot postVehicle, `ctx.features.towns`):
  - `gen.ts` PURE (workers too): one candidate per R01 COUNTRY edge (lattice + T-links) on a seeded hash (town 0.2 /
    village 0.36), chord point, rings 0–3, ≥ 1.5 km from home, dry (stilt style excepted); `townKept` = no better
    candidate within `SPACING` 1.5 km (towns beat villages). Names: lattice slot (i mod 19, j mod 19, dir) scrambled
    onto 57 stems × 19 style suffixes = unique within 30 km. `townWindow(site, route)`: the main street = a window of
    the REAL route (plain road, no water / crossings / grade > 7.5 % / turn > 1.2 rad, 170 m off the junction trims).
    `layoutTown(site, route)` (memo LRU 64): parking lanes + sidewalks + lamps both sides, landmark reservations
    (square side A, gas side B near the entrance, motel near the far end, diner, chapel behind the square / own lot,
    water tower behind the lots across from the square / own lot, 1–3 cross streets), then shops downtown / houses
    outward (SAT overlap + corner-to-route clearance), welcome boards, shop sign labels, pads (level strips beside the
    street, `townPadSegments` → `highway/net/corridors.ts`; stilt towns skip the side strips), `street` polyline.
    `townWindowForRoute(r)` → chunkBuild `guardPosts()` skips posts / chevrons on main streets (T5 file).
  - `styles.ts` 7 styles (pastel alpine adobe stilt candy neon voxel) + `BIOME_STYLE` fallback (W03 `townStyle` wins;
    B02 says 'village' → pastel alias).
  - `src/world/render/PooledBuildings.ts` `PooledBuildingRenderer`: city facade / roof / tank shaders (same program
    keys), add/remove by key (ABSOLUTE Float64), per-lot hide (D02), re-pack on change / origin move (noOriginShift).
  - `render.ts`: `TownKit` (ONE BatchedMesh of unit shapes; colour alpha = 1 + glow: < 2 night glow, ≥ 2 always),
    `TownLabels` (512×2048 canvas atlas, 64 ref-counted rows, one InstancedMesh, `aLabel` uv/glow), `TownGround`
    (world ground shader, one merged mesh rebuilt on add/remove), `TownFlood` (instanced translucent wave fronts).
  - `TownSystem.ts`: ONE ctx.tasks job 'towns' (scan 7 km one country cell per step → routes: waits for Highways'
    `peekRoute`, routes itself after 2.5 s → layout → build). Per town: pool + kit + labels + ground, S07
    `chain.addGasStation('<key>-gas')`, D02 `cityDamage.registerSet('town-<id>')` (global lot ids from 7 000 000,
    `hide` → pool / kit / labels, `collider(id)` → the lot cuboid), colliders < 500 m, NPC ambient spots < 900 m
    (low 300), lamps → props night pass via NEW `IProps.addLampSource` (PropRender calls sources before
    `lights.end()`), low quality: 40 buildings max, villages ≤ 1.5 km. View 1.8/2.4/3 km, capped 0.55 × camera.far.
  - `Cars.ts` parked cars: ONE BatchedMesh with R04 `KINDS` geometries + `makeTrafficMaterial()` (shared program;
    alpha = state code, 224 = charred), sleeping dynamic bodies + D01 vehicle handles (pushBody, explodes r9) within
    220 m (≤ 48 bodies), `push()` for the flood.
  - `Tower.ts` water tower = D03 structure: foot (hp ∞) → 4 legs (hp 240) → tank (links 0.25 each); a dead leg →
    `topple(dir to that leg, { segment: 0 })` (the foot breaks: the whole tower falls as one block); `onLand` → splash +
    flood: two fronts along `L.street` (16 m/s slowing, 250 m), every 0.12 s D01 radial shove from the street centre +
    car kicks + spray; slow-mo breath < 450 m. `towns flood` = `shootLeg(focus)`.
  - Commands `towns [style]`, `towns go|find|flood|reset|info`; targets town / <name> / village / water tower / motel /
    diner / chapel / square (+ chain's gas station); places `town-<id>` (🏘️ city, the 10 nearest, at the street
    arrival point); god World → Towns, Chaos → Towns (flood, jumbo landing); Codex S05; events `towns.loaded|unloaded|
    flood`; state `features.towns`; endpoint `public/endpoint/features/S05.md`.

- **ASK-T6 town construction sites (Y06 cranes)**: `src/features/towns/craneSite.ts` PURE sliced generator
  `pickTownCraneSite(L, env)` (towns only, not stilt): candidates = past each cross street's cul-de-sac (gate facing
  it) then both sides of the main street (gaps 14–50 m, nearest the square), sizes 60×45 → 28×22; rejects lots
  (+2 m; S04 claimed lots +14 m for the hall), kit, streets, ground quads, tower, gas, square, deep water, another
  road (`highways.nearestRoad` ≠ own edge), rise > 1.8 m (5×5 samples). `TownSystem.setCrane`: one ctx.tasks job
  'towns.cranes' per town picks once (`Town.craneSpot`, null = none) and calls `ctx.cranes.addSite` (LOCAL, name
  "<Town> Heights") within `TOWNS.cranes.radius` 1400 (low 700), removeSite at +300 m and on drop. `towns crane`
  (gate view), `towns info` line, state `towns[].craneSite`, god World → Towns → construction site.
- **ASK-T8 town crowds (C04 crowd areas)**: `TownLayout.crowd` (gen.ts, ABSOLUTE): the square = keyhole polygon
  (paving inset 1 m minus a 4.6 m ring round the fountain, even-odd), kind plaza, y = paving; ~60 % of shop lots
  (`shopFronts` recorded in `houseAt`) get a sidewalk strip (street, facing the shop, y = sidewalk top baseY + 0.38,
  one area per shop so slopes stay right; strip depth 2.5 m: keep `TOWNS.crowds.street` ≥ ~1 or C04's tile centre
  (TA/2 = sqrt(24/dens)/2 from the curb) lands inside the shop). `TownSystem.setCrowds` registers LOCAL polygons
  within `TOWNS.crowds.radius` 1300 (low ×0.5, +150 hysteresis), removes on drop. Tower: `npcs.film` on the fall,
  `npcs.scare(tp, 160)` on the flood. State `towns[].crowdAreas`.
- **S05-b Towns polish** (same feature `towns` + hooks in my road / traffic / props files):
  - Cross streets are real roads: `TownLayout.streets` (junction station `s` on the route, side, cul-de-sac centre
    ABSOLUTE, y, len); every cross street ends in a cul-de-sac (asphalt bulb r 7.5 + sidewalk ring, own pad + rect;
    main-street parking lanes / sidewalks / lamps open at the mouths). PURE `townStreetsForRoute(r)` (memo per route
    key; first call lays the town out, ~1–2 ms) is read by BOTH Highways.addToGraph (`addTownGraph`: the country edge
    becomes pieces A → J1 … → B, inner pieces 50 km/h, + one `street2` 30 km/h edge per street to an 'end' node; S08
    `setRouteClosed` closes every piece via `routePieces`) and traffic Lanes.addHighway (`addTownRoute`: pieces
    `h:<key>#k` with `sOff` + `group`, T-junctions `t<key>@k` (`townT`, box 6), town roads `ROAD_TOWN` = 2 to dead-end
    junctions `te:…`). Streets within 14 m share a junction. Both paths fall back to the plain road on an exception.
  - TrafficSim: town turns are "slow" (square turns allowed), weight 1 into a street, no kinds > 7 m in streets,
    dead end → U-turn onto the other lane (`buildCurve` control point 2.2 × Rin past the end), crawl speeds near the
    cul-de-sac / when about to turn in, give-way at `townT`: only ROAD_TOWN lanes stop; `mainClear(J)` = no main car
    within 5 + 3.2·v m of J and none < 8 m past it.
  - Lay-bys: `src/highway/net/townHook.ts` (no imports) `TOWN_HOOK.window` = towns/gen `townWindowForRoute`
    (installed at load: main thread via chunkBuild, workers via corridors.ts); features.ts skips lay-by spots within
    ± 60 m of a main street.
  - Signs: chunkBuild `townPanel()` adds `NAME km` (+ arrow) to highway gantries for `townNearJunction(hKey)` (memo-only
    verdicts through the junction's T-links: country.ts `teeLinksCached` / `presentIncidentCCached`; null until the
    towns scan saw the area, a later chunk build asks again); `townBoards()` green `NAME · 1.2 km` boards 40 m in from
    both ends of a town's country edge (`board(s, text, style, dir)` now takes the travel direction; style 0 = green).
  - Lamps: `LampSink` got an optional 9th `color` (hex); NightLights tints glow / pool / the pooled real light
    (`light.color.setHex`, candidate stride 5 with the colour as a float); TownLamp `c` = neon tube / lollipop colour,
    else the style's `lampColor`.
  - Storefront glass: `citydamage.activated` on a `town-*` set → glass bursts along the lot's front face (shops /
    diner / gas shop 2–5, motel 3, house 1; the middle one emits `glassBreak` for audio).
  - Voxel towns skip D02: `registerVoxels` = one D01 handle per lot (brick, hp 30 + volume / 40 in [40, 160]); hits
    chip cubes (`voxels.chip`), death = `popLot`: hide lot (pool / labels / kit) + collider off, `Voxels.ts` TownVoxels
    (ONE InstancedMesh, cap 1800, shell of the boxes on one cube grid, 46 / 120 / 190 cubes per pop by quality, CPU
    ballistic + bounces + settle flat + shrink, ABSOLUTE Float64), 3 D01 debris cubes, a `voxel` rubble pile, dust, a
    rammed car keeps 70 % of its pre-impact speed. `onRestore` unpops; drop removes the piles + unregisters.
  - Command `towns pop [n]` (voxel: kill the nearest handles; others: `cityDamage.activate` shops first), god item
    Chaos → Towns → Break the nearest buildings; Codex pitch + S05.md updated (filmable "Voxel pop", "Cul-de-sac
    traffic").

- **corridorsInRect hardening (ASK-T4-mxqbfyts)**: root cause = ISOLATED highway junctions (`getNode` ok, every
  lattice edge absent by the water / dry-land rules; ~14 within ±130 km, e.g. `-1,75` at (−4598, −298547)).
  `lattice.ts nodeFrame` read `u[0]`/`u[1]` of an empty list in its 3+ branch → any country query whose T-link search
  (`incidentC → teeLinks → hwMainDir`) reached one threw, and the WHOLE rect lost its corridors (terrain carving in
  the workers, map tiles, B26's main-thread trunk clearance). Now: `nodeFrame` = empty map for isolated / unknown
  nodes (hwMainDir → null → no T-links), `edgeDesc` null on a missing end, `spurOf` skips isolated highway junctions,
  `allEdgesNearRect` `q.onError` = per-class try (one class failing keeps the others), `corridorsInRect` per-route
  try + per-thread `FAILED` set + ≤ 4 `[corridors]` warnings per thread. Node probes `.smoke/t4ask/` (`shim.ts` fakes
  window/document = main-thread mode for towns / farms; `iso.ts` lists isolated junctions; `sweep.ts` random rects).
  Main-thread cost stays: an uncached area routes synchronously (cold node: 1–15 s for the first query).

- **Far-scan hitches (ASK-T1-mxr3fr1o, Z09-g profile)**:
  - `corridorsInRect(minX, minZ, maxX, maxZ, q?: CorridorQuery)`: `q.cachedOnly` = never route (`peekRoute`
    undefined → skipped, `q.misses++`, `q.missKeys?.push(key)`), spurs `known` only, airport pads from placed cells
    only (`knownAirportSitesInRect`, misses counted through `KNOWN_MISS`), S01 pads (chain / arenas / parks / rocket,
    new last param `cachedOnly`) from settled sites only (uncounted). For T3 (Terrain.heightAt far) / T4 (giants,
    neontitan, neoncity): reuse one query object, treat misses > 0 as provisional. T3 landed `CorridorPeek
    { missed }` (routes only, used by carve.ts / giants) in the same 5th argument at the same time: the two are told
    apart by `'missed' in arg`; never add a `missed` field to CorridorQuery.
  - S01 airport gate: `airports/gen.ts` `AIRPORT_GATE.on` + `airportCellsGate(rect)` (T5 hook at the top of T4's
    `structures/lattice.ts settle()`, rect = radius + 3400 = what settle + accept read) throws `AirportCellsPending`
    (flat i,j list) BEFORE any probe: nothing memoized, the job restarts. Only the hyperloop's `queueCell` turns it on
    (around each `job.next()`); it waits on `ctx.airports.prefetchCells(cells)` (new AirportsApi method: placement
    worker, ≤ 2 in flight), after 8 s one cell per slice on the main thread. NEVER turn the gate on around code with a
    catch-all between it and settle (airports `externalSitesInRect` swallows throws → wrong memo).
  - Hyperloop `profileJob` samples NATURAL ground (`PAD_STATE.off`): a 60 km line no longer places every airport cell
    along it.

- **Teleport hitches (ASK-T1-mxr54ygk, Z09-h)**:
  - Hyperloop lines NEVER unloaded before: every frame walked every line ever surveyed (pods posed per frame) and
    `syncFar` rebuilt the far ribbon from ALL of them (JS number[] pushes) after each new line → a hitch that grew with
    every teleport. Now: `unloadFar` drops lines > `LOOP.dropR` (60 km; never home / the ridden one) and forgets
    lattice cells > `forgetR` (25 km; their queued job aborts through a per-cell token, re-surveyed on return, same
    ids); `syncFar(cx, cz)` = lines within `farR` (45 km), rebuilt on `linesVer` change or camera moved `farMove`,
    typed arrays sized in a count pass, never while `ctx.streaming.quiet` (keeps the old ribbon). The scan, the home
    job and the cell jobs wait while `streaming.quiet`; `syncRegs` registers ≤ `regBudget` (48) new D01 handles /
    collider sets per tick (0.1 s apart while capped); `profileJob` yields every 6 probes. `lineIdx` = a sequence
    (never `size + 1`: lines are deleted now).
  - Towns: `TownGround.material` (world ground shader, own instance, aMat) is warmed in TownSystem.init with
    `townGroundWarmGeo()` (position / normal / colour / aMat): it compiled 1.7 s on the first town arrival.

- **S06 Stadiums & arenas** (`src/features/arenas/`, slot postVehicle, `ctx.features.arenas`): three S01 lattice
  types in gen.ts (`arena.stadium|track|derby`, pads = level 'road' corridor strips, R01 gates, guarantees). ArenaSystem
  = shared kit + warm-up, D01 hit dispatch, ragdoll budget, ONE engine voice (nearest `Arena.engine?`). Stadium.ts
  (+ Match, Crowd, kit, bowlGeo, sound): bowl, 64 D03 stand sections, 12k crowd cards, match, floodlight columns,
  scoreboard on cables. Track.ts (+ Race.ts, trackGeo.ts): kinematic racers on `trackPath` (fleet batches) → real
  fleet vehicles on contact / blast; Grandstands.ts = reusable D03 rows + crowd (+ wave / cheer) for the track (2×20
  sections) and the derby (11 half-size `k: 0.5` bleachers). Derby.ts (+ derbyGeo.ts): 10 fleet cars in 'cruise' mode
  steered by writing `heading` / `speed` on the FleetVehicle (duck-typed `Drv`), live only while physics is built
  (≤ ~840 m), instanced placeholders in the ring otherwise; wreck respawn at the gate.

- **R05 Stunt ramps** (feature `stunts`, `src/features/stunts/`, slot preVehicle, `ctx.features.stunts`):
  - PURE placement in `highway/net/features.ts` `countryStunts()` (country edges only, own `Rng.from(seed, hash(key),
    5051)` so lay-bys keep their picks): a stunt park (`Features.parks`, chance L / `PARK.every` 26 km, straight ±3 m
    over ±132 m, grade ≤ ~1 %, natural ground within 9 m of the pad + dry at 9 points) and kickers every 2–4 km in a
    shoulder POCKET (a `Layby` with `kick: true`, w 4.4; `Kicker.pocket`, l = hw + 2.2) with the landing check at
    KC_SPEED 55 m/s (lateral ±5 m, flat/downhill, no structure kinds, no towns). Counters `countryStuntStats`.
    route.ts buildSegments: 4 flat strips (hw 17) per park at pk.y − 0.02. chunkBuild: country path builds kickers
    (pocket variant: board 150 m before + 2 flash arrows, no lane chevrons), kick lay-bys have no furniture, guard
    posts skip a park frontage (`parkAt`).
  - Park frame (`StuntPark` ox/oz/ux/uz, ABSOLUTE): u = travel, v = (−uz, ux) away from the road; mesh rotation.y =
    atan2(−uz, ux). `gen.ts` LAYOUT is THE layout (geo + assists read it). `geo.ts` Builder: one shared park
    geometry (vertex colours, DoubleSide, ~6k tris, 1 draw) + 4 trimeshes + slab cuboid; colliders share the arrays
    (collider translation + rotation = the frame). Streamed with `ctx.colliders.addStatic('stunts', …)`.
  - Assists in fixedUpdate (chassis impulses, no forces): loop press m(v²/R·0.35 + g·max(0,−up.y)·1.15 + …) ×
    smoothstep(9,17,v), keep ≥ 19 m/s, helix drift + yaw lock; corkscrew press along the banked normal, then a roll
    assist (own the fwd axis at 5.2 rad/s until upright). Events `stuntPark {kind, target?, landed}` + toasts.
  - Aimed ramps: targets = `ctx.features.landmarks.live` (standing, view.ax/ay/az) + S01 wonders (`sitesInRect`
    cachedOnly) within 6.5 km; `solveAimedGen` (16 headings, flyArc glide model, terrain-clear arc, 600 m run-up
    deck grade ≤ 4 % on piers ≤ 45 m, dry, ≥ 900 m from home, road chords clear (hw 150 / country 90 m)) in a
    ctx.tasks slice. Built within 2.6 km: shared ramp mesh + per-ramp run-up mesh (deck/kerb CUBOIDS, wedge trimesh),
    sign (own SignAtlas canvas, 8 rows LRU). `Highways.refillAt` (T5 field) = run-up refills turbo. After the lip:
    aim assist (horizontal accel ≤ 8 m/s² toward target from a no-lift / 0.2 g glide fall-time estimate), judge on
    wheel contact / Δv > 12 → `lastAimed`, bullseye ≤ 40 m. Rigged (20 %, hash): 12 charges in pairs 0.15 s apart
    (fx.explosionEx + damage.apply r12), slowMo 0.4/0.8 s, ramp collider removed + sinks 24 m; `ramps reset`.
  - Commands `ramps [n|reset]`, `ramp <id|nearest|kicker|mega|loop|halfpipe|corkscrew|stepup|park|aimed|rigged>
    [speed N]` (+ `ramp open|close` → P05's `heliramp`: T5 hook renamed heli's command in heli/agent.ts), places
    `ramp-…`, god World → Stunt ramps, Codex R05, state `features.ramps`, endpoint `features/R05.md`.

- **R06 Police & emergency** (`src/features/police/`, feature `police`, slot preVehicle order 5, `ctx.features.police`):
  - `Heat.ts` float 0..5.99 (level = floor; mode off/on/max), gains from `impact` (other.kind parkedCar, strength ≥
    0.35; a police unit = tag `data.fleet` id → `byFleetId`), `npcHit`, `blast`; Y13 `damageTally` per 10 s window
    (while tallies flow the fallback gains are skipped), −1 / 25 s quiet, `wanted N` holds 60 s, lost after 20 s
    without LOS once they had contact. Events `police.heatChanged / emergencyDispatched / roadblockSmashed`.
  - `Units.ts`: units = V01 fleet vehicles (`police`, own defs `policesuv` / `swatvan` / `armored` in defs.ts,
    `firetruck`, `ambulance`) driven by writing `heading` / `speed` (fleet cruise AI) in OUR fixedUpdate (preVehicle
    runs before fleet's postVehicle). `pinned = true` (fleet budget leaves them alone), physicsBudget priority 9.
    Retarget 10 Hz staggered: road mode = `nav.ts` RoadFollower on R04's LaneNetwork (ABSOLUTE; greedy junction pick
    toward the goal, inner lane, overtakes via `nav.lat` from `sim.queryNear`), direct mode (< 120 m + LOS ray 2 Hz):
    intercept / follow (domino gaps at heat ≥ 3) / PIT (impulse shove alongside the rear wheel) / box-in (swat) / ram
    (armored). Catch-up impulse when out of view > 70 m. Stuck → reverse 1.5 s or despawn unseen. Spawn ring 260–420 m
    (`findSpot`: on the network, out of view, ≤ 440 m from you = inside the collider stream). Sirens = F11
    `cineSirens.attach` (duck-typed off ctx.audio) for the nearest 3; light bars = `LIGHT.beacon` (0 draws).
    Pile-up: two units with Δv > 9 m/s within 10 m inside 0.6 s → toast + 0.4× slow-mo.
  - `Roadblock.ts`: `walkAhead` straightest route 300–600 m, cars at 35° (role 'block', join the chase once passed),
    2 InstancedMeshes (barriers / cones, noOriginShift, rest poses ABSOLUTE), bodies only within 380 m (created
    sleeping), smash = a prop moved > 1.5 m. Heat 5: two fleet buses broadside.
  - `Emergency.ts`: scenes (≤ 2, cooldown 25 s): fire + ambulance + cruiser (role 'respond' → park slot → 'parked'),
    C01 crews (lookAppearance('crew') recoloured), droplet InstancedMesh (360, LOCAL + shifted), every 8 s of spray →
    `fx.extinguish` (T5 hook in src/fx/Fx.ts: attached fires + fuel patches) + `fleet.extinguishNear` + `ctx.fire`.
    Dead fire truck → `damage.debris.spawn` ladder + crews flee.
  - `Chopper.ts`: own kinematic helicopters (police / news), 2 draws each + cone / pool ShaderMaterials (additive, no
    light), D01 registered (shot down → spin, trail, fx.blast medium). `newsCam` for F03.
  - Commands `police`, `wanted` (alias heat), `roadblock`, `emergency`, `newschopper`; spawnables `police.roadblock /
    firetruck / ambulance` (group Traffic); god World → Police; Codex R06; endpoint `features/R06.md`.

- **ASK-T1-mxr31enq police teleport hitches:** after a far teleport the origin shift left the choppers (and far
  emergency scenes / roadblocks / units) km away, probing `groundHeightAt` there every frame = cold terrain sample +
  highway corridor build. Fix: `police/ground.ts` `groundNear(ctx, P, x, z, fallback)` (fallback beyond COLD_R 1000 m or
  while `streaming.quiet`) for every chopper / crew height probe; `PoliceSystem.player()` detects a jump > 1000 m →
  `jumped()`: choppers `jump()` (re-enter from the ring around you; down / out → off), `dropFar` on roadblocks,
  scenes, units. Chaser spawns / auto roadblocks / auto emergency wait while `streaming.quiet`. Perf spans
  `police.units / dispatch / roadblocks / emergency / choppers`.

- **ASK-T1-mxqojj6m Z03 draw audit fixes:**
  - Towers (`src/towers/Towers.ts`): ALL towers draw through 3 objects: `towers-opaque` BatchedMesh (stone + gold in
    one material: per-vertex `aMetal` blends r0.92 m0 → r0.35 m0.7), `towers-crystal` BatchedMesh (transparent,
    sorted), `towers-glows` InstancedMesh (24 slots, billboard ShaderMaterial, instanceColor, fades with scene fog).
    Segment = batch instance + `m` (LOCAL matrix; body drives it while falling); spinners / glows ride on a segment
    (`oy` in its frame), recomputed each frame only while their tower is visible. All three are `noOriginShift`:
    the originShift handler shifts `s.m` and rewrites instances. Warm-up dummies (hidden, far below) from init.
  - City ground (`World.ts`): detail chunks = geometries of ONE BatchedMesh `world-ground-chunks` (identity instances,
    add on load / deleteGeometry on unload, full → optimize → grow ×2). `loaded` maps key → geometry id (-1 empty).
  - `sharedPropMaterial()` (`world/props/materials.ts`, sharedMaterial 'world.prop') used by Props + ApronLife.

- **S09 Military bases** (`src/features/bases/`, feature `bases`, slot postVehicle, `ctx.features.bases`):
  - DECISION: a base = every S02 `military` airport (no own S01 type / lattice / pad / spur): the airport already has
    the 3 km runway, shelters, apron, tower, barracks, fuel farm, helipads, fence, gate + R01 spur. Default seed:
    Brightvale (cell -1_-1) 7.8 km north of the start = the "within 20 km" base. airportSite.ts military layout now has
    5 shelters, 1 alert jet, 3 jet stands inside the S09 hangars (`MIL_HANGARS` / `MIL_HANGAR`, west apron x' −1520…
    −760) and the tank park pad (x' 30…330, z' 200…300 by the gate).
  - `gen.ts` PURE layout in the site frame (positions in tables at the top) → ABSOLUTE poses. `kit.ts` = 6 shared
    InstancedPools (box prism arch half dish cyl, 'ic.flat' + instance colours) = 6 draws for all bases; Piece = an
    instance in a frame (frame × local). `Base.ts`: D03 hangars (walls, hidden ribs 3..8, roof 9..14: a lost section
    breaks its neighbours' ribs after 0.3–0.75 s = the fold; a lost side wall caves the whole roof in; the first lost
    section crushes the jet stand with a D01 'crush' 5000), watchtowers (3 segs, toppled outward by the final blast's
    ring), radars (dish seg 2 turns: write × Ry(ang); shot off a standing mast → own tumbling `Loose`). D01 things:
    bunkers (20k hp, resist), dumps (CHAIN_KINDS.ammo hp, ignite at ≥ 25 % / fire → `cookoff.ts`), turrets (track
    sky planes / you once `alerted`; dead → head flies), bladders, gatehouse. Colliders: one `ctx.colliders.addStatic`
    entry per thing, segment-aware enable (`syncColliders`). Tanks: real fleet 'tank' (ai parked) within 1.3 km.
  - `cookoff.ts`: tracers + mortars in ABSOLUTE Float64 buffers, drawn through X03's `weapons.addRenderHook` (0
    draws), ≤ 2 blasts / s; final blast in Base.dumpFinal (huge r90 + 3 rising visual blasts = mushroom + tower ring).
  - Boarding: `ctx.carInteract` wrapped in BaseSystem.init (chains to the S04 showroom hook), T5 hook in
    `src/game/control/footPlayable.ts`, context button TAKE THE TANK; boarding = `control.become('heavy.tank')` (V04
    takes the parked tank within 16 m). Commands `bases [go|ignite|reset|alert]`, `tank at`, targets, places
    `base-<id>` (⭐), god World/Chaos → Military bases, Codex S09, state `features.bases`, endpoint S09.md.

- **S09-b live turrets, breakable fence, far LOD** (same feature `bases`):
  - `sam.ts` SamBattery: weapon def `bases.sam` (hosts [], homing heat-seeker, registered lazily on first use) fired
    with `weapons.fireFrom(host, 'bases.sam', { target })` from a per-turret unparented host object (mounts pod0/pod1,
    placed at the head frame before each launch). Targets from OWN instances of X01's `skySource` / `playerSource`
    (weapons/targets.ts; key 'player' → P03 flares divert them). Base.retargetAll (5 Hz, one gather per base) → per
    turret you (alerted, `playerRange`) else nearest sky plane; fireTurret: aligned ±0.15 rad, 3D range, salvo of 2,
    reload per kind, `launchGap` per base. `BASES.turret.skyFire` (command `bases sam on|off|you`). Event `bases.sam`,
    toast "SAM LAUNCH" (throttled). No X01 → old visual tracking. TODO(S09-b): T7's `missiles.addSite` (ASK-T5-mxqrudm8)
    never landed; switch when it does.
  - `fence.ts` BaseFence: airportSite.ts no longer draws the military perimeter (`MIL_FENCE` inset/gateX/gap); 5 runs of
    ~5 m panels in the kit's `fence` InstancedPool (near band < 220 m, far band to 1.6 km, vertex colours 'vc.flat'),
    gate boom in `kit.boom`. Analytic hits: sweep = crossing a run line (focus ≥ 6 m/s, < E + 4.2) → panels flat in the
    travel direction; `damage.hit` explosion/shake/crush → GONE + debris; restore on `bases reset` / `damage.restored`.
  - Kit material is now `sharedMaterial('bases.kit')` patched with chain's `patchChainMaterial` (far squash + haze),
    pool meshes `frustumCulled = false`: a loaded base reads out to 12 km. `far.ts` BaseFar: ONE InstancedMesh of a
    merged site-frame silhouette (baseLayout of a th = 0 site) per known, not-built base within 14/17/20 km.

- **S10 Theme park** (`src/features/themepark/`, feature `themepark`, slot postVehicle, `ctx.features.themepark`):
  - `gen.ts` PURE: S01 type `place.themepark` (rings 0–2, spacing 30 km, guarantee 3.5–13 km, accept: dry, ±16 m,
    clear of road chords, a COUNTRY chord within 1.6 km = "edge of a town" proxy: towns/gen can't be imported from
    worker-side code), pad strips (`parkPadSegments` → corridors.ts), `LAYOUT` (site frame, gate +Z), `coasterPath()`
    (CR through hand points + loop/helix modules, 1 m samples, energy speed, bank, frames transported through the
    loop; probe: `.smoke/s10/probe.ts`), `coasterPieces` (~30 m), `coasterSupports`. Imported by siteGates.ts.
  - `Park.ts` = one live park: root (LOCAL pos + yaw) → static mesh + name sign + `parts.ts` ONE BatchedMesh (all
    rides, SITE-frame matrices; `fromLocal` converts D03 / physics LOCAL matrices). `geo.ts` builder (pos/normal/
    colour/aGlow, glow ≥ 1.5 = chasing bulbs), `materials.ts` (park + mascot wobble). Physics built < 700 m (floor,
    stalls, station; ride colliders); ~6 draws per park.
  - `Coaster.ts`: pieces + supports = ONE D03 `register` (neighbours 0.25, supports 0.35, ground 1 for low pieces,
    support ← piece 0.6 so a dead piece drops its supports); train kinematic by arc length (dwell, chain, brake),
    D01 'train' handle (≥ 300 → derail); derail = 6 dynamic cuboids + ragdoll riders (AvatarGroup of 24 while seated);
    relaunch after 30 s; `derailCmd('loop')` = place 70 m before the loop + breakSegment(loop entry piece).
  - `Wheel.ts`: hub/rim D01, legs = D03 (2 segments), kinematic compound body; free → OWN rolling-disc model (terrain
    height query, no colliders needed far away): slope, drag, lean wobble/precession, crush D01 every 0.15 s, gondolas
    → dynamic bodies, topple + slam. `Tower.ts`: D03 column + seat ring cycle. `Carousel.ts`: rotor + 16 horses
    (flung as bodies above flingSpin). `Mascots.ts`: own float model (buoyancy, damping toward env.wind, 4 spring
    tethers), kinematic ball body, D01 body (→ deflate flight homing onto the carousel roof) + tether box (→ free).
  - `ParkSystem.ts`: S01 builder, warm-up, ride cam (CameraOverride, `ctx.carInteract` chained in init, context
    button RIDE), wheel watch cam, ragdoll budget, slow-mo. `sound.ts` synth on `ctx.audio.ac`.
  - Commands `park|coaster|wheel|mascot|ride|carousel|droptower` (one handler, `raw` head word), target + aim
    providers (generic words only while a park is loaded < 5 km), places `park-<key>`, god World/Chaos → Theme park,
    Codex S10, state `features.themepark`, endpoint S10.md.

- **ASK-T1 Z08-e leak (nav graph append-only)**: `Highways.compactGraph()` (every 8 s while `graphDirty`, set by
  `unregister`) rebuilds `graph` as a NEW RoadGraph without the edges of unregistered routes (`edgeRoute[]` = route
  key per edge id, filled in addToGraph / addTownGraph) and their orphan nodes; remaps `graphNodeByKey`,
  `edgeOfRoute`, `routePieces`, `openKmh`; forgets the keys in `graphEdgeKeys` (a route coming back re-adds its
  edges); bumps graphVersion. `unregister` also drops its queued chunk / phys jobs. Caps lowered: town layouts 64 → 28,
  streetsMemo 4000 → 1500, country lattice caches 12000 → 5000. Not re-measured (build-don't-test): re-check with
  `node scripts/perf/leak.mjs --mode flight --minutes 10`.

- **S11 Wind farms & power lines** (`src/features/power/`, feature `power`, slot postVehicle, `ctx.features.power`):
  - `PowerSystem.ts`: scans scatter chunk data (T3 hook `terrain.scatterChunk / scatterHide / scatterUnhide`, backed by
    `ScatterRenderer.hideInstance / unhideKeys`) every 0.4 s within 600 m (low 400): pylon box proxies (staticProp /
    metal, G.WORLD) + turbine records (no proxies: scatter trunk colliders exist). Pylons break on accumulated
    `damage.hit` dp (impact × 5; ignores source 'power.snap'); scatter turbines through the `turbine` scatterIntercept
    (rotor = same index i in ST.rotor, hidden by us). Wrecks: D03 columns (`write` → PartMesh instanced slots, LOCAL
    minus mesh.position), nacelle + 3 blades = dynamic bodies (cap 24, settle → body removed, part stays), blades cut
    with D01 impact every 0.12 s while > 15 m/s. Domino: cable spans touching a fallen pylon (start or end ±1 m) →
    hidden, verlet rope (Ropes.ts, 16, LineSegments), arc (sparks + fx.flash + electric D01), neighbour queued
    (p 0.75, 0.5–1 s, ≤ 10 deep; command uses 0.9). First pylon of a chain → `towns.cutPower` (nearest loaded town
    ≤ 7 km). Rotor clip: focus segment crossing a rotor disc (focus speed > 25 m/s). `power watch` camera override.
  - Wind farms: `gen.ts` S01 type `place.windfarm` (priority −5: never removes another site, so workers needn't
    import it; no pad / gate), sliced `farmLayoutJob` (rows, road clearance from lattice + country chords, offshore
    5–30 m water on monopiles); `Farms.ts` = S01 builder target, ONE tower + ONE rotor InstancedMesh for all farms,
    proxies (cylinder + nacelle) within the proxy radius → `power.farmTurbines` (src 1: cx = farm id, i = turbine).
  - S05 hook (mine): `TownSystem.cutPower(key, on, ax, az)` + `cutKeys()`: persistent (re-applied on rebuild),
    1.6 s flicker then a 90 m/s lamp-dark front from the line's side, windows at the end. Exposed on `TownsApi`.
  - `lines.ts`: line lattice from scatter.ts's exported `powerNode / PL_CELL / PL_SPAN` (T3 hook: exports only).
- **S12 Rocket launch site** (`src/features/rocket/`, feature `rocket`, slot postVehicle, `ctx.features.rocket`):
  - `gen.ts` PURE (imported by siteGates.ts → every thread; pads in corridors.ts): S01 type `place.rocket` (desert /
    saltflats, rings 1–3, spacing 20 km weight 1, maxRange 150 m relief), footprint 620 × 980 m (`SITE`), `LAYOUT`
    (site frame: pad/table at 0, trench +X, tower x −24, tank farm (−210, −150), hall z −400, stands z +400, gate +Z),
    `rocketWhy` (rejection reason), `rocketPadSegments`. Guaranteed site via NEW S01 hook `StructureType.guaranteePlace`
    (T5 hook in T4's lattice.ts / types.ts): the flattest legal pad 8–22 km out (default seed: "Nyiel Spaceport",
    19.2 km NE, farmland). `approved` lets that spot skip the relief test.
  - `trajectory.ts` PURE: a(t) = a0 + a1·t, pitch smoothstep(vertical..turnEnd) toward ABSOLUTE +X, 0.25 s table
    (2.6 km at T+20, 34 km at T+70); `fallPoint` Bézier for stage 1.
  - `Site.ts` LaunchSite: static complex (1 mesh, yaw child), ONE BatchedMesh (2 rockets × 3 stages, crawler, 3 arms,
    8 tower sections, 4 hall sections), plume (`plume.ts` additive cone), 2 kinematic bodies (3 capsules each; F flies,
    P stands / rides the crawler), D01 handles (hp 800, onDestroyed DEFERRED one frame via host.later), D03 tower
    column (axis-aligned sections) + hall register (yaw quat), S07 tank farm (`chain.addFuelFarm`, NEW ChainApi +
    `rocketTankFarm` layout), C04 'stadium' crowd areas on the stands. Cycle = pure fn of the system clock (fixed
    steps) + phase: τ ∈ [−pre, period − pre), pre = period − rollout − rolloutS (80 s). Contact test in fixed():
    player / plane within R + 9 m of the axis (homing planes 40 m) → boom. Pieces: stage-1 fall, breakup bits, stage-2
    torch (kinematic arc + skid, own integration).
  - `RocketSystem.ts`: kit + warm-up, clock, chip `rocket.countdown` (≤ 20 km, tap = `rocket go`), LiveMarks
    `rocket:<key>`, timers (`later`), secondaries, slow-mo, `intercept()` lead point, `Clouds.ts` (ONE instanced draw,
    640 big puffs: steam / smoke column / dust wall), `Debris.ts` (ONE InstancedMesh, 60 CPU pieces, 10 fire trails).
  - Moving targets: `CommandTarget.track?()` (T1 hook in commands.ts) re-read every autopilot step (T1 hook in
    Agent.ts applyControls; cmdTarget / cmdFlyTarget copy `track`). `target rocket` / `fly … target rocket`.
  - Commands `rocket [launch now|in s|boom [air]|reset|go stand|air|pad|info]`, places `rocket-<key>` (+ `-air`), god
    World / Chaos ▸ Launch site, Codex S12, events `rocketIgnition|rocketLiftoff|rocketExplode`, endpoint S12.md.
  - Probes: `.smoke/s12/probe.ts` (guaranteed site + trajectory), `why2.ts` (desert feasibility census).

- **Y03 Giant boulder run** (`src/features/boulder/`, feature `boulder`, slot preVehicle, `ctx.features.boulder`):
  - `Boulder.ts`: ABSOLUTE double state, custom rolling on `world.groundHeightAt` (5 samples: centre + 4 at 0.45 R;
    centre y = max(h0 + R, h_k + √(R² − d²)) → never sinks), a = 5/7·g·sinθ, rolling res 0.04 g, drag, cap 70 m/s,
    ballistic when the ground falls away faster than the arc, bounce e 0.25, water (terrain.waterAt every 6 steps:
    drag, sinks, rolls on along the bed), rest rule. `heaveT`: the release push off a flat summit (no rolling res
    until the slope > 10° or 10 s), else a summit boulder stops at once.
  - `peak.ts` PURE: `PeakSearch` (sliced: coarse grid 220 m within 5 km → top 8 → hill-climb → descent drop score),
    `Descent` (resumable steepest descent with momentum = the preview line). Both run in ctx.tasks slices (1.5 ms).
  - `BoulderSystem.ts`: kinematic Rapier ball (0.97 R, G.WORLD) set each fixed step; D01 impact every 0.1 s at the
    front (source `chaos.boulder`, sourceRef = the Boulder), `physicsBudget.thawNear`, R04 `traffic.blast`, terrain
    `blastTrees`, D04 dirt marks; landings: dust ring + thud + D01 crush, drop > 20 m → F02 medium ring (reach 85 ×
    R/50, dv 15) + D04 crater + bigMoment + map ring (+ slow-mo hold when close). STRIKE banner from
    `damage.destroyed` (source chaos.boulder, building/structure/wonder) → own DOM div. Dust = fx particleKit puffs.
    `sound.ts` own WebAudio (rumble loop, thud, crunch). `cam.ts` CameraOverride chase cam (`watch boulder`).
  - index.ts: spawnables `chaos.boulder` (crosshair/map/command = there, menu = nearest peak; U while one waits ≤ 60 s
    = release), `chaos.boulderPeak`; god Chaos → Giant boulder; command `boulder …` (NO alias `boulders`: relief's
    rockfall owns it), `watch boulder` = one flag-guarded exec wrap (`__y03`), target provider `boulder` (moving, track),
    state, Codex Y03, phone r6 ▶ RELEASE (visible 20 s). Endpoint `public/endpoint/features/Y03.md`.

- **Y07 Space jump** (`src/features/spacejump/`, feature `spacejump`, slot postCamera order 60, `ctx.features.spacejump`):
  - `SpaceJump.ts`: session = player above 8 km (any means) until < 3 km. Visual controller in **uiUpdate by CAMERA
    height** (after env / terrain / the rig wrote theirs): orbital fade 6→8 km, flat far layers hidden > 8.2 km
    (scene objects `terrain.ring`, `terrain.giants`, env's private `ocean.mesh/farMesh`: they are flat and would
    float over the curve), curvature 8→14 km, sky tint 10→20 km (SKY_UNIFORMS lerps + stars / milky), fog off 8→12 km
    (scene.fog + GLOBAL uFogNear/Far/Density), clip near alt/4000 (≤ 4), far 400 km. Sky/fog tint only on frames env
    updated (`simFrame`): no drift while paused. NO hooks in CameraRig / Environment (done from outside).
  - Player side: warp = `holdTimeScale('spacejump', 4)` (Enter rising edge via `input.isKeyDown`, core skip still fires;
    pad `spacejump.warp` HORN in foot / `spacejump.warpJet` SPECIAL3 in plane, `when` warpable; phone r6 ⏩ WARP;
    🚀 chip = km + Mach). Jet thin-air model in **postStep** (engages in a dive or while faster than vTop: own speed
    integration with ρ(h), cap 1000 m/s above 10 km, ≤ 25 m/s² decel below; scales linvel). Skydiver Mach-1 crossing
    below 15 km → `aerofx.boom`. Plasma (`Plasma.ts`, 2 additive draws). Orbital strike: `planeImpact` / skydive splat /
    generic sudden stop near the ground > 400 m/s (mostly downward) → env flash + `fx.blast` (huge / nuke ≥ 140 m) +
    D04 crater + F10 dust (+ smoke) plume 2 km + slow-mo + wide-shot CameraOverride. r = clamp(0.06·E^⅓, 30, 180)
    (DECISION: spec's 0.012 gives 30 m for everything). Start = G02 `teleportTo` (alt 30000, foot / keep / `as plane.X`
    speed 200) → on arrival `pitchDown` (body rotation, afterburner) + a 4 s reveal shot + `then` command.
  - `OrbitalGround.ts` + `orbitWorker.ts` (own worker, imports U02 `genTerrainTile` + `sampleTerrain`): mesh 257²
    (129² low/phone) over 131,072 m at ~512 m + 12 skirt rings to 340 km; coarse 512² tile (level 8) first, then 4×4
    level-6 tiles (2048²) or 2×2 level-7 (1024² low) uploaded ONCE when complete. Bake centre snapped 2048 m, re-bake
    22 km away (not while teleport busy: the camera is still home), released 60 s below 5 km. ShaderMaterial (curvature
    drop d²·k/2R, drop 40 + 0.006·alt under the real terrain, exponential-atmosphere haze, edge fade), transparent
    renderOrder −5, noOriginShift, placed from its ABSOLUTE centre each frame. `Limb.ts` additive ribbon at the tangent
    circle (dist √(alt/c), y = −alt). `air.ts` `airDensity(h)` / `airRatio(h)`.
  - Commands `space [jump|jet <type>] [over <place|X Z>] [then <cmd>]`, `space status`, `warp on|off`; state
    `features.spacejump`; god World → Space; T5 hooks in T2's `god/model.ts` (🚀 Space chip) + `god/tabs/teleport.ts`
    (goCommand / Pick on map → `space over …`); Codex Y07; endpoint `public/endpoint/features/Y07.md`.

- **Y09 Hyperloop tube** (`src/features/hyperloop/`, feature `hyperloop`, slot postCamera order 8, `ctx.features.hyperloop`):
  - `gen.ts` PURE: `homeLine()` ('home': station 1.5 km outside Lake City → the guaranteed pyramid, station offset
    0.8 × type radius), `cellLinesJob(I, J)` (60 km cells, wonder sites inside the cell via S01 `cellSiteCached` /
    `cellSiteJob`, sorted by key, nearest unpaired partner 20–60 km, 1–3 per cell, never within 3 km of the origin),
    `profileJob` (ground every 50 m incl. sea / lake surface, 400 m running max + clearance, smoothed, 3.5 % grade
    limit = tunnels through ranges, maxPylon cap, stations levelled), straight lines only, `project`, `lineY`.
  - `track.ts`: `LineRT` (sec 0/1 shattered/2 gap, crack, pyl, pods, cascades, near-window inst map), `Pod` (track s/v/d
    or free ABSOLUTE flight), analytic trip schedule (`seedPods`: 8 pods spread over the round trip), `trackPos` (two
    tracks in ONE tube: ±1.4 m right of travel, 0.5 m low), `quatFromDir` (+X = left).
  - `HyperloopSystem.ts`: line streaming (home job + cells within 8 km, sliced ctx.tasks), near window rebuilt per
    160 m (tube InstancedMesh with `aState` + ONE BatchedMesh: 13 pylon height variants + lo variants, station hall,
    lift shaft (scaled Y), portal, pod; anchored at a rounded ABSOLUTE point, meshes `noOriginShift`, position set
    every frame), far ribbon (1 mesh, ABSOLUTE, widened with distance in the shader). D01 handles within 1.2 km
    (sections glass hp 250, pylons concrete hp 800 noTarget), fixed colliders within 300 m (4 slabs per section, deck
    only when shattered). D01 deaths are DEFERRED to update (never touch colliders inside a damage callback). Cascade
    300 m/s, reach 1–2 km clipped at the leg's station halls, ≤ 10 bursts / frame; pods in the leg brake at the
    front's arrival (jolt 30 inside the shatter zone, 15 beyond) → slams. Escape = analytic ballistic + bounces +
    plough slide (D01 impact every 0.12 s) + kinematic capsule within 2 km + wreck blast + fuelFire. Lines heal 25 km
    away / `loop reset` / full D01 restore.
  - `Rider.ts`: Playable `hyperloop.pod` (mode 'pod'), cabin / chase / trackside cams (rig chase / hood / orbit),
    brake (Space / pad DOWN / phone r1), F eject → become('foot') with +30 m/s up, or get off at a station →
    become('car') at the lift; X = blow the tube ahead; mode card km/h. `cam.ts` `watch pod N` override.
  - index.ts: car F hook (chained `ctx.carInteract`) + context BOARD button within 90 m of a station's lift, commands
    `hyperloop`, `loop break|ride|watch|reset|lines`, `watch pod N` (flag-guarded exec wrap `__y09`), target provider
    `pod N` / `hyperloop`, places `loop-<line>-<i>`, god World → Hyperloop, Codex Y09, state, endpoint Y09.md.

- **T5-N03 Megaports** (`src/features/ports/`, feature `ports` slot postVehicle + `portcab` slot postCamera (the cab
  camera), `ctx.features.ports` = PortSystem (Game overwrites ctx.features[name] with the system: APIs live ON it)):
  - `gen.ts` PURE: every O01 mainland harbour (`harbour.<ci>_<cj>`, not lakecity / `harbour.isl.*`, quayLen ≥ 170 =
    ALL of them: the spec's ≥ 500 m would leave only 6-berth quays) → `PortSite` (L 600–1400, D 320–520, 4–10 cranes,
    gate). Port frame (u, y, v): u = quay tangent, v = INLAND; three frame = rotationY(yaw + π) at the quay centre.
    `portPadSegments` → corridors.ts (formation at DECK_Y − 0.05, starting `APRON_STRIP` 8 m inland of the face so the
    fill slope meets the water under the quay wall; the apron over it = one strip collider). `portYard` (main thread):
    blocks of 6 rows (2.74 m), 20/40 ft columns, tiers fitted to the pool, cargo per box (CARGO index), hazmat slot,
    aisles (`portAisles` same rule). Spur gates: `src/highway/net/portGates.ts` (imported by net.ts).
  - `Port.ts` one loaded terminal: ground mesh (1 draw, group = render origin), boxes in the shared pool, column grid
    (2.74 × 3.2 m cells → column), static column colliders within `colliderR` (sliced 260/frame), D01 handle per block
    (onHit → promote by radius / hit point), predictive ram promotion (player focus velocity, 0.16 s look-ahead),
    rubble (settled boxes: pool demote + fixed collider), queue over the live cap, hazmat row = chain
    `addHazmatRow` (NEW ChainApi + `hazmatRow` layout + node kind `isotank` in chain/gen) + finale blast on the
    `chain.blast` count, `Life.ts` carriers / RTGs (kinematic near the player; carriers tip at > 8 m/s).
  - `Crane.ts` GantryCrane: ~40 pieces in the shared crane kit pool (groups: main / outer boom (fold) / trolley /
    spreader / cables), D01 destructible with 5 parts (legs, boom) → `topple(dir)`: scripted rigid fall about the outer
    rail (K 0.26), kinematic body while falling → Fixed when down, apex-reach test → neighbour.topple (domino; topple
    BEFORE the contact D01 apply, or the hit turns it the wrong way), landing → `foldW` slump of the outer boom over the
    quay edge (`foldLimit` 0.07 when the SH01 ship is moored under it → ships.damage). `moveTo(du)` = rails.
  - `Boxes.ts` live containers (≤ 80 / 30), settle → owner.rubble, burst (> 14 m/s drop in speed or blast core) →
    spill. `Cargo.ts` spill particles (InstancedMesh per kind, LOCAL Float32 arrays shifted on originShift; floats
    updated in quarter chunks). `CranePlayable.ts` mode 'gantry' (velocity-driven held body, no joints; C = core camera
    key watched through cameraRig.mode). `PortSystem.ts` scan 2 s / 12 km, one build at a time, far shells ≤ 8 km,
    crane memory (down cranes load lying), SH01 `ships.spawn('container', exact)` at the middle berth, cook-offs →
    NEW ChainApi `launchShellsAt`. Commands `port …` (aliases megaport / terminal), places `port-nearest`,
    `port-<id>`, `port-<id>-cab`, god World ▸ Megaports / Destruction, Chaos ▸ Duck flood / Container avalanche,
    spawnables `ports.stack` / `ports.ducks`, Codex T5-N03, state `features.ports`, endpoint T5-N03.md.
- **T5-N03-b Megaports polish**: R04 traffic on port access spurs (`Highways.routeListGen` lets `g:port.` spurs
  through, `Road.port` → `MIX_PORT` trucks + the cul-de-sac U-turn at the gate junction), `TrafficApi.portConvoy(gateKey,
  n, inbound)`; PortSystem sends one every ~55 s (`PORTS.convoy`) within 2.6 km + `port convoy [in|out]`. Static ship
  (`Port.addStaticShip`, `staticShipGeo` in the port group, 4 colliders with the port's others; far shell gets a slab
  silhouette) when `ctx.features.ships` is absent / refuses the spawn. RTGs tip (`Life.tip` generalized: portal body,
  side spin, `lifeShove` loosens its own block from tier 1, `crushT` 2.1 s → D01 crush 31 m to the side); blasts tip
  carriers / RTGs (`Life.blast` from the damage.hit handler); `port tip`. Machines tip only while colliders are on.
  Pads: `insidePortPad` / `onPortPad` (ports/gen) → plan.ts DP cost 6000 (bbox list per edge, port spurs exempt),
  towns/gen rejects towns near pads. Crane fall K / lean / contactDamp + ramShare / ramMax now in `PORTS` (live).
- **T5-N02 Vertigo + parking decks** (`src/features/parking/`, feature `parking`, slot postVehicle, `ctx.features.parking`):
  - `gen.ts` PURE: `vertigoModel` (cell `L.VERTIGO_CELL` (6,2) = CityGen block 'none' + furniture discs; yaw turns the
    roof door / ski jump (deck angle `HX.doorR` 120°) at the tallest downtown lot), `flatModel` (town / spawned decks,
    two ramp lanes on +x, landings alternate ends), `HX` helix numbers (one floor = 240°: the floor geometry is shared,
    floor k rotated by `helixRot(k)`), bays per floor (deck-local, floor-sorted), `offEdge`, `bayCar`.
  - `Deck.ts`: root = top-level group at the deck's LOCAL street centre (no rotation); `slabFrame[k]` = D03 frame minus
    root position (origin-free). Meshes: InstancedMesh per piece (floors, ramps, glow, rails 8/floor, columns 6/ring,
    glass bands) + roof / base Meshes; flat decks mirror odd floors with scale z −1. D03: slabs 0..F (0 = street, hp ∞)
    + rings (k, s) (`ringIndex`), links ring(k,s)→slab k 0.25, slab k−1→ring 1; stageDelay; `landPose` (T5 hook in
    T6's Collapse.land + types: re-pose landing pieces) stacks a straight drop as a pancake (`pileTop`); `pour()`:
    tilted floors slide cars, a vertical drop breaks the next intact floor + its rings as it reaches it (cascade).
    Colliders: one fixed body, trimesh per floor (+ ramp), rail cuboids, column cuboids, built by a ctx.tasks job (24
    steps/frame), bound with `bindColliders` ONCE (Vertigo keeps them for the session; town decks drop them > 670 m).
  - `Cars.ts` `ParkCars`: ONE BatchedMesh (R04 kinds + far silhouette, traffic material: colour alpha = state bits:
    hazards = alarm, lights/flash = falling, S_CRUSH, char), contiguous slot range per deck (`floorStart`), modes
    parked / body / fly / rubble. Release: promote (≤ 40 / 16, track(owner parking, onRemove → rubble)) or analytic
    flyer (bounces via `deck.landBelow`). LOD: 160 cars per frame re-pick near/far geometry.
  - `Elevator.ts` kinematic platform (+walls, doors on while moving, roof hatch collider on the deck body); `Alarm.ts`
    wave (floors/s, state bits) + `sound.ts` synth (alarm patterns, ding, crunch, snap).
  - Towns: `towns.ts` `pickTownDeck` (S04 showroom pattern): TownSystem.build calls `ctx.features.parking.claimTown(L,
    showLots)` → `t.parkLots` not drawn (crane picker gets them as claimed); deck built on `towns.loaded` (task),
    removed on `towns.unloaded`. Spawnable `parking.deck` / `parking spawn`.
  - D03 mode 'kinematic' on purpose (a rigid block = SOLID ring-quadrant boxes: riders inside get flung); a car is never
    promoted inside its floor's square D03 box (helix box = 0.9 × rOut; the round floor's corners stay analytic).
  - Car LOD 3 bands (detailed < 42 m / 22 phone, R04 far silhouette < 140 / 60, own 28-tri box beyond). Every geometry
    added to the batch goes through `strip()` (only position/normal/color/paintMask/aEdge): traffic hangs an
    instanced `aState` on the SHARED far-car geometry (that killed the pool in slice 1).
  - Street level (helix): barrier arms (InstancedMesh 2, snap when driven through < 4 m up), kiosk windows = D06
    `registerPanes` (render true). Phones hide the rail mesh (colliders stay).
  - Commands `parking [list|go roof|street|lift|nearest|lift|drop N|pancake N|alarm|fill|spawn|reset|info]`, places
    `parking-vertigo-roof|street|lift`, `parking-nearest`, targets vertigo / car park, god World → Vertigo + Destruction,
    Codex T5-N02, state `features.parking`, endpoint `features/T5-N02.md`.

- **T5-N01 The Knot** (pure `src/highway/net/knot.ts`, feature `knots` in `src/features/knots/`, slot postVehicle order 6):
  - `knotTopo(node)` (memo): lattice/junction/coast node with ≥ 3 highway edges (no mega / sky), dry land 450 m; degree
    4 → 4 levels (hash < 0.7), 3 → 3 levels (< 0.5); `jCE` (Seaview) = hero, 5 levels. Ramps per ordered arm pair by
    dot/cross of inbound vs outbound chord dirs: through (A pair stays at grade; hero adds 2-lane `express` L2),
    right L1, left/uturn L3 (4-level: rights + through-B L1, lefts L2), hero `sweep` L4 copies of lefts/U-turns, one
    `nowhere` per knot (hero: the arm pointing away from the city, so it aims at downtown). Exits / entries sorted by
    level → cut k at `D + k·gap` from the node (D3/D4/D5 470/560/600, gap 120); exit k + entry k share cut k.
  - `knotCutsOf(rt)` (WeakMap per route, PURE) = THE split stations: Highways.addToGraph → `addCutGraph` (pieces +
    nodes `cut:<cut key>` in graphNodeByKey), Lanes.addHighway → `addCutRoute` (junctions `k<cut key>`, box 4),
    chunkBuild `railAllowed` → `knotRailGap` (both sides ± 170 m). They apply even before / without the feature.
  - `knotModelGen(topo, routeOf)` from the REAL arm routes: ramp start/end beside the carriageway (inner edge 1.2 m
    over the outer shoulder, `lanePointAt`), splay 0.1 rad, cubic Bézier (k by turn angle, U-turn loops ≥ 420 m), DS 7 m,
    eased-grade profile (6 %, L4 + nowhere 7.5 %), floor = attach height + 7, clearance grid (32 m cells, route samples
    + laid ramps): conflicts → re-laid one level up (max 4, keeps the best). D03 points every 3 samples (one piece per
    point, maxSeg 40), piers every 2nd point where nothing is below (`H()` natural ground), lamps every 6 samples.
  - `KnotSystem`: 1 Hz scan of `hw.trafficRoutes()` ends → models within 7.4 km (ONE ctx.tasks job queue, 1.5 ms),
    near < 3 km (+350): `knotGeoGen` ONE merged mesh per knot (deck material = vc + SODIUM marker colour emissive ×
    uNight + `patchChainMaterial` W04 squash/haze, double-sided flat, no normals), per piece vertex ranges (parapet
    sides separate) → `hideRange` + ONE shared stand-in InstancedMesh (unit box × D03 half extents, minus root pos);
    D03 `chain` per ramp (hp 600, piers 900, group `knot:<key>`, riders); colliders via `ctx.colliders.addStatic` per 8
    pieces (deck trimesh + slab cuboid + parapet cuboids (not in the gore) bound per piece, pier cuboids from D03 boxes);
    R04 `net.addKnotRoad` (Road.knot, dens 1.5, one-way) + closures over down pieces; nav `hw.syncKnotEdges` (one-way
    'ramp' edges with `RoadEdge.knot`, owned by the start arm's route key for compaction, re-added at 1 Hz).
  - Cascade: onFall → `cascadeFrom` (deck pieces of other ramps 3–22 m below within reach, > 25 MJ) → `pend` breaks
    after a seeded 0.6–1.4 s; stage beat per new level (F02 ring, shake, toast, bigMoment, first drop slow-mo ≤ 400 m).
    Parapet punch: `impact` with tag data {parapet, ramp, piece, side} at > 22 m/s → collider off + wall hidden (±1
    piece) + car velocity restored ×0.82. Barricade (cones + ROAD CLOSED) bursts when driven through; 🚧 RAMP context
    button = launch assist near the lip. Far silhouettes merged into ONE mesh (rebuilt on set change).
  - Commands `knot [list|go seaview|ramp|nearest|collapse [level n]|cascade|rush|rebuild]`, places `knot-seaview`,
    `knot-ramp`, `knot-<key>`, god World → Roads, target `knot`, Codex T5-N01, state `features.knots`, endpoint
    `features/T5-N01.md`. TrafficSim hooks: knot ramps weight 2, off a ramp → outer lane; refresh × `r.dens`.

- **T5-N06 Viaduct Works** (pure `src/highway/net/works.ts`, feature `works` in `src/features/works/`, slot postVehicle order 7):
  - `worksRoll(edgeRef)` (cheap hash, highway, dry, chord > 2 km, 0.17) → `worksSiteOf(route)` (memo per route,
    ~300 H samples: only in the feature's ctx.tasks job or chunkBuild's rail check): axis offset 45 m to the lower side,
    runs WITH that side's traffic (pier 0 = ramp foot on the outer shoulder, `dir = side`), clear of knots (1150 m) /
    exits; valid prefix of plain dry K_ROAD (tunnel / bridge / lake / pad ends it), ≥ 29 piers. Patterns A/B/C,
    `pierKind(w, k, built)` moves the construction front (caps → columns → rebar) with the Launcher's `built`.
    `worksRailGap` (chunkBuild railAllowed) opens the old road's guardrail at the ramp feet. NO terrain corridor
    reservation (decision: viaduct is elevated, ramp is concrete on low piers; trees can poke through the low ramp).
  - `Site.ts`: one root per site (anchor = pier 0 rounded), InstancedMeshes spans (n−1 + Launcher girder slot + 4 yard)
    / piers / caps / rebar (+ starter bars) / barriers / blocks (Launcher 28 slots, then crane segments, then dressing).
    D03: ONE `register()` (re-registered when the deck grows, only while not broken): columns ← ground, caps ← columns,
    two invisible BEARING segments per span (← cap or ground), span ← bearings 0.4 each. The unzip breaks bearings
    (back, then front ~0.4 s later). Cranes = `collapse.column` (6 mast segs + crown = jib assembly as blocks).
    Colliders: addStatic per 6 spans (deck / girder / parapet cuboids, 4° lip cuboid at mid-air ends, column + cap
    cuboids from D03 rest boxes) + yard + crane masts; all removed + re-added on growth / reset.
  - `Launcher.ts`: pose = f(front, cycle phase) (pick 20 / run 25 / lower 25 / launch 40 / return 10 of 120);
    kinematic body (legs, walkway, main girders); D01 parts (legs, 4 slings, 2 trolleys; offsets mutated per frame);
    leg lost → tilt about the other leg (≤ 2.5 s) → ONE dynamic 600 t body (budget-tracked); slings → 900 t girder
    body (bury: true), flung toward the old road, landing = blast + F02 + crater + traffic blast.
  - `WorksSystem.ts`: 1 Hz scan of `hw.trafficRoutes()` (WeakSet), session memory per site id (built, cycleT, down),
    cycle clocks for EVERY known site (near or not), near < 1.6 km / drop > 2.2 km, far LOD merged (≤ 6 km), unzip,
    gap assist (velocity blend toward 18 m onto the far deck), barriers (proximity burst), ⬆ DECK / ⚡ UNZIP context
    buttons, ⚡ COLLAPSE chip, yard wake (< 300 m: 3 sleeping dynamic girders), night welding sparks, `sound.ts` synth.
  - Carrier: `carrier.ts` fleet VehicleDef `girdercarrier` registered via `ctx.fleet.registerDef` (Spawn + Become come
    from the fleet: id `fleet.girdercarrier`, not `works.carrier`); its girder = WorksSystem `carrierMesh` (span geo,
    noOriginShift, LOCAL matrices from `fleet.near` bodies every 0.5 s + the driven chassis when `vehicle.defId` matches).
  - Fallen Launcher folds on landing: the one body → two 300 t halves (kit halfRear / halfFront) on a revolute joint
    at the top chord, opposite angular kicks.
  - Commands `works [list|go start|gap|launcher|yard|end|unzip [v]|drop|topple|cycle <s|pause>|build n|reset]`, places
    `works-<id>-start|gap|launcher`, targets launcher / girder / works pier / launcher leg, god World ▸ Destruction +
    Roads, Codex T5-N06, state `features.works`, events `works.outran|spanLaid|girderDown` (no R05 `stunt` kind:
    the union is closed), endpoint `features/T5-N06.md`.
- **T5-N06-b Viaduct Works polish**:
  - `worksCorridorSegments(route, rect, out)` (works.ts, PURE) called per routed edge inside corridorsInRect (not on map
    tiles > 24 km): the access ramp(s) up to r0+2 as 'bridge' strips with ya = deck top + 2.4 (carve keeps ground ≤ deck
    − 0.1, never touches the road formation at the foot; scatter keeps off them) + the girder yard as a level 'road' pad.
    Nothing new in warmRegion: the works site is derived from the route the loop already has (memo per route).
  - Gap jump moved to `WorksSystem.fixedUpdate`: run-up = lateral alignment only (`approachM`, per frame, gapAssist);
    lip crossing (prev along < a0 ≤ along, cone, speed) → ONE vertical kick (capped `gapKick`) → flight: R05's
    `homingAccel` (exported from stunts/gen.ts, Stunts.aimStep uses it too) aimed at max(target, predicted landing) on
    the axis (never brakes a long jump) + upward help only when short (`gapLift`), slow-mo at mid-gap, verdict on
    landing (`stunt` gapJump / "THE GAP WINS").
  - Core `stunt` kinds += 'outran' | 'gapJump' (events.ts, add-only; every listener tolerates unknown kinds), HUD pop-ups
    via a marked hook in src/ui/hud/Stunts.ts POPUPS. Save `works` {bestMargin, outran, gaps, longestGap}; stats too.

- **T5-N05 Galleria megamalls** (`src/features/mall/`, feature `mall`, slot postVehicle order 8, `ctx.features.mall`):
  - Flagship on `L.MALL_CELLS` (7..8 × 0..2, merged like PARK/HUB cells in CityGen: no inner streets, block 'none',
    furniture discs over the lot; the Vertigo disc lookup now finds ITS cell, not the first 'none' block). 180 × 84 m,
    yaw 0, main doors at local ±hz (south doors face the hub/spawn). `gen.ts` PURE layouts (mall-local frame: origin =
    ground-floor centre, +Z long axis): `flagshipLayout` / `highwayLayout`, shops / doors / escalators / ramps,
    `deckAt` / `surfaceBelow` / `inSlab` (walkAlive(f, side, k) callback = D03 walkway sections).
  - `shell.ts`: ONE merged shell mesh + shelves + lamps/signs (canvas atlas `atlas.ts`, `atlasCell`) + water, the
    collider boxes (`ColBox`, mall-local, yaw/pitch) and the pane list (`PaneSpec`: fronts, rails, door leaves, bridge
    sides, vault). `cutaway.ts`: shared uniforms `CUT` (capsule cut above uCutY, uStrobe lockdown lamps, uMallTime).
  - `Mall.ts`: movers BatchedMesh (columns, walkway sections, vault bays, shutters, tree, carousel), panes InstancedMesh
    (every pane = D06 `registerPanes` render:false, onBreak → hide/fall), D03 register (cols → walk 0.6 + shell 0.4 →
    col above; bays on the 2 nearest top columns per side 0.25 each), one fixed body, colliders in ctx.tasks (24/step),
    lockdown (shutters: entrance colliders via setHalfExtents/setTranslationWrtParent, hold-on-roof + sparks, tear >
    25 m/s, escape gap → slow-mo), doors slide / burst, fountain geyser, vault wave (paneWave times), falling shards.
  - `props.ts` generic analytic flingables (one BatchedMesh per owner: tables, chairs, carts, mannequins, racks, carousel
    animals, lot cars); `tree.ts` (rod topple, stops on L1/L2 slab edges — the roof is ignored so it smashes the vault —,
    baubles bounce/roll/burst). Wet grip = chained onto T6's `ICE_HOOK.gripAt` (re-chained if thinice re-assigns).
  - Highway malls: `sites.ts` PURE S01 type `mall.highway` (25 km, guarantee 4–11 km, gate = R01-c spur, pad strips;
    imported by siteGates.ts, called in corridors.ts + warmRegion PADS), built by `registerStructureBuilder` (sliced
    `Mall.buildSteps`), lot slab + ~900 lot cars (props) + a 4-floor deck via `parking.addDeckAbs` (new ParkingApi).
  - Shoppers: `Mall.setCrowds` = C04 `npcs.addCrowdArea` rects (walkways per floor, end galleries, food court) within
    450 m (+150), `npcs.scare` at lockdown. Lot-car rams scale the chassis linvel (Props.heavy). Sliced builds add the
    root to the scene in the FIRST slice (an origin shift mid-build would otherwise misplace it).
  - Commands `mall [list|go doors|atrium|roof|deck|nearest|lockdown|tree|vault|carts|reset|info]`, places
    `mall-galleria-*`, `mall-nearest`, context buttons 🚨 LOCKDOWN / 🎄 TREE, god World ▸ Destruction + Galleria,
    spawnable `mall.carts`, Codex T5-N05, state `features.mall`, endpoint `features/T5-N05.md`.
- **T5-N04 Jackpot Strip** (`src/features/strip/`, feature `strip`, slot postVehicle order 9, `ctx.features.strip`):
  - `site.ts` PURE core with NO S01 / spurs import (country.ts imports it): `stripAccept` (dry, 3.6 × 0.9 km footprint
    within ±18 m of a 1.5 % graded plane, NATURAL heights via PAD_STATE.off, clear of home + basins/mines + HIGHWAY
    chords), `stripGuarantee` (flattest legal spot 12–28 km, desert bonus), `rawCandidate` (replicates S01's jitter /
    salt / ring / biome rule), `stripKeepOut(x, z, m)` / `stripKeepOutSeg` = the R01 hook: country junction candidates,
    lattice edges and T-links keep off strips (T5 lines in country.ts). `stripFrameYaw`: the frame's +Z runs DOWNHILL.
  - `gen.ts`: S01 type `place.strip` (priority 18 = first guaranteed place; no S01 `gate`: own spur source
    `g:strip.<key>.n|s`), `frameOf(site)` (memo), `deckY`, `stripPadSegments` (graded strips ya ≠ yb; in
    corridors.ts + warmRegion PADS). Imported by siteGates.ts.
  - `layout.ts` (strip frame), `geo.ts` (SG builder: position/normal/color/aGlow/aWin + ONE facade material with
    classes window/neon/equalizer/gold/water/bulbs/chrome, DoubleSide; `STRIP_U.uGold/uFlicker`), `towers.ts` (8
    silhouettes sliced into bands, each centred on its box: instance matrix = D03 frame), `signs.ts` (vector shapes +
    stroke font, tube prisms), `far.ts` (silhouette + beam + dome).
  - `Strip.ts`: root top-level unrotated; deck mesh rotated child; ONE BatchedMesh (bands, sign frames, extraGeos of the
    parts: turntable, fence ×24, lever); ONE tube InstancedMesh; parentless colliders (deck slab = whole footprint, top
    +0.1 over the deck plane, so the ball / cars never depend on terrain streaming). Near build sliced in ctx.tasks at
    4.2 km, shows at 3.5 km after its prewarm (warmAt gate). Parts (`parts.ts`): Roulette, SlotMachine, Fountain, Show
    (implosion + fireworks Points + rocket Clouds dust), StripTraffic (two knot roads `strip:<key>` looping with MIX_STRIP
    limos / party buses: new traffic kinds + `Road.mix`), StripCrowds (C04 street areas).
  - Context: in a car F / pad X through `ctx.carInteract` (INTERACT/HORN/CAM are all taken in car/foot by other
    actions: registering them = boot error); touch buttons 🎰 SPIN / 🎱 RELEASE. Spawnables `strip.sign`, `strip.ball`
    (`loose.ts`). Commands `strip [list|go …|spin|jackpot|release|implode <t>|fountain|reset [ball]|info]`.
  - Dice Stack = `dice.ts` (5 kinematic → dynamic Rapier cubes, no D03; TowerRt.isDown / collapse hooks used by
    `standing()` and the implosion). Liner ship = Strip.slideShip (D03 writes ignored while it slides; onRestore).
  - Far meshes use W04's far squash (`squashVertex`, `frustumCulled = false`): camera.far is only ~view × 1.15.
  - Sign tubes face −Z: shape x is MIRRORED in signTubes (a viewer there has +X on the left). Reel atlas cells are
    drawn rotated +90° (canvas x = round the drum = screen up on the front face).
  - Strip commands call `ready()`: a pending near build is flushed on the spot (teleport → command right away).

- **T5-N09 Switchback Pass** (pure `src/highway/net/pass.ts` + `passHook.ts`, feature `pass` in `src/features/pass/`, slot postVehicle order 12):
  - Placement per lattice highway edge: `candidate` (seeded `CONFIG.highway.pass.probability` 0.4 + chord ridge ≥ minRidge
    250 over the nodes, memo) → `realCandidate` (its route has a tunnel ≥ 900 m, ≥ 200 m from the ends; routes it) →
    `winner` (no stronger REAL candidate within `spacing` 6 km). Placement config lives in CONFIG.highway.pass (workers
    get that section), the runtime one in CONFIG.features.pass. Probe: `.smoke/r01b/pass.ts` (bundle with build.mjs):
    4 passes within ~30 km of home (nearest ~8.6 km, (7951, −3203)), 13–34 hairpins, cells ~30 ms avg in node.
  - `buildPassGen(e, route)`: col = lowest ridge (max H along the tunnel axis, ±1.5 km lateral, + 0.06·|l|); foot gates
    250 m (else 190/320/140/400) outside each portal, hwHalf + 42 m beside the highway on the col's side; per face
    `planFace`: frame O (70 m + 140·|c·u| past the portal) → C, averaged face profile (5 points across the ladder) running
    max, leg k at height yK0 + V(k + ½) placed where the profile reaches it (spacing ≥ 2r), last half leg ends ~Ll/4 + 40 m
    of road below the col. Corners (hairpin = two 90° corners, tags 1/3) → `fillet()` (straights + arcs, radii clamped)
    → heights by weighted arc length between controls (hairpin arcs weight 0.3 = flattening) → uniform resample ~3 m.
    Rejects: water under the line, any sample within hwHalf + 14 m of an open highway sample (|dy| < 16).
  - Network: edge `g:pass.<id>.a>g:pass.<id>.b` (cls country, forced, `EdgeRef.pass` with bbox), feet = spur gates
    (cls country → spurs join them, traffic runs). net.ts dispatch + allEdgesNearRect 'passes'; route.ts `PASS_HOOK.route`
    (no plan / profile: K_BRIDGE where y − g > 8 m ≥ 30 m runs, else K_ROAD; car park + runaway ramps appended to segs);
    routeHull uses the EdgeRef bbox. netWorker / NetClient kind 'passes' (PASS_CELL 4096, passes keyed by the edge
    chord midpoint's cell), Highways.refresh requests cells within `pass.radius` 9 km and routes pass edges within CR;
    POI `hw-pass-<id>` (name · altitude). chunkBuild: no guard posts on pass routes (chevrons on the hairpins stay).
  - Feature: `Site.ts` (parapets = instanced 2.5 m blocks, 10 m panels = one cuboid collider each (ctx.colliders, tag
    data {pass, panel}), galleries/slabs = one instanced unit-box mesh, nets = one merged mesh rebuilt on release, static
    merged dressing, hut roof + mast own meshes, signs = one canvas atlas per site, barrels instanced), `Rocks.ts`
    (analytic, ≤ 120 moving, settle → cuboid collider when on a road (≤ 40)), `Runaway.ts` (own trucks: kinematic
    crawlers near you, dynamic runaways with a min-combined 0.02 friction box + our tyre model; logs = capsule bodies
    tracked by the budget; mounds), `echo.ts` (synth echoes on the game AudioContext), `PassSystem.ts` (1 Hz scan of
    `passesKnownNear`, sites built sliced within 1.8 km, damage.hit → own hp on panels / pieces / slabs / anchors / hut /
    mast, impact → panel burst > 9 m/s, tumble tracker → chip + slow-mo + `stunt` kind 'switchback' (events.ts + Stunts.ts
    POPUPS hooks), go / goFar (sliced main-thread `passCellGen` search ±37 km → teleport exact)), `playables.ts` (fleet
    defs `passbus` / `passlogger`, specials 'pass.bus' / 'pass.logs', registered in PassSystem.init).
- **T5-N08 Gridlock Gate** (pure `src/highway/net/tollgate.ts` + `tollHook.ts`, feature `tollgate` in `src/features/tollgate/`, slot postVehicle order 11):
  - `tollRoll(edge)` (hash < 0.22, or a TOLL_GUARANTEE trunk edge: east row 0 / north column 0, cells 2–5; never a
    works / mega / sky / causeway / pass edge) → `tollOf(route)` (memo per route): best 680 m (640 guaranteed) run of
    plain dry road, grade ≤ 6 %, curvature R ≥ 450 (everything follows the route by station / lateral, so curves are
    fine), clear of knots (1250) / exits / nodes; pad corners within 40 m of the road (relief), no sea / lake / airport /
    home. Winner = farthest along the OUTBOUND side (out = the side travelling away from home: longest jam).
    Stations: s0 = b0 − 260, booths [b0, b1] (120), s1 = b1 + 260; σ=+1 tapers out over [s0, b0], in over [b1, b1 +
    170] (σ = −1 mirrored). Cross-section: K carriageway lanes keep their lines (1.2 m islands on the lane lines = ETC
    booths), 24 − K fan lanes of 6 m (2 m islands) beyond; `half` ≈ 143 m. The window is computed BEFORE the roadside
    features (`TOLL_HOOK.window` in features.ts occupies [s0 − 60, s1 + 60]: rest stops / megas / kickers keep off;
    worker routes cloned to the main thread recompute the same window). Sign gantries in the window are dropped
    (chunkBuild). Probe `.smoke/r01b/toll.ts` (bundle with build.mjs): 5 gates within 24 km of home (east trunk
    4,0>5,0 at (18973, 1237), 5,0>6,0 at (22532, 948)); the strict spec rule (1.4 km, 2 %, R 2 km) found 0.
    `tollPointAt` (every plaza / pad / jam point) = the banked carriageway out to its paved edge, then blends back to the
    centreline height within 30 m (the pad is levelled at the centreline; a 143 m superelevated plane would float).
  - Hooks (all pure, every thread): `TOLL_HOOK.cuts` (tollHook.ts, set by tollgate.ts) appends two cuts
    `toll:<id>:a|b` to `knotCutsOf` → Highways nav pieces + R04 Lanes pieces (junctions `ktoll:<id>:a|b`; the piece
    between them = ETC at 40 km/h, Lanes.addCutRoute hook); net.ts imports tollgate.ts; corridors.ts →
    `tollCorridorSegments` (level 'road' strips the width of the fan + tower pad); chunkBuild `tollRailGap` (no rails /
    reflectors / verge over [s0, s1]); Highways POI `hw-toll-<id>` 🚧. TrafficSim junction candidates 16 → 32.
  - Feature: `kit.ts` (works vc material for everything; LED material = MeshBasic + `aSym` × instanced `aLed` (0 dark,
    1 arrow, 2 X, 3 CASH, +4 flicker); jam material = standard + `aSlot` (u, −slot, hidden, lane) conveyor creep in the
    vertex shader (see Jam.ts header), paint / size / roof box / wobble / brake + head lights by identity hash; flash
    Points material), `Plaza.ts` (root at the gate centre; merged static mesh; booths / arms / LEDs InstancedMesh; ONE
    unit-box InstancedMesh "canopy" = columns (line·3+row), panel pieces + light strips, LED rods, tower storeys + roof,
    footbridge segments; colliders via ctx.colliders (fan trimesh per 120 m, island + booth cuboids, columns, storeys,
    fallen panels); D01 handles: booths 380, arms 25, columns 900, storeys 2200, footbridge 600; R04 booth roads =
    `addKnotRoad('toll:<id>.<sd>.<q>')` from cut to cut, cash stop = lane.closures toggled by `service()` (10 Hz),
    ETC lanes lift arms for each car), `Jam.ts`, `Receipt.ts`, `TollSystem.ts` (1 Hz scan of `hw.trafficRoutes()`,
    build ≤ 2.6 km, drop > 3.4 km, receipt tracking, gate run, gate crasher, tollrun stunt), `tow.ts` (fleet def
    `gatewrecker`; spawnable `tollgate.tow` delegates to `fleet.spawn`).
  - Canopy rules (own, no D03): a column lost → its line fails → the panels beside it hinge about their other line
    (or drop flat); two neighbouring failed lines → `startFold`: every standing panel drops flat, foldPace 0.25 s apart
    from the start outward, their columns topple; landing = crush R04 cars under the footprint (`crushIndex`), dust,
    shake, slope / lid cuboid colliders. Tower: 3 storeys lost → pancake + rubble pile + footbridge end falls.
  - Jam: dormant slots behind the head (`jamB` = the outbound taper start), spacing 10 m, ≤ jamMax (phones ½);
    promotion within 250 m of you + the head 420 m when you are within 1.2 km (`sim.spawnAt`, crawlT 900,
    F_SCRIPTED); wrecked promoted cars keep their slot empty; R04 lanes get CLOSURES over the dormant stretches (cars
    queue at the jam tail / the window edge, never drive through dormant cars). Tankers: 12 R04 tankers on the outermost
    outbound booth road (first one F_HAZARD), chain via 'explosion' events within chainR → `TrafficSystem.cookOff`.
  - Commands `toll …` (`gate` / `tollgate` are taken by biome-storm / biome-bones), aliases gridlock / tolls; places
    `toll-<id>`, `-tail`, `-tankers`; god World ▸ Traffic / Destruction / Chaos / Roads; target provider; Codex T5-N08;
    state `features.tollgate`; stunt kind 'tollrun' (events.ts + Stunts.ts POPUPS hooks); endpoint `features/T5-N08.md`.
- **T5-N07 Sea Tube** (pure `src/highway/net/seatube.ts` + lattice `tubeRoll`, feature `seatube` in `src/features/seatube/`, slot postVehicle order 10):
  - Placement: `latticeEdge` → an edge dropped by `chordWater` (> maxWaterCrossing) becomes a TUBE edge (same key "i,j>…",
    forced, trunk/branch like the edge would be, `EdgeRef.tube` {id, name, wa, wb}) when `tubeRoll` passes: water
    1.2–9 km, hash < `CONFIG.highway.tube.probability` (0.7: 0.45 gave 2 tubes in 40 km), not near home / the Halcyon
    chord (3 km), both junctions ≥ (baseY − water level − 2)/(1.4·grade) + 120 m from the first / last wet chord sample
    (lakes use the lake level). `tubeStats` counters (probe `.smoke/r01b/tube.ts`, `tube2.ts`): default seed → 3 tubes
    within 40 km, nearest "Puffin Deep" 7,2>7,3 at (27.6 km, −8.6 km), 29 m down.
  - route.ts: plan straight (plan.ts `!d.ref.tube` ×3), `tubeProfile` replaces the profile (min-envelope of targets:
    wet = min(floor − cover, surf − minDepth) ≥ surf − maxDepth, surf − 4 within 260 m of a shore, land = smoothed
    ground; grade 5 %, ends pinned by a 7.5 % cone), `tubeKinds` (K_TUNNEL where wet / below surf + 1.5 / 14 m under
    ground; the covered run around the water contiguous). buildSegments: wet K_TUNNEL rows → 'road' corridor at
    y − 1.2, width + 5 = the TRENCH carved in the sea bed (tunnel segments would RAISE terrain to road + 10).
  - `tubeOf(route)` (WeakMap memo): covered span c0..c1 (= coveredRun, not the kind walk: a hill tunnel can continue
    it, chunkBuild lines that part), wet span, joints (~120 m), gallery = 2 segments (shallowest near the middle),
    vents (one per ventEvery of water ≥ 1.5 km, off the gallery). chunkBuild `tubeLiningRow` skips lining / strips /
    lamps on covered rows (keeps the wall cuboids + road + portals). Highways POI `hw-tube-<id>` 🌊.
  - Shelter: `src/world/shelter.ts` `SHELTER.fn(x, y, z LOCAL)` → 0 sea / 1 dry bore / 2 gallery; hooks in T3
    WaterSystem (inWater) and T7 abyss Underwater (sh 1 = no underwater look, 2 = softened). isDeepWater / surfaceAt
    already answer "road" above a highway (2D).
  - Runtime: `Tube.ts` (root at a rounded ABSOLUTE anchor; instanced segments: bore / gallery frame / 40 glass panes
    (aCrack shader) / lights (instanceColor = power) / fans (aRun spin shader) / signals arrows ↔ crosses; vent islands
    merged + tower InstancedMesh (own fall anim); boards (canvas) over the land portals; colliders per segment via
    ctx.colliders (roof, upper walls, centre wall), vents (cylinder + towers); D01 panes 220 / joints 2800 / towers 1600,
    deaths deferred to update). `Flood.ts` (virtual-pipe 1D column per bore, 30 Hz on the fixed step; inflow
    inflowK·area·√head; door exchange; water mesh CPU-written strip; `route.down` rows → traffic `bridgeChanged`;
    setRouteClosed; dropCars / panic at the fronts; forces (forEachRigidBody every 0.1 s: buoyancy, flow drag, breach
    jet); air blast (front within blastReach of a portal sealed toward it); vent geysers). `Float.ts` (one dynamic
    body, hollow compound, ignores WORLD until 16 m up, 4-corner buoyancy, breach fx + slow-mo; TubeCam watch).
    `Outside.ts` (kelp / fish shader schools / wreck D01 / god-ray blades / whale, shown within 520 m of the gallery).
    `TubeSystem.ts` (1 Hz scan of trafficRoutes, build ≤ 2.4 km / drop 3.4 km (kept while flooding), floated segment
    memory per rec, 🌊 TUBE context, 🌊 FLOOD chip, go / goFar (sliced spiral lattice search ±22 cells)).
  - Commands `tube …` (aliases seatube / tubes), places `tube-<id>-portal|gallery|vent`, targets, god World ▸
    Destruction / Roads (+ toggle CONFIG.highway.tube.on: new areas only, workers keep their copy), Codex T5-N07, state
    `features.seatube`, endpoint `features/T5-N07.md`.
- **Teleport route pre-fill (ASK-T1-mxrc7rbt, Z09-o)**: `highways.early(ax, az, r)` (ABSOLUTE, IHighways optional;
  T1's `ctx.streaming.early` calls it at cover-opaque) fills route.ts's cache for the 256 m corridor cells within r
  (+ CARVE_MARGIN) WITHOUT re-focusing. netWorker `'routes'` {id, rect} routes every highway + country edge meeting
  the rect (highways first, `spurs: false`), posts each `'route'` as done (structured clone, no transfer: the
  worker's cache keeps its arrays for country routes' inline highways) + `'routesDone'`; NetClient `requestRoutes` /
  `routesPending`, stores only when the main cache lacks the key, stale requests dropped after 20 s of silence.
  Main `earlyIter` job (pri −2600, no `seg` → leftArea / rerank leave it): airportGate (1.5 s max) → getCNode per
  country cell (one per step) → `allEdgesNearRect(known)` → routes 'g:' keys (gate sources are main-thread only)
  as `want: false` route jobs (cache only; `wantRoute` upgrades them to register), waits ≤ 2.5 s for the worker,
  then routes whatever is still cold, sliced. Assumes worker routes == main routes for lattice / country keys
  (pure; terrain mods / craters are not sent to the net worker: a fresh route through a crater could differ).

- **T5-N12 Zenith** (`src/features/zenith/`, feature `zenith`, slot postVehicle order 15, `ctx.features.zenith`):
  - Lot: `L.ZENITH_CELLS` (7..8 × 4..5, south of the hub) merged in CityGen like MALL_CELLS (no inner streets, block
    'none', interior 'plaza', furniture discs) + nav POI `zenith`. `gen.ts` PURE: `homeSite()` (axis 6 m W / 2 m N of the
    island centre), Y-plan (LOBE_A 0 / 120 / 240°, `tipR(s)` 46 − 3.5 s, `lobeW`), 8 sections × 127.5 m, 20 modules × 51 m
    + needle = module 20 (DECISION: 21 modules, not 24; floor 5.1 m), `wallR(ang, h)` analytic outline (ledges = section
    tops), `registerZenithSource` (registry only: the system builds the home tower alone; B27 neon cores = follow-up).
  - Render: ONE facade draw for the whole tower: `towerGeometry()` (union outline sampled by angle, 120 pts) with
    `aFac` = (perimeter m, kind, module); `facade.ts` material: `uMod[21]` per-module matrices (standing = sway SHEAR
    piecewise-linear in h, continuous across modules; rigid = falling pose; gone = zero scale), customDepthMaterial with
    the same transform, `addTerrainFar` (fog off: haze + W04 squash, never far-clipped, frustumCulled off), mullions /
    lit offices / broken-panel mask (256 × 256 R8, `breakAt`), LED at night (uLed from uNight; ticker canvas 1024 × 16
    at ~600 m; ⚠ alarm mode; 24 × 24 silhouette). HAZE_PARS already declares `uNight`: never redeclare it.
  - Atrium glass (module 18 frame `atriumG`, transparent) + damper (ball child of root, cables LineSegments, 8 D01
    anchors hp 180). Crown frame `crownG` (module 19): glass-floor InstancedMesh (24 panes, colliders toggled).
  - Physics: one KINEMATIC body per module (21, not the spec's 6 bands: falling modules keep their own pose) with
    cuboids (core cyl, 3 lobes, mast columns, café / crown / ramp planks / parapet / panes); standing = translation at
    10 Hz, rigid = every step. D01 handle per module (hp 2 600, owner = Zenith: our own applies pass sourceRef = Zenith).
  - `Sway.ts` 2-DOF TMD (wind mean ∝ w², gusts near the mode, blast kicks); `Damper.ts` hung → dropping (floors) → out
    (ledge bounces via `wallR`) → rolling (steers down the nearest N-S street, D01 crush ahead) → sinking;
    `Fall.ts` topple (segments: rods on rods, joints break at θ 0.16 / 0.34 / 0.55, release at 62°, free modules land
    flat and stay as walls, needle spears), implode (stack drop, rings of windows); `Elevator.ts` kinematic cab riding
    its module's matrix (stops 0 / 560 / 1 020; `hold` = no auto-return after arrival); `Cradle.ts` playable
    'zenith.cradle' (mode 'cradle', camera written in uiUpdate after the rig).
  - Launch watch + glass floor in `Zenith.watchLaunch`; stunt kind 'zenith' added to core `stunt` union.
  - `sound.ts` ZenSound (snap / crunch / groan / ding); `Zenith.dustRing` uses D02's DustWall structurally
    (`ctx.cityDamage.dust.ring`, not on ICityDamage) with an fx.dust fallback. `Zenith.gates` = barriers across the
    café / top-deck lift openings, enabled unless the cab waits there (Elevator toggles them on change).
  - Follow-ups: `registerZenithSource` towers aren't built (only home: B27 neon cores would need a per-site system);
    storm is our sway model only (env has no gust hook); viaduct at z 200 is not hit by the rolling ball (no D01 there).
  - Commands `zenith [...]`, places `zenith-top|deck|lift|plaza|lake`, targets zenith / supertall / damper / tower
    (≤ 9 km), aim provider (floor 70), spawnable `zenith.ball`, god World ▸ Zenith / Destruction / Weather, Codex
    T5-N12, state `features.zenith`, endpoint `features/T5-N12.md`.

## Gotchas
- Highway `graph` is REPLACED (new object) on compaction: never cache `ctx.highways.graph` or its edge ids across
  frames without checking the object / graphVersion (gasmains resyncs on object change; chaos RoadHits keep the old
  object, still self-consistent).
- Minified stack from a smoke run (e.g. another lane's ASK): the build stays in `%TEMP%/crashgame-smoke-<tag>/assets/
  index-*.js`; slice line:col there to map the frames back to source (how ASK-T4-mxqbfyts was found in minutes).
- S05-b: never import towns/gen from `src/highway/net/*` (towns/gen imports route.ts): use `TOWN_HOOK` (townHook.ts).
  Lanes / Highways / chunkBuild may import towns/gen (main thread). A traffic road key 'h:<route>' may be a GROUP
  (pieces `#k` + town streets): look roads up through `groups`, never `byKey.get('h:…')` alone.
- C05: Herds.ts animal clips: locomotion clips are driven by `ph` (strides), the rest by `clipT` (seconds):
  `clipTime(i)` picks. Live rows: 0..ragCap−1 = ragdoll bodies (row = body index), then 16 get-up blend slots.
  A new species = species.ts entry (+ looks) — the rig, clips, mesh and LOD derive from its numbers.
- Headless logic harness (no browser, cheap): `.smoke/r04h/` (gitignored): `harness.ts` (real city), `pileup.ts`
  (synthetic highway); bundle with rolldown: `node .smoke/r04h/build.mjs ./harness.ts ./out.mjs` (run from that dir,
  entry path must start with `./`). The biome registry now uses `import.meta.glob`: use `.smoke/r01b/build.mjs`
  (same, plus a glob shim plugin); `.smoke/r01b/mega.ts` probes the mega-bridge + a Narrows route. The machine is often heavily loaded: calibrate before trusting ms numbers.
  S02 probes: `.smoke/s02h/` (`probe.ts` airportsNear + all kinds, `probe2.ts` altiports, `alti.ts`, `prof.ts`).
- BatchedMesh needs identical attribute sets (position/normal/color/paintMask, Float32, non-indexed): `sanitize()`.
- RoadEdge got optional `laneOffset` / `laneW` (filled in CityGen.addEdge / makeSegs).
- Lead rule (2026-12-16): build, don't test: typecheck only, land with `--no-smoke`, at most one smoke run per task.
- Shell: backticks inside `node -e "…"` are bash command substitution (it silently ate code twice): use the Edit tool.
- Placement cost was 22 ms/cell before early exits (padStats `maxRange`, coarse 5-point pre-check): keep them.
- Never import gen.ts from terrain/highway sampling code: only `padHook.ts` (import cycles → TDZ in prod bundles).
- R01 import graph: lattice ← gen(airports) ← country ← spurs ← net ← route. Never import country/spurs/net from
  lattice.ts or airports/gen.ts (cycle). Highway junction frames must never depend on country roads.
- Building a country junction costs ~25 terrain samples + dryLand + insideAirportPad (may place an airport cell):
  on the main thread only inside time-sliced jobs (the scan) — never in a synchronous query loop.
- R01-b: terrain workers now run W01's narrows search through the spur gate source (rect ± maxLen ± 1.9 km ≈ 9
  cells, 1.7 ms avg / ≤ 40 ms per shore cell, memoized per worker): the first tile in a new coastal area pays it
  once. If terrain streaming lags at coasts, shrink the gate rect for the narrows source first.
- Never `jobs.sort()` (or reorder) inside a running Highways job: runJobs shifts jobs[0] when it finishes.
- S02 perf: the airport worker bundles three (GeoBuilder) + airportSite + airportGeo: keep those DOM-free; never
  import ChunkBuilder there (airportGeo has its own `mixHex`; islands only via the main-thread `islandFn`). Main
  thread and worker convert vertex colours with three's default ColorManagement (nobody overrides it). Probes:
  `.smoke/s02p/` (`eq.ts` old-vs-new geometry, `gaps.ts` slice gaps, `prof.ts` step timings).
- ctx.tasks runs a sliced job at most ONCE per frame: do your own inner loop with a time check inside the slice.
- R01-c: worker / main-thread site agreement needs the SAME registered StructureTypes everywhere: siteGates.ts
  side-imports wonders/gen; a new feature registering types elsewhere must be imported there too (or W05's glob
  registry). `drive road vista` computes a gate cell on the main thread (behind the fade) with the same rule.

- S07: Wonders.init warms `sitesInRect` over ALL types (no filter): chain types settle ±40 km at boot too (accept's
  road-chord check builds country nodes: keep `clearOfRoads` LAST in acceptSite). Never pass a module temp vector as a
  D01 apply position if any onHit / ignite path can touch it (Chain.ts has dedicated `bpos/evPos/hitN/animPos`).
- S07: a new layout must keep its ignition graph connected: run `.smoke/s07/graph.ts` (reach = all nodes from the
  best start), towers / canopies have igniteR 0 (they only receive).
- S07-b: anything drawn beyond 0.6 × camera.far must use the W04 squash (camera.far is only ~1.8–4.3 km on the
  ground) or it is clipped / covered by the squashed terrain; BatchedMesh colours: call setColorAt once at init so
  the USE_BATCHING_COLOR program is the one warmed. Python edits on Windows: open(..., newline='') or files turn CRLF.

- S08: mark a falling span's rows down BEFORE D03's first ground sample (Toppler caches the ground lazily per box):
  BridgeSystem.onFall hides the members at once, else the span "lands" on its own phantom deck.
- S08 dams: the world near the start is lowland: test site rules with a node probe first (`.smoke/r01b/dams.ts`,
  bundle with `node build.mjs ./dams.ts ./dams.mjs`): the spec's 120 m drop found 0 dams within 40 km.
- S08: never call D03 (`breakSegment`) from inside a `write` callback (its pending array is mid-processing): queue it
  (BridgeSystem.propagate) and flush in update.

- S03: D03 segment frames already carry the quat you registered (no extra yaw in `write`); D03 never writes at
  register (a write = something changed → Farm switches to full detail). Shift your own LOCAL caches (silo tops, crown).
- S03: corridorsInRect runs in every terrain worker per tile: keep farm settle memoized + its S01 / airport queries
  bounded; the main thread must never settle a farm cell synchronously (height fallback → cachedOnly).

- G07 (T2's protocol, KEEP through refactors): `World.setSuspended` + update early return, `Highways.setSuspended`
  (+ `suspended` early return in update; the task is only created in update), AirportSystem.update's unload-all
  block (keeps `flownSite`, visible at its Earth spot while flat: harmless 30 km off), and the methods FlatWorld's
  QueryOverride shadows PER INSTANCE (world: groundHeightAt groundHeightNear surfaceAt findRespawn isDeepWater
  oceanDistance isOnHighway districtAt · highways: roadHeightAt isOnHighway inTunnel restStopAt findRespawn isReady):
  never rename them or call them through a cached bound reference. Any new streamer (C05 herds, S05 towns…) hides on
  `earthHidden(ctx)`. City-bound systems (props, towers, NPCs) are not hidden (the floor is 30.7 km south; T2's call).
  Known gap: D01 / D03 handles of hidden chain sites / bridges still take blasts set off at their exact Earth spot.

- S05: a town layout depends on its edge's ROUTE: workers (pads) and the main thread (build) must route identically
  (they do: same pure code). Never let `townsInRect(…, cachedOnly = false)` run on the main thread outside the sliced
  scan / commands (kept verdicts build country junctions). `layoutTown` memo is an LRU of 64: keep your own reference.
- S05: D02 lot ids must be globally unique (D02 matches colliders by tag id): towns allocate from 7 000 000 up.

- Python edits on Windows: ALWAYS `open(p, encoding='utf-8', newline='')` for read AND write: the default cp1252
  write of a non-ASCII replacement truncated a file to 0 bytes mid-write (S10 lost Carousel.ts once).

- S11: D01 apply positions must be dedicated vectors (`_apP / _arcP` in PowerSystem): `damage.hit` listeners (ours
  included) run nested and stage turbines with the shared temps. A pylon / turbine hidden by us is a scatter broken
  key: `newGeneration()` (reality wave) clears it; `damage.restored` (full) restores the scatter itself.

## Decisions
- S12: pad = 620 × 980 m rectangle (not the spec's 1.4 km square: never clears the country lattice); rollout at T+100
  (not T+150) so the rocket stands on the pad 80 s (venting from T-72, not T-120) within the 240 s period; stage-2
  torch = own kinematic arc + skid on every quality (no dynamic body: no tunnelling at 200 m/s); desert relief near
  the start is 200–500 m per km, so lattice sites are rare and the guaranteed one may sit in farmland.
- Positions are absolute Float64 everywhere in traffic; render/physics subtract `origin.offset` → no originShift code.
- Pileup setup forces fog sight 70 m + slow reactions for 90 s (the weather itself fades in slowly).
- Long rigid trucks (> 9.5 m) never turn into slow city streets (buses may).
- S02: airport ids = lattice cell "i_j" (`home` for the start airport); places `airport-<id>` / `-rwy`.
- S02: no remote statics at `home` (the plane system parks its own planes there, incl. P01 jets on the new stands).
- S02: the terrain sits PAD_SINK 0.3 m under the airport ground meshes; the site slab collider is at the elevation.
- S02-b: placement moved to a worker although control/perf has no frame-time traces of it (only calls/tris/bodies):
  3–15 ms per cell on desktop ≈ 3× on phones, and a jet crosses a cell every 13 s. Same pure code + seed + config
  snapshot as the terrain workers → identical sites; sync callers (nearest, resolve, list) still place on demand.
- S02-b: our own fade around P01's startAt (not its `opts.fade`): the pose must be computed at full black.

- S03: fences are the farm's own instanced panels, not `props.addPlacements` (the props store is a fixed CSR of city
  data; a dynamic store would be a risky rewrite). Farms are not S01 types (own lattice, same site shape), no R01 spur
  (a corridor dirt track to the nearest country chord instead).

- S05: towns live on country roads only (highways have barriers / medians); the road is the main street, cross streets
  are decals on the levelled pad (terrain collider), not in the nav graph. Parked cars are our own bodies (not R04
  sim cars). Terrain pads are 'road' corridors (gravel look): the town ground mesh dresses sidewalks / lawns / squares.

- S06: Geo.boxR yaw = THREE yaw (local +X → (cos, −sin)): a ring wall block at angle a uses yaw a (not a + π/2).
- S06: FleetVehicle cruise AI reads public `heading` / `speed` every fixed step: negative speed reverses.

- S10: wheel roll + mascots are my own kinematic models (not Rapier dynamics / spring joints as the spec said): a far
  wheel has no ground colliders and town buildings would stop a dynamic disc dead; tethers as joints fight the
  physics budget's freezer. Both still have kinematic colliders (cars get shoved, planes crash into them).

## Follow-ups
- INVENT (2026-12-17): specs T5-N10 Cascade (stacked hillside towns, slider avalanche, floating houses), T5-N11 Ladderlock
  (lock flight domino burst, aqueduct over a highway, rolling boat-lift Wheel), T5-N12 Zenith (Lake City 1.2 km supertall:
  sway + damper ball, bending topple, LED facade) queued. Zenith name avoids the Towers.ts "Spire" names.
- T5-N07 left (one smoke boot only, clean; never seen in a browser): tune by eye the flood numbers (inflowK 12,
  flowMax, lightsDie 0.15), glass crack shader, fish loops, god-ray strength, whale path height, kelp density, island
  scale, board height (12.2 m over the portal), float buoyancy / roll torque. Decisions: tube edges keep the plain lattice
  key (not `g:tube.…`: junction frames, traffic and nav just work); retaining walls / portal building / height gantry
  / lay-by not built (terrain cut slopes + R01's art-deco facade + our name board); no neighbour sag (they flood); no
  walkable cross-passages; no far "pale ribbon"; draws near the gallery ~15 (spec ≤ 10): merge islands+towers or cull
  the outside group harder if T1 flags it; narrows crossings not checked against tubes (rare overlap).
- T5-N08 left (one smoke boot only, clean after the fixes; never seen in a browser: user rule): tune by eye the
  canopy wave (roofH), panel hinge angles, LED size / height (LED_Y 7.4), booth / arm scale, jam paint + creep
  (jamCycle / jamWave / jamSpacing), receipt CSS on phones. Decisions: canopy / tower / footbridge use our own fall
  logic (no D03); booth glass = `glass.shardBurst` + fx shards (no D06 panes); no painted lane numbers / chevron
  hatching (dashed dividers + rumble strips + stop lines only); jam clamped to its edge (often < 4 km); dormant cars
  have no caravans (a conveyor slot is 10 m); people = one C04 'street' polygon on the shoulder near you (no
  'between the lanes' people, no dog); horns = `traffic.honk` events while you pass; tow truck = fleet def.
- T5-N09 left (one smoke boot only, clean; never seen in a browser: user rule): tune by eye the ladder look (leg
  spacing / ledge share 8–30 % drawn as chunkBuild bridges + our stone buttresses), parapet side choice at hairpin
  entries, gallery roof roll sign, sign board orientation, truck model + tyre-model numbers (CONFIG.features.pass grip,
  runawayBrake), rock bounce numbers (Rocks.ts rest/fr). Decisions: pass edge = class country + `EdgeRef.pass` (not a
  new EdgeClass); the feet join the network through spur gates to the nearest junction (no at-grade join onto the
  highway carriageway at the portal); parapets / galleries / anchors / slabs / hut / mast use our own hp on
  `damage.hit` (no per-panel D01 registration, no D03 for galleries); playables are fleet defs `fleet.passbus` /
  `fleet.passlogger` (not `pass.bus`); placement probability lives in CONFIG.highway.pass (workers), the god toggle only
  hides passes on the main thread (terrain carving stays until reload); no wingsuit hint at the col kicker; the B19
  wall / wonder 300 m exclusion is not checked (airport pads and home are).
- T5-N04: D07 detonators not wired (the implosion breaks bands 0–2 itself); fireworks are our own Points; strip roads
  are not in nav A* (knot-road traffic only); the fountain pushes cars, not the walker; never visually verified (no
  smoke run reached a strip): first visit, check sign text / reel symbols orientation, the deck vs terrain pad height.
- T5-N05 left (one smoke boot only, user rule): tune by eye (pane tint/opacity, shafts, strobe, door slide, tree fall
  speed, prop fling numbers in CONFIG.features.mall); flagship is 180 × 84 m (spec 240 × 140: the merged 2 × 3 cells
  are 129 × 199 m); highway mall builds are 5 coarse slices (buildShell is one ~10–20 ms step); props are analytic only
  (no Rapier promotion ≤ 30 / carts ≤ 20); no C08 mannequin ragdolls (shoppers on walkways stay up when a section
  falls); outer shell walls
  are not D02 breakable panels; shop shutters have no colliders (entrances do); escalator steps don't move; the
  camera relies on its Occluder raycast + the cutaway (no rig ceiling clamp); lot cars don't slow the player's car.
- T5-N06 left: tune by eye (pier heights, ramp grade, the gap assist numbers in CONFIG.features.works, cycle look). Untested
  in a browser (user rule).
- T5-N02 left (untested in a browser beyond one smoke boot that found the aState bug: user rule): tune the catapult /
  aim assist (`PARKING.jump`), slide friction and promotion by eye; the ramp grade is 3.6 % (spec said 7 %: two turns per
  3 floors at r 22 can't be steeper); the street ramp foot and lane are not joined to the nav / traffic graph (R04 cars
  don't enter); the helipad is paint only (P05 could register it as a heli stand); the walker rides the platform by
  contact only (not verified); D02 facades on the kiosks not wired (D06 glass only); town decks have no D06 glass and
  no far LOD; Vertigo ≈ 70k structure tris + cars (spec 70k total); `perf.prewarm 'parking'` not emitted (materials
  are warmed at init).
- T5-N03 left (untested in a browser: user rule): crane / box knobs are live in ?debug (`crane.K/lean/contactDamp`,
  `ramShare/ramMax`, `burstSpeed`) but were set by reasoning, not by eye; far yard = 1 draw per port; the yard is
  rebuilt fresh on reload (only fallen cranes are remembered); `perf.prewarm 'ports'` has no onPrewarm handler; port
  convoy trucks pop in on the spur (not fed from the main road); highway planning only avoids pads on edges > 500 m
  (the DP); a tipped RTG far from the player (no colliders) can't tip (by design).

- Y09 left (untested in a browser beyond one smoke boot: user rule): tune glass alpha / rib look / far ribbon width by
  eye; no R01 spur road to the stations (drive cross-country to the lift); lines are straight (spec allowed gentle
  curves); escaped pods are analytic + a kinematic shove capsule (spec: dynamic CCD body near the player); pods stop
  only at the end stations (intermediate halls are pass-through + pressure doors); tunnels have no terrain carving
  (the tube just enters the hill at a portal ring); pylons use the natural ground (airport / town pads can leave a
  foot floating or buried); F11 could voice `hyperloop.*` events; foot-mode boarding is not hooked (car F only).
- Y07 left (untested in a browser: user rule): tune haze β / limb thickness / orbital lighting by eye; C07's thin air
  is a 0.02 floor above 15 km (terminal ≈ 370 m/s, spec says ≈ 540): T8 could use `spacejump/air.ts airRatio`; the
  env cloud layer, precip and distant scenery stay flat up there; the orbital texture has no night lights; the pad
  warp steals gear (D-pad ↑) only while warpable; the jet's spawn pose relies on P01 keeping a body rotation set right
  after spawnAir.
- Y03 left (untested in a browser: user rule): tune heave push / dust sizes / shake by eye; riding on top relies on
  the kinematic contact only (no carry of the walker / hero, no log-roller counter-spin); no U02 map polyline API, so
  the dashed preview is world-only (+ a 🪨 live mark); `cars` in `boulder status` counts traffic blast hits (repeats);
  boulder splitting / avalanches (E05) out of scope; far from the player each step costs 10 analytic height samples.
- S12 left (untested in a browser: user rule): tune plume / cloud sizes, debris speeds and the torch skid by eye; the
  tower sections are axis-aligned (D03 column frames) while arms follow the site yaw; the countdown board has no live
  screen; T1 may want to fold `CommandTarget.track` into a formal `registerMovingTarget` (ships, sky traffic).
- S11 left (untested in a browser: user rule): tune blade launch (bladeBoost / bladeOut / bladeUp) and pylon hp by
  eye; scatter turbines only break through the scatter's own toughness rules (impact ≥ impactSpeed × 7) besides the
  rotor clip; dominoes stop where scatter chunks aren't loaded (~structureRadius); far wind farms have no LOD (≤ 5.2 km
  view, 2 draws); the offshore monopile vanishes with its tower; U02 ⚡ map pins come from the places provider only.
- S09 left: untested in a browser (user rule): tune hangar fold / tower topple / mushroom / SAM salvo rates by eye;
  the fence has no colliders (slow cars pass through); turrets don't pitch; far silhouette doesn't show damage.
- Causeways (untested in a browser: user rule): the humpback is a crest, not a jump (no kicker); a real rock-fill
  embankment (terrain raised under the road) would need a terrain hook; terrain workers now evaluate island cells
  within ~5.3 km of every corridor rect (memoized per worker): if coastal tiles lag, shrink `cellRange`'s reach.
- S06: derby cars could start battered (pre-dents via the V05 destructible); race timing / leaderboard; the racers
  ignore the player when you are airborne > 6 m; track Armco = ~180 cuboid colliders within ~1 km (could be merged
  into a few trimesh colliders).
- S07: S05 towns call `ctx.features.chain.addGasStation(key, spec)`; S03 silos / S09 ammo dumps / S12 tank farm reuse
  CHAIN_KINDS + a layout (+ `fuelDump`-style builder); D08 pipelines could start races into sites; D05 fire spread
  could ignite nodes (kind 'fire' hits already do, at 4 % hp). S07-b: when F10 lands, check its `fx.plume` signature
  against plumes.ts `PlumeFx` and drop the own columns + fire glows (keep beacons / flashes); remote fireworks could
  launch real shells from afar (Shells needs an ABSOLUTE launch point without a ChainNode).
- R02 left: transitions are colour blends toward the junction style (the pattern / barrier switch AT the junction;
  a road crossing a biome border mid-edge keeps its midpoint style); `lanes` override is data only (lattice lane counts
  drive junction geometry, traffic, nav); `emissive` only scales neon; style `shoulder: 'glow'` not drawn; ice roads
  don't get env wetness/snow patches (styled material); chain sway is visual (car rides the fixed physics deck); the
  crystal arch bursts when D03 drops the span (no delayed crack-then-burst); D06 glass pool not used (glassBreak fx).
  Neon traffic could get coloured night beams.
- C05: murmurations could roost in trees at night (terrain scatter query); traffic (R04) cars don't hit animals yet;
  B07 `herdZonesInRect` / migration `path` columns are supported by addHerd but nobody calls them; quad ragdolls are
  local (TODO(C03)); F11 could take over voices.ts. Animals have no colliders (sweeps only). Asked T2 (2026-12-16) for
  a "Cow stampede" Try-this preset. Night roost of murmurations not built (the ground-flock disc at a tree top would
  look flat: needs per-tree sub-flocks).
- R04: switch to V01 fleet batches/spawn, D01 registration, F11 honk audio (listen to `traffic.honk`), C08 drivers
  bailing out, V03 semis for "drive against the flow"; country roads use MIX_HIGHWAY (semis on lanes 3.4 m wide).
- W05 landing: if `sitesInRect` / `structureType(s)` move out of `src/features/structures/lattice.ts`, repoint the
  imports in siteGates.ts + roads/index.ts; drop the wonders/gen side import once W05's registry globs gen.ts;
  landmark types get spurs only if they declare `gate`. R02 renders `EdgeRoute.style`. S08: mega-bridges for big noise
  seas (needs a local search per sea), O01 shipping lanes under the sky decks.
- S08 left: cut cables don't whip (no verlet ropes: they fall rigidly with their tower); the tower beacon (flash
  GeoBuf, untagged) stays in the air when a tower falls; the 0.3 s outward unzip of a suspension deck (D03 drops the
  span in one solve); SH05 ramming piers / shipping-lane clearance; quality-low kinematic-only spans. Bridges are
  destructible only where chunks are built (~950 m). Gantry sign panels are not tagged. Dams: the flood doesn't change
  `waterInfo` (cars are shoved, not floated); the reservoir plane is not water for physics; dams > 6 km are not drawn
  (no far LOD); one flood at a time.
- S02: O02/B16 call `registerAirportSource`; S09 builds on kind `military`; P05
  parks a heli on `heli` stands / `helipads`; W05 airport tier + `padsInRect` replace the lattice and the height
  hook; U02's `registerMapAction` (slice B) replaces the MapScreen "Take off here" hook; G12 wonder cards can reuse
  `ctx.airports.takeOff`. Far silhouettes at night could blink beacons (one more instanced draw).
- S03: D05 (T6): `ctx.fire.ignite` is
  used duck-typed by the silo field ring; `fieldFuelAt` / `farms.fieldFuelAt` is the fuel data. V04 (T6): spawnables
  `fleet.tractor` / `fleet.combine` are picked up automatically.
- S04 showrooms in towns (ASK from T6, done BY T6 in S04-b): `TownSystem.build` calls `ctx.showrooms?.claimTown?.(L)`
  (T6 hook) → those lots get `drawn = 0` (no pool box / kit / label / D02 / collider); S04 builds the hall on `towns.loaded`
  and removes it on `towns.unloaded`. Anything new that iterates town lots must honour `t.drawn[i]`.
- S05: W05 `sitesInRect` overlap check (a town may touch a site's yard); D02 'wood' for alpine / stilt houses only.
- R05 left (untested in a browser: user rule): tune loop / corkscrew assists and the aim assist by feel; parks use one
  shared look (no R02 per-biome surfaces); aimed run-ups are not joined to the network by a spur (they start on the
  ground, often near a road; `ramp aimed` / places drop you on them); B16 titan canopies are not targets yet (only
  W05 landmarks + S01 wonders, aim point = site base); no ramp-crossing-road check for TOWNS / airports beyond
  chords; no stunt-park step-up into a lake; quality low skips only the charge FX (parks build within 1 km).
  S05-b: T4's neon laser fences (biome-neon/fences.ts) run along every highway-graph edge in the realm incl. a neon
  town's main street pieces / cross streets (pre-existing on the main street); the cross-street T-junctions have no
  painted stop line; left turns at town junctions don't yield to oncoming main-street cars (the sim has no
  crossing-path conflicts); gantry town panels need the towns scan first (cold start: blank).
- R04 phone caps (ASK-T1-mxqpad8u, Z07): `TrafficSystem.applyQuality` multiplies cars / kinematic / physical / near by
  `CONFIG.quality.mobileScale.crowd` (0.5) when `ctx.quality.isMobile` (mins 40/4/4/16), re-run on `qualityChanged`;
  `sys.caps` → `fstate traffic` / `gca.json().features.traffic.caps`. Not mapped onto `quality.current.trafficCap`
  (different meaning: R04 cars are mostly instanced silhouettes, not bodies).

- **Z08 leak guard (ASK-T1-mxqr8ewd)**: `leakWatch.track/released` (core/leakWatch, no-op without ?debug/?leak) on
  every big despawnable T5 object: `traffic.car` (physics slot; pooled slots stay "in use", released only when the
  budget drops one for good / dispose), `airports.site|siteMesh|apron|stand|plane`, `towns.town`, `farms.farm`,
  `bases.base`, `arenas.<kind>`, `chain.site`, `bridges.chunk` (ChunkUser), `police.roadblock`, `police.scene`.
  New despawnable things: add the same pair. Check: `cleanup` then `mem alive`.
- **Z07-b phone tris (ASK-T1-mxqq4s1m, city-drive downtown: world 113–129k, airports 23 draws / 58k)**:
  - World: the city highway ring (34k tris, 2 city-wide meshes always drawn) is now 2 `BatchedMesh`es of 128 m cells
    (`GeoBuilder.splitCells`, `World.cellBatch`): per-cell frustum culling on every tier + phones hide cells beyond
    max(420, viewDistance × 1.7) at street level (`cullHighway`, re-culled per 24 m / radius change). The ground
    streaming's hysteresis ring (r+1) stays LOADED but HIDDEN (`gHidden`, `setVisibleAt`) and the LOD layer draws it
    (was up to 24 extra detail chunks after a teleport). Phones: `BuildingRenderer.trimDist` 150 m (tiny style-4 trims
    < 3 m beyond it skipped at rebuild), tank cylinders 7 segments. Offline estimate downtown on a phone: ~40–55k.
    Tried and reverted: an open-bottom building box (raised trims / awnings would show holes from below).
  - Airports: `AIRPORTS.mobileRenderRadius` 8 km / `mobileMaxRendered` 2 (2 calls each), FarPlanes only within
    `mobileFarPlanesRadius` 4 km (toggled in `plan()` with 500 m hysteresis; `showFar` guards), `mobileDetailDist` 900.
  - Measuring without a browser: a vite `createServer({ server: { middlewareMode: true } })` + `ssrLoadModule` script
    can run `generateCity` / `ChunkBuilder` / `buildHighwayMeshes` in node to count triangles (no DOM needed).
- S10 left (untested in a browser: user rule): tune coaster bank / rider seat offsets / wheel roll feel / mascot float
  heights by eye; D03 column frames may not carry the site yaw (drop-tower sections could twist on the fall); park
  placement ignores real town positions (country road proxy); no far LOD (parks pop in at 3.8 km); riders on the drop
  tower are painted boxes; ride cam on foot not wired (car F only).
- **S12 placement constraint (ASK-T3-mxqtk81x, B05)**: `place.rocket` biomes MUST include 'desert' (B05 def lists
  `desert.launchSite` weight 3) + 'saltflats' (B11). Already written: `src/features/rocket/siteFilter.ts`
  `launchSiteClear(ax, az, seed, padR)` (pure, ABSOLUTE, alloc-free) rejects pads within basin.a + 600 m (+ padR) of a
  salt-basin centre or 1.2 km (+ padR) of a mine centre (T3's `basinsNear` / `minesNear`). S12's gen.ts calls it for
  every candidate (incl. the guaranteed ≤ 25 km slot). T3 B05-b registers R01 spur gates `g:salt.<basinId>.a|b` (FYI).
- **ASK-T4 B19 wall-gate roads**: `src/highway/net/wallGates.ts` (imported by net.ts in every thread) registers each
  seeded wall gate (not breach, B19 dominant at the PANEL centre = live module's `isMega` test, memoized) as two
  'country' spur gates at the SAME point (`g:wall.<f>_<k>_<p>.a|b`, dirs ∓ face normal): nav merges them → through
  route. New optional `SpurGate.lin` (straight flat lead, here 130 m = tunnel half + 70) and `SpurGate.front` (min
  cosine to the target junction, here 0.4: no access road doubling back through the wall). Road y = H at panel centre
  (= live gate floor `yc`). Off switch `CONFIG.highway.spur.wallGates`. Untested in a browser (user rule): check the
  deck vs the gate floor / lintel and that the carve doesn't dig under the wall boxes.
- **Z08-f (ASK-T1-mxqu6hec)**: towns / farms / arenas / bridges / chain / dams no longer wrap `commands.findTarget` /
  `towers.aimAt`: module-level `registerTargetProvider` + `registerAimProvider` (registry aim runs AFTER the towers now).
  chain (`watch chain`) and dams (`watch flood`) keep a ONE-time `exec` wrap (flag-guarded in uiUpdate, no per-frame
  alloc). Never wrap anything per frame again. Caches: lattice maps capped at 2500 each and checked on EVERY insert
  (was only when nodeCache passed 12000: the edge maps just grew during a flight); country maps 1500, also checked on
  every insert. Bridges: `unload` frees cu.runs / cables / bc.meshes / cols, `dropSection` points `s.cu` at an empty
  `DEAD_CU` (D01 `cands` scratch slots keep stale handles → D03 structure → onFall closure → sec: asked T6 to clear
  them); onFall / onLand are behind `sec.alive`. Checked bounded (no change): Highways RouteRec (unregister > 1.7×
  radius), route jobs (`leftArea`), graph (compaction), chunk `cols` (freed on unload), Lanes grid (follows the
  registered routes). Not re-measured (user rule: no test loops): `node scripts/perf/leak.mjs --mode flight --minutes 10`.
- ASK-T7 (2026-12-17) C05 loose animals: `ctx.features.animals.spawnLoose(kind, pos LOCAL feet, vel, {owner, seed})` → herd id
  (herd of 1, `Herd.loose` until it lands: `landLoose` re-centres cx/cz in standUp / tumble landing / standAll; the
  ground grid doesn't chase it while falling, gridAt falls back to direct samples). `herdPos(id, out)` follows it.
  Command `animals rain <species> [n] [high H] [here|ahead D|at …]`. T7 switches Cargo.ts dropCow (TODO(C05)) itself.
- **ASK-T4 B21 table-furniture avoidance**: `src/highway/net/tableObstacles.ts` (PURE): per 6 km roomsets cell,
  same acceptance as the live module (`furniture.ts accept`: table + 8 points on a 2.7 km ring pure B21), gated by one
  biome sample at the cell centre (B21-dominant) before `roomSet()`; discs = 4 legs (r 57) + floor groups (!onTable,
  not 'table'). `tableObstaclesInRect` (plan.ts: DP cost 4000 inside r + TABLE_CLEAR 45 inflated by half a station,
  lateral step widened up to 32 (minor) / 44 m so a 420 m clock can be passed, scale loop prefers a CLEAR fairing
  scale over the design radius) and `nearTableObstacle` (lattice/country junction candidates, pads 265 / 205 m; town
  `addLot`). Off switch `CONFIG.highway.tableAvoid`. Rugs ignored. Untested in a browser (user rule). If a B21 node
  loses all 25 candidates it simply disappears (rescue edges), like a water node.
- **Z09 highways.prioritize (ASK-T1-mxqy4s09)**: `Highways.prioritize(ax, az, radius)` (ABSOLUTE, called once per
  teleport by `ctx.streaming.prepare`): focus jumps to the arrival and `refresh()` runs at once (> 1.5 km → leftArea
  drops the old scans / out-of-reach routes; far chunks unload), `rerank()`: route jobs passing within radius + 600 m
  → pri -2500 (after nothing but the netscan's own queueing), chunk jobs under the arrival -2200, their phys -2100,
  stale chunk jobs (state ≠ queued) dropped, cscan capped at radius + 600. Pin radius `pinR` = clamp(radius, 120,
  `CONFIG.highway.rush.pinRadius` 220) for `rush.seconds` (3); refresh every 0.1 s while rushing; slice
  `rush.budgetMs` (9) while the cover is up. `setFocus` ignores positions > 1.5 km from the arrival until the player
  shows up there once (no bounce back before placement). Jobs carry `c` (their ChunkRec). debugStats: prioritized,
  rushLeft, pinR. Not measured (user rule): `node scripts/perf/teleport-timing.mjs` would show it.
- **Z09-d corridorsInRect first touch (ASK-T1-mxr194iy)**: genbench 0.6–1.75 s → 0.21–0.39 s per cold region,
  output identical (every change checked bit-for-bit in node against the slow path / the old code). Where it went
  (CPU profile, home warm): airport-cell placement 45 % (clearOfHighways), structure-site gate cells 33 %, routes 34 %
  (nested). Changes, all EXACT:
  - `plan.ts planHull(d, margin, out)` = conservative bbox of the final route from the Dubins base + lead-ins (shared
    `planBase`) + MH × the DP's exact step (`dpStep`, shared with planGen: incl. B21 table widening) × 1.35 (real
    routes use ≤ ~0.9×). `route.ts routeHull(key)` (memo, margin 320 for formations / rest stops / parks) +
    `routeMayMeet(key, rect)` (cached bbox, else hull): corridorsInRect skips edges that can't reach the rect;
    `highwaysAround` boxes to the country edge's own hull (+100) ∩ the old chord box.
  - `lattice.ts edgesNearRectWhere(rect, reach, test, first)` = edgesNearRect().filter(test) with the test BEFORE
    presence (rescue rule = 2nd ring of junctions); slow fallback when j0 ≤ 1 / city specials / a mega-bridge near.
    Used by airports `clearOfHighways` and country `hwChords` (buildCNode: chord within clr + lowSearch·√2 of x0;
    latticeEdgeC: first hit).
  - `siteGates.ts`: gated types only (`sitesInRect` `types`), grouped by their own gate reach (wonders 8.3 km vs
    arenas ~300 m: one global pad placed every arena / chain site of a 23 km box); workers (`known` false) query
    the box directly (`gatesInBox`, sorted like the cell walk, gateOfSite memo) instead of whole 4 km cells.
  - airports `insideAirportPad`: neighbour cells whose central [0.1, 0.9] box is > PAD_DIAG + margin away are not
    placed (site centres always lie there).
  - Left: ~75 % of what remains is raw terrain sampling (H / rawHeight / sampleBiome, T1/T3 code) for junctions,
    T-links (teeLinks scans every country cell within teeReach) and the routes that do meet the rect. Bench scripts:
    `.smoke/t5bench/` (run.mjs per-class detail, `MODE=plain`; ana2/ana3 = cpuprofile breakdowns; g.mjs = ENTRY env).
- **ASK-T2 size ray hooks (T2-N10, 2026-12-17)**: `registerScalable` for city props / parked cars
  (`src/world/props/scalable.ts`, id 'props', order 40) and R04 traffic (`src/features/traffic/scalable.ts`, id
  'traffic', order 35). Props: `F.SIZED` (64) + `store.scale[i]` (absolute; `store.baseScale(i)` from the base matrix),
  `PropPhysics.shapeAt(rec, f)` (colliders + offsets × f = scale/base, mass × f^2.2; `rec.colF`), applied on
  `activate` when SIZED, back to ×1 on `release`; `settleItem` keeps SIZED items MOVED (render uses scale only for
  moved items); `restoreItem` (respawn / resetAll) resets the scale. Props API: `sizeItemOf / itemScale /
  setItemScale / itemBody / itemLabel / itemAlive`. Traffic: `sim.scale` (reset in spawn), `setKind` → halfL × scale
  (lane gaps), `TrafficPhysics.shape()` × scale (every acquire: pooled shape is per car), `resize(i)` /
  `bodyOfCar(i)`, render multiplies the rotation basis by scale (near / far / glow / beams). Frozen wrecks lose the
  body → the ray lets go (scale kept: it comes back sized). Untested in a browser (user rule).
- T5-N01 left (untested in a browser: user rule): tune ramp splay / Bézier k / levels by eye at Seaview (the clearance
  check only bumps levels, it never re-plans a crossing in plan); ramps attach at grade beside the shoulder (a cut slope
  there buries the start); no R05 stunts API to register the Ramp to Nowhere as a kicker (own assist instead); falling
  pier stand-ins use D03's fat pier box; knots beyond 7.4 km (routeRadius) have no silhouette; the airport-pad check
  for knot footprints is skipped (airports keep 320 m off node lines); lamps are geometry (no pooled real lights).
- **FR-0010 `wait loaded`** (`src/features/loaded/`): the agent queue holds behind a gate entry (`Queued.gate`, Agent.ts; what follows shifts
  by dt like behind a teleport) until `LoadedSystem.missing()` is empty for 1 game s / 8 frames; `loaded` = the same check once. Every
  streamer answers a small `loading` hook: `Terrain.loading(out)` (pool jobs per type, uploads, scatter builds, ring, giants, arches),
  `Highways.loading(r)`, `StructureStreamer.loading(r, out)` (scan cells that can hold a site IN VIEW only; the 72 km warm scan
  doesn't count), `World.chunksLeft`, `FarTowns.loading`, `tasks.pendingOwners` (priority ≥ 0: place lists run at -1). New streamer that
  is not in ctx.tasks: `registerLoadSource({ what, left(ctx, r) })`. While it holds, `ctx.tasks.run()` is repeated for 45 ms per film frame
  (12 live): that is what makes it fast, the usual 2 ms slice at film pace took 32 s for a launch site. `must: false` kinds (feature
  tasks, giants) stop holding after 60 s and are named in the reply. One smoke run (99 % CPU, 0.8 GB free): held
  preroll steps exact (90 played, 50 held, 40 asked), ring rebuilt after `eruption raise` (builds 2 → 3), counts fall steadily, but all three
  waits hit their 45–60 s max, so a "ready in …" reply has NOT been seen in a browser yet: check it first if a take reports a timeout. Recorder v6: held preroll steps don't count (`holds` / `held` /
  `heldFrames`, spare sound frames in `Audio.filmAudioHold`).
- **Horizon ring vs modifiers** (FR-0010): `HorizonRing.changed()` + `modsTouchRing` (gen/mods.ts): modifiers ≥ 150 m wide and ≥ 20 m high
  beyond the tiles rebuild the ring 0.7 s after the last one (≤ 4 s while they keep coming); the old ring stays drawn.
- **FR-0011 `film normalworld on`** (`src/features/normalworld/`, command `film`, god item World → Filming): keeps fantasy scenery out
  of the picture. Objects: top-level scene children whose `userData.owner` / `perfOwner` (or the part before its first dot) is in
  `OWNERS`, or whose name matches `NAMES`, get `visible = false` in `scene.onBeforeRender` and back in `onAfterRender` (installed at the
  first `on`; no feature sees it). **A new far fantasy feature: add its owner to `OWNERS`.** Never list an owner that holds a light
  (hiding a light recompiles every shader). Giants + landmarks: `Giants.setFilmHidden` (no colliders either), landmarks are not discovered
  while it is on. Land: `src/terrain/normalWorld.ts`, a vertex-shader block in the terrain ground material (tiles + ring): 12 discs sink
  far islands with a peak (home volcano 10.5–15.5 km SW = the "pale mountain"), land beyond 6.5–11 km folds under 60 + 80 m. Heights for
  physics / roads unchanged, so roads on far mountains can float a little (they are drawn to ~7.4 km, where the fold has barely begun).
  Checked: the logic in node with a fake ctx, the assembled GLSL, one smoke run (game boots and draws, no shader error; the screenshot
  timed out on the busy machine). NOT seen yet: a picture with the switch on. Look at the horizon where the volcano was first.
- **land.mjs gotcha**: don't pass `--id` with a request number (FR-00NN): `task.mjs done` looks for a land under the lane's task id
  (IN-…), which is the default. FR-0011 itself is commit a5d11e05 (v1237).
