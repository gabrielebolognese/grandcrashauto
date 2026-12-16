# T2 · God tools, creative & camera: lane notes

The memory of this terminal across sessions. Every session reads it first and updates it before finishing.
Keep it short and current: what exists and where, gotchas, decisions, follow-ups. Remove what's stale.

## Built
- **F08 slow-mo** (`src/features/slowmo/`, Z00 feature 'slowmo', slot postCamera, `ctx.features.slowmo: SlowMoApi`):
  `index.ts` (registerFeature + Codex F08, god items tab 'time', commands `bullettime` / `autoslowmo`, agent state
  `slowmo`, bookmark part), `config.ts` (`SLOWMO` = CONFIG.features.slowmo), `SlowMo.ts` (off/crawl/frozen, real-time
  ramps, holds 'slowmo' / 'slowmo.auto' / 'slowmo.hitstop' via `game.holdTimeScale`, auto dips, impact freeze-frames,
  action `slowmo.toggle` K + pad SLOWMO, Alt+wheel), `Ghosts.ts` (≤ 12 fastest awake Rapier bodies × 3 streaks, one
  instanced draw, sampled on game time), `Grade.ts` (full-screen quad: cool tint + vignette + entry/exit ripple; blend
  dst×rgb + rgb×a), `Chip.ts` + `slowmo.css` (⏱ HUD chip + long-press speed sheet), `Sound.ts` (fallback whoosh /
  heartbeat / snap through the game's AudioContext + sfx bus). Endpoint fragment `public/endpoint/features/F08.md`,
  scenario `scripts/scenarios/f08.mjs` (acceptance 1, 2, 4 passed before the build-don't-test rule).
- **F08-b pad + haptics** (landed with F08-b): pad SLOWMO tap = toggle on the release, hold `longPressMs` = the ⏱ sheet in
  pad mode (`Chip.openSheet(true)`: modal via `game.blockInput('slowmo.sheet')`, d-pad ↑/↓ / ←/→ / left stick scrub the
  speed live with auto-repeat, A keep, B `SlowMo.restore()` snapshot, SLOWMO again keeps, K closes + toggles; closes
  itself on pad unplug / state change / replay). `CONFIG.features.slowmo.padDpadSpeed` (now true) gates it.
  `slowmo.toggle` is `ui: true` (K works while input is blocked: missile views, god menu, Codex, the sheet). Haptics
  (`haptics` + Vibration setting): phone buzz via the `vibrate` event, pad dual-rumble (sag in / hard-stop freeze /
  snap out) + lub-dub heartbeat from `SlowMoSound.onBeat`, only when bullet time was switched from the pad. Raw pad
  helpers in `slowmo/pad.ts`.
- Camera (mine): `CameraRig` listens to `slowmo` (lens −5° crawl / −8° freeze, kick + thump on exit, FOV offset in
  `writeCamera`). `OrbitCam`: an explicit orbit turntables whenever `engine.timeScale < 0.35`.
- **Car death cinematic gate** (ASK from T7): `CameraRig.onExplosion` starts the cinematic only for the first
  `explosion` event seen while `ctx.vehicle.state.exploded` (the vehicle sets it right before emitting), once per
  death (`deathCine` latch, cleared in `update()` when the car is whole; latched even on foot / in a plane), and only
  in car mode. Other blasts: shake + **near-miss shove** (`blastPush`: world-space critically damped spring, exact
  step, real time, cleared on snap/showcase; `CONFIG.camera.blastPush*`).

## Gotchas
- A freeze stops `wait` (the agent's clock is game time): `bullettime freeze N` (real seconds) exists for scripts.
- U01's pad map puts SPECIAL3 (lights / gear / forms) on d-pad ↑ and WHEEL on d-pad ↓ in most modes: raw d-pad
  speed stepping outside a modal would double-fire, hence the modal pad sheet (decision F08-b).
- Until U01: View is a legacy pad `reset` edge, so pad SLOWMO (View+←) also resets the car; Z00 chord bindings claim
  their base button (SLOWMO claims raw d-pad ←: legacy car lights / plane engine 1 on the pad are dead). The ?agent
  build still binds K to its freeze: SlowMo detects it (`agentOwnsK`, sniffs the agent's onKey source for KeyK) and
  leaves keyboard K to the agent; self-heals when U01 moves the freeze to F4. MissileSystem's K (NUKE CAM, a window
  capture listener) still fires next to bullet time until U01.
- Game.handleTriggers does NOT check `input.enabled`: core / legacy triggers (interact, reset, engines…) still fire
  while `blockInput` is on (pre-U01 pad edges for sure). G01's pad navigation needs U01 to respect blockInput for
  every pad edge: check after U01 lands, ask T1 if not.
- Event payloads of other lanes (`blast`, `meteorImpact`, `bigMoment`, `detonate`) are read duck-typed and never
  declared here, so the owners' module augmentations can't clash.
- Headless smoke on this Windows box: an idle/locked session lets Chrome mark the page hidden (occlusion): screenshots
  time out, or the loop stops without ?agent's worker clock. Asked T1 for the Chrome flags.

## Decisions
- K = on/off from any state; Shift+K (pad: LT held) = freeze ⇄ crawl. Speed changes persist (`ctx.save.feature('slowmo')`).
- Auto dips also on today's events: `planeImpact` crash outcomes, `planeExplosion` total (600 m) / nuke (2.5 km).
- Your own car/plane exploding during bullet time = 0.35 s freeze-frame on the first flash; a `detonate` event (X04)
  during bullet time arms a 0.5 s freeze on the next blast.
- The grade is a WebGL quad (it shows in filmed frames). Desaturation is left to F01's post pass (TODO(F01)).

## Follow-ups
- After U01 lands (any T2 session, 2 min): confirm Agent.onKey has no KeyK (→ K toggles bullet time in ?agent) and
  MissileSystem.onKey has no KeyK (NUKE CAM via the C cycle); then K during NUKE CAM = bullet time (`ui: true`).
- F12 (mine): pause the recorder ring while the effective time scale is 0 (spec F08 "Freeze").
- X04 slow-mo detonation: X in bullet time with charges placed should detonate them all instead of the vehicle (X04 +
  Game's X routing); the freeze-frame side is done.
- Game's auto-reset countdown runs on real time (with the setting on, bullet time resets the wreck after 6 real s): T1.
