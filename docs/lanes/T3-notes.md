# T3 · Terra: world core & nature: lane notes

The memory of this terminal across sessions. Every session reads it first and updates it before finishing.
Keep it short and current: what exists and where, gotchas, decisions, follow-ups. Remove what's stale.

## Built
- **W01 endless geography** (2026-12-16):
  - `src/terrain/gen/geo.ts` (pure, ABSOLUTE): part-3 coast functions moved here (re-exported by height.ts for the
    highway's `terrainSample`), `basinD` / `homeSeaD` (Halcyon Sea = old coasts ∩ two noisy ellipses, keep capsules
    protect the city coast), `seaField` / `noiseSeaD` (noise seas), `seaSigned` (union → `c`, cliff, `high`, `which`,
    `old`), `seaAt` / `halcyonSea` / `seasNear` / `shoreToward` (named seas, ids = 40 km cell of the field max).
  - `src/terrain/gen/river.ts`: `riverField` / `riverCarve` (used by rawHeight), `riverAt`, `riversInRect`
    (centreline samples), `riverNear`. Rivers follow the zero-lines of height.ts' long-valley noise (scale 5600).
  - `src/terrain/gen/coastSites.ts`: `cliffZonesInRect` (crumbling cliff zones), `straitsInRect` (isthmus/strait
    narrows, bottleneck test). Imports height.ts, so it can't live in geo.ts (cycle).
  - height.ts: `rawHeight` reads `seaSigned`; new basin profile (`CONFIG.terrain.geo.basin`); `high` cliff country
    (×5.5 cliffs + plateau fading 1.5–5 km inland); islet seamount skirts; lake bowl fades out (fixed a 70 m step);
    river carve after the coast shaping (+ mouth channel 200 m offshore). `TerrainInfo.river / riverLevel`.
  - biome.ts: `BIOME.river` (15), tinted riverbed + shingle banks (stand-in until O01 renders river water).
  - Ocean.ts: no water outside the land mask (seas are lakes); `bakeMaskNow()` sync bake at env warmup + teleports.
  - Terrain.ts: `setSuspended(on)` (G07), `seaDistance(x,z)`, POI `halcyon-shore` (far cliffs), `debugStats().geo`.
    Optional ITerrain members declared by module augmentation in `src/terrain/api.ts`.
  - `src/features/terra/`: commands `sea [list|cliffs|straits]`, `river`; Teleport provider `sea.<id>` (arrive 500 m);
    Codex W01; `gca.json().features.terra`.
  - CONFIG: `terrain.geo`, `terrain.river`; `world.planeWarnOffshore/planeFailOffshore = 1e9`, `world.worldLimit=false`.
- **W02 weirdness rings** (2026-12-16):
  - `src/terrain/biomes/`: `types.ts` (BiomeInput/BiomeDef metadata, RING_WORDS, RING_COLORS), `define.ts`
    (`defineBiome`: W03 adds the look defaults here), `registry.ts` (eager `import.meta.glob('./defs/*.ts')`,
    sorted by id → biome index; `BIOME_INDEX`, `biomeIndexOf('b14'|'violet')`, `ringBiomes(k)`), 27 stubs
    `defs/bNN-<key>.ts` (id, key, name, icon, ring, homeBearingDeg, weight, relief, farColor; B01 `centre: true`).
  - `src/terrain/gen/field.ts` (pure, ABSOLUTE): `sampleBiome` → BiomeMix {a, b, t, **c, u**, ring, ringT, margin}
    (THREE slots: a = 1 − t − u), `weightOf`, `biomeFieldForRect` (rigorous fast path), `warpedRadius`, `ringAt`,
    `ringOfRadius`, `radiusAlong`, `nearestBorderPoint`, `findBiome`, `biomeColorAt` (U02), `halcyonDiscount`,
    `siteOf`, `FIELD_STATS`. Site cache = direct-mapped typed arrays (16k slots), 5×5 site window per ring.
  - `src/terrain/gen/seam.ts` + `src/terrain/Seam.ts`: ring-border spire seam (borders ≥ `rings.seam.from` = 12 km):
    worker job `'seam'` (16 spires/block, KEY_SEAM; the highway corridor check costs 12 ms in a cold region, so never
    on the main thread), 2 instanced draws (rock = terrain rock material, crack glow = MeshBasic), cone colliders +
    D01 destructibles within 700 m, collapse = 3 huge debris segments + bursts + rubble + delayed crush.
  - Terrain.ts: `regionAt`, `biomeHere` (smoothed camera mix, hysteresis 0.7 for 3 s, teleport = jump > 1.5 km
    snaps), `findBiome` (cached per key until 5 km), `biomes()`, `seamInfo()`, `ringHere`; events
    `biomeChanged` / `ringChanged` (src/terrain/events.ts); debugStats().field/.biome/.seam.
  - `src/features/world/`: title card (card.ts + world.css; kicker + screen-edge glow on ring change; pending card
    shown when driving starts), commands `biome [list|go|<key>]`, `ring`; places `biome.<key>` (category biome,
    arrive 400 m, facing outward); `gca.json().features.world`; Codex W02. Endpoint fragment W02.md.
  - CONFIG `terrain.rings` (radii, widths, warp, cell, kappa, siteBlend, reliefBlend, maxBlendCell, siteWarp…,
    cityDisc, halcyon/farShore/halcyonSmooth, force, camTau/enterWeight/enterHold, seam {…}).
- **ASK-T4 treesNear** (2026-12-16): `terrain.treesNear?(center LOCAL, radius, out, distWeight?)` (api.ts augmentation,
  Terrain.ts → `ScatterRenderer.treesNear`): tallest STANDING + DRAWN pine/round tree (chunk band < 3, rank < density,
  far band half density, sy ≠ 0), base → out, returns height; `distWeight` = StormStrike's `h − 0.5·d` score.
  `blastTrees` now: trees fall CHARRED (`scatter.blastChar`, charcoal at the heart → singed at the rim), only blasts
  > `scatter.blastSmashMin` (16 m) vaporize the inner 45 % (bolts/rockets topple everything), smaller = slower topple.
  Fallen trees keep the standing tree's instance tint (plane hits too). Command `trees [radius]` (terra feature),
  endpoint fragment `W01-trees.md`.

- **W03 biome framework** (2026-12-16):
  - Contract `src/terrain/biomes/types.ts` (GenSample, ShadeIn/Out, ModelPart/Recipe, ScatterRule, ClusterRule,
    BiomeInput → BiomeDef; GiantRule / StructureTypeRef / RoadStyleRef / BiomeSky are loose index-signature
    placeholders for W04 / W05 / R02 / W07 to narrow). `define.ts` fills the temperate defaults.
  - `gen/temperate.ts` = today's land/shade/palette/field helpers MOVED verbatim (temperateHeight, temperateShade,
    TEMPERATE_SCATTER marker = legacy scatter generator). `gen/codes.ts` = BIOME/SURF/CARVE (leaf: no cycles);
    biome.ts re-exports both for old importers. BIOME covers 16–35 appended (river kept 15), SURF 7–10 appended.
  - height.ts: TerrainInfo carries cont/valley/wx/wz/hillAmp + the mix (ba/bb/bt/bc/bu); `mixInto` (rect fast path
    `beginGenRect/endGenRect` around every tile/chunk/scatter build, exact because W02 uniform claims are rigorous),
    `landOf` (dominant def + differing height fns of the other slots), lakes ×`lakes` at the lake cell centre,
    rivers weight ×`rivers`; `InfoGrid` (per-vertex info storage, Float32 like before); `resetHeightCaches()`.
  - registry: `BIOME_FLAGS.needMix` (a PICKABLE def is non-temperate), `BIOME_FLAGS.temperate[i]`, `mixOn()` =
    needMix || rings.force set. While false: zero cost and byte-identical (`node src/terrain/smoke/w03hash.mjs
    [forceKey]` hashes chunk/tile/scatter in all rings; baseline = pre-W03, compare legacy count layout).
  - scatter.ts: per candidate biome (dither hash 499 fine / 2996 coarse); temperate defs → legacy code, others →
    rule cascade (fine 26×26, coarse 8×8: salts 2999/2998/2997), clusters (≤ 1 per rule per chunk); legacy chunk
    structures (farms, houses, cabins, turbines, pylons, fences) only where the dominant def is temperate.
  - scatterTypes.ts: MODEL_KEYS / MODEL_COUNT / MODEL_RECIPES / modelIndex / ST_IS_STRUCTURE (16 legacy + sorted
    `${key}.${model}`); ScatterData counts length = MODEL_COUNT.
  - `models/recipe.ts` (primitives → flat-shaded non-indexed geometry, LOD 0/1/2, minor parts, jitter, aGlow) +
    `models/builders/*.ts` (glob; `defineModelBuilder(name, fn)`; example shardCluster).
  - Scatter.ts: lazy MBuckets per model (3 LODs or one, growable buffers, ≤ buildsPerFrame), prewarm 3 km ahead,
    structures BatchedMesh grows (setGeometrySize), `breakAt` / `breakModels` (topple+melt anim pools per type,
    shatter/pop via `ctx.damage.debris.burst`, squash, burn), broken Map (GONE/SQUASHED/BURNT), `restoreAll` on
    `damage.restored`, reality-wave pops. Materials: + `createGlowMaterial` (sway + aGlow emissive × night) and
    `createGlassMaterial` (fresnel rim); hidden warm-up meshes compile them.
  - Ground styles: `aStyle` (style, weight, snow byte 128 = 600 m / 255 never) in tiles, TileManager dummy, ring;
    terrain shader `GROUND_STYLE_*` (flat varying vStyle); wet.ts honours `ENV_SNOW_LINE_OFFSET`.
  - Reality wave: `terrain.forceBiome(key|null, wave)` → rings.force + `biomes.genVersion++` + `pool.reconfigure()`
    (worker 'config' message) + caches reset; job keys carry gen (`genKey` / `genOf`, KEY_GEN = 2^50);
    `needsRegen(gen, x, z)` regenerates tiles (same slot), collider chunks (swap in place), scatter behind the front
    (`biomes.forceWave.radius` grows at 2 km/s); `RealityWave.ts` curtain; `?biome=<key>` URL param forces at boot.
  - Terrain API (api.ts): breakAt, surfaceInfoAt, biomeDefAt, biomeWeightNear (live modules), forceBiome,
    forcedBiome, biomeModels; event `biomeForced`. ONE D01 listener (`damage.hit` → breakAt).
  - Env: `applyBiome` (fog colour/horizon tint, view distance ×, water colours, Weather.odds from the camera biome,
    `env.biomeSky` for W07), `AmbientParticles.ts` (camera-wrapped instanced quads, 10 kinds).
  - Feature world: `biome force <key|off> [wave]`, `biome models`, look line in `biome`; God → World → Biomes →
    "Turn the world into…" (always with the wave + slow-mo + flash); Codex W03; fragment W03.md.
  - Test def `defs/w03-testgarden.ts` (id W03T, weight 0: only when forced; 3 rules + 1 cluster + height + shade +
    crystal ground).

- **W03-b solid nature** (2026-12-16):
  - `scatterRules.ts`: BEHAVIOUR per model type (breaks, collider, bounce, ignite, height, trunk dims, toughness,
    through, material, look, colour, touch, structure); legacy table + rule → recipe → material defaults. ModelRecipe
    gained `breaks/collider/bounce/ignite` defaults (cluster-only models), `ScatterCollider` type in types.ts.
  - `ScatterColliders.ts`: trunk cylinders / bounds boxes / ≤ 48-point hulls within an adaptive radius (≤ 70 m, cap
    by quality), G.WORLD minus planes, tag staticProp + `data: { scatterCol, rec }`, contact force events → queued →
    postStep: Δv = force·dt/m ≥ breakDv × tough AND m·Δv ≥ breakMomentum × tough → renderer.breakInstance + impulse
    back (× through); bouncy (restitution, Max) → wobbleInstance. renderer.onGone drops a collider at once.
  - Scatter.ts: `breakOne` (every type incl. legacy), `breakTypes` per chunk, toughness (impact ×, explosion reach
    ≥ 2.5 × tough, no bullets on tough > 1.5), `ignite` (typed `ctx.fire`, else rate-limited fuelFire), `charTrees`,
    `touchBreak` (fences by segment distance), wobbles (in-place matrix pulse, restored exactly), anim pools for
    structures / legacy types (`animSource`, owned geometry in animGeo), rotor falls about the tower base
    (`keepOffset` basis translation). Terrain: `touchStep` (focus speed ≥ 7 m/s within 3.5 m of the ground).
  - `seas` multiplier: geo.ts `SeasHook` (field.ts installs it; geo can't import field), shift gain·ln(m) faded in
    with the noise seas at the LATTICE NODES (Hermite carries it); `resetGeoCaches` from resetHeightCaches.
  - Feature world: `scatter [char|break|colliders]`, gca.json world.scatter, Codex W03-b; fragment W03-b.md.
- **IN rings ×10** (2026-12-16, user via the lead): `CONFIG.terrain.rings` radii 40/120/300/700 km, widths, warp
  (min/max/scale), cell, siteBlend all ×10; farShore 3000; seam spacing 500, 70–280 m, viewDist 12 km, collider 900,
  NEW `seam.scatter` 1400 (radial scatter is absolute now, not × widths: the line still reads). The Halcyon Sea keeps
  its size → the "discount" is now a PREMIUM (D < 0, crossing counts extra, capped at 2.5 × the crossing) so ring 1
  still starts on the far shores; field.ts bounds the radial slope per bin (`hK`, `sKR`) and falls back to the
  all-bearing maxima (`krAll`, `gtAll`) when the margin disc is wider than r/2. `biomeSearchKm()` (field.ts, ~1,900 km)
  = the default reach of findBiome / Terrain.findBiome / world siteOf (Nav + god surprise use it via marked hooks).
  Teleport → Biomes gained `ring.1..4` (just past the nearest border, cached until you move 20 km). Marked hooks:
  CONFIG.nav.mapMinPpm 0.0002 + mapPlacePpm.biome, MapScreen.showWorld, features/map world view, airports/gen ringOf
  (CONFIG radii). AmbientParticles wraps the origin mod the box on the CPU (float32 jitter at 700 km).
  Follow-up audit (IN-mxpvfyj05): MapRenderer `MAP_MAX_LEVEL` 11 → 14 (the clamped level put ~800 tiles on screen at
  the 5,000 km zoom > the 320-tile LRU) + `MAP_ROADS_MAX_LEVEL` 9 (no highway corridors on 130 km+ tiles); tileGen
  skips airport pads from level 10 (`PAD_STATE.off`, the pad hook placed thousands of airport cells per far tile).
  SPEC-PART4 / INDEX / W02 spec now say 40 / 120 / 300 / 700 km. S02 fragment: altiports + desert bases are ring 1+
  (40 km+): `biome go alpine` first. Checked, no change needed: sky traffic (focus-relative), highways / R01 (no
  rings), wonders (ring ranges scale; guarantees keep one of each 7–26 km from the city on purpose), structures lattice.

- **B01 Lake City** (2026-12-16): `src/features/biome-lakecity/` (feature name `lakecity`, slot postVehicle).
  - `gen.ts` PURE layout from `features().pierX` + `southShoreZ` (ABSOLUTE, cached per seed): marina (walkway + 4
    fingers × 6 sections, 24 boats, `low` = the 12 kept on low quality), fuel pier (8 tanks + barge), harbour quay
    (pierX+300..+540, 3 cranes 70 m apart, 6 container blocks × 5 stacks = 120 boxes, 3 berths), ferry terminal at
    `seaWallEndX + 130` (deliberately WEST of the pier: "turbo down the promenade" → its pier + linkspan). Also
    `lakeCityHarbour()` (O01 harbour record stand-in) and `lakeCityDredge()` — height.ts calls it for sea points
    (c < −5): harbour basin −14 m, marina −4, ferry channel −9 (lower-only, faded 30 m offshore + `blend` outside).
  - `lane.ts` (main thread, ~20–100 ms once): far-shore landing search (±36° of south, scores cliffs/high/landY,
    path cleared of islets with ±90 m side samples), filleted + densified lane, `laneAt`.
  - `shared.ts`: root Object3D at the ABSOLUTE anchor (pierX, shoreZ) added to the scene (core shifts it), everything
    stored root-relative; ONE BatchedMesh (`lakecity.batch`: boats 9 geos, mast, docks, tanks, containers, 4 crane
    segments, linkspan), static merged mesh, bulbs InstancedMesh (night × distance-grown glints; stays visible far away).
  - `marina.ts` (boats bob on the CPU near the camera, sink 8 s + mast topple; docks tip; fuel chain = own game-time
    timeline of 9 pops calling `fx.blast` + `sinkNearest`), `cranes.ts` (fixed → kinematic topple θ''=3g/2H·sinθ →
    dynamic at `craneDominoDeg` when a standing neighbour is next, else `craneEndDeg`; container pool ≤ 16 with
    buoyancy, D01 debris as overflow), `ferry.ts` (local adapter ferry: N = ceil(cycle/interval) slots as a pure
    function of the schedule clock; kinematic bodies ≤ 3 within 1.1 km; D01 hull within 3 km; wakes; far terminal).
  - Env: `BiomeInput.water.waves` (Ocean.biomeWaves, storms push back to 1); biome weather odds apply whenever a def
    has its own (`DEFAULT_WEATHER` WeakSet in define.ts) instead of only for non-temperate defs.
  - Commands `cranes [reset|topple n east|west]`, `ferry [go|board|sink]`, `marina [fuel|sink n|reset]`, `lakecity`;
    places `lakecity.marina|harbour|ferry|farshore`; Codex B01; context button ⛴️ Board the ferry; fragment B01.md.
- **ASK-T8-mxqot1kq · B01 beach crowds** (2026-12-16): `biome-lakecity/beaches.ts` `Beaches`: sliced shoreline scan
  (ctx.tasks 'lakecity.beaches', 2 samples / call, every 20 m: march ±60 m along the inland normal for the h = 0
  crossing, keep if sand 8 m / 28 m inland is 0.08–4.5 / –7 m and 14 m out is water; promenade depth stops at the sea
  wall z 306) → ≤ 240 m polygon strips (ABSOLUTE): East / West Promenade Beach, Ferry Cove, Harbour Sands, Far Shore
  Beach (both sides of `ferryLane().far`). Streamed every 0.5 s from LakeCity.update: `npcs.addCrowdArea` (LOCAL at add,
  C04 shifts) within `CFG.beachAdd` 1000 m, removed beyond +400 m / flat world / `beaches off` / dispose. City beach
  (x ±420) stays C04's own. Crane topple + ferry sink call `npcs.film(…, force)` (beaches film). Command `beaches
  [go n|name | off | on]`, places `lakecity.beach` / `lakecity.farbeach`, state `beaches {strips, populated}`.

- **O01 seas, lakes & rivers** (2026-12-16):
  - Pure `src/terrain/gen/water.ts`: `waterInfoAbs` (sea c < 0 or low beach < 150 m, lake via `lakeAt` when c > 1000,
    river via `riverAt` only where ground < `riverMaxLevel()` ≈ 8.2 m), `waterLevelAbs/DepthAbs`, `seaDepthAbs`, bodies
    (`waterBodiesNear`, `lakesNear`, `lakeName`, `lakeId` cached on the Lake), `activeBodyAt` / `seaBody`, shipping
    (`shippingInRect` lanes per 8 km cell + anchorages + `halcyonAnchorage` + `lakeCityHarbourSite`). `gen/harbour.ts`
    (leaf: geo + noise only) = harbour sites from the sea field + `harbourDredge` (height.ts sea branch, 20 m basins).
    Lakes now up to `CONFIG.terrain.lake.maxLevel` 2500 (was 720).
  - Terrain: `waterInfo(x, z, out?)` (LOCAL, live ground, E04 dips subtracted), `waterAt` = any body, `surfaceAt` →
    'water' at ≥ 0.2 m, `setActiveWater` hides the active lake's polygon (Features.setHiddenLake), lake material tinted
    from `WATER_COLORS` (src/world/env/waterColors.ts, Environment writes them), `riverSurge/riverSurges/riverStats`.
  - Ocean: `setBody({id, level, filter, far, waves})` → the next seabed bake carries the level + membership test (a
    texel not in the body = land); on completion level/texture swap together (+0.5 s fade only when the level
    changes). `farMesh` twin (same program, shared uniform objects except uShore/uBody/uDip/uHot) draws the level-0
    seas from the far mask while a lake is active. `waveHeightAt` (CPU Gerstner, 2 fixed-point steps for the
    horizontal displacement), `setDip/dipAt` (E04), `addHot/hotSpots` (E07). Seabed res 128 low/medium, 256 high.
  - Environment: `pickWater` every 0.5 s (`CONFIG.env.ocean.activeRadius` 3 km, low quality = seas only),
    `activeWater`, `waveHeightAt/setWaterDip/waterDipAt/addHotSpot/rainBurst` (declared in src/world/env/api.ts with
    the `waterBody` / `waterEntry` events), hot-spot steam.
  - Rivers (Slice C): worker job 'river' (`gen/riverStrip.ts buildRiverBlock`, KEY_RIVER, gen-tagged keys), 2 km
    blocks, grid aligned to absolute 24 m so neighbours cut identically at the border; `src/terrain/Rivers.ts` (one
    Mesh per block, top-level, ≤ `maxBlocks` 6 drawn, surges walked on the CPU along `riverAt`); `createRiverMaterial`
    in material.ts (+ `RIVER_UNIFORMS.uSurge`), warmed in Terrain.warmup.
  - Feature `src/features/water/`: WaterSystem (car skip → float → sink → reset, `waterEntry` scan of fast dynamic
    bodies, sprays, dam-burst on `damage.hit`/`explosion` ≥ 40 m, surge sweep, rapids mist on high, lake toast),
    `buoyancy.ts applyBuoyancy` (bound to ctx by the feature), `hook.ts WATER_HOOK` (carFloat, flyOver), `shore.ts`,
    commands `water`, `shore`, `lanes`, `surge`; places lakes / river / harbours / anchorages; Codex O01; fragment O01.md.
  - Marked hooks: PlayerVehicle (skip the instant deep-water reset while `WATER_HOOK.carFloat`), Fx.waterY(p) (splash /
    bubbles / blasts at the real level), Agent.cmdFly `over lake|river`.

- **W04 giant-scale horizon** (2026-12-16):
  - `src/terrain/horizon.ts`: shared `HORIZON_UNIFORMS` (uTSquash, uTHaze, uHHaze; TERRAIN_UNIFORMS reuses the same
    objects), GLSL `FAR_SQUASH_PARS` (`farSquash(mv)`) + `HAZE_AMOUNT_PARS` (`hazeAmount(d, camY, pY, fogFar)` = near
    haze max horizon haze, tall points capped 0.82), `horizonDistance(level, agl)`, `updateHorizonUniforms`.
    `CONFIG.terrain.horizon` (on, distance per quality, altitudeRef 3 km, cap 90 km, overrideKm, hazeEfold…).
  - With the horizon on (default) EVERYTHING squashes (terrain incl. seabed + the ocean: Ocean VERT `farSquash`), the
    ocean converges on the terrain haze near its edge and fades out by ALPHA over the ring's seas (mask edge too).
    Off → the part-3 look (forced fog at the view distance, seabed unsquashed).
  - `HorizonRing.ts` (was MountainRing): ONE mesh, 192 segments × (9 inner rings to max(16 km, 3.2·viewDist) + 10
    outer to the horizon), worker job 'ring' (`gen/ring.ts buildRing(cx,cz,rIn,rMid,rOut,…)`), colours from `shadeAt`
    (same as tiles) + farColor tint fading in with distance, seas flattened to −1.2 m (gloss style, biome water tint),
    lakes at their level; rebuilt every `ring.rebuildDistance` (1 km) or on 15–18 % view / horizon change.
  - Env: `env.biomeDistanceMul` (bFar) feeds the horizon haze e-folding.
  - Giants: `src/terrain/giants/` — `models.ts` (PURE parts: tube/blob/box/cone/lathe/torus; 8 models titanTree,
    neonTitan, parasol, colossus, ribGiant, sentinel, berg, monolith; `DEFAULT_GIANTS` per biome key while a def has no
    `giants`; `registerGiantModel`), `gen.ts` (PURE: global rule table, salt 4000 + idx, per-cell memo, 4 km uniform-
    block skip, slope / sea / lake / river / highway / city tests, records [id, rule, ax, ay, az, yaw, scale, height],
    `giantsAround` = worker job 'giants' (KEY_GIANTS = 2^49 + 2^48), `giantsInRect`, `giantCandidates` (terrain-free,
    safe inside a def's height()), `giantSite(id)`), `build.ts` (band geometry + collider shapes), `fell.ts` (rod
    topple θ0 0.035 / ω0 0.025: 2–4 km land in 26–32 s), `Giants.ts` (runtime). GiantRule narrowed in types.ts.
  - Giants.ts: per model 3 InstancedMeshes (near 64 / mid 320 / far 360 cap), ONE program (`createGiantMaterial` in
    material.ts: per-band uGBand fade window + uGDither complementary Bayer cells, aInst.x = forced visible, aInst.y =
    glow), glow points = 1 instanced additive draw (`createGiantGlowMaterial`), mid cap (overflow drawn as forced far
    silhouettes), far cap per quality (height / distance first). Colliders: one fixed body per giant within 1.5 km,
    a collider per part (hull for blobs), ≤ 60 parts, tagged building + surface; falling = kinematic body. D01
    register per giant with colliders (unregister deferred to the next frame: never inside D01 callbacks). Falls:
    dominoes (rod passes over another base below 0.9 H → queued fall, max 2 at once), crush samples while low +
    9 on landing (damage 'crush' + blastTrees), F02 shock rings along the trunk, slow-mo dip within 6 km, toast.
    Shatter: debris bursts per part + rubble pile + F02 medium. `broken` Map persists until `damage.restored`.
    Records ABSOLUTE; matrices rebuilt on refresh (camera moved 120 m / dirty / 30 frames) and IN the originShift
    handler. `ensureAround` computes 9 km synchronously after a teleport (commands right after `biome go`).
  - API `ctx.terrain.giants` (api.ts): near / list / get / aimAt / fell / ensureAround / registerFarModel / stats;
    `terrain.horizon`, `terrain.horizonInfo()`. Events `giantFall`, `giantImpact` (src/terrain/events.ts).
  - Feature `src/features/giants/`: `horizon`, `giants [n]`, `giant fell|go|info`, places `giant.<id>` (8 nearest,
    viewpoint in front), wraps `commands.findTarget` ('giant <id|nearest|kind>') + `towers.aimAt` (TODO(Z00) aim
    registry), Codex W04, gca.json features.giants. Fragment W04.md.

- **W04-b giants polish + W06 Slice C** (2026-12-16):
  - Rules live in the defs: `GIANT_RULES` (giants/models.ts) → `giants: [GIANT_RULES.x]` in b04 (sentinel), b08 (berg),
    b12 (parasol: cell 600 / chance 0.75 / bounce 0.92 / `reach` 16 km), b13 (colossus 0.7), b17 (ribGiant 0.85),
    b19 (monolith), b26 (neonTitan). No titanTree rule: B16 is T4's live module (src/features/biome-titans).
    `DEFAULT_GIANTS` is gone. New `GiantRule.reach` (placement + draw distance).
  - Mid / far bands: per-instance frustum culling in `refresh()` (side planes, margin `cull.marginDeg`, re-run when
    the camera turns `refreshDeg` / zooms 3 %; analytic sphere centre for standing giants). Near band not culled (it
    casts shadows), `receiveShadow` on (a uniform in r187: no new program).
  - D03 hand-off: `fell` giants register `ctx.collapse.register` (registerD03) with their colliders: `GiantModel.column`
    (`y` breaks + box `half` per segment: stump, notch = segment 1, trunk pieces, crown; `columnOf` default). D03
    writes segment frames → `segWrite` (ABSOLUTE) → `computeRuns` (consecutive segments with one rigid transform) →
    each run = one instance of the whole model clipped to its model-space height range (`aInst` is vec4 now: force,
    glow, clipLo, clipHi; near material double-sided with dark back faces; `createGiantDepthMaterial` clips the shadow
    pass too, warmed by a hidden opt-in mesh). `syncSegments` runs from the giants feature AFTER collapse (order −5):
    moves falling runs in place, relayouts on splits, D03 dominoes (`dominoesD03`: the block's axis vs the other
    giants' columns → `pendingFalls` → `toppleD03` = `st.topple(dir, { segment: 1 })`). A broken D03 giant keeps
    its structure + stump colliders + site until a restore (never forgotten). fell.ts = fallback (`?no=collapse` /
    `giants.d03 = false`).
  - W06 Slice C: `src/terrain/gen/mods.ts` (pure: crater / trench / mound, 512 m bins, versions, tombstones,
    `modsTouch`), applied at the END of `sampleTerrain` (flat ≥ 0 only). WorkerPool `broadcastMods` + every result
    carries the mod version it was built with (5th onResult param); TileManager / Colliders records keep `modV`,
    stale when a newer modifier reaches them (regenerate in place, collider swapped); `Colliders.heightAt` returns NaN
    for a stale chunk (callers fall back to the exact function). Terrain `addModifier / clearModifiers / modifiers`
    (api.ts), cleared on `damage.restored`. Commands `crater`, `trench`, `mods [clear]` (terra), Codex W06,
    fragment W06.md. Giant trench: `maybeTrench` cuts it ~0.45 s BEFORE the block lands (D03 then settles the pieces
    in it; cut after landing they would float), skipped if D03 landed first.

- **W06 terrain at real scale** (2026-12-16, task W06; Slice C basics were in W04-b above):
  - `gen/relief.ts` (PURE): `erodedRidges` (derivative-damped ridged, 8 oct), `megaMountains(g, peak, scale)` (scale =
    ridge spacing; noise freq 1/(2.6·scale); range mask; needles via `needlePeaks` hash > 0.97 / 6 km, +900 m),
    `canyon(g, depth, width, wall, top, opts?, floorRef)` (main zero-line field CANYON_SCALE 16 km + side canyons +
    a river canyon cut to ~14 m above the river: max of the three, continuous), `canyonSigned` (site finding),
    `terraces`, `plateau`, `buttes` (flat-topped towers), `cliffBand`, `strataColor`, `rgb`. Bench:
    `node src/terrain/smoke/reliefbench.mjs alpine|desert [km] [step] [parts|twice|arches]` (forces the biome).
  - B04 `alpineHeight/alpineShade` (600 m plateau + mega ranges 5000/14000, U-valleys from g.valley, fade near seas /
    flat zones, snowLine 2200, glacier ice style > 3 km, seas 0.6, shore cliff). B05 `desertHeight/desertShade/
    desertRef` (plain 420 m, table land +560–760 terraced 45 m, mesas, buttes, canyons 1 km, strata, depth darkening,
    cave-slot darkening (B05 adds scatter + sites, see below), rivers 1.5, lakes 0.2, seas 0.4, no snow). Alps: max ~5 km in
    a 20 km square, +~1 µs/sample; river gorges cut through the valleys (W01 river level ~8 m).
  - tile.ts skirts + 0.25·(maxY − minY)/N. Terrain: view boost `max(agl, 0.7·(camY − regionalBase))` (9 samples over
    ±3 km every 30 frames, `regionalGround`), `steepNear(x, z, r)` (deg, memo per frame), `reliefAt`, `overlays`.
  - Overlays (`src/terrain/overlays/`, owned by Terrain like Seam, rock material): `sites.ts` (main thread: arches per
    3 km cell = Newton onto the canyon centreline + desert ≥ 0.88 + depth ≥ 250; ledges per 2 km; `canyonWalk`),
    `builders/arch.ts` (catenary tube, 5 pieces), `builders/ledge.ts`, `Overlays.ts` (≤ 4 arches drawn ≤ 9 km, trimesh
    ≤ 1.2 km, D01 30k HP → 3 dynamic hull pieces, legs stay; slow-mo hold 'terrain.arch'), `Rockfall.ts` (D01
    damage.hit explosion/impact/crush/shake within 80 m of ny < 0.6 → ≤ 30 balls, ≤ 60 live, fixed after settle,
    one InstancedMesh noOriginShift; `flyBy` = sonic rockfall ≥ 105 m/s within 60 m of walls), `Caves.ts` (roof plugs
    merged, trimesh ≤ 700 m), `Ledges.ts` (merged, hull colliders, D01 9k HP → tips off + rockfall).
  - Caves = `gen/notch.ts` notch carve in sampleTerrain (after pads, before mods; only when the desert is in the mix;
    site search uses height.ts' rawHeight via a closure, no cycle); cache + `notchShade` in leaf `gen/notchCache.ts`
    (the B05 def imports it: defs must not reach the registry).
  - Slice C additions: kinds caldera / flatten (`level`, Terrain fills it) / slab; `modScar` fresh-earth tint in
    biome.ts (skips shaded / slide mounds); settled BAKE: mods pushed out over 96 rasterize into 8 m grids per 512 m bin
    (≤ 320 bins), sent to workers only when `modsBakeVersion` changes.
  - Feature `src/features/relief/` (W06): `relief`, `arch [list|go|fly|collapse]` (forwards to `lavender` in / near the
    violet forest: B14's arch command was RENAMED `lavender`), `cave [go]`, `ledge [go|break]`, `rockfall`; places
    relief.summit / relief.canyon / relief.arch (sliced background search from findBiome alpine / desert at 4 s);
    Codex W06 (moved here from terra). Fragment W06.md.

- **ASK-T4 W04 × B16 titans in the giant commands** (2026-12-16): `src/features/giants/titans.ts` reads T4's
  `ctx.features.titans` (TitansSystem; types via its FeatureMap augmentation, no runtime import of T4 code).
  `giants` merges W04 sites + `titansAround` (B16's scanned recs + a ≤ 15 km lattice pass, for right after a teleport)
  by distance; a titan's id = its key `titan-<i>_<j>`. `pick()` in index.ts: titan keys / tree / eldest / canopy →
  titans only; nearest / titan / names → the nearer of both. `giant fell` on a titan = `titans.fell(site, dir)` (B16
  builds the near model now; default dir away from the player); `giant go | info`, `giant …` homing target (aim 60 %
  via `titanAimAt` in our towers.aimAt wrap), places `giant.titan-…`. Cross-kind dominoes (TitanDominoes): new
  `Giants.sweep` hook (falling axis, ABSOLUTE, from dominoesD03 + the fell.ts fallback) strikes titans when the trunk is
  ≥ 30 % of the titan's height (sliced `buildNear` + `near.fell` within 8 s, B16's own domino pattern); `titans.fall` →
  W04 candidates cached once (`G.near`) → per-frame rod test against `near.theta` → new `Giants.strike(id, dir, kick)`.
  `GiantInfo.radius` added. Giants.find no longer parses 'nearest' / kind words ('tree', 'mushroom') as base-36 ids
  (they resolved random giants hundreds of km away). The B16 def keeps `giants: []` (T4's ask: never add a rule).

- **W07 biome skies & perpetual night** (2026-12-16):
  - `src/world/env/skyTypes.ts` (PURE: SkyPreset, BiomeSky — W03 types.ts re-exports BiomeSky), `skyOverride.ts`
    (registry `registerSkyPreset` / `hasSkyPreset` / `skyPresetIds`, re-registering an id REPLACES it; `SkyOverride`
    runtime). Built-in presets live in `CONFIG.env.skyOverride.presets` (neon replace, storm / volcanic / aurora tint),
    registered by reference (live-tunable). Biome skies resolve once per registry version: a def naming a preset with
    only implied shorthands (B23: forceNight + its fx) shares the preset entry ('neon'); look data of its own → inline
    entry `biome.<key>` (B08 arctic, B16 titans).
  - Weights: S = max(F, (1 − fk)·max((1 − off)·B, E)); B from `biomeHere().mix` (instant, 3 slots) + 8 `regionAt`
    ring samples above 1 km agl, sharpened per preset (`edge`), τ 0.4 s, snap on camera jumps > 1.5 km; F = force
    (τ 1.2); E = handles (τ = fadeS / 3). Env: palette P_w → `override.apply` (≤ 3 presets: replace samples its sun
    elevation, tint the clock; weather (floor/ceil) applied BEFORE the preset colours so they are the final look;
    tint colours × night dim) → W03 applyBiome → world light → replace-preset light mix (dirW / litW sums) → glow dir.
  - `env.weather` = EFFECTIVE weather (`eff`), `env.worldWeather` = raw sim; `stormEffective`, `lightningRate`,
    `addFlash(peak, decay, color)` (uFlashTint), `pushSkyOverride` / `releaseSkyOverride` / `hasSkyPreset`, `env.sky`
    (live view: T4's neon realm reads `sky.weights.neon`). The dome field is `skyDome` now.
  - Shaders: SKY_UNIFORMS uOv* + `skyExtras(dir, col, px)` in GLSL_ENV_PARS (retro sun, planet, aurora, anvils, lava
    glow), called by Sky.ts (dome + PMREM capture) and Ocean (reflection); ash deck in cloudDeck; cumulus underglow.
  - Lightning: env's own scheduler × rate when E03 is absent; with E03 (`suppressAmbientLightning`) W07 adds
    (rate − 1)× extra bolts through `features.stormstrike.strike({to, source:'sky'})`; a storm dominant strikes on
    frame one. B25's realm scheduler (`features.biomeStorm.realmWeight > 0.5`) is respected.
  - Feature `src/features/biomesky/`: `biomesky status|list|force|push|release|border|go|demo`, places
    `sky.<neon|storm|volcanic|aurora>-border` (bisection on the realm weight from the nearest site, cached 20 km),
    God → Time & Weather → Sky (choice with a live `options` getter) + "Fly into eternal night", Codex W07,
    gca.json().features.sky, toast on forced / pushed skies. Fragment W07.md.
  - Marked hooks: biome-neon/sky.ts `followW07` (T4's adapter steps aside when `pushSkyOverride` exists; the realm's
    weight / district now mirror W07), `sky: { preset }` in b25 (storm), b26 / b27 (neon). T4's `neon sky on|off`
    still works (W07 reads `CONFIG.features.neon.sky`). The retro sun + horizon band pulse with `uOvBeat` (= the SAME
    uniform object as B23's NEON_UNIFORMS.uNeonBeat). Force τ 1.0 (acceptance: night ≥ 0.98 within 4 s).

- **B02 Farmland & villages** (2026-12-16): def `defs/b02-farmland.ts` = temperate land reshaped + its own fields.
  - Framework: `BiomeInput.farmland: FarmlandSpec` (types.ts) = keep the LEGACY temperate scatter (scatter.ts CDef
    `temperate` true) under the def's rules, with its own fields: farm weight (`farmMaskW`: noise shifted by w − 1),
    `fieldTop`, `fieldMtn`, `orchards` share, `farmsteads` chance, `silos` row (outside the yard fence, east of the
    barn), orchard tints. A legacy+rules def's FINE rules run first on their own hash (salt 498), then the legacy
    cascade. temperate.ts: `temperateHeightWith(g, mountains, hills, cap, capSoft)`, `temperateShadeWith(g, s, out,
    FieldOptions)` (`temperateShade` = it with `TEMPERATE_FIELDS`: byte-identical), `LAST_FIELD` (crop / farm of the
    last shade call: B02 picks ground style 10 'wheat' = wind waves in material.ts), `orchardField`, `ORCHARD`,
    `fieldFuel` (D05) + `gen/fieldFuel.ts fieldFuelAt` (biome-aware) + `terrain.fieldFuel(x, z)` LOCAL.
  - `ScatterRule.attach` (companions, same yaw/scale/rank 0: instance i ↔ i after pack; `COMPANIONS` in
    scatterRules.ts; they topple about the parent's base or vanish with it), `ModelRecipe.mat 'rotor'` (spins in the
    vertex shader: windmill sails), `ModelRecipe.tough`, BreakMode `'collapse'`, `partsGeometry` (recipe.ts, for
    builders). Builders `silo`, `windmill`, `windmillSails`, `scarecrow`; dims in `models/farmDims.ts` (pure).
  - Scatter.ts: `setIntercept(t, fn)` (+ `terrain.scatterIntercept(model, fn)`, pending until the scatter exists):
    a live module takes a breaking instance (REUSED `ScatterBreak`, LOCAL) → gone + companions vanish, no default FX;
    `near(t, …)` (+ `terrain.scatterNear(model, center, r, out, max)` → [x, y, z, yaw, scale] quintuples).
  - Live module `src/features/biome-farmland/` (feature `farmland`): collapse.ts (silo: visual F01 dust blast +
    D01 debris sections + 2 damaging secondaries that take the next silo in the row; windmill: sails as slab debris),
    bales.ts (12 pooled cylinder bodies; the 'hay' interceptor is GLOBAL: any blasted / rammed bale rolls; burning
    ones `breakAt(…'fire')` + `charTrees` what they roll through), balloons.ts (local adapter TODO(Y14): 2 instanced
    draws, D01 sphere targets 1 HP, pop on fly-through / hits; clear mornings 05:30–08:30 while farmland weight > 0.4).
    Commands farmland, balloons, silos [go|blast], bales; findTarget wrap 'silo' / 'windmill'; Codex B02; fragment B02.md.

- **B03 Temperate forest & hills** (2026-12-16): def `defs/b03-forest.ts` (rule cascade, non-temperate scatter).
  - Land: `temperateHeightWith(g, 0.6, 1.2, 560, 90)` (≤ 650 m), rivers ×1.6, lakes ×1.3. Pure fields exported from the
    def (`forestCanopy / forestConifer / forestBirch / forestAutumn`), memoized per candidate in the masks; shade =
    meadow → loam/moss/needles/autumn litter, river stones, heath, rock, camp yards.
  - Models: legacy `pine` (scaled ×1.45–2.3 spires), NEW builders `oak` / `birch` (LOD0 partsGeometry ~200 / 150 tris,
    LOD1/2 Geo-built 28 / 8 tris), `fern` (48 tris, `lowRadius: 0` = none on low), recipe `log` (solid → structures
    batch, shatter, box collider), legacy bush / rock (mossy tints), cluster `lakeCabin` (legacy cabin; `g.lakeR`).
  - Framework (add-only): `ModelRecipe.leafTint` (the scatter writes those instance colours NEGATED; the foliage shader
    `addLeafTint` tints green-dominant vertices fully, bark only by min(1, luminance)), `ScatterRule.tintsLin` (raw
    multipliers > 1), `ModelRecipe.lowRadius`, `GenSample.lakeR`, `terrain.fuelNear` (api.ts), Scatter `hitModelTrees`
    (planes clip biome trees by the trunk test, crown = 0.22 H; the sphere pass skips them), `env.setParticleOverride`
    (api.ts), dawn mist × the camera biome's `fog.ground`.
  - Sites: `gen/forestSites.ts` (PURE, no imports but noise: the def imports it while the registry initialises):
    lookouts (2.5 km cells, hill-climbed tops), camps (4 km cells, 5–15° yard, fall ≥ 9 m, road score), `forestClear`
    (scatter masks), `campYard` (shade), `peek*` (main thread computes ≤ 1 new cell per frame). The terrain queries
    come from `gen/forestSitesSampler.ts installForestSites()` (gen/scatter.ts calls it at import; the live module too);
    `resetForestSites` runs from resetHeightCaches.
  - Live module `src/features/biome-forest/` (feature `forest`, postVehicle): `camps.ts` (merged mesh per camp within
    1.8 km, skidway 14 m × 66 m of rails on trestles, sheds, crane, fixed body + D01 targets within 600 m; `release()`
    = TIMBER SLIDE), `logs.ts` (static InstancedMesh: piles + frozen logs ≤ 240 with capsules on ONE fixed body;
    live InstancedMesh + ≤ 60 pooled capsule bodies, freeze ≤ 22 s), `lookouts.ts` (stump + top InstancedMeshes,
    hinge topple, D01 + leg colliders within 500 m, `heat()` from the fire), `fire.ts` (the forest's side of D05's
    wildfire, see ASK-T6-mxqdhk3r below). Commands `timber [now|list]` (alias logs), `lookouts [go|fell]`, `forest
    [fire]`; places `forest.lookout.<i_j>` / `forest.camp.<i_j>`; Codex B03; fragment B03.md.

- **ASK-T6-mxqdhk3r · B03 on D05's wildfire** (2026-12-16): the crown-fire stand-in is GONE (seeds, crown-flame draw,
  ground fires, embers, smoke column: D05 does all of it, incl. B14's magenta flames via `palette.fire`). `fire.ts`
  `ForestFire` now: `front()` = `forest fire [width]` → a line of `ctx.fire.ignite` points every 12 m (r 9); burning
  trees come down: on D05's 1 Hz `wildfire.cluster` (nearest 3, LOCAL REUSED position, `distance` from the camera) a
  chance × size × heat (≥ 1.4 s apart, ≤ 1.4 km) → a hot point (`fire.at` ≥ 0.3) → `treesNear` (legacy pines / round
  only) → `blastTrees` 2.6 m from 1.2 m behind the trunk (outward from the cluster, bent downwind, ±17°) → the crown
  lands after 1.05 + 0.028 h s at 0.72 h: sparks + ash + D01 'crush' r 3 (→ W03-b's listener topples the trees it hits)
  + a SPOT FIRE (`fire.ignite`, r 6) = fire jumps roads / rivers. Lookouts: every 0.5 s `fire.at` at the tower cell + 4
  points 12 m out → `Lookouts.heat` (falls toward the hottest). Scatter.ignite / world `scatter` line use the typed
  `ctx.fire`; B02 burning bales `ctx.fire.ignite(_p, 2.5, 0.8)` each chain tick (a fire trail across the wheat).
  State keys now `fires` (D05 cells), `fireFronts`, `treesDown`, `spotFires`, `lookoutsBurnt`. NOT touched (other
  lanes, duck types still work): T5's `src/features/farms/FarmSystem.ts`, T4's `src/features/lightning/Outcomes.ts`,
  T6's comments in WaterCannon / FuelTrail / wildfire index (they mention the stand-in).

- **ASK-T2-mxq511zp · G07 flat-world env, taken over + G10 holds** (2026-12-16): T2's marked hook in Environment.ts is
  gone; `onWorldProfile` (T3's) handles `worldProfile {profile, kind, hours, weather, fog, change}`. While flat: ocean +
  farMesh + Scenery hidden AND not updated (no pickWater / mask bakes / `waterBody` events), biome neutral (applyBiome
  sees no biome: no fog tint, particles, view mul, odds; `SkyOverride.biomesMuted` → no biome skies, force / pushed
  presets still show), clock held (owner 'flatworld'), hour set without persisting (setTime / the periodic save skip
  while flat), the kind's weather held + `Weather.settle(kind)` at once (dry, no snow) unless the player locked one.
  'earth': Earth's hour (payload) + `Weather.restore(snapshot)` taken on the first 'flat' (shower, wetness, snow).
  `src/world/env/holds.ts EnvHolds`: `env.holdClock(owner, on)`, `env.holdWeather(owner, kind|null)` (newest wins;
  settings.weather beats every hold), `env.clockRunning`, `env.holdsInfo`, `env.worldProfile` (api.ts). Biome fog /
  water now SNAP on camera jumps > 1.5 km (teleports) instead of a 1.5 s fade.
- **ASK-T2-mxq7h9jd · `env.settleWeather(owner, kind|null)`** (2026-12-16, Environment.ts next to holdWeather, api.ts):
  holdWeather + `Weather.settle(kind)` at once (skipped if the player's lock wins or a newer hold outranks it); first
  call per owner snapshots the sim (`settleSnaps`, + which world); null releases and `restore`s it (then settles to a
  still-held kind, if any). Snap taken on Earth but released in a flat world → becomes `earthWeather` (home = player's
  weather); snap taken flat, released on Earth → dropped. T2's G13 Try this! calls it duck-typed (owner 'trythis');
  G10 'snap' picks should use it too.

- **B14 Violet forest** (2026-12-16): def `defs/b14-violet.ts` + pure `gen/violet.ts` (palette `VIOLET`, glow codes
  `GLOW`, `pillarAt` = Worley stone pillars 30–90 m per 1.4 km cell (90 %), `groveAt` / `groveSite` / `grovesNear` =
  lantern groves per 2.6 km cell (80 %, r 170–280 m), `violetCanopy / violetVeil / violetPetals`; salts 4910–4923).
  - Builders `violetTree` (176/32/8 tris), `veilTree` (118/24: strands LOD0 only), `lanternTree` (172/74, 7 pods,
    `LANTERN_PODS` model-space centres at scale 1 = what pods.ts uses). Veil + lantern radius 430 = never the far band
    → scatter draws = tree 3 + veil 2 + lantern 2 + tuft 1 + legacy rock 1 = 9.
  - Glow material v2 (material.ts): `aGlow = 2·code + intensity` (`ModelPart.glowCode`, recipe.ts encodes): code 0 =
    the old look (T4's glow models unchanged), 1 leaf (pink, cyan on bluish instance tints: b − r > 0.03), 2 cyan,
    3 gold, 4/5 gold/pink POD, 6 pink; codes ≥ 1 breathe (phase from the ABSOLUTE instance position) and fade with the
    instance tint's luminance (charred = dark). A NEGATIVE instance tint = "spent": pod codes collapse to a point.
    `Scatter.retint` / `terrain.scatterRetint(model, c, r, rgb)` writes D.cols (not persistent: chunk regen / restore).
  - `ModelRecipe.tree` (glow models that are trees: TREE_MODEL plane clips, charrable, fuel). `GiantRule.late` (gen.ts
    orders late rules after all others: the Mother Tree rule didn't shift B17/B19/B26 salts / ids). Giant model
    `motherTree` registered in the def (140 m, glow, fell).
  - Live module `src/features/biome-violet/` (feature `violet`): `pollenTrail.ts` (ONE additive draw: 4000 motes +
    1500 sparks, ring buffers, everything animated in the vertex shader, game-time clock, mesh top-level so core shifts
    it, re-anchored to 0 when empty), `pods.ts` (pods from `scatterNear('violet.lantern')` instances; triggers: weapon
    rays (`weaponFired`, 60 m march steps), `damage.hit` (not its own 'violet.pod' source), the scatter interceptor
    (observer: returns false), touch; chain ≤ 60, minGap 0.05 s, fx.blast neon visual ≤ 9/s, D01 6 m per pod;
    lantern `tough: 3` so a pod's own blast doesn't fell its tree). Commands `grove [go]`, `pods`, `violet`; places
    `violet.grove` / `violet.lake`; Codex B14; fragment B14.md. Spec's `scripts/scenarios/b14.mjs` NOT written (user
    rule: no scenario scripts; scripts/ is T1's).
  - `ModelRecipe.ash` (per-type burnt tint, Scatter `ASH` table replaces the charcoal constants for every char path:
    breakOne squash/burn/topple, charTrees, fuelNear's burnt test, chunk-regen re-apply); violet = 0x332140 (dark enough
    that the glow's tint-luminance gate turns them off). D05's flames turn magenta where the biome palette has `fire`
    (only B14).

- **B14-b Violet structures** (2026-12-16): local adapter (TODO(W05)) — no S01 lattice types (its 72 km warm scan +
  30k memo cap can't take 2.6 km cells).
  - Pure sites `src/terrain/gen/violetSites.ts` (salts 4940–4979; sampler injected by `violetSitesSampler.ts`, installed
    by gen/scatter.ts in the workers and by the live module): `walkwayAt` (grove cell, 60 %: hub + ≤ 5 ring trees,
    first valid ring tree = spiral ramp, bridges ring + spokes 0/2/3), `lodgeAt` (lake cell 70 %, shore found by
    marching `lakeR`, faces the lake), `domeAt` (4.2 km), `archAt` (9 km), `gardenAt` (7 km, ≤ 3n pillar tries), all
    memoized (`CellMemo`, reset from resetHeightCaches) + `violetClear` (the def's masks × it: trees / tufts / rocks
    keep out of every footprint, bridge corridors, the lodge's deck strip and 62 m drive-in lane).
  - Live: `src/features/biome-violet/structures/` — `streamer.ts` (VioletStreamer: gate biomeWeightNear 8 km, scan
    nearest-first in ONE ctx.tasks job 'violet.structures', view per kind CFG.structures.view, dispose ×1.3,
    `expect(ref)` builds a site during a teleport fade (commands), `flush`, flat-world hide), `kit.ts` (Kit flat-shaded
    geometry with aGlow, `violetMaterials` = createGlowMaterial + see-through `violet.glass`, `Batch` = one BatchedMesh
    per structure with D03 segment rig `bindSegment` / `write`, hidden warm BatchedMesh), `rope.ts` (RopeBridge:
    REUSE FOR B06), `podset.ts` (structure lantern pods → `Pods.firework` (new public hook in pods.ts), chains into
    the grove), `glass.ts` (GlassPanes), `walkway.ts`, `lodge.ts`, `dome.ts`, `landmarks.ts` (Arch, Garden).
  - Walker hook (T8's src/walk/Walker.ts, marked): `surfaceAt` takes `deckHeightAt(x, z, wp.y + 0.7)` from
    `src/terrain/decks.ts` (registerDeck): walkway decks / ramp / rope bridges, lodge floors / deck / jetty / ramp.
  - D03: lodge = register (6 segments, colliders bound), arch = register (2 roots + 9 voussoirs, staged; onFall queues
    the shoulder when a leg goes), garden = one `column()` per pillar (rig slot i·5 + s through a per-pillar write
    closure) + own dominoes in onLand (`topple(dir, { segment: 1 })`). D01: bridges (box, Infinity, colliders bound;
    'violet.pod' hits never cut ropes), walkway trees (sphere), lodge glass (part per pane, hp 8), dome glass (24
    sector parts, hp 14; 8 out = breach) + core (hp 260 → breach).
  - Commands `walkway [go|walk|cut|pods]`, `lodge [go|shatter|collapse]`, `dome [go|breach]`, `arch [go|fly|collapse]`,
    `pillars [go|topple]`; places violet.walkway / lodge / dome / arch / pillars (searched only within 6 km of violet,
    cached); Codex B14-b; gca.json().features.violet.structures; fragment B14-b.md. Smoke `?biome=violet` clean.
  - ASK-T1-mxr5wqgi (Z09-i, 2026-12-17): the B14-b place provider's 5-kind search was ONE 2.2 s call after a
    teleport into the woods. `VioletStreamer.searchSite()` = ring-ordered generator (stops once a ring is > best hit,
    1.5-cell slack for groves / lake lodges; yields per cold cell); `nearestSite` drives it sync (commands). The place
    provider runs it as a ctx.tasks job 'violet.places' (≤ 1.5 ms slices) and lists the last result meanwhile.

- **B06-rope jungle ravines + rope bridges, W02-b biome homes, B14-b felled walkway trees** (2026-12-16, v416/v429):
  - W02-b (field.ts): a pickable biome that lands nowhere (findBiome's test over its lattice + the inner ring's
    outliers) gets a HOME SITE (`homeForce`: the ring-k cell under its home bearing at the ring's middle warped radius,
    never taking the only site of another biome). Seed 1337 had NO jungle (`biome go jungle` failed): now B06 sits at
    ≈ (−20.7, 82.1) km. Built lazily in `ensure()` (~50–100 ms once per thread, skipped while a biome is forced);
    `homeSites()` lists them. Everything else byte-identical.
  - Pure `src/terrain/gen/jungleSites.ts` (noise only; salts 5110–5139): `ravineOf(ci, cj)` (≤ 1 per 1.5 km cell,
    hashed: 520–840 m long, 70–190 m across, 34–72 m deep, S-bend, rim wobble, flat floor, steep upper walls, stays in
    its cell), `ravineCarve` (fades near rivers / coasts / city flats, floor ≥ 4 m) used by the B06 def's
    `jungleHeight` (= temperateHeight − ravine). `ropeBridgeAt(ci, cj)`: middle cross-section first (±0.16 L if it
    fails), best anchor pair by profile (air ≥ 8 m in the middle third with a car's sag, grade ≤ 16 %, `behind` 5 m),
    ~1–3 ms per ravine cell, memoized; `JUNGLE_STATS`. `jungleClear` (scatter strip under each bridge + 28 m approach)
    is called from gen/scatter.ts `excluded()` only in chunks whose centre mix contains the jungle (`JUNGLE_CHUNK`).
    Sampler `jungleSitesSampler.ts` (probe / height / biome weight; NO highway corridor test: corridorsInRect costs
    ~500 ms in a cold region, the live bridge checks `highways.isOnHighway` at its gates instead).
    Bench: `node src/terrain/smoke/junglebench.mjs sites --r 9000 [set=key:value,…]` (≈ 1 bridge per 10 km²).
  - rope.ts options (violet defaults unchanged): `look` (RopeLook: colours, planks per segment, seeded gaps, hangers
    every node), iterations, `tethers` (long-range attachments, no stretch on 200 m spans), `floor` (RopeFloor: the
    ground profile per rope; nodes project onto the 2-D polyline, `onSlap`), `colStride` 1, nodeMass, tagData;
    `strain`, `segmentNear`, `rayHit` (aimed hitscan vs rope / hand rope), `railPoint`, `popPlank` / `plankNear` /
    `plankCenter`; shift() moves the floor origin too.
  - Live module `src/features/biome-jungle/` (feature `jungle`): `streamer.ts` = GENERIC SiteStreamer (source-driven,
    multi-kind; B06 temples / falls plug in as kinds), `ropebridge.ts` JungleBridge (gates with posts / lintel / sign /
    guy ropes / landing planks as static instances in the bridge's own InstancedMesh, lantern InstancedMesh (M.pod),
    ravine floor, D01 span + per-gate handles (hp 220 → `dropEnd`), loads by mode (`CFG.bridge.mass`), overload
    fraying > 9 t, plank pops > 22 m/s, plank rain + slow-mo on the first cut), commands `ropebridge
    [info|go|walk|cut|drop|list|stats]`, `ravine [go]`, place `jungle.ropebridge` (background showcase search via
    uiUpdate), God → World → Jungle (3 buttons), Codex B06-rope, fragment B06-rope.md, gca.json().features.jungle.
  - B14-b walkway: each tree = a D03 column (3 trunk pieces + crown = deck and above; batch pieces 4i … 4i + 3, colliders
    per segment); onFall releases the tree's bridge ends + pops its pods; `walkway fell [i]` (topple from segment 1:
    the stump stays). deckAt skips felled trees.

- **ASK-T4 B26 liquid light** (2026-12-16): `BiomeDef.water.glow` (0..3) is honoured. Pure `gen/waterGlow.ts`
  (lazy table per biome index: linear shallow × glow; `waterGlowMix(info)` blends the 3-slot mix, `waterGlowAny()`).
  River strips bake `aGlowC` per vertex in the worker (mixInto per centreline point inside a `beginGenRect` claim,
  try/finally; cut points lerp it): a river glows in ITS biome whatever the camera biome. Lake polygons (Features)
  carry `aGlowL` (rgb + rim 0 centre … 1 rim) from the mix at the lake centre. Ocean grid: `uWaterGlow` = env's
  camera-blended Σ w·glow·shallow (`env.waterGlow {level, color}`, api.ts), lakes (uBody.x 0) glow all over, seas only
  in the shallows/foam; alpha raised where glowing. Night curve everywhere = the glow material's smoothstep(0.15, 0.75,
  uNight). River shader: streaks + downstream light pulses + white-hot foam/surge. Touch: **rings of light**
  (`WATER_RIPPLES` + `GLSL_GLOW_RIPPLES` in env/waterColors.ts, 4 LOCAL slots: x, z, front m, intensity) from water
  entries, car skips and blasts on water (WaterSystem: add / step / originShift / clear). `water` cmd line + state
  `glow`; fragment O01-glow.md. Not done: far rivers beyond the strips (terrain tiles' riverbeds) and the W04 horizon
  ring's lakes/seas don't glow (would need an emissive channel in tiles/ring).

- **O02 slices 1–2 · islands everywhere (ASK-T4-mxq8ecv3, v450/v452)** (2026-12-16): the islands are TERRAIN.
  - Pure `src/terrain/gen/islands.ts` (salts 6101–6133): 4 km cells (`CONFIG.terrain.islands`), candidate jittered
    0.15–0.85, qualifies at c < −minOffshore (1.2 km) and clear of the city front (3.5 km) + Lake City's due-south ferry
    line (x = seaWallEndX + 130, ±1.5 km); `chance` 0.6 + 3×3 guarantee (pass 1 `candAt` = roll only, pass 2
    `buildIsland` = forced / room / type / shape). Room = min(−c − gap, half the distance to every OK neighbour's
    candidate − 150, city / ferry) → land never touches; 10 probes (`clearOfMainland`) shrink ×0.78. Type = ring row
    × `BIOME_BOOST[key]`, types whose MIN_LAND > room drop, tall types (volcanic / cliff) keep out of the home airport's
    west climb-out (`airportDist`). Home volcano: most offshore point of the 200–255° × 10.5–15.5 km arc → its cell is
    forced volcanic at that exact point (seed 1337: "Sulphurcrown" at (−3591, 9867), R 1009, rim 488 m).
  - Profiles (all with real-metre offshore distance `Rray = rm / q`): volcanic = concave cone Hc(1−q)^1.8 + gullies +
    crater bowl via smin (craterR = clamp(0.11 R, 60, 200) = exactly what E01's adapter samples), cliff = dome plateau
    + S-curve wall 0.9→0.985 q, resort = ellipse (A ≥ 880 long, B 500–900) + hill + level runway strip (`runHalf`),
    sandbar = bent capsule 1.5 m crest + shoal, archipelago = islets [x, z, R, H] with ≥ 390 m shore gaps. EVERY flank
    dives below −200 m before `ext` (seabed max ≈ −153): a flank still above the seabed at `ext` = an underwater step.
  - height.ts: `islandSample` runs AFTER the city promenade blend (zone = 1 over the whole sea column x −3380…1500 in
    front of the city: it flattened islands to −9 m) and before the dredges; `out.coast = max(c, island shore dist)`,
    island winning → `isle / isleQ / isleK` (TerrainInfo + InfoGrid), cliff, dune. Cost +0.1 µs per sea sample.
  - biome.ts shadeAt: lagoon / basalt seabed tints, island sand (black volcanic, white coral), overlay (ash + basalt +
    lava tongues above q 0.62–0.93, crater + sulphur, oxidised rim; resort lawn + pale strip; sandbar bleached).
    scatter.ts: `islandCandidate` (any biome: palms / bushes, squat pines + heather, apron palms + broadleaves, dark lava
    boulders), coarse rules + clusters + farmsteads / fences / lines skipped on islands.
  - API: `terrain.islandsInRect(minX, minZ, maxX, maxZ, seed?)` (ABSOLUTE records, T4's E01 O02Volcanoes reads it),
    `terrain.islandAt(x, z, reach)` LOCAL; pure `islandsNear`, `islandByKey`, `shoalAt` (SH03), `homeVolcano`.
  - Feature `src/features/islands/`: `islands [n] [type]`, `island [key|name|type] [info|go|air|land [plane]]` (alias
    `isle`), places `island.<key>` (12 nearest within 30 km + the home volcano; poses: runway threshold, bar end, cliff
    top, black-sand beach facing the cone, islet beach), findTarget wrap (`island <type|name>`, `sandbar`,
    `archipelago`), Codex O02, gca.json().features.islands, `Plumes.ts` (≤ 2 volcanoes × 20 puffs, 1 draw, far-squash +
    haze, lava underglow at night, view 14/24/36 km). B01 lane.ts always tries the deg-0 lane before the blind fallback.
  - Bench: `node src/terrain/smoke/islandbench.mjs [--map --size 90 --step 250 --cx --cz] [--key 3_-7] [--r 25000]`
    (seed 1337: 16 islands within 25 km, all 5 types, land check 0 bad).
  - **O02 slice 3 (structures)**: `src/features/islands/Structures.ts` = ONE InstancedMesh of unit boxes + ONE of unit
    cylinders (shared `islands.struct` standard material, `aStyle` per instance: facade / lobby / pool / runway / wood /
    plain / lamp / roof, patterns in object metres = position × instance scale, windows + pools glow with uNight,
    farSquash) + one beam per lighthouse (Features.ts now exports `makeBeamMaterial` / `makeBeamGeometry`). Streams the
    ≤ 3 nearest cliff + ≤ 3 resort islands within 8 km of the CAMERA (one build per 1 s scan, drop > 10 km). Parts
    follow D03 segment frames (`writeSeg`), statics are written once (seg −1 → frozen −2). Root = top-level group,
    re-based past 4 km like D03's chimneys (beam crown frames too).
    - Lighthouse: `lighthouseSpot(I)` (cached in SPOTS: march seaward from the centre to top × 0.85, back 16 m),
      `ctx.collapse.column` 6 sections + crown (gallery, lamp, roof, finial), fixed body cylinders; onFall = slow-mo
      0.45 (camera ≤ 1.8 km) + toast; onLand = lamp flicker-out + sparks, splash 40 + steam if over water; onRestore
      relights. Without D03 it just stands.
    - Resort: asphalt runway box (markings in the shader) + edge / threshold lights, 3–6 hotels (D03 `register`, kind
      'tower', ~10 m segments, glass lobby seg 0, roof plant) between the runway and the hill, pool + deck + loungers
      on the sea side (not on low), marina pier + T-head + pilings + 4 boats (not on low) with a deck cuboid collider.
    - index.ts: Z00 `registerTargetProvider` (replaced the findTarget wrap: `lighthouse`, `hotel`, `island …`,
      `sandbar`, `archipelago`) + `registerAimProvider` (lighthouse 40 % up, hotels lower floors, unbuilt spots +13 m);
      `land [sandbar|resort|name] [plane]` command; `island <…> topple`.
    - Scenery.ts (env) fake islands are skipped while `CONFIG.terrain.islands.on` (T3 hook); `cityClear` 3500 → 2600
      (still no island within 6 km of the city on seed 1337: the ferry clear + airport climb-out cover the front).
  - O02 still NOT done: causeways (R01 / S08, chance 0.3 within 1.5 km); U02 Map island names (T2).
- **O02-b resort airports + ferry quays** (2026-12-16):
  - islands.ts: `RESORT_PAD` (= SITE_SIZE.island / RUNWAYS.island, hardcoded: airportSite.ts isn't a terrain import)
    + `Island.pad` {ax, az, yaw, elevation (top + 0.3 PAD_SINK), vc}: runway on the long axis (v = 0), pad centre at
    v = −side·110 so the landside (+z') faces AWAY from the hotel hill. resort(): level inside the pad box + 30 m, own
    beach (70 m) → lagoon shelf, max with the ellipse (hill fades in over 80 m); k = 1 runway band, 0.3 rest of the pad
    (palms off, pale tint), pad coast/q override. Resorts need room ≥ the pad corner (MIN_LAND 1195, A 1000–1300;
    the pad pokes out as a tab when A < 1100) → resorts are a bit rarer. clearOfMainland probes the pad corners.
  - Ferry quays `Island.harbour` (IslandQuay) for resort (hill side, u = side·0.3A) + cliff (city side) islands:
    `pickQuay` tries 9 rays (±step) → `quayFrom` (waterline, re-squared to the profile's downhill normal) → accept when
    the berths are in water and the deck corners aren't inside a wall. Deck = TERRAIN (`quayRaise`, 1.8 m, a = −8..14 m
    from the waterline + ramp from −30) so teleports / cars stand on it unbuilt; the 20 m basin is carved by
    `quayCarve` in height.ts AFTER the max with the seabed (`IsleHit.quay`; the island flank is often below the seabed).
    Face fade: straight out of the face the basin starts at the face (coast fade only on the flanks).
  - `islandHarbourSite` / `islandHarboursInRect` → O01 records `harbour.isl.<key>` ("<name> Ferry Quay", 2 berths,
    no cranes) appended by water.ts `shippingInRect`; water places sort harbours by distance.
  - Feature islands: `registerAirportSource` (main thread, site cache per key:seed, id `isl.<key>`, name "<name>
    Airstrip"), places `island.<key>.ferry` (4 nearest), verbs `island … ferry|quay|airstrip|airport`. Structures:
    own runway box only when `ctx.airports` is absent; hotels at |v| ≥ 155 + d/2; `quay()` dressing (slab, face wall,
    edge line, bollards, lamps, resort kiosk) for resorts + lighthouses.
  - Marked hooks: airports/gen.ts `airportPadSegments` and highway/net/spurs.ts skip kind 'island' (no road pad / spur
    into the sea). Bench: `node src/terrain/smoke/islandbench.mjs --pads [--r 60000] [--seed 7]` (pads level, quays
    ≥ 18 m; seed 1337 + 7: 0 bad).


- **W05 landmark density guarantee** (2026-12-16, v497+):
  - Pure `src/terrain/sites/`: `types.ts` (LandmarkType: model / noun / rings / radius / slope / water / waterOnly /
    spans / accept / rule = Partial<GiantRule>; LandmarkSite; S01 types re-exported type-only), `models.ts` (26 W04
    GiantModels 'lm.*', registered at import: radioMast 300 m guyed, stormMast 420, waterTower, grainElevator,
    viaduct 380 m, windmill, obsTower, twin coolingTowers, lighthouse, skiJump, rockArch, templePyramid, skull,
    neonPyramid, crystal / lantern spire, lollipop, clockTower, voxelTower, invertedPyramid, statue, rock / obsidian
    spire, stele, seaStack, buoyTower), `landmarkTypes.ts` (LANDMARK_TYPES sorted by id = seed order, aliases for def
    ids, BIOME_LANDMARKS per key merged with `def.landmarks`, RING_LANDMARKS, fallbacks by (i + 2j) mod 3, names =
    seeded bijection of (i&7, j&7) over 12×12 words per ring / biome → no repeat within 24 km), `lattice.ts`
    (`landmarkAtCell` memo, `landmarksInRect`, `nearestLandmarks`, `landmarkByKey`, `landmarkMetaOf(num)` = cheap
    name/type/biome from a W04 site id, `LATTICE_STATS`, `CONFIG.terrain.sites`).
  - Rides the W04 giants runtime: `giants/gen.ts registerExtraSites` (rule stand-ins appended AFTER every biome rule,
    `extra: true`, skipped by the rule loop / giantsInRect / giantCandidates; `giantsAround(…, extras = true)` appends
    the lattice's records; `giantSite` resolves them; `cellOfSite`). The lattice registers itself at import (worker.ts
    + Giants.ts import it; giants/gen never imports it → no cycle). Giants.ts: `list(n, x, z, which)` excludes extras
    by default, `find('nearest')` skips them, `extraSites()` live view, `extraFilter` (higher tiers), `onBroken`
    (fell / shatter, every kind), `ensureAround(x, z, extras = false)` (main-thread placement only on request), no
    giant toasts for extras. Glow shader: aviation red 0xff3020 FLASHES (masts at night).
  - Feature `src/features/landmarks/`: system.ts (live list 4 Hz pooled, discovery < 2 km → beacon + card +
    `landmarkDiscovered`; ruin log on onBroken → card, smoke column 10 min, `landmarkDestroyed`; suppression via S01
    `sitesInRect(cachedOnly)` big / small type passes + `townsInRect(cachedOnly)`; partial restores), fx.ts (Beacon:
    one additive cylinder; RuinSmoke: 6 × 18 puffs, 1 draw, squash + haze; TODO(F10) fx.plume), commands
    `landmarks [n]`, `landmark go|random|fell|info|beacon|ruins|types`, findTarget wrap (`landmark …`, names → the
    real site) + towers.aimAt wrap (aimCache for unloaded far targets), places `lm.<i>_<j>` (nearest 20 + ruins with
    🔥/🏚️ and U+0336 strike-through), Codex W05, state, fragment W05.md. Marked hooks: T2 teleport.ts group
    'Landmarks', T2 wonders-ui/Catalog.ts (40 nearest landmarks at their real base/height for G12 labels).
  - Deviations: type registry is the static table (no `import.meta.glob('/src/features/*/gen.ts')` in workers: T4/T5
    gen files aren't worker-safe). Higher tiers are main-thread suppression (not in the worker lattice).
- **W05-b landmark polish** (2026-12-16, v507 / v514 / pads):
  - Giants.ts `LmBatch`: ONE BatchedMesh per band (mid = mats[1], far = mats[2], same band uniforms) holds the mid / far
    geometry of every `lm.*` model (ModelRT.lm / batchGeo; no per-type mid / far InstancedMesh for them) + the ruin
    stump. Instance data rides the batching colour (giant material `USE_BATCHING_COLOR` branch: r tint, g glow + 4 ×
    force, b / a clip lo / hi; key terrain-giant-v3); `perObjectFrustumCulled` off (refresh culls by side planes). D03
    runs in mid / far go to the batch too (syncSegments moves them in place). Hidden warm BatchedMesh in warm().
    stats lmMid / lmFar / ruins.
  - Ruin stump: `LM_RUIN` (sites/models.ts, model space R 100 × H 100, not a registered giant) drawn in the far batch
    (force) for shattered extras from `sites.ruin.from` 600 m; scale R = clamp(model r × 1.3, 14, 120), H = clamp(0.1 h,
    10, 45); embers glow for `ruin.embers` 900 s (Broken.at).
  - Proxies: LandmarkType `proxy` + GiantRule `proxyHide` (not drawn within it, × 0.75 on low; no colliders: the
    collider pick skips `collider: 'none'`; breaks none). Types violetArch / violetGarden / ropeBridge APPENDED after the
    sorted table (old type indices / ids unchanged). lattice `proxyOf` (before the pick): arch centre in the cell, else
    garden, else (hash < `sites.bridgeShare` 0.5) a rope bridge; name from the cell's jitter point (= landmarkMetaOf).
    `structureClear` keeps normal landmarks off them. lattice installs the violet / jungle samplers itself. Owners call
    `giants.markRuin(ax, az, within)` (Arch keystone down, half the garden down, a snapped bridge) → ruin log / stump.
    `landmark fell` on a proxy names the owner's command.
  - Pads: LandmarkType `pad` (coolingTowers 135, templePyramid 128 (radius 110 → 140), neonPyramid 118, skull 72,
    grainElevator 62); base = mean of 5 natural samples − 1. `sites/padHook.ts` LM_PAD {fn, off} called in
    height.ts after the airport pads (skipped while LM_PAD.off or PAD_STATE.off). landmarkAtCell wraps computeCell in
    LM_PAD.off++ (natural placement, no recursion). WORKERS compute pads per 1 km bucket via the lattice; the MAIN
    thread (window) never computes cells: `setLivePads` from Giants.onBlock records (+ ensureAround extras on teleports)
    so heights match the tiles without hitches. Pads exist under landmarks a higher tier (wonder / town) suppressed.
    Workers without the lattice (map tiles, neoncity, airports placement) see no pads (natural).

- **IN boot order** (2026-12-16, lead FYI after v356): builders import `models/parts.ts` (LEAF: defineModelBuilder,
  partsGeometry, randFor; three + types only), never recipe.ts → the recipe ↔ builders cycle is gone. recipe.ts keeps
  the lazy `builders()` map + re-exports the old names (compat). Shared constants live in leaves beside it, never in
  builders/: `logGeo.ts` (LOG, PILE_*, logGeometry, pileLayout), `lookoutGeo.ts` (LOOKOUT, BeamGeo, lookoutGeometry),
  `lanternDims.ts` (LANTERN_*, branches), farmDims.ts. `node src/terrain/smoke/cycles.mjs` (4 s, static): replays the
  native ES-module evaluation from main + dynamic imports + workers (oxc transform = the build's import elision, eager
  globs prepended + sorted like Vite) → BOOT CRASH (exit 1) on a read of an uninitialised binding, LATENT per cycle
  entry, `--cycles`, `--trace src/x.ts`, `--root DIR` (git archive). History: v324 OK, v325–v355 crash, v356 OK.

- **B04 Alpine peaks** (2026-12-17, v630+): def `defs/b04-alpine.ts` (W06 height/shade kept) + pure `gen/alpineSites.ts`
  (noise-only imports; sampler `gen/alpineSitesSampler.ts`, installed by gen/scatter.ts + the live module; reset from
  resetHeightCaches) + live module `src/features/biome-alpine/` (feature `alpine`, postVehicle).
  - Def: scatter = legacy pine + recipe `larch` (leafTint, gold stands via tintsLin) in the shade's forest patches
    (`forestAmt` = the shade's fbm-900 expression, so trees sit on pine-coloured ground), legacy bush (dwarf pines at the
    tree line), boulder (scree), recipe `outcrop` (rock), `marker` / `fence` (solid → structures batch) near resorts,
    cluster `hut` (builder `chalet`, real gable triangles). Every mask × `alpineClear`. Sky / fog / weather / ambience /
    road (R02 ref id 'alpine': snowPoles, yellow centre) / water / fauna (cow) / landmarks (+rockSpire, stoneViaduct).
  - Sites: resort per 12 km cell (85 %): 6×6 grid of the middle half → flattest alpine floor 650–2,050 m with ≥ 380 m
    of mountain within 1.9 km → 3×3 refine. Street along the contour, 12–20 chalets both sides + 2 hotels at the ends.
    Ski jump: 16 bearings × ground every 100 m to 1.4 km, lip 240–860 m out, the deck profile (`jumpDeck`: platform 16
    → top arc R30 → 100 m at 35° → bottom arc R170 → 22° lip, `JUMP_LEN` ≈ 276 m) must clear the ground by 3 m; score
    = landing fall − tower − lip height; best 3 verified every 20 m. Cable: 24 bearings × 1.5/2/2.5 km peaks, profile
    of 24 samples, pylons on the 3 biggest bumps (≥ 4 samples apart), clearance ≥ 12 m per span sample. Zones: 2 km
    cells, 8×8 jittered samples, snow line 2,200 ± 150, 28–45°, fall line walked in 60 m steps (≥ 300 m), best 3.
    Bench: `node src/terrain/smoke/alpinebench.mjs [cells] [zones|-] [i0] [j0]` (forces alpine; seed 1337 5×5 from
    (5,−8): 12 resorts, 12 jumps, 8 cables, ~15 ms/cell; near the city (0,−1) "Alder Valley" at 5.4 km).
  - Live: `ResortRt` (resort.ts) builds in slices (village → jump → cable → finish) into ONE BatchedMesh via `Plan`
    (plan.ts: Kit geometry anchor-relative, instance ids = plan order) using B14-b's `Kit` / `Batch` (glow material:
    windows / lamps glow at night) + ONE fixed body with every cuboid; D03 `register` per chalet (walls + roof), hotel
    (floor segments + roof), the jump (deck pieces on trestles + tower: links share load, neighbours 0.2), pylons, stations.
    Origin shift mid-build: `finish` subtracts the offset delta from the plan's LOCAL data. Ground = pure natural sampler
    (`alpineGround`) — never `world.groundHeightAt` for a resort kilometres away (cold corridor fetches).
  - skijump.ts: deck colliders = one slab per 4 m step at its pitch + tall rail boxes per piece; `JumpJudge` (fixed:
    in-run assist toward 58 m/s, ≤ 7 m/s² along the tangent; off the lip → slow-mo 0.45 for 1.1 s near the camera; the
    vehicle's `stunt` landing event → distance / max agl / record in `ctx.save.feature('alpine')`); distance lines.
  - cablecar.ts: 97 points per rope (24 per span, parabolic sag 3.5 %), jig-back schedule (cosine ease, 6 m/s peak,
    12 s dwell), cabins = kinematic bodies (mass via collider setMass) + batch instances, pendulum swing. Rope colliders
    are G.PROP members filtering only G.DEBRIS (weapon rays hit them, cars / planes don't) bound to a D01 destructible
    (hp Infinity, parts every 25 m, hp 45) → `onPartDestroyed` = snap. Snap = verlet ropes (pins at standing supports,
    the cut constraint gone, ground from the pure sampler, 14 s) + cabins dynamic → impact (D01 + debris + dust) →
    Fixed after 20 s. Snag: the focus within 5 m of a rope at > 22 m/s. Cleanup of the rope body / D01 is DEFERRED to
    the next update (snap runs inside D01 callbacks). Ropes = a child Mesh of the batch (anchor-relative).
  - avalanche.ts: zones scanned every 4 s around you (3 km); `impact` strength ≥ 0.55 inside a zone → E05
    `slides.start` (cooldown 90 s); E05 refuses / is off → white dust wall fallback. Explosions stay E05's trigger.
  - Commands `alpine [dam|avalanches]`, `resort [go|list|summit]`, `skijump [view]` (alias ski), `cable
    [info|go|station|cut]` (aliases cablecar, gondola), `avalanches [list|go|now|show]`; places alpine.resort / skijump /
    cablecar / summit (showcase search via `wantShowcase` when none is known); target words skijump / ski jump /
    cablecar / gondola / cable / resort / chalet / village / summit + aim provider; God → World → Alpine (4 buttons);
    Codex B04; gca.json().features.alpine; fragment B04.md. `avalanche` is E05's alias (crosshair), `dam` is S08's.

- **B05 Red desert & canyons** (2026-12-17, v664+): def `defs/b05-desert.ts` (W06 height/shade kept + sites) + pure
  `gen/desertSites.ts` (noise/hash only, def-safe: NO terrain sampling) + live module `src/features/biome-desert/`
  (feature `desert`, postVehicle).
  - Sites (`desertSitesAt(ax, az, seed, n)` → `DSITE` scratch, 3×3 memo cells): SALT BASINS 30 km cells (70 %),
    wobbly ellipses a 3–12.5 km × b 2–6 km, constant `floorY` 255–320 m, weight 1 − sstep(0.82, 1, q), relief (mesas,
    canyons, buttes) faded by sstep(1.0, 1.4, q); the road = the long axis (|v| < 7 m: crust noise 0 within ~11 m).
    MINES 18 km cells (65 %): pad 260 m round R 700 levelled to the post-basin plain, `minePitDepth` = 7 benches × 43 m
    (wall share 0.38) + one ramp per wall cut along the angle (`rampA/rampL`, min(wall, ramp) per band: continuous),
    `mineHaulPath` / `mineBlastLine` return (x, z, depth) TRIPLETS. CRATERS 36 km cells (45 %) `craterOffset`.
    `basinStop` = the stop 40 m off the road (+v side). Live code filters sites whose CENTRE is desert-dominant
    (`siteOk` cache, sampleBiome t + u < 0.2): the carve happens wherever the def's height runs.
  - Def: scatter sage (fine, 300 m) / cactus (builder `cactus`, mat rock = no sway, 3 LODs, topple) / yucca / legacy
    boulder (red tints) / hoodoo (builder `hoodoo`, `collapse` → the live module splits it in the 3 blocks of
    `models/desertDims.ts HOODOO`); clusters windpump + trough, mesa-top observatory; ground style **'salt'** (index
    11, material.ts st == 11 voronoi crust, fwidth fade; key terrain-ground-v6); shore 'salt'; sky / fog / dust
    particles / weather (sandstorm 8, ignored until G10 has it) / ambience / R02 road data / structures data.
  - W05: landmark types `radioDish` (120 m, pad 48) + `balancedRock` (600 m) APPENDED after the proxies (old type
    indices unchanged), models appended at the END of LANDMARK_MODELS.
  - Arch Gauntlets (overlays/sites.ts): `gauntletAtCell` per 9 km cell (80 %): onCentreline → walk back, then 3–5
    arches every 380–650 m via `canyonWalk` + `archAt` (span 150–420, depth > 300, rise ≥ 70), ids `g<i>_<j>_<k>`, keys
    2^45 + cell·8 + k; skips arches within 420 m of the 3 km cell's own arch. Overlays draws the nearest gauntlet's
    arches (≤ 5 within 7 km) ON TOP of the 4 ordinary ones, computes cells one per frame after the arch cells;
    `archesNear` / `archById` include them. ~2–6 ms per cold gauntlet cell (≈ 250 sampleTerrain).
  - Live: `mine.ts` MineRt (root Group at the pit centre LOCAL y 0; static merged mesh + crusher + store meshes, one
    fixed body of cuboids, trucks InstancedMesh + kinematic cuboids within 1.5 km, D01 for crusher / store / each truck,
    deferred out of D01 callbacks; blast lines = timeline of fx.blast + debris + dust + columns; store → huge blast +
    34-hole bench + E05 `slides.start` rock 1.6 s later (rockfall fallback)), `saltstop.ts` (SaltRoad lines only on 100 m
    stretches whose ground is within 0.25 m of floorY; SaltStop root at the sampled ground, +Z along the road, road
    centre at local x = +40, facades face +X; `chain.addGasStation` ABSOLUTE; 'chain.blast' within 140 m walks the fire
    to sign → diner → motel; shared `neonMaterial()` emissive × vColor, buzz flicker; the MIRAGE = shared ShaderMaterial
    `mirageMaterial()` on 200 m quads over the asphalt: band 150 m–2 km, grazing only (uCamH / d), noon × dry × !low),
    `haboob.ts` (ShaderMaterial shell
    with FAR_SQUASH, ABSOLUTE front placed every frame (noOriginShift), sky preset 'desert.haboob' pushed and its weight
    driven through the new `env.setSkyOverrideWeight`, particle override 'dust'), `tumbleweed.ts` (pooled balls, wind
    force on the slip + hops, burst by a fast car), `gauntlet.ts` (plane-crossing test per arch, real-time clock only in
    'driving', best in `ctx.save.feature('desert')`), hawks (3 instanced, circling a thermal), hoodoo interceptor.
  - Commands `desert`, `canyon [go|drive|info]`, `gauntlet [fly|go|list]` (alias archgauntlet), `mine [go|blast|store]`,
    `haboob [km|now|stop|status]` (alias sandwall), `salt [go|fly|info]` (alias saltflat), `tumbleweeds` (alias
    tumbleweed); places desert.canyon / mine / salt / crater; targets mine / gauntlet / salt|motel|diner; God → World →
    Desert (7 buttons); Codex B05; fragment B05.md.

- **B05-b desert follow-ups** (2026-12-17, v675–v687):
  - G10 **'sandstorm'** WeatherKind (contracts + WEATHER_KINDS + Settings union/validator + SettingsScreen + Agent /
    trythis / bookmarks / coreContent word maps: marked T3 hooks). Weather.ts Params `dust` (NEXT: clear/fewClouds ↔
    sandstorm; global weight 0, only biome odds roll it: b05 8, b17 8), `WeatherState.dust?`, grip min 0.8.
    `CONFIG.env.weather.dust` {visibility 120, sunDim, grip, color, streaks}. atmosphere.ts `applyDust` (ochre sky /
    fog / hemi at their own brightness, sun ×0.4) after applyWeather; Environment visibility lerps to 120 m (thins
    above 300–1400 m AGL); Precip.ts `setDust(share, color, streak)`: dust = a share of the streak buffer (flat on the
    wind, wide warm streaks, vSnow = 2 marks them). skyOverride.effectiveWeather copies `dust`.
  - Haboob roar: `biome-desert/sound.ts` DesertWind (WebAudio on the sfx bus via fleet/special/audio): roar + sub
    (haboob.wall: nearness over the last 4 km), hiss + howl (inside / sandstorm dust, gusts). Fed from update,
    faded from uiUpdate when the world isn't simulating. F11 may take it over.
  - Far arch silhouettes: Overlays `collectFar` → 3 W04 `registerFarModel` aspect buckets (rise/span 0.5/0.66/0.82,
    scale = span, yaw = atan2(−uz, ux)) for every known arch within 24 km (low 14 km) not in the near list / broken;
    far cells computed after the near work (pendingFar ≤ 0.5 ms/frame, gauntlet cells every 3rd frame).
    `CONFIG.terrain.relief.archFar`.
  - R01: `src/terrain/gen/desertSpurs.ts` (pure) spur gates `g:salt.<id>.a|b` at u = ±0.7 a (cls 'country'),
    imported by src/highway/net/net.ts (T3 hook). Desert test = sampleBiome at the basin centre (memo).
  - Ghost towns: `biome-desert/ghosttown.ts` `ghostTownOf(B)` (75 %, ±0.45 a opposite the stop, needs the floor
    within 0.6 m), built sliced (generator, one building per slice) by the desert task; ONE merged vc.flat mesh, a dead
    piece collapses its vertex range (addUpdateRange); one fixed body, a cuboid + D01 per piece; false fronts fall as
    D01 slabs toward the road, the water tower (behind the left row) falls onto it; `wreck()` = dominoes by cz, the
    chapel last (slow-mo); saloon glow = `ghostLampMaterial` (same program as the neon). Command `ghosttown
    [go|fly|wreck|info]`, place desert.ghost, targets ghost/ghosttown/saloon, 2 god buttons, Codex B05-ghost,
    state ghostTowns / ghostWrecked. CFG.ghost.

- **B05-c salt highway = nav edge** (2026-12-17): `src/terrain/navGraphs.ts` (leaf registry: `registerNavGraph({ id,
  version(), graph() })`, ABSOLUTE RoadGraph; Nav sums the versions in its graph signature) + T3 hook in src/nav/Nav.ts
  (T2's: import + signature + sources, hw: true, ox/oz 0). `biome-desert/saltnav.ts` SaltNav (refreshed from the
  desert scan every 1.5 s, even far from the desert): one 'street2' edge per live basin within `CFG.salt.navRadius`
  24 km, gate a → gate b, points every 500 m at floorY, 120 km/h; the end nodes sit EXACTLY on the spur gates, so
  NavGraph merges them (2 m, |dy| < 3) with the spur routes' gate nodes. Spurs of gates within `navKeep` 4.5 km kept
  routed via `highways.ensureRoute` (Highways routes spurs ≤ 3 km and unregisters > 5.1 km: no thrash). A route that
  runs ≥ 1.5 km down a salt road → toast once per destination × basin. `salt route` (pin at the far gate) + god button.
  Other features can feed nav extra graphs through the same registry (A* edges with no Highways route).

- **B06 Jungle & waterfalls** (2026-12-17, v904 / v915 / v927+): def `defs/b06-jungle.ts` + pure `gen/jungleFalls.ts`
  (noise only, def-safe) + temples in `gen/jungleSites.ts` (sampler) + live `src/features/biome-jungle/` (feature `jungle`).
  - Def: `jungleHeight` = temperateHeightWith(0.35, 1.25, cap 260/70) + tower karst (`towerKarst`: 560 m Worley cells,
    72 %, 150–300 m mogotes, profile (1 − u^2.2)^1.3, regional mask n(ax/4200) in ~35 %, faded by coast / flats / falls
    influence) + falls massifs (`fallsCarve`) − ravines (B06-rope). Shade: canopy greens, laterite clearings, mud banks /
    deltas, limestone + moss streaks on steep faces, jade rock in creeks (`FALLS_LAST.wet`, recomputed in the shade).
    Scatter: jtree (builder `jungleTree`, 64/ha), kapok (`kapok`, coarse 1.1/ha, tough 3.2, ignite 70), palm (legacy),
    treeFern / bloom (parts), fern, mangrove (`mangrove`, deltas, squash), boulder; cluster stiltHuts (river 106–175 m:
    the scatter keeps 90 m off river centrelines). Rivers 2 / lakes 0.6 / seas 1.2, jade water, sky / fog / fireflies /
    weather / ambience / R02 road data / W05 landmark types (templePyramid, rockSpire, rockArch, stele).
  - Falls (jungleFalls.ts): small per 3 km cell (70 %, plateau R 260–520, H 45–140, W 14–46), great "Thunder Falls" per
    14 km cell (85 %, R 1.4–2.2 km, H 360–420, W 150–190, cave 140 deep × caveH 130 × caveHalf W/2+170). Lip frame:
    la along u (off the lip), lb across; `creekAt` / `outflowAt` / `lipEdgeA` shared by carve + live; `fallsInRect`,
    `fallsByKey`, `fallsClear` (scatter). 3×3 block cache per cell (`blockOf`): one compare per height sample.
  - Shared builder `src/terrain/models/waterfall.ts` (B15 / B24 + T4's bones / upsidedown stand-ins can switch):
    WaterBuf (`addRibbon` kind 0 curtain / 2 creek, `addDisc` kind 1 pool) → ONE mesh `fallsWaterMaterial`; MistBuf
    `addMist` → ONE instanced draw `mistMaterial` (GPU-animated puffs + RAINBOWS: primary 40.4–42.4°, secondary 50–53°
    off the antisolar point, sun 0.0–0.72 high, no rain).
  - falls.ts JungleFalls: scan 1 Hz (small ≤ 4.5 km × 14, great ≤ 9.5 km × 2), sample once per site (sampler: weight ≥
    0.45, dry pool, real drop ≥ 0.4 H / great ≥ 0.85 H), free-fall path clamped off the ground profile, creek / shelf /
    outflow / pool level (lowest rim − 0.5), sliced rebuild (ctx.tasks) into water + mist + cave-roof meshes (≤ 3
    calls), roof = jagged plug mesh + streamed cuboid (ctx.colliders.addStatic). Spray (fx.splash), FallsRoar
    (WebAudio), curtain crossing → splashes + slow-mo (great). `nearestGreat`, `ensure`, `listAround`, `aimPoint`.
  - temple.ts JungleTemple (SiteStreamer kind 'temple', view 1.9 km): `templeAt` per 3.4 km cell (55 %, 12 % great):
    highest of 5 hashed candidates passing jungle / coast / river / ravine / falls tests, footprint range ≤ max(7,
    0.12 side), stairs face downhill. ONE InstancedMesh of unit cubes (ic.flat): cores, shell blocks (ruin: missing /
    askew), stair steps + balustrades, the golden shrine; one fixed body (tier cuboids, inclined stair slabs, shrine);
    D03 register (tiers + shrine chain, stageDelay). `damage.hit` → `hit()` pops shell blocks as D01 debris (≤ 14 per
    hit), a third of a tier's shell gone → breakSegment; shrine hit → idol. Moved-detection compares D03 frames to rest.
  - balls.ts StoneBalls (≤ 8 pooled, 6 m / 60 t, push to 15 m/s for 21 s, breakAt + D01 crush outside the temple
    footprint, Fixed at 22 s, cleared on restore / cleanup). parrots.ts ParrotFlock (one GPU flock ≤ 200, 30 s).
    Canopy burst: `damage.hit` explosion ≥ 20 m in the jungle → parrots + an expanding breakAt ring (0.7 → 1.7 R).
  - Commands `falls [list|go [air|car|top]|near|info|stats]` (aliases waterfall, thunderfalls), `temple [info|go|blast|
    collapse|idol|list] [great]`, `idol`, `canopy [r]` (alias parrots); target words falls / thunder / curtain /
    waterfall + aim provider; places jungle.thunderfalls / jungle.temple (+ background showcase searches); God → World →
    Jungle (+5 buttons); Codex B06; fragment B06.md; events jungle.idol / jungle.canopyBurst / jungle.templeCollapse.

- **B06-b jungle extras** (2026-12-17, v945 + camps): all in `src/features/biome-jungle/` unless noted.
  - `farfalls.ts` FarFalls: every great fall within `CFG.farFalls.reach` (36 km, ×0.55 low) → ONE W04 far model
    ('jungle.farFalls', curtain both faces + 3 spray blobs, ~330 tris, scale = drop / 400, yaw = atan2(ux, uz));
    each site checked once (sampler weight + 3 heights, one per frame); keys in `falls.shown` are skipped (the far band
    fades in from ~9.85 km; live Thunder Falls view raised to 10.2 km to overlap).
  - Afternoon storms: `BiomeInput.stormHours {build, peak, clear, chance}` (types.ts; jungle 14 / 16.5 / 18.5 / 0.8).
    Weather.ts `diurnal` + `diurnalStep()` (auto only): climbs LADDER clear→…→storm (≤ +2 ranks per step, transitions
    0.35 game-h clamped 6–90 s), holds the storm, steps down for 1.5 h after `clear`; blocks random changes while it
    runs (remaining ≥ 20 s). Day roll hashed from clock.day. Environment feeds hours/day/hourSec, sets `diurnal` from
    the dominant biome (weight > 0.45), toasts on build-up / break; `env.stormCycle()` (api.ts). Command `afternoon`.
  - `lianas.ts` Lianas: `scatterNear('jungle.jtree' / 'jungle.kapok')` every 1.5 s → hashed pairs (ABSOLUTE keys) →
    ONE indexed vc.flat mesh (11 rings × 3 sides per item, rebuilt only when the set key changes), 20 % low vines
    (lowest point ~1.3 m: cars snap them), dangling strands; snap by focus speed > 5 m/s within 1.7 m, blasts (via
    Jungle.onHit), `restore` on damage.restored. Off on low. Scatter.ts `near()` now skips TREE instances whose rank ≥
    the quality density (not drawn) — fixes chimney smoke / vines on invisible things.
  - Camps: pure `campAt / campCached / campClear` in gen/jungleSites.ts (4.6 km cells, salt 5410–5436, flattest of 6,
    river 60–260 m preferred; `campClear` in jungleClear → clearing R 34 m). `camp.ts` JungleCamp (SiteStreamer kind
    'camp', view 1.4 km): cubes + 8-gon cylinders (ic.flat) + lamps (basic, instance colours, beacon blinks) + balloon
    = 4 draws; D03 segments hut 0, mast 1–3 (links ground→1→2→3), tower 4; fixed body (segment cuboids + helipad).
    Drums chain through their own blast's damage.hit → Jungle.onHit → camp.hit (queued with delays, blown in update).
    Command `camp [info|go|fuel|mast|balloon|list]` (alias researchcamp), place jungle.camp, 3 god buttons.
  - Codex B06-b, fragment B06-b.md, gca.json jungle { camps, lianas, lianasSnapped, farFalls, stormPhase }.
  - Follow-ups: lianas don't sway in the wind; a felled tree's vines just vanish (no hanging strand); the free balloon
    has no collider; camp hut stilts are part of the hut segment (it drops as one box).

- **ASK-T1-mxr3fqsy teleport corridor cost** (2026-12-17; neon titans were done by T4's `warmRegionJob`, ASK-T1-mxr2b6m4): cached-only ("peek") highway corridor queries on the main
  thread. `corridorsInRect(…, peek)` (marked T3 hook in T5's corridors.ts: `peekRoute` instead of `getRoute`, skipped
  cold routes counted in `peek.missed`) → `fetchCorridors / CorridorSet.forRect(…, peek)`. Users: `giantsAround(…,
  extras, peek)` (Giants.ensureAround passes true; giant rules only, not the W05 extras; provisional cells are never
  memoized in CELLS, the worker block replaces them), `Terrain.corridorsAt`: exact within `CONFIG.terrain.exactCarveRadius` (700 m) of the focus,
  else peek + PROVISIONAL cell (`corrProv`, rebuilt ≤ 1/s or at once on an exact query). `terrain.setCoarse(on)`
  (env trackCamera AGL) / `setExact(on)` (ref-counted, exact wins: T3 hook in coreCommands `groundAt` = teleport /
  spawn arrival, where the focus still sits at the departure point).

- **B08 Arctic tundra & glaciers** (2026-12-17, v985 / v993 / v998): def `defs/b08-arctic.ts` + pure `gen/arctic.ts`
  (tundra 0–150 m + pingos (700 m Worley, 15–40 m, crater 35 %), highlands (16 km fbm) with `megaMountains(1100, 6000)`
  and glaciers in the W01 valleys (floor + 40 m) + tongues toward the sea, ice caps per 28 km cell (60 %, R 6–12 km,
  `1500·(1 − d/R)^0.6`, lobed); shade paints the low snow itself (snowLine 900 = shader snow only high), scoured
  tundra patches, 'ice' style on caps / glaciers with crevasse stripes. `water.ice: true`.
  - SEA ICE render: `src/world/env/seaIce.ts` (leaf): `SEA_ICE` {live, weight, solidAt, groundAt, top 0.12},
    `SEA_ICE_UNIFORMS` (uIce x shown / y lift / z crack glow, near + FAR crack masks, leads texture) shared by both
    ocean materials; Ocean.ts one branch (`seaIceAt`: leads = contours of a seeded 64² RGBA noise texture, its CPU twin
    `leadAt`), waves × (1 − 0.97 ice). Environment.applyBiome: weight = Σ def.water.ice → uIce.x (only while live).
    `env.bakedWaterDepthAt` (api.ts) = the ocean's near-field bake.
  - Live `src/features/biome-arctic/` (feature `arctic`, postVehicle): `crackMask.ts` (ABSOLUTE toroidal R8 mask, 2 m
    texels 256² (low 128²), strips filled ≤ 1 ms/frame, segments ring 6000 + holes re-stamped on move; far mask 16 m
    texels 4 km, no leads), `iceSheet.ts` IceTiles (rows 8 m × runs cut at 2 m from the mask, fixed parentless
    cuboids top = level + 0.12, ≤ 160, recentre 32 m, 8 rows / step; level = the water body under the focus; off above
    260 m AGL; T6 thin-ice sheets are gaps), `floes.ts` (≤ 16 buoyant slabs + pressure-ridge rings, vc.flat instanced),
    `bergs.ts` (520 m cells 32 %, 3 shapes = 3 draws ≤ 4 km, hull collider + D01 ice ≤ 320 m, shatter), `station.ts`
    (20 km cells 75 %, 180–700 m inland, 4 draws, D01 per piece: tanks explode/chain, mast topples, radome rolls,
    transformer → lights out; `overload()`), `iceRoad.ts` (flags + snowbanks, station road along the coast + the
    quake road), index.ts (quake: hole 0.6 R + tips at 300 m/s game time, open near 1.6 R; loads every 0.2 s: > 40 t
    and < 20 m/s for 2.6 s → break-through (hole 10–40 m, nose-up angvel, `waterEntry`); aurora storm = hashed night
    counter 1/3 clear nights → F16 `spectacle.aurora = 'storm'`, overload after 14 s within 2.5 km of the station).
  - Hooks: O01 WaterSystem / buoyancy / Terrain.surfaceAt treat `SEA_ICE.solidAt` as ground; T6's `ICE_HOOK.gripAt`
    re-chained every frame (ours wraps theirs: 0.25 / heavy 0.4); T3 hook in T1's coreCommands `groundAt` →
    `SEA_ICE.groundAt` (teleports / spawns arrive on the ice, planes on their gear).
  - Commands `arctic [status|go|sea|icecap|clear]`, `icequake [r] [ahead]` (alias seaquake: road + 2 fleet.boxtruck +
    blast 1.3 s later; off the ice it teleports first), `jumboice [type] [speed]` (alias breakice: spec's `thinice`
    is T6's alias), `station [go|info|overload|blast]`; places arctic.sea / thinice / station / icecap; targets sea
    ice / frozen sea / ice cap / station / radar; God → World → Arctic (6); Codex B08; fragment B08.md.

- **B11 Mirror salt flats** (2026-12-17, v1075–v1111): def `defs/b11-saltflats.ts` + pure `gen/saltflats.ts` + live
  `src/features/biome-saltflats/` (feature `saltflats`, slot fx; `ctx.features.saltflats`).
  - H0 per W02 site: `SaltHook` installed by field.ts at import (sites of the salt biome in its ring + the ring inside,
    5×5 windows; forced worlds = every lattice-2 site, level FORCED_LEVEL 8); memo per 16 km cell; level = continentalness
    at the site centre (6–56 m), ramp over 7 km around the bisector of two touching salt sites. The def UNDOES
    rawHeight's coast lift exactly: `beachLift` + `cliffBoostBase` now live in saltflats.ts and height.ts calls them
    (same arithmetic, byte-identical). Border hills only where the def's weight < 0.9 (`g.w`), ponds at w 0.88–0.99.
  - Mirror = terrain style 1 (material.ts `MIRROR_FNS` / `MIRROR_BRANCH`, key terrain-ground-v7): analytic sky for the
    rippled reflected ray (SKY_UNIFORMS bound by object; stars from the flat ray), planar RT on top (premultiplied),
    Fresnel 0.35→0.95, vertex colour tints the film, 25 % dry hex crust (none in rain: uWetness), craters
    `MIRROR_UNIFORMS.uSaltHoles[8]` (ABSOLUTE). The reflection is EMISSIVE, material rough (no double env reflection).
    `addTerrainFar(shader)` (material.ts) = terrain haze + W04 far squash for any feature mesh drawn to the horizon.
  - reflect.ts: 2nd render of the scene from the mirrored camera (oblique near plane) into a HalfFloat RT (½ res high,
    ¼ medium), ONLY when the main pass goes through the post chain (`engine.sceneTarget`: same programs, no compile),
    weight > 0.3, camera above the plane. Layer 9 = what's reflected: allow-listed owners (CFG.reflect.owners*), 'env.clouds',
    'terrain.giant*' meshes and EVERY light (lights are layer-filtered in three: a missing light = new light hash =
    program recompiles). Only the reflected top-level subtrees get updateMatrixWorld (scene.matrixWorldAutoUpdate off
    during the pass), shadow autoUpdate off, background null. Its draw calls are NOT in renderer.info (Engine resets
    before the main pass): `gca.json().features.saltflats.reflection.calls`. Spec's medium "twins" not built (the RT
    with a short owner list does the job, incl. the cumulus).
  - strip.ts SpeedStrip: Strip pose pure (`stripOfSite`: 6 hashed bearings × centre nudges, first whose ends + quarters
    have salt weight ≥ 0.97), 28 km (20 timed + 2×4 runoff), road = 2-vertex rows every 100 m (sampleTerrain, sliced in
    ctx.tasks owner 'saltflats.strip'), procedural lines from `aRoad`, polygon offset; gantries 1 instanced draw, split-
    flap digits 1 instanced draw (glyph atlas, aGlyph per instance, flip = y-scale), gates topple (impact on their
    colliders tagged `data.saltGate`, or damage.hit), fixed colliders within 600 m (standing / fallen sets). HUD div
    (fade-cine). Command `speedstrip` (alias saltstrip) — `strip` is T5's Jackpot Strip (the duplicate was a boot
    error; T1 renamed it too in HEALTH-1065-b).
  - joust.ts: far = the fleet's own batches (semi + tanker trailer / schoolbus) moved by hand + 2 far-squashed headlight
    flare points; hand-off to `trucks.spawnAi('tanker', …, snap false)` (holdHeading) / `fleet.spawn('schoolbus', cruise)`
    within 360 m once a ground raycast hits; jumbo = `skyTraffic.adopt` + `control()` (level at +4.6 m, 80 m/s). Slow-mo
    0.3 for 1.5 s real at < 70 m closing > 45 m/s; contact < 14 m → the tanker trailer `explode()` (V03 death).
  - shatter.ts (damage.hit ≥ 10 m on salt weight > 0.5 → ≤ 24 CPU-ballistic hex plates of a 120 pool, 1 draw, dust ring,
    crater uniform), mirage.ts (superior mirage billboard 15 km ahead, anchored; fades by 3 km; 1/5 hash → lone 180 m
    tower with a fixed collider < 600 m, topples on a ≥ 12 m blast), stripnav.ts (nav edge per strip within 40 km,
    keeps the spurs within 4.5 km routed), `gen/saltflatSpurs.ts` (spur gates `g:speed.<id>.a|b`, cls country) imported
    by src/highway/net/net.ts (T3 hook).
  - Commands saltflats [crack r], speedstrip [go|info|fell km], joust [tanker|bus|jumbo] [km]|stop|info, mirage
    [on|tower|off]; place saltflats.strip (lazyPlaces); target speedstrip; God → World → Salt flats (6); Codex B11;
    state features.saltflats; event saltflats.gate. Fragment B11.md.

- **B13 Crystal fields** (2026-12-17): def `defs/b13-crystals.ts` (pure: `crystalHeight` plateau 150–400 + terraced
  mesas + basins, `crystalShade` quartz sand / cyan-pink-violet casts / milky basins / banded mesa walls, ground style
  'crystal' everywhere) + live `src/features/biome-crystals/` (feature `crystals`, slot fx, `ctx.features.crystals`).
  - Giants: `colossus` REDESIGNED in giants/models.ts (7 hex prisms, `prism()` helper exported: foot / body / tip parts
    flagged `crystal: true`), new `crystalNeedle` + `crystalTower` (rules NEEDLE_RULE / TOWER_RULE in the def,
    `latest: true` → no other rule's salt moved; colossus keeps its old rule slot). `GiantPart.crystal` → build.ts adds
    +2 to aGlow → giant material decodes `vCrys` (roughness 0.16, metal 0.22, sun glint, dusk glow, pulses). Brittle
    by design: hp 6000 / 4500 / 1500 + the live module shatters any crystal giant whose FOOT a blast reaches.
  - W04 additions (Giants.ts): event `giantShatter` (src/terrain/events.ts, every shatter incl. landmarks: id, kind,
    biome, LOCAL base, height, radius, yaw, scale, blow dir, extra) and `giants.breakNow(id, dx, dz, quiet)` (break by
    rule, no demolition blast; quiet = no toast), `giants.lean(id, dx, dz, theta)` (standing non-D03 only: the cracking
    crystal tilts before it bursts; one full refresh per call). No W04 toast for giants < 70 m any more (cascades).
  - Materials (material.ts): `CRYSTAL_UNIFORMS` (4 pulse rings, LOCAL x/z, radius, width + rgb/intensity), `crystalPars`
    (crPulse / crGlint / crDusk; declares uTime / uOrigin only when missing), `CRYSTAL_EMIT`; glass material v2 (scatter
    crystals sparkle + pulse), giant material v4, NEW `createCrystalMaterial(name)` (vertex/instance colours, terrain far
    squash + haze). Ground style 7 rewritten (hashed facet glints toward the sun + cyan/magenta specks glowing at night).
  - Builders: leaf `models/crystalPrism.ts` (`pushPrism` hex prism soup, `soupGeometry`), `crystalCluster` (scatter,
    near-white so rule tints colour it), `geode` (partsGeometry, glow), `crystalArch` (+ exported `crystalArchGeometry`).
  - W05 landmarks APPENDED: `prism` (The Prism, 340 m × 1.12–1.22, flat lathe top facet), `singingRing` (pad 160),
    `crystalCathedral` (sites/b13Models.ts), BIOME_LANDMARKS.crystals + BIOME_NAMES.crystals.
  - Live: shards.ts (ONE instanced pool 150/400/600, 5×5 ground grid per burst, landing height predicted at spawn,
    D01 impact per 40 landings, chunks = crush, glitter 60 s), resonance.ts (jobs ABSOLUTE, chains, `tagged` ids for our
    own breakNow, ≤ 1 break / 0.1 s, depth 4 / low 2, ≤ 40, scatter `crystals.crystal` via scatterNear + breakAt
    'shake'), pulses.ts (the 4 uniform slots), prism.ts (additive ribbon ShaderMaterial, instance matrix = start / axis ×
    L / width), arches.ts (graph edges, arc-length spots hashed from the edge's ABSOLUTE first point, crystal weight ≥ 0.6,
    no bridges / cuts / tunnels, capsule leg colliders + D01 within 450 m, breaks queued — never inside D01), sound.ts
    (bells / hum / shatter / tinkle / charge on `ctx.audio.ac`), lightning rods in index.ts (stormstrike
    `targeting.providers`, `strike` event → 3 s violet charge → breakNow + nova; 15 s cooldown).
  - Commands crystals [status|go|rain|rod|arch [break]|clear], prism [go [air]|top|force|status], archroad [speed N],
    resonate; places crystals.prism / crystals.archroad (lazyPlaces, no sync giants job); target words prism / colossus /
    crystal; God → World → Crystal fields (5); Codex B13; state features.crystals. Fragment B13.md.
- **B13-b Crystal fields extras** (2026-12-17), all in `src/features/biome-crystals/`:
  - shards.ts state BODY: the nearest big chunks of a burst within `shards.bodies.range` 350 m (≤ 4, low 2) get a
    dynamic Rapier body (convex hull of the 5-sided shard prism × instance scale, mass clamped 2.5–45 t, CCD), the
    instanced slot reads the body each frame; a speed drop > `impactDv` = crush + dust; after 9 s (or asleep) → Fixed
    (collider stays until the glitter fades, slot→record map `bodyOf`); impact event tag `data.crystalChunk` ≥ 14 m/s
    or `blastChunks` = bursts into shards (queued, never inside physics callbacks).
  - Gorges: PURE leaf `src/terrain/gen/crystalGorge.ts` (6 km cell, chance 0.55, 1.8 km × 150 m, walls 85 m, gorge
    entirely inside its cell → one memo lookup per sample) carved in `crystalHeight` before the plate fade.
    bridge.ts: per gorge where crystal weight ≥ 0.85 + rims ≥ 50 m above the floor → 200 m deck of 10 slabs
    (InstancedMesh) on a prism arch (merged mesh), fixed body (3 cuboids per slab) + a D01 per slab; arch blast →
    unsupported slabs (cantilever 3) fall as bodies (≤ 4) and burst on the floor; xylophone notes per slab.
  - sites.ts `SiteLattice`: own lattice per kind (cell, chance, tries judged by natural ground + crystal weight ≥ 0.85),
    cells settle in ctx.tasks one try per call; `near(…, sync)` for commands.
  - mine.ts (cell 8 km): outcrop + twin portals + headframe group + gantry + heap, rail loop (150 m straights, hidden
    turn inside the rock, rails at smoothed ground heights with trestles), 6 carts (2 instanced draws), kinematic
    bodies within 350 m (tag `data.mineCart/mine`), derail (→ dynamic, tracked) / pop; cave-in (blast at the portals)
    = rubble mesh + nova shards + headframe topple (θ'' = 3g/2H sin θ; also D01 on its own). Built as a generator in
    ctx.tasks.
  - observatory.ts (cell 11 km, highest flat spot): drum/annex/dish static, dome group (azimuth) → scope group
    (elevation) → lens + additive beam; phases idle/aim/charge/fire/cool/dead; hits crack crystal giants through the
    module's `crack` (host interface); D01 3.5k hp (onHit > 40 → fires back at the player, near miss), destroyed → dome
    = dynamic convex hull body (Fixed after 12 s). Context button `crystals.lens`.
  - Commands crystalbridge / crystalmine / observatory (+ `crystals bridge …`), places crystals.bridge / .mine /
    .observatory, 6 more God items, CFG.bridge / .mine / .observatory / shards.bodies. NO 'mine' alias (desert owns it).

- **B10 Swamp & bayou** (2026-12-17, v1162 / v1167 / v1174): def `defs/b10-swamp.ts` + pure `gen/swamp.ts`
  (`swampLand`: plain 0.35 + 1.6·fbm(210) + 0.7·n(1900) → ~25 % flooded forest; bayous = warped noise zero-lines
  (scale 1300, half-width 14–44, bed −1.25); sloughs (480, masked, −0.7); ponds on a 380 m Worley lattice (50 %, R 32–105,
  −1.55; `pondQ`); `SWAMP_LAST` = chan / chanW / slough / pond of the last call). Rivers 0 / lakes 0 (W01 levels would
  float above a 1 m plain), seas 1. Builders `cypress` (3 LOD, moss curtains minor), `stilthouse` (`stiltHouseParts`,
  STILT, STILT_FLOOR), `boardwalk` (`boardwalkParts`, WALK, WALK_DECK, walkSag). Scatter (7 calls): cypress, knee, reeds,
  lilypad (`float: true`), snag; cluster fishingShack (solid stilthouse + boardwalk).
  - **Wetland water** (W03 `wetland` flag): `gen/waterGlow.ts` `wetlandAny / wetlandOf`, `gen/wetland.ts` `wetlandAt`
    (mix share > 0.5) + `wetlandDepthEstimate` (swampLand). Hooks: `waterInfoAbs` (h < 0 in a wetland → kind 'sea', id
    'sea', level 0), `oceanDistanceAbs` (12 + 10 × estimated depth), Environment's sea-body filter (`|| wetlandAt`).
    NEW `ScatterRule.float` (scatter.ts placeRule: y = water level where h < it), `BiomeInput.water.clear` (opaque depth:
    Environment `bClear` → `Ocean.biomeClear` × clearDepth), `fog.nightMist` (Environment: the dawn mist also 20:30–05:30).
  - W05: appended landmark type `grandCypress` (model `lm.grandCypress`, 130 m, fells), swamp table → grandCypress 3 +
    waterTower 1 (was templePyramid / statue).
  - Feature `src/features/biome-swamp/` (feature NAME `swamp`, slot postVehicle): `mud.ts` (V01 fallback: visual sink of
    `vehicle.object` after the vehicle's update, linear damping ramp, mud spray, swallow after 10 s stuck → requestReset;
    TODO(V01)), `sites.ts` (gas pockets 60 m lattice, `riverboatInCell` 6 km, `villageInCell` 5 km, all hash + swampLand),
    `gasflash.ts` (bubbles round-robin, ignition via damage.hit explosion / beam / electric, 2 pooled sheet meshes
    (curtain + carpet, 56 rays clipped to the water, shader-animated), D05 seeds on banks, D01 fire annulus, fuelFire),
    `wisps.ts` (8 wisps × 3 ghosts in ONE Points draw, ABSOLUTE anchor guiding to `nearestRiverboat`, swirl + cooldown,
    shot → `gas.ignite(force)`), `kit.ts` (instanced cube / cyl kit with D03 writeSeg), `boat.ts` (SunkenRiverboat:
    2 draws, fixed body, D01 hp 3500, chip ≤ 8 pieces per hit, shatter → ≤ 30 debris bodies + gas), `village.ts`
    (BayouVillage: houses from stiltHouseParts as D03 segments, walks = fixed cuboid + D01 each → ≤ 20 plank bodies, fuel
    tank D01 explodes → onTank → gas, lamps = 3rd draw, `burn(ax, az, r)` from the gas edge), `planes.ts` (SwampSkid on
    `planes.currentTracked.body`: drag, slew, nose-down, wingtip dig → cartwheel). Sites streamed by the jungle's
    `SiteStreamer` (kinds boat / village). Commands `swamp [mud]` (bayou), `gasflash [r]` (swampgas), `wisps` (wisp),
    `village [go|info|burn|tank|list]` (bayouvillage), `riverboat [go|info|blast]` (sunkenboat); places swamp.village /
    swamp.riverboat (lazyPlaces, only while near); target words riverboat / wreck / village / bayou; God → World → Swamp
    (6 buttons); Codex B10; fragment B10.md; events swamp.gasflash / swamp.wisps / swamp.skid.

- **B10-b Swamp extras** (2026-12-17, v1189 / v1194 / v1197):
  - Airboat = NEW feature `src/features/airboat/` (slot postCamera, mode `airboat`, playable `swamp.airboat` group Ships):
    Airboat.ts (one dynamic 900 kg cuboid, 4 corner buoyancy springs from `terrain.waterInfo`, fan thrust, quadratic
    drag, keel slip, low friction → slides over mud/grass, rudder torque works at a standstill, righting torque, prop
    wash `ragdollHit/throwAt` behind, bow bowls people, Δv hits → D01 impact, > wreckDv / X → D01 explosion
    legacyEvent), model.ts (merged vc.flat + spinning prop + blur disc), Roar('rocket') sound reused from absurd/sound,
    own chase cam, driver = characters 'sitPilot'. index.ts: boarding scan (0.2 s, car/foot) of `village.airboats`
    (village.ts `airboatPose / takeAirboat`, re-hidden after restoreAll) + the parked loose boat; ctx.carInteract chain
    (F in a car), context button 🛶, phone r1 FULL / r2 STEP OFF; exit = foot on its deck, boat stays parked (despawn
    > 2.2 km → back to its jetty). Commands `airboat [go|here|board|exit|wreck|info]`, Codex B10-b. NOT a T7 ship type
    (TODO(SH01/SH02) in index.ts header): T7 could add an `airboat` ShipTypeId later and this can hand over.
  - Lift bridge: `sites.ts liftBridgeInCell` (7 km, Newton walk onto a bayou centreline with chanW ≥ 26, shortest
    bank-to-bank of 12 bearings, gap 40–170), `liftbridge.ts` (Kit segments: 2 towers, 2 counterweights, the span;
    span = kinematic body moved in pose(); auto-raise for mode airboat/ship/sub within boatReach; D01 per tower + span;
    tower falls about X into the water, its counterweight drops; 1 tower left → span TILTS about the held end into a
    ramp, 0 → drop flat), 🔔 context button (Swamp.nearLift), command `liftbridge`, place swamp.liftbridge.
  - Pump station: `sites.ts pumpInCell` (6 km), `pump.ts` (hall seg slumps + 3 pipe geysers, chimney seg topples −x,
    transformer yard arc = electric D01 (lights the gas), diesel tank explodes; outlets gush via fx.mist while running),
    command `pumpstation`, place swamp.pump. Codex B10-c (lift + pump) in biome-swamp/index.ts.
  - W05: types APPENDED `rustyWaterTower` (swamp table + def), `swampRiverboat` + `liftBridge` (proxy kinds
    'riverboat' / 'liftbridge' added to sites/types.ts; lattice `proxyOf` checks BOAT_CELL / LIFT_CELL sites after the
    violet ones, imports features/biome-swamp/sites.ts (pure)). Riverboat shatter / tower fall / hall → markRuin.
    landmarks `landmark fell` on those proxies names the swamp commands.

## Gotchas
- Python `open(p, 'w')` on Windows writes CRLF: always pass `newline='\n'` when patching files with python.
- terrain/material.ts `addHaze` injects HAZE_PARS, which already declares `uniform float uNight` (fragment). Never
  re-declare it in a chain() injection of a hazed material (river + lake did → 'redefinition', program invalid,
  water invisible; fixed for ASK-T6). GLSL has no redefinition guard: grep HAZE_PARS before adding a uniform.
- Import cycles (TDZ at boot): the :5999 preview is the Vite DEV server (native ESM: reading a cycle partner's
  let/const/class/default before it evaluated THROWS → stuck at 0 %). `vite build` (smoke, perf, Netlify) turns every
  top-level binding into `var` (undefined, silent): smoke runs never see it. Never read a glob member or a cycle
  partner at module top level; registry.ts (BIOMES) does, so defs must never import (even indirectly) the registry.
  Feature folders load alphabetically (loadFeatures glob) before Terrain: a feature's direct import enters a cycle first.
- B03: the forest def's masks call `forestClear` → `sampleTerrain` inside a scatter mask (memoized per 2.5/4 km cell).
  Safe because ruleCandidate consumes INFO before the masks and height.ts' scratch is per call; never call it from a
  def's `height()`. A leafTint model needs green-dominant leaves and r ≥ g bark (the shader's test).
- W04-b: D03 settles every landed piece on its OWN box: keep the top segment's box near the trunk's thickness (a fat
  crown box props its piece up → a step at the joint). D03 drops (instead of toppling) a block whose AABB width × 1.2
  exceeds its height: keep falling boxes slim. Each run draws the whole model's vertices (clipped by fragments).
- W06 mods: scatter is NOT regenerated for modifiers (things in a scar are broken by `breakAt` instead; rocks
  outside a giant's D03 strip can float over a trench). `delta(R, x, z, h)` takes the running height (flatten).
- W06 relief: `megaMountains`' slope is set by peak / scale (first octave ≈ peak·1.8·|∇v|/(2.6·scale)): 5000 / 14000
  gives ~40° median above 1.5 km; a smaller scale makes 60°+ walls everywhere. Never put a canyon floor on `top` with
  terraces in it (pass a smooth `floorRef`), and keep every carve a max/min of continuous terms (no switching).
- W04 far squash: with the horizon on, seabeds / ring seas (y < −0.8) get a 0.3 % farther depth inside the squash
  zone (terrain ground shader), else they z-fight through the squashed ocean at 8–14 km from altitude. Anything new
  drawn beyond 0.6·far must use `farSquash` (src/terrain/horizon.ts) or the squashed land covers it.
- W04 falls: never query `terrain.heightAt` in bulk for far points (cold highway-corridor fetches cost ms each); use
  `sampleTerrain` (natural ground). Landing crush samples are queued (2 per frame).
- Ring distances: never hardcode km; read `CONFIG.terrain.rings.radii` / `biomeSearchKm()`. Float32 shader patterns
  from `vTWorld + uOrigin` quantize to ~6 cm at 700 km (fine for the ground styles; wrap periodic fields on the CPU).
- Map tiles at level ≥ 10 (≥ 1 km/px) must stay per-sample cheap: anything rect-based (corridors, pads, sites) per
  tile scales with the tile area (130–2,100 km). Terrain chunk keys (`ck`, 16 bits/axis × 128 m) alias beyond
  ±4,194 km; harmless while the caches only hold local chunks.
- `c` (sea distance) must stay CONTINUOUS: every early-out/gate in geo.ts is either exact or smoothly faded (a gated
  wobble or a fade-to-zero sea field made km jumps in c → terrain cliffs). Check with the bench `check` mode.
- Noise-sea distance = (thr − f)/√(|∇f|²+g₀²) near shores, linear proxy (thr − f)/g_T beyond ~2 km: the 6 km domain
  warp folds the field into 1 km channels where |∇f| → 0.
- `LatticeField` (256 m, bicubic Hermite, direct-mapped memo) replaces multi-octave smooth noise: copy corner values
  out before the next fetch (corners can share a slot). `Memo1` memoizes the 1-D coast functions (tile grids repeat x/z).
- Node bench: `node src/terrain/smoke/geobench.mjs map|bench|tile|check|probe|micro|places|rivers|sites|prof`
  (rolldown bundles the pure gen code; no browser). Timings are noisy on the shared laptop (±2×): compare in ONE
  process only if both versions are bundled; interleaving old+new code in one process skews the JIT.
- `rm -rf /tmp/...` is blocked by the auto-mode rules: use fresh dir names.
- Field bench: `node src/terrain/smoke/fieldbench.mjs lip|probe|line [--deg N]|lines|uniform|det|time|map|dbg` (a
  tiny rolldown plugin rewrites the registry's import.meta.glob). Results 2026-12-16: probe WRONG 0, outliers ≤ 2.9 %;
  worst weight jump per 10 m over 12 bearings 0.052 (bearing 40°: 0.023); uniform fast path 51.5 % of flight tiles vs
  a TRUE ceiling of 60.9 % (the spec's blend widths, up to 2.6 km between wide-relief ring-1 biomes, make ~40 % of
  that path genuinely blended: the spec's ≥ 85 % is unreachable there), 0 false uniform claims of 4.5k.
- fbm(·,2) on our Noise2 has max |∇| ≈ 8.5 per unit (median 2.4) and |Hessian| ≈ 93: Lipschitz bounds built on
  "~2" are WRONG. field.ts margins take the best of global-Lipschitz / local-gradient+Hessian / displacement
  bounds (each rigorous). A false uniform claim would put a step between W03 tiles: keep `uniform` exact.
- A 2-slot mix (top two minus the third) is continuous but gets steep across ring bands where a Voronoi border meets
  the fading inner ring; hence the 3rd slot. Pair blend widths must be symmetric (no dependence on which biome is
  nearest) or weights jump where the nearest flips: pairwise soft Voronoi Π sstep(−Bw, Bw, dY − dX).
- Forcing a biome: always through `terrain.forceBiome` (it re-sends CONFIG.terrain to the workers and resets caches);
  editing `CONFIG.terrain.rings.force` in ?debug only changes the main thread.
- W03 byte-identity: keep `temperate.ts` expressions and their evaluation order; Float32 info storage in tiles/chunks
  is part of the result (shading reads the rounded values). New biome-model types append to `counts` (hash the first
  16 for legacy comparisons).
- A def's `height()` must not call baseHeight/sampleTerrain (shared scratch state in rawHeight: RIV, GEN).
- Ids sort the biome index: non-B test defs use ids that sort after 'B27' (W03T) so B indices never shift.
- Draw budget: every 3-LOD model = up to 3 draw calls; keep ≤ 3 three-LOD models per biome (≤ 10 calls per biome).
- W07: district tints must rotate HUE (HSL, shorter arc) at constant luminance: a linear RGB lerp pink → toxic green
  reads khaki (the smoke run's horizon). Python edits on Windows: open with `newline=''` (or files turn CRLF) AND `encoding='utf-8'` (cp1252 breaks every non-ASCII character you insert: rolldown / Vite refuse the file).
- B02: never run the farmland shade / scatter code paths for temperate defs: every B02 branch is gated on
  `CDEFS[..].fields` / FieldOptions values whose neutral values reproduce today's expressions exactly (x × 1, w === 1
  → `farmMaskAt`). Companion pairing relies on equal ranks: a rule with `attach` places rank 0 (structures ignore the
  quality density, the companion bucket must too).

- B04: the ski-jump deck's side walls / caps must face the track (inner) / away (outer) / up: Kit.quad windings were
  inverted once (invisible walls from the deck). Never unregister a D01 destructible or remove its colliders' body
  inside its own onHit / onPartDestroyed (defer to the next update).
- B05: the def's height must never sample the terrain: every desert structure that shapes the land (basins, mine
  pits, craters) is hash + noise only (gen/desertSites.ts). Anything drawn on the salt floor checks `sampleTerrain`
  first (rivers, lakes, craters and biome borders bend the floor). Gauntlet cells are main-thread only (sampleTerrain).

- Far main-thread height / site queries: use the peek path (above). A far heightAt now returns uncarved ground near
  highways whose route isn't cached yet: anything placed for good from it (> 700 m from the focus) may sit off an
  embankment by a few metres; wrap a precise far placement in `terrain.setExact?.(true/false)`.

- B08: the ocean shader's ice needs the arctic module (SEA_ICE.live): `?no=arctic` = water, never ice without
  physics. Teleport arrival heights over the sea come from `SEA_ICE.groundAt` (coreCommands hook), not the seabed.
- B11: a second scene render (reflect.ts) must see EXACTLY the main pass's lights (tag them all) and render into a
  target like the main pass (post chain) or every material compiles a new program. A mesh drawn beyond 0.6·far needs
  `addTerrainFar` / FAR_SQUASH (camera far is 1500 m). Anything that must show ON the mirror below the horizon line
  can't be geometry under the plane (depth-occluded by the flat ground): reflect it through the RT instead.

## Decisions (W03)
- The forced biome stays `CONFIG.terrain.rings.force` (W02's field reads it); `CONFIG.terrain.biomes` holds the
  W03 knobs + `forceWave` + `genVersion`. God-menu choice always uses the wave (cinematic default).
- Weight-0 defs don't switch `needMix` on (a test garden must not cost the normal world anything).
- W03-b: structures break instance by instance in the BatchedMesh (chunk `structKeys` ↔ `structIds`); legacy types
  have a hand table in `scatterRules.ts` (houses squash = pancake, turbines topple with the rotor, boulders shatter,
  hay / bushes pop, fences shatter). Fire (kind 'fire') chars instead of felling / flattening.

## Decisions
- **`titan` command (settled, don't reopen):** `titan` = alias of W04's `giant` (src/features/giants/index.ts);
  B16's titan trees (T4) own `titans …`. T1 (ASK-T1-mxq1f8bt) asked to KEEP the alias (B16.md documents it). The
  `giantfell` rename of v250 is gone (undocumented → health FAIL). If the runner hands you ASK-T2-mxq10xbe or
  ASK-T1-mxq0vpce (the old "titan duplicate" asks): they are resolved, close with
  `node scripts/lanes/task.mjs done --nothing "resolved by T4 v243"`. `node scripts/health.mjs --static` FAILs on
  any duplicate or undocumented command name / alias: run it before landing a new command.
- O01: one ocean grid moves between bodies (sea ↔ the largest lake within 3 km, seas first) instead of one grid per
  body; other lakes keep their polygons. Body ids are strings ('sea' for every sea: all at level 0). Rivers render as
  strips at W01's level (≤ ~8 m) — W01's level function has ≤ 0.2 % slope, so "rapids" are mostly the seeded gorge
  sections (`gorgeFoam`) on narrow rivers + the spec's slope rule. Harbour sites come from the sea field only so the
  height function can dredge them without a cycle.
- B01: structures are decks over the water (no terrain pads), the ferry terminal sits at the promenade's end (west of
  the pier, spec said east) so the ramp launch flows from the promenade; dock sections tip kinematically (no dynamic
  body); a falling crane breaks into dynamic segments when it reaches its neighbour (no interpenetrating topple).
- Place ids are `sea.<id>` (Z00 kind.variant), not the spec's `sea:<id>`; `teleport 0_-1` also works (endsWith).
- Rivers use the existing valley noise (not a new 14 km field) so they lie in valleys; they dry out 1.5–3.5 km before
  the part-3 city coastline (old = 1) so the city coast stays exactly as it was.
- Narrows must be bottlenecks (open to ≥ 1.6× on both ends): ~3 within 45 km of the city (one strait at 16.5, 12.7 km).
- W02 **Halcyon discount → premium**: per 2° bearing the ring radius is r − D·clamp((r − 400)/(S1 − 400)) with
  S1 = far-shore distance, D = S1 − (radii[0] + widths[0]/2 + farShore) → ring 1 starts on the far shores (B06 jungle
  south, B09 volcanic south-west, B05 desert south-east). Since the ×10 rings D ≈ −27 km (a premium); the near part
  of the sea surface is still the B01 disc (12 km), the rest ring-0 Voronoi.
- W02: pair blend width capped at 0.5·cell (keeps the 5×5 site window exact). Outlier sites pick from the next ring's
  table with that ring's κ. B27 home 192° (W02/B23 tables; B27.md says 215).
- W02 seam borders: from 120 km (ring 1→2) outward; 12 % gaps; spires never in the sea or within r + 25 m of a highway.
- W02 card replaces the plain toast (`CONFIG.features.world.card = false` → toast "🌌 VIOLET FOREST · ring 2 · uncanny").

## Follow-ups
- **B10 follow-ups:** `scripts/scenarios/b10.mjs` not written (user rule). R02 levee data (`road.levee` etc. are data for
  T5). V01 should read `surfaceInfoAt().sink` itself (then delete mud.ts' visual sink). Wetland water is only exact
  within the near-field seabed bake (~1.5 km). Wisps: no obstacle avoidance. B10-b never seen running (no smoke run):
  lift-bridge approaches may float / clip on odd banks (ground sampled once at build), the pump outfall search marches
  ≤ 46 m for water, the airboat tuning (spring 19 kN/m, thrust 9.5 kN, dragQ 14) is by calculation only. Airboat has
  no horn / no gamepad-specific actions beyond the generic block; no T7 hand-over (SH01 could own an airboat type).
- **B13 follow-ups:** `scripts/scenarios/b13.mjs` not written (user rule). B13-b added chunk bodies, gorge bridges,
  mines, observatories (never seen running: no smoke run; first visit may need placement tuning — gorge rim check,
  mine flatness 18 m, observatory flatness 7 m). Roads may cross a gorge (highway decides bridge vs dip). 'crystalHum' / 'prism-chimes' ambience + the 'crystal' explosion style are data
  for F11 / F14 / F01. Arches exist only where the road graph has streamed (archroad falls back to `drive style crystal`).
  The glitter carpet is landed shard instances (not a ground decal).
- **B11 follow-ups:** `scripts/scenarios/b11.mjs` not written (user rule); the B11 tyre "salt crunch" one-shot and
  'stillWind' / 'mirror-calm' ambience are data for F11 / F14; R04 traffic doesn't drive the strip (it's a nav edge, not
  a Highways route); signal towers / salt cathedral = W05 radioMast / crystalSpire (no own models); the strip is drawn
  only for the nearest site (one at a time); joust stand-in is hidden beyond the camera far (only its flares read
  there); low quality has no object reflections (analytic sky only).
- B04 follow-ups: resort chalets / hotels have no D02 interiors (D03 boxes only); no access road to the ski jump gate
  (`skijump` places you there; R01 spurs could lead to the resort); the cable car has no ride mode (no camera in a cabin);
  `scripts/scenarios/b04.mjs` not written (user rule: no scenario scripts); S08 picks its own dams (no B04-specific
  250 × 600 m dam above a resort); 4 of 12 bench resorts have no cable car (no clear 1.5–2.5 km line); far silhouettes
  of the jump (W04) not done; cows / cowbells are data for C05 / F11.
- **B05 follow-ups:** heat shimmer POST (postFx owner) not done (the salt road has its own mirage band); V04 drivable
  haul trucks are data only; `scripts/scenarios/b05.mjs` not written (user rule); F01 "orange dust skirts" explosion
  style; mine trucks are kinematic boxes (no wheels physics). S12 rocket = T5's (asked them to add biome 'desert' to
  place.rocket and keep clear of basins / mines). The salt road is a nav edge (B05-c) but NOT a Highways route: no R04
  traffic on it, `drive road` doesn't find it, the far gate's onward roads exist only within the streaming radius.
  G10 is otherwise NOT built (only the sandstorm kind): blizzard /
  thickFog / hail / moods / eclipse / the time page are still G10's.
- **W05 follow-ups:** near band is still one InstancedMesh per landmark type (≤ 2.5 km: few). `landmark random` beyond
  30 km computes the cell on the main thread (corridor fetch: can hitch on a cold region). Lake City ferry line /
  airport climb-out / city sea front are kept clear (lattice `blocksLane`). W05-b: pads have no own ground style
  (gravel / paving would need a tile attribute); the stump has no collider (near: D01 rubble pile); a proxy ruined
  while out of the giants' site list is not marked; the arch silhouette pops at 7 km (no dither between the real
  arch and the proxy). Duplicate `landmarks` command with T2's wondersUi (asked T2 to rename theirs).
- **E01 → W06/B09 (T4 FYI, decided):** KEEP T4's marked `TerrainMod.shade` hook (mods.ts `modShade`, biome.ts shadeAt
  blends VOLC_ROCK/VOLC_ASH): it early-outs on `SHADED === 0` + the global bbox, so it costs nothing; don't fold it.
  B09 must expose `ctx.features.volcanoes` matching E01's duck type (src/features/eruption/volcanoes.ts `B09Like`,
  `fromB09`): `near(ax, az, r)` ABSOLUTE → records `{id, name, ax, az, baseY, coneR, peakY, craterR, rimY,
  craterFloorY, lavaY, state, island?, sectors?}`, `get(id)`, `setState(id, 'rumbling'|'erupting'|'blown'|'dormant')`,
  `ventPoints(id)` ([{x,y,z}] or flat ABSOLUTE triplets), `fallLines(id)` (ABSOLUTE point arrays), `blowApart(id, {x,z})`.
  Until B09 lands E01 raises its own W06 cones. B09 owns the `volcano` / `volcanoes` commands (E01 registers none);
  `volcano blow` → `ctx.features.eruption.erupt(id, 'paroxysm')`.
- **B08 follow-ups:** `iceCliffsInRect()` NOT built (E06 finds its own fronts on its lattice and works); other lakes
  than the active body don't look frozen (T6 auto-freezes arctic lakes within 1.5 km); no ice shadows on the ocean
  (the ocean shader has no shadow map); ridges have no colliders; floes don't refreeze; W05 landmark data only (Table
  Berg = W04 berg giants); `scripts/scenarios/b08.mjs` not written (user rule); trapper-hut smoke / depots not done.
- **B06 follow-ups:** (far falls / lianas / research camp / afternoon storms: done in B06-b) D05 "fuel × 0.4 when wet" is T6's; `scripts/scenarios/b06.mjs` not written (user rule); W01 rivers never fall (the
  falls are their own massifs); the temple stairs are one inclined slab per tier (balls ride them; cars can't climb
  56°); `bridge go/cut` = `ropebridge go/cut` (`bridge` is T5's S08 command). Rope bridges: tower-karst gaps would
  make more bridge sites if `ropeBridgeAt` got a second candidate source (`evaluate()` takes any axis). The violet streamer could
  move onto the generic SiteStreamer (identical logic). W05 should take the violet + jungle sites into its lattice +
  far silhouettes for the arch (built within 7 km only today). Lodge deck lamps ignore D01 blasts on the deck
  (rays / touch / onFall only). The dome is solid (hull) until it breaches: nobody walks inside.
- B14: F18 (T3) should make B14's lakes glow violet at night (def `water.glow` 0.8 is data nobody reads yet). The B14
  structures + arch / pillar garden are built (B14-b, above). R02 (T5) reads `road`
  (lilac lines glowing, petals, lantern-pod lights); F11/F14 (T8) `ambience` (softWind, chimes, violet-dream). The
  spec's "violet within 13–16 km" is pre-×10 (ring 2 = 120 km).
- B03: W05 landmarks (Old Giant, viaduct, radio mast, timber dam) are def data only; R02 reads `road` (yellow centre line, gravel logging roads, timber bridges); C05 reads
  `fauna` (deer); V03 parked log truck at the camps not done; F16 god rays / W07 valley fog only via dawn mist.
- B02 follow-ups: W05 landmarks (grain elevator 60 m = S07 chain site, water tower, stone windmill, radio mast,
  Hanging Oak) are data in the def only; S03 big farms / S05 villages / R02 country roads read `structures` / `road`;
  C05 reads `fauna` (cows, sheep). Quality: orchards are rank-thinned (not "none beyond 300 m" on low), sails spin at
  any distance. Y14 replaces balloons.ts. D05 should use `terrain.fieldFuel` and char fields (stubble #2e2a26).
- B01 → SH01 (T7): swap the local ferry (ferry.ts `TODO(SH01)`) for SH01's `ferry` model on the same lane/schedule;
  ships can berth at `lakeCityHarbour().berths` (dredged 14 m). S07 (T5) may adopt the fuel dock as a chain site.
- B01: F11/F14 read `ambience` (gulls, lapping, rigging clinks are not played by anyone yet). `ferry go` moves the
  ferry only ~3 m in 10 s (realistic 0.1 m/s² start, the ramp-launch moment needs it): the spec's "≥ 50 m in 10 s"
  would need `CONFIG.features.lakecity.ferryAccel` ≈ 1. Low quality keeps containers in the batch (1 draw anyway).
- F05 (T4) switches `lightning strike tree` / Targeting to `treesNear` (their files): then no more probe-felling.
- O01 follow-ups: generic harbours (`harbourOfCell`) have dredged basins but nobody builds their quays / cranes /
  stacks yet (placements in the record: S05 / B01); B01's ferry lane is not in `shippingInRect` (it lives in
  biome-lakecity/lane.ts). The nearest river is 8.7 km from the start (W01 placement). F18 reads
  `CONFIG.env.ocean.biolum` (reserved) and should chain its patch onto `terrain.river` + `terrain.lake` materials.
  V05 (T6) can drop the hook and call `applyBuoyancy` itself; SH02 uses `env.waveHeightAt(x, z, level)`.
- W04 follow-ups: the ring job is ~4k × (sampleTerrain + shadeAt) in a worker (~0.1 s): measure `debugStats().pool`
  when quiet. `registerFarModel` is minimal (no LOD bands, far material, no culling). D03 giant hits have no per-hit
  debris (D03's onHit is empty). B12 / B13 / B08 tasks: add their own models (bell clusters, shelf fungi, spires,
  drifting bergs) to their defs' `giants`. T4: B17 / B19 / B26 replace the moved rules in their defs.
- W06 follow-ups: V01 (T6, asked): player-car CCD while `terrain.steepNear(x, z, 12) > 60`, killY relative to the
  ground (B15/B24 abysses). Scatter is still not regenerated inside modifiers (breakAt instead). Arches / ledges /
  caves exist only in the B05 desert (canyon field); no far silhouettes for arches (pop in at 9 km, hazed). Spires:
  the W02 seam spires stand in for `rock.spire`. Highways (T5) through 5 km alps may need longer tunnels. The B04 /
  B05 tasks own scatter, structures, sky, ambience there (the defs keep W06's height / shade).
- R01 (T5): drop lattice nodes in seas (c < 150) / long sea chords; noise seas start ~13 km out.
- U02 (T2) / Minimap (T1): don't draw the flight-limit line when planeWarnOffshore ≥ 1e8 (it's off-screen now).
- D05 landed (v449): with `?no=wildfire` Scatter.ignite falls back to rate-limited `fx.fuelFire` patches
  (`scatter.fallbackFires`/s) and `forest fire` refuses. Only legacy pines / round trees throw spot fires (treesNear
  gives their base + height); biome oaks / birches topple in the same blast without one (a model-aware treesNear).
- B12 / B18 / B13: rules set `collider` / `bounce` / `ignite`; giants (W04) need their own colliders (segments).
- G10 (when built): Lock / speed / manual weather picks go through `env.holdClock/holdWeather` (owner 'timeweather') or
  settings; decide whether `time unlock` / `timespeed` in a flat world release the 'flatworld' clock hold (today it holds).
- W07 follow-ups: G10 registers bloodRed / eclipse (`registerSkyPreset`) and writes `CONFIG.env.skyOverride.force`;
  E01 pushes `volcanic`, E08 / E09 / meteors register 'apocalypse' / 'impactWinter' / 'meteorSky' (T4; chaos/sky.ts and
  Meteors fall back while unregistered); F16 replaces `ovAurora` in shaders.ts; B16's `preset: 'titans'` is unregistered
  (inline tint until someone registers it); the storm sky's 400 m cloud base is not done (cumulus base is per-cloud).
  Marked hooks to keep when T4 fills defs: `sky: { preset }` in b25 / b26 / b27.
- F01 reads `terrain.biomeDefAt(x,z).explosionStyle`; F11/F14 read `BIOMES[...].ambience` on `biomeChanged`; V01 reads
  `terrain.surfaceInfoAt` (grip/sink); live modules gate on `terrain.biomeWeightNear(key, 3000) > 0`.
- B-specs: the sea surface is B01 (lake water) — O01/B01 may read `regionAt`.
- W06: may replace the seam's look (src/terrain/Seam.ts geometry) with its rock spires; placement stays (gen/seam.ts).
- U02 (T2): colour the map with `biomeColorAt(ax, az)` / rings with `ringAt` (src/terrain/gen/field.ts).
- Tile cost: geo adds ~0.1–0.5 µs/sample (lattice + memo); land now exists where the old ocean was (more land relief
  to generate in the 9–20 km ring) — re-measure `debugStats().pool` in game when the machine is quiet.
- ASK-T8 cloud holes (landed): `env.cloudHole(ax, az, r, s)` (Environment → Clouds.addHole): 2 slots = uniforms
  uHole0/1 (ABSOLUTE x, z, live radius) in the cloud VERT; whole clouds shrink toward their base (k) and rim clouds are
  pushed out (0.3 R), CPU mirror `holeAt` keeps insideAmount (whiteout) in sync. Opens 1.2 s (ease-out), closes over s.
  Command `cloudhole [r] [s] | at x z [r] [s] | status | clear` lives in features/biomesky. Holes don't drift with wind
  and freeze while clouds are hidden (quality off).

- ASK-T1-mxqojtfi (draw audit "share me" on 2 'terrain.giant' materials): NOT shareable. Each band (near/mid/far) has
  its own uniforms (uGBand fade window, uGDither half); all bands already share the one program 'terrain-giant-v3',
  and every (model, band) InstancedMesh is one draw whatever its material. Materials are now named
  `terrain.giant.<band>: per-band uniforms` (same convention as the plane's per-plane material) so the flag explains itself.

- ASK-T1-mxqq4s49 (phone tour: terrain 58–104k tris on hero / heli / ship screens): terrainViewDistance already scaled
  by quality.mobileScale.view, but the LOD radius, the flying growth (altitudeView) and its 9 km cap did not.
  `CONFIG.terrain.mobile` (phones only, every preset): lodRadiusMul 0.7 (≈ half the tiles per quadtree ring),
  altitudeView 1.0, maxViewDistance 5500, scatter radius × 0.8, tree LOD band edges (lod0/lod1) × 0.75
  (Terrain.update lod0/viewDist, Scatter.radius()/bandMul()). Re-measure with T1's phone tour; tune live in ?debug.

- ASK-T1-mxqu6i5x (Z08-f flight leak: 0.6 MB Int32Array retained at carve.ts CorridorSet ctor): each CorridorSet kept
  64 tiny per-bin Int32Arrays (+ 3 scratch arrays), and Terrain.corrCache (main-thread height fallback, 256 m cells)
  held up to 65 sets. Now: bins are CSR (`binStart` + one `binIdx`, 2 arrays per set, built in two passes), the
  candidate scratch is static (carve is synchronous, never re-entrant), and corrCache drops cells > 1.5 km from the
  query point on insert (size ≥ 32) and from the camera every 256 frames (`Terrain.pruneCorridors`). Not re-measured
  (build-don't-test): T1's `node scripts/perf/leak.mjs --mode flight --minutes 10` re-checks.

- ASK-T2-mxqs0yqi (PiP live feeds, camera followers): `Environment.registerPipFollowers` (init, unsubs on dispose)
  registers `registerCameraFollower` (src/camera/pip/followers.ts) for ocean (+ far seas: `Ocean.follow(cam)`, also
  used by update), precip (`Precip.follow`: re-wraps uCamMod for the inset's ABSOLUTE position, splash rings off in
  insets), ambient particles (`follow`: uCam) and ScreenFx (lens drops off in insets, flash/Low snow kept). The PiP
  pass calls apply(inset) then apply(main). T2's by-name fallback lists (FOLLOW_BY_NAME / HIDE_BY_NAME) are now empty
  (T3 hook comment). Sky / clouds / scenery / horizon ring need nothing. Anything new env centres on the camera by
  hand must register too.

- Lead reassignment (2026-12-17): G10 / B07 / B12 → T2, F16 / F17 / F18 / B15 → T7. T3 keeps B06, B08, B09, B10,
  B11, B13 + asks. T2 / T7 may touch src/world/env and those specs' biome def / builder files: on rebase keep their commits.

- ASK-T1-mxr31ek4 (Z09-f: 'forest' place provider up to 1959 ms cold after a teleport): the provider is now
  `lazyPlaces` (T4's src/features/structures/lazyPlaces.ts: answers the cache, searches in ctx.tasks after the
  arrival, reuse 1500 m). The lattice gens in src/terrain/gen/forestSites.ts have step versions
  (`lookoutSiteSteps` / `campSiteSteps`, yield every few terrain probes; `lookoutSite` / `campSite` drain them) and
  `Lookouts.sitesSteps` / `Camps.sitesSteps` walk cells with `yield*` (warm cells don't yield). Gotcha: `probe()`
  answers in ONE shared object: read its fields before any `yield` (generators interleave). Check: `streaming places 12`.

- ASK-T1-mxqy4s3a (FYI, no action): Z09 streaming hooks live in src/terrain and are called by T1's
  src/core/Streaming.ts (ctx.streaming): WorkerPool.cancelWhere / typeBias / discarded in-flight results,
  TileManager.rush (coarse first) + prefetch(), Terrain.prioritize / setBoost / prefetchAt / arrivalReady /
  selectFrame, Colliders.requestArea(pri). KEEP them (and their signatures) in any terrain refactor.

- ASK-T1-mxr54yp3 (Z09-h: 'water' 689 ms / env 980 ms in one teleport hop): the water + terra place providers are now
  T4's `lazyPlaces` (search in ctx.tasks steps after the arrival settles, last list answered meanwhile). New step
  generators (the sync versions drain them, same results): `lakesInRectSteps` (height.ts, per lake cell),
  `riverNearSteps` (river.ts, per scan row) / `riverShoreSteps` (water/shore.ts), `shippingInRectSteps` +
  `shipCellSteps` (water.ts, per sea cell / depth row / lane attempt; DEEP_X/Z scratch now LOCAL so interleaved
  searches can't clobber it), `harbourOfCellSteps` (harbour.ts, per candidate; `harbourOfCell` keeps an
  allocation-free cache-hit fast path: workers call it per sea sample), `islandsInRectSteps` /
  `islandHarboursInRectSteps` (islands.ts), `seasNearSteps` (geo.ts). shippingInRect skips the once-per-session
  `halcyonAnchorage` (~0.4 s cold) unless the rect is within 4.5 km of the Halcyon centre. Node bench (cold, far):
  provider total 0.2–0.9 s → max single step ~2–12 ms. Env: every ground query (seabed bake sampler, precip ground,
  biolum sampler, lightning strike points) goes through `Environment.groundCoarse` (setCoarse: cached highway routes
  only), like trackCamera; the mega biome rains a lot → precip setGround under the camera was an exact cold-route carve.
  Not measured in game (build-don't-test): T1's teleport-timing re-checks. Gotcha: a quick pure-gen bench can be built
  with vite's `build({ build: { ssr: entry } , ssr: { noExternal: true } })` (handles import.meta.glob) and run in node.

- ASK-T1-mxrh7snv (Z09-r: 'water' 330–660 ms frames after far hops): the water place search was already lazy
  (lazyPlaces, ctx.tasks steps), but its probes paid the W05 landmark pads: `lakeShore` (16 bearings × waterInfoAbs +
  baseHeight) and the shore `drop` figures now run under `NO_PADS` (`lakeShoreSteps` yields per bearing; `coarseHeight`
  in shore.ts). Perf spans: `water.lakes / lakeShore / river / shipping` (place search, via `spanned()` in index.ts)
  and `water.car / sweep / scan / fx` (WaterSystem). The entry scan skips bodies > `scanRange` 1500 m from the camera
  (debris left at the old spot after a far hop = cold-region exact waterInfo), light rings / dam bursts skip blasts
  > `fxRange` 5 km. Not measured (build-don't-test): if T1's next run still names water, the span says which part.

- ASK-T4-mxr9q462 (E09 moonfall tides): `env.setWaterRise?(x, z, radius, height, slot?)` (LOCAL, ≤ 30 m, own 2 slots
  `uRise[2]` in Ocean.ts, never evicts tsunami dips; seas only: the main grid gets `noRise` while a lake is shown, the
  far-sea material always gets `rise`). Smoothstep disc. GOTCHA: the near-field seabed bake clamps land at DEPTH_MIN
  (-4 m) and the far mask at -10, so the lift is capped `min(L, 3.5 + max(0, seabed + 4) × 10)` (shader `riseAt` = CPU
  `Ocean.riseAt`): floods ground < ~4 m exactly, leans on higher land as a steep surge face, never over hills.
  `waterDipAt` is now SIGNED (negative = rise); `Terrain.waterInfo` raises sea points and turns flooded dry points
  (ground < sea + rise) into 'sea' so cars float on the flooded beach. Command `tide [h] [r] [s] | off` (water feature,
  WaterSystem.setTide eases it, shifts with originShift). Follow-up if a +12 m flood should climb higher land:
  bake a 2nd coarse channel (RG8) for ground up to ~25 m.

- **ASK-T1-mxr8yytm cold giants job** (2026-12-17): `giantsAround` (worker job 'giants', horizon + 2 km) cost 0.5–13 s
  cold (Node; 98 % = `fetchCorridors`: road plan, cold routes, airport / town / pad generators for every far site).
  Now cells beyond `exact` (`CONFIG.terrain.giants.exactRadius` 12 km, passed in the job msg; default
  `GIANT_EXACT_R`) take the terrain test only (`FAR` flag → `FARC` memo, deterministic; CELLS wins over it) with
  `NO_PADS.n++` (new counter in gen/height.ts: sampleTerrain skips PAD_HOOK + LM_PAD). Peek (main-thread) results
  are now memoized in `PROV` (peek queries only). `buildRing` skips pads beyond 12 km too.
  genbench --far cold: giants 60000,-40000 12.8 s → 0.19 s, others 0.14–0.47 s; ring 3.6 s → 0.25 s (≤ 0.9 s).
  Cost left: the exact 12 km zone near highway-dense places (≈ 2.5 s cold at -21000,9000 for 4 sites' routes).
  Trade-off: a far giant that a road / pad would reject vanishes when it crosses 12 km (0 of the sampled sites did).
  Fixed on the way: b18-candy `candyShade` negative modulo (cake cells < 0 → undefined colour → the ring job threw;
  T3 hook `pmod` in T4's file).

- **ASK-T1-mxrac92h lazy mushroom / capvillage places** (2026-12-17): both place providers were sync (6.3 s / 462 ms
  after a teleport: anchor → `giants.ensureAround` 9 km every rule + `landmarkAtCell` up to 81 cells × 3 types).
  Now `lazyPlaces` (src/features/structures/lazyPlaces.ts, reuse 5 km, maxAge 60 s) with generator steps:
  `parasolsJob` (src/features/biome-mushrooms/parasols.ts: `giantRuleSitesJob` for the parasol rule only, one cell per
  yield, peek routes, fallen ones dropped via `giants.near` = no ensure) and `b12LandmarksJob` (one ring scan for all
  three types; `landmarkCellMayBe` in lattice.ts skips cells whose biome/ring candidates exclude them, no settle;
  yield per computed cell). Capvillage answers the live site at once (cached by id), else the lazy search.
  Commands (`elder`, `capgarden`, `fairyring`…) are still sync (user-triggered) and use the old giants path.

- ASK-T4-mxr88vgv (E07-b → B09, decided): NOT built now (B09 not started). A partial `ctx.features.volcanoes` would
  make E07 drop its own lava contact and E01 drop its cones. The contract (`addLavaSurface(provider, owner?)` →
  remover, `removeLavaSurface`, providers consulted by `lavaSurfaceAt` + the generic contact) is written into
  docs/part4/B09.md "Contract asks": build it with B09's lava.ts.

- **B09 volcanic lands** (2026-12-17):
  - Pure gen `src/terrain/gen/volcano.ts` (salts 4800–4849): `plainAt` (basalt plains 50–400 m), big volcanoes per 12 km
    cell (`volcanoCell` memo: chance [0.95, 0.6], ≥ 6 km by priority, rejected within 2.4 km of a W01 river line via the
    river noise's pseudo-distance, so no gorge through a crater), `coneOuter` (H·(1−q)^1.4, rim wobble + breach, lip,
    8 gullies), crater floor = rim − 250 flat inside 0.42 cr, cinder cones (Worley 1400 m), fissures (`fissureAt`:
    zero-lines of a warped noise in zones, `FISS.s` signed pseudo-distance + unit gradient), `volcanicLand` (height,
    fills `VS`), `volcanicMasks` (shade / scatter, memo on the last point), `coneGround`, `fallLines`, `ventPoints`,
    `traceFissure` (Newton projection + tangent walk). Sites are hash-only: the def raises every cone; the live
    registry keeps the ones whose centre + summit ring are pure volcanic and ≥ 1.8 km from a sea.
  - Def `b09-volcanic.ts`: shade (basalt/ash, tephra on cones, dark fresh gullies, moss, obsidian = 'gloss' style,
    cinder red, sulfur rims, crater floor + fissure slots = 'lava' style), 7 scatter rules, hut cluster, landmarks
    obsidianSpire / coolingTowers / obsTower, road style 'volcanic', water `lava: true` (seas stay dark water).
  - LAVA RIVERS: `waterGlow.ts` `waterLavaAny / waterLavaOf`; river strips bake a NEGATIVE red glow channel (−lava
    share) → river shader `rvLava` branch (crust plates, seams, white-hot core, glows day + night); `waterInfoAbs`
    returns kind 'none' + `lava` = level in a lava river (WaterInfo.lava optional; Terrain.waterInfo resets it).
  - Feature `src/features/biome-volcanic/` (feature NAME `volcanoes` → `ctx.features.volcanoes` = the system):
    volcanoes.ts (VolcanoRegistry: near ≤ 90 km, measure via sampleTerrain, markBlown, restoreAll), lava.ts
    (LavaContact: providers + crater lakes + rivers + fissures + open curtains; car / plane / foot / 16 bodies scan),
    plumes.ts (AshPlumes, adapted O02 Plumes), summit.ts (8 wedge slabs, 1 draw via `uSec[8]` matrices, fixed hull
    colliders at rest), fissures.ts (curtain ribbon + 300 blobs; `damage.hit` ≥ 20 m on a fissure opens one).
    `craterEnter` emitted here (E02 stops its own when `ctx.features.volcanoes` exists). Commands volcanoes, volcano,
    fissure; places volcano.rim/air/base/river/fissure; target 'crater' + aim provider (lava lake y).
  - Gotchas: E01 duck-types records (`fromB09`); blowApart must return true or E01 cuts its own caldera. The player's
    crater-lake contact is E02's when it is loaded (`surfaceAt(…, lakes=false)` for the player then).
  - geothermal.ts (GeothermalPlant: one per registered volcano, `plantSite` = flattest of 9 spots on the lower flank,
    W06 flatten pad once per session, 3 lathe towers instanced + hall/wells merged + 2 km pipe instanced = 3 draws;
    every pipe segment is a D01 'pipe' (hp 25): a burst races both ways at 12 seg/s until a valve (every 25th);
    built < 4 km, dropped > 6 km; D01 callbacks only queue work). rim.ts (RimObservatory: deck + hut merged, D01 →
    tips over the lip into the lava lake, also when the summit blows; `fallen` set until a world restore).
    index.ts `ambient`: fissure steam (fx.steam, 3 probes at 2 Hz) + the DIRTY THUNDERSTORM (E03 `stormstrike.ashBolt`
    between two plume puffs, `AshPlumes.randomPuff`, at night / storm / rumbling, 22 % down onto the flank).
  - craterEnter watches E01's merged list (`eruption.volcanoes`: B09 + O02 islands + raised cones) when E01 is loaded:
    E02 stops emitting its own as soon as `ctx.features.volcanoes` exists.
  - Follow-ups: `scripts/scenarios/b09.mjs` not written (user rule).
- **B09-b volcanic polish** (2026-12-17), all in `src/features/biome-volcanic/`, driven from `Volcanoes.polish()`:
  - farcap.ts `FarCaps`: W04 `giants.registerFarModel` silhouettes (far band only: > 10 km medium/high, the list
    keeps > 11.5 km because low's far band starts at 2 km), 4 steepness bins (H/R 0.24/0.32/0.43/0.58, pick the
    smallest ≥ the cone's → never wider than the real cone; flanks −12 %, rim −40 m, pit deeper than the real one) so
    it hides inside the tiles. ~600 tris, breach tongue + lava pit via aGlow (vertex colour × glow × night). Scan only
    when the camera is > 25 km from the origin (first registry.near(90 km) ≈ 400 hash sites); every 2 s / 1 km.
  - embers.ts `LavaEmbers`: 6 random `LavaContact.surfaceAt` probes / 0.2 s → ≤ 24 ABSOLUTE spots (6 s, 450 m) →
    ONE additive Points draw (LOCAL, shifted on originShift), cap 180/420/700 × particleScale. Heat haze: Fx hook
    `fx.heatHaze` (T3 hook in src/fx/Fx.ts → `kit.haze.add`, IFx augmented in embers.ts) on the 2 nearest spots / 0.9 s.
  - carglow.ts `CarGlow`: additive twin meshes (car geometry, child of each mesh, ≤ 40) while the car is in lava,
    front climbs with `LavaContact.carCook`; detached on leave / explode / root change (never disposes geometry).
    lava.ts: `CAR_MELT` 4.2 s (was 3), `carLevel`, `carInLava`, `carCook`, `hasSource`.
  - fumaroles.ts `Fumaroles`: `terrain.scatterNear('volcanic.fumarole', cam, 220)` every 1.5 s, one puff / 0.18 s
    round-robin; `scatterIntercept` (returns false: default shatter kept) → steam geyser 6 s + D01 'fire' hits.
  - Commands `volcano far`, `volcano sink` (= go river), `fumarole [blow]`; god items sink / fumarole; fragment B09-b.md.
