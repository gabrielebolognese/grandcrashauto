# T8 · Hero, people & spectacle: lane notes

The memory of this terminal across sessions. Every session reads it first and updates it before finishing.
Keep it short and current: what exists and where, gotchas, decisions, follow-ups. Remove what's stale.

## Built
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

## Gotchas
- Euler order is ZXY (twist, pitch, roll). For arms raised past horizontal, rz flips its lateral meaning: author
  arms with `reach()`/`aim()`, not raw angles. `keyed()` interpolates raw angles: keep keys' decompositions close.
- `.smoke/c01tool/posecheck.ts` (git-ignored): bundles clips.ts with rolldown and renders stick figures to PNG
  (front = seen from behind, side, top). `nums.ts` prints joint positions. Run:
  `npx rolldown ./.smoke/c01tool/posecheck.ts --file ./.smoke/c01tool/posecheck.mjs --format esm --platform node`
  then `node .smoke/c01tool/posecheck.mjs clipA,clipB out.png`.
- Owners of pool handles must call `handle.live()` EVERY frame they want layers (a row is released after 1 s idle).
- The pool shifts handle matrices on originShift (owners that write every frame simply overwrite).

## Decisions
- Blink is procedural in the shader for every person (no per-instance CPU state), not an Animator layer.
- Rubberneck: dynamic NPCs on the CPU (lookX/Y/Z + `rubber`), static crowds on the GPU (one uniform blast),
  pool handles on the CPU. Bodies of `char` actors also half-turn toward the blast.
- Lineup: 3 m spacing when it fits the view, else two rows (20 moves never fit one row at 12 m).

## Follow-ups
- `ctx.damage` (D01) used through a cast in director.ts `blast()` (TODO(D01)): switch to the typed API when it lands.
- C03 ragdolls: use `ctx.characters.acquireRow()/writeRow()` + `handle.useRow(row)`; replace the director's
  ballistic "thrown" actors with real ragdolls; frozen rows for settled bodies.
- Not verified visually (lead rule 2026-12-16: build, don't test): the lineup spacing, the aim IK on a live
  character, the X-ray rim. One smoke run validated the shaders compile and NPCs run (no errors).
