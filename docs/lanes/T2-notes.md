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
- Camera (mine): `CameraRig` listens to `slowmo` (lens −5° crawl / −8° freeze, kick + thump on exit, FOV offset in
  `writeCamera`). `OrbitCam`: an explicit orbit turntables whenever `engine.timeScale < 0.35`.

## Gotchas
- A freeze stops `wait` (the agent's clock is game time): `bullettime freeze N` (real seconds) exists for scripts.
- Until U01: Input's legacy pad edges still put engines / interact on the d-pad, so d-pad speed control is behind
  `CONFIG.features.slowmo.padDpadSpeed` (false). The ?agent build still binds K to its freeze: SlowMo detects it
  (`agentOwnsK`, sniffs the agent's onKey source for KeyK) and leaves keyboard K to the agent there; self-heals when
  U01 moves the freeze to F4. MissileSystem's K (NUKE CAM) also still fires until U01.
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
- F08-b (queued): after U01, default `padDpadSpeed` to true and check K in ?agent.
- F12 (mine): pause the recorder ring while the effective time scale is 0 (spec F08 "Freeze").
- X04 slow-mo detonation: X in bullet time with charges placed should detonate them all instead of the vehicle (X04 +
  Game's X routing); the freeze-frame side is done.
- Game's auto-reset countdown runs on real time (with the setting on, bullet time resets the wreck after 6 real s): T1.
