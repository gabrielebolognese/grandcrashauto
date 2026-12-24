/**
 * Every tunable number lives here (spec §3, §6). Each module owns ONE section below.
 * Rules for contributors (see CLAUDE.md):
 *  - Only edit the section your module owns. Re-read the file right before editing (other agents edit it too).
 *  - Keep values plain data (numbers / strings / booleans / arrays / nested objects) so the ?debug panel can tweak them live.
 *  - Code must read config values at use-time (e.g. CONFIG.vehicle.engineForce inside update), not cache them at import, so live tuning works.
 */

export const CONFIG = {
  // ───────────────────────────── game (owner: core) ─────────────────────────────
  game: {
    title: 'Grand Crash Auto', // game title — rename here only (the in-world city is called Coastline)
    domain: 'grandcrashauto.lol',
    version: '0.1.0',
    seed: 1337, // city seed (override with ?seed=)
    saveKey: 'coastline.save', // single versioned localStorage key
    autoResetDelay: 6, // s after explosion when auto-reset setting is on
    slowMoScale: 0.3, // explosion slow-motion dip time scale
    slowMoDuration: 0.9, // s (real time) to ramp back to 1
    // Z12 attract mode (title screen): spawnables played `ahead` m in front of the showcase camera, the first after
    // firstDelay s, then one every `every` s (the previous one is cleared), at most maxRounds; tap = stop + repair
    attract: { firstDelay: 2.5, every: 26, ahead: 240, maxRounds: 12, items: ['halcyon.doomed', 'bomber.run', 'formation.jumbo'] as string[] },
  },

  // ─────────── part 4 feature configs (owner: core; filled by defineFeatureConfig in src/game/features.ts) ──────────
  // One block per feature folder (CONFIG.features.<name>), live-tunable in ?debug. Never edit by hand here.
  features: {} as Record<string, Record<string, unknown>>,

  // ───────────────────────────── physics (owner: core) ──────────────────────────
  physics: {
    hz: 60,
    maxSubSteps: 4, // per rendered frame; extra time is dropped (prevents spiral of death). Live play only: film mode runs every step
    stepBudgetMs: 14, // Z02: ms of fixed-step work per frame (systems + physics, running average per step) before the
    // sub-step cap tightens: heavy destruction slows game time a little instead of stacking 4 steps into 80–400 ms
    // hitches (physics catch-up was the hitch tour's #1 culprit). 0 = off (film mode always keeps every step)
    gravity: -14, // arcade-leaning: snappier jumps than -9.81
    // T2 (T2-N11 tilt): unit direction of gravity (magnitude = |gravity|); the tilt feature writes it, Physics.step reads it
    gravityDir: { x: 0, y: -1, z: 0 },
    // T2 (T2-N14 pocket planets): world gravity off (the planet feature applies radial gravity per body itself)
    gravityOff: false,
    contactForceThreshold: 4000, // N — default threshold for contact force events
    // Z05 · physics budget (src/core/PhysicsBudget.ts = ctx.physicsBudget; caps per quality: presets below)
    blastMaxBodies: 120, // applyRadialImpulse wakes + kicks at most this many bodies, nearest first
    budget: {
      enabled: true, // kill switch (live): off = no sleeping / freezing / guard (bookkeeping + stats stay)
      passSteps: 15, // fixed steps between two budget passes
      capScale: 1, // × every body cap of the quality preset (G09's Heavy Metal raises it on desktop)
      freezeAfter: 4, // s asleep before a tracked body freezes (Fixed: no step cost, never woken by neighbours)
      freezeFar: 300, // m: asleep this far from the focus → frozen after 1 s
      nearKeep: 60, // m: bodies this close to the focus only sleep, never freeze (the player meets real bodies)
      thawR: 40, // m: frozen bodies this close to the focus (or its 1.5 s look-ahead) become dynamic (asleep) again
      thawLookS: 1.5, // s of focus velocity look-ahead (capped at 100 m)
      perPass: 64, // freezes / thaws / sleeps per pass at most (setBodyType is not free)
      ccdSpeed: 60, // m/s: faster tracked bodies get CCD (removed again under 40)
      fadeS: 0.5, // s shrink fade of a removed body's mesh (over maxBodies)
      // death-spiral guard: physics.step p95 over the last 30 steps > guardHighMs → at most guardSubSteps per frame,
      // back after guardCalmS under guardLowMs
      guardHighMs: 8,
      guardLowMs: 5,
      guardCalmS: 3,
      guardSubSteps: 2,
    },
  },

  // ───────────────────────────── input (owner: core) ────────────────────────────
  input: {
    keySteerRate: 3.2, // /s ramp toward full lock with keys
    keySteerReturn: 5.5, // /s return to center with keys
    gamepadDeadzone: 0.12,
  },

  // ───────────────────────────── quality (owner: core) ──────────────────────────
  quality: {
    probeSeconds: 3,
    // Phones: multipliers applied on top of the chosen preset (visible-triangle budget ~300k on mobile).
    // Z07: bodies = ragdolls + spawnedCap, effects = debrisChunks + trails, crowd = crowdCap + trafficCap, far = farViewKm,
    // shadow = shadowDistance (maxActiveBodies / maxBodies stay ×1: the low / medium presets are already phone-sized)
    mobileScale: { view: 0.7, density: 0.65, trees: 0.6, npc: 0.75, particles: 0.8, bodies: 0.75, effects: 0.6, crowd: 0.5, far: 0.6, shadow: 0.75 },
    // Z07 · mobile tier
    mobile: {
      renderScaleMin: 0.6, // dynamic resolution floor on phones (all presets)
      shadowMapMax: 1024, // px, phones never allocate a bigger sun shadow map
      impostorAtlasMax: 1024, // px, phones' impostor atlas cap (Z04 reads quality.current.impostorAtlasSize)
      gpuBudgetMB: 350, // estimated GPU memory (core/gpuMemory.ts); over it the guard drops shadow map then atlas size
      desktopGpuBudgetMB: 0, // 0 = no guard on desktop
      guardEveryS: 2, // s between two memory checks
    },
    batterySaverFps: 30, // Settings → Graphics → Battery saver: rendered frames per second cap (physics stays 60 Hz)
    // Z07 haptics (Android; iOS has no vibration API): blast radius r (m), distance d (m) from the camera →
    // r < smallR: tick; r < midR: double thump; else rolling rumble (tail 200 + min(600, r × 4) ms, a swelling train
    // when r ≥ rumbleR). Scale 1 − d / (r × reach), skipped below minScale; delayed by d / speedOfSound; ≤ 1 per gapMs.
    haptics: { smallR: 8, midR: 40, rumbleR: 120, reach: 30, minScale: 0.1, speedOfSound: 343, gapMs: 250, maxDelayS: 4 },
    dynRes: { upAfter: 4, downAfter: 1.5, step: 0.1, hysteresis: 0.78 },
    // Z10 auto quality governor (Settings → Graphics → Auto quality): smoothed frame ms > budget × downRatio for
    // downAfter s → one knob down; < budget × upRatio for upAfter s → one back up; ≥ minGap s between steps; CPU-bound
    // when JS ms > cpuShare × frame ms; quietS after boot / teleport / Become / origin shift; spectacle window after a
    // blast ≥ spectacleR m within spectacleDist m of the camera (effects + bloom are not lowered for spectacleS s).
    // Headroom under vsync: a frame pinned at the display's refresh (≤ refresh × pinned, on budget, JS < pinnedJs × frame)
    // counts as fast too (a 60 Hz screen never shows 13.6 ms). A raise that fails within retryS s doubles the next wait
    // (≤ upWaitMax ×), so a knob on the edge does not flutter; dynamic resolution uses the same back-off
    governor: { pinned: 1.06, pinnedJs: 0.6, retryS: 15, upWaitMax: 8,  downAfter: 2, upAfter: 8, minGap: 3, downRatio: 1.1, upRatio: 0.75, cpuShare: 0.7, quietS: 5, spectacleS: 3, spectacleR: 15, spectacleDist: 300 },
    presets: {
      low: {
        pixelRatioCap: 1.0, renderScaleMin: 0.6, targetFps: 30,
        shadows: false, shadowMapSize: 1024, bloom: false,
        npcCount: 30, viewDistance: 260, chunkRadius: 2,
        propDensity: 0.6, parkedCarDensity: 0.5, particleScale: 0.5,
        clouds: false, waterDetail: 0, antialias: false,
        terrainViewDistance: 1400, treeDensity: 0.45, weatherLevel: 0, realtimeLights: 2, postFx: false,
        // Z05 physics budget: awake / total tracked dynamic bodies, D01 debris bodies, C03 ragdolls, frozen graveyard pieces
        maxActiveBodies: 100, maxBodies: 300, debrisBodies: 40, ragdolls: 32, graveyard: 600, solverIterations: 2,
        // Z07 part-4 caps (desktop values; phones × mobileScale): D01/Z06 debris chunks + ribbon trails, C04 crowds,
        // R04 traffic, G04 spawned items, Z04 far view (km) + impostor atlas (px), sun shadow distance (m, 0 = preset off)
        debrisChunks: 2000, trails: 48, crowdCap: 300, trafficCap: 60, spawnedCap: 16, farViewKm: 8, impostorAtlasSize: 1024, shadowDistance: 0,
        lodBias: 0.8, // Z04 (T7): projected-size LOD bias (Z10 governor may lower it)
      },
      medium: {
        pixelRatioCap: 1.5, renderScaleMin: 0.65, targetFps: 40,
        shadows: true, shadowMapSize: 1024, bloom: false,
        npcCount: 60, viewDistance: 360, chunkRadius: 3,
        propDensity: 0.85, parkedCarDensity: 0.8, particleScale: 0.75,
        clouds: true, waterDetail: 1, antialias: false,
        terrainViewDistance: 2200, treeDensity: 0.75, weatherLevel: 1, realtimeLights: 4, postFx: true,
        // Z05 physics budget: awake / total tracked dynamic bodies, D01 debris bodies, C03 ragdolls, frozen graveyard pieces
        maxActiveBodies: 150, maxBodies: 500, debrisBodies: 80, ragdolls: 64, graveyard: 1500, solverIterations: 4,
        // Z07 part-4 caps (desktop values; phones × mobileScale)
        debrisChunks: 5000, trails: 96, crowdCap: 1500, trafficCap: 150, spawnedCap: 32, farViewKm: 20, impostorAtlasSize: 2048, shadowDistance: 70,
        lodBias: 1, // Z04 (T7)
      },
      high: {
        pixelRatioCap: 2.0, renderScaleMin: 0.75, targetFps: 55,
        shadows: true, shadowMapSize: 2048, bloom: true,
        npcCount: 130, viewDistance: 520, chunkRadius: 4,
        propDensity: 1.0, parkedCarDensity: 1.0, particleScale: 1.0,
        clouds: true, waterDetail: 2, antialias: true,
        terrainViewDistance: 3600, treeDensity: 1.0, weatherLevel: 2, realtimeLights: 8, postFx: true,
        // Z05 physics budget: awake / total tracked dynamic bodies, D01 debris bodies, C03 ragdolls, frozen graveyard pieces
        maxActiveBodies: 400, maxBodies: 1200, debrisBodies: 250, ragdolls: 256, graveyard: 3000, solverIterations: 4,
        // Z07 part-4 caps (desktop values; phones × mobileScale)
        debrisChunks: 16000, trails: 256, crowdCap: 6000, trafficCap: 600, spawnedCap: 80, farViewKm: 40, impostorAtlasSize: 2048, shadowDistance: 160,
        lodBias: 1.25, // Z04 (T7)
      },
    },
  },

  // ───────────────────────────── world / city (owner: src/world) ────────────────
  world: {
    size: 800, // m, city spans [-size/2, size/2] on X and Z
    chunkSize: 100,
    waterLevel: 0, // y of the ocean surface
    deepWaterDepth: 1.1, // m of water above the ground that triggers a reset
    killY: -30, // below this the car auto-resets
    // Part 3: floating origin — shift the world when the focus is this far from the local origin (m), in steps of:
    originShiftDistance: 2000,
    originShiftStep: 128,
    // Part 3 geography (overrides the part-2 island): ocean on the WEST and SOUTH, endless land NORTH/EAST.
    // Base coast lines in ABSOLUTE coordinates (terrain adds wiggle, headlands, cliffs, islets around them).
    coast: {
      westX: -3800, // west coast runs north–south near this x (ocean at x < westX)
      southZ: 350, // south coast runs east–west near this z (the city beach); ocean at z > southZ
      wiggle: 160, // m of procedural coastline variation
    },
    cityBounds: { minX: -420, maxX: 420, minZ: -420, maxZ: 420 }, // flat, owned by the city generator
    airportBounds: { minX: -3500, maxX: -700, minZ: -900, maxZ: 300 }, // flat, west of the city by the west coast
    airportElevation: 1.2, // m: airport ground level (= CityData.airport.elevation); terrain blends to it at airportBounds
    // Planes: out-of-map applies only over the OCEAN: distance offshore from the coast (part 2 numbers).
    // T3 hook (W01, lead-approved): part 4 has no world edge — the limits are out of reach, worldLimit gates old code.
    planeWarnOffshore: 1e9,
    planeFailOffshore: 1e9,
    worldLimit: false,
    // Part 2: the city sits on an island surrounded by ocean. Map boundary = circle around the island centre.
    island: {
      minX: -2000, maxX: 2000, minZ: -2600, maxZ: 400, // land bounds (~4 × 3 km); the city occupies [-400,400]²
      centerX: 0, centerZ: -1100,
      warnRadius: 5500, // m from centre: OUT OF MAP warning + 10 s countdown
      failRadius: 6500, // m: failure sequence starts immediately
      ceiling: 3000, // m soft altitude ceiling
    },
  },

  // ───────────────────────────── environment (owner: src/world/env) ─────────────
  env: {
    // Directions: north = -Z, east = +X, south = +Z (ocean south + west). Sun & moon come from the game clock.
    exposure: 1.0, // global exposure multiplier (× the keyframed exposure)
    latitudeDeg: 40, // sun arc: noon elevation = 90 - latitude + declination (seasonal tilt)
    declinationDeg: 9,
    moonCycleDays: 8, // game days per lunar cycle (phases)
    presetHours: { day: 10.5, sunset: 18.55, night: 23.5 }, // legacy settings.timeOfDay → setTime() shortcuts
    clockSaveInterval: 12, // s (real) between clock persists
    envRefreshGameMinutes: 10, // PMREM env map refresh cadence (+ on weather / big sky changes) — never per frame
    fogNearFrac: 0.06, // linear fog near = far × this
    fogFarMul: 1.0, // linear fog far = max(viewDistance, terrainViewDistance × 0.9) × this (grows with altitude)
    altitudeFog: 0.012, // fog distance gain per metre of camera height
    maxFar: 14000, // m, ocean grid radius (must cover the camera rig's largest far plane at altitude)
    envMapSize: 256,
    shadow: {
      extent: 60, // m, half size of the ortho shadow frustum around the focus (grows with camera distance)
      lookAhead: 0.3, // × extent: shift the frustum toward where the camera looks
      distance: 260, // m, light camera distance from the focus
      bias: -0.0004,
      normalBiasTexels: 1.1, // normalBias = texel world size × this
      radius: 1.4, // PCF disk radius in texels
    },
    ocean: {
      shoreSlope: 0.03, // analytic seabed slope (m depth per m offshore) outside the baked depth field
      waveScale: 1.0, // amplitude multiplier (× storm choppiness)
      waveSpeed: 1.0,
      hazeDist: 1000, // m, e-folding distance of the sea haze (grows with altitude)
      shallowDepth: 2.5, // m, turquoise shallows → mid blue
      deepDepth: 14, // m, mid blue → deep blue
      clearDepth: 1.4, // m, water becomes fully opaque past this depth (sand visible under the shallows)
      foamWidth: 0.15, // m of depth covered by the shoreline foam band (beach slope ~1:30 → ~5 m)
      glitter: 1.0,
      seabedRes: 256, // texels per side of the camera-following depth field
      seabedExtent: 1536, // m covered near the ground (grows with altitude, up to seabedExtentMax)
      seabedExtentMax: 9000,
      seabedBudgetMs: 1.5, // per-frame time budget for baking depth from world.groundHeightAt
      // O01 · seas, lakes & rivers
      activeRadius: 3000, // m: the ocean grid moves to the body under / nearest the camera within this (seas first)
      lakeWaves: 0.45, // wave amplitude on an active lake (× the sea's)
      biolum: 1, // F18 bioluminescence: 0 = off, 1 = auto (35 % of the seas of rings 1–3 at night, Neon Realm lakes), 2 = always
      biolumColor: 0x4fe0ff,
    },
    clouds: {
      count: 49, // clouds in the field (Medium draws up to 70 % of them; Low has none)
      puffsMin: 6,
      puffsMax: 10,
      altitudeMin: 560, // m, cloud base (fly under / through / above them)
      altitudeMax: 820,
      spread: 4200, // m, half size of the wrapping cloud field around the camera (layout is fixed at init)
      windDrift: 1.0, // × the weather wind
    },
    scenery: {
      hazeDist: 1500, // m, e-folding distance of the haze on islands / boats (grows with altitude)
      boats: 7,
      islands: [
        { x: -1250, z: 1650, radius: 260, height: 74, elong: 1.5, seed: 11, lighthouse: false },
        { x: 900, z: 1450, radius: 130, height: 36, elong: 1.2, seed: 23, lighthouse: false },
        { x: 260, z: 1050, radius: 40, height: 9, elong: 1.0, seed: 37, lighthouse: true },
      ],
    },
    bloom: { radius: 0.45 },
    turbo: { blur: 0.075, aberration: 0.0045, rampIn: 0.25, rampOut: 0.7, speedRef: 70 },
    moon: { color: '#a3b8ff', intensity: 0.42, minLight: 0.35, minElevation: 24 },
    weather: {
      initial: 'fewClouds',
      transitionMin: 60, // s (real) auto transitions
      transitionMax: 180,
      durationMin: 200, // s (real) auto state durations
      durationMax: 620,
      lockedTransition: 8, // s when the player picks a weather
      wetIn: 60, // s to soak in rain
      dryOut: 260, // s to dry
      snowIn: 90,
      snowOut: 420,
      snowLine: 600, // m
      lightningMin: 3, // s between strikes at full storm
      lightningMax: 13,
      drops: [450, 1400, 2800], // rain/snow streaks by quality weatherLevel
      // G10 (B05-b): sandstorm dust (weather kind 'sandstorm'): visibility at full dust, sun dim share, grip, fog tint
      dust: { visibility: 120, sunDim: 0.6, grip: 0.8, color: '#c98a4b', streaks: 1.6 },
      weights: { clear: 26, fewClouds: 26, cloudy: 18, overcast: 9, lightRain: 8, heavyRain: 4, storm: 3, fog: 4, snow: 2, sandstorm: 0, blizzard: 0, thickFog: 0, hail: 0 }, // sandstorm only where a biome's odds list it (desert); G10 kinds likewise
      kinds: {
        clear: { cover: 0.04, rain: 0, storm: 0, fog: 0, wind: 2.5, clouds: 0.22, snowAll: 0 },
        fewClouds: { cover: 0.22, rain: 0, storm: 0, fog: 0, wind: 4, clouds: 0.62, snowAll: 0 },
        cloudy: { cover: 0.58, rain: 0, storm: 0, fog: 0.04, wind: 6, clouds: 1, snowAll: 0 },
        overcast: { cover: 0.9, rain: 0, storm: 0, fog: 0.14, wind: 7, clouds: 1, snowAll: 0 },
        lightRain: { cover: 0.95, rain: 0.42, storm: 0, fog: 0.2, wind: 7.5, clouds: 1, snowAll: 0 },
        heavyRain: { cover: 1, rain: 0.85, storm: 0.15, fog: 0.34, wind: 10, clouds: 1, snowAll: 0 },
        storm: { cover: 1, rain: 1, storm: 1, fog: 0.3, wind: 15, clouds: 1, snowAll: 0 },
        fog: { cover: 0.4, rain: 0, storm: 0, fog: 1, wind: 1.2, clouds: 0.3, snowAll: 0 },
        snow: { cover: 0.94, rain: 0.6, storm: 0, fog: 0.32, wind: 5, clouds: 1, snowAll: 1 },
        // G10 (B05-b): blowing dust: orange streaks, ochre fog, sun ×0.4, ~120 m visibility, grip 0.8
        sandstorm: { cover: 0.42, rain: 0, storm: 0.2, fog: 0.25, wind: 18, clouds: 0.3, snowAll: 0, dust: 1 },
        // G10 (T2): blizzard = snow everywhere in a 22 m/s gale, 60 m visibility, grip 0.35; thick fog 35 m; hail =
        // bouncing ice out of a dark storm sky (rain 0.6 as hail), grip 0.7
        blizzard: { cover: 1, rain: 1, storm: 0.3, fog: 0.8, wind: 22, clouds: 1, snowAll: 1, thick: 1, thickVis: 60, gripMax: 0.35 },
        thickFog: { cover: 0.5, rain: 0, storm: 0, fog: 1, wind: 0.8, clouds: 0.35, snowAll: 0, thick: 1, thickVis: 35 },
        hail: { cover: 1, rain: 0.6, storm: 0.4, fog: 0.22, wind: 9, clouds: 1, snowAll: 0, hail: 1, gripMax: 0.7 },
      },
    },
    // W07 · biome skies & perpetual night (src/world/env/skyOverride.ts). Presets are live-tunable here; other
    // features register theirs with registerSkyPreset. force: 'auto' (biome skies) | 'off' (world sky only) | a preset id.
    skyOverride: {
      force: 'auto' as string,
      tau: 1.0, // s, crossfade of a force (3 s to 95 %, night ≥ 0.98 within 4 s)
      biomeTau: 0.4, // s, on top of the camera's biome mix (teleports snap)
      altWidenFrom: 1000, // m above the ground: the sky starts to read the biomes around you, R = ringAltGain × agl
      ringAltGain: 1.5,
      sampleEvery: 4, // frames between the 8 widened samples
      refreshDelta: 0.12, // PMREM refresh when a preset weight moved this much (still ≤ 1 per 1.5 s)
      presets: {
        neon: {
          label: '🌌 Neon night',
          mode: 'replace' as const,
          sunElevation: -16,
          edge: 0.24,
          colors: {
            zenith: '#05030e', skyMid: '#1a0830', horizon: '#ff3aa0', glow: '#ffb03a', fog: '#2a0a3a', ground: '#0b0518',
            hemiSky: '#7a4dff', hemiGround: '#1d0a3a', cloudLit: '#ff6ad5', cloudShade: '#2a0b4f',
            waterDeep: '#0a0326', waterMid: '#1a0846', waterShallow: '#3a1a7a', sunColor: '#6a4aff',
          },
          numbers: { glowStrength: 1.2, sunDisk: 0, hemiIntensity: 0.75, envIntensity: 0.85, exposure: 1.12, bloomStrength: 0.95, bloomThreshold: 0.8, stars: 1, night: 1 },
          light: { azimuthDeg: 215, elevationDeg: 38, color: '#6a4aff', intensity: 0.25, shadow: 0.45 },
          glowDir: { azimuthDeg: 180, elevationDeg: 3 },
          weatherCeil: { cover: 0.4 },
          fogFarMul: 0.9,
          cloudsMul: 0.3,
          starSquare: 1,
          districtTint: 0.6,
          features: { retroSun: 1, ringedPlanet: 1 },
          retroSun: { azimuthDeg: 180, elevationDeg: 3, radiusDeg: 7, top: '#ffe84a', bottom: '#ff2fd0' },
          planet: { azimuthDeg: 20, elevationDeg: 38, radiusDeg: 3.5 },
        },
        storm: {
          label: '⛈️ Storm sky',
          mode: 'tint' as const,
          tintStrength: 0.85,
          nightDim: 0.45,
          edge: 0.4,
          colors: { zenith: '#0a0e18', skyMid: '#141a26', horizon: '#2a3448', fog: '#1a2030', ground: '#10131b', cloudLit: '#454e63', cloudShade: '#0d1018' },
          weatherFloor: { cover: 1, rain: 1, storm: 1, fog: 0.25, wind: 25 },
          weatherKind: 'storm',
          fogFarMul: 0.5,
          lightningMul: 3.5,
          features: { anvils: 1 },
        },
        volcanic: {
          label: '🌋 Ash sky',
          mode: 'tint' as const,
          tintStrength: 0.75,
          nightDim: 0.3,
          edge: 0.6,
          colors: {
            zenith: '#5a2a2a', skyMid: '#8a3e30', horizon: '#c25a3a', fog: '#7a3e32', ground: '#3a1e1a', glow: '#ff3a0a',
            sunColor: '#ff9a5a', cloudLit: '#c47a62', cloudShade: '#3a1410', hemiSky: '#c88068', hemiGround: '#4a2420',
          },
          mul: { sunIntensity: 0.6, sunSize: 2.4, stars: 0.3 },
          underglow: '#ff6a2a',
          weatherFloor: { cover: 0.7, fog: 0.3 },
          fogFarMul: 0.75,
          precip: { kind: 'ash' as const, amount: 0.5, color: '#8a827a' },
          features: { ash: 1 },
        },
        aurora: {
          label: '🌠 Aurora night',
          mode: 'tint' as const,
          tintStrength: 0.3,
          nightOnly: true,
          colors: { zenith: '#03121a', skyMid: '#0a2a32', horizon: '#1d4a52', hemiSky: '#3a8a7a' },
          numbers: { stars: 1 },
          fogFarMul: 1.3,
          features: { aurora: 1 },
        },
      },
    },
    // Sky / light keyframes by SUN ELEVATION (deg), blended smoothly; weather is applied on top.
    keys: [
      {
        el: -18, zenith: '#040a1c', skyMid: '#0b1736', horizon: '#1c2c54', fog: '#0e1730', ground: '#0d111c', glow: '#3d5288',
        glowStrength: 0.2, sunColor: '#ff8a50', sunIntensity: 0, sunDisk: 0, sunSize: 1.8,
        hemiSky: '#3a4f8c', hemiGround: '#1e1c34', hemiIntensity: 0.4, envIntensity: 0.6, exposure: 1.06,
        cloudLit: '#3c4670', cloudShade: '#11162a', waterDeep: '#03142a', waterMid: '#072240', waterShallow: '#103c56',
        bloomStrength: 0.45, bloomThreshold: 1.1, stars: 1, night: 1,
      },
      {
        el: -7, zenith: '#11285f', skyMid: '#2c4b8c', horizon: '#6d7fb8', fog: '#3f4c7c', ground: '#262b46', glow: '#9a86c8',
        glowStrength: 0.55, sunColor: '#ff7a48', sunIntensity: 0, sunDisk: 0, sunSize: 1.8,
        hemiSky: '#5a6fb0', hemiGround: '#363052', hemiIntensity: 0.7, envIntensity: 0.65, exposure: 1.12,
        cloudLit: '#857eb2', cloudShade: '#2a3052', waterDeep: '#071d3a', waterMid: '#15345c', waterShallow: '#285874',
        bloomStrength: 0.42, bloomThreshold: 1.15, stars: 0.55, night: 0.85,
      },
      {
        el: -1.5, zenith: '#2a4590', skyMid: '#8a78b8', horizon: '#ff9e74', fog: '#c4919a', ground: '#5a4c66', glow: '#ff7845',
        glowStrength: 1.6, sunColor: '#ff6a30', sunIntensity: 0.35, sunDisk: 14, sunSize: 2.0,
        hemiSky: '#8f8fd0', hemiGround: '#6a4c6e', hemiIntensity: 0.85, envIntensity: 0.55, exposure: 1.1,
        cloudLit: '#ff9a7a', cloudShade: '#5d4f86', waterDeep: '#16345e', waterMid: '#2e5480', waterShallow: '#4f8098',
        bloomStrength: 0.5, bloomThreshold: 1.2, stars: 0.12, night: 0.5,
      },
      {
        el: 4, zenith: '#3a62ae', skyMid: '#b090c4', horizon: '#ffc08e', fog: '#e8b69e', ground: '#7d6a86', glow: '#ff9a52',
        glowStrength: 1.4, sunColor: '#ffa868', sunIntensity: 2.4, sunDisk: 20, sunSize: 1.6,
        hemiSky: '#c6b6e8', hemiGround: '#b08690', hemiIntensity: 1.15, envIntensity: 0.5, exposure: 1.08,
        cloudLit: '#ffc09a', cloudShade: '#8f78a8', waterDeep: '#1d4a7a', waterMid: '#36709e', waterShallow: '#58a8b2',
        bloomStrength: 0.4, bloomThreshold: 1.3, stars: 0, night: 0.12,
      },
      {
        el: 14, zenith: '#2f72c8', skyMid: '#84b8e2', horizon: '#f0dcc6', fog: '#e4dbcf', ground: '#9aa2b0', glow: '#ffd2a0',
        glowStrength: 0.9, sunColor: '#ffd9ae', sunIntensity: 3.0, sunDisk: 24, sunSize: 1.2,
        hemiSky: '#b8d4f8', hemiGround: '#8f80a8', hemiIntensity: 1.35, envIntensity: 0.55, exposure: 0.97,
        cloudLit: '#fff0e0', cloudShade: '#aaa4cc', waterDeep: '#0f5a88', waterMid: '#2190b8', waterShallow: '#4cccc2',
        bloomStrength: 0.32, bloomThreshold: 1.5, stars: 0, night: 0,
      },
      {
        el: 32, zenith: '#2a7bd2', skyMid: '#68b3e6', horizon: '#cde6f1', fog: '#cfe6f0', ground: '#a9b8c4', glow: '#fff1d6',
        glowStrength: 0.55, sunColor: '#fff1dc', sunIntensity: 3.3, sunDisk: 26, sunSize: 1.0,
        hemiSky: '#bfe0ff', hemiGround: '#8a86b0', hemiIntensity: 1.5, envIntensity: 0.55, exposure: 0.94,
        cloudLit: '#ffffff', cloudShade: '#b4b5d8', waterDeep: '#0f5f8c', waterMid: '#1f97bd', waterShallow: '#47d3c6',
        bloomStrength: 0.3, bloomThreshold: 1.6, stars: 0, night: 0,
      },
    ],
  },

  // ───────────────────────────── props & parked cars (owner: src/world/props) ───
  props: {
    // Shared with src/world (bench placement) — keep the bench model matching these numbers.
    benchSeatHeight: 0.46, // m, seat surface above ground
    benchSeatSpacing: 0.62, // m between seat centers
    // Bus-stop shelter (PropPlacement 'busStop', p = shelter base centre, yaw = facing the road): its built-in 3-seat
    // bench seat centre sits at local (0, benchSeatHeight, busStopBenchOffset) — world can use it for Bench entries.
    busStopBenchOffset: -0.42,
    busStopBenchSeats: 3,
    // rendering
    lodScale: { low: 0.6, medium: 0.8, high: 1.0 }, // × per-kind LOD/cull distances
    rebuildFrames: 3, // re-cull instanced batches at least every N frames (and on camera jumps)
    shadowDistance: 60, // m — near-LOD casters beyond this don't cast
    sway: 1.0, // palm/tree/windsock sway multiplier (× wind from GLOBAL_UNIFORMS.uWind)
    traffic: { green: 7, amber: 2, allRed: 1 }, // s, per direction (2-phase intersections)
    // night lights
    glowIntensity: 1.0,
    poolIntensity: 0.24,
    lightIntensity: 55, // pooled real PointLight intensity (candela-ish, decay 2)
    lightDistance: 24,
    lightUpdate: 0.5, // s between nearest-streetlight reassignments
    carLightsChance: 0.35, // share of parked cars with parking lights on at night
    // physics
    activeRadius: 60, // m around the focus where props / parked cars get pooled bodies
    releaseRadius: 75,
    maxLightBodies: 150,
    maxHeavyBodies: 140,
    maxCarBodies: 40,
    planeParkAltitude: 80, // m AGL: above this (flying) all prop / parked-car bodies are parked
    respawnDistance: 80, // m: disturbed props respawn when this far AND out of view…
    respawnDelay: 5, // …for this long (s)
    hitWakeSpeed: 1.2, // m/s: a prop woken faster than this counts as hit
    kickUp: 0.3, // × hit speed added upward for a satisfying launch
    kickUpMax: 7,
    kickSpin: 0.6,
    lightLinearDamping: 0.15,
    lightAngularDamping: 0.4,
    carLinearDamping: 0.55,
    carAngularDamping: 1.4,
    carHitDv: 2.0, // m/s velocity change that counts as a parked-car hit
    carGlassDv: 7.5, // m/s velocity change that shatters a parked car's windows
    blastLightDv: 20, // m/s at the blast centre for light props
    blastCarDv: 9, // m/s at the blast centre for parked cars
    blastTopple: 0.35, // falloff above which heavy props topple in a blast
    blastRadiusMul: 1.3, // × explosion radius for the impulse
  },

  // ───────────────────────────── vehicle physics (owner: src/vehicle) ───────────
  vehicle: {
    /** W06 (V01): terrain-relative out-of-world reset + soft CCD next to steep walls (PlayerVehicle.killFloor / wallGuard). */
    killFloor: {
      below: 60, // m under the ground near the car (canyon floors / abysses sit far below 0) → reset
      hardStop: -3000, // m: absolute floor whatever the ground says
      steepDeg: 60, // terrain.steepNear(x, z, 12) above this → soft-CCD prediction on the chassis
      ccdMinSpeed: 20, // m/s: slower than this a wall can't be tunnelled through
      softMax: 12, // m: max soft-CCD prediction distance
    },
    /** Rigid body / chassis collider. */
    chassis: {
      comHeight: 0.4, // m above the ground plane (car local) — low centre of mass = stable, never tippy
      comForward: 0.08, // m forward bias of the centre of mass (slight nose weight = stable at speed)
      inertiaPitch: 1.35, // multipliers on the collider-box inertia (bigger = calmer rotation)
      inertiaYaw: 1.1,
      inertiaRoll: 1.7,
      angularDamping: 0.2,
      friction: 0.3, // collider friction: low so the car slides along walls instead of snagging
      restitution: 0.1,
      borderRadius: 0.14, // rounded collider edges ride over kerbs instead of catching
      spawnLift: 0.12, // m dropped onto the suspension at spawn/reset
    },
    /** Suspension (per-model stiffness/damping multipliers live in `models`). Stiffness/damping are per unit mass (Rapier). */
    suspension: {
      restLength: 0.32, // m
      travel: 0.22, // m each way around rest length
      stiffness: 38, // → ~2 Hz ride, static sag = |g| / (4 * stiffness)
      compression: 2.7, // damping while compressing
      relaxation: 3.9, // damping while extending
      maxForceG: 8, // per-wheel force cap, in multiples of (mass * g)
      rideHeightRange: 0.06, // m of rest-length change for stance.rideHeight = ±1
      bumpStop: 2.2, // extra upward accel (×|g|) when a wheel is fully compressed (hard landings)
    },
    /** Engine & gearbox (shared). Per-model torque/redline/final drive in `models`. */
    engine: {
      idleRpm: 900,
      launchRpm: 3400, // clutch-slip rpm when pulling away in 1st at full throttle
      // Normalised torque at rpm/redline = 0, .15, .35, .55, .75, .9, 1
      torqueCurve: [0.55, 0.64, 0.86, 1.0, 0.98, 0.9, 0.8],
      gears: [2.85, 1.92, 1.45, 1.17, 0.97],
      reverseRatio: 3.3,
      efficiency: 0.88,
      refWheelRadius: 0.34, // final drive is scaled by wheelRadius/ref so wheel size doesn't change gearing
      shiftUp: 0.93, // upshift at this fraction of redline (full throttle)
      shiftUpLight: 0.5, // … and at light throttle
      shiftDown: 0.52, // downshift below this fraction (full throttle)
      shiftDownLight: 0.28,
      shiftTime: 0.2, // s torque cut on upshift
      downshiftTime: 0.12,
      limiterCut: 0.07, // s of fuel cut when bouncing off the rev limiter
      rpmResponse: 16, // 1/s rpm smoothing on the ground
      freeRevResponse: 5, // 1/s rpm smoothing when airborne / clutch in
      engineBraking: 1.3, // (legacy, unused: coasting decel lives in brakes.coast*)
      turboSpool: 1.3, // 1/s turbo spool-up (perf engine ≥ 1)
      turboDecay: 3.5, // 1/s spool-down
      maxReverseKmh: 30,
      topGearSoftLimit: 0.035, // top gear: torque fades over the last 3.5% below redline (smooth top speed, no limiter bounce)
    },
    /** Per-model base parameters. torque = Nm per tonne of car mass (so models' masses keep their feel). */
    models: {
      // coupe = aggressive two-seater: quickest, sharpest, rev-happy (7.6k redline, short gearing), ≈205 km/h governed
      coupe: { refMass: 1300, torque: 240, redline: 7600, finalDrive: 4.74, drag: 0.45, gripFront: 1.14, gripRear: 1.22, sideFront: 1.1, sideRear: 1.08, stiffness: 1.12, damping: 1.05, comHeight: 0.38, driveFront: 0, steerMax: 0.62, brake: 1.05, downforce: 1.15 },
      muscle: { refMass: 1550, torque: 232, redline: 6400, finalDrive: 4.0, drag: 0.45, gripFront: 1.0, gripRear: 1.04, sideFront: 0.95, sideRear: 0.9, stiffness: 0.9, damping: 0.95, comHeight: 0.42, driveFront: 0, steerMax: 0.58, brake: 0.95, downforce: 0.8 },
      hatch: { refMass: 1080, torque: 205, redline: 7400, finalDrive: 5.05, drag: 0.55, gripFront: 1.06, gripRear: 1.14, sideFront: 1.05, sideRear: 1.02, stiffness: 1.05, damping: 1.0, comHeight: 0.4, driveFront: 1, steerMax: 0.64, brake: 1.0, downforce: 0.8 },
      suv: { refMass: 1900, torque: 214, redline: 6200, finalDrive: 4.4, drag: 0.62, gripFront: 0.98, gripRear: 1.06, sideFront: 0.95, sideRear: 0.98, stiffness: 0.78, damping: 1.05, comHeight: 0.52, driveFront: 0.45, steerMax: 0.56, brake: 0.95, downforce: 0.6 },
    },
    /** Performance upgrades (perf levels 1 and 2; level 0 = stock = ×1). */
    perf: {
      engineTorque1: 1.14, engineTorque2: 1.3,
      engineRedline1: 250, engineRedline2: 500, // +rpm
      engineFinal1: 0.97, engineFinal2: 0.94, // taller gearing → higher top speed
      turbo1: 0.08, turbo2: 0.15, // extra torque at full spool
      tyreGrip1: 1.09, tyreGrip2: 1.18,
      tyreSide1: 1.06, tyreSide2: 1.12,
      brake1: 1.2, brake2: 1.4,
      suspStiff1: 1.12, suspStiff2: 1.25,
      suspDamp1: 1.1, suspDamp2: 1.2,
      suspRoll1: 1.25, suspRoll2: 1.5,
      suspGrip1: 1.03, suspGrip2: 1.06,
    },
    /** Steering. Angle shrinks with speed: max / (1 + (v/falloffSpeed)^falloffPow), never below minAngle. */
    steer: {
      minAngle: 0.07, // rad at top speed
      falloffSpeed: 15, // m/s at which the lock is halved
      falloffPow: 1.3,
      rate: 5.5, // input units/s toward target at low speed (smooths digital touch/keys)
      rateHighSpeed: 2.8, // … at high speed
      returnRate: 8, // toward centre
      rateSpeed: 40, // m/s where rateHighSpeed applies
      countersteer: 0.75, // auto-countersteer gain on body slip angle (drift recovery)
      countersteerMax: 0.5, // rad
    },
    brakes: {
      decel: 11.0, // m/s² at full pedal (≈ 100→0 km/h in 2.4 s), capped per wheel by the tyre grip (ABS)
      frontBias: 0.64,
      absLimit: 0.92, // fraction of each tyre's grip (μ·load) the brakes may use — ABS: no lock-up, steering stays alive
      absPulse: 0.08, // ABS modulation depth when a wheel is at its grip limit
      absHz: 12,
      pedalRate: 14, // 1/s brake pedal ramp (fast bite)
      coastBase: 0.5, // m/s² coasting decel (engine braking + rolling drag, aero included) with no pedal pressed…
      coastPerSpeed: 0.1, // … + this × speed (m/s) …
      coastMax: 4.0, // … capped (≈ 14 km/h per second at high speed)
      oppositeBrake: 1.5, // m/s: rolling against the selected direction faster than this → the drive pedal brakes first
      handbrake: 0.9, // rear lock impulse in multiples of the rear axle's grip
      reverseBelow: 1.2, // m/s: brake pedal engages reverse below this forward speed
      parkHold: 0.6, // m/s: below this with no pedal the car holds still (no creeping)
    },
    tyres: {
      handbrakeRearSide: 0.08, // rear side-grip multiplier while the handbrake is held
      handbrakeRearGrip: 0.45, // rear friction multiplier while the handbrake is held
      driftRearSide: 0.5, // rear side grip held while power-sliding (slip > driftSlipDeg, throttle, steering into the turn)
      driftSlipDeg: 9,
      driftTargetDeg: 30, // drift assist: rear grip is modulated to hold about this slip angle while power-sliding
      driftGripGain: 0.035, // rear side-grip change per degree of slip error
      driftThrust: 3.2, // m/s² arcade push along the velocity while power-sliding (drifts keep their flow instead of scrubbing)
      gripDropRate: 10, // 1/s rear grip falls when the handbrake is pulled
      gripRecoverRate: 1.3, // 1/s rear grip returns after the handbrake/drift
      highSpeedSide: 0.85, // side stiffness multiplier at top speed (calmer at speed)
      slipLatStart: 1.2, // m/s lateral slip at which skid output begins
      slipLatFull: 6, // m/s lateral slip for full skid
      launchSlip: 0.65, // wheelspin/smoke intensity when launching flat out in 1st
      launchSlipSpeed: 7, // m/s below which launch wheelspin happens
      surface: { asphalt: 1, concrete: 1, metal: 0.9, wood: 0.95, plastic: 0.9, glass: 0.85, foliage: 0.75, grass: 0.72, sand: 0.62, water: 0.45, flesh: 0.8, rock: 0.9, snow: 0.5, dirt: 0.78, gravel: 0.72 },
      surfaceDrag: { sand: 2.2, grass: 1.0, water: 5, foliage: 1.2, dirt: 0.5, gravel: 0.8, snow: 1.0 }, // extra m/s² rolling drag
    },
    aero: {
      rolling: 0.012, // rolling resistance (× m g)
      downforce: 1.5, // N per (m/s)² per tonne (scaled by model downforce)
    },
    /** Stability assists. */
    assist: {
      bodyRoll: 0.36, // m: lateral-accel roll moment arm (Rapier suppresses tyre roll moments → add visible, weighty body roll)
      rollStiffness: 10, // 1/s² righting accel per rad of roll (relative to ground) when grounded
      rollDamping: 4.5, // 1/s
      rollLimitDeg: 14, // beyond this roll, righting gets 3× stronger (curbs/two-wheeling)
      yawDamping: 3.2, // ESC: 1/s correction of yaw rate beyond what the steering asks for
      handbrakeEsc: 0.0, // ESC multiplier while the handbrake is held
      driftEsc: 0.25, // ESC multiplier while power sliding
      escRecover: 1.2, // 1/s ESC fade-back after handbrake/drift
      maxSlipDeg: 52, // body slip angle limiter (no spin-outs unless forced) at low speed…
      maxSlipHighDeg: 24, // … shrinking to this at maxSlipHighKmh
      maxSlipHighKmh: 200,
      escHighSpeed: 1.0, // extra ESC gain per 50 m/s of speed
      slipLimiter: 7, // 1/s² per rad beyond maxSlip
      wheelbaseFallback: 2.6,
    },
    /** Air control. Accelerations in rad/s². */
    air: {
      pitch: 5,
      roll: 4.5,
      yaw: 3,
      autoLevel: 5, // pulls toward the landing surface normal for clean landings
      takeoffPitchDamp: 7, // 1/s pitch-rate damping right after leaving a ramp (keeps the ramp angle, no nose dive)
      takeoffTime: 0.35, // s
      damping: 1.4, // 1/s angular velocity damping (pitch/roll) while airborne
      delay: 0.15, // s without wheel contact before air control engages
    },
    recovery: {
      stuckTime: 2, // s upside down / stuck before the "Flip car" prompt
      upDot: 0.35, // car up·world up below this = on its side / roof
      stuckSpeed: 1.0, // m/s
      flipLift: 1.1, // m above the ground
      flipDuration: 0.5, // s righting animation
    },
    impact: {
      eventDv: 0.15, // m/s per step: contact-force event threshold (Δv = F·dt/m)
      minDv: 1.0, // m/s Δv for an impact event
      maxDv: 20, // m/s Δv = strength 1 (≈ a 70 km/h wall hit)
      cooldown: 0.22, // s per partner
      scrapeSpeed: 2.5, // m/s sliding speed along a surface for a scrape
      scrapeFull: 18, // m/s = scrape intensity 1
      vibrateMin: 0.35, // strength above which we ask for haptics
      groundScale: 0.35, // strength multiplier for belly/landing hits on the ground
    },
    damage: {
      dentMin: 0.12, // impact strength needed to dent
      dentScale: 1.0,
      glassCrack: 0.45, // single-hit strength to crack the glass
      glassShatter: 0.8,
      glassCrackAccum: 1.2, // accumulated strength
      glassShatterAccum: 2.6,
      bumperHang: 0.6, // accumulated strength per end → bumper hangs
      bumperDetach: 1.5, // → bumper falls off
      bumperZone: 0.45, // |local z| > halfLength × this = bumper zone
    },
    explosion: {
      radius: 14,
      force: 1,
      upSpeed: 9, // m/s thrown up
      sideSpeed: 2.5, // m/s random horizontal
      spin: 3.2, // rad/s random tumble
      radialStrength: 13, // m/s at the centre (props / parked cars / old debris)
      radialUpBias: 0.6,
      debrisSpeed: 8, // m/s outward for detached parts
      debrisUp: 6,
      debrisSpin: 8,
      charTime: 0.7, // s to fully char the body
      maxDebris: 18,
      debrisNoPlayerTime: 0.6, // s before fresh debris can collide with the car
    },
    // ─── Part 3 ───
    /** Turbo (SPEC-PART3 §7). */
    turbo: {
      drainTime: 6, // s of continuous boost from full
      rechargeTime: 10, // s to refill when not boosting
      highwayRecharge: 2, // recharge multiplier above highwayRechargeKmh on a highway
      highwayRechargeKmh: 120,
      airDrain: 1.5, // drain multiplier while airborne (glide)
      minRestart: 0.12, // charge needed to restart after running dry
      buildIn: 0.3, // s for the push to build in
      release: 0.12, // s to fade out on release
      accel: 7.5, // m/s² extra push (≈2.5× normal acceleration) — perf.turbo multiplies
      topFactor: 1.58, // turbo top speed = car's normal top speed × this (stock coupe ≈ 205 → ≈ 320 km/h)
      fadeSpeed: 8, // m/s below turbo top speed where the push fades out
      noseLift: 0.8, // rad/s pitch-up kick on activation (≈2–3° nose lift, then settles)
      steerGain: 0.25, // +25% steering response / lock while boosting
      sideGrip: 0.85, // tyre side-grip ratio while boosting (−15%)
      escScale: 0.5, // stability assist halved while boosting
      wobbleYaw: 6, // rad/s² low-frequency yaw wobble at wobbleFullKmh (tyres damp most of it → a few degrees)
      wobbleFreq: 0.55, // Hz
      shake: 9, // rad/s² high-frequency roll/pitch body shake at wobbleFullKmh
      shakeFreq: 8, // Hz
      wobbleStartKmh: 90,
      wobbleFullKmh: 320,
      lowGripWild: 1.1, // wobble/kick multiplier per unit of lost grip (rain ≈ ×1.3, snow ≈ ×1.6) — softened: snow was 16° slip
      liftOffYaw: 0.3, // rad/s yaw kick when releasing turbo mid-corner
      liftOffRearSide: 0.55, // rear side grip during the lift-off kick
      liftOffTime: 0.45, // s
      liftOffMinYawRate: 0.1, // rad/s cornering needed for the kick
      perfAccel1: 1.15, perfAccel2: 1.3, // perf.turbo levels
      perfTop1: 0.08, perfTop2: 0.16, // + topFactor
      perfDrain1: 1.15, perfDrain2: 1.3, // × drainTime
    },
    /** Airborne mode, landings, barrel roll (SPEC-PART3 §8, §8a). */
    stunts: {
      minKmh: 60, // takeoff speed for airborne mode
      enterAir: 0.12, // s with no wheel contact before checking
      minPredicted: 0.45, // s predicted total air time to enter airborne mode
      minStuntAir: 0.5, // s air time for landing pop-ups
      badLandingDeg: 45, // roll/pitch beyond this (or roof/nose first) = crash landing
      crashExplodeSpeed: 24, // m/s impact speed of a crash landing that blows the car up
      crashDamage: 0.7, // dent/glass strength of a crash landing
      rollMinAir: 0.8, // s predicted air time needed for a barrel roll
      rollTimeFrac: 0.7, // finish the 360° in this fraction of the remaining air time
      rollMinTime: 0.45, // s fastest roll
      rollMaxTime: 1.4, // s slowest roll
      rollStabiliseDeg: 60, // last degrees auto-stabilised to come out level
      megaAirTime: 2.2, // s predicted air time = mega jump (slow-mo dip on rolls)
      slowMoScale: 0.6,
      slowMoTime: 0.4,
      predictStep: 0.1, // s ballistic prediction step (ray per step)
      predictMax: 6, // s
    },
    /** Turbo in the air = glide (SPEC-PART3 §8b). */
    glide: {
      liftAtRef: 0.85, // lift as a fraction of weight at refKmh
      refKmh: 250,
      maxLift: 0.88, // cap (fraction of weight) — always a slow descent
      drag: 0.35, // extra N per (m/s)² per tonne while gliding
    },
    /** Weather & environment effects on the car. */
    weather: {
      aquaThreshold: 0.35, // puddle depth that triggers aquaplaning
      aquaMinKmh: 60,
      aquaTime: 0.3, // s of light steering
      aquaGrip: 0.35, // front grip multiplier while aquaplaning
      aquaSide: 0.25, // front side-grip multiplier while aquaplaning
      crosswind: 3.2, // N per (m/s)² of lateral wind at full effect
      crosswindMinKmh: 60,
      crosswindFullKmh: 220,
      bridgeWind: 2.2, // multiplier on bridges
      bridgeHeight: 6, // m of road above terrain = bridge
    },
    /** Player headlights: ONE SpotLight pair created at init (intensity 0 when off). */
    headlights: {
      autoNight: 0.3, // env.nightFactor above this → lights on automatically
      autoFog: 0.5, // weather.fog above this → lights on
      lowIntensity: 28, lowDistance: 48, lowAngle: 0.52, lowPitch: -0.07,
      highIntensity: 55, highDistance: 110, highAngle: 0.36, highPitch: -0.015,
      penumbra: 0.55,
      decay: 1.4,
      height: 0.62, // m above the car origin
      inset: 0.12, // m behind the front of the chassis box
      spread: 0.58, // m from the centre line
    },
    /** Wheel visuals while driving. */
    wheelVisual: {
      camberMaxDeg: 8, // stance.camber = 1 → tops tilted inward by this (matches the garage preview)
    },
    /** Frozen chassis after reset/teleport until terrain colliders are ready. */
    freeze: {
      radius: 60, // m of terrain that must be loaded
      maxTime: 5, // s
      parkSettle: 1.5, // s still in plane mode before the parked car is frozen
    },
    /** Engine stall (vehicle.stall(s), E03 lightning): dead engine, flickering lamps + dash, then a crank and a catch. */
    stall: {
      maxSeconds: 30, // clamp of stall(s)
      crankTime: 0.55, // s of starter cranking at the end of the stall (matches the audio starter, ~0.5 s)
      hop: 1.3, // m/s upward kick when the engine dies (the jolt of the strike)
      twitch: 0.6, // rad/s random yaw kick with the jolt
      speedCut: 0.12, // fraction of the horizontal speed lost on the jolt
      coastMul: 1.8, // coasting decel × this while the engine is dead (dragged in gear)
      spinDown: 3.2, // 1/s rpm decay to 0 after it dies
      flare: 2.4, // lamp level of the surge on the strike (blazing) …
      flareTime: 0.22, // … for this long, then the lamps die and stutter
      slot: 0.045, // s per flicker frame
      arcTime: 1.7, // s of blue arcs crawling over the body
      arcRate: 16, // arcs per second at the start (fading out)
      catchRpm: 0.45, // rpmNorm blip when it catches
      surge: 1.35, // lamp level when it catches …
      surgeTime: 0.35, // … easing back to 1 over this
    },
    /** Burst tyres (T6 · V05 tyres, src/vehicle/Tyres.ts): F01 blast waves (blastWave), `wreck tyre …`, burstTyre(i). */
    tyreBurst: {
      radius: 0.8, // Rapier wheel radius × this on a flat (that corner drops onto the rim)
      grip: 0.4, // friction slip and side stiffness × this
      drag: 0.3, // rim rolling resistance × the wheel load, at the contact point: the car pulls to that side
      twitch: 0.3, // rad/s yaw kick toward the burst side when it blows at speed
      thump: 0.09, // m/s up-kick at that corner once per wheel turn (the flapping carcass), fades at high speed
      sparkSpeed: 6, // m/s: above it the bare rim throws sparks on hard ground (scrape events: fx sparks + audio)
      sparkFull: 30, // m/s where the rim scrape reaches sparkMax
      sparkMax: 0.7,
      squash: 0.8, // visual wheel height × this on a flat …
      widen: 1.07, // … and width × this (the sidewall bulges)
      shreds: 12, // black rubber shreds thrown by the burst (× particle scale)
      volume: 0.8, // bang + hiss loudness (sfx bus)
      blastNear: 0.45, // huge blast: closer than this fraction of its range (0..1 = edge..centre) → 2 tyres, else 1; nuke → 2
    },
    /**
     * Invincible car (T6 · G02-b, src/vehicle/Shield.ts): vehicle.invincible(s) (☄ meteor arrival 2 s), command
     * `invincible`, god toggle. Blast waves, crash landings, dents and non-command tyre bursts bounce off a hex bubble.
     */
    invincible: {
      maxSeconds: 3600, // longest run one call sets (`invincible on` / the god toggle)
      bubble: 1, // hex bubble brightness (0 = no bubble: the car is still invincible)
      pad: 1.38, // bubble radii = chassis half extents × this + 0.2 m (length / width) …
      padY: 1.75, // … and height (from the ground to over the roof)
      upTime: 0.45, // s the bubble takes to rise from the ground when it comes up
      idle: 0.34, // rim brightness while it is up …
      idleLong: 0.1, // … settling to this after ~5 s (long runs: mostly the hits flare)
      endTime: 0.5, // s of flicker before it drops
      flareMin: 0.12, // contact strength (0..1) that ripples the bubble
      hexSize: 0.34, // m across one hex cell
      color: '#86e6ff',
      volume: 0.5, // ping / hum loudness (sfx bus)
    },
    /**
     * Damage 2.0 (T6 · V05, src/vehicle/Damage.ts zones + Panels.ts + Wreckage.ts): contacts → damage points
     * dp = Δv × dpPerDv × √(mass t) into 9 zones (front rear left right roof + the 4 wheel corners); thresholds in dp
     * for hero cars (driven generated vehicles scale them by def hp / 120).
     */
    damage2: {
      dpPerDv: 4, // D01's impact formula: a 30 m/s wall hit in a 1.3 t car ≈ 137 dp
      minDv: 0.8, // m/s Δv in one step below which a contact adds no damage points (pushing, resting)
      hitWindow: 0.3, // s: contacts with the same partner this close together are ONE hit (split / wheel checks)
      cornerR: 0.95, // m (xz) from a wheel centre: the hit also lands on that wheel's corner zone
      bumperHang: 40,
      bumperOff: 70,
      hoodOpen: 60, // hood pops (wind lifts it at speed: the hood camera is half blind) …
      hoodOff: 110, // … and tears off
      doorOpen: 50, // door springs open and flaps (hinge at its front edge) …
      doorOff: 100, // … and tears off
      trunkOpen: 60,
      trunkOff: 110,
      wheelOff: 120, // dp at a wheel corner …
      wheelOffSpeed: 18, // … from a hit faster than this (m/s): the wheel flies, the corner drops and scrapes
      cornerGrip: 0.3, // friction of the bare corner on the road (pull toward the missing wheel)
      tyreHitR: 0.5, // m: a D01 'bullet' hit this close to a wheel (+ half its radius) bursts the tyre
      cornerSpark: 0.12, // m: corner this close to the ground → sparks + scrape events
      thinWidth: 0.8, // m: contact points spread less than this = a thin obstacle (pole, tree, pier)
      roofPerCrash: 100, // roof zone dp per unit of crash strength (rollovers, crash landings, blast waves)
      crumpleMin: 150, // one hit ≥ this many dp folds the body in at the impact (up to crumpleMax m deep)
      crumpleMax: 0.6,
      crumplePerDp: 0.0022, // m of crumple per dp above crumpleMin
      crumpleSpeed: 8, // m/s closing speed a hit needs to crumple (a long grind along a wall only scuffs)
      // hinged panels (Panels.ts): angles in degrees, accelerations in rad/s²
      doorMax: 70, // a sprung door swings 0..doorMax around its front hinge
      doorAjar: 5, // never latches again: rests this far open
      hoodMax: 78, // the wind slams a popped hood up against the windshield
      hoodAjar: 14, // a popped hood stands this far up (tented)
      trunkMax: 85,
      trunkAjar: 6,
      hingeDamp: 1.6, // angular damping of a hinge
      slamBounce: 0.4, // restitution off the frame / the stop
      windDoor: 0.006, // wind closing a door: × v² sin θ
      windHood: 0.025, // wind lifting a popped hood: × v² sin(θ + 0.25) (flies up past ~120 km/h)
      turbulence: 1.2, // random flap kicks: rad/s² per m/s of speed
      windRipSpeed: 33, // m/s: a door open past 40° faster than this rips off after windRipTime s
      windRipTime: 1.8,
      // split: one hit (episode) ≥ splitThin dp on a thin obstacle, or ≥ splitAny anywhere, tears the car in two
      splitThin: 230, // ≈ 190 km/h side-on into a pole (D01's formula, 1.3 t)
      splitAny: 380,
      splitRearMass: 0.45, // the rear half's share of the mass (you keep the front)
      splitSpin: [2, 4] as [number, number], // rad/s the rear half cartwheels at
      splitFrontSpin: 1.6, // rad/s yaw kick of the front half
      splitSlowMo: 0.3, // time scale for splitSlowTime real s at the moment
      splitSlowTime: 0.9,
      // engine (Wreckage.ts): front zone dp (× zone scale) → smoke / fire; total dp past hp → fire too
      hp: 400, // the car's damage points budget: past 60 % it smokes, past 100 % the engine burns
      engineSmoke: 150,
      engineFire: 250,
      cookOff: 6, // s an engine fire burns before the car cooks off (explodes) unless water reaches it
      heatFire: 60, // fire / lava damage points on the car that set the engine bay alight
      smokePower: 0.85, // drive force × this while smoking …
      firePower: 0.6, // … and while burning (it misfires)
      // fuel leak: rear / side zone ≥ leakDp (× zone scale) or a blast hit ≥ leakBlast dp → leaking leakTime s
      leakDp: 50,
      leakBlast: 30,
      leakTime: 60,
    },
    /** Fuel trails (T6 · V05, src/vehicle/FuelTrail.ts): the leak's glossy line on the road and its racing flame. */
    fuel: {
      spacing: 1.5, // m between segment drops
      gap: 12, // m: a longer jump between drops (airborne, teleport) breaks the line
      width: 0.55, // m (× 0.75..1.25 per segment)
      speed: 12, // m/s: the flame front along the trail, both ways
      scrapeR: 2, // m: a scrape spark this close to a wet segment lights it
      exhaustR: 2.2, // m: turbo flames light a wet segment this close to an exhaust tip
      catchR: 3, // m: the flame reaching the head of a trail this close to the tank blows the car
      flameSize: 1.3, // fx fuel fire on every 4th burning segment …
      burnTime: 7, // … burning this long (s)
      scorchTime: 25, // s the scorch line stays after it burned
      life: 90, // s a wet trail takes to evaporate
      heatDp: 10, // D01 'fire' damage of every 4th burning segment (r 2.2 m): fleet cars, props, people
    },
  },

  // ───────────────────────────── camera (owner: src/camera) ─────────────────────
  camera: {
    fov: 62, // chase FOV at rest (vertical, designed for 16:9 — see aspect* below). Engine reads fov/near/far at boot.
    near: 0.1,
    far: 1500,
    // chase
    fovMax: 78, // chase FOV at speedRef
    speedRef: 55, // m/s (~200 km/h) where speed-driven effects max out
    distance: 6.3, // m behind the car's center at rest (scaled by car length)
    distanceMax: 8.6, // at speedRef
    height: 1.7, // m above the car's center at rest (scaled by car height)
    heightMax: 2.05,
    lookHeight: 0.5, // aim point above the car's center
    lookAhead: 1.5, // m ahead of the car at rest
    lookAheadMax: 6.5,
    headingSmooth: 0.22, // s, heading spring at speed
    headingSmoothSlow: 0.42, // s, heading spring at low speed
    headingSmoothAir: 0.65, // s, airborne / tumbling (follows the flight path)
    velFollow: 0.22, // 0..1 lean toward the velocity direction while gripping
    driftFollow: 0.62, // 0..1 lean toward the velocity direction while sliding (shows the drift angle)
    turnLead: 0.14, // s of yaw rate → aim into the turn
    turnLeadMax: 0.12, // rad
    turnRoll: 0.03, // rad max bank into turns
    inertia: 5.5, // 1/s stiffness of the inertia offset (crash surge, acceleration lag, landing dip)
    inertiaMax: 1.5, // m soft limit of the inertia offset
    inertiaVertical: 0.55, // vertical share of the inertia
    pivotSmooth: 0.07, // s vertical filtering of the follow point (suspension jitter)
    pivotSmoothAir: 0.14,
    distSmooth: 2.2, // 1/s distance/height response
    fovSmooth: 2.4, // 1/s FOV response
    boostFov: 3, // extra degrees at full turbo boost
    airPullback: 0.14, // extra distance fraction on long jumps
    sizeScale: 1, // global multiplier for car-size distance scaling
    zoomMin: 0.75, // mouse-wheel zoom range (multiplier on distance)
    zoomMax: 1.6,
    zoomStep: 0.1, // per 100 px of wheel delta
    wreckDistance: 1.35, // distance multiplier around a burning wreck
    wreckHeight: 1.55,
    wreckOrbit: 0.1, // rad/s slow orbit around the wreck
    // occlusion & ground
    occlusionMargin: 0.35, // m kept between the camera and a wall
    occlusionMinDist: 1.6, // m closest pull-in
    occlusionIn: 22, // 1/s pull-in speed
    occlusionOut: 2.0, // 1/s ease-back speed
    occlusionLift: 1.0, // m raised when fully pulled in (look over the car)
    groundClearance: 0.45, // m above ground / water
    // hood
    hoodFov: 70,
    hoodFovMax: 84,
    hoodHeight: 0.3, // m above the hood surface (auto-detected)
    hoodForward: 0.4, // m forward of the windshield base
    hoodPitch: 0.0, // rad look-down
    nearHood: 0.08, // near plane in the hood cam (chase uses `near`)
    hoodSmooth: 18, // 1/s pitch/roll smoothing
    hoodStabilize: 0.55, // 0..1 roll horizon stabilization
    hoodShake: 0.45, // shake multiplier in the hood cam
    freeLookReturn: 1.6, // s idle before hood free-look recenters
    // hood cam vs a popped hood (V05 hoodOpen): the eye arcs over the rising panel, then leans out of the window
    hoodClear: 0.17, // m the eye keeps above the hood's swing plane (the paint never reaches the near plane)
    hoodLeanOn: 0.6, // hoodOpen that has the driver lean out of the window (after hoodLeanDelay s up there) …
    hoodLeanOff: 0.3, // … and back in once it drops below this (or tears off)
    hoodLeanDelay: 0.3, // s of "hood in your face" before leaning out
    hoodLeanTime: 0.55, // s to lean out
    hoodBackTime: 0.7, // s to come back in
    hoodLeanSide: 1, // 1 = driver's window on the left (+X), -1 = right
    hoodLeanX: 0.06, // m outside the car's widest point (mirrors)
    hoodLeanBack: 0.8, // m behind the hood hinge (the driver's head)
    hoodLeanUp: 0.3, // m above the hood hinge
    hoodLeanArc: 0.1, // m extra rise mid-move (clears the A-pillar)
    hoodLeanYaw: 2, // deg toe-in toward the road ahead
    hoodLeanRoll: 4, // deg head tilt outward
    hoodLeanFov: 4, // deg wider while leaning out
    hoodLeanBuffet: 0.012, // m wind buffeting of the head at ~145 km/h
    hoodSlamRate: 2.2, // hoodOpen/s: hitting the stop faster = a slam (shake + lens punch in the hood view)
    hoodSlamShake: 0.6, // trauma of a full slam
    hoodSlamKick: 3, // deg FOV punch of a full slam
    // orbit / look-back
    orbitSensitivity: 0.0055, // rad per pixel dragged
    orbitReturnDelay: 2.5, // s idle before returning to chase
    orbitBlend: 0.9, // s glide back to chase
    orbitAutoRotate: 0.14, // rad/s turntable when parked in orbit mode
    orbitPitchMin: -0.05,
    orbitPitchMax: 1.25,
    lookBackBlend: 0.16, // s whip-around (0 = cut)
    // explosion cinematic
    cineEnabled: 1, // 0 = no cinematic, shake only
    cineDuration: 3.0, // s (real time)
    cineRadius: 8, // m orbit radius at start
    cineRadiusEnd: 13,
    cineHeight: 0.9, // m above the blast at start (low angle)
    cineHeightEnd: 3.2,
    cineSpin: 0.5, // rad/s orbit speed
    cineFov: 64,
    cineFovEnd: 52,
    cineRoll: 0.07, // rad dutch tilt at mid-shot
    cineBlendIn: 0.35, // s
    cineBlendOut: 1.0, // s back to chase
    // shake
    shakeDecay: 1.1, // trauma per second
    shakeFreq: 16, // Hz-ish noise speed
    shakeMaxAngle: 0.05, // rad yaw/pitch at full trauma
    shakeMaxRoll: 0.07, // rad
    shakeMaxOffset: 0.18, // m
    explosionShake: 1.0, // trauma added by a point-blank explosion
    explosionShakeRange: 70, // m where explosion shake fades out
    explosionShakeTime: 1.6, // s for that trauma to decay
    fovKick: 9, // degrees punched out by a point-blank blast
    fovKickDecay: 4, // 1/s
    // near-miss recoil: a blast close to the camera (anything but your own car's death) shoves it away
    blastPushPeak: 0.42, // m peak offset for a point-blank blast (0 = off)
    blastPushFreq: 2.4, // Hz of the critically damped spring (higher = snappier shove)
    blastPushRangeK: 2.5, // × blast radius where the shove fades out…
    blastPushRangeMin: 10, // …but at least this far (m)
    blastPushRangeMax: 30, // …and at most this far (m), so nukes far away only shake
    // F03 camera override (director shots, free cam): composed over the live camera in CameraRig.lateUpdate
    overrideCancelBlend: 0.3, // s back home when the player takes the camera (C / drag)
    overridePivotRange: 60, // m: blends swing round the subject only when both ends are this close to it
    impactShake: 0.55, // trauma per unit impact strength
    impactMin: 0.06, // ignore weaker impacts
    landingShake: 0.4, // trauma for a hard landing
    vibrationFreq: 30,
    vibrationAngle: 0.0035, // rad at full vibration
    vibrationOffset: 0.012, // m
    speedShake: 1, // vibration amount at top speed
    speedShakeStart: 0.6, // fraction of speedRef where vibration starts
    offroadShake: 0.8, // vibration on grass / sand
    // showcase (title / menu tour)
    showcaseShot: 8.5, // s per shot
    showcaseFadeOut: 0.6,
    showcaseHold: 0.3, // s held dark at a cut (lets streaming catch up)
    showcaseFadeIn: 0.9,
    // aspect-aware FOV
    aspectRef: 1.7778, // aspect the FOVs are designed for
    aspectWideK: 0.5, // 0 = keep vertical FOV, 1 = keep horizontal FOV (wider screens)
    aspectNarrowK: 0.6, // same, for narrower screens (tablets)
    // part 3: turbo, stunts, tunnels
    turboFov: 15, // degrees kicked in while turbo is active (SPEC-PART3: +12–18°)
    turboPullback: 0.14, // extra chase distance fraction while boosting
    turboLower: 0.2, // chase height reduction fraction while boosting
    turboShake: 0.22, // trauma on turbo activation
    turboPunch: 5, // FOV punch (deg) on activation
    turboVibration: 0.6, // continuous body-shake vibration while boosting
    airFov: 4, // extra degrees in big air
    rollOrbit: 0.9, // rad side swing to show a barrel roll
    rollShowTime: 1.2, // s of swing when the roll is only reported by event
    landingBump: 3, // m/s vertical camera kick on a clean landing
    tunnelCloser: 0.12, // distance reduction fraction in tunnels
    tunnelLower: 0.3, // height reduction fraction in tunnels
    // part 2: planes
    planeFar: 14000, // max far plane at altitude
    planeBoardBlend: 1.5, // s camera move car → plane
    planeExitBlend: 1.0, // s plane → car
    planeDistBase: 6, // chase distance = base + size × K (closer: user wants to see the plane)
    planeDistK: 0.78,
    planeHeightK: 0.22, // chase height = 2 + size × K
    planeFov: 60,
    planeFovSpeed: 10, // extra degrees at planeSpeedRef
    planeSpeedRef: 140, // m/s
    planeYawSmooth: 0.35, // s
    planePitchSmooth: 0.45,
    planeRollSmooth: 0.5,
    planePitchFollow: 0.75, // share of the plane's pitch the chase follows
    planeRollFollow: 0.35, // share of the bank the chase follows (horizon tilts a little)
    planeTailWiden: 0.6, // extra distance with the tail blown off (keep the smoke ribbon in frame)
    planeInertiaMax: 4, // m
    planeCockpitFov: 70,
    planeWingFov: 58,
    planeCockpitShake: 0.6, // shake multiplier in mounted plane views
    planeLookReturn: 2, // s idle before free look recentres
    planeEngineShake: 0.45, // trauma for a nearby engine explosion
    cockpitSeqShake: 0.42, // minimum trauma during the middle-split cockpit fall
    planeCineDuration: 2.6, // s orbit around the fireball before following the biggest piece
    planeCineDrag: 1.6, // s drag time constant of the streaking fireball
    crashShotTime: 4, // s of crash shot before settling on the wreck
    crashWaterHeight: 0.8, // m above the waves for water-level crash shots
  },

  // ───────────────────────────── car models (owner: src/vehicle/models) ─────────
  carModels: {
    maxDent: 0.12, // m, deepest single dent
    maxDeform: 0.16, // m, cap on accumulated vertex displacement
    dentScale: 1.0, // multiplier on dent(strength) (strength ~0..1 normal hit, up to 2)
    lampIntensity: 1.0, // global emissive multiplier for lamps
    headOn: 6.0, // headlight lens emissive when on
    drlOn: 3.0, // daytime-running strip with headlights on
    drlDay: 1.4, // daytime-running strip during the day
    tailOn: 1.6, // taillights with headlights on (×1.4 at full night)
    tailDay: 0.45,
    brakeOn: 4.5,
    reverseOn: 5.0,
    underglowDay: 0.35, // ground glow strength by day
    underglowNight: 1.15, // ...and at full night
    fakeBeam: true, // ground beam decal for low-LOD cars with headlights on at night
    beamNight: 0.55,
  },

  // ───────────────────────────── garage (owner: src/ui/garage) ──────────────────
  garage: {
    fov: 34, // deg, product-shot lens
    turntableSpeed: 0.16, // rad/s
    idleResume: 2.6, // s after the last orbit/zoom before the turntable resumes
    orbitSpeed: 0.0085, // rad per dragged px
    orbitInertia: 4.5, // 1/s decay of the orbit fling
    pitchMinDeg: 2,
    pitchMaxDeg: 58,
    zoomMin: 0.6, // × the per-model framing distance
    zoomMax: 1.75,
    defaultYawDeg: 38, // camera 3/4 front-left
    defaultPitchDeg: 12,
    rideHeightVisual: 1.4, // preview body offset = vehicle.suspension.rideHeightRange × this (slightly exaggerated)
    camberMaxDeg: 8,
    showroomSteerDeg: 12, // front wheels turned for the showroom pose
    reflectionScale: 0.5, // floor mirror resolution × drawing buffer (medium/high quality)
    reflectionStrength: 1.0, // × fresnel reflectance of floor / lacquered disc
    envIntensity: 1.0,
    exposure: 1.0, // tone-mapping exposure while the garage is open (restored on close)
    keyLight: 2.2,
    fillLight: 0.75,
    rimLight: 1.7,
  },

  // ───────────────────────────── crash replay (owner: src/replay) ──────────────────
  // seconds recorded (hz samples/s), playback starts leadIn s before the first big moment, slow motion (slowSpeed)
  // within slowWindow s of explosions / impacts, the auto-director cuts every shotSeconds.
  replay: {
    seconds: 14, hz: 30, leadIn: 3.5, slowSpeed: 0.3, slowWindow: 1.4, shotSeconds: 2.8,
    // F12 · Replay 2.0 (cars, heroes, anything but the classic plane passes): a 12 s ring of tracks (the subject + up to
    // trackCap moving objects picked every pickEvery s by speed × size / distance), the auto edit around the key moment
    // tK: chase until tK − shotChase, ground lens until tK + shotGround (slowAuto× from tK − 0.2 to tK + 0.8), top.
    trackSeconds: 12, trackCap: 24, pickEvery: 0.5,
    lead: 4, tail: 4, shotChase: 0.6, shotGround: 1.4, slowAuto: 0.25, slowCloser: 0.1,
    // freeze-frame title card, blend back to the live camera
    card: 1.2, blendBack: 0.8,
    // REPLAY prompt after a moment scoring ≥ promptMinScore (6 s); auto replay (setting) after autoMinScore + autoDelay s
    promptMinScore: 0.9, promptSeconds: 6, autoMinScore: 1.1, autoDelay: 2.2, autoCooldown: 20,
    savedMax: 3, savedMaxPhone: 2, exportMbps: 6,
  },

  // ───────────────────────────── missiles, nukes, sky traffic (owner: src/missiles) ─────────────────────
  missiles: {
    // perpetual traffic (P04 busy skies, src/missiles/SkyFlights): flights in the sky per quality × density (0 off ·
    // 0.5 light · 1 normal · 2 busy · 3 holiday rush) within dataR m of the camera; the nearest are REAL planes (count
    // per quality + maxPinned pins; promote < promoteR, demote > demoteR), the next IMPOSTORS (instanced LOD-2 + strobes,
    // ≤ impostorCap per type within impostorR m, × farScale from farFrom to farTo m). A pin keeps one real pinS s; a hit
    // plane's slot waits replaceS s. despawnR: routeless planes / wrecks leave beyond it (wrecks after wreckKeepS s).
    traffic: {
      count: { low: 6, medium: 10, high: 14 }, maxPinned: 4, promoteR: 6000, demoteR: 7600,
      // Z07 phone audit: phones keep count × phoneCount real planes, promoted within phonePromoteR / demoted beyond
      // phoneDemoteR (an airliner at 6 km is a few pixels on a phone: the impostor tier takes over earlier)
      phoneCount: 0.5, phonePromoteR: 2500, phoneDemoteR: 3300,
      flights: { low: 120, medium: 220, high: 400 }, dataR: { low: 20000, medium: 30000, high: 40000 },
      impostorR: { low: 12000, medium: 25000, high: 25000 }, impostorCap: { low: 32, medium: 64, high: 64 },
      farScale: 1.6, farFrom: 12000, farTo: 18000, density: 1, pinS: 120, replaceS: 20,
      spawnR: 5600, despawnR: 7600, wreckKeepS: 150,
      // P04 slice C: the maxStreams nearest airports within streamR m keep an approach queue (2–5 planes by density,
      // joining at most finalMax m out on the 3° glide path) and send off departures
      streamR: 22000, maxStreams: 3, finalMax: 26000,
      // P04-b: impostor haze length in clear air (m, true distance; weather fog shortens it)
      hazeL: 26000,
    },
    // P04 sky-plane damage (skyTraffic.damage / damageSkyPlane): energy per failure of a part (E03 bolt ≈ 40, meteor 900)
    skyPartHp: 75,
    // rad between the aim and the target for a lock-on (no lock needed to fire). The reticle circle is drawn exactly this
    // big, so "the box inside the circle" = locked (it was 0.35: you started locked, aiming changed nothing you could see)
    lockCone: 0.15,
    seekCone: 0.45, // rad: an unlocked missile's seeker picks the plane up inside this cone…
    seekRange: 6000, // …within this distance (m)
    unguidedS: 18, // s an unlocked missile flies before self-destructing
    terminal: 140, // m: inside this the missile flies straight at its aim point (it never misses)
    impactHold: 6, // s watching the hit plane go down before the control room view returns
    nuke: { fireball: 240, skyRadius: 1800, groundRadius: 700 },
    // P02 SHOOT DOWN (src/missiles/Intercept.ts): slot S m behind / slotUp m above the target (slow targets slowSlot),
    // rear cone (deg), close-in radius (m), braking decel aDec (m/s² ≈ 0.75 × (push 6 + speed brake 9)), conversion arc
    // (behind / beside, m; speed = target + convPlus m/s, ≤ convTopFrac × top; within passR m of its nose and < passMin
    // m off its line it breaks out sideways first), pass-by offset when ahead of it flying its way, afterburner beyond farR. Steering: kHdg (bank rad per rad of heading error, ≤ bankMax deg), slot keeping
    // lateral kLat (1/s) → kVel (1/s) ≤ closeBank deg, speed lead kLead + integral kInt. Slot window: within slotWin m,
    // slotDv m/s, slotDeg for slotHold s (gaps < slotGap forgiven); slow targets: within slowWin m behind for slowHold s.
    // CINE cineS s (FOV down to the target span × 2.2, ≥ cineMinFov), assistS s of slot assist after the handover
    // (off at a stick > assistOff), autopilot off at a stick > pilotOff for pilotOffS s. Timeouts pursueMax / closeMax s
    // (within forceR m behind → CINE anyway). Target AGL < lowAgl = too low; < lowSlotAgl → slot ≥ ground + lowSlotY.
    // Terrain: climb when the path terrainS s ahead clears the ground by < terrainClear m. Weave ±weaveDeg, weaveS s period.
    intercept: {
      slot: 250, slotUp: 12, slowSlot: 400, coneDeg: 50, closeR: 3000, brakeA: 11, convBehind: 1500, convSide: 1200,
      convPlus: 40, convTopFrac: 0.7, passSide: 800, passR: 2500, passMin: 600, farR: 8000, kHdg: 2.5, bankMax: 72, kLat: 0.3, kVel: 0.7, closeBank: 50,
      kLead: 0.8, kInt: 0.15, slotWin: 70, slotDv: 10, slotDeg: 8, slotHold: 1, slotGap: 0.5, slowWin: 450, slowHold: 1.5,
      cineS: 2.6, cineMinFov: 14, assistS: 2, assistOff: 0.15, pilotOff: 0.3, pilotOffS: 0.25, pursueMax: 180, closeMax: 60,
      forceR: 700, breakR: 120, lowAgl: 60, lowSlotAgl: 150, lowSlotY: 120, terrainS: 3, terrainClear: 100, weaveDeg: 35,
      weaveS: 8, yoursS: 14, killWindow: 10,
    },
    // S09 live SAM sites (missiles.addSite, src/missiles/SamSites.ts): range m (sky planes / you when hostile), sites
    // farther than activeR m from the focus sleep. Rounds = the kind's tubes, each reloads in reloadS (else the kind's)
    // s. A site waits gapSky / gapPlayer s between shots; at most maxAtPlayer SAMs chase you, maxInFlight in total, a
    // sky plane is engaged again only after reengageS s. Missile: speed m/s after boostS, life s, turnRate rad/s,
    // seeker cone deg, fuse m, blast m; pop-up climb popS s then pitches over in turnS s. Launch warning toastS s apart.
    sam: {
      range: 6000, activeR: 9000, reloadS: 18, gapSky: 7, gapPlayer: 4, maxAtPlayer: 3, maxInFlight: 8, reengageS: 20,
      speed: 640, boostS: 1.8, life: 16, turnRate: 1.05, coneDeg: 55, fuse: 10, blast: 13, popS: 0.35, turnS: 0.9,
      toastS: 5,
    },
  },

  // ───────────────────────────── on foot (owner: src/walk) ─────────────────────
  // Walking in plane cabins / falling out / on the ground. splitCoupling: share of a SPLIT piece's acceleration you
  // feel (the rest: you fall faster than the wreck — cinematic); minFallG: a split/diving plane never lets you float
  // up (min downward pull, × g). suction: m/s² pull toward a torn-open end at speed (within suctionRange m).
  walk: {
    // user: the old sprint is the walk now; outside the plane everything is twice as fast (room to walk around)
    walk: 3.6, run: 5.4, outsideMul: 2, accel: 14, jump: 3.4, eye: 1.62, sitEye: 1.16, friction: 0.85, minSupport: 2.5,
    splitCoupling: 0.35, minFallG: 0.35, maxFrameAccel: 60, suction: 14, suctionRange: 9, maxSpeed: 26,
    airDrag: 0.0036, skydiveSteer: 4, hardLanding: 9, lookSens: 0.0024, touchLook: 1.9,
    tpDist: 2.4, tpDistWorld: 4.2, fovFP: 74, fovTP: 66,
    // passengers + crew (user request): share of seats taken, max per type, share out of their seats (unbelted),
    // flight attendants, scream loudness (mild), crew walking speed, max camera distance to draw them when torn open
    cabin: { share: 0.3, max: { prop: 0, bizjet: 3, airliner: 26, jumbo: 40 }, looseShare: 0.1, crew: 2, screamLevel: 0.55, crewSpeed: 1.1, showDist: 260 },
  },

  // ───────────────────────────── pedestrians (owner: src/npc) ───────────────────
  npc: {
    poolSize: 240, // max simultaneous dynamic NPCs (incl. crowd members taken over after a hit / scare)
    spawnMin: 40, // m: spawn ring around the focus (never pops in view inside farSpawn)
    spawnMax: 150,
    despawn: 172, // m: recycled beyond this
    farSpawn: 125, // m: in-view spawns allowed beyond this distance (dither fade-in)
    fadeTime: 0.6, // s dither fade in/out
    lod0Dist: 14, // m: hero mesh (detailed)
    lod1Dist: 46, // m: mid mesh; beyond = boxy far LOD
    maxLod0: { low: 6, medium: 14, high: 32 }, // nearest N only get the hero mesh
    shadowDist: 85, // m: blob shadows
    castShadows: true, // hero LOD casts real shadows on 'high' (blob shadows elsewhere)
    walkSpeed: 1.32, // m/s base (× personal pace)
    runSpeed: 4.4,
    rainHurry: 1.35, // walk speed multiplier in heavy rain
    dangerKmh: 14, // car faster than this predicted to hit → step aside / dive / run
    predictTime: 1.7, // s of swept car path checked
    dangerMargin: 1.2, // m added around the car box for the predicted path
    calmDodgeKmh: 34, // below this car speed people jog out of the way instead of diving
    freezeMax: 0.4, // max share of people who freeze in front of a very fast car (they get hit)
    hitKmh: 5, // knockdown above this (shove/stumble below)
    hitInflate: 0.45, // m the car box is inflated for pedestrian hits (forgiving)
    hitRadius: 0.34, // m pedestrian cylinder radius for hits
    hornRadius: 25,
    lookRadius: 14, // NPCs track a passing car with their heads within this
    maxRagdolls: 5, // pooled Rapier capsules for the closest car hits (everyone else: analytic tumble)
    maxReactPerFrame: 8, // staggered reaction starts (explosions, crowd take-overs)
    launchMax: 15, // m/s cap on knockdown launch speed
    carBump: 0.05, // fraction of car speed removed per pedestrian hit (a bump, never a wall)
    carBumpMax: 1.3, // m/s
    lieMin: 2,
    lieMax: 4,
    explosionFlee: 2.2, // × blast radius: flee + scream
    altitudeHide: 80, // m AGL in plane mode: crowd disabled
    nightDensity: 0.28, // density multiplier in the dead of night (clock 1-4 h)
    rainDensity: 0.35, // density multiplier in heavy rain / storm
    mix: { walker: 0.5, group: 0.15, bench: 0.13, bus: 0.08, wander: 0.14 },
    crowds: {
      sizeMin: 10,
      sizeMax: 30,
      materializeR: 260, // m: static crowds appear within this radius (nearest first; far LOD is cheap)
      midDist: 40, // m: mid mesh closer than this (from the crowd edge), far mesh beyond
      budget: { low: 70, medium: 150, high: 260 }, // max static crowd members at once (concert: own budget)
      rejoinAfter: 14, // s: a calmed-down member walks back into its crowd (when unseen)
      // The beach CONCERT (CityData.concert): the floor in front of the stage is split into ~tile-m blocks, packed
      // areaFront m² per fan at the barrier → areaBack at the back; own member budget, seen from much farther.
      // midDist: concert tiles switch to the detailed mid mesh only this close (1780 vs 288 tris per fan); phones ×mobile.
      concert: { tile: 7.5, areaFront: 1.2, areaBack: 1.9, materializeR: 520, perFrame: 4, budget: { low: 420, medium: 950, high: 1150 }, midDist: { low: 4, medium: 12, high: 22 }, mobile: 0.5 },
    },
    testWorld: 'auto', // 'auto' = temporary ped graph when the world has none (also ?npctest)
  },

  // ───────────────────────────── effects (owner: src/fx) ────────────────────────
  fx: {
    // particle caps per quality level (total, split main/glow), skid segments; pools are resized on quality change
    caps: { low: 3000, medium: 8000, high: 20000 },
    glowShare: 0.45, // fraction of the cap given to the glow pool (fire, sparks, embers)
    decalCap: 32,
    skidCap: { low: 1000, medium: 1600, high: 2000 },
    lights: { low: 1, medium: 2, high: 3 }, // pooled point lights, created once at init (count fixed per session)
    lightBorrow: 1, // max pooled lights lent per frame to borrowers (fx.borrowLight: police light bars…), below all fx
    nearFade: [0.25, 1.4], // m: sprites whose front is closer than this to the camera fade (fill-rate + clipping)
    nightDim: 0.2, // lit smoke brightness at full night
    minPixels: 2, // minimum on-screen sprite size (px) so sparks/embers never vanish
    windScale: 1, // × env wind (GLOBAL_UNIFORMS.uWind / env.wind) for smoke & fire drift
    fallbackBlast: true, // simple mesh fireball if the particle path fails (init error / shader failure)
    ambient: '#7d7fa6', // smoke shade colour (lavender, never black)
    clearJump: 12, // s the fx clock jumps on clearAll (> max spawn delay)
    explosion: {
      refRadius: 14, // event blast radius that maps to fireballRadius (fireball scales with sqrt of the ratio)
      fireballRadius: 6, // m, car explosion fireball radius at scale 1
      counts: { fireball: 34, smoke: 26, sparks: 72, debris: 34, embers: 46, dust: 34, streamers: 7, secondary: 2 },
      fireballSpeed: 2.4, // × radius m/s radial expansion speed
      fireballDrag: 3.6,
      fireballLift: 2.8, // × radius^0.75 m/s² buoyancy
      fireballLife: [1.1, 1.9],
      fireballHeat: [1.5, 2.2],
      smokeLife: [4.5, 7.5],
      sparkSpeed: [9, 28],
      debrisSpeed: [5, 17],
      shockLife: 0.34,
      shockGrow: 3.4, // × radius: shock dome final radius
      ringLife: 1.25,
      ringGrow: 4.2, // × radius: ground dust ring final radius
      scorchSize: 1.15, // × radius (diameter)
      scorchLife: 45,
      columnSeconds: 9,
      columnRate: 6, // puffs/s at start
      flashIntensity: 1500, // candela at scale 1
      flashDecay: 7, // 1/s
      flashDistance: 12, // × radius light range
      groundMaxHeight: 1.6, // × radius: no ground ring/scorch above this altitude
      inherit: { fireball: 0.9, smoke: 0.6, sparks: 1.0, debris: 1.0 },
    },
    fire: {
      flameRate: 40, // /s at size 1
      smokeRate: 11,
      emberRate: 7,
      spread: 0.55, // × size jitter radius
      flameSize: [1.4, 2.1],
      flameLife: [0.45, 0.85],
      smokeSize: [4.5, 6],
      smokeLife: [3, 4.6],
      inheritFlame: 0.85,
      inheritSmoke: 0.6,
      airStretch: 0.03, // s of motion stretch on flames when the emitter moves fast
      fadeIn: 0.4,
      fadeOut: 1.2,
      glowIntensity: 35, // candela at size 1
      maxFires: 8,
      maxPerFrame: 40, // spawn cap per emitter per frame
      autoWreckFire: true, // attach a fire to the exploded player car if nobody else does
      autoDelay: 0.3,
      autoOffset: [0, 0.55, 0.85],
    },
    skid: { slipThreshold: 0.32, minSegment: 0.2, maxSegment: 4, width: 0.24, lift: 0.025, opacity: 0.62, fadeTime: 22, color: '#141418', gougeFade: 60, gougeOpacity: 0.85, gougeColor: '#2a2118' },
    tyreSmoke: { slipThreshold: 0.45, rate: 26, size: [0.6, 3.2], life: [1.4, 2.6] },
    dust: { rate: 24, minSpeed: 2.5, size: [0.5, 2.6], life: [0.9, 1.8], sand: '#e6d1a4', grass: '#a69a6c', other: '#c9bfae', snow: '#f4f7fb' },
    spray: { rate: 30, minSpeed: 2, wetRate: 34 },
    water: { foamLife: 14, sheetRate: 160 },
    rain: { splashRate: 90, radius: 14 },
    turbo: { flameRate: 110, size: 1, popInterval: [0.35, 1.1], heatRate: 26 },
    glide: { spacing: 0.22, life: [1.1, 1.7], size: [0.14, 0.7] },
    sparks: { impactThreshold: 0.22, impactCount: 26, scrapeRate: 110, size: [0.05, 0.09], stretch: 0.035, life: [0.3, 0.85] },
    glass: { life: [1.3, 2.4] },
    propBits: 7,
  },

  // ───────────────────────────── audio (owner: src/audio) ───────────────────────
  audio: {
    // mix — bus gains are multiplied by settings volumes (slider^volumeCurve) and state ducking
    masterGain: 0.9,
    volumeCurve: 1.7,
    busGain: { engine: 0.85, sfx: 0.85, ambience: 0.65, ui: 0.5, music: 0.6 },
    // beach concert live music (ambience bus): level at the stage, 1 / (1 + (d / refDist)^1.5) falloff, silent past maxDist
    concert: { level: 0.6, refDist: 45, maxDist: 850 },
    compressor: { threshold: -18, knee: 12, ratio: 3.5, attack: 0.004, release: 0.22 },
    limiter: { threshold: -2.5, knee: 0, ratio: 20, attack: 0.001, release: 0.09 },
    reverb: { seconds: 2.6, secondsLow: 1.4, lowDecay: 0.62, highDecay: 0.22, returnGain: 0.55, earlyTaps: 7 },
    // state ducking: bus multipliers + world lowpass cutoff (Hz)
    duck: {
      driving: { engine: 1, sfx: 1, ambience: 1, cutoff: 20000 },
      paused: { engine: 0, sfx: 0, ambience: 0.45, cutoff: 650 },
      garage: { engine: 0, sfx: 0, ambience: 0.22, cutoff: 500 },
      menu: { engine: 0.6, sfx: 0.7, ambience: 0.8, cutoff: 20000 },
      title: { engine: 0.6, sfx: 0.7, ambience: 0.8, cutoff: 20000 },
      boot: { engine: 0, sfx: 0, ambience: 0, cutoff: 20000 },
      duckTau: 0.25, // s smoothing of state ducking
      explosionAmbience: 0.25, // ambience multiplier right after a blast (recovers over explosionRecover s)
      explosionRecover: 2.5,
    },
    maxVoices: { low: 14, medium: 22, high: 30 },
    spatial: { refDistance: 7, rolloff: 0.9, maxDistance: 190, panWidth: 0.85, airNear: 25, airFarHz: 2200 },

    engine: {
      level: 1.3,
      rpmSmooth: 22, // 1/s
      loadAttack: 10, // 1/s throttle → load smoothing
      loadRelease: 5,
      idleLoad: 0.22, // minimum load blend (an idling engine still fires)
      offLevel: 0.62, // off-throttle layer level relative to on-load
      lpMin: 1500, // runtime lowpass: closed throttle, low rpm
      lpMax: 13000,
      intakeLevel: 0.12,
      limiterNorm: 0.985, // rpmNorm above which the rev-limiter bounce kicks in (with throttle)
      limiterHz: 13,
      limiterDepth: 0.6,
      shiftDip: 0.32, // gain during an upshift cut
      shiftCutMs: 110,
      reverseWhine: 0.05,
      turboWhistle: 0.05,
      turboWhoosh: 0.07,
      superchargerWhine: 0.045,
      blowoffLevel: 0.32,
      popLevel: 0.5,
      starterLevel: 0.35,
      sleepAfter: 2.5, // s without a car before the engine graph is torn down
      bakeBudgetMs: 6, // per-frame time budget for baking engine loops
      loopSeconds: 1.2,
    },
    // per-model engine character (baked through a pulse-train → exhaust resonator → formants model)
    models: {
      muscle: {
        cylinders: 8, banks: [0, 1, 1, 0, 1, 0, 0, 1], bankDelayMs: 0.9, // cross-plane V8 bank pattern → burble
        bakeRpm: [750, 1600, 2700, 4000, 5700],
        attackMs: 0.25, decayOnMs: 2.0, decayOffMs: 3.4, ringHz: 420, ringMs: 2.6, ringOn: 0.55, ringOff: 0.2,
        noiseOn: 0.35, noiseOff: 0.14, jitterOn: 0.1, jitterOff: 0.3, timingJitter: 0.02, cylVariance: 0.09,
        misfireOff: 0.07, popOff: 0.06,
        pipeHz: [68, 75], pipeFb: 0.55, pipeDampHz: 900,
        formants: [[95, 1.4, 1.3], [260, 2.4, 0.6], [720, 3, 0.32]], dry: 0.55,
        lowpassOn: 1900, lowpassOff: 950, drive: 1.8,
        level: 1.0, popiness: 1.0, burble: 1.0, shiftPop: 0.3, horn: [311, 392], squeal: 1.0,
      },
      coupe: {
        cylinders: 6, banks: [0, 0, 0, 0, 0, 0], bankDelayMs: 0,
        bakeRpm: [850, 2000, 3400, 5000, 7000],
        attackMs: 0.15, decayOnMs: 1.2, decayOffMs: 2.2, ringHz: 950, ringMs: 2.0, ringOn: 0.8, ringOff: 0.25,
        noiseOn: 0.45, noiseOff: 0.16, jitterOn: 0.06, jitterOff: 0.18, timingJitter: 0.012, cylVariance: 0.04,
        misfireOff: 0.03, popOff: 0.05,
        pipeHz: [112, 112], pipeFb: 0.45, pipeDampHz: 2200,
        formants: [[180, 1.5, 0.9], [620, 2.5, 0.6], [1500, 3, 0.42]], dry: 0.6,
        lowpassOn: 4300, lowpassOff: 1800, drive: 1.6,
        level: 0.95, popiness: 0.8, burble: 0.6, shiftPop: 0.35, horn: [415, 523], squeal: 1.05,
      },
      hatch: {
        cylinders: 4, banks: [0, 0, 0, 0], bankDelayMs: 0,
        bakeRpm: [900, 2100, 3500, 5100, 6900],
        attackMs: 0.12, decayOnMs: 0.9, decayOffMs: 1.8, ringHz: 1300, ringMs: 1.6, ringOn: 0.6, ringOff: 0.22,
        noiseOn: 0.5, noiseOff: 0.18, jitterOn: 0.07, jitterOff: 0.2, timingJitter: 0.015, cylVariance: 0.05,
        misfireOff: 0.03, popOff: 0.03,
        pipeHz: [150, 150], pipeFb: 0.35, pipeDampHz: 3000,
        formants: [[260, 1.5, 0.8], [900, 2.5, 0.6], [2100, 3, 0.45]], dry: 0.6,
        lowpassOn: 5000, lowpassOff: 2200, drive: 2.2,
        level: 0.85, popiness: 0.5, burble: 0.35, shiftPop: 0.15, horn: [494, 622], squeal: 1.15,
      },
      suv: {
        cylinders: 8, banks: [0, 1, 0, 1, 0, 1, 0, 1], bankDelayMs: 0.4, // even-fire, heavily muffled → smooth deep rumble
        bakeRpm: [700, 1500, 2500, 3600, 5000],
        attackMs: 0.3, decayOnMs: 2.8, decayOffMs: 4.0, ringHz: 260, ringMs: 3.0, ringOn: 0.25, ringOff: 0.1,
        noiseOn: 0.2, noiseOff: 0.1, jitterOn: 0.07, jitterOff: 0.15, timingJitter: 0.012, cylVariance: 0.05,
        misfireOff: 0.02, popOff: 0.01,
        pipeHz: [58, 62], pipeFb: 0.6, pipeDampHz: 600,
        formants: [[80, 1.3, 1.3], [210, 2, 0.6], [500, 3, 0.25]], dry: 0.5,
        lowpassOn: 1150, lowpassOff: 650, drive: 1.4,
        level: 1.0, popiness: 0.15, burble: 0.15, shiftPop: 0.05, horn: [277, 349], squeal: 0.9,
      },
    },

    tyres: {
      squealLevel: 0.32,
      squealToneOn: [0.3, 0.9], // slip range mapped to tone (smoothstep)
      squealNoiseOn: [0.14, 0.65],
      squealHz: 920,
      squealHzSlip: 280, // + Hz at full slip
      roadLevel: 0.16, // rolling noise on asphalt at ~100 km/h
      offroadLevel: 0.34,
      landingMinAir: 0.3, // s airborne before a landing thump
    },
    wind: { level: 0.2, startKmh: 45, fullKmh: 200, airborneBoost: 1.4 },
    scrape: { level: 0.42, holdMs: 90 },
    horn: { level: 0.27 },

    impacts: {
      minStrength: 0.03,
      cooldownMs: 55,
      crunchFrom: 0.3, // strength above which our own body crunch layer is added
      level: 0.95,
      propLevel: 0.7,
      parkedLevel: 0.85,
      glassLevel: 0.7,
      partLevel: 0.6,
      alarmChance: 0.45,
      alarmMinSpeed: 4, // m/s
      alarmSeconds: 5,
      alarmCooldown: 14,
      alarmLevel: 0.13,
    },
    explosion: { boomLevel: 1.0, debrisLevel: 0.55, fireLevel: 0.32, reverbSend: 0.65, fireDelay: 0.5, fireFadeIn: 1.6 },

    ambience: {
      trafficLevel: 0.32,
      oceanLevel: 0.5,
      oceanNear: 25, // m from the shoreline at full level
      oceanFar: 220, // m where the ocean becomes inaudible
      waveMin: 7, // s between wave crashes
      waveMax: 12,
      crowdLevel: 0.12,
      cricketLevel: 0.035,
      breezeLevel: 0.05,
      gullEvery: [6, 16], // s (scaled by daylight + beach proximity)
      songbirdEvery: [4, 11],
      farHornEvery: [10, 28],
      passbyEvery: [7, 18],
      birdLevel: 0.11,
      farHornLevel: 0.05,
      passbyLevel: 0.07,
      district: {
        downtown: { traffic: 1.0, crowd: 1.0, birds: 0.3 },
        residential: { traffic: 0.55, crowd: 0.5, birds: 1.0 },
        beach: { traffic: 0.45, crowd: 0.9, birds: 0.8 },
        park: { traffic: 0.4, crowd: 0.7, birds: 1.2 },
        hub: { traffic: 0.7, crowd: 0.6, birds: 0.5 },
        highway: { traffic: 0.85, crowd: 0.1, birds: 0.3 },
        water: { traffic: 0.25, crowd: 0.2, birds: 0.8 },
      },
    },
    npc: { level: 0.32, maxConcurrent: 3, cooldownMs: 140, screamLevel: 0.26 },
    ui: { level: 0.5 },

    // ── part 2/3 ──
    speedOfSound: 343, // m/s: explosions, crashes and thunder are delayed by distance / speedOfSound
    farMaxDistance: 9000, // m: audibility limit for big explosions / thunder (custom gentle rolloff)
    turbo: { whine: 0.055, rush: 0.12, whoosh: 0.28, glideRush: 0.16 },
    stunt: { whoosh: 0.3, slam: 0.95 },
    snowMuffle: 0.65, // tyre/road noise reduction in snow (0..1)
    wetHiss: 0.13, // tyre spray hiss on wet roads at ~100 km/h
    plane: {
      engineLevel: 0.85,
      maxDistance: 3500,
      interiorCutoff: 1700, // Hz: engines heard from the cockpit
      // per type: ref distance, engine tones (Hz at full spool) and layer levels
      prop: { ref: 9, idleRpm: 700, maxRpm: 2700, blades: 2, piston: 0.32, buzz: 0.16, wash: 0.1, roar: 0, whine: 0, whineHz: 0, fanHz: 0, fan: 0, rumble: 0.1 },
      bizjet: { ref: 14, idleRpm: 0, maxRpm: 0, blades: 0, piston: 0, buzz: 0, wash: 0, roar: 0.32, whine: 0.06, whineHz: 5400, fanHz: 980, fan: 0.07, rumble: 0.12 },
      airliner: { ref: 22, idleRpm: 0, maxRpm: 0, blades: 0, piston: 0, buzz: 0, wash: 0, roar: 0.4, whine: 0.05, whineHz: 3900, fanHz: 650, fan: 0.09, rumble: 0.2 },
      jumbo: { ref: 30, idleRpm: 0, maxRpm: 0, blades: 0, piston: 0, buzz: 0, wash: 0, roar: 0.42, whine: 0.045, whineHz: 3150, fanHz: 440, fan: 0.1, rumble: 0.28 },
      // T7 hook (P01): the fighter jets (loud, raspy, high whine) — F11 may retune
      viper: { ref: 18, idleRpm: 0, maxRpm: 0, blades: 0, piston: 0, buzz: 0, wash: 0, roar: 0.55, whine: 0.07, whineHz: 6400, fanHz: 1250, fan: 0.05, rumble: 0.34 },
      hammerhead: { ref: 22, idleRpm: 0, maxRpm: 0, blades: 0, piston: 0, buzz: 0, wash: 0, roar: 0.6, whine: 0.055, whineHz: 5200, fanHz: 980, fan: 0.06, rumble: 0.42 },
      wraith: { ref: 20, idleRpm: 0, maxRpm: 0, blades: 0, piston: 0, buzz: 0, wash: 0, roar: 0.5, whine: 0.08, whineHz: 7200, fanHz: 1400, fan: 0.04, rumble: 0.36 },
      // T7 hook (P06): the Stormcrow bomber (deep four-engine drone)
      bomber: { ref: 32, idleRpm: 0, maxRpm: 0, blades: 0, piston: 0, buzz: 0, wash: 0, roar: 0.5, whine: 0.035, whineHz: 2600, fanHz: 380, fan: 0.1, rumble: 0.5 },
      // T7 hook (P07): Packhorse turboprops, Gullwing piston, Leviathan's eight props, the silent Thermal glider
      cargo: { ref: 26, idleRpm: 900, maxRpm: 1100, blades: 4, piston: 0.12, buzz: 0.22, wash: 0.2, roar: 0.22, whine: 0.04, whineHz: 3300, fanHz: 0, fan: 0, rumble: 0.34 },
      seaplane: { ref: 10, idleRpm: 700, maxRpm: 2600, blades: 3, piston: 0.32, buzz: 0.18, wash: 0.12, roar: 0, whine: 0, whineHz: 0, fanHz: 0, fan: 0, rumble: 0.12 },
      flyingboat: { ref: 34, idleRpm: 600, maxRpm: 1400, blades: 4, piston: 0.24, buzz: 0.26, wash: 0.24, roar: 0.28, whine: 0.02, whineHz: 2400, fanHz: 0, fan: 0, rumble: 0.5 },
      gyre: { ref: 30, idleRpm: 900, maxRpm: 1100, blades: 4, piston: 0.14, buzz: 0.26, wash: 0.22, roar: 0.24, whine: 0.04, whineHz: 3000, fanHz: 0, fan: 0, rumble: 0.42 }, // T7 (N06) Gyre gunship
      glider: { ref: 6, idleRpm: 0, maxRpm: 0, blades: 0, piston: 0, buzz: 0, wash: 0, roar: 0, whine: 0, whineHz: 0, fanHz: 0, fan: 0, rumble: 0 },
      windLevel: 0.3,
      windFullKmh: 750,
      fireLevel: 0.42,
      wreckFireLevel: 0.4,
      stallLevel: 0.11,
      cautionLevel: 0.15,
      beepLevel: 0.11,
      alarmLevel: 0.1,
      sequenceWind: 0.5,
      bangLevel: 0.9,
      boomLevel: 1.0,
      tearLevel: 0.8,
      waterLevel: 0.95,
      touchdownLevel: 0.45,
      snapLevel: 0.8,
    },
    weather: {
      rainLevel: 0.32,
      roofLevel: 0.3, // extra roof drumming in the hood/cockpit view
      wiperLevel: 0.11,
      thunderLevel: 1.0,
      nearThunder: 700, // m: closer strikes get the crack layer
      howlLevel: 0.11,
      howlAltStart: 150, // m above sea level: wind starts howling
      howlAltFull: 1000,
      stormWind: 0.16,
    },
    tunnel: { echoSend: 0.5, delay1: 0.053, delay2: 0.087, feedback: 0.36, ambienceDuck: 0.2, reverbBoost: 1.2, check: 0.15 },
  },

  // ───────────────────────────── planes: flight model (owner: src/plane) ────────
  // Spec table targets (SPEC-PART2 §5). The flight module adds the aero/thrust/gear numbers per plane.
  planes: {
    airDensity: 1.225,
    // Fire escalation (user idea): with 2+ burning engines (or a spread fire) the airframe engulfs, then comes apart.
    engulf: { secondsToFull: 26, spreadBonus: 0.6, stage1: 0.3, stage2: 0.62, flameGrow: 1.6, selfSustain: 0.8,
        // Tail lost (user feedback): the tail fire feeds the escalation and the plane slowly comes apart — no final explosion.
        tailDelay: 3, tailDrive: 1.0, tailExplodes: false,
        // Pieces come off one at a time once the airframe burns: first after firstS, each next wait × factor (≥ minS).
        disintegrate: { firstS: 8, factor: 2 / 3, minS: 0.5 },
        // Engine fires never escalate on their own: re-pressing a burning engine's button adds a fire point; at
        // pointsBase + pointsPerEngine × engines the airframe is engulfed and the disintegration starts.
        // A burning engine falling off resets the build-up.
        pointsBase: 5, pointsPerEngine: 1, maxSpots: 4 },
    // Crippled fall (user feedback): doomed planes lose lift and gravity ramps up so they accelerate into the ground.
    fall: { startSinkMs: 3, rampS: 5, liftLoss: 0.95, maxGravityScale: 2.2 },
    // Wing break buttons. far: roll-assist / assist kept at these shares (hard to fly, still flies) + light jolts.
    // half: over spinAfterS seconds the assist, control authority and lift fade while a roll/yaw pull toward the broken
    // side grows (rad/s² from rollStart to rollEnd), then a full stall: forced spin (local rad/s: pitch-down, yaw, roll).
    wingBreak: {
      farRollAssist: 0.45, farAssist: 0.75, farJolt: 0.25,
      // holdBank / holdRate: a stabiliser that fights the torn wing at first and fades to nothing at spinAfterS
      spinAfterS: 30, rollStart: 0.15, rollEnd: 2.6, yawPull: 0.3, liftLoss: 0.55, controlLoss: 0.85, holdBank: 6.5, holdRate: 4.5,
      spin: { pitch: 0.35, yaw: 1.1, roll: 2.1, gain: 2.5, lift: 0.12 },
      // fire at the break (user request): a lost tip burns tipFireS s then fades; a wing torn in half keeps burning;
      // the piece that falls away burns pieceFireS s
      tipFireS: 15, pieceFireS: 8,
    },
    // Crashed planes stay in the world after a respawn (user request): the last `keep` wrecks per quality level, their
    // fires burn on for fireHold s then fade over fireFade s (smoke lingers longer than flames).
    wreck: { keep: { low: 1, medium: 2, high: 3 }, fireHold: [20, 40], fireFade: [90, 180], settleS: 40 },
    // Menu "click and fly" start (absolute x/z, height above ground, heading): east of the city, west along the coast.
    quickFly: { x: 1500, z: 170, agl: 380, dirX: -1, dirZ: 0 },
    // Jet blast (P01): within maxAgl of the ground, the exhaust behind a working jet throws loose bodies, wakes traffic
    // cars and kicks up dust. k = total thrust / refThrust (≥ minK); cone length len·√k (≤ maxLen), half-width
    // w0 + spread·distance; accel (m/s² at the nozzle per k, k ≤ maxK) falls off along the cone; lift = upward share.
    jetBlast: { refThrust: 100000, minK: 0.3, len: 38, maxLen: 95, w0: 2, spread: 0.2, accel: 34, maxK: 3, lift: 0.4, maxAgl: 22, wakeAccel: 9 },
    // Plane bodies fly with real gravity (gravityScale = gravity / |physics.gravity|) even though the arcade world uses -14.
    gravity: 9.81,
    ceiling: 3000, // m: soft ceiling, thrust and lift fade above it
    boardRadius: 8, // m from the board point (ground-projected) to the car
    boardMaxKmh: 5,
    exitMaxKmh: 3, // EXIT only when the plane is (almost) stopped on the ground
    carTeleportDist: 50, // m: on exit, the car is brought next to the plane if farther than this
    contactForceFactor: 0.8, // contact-force event threshold on plane colliders = mass × this (N)
    rollingFriction: 0.02,
    outOfMap: { countdown: 10, engineInterval: 10, crashWithin: 40 }, // s
    landing: { normalVs: 3, hardVs: 6, maxBankDeg: 10 }, // m/s touchdown classification
    assist: {
      pitchLimitDeg: 30, bankLimitDeg: 60, pitchLimitK: 1.2, // soft attitude limits (1/s)
      stallMarginDeg: 2.5, stallNudge: 2.2, // nose-down nudge (1/s per rad of AoA above the stall-warning AoA)
      flareHeight: 10, flareSinkK: 0.32, flareMinSink: 0.45, // m, 1/s, m/s
      autoGearUpAgl: 60, autoGearUpAglRealistic: 30, autoGearDownAgl: 150, autoGearDownSpeed: 1.6, autoGearNearAgl: 40, // m, × stall speed
      autoBrakeThrottle: 0.08, // on the ground at/below this throttle the brakes apply automatically
      rudderAssistMax: 0.25, betaK: 0.6, yawRateK: 3, rollRateK: 6, pitchRateK: 5,
      groundSteerK: 1.5, // heading hold on the runway (1/s yaw-rate damping into the nose wheel)
    },
    turbulence: { jolt: 1.0, vertical: 2.2, gustToStorm: 0.04 },
    // Speed follows the throttle (user request: "i cannot change the speed"): in the air, a push along the flight path
    // brings the airspeed toward minStall × Vs (idle) … topKmh (full power), gain 1/s, at most accel × spool m/s²
    // faster and brake m/s² slower, scaled by the share of working engines (dead engines: real physics only).
    speedResponse: { minStall: 1.3, gain: 0.5, accel: 8, brake: 6 },
    lod: { high: 3, medium: 12 }, // × plane length (camera distance)
    // Per plane: spec table (mass … glideRatio) + flight-model tuning. Speeds km/h, areas m², forces N per engine.
    // takeoffRollM/takeoffS are reported vs measured; the brief's pairs are not physically consistent (see report),
    // tuning targets: lift-off time ≈ takeoffS, distance to clear 35 ft ≈ takeoffRollM.
    prop: {
      mass: 1100, rotationKmh: 105, stallKmh: 85, topKmh: 340, takeoffRollM: 250, takeoffS: 8, engines: 1, fuelKg: 150, explosionRadius: 10, glideRatio: 9,
      cruiseKmh: 210, wingArea: 18, span: 11, oswald: 0.75, cl0: 0.35, clAlpha: 5.0, stallDeg: 14.7, cd0: 0.051, cm0: -0.04,
      incidenceDeg: 2, dihedralDeg: 5, wingAcFrac: 0.08, tailVolume: 0.6, finVolume: 0.07, munkPitch: 0.25, munkYaw: 0.07,
      flapCL: 0.7, flapCD: 0.04, gearCD: 0, retractable: false, flapsUpKmh: 150, flapsLandKmh: 120,
      thrust: 5933, propV0: 195, thrustLapse: 0, waveDrag: 0, spoolS: 1, idle: 0.06,
      inertiaScale: [1, 1, 1], pitchAuthority: 1.35, rollRateDeg: 85, yawAccel: 1.6, damping: [0.05, 0.02, 0.04],
      pitchRateDeg: 20, gammaK: 1.1, bankK: 2.2, pitchRateK: 6, rollRateK: 8,
      rotatePitchDeg: 9, rotateRateDeg: 8, brakeDecel: 4.5, steerDeg: 40, suspension: [0.32, 0.3, 1.1], turbulence: 1.0,
    },
    bizjet: {
      mass: 16000, rotationKmh: 200, stallKmh: 170, topKmh: 920, takeoffRollM: 900, takeoffS: 16, engines: 2, fuelKg: 4000, explosionRadius: 25, glideRatio: 15,
      cruiseKmh: 520, wingArea: 70, span: 16, oswald: 0.8, cl0: 0.25, clAlpha: 4.6, stallDeg: 15.2, cd0: 0.0072, cm0: -0.04,
      incidenceDeg: 2, dihedralDeg: 4, wingAcFrac: 0.08, tailVolume: 0.65, finVolume: 0.07, munkPitch: 0.25, munkYaw: 0.07,
      flapCL: 0.7, flapCD: 0.03, gearCD: 0.012, retractable: true, flapsUpKmh: 290, flapsLandKmh: 235,
      thrust: 34900, propV0: 0, thrustLapse: 0.3, waveDrag: 0.17, spoolS: 2.5, idle: 0.06,
      inertiaScale: [1, 1, 1], pitchAuthority: 1.35, rollRateDeg: 65, yawAccel: 1.0, damping: [0.05, 0.02, 0.04],
      pitchRateDeg: 14, gammaK: 0.9, bankK: 1.8, pitchRateK: 5, rollRateK: 6,
      rotatePitchDeg: 9, rotateRateDeg: 5.5, brakeDecel: 4, steerDeg: 45, suspension: [0.42, 0.3, 1.1], turbulence: 0.6,
    },
    airliner: {
      mass: 70000, rotationKmh: 260, stallKmh: 215, topKmh: 980, takeoffRollM: 1500, takeoffS: 22, engines: 2, fuelKg: 18000, explosionRadius: 45, glideRatio: 15,
      cruiseKmh: 520, wingArea: 180, span: 35, oswald: 0.8, cl0: 0.25, clAlpha: 5.0, stallDeg: 15.5, cd0: 0.0138, cm0: -0.04,
      incidenceDeg: 2, dihedralDeg: 5, wingAcFrac: 0.08, tailVolume: 0.7, finVolume: 0.075, munkPitch: 0.25, munkYaw: 0.07,
      flapCL: 0.7, flapCD: 0.03, gearCD: 0.012, retractable: true, flapsUpKmh: 350, flapsLandKmh: 290,
      thrust: 146000, propV0: 0, thrustLapse: 0.3, waveDrag: 0.22, spoolS: 3.5, idle: 0.06,
      inertiaScale: [1, 1, 1], pitchAuthority: 1.3, rollRateDeg: 32, yawAccel: 0.6, damping: [0.06, 0.03, 0.05],
      pitchRateDeg: 8, gammaK: 0.65, bankK: 1.1, pitchRateK: 3.5, rollRateK: 3.5,
      rotatePitchDeg: 8.5, rotateRateDeg: 4.5, brakeDecel: 3.5, steerDeg: 50, suspension: [0.55, 0.3, 1.1], turbulence: 0.35,
    },
    jumbo: {
      mass: 330000, rotationKmh: 295, stallKmh: 245, topKmh: 1050, takeoffRollM: 1900, takeoffS: 30, engines: 4, fuelKg: 150000, explosionRadius: 70, glideRatio: 15,
      cruiseKmh: 540, wingArea: 650, span: 64, oswald: 0.8, cl0: 0.25, clAlpha: 5.0, stallDeg: 15.9, cd0: 0.0125, cm0: -0.04,
      incidenceDeg: 2, dihedralDeg: 6, wingAcFrac: 0.08, tailVolume: 0.75, finVolume: 0.08, munkPitch: 0.25, munkYaw: 0.07,
      flapCL: 0.7, flapCD: 0.03, gearCD: 0.012, retractable: true, flapsUpKmh: 390, flapsLandKmh: 320,
      thrust: 292000, propV0: 0, thrustLapse: 0.3, waveDrag: 0.25, spoolS: 4, idle: 0.06,
      inertiaScale: [1.15, 1.1, 1.35], pitchAuthority: 1.25, rollRateDeg: 17, yawAccel: 0.35, damping: [0.07, 0.04, 0.06],
      pitchRateDeg: 5, gammaK: 0.45, bankK: 0.7, pitchRateK: 2.5, rollRateK: 2.2,
      rotatePitchDeg: 8, rotateRateDeg: 3.5, brakeDecel: 3, steerDeg: 55, suspension: [0.7, 0.3, 1.1], turbulence: 0.25,
    },
    // ── P06 Stormcrow B-12 heavy bomber (AI_PLANE_TYPES: called runs + Become; never parked). bay: X01 def, count,
    // reload when Become-played, door open time (s), 'bay' part damage × on bay hits with the doors open.
    bomber: {
      mass: 120000, rotationKmh: 270, stallKmh: 230, topKmh: 950, takeoffRollM: 1600, takeoffS: 26, engines: 4, fuelKg: 40000, explosionRadius: 60, glideRatio: 14,
      cruiseKmh: 780, wingArea: 370, span: 52, oswald: 0.8, cl0: 0.25, clAlpha: 5.0, stallDeg: 15.5, cd0: 0.015, cm0: -0.04,
      incidenceDeg: 2, dihedralDeg: 3, wingAcFrac: 0.08, tailVolume: 0.75, finVolume: 0.08, munkPitch: 0.25, munkYaw: 0.07,
      flapCL: 0.7, flapCD: 0.03, gearCD: 0.012, retractable: true, flapsUpKmh: 380, flapsLandKmh: 320,
      thrust: 480000, propV0: 0, thrustLapse: 0.25, waveDrag: 0.2, spoolS: 3.5, idle: 0.06,
      inertiaScale: [1.1, 1.05, 1.3], pitchAuthority: 1.3, rollRateDeg: 25, yawAccel: 0.4, damping: [0.07, 0.04, 0.06],
      pitchRateDeg: 6, gammaK: 0.5, bankK: 0.8, pitchRateK: 2.6, rollRateK: 2.6,
      rotatePitchDeg: 8, rotateRateDeg: 3.5, brakeDecel: 3, steerDeg: 55, suspension: [0.6, 0.3, 1.1], turbulence: 0.25,
      bay: { def: 'bomb250', count: 60, reloadS: 20, doorS: 0.9, bayHitMul: 2 },
    },
    // ── P07 more aircraft (EXTRA_PLANE_TYPES: Become / spawn / `fly`, never parked). Every key of `prop` (+ the P07
    // blocks). ramp: open/close time (s), extra drag × cd0 when fully open. float (water planes): static sag of the
    // floats / hull (m), water drag (g) below planeKmh (hump, ∝ (v / planeKmh)²) and above it (planing), sideways
    // keel grip (1/s), water rudder (rad/s² at full input), the touchdown sink rate that is still a landing (m/s).
    cargo: {
      mass: 70000, rotationKmh: 200, stallKmh: 170, topKmh: 650, takeoffRollM: 800, takeoffS: 20, engines: 4, fuelKg: 20000, explosionRadius: 45, glideRatio: 13,
      cruiseKmh: 550, wingArea: 270, span: 40, oswald: 0.8, cl0: 0.45, clAlpha: 5.0, stallDeg: 16, cd0: 0.02, cm0: -0.04,
      incidenceDeg: 2, dihedralDeg: 2, wingAcFrac: 0.08, tailVolume: 0.8, finVolume: 0.08, munkPitch: 0.25, munkYaw: 0.07,
      flapCL: 0.8, flapCD: 0.04, gearCD: 0.012, retractable: true, flapsUpKmh: 320, flapsLandKmh: 250,
      thrust: 50000, propV0: 400, thrustLapse: 0, waveDrag: 0.15, spoolS: 2.5, idle: 0.06,
      inertiaScale: [1.1, 1.05, 1.25], pitchAuthority: 1.3, rollRateDeg: 30, yawAccel: 0.5, damping: [0.07, 0.04, 0.06],
      pitchRateDeg: 8, gammaK: 0.6, bankK: 1.0, pitchRateK: 3.2, rollRateK: 3.2,
      rotatePitchDeg: 8, rotateRateDeg: 4.5, brakeDecel: 3.5, steerDeg: 50, suspension: [0.55, 0.3, 1.1], turbulence: 0.35,
      ramp: { openS: 2, dragK: 0.3 },
    },
    // T7 (N06) Gyre AC-9 gunship: the Packhorse airframe grown 20 %, 70 t, cruise 480 km/h (flown by the orbit control).
    gyre: {
      mass: 70000, rotationKmh: 210, stallKmh: 175, topKmh: 620, takeoffRollM: 900, takeoffS: 22, engines: 4, fuelKg: 22000, explosionRadius: 50, glideRatio: 13,
      cruiseKmh: 480, wingArea: 380, span: 48, oswald: 0.8, cl0: 0.45, clAlpha: 5.0, stallDeg: 16, cd0: 0.022, cm0: -0.04,
      incidenceDeg: 2, dihedralDeg: 2, wingAcFrac: 0.08, tailVolume: 0.8, finVolume: 0.08, munkPitch: 0.25, munkYaw: 0.07,
      flapCL: 0.8, flapCD: 0.04, gearCD: 0.012, retractable: true, flapsUpKmh: 320, flapsLandKmh: 250,
      thrust: 52000, propV0: 400, thrustLapse: 0, waveDrag: 0.15, spoolS: 2.5, idle: 0.06,
      inertiaScale: [1.1, 1.05, 1.25], pitchAuthority: 1.3, rollRateDeg: 30, yawAccel: 0.5, damping: [0.07, 0.04, 0.06],
      pitchRateDeg: 8, gammaK: 0.6, bankK: 1.0, pitchRateK: 3.2, rollRateK: 3.2,
      rotatePitchDeg: 8, rotateRateDeg: 4.5, brakeDecel: 3.5, steerDeg: 50, suspension: [0.55, 0.3, 1.1], turbulence: 0.35,
      ramp: { openS: 2, dragK: 0.3 },
    },
    seaplane: {
      mass: 2400, rotationKmh: 105, stallKmh: 95, topKmh: 300, takeoffRollM: 400, takeoffS: 18, engines: 1, fuelKg: 300, explosionRadius: 12, glideRatio: 10,
      cruiseKmh: 220, wingArea: 33, span: 15, oswald: 0.76, cl0: 0.4, clAlpha: 5.0, stallDeg: 14.7, cd0: 0.024, cm0: -0.04,
      incidenceDeg: 2, dihedralDeg: 4, wingAcFrac: 0.08, tailVolume: 0.62, finVolume: 0.08, munkPitch: 0.25, munkYaw: 0.07,
      flapCL: 0.7, flapCD: 0.04, gearCD: 0, retractable: false, flapsUpKmh: 170, flapsLandKmh: 135,
      thrust: 10500, propV0: 120, thrustLapse: 0, waveDrag: 0, spoolS: 1, idle: 0.06,
      inertiaScale: [1, 1, 1], pitchAuthority: 1.35, rollRateDeg: 75, yawAccel: 1.4, damping: [0.05, 0.02, 0.04],
      pitchRateDeg: 18, gammaK: 1.0, bankK: 2.0, pitchRateK: 6, rollRateK: 7,
      rotatePitchDeg: 9, rotateRateDeg: 7, brakeDecel: 4, steerDeg: 35, suspension: [0.3, 0.3, 1.1], turbulence: 0.9,
      float: { sag: 0.28, humpG: 0.3, planeG: 0.08, planeKmh: 60, latK: 2.5, rudder: 0.9, landVs: 4, zeta: 0.7 },
    },
    flyingboat: {
      mass: 260000, rotationKmh: 240, stallKmh: 210, topKmh: 640, takeoffRollM: 2200, takeoffS: 40, engines: 8, fuelKg: 60000, explosionRadius: 80, glideRatio: 15,
      cruiseKmh: 520, wingArea: 660, span: 92, oswald: 0.8, cl0: 0.45, clAlpha: 5.0, stallDeg: 16, cd0: 0.025, cm0: -0.04,
      incidenceDeg: 2, dihedralDeg: 4, wingAcFrac: 0.08, tailVolume: 0.75, finVolume: 0.08, munkPitch: 0.25, munkYaw: 0.07,
      flapCL: 0.75, flapCD: 0.03, gearCD: 0.012, retractable: true, flapsUpKmh: 360, flapsLandKmh: 300,
      thrust: 90000, propV0: 500, thrustLapse: 0, waveDrag: 0.2, spoolS: 3.5, idle: 0.06,
      inertiaScale: [1.15, 1.1, 1.35], pitchAuthority: 1.25, rollRateDeg: 15, yawAccel: 0.3, damping: [0.07, 0.04, 0.06],
      pitchRateDeg: 5, gammaK: 0.45, bankK: 0.7, pitchRateK: 2.5, rollRateK: 2.2,
      rotatePitchDeg: 8, rotateRateDeg: 3.5, brakeDecel: 3, steerDeg: 55, suspension: [0.7, 0.3, 1.1], turbulence: 0.25,
      float: { sag: 0.9, humpG: 0.22, planeG: 0.06, planeKmh: 70, latK: 1.5, rudder: 0.12, landVs: 4, zeta: 0.6 },
    },
    glider: {
      mass: 600, rotationKmh: 75, stallKmh: 70, topKmh: 250, takeoffRollM: 200, takeoffS: 10, engines: 0, fuelKg: 0, explosionRadius: 6, glideRatio: 45,
      cruiseKmh: 110, wingArea: 16, span: 18, oswald: 0.88, cl0: 0.45, clAlpha: 5.2, stallDeg: 13, cd0: 0.0075, cm0: -0.03,
      incidenceDeg: 2, dihedralDeg: 3, wingAcFrac: 0.08, tailVolume: 0.6, finVolume: 0.06, munkPitch: 0.25, munkYaw: 0.07,
      flapCL: 0.4, flapCD: 0.02, gearCD: 0, retractable: false, flapsUpKmh: 130, flapsLandKmh: 95,
      thrust: 0, propV0: 0, thrustLapse: 0, waveDrag: 0, spoolS: 1, idle: 0,
      inertiaScale: [1, 1.1, 1.3], pitchAuthority: 1.3, rollRateDeg: 45, yawAccel: 1.0, damping: [0.05, 0.02, 0.05],
      pitchRateDeg: 15, gammaK: 0.9, bankK: 1.6, pitchRateK: 5, rollRateK: 5,
      rotatePitchDeg: 8, rotateRateDeg: 6, brakeDecel: 3, steerDeg: 20, suspension: [0.2, 0.3, 1.1], turbulence: 1.2,
      // Throttle down (Ctrl / phone slider) = airbrakes (spoilers): extra drag × wing area at full deflection.
      airbrakeCd: 0.05,
    },
    // ── P01 fighter jets: every key of `prop` + a `jet` block (FlightModel / PlaneSystem read it via jetCfg()).
    // jet: abMul = afterburner thrust ×, dryTopFrac = share of topKmh the speed push aims at without AB, ceiling m,
    // speedBrakeCd (× wing area), assist bank/pitch limits (0 = off: endless rolls and loops), release capture limit
    // (deg) and wings-level roll rate (deg/s), qnMax = control authority clamps (pitch, roll, yaw × qRef), speed-push
    // acceleration caps (m/s², on top of the real thrust) at full dry power / at full AB, stealth (lock time ×, AI detect range km), hardpoints (DESIGN-space
    // positions: nose +Z, left +X; the model converts them to root space; X01 mounts gun* / pod* / belly*).
    viper: {
      mass: 9800, rotationKmh: 265, stallKmh: 210, topKmh: 1900, takeoffRollM: 450, takeoffS: 9, engines: 1, fuelKg: 3200, explosionRadius: 16, glideRatio: 8,
      cruiseKmh: 900, wingArea: 28, span: 9.8, oswald: 0.8, cl0: 0.2, clAlpha: 3.6, stallDeg: 23, cd0: 0.018, cm0: -0.02,
      incidenceDeg: 1, dihedralDeg: 0, wingAcFrac: 0.08, tailVolume: 0.45, finVolume: 0.06, munkPitch: 0.2, munkYaw: 0.06,
      flapCL: 0.45, flapCD: 0.03, gearCD: 0.015, retractable: true, flapsUpKmh: 380, flapsLandKmh: 310,
      thrust: 79000, propV0: 0, thrustLapse: 0, waveDrag: 0.12, spoolS: 1.2, idle: 0.08,
      inertiaScale: [1, 1, 1], pitchAuthority: 1.45, rollRateDeg: 280, yawAccel: 1.4, damping: [0.04, 0.012, 0.035],
      pitchRateDeg: 24, gammaK: 1.2, bankK: 3.5, pitchRateK: 7, rollRateK: 12,
      rotatePitchDeg: 11, rotateRateDeg: 9, brakeDecel: 5, steerDeg: 45, suspension: [0.3, 0.3, 1.1], turbulence: 0.5,
      jet: {
        abMul: 1.6, dryTopFrac: 0.62, ceiling: 12000, speedBrakeCd: 0.08, assistBankDeg: 0, assistPitchDeg: 0, captureBankDeg: 75, levelRateDeg: 120,
        qnMax: [1.6, 6, 2.4], dryAccel: 9, abAccel: 7, stealth: { lockTime: 1, detectKm: 20 },
        hardpoints: [
          { name: 'gun', part: 'fuselageFwd', local: [0.55, 0.35, 2.4], store: 'cannon20' },
          { name: 'podL', part: 'wingL2', local: [4.62, -0.29, -1.05], store: 'aam' },
          { name: 'podR', part: 'wingR2', local: [-4.62, -0.29, -1.05], store: 'aam' },
          { name: 'podL2', part: 'wingL1', local: [2.6, -0.45, -0.6], store: 'rocketPod' },
          { name: 'podR2', part: 'wingR1', local: [-2.6, -0.45, -0.6], store: 'rocketPod' },
        ],
      },
    },
    hammerhead: {
      mass: 24000, rotationKmh: 290, stallKmh: 235, topKmh: 1750, takeoffRollM: 700, takeoffS: 12, engines: 2, fuelKg: 9000, explosionRadius: 30, glideRatio: 7,
      cruiseKmh: 850, wingArea: 56, span: 13.6, oswald: 0.8, cl0: 0.2, clAlpha: 3.8, stallDeg: 21.5, cd0: 0.022, cm0: -0.02,
      incidenceDeg: 1, dihedralDeg: 0, wingAcFrac: 0.08, tailVolume: 0.5, finVolume: 0.07, munkPitch: 0.22, munkYaw: 0.07,
      flapCL: 0.5, flapCD: 0.035, gearCD: 0.016, retractable: true, flapsUpKmh: 400, flapsLandKmh: 330,
      thrust: 88000, propV0: 0, thrustLapse: 0, waveDrag: 0.16, spoolS: 1.6, idle: 0.08,
      inertiaScale: [1.1, 1.05, 1.1], pitchAuthority: 1.35, rollRateDeg: 170, yawAccel: 1.0, damping: [0.05, 0.015, 0.04],
      pitchRateDeg: 17, gammaK: 1.0, bankK: 2.8, pitchRateK: 6, rollRateK: 9,
      rotatePitchDeg: 10, rotateRateDeg: 7, brakeDecel: 4.5, steerDeg: 45, suspension: [0.36, 0.3, 1.1], turbulence: 0.45,
      jet: {
        abMul: 1.65, dryTopFrac: 0.62, ceiling: 12000, speedBrakeCd: 0.08, assistBankDeg: 0, assistPitchDeg: 0, captureBankDeg: 75, levelRateDeg: 120,
        qnMax: [1.5, 4.5, 2.2], dryAccel: 8, abAccel: 7, stealth: { lockTime: 1, detectKm: 20 },
        hardpoints: [
          { name: 'gun', part: 'fuselageFwd', local: [0.95, 0.2, 4.0], store: 'cannon30' },
          { name: 'podL', part: 'wingL2', local: [5.6, -0.55, -2.4], store: 'aam' },
          { name: 'podR', part: 'wingR2', local: [-5.6, -0.55, -2.4], store: 'aam' },
          { name: 'podL2', part: 'wingL1', local: [3.9, -0.6, -1.6], store: 'aam' },
          { name: 'podR2', part: 'wingR1', local: [-3.9, -0.6, -1.6], store: 'aam' },
          { name: 'bellyL', part: 'wingL1', local: [2.6, -0.75, -1.2], store: 'bomb' },
          { name: 'bellyR', part: 'wingR1', local: [-2.6, -0.75, -1.2], store: 'bomb' },
          { name: 'bellyL2', part: 'fuselageCenter', local: [0.9, -1.25, -0.6], store: 'clusterBomb' },
          { name: 'bellyR2', part: 'fuselageCenter', local: [-0.9, -1.25, -0.6], store: 'clusterBomb' },
        ],
      },
    },
    wraith: {
      mass: 18500, rotationKmh: 255, stallKmh: 200, topKmh: 2450, takeoffRollM: 520, takeoffS: 10, engines: 2, fuelKg: 8000, explosionRadius: 24, glideRatio: 9,
      cruiseKmh: 1100, wingArea: 52, span: 15, oswald: 0.8, cl0: 0.25, clAlpha: 3.8, stallDeg: 24, cd0: 0.016, cm0: -0.02,
      incidenceDeg: 1, dihedralDeg: 0, wingAcFrac: 0.08, tailVolume: 0.45, finVolume: 0.06, munkPitch: 0.2, munkYaw: 0.06,
      flapCL: 0.5, flapCD: 0.03, gearCD: 0.014, retractable: true, flapsUpKmh: 380, flapsLandKmh: 300,
      thrust: 105000, propV0: 0, thrustLapse: 0, waveDrag: 0.09, spoolS: 1.4, idle: 0.08,
      inertiaScale: [1, 1, 1], pitchAuthority: 1.45, rollRateDeg: 230, yawAccel: 1.2, damping: [0.04, 0.012, 0.035],
      pitchRateDeg: 28, gammaK: 1.2, bankK: 3.2, pitchRateK: 7, rollRateK: 11,
      rotatePitchDeg: 11, rotateRateDeg: 8, brakeDecel: 4.5, steerDeg: 45, suspension: [0.34, 0.3, 1.1], turbulence: 0.4,
      jet: {
        abMul: 1.55, dryTopFrac: 0.62, ceiling: 12000, speedBrakeCd: 0.08, assistBankDeg: 0, assistPitchDeg: 0, captureBankDeg: 75, levelRateDeg: 120,
        qnMax: [1.6, 5.5, 2.4], dryAccel: 10, abAccel: 4, stealth: { lockTime: 3, detectKm: 3 },
        hardpoints: [
          { name: 'gun', part: 'fuselageFwd', local: [0.75, 0.15, 3.6], store: 'cannon25' },
          { name: 'podL', part: 'fuselageCenter', local: [0.55, -0.75, 0.8], store: 'aam' },
          { name: 'podR', part: 'fuselageCenter', local: [-0.55, -0.75, 0.8], store: 'aam' },
          { name: 'podL2', part: 'fuselageCenter', local: [1.05, -0.7, 0.2], store: 'aam' },
          { name: 'podR2', part: 'fuselageCenter', local: [-1.05, -0.7, 0.2], store: 'aam' },
          { name: 'bellyL', part: 'fuselageCenter', local: [0.45, -0.8, -1.4], store: 'guidedBomb' },
          { name: 'bellyR', part: 'fuselageCenter', local: [-0.45, -0.8, -1.4], store: 'guidedBomb' },
        ],
      },
    },
  },

  // ───────────────────────────── plane meshes (owner: src/plane/models) ─────────
  planeModels: {
    instrumentHz: 10, // cockpit instrument canvas redraw rate
    /** Recommended LOD switch distances (m from the camera): [LOD0→1, LOD1→2] — see PlaneVisual.lodForDistance. */
    lodDistance: { prop: [70, 260], bizjet: [120, 480], airliner: [170, 750], jumbo: [200, 950], viper: [90, 420], hammerhead: [90, 420], wraith: [90, 420], bomber: [180, 600], cargo: [150, 560], seaplane: [80, 300], flyingboat: [260, 1100], glider: [80, 300], gyre: [180, 650] } as Record<'prop' | 'bizjet' | 'airliner' | 'jumbo' | 'viper' | 'hammerhead' | 'wraith' | 'bomber' | 'cargo' | 'seaplane' | 'flyingboat' | 'glider' | 'gyre', [number, number]>,
    /** P01: parked jets switch to the merged 1-draw-call LOD beyond this distance (m). */
    parkedJetLod: [40, 90] as [number, number],
  },

  // ───────────────────────────── breakup & crashes (owner: src/plane/breakup) ───
  breakup: {
    maxBodies: { prop: 8, bizjet: 16, airliner: 22, jumbo: 24, viper: 8, hammerhead: 10, wraith: 9, bomber: 18, cargo: 18, seaplane: 9, flyingboat: 26, glider: 7, gyre: 20 }, // hard cap of wreck bodies per plane (incl. the main body)
    lowQualityBodyScale: 0.75,
    keepMainFrac: 0.6, // the intact body survives a break if the cockpit/main component keeps ≥ this mass fraction
    debrisFrac: 0.012, // over budget: components lighter than this × plane mass become non-colliding debris
    friction: 0.85, // metal gouging into the ground (user: wrecks must not glide on after the impact)
    restitution: 0.0,
    // Doomed fall (user feedback): falling wreck pieces must keep ACCELERATING — after a short drift their lift/drag
    // fades and gravity ramps toward maxG (× world gravity) until they hit something.
    // (delayS of free flight first — gliding halves too — then the ramp; terminal speed maxSpeed via overDrag /s)
    doomFall: { delayS: 1.2, rampS: 4, aeroLoss: 0.85, maxG: 2.1, maxSpeed: 140, overDrag: 1.5 },
    // Z02 far wrecks: pieces farther than `radius` from what you control AND from the camera (terrain colliders: 300 m,
    // dropped at 400 m) never query the ground in the physics step; resting ones freeze, moving ones are checked every
    // recheckS in ctx.tasks slices. A sky wreck frozen where it rested wakes up again within thawRadius.
    far: { radius: 420, thawRadius: 220, recheckS: 0.5 },
    // Smash: a hard hit into the ground/buildings digs in instead of bouncing and gliding — no rebound, most of the
    // sliding speed is lost (keepTangent hi→lo between minVn and fullVn), the momentum goes into a forward tumble.
    smash: { minVn: 12, fullVn: 45, keepTangentHi: 0.65, keepTangentLo: 0.2, maxRebound: 0.4, tumble: 2.2 },
    // Splatter (user feedback): fast ground/building hits explode and shatter the piece, scaled by the impact speed
    // (minVn → fullVn): fireball radius = explosionRadius × radiusMin..radiusMax × cbrt(piece mass share), share of
    // the piece's joints broken shatterMin..1, outward splatter kick up to kickMax m/s. Never on/under water.
    fastHitFallback: true, // process fast (CCD) hits that leave no queryable contact
    splat: { minVn: 30, fullVn: 110, radiusMin: 0.25, radiusMax: 0.9, shatterMin: 0.25, energy: 0.08, kickMax: 22, maxPerPlane: 10, minGap: 0.15 },
    angularDamping: 0.03,
    ghostTime: 0.35, // s without plane-vs-plane collisions for parts torn off a surviving body
    impactTransmit: 0.55, // share of the impact deceleration a broken-off piece still received (× exp(-d/R))
    keeperTransmit: 0.6, // same for the surviving body when the contacting part tore off (cartwheel yank)
    blastFx: true, // breakJoints with a 'middle'/'tail' blast spawns the fireball + emits planeExplosion
    guardGain: 4, // m/s a piece may gain per physics step (solver depenetration guard)
    guardRestitution: 0.03, // max bounce-back speed as a fraction of the recent impact speed (smash, no bounce)
    focusMinMassFrac: 0.04, // camera focus ignores pieces lighter than this × the biggest piece
    maxAngvel: 30, // rad/s cap for wreck pieces
    damage: {
      vBreak: 14, // m/s of impact severity that breaks a strength-1 joint at the contact
      v0: 4, // no damage below this impact speed
      globalV0: 26, // above this the whole frame is shaken (weak joints anywhere break)
      globalFrac: 0.15,
      radiusFrac: 0.22, // damage fall-off radius = × plane length
      tangentFactor: 0.12, // share of the sliding speed that counts as impact severity
      scrapeV: 420, // sliding wear of the dragging part's joints: rate = v/scrapeV × vBreak per s × hardness
      scrapeFuselage: 0.2, // fuselage-to-fuselage joints wear this much slower
      waterAccel0: 45, // m/s² of hydrodynamic deceleration before water damages joints
      waterScale: 1.0,
      waterTangent: 0.05,
      selfHardness: 0.5, // wreck vs wreck
    },
    blast: {
      k: 20, // Δv = k·energy/(m·(1+d²)), energy ≈ fuel kg involved, d in units of 10 % of the plane length
      minFrac: 0.1, // kick clamped to 10–25 % of airspeed in flight
      maxFrac: 0.25,
      groundMax: 12, // m/s cap when not flying
      tumble: 1.6, // rad/s random tumble (scaled down for heavy pieces)
      middleSeparation: 12, // m/s total separation speed of the two halves along the fuselage
      middlePitch: 0.3, // rad/s: the cut levers the halves apart (front nose-down, rear nose-up)
      middleSpin: 0.35,
    },
    air: {
      faceCd: 1.0,
      openFaceCd: 1.7, // open fuselage end (cup) drag
      liftFactor: 0.75, // reduced lift of severed wing/tail parts
      liftSlope: 4.6, // per rad
      stallAlpha: 0.26, // rad
      postStallCl: 0.8,
      wingIncidence: 0.05, // rad
      tailIncidence: -0.06, // rad (horizontal tail down-force of the trimmed aircraft)
      downwash: 0.45, // tail lift lost to the wing's downwash (only while a wing is on the same piece)
      munk: 0.55, // slender-body (Munk) moment factor × box volume for fuselage parts
      ringCn: 4, // normal-force slope (per rad, × face area) of an open fuselage end (ring wing)
      trimFactor: 1.0, // inherited tail trim load of a nose-less rear section (× lost forward mass moment)
      maxSpinKick: 1.2, // rad/s per step cap on aero torque
      wingAutorotate: 1.0, // severed-wing sycamore spin gain (0 = off)
      autorotateTip: 1.6, // target tip-speed ratio vs descent speed
      engineThrustTime: 4, // s a rear-section engine keeps (decaying) thrust after a middle split
    },
    water: {
      density: 1000,
      pressureCd: 0.42, // Newtonian face pressure (softened: water no longer feels like concrete)
      frictionCf: 0.02,
      linDamp: 1.5, // m/s, linear heave damping term
      roundedEnd: 0.35, // pressure factor of closed (rounded) fuselage nose / tail-cone faces
      bowLift: 0.6, // share of a submerged nose's frontal pressure turned into lift (planing bow)
      metalDensity: 2700,
      floodTime: 14, // s for a closed part to flood (open ends ×3.5 faster, fin ×0.28) — sinks sooner
      removeDepth: 60, // m below the surface (+ radius) → piece removed (sinks into the abyss first)
      abyssDepth: 4, // m below the surface: stop colliding with the seabed, keep sinking
      abyssMinWater: 10, // …only over the open ocean with at least this much water (never lakes/shallows)
      noExplosions: true, // user: water crashes break + burn, but never explode
      maxTime: 60, // s in water before flooding is forced
      ditchStallFactor: 1.3, // ditching if slower than this × stall, wings level, nose slightly up
      slamHardSpeed: [35, 120], // water damage hardness ramps between these speeds (m/s) — still breaks, less brutal
      igniteSpeed: 55, // m/s: water crash fast enough to ignite the fuel
    },
    crash: {
      minVn: 2.5, // m/s into the surface to count as an impact
      hardMaxVn: 6.5, // above → ground crash
      hardMaxAngle: 22, // deg flight-path angle above → ground crash
      crackSpeed: 4.5, // hard landing: fuselage may crack in two above this
    },
    fire: {
      // wreck fires fade slowly and progressively (user request)
      coolMin: 60,
      coolMax: 140,
      maxTrails: { low: 5, medium: 8, high: 12 },
      patchSpacing: 14, // m between burning fuel patches along the slide path (× plane size)
      patchDur: [40, 90],
      maxPatches: { low: 12, medium: 22, high: 36 },
      secondaries: [2, 4],
      secInterval: [0.3, 1.5],
      hardHitSecondary: 15, // m/s impact of a fuel piece → secondary explosion
      igniteVn: 9, // m/s normal impact speed that ignites the fuel (main fireball)
      tornEdgeTime: 3.5,
    },
    fx: {
      sparkInterval: 0.06,
      gougeStep: 1.8,
      maxSparksPerStep: 4, // fx call budgets across all sliding pieces
      maxDustPerStep: 3,
      maxGougePerStep: 4,
    },
  },

  // ───────────────────────────── terrain (owner: src/terrain) ───────────────────
  // Pure generation (src/terrain/gen) runs in workers with a snapshot of this block taken at init.
  terrain: {
    workers: 0, // 0 = auto (2–4 by navigator.hardwareConcurrency)
    tileCells: 32, // cells per render-tile edge; level L tile = tileCells × (2·2^L) m (L0: 64 m tiles of 2 m cells)
    maxLevel: 6, // coarsest render level (128 m cells, 4 km tiles)
    lodRadius: { low: 90, medium: 115, high: 160 }, // m of 2 m cells around the camera; every level doubles it
    maxTiles: 420, // render-tile slots in the terrain BatchedMesh
    altitudeView: 1.6, // view distance × (1 + this × altitude/1000) when flying
    maxViewDistance: 9000, // m cap (flying)
    // Z07-b phone far-LOD step (quality.isMobile, every preset): finer levels hand over sooner (tiles per ring ×
    // lodRadiusMul²), flying views grow slower and stop earlier, trees switch to low / impostor bands sooner.
    // Phone tour measured 58–104k terrain tris on the hero / heli / ship screens (frame budget 300k).
    mobile: { lodRadiusMul: 0.7, altitudeView: 1.0, maxViewDistance: 5500, scatterRadiusMul: 0.8, scatterBandMul: 0.75 },
    selectEvery: 2, // frames between quadtree re-selections
    uploadBudgetMs: 2.6, // main-thread budget per frame for uploads / colliders / scatter rebuilds
    colliderRadius: 300, // m around the focus with heightfield colliders (128 m chunks, 2 m cells)
    colliderDrop: 400, // m: colliders beyond this are removed
    cacheTiles: 700, // LRU of generated tile meshes (CPU)
    cacheChunks: 260, // LRU of collider chunks
    cacheScatter: 520, // LRU of scatter chunks
    carveMaxLevel: 3, // highway corridors carved up to this render level (16 m cells)
    exactCarveRadius: 700, // m: ASK-T1-mxr3fqsy, uncollided heightAt farther from the focus carves with cached highway routes only
    hazeMul: 0.95, // atmospheric haze e-folding distance = view distance × this
    snowJitter: 45, // m of per-face jitter of the snow line
    scatter: {
      radius: { low: 600, medium: 850, high: 1300 }, // m: trees beyond this are not drawn
      lod0: 150, // m: full trees
      lod1: 430, // m: low trees; beyond = far impostors (half density)
      bushRadius: 320,
      fenceRadius: 260,
      structureRadius: 1100, // houses, barns, turbines, pylons…
      cableRadius: 700,
      forestDensity: 1.0, // trees per 100 m² in dense forest (× quality.treeDensity)
      castShadows: true,
      // planes vs trees (user request): hits faster than treeSmashSpeed m/s low on the trunk (below this fraction of
      // its height) smash the tree; everything else knocks it over. fallenMax = fallen trees kept per kind.
      treeSmashSpeed: 40,
      treeSmashLow: 0.55,
      fallenMax: 160,
      treeDrag: 900, // kg of momentum taken per smashed tree (knocked: x0.35)
      // blasts / bolts (terrain.blastTrees): felled trees come down charred (1 = charcoal at the heart, singed at the
      // rim; 0 = their own colour). Only blasts wider than blastSmashMin (m) vaporize the inner 45 %; smaller ones
      // (lightning, rockets, grenades) topple every tree they reach.
      blastChar: 1,
      blastSmashMin: 16,
      // W03-b · scatter vs bodies. Trees (pine, round, palm) hit faster than igniteSpeed m/s also catch fire (D05's
      // ctx.fire, else a burning patch); a rule's `ignite` overrides it for biome models.
      igniteSpeed: 55,
      // Static colliders (trunk / box / hull, src/terrain/ScatterColliders.ts) for scatter near the focus. A hit
      // whose speed change (Δv = contact impulse / mass) exceeds breakDv × the thing's toughness breaks it and gives
      // the hitter back part of its momentum (it ploughs through); bouncy things wobble instead.
      colliders: {
        on: true,
        radius: 70, // m around the focus
        max: { low: 70, medium: 130, high: 220 } as Record<string, number>,
        buildsPerFrame: 24,
        scanEvery: 6, // frames between scans (and whenever the focus moved 8 m)
        breakDv: 10,
        breakMomentum: 4000, // kg·m/s × toughness: debris and people bounce off, cars and trucks break through
        eventForce: 30000, // N: contact force events below this are ignored (resting contact)
        wobble: 0.7, // s of squash-and-stretch after a bounce
      },
      // drive-through breaks (fences, bushes, hay bales: no collider): a focus moving faster than `speed` m/s within
      // `height` m of the ground breaks them within `radius` m
      touch: { speed: 7, radius: 2.8, height: 3.5 },
      // fallback while D05's ctx.fire is off (?no=wildfire): burning patches from fx.fuelFire, at most this many per second
      fallbackFires: 5,
    },
    // W03 · biome framework (src/terrain/biomes): lazy model buckets, breaks, ambient particles, the reality wave.
    // The forced biome itself is `rings.force` (W02 field); `biome force <key> wave` sets both.
    biomes: {
      /** Prewarm: every `prewarmEvery` s sample the biome this far ahead of the camera and build its models. */
      prewarmAhead: 3000,
      prewarmEvery: 2,
      /** Lazy model bucket builds per frame (each ≤ ~2 ms). */
      buildsPerFrame: 1,
      /** Initial / max instances of a lazily built model bucket (near / mid / far LOD or single). */
      capStart: 256,
      capMax: { near: 3000, mid: 9000, far: 14000, single: 8000 },
      /** Draw radius × this on low quality. */
      lowRadiusMul: 0.7,
      /** Break FX per break call (debris bursts / dust puffs), the rest just vanish. */
      fxBursts: 10,
      fxDust: 14,
      /** Impacts break things above this speed (m/s); explosions reach 0.8 × their radius. */
      impactSpeed: 12,
      explosionReach: 0.8,
      /** Melting things sink this fast (m/s). */
      meltSpeed: 0.5,
      /** The reality wave: front speed (m/s), max radius (m), old scatter pops per frame. */
      wave: { speed: 2000, maxRadius: 16000, popsPerFrame: 24 },
      /** Set by `biome force … wave` (absolute centre, start in engine seconds); radius < 0 = no wave running. */
      forceWave: { cx: 0, cz: 0, start: 0, radius: -1 },
      /** Generation version (bumped by every force change: worker jobs and caches key on it). */
      genVersion: 0,
      /** Ambient particles (pollen, ash, snow…): instance count per weather level 0/1/2, box size (m). */
      particles: { count: [600, 1500, 3000], box: 90 },
    },
    // W04 · horizon ring (src/terrain/HorizonRing.ts): inner band viewDist×0.92 → max(outer, 3.2×viewDist) in `rings`,
    // then `outerRings` more to the horizon distance; rebuilt in a worker every rebuildDistance m of travel
    ring: { segments: 192, rings: 9, outerRings: 10, outer: 16000, rebuildDistance: 1000 },
    // W04 · giant-scale horizon (src/terrain/horizon.ts): horizon distance per quality × (1 + agl / altitudeRef), cap;
    // `horizon <km>` sets overrideKm (0 = auto). Haze: e-folding = horizon × hazeEfold × the camera biome's fog
    // distanceMul, altitude falloff altFalloff m, points above ~1 km capped at tallMaxHaze. on = false → part-3 look.
    horizon: {
      on: true,
      distance: { low: 18000, medium: 30000, high: 60000 },
      altitudeRef: 3000,
      cap: 90000,
      overrideKm: 0,
      hazeEfold: 0.42,
      tallMaxHaze: 0.82,
      altFalloff: 4000,
    },
    // W05 · landmark lattice (src/terrain/sites): one landmark per `cell` m (ABSOLUTE cells, jitter × cell, salt),
    // cells whose centre is < cityClear m from the city / home airport rectangles are skipped; ≤ tries spiral tries
    // (radius ≤ spiral × cell) kept `inset` m inside the cell (no two sites closer than 2 × inset); ≥ roadClear m
    // + the footprint from highway corridors. Drawn / collided / broken by the W04 giants runtime: records reach
    // min(horizon, reach) (per type ≥ minReach, height × reachK).
    sites: {
      on: true,
      cell: 3000,
      jitter: 0.6,
      salt: 4500,
      tries: 8,
      spiral: 0.35,
      inset: 300,
      cityClear: 1500,
      roadClear: 20,
      reach: 30000,
      minReach: 14000,
      reachK: 110,
      // W05-b · ruin stump of a shattered landmark: drawn from `from` m out (the D01 rubble pile is nearer), its embers
      // glow at night for `embers` s after the blast
      ruin: { from: 600, embers: 900 },
      // W05-b · share of the 3 km cells whose jungle rope bridge (B06) becomes the landmark (else the temple pyramids…)
      bridgeShare: 0.5,
      // W05-b · levelled terrain pads under wide landmarks (cooling towers, pyramids, skulls, grain elevators)
      pads: true,
    },
    // W04 · giants (src/terrain/giants): bands near ≤ near m (full model), mid ≤ mid m (none on low: far → near at
    // lowNear), far ≤ the horizon (capped per quality, nearest-and-biggest first), dithered cross-fades `fade` m wide.
    // Colliders + D01 within colliderRadius m of the player (≤ maxColliders parts). Falls: rigid-rod topple
    // θ'' = (3g/2L)·sinθ from θ0 / ω0 (3 km ≈ 30 s), ≤ maxFalling at once (dominoes queue), crush samples every
    // crushEvery s while the crown sweeps low; a big landing within impactSlowmo.within m dips time to .scale.
    giants: {
      on: true,
      near: 2500,
      mid: 10000,
      lowNear: 2000,
      fade: 300,
      farCap: { low: 60, medium: 150, high: 300 } as Record<string, number>,
      midCap: { medium: 160, high: 300 } as Record<string, number>, // nearest first; the rest draw their far silhouette
      colliderRadius: 1500,
      colliderDrop: 1800,
      maxColliders: 60,
      glowPx: 0.0028,
      jobEvery: 1500,
      // ASK-T1-mxr8yytm: highway / pad clearance only within this of the job centre (beyond: terrain test only, a cold
      // 60–70 km job went 0.5–13 s → ~0.2 s); a far giant a road rejects leaves when it crosses this line
      exactRadius: 12000,
      refreshMove: 120,
      fall: { theta0: 0.035, omega0: 0.025, gravityMul: 1, maxFalling: 2, crushEvery: 0.3 },
      impactSlowmo: { scale: 0.45, seconds: 1.6, within: 6000 },
      // W04-b · per-instance frustum culling of the mid / far bands (side planes only: the far squash keeps directions),
      // with an angular margin; the lists are rebuilt when the camera turns by `refreshDeg` (< marginDeg) or zooms
      cull: { on: true, marginDeg: 9, refreshDeg: 5 },
      // near band receives the sun's shadow (car / plane shadows on trunks and caps; a uniform, no recompile)
      receiveShadow: true,
      // W04-b · fell giants break through D03 (ctx.collapse: segments, hinged topple, sonic boom, landing show) when it
      // is there; false = W04's own rod topple (fell.ts)
      d03: true,
      // W04-b · W06 impact trench (terrain.addModifier): cut `lead` s before the falling trunk lands (D03 then settles
      // the pieces in it), half-width = widthK × the trunk's box half, depth = depthK × that (capped), rim = rimK × depth
      trench: { on: true, lead: 0.45, widthK: 0.8, depthK: 0.28, maxDepth: 32, rimK: 0.35 },
    },
    lake: { cell: 3200, chance: 0.55, maxLevel: 2500 as number }, // O01: lakes at any height 4 … maxLevel m
    // O01 · harbours (src/terrain/gen/harbour.ts): one candidate per cell on a straight open coast, basin dredged
    harbour: { cell: 8000, chance: 0.45, berthsMin: 2, berthsMax: 6, berthLen: 90, depth: 20, cityClear: 6000 },
    // O01 · shipping lanes + anchorages (src/terrain/gen/water.ts shippingInRect, SH01's lane rule)
    shipping: { cell: 8000, deep: 25, deepFrac: 0.35, laneDepth: 20, laneMin: 3000, laneMax: 9000, anchorDepth: 40, anchorOffshore: 3000, anchorChance: 0.34 },
    islet: { cell: 900, chance: 0.32 },
    // O02 · islands everywhere (src/terrain/gen/islands.ts, PURE): one jittered candidate per cell where the sea is
    // ≥ minOffshore from every shore; `chance` per cell + a 3×3 guarantee; types weighted per W02 ring (rows) ×
    // biome: archipelago, volcanic, sandbar, cliff, resort. Island land keeps `gap` m of water to the mainland and
    // half `neighbourGap` to a neighbour's candidate. homeVolcano: the most offshore point of that arc (bearing deg
    // from the city, distance m) always holds a volcanic island (E01 `erupt island` from the start).
    islands: {
      on: true,
      cell: 4000,
      chance: 0.6,
      minOffshore: 1200,
      gap: 600,
      neighbourGap: 300,
      cityClear: 2600, // m from the city's sea front (land keeps cityClear − 1.5 km clear: the beach view gets real islands)
      ferryClear: 1500, // m either side of Lake City's straight ferry line (due south from the terminal)
      airport: { len: 14000, width: 3000, disc: 6000 }, // no tall island (volcanic / cliff) in the home airport's west climb-out
      weights: [
        [3.5, 1.2, 1.4, 1.6, 2.2],
        [2, 3, 1.5, 2, 1],
        [1.5, 3, 1, 2, 0.4],
        [1, 3, 1, 1.5, 0],
        [1, 3, 0.5, 1, 0],
      ] as number[][],
      homeVolcano: { on: true, bearings: [200, 255] as [number, number], dist: [10500, 15500] as [number, number] },
    },
    // Coast features (ABSOLUTE x on the south coast; seeded jitter is added).
    lighthouseX: 3500,
    pierX: 2250,
    coveX: 6100, // shallow cove under the highway's Coastal Bridge (CONFIG.highway.bridgeCenterX)
    seaWallEndX: 1500, // the city sea wall + promenade beach continue east to here (and west to the airport)
    // W01 · endless geography (src/terrain/gen/geo.ts, ABSOLUTE metres). The old west + south coasts are kept near
    // the city and closed into the Halcyon Sea (union of two noisy ellipses); beyond ~9 km noise seas appear anywhere.
    geo: {
      homeSouth: { x: 2000, z: 9500, rx: 15000, rz: 9800 }, // Halcyon Sea, south lobe
      homeWest: { x: -11000, z: -2000, rx: 8000, rz: 14000 }, // Halcyon Sea, west lobe
      lobeBlend: 1500, // smin between the lobes
      wobble: 1400, // m of boundary wobble (fbm at wobbleScale)
      wobbleScale: 6000,
      // the old coastline stays exactly where it was inside these capsules (city beach, pier, lighthouse, cove +
      // Coastal Bridge, airport coast, scenery islands): segment + radius, ABSOLUTE
      keepSouth: { x0: -4300, z0: 900, x1: 7900, z1: 900, r: 2400 },
      keepWest: { x0: -4400, z0: -5200, x1: -4400, z1: 900, r: 2400 },
      homeBlend: 500, // smooth max (old coast ∩ basin)
      highCoast: 0.55, // 0..1 share of the far Halcyon shore that is high cliff country
      // noise seas: sea where fbm(warped/scale) × fade > threshold
      seaScale: 38000,
      seaWarp: 6000,
      seaWarpScale: 20000,
      seaThreshold: 0.3,
      seaFadeIn: [8500, 15500] as [number, number], // m from (0,0): fe = f·fade − offset·(1 − fade)
      seaFadeOffset: 0.6,
      seaUnion: 400, // smin of the inland distances (home ∪ noise seas)
      seaGradFloor: 8e-5, // 1/m: distance estimate (thr − f) / √(|∇f|² + floor²) stays smooth where |∇f| → 0
      seaGradTypical: 1e-4, // 1/m: beyond ~2 km from a noise-sea shore, c = (thr − f) / this (smooth proxy)
      seaCliffScale: 2600,
      // basin profile: depth = b0·s(0,40,d) + b1·s(15,320,d) + b2·s(150,1500,d) + b3·s(1500,8000,d)
      basin: [1.4, 7, 30, 80] as [number, number, number, number],
      seaCell: 40000, // m: sea ids = cell of the sea field's local maximum
      // W03-b · BiomeDef.seas: the noise-sea field shifts by seasGain · ln(seas) (seas 2 ≈ twice the sea area, 0.4 ≈ a
      // third), at most −seasCut (seas 0: none). Blended across biome borders (the mix is a weighted average).
      seasGain: 0.12,
      seasCut: 0.9,
    },
    // W01 Slice C · rivers (src/terrain/gen/river.ts): along the zero-lines of the long-valley noise
    river: {
      scale: 5600, // m: same field as height.ts' long valleys → rivers run along valley floors
      maskScale: 30000, // regional density mask (≈ one river every 8–12 km)
      maskLo: 0.05,
      maskHi: 0.2,
      cityClear: 3000, // m from (0,0): no rivers through the start area
      flatClear: 900, // m from the city / airport rectangles
      mouthOffshore: 200, // m: the channel continues this far into the sea
      narrowAt: 15000, // m inland: width / depth go from the mouth values to the inland values
      widthMouth: 70, // half width w (m)
      widthInland: 18,
      depthMouth: 9,
      depthInland: 3,
      deltaStart: 600, // m from the sea: the channel splits around sand bars
      envHill: 0.06, // level = min(1 + 1.2·relief + envHill·hillAmp, 0.6 + slope·inland): a low envelope of the land
      slope: 0.0015,
      valleyMin: 6, // valley half width (× w), opens with the cut depth (wallRun m per m), capped at valleyMax
      valleyMax: 25,
      wallRun: 2.5,
      // O01 · river water strips (src/terrain/gen/riverStrip.ts, src/terrain/Rivers.ts)
      block: 2048, // m: strip blocks (absolute grid), one draw call each
      viewDist: [2600, 4200, 6500] as [number, number, number], // m by quality (low / medium / high)
      maxBlocks: 6, // nearest blocks drawn (draw-call cap: spec ≤ 6 calls)
      rapidsSlope: 0.015, // level slope that foams white (spec: 1.5 %)
      gorgeRapids: 1, // 0..1 seeded rapids sections on narrow (gorge) rivers
    },
    // W02 · weirdness rings (src/terrain/gen/field.ts, ABSOLUTE metres from the world centre (0,0) = Coastline).
    // Warped radius rw = r + clamp(warp·r, warpMin, warpMax)·fbm(x/warpScale…) → ring 0 realistic … ring 4 absurd.
    // Inside a ring the biome is a direction-weighted Voronoi of jittered sites (cell m per ring).
    // IN (user, 2026-12-16): every ring 10× bigger and 10× further apart (whole ring/biome layout ×10; the Halcyon
    // Sea itself keeps its size: crossing it now counts EXTRA so ring 1 still starts on its far shores).
    rings: {
      radii: [40000, 120000, 300000, 700000] as number[],
      widths: [8000, 20000, 35000, 50000] as number[], // ring border blend bands centred on the radii
      warp: 0.1,
      warpMin: 4000,
      warpMax: 50000,
      warpScale: 120000,
      cell: [26000, 52000, 80000, 120000, 160000] as number[], // Voronoi site spacing per ring
      kappa: [2, 3, 2.5, 2.5, 2.5] as number[], // bearing concentration (home ≈ 57–62 % of its sector)
      siteBlend: [3000, 6000, 9000, 12000, 15000] as number[], // min border blend between two biomes (m)
      reliefBlend: 0.6, // border blend ≥ this × (reliefA + reliefB)…
      maxBlendCell: 0.5, // …and ≤ this × cell
      siteWarp: 0.18, // sample point warp (× cell) before the Voronoi lookup: organic borders
      siteWarpScale: 1.1, // warp noise wavelength (× cell)
      rotateDeg: 15, // per-ring seeded rotation of all home bearings (±)
      outliers: 0.03, // share of sites (rings 0–3) that take a biome from the next ring ("weirdness bleed")
      // B01 owns rw < 12 km, blending to ring 0's Voronoi by 16 km (×5.5, not ×10: a 22 km disc would push farmland
      // and forest 30 km from the city)
      cityDisc: [12000, 16000] as number[],
      // the Halcyon Sea crossing counts EXTRA toward the ring distance (a premium; it was a discount when the rings
      // were 10× smaller): ring 1 starts on its far shores (B06 jungle south of it, B09 volcanic lands west of it).
      // farShore = how far past the ring-1 band edge the far shore sits.
      halcyon: true,
      farShore: 3000,
      halcyonSmooth: 7, // bearing bins (2°) of box smoothing, 3 passes
      force: '' as string, // biome key or id: the whole world is that biome (debug; W03's reality wave)
      // smoothed camera biome: time constant, weight a new biome must hold, and for how long (s)
      camTau: 2.5,
      enterWeight: 0.7,
      enterHold: 3,
      // ring-border seam of fractured spires (the destructive touch): along borders ≥ seamFrom (1 = 120 km), every
      // `spacing` m, scattered ± scatter/2 across the border line (a broken line that reads from the air)
      seam: { from: 1, spacing: 500, minH: 70, maxH: 280, viewDist: 12000, colliderDist: 900, scatter: 1400 },
    },
    // W06 · terrain at real scale: overlays (stone arches over the desert canyons) + rockfall on steep slopes
    relief: {
      archDrawDist: 9000, // m: the ≤ 4 nearest arches within this are drawn
      archFar: true, // B05-b: every other known arch within 24 km (low: 14 km) stands on the skyline as a W04 far silhouette
      archColliderDist: 1200, // m (beyond the span's half) from the focus: trimesh collider + D01 destructible
      archHp: 30000, // keystone HP: the span collapses in 3 pieces
      rockfall: {
        reach: 80, // m: an explosion / crash this close to a steep slope (ny < 0.6) lets a boulder field go
        minSteep: 0.6, // ny below this = steep
        count: [10, 30] as [number, number], // boulders per release
        size: [2, 9] as [number, number], // m diameter
        maxLive: 60, // dynamic boulders at once (low quality: 4)
        freezeAfter: 20, // s: every released boulder is static rubble by then
        cooldown: 25, // s before the same 128 m cell can release again
        minImpulse: 6, // explosion impulse (D01 units) that counts
        crashSpeed: 22, // m/s: a crash at least this fast counts
      },
    },
  },

  // ───────────────────────────── highway network (owner: src/highway) ──────────
  // Pure generation (src/highway/net, also run inside terrain workers) reads the network block in ABSOLUTE coords.
  highway: {
    tableAvoid: true as boolean, // ASK-T4 (B21): roads + junctions keep off the giant's-table floor furniture (net/tableObstacles.ts)
    cell: 4000, // m macro lattice cell: one junction node per cell → branches ≥ 3 km apart
    rowZ0: 1300, // lattice row j centre z = rowZ0 − j·cell (row 1 ≈ −2700: north of the city and the airport)
    jitter: 0.11, // node jitter (fraction of a cell)
    lowSearch: 340, // m radius of the low-point/pass search around each jittered node
    edgeChance: 0.5, // probability of an optional lattice edge (nodes always keep ≥ 2)
    coastInland: 280, // m inland of the coastline for coastal nodes
    coastMinY: 8, // m minimum road height along the coast
    bridgeCenterX: 6100, // absolute x of the long Coastal Bridge midpoint (south coast, east of the city)
    bridgeOffshore: 240, // m offshore at the bridge midpoint
    bridgeDeckY: 15, // m deck height at the bridge midpoint
    minRadius: 400, // spec minimum curve radius (m)
    designRadius: 560, // routing target radius (margin over minRadius)
    maxGrade: 0.06, // spec maximum gradient
    designGrade: 0.058, // profile Lipschitz bound (spec max 6 %)
    bankMax: 0.04, // superelevation on the tightest curves (rise per metre)
    lanes: 3, // lanes per direction (links: 2)
    laneW: 3.6,
    medianHalf: 0.45,
    innerShoulder: 0.9,
    outerShoulder: 2.9,
    bridgeDrop: 25, // m ground below the road → bridge
    tunnelRise: 40, // m ground above the road → tunnel
    galleryChance: 0.4, // chance a steep side-slope stretch gets an avalanche gallery
    restStopChance: 0.9, // per edge (~one every 4–6 km)
    kickerGap: [1500, 3000], // m between highway kickers (seeded)
    megaEvery: 10000, // m average spacing of mega jumps
    // streaming (main thread)
    chunkLen: 384, // m of road per mesh/collider chunk
    // S08 · breakable bridges (src/highway/net/bridgePlan.ts): bridge runs ≥ minLen m drop in pieces ≤ pieceLen m
    bridges: { breakable: true, minLen: 30, pieceLen: 26, pylonsBreak: true as boolean }, // S08-b: cable-stayed pylons break too
    nearRadius: 950, // m detailed chunks
    physRadius: 450, // m chunks with colliders
    routeRadius: 7500, // m edges routed around the focus (graph, POIs, far ribbon)
    farExtra: 1500, // m far ribbon beyond quality.terrainViewDistance
    buildBudgetMs: 2, // main-thread generation/upload budget per frame (Z02: one ctx.tasks slice 'highways')
    buildBudgetFadeMs: 6, // … while the reset / teleport fade covers the screen
    // Z09 · highways.prioritize (teleport arrivals): the road there streams first for `seconds`, its chunk colliders
    // within min(radius, pinRadius) pinned, the slice grows to budgetMs while the cover hides the screen
    rush: { on: true as boolean, seconds: 3, budgetMs: 9, pinRadius: 220 },
    flashHz: 2.2, // ramp warning arrows
    traffic: { perKm: 2.2, speedKmh: [95, 140], maxCars: 26, radius: 900 },
    // R01 · endless road network (all directions, W01 water rules, country roads, spurs)
    nodeMinSea: 150, // m: a junction needs this much land to the nearest sea (W01 signed distance)
    nodeClear: 1000, // m: lattice junctions stay this far from the city / home-airport rectangles
    maxWaterCrossing: 1200, // m of sea / lake along an edge chord: more → the edge is dropped (rescue picks another)
    seaDeck: 15, // m deck over sea / lake water
    riverDeck: 7, // m deck over rivers
    skyDeck: 55, // m: "sky-high crossing" deck over the middle of a wide strait / sea channel
    skyDeckMinSpan: 320, // m of open water under one bridge before it climbs to skyDeck
    // R01-b · S08 hook: one mega-bridge per big sea (the Halcyon): narrowest crossing through the sea's middle
    megaMaxLen: 20000, // m chord between its two lattice junctions
    megaMinWater: 5000, // m of open water along the chord (a short hop is not a mega-bridge)
    // R01-b · Narrows (W01 straits): a guaranteed sky-high crossing on a straight cable-stayed bridge
    // ASK-T3 (O02 × R01 × S08) · island causeways (src/highway/net/causeways.ts): an island whose land lies within
    // maxGap of the mainland shore gets a straight causeway with this chance (seeded per island): a low trestle deck
    // `deck` m over the water with a humpback navigation arch `hump` m high (flat top ± humpHalf) over the middle
    causeway: { on: true, chance: 0.3, maxGap: 1500, deck: 4.5, hump: 17, humpHalf: 35, radius: 9000 },
    // T5-N09 · Switchback Passes (src/highway/net/pass.ts): the old road over a long mountain tunnel (≥ minTunnel m,
    // ridge ≥ minRidge m over the chord ends), seeded per highway edge with `probability`, ≥ spacing m apart; the
    // main thread asks its worker for pass cells within `radius` (placement lives here: the workers get this section)
    pass: { on: true, probability: 0.4, minTunnel: 900, minRidge: 250, spacing: 6000, radius: 9000, grade: 0.085, maxLegs: 18 },
    // T5-N07 · Sea Tubes (src/highway/net/seatube.ts): a lattice highway edge dropped for crossing more than
    // maxWaterCrossing of open water goes UNDER it instead with `probability` (seeded per edge) when its water run is
    // minWater–maxWater m and both junctions have room for the ramps (grade); the road runs depth m below the surface
    // (≥ cover m under the sea floor), segments segLen m, a glass gallery of galleryLen m, a vent island per ventEvery m
    tube: { on: true, probability: 0.7, minWater: 1200, maxWater: 9000, grade: 0.05, minDepth: 20, maxDepth: 45, cover: 3, segLen: 120, galleryLen: 240, ventEvery: 2500 },
    narrows: {
      on: true,
      radius: 7000, // m around the focus the main thread asks its worker for Narrows cells
      pylonAboveDeck: 0.22, // pylon height above the deck as a fraction of the main span
      minPylon: 48, // m
    },
    country: {
      cell: 1600, // m offset lattice (centres at (i + ½)·cell)
      jitter: 0.2,
      lowSearch: 220,
      edgeChance: 0.55,
      lanes: 1,
      laneW: 3.4,
      shoulder: 1.0,
      designRadius: 110,
      minRadius: 90,
      designGrade: 0.095,
      routeRadius: 4000, // m country edges routed around the focus
      farRadius: 3000, // m far-ribbon reach for country roads
      teeReach: 2400, // m: a highway junction links to country nodes this close (T-junctions)
      hwClear: 520, // m: country nodes keep this far from highway junctions / chords
      overpass: 7.2, // m clearance of a country overpass over a highway
      laybyEvery: 3000, // m between lay-bys
    },
    spur: { maxLen: 3000, routeRadius: 3000, sites: true, wallGates: true }, // R01-c sites: S01 / W05 structure gates get spurs
  },

  // ───────────────────────────── navigation / map (owner: src/nav) ──────────────
  nav: {
    arriveRadius: 30, // m — "Arrived"
    offRouteDistance: 25, // m from the route polyline → recalculate
    offRouteTime: 1.2, // s continuously off-route (or driving against it) before recalculating
    recalcMinInterval: 1.5, // s between two recalculations
    partialRefresh: 4, // s between re-routes of a partial route (network still generating toward the target)
    teleportFade: 0.4, // s
    discoverRadius: 150, // m — a POI is discovered when the player gets this close
    // graph
    mergeDistance: 2, // m — nodes of the city + highway graphs closer than this are merged
    joinDistance: 10, // m — dangling highway/city ends this close to the other network are joined
    snapStart: 30, // m — heading-aware snap of the car onto the network
    snapFar: 3000, // m — farthest network snap (off-road start / off-network target)
    goalSnap: 180, // m — a target farther than this from any road is routed to the closest reachable point
    uturnPenalty: 25, // s of travel-time penalty for starting against the car's heading
    turnAngleDeg: 35, // junction angle that counts as a turn
    maxExpansions: 400000, // A* safety limit
    // ribbon
    ribbonLength: 150, // m of chevron ribbon painted ahead of the car
    ribbonWidth: 2.6, // m
    ribbonLift: 0.16, // m above the road
    ribbonFlow: 8, // m/s chevron flow speed
    ribbonSpacing: 6, // m between chevrons
    ribbonOpacity: 0.95,
    // map screen
    mapMinPpm: 0.0002, // px per metre (U02: zoomed out ≈ 5,000 km across a laptop, every ring and biome) // T3 hook (IN rings ×10): was 0.002
    mapIslePpm: 0.003, // U02 × O02: island badges + names from this zoom in (≈ 330 km across a laptop; 32 km blocks paged ≤ 2 per frame)
    mapMaxPpm: 5, // px per metre (zoomed in)
    mapStartPpm: 0.35,
    mapTilePx: 128,
    mapTileCache: 320, // tiles kept in memory (LRU)
    mapWorkers: 2,
    // U02 · biome map + teleport anywhere (no gates)
    mapRingLabels: true, // ring names on the ring borders (the borders themselves are drawn in the tiles)
    mapPlacePpm: { biome: 0.0015, airport: 0.06, site: 0.03, default: 0.3 } as Record<string, number>, // zoom when a place is picked in the list // T3 hook (IN rings ×10): biome was 0.012
    teleportPlaneAgl: 150, // m — a plane "on the ground" arrives this high, at cruise
    teleportAlts: [0, 500, 3000, 10000] as number[], // the card's altitude chips (m above the ground)
    pinLongPressMs: 520, // touch: hold still this long on the map to drop a pin
    // U02 slice C · live layers, chaos rings, pick modes, search, time while open
    mapTimeScale: 0.1, // the world runs at this speed while the map is open (⏸ chip / K = 0, `map time` overrides)
    mapLayerHz: 10, // live layers (planes, ships, rings) redraw rate while the map is open (phones: half)
    mapRingHz: 30, // redraw rate while an explosion ring is still expanding (phones: half)
    mapSkyMax: 400, // plane glyphs / dots drawn at most (phones / low quality: mapSkyMaxPhone); the rest cluster
    mapSkyMaxPhone: 150,
    mapClusterPx: 46, // screen cell (px) planes / ships are clustered in when crowded
    mapGlyphMax: 90, // more single planes than this on screen → dots + heading ticks instead of full glyphs
    mapEventLife: 7, // s (real) an explosion ring stays on the map
    mapEventKeep: 45, // s (real) of history shown faded when the map opens
    mapCutRange: 5000, // m: a tapped ring closer than this = a director cut; farther = fly there first, then the cut
    mapLineMaxPoints: 64, // a drawn line is simplified to at most this many points
    mapLineMinPx: 36, // a drag shorter than this is not a line
  },

  // ───────────────────────────── ui / hud / touch (owner: src/ui) ───────────────
  ui: {
    longPressResetMs: 600, // hold the 💥/↺ button this long to reset at any time
    toastMs: 2200, // default toast lifetime
    fadeInMs: 150, // reset flash: fade in, run the swap, fade out
    fadeOutMs: 250,
    fadeHoldMinMs: 50, // Z02-b: the cover holds at least this long after the swap …
    fadeHoldMaxMs: 1200, // … and at most this long, waiting for the new scene to settle (arrival streaming under cover)
    fadeSettleMs: 40, // settled = fadeSettleFrames frames in a row faster than max(this, 1.8 × the fade-in's fastest frame)
    fadeSettleFrames: 3,
    steer: {
      sliderRangePx: 62, // finger travel (px at controls size 1) for full lock on the drag slider
      deadzone: 0.04, // fraction of the range ignored around the centre
      expo: 1.15, // response curve (1 = linear)
      buttonRate: 4.2, // /s ramp toward full lock with the arrow buttons
      buttonReturn: 7, // /s return to centre with the arrow buttons
      tiltMaxDeg: 24, // device tilt for full lock
      tiltDeadzoneDeg: 1.5,
      tiltSmoothing: 16, // 1/s low-pass on the tilt angle
    },
    minimap: {
      pxPerMeter: 1.5, // offscreen map resolution (low quality uses 1)
      radiusMin: 90, // m visible around the car when slow
      radiusMax: 170, // m visible at speed
      speedForMaxZoom: 45, // m/s
    },
    vibrateImpactMin: 0.3, // impact strength (0..1) that buzzes the phone
    fadeMovingKmh: 5, // controls fade to settings.controlsOpacity above this speed (and back below fadeMovingKmh * 0.6)
    orbitDragScale: 1, // multiplier on pixels sent to cameraRig.orbitDrag
    // U03 minimal cinematic HUD (src/ui/hud/Cinematic.ts, Reticle.ts, ModeCard.ts)
    hud: {
      idleAfterS: 2.5, // minimal: no input this long while fast / airborne → the extras melt away
      revealS: 3, // a tap / key / pad button shows everything this long
      fadeKmh: 60, // "fast" (or airborne / flying)
      cineMinOnS: 1.2, // letterbox minimum on-time (no flicker)
      nukeCineS: 3, // a nuke: automatic cinematic this long (real s)
      cineSlowScale: 0.5, // a slow-mo dip this deep …
      cineSlowS: 1.0, // … and this long (real s) is a cinematic moment
      shockRadius: 40, // blast radius (m) that shakes the HUD …
      shockRange: 150, // … within this distance (m) of the player
      shockMs: 800,
      cardHz: 8, // mode card provider poll rate
    },
  },

  // ───────────────────────────── perf: hitch hunter, task queue, warm-up (owner: T1, Z02) ───────────────
  perf: {
    hitchMs: 33, // desktop: a real frame interval over this (after the warm-up) is a hitch record
    hitchMobileMs: 50, // phones (quality.isMobile)
    severeMs: 50, // severe hitch (desktop) …
    severeMobileMs: 100, // … and on phones
    hitchWarmupS: 5, // no hitch records in the first seconds after the loop starts
    // HEALTH-909-b: after boot the real loop runs behind the opaque loading screen until its frames calm down (every
    // system's first-update work + the spawn view's shader compiles: 0.8–2.8 s frames even on a GPU), then it lifts
    bootReadyCapS: 6, // Z12: from "tap to start" on the loading screen to the running game, at most (shaders + settle)
    bootSettle: { minFrames: 4, calmFrames: 3, maxS: 6, maxSoftwareS: 30 },
    hitchRelative: 0.5, // … and only when the frame is this × threshold slower than the running norm (slow devices)
    taskBudgetMs: 2, // ctx.tasks: ms of queued jobs per frame
    taskBudgetFadeMs: 6, // … while the reset / teleport fade covers the screen
    prewarmCapMs: 1500, // prewarm(): never wait longer for compileAsync
    materialVariants: true, // Z02-b: main-pass variants per mesh kind / three double pass (core/materialVariants.ts)
    shadowDepth: true, // Z02-c: shadow pass draws three's shared depth material as our own per kind + alphaTest (core/shadowDepth.ts)
    // Z03 draw audit (core/drawAudit.ts: `draws`, ?debug Draws, ?xray, scripts/perf/audit.mjs)
    audit: {
      instanceMin: 4, // same (geometry, material) drawn this many times as separate meshes → "instance me"
      mergeMin: 12, // one owner draws one material this often over ≥ 6 small geometries → "merge me"
      maxShadowDraws: 60, // shadow-pass draws over this → "too many casters"
      // main-pass draw targets per owner at medium quality (Z03 per-kind table); owners not listed have none
      budgets: {
        npcs: 6, // people ≤ 1 per LOD band
        traffic: 16, // cars ≤ 1 per model per LOD
        props: 24, // parked cars ≤ 1 per model per LOD, props one per kind
        terrain: 48, // chunk meshes + trees ≤ 3 per LOD band
        missiles: 6, // far planes 1, missile trails 1
        fx: 12, // fx pools (4 already)
        towers: 12,
        animals: 8, // ≤ 1 per species
        ragdolls: 4,
        damage: 8, // debris ≤ 1 per material kind
        citydamage: 8,
        highways: 24,
      } as Record<string, number>,
    },
    poolRefillFrames: 6, // Z03 InstancedPool: LOD / distance bands are refilled every N frames
  },

  // ───────────────────────────── streaming: fast teleport arrivals (owner: T1, Z09, core/Streaming.ts) ──────────
  streaming: {
    groundTimeoutS: 2.0, // a ground arrival waits at most this long for colliders + coverage (desktop) …
    groundTimeoutMobileS: 3.0, // … and on phones
    airTimeoutS: 0.8, // an air arrival waits at most this long for coarse coverage
    airAgl: 150, // m above the ground: a placement this high is an air arrival (no collider wait)
    // Z09-d (GPU timing run): the first collider chunk / carved tile at a new place costs 0.5–1.7 s PER WORKER (the
    // highway corridor routes of that region, T5's corridorsInRect; then 15–150 ms). So: the 4 km cover tiles (no
    // carving, ~20 ms) jump ahead of the colliders, and a prefetch warms every worker's corridor cache during the hover.
    radius: 96, // m of collider chunks a ground arrival waits for (a cap on what the caller asks; the rest streams after)
    recentreDist: 1000, // re-centre the floating origin when the arrival is farther than this from the local origin
    uploadBoost: 4, // × CONFIG.terrain.uploadBudgetMs while the cover hides the screen
    colliderBuilds: 8, // collider builds per frame while boosted (still within the boosted upload budget)
    rushS: 3, // s (real time) of coarse-first tile ordering after an arrival
    rushLevels: 3, // coverage levels (maxLevel … maxLevel − n + 1) that jump the queue during the rush, coarsest first
    coverLevels: 1, // … of which the coarsest n go even before the arrival colliders (holes = 0 in ~0.2 s)
    // Z09-h: jobs per worker during the rush (normal 3). Workers run their messages in order: a cover tile queued
    // behind two first-touch collider chunks waited 1+ s each; a result refills its worker at once, so 1 costs ~nothing
    rushInFlight: 1,
    // Z09-k (GPU timing run): the horizon jobs (giants = landmarks out to the horizon + 2 km: 0.5–13 s in Node at a new
    // place, 10–125 s in a busy worker; horizon ring 0.1–1.4 s) ran on the tile workers → one of 3 was gone for every
    // rush. They get their own extra worker (one job at a time); false = back on the shared workers.
    farWorker: true,
    // Z09-k: + a fast-lane worker (≥ 8 cores) that takes only uncarved coarse tiles (≤ ~0.1 s each): a teleport's cover
    // tiles start within one short job instead of behind the tile workers' first-touch carved tiles (1–5 s each)
    coverWorker: true,
    // Z09-l: holes still in the view this long (real ms) after an arrival = every worker is stuck in a first-touch job →
    // the nearest missing 4 km cover tile is built on the main thread (60–200 ms behind the warp), up to n per arrival
    emergencyCoverMs: 600,
    emergencyCover: 9,
    // Z09-m: the uncarved coarse tiles (cover / fast lane) skip the W05 landmark pads: a cold 4 km tile computes the
    // landmark lattice of its whole area with them (1.2–1.9 s instead of 20–70 ms); pads are < one 32–128 m cell there
    coverPads: false,
    // Z09-t: a ground arrival's collider chunks within this many m get a PROVISIONAL chunk first (natural ground, no
    // highway carving / landmark pads, fast lane, ~as cheap as a cover tile): the colliders exist before the worker's
    // first-touch corridor routing ends (1.3–3.7 s cold = Z09-s's far r3 / r4 ground timeouts). The exact chunk swaps in
    // after the reveal and re-snaps the bodies on it. 0 = off.
    provisional: 96,
    // Z09-v: provisional chunks sample the natural height every N cells (2 m each; 4 = 8 m, 19×19 samples, ~12× cheaper
    // than the full 67×67 lattice: 120–540 ms → ~10–45 ms a chunk in a worker) and fill the collider grid bilinearly
    provisionalStep: 4,
    provisionalPriority: -3.4e6, // worker priority (+ distance): right behind the 4 km cover tiles (-3.5e6)
    // TODO-NOTES: an arrival chunk still without data this long (real ms) = the workers are stuck in first-touch jobs → it
    // is built on the main thread (4–75 ms cold, behind the warp), nearest first, up to n per arrival, ≤ this many ms a frame
    emergencyChunkMs: 700,
    emergencyChunks: 9,
    emergencyChunkBudgetMs: 40,
    fastInFlight: 3, // Z09-t: jobs posted at once to the fast lane during a rush (1 = one round trip per short job)
    prefetchRadius: 2200, // m of coarse tiles warmed around a hovered destination …
    prefetchS: 6, // … kept wanted this long (real s) after the hover
    prefetchPriority: -5000, // worker priority of the hovered place's coarsest tiles (+2000 a finer level): ahead of the view's fine tiles
    warmWorkers: true, // prefetch: one collider chunk at the destination on EVERY worker (builds its corridor cache)
    boostMaxS: 8, // safety: a boost nobody ended stops after this
    placesQuietS: 1.5, // Z09-e: s after an arrival settles during which place providers answer their last list (their cold search waits)
    boomRadius: 25, // arrival boom: knock-over radius (m) …
    boomInner: 5, // … nothing inside this (the player stands at its centre)
    boomImpulse: 6, // Δv (m/s) at the centre (D01 'impact' + radial push of props / people / parked cars)
  },
};

export type Config = typeof CONFIG;
export type QualityLevel = keyof typeof CONFIG.quality.presets;
export type QualityPreset = (typeof CONFIG.quality.presets)['low'];
