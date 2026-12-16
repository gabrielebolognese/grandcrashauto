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

## Gotchas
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
- `CONFIG.terrain.rings.force` only acts on the main thread until W03 re-sends config to the workers (reality wave).

## Decisions
- Place ids are `sea.<id>` (Z00 kind.variant), not the spec's `sea:<id>`; `teleport 0_-1` also works (endsWith).
- Rivers use the existing valley noise (not a new 14 km field) so they lie in valleys; they dry out 1.5–3.5 km before
  the part-3 city coastline (old = 1) so the city coast stays exactly as it was.
- Narrows must be bottlenecks (open to ≥ 1.6× on both ends): ~3 within 45 km of the city (one strait at 16.5, 12.7 km).
- W02 **Halcyon discount**: the home sea fills the south/west of rings 0–1, so 4 ring-1 biomes (desert, savanna,
  jungle, volcanic) had no land. Crossing the Halcyon now counts little: per 2° bearing the ring radius is
  r − D·clamp((r − 400)/(S1 − 400)) with S1 = far-shore distance, D = S1 − (4.4 km + farShore) → ring 1 starts on the
  far shores (B06 jungle south, B09 volcanic south-west, B05 desert south-east), the sea surface is ring 0 = Lake City
  (B01's lake water). Spec text said plain hypot; the B-specs ask for the far shores.
- W02: pair blend width capped at 0.5·cell (keeps the 5×5 site window exact). Outlier sites pick from the next ring's
  table with that ring's κ. B27 home 192° (W02/B23 tables; B27.md says 215).
- W02 seam borders: from 12 km (ring 1→2) outward; 12 % gaps; spires never in the sea or within r + 25 m of a highway.
- W02 card replaces the plain toast (`CONFIG.features.world.card = false` → toast "🌌 VIOLET FOREST · ring 2 · uncanny").

## Follow-ups
- F05 (T4) switches `lightning strike tree` / Targeting to `treesNear` (their files): then no more probe-felling.
- O01: render river water (riversInRect strips), extend `waterAt` to rivers, mask per body.
- W04: far shore visibility (ring haze hides the far Halcyon cliffs at 15+ km).
- R01 (T5): drop lattice nodes in seas (c < 150) / long sea chords; noise seas start ~13 km out.
- U02 (T2) / Minimap (T1): don't draw the flight-limit line when planeWarnOffshore ≥ 1e8 (it's off-screen now).
- W03: consume the 3-slot mix (height/shade per def, scatter dither a/b/c); per-tile `biomeFieldForRect`; re-send
  `CONFIG.terrain` to workers for `force`; the sea surface is B01 (lake water) — O01/B01 may read `regionAt`.
- W06: may replace the seam's look (src/terrain/Seam.ts geometry) with its rock spires; placement stays (gen/seam.ts).
- U02 (T2): colour the map with `biomeColorAt(ax, az)` / rings with `ringAt` (src/terrain/gen/field.ts).
- Tile cost: geo adds ~0.1–0.5 µs/sample (lattice + memo); land now exists where the old ocean was (more land relief
  to generate in the 9–20 km ring) — re-measure `debugStats().pool` in game when the machine is quiet.
