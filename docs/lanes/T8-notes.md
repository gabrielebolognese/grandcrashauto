# T8 · Hero, people & spectacle: lane notes

The memory of this terminal across sessions. Every session reads it first and updates it before finishing.
Keep it short and current: what exists and where, gotchas, decisions, follow-ups. Remove what's stale.

## Built
- **FR-0004 get in** (2026-12-23, task IN-mxzsa46h17). `src/features/boarding/`: `targets.ts` (what stands around: own car, fleet,
  city cars via `props.nearestCar`, `planes.parkedPlane`, `airports.forEachParked`; `claim()` turns a car / truck into
  `ctx.vehicle` when he SETS OFF, so its real doors open), `Props.ts` (ladder / airstairs meshes), `index.ts` (segments in the
  target's frame, `WalkerPuppet`, take-over in `update`, never inside the walker's step). `board parked …` is routed by
  skytraffic's `board`; F through footPlayable. Hooks: `Walker.setPuppet`, `Avatar.setPose(fn)` + `src/npc/poser.ts` (whole-body
  CPU pose layer, reusable), poses `climbPose / handlePose / sitInPose` (clips.ts, never baked), `Panels.pose / boundsOf`,
  `PlaneVisual.setCanopy(k)`, `AutoWalk.serial` (whose walk it is: compare before reading `ended`), event `boarding.sound`.
  Typechecked only, NOT seen on screen or run (build rule): check first the ladder's distance to the jets' skin (`skin()`), seat
  heights in trucks, the canopy angle. Not covered: moving traffic, parking-deck cars, pinned rigs, trailers, bikes;
  Halcyon deck jets keep their own instant F. Your own car on F stays instant (`board parked my car` = with the door).
- **FR-0003 walk to** (2026-12-23, task IN-mxzrzh9816). `src/walk/AutoWalk.ts` (`ctx.walker.auto`: start / stop / step; ABSOLUTE
  goals, 10 Hz body-wide feelers, follows an obstacle's edge until the goal is nearer and free; `ended` polled by the
  feature) + hooks in Walker (updateWorld takes yaw / speed / accel from it, look yaw swings after him, `walkBlock`).
  `src/features/walkto/`: `walk` overrides the built-in word (alone = still the cabin walk), God → World → Walk by himself,
  event `walkto.end`. The walker's own blocking ray only sees G.WORLD; the feelers also see parked cars / props / the car.
  Giants (≥ 2.5×) go straight. Not on pocket planets. Not seen on screen (build rule): tune `CONFIG.features.walkto`.
- **FR-0002 gestures on foot** (2026-12-23, task IN-mxzrfdeg15). Clips `lookUp waveHi shrug duckCover point facepalm`
  (end of src/npc/clips.ts, ids 59–64, procedural `armTo` / `armToHead`; `gestureAim` = live aim, NaN while baking).
  `src/npc/gestures.ts` GestureLayer: base clip + gesture on the CPU → ONE live skin row (`Avatar.gesture`), legs keep
  walking (`still` 0..1), the hold window ping-pongs for `for S`, a new gesture crossfades from the last drawn pose.
  `Walker.gesture(name, s, aim)` / `gestureBlock` / `updateGesture` (turns bodyYaw when standing; first person → third
  person until it ends; `seenFrom` = the camera that really drew him, via onBeforeRender: free cam included).
  `src/features/gestures/`: `gesture` (alias `emote`), T / L3 / REACT chip (mode 'foot' on the ground only: T in a cabin
  is still "explode tail"), God → World → Gestures, `npcs.stare` (people ≤ 22 m look where he looks).
  Needs the characters feature (it uploads the live rows). The baked clip texture is now ~2430 rows (it was already over
  2048, the WebGL2 minimum; fine on 4096+ GPUs): prefer CPU-only poses for more clips. Poses checked by numbers (hands
  on brow / face / crown, aim exact), not seen on screen.
- **C01 character system** (2026-12-16).
  - `src/npc/skin.ts`: ONE shared pedestrian skin per session (`acquireNpcSkin(mobile)` / `releaseNpcSkin()`,
    ref-counted): baked clips + the `NpcUniforms` every pedestrian material shares + `LivePoses`. NpcSystem and the
    characters feature both acquire it (whoever comes first bakes).
  - `src/npc/clips.ts`: 53 clips (C01 added hover, flyFwd, guard, jabL/R, hook, uppercut, kick, roundhouse, charge,
    fireBeam, raiseOrb, skydive, flail, sitPilot, phoneFilm, dance, march, wave, cower; list `C01_CLIPS`).
    Exports `fkPose(pose, out?, rootRot?)`, `evalClip(id, t, out)` (CPU, allocation-free), `writeSkinRow`,
    `solveTwoBone`, `clipId(name)`, `ARM_A/ARM_B`. Authoring helpers (module-private): `aim()` (limb along a
    direction with its front side), `reach()` (fist IK, CHEST frame), `legTo()` (ankle IK, PELVIS frame),
    `reachW()/legToW()` (model-space targets, build time only: they run FK).
  - `src/npc/material.ts`: live rows (`iAnimA.x < 0` → row `-x-1` in `uNpcLive`, ≥ `NPC_LIVE_ROWS` → `uNpcFrozen`),
    procedural blink (everyone), soot `iExtra.w`, X-ray flag `iCol1.w` bit 21 (fresnel rim in the fragment), GPU
    rubberneck for static crowds (`uNpcLook` xyz+start time, `uNpcLookR`). Cache keys `npc-skin-v3-*`, `npc-depth-v2`.
  - `src/features/characters/`: `LivePoses` (row textures, per-row uploads), `Animator` (crossfade + lean, aimArm
    2-bone IK post-FK, headLook, hitSpring 6 Hz, breathe), `CharacterPool` (3 LOD InstancedMeshes 16/256/256 + blobs,
    ≤ 4 draw calls, rubberneck/soot/x-ray per handle), `director.ts` (`char` commands: lineup/spawn/play/aim/blast/
    clear; actors half-turn toward blasts, flinch at the boom, cower, get THROWN inside r (ballistic, tumble/flail,
    slam + npcHit, lie, get up), `fight` pseudo-clip = random strikes), `system.ts` (CharactersSystem =
    `ctx.characters` = `ctx.features.characters`, lazy pool), `types.ts` (API + GameContext augmentation),
    `config.ts` (`CONFIG.features.characters`), `index.ts` (feature 'characters' slot postCamera, `char` command,
    agent state 'characters', Codex C01, Spawn → People: person.idle/dancer/fighter/marcher/filmer/waver/cheerer,
    `sky` drops them).
  - NpcSystem: rubberneck within 25 r (≤ 1200 m) at the flash, flinch (pending kind 5) at d/343 s, soot within 1.5 r
    (carried through crowd conversion via `Pending.soot`), `npcs.xray(center, r, s)` (NPCs + crowds + pool).
  - Static crowds (NPC_STATIC): GPU head turn (`npcRubber()`) + GPU flinch wave (`uNpcFlinch` = flinch clip rows,
    blended in `npcAnimSetup` when the boom reaches each fan). T4's lightning calls `npcs.xray?.()` and
    `onExplosion` (marked hook), so strikes X-ray and rubberneck people too.

- **C02 character customizer** (2026-12-16). `src/features/customizer/` (feature 'customizer', postCamera order 2,
  `ctx.features.customizer` = CustomizerApi).
  - Look model (`src/npc/appearance.ts`): `Appearance.ext` (8 bits, `EXT` in model.ts: hairSwept 0, hairBuzz 1, beanie 2,
    helmet 3, cape 4, boldBrows 5, freckles 6), `aura` (sRGB hex), `name`. iCol1.w flags are FULL (0–13 parts, 16–20
    styles, 21 X-ray, 22 wraps, 23 ki hair; 14/15 still free), so ext parts ride **iExtra.w** = `npcExtraW(soot, lift,
    ext)` (material.ts): a plain float ≤ 1 = legacy soot (every old writer still works), else sootQ + 256·capeLift +
    65536·ext. Ext geometry has aPart = `EXT_PART_BASE` (33) + bit. `packLook/unpackLook/lookToCode/codeToLook`
    ("GCAC1-" + base64url, v1 layout documented above packLook, checksum byte), `randomLook`, `copyLook/cloneLook`,
    `playerStockLook`, palettes, `LOOK_FLAG_MASK` (strips phone / X-ray / ki hair).
  - Shader: `npcDecodeExtra()` (globals npcSoot / npcCape / npcExt), cape swing about (0, 1.445, −0.1) in bind space
    (angle 0.1 + 1.25·lift + flutter, extra billow), bold brows (brow region ×1.9 tall, darker), buzz = hair mixed 72 %
    with skin, freckles region 20 + stronger cheek tint. Model: `buildExtParts` (swept / buzz shells, beanie + cuff + pom
    (inner colour), helmet dome + dark visor + chin straps, two-sided cape (acc outside, inner = lining) + clasps,
    freckle decals hero LOD only) + boxes in LOD1.
  - Writers of lift: CharacterPool handle `setCape(k)` / `setLook(app)` (in place), Avatar `setOwnLook / setCape`
    (Walker: √(speed/20), falls = 1), ragdolls Render.push(…, cape) from the anchor speed (`Body.capeX/Y/Z/cape`,
    shifted on originShift), HeroBody (ground √(v/20); air 0.25..0.38 billow).
  - Default looks: `ctx.characters.setDefaultLook('player'|'hero', look|null)` / `defaultLook(kind)` (copies) + event
    `characters.look`. NpcSystem.createAvatar + Walker (listener) use 'player'; HeroBody `heroLook(ctx)` (HeroCabin
    too) + HeroSystem.applyCustomLook (aura → base-form `kiColor`, `auraKi`) use 'hero'. Scale differences: the hero's
    feet stay at center − HIP (Kestrel's), so other heights are fine.
  - Feature: `CustomizerSystem.ts` (save `{slots[{name, code, createdAt}], current, player, hero}` as codes, `?char=`,
    `use/reset/saveLook/find`, playables `me` / `me.hero` renamed "Me: <name>" / "Hero: <name>" (get() applies the look,
    returns the core foot / hero playable), Become-tab cards), `Editor.ts` (DOM panel / phone sheet `cz-sheet`, tabs,
    choices / toggles / sliders / swatches / HSL, keyboard capture, pad poll, pinch), `Preview.ts` (pool handle 4 m
    ahead, real-time clip rate 1/timeScale, turntable, breeze + gust on the cape, F03 override framing it right of the
    panel / above the sheet, `shot` blend for the crash test), `CrashTest.ts` (hatch instancing geometry mesh, paint
    tint, warmMaterials, C03 launch with hood-roll spin dir×up, npcHit for thud + dust, 3 s follow), `lookEdit.ts`
    (pure flag edits), `customizer.css`. Command `look …`, agent state `look`, Codex C02. Polish: on the Aura tab the
    preview wears a live aura (its own C01 shell + `makeNpcAuraMaterial`, same program as H04's, kept for the session,
    target null when hidden); it cheers after a Randomize roll and waves on Save (`Preview.react`).
  - Hooks (T2): `god/tabs/become.ts` (customizer.becomeCards), `god-crowdbrush/Crowd.ts` playerLook (defaultLook).

- **F01 explosion kit, slice A** (2026-12-16, task ASK-T6 = the D01 contract).
  - `ctx.fx.blast(o)` (src/fx/blast/): `types.ts` (BlastOpts/BlastHandle, `blast` event, IFx.blast? + ICameraRig.blastShake?
    by augmentation), `config.ts` (`CONFIG.features.blast`, the tier table), `Blast.ts` (BlastKit, owned by Fx: tier
    resolve, D01 contract, layers, cook-offs, shake queue), `FireballMesh.ts` (1 draw call, closed-form GPU fireball).
  - D01 contract: damage!==false → `ctx.damage.apply` FIRST, then `blast` event, then legacy `explosion` (D01's ring
    dedupes it). damage:false (D01's own blasts) still emits both. legacy:false = visual only.
  - `radius` = DAMAGE reach (what D01/X01 pass); fireball R = radius / dmgK (3 small, 2.5 medium+), tier from radius.
  - Camera: fx queues the shake (real time, d/343 s) → `cameraRig.blastShake` (T8 hook in src/camera/CameraRig.ts,
    which also skips the legacy event right after a `blast`). Audio: tiered boom on `blast`, skips that legacy event;
    only the player's own car explosion now silences the engine / starts the wreck-fire loop (was: any explosion).
  - Legacy paths (car `explosion`, explosionEx kind plane/car) get a shader fireball via `kit.decorate`.
  - `src/features/blast/`: Spawn → Explosions (blast.small/medium/huge/nuke/neon), `blast` command, state, Codex F01.
  - ASK-T1 (HEALTH-30) adopted + refined: no `boom` alias (built-in agent word; registry.ts now errors on shadowed
    names without `override`). FireballMesh: IcosahedronGeometry detail 7 (= 1280 tris; detail 3 was 320 = the faceted
    dome T1 saw), exact per-pixel near fade (`length(vV)`, vV unnormalized; soot 0.6+0.6R m, hot fire half that),
    **engulf pass** `inner` (child mesh, BackSide, depthTest off, `FB_INSIDE` define, own program compiled at warm-up;
    CPU gate `engulfs()` mirrors the vertex closed form; the shader fades it in 1.05r → 0.7r; alpha 0.06 + 0.6 hotMix).
    `Fx.checkPrograms` drops only the engulf pass if its program fails. `update(now, camera)` takes the camera.

- **F01 slice B** (2026-12-16, task F01 done).
  - `src/fx/blast/HeatHaze.ts`: ≤ 8 hot-air sources (LOCAL, fx clock, shifted on originShift) projected each frame →
    ONE distortion pass that also carries the boom's chromatic "lens punch" (F02 should reuse `kit.haze.punch()`).
    High: `createHeatPass()` ShaderPass after the RenderPass in env's BloomPost (T8 hook in src/world/env/Post.ts:
    import, field, addPass, `setHeat`, warm, dispose). Medium: `HeatDirect` (scene → screen, framebuffer copy, quad)
    set as `engine.post` ONLY while a source lives and only if `engine.post === null` (env's turbo keeps priority;
    env re-picks its post the frame after we release). Low / postFx off: `enabled` false → no sources at all.
    Programs checked 3 frames after the pass first runs (`HEAT_MATERIALS`): a failed link disables the haze for good.
  - `src/fx/blast/WhiteOut.ts`: full-screen clip-space quad in the fx root (renderOrder 1e6, HDR white through the
    tone mapper) — in WebGL on purpose: the recorder reads the canvas (gca.film readPixels), a DOM overlay is not filmed.
    Nuke ≤ 9 km (less when looking away), huge ≤ 700 m exposure pop. Real time.
  - Blast.ts: heat source per blast (tier `haze` s; phones ≤ 1.2 s) + legacy `decorate()` gets one too; base surge
    (2 RING_DUST rings at 0.3/0.8 T + a skirt of low billows) for huge/nuke on the ground; water → `fx.splash` column;
    tunnel → no column; F02 call `ctx.features.shockwave?.spawn({position, tier, source, airOnly})` (no-op until F02);
    wave queue → `vehicle.blastWave(strength)` (T8 hook in PlayerVehicle: `damage.crash` = glass burst + roof dent)
    at d/343 s for huge ≤ 250 m / nuke ≤ 1.5 km; state `nextShakeIn`, `lastShakeLate`, `haze`, `hazeDrawn`, `punch`,
    `whiteout`.
  - Explosion.ts styles: voxel = CHIP cells (3 shaded faces read as cubes) in grass/dirt/stone, candy = LEAF sprinkles,
    crystal = SHARD + GLINT ramp in the glow pool (glitter), neon = light chips + a ground grid (3 RING + 12 SPARK spokes,
    ground-aligned: `rot = angle − π/2` points a SPARK streak outward), storm = crawling sparks (turb), ash = 2.2× embers.
  - Spawn → Explosions also has blast.crystal / voxel / candy / storm.

- **T8-N05 Technicolor** (2026-12-17, landed v920 / v926 / v935; one smoke run: boots, 0 GLSL errors, machine saturated). Paint layer `src/fx/paint/` (owned by Fx,
  `ctx.fx.paint` = PaintLayer, IFx augmentation in fxApi.ts): ONE InstancedBufferGeometry draw of polar discs (centre +
  2 rings × 8, `position.y` = which vec4 + one-hot `aSel` pick the vertex height from aH0..3: 16 sampled heights
  conform each splat; no depth texture exists, so "hint mode" everywhere). Ring buffer 4096 / 1024 (phones), the oldest
  6 % fade 4 s ahead of the head; mesh `noOriginShift`, centres shifted in `shift()`. Kinds ground / wall (aspect 2.6:
  the disc stretches down, drips grow in the shader) / ring / slick (water, 40 s) / hand (handprint SDF) / powder;
  styles plain / UV (glows × uNight) / ink (white rim). `blast(o)` = job queue (lands 0.22 s late so craters exist,
  ≤ 160 rays / frame): primary (17 rays), 8 wall rays (`castRayAndGetNormal`, building / staticProp / wreck / misc
  only), satellites. `surfaceSplat` (paint balls: probe 5 ways), `car()` (THREE ray onto the player car meshes,
  12-slot buffer parented to `vehicle.object`, cleared on carReset; TODO(T8-N05) T6 paint seam), `people()` = GPU list
  of 8 (`src/fx/paint/people.ts`, read by the NPC material: `npcPaintTint` in npcColor, cache key npc-skin-v5; every
  person program family incl. crowds / pool / ragdolls), `wash()` (ring by ring from the camera), rain retires the
  oldest. `src/fx/paint/hook.ts` PAINT_HOOK: Blast.ts picks the blast's paint colour (dust via `paintDust`, far plume
  `tint`; nuke → 'rainbow') and PaintMode reuses it (`paintColorNear`). FarPlumes: `PlumeOpts.tint`, aPC is vec4 now
  (z = tint). `fx.powder(pos, r, color, n, life, fall)` = big coloured puffs (fall > 0 = fallout).
  Feature `src/features/technicolor/` (slot fx, `ctx.features.technicolor`): PaintMode (candidates from `blast` (3) >
  `explosion` (2) / hero `damage.hit` (2.5, aura colour) > `damage.hit` (1), deduped per frame), rainbow nuke (7 rings
  of 'ring' splats sliced 24 / frame + Extras fallout 60 s), Extras (X01 weapons paintBomb / paintCannon /
  powderGrenade painting via `weaponHit`, powder clouds, festivals ≤ 2, PowderBalloons ≤ 8 with fixed ball colliders),
  PowderSheet (1 draw, GPU puffs), Festival (merged site + 2 instanced speakers + 36-balloon arch = 1 D01 target, C04
  plaza area, the drop every 8 bars on its own real clock, in step with `IAudio.cineFestival` = FestivalSounds +
  `Sfx.festivalStep`). Commands `paint …`, `festival …`, `powderballoon`; god World ▸ Paint; Codex fx.technicolor +
  fx.festival; phone THROW chip (foot, touchOnly, near a festival).
  - DEVIATIONS: no depth-reconstructed decals (no engine depth texture); no per-handle paint bits in iExtra.w (the GPU
    list covers everyone); no D03 collapse for speakers. (The rest landed in T8-N05-b, below.)
  - **T8-N05-b polish** (2026-12-17): `Poster.ts` = the "Paint" print look: its own full-screen pass wrapping
    `engine.render` like G15's Grade (FramebufferTexture copy → posterize bands + halftone + paper + Sobel ink), modes
    off / photo (only while `photomode.mode !== 'off'`) / on; NOT in BloomPost (that only exists on High: this works on
    every tier). Hook in T2's photomode/View.ts (chip row 'tcposter' + act() + resetLook, marked). `TrafficPaint.ts` =
    `PaintLayer.attachedBuffer(96|32)`: splats keep (car slot, seed, car-space point/normal/tangent), rewritten every
    frame from the R04 SoA (same pose math as TrafficRender incl. phys quaternions + size scale; reads `features.traffic.sim
    / .phys` read-only, TODO seam). `Dancers.ts` = 60 / 20 C01 handles in white (site frame u/v, front rows v 24.5 → ~13;
    the C04 area moved behind them: centre v −13, hd 23), hit → C03 `launch` (owner kind 'char', get-up → dance),
    drop → cheer. C04 festive: `CrowdAreaDef.festive`, `CrowdArea.festive`, `Panic.calm = radius ≤ C2.panic.festiveCalmR
    (24)`; NpcSystem `panicMember` / `panicSiteAt` → `cheerSite` for festive sites (panicAt untouched so walkers don't
    flee). Slicks drift in the paint VERT (kind 3: wind × 0.045 + per-seed current 0.14 m/s + bounded swirl, spread
    +40 %, turn). Giggles: `Sfx.giggle(pos, n, delay, gain)` (formant i→a syllables, shares the vocal cap +1),
    `FestivalSounds.giggles(x, y, z, n, spread, over)`; used by powder clouds, calm festival blasts, car through
    dancers, the drop (near camera).
  - Nothing seen on screen (build rule). If splats float / sink, `lift` in paintMaterial VERT; if walls show no drips,
    check the tangent frame in `writeSlot` (wall T = (nz, 0, −nx) so B = up); if people never tint, PEOPLE_PAINT
    uniforms (sRGB 0..1, birth on the paint clock).

- **F10 far plumes** (2026-12-17, task F10). `src/fx/FarPlumes.ts` (owned by Fx: `fx.plume(o)` LOCAL base /
  `clearPlumes()` / `plumes` getter (fresh array) / `farPlumes`; IFx augmentation + `plumeAdded` event in fxApi.ts),
  config `CONFIG.features.farplumes` (= PLUMES, defined in FarPlumes.ts). ABSOLUTE ax/az, rewritten local every frame
  (meshes `noOriginShift`, no shift handler). ONE instanced column mesh (12 × 8 open cylinder; vertex shader = column /
  anvil / mushroom profile, billow, lean `aPB.xy·y^1.5`, W04 squash + clamp 0.95·far) + ONE additive glow-quad mesh
  (Medium/High desktop) + a private WhiteOut for the soot tint. Per-instance near fade `aPC` (200–400 m for `nearHold`
  120 s after add / merge, then 40–140 m so a column can be flown into). Merge 150 m per group (smoke+fire share one).
  Embers / ash = High only (glow / main pools). Survives `fx.clearAll` (reset) on purpose.
  Callers: Blast.ts `farPlume()` (nuke → mushroom (+steam on water), huge on ground → smoke / steam, medium only when
  crater fires lit, never neon / replay), `Fx.fuelFire` (size ≥ 5 & ≥ 30 s → smoke: wreck fields), water/impact.ts
  cataclysm → steam, chain/plumes.ts already hands its columns over (its TODO is done by fx.plume existing),
  `src/features/farplumes/` listens to citydamage.collapse / collapse.fall / meteorImpact / wildfire.cluster, commands
  `plume` / `plumes`, states `farplumes` + `farplumes.stats`, god item World → Clear smoke plumes, Codex F10.
  Follow-ups: U02 map smoke icons (listen to `plumeAdded` / read `fx.plumes`), ash decal on the ground (not built).

- **Y10 fireworks show** (2026-12-17). `src/features/fireworks/` (feature 'fireworks', slot fx, `ctx.features.fireworks`).
  - `FireworksSystem.ts`: program (seeded `Rng.from(seed, hashString('fireworks'), showN)`: opening / body (rate random
    walk 2–4) / build / finale; finale-only 20 s), shells = SoA (CAP 160 LOCAL, closed-form ballistic WITH drag k:
    `riseTime(h)` bisection so the apex = the burst; the GPU head spark uses the same a/k closed form), trails 30 Hz
    (12 on low), flat chaos / factory shells raycast at 20 Hz + ground/water floor → `impact()` (F01 small + scorch).
    Star budget = ring of (death time, count) per burst vs pool cap × 0.85 (stars dropped, flash/sound stay).
    Burst = pattern stars + FW_FLASH core sprite + `kit.flash` coloured pooled light (token 4/s, salutes always) +
    water reflection streak (5 ground-aligned glows from the mirror point toward the camera) + a smoke puff in
    fx.main + sound + C04 `cheerAway` (big / salutes) + recent-burst ring for `planeCheck` (sparks, shake, D01 fire).
    Last shell of a full show = sky writing "GCA" (shapes.ts word, staggered delays). End → F10 smoke-ceiling plume.
  - DECISION: NOT `Fx.emitGlow` into the shared glow pool (spec): a dedicated ParticlePool sharing fx's glow
    material + root (like S07's chain Shells): no new program, 1 draw call only while alive, and a 6k-star finale
    never evicts explosion particles from the ring buffer. Pool cap 6500/4000/2000 (phones 2000).
  - `Patterns.ts` (Burster: peony, chrys + delayed tails, willow (EMBER + tails), ring (faces camera), palm comets,
    crossette (children born at the closed-form point at 0.8 s), strobe (RAMP.FW_STROBE), heart / smiley / word
    (camera plane), crackle (GLINT pops at each star's end), salute), `shapes.ts`, `Barge.ts` (merged vc.flat mesh
    ~1.5k tris, 72 tube tops, static cuboid collider, D01 'structure' 1200 HP owner = the Barge (sourceRef for our
    own blasts), sink animation), `config.ts` (`CONFIG.features.fireworks`), `index.ts` (command `fireworks` alias
    `firework`, Spawn → Wild ×3, God → Chaos → Fireworks ×5, target provider 'barge' / 'fireworks', state, Codex Y10).
  - New ramps in src/fx/textures.ts: FW_STAR 27, FW_STROBE 28, FW_FLASH 29 (colour rows clamp at 1: brightness = heat).
  - Audio: `src/audio/cine/FireworkSounds.ts` = `IAudio.cineFireworks` (token buckets, delay = d/343 passed INTO the
    Sfx recipes `fwLaunch / fwWhistle / fwBoom (+ city echo) / fwCrackle` = scheduled on the audio clock, no queue),
    config `CINE.fireworks`, state `audio.fireworks`.
  - Follow-ups (not built): H05 hero catching shells, plane breakup after 10+ hits (only D01 fire damage per hit),
    scripts/scenarios/y10.mjs (build rule), F09 proper sinking (own tilt/sink animation instead).

- **T8-N02 Giant Balloon Parade** (2026-12-17). `src/features/parade/` (feature 'parade', slot postVehicle,
  `ctx.features.parade` = {boardFrom, live, info}; config `CONFIG.features.parade` = PARADE).
  - `Route.ts`: ABSOLUTE polyline (Float64 ax/az) sampled by arc length (cached segment). `cityRoute` = longest chain of
    the city road graph turning ≤ 25°/node (boulevards ×1.35); `routeAt` = nearest edge of city + `highways.graph`
    extended both ways ≤ 2 km, else a straight 700 m line along the view.
  - `ParadeSystem.ts`: column clock `head` (+1.4 m/s); unit s = (head − off) mod (L + loopGap); hidden in the gap,
    `renew()` on wrap (spent balloons → `loose` list (cap 8) + a fresh one, downed people back up, floats rebuilt,
    record re-docked). People = C01 pool handles (handlers 'crew' looks, band uniforms), placed with ONE route sample
    per unit (linear offsets), `live()` lean + aimArm only < 45 m. Band sections (BAND_N, BAND_SECTIONS order) →
    `cineParade.band(gains, solo)`. Knocks: player mover (control.handoff) > 4 m/s within 2.4 m, D01 explosions; a
    knocked handler's rope dangles; > 50 % lost = slip (+8 m, sway ×2). Ropes cut by `damage.hit` (blast 6 m+, beam
    segment, impact 1.3 m, bullet 0.6 m) + `weaponHit`. < 30 % held → free; `freed()` = 0–3 riders (Faller: ride →
    let go 40–260 m → C07 canopy kit (`skydive.canopies`) → land / cheer; no kit = ragdoll), bounce on balloons.
    Floats: kinematic cuboid (moved −60 m when hidden) + D01 structure 900 HP (gags in `floatHit`, cooldown 3 s;
    record rolls as a Rapier cylinder tracked with `bury`). Street mesh (6 cannons + 4 barrier rows, 1 draw), ropes =
    one LineSegments (noOriginShift, LOCAL, rewritten each frame). Crowd = 'street' rect areas every 60 m both sides.
    Player rope: F (footPlayable T8 hook) / ROPE context button; anchor = you, team shifts toward you (≤ 25 m);
    free balloon → `control.place` every frame (walker enterWorld) = lifted; jump / F = let go.
  - `Balloon.ts`: body = ≤ 4 ball colliders (biggest lobes), buoyancy lift × (0.45 + 0.55 P), wind drag, rope springs
    (impulse at the attach point; tension > gripN while holed = torn out), holes SoA (body-local, thrust × wild),
    righting + yaw torque, D01 'misc'/'soft' hp ∞ (pops DEFERRED to update: never unregister inside a D01 callback),
    Puff (1st hit puffs ×2 + spines, 2nd pops), drape = 12 × 12 raycast grid → shader. `BalloonMaterial.ts`
    ('parade-vinyl-v1', per-balloon clone; uGrid = vec4[36]), `BalloonModels.ts` (8 lobe trees, cached merged geo).
  - Audio: `src/audio/cine/ParadeSounds.ts` = `IAudio.cineParade` (band sequencer, hisses, fx), Sfx `paradeBeat /
    paradeFx / paradeHiss`.
  - DEVIATIONS: the band is its own sequencer in ParadeSounds (not an F14 arrangement); barriers are visual only (no
    traffic close seam, R04 cars may drive through); no ground confetti flecks / windscreen confetti; balloons use
    D01 'soft' (no 'vinyl' material); no hero F hook (on foot only). Not seen on screen (build rule): tune
    `parade.balloon.*` live (wild, ropeK, windK) if flights look too tame / too stiff.

- **T8-N03 Big Top circus** (2026-12-17, landed v817+). `src/features/circus/` (feature 'circus', slot postVehicle,
  `ctx.features.circus` = {boardFrom, info}; PlayerMode `circus` = the cannon / a Globe bike; playable `circus.cannon`).
  - `CircusSystem.ts`: anchors (ABSOLUTE): the city meadow (sliced `ctx.tasks` scan east of cityBounds, `flatLot()` =
    12 terrain samples, slope < 3°, dry, off highways; fallback cityMaxX + 320), towns (`features.towns.known()` →
    8 directions at len/2 + 170 m, 'town' size only, ≤ 16), `circus here` (≤ 3). Sites stream in < 2.5 km / out > 3.2 km.
    Show clock = game time + per-site offset (`circus act` moves the offset). The op (`board(site, 'cannon'|'globe',
    'me'|'car')` → becomeNow('circus.cannon'); prev parked by Become): aim moveX/Y + lookX/Y, power = Shift / BOOST /
    r1 POWDER / FIRE held, FIRE = weapon.fire LENT (Weapons.lend) release or Space edge, F / r2 EXIT / ALT = leave,
    X = blow the cannon up with you in it. Firing = `launchMe`: handoffOut returns muzzle + velocity while `op.launch`,
    becomeNow(prev) → foot: walker.throwRagdoll + net tracking; car: chassis pinned in the breech in fixedUpdate
    (gravityScale 0) then set at the muzzle with linvel / spin / CCD; hero: its enter takes the velocity. `shotUpdate`
    rips the canvas where you pass (nearestCell < 2.2 m). Camera = override 'circus.cam'. Mode card = powder / km/h.
  - `Site.ts`: root group (scene child, auto-shifted) in the site frame (`layout.ts` L: +Z = entrance / cannon side).
    D01: the tent = ONE handle (hp ∞) with 52 parts (4 kings 400, 24 side poles 150, 24 stake ropes 60) →
    `partDown` (support springs, pole fall anim, pole collider disabled via tag data `circusPole`); band stand (300 →
    the calliope wheezes 8 s then stops), Globe stand (600 → loose), ferris (2500 → loose), cannon (900), torch pile
    (40 → small blast + the back wall catches). Crowd = 4 C04 'stadium' polygons (dropped on collapse / 15 % burnt,
    gatherAt after). `damage.hit` within 80 m knocks performers. Nets: tracked ragdoll ids, pelvis vy from frame diffs,
    `ragdolls.fling` up = −vy(1+e); the car gets a linvel bounce. Wake: control.active.handoff speed > 35 m/s, < 60 m
    over → tent.addLift. NPC cannonball at show 58 s and the finale (`npcShot`, solved speed × npcSpeedK for drag).
  - `Tent.ts` (+ `TentMaterial.ts` onBeforeCompile on MeshStandard, key 'circus-canvas-v1', burn DataTexture RGBA8:
    R burnt/hole, G burning, B char; uGlow lantern): rest / fallen pose per vertex blended by support (2 kings + 2
    side poles, springs period 1.2 s ζ 0.32), CPU normals on the grid, positions only rewritten when dirty. Burn field
    ticks at 10 Hz. Kite: ropes snap in order → ball body r 5 (2 t) at +20 m, vertices re-based on the body centre,
    drift leans 65 % toward the ferris hub, catch = horizontal < 22 m → Fixed body + drape blend; else caught when
    slow 1 s. `Globe.ts` (lattice 1 draw, 4 bikes instanced, great-circle paths in the ball frame, loose = 3 t ball
    driven by a torque toward driveSpeed along a heading that leans home to the city; RollSweep crush / D01 impact),
    `Ferris.ts` (pinned spin, loose = 30 t cylinder rolling in its plane, gondolas → D01 debris), `Cannon.ts` (turret +
    barrel meshes, arc LineSegments noOriginShift), `Acts.ts` (C01 handles only while near: ringmaster, stilts,
    juggler + flame cascade, trapeze closed form (release at bar 1's inner apex, catch P/2 later), pyramid 5-4-2-1,
    wire 40 s, cannonball), `Lot.ts` (all merged geometry + colliders), `assets.ts` (shared, warmed), `sweep.ts`.
  - Audio: `src/audio/cine/CircusSounds.ts` = `IAudio.cineCircus` (band = one voice per beat, `Sfx.circusBeat`,
    original 8-bar F-major gallop; wheeze → pitch/tempo × (1 − 0.45 w); held `circusEngines`), Sfx `circusBoom /
    circusFx(kind) / circusRoll`. Hooks: footPlayable (T1, marked) + HeroSystem.interact → `features.circus.boardFrom`;
    car F via the `ctx.carInteract` chain.
  - DEVIATIONS: no F14 "big top" arrangement (the band is diegetic, from the band stand); no Y10 fireworks at the bow
    (spark bursts + flash on the king poles instead); the bleachers' people are not converted to crawling walkers
    under the canvas (10 thrown ragdolls + the areas removed + an onlooker ring after 6 s); towns: lots found by our own
    flat scan around `towns.known()` (T5 offers no free-lot data).
  - ASK-T1 draw calls (2026-12-17): far LOD in `Site.lod()` (CONFIG.features.circus.lod far 300 m / hyst 30, CAMERA
    distance): a resting site = 3 draws (`A.lotFarGeo` = lot + 28 poles + cannon at rest aim merged by `buildLotFar`,
    vc.flat, no shadow; canvas; ferris wheel). Far hides rigging, bikes, gondolas (pinned), the Globe lattice while the
    canvas is up and unburnt; no lot / cannon / wheel shadows far. Falls back to the real meshes if any pole moved, the
    cannon is dead / manned / showing its arc. Poles, bikes, gondolas never cast shadows now.

- **F11 slice 1 · angry traffic sound** (2026-12-16, ask from T5: R04 `traffic.honk` / `traffic.crash`).
  - `src/audio/cine/`: `config.ts` = `CONFIG.features.cinesound` (block `traffic`; the rest of F11 adds its blocks HERE,
    never a second 'cinesound' config), `TrafficSounds.ts` (typed-array queue delayed by distance / 343, own cap 48:
    keeps horn spam out of `Audio.later`'s 24 slots; horn kinds compact/sedan/van/air + patterns tap/double/stutter/
    lean, `anger` escalation, crash token bucket, stuck horn = Held voice, far alarms, honk-back through
    `ctx.features.traffic.queryNear` on the player's horn), `register.ts` (`sound` command, agent state
    `audio.traffic`, Codex **F11** (extend it, don't register another), `IAudio.cineTraffic` augmentation).
  - Recipes in `Sfx.ts`: `trafficHorn`, `stuckHorn`, `trafficCrash`; `alarm(pos, ref?, maxDist?)`. Wired in Audio.ts
    (events, `onHorn` → `replyTo`, `onOriginShift`, cleared on menu/garage/title, `update`).

- **F11 slice 2 · weapon sounds** (2026-12-16, ask from T7: X01 events + car-death audio).
  - `src/audio/cine/WeaponSounds.ts` = `IAudio.cineWeapons`: `weaponFired` (shots by `WeaponDef.sound` flavour; yours
    now at prio 6, others queued by distance / 343 and thinned to `farPerSecond`; twin mounts in one step = one round;
    YOUR minigun = one Held loop voice + barrel whir spin-up/down; brass casings for ground hosts; straight-line
    closest approach → bullet snaps within 7 m / rocket whooshes within 18 m of the camera; dropped bombs → a whistle
    Held voice riding the closed-form drag+gravity fall, stopped by the bomb's `weaponHit` explosion), `weaponHit`
    (materials from targetKind, null → ground or `world.isDeepWater`; ricochets; beam sizzle Held at the burn;
    explosions are F01's boom), lock tone POLLED from `ctx.weapons.lock` + `armed` (persistent square osc × square
    LFO AM → ui bus), `weaponClick`. Typed-array queue (CAP 128), token buckets per class, `sound gunfire|whistle|
    ricochet|weapons` (in register.ts), agent state `audio.weapons`, Codex F11 now "Cinematic sound: guns & traffic".
  - Bakes (`bakes.ts`): `gunshot` ×3 (0.4 s, N-wave crack + blast + thump + bark + action clack + slapback, tanh),
    `cannonShot`, `minigun` (0.5 s seamless loop = 20 rounds at 40/s written circularly), `brass` ×2, `snap`.
    Recipes in `Sfx.ts` (weapons section): gunShot, rocketLaunch, launcherThump, bombRelease, bulletHit, ricochet,
    casing, bulletSnap, rocketPass, zap, flameCatch, weaponClick.
  - `CINE.weapons` (config.ts). `syncFallback()` sets `CONFIG.features.weapons.sound = !CINE.weapons.enabled` on change.
  - Hook in T7's `src/features/weapons/Sound.ts` `click()`: emits `weaponClick` (declared in WeaponSounds.ts).
  - Audio.onExplosion: the car-death branch (engine silence + wreck fire) runs only for `vehicle.state.exploded`
    within 12 m, BEFORE the blast dedupe, once per death (`!fire && fireStartAt < 0`).

- **F11 slice 3 · sirens + chaos levels** (2026-12-16, ask from T4: F06 `chaos.level` / `chaosEvent`).
  - `src/audio/cine/SirenSounds.ts` = `IAudio.cineSirens`: emergency sirens (one PeriodicWave square-ish osc → clip →
    horn EQ; police wail+yelp bursts, ambulance hi-lo ↔ wail, fire growl + `trafficHorn` air-horn blasts; pitch
    patterns scheduled ~2 s ahead on the ctx clock; Doppler = detune from d(dist)/dt, origin-shift safe).
    `attach(kind, pos, {pattern})` → SirenHandle for R06 / V02 (handle.pos IS the Held pos). Unseen responders:
    `onChaosEvent` (chance/rate per level), `onBlast` huge/nuke (~12–22 s later), Mayhem+ wander + far car alarms;
    they start 750–1250 m beyond the target and "arrive" at minPass 170 m from the camera. Air-raid towers
    (level 4 or `sound raid on`): ConstantSource pitch → 2 saw rotors (×1.2 chord) + pink rotor air band, rotating-horn
    LFO on level + lowpass, wind-up / wail cycles / all-clear / wind-down; relocate when > 3.4 km behind; 'ambience' bus.
    EMP (nuke blast): electronic sirens glitch dead, towers power down and restart after the boom + 3.5 s.
  - `chaosStinger.ts`: `apocalypseStinger` (reverse swell → choir formants on D minor, brass blat, timpani, sub drop,
    cymbal; 1 voice) + `alertTone` (3 pulses 1040+1170 Hz triangles, ui bus; NOT the real EAS 853/960 pair).
  - Audio.ts: `chaos.level` → onLevel (stinger/alert only when driving + live), `chaosEvent`, silence beat in
    `applyMix` (huge/nuke > 400 m: ambience × 0.22 / 0.05 until d/343, recover 2.2 s). Config `CINE.sirens/raid/
    stinger/alert/silence/emp`. `sound siren|raid|alert|stinger|apocalypse|emp|sirens`, state `audio.sirens`.
  - Y04 / Y05 / F14 specs got a "Chaos hook" section (registerChaosEvent id 'ufo' / 'kaiju', F14 takes the stinger).

- **F11 slice 4 · creaks & giant falls** (2026-12-16, ask from T3: W04 `giantFall` / `giantImpact`; landed v237).
  - `src/audio/cine/Creaks.ts` = `IAudio.cineCreaks` (CreakSounds): 6 preallocated Fall slots (src 0 W04 giant · 1 D03
    topple · 2 groan only: D02 `citydamage.collapse`, D03 'drop', `sound creak`), each simulating the W04 rod
    (θ'' = 1.5g/L·sinθ, CONFIG.terrain.giants.fall θ0/ω0/gravityMul) three times: `truth` (now), `rb` (retarded at the
    base: groan), `rc` (retarded at the crown 0.82 L: roar, 1 fixed-point step per frame). Forward-only rods.
    Domino kick estimated like W04 (1 + min(2, ω·25) of the fall whose line passes the new base).
  - Wavefront queue (typed arrays, cap 64, GAME time): an entry fires when c × age ≥ distance to the listener NOW
    (flying toward a fall meets it sooner). Kinds: crack (starts the groan + bird burst/hush), grain (rolling impact,
    3/5/7 along the trunk, `first` = nearest → sub layer + ground roll for sz > 0.5), sub, tail (debris, canopy-town
    glass + alarms within 900/500 m), boom (D03 `collapse.boom` → Sfx.sonicBoom).
  - Held voices: groan (2 detuned saws at the stick-slip rate → 2 body bandpasses + brown grind + white pops, creaks
    scheduled ≤ 1.2 s ahead) and roar (pink band + brown whoom + leaf-storm hiss with an LFO for wood/soft; Doppler
    1 − w/c on rates/bands, w = d(dist of the HEARD crown)/dt). Both cut when the retarded time passes the landing.
    `maxFalls` per quality hold voices; the rest are one-shots. Crown tip ≥ 290 m/s (titans > ~3.4 km) → a sonic boom.
  - Sfx.ts recipes: `structCrack`, `structImpact`, `subRumble`, `debrisTail`, `farLp` (F11 far lowpass 9 kHz → 300 Hz
    at 8 km, `farCutoff()` exported), type `CreakMat`. Audio.ts: events, `ambienceK()` in applyMix (silence beat of a
    far landing ≤ 20 s, birds hush), update with GAME dt only while driving, `later()` queue 24 → 48 (spec).
  - IHero `shake?(k)` (HeroSystem) for the ground roll in hero mode. Config `CINE.creaks`. `sound giant [MAT] [H] [D]`,
    `sound topple …`, `sound creak …`, `sound creaks`; agent state `audio.creaks`; Codex F11 retitled (TRY IT = giant fell).
  - giantImpact has no kind: matched to the tracked fall (base within 0.8 L + 60 of the impact); unmatched (shatter,
    or a fall from before audio started) → `terrain.giants.near()` for the kind. D03 events near a tracked giant are
    ignored (in case T3 later routes giants through D03). D03/D02 events: token bucket 2.5/s, burst 4.

- **F11 slice 6 · wildfire** (2026-12-16, ask ASK-T6-mxqdhkjb: D05 `wildfire.cluster` / `.whirl` / `.ignite`).
  - `src/audio/cine/FireSounds.ts` = `IAudio.cineFire`: 3 slots matched to the 1 Hz cluster events (nearest centre
    within max(50, R + R'), R = 9·√cells; else free / stalest; forgotten after `forget` 2.6 s). ONE Held voice per slot
    at the fire's edge nearest the listener (0.75 R; inside → at the listener): brown roar under a breathing lowpass
    (wind from `env.wind`), firestorm sub (≥ 90 cells), baked `bank.fire` bed, crackle + sap pops scheduled ≤ 0.25 s
    ahead on two gains (no per-pop voices), wood `structCrack` trunks within 420 m. Whirl = Held howl (pink → 2
    resonant bands swept by an audio-rate OSC LFO + AM whoosh + low roar), follows `ctx.fire.whirl` (D05's public
    FireWhirl: ax/az ABSOLUTE, strength, height, active) peeked structurally. Ignite ≥ 6 cells → Sfx `fireWhoomp`
    (new recipe, scheduled d/343 late on the audio clock), token bucket 1/s.
  - T8 hook in T6's `WildfireSystem.uiUpdate`: D05's fallback FireSound gets zeros while `audio.cineFire?.active`
    (= `CINE.fire.enabled`; turn it off in ?debug → D05's voice comes back).
  - `sound fire|whirl [off]|whoomp|fires`, agent state `audio.fire`, Codex F11 text extended.

- **F11 slice 7 · thin ice** (2026-12-17, ask ASK-T6-mxr5q77v: T6-N05 events). `src/audio/cine/IceSounds.ts` =
  `IAudio.cineIce` (`active` = `CINE.ice.enabled`). T8 hook in T6's `thinice/sound.ts`: boomSound / pingSound
  return `ci.boom(p, k)` / `ci.ping(p)` while active (T6's camera shake, breakSound, ridge sound + its Creaks 'ice'
  calls stay). Audio.ts: 'thinice.break' → `onBreak` (floe clinks), 'thinice.through' → `onThrough` (player = no-pan
  `icePlunge(null…, under)` + `cineMix.muffle(s, Hz, dB)`, a NEW CineMix API: lowpass + pressure, no ring).
  Boom = ice-borne dispersive chirp at d / iceSpeed (only if |listener.y − sheet y| < `onIce`), length 0.35 + d / 380
  s, shore echoes, then the air report at d / 343 (Sfx `iceBoom`, delays on the audio clock, no queue). "Sing" =
  decaying level fed by booms → far quiet chirps around the last crack (LOCAL centre, shifted). Sfx recipes
  `iceBoom icePing iceClink icePlunge`; config `CINE.ice`; `sound ice boom|ping|clink|plunge|under|sing|stats`,
  agent state `audio.ice`, Codex F11 text extended. Muffle length is fixed (`plunge.muffle` 1.9 s + 0.7), not tied
  to T6's under-ice camera (ICE.underS); follow-up if it should track it.

- **F11 core mix** (2026-12-17, task F11 done). `src/audio/cine/CineMix.ts` = `IAudio.cineMix` (Audio.ts wires it:
  blast → `onBlast(e, camD)`, shockwave.front → `front`, slowmo, sonicBoom, bigMoment, damage.destroyed; `update` runs
  BEFORE applyMix). Writes `mixer.cine` {pressure, cutoff, send} (Mixer: NEW `pressure` GainNode world → pressure →
  master; ui bus bypasses it = the ear ring plays over the muffled world) and **`TAPE`** (Voices.ts): `TAPE.rate` =
  0.45 + 0.55 × smoothed timeScale; `Sfx.voice()` sets `TAPE.cur` (1 for the ui bus / `raw` voices) and the Sfx
  primitives (osc / noise / grains / play / envelope) pitch × cur and stretch times ÷ cur. Recipes that build their own
  oscillators (sirens, cine Held voices) are NOT stretched. `TAPE.loop` → EngineSound layer rates.
  - Sfx recipes: `subLayer` (nuke = 3 stages), `earRing`, `glassRain` (3 voices prio 4, glass-bake grains), `slowSwell`,
    `slowSnap`, `heartbeat`, `bigHit` (brass + timpani), `dopplerPass` (Held following a sky plane; 5 Hz scan of
    `skyTraffic.all()`). Sonic booms = `Sfx.sonicBoom` + `subRumble` + `cameraRig.shake` via `later`.
  - The old F02 pressure code in Audio.applyMix is gone (CineMix owns the duck). Settings `cineMix` / `earRinging`
    (core Settings.ts + SettingsScreen toggles, T8 hooks). Off = no sub / duck / stretch / hits / silence beat.
  - Config blocks `sub duck ring glassRain stretch sonicBoom doppler hit trees` in `CINE`. Commands `mix [cinematic
    on|off | test …]`, `earring on|off`; agent state `cinesound`. Codex F11 retitled ("booms arrive late…").
  - `CINE.sonicBoom` existing = F04 meteors stop their own boom (Meteors.ts checks it). Director's sounds (T2) are back:
    its `out()` now only goes quiet if `CINE.director` is set (hook); F08's SlowMoSound stays off (F11 has slow-mo).
  - Not built: debris thuds (no D01 debris-landing event), F14 stinger hand-off (TODO(F11) in onBigMoment reads
    `features.music.stinger`), `damage.destroyed` building groans (D03 already voices collapses), baked sub/ring/creak
    jobs (live synth only), scripts/scenarios/f11.mjs (build rule), Doppler for missiles / meteors / the hero.
    Nothing heard (build rule): levels are ear-less estimates; tune live in ?debug `cinesound.*`.

- **C03 ragdolls, slice A** (2026-12-16). `src/features/ragdolls/` (feature 'ragdolls', slot postCamera order −1 so
  its rows ride the characters pool's per-frame LivePoses upload; it calls `live.update()` itself only when
  `ctx.characters` is absent).
  - `body.ts` (13 particles on the rig joints, masses, sticks, min-distance limits, torso shape-matching tables,
    hinges), `Solver.ts` (SoA Verlet: integrate + drag/water + optional pose drive, solve = rigid torso shape match +
    neck spring + sticks + limits + knee/elbow hinges + ground plane + contact plane, post = restitution/Coulomb
    friction/carrier velocity + reaction impulse sums), `Skin.ts` (particles → 14 skin rows relative to an anchor /
    scale; fkPose → particles; clip → torso-frame drive table), `Render.ts` (3 LOD InstancedMeshes, NPC program),
    `sweep.ts` (player car swept OBB for frozen bodies), `system.ts` (= `ctx.ragdolls`: launch / impulseAt / release /
    disown / clear / pelvisOf / alive / snapshot / restore; states ACTIVE → FREEZING (0.32 s: frozen texture uploads
    4×/s) → FROZEN → BLEND (lie pose) → owner.onReturn → linger 2 frames), `index.ts` (`ragdoll` command, Codex C03,
    agent state), `types.ts` (API, events ragdollLaunched/Impact/Settled/Style/Scream, INpcSystem augmentation).
  - Flail = pose drive toward the C01 `flail` clip in the torso frame (the spec's 2.5 m/s² pulls move a hand 7 mm).
  - World sweep: `world.castShape` ball r 0.45 with query groups `groups(G.DEBRIS, …)` (the player car's filter has
    no G.NPC bit) and a predicate skipping 'ground'/'road'/'water'/'npc' tags (the ground plane handles those);
    `stopAtPenetration = true` so a car moving INTO a body is still caught. Slow bodies: `projectPoint` every 6th
    step → support plane (persists 8 steps; carriers move it by their point velocity).
  - NpcSystem: `S.Ragdoll` (hidden, follows `pelvisOf`), `ACT.Hold` (`ragdoll here`: stands forever, freezes in
    the headlights, not in the density), `ragdollKnock()` inside `knock()` (≤ 150 m from the camera), `ragdollReturn`
    (GetUp clip from t = 0 at the lie pose / standing after reset), `holdBlock / knockNearest / ragdollBlast /
    ragdollHit`, despawn → `disown` (the body stays as scenery). onExplosion launch speed = `blastSpeed(radius)`.
  - C01 director: thrown actors → `toRagdoll()` (react 'rag', handle hidden, back via onReturn → getUp).
  - Audio: `Sfx.ragdollThud`, Audio `onRagdollImpact` (6/s, 12 near) + oof, `onRagdollScream` (4/s, nearer wins).

- **C03 × Z05 physics budget** (2026-12-16, ask ASK-T1-mxqncwtx). `RagdollSystem.cap()` = `ctx.physicsBudget.ragdolls`
  (quality × `CONFIG.physics.budget.capScale`; RAG_CFG.max only as fallback), solver sized to `liveRows − 24` (296 desktop
  / 72 phone: the hard ceiling even under Heavy Metal); `frozenCap()` = RAG_CFG.frozen × capScale ≤ frozen rows.
  `physicsBudget.cleanup` (owner null | 'ragdolls') drops lying ownerless scenery bodies and gets owned ones up.
  NpcSystem's 5 pooled knockdown capsules are tracked `priority: Infinity` (never slept / frozen mid-tumble).
  T8 creates no other bulk Rapier bodies (hero debris goes through D01 / fx particles).

- **C03 ice (X06 freeze bomb)** (2026-12-16, ask ASK-T7-mxqlvhqa). `Body.ice` (game s left) / `iceApp` (frosted copy of
  the look, `frost()` packed-sRGB mix toward #cfeaff, `RAG_CFG.iceTint`) / `iceStand` (iced while simulated → when the
  thaw finds it FROZEN it wakes and crumples). Iced ACTIVE bodies are skipped in `fixedUpdate` (o = r = p pinned at
  freeze → no interpolation jitter); FROZEN lie timer paused; frozen-budget eviction skips them. `kick()` / `wake()`
  ignore pushes < `RAG_CFG.iceShatter` (7 m/s), stronger ones `shatterIce()` (glassShards + dust + D01 ice debris +
  throttled `glassBreak` event). `carVsFrozen` shatters iced bodies (statues too) at any speed. API: `freezeWithin`,
  `iceBody(id, s)`, `thawWithin(c, r, shatter)`; NpcSystem `freezePeople(c, r, s, max)` = pending kind 7 (vx = seconds,
  wx = delay) → `ragdollKnock(n, 0…)` + `iceBody` (only ≤ lodDist from the camera: no analytic fallback). Hooks in T7's
  `doomsday/Fields.ts` FreezeField: start (freezeWithin + freezePeople 24), onHit (thawWithin shatter), thaw() (quiet
  thaw). Commands `ragdoll freeze|shatter|thaw`; `iced` in `ragdoll status`.

- **People as targets** (2026-12-16, ask ASK-T7-mxq2ki4a: X04 charges on people). Walkers have NO colliders (only the
  5 pooled knockdown capsules exist) and C03 bodies are particles, so everything tests the POSED body analytically.
  - `src/features/ragdolls/people.ts`: 10 capsules on the 13 particles (`segVsBody` first touch + surface point/normal,
    `pointVsBody` signed distance, `segSphere` bound), `frameFromParticles` (torso frame: cols left/up/forward,
    origin = pelvis pivot, no scale), `partPoint`, **`PersonGlue`** (per-slot person ref + offset/normal in that frame;
    `near / attach / follow / pose / detach`; `GLUE.alarm` switch).
  - C03 (`IRagdolls`): `pointOf(id, part, out, alpha?)`, `frameOf(id, out, alpha?)`, `rayHit`, `nearest`,
    `movingNear`; event **`ragdolls.from` {id, collider (knockdown capsule or -1), npc, person, position}** emitted in
    `NpcSystem.ragdollKnock`.
  - NpcSystem: `Npc.gen` (bumped in initNpc) → person ref = 1 + i + gen·4096 (> 0), bare C03 body = −id;
    `personRay / personAt / personFrame (follows walking → S.Ragdoll → lying → getUp; `personFwd` keeps a despawned
    NPC's ref on the body left behind) / personWithin (mines) / personAlarm (bolts away from the camera screaming, 10 m
    stare + scatter) / peopleNear`. NPC pose = `evalClip(clipA, tA)` → fkPose → particlesFromBones through the
    placement (n.body: tumble frame) = the drawn pose (crossfade ignored).
  - Marked T8 hooks in T7's files: `Weapons.collide` (thrown X04 charges except mines: `npcs.personRay` on the step
    segment, up to the Rapier hit unless that hit is an 'npc' capsule), `Charges` (glue field, add() → `glue.near`
    when nothing / a knockdown capsule was hit (tol 0.12 / 0.35), postStep follow → loosen, render exact pose, remove
    → detach, mines → `personWithin`, info `on: 'person'`).
  - `ragdoll bomb [N] [c4|timed|sticky] [calm]` (via X04's public `place` on the back: (0, 0.34, −0.13) in the frame).

- **F02 shockwaves** (2026-12-16, task F02 done). `src/features/shockwave/` (feature 'shockwave', slot fx) =
  `ctx.features.shockwave` (`spawn / frontSpeedAt / arrivalAt / dvAt / knockReachAt / lampDim / clear / live / waves`).
  - `ShockwaveSystem.ts`: 4 wave slots (+2 echo slots); front r(t) closed form (nuke 420→340 m/s over 1 km:
    `radiusAt/timeAt`); ground ring radius = the shell meeting the ground (`rg`, air bursts start late). fixedUpdate:
    age, pops (ONE `intersectionsWithShape` at spawn → insertion-sorted Float64/Float32 arrays, cap 512, ≤ 48 pops /
    step; kinematic traffic → `traffic.wake`; parked cars → alarm event + `glassBreak`), C03 `ragdolls.ringImpulse`
    (new, horizontal annulus), flown plane kick + 2 s turbulence (setAngvel jolts), P04 sky planes `markHit` when
    Δv ≥ 10, `terrain.blastTrees` every 40 m inside the flatten zone. update: ground samples round robin under
    `sampleMs` (far terrain heights are slow: stale angles keep their height; water / dust colour every 4th pass),
    dust wall + junk into `fx.main`, condensation ring (High, desktop), camera hit (blastShake + `haze.punch` +
    lens gust + `shockwave.front` event), ring ribbon + shell instances, `GLOBAL_UNIFORMS.uShock` (absolute x/z, r,
    floor(spring m)+strength). D01: up to 16 annuli `damage.schedule` at the time the front ENTERS each (falloff
    none, explicit dp, push false; terrain's damage.hit listener breaks scatter in them; fleet unfreezes in them).
  - `RingMesh.ts`: `ShockRings` (6 × 97 × 2 verts, premultiplied dust + additive edge, lift grows with view
    distance + polygon offset) and `ShockShells` (InstancedMesh, fresnel rim, additive). Both noOriginShift + warmup.
  - Hooks: `src/core/uniforms.ts` uShock (T1), `src/terrain/material.ts` addSway bend loop (T3), `NightLights.ts`
    lampDim on glows + pooled lights (T5). Mine: Blast.ts spawns F02 BEFORE the events with `inner` = damage reach
    (decorate → medium/huge ring for legacy car / plane blasts, damage:false), NpcSystem.onExplosion uses
    `arrivalAt` + knocks out to `knockReachAt` (+ `npcs.shock()` for pure waves), Audio: pure boom, pressure duck
    (cutoff 380 Hz → back over 0.15–1.4 s), alarm chorus (≤ 8), Fx `particleKit` / `dustColorAt` / clearAll → clear.
  - HeatHaze: HEAT_N 10 = 8 haze + 2 shock rings (negative strength = ring: the shell's silhouette refracts, `lens`).

- **Z02 garbage sweep** (2026-12-16, ask ASK-T1-mxpwvmsn, landed v173 + follow-up). City drive: T1 saw NPC sites at
  ~2.4 MB/s (nav.avoid 1 MB/s, NpcSystem update/render/fixedUpdate 1.4 MB/s); after v173 none of them is in the top 15.
  - `src/npc/nogc.ts`: `len2/len3` (replace `Math.hypot`), `fix(v, d)` (replace `+v.toFixed(d)` in per-frame debug
    readouts), `setUpdateRange(attr, count)` (replace `clearUpdateRanges + addUpdateRange`). All of T8's runtime
    `Math.hypot` calls are gone (npc, characters, ragdolls, shockwave, fx, audio); build-time files (model, clips,
    textures) still use it (fine).
  - Rapier getters with targets everywhere per step (`translation(this.rbT)` …), plow() / spawnTick / find() closures
    allocation-free, pending-reaction queue O(1) insert (`pendingNext`), crowd `insideAny` = binary search on an
    x-sorted index (`ixDirty` on add / remove / shift).
  - First explosion: part-detached clanks queue in Audio (`partQ`, one per frame), the 2nd / 3rd startle scream in
    Sfx (`vq`, `tick()` once per frame from Audio.update); HeatDirect allocates its framebuffer copy at warm-up when
    there is no bloom chain.
  - The hitch tour (SwiftShader) first-explosion window is dominated by shader compiles: Game.warmUp SKIPS the
    compile on software GPUs, so shockwave ring / shell / NPC materials compile on first use THERE only (real GPUs
    compile them at boot: `userData.warmup` / visible at boot).

- **H05 Hero vs planes** (2026-12-16; slice C 1st, then A + B landed v286+). `src/features/hero-planes/` (feature
  `heroPlanes`, slot fx, `ctx.features.heroPlanes`: + `holding` / `riding` ids).
  - Slice C PUPPET (any mode): `Puppet.ts` (PuppetSystem: `skyTraffic.control(id, slot.ctrl)` guidance per fixed step
    inside AirTraffic: hold height → 14° glide → dive, lead pursuit, 6/15/30°/s + escalation, far boost; analytic
    impact (25 m of the aim / floor + 2 m) = D01 apply → `planeImpact` → `breakup.explodeTotal`; physical hits (p.hit)
    → same aftermath in `watch()`; aims: towers.aimAt, tallest `world.data.buildings` within 70 m (60 % h), `hitY`
    (a crosshair-hit building outside the start city), ground / `terrain.waterAt`; target kind **`hold`** = on the
    strings, straight on at `holdY`, no impact (the hero's G pick; re-aim with `puppet(id, target)`)), `PuppetCam.ts`
    (rig CameraOverride: chase → side shot + time hold 0.35 → 4 s hold → next / home; C cancels), `Strings.ts` (ONE
    additive mesh: strings, wingtip trails, flashes + the carry TETHER section after the slots), `slot.ts`, `index.ts`
    (map action `plane.puppet`, god items Chaos → Puppet strings incl. ride / grab, Codex **H05 "Hero vs planes &
    ships"**, `puppet` command, state `puppet`). `ground()` uses `skyGround` (Z02: exact queries far away hitch).
  - Slices A/B = `HeroLink.ts` (a HeroPower, **priority 10**: sees FIRE / ALT / E before H02; E / FIRE / ALT / Q / G
    routing, the G pick → send flow (6° cone ≤ 10 km, crosshair target ≤ 10 km: physics ray, else an analytic march
    over `skySurface`), pad L3-arms-then-FIRE, cameras as HeroCameraFn overrides (carry: pulled back L·0.85+12;
    ride: in the plane frame, horizon half-leaning, wind buffet; throw: 3 s on the thrown plane, slow-mo on its
    `planeImpact`), r3 label GRAB / THROW / LIFT, 🪄 SEND context button, speed lines, the hand smoke after a puppet
    hit, `hero …` subs, status keys `holding / riding / puppets / puppetPick / planes`).
    `Carry.ts`: anchor = nearest point of the part boxes (root space), `control(id, noop)`, every hero step (after his
    controller) the orientation slerps anchor→COM toward the trail (−v̂ + sag; DOWN: v̂ + down = drag) and linvel =
    (target − now)/dt so the anchor ends the step at his hand; reel-in over 0.5 s; never swings into the ground when
    slow & low; let go 4 m above contact; throw = markHit + linvel (ballistic assist ≤ 3 km, `force` for commands:
    ≤ 14 s lob); snap = breakModes.middle; thrown planes watched in the FEATURE fixedUpdate (`stepThrown`: aim within
    25 m / mid-air / floor + 2 → `crash.ts planeAftermath`). `Ride.ts`: feet in ROOT space on walkable part-box tops
    (`geo.ts`: fuselage tops are cylinders, deck choice by step-up), hero `external` (controller only rolls prev/curr),
    pose written in the FEATURE postStep from the body (= what the plane's interpolator captured: lock-step),
    `bodyFrame` (HeroBody frame override), look yaw turns with the plane; punches: engine (engineMount joint, blast,
    blown off + knock; last engine → markHit + roll), wing (inboard joints → ride the falling piece: `rootInPiece`
    matrix from bodies), fuselage = punch through (joints within 5 m, debris panel/cushion/paper, mist, C03 passengers
    from `sitPilot`, teleport below), tail; on a piece FIRE kicks it away. Re-landing on the plane just left is
    blocked 0.8 s (`leftId`). `crash.ts` (`planeAftermath`, `floorOf`), `geo.ts` (decks, nearest box point, ray vs
    boxes, `lowestY`, `inboardJoints`, `jointsNear`).
  - H01 grew (hero/types.ts IHero): `limit / external / setPose / bodyFrame / ignoreSky / grabLabel / camCycleHook /
    flyTo (ap.brake false) / centerOf`, HeroPower `priority`, HeroTarget `part` (engine sniping: Targeting snaps a
    real plane's soft lock ≤ 3 km to the engine nearest the ray; H02 blasts home on it, `bte[]`, fuse 7 m).
  - Audio.ts heroAction kinds grab / throw / drag / ride / enginePunch / wingBreak / snap / punchThrough.
  - **Slice D ships (H05-b, 2026-12-16, live v326)** on T7's fleet + the hooks T7 built for it (v324, ships/types.ts
    `ShipHold`): `grab(id) → {id, visual, body, massT, active, release(v, w)}`, `split(id, at) → [stern = id, bow]`,
    `damage(id, {point, area, energy})`, `ram(id, ax, az)`. `shipLink.ts` = aliases of T7's types + `shipsOf(ctx)`
    (never augment `GameContext.ships`: T7 owns it), dims from part boxes (WeakMap), form caps (base 600 t / gold
    20 kt / blue+violet any), per-type moves in `HP.ships.types`.
    `ShipLift.ts`: grab → LIFT phase (hero `external`, posed under the keel, ship rises at the lift speed, waterfall)
    → CARRY (keel on his hands + `HP.ships.hands`, broom-balance sway, bow/stern swings into the flight, floor clamp)
    → throw (stays HELD: the feature fixedUpdate flies it ballistically, kinematic next-pose or dynamic linvel, until
    the analytic impact → D01 impact r ≤ 40 + `ships.damage` + water wall / `fx.blast` (+ split on hard land) →
    `hold.release`), slam (DOWN), snap (split, else D01 beam capsule), drop (release + watch for the splash).
    `waterWall()` in src/fx/WorldFx.ts = F09's curtain (line or ring), reuse it in F09. Strings.ts: 3 ship strands.
    HeroLink: E/FIRE/ALT routing, dash to a crosshair ship, cams 'ship' / 'shipThrow', ship PUPPET (G pick → G send
    = `ram`), map card `ship.puppet`, `puppet ship <id|nearest> to <target>`, `hero grab nearest ship` (auto Violet),
    status `ship`, `ships.api`. Everything is GATED on the hooks (`grab` / `ram` missing → E slams, G opens the map).
    Hero `ignoreShip(id)` (Controller sweep skips that ship's colliders 1.5 s after release).
    Held / thrown hulls PLOUGH: a D01 'impact' capsule along the keel at 4–5 Hz within 320 m of the ground,
    `sourceRef` = the ship's own D01 owner (`damage.byCollider(body.collider(i)).spec.owner`) so it never hits itself.
    T7's contract as built (their types.ts): the held body is KINEMATIC, `hold.active` false once released / split /
    removed (checked every step), `split` → [stern id (= id), bow id] and ends the hold, `release` = a free dynamic ship
    with analytic ground contact (beaches anywhere), events ships.split / released / beached / sunk.
  - H02 ↔ ships: blasts on a ship collider → `ships.damage` (BEAMS.blast.shipHole), the Nova Beam → `shipOnSegment`
    (slab test per real ship, shipLink.ts) every damage tick → holes, and ≥ shipCut s on one hull at charge ≥
    shipCutCharge → `ships.split(id, at)` where it crosses. Targeting labels ship ray hits kind 'ship' + the ship name.
  - Phone PUPPET by touch (`TapPick.ts`): POWER long-press with nothing in the sights arms it (POWER again = the map),
    a tap (< 14 px, < 450 ms, passive canvas listeners) picks the plane / ship drawn nearest the finger, the next tap
    the target (`tapTarget`: a plane near the finger = mid-air, else the physics ray / `marchTarget` along the tap).

- **H01 ki hero KESTREL** (2026-12-16, task H01). `src/features/hero/` (feature 'hero', slot postCamera ORDER −2: the
  camera + the body matrix are written before ragdolls (−1) / the C01 pool (0) upload → no 1-frame lag at Mach 1).
  - `types.ts` (IHero = `ctx.hero` = `ctx.features.hero`, HeroPower plug-in API for H02–H10, PlayerModes 'hero', events
    `heroBoom` / `heroLand`; `heroAction` stays declared in hero-planes/types.ts with H01's kinds added + `power`).
  - `Controller.ts` (kinematic: ground walk/run/jump, Space held 0.25 s = take-off; air hover/cruise/boost/dash toward the
    look, turn-rate limit; 1–3 Rapier castShape sweeps per step: slide < 60 m/s, SMASH THROUGH ≥ 60 (collider ignored
    0.35 s, 70 % speed); analytic ground samples every 8 m of the step = no terrain tunnelling at 1500 m/s; superhero
    landing when into-surface speed > 40; Ctrl eases down; 10 Hz 200 m probe = agl over roofs; autopilot `ap` for
    commands / lunges; `toPending` latches take-offs made between steps).
  - `HeroCamera.ts` (chase 5/8/14 m, far 40, shoulder, front/orbit; speed lag along the velocity; push-in ray; trauma;
    FOV 62 → 84; aspect-corrected like the rig; far plane by agl). C = the rig's cycle: its mode CHANGE is the cue.
  - `HeroBody.ts` (`kestrelLook()`: STYLE.wraps = bit 22 in src/npc/model.ts + material.ts regions 2/8/10: hips = acc
    (coral sash), forearms = inner (white wraps), shins = shoes (black wraps); clips idle/walk/run/jump/skydive/
    hover/flyFwd/flail/strikes + NEW `heroLand` clip (C01 clips.ts, id 53); pitch along the climb, bank, hover lean).
  - `Melee.ts` (find person / car / anything in reach; lunge ≤ 45 m; jab-jab-kick; cars mass × 22 m/s + roll, traffic
    wakes first; D01 for the rest), `Targeting.ts` (12 Hz camera ray 5 km + 4° sky-plane soft lock), `HeroFx.ts`
    (vapour cone = the ONE mesh, take-off ring, crater + rubble rim + ring push + F02 pure wave, smash bursts, punch
    rings, flares, blink streak, ki trail + form aura motes, wake: dust/leaves, rocked cars, bowled people, trees),
    `HeroHud.ts` (+ hero.css: MACH badge, agl, 9 s key hint on desktop; U03 2026-12-17: km/h + ki gauge moved to core's top-right mode card `ui.setModeCard('hero')`: meter = form floor (base .35 / gold .62 / blue .82 / violet 1) raised by heroBeams / heroOrb charge, a firing beam, `hero.charge()` surges via `hud.surge(k)`; `.with-card` hides the centre km/h, root is `fade-cine`), `agent.ts` (`hero …` commands, queued
    while a teleport warp runs; `heroStatus`), `index.ts` (playable 'hero', Codex H01, command + alias `kestrel`,
    agent state, G14 bookmark part).
  - X01: the hero is a weapon host ('hero' provider, camera aim) and his first weapon `ki` "Ki fists" (custom fire →
    `HeroSystem.fire()`: powers → melee → ki shot). FIRE / ALT / the wheel / the phone FIRE button come from X01.
    The first frame X01 resolves the hero host, `select('ki')`.
  - H01 basic forms (fallback only: H04 owns them through `formSource` when its feature is on): 1/2/3 = gold / blue /
    violet = speed × 1.6 / 2.4 / 3.6 + ki colour + aura motes.
    Slam (E with nothing to grab, Q): air = meteor dive (ap.land), ground = stomp. Blink (V) = to the crosshair.
    Burst (X) = D01 explosion + F02 pure ring. Puppet (G) = `heroPlanes.pickPlane()`. Orb (4) = H07's power when loaded (H01's cosmetic gather otherwise).
  - Audio: Sfx `heroPunch / heroCrack / sonicBoom / heroLand / heroBlink`, `src/audio/HeroWind.ts` (pink band + brown
    rumble by speed), listeners in Audio.ts (heroAction kinds, heroBoom, heroLand). NpcSystem `nearestPerson()`.
  - Cinematics: landings > 160 m/s = slow-mo + a 1.5 s low hero shot (`landingShot`, a HeroCamera override, ends on
    look input / C); the boom also spawns an F02 'medium' wave (damage off, strength 0.22–0.4: alarms, glass, rocking
    cars when low). Command flights > 200 m/s launch with `dash(1.2, false)` (5× accel, no velocity jump); any stick /
    key input cancels a command flight (not a lunge). `body.holdClip` = a held pose (orb gather until H07).

- **H01 landings → D04 craters** (2026-12-16, ask ASK-T6-mxq8ckry). `HeroFx.crater(at, rc, o)` = THE hero → D04 call:
  only when `onCraterGround(ctx, at)` (D04's `groundHeightNear` within 2 m of the impact; a roof / ship deck would
  dig the street below) and rc ≥ 2.5; returns rim (> 0), 0 (rimless dent / deck scorch), −1 (nothing: draw your own).
  `landing()` makes it unless `o.crater === false` (H03 passes false: its hammer makes its own, now with the same
  ground guard): rc = 1.6 + v/28 (≤ 26) × effect^0.3; kind dirt < 2 × landSpeed, crater above, molten from 450 m/s
  (heat (v−450)/450) or `o.heat` (HeroSystem: Violet 0.6), fire when heat > 0.5 & rc ≥ 12. D04 drew it → no particle
  scorch + no rubble piles (rubble only without D04 and on the lowest ground). `ejecta()` = 3 D01 debris bursts thrown
  over the rim (v ≥ 120, not low). landingShot lifts the lens over the rim profile. `hero status.lastCrater`.
  H02's standing pound leaves a D04 crater too (`poundCrater`, rc 3.4 + 0.5 × powerScale, molten in Violet).

- **H02 ki blasts & Nova Beam** (2026-12-16, task H02, landed v261+). `src/features/hero-beams/` (feature `heroBeams`,
  postCamera order −1.5, `ctx.features.heroBeams` = HeroBeamsApi) = a HeroPower of H01.
  - `BeamsSystem.ts`: blasts (SoA ≤ 48, CPU flight in the FEATURE fixedUpdate so they fly on after Become, one ray per
    orb per step + `skySurface` ground check, homing on sky id / car collider, impact = explosionEx impact + D01
    explosion legacy + ragdolls + `push.radial` flips; planes → `planeHit.breakAt`), the beam (charge → fire → sweep
    ≤ 45°/s toward `wantDir` = crosshair target / tracked target; ray: `solidOnly` below pierce (skips props), `terrainOnly`
    above; analytic `march` (≤ 24 `skySurface` samples) every other step; D01 'beam' capsule + `npcs.ragdollBeam` +
    `ragdolls.alongSegment` + `push.along` + `skyPlaneOnSegment` + `terrain.hitTrees` every 0.1 s; `bite()` every
    0.25 s; trench), pound / dive slam (`heroLand` event → pound radius 25 + agl/10, × form), commands, status.
  - `visuals.ts`: OrbMesh (InstancedBufferGeometry icosphere, comet tail in the vertex shader), BeamMesh (3 merged shells,
    rings at fixed METRES clamped to uLen in the shader, basis in uniforms), FlareMesh (4 billboard slots: BALL, MUZZLE,
    IMPACT, IMPACT2). All at the origin, `noOriginShift`, data rewritten each frame. `kifx.ts` (particles), `push.ts`
    (BodyPush: ball / capsule `intersectionsWithShape`, traffic wake), `trench.ts` (glassing: gouge + RAMP.MOLTEN glow).
  - H01 grew a power API: `HeroActionId` 'blast' (FIRE after melee), ALT edges (held(), ki in hand only), 'grab' → 'slam'
    power, `HeroPower.command/status`, IHero `pose / aimArms / fovPunch / drift / dive / look / lookWords / aimNow /
    strike / hold` (hold = stance: movement off, look + keyboard turn free). Ki fists: rate 8, alt 'charge' (phone ⚡).
    `hero/agent.ts`: pending queue (8), `phrase` stops at at/sweep/from, powers asked before H01's subs.
  - `src/features/hero/planeHit.ts` (shared H05/H06): planeOfCollider, skyPlaneOnSegment (analytic), nearestPart,
    breakAt (MissileSystem.hitPlane recipe), markSkyHit.
  - Audio: `HeroBeamSound.ts` (held hum / roar, built on demand, torn down after 2 s idle), Sfx `kiBlast`,
    `novaRelease`, `kiPound`; Audio stamps `lastBlast` on blastHit / beamHit / pound (their legacy booms are skipped).

- **H03 Rush combos** (2026-12-16, landed v355+). `src/features/hero-combos/` (feature `heroCombos`, postCamera order
  −1.4, `ctx.features.heroCombos`) = a HeroPower of priority 5 (after H05's 10, before H02's 0) that claims FIRE when
  `targets.ts acquire()` finds something (crosshair ≤ 30 m, else nearest person / car / sky plane in a 35° cone, 58°
  on touch); nothing → H01 melee / H02 blasts as before. Fresh press = `pressHandled` (cleared by the 'fire' release
  or in uiUpdate when FIRE is up); held ≥ 0.6 s = Storm Rush (checked per frame in uiUpdate).
  - `Combo.ts` (ComboSystem): ALL logic in the FEATURE fixedUpdate (runs after the hero's step: `setPose` lands in the
    same step). States Idle / Fight / Launched / Follow / Watch / Rush. The hero is `external('heroCombos')` + pose
    'guard' for the whole fight (glued at a standoff with the target's velocity carried, ≤ 90 m/s correction), lunges
    = eased external moves (70 m/s × form). Hits are SWING (clip + fist IK via `strike(kind, yaw, at)`) then CONTACT
    after `CONTACT[move]` game s (clip extension frame), THEN hit-stop: the freeze holds the extended fist.
  - Watchers independent of the hero: `drive` (hammered target falling: ray + analytic floor → `hammerImpact`), `fly`
    (rush-punched target: `lastRushDistance`, explodes via `fx.blast` when it stops / hits hard), `toss` (small ship
    held kinematic by `ships.grab`, ballistic, hammered back down → split + splash).
  - Crater: `ctx.craters?.add` (D04, absent) → W06 `terrain.addModifier` outside cityBounds (≤ 1 per 2.5 s) → in the
    city 5 D01 rubble piles + debris burst. Hammer visuals = `HeroFx.landing(…, { damage: false })` (new option).
  - Time holds `heroCombos.hitstop|blink|juggle|impact`, all timed in uiUpdate on REAL time (released on pause too).
  - `ImpactRings.ts` (16 billboard frames, real-time clock: they pop DURING the freeze, 1 draw call), `GhostFists.ts`
    (8 arms built in the vertex shader from elbow → fist, additive fresnel, 1 draw call, rush only), `ComboHud.ts` +
    combo.css (counter; on touch it picks a spot that overlaps no shown slot rect: FIRE / ALT / WEAPON / r1–r6 / context).
  - H01 grew: `strike(kind, faceYaw?, at?)` (+ 'hammer'), `settle(within)`, `floorAt()`, HeroBody fist IK
    (`strikeAt/strikeArm/strikeAimT`), HeroFx.landing `o.damage/source`. NEW baked clip `hammer` (id 54, clips.ts).
    hero/agent.ts QUEUED has combo / uppercut / rush / hammer. Audio: Sfx `comboHit` (pitch × 1.06^n), `rushTick`,
    `comboHammer`; heroAction kinds combo / uppercut / hammer / hammerHit / rush / rushHit / rushEnd / comboLunge /
    comboBlink (+ optional `n`). Commands `hero combo|uppercut|rush|hammer`; scripted rush picks the clearest street
    (16 rays) and fights from the far side so the car flies ≥ 150 m.
  - **H03-b integration** (2026-12-16): seams in IHero for H04 / H08: `damageScale()` / `effectScale()` (H01's
    HeroSystem has H04's tables: damage 1 / 1.6 / 2.5 / 4, effect 1 / 1.3 / 1.7 / 2.2 by form; H04 should own them
    and keep these names), `blinkTo(to, {vel, punch})` = THE blink path (V's crosshair blink calls it; combo
    blink-behind + far-target commands too; it emits heroAction 'blink': H08 puts its afterimages / zip sound here),
    `strikeAim(at)` (moves a swinging strike's fist IK target; HeroBody.aimStrike). `STRIKE_RATE` (1.25) exported
    from HeroBody. Combos: D01 amounts × damageScale, velocities × √, rings / craters × √ / ^0.6 effectScale.
    CONTACT = `HC.contact` (CLIP s of the fists' extension keys, live in ?debug) / STRIKE_RATE. `stopDist` 1.6 → 0.62
    (the jab key's fist is 0.66 m × 1.08 ahead of him: at 1.6 every punch missed by ~1 m); car fists at his chest
    height inside the car's top (`ComboTarget.hh` from the cuboid, `top()`); the fist IK re-aims every step while a
    strike swings. Hammer = a DIVE onto the target over the wind-up (`hamFrom → hamTo`, u², ends 0.56 m behind / 0.1 m
    above its top). Cars take explicit `HC.vehicleDp` (13 × move × D) so a 100 hp fleet sedan survives to the
    finisher (it used to die at the hook). Impact: D04 `ctx.craters.add` (molten from damageScale ≥ `moltenDmg` 4 =
    Violet; true → HeroFx.landing skips its scorch `decal: false`), HeroFx.landing `spare` radius (ring push /
    ringImpulse skip the hammered body: it was blown back out of its crater), water under it → `hammerSplash`
    (splash + `waterWall` ring + D01 on the surface, no crater), V05 fold ≥ `foldSpeed` 45 m/s: D01 owner
    `crush()` (fleet), `traffic.crush?` (asked T5, cast TODO(R04)), else glass burst.

- **Hero takes a ship's helm** (2026-12-16, ask ASK-T7-mxq7ir4x, landed v387). `src/features/hero/Helm.ts` (HeroHelm =
  `sys.helm`): 5 Hz poll → `ships.boardable(center)` (in reach) or the crosshair target kind 'ship' ≤ `HERO.helmReach`
  (`shipOfCollider`) → context button `hero.helm` (action 'interact' = the F badge; onPress = the same path). F
  (HeroSystem.interact: powers → `helm.interact(carDist)` → car < 7 m → toast): in reach = streak + flare + blink sound,
  then `ships.boardFrom('hero', roof over helmEye + 1.6)`; in the sights = SWOOP (`flyTo` with `onArrive` latch, dash
  accel, `ignoreShip(id)` every frame, ap.target re-aimed at her moving roof each frame, S / DOWN cancels, F again or
  `helmTimeout` = blink the rest). Boarding happens in update (never inside the controller step). Leaving: T8 hooks in
  T7's ShipPlayer (`heroHelm` flag set in boardFrom('hero'), reset in release; exitToShore + hull-gone → become('hero'));
  HeroSystem tracks `modeBefore` via modeChanged → `enter` from 'ship' = `helm.leap` (roof over the handoff point from
  her part boxes + 2.2 m, her velocity + `helmLeap` up, takeoff action). `hero helm [nearest|<id>]` / `hero board ship …`,
  status `helm`. Config `HERO.helm*`.
- **F11 slice 5 · ships** (2026-12-16, same ask). `src/audio/cine/ShipSounds.ts` = `IAudio.cineShips`: shipImpact →
  typed-array queue (d / 343) → `Sfx.shipHit` (thump + HULL_R plate ring, 2 rings ship-on-ship, crunch, tear, rivet
  grains, bow-wave slap, groan for non-player ships) + `subRumble` ≥ 3e8 J; repeated contacts within 0.8 s = ONE held
  grind (white → 2 bandpasses + vibrato squeal + brown bed, stick-slip retargets 60–160 ms, drifts with her velocity,
  stops 0.7 s after the last contact). ships.horn → echo scan (8 dirs × RINGS, one ring per frame, `naturalHeightAbs`;
  terrain ≥ horn + 12 m or the start city = a wall) → `Sfx.hornEcho` (T7's voicing, path loss, farCutoff × 0.6, panned
  from the wall, ≤ 4, `count` blasts: T8 hook in T7's Ships.blow + types adds `count`). shipHorn → `npcs.hear(pos, r)`
  (NEW: dynamic NPC heads + the GPU rubberneck/flinch unless a blast owns it < 4 s). shipTelegraph → signed level per
  ship → `Sfx.shipBell` (repeater) + shipAirStart / shipSpool / shipWindDown / shipCavitation (crash = prev ≥ 0.55 →
  −1). `CINE.ships` (hornHz mirrors T7's Life.ts HORN_HZ). `sound ship hit|scrape|telegraph|echo`, `sound ships`,
  agent state `audio.ships`, Codex F11 retitled.

- **H04 Ascend forms** (2026-12-16, landed v413+). `src/features/hero-forms/` (feature `heroForms`, postCamera order
  −1.6, `ctx.features.heroForms` = HeroFormsApi: form / phase / target / t / dur / aura / `ascend(form, fast)` /
  `burst()` / `sound`) = a HeroPower of priority 20 (sees form keys, X, and EVERY action during a transformation:
  swallowed, = skip after 0.5 s). Owns the form + tables (`config.ts` HF arrays indexed base/gold/blue/violet: speed
  1/1.5/2.2/3.5, damage 1/1.6/2.5/4, effect 1/1.3/1.7/2.2, colours) through H01's NEW `hero.formSource(src)` (H01's
  basic tables stay as the fallback when the feature is off). The form is committed at the START of a transformation.
  - `FormsSystem.ts`: start (stop dead, `external` + setPose hover 0.9 m in the power fixedUpdate, lockInput, shield,
    pose powerUp, camera override, holdTimeScale 0.6) → real-time clock → cracks at 0.2 s, rocks at 0.3 s (only when
    the floor IS the ground: `street`), skip (move keys / any action after 0.5 s) → `doBurst` (dip 0.3 for 0.35 s,
    pose powerBurst, settle back to the street over 0.35 s, chain to a queued form after 0.25 s). Power-down 0.6 s.
    Refuses while another power holds `external` / grabbing (toast). `hero form X quiet` = no cinematic, no burst
    (bookmarks use it). Abort on R / Become / menus keeps the form.
  - `AuraShell.ts` (C01 shell + `makeNpcAuraMaterial` + KI_HAIR_BIT/uNpcAura), `Cinematic.ts` (HeroCameraFn: low
    front orbit 4 m, 120°, FOV 50→70, own shake, pull-back 0.7 s after the burst), `Cracks.ts` (canvas crack texture
    R = split, G = halo; premultiplied quad, top-level), `Rocks.ts` (24 dodecahedron slabs, CPU, noOriginShift; rise
    on real time, fall on game time; per-rock colour array because instances compact), `Vortex.ts` (log-spiral cloud
    disc 400 m up, pulses on bolts / `strike`), `Burst.ts` (BurstFx: flash, D01 explosion, F02 wave reach 22/30/45/70,
    legacy `explosion` (+ `fx.quietBlast` so Fx draws no car fireball; hero soot reset), C03 + npcs.ragdollBlast,
    ringPush, water: splash + `waterWall` ring + spray disc; Violet: 6 bolts on the nearest parkedCar/prop colliders
    (40 m ball) via `stormstrike.strike({exact})`, fallback flash + env lightning + D01 electric; `blastTrees(60)`),
    `Answers.ts` (gold motes / leaves drifting up within 50 m, blue water/puddle rings, violet `stormstrike.arc`
    crackles), `Radial.ts` + forms.css (phone POWER long-press radial: GOLD/BLUE/VIOLET/BASE + PUPPET).
  - C01: `src/npc/material.ts` hair float + tip glow (bit 23 `KI_HAIR_BIT`, `uNpcAura` in NpcUniforms, varying
    `vNpcGlow`, keys npc-skin-v4 / npc-depth-v3), `makeNpcAuraMaterial/Uniforms` (ShaderMaterial, PARS reused);
    CharacterPool `addShell(material)` (shares L0 buffers, mirrors the target's slot every frame; dispose detaches the
    shared attributes first), handle `setFlagBits`, ICharacters `shell?` / `uniforms?`. Clips `powerUp` (55, loop,
    cached POWER_POSE + tremble) and `powerBurst` (56, keyed).
  - H01 grew: `formSource / setForm(f, fx) / shield(owner, on)` (knocks ignored), `burst()` asks powers first
    ('burst'), POWER long-press = action `powerMenu` (fallback puppet), exported FORMS/Form. Fx `quietBlast(x, z, r)`.
  - Audio: `src/audio/HeroFormSound.ts` (held: saw stack + pink swell + sub while transforming, cut dead at the burst;
    hum while in a form; Violet crackle), Sfx `formStart / formBurst (formant shout + sub drop + boom + shimmer) /
    powerDown`; heroAction kinds formStart / formBurst (stamps lastBlast: the legacy boom is skipped) / powerDown.

- **H06 Hero inside planes** (2026-12-16, landed v439 + v443). `src/features/hero-cabin/` (feature `heroCabin`, slot
  **preVehicle**: its fixedUpdate writes `planes.autopilotGamma` after the agent cleared it and before the plane steps;
  `ctx.features.heroCabin` = HeroCabinApi: fists / inside / pilot / candidate / boardable / board / smashOut / burstUp /
  blinkOut). The hero is NOT active inside: mode stays 'plane', the walker runs in **hero mode** (src/walk/Walker.ts:
  `start({hero, look, at, vel, yaw, quiet})`, ×1.3 speed, 5 m/s jump, double-tap run = `heroDash` 12 m/s (+`extendDash`),
  `pull` (decompression), `kick`, `punchSwing`, `placeAt`, `cabinPose`, `rootToWorld`, `tearSeat/seatTorn`, `heroHooks.window`
  (Q = burst up), `heroFlight` (F in the air gets him up as the hero again: planeSpawned serial), `touchJump`,
  `startSerial`); FpHand `setHero/punch`; Avatar `setLook` (Kestrel's look in third person); CabinPeople `startle /
  nearest / throwPerson / throwNear / take / rootOf / aboard` (+ mode 'gone').
  - Board (`HeroCabin.board`): HeroPower 'heroCabin' (priority 11) claims F within `boardRange` of an intact cabin plane's
    fuselage → swoop (`flyTo` the window, ≤ 1.4 s) → `skyTraffic.remove` + `becomeNow('plane.<type>')` + `spawnAir` at
    the exact pose → walker hero start at the window (tumbling over the seat row) or the roof (H05 Ride.punchThrough /
    Q stomp on an intact cabin plane now boards instead of tearing it open).
  - **Every exit = `leavePlane()`**: BECOME.leaveBehind / minSpeed / minAgl forced for one `becomeNow('hero')` (like G03's
    Swap), the sky id caught from 'planes.leftBehind' (fallback: adopt a fresh copy), THEN the SKY plane is broken
    (`breakSky`: the section's joints near the hole, markHit) so `traffic` lists it (acceptance). Smash out = punch ray
    ≤ `punchReach` 2.6 m hits a side wall / the roof → breach (pull, debris, mist, slow-mo) → out at the hole after 0.45 s.
    Burst up / blink out (25 m beside, its speed; R = hover, HeroSystem `claimReset()` skips the hero's own reset) /
    rip (window pop + `planes.breakWing(side,'half')` → 0.6 s → hand-over → H05 `heroPlanes.ripWing(id, side)` = Ride
    enter on the wing root + punchWing: he rides the wing down) / thrown out (walker fall/ground → hero) / crash (near
    the ground, or 4 s after any split: burst out of the wreck).
  - Controls: F at the cockpit = the walker's own interact (the hero pilots). Pilot keys read RAW (`isKeyDown`): Q =
    nosedive (autopilotGamma −0.55 → the assists' −25° limit; he gets up after 0.4 s), V = blink out; pad L3
    (`heroCabin.dive`, HORN in 'plane'). Cabin: V / pad D-pad → = `heroCabin.blink` ('foot', when inside).
  - FIRE in the cabin: **T8 hook in T7's Weapons.ts** (`weapon.fire` `when` also open while `heroCabin.fists`); H06 reads
    `input.held('weapon.fire')` edges (X01 clears the press queue on unarmed frames). Phone: plane-mode slot buttons
    (fire PUNCH, alt JUMP, r1 BURST UP, r2 DASH, r3 RIP / RESCUE, r4 BLINK OUT, r5 CONTROLS, r6 VIEW; pilot: r4
    NOSEDIVE, r6 BLINK OUT; hero mode context 🛫 BOARD) + **T1 hook in WalkControls.update** (walker grab / window /
    jump / view / pilot buttons and hint hidden while `walker.hero`). Desktop hint: `hint.ts` (bottom centre).
  - **Bowling** (`SeatPile.ts`): seats are in T7's merged interior geometry SHARED by every plane of a type → this
    plane's interior mesh gets its own BufferGeometry with the SAME vertex attributes and a copied index; torn seats =
    degenerate triangles (index re-upload only). Seat triangles classified at boarding in a sliced ctx.tasks job
    (owner 'heroCabin': all 3 vertices in the seat box, off the walls (`halfWidthAt − 0.03`), not flat on the floor).
    restore() detaches the shared attributes BEFORE dispose (else three deletes the template's GPU buffers). Restored on
    planeSpawned with the same visual or when the visual leaves the scene. Pile = 1 InstancedMesh (≤ 48, instance
    colour sampled from the seat) on the front cabin part; plough ahead of a dashing hero, stacks on the bulkhead, spills
    out when the nose goes. Dash ≥ 9 m/s tears seats within 0.62 m (z) / 1.85 m (x); ≥ 3 rows + the front wall →
    the `cockpit|<front section>` joint breaks on YOUR plane (split → the walker's open-end suction pulls him out).
  - Rescue: hold E 0.5 s on a passenger while breaking (joints / wing failure / dive) → `take(i)` + a C01 character
    ('passenger' look, 'flail') under his left arm → `blinkOut(false, below)` → he flies down (flyTo, slowing) → set down
    beside him: 'cheer' → 'wave', gone after 30 s / 600 m.
  - Audio: Sfx `decompress` (crack, ear pop, falling howl band, debris); heroAction kinds board / cabinPunch / smashOut /
    burstUp / ripWing / nosedive / blinkOut / bowl / rescue (Audio.ts).

- **H07 Sky Orb** (2026-12-16; A + B landed inside the wildfire land v467 by an earlier session, slice C after).
  `src/features/hero-orb/` (feature `heroOrb`, slot postCamera −1.45, `ctx.features.heroOrb`, HeroPower priority 12):
  `OrbSystem.ts` (gather / throw / flight / contact (skySurface ring + `intersectionsWithShape` ball every 2nd step +
  sky planes every 4th) / detonate = F01 huge `fx.blast` (D01 first) + F02 ring 4 r + D04 crater 0.6 D + C03 + trees
  + planes `breakAt` + slow-mo + wide cam + embers + rim smoke; W07 sky preset 'heroOrb' via `env.pushSkyOverride`,
  DimVeil fallback; `powerSurge` / `orbBlast` events), `Well.ts` (gravity well), `visuals.ts` (SkyOrbMesh, DomeMesh,
  ThreadMesh = its own instanced streamers, NOT fx.addStreamer), `Sea.ts` (slice C: water burst → `waterWall` ring +
  5 crests at 70 m/s; ships with a body in the ring (any burst) → rail ships `grab()` + `release(shove, heel)`, free
  hulls setLinvel/angvel; far / impostor ships skipped), volcano (`eruption.volcanoes` within 1.6 craterR →
  `erupt(id, 'paroxysm')`: E01's own hitParoxysm is 300 m, the 180 m dome only wakes an eruption), cloud hole =
  optional `env.cloudHole?(ax, az, r, s)` declared in hero-orb/types.ts (asked T3). Audio: src/audio/HeroOrbSound.ts.

- **H08 Blink & speed** (2026-12-16, landed v481). `src/features/hero-blink/` (feature `heroBlink`, postCamera order
  −1.3, `ctx.features.heroBlink` = HeroBlinkApi: barrage / dashing / ghostCount / `decoy(out)` (H09: aim at the dodge
  ghost 0.3 s) / last barrage) = a HeroPower **priority 6** (sees FIRE before H03's 5 only while a barrage runs; V is
  left to H03 while `heroCombos.state` is not idle/watch → then H01's default blink runs).
  - `BlinkSystem.ts`: V = barrage when H03's `acquire()` finds a car/person/piece/prop/plane/ship ≤ 60 m in a 4° cone,
    else `blinkCrosshair` (camera ray hit − 2 m, `safe()` = `projectPoint` solid → back 2.5 m along the ray ×8, then
    up; vel = look × speed). Dodge = moveX double edge (|x| > 0.6 from < 0.3) within 0.3 s, or Shift press with a
    side-only stick on foot; ray-clipped 8 m, `ctl.place`, ghost + streak, heroAction 'dodge' (+ `from`). Dash = BOOST
    held 0.45 s on foot / 0.12 s in the air below 15 m → `hero.overdrive({speed, accel, turnDeg, agl})` every frame;
    pitch nudges the hug height, pitch > 0.7 or release ends it; commands lock the yaw. Barrage: holdTimeScale
    'hero.barrage' 0.05, pentagram stops (k·144°) at radiusAlong + 0.7, strike clip frozen mid-swing + `fxs.punch`,
    one long ghost per stop; resolve on 5 stops / 2 s / 0.9 s idle (REAL clock): D01 per hit (cars explicit dp 40 ×
    dmg × 1.5), summed Δv on the body, people `ragdollHit`, hitstop + slowMo.
  - `Ghosts.ts`: ONE InstancedMesh (8) on the C01 hero-LOD geometry (shared buffers like H04's shell) +
    `makeNpcGhostMaterial` (src/npc/material.ts: additive fresnel, ki colour, slice smear along the motion, scanlines;
    attrs iGhost / iGhostV). Each slot owns a raw LIVE row (frozen rows upload only 4×/s: too late for 0.6 s ghosts);
    `characters.snapshot(handle, row, m16, a20)` (NEW, CharacterPool) copies what the hero drew last frame and his live
    row (`LivePoses.copyRow`, NEW). Any blink emits `heroAction` 'blink' with `from` (HeroSystem.blinkTo) → afterimages.
  - `Wake.ts`: LOCAL path ring (64 fixed-step samples), segments worked through once older than 0.08 s: ball r 6 every
    6 m (≤ 5 / step, traffic woken, each body once per s: up 7 + out 4 m/s × (v/340)^0.6, roll about the travel axis),
    NEW `npcs.ragdollWake` (NpcSystem: people off the line's side), facade side rays every 10 m (building / glass tag →
    shards + D01 'shake' + glassBreak; > 343 m/s: 8 floors cascade up at 0.05 s + a D01 dent at the foot 1.2 s later),
    D01 'shake' + `terrain.hitTrees` every 30 m, dust wall puffs every 5 m, water: `fx.spraySheet` + `waterWall` every
    45 m + small boats capsized (Sea.roll recipe). Keeps working through its queue after the dash ends.
  - H01 seams: `Controller.od` (overdrive: level flight along the look yaw, turn-limited, speed toward od.speed, floor
    + 0.15 s look-ahead hug, ground samples skim instead of landing; a ground hero takes off), IHero `overdrive?`,
    `heroAction.from`. Audio.ts: dodge → heroBlink, speedDash → heroCrack, barrage → soft comboHit, barrageHit →
    heavy comboHit + bang. Base dash speed 360 (spec 340: so the base form breaks the barrier too).
- **C04 Crowds 2.0** (2026-12-16, task C04 done: slices A, B, C landed v542 / v549 / v556 + polish). `src/features/crowds2/` (feature 'crowds2', slot fx,
  `ctx.features.crowds2` = PeopleApi; config `CONFIG.features.crowds2` = `C2`, read by src/npc too).
  - `src/npc/crowds.ts` (CrowdManager): 3 static meshes mid / far / **stick** (`buildStick` in model.ts, 48 tris, limb
    prisms whose top verts ride the upper bone and bottom verts the lower one) + blobs. **Block buffers** (BS = 8 slots):
    a site owns ⌈n/8⌉ blocks of the mesh its LOD picks, rewrites only its blocks (`writeSite`), freeing moves the last
    block into the hole (`BlockMesh`); empty slots have iAnimA.y = 0 → the shader collapses them before skinning.
    LOD: mid < `npc.crowds.midDist`, far < `C2.stickDist`, else stick, with hysteresis + member caps (`midMax`, `farMax`).
    `s.want` stops retrying a placement a full mesh refused. Budgets `C2.budget` (4000 high, phones 1200).
  - Sites: + 'street' (shop-front groups on the building side of every sidewalk / promenade edge, `generateStreets`),
    extra plaza / beach groups; `site.dens` = density threshold (extra sites appear above it). Appearances are kept
    across re-materializations (no garbage). `insideAny(x, z, pad, onlyOn)`; walkers only avoid materialized sites, and
    street sites push them toward the kerb only (thin band).
  - **GPU modes** (material.ts `NPC_CROWD` define, only CrowdManager's materials): iAnimB = (spawnT, despawnT, t0,
    mode + 8a + 2048b); 1 flee (turn a, run b×0.25 m model space, fade out at despawnT), 2 walk back, 3 film (focus
    slot a of `uNpcFocus[4]`, b×0.25 s, PHONE_BIT added on the CPU), 4 cheer/clap, 5 wave (baseMode of concert tiles:
    `uNpcWave` / `uNpcWave2` band round a centre). Clip slots `uNpcMClip[8]` (set each frame from C2 speeds). Member
    state: `mmode/mt0/ma/mb/mend/fled`, `pend` 2 = busy on the GPU (not at its spot: hit tests skip it), `site.nextT`
    = next mode end (tickSite), `calmAt` = when the fled walk back.
  - NpcSystem: `onExplosion` = ring at `C2.panic.speed` (d / 6 s) to 2.2 r, `newPanic` (8 slots, serials, shifted),
    `panicMember` (≤ dynNear 70 m from the camera + pool → dynamic queue kind 1, else GPU `fleeMember` along
    `runDir` (cleared of buildings)), `spreadSites` (Dijkstra over static sites: gap ≤ 3 × contagionR, +0.3–0.8 s +
    gap/speed, to reach + 250 m), `contagion()` every 0.2 s while a wave lives (fresh runners → calm walkers within 8 m
    via the hash, + static sites next to them; calm walkers next to a running site). `Npc.panic` serial, `Pending.panic`.
    `setDensity` / `userDensity` / `scare` / `peopleStats` / `crowds` getter (INpcSystem augmented in crowds2/types.ts).
  - Slice B: NpcSystem `film(pos, force, near, far, share)` (GPU film on static members via `crowd.setFocus` slot
    round-robin + `filmMember`; walkers `startFilm` = Stand + CLIP.phoneFilm + tyaw / look; PHONE_BIT for phoneFilm in
    writeInstance), `cheerAway` (big sites, emits `crowds2.cheer`), onlooker rings `noteWreck / updateGathers /
    startGather (calm walkers ≤ pick m, then converted static members) / joinGather (ACT.Gather + S.Approach to a ring
    slot) / gatherPose (Approach arrival hook) / leaveGather / endGather`, rings break on blasts within breakR.
    Feature (system.ts) listens: explosion (film ≥ C2.film.minRadius 12, cheerAway, noteWreck), planeExplosion,
    planeImpact, orbBlast, heroAction formStart / orb, collapse.boom, citydamage.collapse.
  - The wave: feature `wave()` picks the nearest bowl (concert floor seen from its stage = 5 alternating passes;
    stadium areas = 2 laps round `area.cx/cz`) → `crowd.startWave(cx, cz, ω, dur, θ0, width)`; also S06 stadiums
    (`arenas.live()` + their `startWave()`, structural). `flyovers()` every 0.5 s: what you control (not a car) or a sky
    plane (`missiles.sky`) below 300 m over a bowl.
  - Slice C: `npcs.addCrowdArea / removeCrowdArea` (CrowdManager.addArea: rect/polygon tiled into sites; stadium =
    'tier' tiles (big budget, rows rise away from facing, baseMode wave), beach = 'towel' + one 'volley' site, plaza =
    cluster / circle, street). The city's beach wander areas get a beach area (`cityAreas`, kept off the concert via
    `noGo` = CityData's concert bounds object). NpcSystem's nav rebuild keeps other lanes' area tiles. Stampede: a panic
    with ≥ `stampedeMin` people → `crowds2.stampede` per running site near the camera → `stampede.ts` ball sweeps along
    the run at run speed (light props / debris impulses). Audio: `src/audio/CrowdBed.ts` (panic scream bed from
    npcStartled count, cheer bed from `crowds2.cheer`).
  - Stands ('tier'): GPU flee = a short scramble along the row (`panicMember`), never converted to walkers (they would
    drop to the ground). Camera flashes: filming members' screens pop (HDR) now and then (material.ts npcColor,
    `npcCFilm`). All on-only site loops in NpcSystem iterate `crowd.live` (1500+ sites with the street groups).
  - One smoke run (slice A): boots, no GLSL errors (machine saturated: no screenshots). Nothing seen on screen.
- **`fx.flash` / kit.flash: peak is CANDELA (explosions 1500+), decay is 1/s (7 typical)**; the light dies below 0.5 cd.
  H01 had peaks of 3–14 with decay 0.08–0.25 (invisible, slots held ~30 s): fixed in H02. VehicleFx still has 7 / 16.
- R04 emits `traffic.crash` only for VIRTUAL crashes (> 380 m from you, or the physics pool is full); crashes near
  you are physical and arrive as `parkedCarHit`. R04 event positions are shared temps: copy them at once.
- Python edits on Windows: open with `newline=''` or files flip to CRLF.
- Euler order is ZXY (twist, pitch, roll). For arms raised past horizontal, rz flips its lateral meaning: author
  arms with `reach()`/`aim()`, not raw angles. `keyed()` interpolates raw angles: keep keys' decompositions close.
- `.smoke/c01tool/posecheck.ts` (git-ignored): bundles clips.ts with rolldown and renders stick figures to PNG
  (front = seen from behind, side, top). `nums.ts` prints joint positions. Run:
  `npx rolldown ./.smoke/c01tool/posecheck.ts --file ./.smoke/c01tool/posecheck.mjs --format esm --platform node`
  then `node .smoke/c01tool/posecheck.mjs clipA,clipB out.png`.
- Owners of pool handles must call `handle.live()` EVERY frame they want layers (a row is released after 1 s idle).
- The pool shifts handle matrices on originShift (owners that write every frame simply overwrite).
- **Per-frame code: never `Math.hypot`** (allocates ~40 B/call in every V8 tier, 19× slower): `len2/len3` from
  `src/npc/nogc.ts`. Never `+x.toFixed()` per frame (`fix`), never `addUpdateRange` per frame (`setUpdateRange`),
  Rapier getters always with a target object. `.smoke/t8tool/cpu2.mjs <cpuprofile> <temp build dir> <regex>` resolves a
  tour CPU profile offline (self + inclusive ms per src site) without another browser run.
- Allocation profiles on SwiftShader (~1 fps) overstate float-heavy functions: they stay in Maglev longer, which boxes
  doubles (`node --max-opt=2` check); only TurboFan is allocation-free. Real-GPU numbers are lower for those sites.

- **C07 skydive, parachute, wingsuit** (2026-12-16). `src/features/skydive/` (feature 'skydive', slot postCamera,
  `ctx.features.skydive` = SkydiveApi; config `CONFIG.features.skydive`).
  - Walker hook (src/walk/Walker.ts): `WalkerFallHook` = `walker.fallHook` (started / fall / land / pose / camera /
    interact / doorJump): the fall branch, land(), updateAvatar and the world camera ask it first. New Walker API (IWalker
    augmentation): `lookYaw/lookPitch` (rw), `throwRagdoll`, `ragdolled`, `surfaceY` (no inWater side effect),
    `canDoorJump`, `doorJump(force)`, `shake`. **Roofs**: `roofBetween` ray (WORLD|PARKED|PROP, toi 0 ignored) in fall
    (land on roofs / props / parked cars) AND every ground frame (walk on them); walking off a > 12 m drop at < −6 m/s
    switches ground → fall (base jumps).
  - `Skydive.ts` (SkydiveSystem: freefall / wingsuit point-mass glider / canopy, proximity + close passes, human missile
    (ray along v → D01 impact r 2.5 + impulse + ragdoll over), splat > 25 m/s, become plane (`becomeNow('plane.<last>')`
    in foot mode, `spawnAir` in plane mode), door jump = `toFoot()` (BECOME.leaveBehind forced like H06) +
    `enterWorld` + formation, camera / pose, loose canopies (cut-away flutter, landed collapse), altimeter chip),
    `Canopy.ts` (CanopyKit: 12 slots, 1 InstancedMesh + 1 LineSegments, vertex colour r = stripe mask, g = shade,
    shader 'sky-canopy-v1'), `Formation.ts` (C01 'passenger' handles: join → ring → break at 900 m → track → canopy →
    land / cheer / wave → gone 25 s), `Streaks.ts` (speed lines, 1 draw), `pose.ts` (bodyMatrix about the hip,
    canopyPose), `index.ts` (actions skydive.chute G / skydive.cut pad SPECIAL1, HUD r1–r5 + context JUMP OUT + chip,
    commands jump / wingsuit / chute / flare / cutaway / skydive, Codex C07, agent state).
  - Hooks: T1 footPlayable (F skydiving = plane, X under canopy = cut away), Audio skyWind (second HeroWind on
    `windSpeed`) + Sfx `canopySnap` / `canopyFlap`, pass → rollWhoosh.
  - Not seen on screen (build rule): if the lying pose's pitch sign is off, flip it in `pose.ts bodyMatrix`; if the
    canopy is upside down / backwards, check `point()` in Canopy.ts (LE at +Z, arc top at origin); membranes in
    `buildMembrane` are guessed from the skydive clip's hand/feet positions. Not built: Y07 space jump entry, P01
    ejection seat, reset (R) back to the last vehicle mode (R = foot reset), helmet-cam canopy framing tweaks.
  - Thin air (2026-12-17, ask from T5 for Y07): `rho(y)` = 1 below 3 km, `airRatio(y) / airRatio(3 km)` (Y07's shared
    `spacejump/air.ts`, e^(−h/8,500)) above, 0 above `freefall.thinAir` 15 km (space jump free-falls to ~540 m/s),
    smoothstep fade-in over `thinAirFade` 2.5 km; freefall drag braking capped at `maxDragG` 4 g above 3 km (no 20 g
    wall at 15 km). Y07 fires the Mach-1 boom itself below 15 km.

- **F09 huge water impacts** (2026-12-17, landed v610 + slice B). Two halves:
  - fx half (`src/fx/water/`, exists even with ?no=waterfx): `config.ts` = `CONFIG.features.waterfx` (= WFX; meteors
    skip their own water fallback when it exists), `types.ts` (WaterClass, `waterImpact` event, IFx `waterImpact? /
    waterRing? / waveAt?`), `WaterRings.ts` (ONE mesh, 8 rings × 64 seg × 6 strips, Gaussian bump in the vertex
    shader from uniform arrays uRA/uRB/uRC, kind 1 = the nuke HOLE; in the fx root = origin-shift free; CPU mirror
    `waveAt` / `ring(i)`; a live hole is never evicted), `impact.ts` (WaterImpacts owned by Fx: `classify(size,
    speed)`, legacy plume + curtain (big/huge) / column + dome (cataclysm; Low = waterWall ring) / steamColumn (hot) /
    fishBurst (huge+, Medium half, Low none) / ring trains; `waterImpact` + `bigMoment` deduped 0.3 s / 40 m; a local
    `env.rainBurst` when a huge / cataclysm curtain comes down near the camera). **`Fx.splash` routes every call
    through it** (all ~40 callers get classes). WorldFx.ts grew `curtain / column / dome / steamColumn / fishBurst`.
    Blast.ts on water calls `fx.waterImpact` (nuke = cataclysm, hot).
  - feature half (`src/features/waterfx/`, slot postVehicle): meteorImpact onWater (adds a class only if bigger than
    what its F01 blast splash just made, else steam; giants → hammer), blast huge on water = steam, nuke = hole 15 s
    + queued second column + hammer, planeImpact water → waterWall along the span (span ≈ ∛(2E/v²)), the intact
    player plane's BELLY SKIP (fixedUpdate after breakup, predicted contact this step, < 12°, > 22 m/s, ≤ 4, bank ≤
    25°), loose dynamic bodies (4 Hz scan, ≤ 24, not the car / plane / wreck / npc tags) skip then SINK (impulse
    buoyancy fading over 4–10 s, drag, tilt, bubbles 0.3 s, slick if a blast marked them hot, sleep at 25 m, dropped
    after sinkS + 8 s), water hammer (bodies up/out + ships via `rollShip` exported from hero-orb/Sea.ts, queued
    d/60 s), shore spray (16 bearings per ring, once each) + push inland, dynamic ships ride `waveAt`.
  - The car's skip / float / sink stays **O01's** (src/features/water, 2 skips by their spec): F09 only counts them.
  - Commands `splash <small|big|huge|cataclysm> [here|ahead N|in lake|at sea|at …] [hot]` (effects only, events off),
    `skip car [speed N]` (lakeShore of the nearest lake, 60 m back, `gas 3`), state `waterfx`, Codex F09.

- **F15 contrails & sonic booms** (2026-12-17, task F15). Renderer `src/fx/AeroFx.ts` (owned by Fx: `fx.aero`; config
  `CONFIG.features.aerofx` = `AERO`, defined there, NOT CONFIG.fx.aero: config.ts untouched). `RibbonSet` = ring
  buffers of SEGMENTS (4 own verts: both endpoints carry birth / tangent / life, a segment dies with its older end,
  the newest "tip" segment is rewritten every frame → no gap behind the engines, strips stop / restart without smears);
  `trails` 8 × 600 (contrail kind 0, smoke 1–4) + `vortices` 2 × 96 (kinds 5/6 spiral in the vertex shader). Camera-
  facing, min angular width, wind drift × age, sun-colour lit, haze + W04 squash + far clamp like FarPlumes; LOCAL,
  shifted on originShift (meshes noOriginShift). Vapour cones (2 slots, bell geometry, fade 0.2/0.4 s), shimmer
  rings (4, additive, rainbow fringe). Feature `src/features/aerofx/` (slot fx): emitters (your engines; 6 nearest
  real sky planes, outer engines), load factor from dv/dt (EMA 0.15 s), subjects (player −1, hero −2, sky ids,
  `trackSupersonic` −100−n) → Mach, vapour, crossing → `sonicBoom` (not for P01 player jets / the hero: they emit
  their own), carpet rows (raycast roof per sample, dust, `shockwave.alarm`, `npcs.scare`, glass `shatterSphere` +
  D01 'impact' at 3 points ≥ glassP 0.3, `ragdollBlast` + facades ≥ 0.6), `aerofx.crack` when the carpet line passes
  a low camera (Audio.ts → CineMix.onSonicBoom at the camera = no delay). `boompass` = `skyTraffic.adopt` a Wraith +
  `control` with T7's `kinematicStep` (0.9 a → target Mach over 3.5 s, afterburners lit, handed back after 9 km).
  Events `boomCarpet`, `aerofx.crack` (types.ts); API `ctx.features.aerofx.boom / trackSupersonic`.

- **H09 Rival fighter VANTOR** (2026-12-17, landed v658 + drums). `src/features/hero-rival/` (feature `rival`,
  postCamera order −1.2, `ctx.features.rival` = RivalApi: active / spawn / off / setHp / status).
  - **Fighter = reuse, not a refactor**: Vantor is a second `HeroController` (sweeps, smash-through, landings, autopilot)
    + a second `HeroBody` (NEW optional `lookFn` ctor arg; `vantorLook()` in Rival.ts: hairPony + swept, black top,
    silver sash = acc, crimson wraps = inner) + `RivalAura` (own H04 aura material/uniforms, no ki hair: that uniform
    is the hero's). The AI writes the controller's autopilot (`flyTo`) each step; the hero's HeroFx (`fxs`) draws his
    smashes / craters / streaks / flares. The spec's full `Fighter` refactor of HeroSystem was NOT done (too risky).
  - **`src/features/hero/foes.ts`** (NEW shared registry): `HeroFoe` {id, center, velocity, radius, hittable, hit(FoeHit),
    shotLanded}, `addFoe`, `foeOnSegment/segSphere`, `setHeroShotHandler` (foes' blasts hitting the hero), `beamClash`
    {on, point} (the hero's beam ends there). Wired in: H02 BeamsSystem (blast owner byte `bo[]` + OWNERS table, MAXB
    48 → 72, `fireFrom(from, to, col, owner, extra, speed)`, `foeStep` per blast step, beam ends on a foe unless it
    pierces / at the clash point (`beamFoe`), beam tick → foe.hit 'beam' k = 0.1 × (0.4 + c), `foeAssist` aim snap ≤ 7°
    blasts / ≤ 6° beam), H03 (CKind 'foe', `setFoe` / `nearestFoe`, acquire = foe first (cone, or ≤ 8 m), `foeBlow`
    in applyHit / hammer / rush / rushFinal; `hero combo rival`), H08 barrage (case 'foe'), hero agent `lookWords`
    ('rival' / 'vantor').
  - `Rival.ts` (RivalSystem): states landing → approach / rush / zone / beam / throw / dodge / retreat / ascend /
    knocked / defeated (`RivalAI.decide` every 0.4 s + commit timers; `firingLine` scores 10 bearings for sky planes /
    lots within 25° behind the hero every 1.5 s). Melee chain (gap 0.42 s, 4th = kick/uppercut finisher 95 m/s), H03
    hits stun him 0.55 s (no counter-punch mid-combo). Hero has no HP: `stagger` 0–100 (difficulty × table) → 100 =
    `knock` + `ctl.tumble = 1.5` + slow-mo. Forms at 60 % / 25 % (`checkForms` → ascend → `burst`: F02 + D01 + aura);
    eclipse queues `RivalThrow.startHeave`. Knock-through: smash events = D01 r 5 + debris; ≥ 150 m/s a 9000 dp hit
    4 m up the facade (D02 → D03 topple); ≥ 3 crossings he stops. Explosions / orbBlast near him = damage. Arena leash
    3 km (cooldown 8 s). Face-off camera (1.9 s hero cameraOverride) when he lands. R (hero power onHardReset) and
    `carReset` remove him. Defeat: slow-mo 0.2, −70 m/s crater fall, kneel 2.5 s, crimson blink out.
  - `RivalBeam.ts` (own BeamMesh + FlareMesh instances, H02 kifx; D01 beam capsule, ragdolls, `skyPlaneOnSegment` →
    `breakAt` middle ≥ 0.6 charge on a fuselage, ships, trees, bite every 0.25 s; `clash` end). Beam clash (H10-lite in
    Rival.stepClash): beams within 28° of opposite → point = lerp(his palms, yours, clashK), clashK drifts by
    (his charge × form − yours × √damage); the end blast hits the loser (< 0.25 him, > 0.75 you).
  - `RivalThrow.ts`: car (traffic.wake, blink to it, lift by setLinvel, lob 85 m/s, hero ≤ 5.5 m / stops = D01 4000 dp
    + medium blast), plane (blink to the tail, 0.8 s, `heroPlanes.puppet(id, {kind:'place'…})` at the hero), ship
    (`ships.grab` kinematic lift 45 m / lob 75 m/s / huge blast + damage + split + release), slab (30 × 2.4 × 12 box,
    sharedStandard, disposed geometry).
  - `Health.ts` + rival.css (bars under the top bar; `#ui-root.rival-on .hero-hud` moves the speed readout down),
    `Taunts.ts` (toasts), index.ts (spawnable 'rival' group Characters, Codex H09, god items Chaos → Hero, command
    `rival` alias `vantor`, agent state `rival`). Audio: `rival.sound` event → hero recipes with `TAPE.shift` 0.841
    (NEW in Voices.ts, multiplied in Sfx.voice), `Sfx.fightDrum` + a 16-step pattern in Audio.update while he is on
    (`RIVAL.drums` level).

- **H10 Beam struggle & finishers** (2026-12-17, landed v682+). `src/features/hero-struggle/` (feature `heroStruggle`,
  postCamera order −1.1 = after the rival, `ctx.features.heroStruggle`; HeroPower priority 40: owns FIRE / ALT / blast
  during a lock, EVERY action during a finisher).
  - `registry.ts` (plain module, no ctx): `BeamCaster` {id, kind, body, origin, dir, firing, radius, power, length,
    alive, lock(p | null, linger), color, extend, mashRate, formBonus, onLost / onWon / onMutual, finishable, cine
    {hold, place, hit}} + `addBeamCaster`, `segSegDist2`. H02 BeamsSystem registers the hero's (`clashLock(p)` = aim +
    end at p, beamDur extended; `cancel()`), Rival registers his on spawn (lock → RivalBeam.clash/clashAt + extend,
    `release(linger)`; `clashLost` = HP −250 + knock 170 m/s; `cineHold/cinePlace/cineHit`; `cine` flag skips AI +
    controller step and makes him unhittable). **C06 / Y05: register a caster** (kind 'giant'/'kaiju', mashRate 7 / 9,
    onLost = reel + roar, finishable after topple / < 20 %, a `cine` if a finisher should script the body).
  - `Clash.ts` (StruggleSystem): pair test each fixed step (hero vs any firing caster: angle > 120°, segment distance <
    (r1 + r2) × 1.6 + 4; `hero clash` = forced lock), s along hero palms → his, C = lerp + mouse steer (yaw / pitch delta
    since the lock), mash = FIRE held RISING EDGES (X01 auto-fire repeats 8/s on a hold: presses() are not taps) in the
    last 1 s + form bonus, phone MASH button (fire slot, onHold), hold-to-push (saved, god toggle), agent `hero mash N`.
    s logic on REAL time in update; locks / C in fixedUpdate. Effects: ClashBall (visuals.ts, additive boiling sphere,
    both ki colours + lightning veins), stormstrike.arc crackle, hero fxs flares, F02 pulses + BodyPush.radial +
    ragdollBlast, own H04 Cracks / Rocks / Vortex instances (scar ring), own H07 DomeMesh (mutual blast, meteor),
    holdTimeScale('heroStruggle', 0.5), camera override (wide orbit, held 1.6 s after the result). Resolve: hero win =
    surge (your beam locks on his flying body 0.7 s) + explosionEx r 40 + D01 beam r 40; loss = knock 160 m/s + tumble 2;
    tie at the cap = dome r 120. relockCd 1.5 s. Scar = craters.mark 'glass' every 14 m along the path + 'molten' under C.
  - `Overflow.ts` (3 H02 BeamMesh, slot 2 = a finisher's held beam): arcs prefer sky planes / D01 buildings in the
    "away from both" band, else random tilted down; D01 beam capsule every 0.1 s, breakAt on planes.
  - `Finishers.ts`: GAME-time scripts in the feature fixedUpdate (setPose after the hero's step), skip on real time
    (window keydown / pointerdown + FIRE / ALT edges after 1 s). Meteor (op thrown up to ≥ 110 m, blink above, hammer,
    700 m/s fall, fx.blast huge r 90 + crater molten r 40 + dome), Overdrive (beam from below, 2 km rise, sky flash),
    Skyline (6 rush blinks, kick, D01 32000 dp 'impact' at each tower of the row ≤ 6, ±28 m lateral). Letterbox = own
    DOM bars (MashHud.ts, no G15 API exists). Audio: `heroStruggle.sound` → Audio.ts block (formBurst / kiPound / zap /
    novaRelease / bigBoom + bigHit).
  - H09's H10-lite `Rival.stepClash` returns early when `ctx.features.heroStruggle` exists (fallback only).

- **C06 giant creatures** (2026-12-17, task C06). `src/features/creatures/` (feature 'creatures', slot postVehicle,
  `ctx.features.creatures` = CreaturesApi). NOT `src/features/giants/` (that is T3's W04 horizon giants: it owns the
  `giant` / `giants` commands and `features.giants`). Our command is `creature` (alias `creatures`); T3's `giantCmd`
  has a marked T8 hook that routes spawn / walk / breach / beam / stagger / list / clear and `topple <creature word |
  c<id> | dir>` (or bare `topple` while a creature is within 20 km) to us. State key `features.creatures`.
  - `Giant.ts` base: stagger (flinch > 10 in 2 s, stumble 40, topple 100, provoked = 3 hits in 20 s), kinematic
    capsules per bone (built < 2.6 km, tagged building/rock, data.creature = id, contact-force events), one D01
    destructible kind 'creature' hp ∞ (hits count only if the blast reaches a capsule; source table in `onDamage`).
    `planeImpact` within 35 m of a capsule → 40–100 by log10(energy). Contacts → ≤ 8.
  - `geo.ts`: PartBuilder (non-indexed parts + color/skinIndex/skinWeight/aGlow, merged) → Strider (19 rigid bones,
    hi ~6k / lo ~600 tris), sky whale (8-bone spine, blended weights), sea whale (rigid, instanced).
  - `material.ts`: ONE MeshStandardMaterial (vertex colours, flat) + `aGlow` emissive × uCrGlow (night ↑); beam mats.
  - `Strider.ts`: flat skeleton (bone.matrix written in ROOT space, root = T(px,0,pz)·Ry(yaw), noOriginShift; shift()
    moves everything), 2-bone leg IK, diagonal gait (pairT timers), steer probes water/city, drinks at lakes, topple =
    matrix about a ground pivot past the feet (theta), village bone (scale 0 when poured), pour queue (`pourStep`,
    ~12 steps), villagers = C01 CharacterPool handles (< 1.4 km, not on low) → C03 ragdolls on the pour.
  - `SkyWhale.ts` (ellipse loop, fall glide → lie 60 s → rise), `SeaPod.ts` (InstancedMesh per pod, whales = "bones"
    for the capsules), `Beam.ts` (LanternBeam = H10 BeamCaster 'giant:<id>', D01 beam capsule ticks), `system.ts`
    (spawner cells ABSOLUTE, places, commands, target / aim providers: `target strider` aims at the front-left shin).
  - Audio (Audio.ts block "C06 creatures"): step → subRumble + structImpact, groan → structCrack('wood'), whale blow →
    steamHiss. Topple emits W04's `giantFall` / `giantImpact` (Director + F11 creaks react for free).

- **ASK-T2 rewind hooks** (2026-12-17, T2-N05 v696 → landed v712). Playable.rewindable (IRewindable,
  src/replay/rewind/types.ts): hero = `HeroSystem.rewind` (19 floats, ABSOLUTE pos: the ring's px block is NOT shifted
  on originShift; scrub sets state/prev/curr/center, final = `ctl.place` + restore + form via `hero form F quiet`
  (H04) else setForm(f,false), input latches primed); walker = `Walker.rewindable` (17 floats; `scrubbing` = a scrub
  read < 250 ms ago → updateWorld / onBlast skip, so no hits / landings / ragdolls while posed; ragdoll-then-and-now =
  left to the world rewind, ragdoll-then-only = lying, stage 2), handed out by footPlayable (T1 file, marked hook).
  Avatar `scrubClip(t)` (walk cycle plays backwards). Fx: `rewindClock(t|null)` (uFxTime held in update) and
  `dropAfter(t)` (fires, emitters, fireLog, F01 cook-offs `born`, HeatHaze.dropAfter, uCut); Rewinder calls them
  (marked T8 hooks; duck-typed fallback kept).

- **C08 reactions & passengers** (2026-12-17, task C08, slices A/B/C landed v719 / v720 / v724). `src/features/reactions/`
  (feature 'reactions', slot fx, `ctx.features.reactions` = ReactionsApi, config `CONFIG.features.reactions` = REACT).
  - Threat registry: `npcs.addThreat(fn)` (NpcSystem; `NpcThreat` box + velocity + heading, fresh every frame, ≤ 64
    reported, nearest `threats.max` 24 tested). `dangerScan(dt)` → `scanMover(box, isCar)` (car = threat 0, unchanged
    rules; `pathHit(c, …)` takes the box). `big` (hx·hz > 3.6) = no freezing, more dives. `trySave` = the action-movie
    save (5 %, cooldown 6 s, partner ≤ 2.4 m, `Npc.saved` = extra dive metres) → event `heroicSave` (feature: slow-mo
    0.3 for 0.6 s + toast within 60 m). `npcs.debug.evasions / saves / threats`. Cover: blast within 3 r → pending kind
    8 (cower 1–2 s, flee queued after it).
  - `Threats.ts`: ONE generic source = every dynamic body ≥ 300 kg moving ≥ 6 m/s (or big kinematic) within 90 m of the
    camera (broadphase `collidersWithAabbIntersectingAabb`, 8 Hz; extents from colliders cached per handle) + the hero
    below 20 m above 60 m/s. No hooks in other lanes' movers (traffic / trucks / wreck pieces / your plane all count).
  - `BailOut.ts`: T5 hook in TrafficSystem (`traffic.carFire` event in the fire branch, `ignite(pos, r)`, `carPose(car,
    seed, out)`). Driver = C01 handle: wait 1–3 s → door (debrisBurst panel + smoke + `reactions.bail` sound) → dive →
    run 30–40 m → turn → `phoneFilm` 14 s → walk off. Blast near → C03 ragdoll (owner 'char', back up and running).
  - Cabin (`src/walk/Cabin.ts`): `eject()` → `toRagdoll` (C03, conscious) within 260 m; `spill()` after `planeBreak`
    (≤ 4 nearest each cabin tear); `screamLevel()` (descent, bank, spin from the quaternion, lurch = |gApp + g|, split
    spike); `ragdolled` counter. `Passengers.ts`: torn SKY cabins (hit, brokenJoints, ≤ 260 m) → ragdolls from each new
    cabin joint (world pos via part a's matrix), ≤ 7 per plane, ≤ 2 planes.
  - Scream bed: feature sends `reactions.scream {level, position}` at 10 Hz → Audio `cabinScream` (CrowdBed.scream =
    panic formants + vocal voices ≤ 4). Sfx `seatRocket`, `doorBurst`.
  - `Eject.ts`: seats = ONE InstancedMesh (4), canopy = jet joint `cockpit|canopy` via `breakup.breakJoints` (fallback
    hide + panel), trail = `fx.attachTrail` on a proxy, AI pilot = C01 'pilot' handle (sitPilot → flail → freefall to
    1.2 km → chute from C07's SHARED CanopyKit (`skydive.canopies`) → wave). Player: `skydive.ejectTo(pos, vel, yaw)`
    (toFoot with leave-behind) — the `planes.leftBehind` id is caught synchronously and `Pilotless.take(id)` overrides
    G03's ghost controller. Hold detection: `input.isKeyDown('KeyF')` / NEW `input.padDown('INTERACT')` (T1 hook in
    Input.ts); phone chip `reactions.eject` (long-press 500 ms, visible while the jet is damaged).
  - `Pilotless.ts`: `skyTraffic.control` ctrl: hold 10–20 s, then `steer()` (missiles/guidance) at the nearest city
    building (taller wins) / tower / crowd spot within 3 km, else the ground 1.5 km ahead → markHit + explodeTotal.
  - AI auto-eject: hit jets (hitT < 3 s) within 2.5 km of the camera, ≤ 1 per jet, ≤ 3 at once.

- **F14 dynamic music** (2026-12-17, task F14). Engine in `src/audio/music/` (owned + updated by Audio, `ctx.audio.music`
  = MusicEngine, IAudio augmentation at the bottom of MusicEngine.ts), feature `src/features/music/` (save on/lock,
  `ctx.features.music` = MusicApi facade: `stinger(kind, score)` / `beatPhase()` / `state()`, `music` command, state
  `music`, Codex F14, god items World → Music: on / mood lock / stinger).
  - Mixer: NEW bus `'music'` (BusName / BUS_NAMES, `busGain.music 0.6`) → master directly (no world lowpass, no
    pressure stage, no world reverb); `mixer.music.level` written by the engine (on/off, paused 0.5, garage 0.7, rpm
    duck −4 dB); the boom duck (−8 dB max) is derived in `Mixer.apply` from `cine.pressure`. Settings `musicVolume`
    (0.5) + Settings → Audio → Music slider (T8 hooks).
  - `MusicEngine.ts`: 16th grid 0.25 s ahead on the ctx clock; bar line = mood (4-bar lines; a lock switches at the
    next bar), level (round of the smoothed intensity), tempo, layer crossfades (`LEVEL_MIX`), chord. Signals every
    0.25 s (`signals()`): car speed, plane speed / low+fast / altitude (`synth.lift` opens the pad), hero air, homing
    (`commands.homingTarget` / `planes.ramTarget`, ETA = dist / closing speed), weapons lock, F06 level, memories of
    blast / weapon fire / hero fight, rival. Mood = lock > chaos 4 'epic' > `terrain.biomeDefAt(camera).ambience.music`
    (`BIOME_MOOD`) > ring (`ringChanged`, `RING_MOOD`).
  - Drop state machine (`updateDrop`): due = homing ETA, else `bigMoment.predictedAt` / `meteorIncoming.eta`
    (`momentDue`) → build (≤ dropBars, riser + crescendo roll + snare roll + 16th ostinato) → cut (main gain → 0 at
    due − 0.45, echo shut) → `impact()` (blast huge/nuke, planeImpact crash, planeExplosion total, meteorImpact) =
    `slam()` (drop stinger on `hits`, never cut) → resume on a fresh bar 1 after STINGER_LEN + 2 calm bars, signals
    held calm `afterHold` s. No impact within 1.5 s → `resumeFromCut`.
  - `Instruments.ts` (MusicSynth): persistent pad (3 voices × 2 saws, 1 on phones, one lowpass + LFO + vibrato), echo
    (desktop), per-note oscillators counted in `alive` (cap 24 / 12, `room(n, prio)` skips low priority first).
    Notes stop themselves; the per-note filters / gains disconnect in `onended`. `Moods.ts` = arrays, `Stingers.ts`
    (drop / hit / swell / fanfare / choir).
  - Hand-offs: CineMix.onBigMoment → `music.stinger('auto')` (swallowed when < hitScore / gap / drop armed);
    SirenSounds.onLevel 4 → `music.stinger('apocalypse')` (choir hit at +1 s) else F11's stinger; T8 hook in Y13
    `DamageCounter.milestone` → `stinger('milestone')` else Y13's fanfare; H09 rival drums off while music plays;
    B23's NeonBeat follows `beatPhase()` (its built-in kick stops while the music plays).
  - Not built (build rule): scripts/scenarios/f14.mjs, nothing heard — levels / mix are ear-less, tune live in
    ?debug `music.*` (layers, stinger, echo, attack / release).

- **Y04 UFO mothership** (2026-12-17, landed v760). `src/features/ufo/` (feature 'ufo', postVehicle, `ctx.features.ufo`
  = UfoApi {command, spawn, dismiss, live}). `system.ts` (UfoSystem: assets built in init (materials + rim/glow/beam/
  laser/shadow meshes, warmed) + hull/drone geometry on first spawn, kept for the session: spawn/dismiss only add/remove
  meshes; `ufo` command parser; state; originShift → ship.onShift), `Mothership.ts` (one ship: arrive → hover → open →
  dying → wreck; ABSOLUTE ax/az/spot/laser aim, group + beam/laser/shadow are noOriginShift and re-placed every frame;
  kinematic compound (3 hull cylinders + dome + 8 pod balls, + core ball when open), D01 pods (hp 800, owner = ship so
  its own blasts skip them; onDestroyed → podPending bit, handled next frame; handles unregistered via deadH next
  update) + core (hp ∞, own coreHp, hero ×2); laser: D01 query buildings/structures/wonders → top-3 tallest random,
  raycast hit, D01 'beam' apply every 0.1 s + 3 medium blasts; death: tilt/drift fall, split at 1/3 height = shader
  matrices uHalfA/uHalfB (no body after the split), impact = 2 huge blasts + D01 schedule r 250 + plume + shockwave +
  fuel fires + 2 fixed wreck boxes), `UfoMesh.ts` (hull = 2 half lathes + cut caps + 2 bay doors in ONE geometry;
  attributes color / aGlow (<0 = cut face × uCap) / aUfo (part, half); doors hinge at x = ±59 by uOpen), `Beam.ts`
  (beam cone + ground ring, laser, shadow decal: ShaderMaterials, −Y axis meshes, `aimMesh`), `Lift.ts` (TractorLift:
  Rapier scan 4 Hz (3 balls up the axis), traffic wake, impulses each step; traffic cars abducted by teleporting to
  y −1000 (R04 removes them below −400), your car / props spat out; people + cows via `ragdolls.vortex` /
  `animals.vortex` fields at 10 Hz, people released at the emitter (`ragdolls.nearest` → release), cows HELD inside the
  dome by a second 'hold' vortex until the split), `Drones.ts` (6 saucers, InstancedMesh with the hull material,
  kinematic balls + D01 hp 120, ram = medium blast), `BossBar.ts` (DOM), `sound.ts` (synth: arrival chord, hum, beam
  whine, laser, doors, death). Blackout = F02 `shockwave.surge` every 1.2 s; sky = `env.holdWeather('ufo','cloudy')`.
  Spawn → Wild (ufo.mothership / ufo.city), god items Chaos → UFO mothership (dismiss / pods / down), Codex Y04, chaos
  event 'ufo' (level 4), target/aim providers `ufo` / `mothership` / `core`.

- **Y05 Kaiju BRINEHORN** (2026-12-17). `src/features/kaiju/` (feature 'kaiju', postVehicle, `ctx.features.kaiju` =
  KaijuApi {command, dismiss, live, aim}). `KaijuMesh.ts` (30-bone flat skeleton `KB` / bind layout `KD` / `tailPoint`,
  built with C06's `PartBuilder` (creatures/geo.ts): hi ~10k / lo ~2k tris; material `y05-kaiju-v1` with `aGlow` 0 none,
  0.05–0.5 coral soft glow, 1 fissure pulse travelling up (bind y), 2 core, 3 eyes / mouth; uniforms `KU`), `Kaiju.ts`
  (one creature: states rise (2.5 s boil + 8 s, root y −160 → 0) / walk / stagger / fall / down; root-space pose every
  fixed step: spine + tail chains, `solveLimb` two-bone IK + `limbQ` basis (bind limbs along −Y, front +Z; knees pole
  front, elbows away); biped gait (one foot at a time, ahead = v·(swing + stance/2)); footstep / stomp fx; actions roar /
  stomp / tail / grab / breath / swat / catch (state machine `stepAction`, beats via `cross(t)`); D01: body box (hp ∞,
  noTarget) + core sphere (noTarget false → X01 targets the core) + 2 horns (hp 1500); hits of ONE apply (same `seq`)
  are merged in `flushHits` (core ×3, never twice); topple = matrix about a ground pivot 24 m along the fall dir like the
  Strider; 16 kinematic capsules tagged building/rock, data.kaiju), `Breath.ts` (Tide Breath beam: H10 caster id
  'kaiju', ray trace skipping own capsules, water cut-off → steam), `sound.ts` (synth roar / breath), `system.ts` (water
  scan `findWater` (rings on a 200 m grid, prefers 40–110 m deep), `kaiju` command parser, boss bar = Y04's `BossBar`,
  state), `index.ts` (events `kaiju` / `kaijuStep` / `kaiju.down`, spawnables kaiju.sea / kaiju.here, god items Chaos →
  Kaiju, Codex Y05, target / aim providers `kaiju`, chaos event 'kaiju'). Audio.ts: `kaijuStep` → subRumble +
  structImpact. `kaiju grab me` from > 90 m queues the grab and strides over (fast gait) first.
- **T8-N01 Atlas form** (2026-12-17). `src/features/hero-atlas/` (feature `heroAtlas`, postCamera order −1.55,
  `ctx.features.heroAtlas` = AtlasSystem) = a HeroPower of priority **25** (above H04's 20: while giant it claims fire /
  blast / grab / slam / blink / burst / form keys; growing / shrinking swallows everything). While grown the hero is
  `external('heroAtlas')`: `AtlasSystem.locomote` is the giant controller (walk 9 / run 25, hop v 21 g 5.5 = 40 m, Space
  held 0.6 s in the air = fly ≤ 120, Q = stomp hop / dive) writing `setPose` + `ctl.bodyYaw` every step; `quake()` = the
  footstep / stomp recipe (D01, D04 crater unless `groundHeightNear` finds a deck, F02, traffic.blast, ragdollBlast,
  water splash + rings, event `heroAtlas {kind}` → Audio.ts sounds). Camera = one HeroCameraFn (grow crane 6 → 380 m,
  giant chase 220/90 with ground clamp + one pull-in ray, worm's eye on C via NEW `HeroSystem.camCycleFirst`, the
  suplex side shot from `Wrestle.shot`), re-installed whenever the slot is free (`hero.cameraBusy`).
  - `Grab.ts` (ship via `ships.grab` hold, sky plane via `skyTraffic.control(noop)`, car via `melee.nearestCar` + traffic
    wake, people = 5 fresh C03 bodies `ragdolls.launch` pinned in the palm), `Wrestle.ts` (closing → lock (tug, random-walk
    push-back, the pair slides) → suplex = Kaiju `carry(M)` rigid arc 125° about a pivot 40 m up → slam → recover =
    slerp/lerp of the decomposed slam matrix to a pure translation `delta`, then `relocate(delta)`), `Gale.ts` (3 bands
    rotated per 0.1 s tick: `npcs.ragdollBeam`, `ragdolls.alongSegment`, scare, ONE ball query ≤ 40 bodies, NEW
    `FarPlumes.push`, glass, `fx.extinguish`), `visuals.ts` (light column + shoulder wisps, 1 draw each), Cracks / Rocks
    reused from H04 (own instances).
  - Seams added: HeroBody `scaleK / gaitClip / gaitRate / strikeK`; IHero `setScale / scale`; HeroSystem `hideTouch`
    (r5 DOWN hides for GALE), `cameraBusy`, `camCycleFirst`; HeroHud `cardOverride`; H04 Radial `addRadialPetal`;
    H02 `widthK`; Kaiju `grip / grappled / stagger(sec) (dazeT) / stunned / carry(M) / relocate / groundY`; KaijuApi
    `creature / spawnAt`; FarPlumes `push`; hero agent QUEUED + 'atlas'.
  - Keys: X01's hive-mind weapon registers Digit5 / Numpad5 in EVERY mode (gated by `when` = armed, but the clash check
    ignores `when`) → `heroAtlas.toggle` is registered on **H**, and Digit5 / Numpad5 are read raw in uiUpdate unless the
    hive weapon ('hive') is in hand. One smoke run (2026-12-17): boots, 0 page errors, no Atlas registry errors.

- **T8-N04 Groundbreaker** (2026-12-17, landed v983 + polish). `src/features/hero-ground/` (feature `heroGround`, postCamera
  order −1.45, `ctx.features.heroGround` = GroundSystem) = a HeroPower of priority **30** (above Atlas's 25; claims only while
  aiming (pad chord) / lifting / holding / surfing / settling). ALL stepping in the FEATURE fixedUpdate (after the hero's step).
  - Input: `heroGround.lift` = **KeyT** hold, hero mode (Digit7 is god-portals' in 'all' modes; T is free in hero mode). Pad =
    raw chord in uiUpdate: `padDown('DOWN') && padDown('SPECIAL3')`, release D-pad ↑ = lift; `formNext` / `orb` swallowed while
    pad-aiming + 0.6 s (`padUntil`). Phone: r5 SLAB (priority 4 < Atlas GALE 5 > core DOWN; visible ≤ 30 m AGL), r5 DROP
    while held, context SURF / RAM, r3 grabLabel SLAM, H04 radial petal 'slab' (auto-aim 2 s). Space/RT TAP (< 0.25 s) while
    holding = surf; held = fly up as usual. Hold: fire press/repeat → charge, release → throw; alt → shatter; slam/grab → slam;
    interact → drop. Surf: slam/grab → ram, interact → hop off (slab becomes thrown).
  - `SlabMesh.ts`: SlabSampler (polar grid 24×48 / phones 16×32, ring by ring through `ctx.tasks` during the 0.45 s dive,
    flushed at the punch), `buildSlabGeometry` (top from groundHeightAt/surfaceAt + biome tint, soil wall, jagged underside
    with strata, fbm3 on ABSOLUTE coords; buildings appended after `slabIdx` as contiguous vertex ranges → `hideBuilding`
    collapses a range = break-off without rebuild), `treeGeometry` (shared, instanced per slab). Winding checked (FrontSide).
  - `Slab.ts`: one kinematic body (cylinder top + 180°-X cone + a cuboid per building), member G.PROP (hero sweeps ignore
    it), filter incl. PARKED while held, WITHOUT PARKED once dynamic (riding kinematic cars would shove it). Mass capped
    4e6 via density. `moveTo` (kinematic, v/w derived), `readBody` (dynamic), `shatter(dir|null)` → D01 DebrisPool boulders
    (wedge/box, dirt top / strata colours; deviation: no InstancedPool+bury, the debris pool does that job) + facade-debris
    floors for buildings, `toPlateau` → `colliders.addStatic` trimesh (slab surface only) + building boxes, ABS pose in the
    build closure. Event `heroGround.event {kind, position, r}`.
  - `Riders.ts`: cars = parkedCar colliders in 0.9 r (traffic.wake first) set KinematicPositionBased, slab-local pose SoA;
    people = `npcs.peopleNear` → personRemove → C01 handles (cower / flail at rim / phoneFilm 10 %) + a few bystanders.
    Slip ∝ tilt above 0.32 rad + centrifugal ω²d; `rimDrop` during the rise; `flee` while surfing; `settle` keeps people on
    the plateau (handles live until the plateau goes).
  - `Pit.ts`: open terrain = D04 `craters.add({kind 'dirt', cut: true, depth 0.45 r})`; flat zones (lots found / city /
    airport bounds) = D04 rim + our dark jagged disc (shared MeshBasic vc, polygonOffset) + 2–4 pipe sprays (fx.spraySheet
    8 Hz, 20 s) + gas fuelFire 15 s; F10 dust plume. ≤ 6 discs.
  - Lots: T8 hook in T6's `CityDamage.takeLot(set, id)` (hide + collider off + silent kill + `ruined` without rubble → D01
    restore brings it back through restoreLot). Rim-cut lots → `cityDamage.collapse` (≤ 4).
  - Lift timeline (game s): dive 0.45 (hero external, setPose lerp to the rim, 'hammer' strike) → punch (gather, build,
    pit, Cracks from H04, D01 props ring skipping buildings/vehicles, F02 small, tear sound, holdTimeScale 0.35 for 0.8 s real,
    music stinger) → heave 0.8 → hang 0.4 → rise 1.2 (slab to over his hands; hero flies in under it after u 0.45) → hold
    (hero camera set to 'far', restored after). Lift camera = HeroCameraFn (low wide, from the current camera side).
  - Hold: 3 Hz spring damped on (hero v − slab v), tilt from the hero's acceleration, `hero.limit(160)`. Throw: lob to the
    crosshair (hero.aimNow; too close = camera dir), speed 70 / Atlas 140 × charge ± 30 % × damageScale^¼, discus (Y spin)
    or tumble (charge ≥ 0.5). Thrown impact = speed drop > 40 % / analytic floor (tilted reach) / water → D01 impact r×1.4,
    fx.blast (damage false), crater 0.6 r, plume, waterImpact on lakes, slow-mo dip, boulders. Cap 3 / phone 1.
  - Surf: kinematic flying-carpet (22–55, boost 70, bank 35°, altitude hold ≥ apex + 4 m), 3 own `castRay` rays at the
    rim + terrain under the leading rim → crash (hero.knock up). Not while Atlas is giant (both would write setPose).
  - Audio: `src/audio/cine/GroundSounds.ts` = `IAudio.cineGround` (tear / whoosh / crunch + held groan bed), Sfx recipes
    `groundTear / slabWhoosh / slabCrunch`. Fx: NEW `fx.dirtFall(pos, vel, n, size, hex)` (IFx augmentation in fxApi.ts).
  - Commands `hero slab …` / `slab …` (QUEUED in hero/agent.ts: waits for a teleport); words during a lift are queued.
  - Follow-ups (not built, build rule: nothing seen on screen): props aren't copied onto the slab (D01 breaks them instead);
    no pit widening by boulders; no parachutes for jumpers (C07); tune live in ?debug `heroGround.*` (if the slab sits
    inside the hero's hands, raise the hold offset in `holdTarget`; if trees float, topAt is a nearest-sample).

- **T8-N06 Exodus** (2026-12-17, landed v878 / v883 / +). `src/features/exodus/` (feature 'exodus', slot preVehicle,
  `ctx.features.exodus` = {phase, evacuate, jam, threat, allClear}; config `CONFIG.features.exodus` = EX).
  - EVERYTHING in ROOT space: `ExodusSystem.root` is a top-level group moved by the origin shift; rootSpace = LOCAL −
    root.position (walkers, jam records, flow field, doors, threat, buses, roofs): no originShift handler anywhere.
    Bodies are LOCAL (Jam converts with `root.parent.position`). Sound positions converted at call time.
  - `Walkers.ts`: OWN GPU walkers (not C04's): ONE Mesh + InstancedBufferGeometry (80-tri box person, aPart/aTone),
    p(t) = p0 + v·(t − t0) in the vertex shader (MeshLambert onBeforeCompile 'exodus-walkers-v1'), modes move / look
    / film (phone glow → bloom) / wave / dive; CPU ring re-steers every `refreshS` via `WalkerSteer.steer` (one
    contiguous dirty range per frame). Roles WK: flee (flow field) → at an exit becomes a jam walker (lane gap, walks
    out along the line), roof (on abandoned car roofs / building roofs), board (bus), back (all clear), last, dive.
  - `FlowField.ts`: grid (8 m / phones 12), cost streets 0.7, lots 40, deep water 250, threat penalty; indexed-heap
    Dijkstra from exit cells on ctx.tasks (owner 'exodus'), dir Uint8 (8 = exit). Double buffer = `building` → `field`.
  - `Jam.ts`: records SoA (base matrix ROOT space, paint packed 24-bit, flags JF hazard/wreck/door/roof/still, phase,
    t0 = creep start (−1 none), sFront), spatial hash 16 m (stale entries filtered by state/stamp). Draws: 6 near types
    (traffic's `prepareKinds` geometries via wrapper geometries + `iJam`), 2 far silhouettes, doors, roof props,
    6 live (promoted) meshes, + buses (Exodus). Material 'exodus-jam-v1' (paint from iJam.x, brake/hazard/alarm
    emissive, GPU creep `jamCS`, unwind) + depth twin. CPU `creepOf` mirrors the shader (keep them in sync!).
    Promote = Rapier cuboid (G.PARKED, tag parkedCar, mass by kind), physicsBudget.track priority 1, onFreeze /
    onRemove → demote (back to a static record at the body pose, wreck tint if hard hit / tipped). No graveyard: a
    demoted wreck re-promotes when touched again. Chain promotions token bucket `chainPerS`, fx tokens 8/s.
  - `Exodus.ts`: zones (city bounds / `towns.known(1)` circle / here), exits = graph edges crossing the zone edge
    (city + highways graph, biggest first, 120 m apart), routes outward via an endpoint hash (16 m cells, LOCAL,
    rebuilt when graphs / origin change), jam budget 55 % main exit (contraflow first 600 m, outbound lanes beyond),
    doors from lots (seeded by lot id) or road sides for towns, sirens on the busiest nodes, buses (BFS on the city
    graph to an exit node, wait with hazards, board walkers within 30 m), rooftops (tallest lots, heli via
    `registry.spawnable('heli.atlas')` how 'sky'), threats (chaosEvent ids in THREAT_R, meteorIncoming big+, loose
    spec events if they ever exist, `exodus threat`), last stand (≤ 300 walkers stand + film, npcs.film, director
    request, phone banner), all clear, R04 density 'off' while jam lines exist (restored), police roadblock + dispatch.
    `AlertBanner` (DOM, class keep) = your phone's EMERGENCY ALERT.
  - Audio: `src/audio/cine/ExodusSounds.ts` = `IAudio.cineExodus` (horn / far horn / alarm / chirp queue d/343,
    panic bed via CrowdBed.panic callback), SirenSounds `exodusRaid(points|null)` (towers on our poles, nearest free
    pole) + `alert()` (alert tone).
  - DEVIATIONS: walkers are our own GPU people (no uFlow in C04's material); wrecks demote into the jam instead of
    the Z05 graveyard; R04 traffic is paused globally (no closeRoad seam). Nothing seen on screen (build rule): tune
    live in ?debug `exodus.*`.
  - **N06-b polish** (2026-12-17): `Proxies.ts` = K nearest walkers (24 / phone 8 / low 12, ≤ `proxyDist` 55 m,
    scan 4 Hz, hysteresis ×1.15) bound to C01 pool handles (lazy, look per walker seed via setLook); the GPU walker
    hides through **iC.w = 1** (`Walkers.setProxy`, spawn resets it; program key 'exodus-walkers-v2'); slot reuse is
    caught by comparing the walker seed (B.w). `Papers.ts` = ONE InstancedMesh (140 / 48 sheets, 4 tris, Lambert
    DoubleSide + instanceColor) in a 48 m ring round the camera, active once phase 'exodus' + 8 s (and 25 s into
    'clear') with the camera < 160 m above ground inside the zone; env.wind (min 3.5 m/s) + gusts, rest/skitter/
    lift/flutter, player wake, `papers.blast` from onHit. Live threats: `Threat.track` 'kaiju' (features.kaiju.aim) /
    'ufo' (the live `ufo` event position) / 'tornado' (positionOf(id), else nearest from status()); events `kaiju`
    rise, `ufo` arrive, `tornado` spawn now auto-evacuate too (chaosEvent ids also set track); `trackThreat` every
    `EX.trackS` (2 s) → field rebuild past rebuildMove; steer adds a bolt-away push within r·0.45 + rebuildMove.
    F14: `MusicEngine.holdNote(owner, on)` (holds Set → `syncHush`: main gain → 0, grid silent,
    `MusicSynth.holdString` = 2 saws + sub sine straight into the music bus + echo, swell 10 s); slam() clears every
    hold; resumeFromCut / the post-slam ramp respect the hush. Exodus holds from runLastStand until eta 0 (+20 frames)
    / lastStandUntil / clear / reset. Command `music hold on|off`, state `music.hush`.

- **ASK-T2 Gulliver: the size ray on people** (2026-12-17). `src/features/gulliver/` (feature 'gulliver', preVehicle,
  `ctx.features.gulliver`): registers god-size scalable 'walkers' (T2's own 'people' in god-size builtins = other C03 ragdolls via ragdolls.rescale; our pick only takes walking NPCs or ones we already hold). People have no bodies, so T2's registry got an
  optional `pick(o, d, maxDist)` (T8 hook in `Size.aim()`: asked before sky planes / the Rapier hit; `capture()` now
  refuses 'npc' tags only when no owner matched) → `npcs.personRay` → a PROXY kinematic capsule per person (tag 'npc'
  flesh, groups PROP: ghost (filter 0) until abs scale ≥ `solidAt` 1.8 and upright → solid vs everything but WORLD;
  follows feet + 0.875 s upright / pelvis down; GC 4 s after back at its first scale). NpcSystem API: `personScale /
  setPersonScale / personFeet / personYaw / personRemove` (+ `Npc.giant` = ray multiplier: ≥ 2.5 skips car contact,
  ragdollHit dominoes and C08 threat reactions; ≠ 1: no recycling < 2 km / no density drop, steer speed × giant^0.6,
  LOD by dist / giant). Bare C03 bodies: `ragdolls.rescale` (fails when frozen → the ray drops it).
  Stomps (abs s ≥ 3 NPC giants, `walker.sizeScale` ≥ 3 for you): stride 0.72 s → dust, `StompSound` (sub thump +
  crunch, d/343 delay, 6/s bucket), shake (walker.shake on foot else cameraRig.blastShake), `ragdollHit` around the
  sole, ≥ 4: D01 'crush' (dmgK·s², pushK·s²). Giant walkers = C08 threats (`npcs.addThreat`, speed reported ≥ 6 m/s).
  Walker `setScale(s)` / `sizeScale` / `giantLanded` (world modes only; cabin ×1): avatar matrix × s, speed × s^0.75,
  clip rate / s (feet planted), jump × √s, knee ray 0.5 s, step-up 0.6 s, camera × s, near × clamp(s, .25, 4),
  ragdoll launch at its scale, giants ≥ 2.5 land on their feet (any landing > 4 m/s → stomp), no run-over, small
  blasts ignored. footPlayable (T1) marked hook: `setScale` → walker. Command `gulliver`, state, Codex.
  Follow-ups: no proxy for giant-YOU (the aim ray / roof ray would hit it: needs an exclude); C01 CharacterPool actors
  and static crowd members are not pickable (personRay covers NPCs + C03 only); far giants still LOD to boxes at
  lod1/2 × giant.

- **T8-N09 Thousand-Way** (2026-12-17). `src/features/skyrecord/` (feature 'skyrecord', slot postVehicle; the system IS
  `ctx.features.skyrecord` (Game overwrites ctx.features[name] with the returned system: put API methods on the class);
  config `CONFIG.features.skyrecord` = SR).
  - `SkyRecord.ts`: jumpers = SoA (LOCAL FEET positions; lying bodies pivot about the hip via C07 bodyMatrix), states
    Aboard / Free / Docked / Tumble / Ragdoll / Track / Canopy / Wrapped / Landed / Gone. Centre = a virtual belly-flyer
    exited at t0 (v = B tanh(g t / B)), turns 4°/s; Free = critically damped horizontal (stiff, track cap, exit decel
    max(accel, rel/exitTau)) + vertical rate matching (dive ≤ 80); dock < 1.3 m & < 2.5 m/s. Ships' sectors → each ship
    builds its own arm (jumper index = ship-contiguous, radius order = exit order). Links = CSR graph (shapes.ts
    buildLinks); hits break links, BFS ripple queue (FIFO, 0.12 s/hop), ≥ 2 broken = track + pull early. Hitters = player
    (handoff, rel speed > 14) + sky planes near (not our ships unless down); wake = Trails.wake (shader swirl).
    Phases inbound → exit → build → complete (photo) → second (+8 s) → breakoff (1.5 km or broken + 6 s) → canopy → done →
    end. Canopy glide SoA (homing spiral to the drop zone), wraps via 12 m grid, cut-away at 300 m (loose canopies =
    32 ring slots), landing: 1 ray per jumper < 90 m AGL (≤ 4 / frame) = roofs + car roofs (ride the body 25 s), water
    (isDeepWater: swim + splash). Player join = skydive.ejectTo at the ramp + `skydive.docked` held to the ramp until its
    turn; DOCK = skydive.dockHook (F through C07 interact) / context button.
  - `Jumpers.ts` (3 LOD InstancedMeshes hero/mid/stick on the shared C01 skin, same npc material keys = no compile),
    `Trails.ts` (ONE ribbon mesh: per-segment 4 verts, tip segment reads a head DataTexture (row 0 pos+state, row 1
    colour); flares/LEDs = ONE Points mesh on the same texture), `Canopies.ts` (compacted 2-LOD instancing: C07 geometry
    near < 260 m, 72-tri low-poly far, per-frame colours; lines for the nearest 24), `Ships.ts` (skyTraffic.adopt +
    control(kinematicStep), ramp door child of the visual), `Photo.ts` (engine.render wrapper: copyFramebufferToTexture
    once → ortho overlay card, holdTimeScale 0 for holdS), `shapes.ts` (snowflake / mandala / heart / star / ring /
    word with an original 5×7 A–Z0–9 font).
  - Seams: C07 `skydive.docked` / `dockHook` (Skydive.ts fall + camera ×4.5 + interact), `buildCanopyGeometry` /
    `makeCanopyMaterial` exported from skydive/Canopy.ts. Audio `cineSkyRecord` (SkyRecordSounds + Sfx `skyHeld` /
    `skyRecordFx`).
  - Not seen on screen (build rule): tune live in ?debug `skyrecord.*`. If the ramp door sits wrong, Ships.addDoor /
    ramp offsets; if docked bodies face outward, flip the docked yaw (atan2(-rx, -rz)). DEVIATIONS: no hand-IK grips for
    the 24 nearest (all instanced), no C08 seat ride (car roofs follow the body), no H05 carry, no photo gallery (G15
    has none).

- **T8-N08 Maelstrom** (2026-12-17, landed v1028+). `src/features/hero-vortex/` (feature `heroVortex`, postCamera order −1.42,
  `ctx.features.heroVortex` = VortexSystem; config `CONFIG.features.heroVortex` = VX) = a HeroPower of priority **28** (claims
  fire / alt / blast / burst / interact / blink / slam… only while a vortex lives; forms pass through; swallows blink /
  formNext / orb while the pad chord D-pad ↑ + → is down + 0.6 s). Phases idle → spinup (2.6 s) → alive → tip (0.4 s) →
  spear → wind (1.5 s); a tap < 0.3 s with nothing caught = dust devil (size 0.22, no capture, hero released).
  - `VortexSystem.ts`: base (LOCAL ground / water point of the axis) walks with WASD relative to the look (8 / boost 16,
    accel 10), Space / Ctrl move him in the eye (eyeH 0.15..0.8 H). Hero = `external` + `setPose` + `bodyFrame(identity,
    yaw)` (spins during the spin-up). Atlas giant: NO external, the base follows his feet (Atlas keeps walking + its camera).
    FIRE / ALT = edges of `weapon.fire` / `weapon.alt` read in uiUpdate (onAction just swallows them). Camera = HeroCameraFn
    (wide orbit D = 2.4 r + 35 on the look; spear chase; the eye = shoulder looking up 70°), installed only when `h.cam.override`
    isn't someone else's (re-checked every frame; never for taps / devils). A teleport (hero moved > max(80, 0.6 H) from
    our last pose) = drop. Eye = idle 2 s (no move / look / fire / alt) or the command: holdTimeScale 0.35, setCinematic,
    `cineMix.muffle(0.45, 400, 9)` refreshed 4×/s, exit = `muffle(0.05, 8000, 0)` (the slam) + whoosh.
  - `Capture.ts`: SoA ≤ 96 slots (kind body / person / plane, Float64 handles). Ball query rotating base / 0.35 H / 0.7 H
    every 0.1 s (after `physicsBudget.thawNear`), traffic.wake for kinematic hits, props.topple for fixed props; bodies →
    KinematicPositionBased (wakeUp if the budget slept them), people = peopleNear → personRemove → `ragdolls.launch` +
    `pin` every step (+ `ragdolls.flying` bodies within reach), sky planes = `skyTraffic.control(id, planeCtrl)` (velocity to
    the slot, bank 60°). Orbit frame (base, axis, U, V) is shared by upright and Spear (axis = −dir). Top / cap = fountain
    (tangential 32 m/s). Releases: burst / drop / throwAlong / clear (planes markHit).
  - `Wall.ts` (CityDamage.forEachSection → D01 impact at 3 heights + glass shatterAt + shardBurst along the spin, linger
    3 s on towers > 25 m → `cd.collapse`, terrain.blastTrees 2 Hz, craters.mark 'dirt' every 10 m), `Whirlpool.ts` (annulus
    mesh, waterRing every 2 s, ships via `ships.grab` kinematic round the rim → `ships.damage` ×3 + release down),
    `Funnel.ts` (1 draw, 2 shells, aU attribute so every pattern is 2π-periodic: no seam), `Eye.ts` (disc + god-ray cone).
  - Audio `src/audio/cine/VortexSounds.ts` = `IAudio.cineVortex` (roar bed 3 bands through our own low-pass, clatter,
    spinUp / burst / drop / spear). Commands `hero vortex …` (QUEUED in hero/agent.ts) + `vortex` / `maelstrom`. Phone r4
    VORTEX only while he is slow (< 8 m/s) so BLINK keeps r4 in flight (deviation from the spec's always-on r4).
  - DEVIATIONS: pad Spear / Burst = RB / LB (the weapon FIRE / ALT), RT / LT raise / lower (the spec said RT / LT); no
    explicit Z05 `track` priority 2 (default priorities kept: 2 would make cars sleep first); towers collapse through
    `cityDamage.collapse` (D03 picks the lean, not the spin direction); no aura-ring mesh (the funnel grows from 15 %).
    Not seen on screen (build rule): tune in ?debug `heroVortex.*`.

- **T8-N12 Clash** (2026-12-17; one smoke run: boots, no GLSL / page errors). `src/features/clash/` (feature 'clash',
  slot postVehicle, `ctx.features.clash` = ClashApi; config `CONFIG.features.clash` = CLASH). Command `clash` (aliases
  battle / armies), spawnables `clash.battle|small|huge|dusk|robots|toys|bones|snow` (group People), god World ▸ Clash,
  chip ⚔ CLASH a · b (tap = front cam, hold = charge), places `clash.front|iron|ember|hill|sky` (registerPlace provider,
  only while a battle lives), target provider `clash`.
  - `Field.ts`: frame (centre, axis a = Iron → Ember, lateral p = (−az, ax); u/v coords), flattest-window search (4 rings
    × 8 dirs, 9 × 5 ground samples of the rotated rect), LAZY 8 m height grid (NaN = not sampled), 4 m melee grid
    (`head` + Army.next/cell) over the field AABB + 420 m margin. The axis is perpendicular to the view (p points back
    at the player: v > 0 = your side of the lines).
  - `Army.ts`: one SoA for both sides, allocated contiguously per block at deploy (no free list). Blocks (26 at any size:
    4 spear + 4 shield + 3 archer lines + 2 cavalry wedges per side): anchor = FRONT-centre, facing, slot su (lateral) /
    sv (depth behind the front). ST form/fight/fallen/fly/flee/cheer/hunt/down/shoot; `up[side]` = standing count
    (leave() on fall / fly / kill). Bodies FIFO (bodiesKeep 2000 / phones 300) → the oldest fade.
  - `Render.ts`: the tide renderer re-cut (own shaders 'clash-far-v1' / 'clash-near-v1'): iC.y = side + 2·unit + seed;
    uniforms uBang (per side, the shield-bang arm), uTheme (0 legion 1 robots 2 toys 3 bones 4 snow), uTruce (mixed
    shields). Far quad width / height by unit (cavalry 2.9 × 3.05 with a horse cut in the fragment, flipped by run dir).
    Near = 20-box soldier (parts 0..13: shield 6, weapon 7 (spear / sword ×0.34 / bow ×0.5 in the LEFT hand), helmet+crest
    8, horse 9–13 only for mounted).
  - `ClashSystem.ts`: 10 Hz steps (phaseStep → blocksStep → agentsStep → gridBuild → meleeStep), per frame playerStep,
    arrows, siege, banners, beat (music beatPhase or own 96 / 132 bpm), render, audio feed. Phases standoff → charge →
    (truce) → champion / over. Camera override owner 'clash' (standoff dolly → crane → side tracking to contact + 4 s;
    'front' = 7 s from the chip). First contact: slowMo(0.3, 2.2) + director (if our cam is off) + music 'hit'.
  - `Melee.ts` (pairs, exchanges, cavalry trample at > 6 m/s, the contact ripple per block), `Player.ts` (sweep like the
    tide plough, jet wake lane, D01 `damage.hit` + legacy `explosion` (deduped) → radial / beam / bullet, F02
    `shockwave.spawned` → knock-down ring; C03 via `ragdolls.launch` with 6 soldier looks per side), `Truce.ts`
    (back 6 s → crescent (mixed blocks, cavalry at the tips, R 150) → bang 4.5 s → charge; champion = out of the far
    side + nobody within 90 m, or 300 kills since the truce).
  - `Arrows.ts`: 1 draw, closed-form GPU flight (iP x0 y0 z0 t0 · iV v + flag (1 flying / 3 stuck) · iL tLand + side +
    2·burn), CPU = landing (onLand: nearest foe within 0.9 m falls by arrowKill, shields up ×0.35) + you (stick to the
    body in its frame / deflect / ping / jet wake scatter). The hedgehog = the last `stuckMax` slots, rewritten per frame.
  - `Siege.ts`: 4 InstancedMeshes (frames, arms, towers, boulders; geometry per theme, built per battle), fixed cuboid
    colliders + D01 `register` (catapult hp 70, tower 160): tower ignites < 70 % (plume + attachFire on a scene
    anchor riding the top), falls on its front hinge (2.4 s) → D01 'crush' ×3; catapult wreck = 3 cook-off blasts.
    Boulders: Rapier balls (CCD), ribbon trail, impact = `fx.blast` small (D01 inside → Player.onDamage flings).
  - `Banners.ts`: 1 draw, side in instanceColor.r, cloth wave in the vertex shader, emblem in the fragment, uTruce split.
  - Audio: `src/audio/cine/ClashSounds.ts` = `IAudio.cineClash` (bed, clang bucket, bang, horn, volley, rain, ping,
    catapult, impact, bounce, champion). Music: mood `war` (kit 'war': taiko + timpani) in Moods.ts + MusicEngine
    `sceneMood(owner, mood|null, level?)` (below the user lock, above biome / chaos).
  - `Hands.ts` (slice 2): ≤ 16 (phones 6, low 8) C01 pool handles for the nearest FOOT soldiers within 26 m (fight →
    jab / hook / kick / uppercut / roundhouse restarted every 0.45–0.95 s, cheer, guard while standing), box soldier hidden
    via `ClashRender.skip`, placed at `ClashRender.posOf` (same extrapolation as the GPU), side looks from S.looks.
    Also slice 2: dust puffs behind running blocks (≤ 600 m from the camera), spectators film the first contact
    (`npcs.film`), 15 kills during the standoff start the charge, truce cam (5.5 s high over-the-shoulder shot as both
    armies turn; not in a fast plane), catapult range 750 m (flight ≤ 7.5 s), a jet both pings (≤ 6 m) and scatters
    (≤ 28 m) arrows.
  - DEVIATIONS: no Z06 ember particles (fx.sparks instead), no battering ram
    (no wall prefab), toys / snow skip the F01 blast (dust / powder + radial knock). Nothing seen on screen (build rule):
    tune live in ?debug `clash.*`.

- **T8-N11 Bassquake** (2026-12-17; no smoke run). `src/features/bassquake/` (feature 'bassquake', slot postVehicle; the
  system IS `ctx.features.bassquake` = BassquakeApi; config `CONFIG.features.bassquake` = BQ). Command `bassquake`
  (aliases rave / megafestival; plain `festival` is T8-N05's), spawnables `festival.bassquake|bassquakeNight|bassquake11`
  (People), god World ▸ Bassquake, chip 🔊 BASSQUAKE n (tap crane cam, hold drop), places `bassquake.gate|pit|stage|decks|sky`,
  target provider `bassquake`.
  - `Site.ts`: ONE root group (scene child: the origin shifts it; NOTHING in the festival needs an originShift handler):
    site frame x lateral, z toward the stage (stage front z 110, barrier 94, crowd 91..−158, gate −178), y from the window
    mean. Flattest-window search (4 rings × 10). Lazy 8 m height grid (`ground()` ×0.85 levelled). Static merged mesh
    (vc.flat) + InstancedMeshes truss / towers (6 hanging + 2 delay, pivot = hang point) / fences / trucks / tanks + booth
    + flags/banner (canvas). `Piece` = rest matrix + live fall state, `writePiece` rotates about the pivot. Colliders:
    deck + 3 ramps (wings + a centre runway) via `colliders.addStaticLocal`, built from the root's CURRENT pose.
  - `Crowd.ts` + `CrowdRender.ts`: tide renderer re-cut (programs 'bq-far-v1' / 'bq-near-v1'), meshes are children of
    the root (site-frame agents). GPU dance: `uBeat` (Set.vbeat) + `uEnergy` + `uHands` + `uNight` (phone light emissive);
    styles jumper / swayer / filmer by seed. CPU states home/flee/ret/fly/lie/surf/pit/gone (10 Hz), 4 m grid (10 Hz),
    `sweep()` (parting + hits), `radial()`, `frontRows()`, `openPit()`, surfers, `countAt()`. Ragdolled = gone 25–35 s then
    back home. The drone pass turns the billboards to the drone (`Screen.onPass` → `feedPass`).
  - `Set.ts`: real-time clock, bars COMMITTED 0.3 s ahead (sound look-ahead 0.25 s reads `phaseAt`); groove 16 → build 16
    (last beat silent) → drop 8; `dropNow` (build's last 2 bars), `buildNow`, `stopBars` (scratched stop).
  - `Drop.ts`: volume tiers (1–5 / 6–9 F02 medium no damage / 10–11 F02 huge + D01 impact per tower skipping the stage
    owner + glass 400 m + alarm ring via `shockwave.alarm` events + front rows + slowMo + flash). `Show.ts`: beams / lasers
    (ShaderMaterial instanced additive), dust ring, kit particles (flames glow pool, CO2 BILLOW/STEAM, confetti CHIP/LEAF).
  - `Screen.ts`: 12×6 tiles (InstancedMesh + iTile), RT 256×112 HalfFloat at 10 Hz (shadow autoUpdate off, tiles hidden),
    framings player / incoming (camera behind the wall) / moment / crowd (kiss cam); phones + low = visualiser.
  - `Wreck.ts`: D01 targets (stage owner {bassquake:'stage'} vs field owner): towers (pendulum swing, chains snap, fall,
    crush), truss legs (half the arch falls), tanks (D01 `explodes` = chain cook-off), booth (DJ ragdoll), LED wall
    (hp ∞, hits knock tiles), trucks (tip + fire), fences. Kinematic falls, no bodies.
  - `Extras.ts`: `Intruders` (5 Hz Rapier cuboid scan, ≤ 24 heavy dynamic bodies sweep the crowd), `StageDive` (Walker
    carrier: off the stage over the pit / a jump in the pack = on the hands, bobbing on the beat).
  - Decks: F through hooks in footPlayable (T1, marked) + HeroSystem.interact → `boardFrom`; at the decks
    `game.blockInput('bassquake')` and RAW reads (isKeyDown 1-4 [ ] F Esc, padDown SPECIAL1-3 UP DOWN INTERACT, window
    wheel), phone r1..r5 (visible only at the decks). DJ = C01 actor 'dance'.
  - Audio: `src/audio/cine/BassquakeSounds.ts` = `IAudio.cineBassquake` (own 128 BPM sequencer, 8 panned channels, roar,
    scratch, squeal, one-shots). F14: `MusicEngine.duck(owner, k)` (cached min) ducks the soundtrack within 1.5 km.
  - DEVIATIONS: deck keys are raw reads under blockInput, not registerAction (1–4 / [ ] are taken by hero forms /
    weapons); truss falls are ours (no ctx.collapse); trucks tip as an animation (no ctx.props bodies).
  - **T8-N11-b** (2026-12-17): F14 mood **'festival'** (Moods.ts, kit 'house' in MusicEngine perc/drums, bass plucked
    like synth): `sceneMood('bassquake', 'festival', 1|2|3 by groove/build/drop)` within `BQ.moodRange` 3 km (+10 %
    hysteresis), released in teardown (the duck still silences it < 900 m). Encore = beat-synced: Y10
    `fireworks.shell(from LOCAL, tb, {dx, dz, h, pat, c1, c2, big, whistle})` (new public API, no barge; rise tb = beats
    × spb × timeScale, h defaults to the apex for tb) fired from `onBeat` for 32 beats (mirrored tower pairs rising 5
    beats, gold deck shell every downbeat rising 6, last bar = salutes / willows / a heart all bursting together on beat
    36; dead towers → the deck). Fixes found by reading: laser fans used setFromUnitVectors(+Z → ≈−Z) = shortest arc
    whose axis swings → fans ROLLED through vertical as the sweep crossed 0 → `aimUpright()` basis (beams too). Tower
    falls tumbled ~3–5 rad then popped to rx −1.45 = lying BACK into the deck front → now ax = 1.45 / fall time (lands
    face-up, bottom toward the crowd, crush centred 7 m along it). LED wall checked: −z face u runs crowd-left → right,
    col 0 at +x = crowd's left, v up: not mirrored. One smoke run: boots + `bassquake 15000 night vol 11` with no page
    errors / no shader errors, but the screenshot timed out (SwiftShader + 15 000 people, CPU 80 %): nothing seen.

- **T8-N07 Human Tide** (2026-12-17, landed v1047 / v1054 / +; one smoke run: boots, no GLSL errors). `src/features/tide/`
  (feature 'tide', slot preVehicle, `ctx.features.tide` = TideApi; config `CONFIG.features.tide` = TIDE). Command is
  **`humantide`** (aliases horde / throng): plain `tide` belongs to O01's sea rise (src/features/water, T3).
  - `Fluid.ts` Grid: n × n cells (384 @ 2 m desktop, 224 @ 3 m phones), LOCAL lower corner x0/z0, follows the crowd
    (`centre()` shifts the per-cell ground data by whole cells; rows sampled from the centre out, 1.2 ms / frame, via
    `world.groundHeightAt` / `isDeepWater` / `terrain.waterAt`). Buildings = `cityDamage.forEachSection` box raster
    (sync, at pour / re-centre) → `wall` (lot index + 1) + `top`; `lots: TideLot[]` (set, id, base, top, climb front,
    load, contact sums, glassAt, roof, fallen). Density = cloud-in-cell splat per step + region-aware gradient
    (street ↔ building / roof never exchange). Goal field = indexed-heap Dijkstra on ctx.tasks (owner 'tide'), 8 dirs,
    double-buffered (`dir` 255 = none → agents go straight to goalX/Z).
  - `Agents.ts` SoA (x y z v yaw seed frac speed tm lot st mode end next urgent). The agents ARE the fluid particles
    (PIC-style): pressure −P∇ρ + goal relaxation + wander, walls block (axis slide), cliffs > slope·cs + pile block,
    y = floor + pile(ρ) × frac. States run / climb / roof / fly (ballistic, GPU gravity) / fallen / cheer.
  - `Render.ts`: 2 draws. FAR = cylindrical billboard quad per person, fragment cuts a silhouette (modes: run, push,
    climb, surf, swim, fallen, fly, cheer), program 'tide-far-v1'. NEAR = Exodus `buildPersonGeometry` box people with
    procedural poses ('tide-near-v1'), K nearest (320 / 96): radius from a 32-bucket histogram so ≤ K inside; the far
    shader hides d² < uNear2 with the SAME extrapolation as the CPU (`d2()`). 12 floats / person in ONE interleaved
    buffer (x z vx vz · t0 y vy mode · yaw seed born end); ring re-anchor every refreshS + `urgent` flags; uploads =
    dirty 128-person blocks coalesced (addUpdateRange). Mesh noOriginShift; originShift shifts agents + grid, all urgent.
  - `TideSystem.ts`: fixed 30 Hz steps (game time), pour queue (5000/s from a 7 m ring, dust burst, nearestOpen moves a
    roof pour to the street), goals line / point / lot / lead / pyramid, climbing (contact at a wall with ≥ 3 layers →
    climb chance; front += climbRate × (layers − 2) m/s; glass `shatterSphere` every 3 floors; roof reached → climbers
    step onto the roof cells; load ≥ toppleK × H × cap/20k → `collapse topple <id> set <set> dir <deg>` COMMAND (D03,
    falls back to `cityDamage.collapse`), riders flung, 40 ragdolls, lot cells cleared after 9 s; `citydamage.down`
    clears too), D01 'impact' on lots with > 4 layers (2 s), plough (player handoff + car chassis / nearest scanned body;
    10 Hz Rapier cuboid scan over the tide bbox for ≤ 24 dynamic bodies > 400 kg: sweep = ragdolls ≤ 12 / bow-wave
    fling / shove, drag ≤ 0.6 g; slow bodies in ≥ 3 layers float + drift), blasts (`explosion` + D01 'explosion'
    deduped; core vaporised for radius ≥ 60), beams (D01 'beam' hits) trenches, pyramid (lot −2 climbers on a swaying
    cone, mode surf; topples like a tree on any hit within ~14 m), drain, C04 `crowds2.panic` + `crowds2.stampede` at the
    front every 1.5 s, chip 🌊 TIDE N (tap = director, hold = drain), SURF OFF context button.
  - Surf: Walker seam `carrier` (src/walk/Walker.ts, `WalkerCarrier`, `carried`): ground mode lifts you to the pile
    surface + adds the flow; camera "on the hands" (lower, closer, rolling, `surfK`). Only on foot (hero not carried).
  - Audio: `src/audio/cine/TideSounds.ts` = `IAudio.cineTide` (roar formant bank ∝ people within 150 m (Render.hear),
    brightness ∝ front speed, brown footfall AM at the cadence, gated chant while climbing; hit / topple → CrowdBed
    panic, surf → cheer).
  - DEVIATIONS: own GPU silhouettes / box people instead of the C01 skin + clip rows (no TIDE define in npc/material.ts),
    no fire avoidance, parked cars / traffic only when dynamic (no `traffic.wake`). Nothing seen on screen (build rule):
    tune live in ?debug `tide.*` (pressure, relax, climbRate, toppleK, drag).
  - **T8-N07-b polish** (2026-12-17): `Hands.ts` = up to 40 (12 phones, 20 low) C01 pool handles for the nearest PILED
    people (modes surf / push / climb / cheer) picked at 5 Hz from `Render.nearIdx` (previous frame) within `handsDist`
    34 m; `Render.skip[i]` hides their box person (near write sets mode 0); placed every frame at `Render.posOf()` (same
    extrapolation as the GPU) and released when the person flies / falls / leaves nearR. Colours = the tide palette via
    a CPU twin of tHash + `setLook`. Poses: surf → by seed shoulder-climb ('march' + lean 26 + hands on shoulders IK) or
    hands-up ('sway' + arms up); push 'walk' slow + arms forward; climb 'march' + alternating reach; cheer 'cheer'. Live
    IK only ≤ 18 m (shared C01 live budget). Disposed when the tide dies.
    Soot: `Agents.soot` packed into iB.w = mode + soot·0.9 (shaders `int(m)` / `fract`, programs 'tide-far-v2' /
    'tide-near-v2'; CPU d2 uses `m < 1` / `m | 0`); blasts set 1.25·(1 − d/2R), beams 0.85, fades `sootFade`/s (1 Hz
    pass), passed to C03 `launch({soot})` and handles.
    Hero carrier: `IHero.carrier` / `carried` (HeroSystem getters → `Controller.carrier`): `supportAt` raises the support
    to the pile, stepGround adds the flow to the move, lifts ≤ 6 m/s, a tall pile step is not a wall while carried;
    HeroBody plays 'guard' while carried and slow. Wave-riding: carried (foot or hero) + Lead → `riding`: Lead's point
    = you + waveAhead (36 m) along your look yaw, carry flow × waveK 1.6. `humantide ride [foot]`, `surf [hero] [lead]`,
    god item "Ride the tide (hero)". Far band: agents > farBand (160 m) from the camera move every other 30 Hz step
    (2h, alternating i parity; load / bbox still counted; contact chance × stepK); not while draining.

- **ASK-T2-mxrcnaro · walker / hero / ragdolls on T2-N14 pocket planets** (2026-12-17). Duck-typed
  `setUp(up | null, g?)` on `IWalker` (Walker.ts) and `IHero` (HeroSystem → `HeroController.setUp`); T8 hook in T2's
  Planetoid.ts calls both EVERY frame in `upFrame` (whatever the mode, so Become foot / hero lands already radial) with
  the up at the focus and `gHere` = |grav.accel| (Twin's moon 0.6 g = floaty), null in `teardown`; its modeChanged
  back-to-car and enter()'s `as: 'car'` skip foot / hero (`spherical()`).
  - Walker: `upOn` + frame (fxV, upV, fzV), fz parallel-transported by projection; `yaw` / `bodyYaw` are FRAME yaws
    while upOn in ground/fall (converted on setUp on/off; cabin yaw untouched), `worldYaw` converts back. `updatePlanet`
    (ground mode only: no skydive hook / water / tilt / roofs): ray along -up (`planetGround`, ROOF_GROUPS) for the
    feet, knee ray along the tangent motion, jump along up, glue within 0.45 m, `planetLand` (> 25 m/s ragdoll, >
    hardLanding fall-flat). `bodyMatrix()` (frame × rotY), `aboveFeet()`, `planetCamera()` (lookAt with up = upV, eye
    kept ≥ 0.4 m over the feet plane). tvx/tvz/vUp feed the avatar clips / bob.
  - Hero: `HeroController` upOn / frameQ / fyaw / fpitch. `state.yaw / pitch` stay WORLD angles of the look (all the
    powers aim right); external writes are adopted by `syncAim()` (compares with the last written wYaw / wPitch),
    readInput turns fyaw / fpitch with the frame clamp then `writeAim()`. `stepPlanetGround` / `stepPlanetAir` reuse
    `sweep` (groundish = n·up > 0.75), `planetFeet` (own `_pray`; `_ray` must stay straight down), no ceiling / analytic
    floor; takeOff / land / slam / stomp / settle / teleport / autopilot (land = -up, heading = great circle + agl) are
    planet-aware. Body + camera get `ctl.localView()` (velocity / yaw / pitch in the frame) and rotate by frameQ
    (HeroBody `_q.premultiply`, `upQ` for `hand()`, strikeYaw via `frameYawOf`; HeroCamera `_want.applyQuaternion`,
    no ground clamp, cam.up = upV for front / orbit). landingShot skipped on planets.
  - Ragdolls: `radial()` = `features.planetoid` when active: gravity along −surfaceUp(centroid) (y part through g, x/z
    pushed after the step like the tilt hook); `planetGround` replaces refreshGround (ray along −up 8 m, WORLD group:
    the plates are kind 'ground' = invisible to the sweeps' notGround filter): ground plane when up.y > 0.35, else the
    contact plane (cT ≤ 1). `pelvisGround` measures along up and fills the lie frame (`_pf` facing, `_pfu` up, pfOn) →
    beginBlend places the lie clip in that frame, `RagdollReturn.fwd / up` → Walker.ragReturn sets bodyYaw from fwd.
  - Codex H01-planets, endpoint fragment `ASK-T2-planetwalk.md` (+ one sentence in T2-N14.md). Not seen on screen.
  - Known gaps: NPC / char ragdolls get up with world-up clips (none live on planets); HeroBody hover bob is world-Y
    (4 cm); H08 overdrive on a planet is a simple level-flight approximation; Walker first person bob along the frame.

- **T8-N10 Bulwark** (2026-12-17). `src/features/hero-bulwark/` (feature `heroBulwark`, postCamera order −1.4,
  `ctx.features.heroBulwark` = BulwarkSystem implements `BulwarkApi` (types.ts); config `CONFIG.features.heroBulwark` = BW)
  = a HeroPower of priority **29** (claims fire / alt / blast / burst / interact / … only while the dome is up).
  Phases idle → grow (2.5 s) → hold → inhale (0.35 s) → fade (burst / shatter / drop) → idle.
  - Input: `heroBulwark.hold` = **KeyL** hold (hero mode), `heroBulwark.bigger/smaller` = WheelUp/Down (`when` up). Pad =
    raw chord D-pad ↑ + ← (SPECIAL3 + SPECIAL1; slam / formNext / orb swallowed while down + 0.6 s). FIRE / ALT = edges of
    `weapon.fire` / `weapon.alt` in uiUpdate (release / cage ⇄ uncage). Phone: H04 radial petal 'dome' (latch toggle),
    r1 RELEASE, r2 CAGE, r4 DROP, chip "DOME 72 %". C cycles our 4 shots through `hero.camCycleFirst` (wrapped per frame,
    previous kept as `cyclePrev`, re-entrancy guard).
  - `Shell.ts`: a kinematic body + ONE trimesh collider (hemisphere down to −0.2 rad, or a sphere; rebuilt ≤ 8 Hz when R
    moves > 4 %; moved with setNextKinematicTranslation; `begin()` makes a fresh body so a cage jump never sweeps).
    Groups member WORLD, filter PROP|PARKED|DEBRIS|PLANE (hero / car / walkers / NPC / the hero crosshair + camera rays
    pass), tagged staticProp / glass (car Occluder skips it). Meteors via the T4 hook `meteors.forEachLive / hold`
    (caught 3 steps ahead, pinned every step), sky planes via `skyTraffic.control` (pinned, cockpit + fuselageFront
    damaged), active bodies every 0.1 s (`islands.forEachActiveRigidBodyHandle`): reflect (0.35, tangential −30 %) or STICK
    (> 2 t, > 25 m/s → kinematic). Catch list SoA cap 64 (Float64 ids). throwAll / dropAll / clear.
  - D01: T8 hook in `DamageSystem.apply` → `bw.clip(input)`: a hit whose reach crosses the shell becomes a pooled copy
    (ring 16, one skip closure per slot made once) whose targets on the other side from its centre are skipped (dome:
    inside safe; cage: outside safe); splashes on the shell (ripple, cracks, drain); cage blasts add `ventE` (> 150 m reach
    = nuke → mushroom plume at release). Lightning: T4 hook in `StormStrike.boltToTarget` → `bw.bolt(p)` moves the end
    onto the shell (kind ground) + veins.
  - `DomeMesh.ts`: ONE SphereGeometry (112×56, phones 40×24), radius as a uniform, hemisphere discarded in the fragment;
    hex lattice = gnomonic cube projection (seams = ribs), 16 / 8 ripples, 2 bolt veins, R8 128×64 lat-long crack
    DataTexture (whole upload ≤ 10 Hz / 4 Hz phones), ground band, last-stand white. `Halos` = one Points draw.
    `Shards.ts`: InstancedPool 600 / 200 hex plates, libMaterial('glass') + instance colours, ballistic + drag, lie 2–10 s.
  - Integrity: energy units (small meteor 1, big 3, giant 12, D01 impulse × radius / 1000, bodies ½mv²/3e6, planes
    ½mv²/6e8) / cap by form (20/30/42/60, Atlas ×3). < 15 % = last stand (pose 'kneel', `audio.music.holdNote`,
    setCinematic, low cam 2.2 s); 0 → `breakPending` → forced burst next step (never inside D01's apply).
  - NEW C01 clips `brace` (57) and `kneel` (58) in src/npc/clips.ts.
  - Audio `src/audio/cine/BulwarkSounds.ts` = `IAudio.cineBulwark` (hum bed, gong + icePing per hit, zap, inhale
    reverse swell, burst / shatter glassRain, powerDown drop, iceClink tinkle). Commands `bulwark …` (alias kidome; `dome` is the violet biome's), same as
    `hero dome …`, QUEUED in hero/agent.ts), god Chaos ▸ Hero ×3, Codex T8-N10, fragment T8-N10.md.
  - DEVIATIONS: missiles are not "caught" (they explode on the solid shell; D01 clip protects the inside); the hero's own
    ki blasts from inside also hit the shell (it counts as outside → nothing inside is hit); no explicit C04 flinch per hit
    (film every 4 s + cheerAway at release); cage on a kaiju doesn't hold the kaiju itself (kinematic), only bodies/blasts.
    Not seen on screen (build rule): tune in ?debug `heroBulwark.*`.

## Decisions
- Blink is procedural in the shader for every person (no per-instance CPU state), not an Animator layer.
- Rubberneck: dynamic NPCs on the CPU (lookX/Y/Z + `rubber`), static crowds on the GPU (one uniform blast),
  pool handles on the CPU. Bodies of `char` actors also half-turn toward the blast.
- Lineup: 3 m spacing when it fits the view, else two rows (20 moves never fit one row at 12 m).

## Follow-ups
- T8-N01 (nothing seen on screen, build rule; no smoke run): tune live in ?debug `heroAtlas.*`. If the giant floats /
  sinks, the pelvis is `floor + HIP × k` (HIP = Kestrel's hip at scale 1); if the walk clip slides too much, gaitRate in
  `stepGiantFrame`. If the suplex arcs the wrong way, flip the axis sign in `Wrestle.arc` (_ax = (dir.z, 0, −dir.x)).
  Deviations: 24 orbiting rocks (H04's Rocks cap, spec 80); pad has no radial (D-pad ↑ past Violet = ATLAS, RT held
  standing = gale); tower tops / train cars are not grabbable (no D02 twist-off seam / R03 grab API); trees don't bend
  (no `env.gust`); held ships may clip the ground (long hulls held flatter). Not done: eyes emissive, aura shell ×20,
  `scripts/scenarios` (build rule).
- T8-N03 (nothing seen on screen, build rule; ONE smoke run: boots, 0 page errors): tune live in ?debug `circus.*`.
  If the canvas looks inside-out, flip the index winding in Tent (a, b, c → a, c, b); if the stripes run the wrong
  way or the valance sits off the eave, it is `vCv` (u around, v up) in TentMaterial; if the flyers hang wrong, the
  hanging clip is 'raiseOrb' (Acts.trapeze offsets 2.1 / 2.05 m); riders' seat offset `_rider` (0, 0.42, −0.18) in
  Globe.ts; NPC shots short / long → `cannon.npcSpeedK`. Not done: scripts/scenarios (build rule), people crawling out
  from under the canvas, the Globe's sinking is a scripted slide (no buoyancy), sky-traffic planes don't make wake.
- Y05 (nothing seen on screen, build rule; no smoke run): tune live in ?debug `kaiju.*`. If limbs twist or bend
  backwards, check `limbQ` (front sign) / the pole vectors in `pose()` (knees `_pp` z +1, elbows (±0.6, −0.3, −1)); if
  it sinks / floats, the pelvis height is `gy + 54` in pose(); if the fall goes the wrong way, the topple axis is
  (fallZ, 0, −fallX). Not done: sky-traffic planes are never grabbed (only yours), H10 finisher `cine` (no CasterCine),
  `scripts/scenarios/y05.mjs` (build rule), S11 line snapping is only "convulse on any electric D01 hit".
- Y04 (nothing seen on screen, build rule; no smoke run: smoke can't spawn it without a scenario script): tune live in
  ?debug `ufo.*` (beam.lift / liftHigh / pull if things float too slow or jitter, laser.dps, pods.hp if bullets take
  forever, shadow). If the hull renders black or inside-out, suspect the lathe winding (PROFILE order) or the
  beginnormal patch in `makeHullMaterial`; if the doors swing into the hull, flip the sign of `ufoAng`. Not done:
  `scripts/scenarios/y04.mjs` (build rule), window night-glow dimming (only streetlights flicker), real "clouds part"
  hole (a faint light curtain under the rim stands in), the player's plane / hero are never lifted by the beam
  (cars only), the wreck has no D01 registration.
- C08 (nothing seen on screen, build rule; one smoke run = boot, 0 errors): tune live in ?debug `reactions.*`. Not
  done: a registered `jet.eject` action (F / INTERACT are core keys: the hold is read raw instead), C05 stampedes as
  threats (the generic body scan misses kinematic-free herds), V05 player-fleet `carFire`, AI pilots gathering (C04)
  after landing, a pilot cam for `react eject` on sky jets (they fly at 6–9 km: far from the camera), sky-plane
  cabins seated by CabinPeople.forPlane (Passengers throws ragdolls straight from the tears instead).
- C06 (nothing seen on screen, build rule; no smoke run): tune live in ?debug `creatures.*` (strider.hip / upper /
  lower if the legs over-stretch on slopes, step.shake if footfalls shake too hard, topple.tilt if it sinks into the
  ground, glow / glowNight). Not done: B15 floating isles are a stub biome (sky whales loop over the 'isles' biome
  region instead of real isle clusters), W04 far squash is not applied to creatures (fine to 25 km), the hero cannot
  ride / grab them, `scripts/scenarios/c06.mjs` (build rule). Spec deviation: state key `features.creatures` (T3 owns
  `features.giants`). If the Strider's knees bend the wrong way, flip `_pole` z in Strider.pose.
- H10 (nothing seen on screen, build rule; no smoke run): tune live in ?debug `heroStruggle.*`. **Deviation**: `push`
  0.003 (spec 0.012 resolved 11 vs 8 taps in 1.3 s, so overflow never showed; now ~5 s). If locks never happen in
  play, raise `lockPad` / `lockExtra` (his beam wanders ±7 m); if `hero clash` waits forever, he never reached his beam
  range (RivalAI stepBeam 4 s fly-in). Not done: C06 / Y05 casters (those tasks are not built: register in
  hero-struggle/registry.ts), ships capsizing under pulses over water (pulses skip the ground fx on water),
  `scripts/scenarios/h10.mjs` (build rule).
- H09 (nothing seen on screen, build rule; no smoke run): tune live in ?debug `rival.*` (dmg / stagger tables, ai
  ranges, blastRate / aimErr, melee gap / finisher, beam numbers, drums). Not done: the HeroSystem → `Fighter` refactor
  (Vantor reuses Controller + Body instead), H10 finisher prompt (H10 not built), `scripts/scenarios/h09.mjs` (build
  rule). If he hovers in the street after a fight, the ground → takeOff(8) line is in RivalSystem.fixedUpdate. If the
  beam clash never triggers, `RIVAL.beam.clashDeg` / the "his origin in front of your beam" test in stepClash. F14
  should take over the fight drums (Audio.update block).
- F15 (nothing seen on screen, build rule; no smoke run): tune live in ?debug `aerofx.*` (contrailW0/W1/Alpha,
  minAngularWidth if far trails vanish / look too thick, vapourAlpha, ringAlpha, carpet thresholds). Spec deviations:
  glass + D01 from p ≥ 0.3 (spec 0.15) so "at 400 m only alarms / dust" holds; sky traffic contrails from 1.6 km
  (airliners cruise 1.3–2.6 km); humid = wetness / rain / fog / cloud cover > 0.7 (no cloud-base altitude exists);
  shock diamonds are P01's flame shader (not rebuilt). Not done: cockpit lowpass at M > 1, birds scattering (no
  C05), V07 `absurd.sonicBoom` (not declared yet: listen to it when V07 lands), Z06 GPU ribbons, sky-plane impostor
  contrails (real planes only), `scripts/scenarios/f15.mjs` (build rule).
- F09 (nothing seen on screen, build rule; no smoke run): tune live in ?debug `waterfx.*` (classes minSize/minSpeed if
  too many splashes count as big, rings per class [count, amp, width, speed, life], curtain arcs / hang, cataclysm
  column, fish counts, skip numbers). If the rings show a hard edge on the sea, lower the alpha divisor (0.32 · amp)
  in WaterRings FRAG or raise the ROWS span; if they z-fight, raise the 0.06 lift. Not done: `scripts/scenarios/f09.mjs`
  (build rule), E07 lava steam, the hole drawn under the ocean's own waves (it sits 0.5 m above the level: high swell
  pokes through), traffic cars hit by the shore push only when they are dynamic (parked static cars stay put).
- C04 (nothing seen on screen, build rule; one smoke run = boot + shaders compile): tune live in ?debug `crowds2.*`
  (budget, stickDist, midMax / farMax for triangles, streetSpacing / streetChance for how busy, panic.speed / reach /
  beyond / runSpeed / runMin-Max / dynNear, film.*, gather.*, cheer.*). Reported triangles count empty block slots
  (BS 8): if T1's perf flags crowds, lower farMax / budget per quality first. If street groups block walkers, the
  kerb push is in `updateAvoid` ('street' branch). Not built: trampled flower-bed decals (no flower beds / decal API),
  towels under sunbathers (no geometry), `forEachNear` (H08 used ragdollWake), G05 `addPainted` (G05 kept its own),
  `scripts/scenarios/c04.mjs` (build rule). Spec deviation: film threshold radius 12 (spec 15) so a car explosion
  (radius 14) is filmed ("a car explodes: 200 phone screens"). Asked T5 (S05 / S06) and T3 (B01) to call
  `npcs.addCrowdArea`.
- C02 (nothing seen on screen, build rule; ONE smoke run = boot + the changed pedestrian shader compiles, 0 errors):
  tune live in ?debug `customizer.*` (zoom, spin, crash speed / lift / follow, editTimeScale). If the cape clips the
  legs when walking, raise the base angle 0.1 in material.ts (cape block) or the hem z (−0.17) in `buildExtParts`; if
  the helmet / beanie float or sink, their shell radii are there too. Not done: `scripts/scenarios/c02.mjs` (build
  rule), the hero's aura SHELL colour in base form (only the ki colour follows the look; H04's HF.color[0] flash
  stays), crowd-brush clones don't show ext parts (T2's Crowd writes legacy soot into iExtra.w), the crash car is
  visual only (no hood collision: the hood roll is a launch spin).
- H08 (nothing seen on screen, build rule; no smoke run): tune live in ?debug `heroBlink.*` (wakeUp/wakeOut/wakeRoll if
  cars don't flip or fly too far, dashAgl, holdGround, barrageReach/Cone, vehicleDp, ghostSmear). Not done: phone
  "tap-drag on BLINK picks a spot" (no drag API on HUD buttons), `scripts/scenarios/h08.mjs` (build rule), D06
  `glass.shatterAlong` (D06 not built: side rays + shards + D01 'shake' instead). If ghosts render wrong (GLSL), the
  material is `makeNpcGhostMaterial` (PARS shared with the pedestrian material, like the aura shell). If the dash
  craters on hills, the skim is in Controller.groundSamples (`!this.od.on`).
- H07 open (nothing seen on screen, build rule): tune live in ?debug `heroOrb.*` (sea.push/roll/heavyK if liners
  flip or dinghies don't, blast.glow, threads.rate). Cloud hole waits on T3 (`env.cloudHole`). If the rail-ship grab
  of a ring-rolled ship misbehaves, gate `Sea.roll` to `isDynamic()` bodies only.
- H06 (nothing seen on screen, build rule; no smoke run: every HUD button has visible(), bindings checked by hand): tune
  in ?debug `heroCabin.*` (boardRange, swoopSpeed, entryIn/Up, punchReach, breachPull/Time, holeOut, burstSpeed,
  ripHold/Delay, blinkSide/Up, diveGamma, crashUp, bowlSpeed, rescueHold). If a torn seat stays drawn (or a hole opens
  in the wall next to an outer seat), the thresholds are in `SeatPile.classify`. Not done: `scripts/scenarios/h06.mjs`
  (build rule); thrown cabin passengers stay CabinPeople (C08 may turn them into C03 ragdolls: `throwPerson` is the
  place); spec deviations: r6 = VIEW (POWER needs the hero active), JUMP on the ALT slot, the pilot's Q / V are raw keys
  (Q is the rudder there), the window / roof entry is cosmetic (a real hole = broken joints = not boardable).
- H04 (nothing seen on screen, build rule; ONE smoke run: boots, NPC shader compiles, no errors; the aura / cracks /
  vortex programs were NOT compiled there: SwiftShader skips warm-up and the smoke never transforms): tune live in
  ?debug `heroForms.*` (pushMin/pushMax/flameSpeed/glow for the shell, camDist/camUp/fov0/fov1/arcDeg/camHold,
  crackR/crackGlowS, rockRise, waveR/pushR/dmgR/force, bolts/boltR, goldRate, vortexAlt/vortexR). If the hair lift
  reads too strong, the numbers are in material.ts (0.022 out, 0.03 + 0.016 up at the cap edge). Not done: the
  `scripts/scenarios/h04.mjs` acceptance screenshots (build rule). C02 can plug a custom aura colour into
  `HF.color` / AuraShell.color. If a GLSL error shows up in the aura shell: `makeNpcAuraMaterial` (the PARS chunk
  is shared with the pedestrian material, so a PARS change must keep compiling in a ShaderMaterial too).
- H03 (nothing seen on screen, build rule; the `hammer` clip was checked offline: bakes, no NaN): tune live in ?debug
  `heroCombos.*` (`contact` per move in clip s, stopDist, hammerFwd / hammerDown, vehicleDp, foldSpeed, reach / cone,
  launch speeds, rush numbers, juggle). Not done: the `scripts/scenarios/h03.mjs` acceptance script (build rule);
  traffic cars fold once T5 adds `traffic.crush` (asked); H04 must keep `damageScale/effectScale` (and may add holds
  like setPowerScale); H08 must build its blink inside `HeroSystem.blinkTo`. If the hero hovers 1 m above the street
  after a fight, look at `HeroSystem.settle` (supportAt). If hits land before the fist, raise `contact.<move>`; if
  the fists sink into a car, raise stopDist; if the camera fights the mouse, `heroFrame` backs off 0.7 s after any
  look input.
- H02 (nothing seen on screen, build rule; GLSL reviewed against three's prefix, no smoke: SwiftShader skips warm-up
  compiles): tune live in ?debug `heroBeams.*` (beam.glow, r0/r1, dp0/dp1, blast.shake, pound.carUp). Ships: blasts /
  beam only reach hulls through D01 until SH03 (`ctx.ships.damage`, TODO(SH03) in blastImpact). Volcano: E01 reads the
  bite's D01 `damage` (150 + 1650 c every 0.25 s). The spec's scene `hero at downtown agl 120; hero look downtown`
  aims straight down: the endpoint scene stands 500 m east instead. If the beam's end flare whites out, lower
  FL.IMPACT size in beamFrame; muzzle star is capped at 4 m on purpose (camera right behind).
- H01 (not seen on screen, build rule): tune live in ?debug `hero.*` (camAir/camBoost/camLag, turnFast, accel, brake,
  windLevel). If the `heroLand` clip pose looks off, it is `buildHeroLand()` in src/npc/clips.ts (keyed reachW/legToW).
  Not done: ships in the soft lock (SH01), ragdoll-ish 'knocked' mode (H09).

- H05 open: nothing of slice D was seen on screen (build rule; no smoke run: it is inert until E / G / commands):
  tune live in ?debug `heroPlanes.ships.*` (lift / carry / throw per type, hands, sway, drainRate, letGo, dive*,
  rBase/rK/rMax) and `heroBeams.beam.ship*`. If a lifted ship jitters against his hands, suspect the 1-step lag of
  T7's held-visual interpolation vs `ShipLift.stepCarry` (the hero moves first, then we write the next kinematic
  pose). The ship cams ('ship' / 'shipThrow' in HeroLink) are first guesses (back 0.62 L + 30, up 0.1 L + 8).
  F09 should reuse `waterWall()` (src/fx/WorldFx.ts) for its curtains; F11 can voice T7's ships.split / beached /
  sunk / released. Nothing of A/B was seen on screen (build rule): tune live in ?debug `heroPlanes.grab.*` (swing rates, sag,
  gap, throw speeds), `heroPlanes.ride.*` (camBack / camUp / camFov, streaks, passengers). If a carried jumbo jitters,
  suspect the reel / the ground guard in Carry.step; if the rider slides on the wing, Ride.place (postStep order).
- **P04 `ctx.skyTraffic` landed (T7, v128; ask ASK-T7-mxpv5m4z)**: H05 puppet/carry = `control(id, ctrl)` (+
  `markHit` to release), H06 board = `board(id)` or `remove(id)` + spawnAir, leave-behind = `adopt({…, pilotless:
  true})`, C08 pilotless jets = `control(id, …)` with H05's guidance. No AirTraffic hook needed. The mapping and the
  gotchas (ctrl skips the analytic ground check, ctrl writes `p.vel/yaw/speed`) are in the Technical plan of
  docs/part4/H05, H06, C08. Handing YOUR damaged-but-intact airframe to the sky exists now: T7's PlaneSystem.leaveInSky
  (G03 leave-behind, on Become / backToCar({leaveBehind})): H06's `leavePlane()` forces it for one becomeNow.
- F11 weapons: X01's grenade first bounce calls `sound.impact` directly (no event): silent while F11 owns weapon
  sound (ask T7 for an event if it matters). Rocket motor sound per projectile needs live projectile positions from
  X01. Not listened to (build rule): levels in `CINE.weapons` are by ear-less estimate; tune live in ?debug.
- Ship helm + F11 ships (not seen / heard, build rule): if the swoop overshoots, raise `hero.helmTime` or lower
  `helmMaxSpeed`; if the leap starts inside a mast, `roofOver` ignores tops > 14 m above the helm (raise / lower that);
  echo levels `cinesound.ships.echo.level` / `rise`, hit level `ships.impact.level`, grind `ships.scrape.level`. T7 still
  voices shipGroan / shipBreak / shipSink itself (SinkSound, TODO(F11) there): take over only if asked.
- F11: all slices landed (core mix above). Slice 4 not heard (build rule): levels in
  `CINE.creaks` are estimates; the crown-boom VISUAL (vapour cone at a > 3.4 km titan's crown) is not built (audio only). Sirens/raid levels are
  ear-less estimates (build rule): tune in ?debug `cinesound.sirens.level` / `raid.level` if too loud.
- When Y05 lands: registerChaosEvent 'kaiju' (minLevel 4) — see its spec's "Chaos hook" section (Y04 did 'ufo').
  When R06 lands: it should `attach()` sirens to its units and may set `sirens.respond.enabled = false`.
- F01 open ends: tyres in the wave (asked T6: V05 should burst 1–2 in `blastWave`), X06 switches the missile nuke to
  `fx.blast({tier:'nuke'})` (in their spec), F10 the persistent far mushroom.
- F02 open ends: C05 birds knocked out of the sky (C05 not built: add a flock hook in `ShockwaveSystem.fixedUpdate`),
  D06 `ctx.glass.shatterSphere` (loose adapter call in spawnAt, TODO(D06)), props beyond the props physics bubble
  (60 m) are static (not pushed by the ring; the legacy event knocks them inside 1.3 × blast radius). Not seen on
  screen (build rule): if the ring reads too strong / weak tune `shockwave.tiers.*.alpha`, `widthK`, `lens`; the
  one smoke run (slice 1) proved boot + the car-explosion ring with no shader errors. Not done: half-res haze on phones (duration cap only). Nothing of slice B was seen
  on screen (build rule): if the haze reads too strong, lower `blast.haze.strength` (or 0.07 in the shader); if the
  white-out is too white, `blast.whiteout.nuke`. One smoke run (2026-12-16, slice A) validated the fireball shader.
- Asked T7 (X01) to pass impulse / dp / sourceRef / collider / dir / normal through fx.blast (their blast path drops them).
- People as targets open: bullets (X03) could use `npcs.personRay` + a knock (no API yet: add `npcs.knockPerson(ref,
  v, point)` when T7 asks); falling loose charges (`Charges.fall`) only cast Rapier (a charge dropped on a head lands
  on the ground); static crowd members (GPU crowds) are not targets until converted. Not seen on screen (build rule):
  if a glued charge floats off a walker, the NPC crossfade (clipB) / sitDown rootStartZ are ignored in `posedParticles`.

- Agent.ts logs "💥 car exploded" for EVERY legacy `explosion` (T1's file): misleading now that every blast emits it.
- C03 slice B (landed after A): Walker player ragdoll (`toRagdoll` on car / plane / prop hits via
  `intersectionsWithShape` each frame, blasts ≥ 1.5 m away, landings > 25 m/s; third-person camera on the pelvis;
  `standUp` on any key after 1.5 s; get-up origin shift applied at the end), `ragdolls.standUp/throwAt`,
  domino (fast bodies → `npcs.ragdollHit` every 3rd step, guard: the body may be frozen by the new launches),
  `npcs.zap` (F05 calls it before its 'lightning.zap' knock event), plow → `ragdolls.throwAt`.
- C03 slice C: impacts > 22 m/s on walls / cars / windows → `ctx.damage.apply` 'impact' (human cannonball),
  session air record toast (`stats.record`), `ragdoll here` disperses the previous hold block.
- C03 not done: ragdoll-vs-ragdoll (out of scope), the hero (H01/H09 call `ctx.ragdolls.launch` with
  owner 'hero'), water drift current, frozen bodies vs traffic cars (only the player's car wakes them).
  Nothing of C03 was seen on screen (build rule): the one smoke run only proved boot + no errors. If bodies look
  wrong, suspect Skin.ts (swing / put layout) first, then the solver's torso shape match.
- Not verified visually (lead rule 2026-12-16: build, don't test): the lineup spacing, the aim IK on a live
  character, the X-ray rim. One smoke run validated the shaders compile and NPCs run (no errors).
- Not smoked: the fireball engulf pass + per-pixel near fade (GLSL reviewed by eye; a failed program falls back via
  checkPrograms with an overlay error). If the veil reads too strong on phones, lower 0.6 in `a *= vNear.y * (…)`.

## ASK-T1-mxqpad4u · phone-aware static crowd budget (2026-12-16)
- `NpcSystem.updateCrowds` (per frame, so `qualityChanged` / mobile tier apply next frame): phones =
  `min(C2.budget[level] × CONFIG.quality.mobileScale.crowd, C2.mobileBudget)` (medium phone: 1300). Not tied to
  `quality.current.crowdCap` (its desktop values 300/1500/6000 are lower than C2's 1200/2600/4000 on low/medium).
- `NpcSystem.staticBudget` → `PeopleStats.budget` → `people count` prints `static N/budget`.
- Gotcha: python text-mode writes on Windows turn LF files into CRLF: strip `\r` afterwards (`sed -i 's/\r$//'`).
- **ASK-T5 (R06) extinguish + light borrow** (2026-12-17). F01 crater fires were already `FuelFire` emitters, so
  T5's `fx.extinguish` covered them; added: each put-out fire / patch boils off in `W.steam`, `BlastKit.douse(c, r)`
  cancels pending crater cook-offs, event `fx.extinguished {position, count, size}` → Audio (≤ 3/s) `Sfx.steamHiss`.
  Command `blast douse [here | ahead N] [r R]`. Light borrow: `fx.borrowLight?(x,y,z,I,r,g,b,dist)` (src/fx/fxApi.ts
  augments IFx) → `LightPool.borrow` (8-slot buffer, ranks below every fx request, max `CONFIG.fx.lightBorrow` = 1 lent
  per frame, requests made after fx's `end()` count next frame, shifted on originShift, cleared by `off()`). Caller
  (R06) decides "at night" and calls it every frame while wanted.
- **ASK-T2 (T2-N11) tilted gravity for T8 movers** (2026-12-17). `src/fx/gravityDir.ts`: `gravityDir()` (never null),
  `isTilted()`, `toppleAmount()` (1 at ≥ ~25° or gravity up). ParticlePool.emit rotates the record's vertical accel
  (`s.ay`, gravity/buoyancy) onto -gravityDir (covers every fx path, F01 incl.; wind accel untouched); CpuEmitter
  streamers integrate along it. Walker: falls / airborne along it; ground mode at toppleAmount 1 → `toRagdoll(…,
  'other')` (ragdolls follow the tilt via T2's hook), `tiltGrace` 1.6 s after each get-up. Hero Controller.stepGround:
  airborne along it, grounded = horizontal push (his groundAccel 70 out-muscles it), gd.y > -0.2 unglues → skid /
  fall up → hover after fallT 1.1 s. NPC topples are T2's (Tilt.tumblePeople → npcs.knockNearest, quality caps): I did
  NOT add a second one. Not done: NPC analytic tumble (far knocks) and hero air mode still ignore the tilt.

## Z06 · GPU particles (moved from T1, 2026-12-17)
- `src/fx/GpuDebris.ts`: 4 shape buffers (shard / chunk / plank / panel; casing uses plank) = ≤ 4 draws, MeshStandard
  + onBeforeCompile (state computed in the `beginnormal_vertex` replacement, early `return` for dead slots, 8 re-arm
  slots kept in time order: `uDbBl/uDbBt`, `uDbLast`). Caps `quality.current.debrisChunks` × `gpudebris.shares`,
  resized on qualityChanged. Kill paths = the pools' uClear / uCut / uKill. Config `CONFIG.features.gpudebris`.
- `src/fx/Ribbons.ts`: N trails × 64 instanced segments, 1 draw, root space; commit every life/56 s, tip rewritten
  between commits; `ctx.fx.ribbon` (never null: no-op stub when off). Streamers (`CpuEmitter.rib`) open a smoke ribbon.
- Hooks: `spawnExplosion` §7b (concrete / metal / window glass per kind, crystal style = glitter storm) + `rearm`;
  `glassShards` → GPU glass (half the billboards); `debrisBurst` metal / panel → GPU. Phone fill-rate guard
  (`CONFIG.features.fillguard`: near fade 2–8 m, billboards ≤ 35 % viewport via `uMaxSize`, main pool sizeK 0.8 on Low).
- Feature `src/features/shatter`: `shatter …`, `fx stats`, spawnable `shatter.glass`, Codex Z06.
- One smoke run: boots, both programs compile, no errors. Nothing seen on screen (build rule): if fragments look too
  big / dark, `gpudebris.kinds.*`, `glint`, `heatGlow`; counts in `gpuFragments()` (Explosion.ts).
- Asked T7 (MissileFx trails → `fx.ribbon`, X03 tracers) and T6 (D01 visual fragments past the body cap → `fx.debris`).
- Not done: `scripts/scenarios/z06.mjs` (build rule); fragments ignore tilted gravity (Y only) and drag.
- Closing session (task Z06, 2026-12-17): re-audited vs the spec, nothing missing in T8's files. DECISION: F15
  contrails stay on `AeroFx.RibbonSet` (already 2 batched draws, 400-point trails with horizon haze; the 64-segment
  `fx.ribbon` would shorten them). Missile salvo ≤ 1 trail draw = T7's MissileFx (ASK-T8-mxreytsv open; its trails
  also feed the crash replay `replayAt`, so it's their call). D01 → `fx.debris` = T6 (ASK-T8-mxreyty1 open).
  Fire starts still allocate (fireLog entry + find closures) — per fire, not per emit; fine.

## ASK-T2 (T2-N13-b) petrify hooks in fx / ragdolls (FYI, 2026-12-17, no change)
- T2 owns: `fx.clearNear(c, r)` (Fx.ts: fires, emitters, flashes, `kit.douse`, `FireballMesh.killNear`, GPU puffs +
  GpuDebris via `uKill[4]` / `uKillT` root-space kill spheres in ParticlePool VERT; decals have `FX_DECAL` → survive),
  `ragdolls.petrifyTint` (applyIce uses it only when seconds ≥ 1e5; X06 freeze bombs keep ice). Reviewed: OK.
- Caveat: the kill ring is 4 deep (`killI`); a 5th clearNear while smoke from the 1st sphere still lives brings that
  smoke back. Fine for petrify (one call per cast); if something calls it rapidly, raise the ring or add a min-age gate.
- Don't touch `uKill*` / `FX_DECAL` when reworking ParticlePool or uClear/uCut.

## INVENT (2026-12-17) → T8-N13 Comet, T8-N14 Occupied, T8-N15 Walk Away (specs in docs/part4/)
- Keyboard is saturated in hero mode (1–4 forms, 5 raw = Atlas, 6–9 / 0 god tools, H = Atlas, L = dome): Comet uses a
  gesture (boost + up held 1.2 s) instead of a key. Foot mode still has H and T free (Occupied HEY, Tropes cut).
- Occupied reads towers only through D02 `forEachSection` + events; Paper is a new fx pool (`ctx.fx.paper?`).
