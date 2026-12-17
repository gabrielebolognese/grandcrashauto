# Grand Crash Auto: the endpoint for AI video makers

Endpoint version: 663 · 2026-12-17

You are a Claude Code agent in a separate project. Your job is to turn the user's video requests into finished
videos of the game. This file explains everything: how to open the game, how to play it, and how to film it.
A different project (the builder) makes the game. Every time the game changes, the builder appends to the
**Changelog** at the bottom and raises the version number above.

**At the start of every session:** fetch this file again
(`curl -s https://grandcrashauto.netlify.app/endpoint.md`). If the version is higher than the last one you read,
read the Changelog first. Re-download the recorder too.

---

## 0. Where things are

| What | Where |
|---|---|
| The game | https://grandcrashauto.netlify.app/ |
| This document | https://grandcrashauto.netlify.app/endpoint.md |
| The recorder (one file, no dependencies) | https://grandcrashauto.netlify.app/endpoint/film.mjs |
| Agent mode (text view + command API) | add `?agent` to the game URL. Add `&autostart` to skip the title screen and `&rec` for a clean screen |
| Version check, live | `gca.version` in the page equals the "Endpoint version" above (both ship in the same build) |

## 1. Rules

- **You make videos; you never edit the game.** If a request needs something the game can't do, film the closest
  version you can. Then tell the user exactly what was missing so the builder project can add it. Include the scene
  you tried and what happened.
- **Only one headless browser at a time on this machine.** The recorder queues itself automatically. Never start two
  recorders at once, and never loop renders back to back without reason.
- Put videos in your project's `videos/` folder, which is the recorder's default.
- Never use `?debug` or internal objects (`gca.raw`) in the scenes you deliver. Stick to the commands below: they are
  the stable contract, and internals can change without notice.
- **If unsure how to show a feature, `try <id>`** (its Codex TRY IT scene: `try H02`, `try F04`), then vary the
  script it prints.

## 2. Quick start (first session, about 5 minutes)

```bash
node -v                      # needs 22 or newer (built-in WebSocket)
ffmpeg -version              # needs ffmpeg on PATH (Windows: winget install Gyan.FFmpeg)
curl -sO https://grandcrashauto.netlify.app/endpoint/film.mjs     # Chrome or Edge must be installed

# 1) rehearse (about 1 min, no video): writes a text timeline and a contact sheet
node film.mjs --dry --seconds 12 --scene "night; fly jumbo agl 9 speed 140; wait 3.5; pitch up 1.6; wait 1.6; split"

# 2) film it (15 s of 1080p takes about 3 min); the MP4 opens by itself
node film.mjs --name low-split --seconds 15 --scene "night; fly jumbo agl 9 speed 140; wait 3.5; pitch up 1.6; wait 1.6; split"
```

Look at the files it writes:
- `videos/<name>-<time>.sheet.jpg`: 16 frames from across the shot. Open it with the Read tool.
- `videos/<name>-<time>.txt`: what the game reported, second by second.

The scene above is **user-approved**: "it's perfect". At night a 747 skims the treetops, lifts its nose and splits
in half. The front half hits first, then the camera follows the rear half crashing through the trees.

## 3. From a request to a finished video

1. **Beats.** Write the request as timed beats. For example: 0–5 s skimming the trees, about 5 s split and
   fireball, about 8 s front half slams in, about 11 s rear half crashes, 11–15 s aerial over the burning wreck.
2. **Scene.** Translate the beats into commands (§6 reference, §7 vocabulary, §8 proven scenes).
   `wait N` sets the timing.
3. **Explore** (optional, when you don't yet know how something looks or behaves). Play it live in Chrome (§5),
   using freeze, the forecast and screenshots.
4. **Rehearse.** Run `--dry`. Read the `.txt` timeline: did the events happen when the beats want them? Check the
   EVENTS line, the pieces in the FORECAST, and `CRASHED/DESTROYED`. Read the `.sheet.jpg`: is the framing right, is
   it readable, is it night, is the subject on screen?
5. **Adjust.** Change wait times, height, speed, time of day or weather, then rehearse again (about 1 min each).
   Two or three rounds is normal.
6. **Film.** Landscape 1920×1080 is the default. Use `--vertical` (1080×1920) for Reels, TikTok and Shorts, and
   `--square` for feed posts.
7. **Verify.** Read the final `.sheet.jpg`. If one moment matters, pull a frame from it:
   `ffmpeg -ss 4.8 -i video.mp4 -frames:v 1 check.jpg`
8. **Deliver.** Give the user the path, a second-by-second description, the scene line you used (so it can be
   re-filmed or varied), and any differences from what they asked for.

**If the user gives you a reference video** (a clip to recreate): build a contact sheet to see what happens,
then map each beat to a command.
```bash
ffmpeg -i ref.mp4 -vf "fps=2,scale=480:-2,tile=4x4" -frames:v 1 ref-sheet.jpg
```

## 4. The game in one minute

- **The world:** a sunny pastel city with a beach on the north shore of the Halcyon Sea (a giant lake ~28 km across),
  and an airport west of the city by its west shore. There is **no world edge**: land goes on forever in every
  direction, with more named seas, rivers, forests, fields, mountains, lakes, and highways with jump ramps (see W01 in
  §13). There's a day/night cycle and weather (clear, clouds, rain, storm, fog, snow).
- **The player can:** drive a car (turbo, jumps, barrel rolls, explode) and fly four planes. In the two big planes
  the player can also walk around the cabin, even while the plane breaks apart.
- **Destruction:** blow up engines one by one, split the plane in half, blow off the tail, tear a wing, or explode
  everything.
- **Crash physics:** pieces keep their momentum, burn, tumble and slide. Fuel fires and secondary explosions follow.
- **Trees break:** a plane or a piece clipping trees knocks them over the way it was moving. A fast, low, hard hit
  smashes them to bits, and they stay broken.
- **Wrecks stay:** after a respawn the old wreck stays where it crashed, and its fires fade slowly over a few
  minutes. The last 2 wrecks are kept (1 on low quality, 3 on high), so a new scene can fly past an earlier crash.
  Pieces more than ~400 m from you settle where they lie and stop simulating (teleports stay smooth); a downed
  airliner's wreck you come back to wakes up within ~200 m, so you can ram it or blow it around again.
- **The camera is automatic and cinematic after a crash.** It follows the pieces, swings to the most interesting
  one (often the rear half), then rises into an aerial view of the wreck. Usually the best footage comes from
  leaving it alone.
- **In the car, only your own car's death cuts to the crash cinematic** (`explode`, or a blast that kills it), once
  per death. Rockets, sticky bombs, tankers and chain reactions around you, even right next to the car or the
  wreck, never cut away: the camera shakes and is **shoved away from the fireball** for half a second (the closer
  and bigger the blast, the harder), so near misses read on screen. Filmable: drive past a car and blow it up with a
  sticky bomb or a rocket at 5–10 m; the shot stays on you and flinches.
- **Sky traffic (P04 busy skies):** hundreds of flights — jumbos, airliners, private jets, prop planes and fighter pairs — fly routes between airports across the world, each with a flight number, destination and people on board. They all show on the map; the nearest are real planes that break apart, fall and crash when hit, farther ones are instanced impostors with blinking strobes. Any id works at any distance (an action promotes the plane on demand), and `board` puts you at any one's controls.
- **Missiles and nukes:** 6 air-defence **turrets**, all up in the mountains north and east of the city (none in the city), each a teleport place. A turret is a pedestal with a rotating head and a launcher box:
  - **Twin turret:** 2 big missiles side by side; S fires one, ALL fires both.
  - **Quad turret:** 4 missiles in a square.
  - **Octo turret:** 8 small missiles in a 4×2 block. ALL fires the salvo, and SPREAD makes them hit different spots.
  - **Nuke turret:** 2 nukes side by side. Everything flying within about 1.8 km of the hit goes, and the trees below are flattened.

  **How to shoot:** on the map, tap a plane, then SHOOT. The map zooms out and the turrets glow with a line to the target; **tap a turret on the map** and you are in its control room, looking from behind it.
  - Aim with drag, A/D/W or the arrows, or press **AUTO LOCK (L)** to swing onto the target. Press S to fire. **No lock is needed.**
  - **Aiming:** the target always has a box around it. A **red box** (with a dashed line from the circle to it) means no lock; bring it **into the circle** and the box and circle turn **green** = locked. The circle is the lock zone itself (about 8.5°). You start a little off the target, so you aim it yourself (or press AUTO LOCK). Off screen, a red arrow at the edge points to it.
  - While you are in the control room your own plane waits in the air exactly where it was, and carries on when you press BACK.
  - Missiles have a real exhaust: a flickering **flame** behind the nozzle and a continuous **white smoke trail** along the exact path they flew (it widens, drifts and fades over about 3 s; 5 s for the nuke). No more dotted blobs behind fast missiles. From far away they also carry a bright flare, especially at night. Replays show the trails too.
  - After you fire, the camera follows the missile with it **in the centre of the screen**, from three-quarters behind (flame and smoke in profile). NUKE CAM keeps the nuke centred too.
  - Locked (green), it **always hits**; the same keys then pick where (nose, tail, a wing, an engine).
  - Without a lock the missile flies straight and the keys steer it. Its seeker locks on if the plane comes in front of it.
  - Each S fires again. BACK returns to your car or plane while the missiles keep going.
  - REPLAY in the control room shows the missile run and the plane you shot going down. If you crash **your own** plane afterwards, the replay is about **your** plane (the plane you shot gets its own "Hit plane" pass). Flying, you can also RAM a sky plane on autopilot, or just crash into one.
  - **Your camera stays yours:** when a plane you shot, nuked or rammed blows up, your camera no longer cuts away to it (only your own plane's explosion gets the crash cinematic).
  - **WATCH IT** (map: tap a plane, next to RAM IT; flying only): your plane flies in **formation** beside and a little behind that plane (its heading, its speed) and your camera looks past your plane at it. Distance: about 14 of its lengths (0.7–1.2 km), and **about 2.7 km while a nuke is on its way** (the blast destroys planes within about 1.3 km), so you see the explosion from your plane and survive it. A plane slower than yours (a prop plane): your plane loops back and passes it again. After the hit your plane flies on straight, the camera stays on the falling plane. **STOP WATCHING** (button column on the right) ends it; RAM IT replaces it. A jumbo turns slowly: if the plane flies the other way, settling into formation takes 20–30 s.
  - The missile cameras are steady: no zoom pumping or flicker while you follow a missile or watch the plane go down, and a salvo no longer strobes the screen.
  - **Camera switches (C, the camera cycle, or the ☢ / 🎯 chips in the top bar; in a car or a plane):** **NUKE CAM / MISSILE CAM** rides your newest nuke or missile in flight (also one fired from the map with NUKE, or after BACK), then follows the plane it hits all the way down. **HIT PLANE CAM** follows the sky plane you just rammed, crashed into or shot. Your own plane waits in the air while you watch; C goes on to your next camera, BACK returns. While you watch (and in the control room, and during a replay) the top menu bar and the Explode / Reset buttons are hidden, so nothing covers the view or the camera controls.
  - After a ram, the replay shows **both planes**, with a whole pass on the plane you hit (camera "Hit plane").
- **Towers:** 7 crashable towers in the countryside around the city, each a teleport place:
  - **Medieval:** `tower-keep` Old Keep (round, battlements, red flag) · `tower-watch` Watchtower (square, timber lookout) · `tower-redroof` Red Roof Tower.
  - **Fantasy:** `tower-wizard` Wizard's Spire (purple hat, floating glowing crystal) · `tower-crystal` Crystal Spire (glowing prisms) · `tower-moon` Moon Tower (white and gold, floating rings) · `tower-sky` Sky Citadel Spire (about 210 m, a landmark with a beacon).
  - A plane crash, a missile, a nuke or a car blast close by brings one down: everything above the hit topples the way the hit was going, and a low hit drops the whole tower.
  - Fantasy crystals and beacons glow, much brighter at night.
- **The beach concert** (west end of the beach) has a big crowd and a band. A crash there knocks people flying and sends the rest running and screaming, and the stage collapses: it is no longer an indestructible block.
- **Cockpit and wing views** look freely in 360° (drag), and stay where you looked.
- **Passengers and crew** (airliner, jumbo, private jet):
  - About a third of the seats are taken, by the same people in the same seats every flight.
  - Most wear seatbelts. Their reactions are fixed: after an engine blast, the window seats by that engine panic, stare at it and scream (mildly), and the rest of that side looks worried. A split, tail blast or explosion makes everyone panic, then brace. A spin or dive keeps them braced, with the odd scream.
  - Two flight attendants walk the aisles, and a few passengers are out of their seats. They have your physics: they get thrown around in a spin, float in a dive, get sucked out of a torn end, and fall.
  - Visible when you walk inside, or up close once the airframe is torn open.
- **Cartoon tone:** people get knocked over comically and there is no gore. Keep requests in that spirit.

| Plane | `fly` name | Engines | Stall speed | Cruise | Top speed | Notes |
|---|---|---|---|---|---|---|
| Prop plane | `prop` | 1 | 85 km/h | 210 km/h | 340 km/h | small, light, agile |
| Private jet | `jet` | 2 | 170 km/h | 520 km/h | 920 km/h | fast |
| Airliner | `airliner` | 2 | 215 km/h | 520 km/h | 980 km/h | walkable cabin |
| Jumbo (747) | `jumbo` | 4 | 245 km/h | 540 km/h | 1050 km/h | the biggest crashes, walkable cabin, the default |

**The throttle sets the speed:** Shift / Ctrl (or + / −, PageUp / PageDown, the slider on phones, `throttle 0..100`) and the plane really speeds up or slows down. Full power reaches the top speed in about 15–20 s (a jumbo goes from 540 to about 1040 km/h). Idle slows it down toward about 1.3 × its stall speed, like airbrakes. Planes spawn at the throttle that holds their cruise speed.

Speeds in commands are in m/s unless you add `kmh` (`speed 140` = 504 km/h, `speed 300 kmh`).
Engines are numbered 1 to 4 from left to right as seen from the cockpit.

## 5. Playing live in Chrome (Claude in Chrome)

Live play is for **understanding and tuning**. For the final video use the recorder, which is smooth, frame-exact
and 1080p.

1. Open a new tab on `https://grandcrashauto.netlify.app/?agent&autostart`. Add `&rec` if the user will watch or
   screen-record. The game loads in 5–15 s, then you are in a car in the city.
2. **Read** the game as text, not from screenshots. A text panel sits bottom-left. Better: run `gca.state()` with
   the JavaScript tool, which returns the same text (format in §9). `gca.json()` gives the same as data.
3. **Act** with the JavaScript tool: `gca.do("fly jumbo agl 30; wait 3; split")`. It returns what each command did
   plus the **forecast**.
4. **Turn-based play** (the best way to tune):
   - `gca.do("freeze")` stops the world.
   - Queue commands, for example `gca.do("pitch up 1.5; wait 2; split")`. While frozen, the reply forecasts
     the outcome: "+2.0 s split at 48 m … front section hits the ground ≈ +3.6 s".
   - `gca.do("run 3")` plays exactly 3 s, then freezes again.
   - Read `gca.state()` and take a screenshot.
5. **Keys** also work after a click on the game. A tap counts as holding the key for 1 s, and taps add up.
   - Planes: S nose up · W nose down · A/D bank · Q/E rudder · M split · T tail · 1–4 engines · X explode
   - Always: F4 freeze/unfreeze · `.` steps 1 s · Backspace releases everything · C camera · K slow-mo · F8 recording mode
6. **Screenshots** show the look: lighting, framing, how big the fire is. The text gives the numbers.
7. **Background tabs:** the game keeps simulating when its tab is in the background (agent mode has a worker clock),
   but it only draws while the tab is visible. Bring the tab to the front before a screenshot.
8. Commands are plain JavaScript calls. Nothing in the game opens alert or confirm dialogs.

**Recording mode** (`&rec`, the F8 key, the god menu's ● item, or the command `rec on`) shrinks every button and stacks them
in one corner so the screen stays clear. It only matters when someone records the live screen. The recorder films
the 3D view directly, so its videos never contain any buttons.

## 6. Command reference

`gca.do("a; b; wait 2; c")`:
- `;` or a newline separates commands.
- `wait N` delays **everything after it** by N seconds of game time. Waits add up.
- Commands before the first `wait` run immediately.
- Numbers are metres, seconds and m/s.
- `gca.help()` prints the in-game version of this list.

**World**

| Command | Effect |
|---|---|
| `night` · `day` · `sunset` · `dawn` | sets the clock to 23:00 · 12:00 · 19:18 · 06:12 |
| `time 21:30` | any time of day |
| `weather clear` | also `cloudy`, `overcast`, `rain`, `drizzle`, `storm`, `fog`, `snow`, `auto`. With `auto` (the default) the weather drifts on its own, so set `clear` when the look must be predictable |

**Start**

| Command | Effect |
|---|---|
| `fly jumbo` | starts in the air. Options can be combined in any order: `agl 25` (metres above the ground) · `speed 140` / `speed 500 kmh` · `heading 90` / `heading n` (also e, s, w) · `over forest` / `over city` / `over sea` · `at X Z` |
| `fly jumbo agl 9` | **any `agl` below 150 starts over a forest along a straight stretch** and keeps terrain-following at that height, with the gear locked up. 9 m is just above the treetops. Without `agl` the plane starts 380 m up, east of the city, heading toward it |
| `switch airliner` | swaps the plane type in mid-air |
| `car` | back in the car |
| `places` · `teleport <id>` | lists every place with its id · jumps to one (G02: 1–2 s behind a warp, `wait 2` after it). **Nothing is locked**: every place works from the first second, discovered or not, in a car, a plane or on foot (the city places `garage airport beach downtown park highway jump concert` = `city.<name>`, the highway / terrain places generated so far, and every registered place: biomes, airports, seas, towers, wonders). Cars roll in at 60 km/h on a road; `alt 500` / `3000` / `10000` / `meteor` pick the arrival (see G02) |

**Flying (controls)**

| Command | Effect |
|---|---|
| `pitch up 1.5` · `pitch down 2` | nose up or down for N s. An optional third number sets the strength, 0–1 |
| `climb 2` · `dive 2` | the same thing |
| `bank left 1` · `bank right 2` | roll for N s |
| `bank 30` | holds a 30° bank, + = right (`bank off` releases it) |
| `yaw left 1` | rudder |
| `stick <pitch> <roll> <s>` | both axes at once, each −1..1 |
| `throttle 80` | also `max`, `idle`, `+10`, `-10`. The speed follows within seconds: `max` = the top speed, `idle` = slow down |
| `release` | centres everything |

With the stick centred, the assists hold the flight path and keep the wings level.

**Missiles, nukes, sky traffic**

| Command | Effect |
|---|---|
| `traffic` · `traffic 50` · `traffic count` · `traffic density 0..3` | the nearest 20 (or 50) sky planes of any tier: #number (`*` = a real plane now), type · flight · destination, people on board, height, heading, speed, distance · the totals · sky density off / light / normal / busy / holiday (P04) |
| `board nearest` · `board 3` · `board jumbo` | take that sky plane's controls at its altitude and speed (P04) |
| `sites` | lists the turrets: id, kind, missiles ready |
| `shoot nearest` · `shoot 3` | into the control room of the best turret (the nearest ready one, or `from twin|quad|octo|nuke` or a turret id), aimed and locked, and fires. Options: `2` (missiles) · `all` (salvo) · `spread` (different spots) · `aim nose|front|middle|rear|tail|left|right|engine` (where the first one hits). The camera rides behind the first missile, then watches the plane go down |
| `shoot` (already in a control room) | fires again with the same rule |
| `steer <u> <v>` | moves the first missile's hit point: u = −1 left wing … +1 right wing, v = −1 tail … +1 nose |
| `back` | leaves the control room (missiles keep homing) |
| `ram nearest` · `ram 3` · `ram off` | flying: your plane's autopilot flies into that sky plane. It turns into you near the end, so a ram really connects |
| `shootdown nearest` · `shootdown 3` · `shootdown off` | **SHOOT DOWN** (P02): a fighter jet's autopilot converts onto the plane's tail, brakes into a firing slot 250 m behind it, a 2.6 s CINE shot, then YOUR CONTROLS with it locked and the gun up (30–60 s). Not in a jet: you become a Viper first (from the car / on foot: 4 km behind it). Options `with viper|hammerhead|wraith`, `slot 400`. Phases in `fstate intercept`: pursue → close → slot → cine → yours |
| `nuke nearest` · `nuke 3` · `nuke beach` · `nuke x z` | a nuke from the Nuke turret at a sky plane, or an airburst over a place. Each of its 2 tubes reloads in 120 s |
| `watch nuke` · `watch missile` · `watch hit` · `watch off` | camera switches: ride your newest nuke / missile in flight (then follow the plane it hits down) · follow the sky plane you just hit or rammed · back to your view (`back` also works). Your plane waits while you watch |
| `watch 3` · `watch nearest` | **WATCH IT**: your plane flies in formation beside that sky plane (≈ 1 km; ≈ 2.7 km while a nuke is on its way) and your camera looks at it. `watch off` stops it. Give it 20–30 s to settle before the money shot |

Plane numbers change every session, so scripted scenes should use `nearest`. Turrets reload tube by tube (Twin 35 s, Quad 22 s, Octo 12 s, Nuke 120 s).

**Crash on a target** (the easy way to aim a crash)

| Command | Effect |
|---|---|
| `fly jumbo target concert` | spawns the plane on a straight dive that **crashes into the target**. A homing autopilot keeps steering into it, so it really hits. Options: `in 14` (seconds until impact, default 14) · `from s` (approach direction n/e/s/w or degrees; default: from the sea for coastal targets, else from the east) · `speed 110` · `agl 200` (start height, which sets how steep the dive is; default about a 10° dive) |
| targets | towers (`wizard`, `keep`, `moon`, `sky citadel` …: aimed at 60 % of their height, so the top comes down) · `concert` (between the stage and the crowd: takes both) · `stage` · `crowd` · `city` (downtown) · `beach` · `airport` · `park` · `garage` · `highway` · `jump` · any place from `places` · or `x z` absolute coordinates |
| `target concert` | already flying: home on a target from where you are (it dives into it) |
| `target off` | stop homing |

The text view's AUTO line shows `HOMING on <target> (distance, seconds left)`, and the FORECAST predicts the impact.

**Autopilot**

| Command | Effect |
|---|---|
| `alt 30` | terrain-following height above the ground |
| `heading 270` | turns the short way and holds that heading |
| `speed 120` | holds that speed |
| `level` | wings level |
| `ap off` | turns everything off. Each hold also turns off on its own: `alt off`, `heading off`, `speed off` |

**Destruction**

| Command | Effect |
|---|---|
| `split` | the plane breaks in half at the middle |
| `tail` | blows the tail off. A fire then grows and explodes the plane later; the TIMERS line counts it down |
| `engine 1` … `engine 4` | blows up that engine. Only while the plane is still flying: after a crash or a hard landing it does nothing |
| `wing left half` · `wing right far` | tears the wing in half (an unrecoverable spin after about 30 s; TIMERS counts it) · tears off just the tip. The break catches fire, with smoke and light: a lost tip burns about 15 s, a wing torn in half keeps burning, and the falling piece burns about 8 s |
| `explode` | one big explosion |
| `gear up` · `gear down` | landing gear |
| `respawn` · `retry` | reset · retry in the air |

**On foot** (airliner and jumbo, in flight or in the wreck)

| Command | Effect |
|---|---|
| `walk` | leave the seat and walk in the cabin. Walking is about 3.6 m/s inside (5.4 running) and twice that outside the plane. In first person the view bobs with each step and your hand swings in the lower right, Minecraft-style, and shows in the footage. To walk with commands, use `hold moveY 1 3` (forward 3 s; −1 = back) and `hold moveX 1 2` (right; −1 = left) |
| `window` | look out of the window |
| `view` | switch between first and third person |
| `pilot` | interact or sit |
| `flyagain` | back to flying |

**Car**

| Command | Effect |
|---|---|
| `gas 3` | accelerate for 3 s |
| `brake 1` | brake |
| `steer left 0.5` | steer, optional strength 0–1 |
| `handbrake` | handbrake |
| `turbo 2` | turbo for 2 s |
| `barrel left` | barrel roll (in the air off a ramp) |
| `explode` · `reset` | blow up the car · reset |

**Camera**

| Command | Effect |
|---|---|
| `cam` | next view |
| `cam chase` · `cam cockpit` · `cam wing` · `cam orbit` | a specific plane view (`hood` is car only) |

During the automatic crash camera, `cam` **ends that cinematic** and returns to a normal view. Only use it when you
want to cut it short.

**Replay**

| Command | Effect |
|---|---|
| `replay` | **In a plane (Classic):** after a crash, replays the last ~14 s. **In a car, as the hero, on foot, in a truck / ship / machine: Replay 2.0 (F12)**: an auto-edited broadcast replay of the last big moment (chase → ground lens with 0.25× slow-mo on the hit → top shot with a ghost trail → title card); see F12 for `replay angle / save / saved / export / auto`. Classic plane replay: **One camera per pass, complete**: the whole clip plays from one camera, and the next pass switches to the next camera. Order: Chase, Hit plane (only after a ram, a mid-air crash or a missile shot: a whole pass on the other plane), You (only if you were walking), Side (a spectator beside the big moment), Ground (a spectator on the ground near the crash site), Orbit, Tail, Top. The plane looks intact until the moment it broke, and fires appear only when they started. Slow motion around the main moments (engine blasts, the split / tail / total explosion, the first hard impact) |
| `replay next` · `replay restart` · `replay stop` | next camera, starting the clip again from the beginning · the same camera from the start · stop |

**Time**

| Command | Effect |
|---|---|
| `slowmo 0.3 3` | ×0.3 speed, easing back to normal over 3 s |
| `timescale 0.5` | constant speed, 0.05–2 |
| `freeze` · `go` | stop the world · resume |
| `run 2` | play 2 s, then freeze |
| `cancel` | clears queued commands |

**Weapons** (part 4, X01: details in §13)

| Command | Effect |
|---|---|
| `weapon rocket` · `weapon list` · `weapon next` | pick a weapon of what you control: `mg rocket minigun homing grenadeLauncher stickyBomb laser bomb` · X03 guns: `twinMg` (car hood pair) `heliGun` (see `guns`) |
| `trigger 2` · `trigger tap` · `trigger alt 1.5` · `trigger both 1.4` | hold FIRE 2 s · one shot · hold ALT (zoom / lock / detonate) · FIRE + ALT = everything at once |
| `aim nearest car` · `aim nearest plane` · `aim #3` · `aim X Y Z` · `aim off` | point every weapon at a target / point, until `aim off` |
| `loadout car mg,rocket,homing` | the weapons of a host (car, plane, foot, …) |

Hits go through the destruction core: anything that can break, breaks.

**Interface** (live play only)

| Command | Effect |
|---|---|
| `rec on` · `rec off` | recording mode |
| `panel off` · `panel on` | hide or show the text panel |
| `menu` | main menu |

**Registry commands** (part 4: work for everything any feature registers, from the moment it lands)

| Command | Effect |
|---|---|
| `registry` | lists everything registered (features, Become / Spawn / Teleport entries, Codex pages, commands, keys, HUD buttons), each with the feature that owns it |
| `become <id>` | become anything registered, at the same place, speed and height: `become car`, `become plane.jumbo` (planes appear at least 120 m up at cruise speed), `become foot` (you step out of the car, or jump out of the plane and skydive; on foot `explode` is a self-destruct blast that throws you into the air, `interact` next to your car gets you back in), later `become hero` … Options `agl 300`, `speed 90`. `become` alone lists the ids |
| `spawn <id> [xN] [ahead M \| sky \| at X Z]` | spawns anything registered in front of you (`ahead 40` = 40 m ahead), raining from the sky around you (`sky`) or at absolute X Z. `x40` = forty of them, spread so they never overlap. `spawn` alone lists the ids |
| `teleport <place> [alt ground\|500\|3000\|10000\|meteor] [foot]` | any registered place or map place, whatever you are (the old syntax still works). G02: a warp of 1–2 s (`wait 2`), cars roll in at 60 km/h on a road, planes arrive level at cruise, `alt meteor` rides a fireball into the place |
| `teleport at X Z` | absolute coordinates, whatever you are. Options `alt 300` / `agl 300` (arrive in the air), `heading 90` (0 = north, 90 = east), `speed 120`. A plane arrives flying. Also `teleport biome <key>`, `teleport random [ring N]` |
| `places [category]` | every place you can teleport to, with ids, by category (cities, airports, biomes, wonders, islands, towers, sites, roads) |
| `try <codexId>` | runs the TRY IT demo of a feature's Codex page (`try H02`, `try core.split`, or a word of its title: `try split`): the scene is set up behind the warp (`wait 3` after it) and the reply prints the script it ran. **Every part-4 feature id works** (`codex` lists them) |
| `codex [search]` · `codex tour 5 42` | every Codex page (id, title, NEW) · a SURPRISE TOUR: 5 seeded TRY IT scenes back to back, 20 s each, title cards between (same seed = same reel; see G11 in §13) |
| `keys` · `keys hero` | every key, pad button and phone slot of the current (or a named) mode |
| `fstate` · `fstate damage` | every feature's live state as one readable line each (the same data as `gca.json().features`); the filter matches feature keys, else the values inside them (`fstate pileup`) |

New features add their own commands; `gca.help()` lists them grouped by feature and section 13 documents each one.

**JavaScript API (`window.gca`)**

| Call | What it does |
|---|---|
| `gca.do(cmds)` | runs commands (alias `gca.run`) |
| `gca.state()` | the text view (alias `gca.text()`) |
| `gca.json()` | the same as data, plus `control` (`{ playable, mode }`: what you are) and `features` (each feature's live state) |
| `gca.help()` | the command list |
| `gca.places()` | the map places |
| `gca.version` | the endpoint version |
| `gca.ready()` | true once the game has booted |
| `gca.freeze()` · `gca.step(s)` · `gca.cancel()` | freeze · play s seconds then freeze · clear the queue |
| `gca.film.start()` | filming: the game now only moves on `frame` or `advance` |
| `gca.film.frame(dt = 1/30, jpegQuality = 0.94)` | advances exactly dt and returns that frame as a JPEG data URL |
| `gca.film.advance(n, dt)` | advances n frames without capturing them |
| `gca.film.stop()` | back to live |

## 7. What requests mean in commands

| The request says | Use |
|---|---|
| "drastically low", "skimming the trees", "hugging the ground" | `fly jumbo agl 9` (forest start). Around 5 clips the trees; 20–30 is low but clear |
| "crash it into the concert / the city / the beach" | `fly jumbo target concert in 14` (or `target city` while flying) |
| "low over the city", "between buildings" | `fly airliner agl 120 over city` |
| "over the ocean", "along the beach" | `over sea` (starts off the south coast, heading west along the beach) |
| "lift it a bit", "pull up" | `pitch up 1.5`; 1–2 s is a gentle lift and 3+ s a steep climb |
| "nose dive" | `pitch down 2`, or `dive 3` from higher up |
| "split in half", "breaks apart" | `split` |
| "tail rips off" | `tail` |
| "engine explodes" / "engines one by one" | `engine 1` / `engine 1; wait 3; engine 2; …` |
| "wing comes off", "death spiral" | `wing left half` (spins in about 30 s) or `wing left far` (just the tip) |
| "at night", "sunset", "golden hour", "at dawn" | `night` · `sunset` · `time 18:45` · `dawn` |
| "in a storm", "foggy", "snowing" | `weather storm` · `weather fog` · `weather snow` |
| "slow motion" | `slowmo 0.3 3` at the moment it should start |
| "from the cockpit" / "wing view" | `cam cockpit` / `cam wing`, sent before the crash |
| "show it again from another angle" | `replay` after the crash; one pass is about 14–20 s (longer with slow motion), so film long enough. For a specific angle, add `replay next` the right number of times right after `replay` (Chase is first) |
| "someone walking inside while it crashes" | `walk` (airliner or jumbo) a few seconds before the destruction |
| "car jump" / "barrel roll" | car scenes are less proven than plane scenes, so rehearse them. `car`, then `gas` / `turbo` / `steer`, and `barrel left` while airborne. The city has one ramp you can always teleport to: `car; teleport jump` (Big Jump). The bigger Mega Jumps are out on the highways and need driving there first |

## 8. Proven scenes (copy, then vary)

| Name | Scene | Length | What you get |
|---|---|---|---|
| **Low split (user-approved)** | `night; fly jumbo agl 9 speed 140; wait 3.5; pitch up 1.6; wait 1.6; split` | 15 s | 0–5 s skimming the treetops along a highway at night. About 5 s split and fireball. About 8 s the front half slams in. About 11 s the rear half crashes through the trees. 11–15 s aerial over the fire |
| Night tree-skim, longer run-up | `night; fly jumbo agl 22 speed 150; wait 6; pitch up 2; wait 2; split; wait 6; replay` | 25 s | more skimming before the split, then the replay angles |
| Wing-off death spiral | `fly airliner agl 700; wing left half; wait 32; cam` | 45 s | a slow loss of control, then a spin into the ground |
| Engines one by one | `fly jumbo; engine 1; wait 3; engine 2; wait 3; engine 3; wait 3; engine 4` | 20 s | four separate explosions, then a powerless glide |
| Walk while it splits | `fly jumbo agl 500; walk; wait 4; split` | 15 s | in the cabin when it tears open |
| Shoot down the nearest plane | `shoot nearest aim left; wait 14; replay` | 30 s | missile cam from launch to impact (left wing), the airliner breaks and falls burning, then the replay |
| Octo salvo | `shoot nearest from octo all spread` | 20 s | 8 small missiles streak up and hit all over the plane |
| Nuke a jumbo | `shoot nearest from nuke` | 30 s | the nuke leaves the turret, then a blinding flash and a fireball; every plane nearby breaks apart |
| Shoot it down (P02) | `fly wraith agl 1800 speed 900 kmh; wait 1; shootdown nearest; wait 45; trigger 2.5; wait 2; watch hit` | 60–80 s | afterburner pursuit, the conversion onto its tail, speed brakes out, the letterbox CINE past your canopy, then your gun burst and the plane going down (fire when `fstate intercept` says `yours`) |
| Mid-air ram | `fly jumbo agl 1700 speed 170; wait 2; ram nearest` | 30–40 s | your jumbo hunts a sky plane and they collide |
| Ram, then follow the victim down | `fly jumbo agl 1700 speed 170; wait 2; ram nearest`, after the hit `watch hit; wait 12; watch off; replay` | 50 s | the airliner you hit falls burning toward the sea; then the replay, including its "Hit plane" pass |
| Watch the nuke from your plane | `fly jumbo agl 1700 speed 170; wait 2; watch nearest; wait 25; nuke nearest`, then wait for the hit | 40–80 s | your jumbo in front, the plane you watch beyond it; the nuke blast goes off ≈ 2.7 km away, your plane survives it and keeps the camera on the falling wreck |
| Ride the nuke | `nuke nearest; watch nuke` | 30–60 s (longer when the plane is far from the turret) | a side chase of the striped nuke over the mountains, the blast, then the plane going down (best at `night`: the fire trail glows) |

| Jumbo into the Wizard's Spire | `fly jumbo target wizard in 10` | 20 s | the jumbo hits the spire high up, the purple-hatted top topples with its glowing crystal |
| Night crash into the Sky Citadel | `night; fly jumbo target sky citadel in 14` | 25 s | the glowing 210 m spire lit up at night, the jumbo slices through it |
| Jumbo into the concert | `fly jumbo target concert in 12` | 20 s | in from the sea, slams into the beach concert: the stage collapses, the crowd is thrown, the band falls |
| Tail off over the city | `fly airliner agl 250 over city; wait 4; tail; wait 1; cam` | 20 s | the tail goes, and the plane falls into the city |
| Bus juggle (H03, new: not filmed yet) | `day; hero at park agl 2; hero combo nearest car; wait 4; slowmo 0.4` | 10 s | Kestrel lunges, chains four punches with white impact frames, the uppercut throws the car and everything near it up, he blinks above it in slow-mo and hammer-fists it into a crater |
| Triple ascend (H04, new: not filmed yet) | `dusk; hero at downtown agl 0; wait 2; hero cam orbit; wait 1; hero form gold; wait 3; hero form blue; wait 3; hero form violet; wait 4` | 14 s | three transformations in a city street (low slow-mo orbit, glowing cracks, rocks rising, the aura shell and floating hair), each burst bigger: the last throws six bolts into the parked cars, bursts the windows on the block and raises a violet cloud vortex overhead |
| Inside job (H06, new: not filmed yet) | `day; fly jumbo agl 1200; wait 1; hero; wait 1; hero board nearest; wait 4; hero smash out; wait 3; hero beam charge 2 at nearest plane; wait 5` | 16 s | you leave your jumbo as Kestrel (it flies on empty), he swoops to its window and crashes into the aisle among screaming passengers, the hull bursts, the decompression drags him out, the jumbo splits behind him, the Nova Beam finishes it |

The forest start is the same spot every time (a fixed search), so a scene looks almost the same on every take.

## 9. Reading the text view (`gca.state()`)

Real output from the low split, one second after the split:

```
GRAND CRASH AUTO · AGENT VIEW · t 12.2 s · FILMING (frame-exact) ×1.00
WORLD   23:09 night · weather fewClouds
YOU     PLANE · Jumbo (747) · DESTROYED (5 pieces)
HELD    nothing — stick centred (assists hold the flight path, wings level)
AUTO    terrain-follow 9 m
FORECAST (same physics, your held keys + autopilot + queue; nothing else changes)
  rear section (tail): 49 m up, 111 m/s → hits the ground in ≈ 1.8 s at ≈ 110 m/s
  piece (fuselageFwd): 6 m up, 9 m/s → hits the ground in ≈ 1.2 s at ≈ 17 m/s
  front section (cockpit): 34 m up, 26 m/s → hits the ground in ≈ 2.4 s at ≈ 45 m/s
EVENTS  [11.5] impact: groundCrash on ground at 37 m/s · [11.5] 💥 explosion (secondary) · [11.5] airframe tore (3 pieces)
KEYS    …
```

| Line | Meaning |
|---|---|
| line 1 | `t` is the game clock in seconds; EVENTS and QUEUE use it. Then LIVE, FROZEN or FILMING |
| `WORLD` | time of day and weather |
| `YOU` | the vehicle and its phase: flying / CRASHED / DESTROYED (n pieces), plus damage (tail lost, wing torn, engines out) and whether you're on foot |
| `NOW` | while flying: height above the ground, speed, climb rate, pitch, bank, heading, throttle, ⚠ STALL |
| `HELD` | controls being held, with the seconds left |
| `AUTO` | the autopilot holds that are on |
| `INTERCEPT` | only while a SHOOT DOWN runs (`shootdown nearest`): `INTERCEPT pursue · Airliner #3 · 6.2 km · dv +120 km/h · 14 s` = phase (`pursue` → `close` → `slot` → `cine` → `yours`), target and its `#`, range, `dv` = your speed − its speed (+ = closing), seconds in the phase. `close` / `slot`: metres off the firing slot (and how far behind it the slot is). `cine`: seconds to YOUR CONTROLS. `yours`: LOCKED or not, the kill window left and the fire commands. Each phase change is also an EVENTS entry (`INTERCEPT → close · Airliner`) |
| `FORECAST` | the **real physics run ahead as a ghost copy**. It covers the controls you hold, the autopilot and the queued commands (split, tail…). It reports when and where the plane, or each piece, hits the ground and how fast. Trust it to within about 0.2 s |
| `TIMERS` | countdowns: wing-spin onset, the tail fire exploding the plane, out of the map |
| `QUEUE` | commands still waiting, with their times |
| `EVENTS` | the last few things that happened (split, impacts, explosions, touchdown…) |

## 10. The recorder (`film.mjs`)

| Option | Default | Meaning |
|---|---|---|
| `--scene "<cmds>"` / `--scene-file f.txt` | (required) | the commands. The scene starts 0.6 s before the first frame |
| `--seconds N` | 15 | length of the shot |
| `--fps N` | 30 (15 with `--dry`) | frames per second |
| `--size WxH` / `--vertical` / `--square` | 1920x1080 | 1080x1920 · 1080x1080 |
| `--name low-split` | `scene` | file name: `videos/low-split-<time>.mp4` |
| `--out path.mp4` | | exact output path |
| `--dry` | | rehearsal: small and fast. Writes the timeline and contact sheet, no MP4 |
| `--quality low\|medium\|high` | medium | keep medium (see §11) |
| `--preroll S` | 0.6 | game seconds played before frame 0 |
| `--log-every S` | 1 (0.5 with `--dry`) | gap between text snapshots in the `.txt` |
| `--url URL` / `--local` | the live site | `--local` = http://localhost:5999/, the builder's dev server |
| `--no-open` · `--no-sheet` · `--keep-frames` | | don't open the video · no contact sheet · keep the JPEG frames |
| `--chrome path` | auto | the browser executable (or set `CHROME_PATH`) |

**What it writes** (next to the video):
- `.mp4`: H.264, yuv420p, CRF 17, faststart. Upload it as is.
- `.sheet.jpg`: 4×4 frames, left to right then top to bottom, at the times listed in the log.
- `.txt`: the scene, the game's replies, `gca.state()` every `--log-every` s (headed by shot time), and page errors.

**How it works:** headless Chrome loads the game with `?agent&autostart&quality=medium`. The game switches to film
mode, where it only moves when told to, and every frame advances exactly 1/fps s. The video is smooth no matter how
slow the machine is. 1080p takes about 0.4 s per frame, so a 15 s shot is about 3 minutes; vertical 1080×1920 is
about the same. Frames come straight from the 3D view: no buttons, no text panel. Chrome's window-occlusion tracking is off, so a
locked or sleeping Windows screen should not stall a long render.

**Troubleshooting**

| Message | Fix |
|---|---|
| "waiting for it to finish…" | another headless run is using the browser slot. It continues by itself |
| "no gca.film (older than the recorder)" | the site hasn't redeployed yet. Wait a few minutes, or ask the user |
| "ffmpeg not found" / "no Chrome / Edge found" | install it, or pass `--chrome` |
| the first frame looks odd (camera still swinging in) | `--preroll 1.5` |
| a take differs from the rehearsal | small details vary (debris, fire); re-run once. Always judge the real take by its own `.sheet.jpg` |

## 11. Known limits

- **No sound** in recorded videos yet. Add music or sound in editing if the request needs it.
- **Use quality `medium`.** `high` adds a bloom glow that headless Chrome sometimes captures half-drawn.
- **Takes are almost repeatable, not exactly.** The big events (when the split happens, which half hits first) repeat
  closely; debris, sparks and fire shapes vary.
- Weather `auto` drifts over time. Set `weather clear` (or whatever you need) when the look matters.
- Keep shots under about 60 s; the frames sit on disk until the MP4 is assembled.
- `wait` counts game time. During `slowmo`, real time slows down but `wait` still counts game seconds.
- **If frames stutter** (live play or a slow take), run `perf` (or `gca.perf()` in `?agent`) right after and report its
  output with the scene: it names the system / feature that ate the frame.
- **Wrecks stay in the world for the whole session** (settled wrecks freeze in place, they don't despawn). Start each
  take with `cleanup` (and `despawn all` for spawned items) when you need an empty road; `bodies` prints the physics
  counters.
- **Long sessions:** memory growth is checked by 50-cycle torture loops (explode, teleport, Become, spawn, a long
  flight). If a long recording gets slower over time anyway, run `mem` and report its output with the scene.
- **Phone presets show fewer people and fragments** (crowds and traffic × 0.5, debris × 0.6, ragdolls × 0.75, a nearer
  far view): film on desktop `medium` (or `high`), never with a phone user agent. `phone` prints the tier in use.

## 12. The contract

**Stable:**
- every command and option in §6
- `gca.do / state / json / help / places / version / ready / film.*`
- the recorder's flags and outputs

**Can change without notice:** anything under `gca.raw`, `?debug` and the game's internals.

The builder project adds a Changelog entry **with every game change** and raises the version by one. Even a change
that doesn't touch the commands gets an entry, so you know what's new to film.

## 13. Part 4 features (god mode, endless world)

Part 4 is being built by eight parallel builder terminals over several days, so new features arrive often. Each
feature below lists what it is, its commands and a filmable scene. This section is generated: it grows with every
update, so re-read it whenever the version goes up.

**The god menu** (Tab, pad View, ☰ on phones; see G01 below) holds every item the features register: lines below
that say "God menu ▸ …" or "Tab → …" are cards in it. For filming, prefer the command listed with each feature (every
card also shows its gca command); `registry` prints every registered god item with its owner.

<!-- features:begin -->

### B01 · Lake City

What it is: **the start city, Coastline, sits on the north shore of the Halcyon Sea**, a freshwater sea ~25 km across
(its far shore is a blue line on clear days). The city, beach, promenade, sea wall, Fishing Pier, lighthouse and
Coastal Bridge are unchanged; the water reads as a lake (greener teal, softer waves, choppier only in storms; lake
mist on some mornings). New on the waterfront, west → east:

- **Ferry Terminal** right where the promenade ends: a plaza, a 100 m pier and a **lifting linkspan**. A car ferry
  (86 m, 12 cars on its open deck) loads here and leaves **every 6 minutes**; while the berth is empty the linkspan
  tilts up 15°: a launch ramp. Turbo down the pier as the ferry pulls out and land on its deck (or in the sea). The
  ferries cross the Halcyon Sea at 14 kn to the **Far Shore Ferry** landing and come back (several are always out on
  the water, each trailing a white V wake; at night their navigation lights show across the sea). Ram one, bomb one: it lists, burns, the deck cars
  fly off and it goes down by the stern. Near the terminal a **⛴️ Board the ferry** button (car or on foot) puts you
  on the deck of the one at the berth.
- **Marina** east of the Fishing Pier: floating docks (a main walkway + 4 fingers 90 m long), 24 moored boats
  (runabouts, sail yachts with 14 m masts, motor yachts) bobbing, mast lights at night. Boats shatter into chips,
  masts topple, hulls slide under in 8 s; dock sections tip into the water.
- **Fuel dock** next to the last finger: 8 fuel tanks on a pier + a fuel barge. **One hit and it chains: 9 blasts over
  15 s**, tank after tank along the pier (the barge last, huge), burning fuel on the water, each blast sinking the
  nearest boats.
- **Harbour**: a 240 m quay with **three 60 m gantry cranes in a row, 70 m apart**, and 120 containers in stacks of
  3–5. **Crane dominoes**: knock a crane over (a jumbo, a missile, a bomb, a car at ~180 km/h into a leg) and it
  topples along the row the way it was pushed; at ~62° it slams into the next crane, breaks up into four tumbling
  35 t segments and the next one goes. The boom carries a container that drops into the harbour; a hit (or a falling
  crane) spills a container block: the boxes tumble, splash, float a while and sink.
- **Beach crowds** (C04 people): sunbathers on towels facing the sea + a **beach volleyball game** per strip on every
  sandy stretch of the Halcyon shore outside the city: the **East / West Promenade Beach** under the sea wall, **Ferry
  Cove** (terminal → Fishing Pier), **Harbour Sands** east of the harbour and the **Far Shore Beach** either side of the
  far ferry landing. They fill in within 1 km of you. Blow something up and they scatter; when a **crane goes over** or
  a **ferry goes down**, every beach in sight raises its phones and films it (up to 1.6–2 km away).

Destruction persists through R; Tab → World → Restore destruction (or the commands below) rebuilds it all. No new
keys: everything is reached through Teleport (Cities → Marina / Harbour / Ferry Terminal / Far Shore Ferry / East
Promenade Beach / Far Shore Beach).

| Command | Example / what it prints |
|---|---|
| `teleport marina` · `teleport harbour` · `teleport ferry` · `teleport farshore` | the beach by the marina (facing the docks) · the quay west of crane 1, looking along the crane row · the terminal pier facing the linkspan · the far landing |
| `cranes` | `cranes: #1 standing · #2 toppling 41° · #3 standing · containers spilled from 1/6 blocks · 1 toppled` |
| `cranes topple [1\|2\|3] [east\|west]` | `crane 1 is going over east: dominoes` (default: toward the other cranes) |
| `cranes reset` | cranes standing again, containers restacked |
| `ferry` | `Halcyon ferry: 17 ferries on a 19.6 km lane · next departure in 74 s · linkspan 4°` + the nearest ferry (phase, distance) + the far landing |
| `ferry go` | `ferry 3 leaves the terminal in 3 s` (if none was at the berth, the next one jumps there) |
| `ferry board` | puts your car (or you on foot) on the deck of the ferry at the berth: `on board ferry 1: it leaves in 30 s` |
| `ferry sink` | the nearest ferry in view goes down |
| `marina` · `marina fuel` · `marina sink [n]` · `marina reset` | boats afloat / sunk and the fuel dock state · set off the fuel-dock chain · sink n boats · restore |
| `teleport beach` · `teleport farbeach` | on the sand of the East Promenade Beach / the Far Shore Beach, facing the water |
| `beaches` | `9 Halcyon beach strips, 2 populated (within 1000 m)` + one line per strip: `#0 East Promenade Beach · 250 m · 0.6 km · crowd IN` |
| `beaches go [n \| east \| west \| cove \| sands \| far]` | teleports onto a strip (number or name word; none = the nearest) |
| `beaches off` · `beaches on` | empty the beaches (clean plates) / fill them again |
| `lakecity` (alias `waterfront`) | where everything is (absolute x) + live state |

`gca.json().features.lakecity` = `{ built, boats: { afloat, sunk }, docksBroken, fuel: { state: 'idle'|'burning'|'burnt',
blasts }, cranes: ['standing'|'toppling'|'down' ×3], containers: { blocksSpilled, pool }, ferry: { next (s), nearest:
{ k, phase, distM, arcKm }, sunk, link (deg) }, beaches: { strips, populated } }`. `gca.json().features.world.biome` is `'lakecity'` in and around the city.

Filmable scenes:
- **Crane dominoes**: `day; weather clear; teleport harbour; fly jumbo agl 40 speed 120 target harbour in 10; cam director; wait 25`
  (or without a plane: `teleport harbour; wait 2; cranes topple 1 east; wait 14`).
- **Fuel dock chain**: `teleport marina; wait 2; marina fuel; wait 16` (night is best: `night` first).
- **Ramp launch onto the ferry**: `teleport ferry; ferry go; wait 8`, then drive south down the pier with turbo and
  jump off the raised linkspan onto the departing ferry's deck.
- **Ferry down**: `teleport ferry; ferry go; wait 40; ferry sink; wait 30`.
- **The beach films the dominoes**: `day; teleport harbour; wait 2; beaches go; wait 3; cranes topple 1 east; wait 14`
  (`beaches go` = the strip nearest the harbour; the sunbathers turn, phones up, toward the falling cranes).

### B02 · Farmland & villages

What it is: **north-east of the city (ring 0, bearing ~60°) the land opens into a calm patchwork**: rolling country
(never above ~180 m), nearly every flat metre a field: wheat gold, canola yellow, deep-green rows, brown ploughed
strips, pastures and fallow, stitched together by hedgerows (with their trees) and wooden fences. Farmsteads every
few hundred metres (farmhouse, red barn, yard fence, hay) with **a row of 1–3 steel silos (18–32 m)** behind the
barn; **orchards** in neat rows (green and red-apple trees); **scarecrows** in the crops; round **hay bales** in the
stubble; **old smock windmills with turning sails** on the rises; white wind turbines on the ridges; power lines.
Warm late-summer light (warmer horizon, golden sun), pollen in the air, clear starry nights; mornings bring ground
fog or, when clear, **hot-air balloons**. **The wheat moves**: gusts roll across the tall crops downwind in bright
bands of bent stalks (faster in a stronger wind; best from 100–300 m up, `weather storm` makes them race). Everything here is built to be blown up:

- **Silo grain-dust collapse**: a hit (rocket, bomb, a car at ~60 km/h, a plane) sets off the dust: a fireball out of
  the top, the cone roof flung skyward, the body splits into its three sections (the top one topples, the middle one
  slumps, a stump stays), golden dust rolls out; **+0.7 s a secondary pop at mid-height brings down the next silo in
  the row** (and flattens the barn if it's close), +1.5 s the base goes up and the spilled grain burns for 30 s.
  Slow-mo dip when it happens near the camera.
- **Windmills** burst into boards and rubble: the slate cap is thrown off, the upper tower topples and the two sail
  bars cartwheel away, still spinning.
- **Rolling hay bales**: blast a bale (any bale in the world) and it doesn't pop, it **rolls**: a real wheel aimed
  down the slope, **on fire**, setting the trees it passes and the barn it hits alight, **leaving a trail of wildfire
  across the wheat** (D05 spreads it downwind through the dry crops), knocking the next bales loose (≤ 12 rolling at
  once). Ram one with a car and it rolls away (not burning).
- **Balloon mornings**: on clear farmland mornings (05:30–08:30) 6–12 hot-air balloons (quality) drift with the wind
  150–600 m up. **Fly through one, shoot it or blast it: it pops** — the envelope collapses (burning after a blast),
  the basket drops away tumbling and crashes into the fields.
- **Fields burn by crop** (D05 data, `ctx.terrain.fieldFuel(x, z)`): wheat / fallow 1, canola 0.8, pasture 0.5, green
  crops 0.3, ploughed 0.

No new keys: Tab → Teleport → Biomes → Farmland (pad GOD → Teleport → Biomes, phone ☰ GOD → Teleport → Biomes).
Destruction persists through R; Tab → World → Restore destruction rebuilds silos and windmills.

| Command | Example / what it prints |
|---|---|
| `biome go farmland` · `biome go farmland agl 200` | arrive in the farmland (on the ground / 200 m up) |
| `balloons [n]` · `balloons pop` · `balloons clear` (alias `balloon`) | `🎈 9 hot-air balloons drifting with the wind 150–600 m up, 600 m–2.4 km in front of you …` · pop them all (burning) · remove them |
| `silos` (alias `silo`) | `🏭 4 silo rows within 3 km (nearest first): 1. 3 silos · 412 m NE · at 6120 -5830 …` |
| `silos go [n]` | a view of silo row n from 75 m, 25 m up |
| `silos blast` | the nearest silo goes up (and its row follows) |
| `bales [n]` (alias `bale`) | `🔥 6 burning hay bales rolling (downhill where it slopes) …` around you (max 12) |
| `farmland` | farmland weight around you, field fuel under you, silos / windmills collapsed, bales rolling, balloons up |
| `fly viper target silo in 8` · `target windmill` | jets / the autopilot home on the nearest standing silo / windmill |

`gca.json().features.farmland` = `{ silos, windmills, collapsing, bales, balesBurning, balloons, balloonsPopped }`;
`gca.json().features.world.biome` reads `'farmland'` there.

Filmable scenes:
- **Silo row**: `day; biome go farmland; silos go; wait 2; silos blast; wait 6` (or `fly viper target silo in 8`).
- **Balloon morning**: `time 07:00; weather clear; biome go farmland agl 220; balloons; wait 3; fly viper agl 300 speed 200 target …` and fly through them.
- **Fire wheels**: `time 18:40; biome go farmland; bales 8; cam director; wait 15` (golden hour, burning bales rolling down a hill).

### B03 · Temperate forest & hills

What it is: **north and north-west of the city (ring 0, bearing ~330°) the hills fold up to ~650 m under a dense
mixed forest**: dark spires of pine (15–25 m) on the cool slopes and the high ground, round oaks and slim white
birches in the valleys and along the rivers (more rivers and lakes than anywhere in ring 0), **autumn stands of
orange, red and gold** (only the leaves turn: trunks keep their bark), ferns carpeting the floor near the camera,
mossy rocks, fallen logs, meadows in the clearings (fireflies at night), cabins by the lakes with smoke curling from
their chimneys. Green-blue day haze, darker nights with more stars. Every tree topples, burns and chars; fallen logs
shatter into chips. **Planes clip the crowns**: an airliner skimming the canopy at 90 m/s topples every tree its wings
and engines touch and sets the fast hits alight (burning lane).

- **Logging camps** (1 per 4 km, on the gentle slopes, their skidway pointing at the road below): three piles of
  40 logs (12 m) above a 14 m wide skidway of log rails on trestles running 66 m down the hill, a yellow loader crane,
  two sheds, a sawdust yard. **TIMBER SLIDE**: hit the piles or the skidway (rocket, bomb, crash, plane) or type
  `timber`: up to **60 logs (2.6 t each) roll down the hill**, bowling over cars, fences, bushes and trees on the way,
  then lie where they stopped (frozen into the scenery, solid to drive into). Sheds collapse into boards and roofing,
  the crane topples. A short slow-mo when it happens close to the camera.
- **Fire lookout towers** (30 m, 1 per 2.5 km on the hilltops, seen 4.5 km away): rockets, planes and rams bring them
  down: the legs buckle at 11 m, the top (cabin + roof) swings over and smashes into the slope (felling trees under
  it, crushing what is there), slow-mo close by.
- **Wildfire in the forest** (the fire itself is D05's: it spreads cell by cell downwind and uphill through the
  trees, chars them black for good, flames 9–17 m tall in the stands, smoke columns, embers after dusk, fire whirls in
  strong wind; trees a plane clips faster than 55 m/s, blasts and burning wrecks all light it). The forest adds:
  **burning trees come down** at the fires near you (a tall tree in a hot cell topples, charred, outward from the fire
  and bent downwind, every 1.5–3 s around a big fire), and **where its crown lands it throws sparks and ash, crushes
  what is there (cars, people) and lights a SPOT FIRE: the fire jumps the roads and rivers its front can't cross**.
  **Lookout towers** a fire reaches char black and then buckle toward the flames. The jumbo burning lane:
  `fly jumbo agl 25 speed 95` low over the trees, `dive`.

No new keys: Tab → Teleport → Biomes → Temperate forest, or Places → Fire lookout / Logging camp (pad GOD → Teleport,
phone ☰ GOD → Teleport). Destruction persists through R; Tab → World → Restore destruction refills the piles, rebuilds
the sheds, cranes and towers, and clears the fallen logs.

| Command | Example / what it prints |
|---|---|
| `biome go forest` · `biome go forest agl 300` · `biome go forest car` | arrive in the forest (on the ground / 300 m up / in a car) |
| `timber` (alias `logs`) | `🪵 the logging camp 1.8 km NW: you are at the foot of its skidway, facing up the hill · TIMBER in a moment …` (teleports you there, the logs go ~1.5 s after the camp has streamed in) |
| `timber now` | release the nearest built camp's piles without moving you |
| `timber list` | `🪵 3 logging camps within 14 km (nearest first): 1. 1.8 km NW · yard at -5120 -9870 · 34 m fall · road at the foot …` |
| `lookouts` (alias `lookout`) | `🗼 4 fire lookouts within 9 km (nearest first): 1. 1.2 km N · 412 m hilltop · at -3010 -8420 …` |
| `lookouts go [n]` | a view of tower n from 70 m |
| `lookouts fell [n]` | tower n buckles and topples away from you |
| `forest fire [width]` (alias `forest burn`) | `🔥 a fire front 160 m wide, 90 m in front of you (15 ignition points): the wildfire runs downwind and uphill through the trees …` (width 20–400 m; D05's `burn …` commands work on it: `burn wind 12` fire weather, `burn whirl`, `burn out`) |
| `forest` | forest weight around you, nearest camp / lookout, logs released / rolling / lying, towers down, `wildfire: 212 cells burning · 96 burnt · 2 fires · burning trees down 7 · spot fires 3 · lookouts burnt 1` |

`gca.json().features.forest` = `{ camps, released, logsLive, logsFrozen, slides, lookouts, lookoutsDown, fires, fireFronts, treesDown, spotFires, lookoutsBurnt }`
(`fires` = D05 cells burning; the fire's own numbers are in `gca.json().features.wildfire`);
`gca.json().features.world.biome` reads `'forest'` there.

Filmable scenes:
- **Autumn from above**: `day; biome go forest agl 300; wait 3` (pine slopes, oak and birch valleys, autumn patches, a river).
- **Timber slide**: `day; biome go forest car; timber; cam director; wait 12` (you stand at the foot of the skidway: the logs come at you).
- **Lookout down**: `day; biome go forest; lookouts go; wait 2; lookouts fell; wait 6`.
- **Burning lane**: `time 20:30; weather clear; biome go forest agl 60; fly jumbo agl 25 speed 95 heading 330; wait 4; dive; wait 20`.
- **Crown fire at night**: `time 21:30; weather clear; biome go forest; lookouts go; forest fire 220; cam director; wait 40` (the fire runs at the tower: it chars, buckles and falls against the glow).
- **The fire jumps the road**: `time 19:30; weather clear; biome go forest car; burn wind 10; forest fire 300; wait 45` (burning trees crash down across the clearings and roads; their crowns light new fires on the far side).

### B04 · Alpine peaks

What it is: **north of the forests (ring 1, bearing ~0°) the land rears up into an alpine range 2–5 km high** with a
few needle peaks over 6 km: blue-white snowfields above ~2,200 m, glacier ice in the hollows above 3 km, grey rock
faces and scree, **dark pines and golden-green larches** below the tree line (~2 km; some larch stands already gold),
dwarf pines at the tree line, boulders on the scree, granite outcrops on the steep faces, mountain huts on the high
meadows (smoke from their chimneys), turquoise glacial lakes, milky rivers. Crisp deep-blue skies, a pale horizon,
alpenglow at dusk, more stars at night, light spindrift. Weather: mostly clear, snow 15 % of the time.

- **Ski resorts** (1 per 12 km on a flat valley floor, 650–2,050 m): a street of 12–20 timber chalets (stone ground
  floor, balconies with flower boxes, shutters, windows that glow at night, snow on the roofs up high) between two
  5-storey hotels, street lamps. Chalets and hotels collapse (D03: walls and roofs, hotels floor by floor, slow-mo).
- **THE CAR SKI JUMP** (every resort): a gate platform with a start hut and a red START arch on a steel tower, a 35°
  icy in-run, a 170 m transition and a 22° lip, ~276 m of deck on trestles down the valley wall (floodlights at
  night), the landing hill falling toward the village with distance lines every 50 m (100–350 m, the 300 m line red). **The in-run pushes the car toward 210 km/h**; leave the lip and you fly 250–350 m over
  the valley (take-off slow-mo when the camera is close; the landing is judged: distance, height over the ground, the
  hill record — or you land in the village). Trestles, tower and deck pieces are D03: blast two trestles under a
  piece and it drops, the tower takes the platform with it.
- **Cable car** (most resorts): valley station by the village → a peak station 1.5–2.5 km away (+400–1,200 m), 3
  lattice pylons 40–70 m, two ropes sagging over spans up to ~1 km above the ground, two cabins (red + yellow) shuttling
  at 6 m/s with a dwell at each end, swinging when they start. **CUT IT**: cannon / rockets on the rope, a plane
  clipping it, a pylon or a station coming down, or `cable cut`: both ropes snap and whip down, the cabins go free and
  fall hundreds of metres swinging, smash into the slope (debris, glass, dust) and settle within 20 s.
- **Avalanche zones** (snow slopes 28–45° above ~2.2 km with a ≥ 300 m fall line): a hard crash inside one lets it go
  (E05's slide: the crack, the slab, the powder cloud, buried roads; 90 s cooldown per zone). Explosions on any snow
  slope are E05's own trigger (`avalanche` = E05 at the crosshair).
- **Dams**: S08 builds the concrete arch dams on the glacial lakes above the valleys (`dam go`, `dam break`).

No new keys: Tab → Teleport → Biomes → Alpine peaks, or Places → Ski resort / Ski jump / Cable car / Summit (pad GOD →
Teleport, phone ☰ GOD → Teleport). Tab → World → Alpine: Car on the ski jump · Cut the cable car · Avalanche on the
pass · Go to the ski resort (one tap on phone / pad). Destruction persists through R; Tab → World → Restore destruction rebuilds the
resort (chalets, jump, ropes and cabins).

| Command | Example / what it prints |
|---|---|
| `biome go alpine` · `biome go alpine agl 3000` | arrive in the alps (on the ground / 3 km up: the range, the snow line, the glaciers) |
| `skijump` (alias `ski`) | `⛷️ on the start gate of the Larchwood Heights ski jump (26 m tower, 35° in-run, 27 m lip): gas + turbo …` — the car on the gate facing down (teleports there when far) |
| `skijump view` | beside the landing hill, looking up at the lip (film the jump from here) |
| `resort` · `resort list` · `resort summit` | the end of the nearest resort's village street · resorts near you · the cable car's peak station |
| `cable` (aliases `cablecar`, `gondola`) | `🚡 Larchwood Heights → Iron Horn: 2.3 km long, +694 m, 3 pylons (40 / 40 / 40 m), cabins up to 670 m over the ground · running …` |
| `cable go` · `cable station` | 420 m beside the middle span looking across · behind the valley station looking up the line |
| `cable cut` | both ropes snap over the highest span; far: teleports beside the middle span, the ropes snap 2.5 s after you arrive |
| `avalanches` · `avalanches go [n]` · `avalanches now [n]` · `avalanches show [n]` | zones near you (roads first) · stand below zone n looking up · release it · go + it lets go 5 s after you arrive |
| `alpine` · `alpine dam` | status (nearest resort, cabins, hill record, last jump, zones) · = `dam go` |

Targets: `fly viper target skijump` · `fly … target cable car` (aims at the middle span) · `target summit` · `resort`.
State: `gca.json().features.alpine` = `{ near, built, resort, cableCut, cabins, jumps, flying, lastJump {dist, maxAgl,
kmh, air}, record, zones, released }`; `features.world.biome === 'alpine'` in the range.

Filmable scenes:
- **Ski-jump car**: `time 15:00; weather clear; skijump; turbo on; gas; wait 9; cam director` (the lip at ~210 km/h,
  slow-mo take-off, 250–350 m over the valley).
- **Cable snap**: `day; cable go; wait 6; cable cut; wait 12` (both cabins drop, the ropes whip down the mountain).
- **Under the spans**: `cable go; fly viper agl 300 target cable car` then shoot the rope with the cannon.
- **Avalanche on the pass**: `avalanches show; wait 20`.

### B06-rope · Jungle ravines & rope bridges

What it is: **the jungle (B06, ring 1, south across the Halcyon Sea) is cut by deep RAVINES, and most of them carry a
ROPE BRIDGE** you can drive across, walk, shoot down or blow off its gate. Generated with the world (same seed, same
ravines and bridges), streamed in within ~1.5 km of you. (Since this version the jungle also exists in every world:
before, some seeds had no jungle site at all and `biome go jungle` failed.)

- **Ravines**: about one per 1.5 km cell of jungle, 520–840 m long with a gentle S-bend, 70–190 m across at the rims,
  34–72 m deep: steep upper walls, a flat creek floor, tapering out at both ends. Never near a river, a coast or the
  city. Driving off-road through the jungle you can fall into one.
- **Rope bridges**: 60–220 m of verlet hemp and weathered planks (a few missing) across the middle of a ravine, a
  timber gate at each end (two posts, a lintel with a sign, guy ropes to stakes, landing planks) and paper lanterns
  swinging under the hand ropes (they glow gold at night). The deck **sags into a V under your car** and sways; below
  ~40 km/h it is calm, faster and **planks pop off under the wheels**. A truck heavier than ~9 t (monster truck, tank)
  **frays the ropes until they snap**. **Shoot a rope** (any gun aimed at a rope or its hand rope, or a hit on the
  deck): two hits and that side lets go, the deck flips and hangs from the other rope; both ropes = the two halves
  swing down into the ravine, **slap against the walls** (dust, splinters) and **planks rain** into the gorge; your car
  goes with them (slow-mo when you are on or near it). **Blow a gate** (rocket, bomb, `ropebridge drop`) and the whole
  span drops from that side and hangs down the far wall. Everything comes back with Tab → World → Restore destruction.

Commands:
- `ropebridge` · the nearest rope bridge: distance, bearing, span, drop, absolute x z, state.
- `ropebridge go` · your car 26 m before a gate, facing the span (from anywhere: it finds the jungle first).
- `ropebridge walk` · on foot at the gate (the planks bob under every step).
- `ropebridge cut` / `ropebridge cut left|right` · snap both ropes in the middle / one side (the deck flips).
- `ropebridge drop` / `ropebridge drop near` · blow the far gate / the one nearest to you: the span swings down.
- `ropebridge list` · the built bridges around you · `ropebridge stats` · streamer + site search counters.
- `ravine` / `ravine go` · the nearest jungle ravine (length, width, depth) / stand on its rim looking down its length.
- Teleport → Places → **Rope bridge** (place id `jungle.ropebridge`); God → World → Jungle: drive onto a rope bridge,
  cut the nearest one, blow its far gate. `gca.json().features.jungle` = { bridges, broken, keys, showcase, sites }.

Filmable scene ("Halfway across"): `time 16:00; weather clear; ropebridge go; wait 2; gas 7 0.45; wait 5; ropebridge cut; cam director; wait 8`
— the car rolls onto the sagging planks, the ropes snap under it and both halves swing down into the ravine with the
car, planks raining after it. Night version: `time 22:30` (the lanterns glow gold along the hand ropes as they fall).

### B14-b · Violet forest structures

What it is: **built places inside the violet forest (ring 2, ~120 km north-east)**, generated with the world (same
seed, same places), standing in clearings of the woods and streamed in around you while you are in or near the forest.

- **Lantern Walk (tree-top walkway)**: in about half of the Lantern Groves, a hub lantern tree (deck 22 m up, a
  crow's nest 6 m above it, a canopy of glowing crowns) and up to 5 ring trees (decks 11–24 m up) joined by
  **verlet rope bridges** 25–45 m long (ring neighbours + 3 spokes to the hub). A **spiral plank ramp** winds 1.25
  turns up the first ring tree: **drive a car up it and across the bridges**: they sag into a V under the car and
  swing in the wind; on foot every step bobs the planks. **Shoot a rope** (any gun, within ~1 m of a side rope or its
  handrail) and that side lets go: the deck flips and hangs from the other rope; **blast a bridge** and its planks
  blow out, both ropes gone and the two halves swing down against the trunks (cars ride them down). Gold **lantern
  pods** hang along every handrail and under the decks: shoot, blast or fly through one and it pops like the forest's
  bloom pods, sets off its neighbours and the lantern trees of the grove around (a crackling chain across the canopy).

- **Glass Lodge**: on the shore of most violet lakes, a two-storey lodge of indigo timber and floor-to-ceiling glass on
  a lavender stone plinth, slate shed roof, stone chimney with embers, a warm-lit living room (fireplace, sofas,
  pendant lamps: the glass glows gold at night), a deck on stilts over the lake and a jetty. A stone ramp climbs to its
  back door: **drive straight through it**: up the ramp, through the back glass, across the living room, out through
  the lake-side glass, over the deck and into the violet lake. Every pane shatters on its own (a bullet, a blast, a
  body through it); blow out the ground floor and **the upper storey and roof drop onto it** (D03 collapse).
- **Pollen Dome**: a 24–32 m geodesic glass dome (~150 amber panels on white struts) with an airlock, a radio mast
  and three pollen collectors; inside, under a catwalk ring, a 13 m glowing specimen bloom with a golden core, tanks
  of glowing cyan liquid and floating gold pollen globes (they pop in chains). At night it glows like a lantern and
  breathes pollen into the air. Shoot out 8 of its 24 glass sectors, hit the core, or crash into it and it
  **BREACHES**: the core blows in a gold-neon blast, every remaining panel bursts outward, a **golden pollen storm**
  erupts and hangs over the forest for half a minute (light painting), the tanks pop one by one, the bloom keels over
  and the strut frame crumples.

- **Lavender Arch** (landmark): a natural arch of banded lavender stone, 170–260 m span and 95–245 m tall, glowing
  cyan crystal veins on its underside, veils of glowing strands hanging from it and a gold crystal "eye" under the
  keystone. Fly under it. It is a D03 structure of 9 voussoirs on 2 buried roots: break the keystone (rockets, a jet,
  a crash) and both shoulders crash down in stages; break a leg and that half falls, then the keystone, then the other
  shoulder, leaving the far leg as a lone horn. Landings shake the ground, raise dust and flatten the woods.
- **Pillar Garden** (landmark): 16–24 lavender stone pillars 28–85 m tall in a 150–200 m grove, crowned with hanging
  gardens (violet crowns, glowing veils, lantern pods) or cyan crystal clusters: a slalom for jets at night. Each is a
  D03 column: hit one and it falls away from the hit; where it lands it knocks the next one over (**pillar
  dominoes** across the garden; their lanterns pop as they go).

No new keys: Tab → Teleport → Places → **Lantern Walk** / **Glass Lodge** / **Pollen Dome** / **Lavender Arch** /
**Pillar Garden** (pad GOD → Teleport → Places, phone ☰ GOD → Teleport → Places).

| Command | Example / what it prints |
|---|---|
| `walkway` | `🌉 nearest Lantern Walk walkway.51_-47: 2.3 km NE · at 133120 -121890 · 🌉 Lantern Walk 51_-47: 6 trees, 8 rope bridges (0 broken), spiral ramp, pods 70/70` |
| `walkway go` | your car 16 m before the foot of the spiral ramp, facing it (drive up: ~20 % grade, then across the bridges) |
| `walkway walk` | on foot on the hub deck, 22 m up in the lantern canopy |
| `walkway cut` · `walkway cut left` | snaps the bridge nearest to you: both ropes (it swings down) or one rope (the deck flips and hangs) |
| `walkway pods` | the walkway lantern nearest to you pops: the chain runs along the bridges and into the grove |
| `walkway fell` · `walkway fell 0` | topples a ring tree (0 = the hub) away from the hub: a D03 fall, its deck and crown come down with it and every rope bridge tied to it lets go of that end and swings down (also: a rocket or bomb at any walkway trunk) |
| `lodge` · `lodge go` | the nearest Glass Lodge · your car 45 m behind its back ramp, facing it (gas: through the house and into the lake) |
| `lodge shatter` · `lodge collapse` | every pane bursts outward · the ground floor gives way, the upper storey drops |
| `dome` · `dome go` | the nearest Pollen Dome · 12 m up in front of its airlock, facing it |
| `dome breach` | the core blows, the glass bursts, the golden pollen storm erupts (best at night) |
| `arch` · `arch go` · `arch fly` (in / near the violet forest; anywhere: `lavender`, `lavender go`, `lavender fly`; alias `lavenderarch`) | the nearest Lavender Arch · on the ground 420 m in front of it · in a Viper 1.4 km out, level with the opening |
| `arch collapse` / `lavender collapse` | breaks the keystone: the shoulders come down in stages, the legs stay as horns |
| `pillars` · `pillars go` | the nearest Pillar Garden · 35 m up at its edge, facing its heart |
| `pillars topple` | fells the outermost pillar toward the heart: dominoes through the garden |

Filmable scenes: "The walkway comes down" — `time 21:30; walkway walk; wait 4; walkway pods; wait 5; walkway cut;
cam orbit` (the lanterns crackle off one after another along the bridges in the dark, then a bridge snaps and its two
halves swing down through the glowing canopy). "Through the lodge" — `time 20:30; lodge go; wait 2; gas 7; turbo 3`
(the car bursts through two walls of lit glass and launches off the deck into the lake). "Pollen storm" — `time 23:00;
dome go; wait 3; dome breach; wait 2; cam orbit` (a golden nebula over the violet woods). "Thread the arch" — `time
19:00; arch fly; wait 12` then `arch collapse; cam director; wait 15`. "Pillar dominoes" — `time 21:00; pillars go;
wait 3; pillars topple; cam director; wait 12`. `gca.json().features.violet.structures` lists what stands around you.

### B14 · Violet forest

What it is: **the first place that is clearly NOT normal (ring 2, ~120 km out, home bearing 30° = north-east)**. Rounded
lilac hills under **round violet canopies**, **weeping veil trees** trailing pale strands along the rivers and lake
shores, **spindly lantern trees hung with luminous pods** (dense in the **Lantern Groves**), lilac grass tufts with
glowing flowers, lavender boulders, **lavender stone pillars** rising 30–90 m out of the woods (about one per 2 km²,
solid terrain: crash into them), violet lakes, a pink-tinted sky, lilac haze, pink fog mornings and golden pollen in
the light. Here and there stands **the Mother Tree**, a 140 m violet giant whose crown glows at night (it falls like
the other giants: `giant fell`). **At night the whole forest lights up**: the leaves glow pink and cyan in slow
breathing waves rolling across the canopy, the veil strands glow cyan, the pods gold and pink, the grass shimmers.

- **Light painting**: at night, anything crashing or flying through the forest (you, below ~140 m) leaves a trail of
  disturbed glowing pollen that **hangs in the air for 30 s** and slowly drifts with the wind; every tree that breaks
  bursts into glowing pollen and every blast stirs up a cloud of it. A jumbo's crash path stays drawn across the forest
  as a ribbon of light you can orbit with the camera. By day the bursts are faint golden puffs.
- **Bloom pods**: lantern trees carry 7 pods. Shoot one (any weapon), blast it, ram or clip its tree, or fly through
  it: it **pops like a firework** (pink-gold sparks, a small neon flash and boom, a 6 m blast) and sets off its tree's
  other pods and then **every lantern tree within 25 m** after 0.15–0.4 s: a crackling chain through the canopy
  (≤ 60 pods per chain, ≥ 3 s). Popped trees go dark (their pods are gone) until Tab → World → Restore destruction.
- Every violet tree topples, chars and burns: **fires here burn with magenta flames** and leave the trees as dark
  purple ash (they stop glowing); planes clip the crowns.

No new keys: Tab → Teleport → Biomes → Violet forest, or Places → **Lantern Grove** / **Violet Lake** (pad GOD →
Teleport → Places, phone ☰ GOD → Teleport → Places).

| Command | Example / what it prints |
|---|---|
| `biome go violet` · `biome go violet agl 250` | arrive in the violet forest (on the ground / 250 m up) |
| `grove` | `🏮 nearest Lantern Grove 51_-47: 2.3 km NE · 460 m across · at 133120 -121890 (grove go)` |
| `grove go` | stand at the edge of the nearest Lantern Grove, facing its heart |
| `pods` | `🎆 a pod pops: 7 pods of that tree crackle off, the lantern trees within 25 m follow (≤ 60 pods per chain)` (right after `grove go` it waits for the trees to stream in) |
| `violet` | forest weight, night level, nearest grove / lake, pods popped / chains / spent trees, light-painting motes |

`gca.json().features.violet` = `{ active, night, pods, chains, longestChain, spent, queued, motes, sparks, trail, weight }`;
`gca.json().features.world.biome` reads `'violet'` there.

Filmable scenes:
- **Purple day**: `time 15:00; biome go violet agl 250; wait 3` (purple canopy, pink sky, pillars).
- **Glowing night**: `time 23:00; weather clear; biome go violet agl 120; wait 3` (pink and cyan canopy waves).
- **Light painting**: `time 23:00; weather clear; biome go violet agl 40; fly jumbo agl 18 speed 90; wait 8; dive; wait 20; cam orbit`.
- **Pod chain**: `time 22:00; grove go; pods; cam director; wait 8`.
- **Magenta wildfire**: `time 22:30; weather clear; biome go violet; forest fire 200; cam director; wait 30`.

### B16 · Titan trees

Due north, 300–700 km out (ring 3, home bearing 0°; `biome go titans` jumps there): a forest of **titans**, trees
2–4 km tall standing ~3.5 km apart (never closer than 700 m trunk to trunk). Trunks 180–360 m thick on **buttress
roots that arch like bridges** (you can drive and fly under them), 6–12 limbs up to 1.8 km long, leaf crowns that pierce
the clouds. Half of them carry a **canopy city**: white towers and terracotta roofs on ring decks around the trunk
(55–80 % up) and on decks along their flattest limbs, rails and warm lamps on the rims; their windows light up at
night, so from 20 km the cities hang in the dark like constellations. Every city titan has a **branch airstrip**: a
1.4 km deck along a flattened limb ~0.6 H up. The rare **Eldest** is 4.5 km tall with three ring decks.

- **Forest floor:** green twilight, 100–300 m, root ridges radiating from every trunk, ordinary trees reading as moss
  between them, 10–20 m ferns, house-sized fallen leaves, root arches, glowing mushrooms; creeks in the valleys.
- **Seen from afar:** every titan within 20 / 32 / 50 km (low / medium / high, further when you fly high) is drawn
  with its real layout, hazed by distance; nothing pops between bands, only detail changes. The nearest 1–2 get the
  full model: bark grooves, moss, every limb, the city, colliders.
- **Solid:** trunks, roots, limbs and decks have colliders (crash into them, land on the decks); the buildings near
  you too.
- **Fell a titan:** destroy the trunk base (≈ 400,000 damage: two nukes, eight bunker busters, a Nova Beam held 6 s)
  or `titans fell`. It groans and cracks for ~2.4 s, then topples as a rigid rod about its edge: the crown sweeps
  kilometres of sky and lands **25–35 s after the crack** (the start speed is solved so it always does), the city's
  buildings slide off their decks past 15° of tilt and rain down a kilometre into the forest (all of them detach:
  40–160 per city), then the trunk slams down with a **dust wall** along its whole length, two huge shockwaves, trees
  flattened, the camera shaking with the delay of sound. While it falls the trunk's colliders sweep through the sky
  (planes in the way get hit). **Dominoes:** a titan standing in the fall line is struck when the trunk reaches it
  (splinters + dust at the contact point) and falls the same way, and so on (2 falling at once at most; the rest wait,
  cracked). Fallen titans stay down until a world restore: the butt end propped on its stump, the rest lying flat
  on the forest floor **in the bed it ploughed** (W06: a furrow 10–25 m deep and 110–220 m wide with dirt rims along
  the stretch where the trunk hit the ground, and a crater ~400 m across where the crown came down, cut just before
  the impact so the trunk settles into them; drive along the furrow beside the trunk or down into the crown crater).
  The crowns of the tallest titans (3+ km) **break the sound barrier** just before they hit: a vapour cone trails the
  crown, an air shock rings out and a toast reads `💥 SONIC BOOM · <name>'s crown at N km/h` (D03's `collapse.boom`
  event, so F11 plays its double crack).
- **Cut a titan (D03 structural collapse):** the near trunk is a D03 structure in bands. Between 14 % and 50 % of
  its height it can be **blown through**: six bands, each ~92,000–150,000 hit points (thicker = tougher: a nuke, three
  bunker busters or a Nova Beam held ~2 s), or `titans cut`. The band bursts in a ring of dust and splinters, the
  whole top (1–3 km of tree with its limbs, crown and city) **drops onto the stump** with a thud, then hinges over away
  from the hit (D03: the falling block crushes what it sweeps through, its tip can go supersonic, the landing throws a
  dust wall along its length, fells the forest in the strip, flips cars within ~600 m with a huge F02 ring, slow-mo +
  a director side shot) and comes to rest **leaning on its stump**. The city lets go past 15° of tilt and rains down;
  the crown punches a crater (W06) where it lands. The stump stands with a splintered heartwood top, its spiral road
  ending in the air (a jump off a broken titan); cut it again lower, or blow its base (`titans fell`): its foot band
  holds and the rest of the stump topples. The lying top is solid (trunk boxes, limb capsules) and its pieces can be
  blown apart further. Cut titans stay cut until a world restore / `titans restore` (rebuilt the same way, and drawn
  as a stump + the lying top from afar). Event `titans.cut { key, name, position, height, top }`.
- **Snap a limb:** each limb has its own 60,000 hit points (impacts count ×4: a jumbo snaps one) or `limb snap`. It
  hinges down at the trunk, tears free, tumbles a kilometre and spears into the forest floor with dust along its
  length, punching a pit (20–90 m) where it goes in; its deck's houses slide off; it often tears the limbs below it
  off too. `mods` (alias `scars`) lists every trench / crater / pit cut so far (`source: titan <name>`).
- **Tremors:** a big landing near a standing titan shakes it: a W04 giant crashing down or shattering
  (`giantImpact`), another titan's crown slamming into the forest (`titans.impact`), a big / giant / extinction meteor
  (`meteorImpact`), or `titans tremor`. The ground wave arrives d / 1.6 km/s later (reach ≈ 1.1 × the fallen
  giant's height, 0.6–9 km): leaves pour from the crown on the side facing the blow, the trunk groans, up to 9 loose
  buildings are kicked off the canopy decks facing the blow (edge-most first) and rain a kilometre into the forest,
  and a limb already wounded below 45 % of its hit points gives way. If you stand on the city you feel it (camera
  shake); a toast says `🏚 The giant's landing shakes 5 buildings off <name>'s canopy city`. Shaken-off buildings stay
  gone (the city keeps its gaps) until `titans restore` / a world restore. Tunables: `CONFIG.features.titans.tremor`.
- **Branch airstrip:** a real S02 airport on the strip limb (kind `branch`): a 1.2 km runway with lights, an apron
  with a prop plane and an airliner (boardable with F), a shed, a windsock. Land on it with normal plane physics (the
  deck has colliders: no fall-through). If its limb snaps or its titan falls, the airport goes down with it.
- **Spiral road:** every city titan has a 12 m road spiralling around its trunk (12 % grade, banked 4°, bark rails,
  lamps every 48 m, brackets into the bark): it starts up a ramp in the gap between two root ridges, circles just
  outside the buttress flare (through the roots, like tunnels), flares out under the lowest ring deck and rolls onto it:
  1–2 km of climb, 8–17 km of road. Colliders exist within ~400 m of you. **The road network leads there:** every
  spiral road's foot is the end of an R01 access spur (`<name> Spiral Road · 2.4 km` boards at the country-road
  junction), so you can drive from the forest's roads straight into a ramp and up the trunk.
- **Cargo lift:** a 60 × 30 m platform on four cables runs up the outside of the canopy city at 15 m/s, from a gangway
  on the lowest ring deck to the crown platform (84 % up, under the leaves). Drive onto it and it leaves 4 s later; wait
  at the bottom station and it comes down for you. Cut its cables (any big hit on them, `lift cut`, or its titan
  falling) and it drops, with whatever is parked on it.
- **Leaf storm (the surprise):** any big hit in a canopy, a snapped limb or a crown hitting the ground shakes loose up
  to 300 house-sized leaves (120 on Low) that spiral down for ~60 s, tumbling, lit through by the sun, then lie on
  the forest floor. A plane flying through them (or through a crown cluster) takes leaf hits and gets its windscreen
  plastered with leaves for a moment.

- **Landmarks between the titans (B16-b):** the forest's empty lattice cells (no titan) hold, one in ~7:
  - **Fallen titan bridge** ("<name>'s Fall"): a gorge 300–430 m wide and 140–190 m deep cuts across the forest;
    a broken segment of a fallen titan's trunk (80–110 m thick) spans it, buried in flat benches on both rims, and a
    12 m road with bark rails and lamps runs along its spine (the spine stands ~9 m proud of the benches near the
    rims). Dead branch stubs stick out of its flanks, moss curtains hang under it into the gorge, and the broken-off
    root end lies beside the base-side approach with its root plate standing up. Solid: the lying trunk (frustum hulls),
    the deck (with its rails), stubs, the root end and its roots.
  - **Hollow stump arena** ("Hollow of <name>"): the stump of a long-dead titan, **400 m across inside**, walls
    45–150 m with a broken, splintered top (splinters higher), bark outside and rotten heartwood inside, a tunnel
    through the wall at ground level with a road running in, a **26 m wall-ride bowl** (a quarter-pipe) all round
    the inside, four bark-slab kickers on the floor, a ring of glowing mushrooms, roots arching out into a clearing.
  - **Root Gate** ("<name> Root Gate"): a 300 m root arch, 150–185 m high, over a forest road; braided roots, vines
    hanging into the gap, glowing fungus shelves (lit at night), the root surfacing again as humps further out.
  - **On the road network:** each landmark's road ends are R01 spur ends (both ends of the bridge deck, the arena's
    entrance road, both ends of the road under the Root Gate), signposted from the junctions with its name.
  - **They break (D01, impacts ×4):** the bridge's span (70,000 hp: a bomb run, a big missile salvo, a jumbo) snaps
    at the gorge centre: both halves sag about the rims for ~3 s, tear free and crash 150 m into the gorge — **a car
    on the deck rides it down** (the deck's colliders move with the span). Each of the stump's 28 wall sections has
    30,000 hp: it topples outward when the blast came from inside the arena, inward otherwise (the entrance's lintel
    drops into the tunnel). The Root Gate (60,000 hp) snaps at its crown and both halves topple across the road.
    Every landing: dust wall, crush, flattened trees, the shake arriving with the sound; slow-mo when it happens
    within ~700 m of the camera, a director shot, a BREAKING ticker line. Wrecks stay where they fell (rebuilt the same
    way when you come back) until `titans restore` or a world restore. Event `titans.landmark { key, name, kind,
    what: span | section | crown, position }`.

**Commands**
- `titans [n]` — the nearest titans: key, name, height, city, distance, direction, state.
- `titans fell [nearest|city|eldest|<key>] [n|ne|e|se|s|sw|w|nw|<deg>]` — fell one (default: the nearest, away from
  the camera). Reports when the crown lands (~30 s). Example: `titans fell nearest e`. (`titan` alone is W04's alias of `giant`, which lists and fells titan trees too, e.g. `giant fell tree e` / `giant fell titan-12_-80 w`, with dominoes across titans and W04 giants; the titan-only verbs are `titans …`.)
- `titans cut [nearest|city|eldest|<key>] [low|mid|high|0.14–0.5|30%] [n|e|s|w|…|<deg>]` — blow the trunk out at
  that height (low = 20 %, mid = a third (default), high = 46 % of the titan's height; an already cut titan: the
  highest band still standing below the cut) and topple the top that way (default: away from the camera). Example:
  `titans cut nearest mid e`. On a cut titan, `titans fell` topples what is left of the stump.
- `titans go [nearest|city|eldest|<key>] [air|deck|base]` — air: in a jet 2+ km out at city height facing the trunk;
  deck: on foot on a ring deck's promenade; base: on the floor between the roots.
- `canopy go [air|deck]` — the nearest canopy city (air = jet facing it, deck = on foot by the rail).
- `limb snap [nearest|<titan key>] [index]` (also `titans snap`) — snap the limb nearest to you.
- `titans tremor [city|nearest|<key>] [metres] [meteor]` — a huge blast `metres` (default 900, 100–8000) from the
  trunk on the camera's side (`meteor` = a giant meteor called onto that spot instead: its impact makes the tremor);
  the ground wave shakes the canopy city. Default target: the nearest city titan. Aliases `shake`, `quake`, `thump`.
- `airstrip go [prop|airliner|jumbo|viper|…]` — start on the nearest branch airstrip's runway (default a prop
  plane), lined up along the limb, 1–2 km above the forest.
- `leafstorm [here]` — shake the leaves loose from the nearest crown (or around you).
- `spiral go [car type]` — a car at the foot of the nearest spiral road, facing up it.
- `lift go [car type]` (a car at the lift station on the lowest deck, facing the platform) · `lift cut` · `lift status`.
- `titans info [key]` · `titans restore` (every titan stands again; a world restore does the same).
- `titans landmarks` — the nearest fallen titan bridge, hollow stump arena and Root Gate: name, key, distance,
  direction.
- `titans bridge [go|air] [car type]` — a car on the bridge deck at the base-side end, facing across the gorge (air =
  a jet 1.3 km out to the side at 140 m AGL, facing the span). Also `titans go bridge`.
- `titans arena [go|inside|air] [car type]` — a car on the arena's entrance road facing the tunnel (inside = on the
  floor by the wall-ride bowl, facing round it). `stump` works too.
- `titans gate [go|air] [car type]` — a car on the road 120 m before the Root Gate, facing it.
- `titans bridge break` · `titans gate break` · `titans arena break [n]` (n wall sections nearest you, default 3).
- Aim words (`fly … target …`): `fallen bridge` / `titan bridge`, `stump` / `arena`, `root gate`.
- State: `gca.json().features.titans` → `{ known, reach, near: [{ key, name, state, detached, buildings }], nearest,
  fallen, cut, dominoes, tremors: { pending, shed } }` (a near titan's state: standing · cracking · falling · down · `top falling` · `cut N m up`). `gca.json().features.world.biome === 'titans'` inside the forest.
- Places (Teleport → Places): `titans.canopy` (Canopy City), `titans.airstrip` (Branch Airstrip: arrive on final
  approach, 3.5 km out at deck height), `titans.spiral` (Spiral Road: on its foot), `titans.floor` (Titan Floor),
  `titans.eldest` (The Eldest), `titans.bridge` (Fallen titan bridge), `titans.arena` (Hollow stump arena),
  `titans.rootgate` (Root Gate).
- Events: `titans.fall { key, name, position, dirX, dirZ, height, eta }`, `titans.impact`, `titans.snap`,
  `titans.cut { key, name, position, height, top }`; a cut's top also emits D03's `collapse.fall` / `collapse.impact`
  (and `collapse.boom` when its tip goes supersonic), the base fell's crown `collapse.boom`.

**Filmable scenes**
- *Titan fall:* `time 17:00; weather clear; canopy go air; wait 3; titans fell nearest e; cam director; wait 35`.
- *Beheading a titan:* `time 17:00; weather clear; titans go nearest air; wait 3; titans cut nearest mid; cam director;
  wait 30` (the top drops onto the stump, then tips over away from you; the city rains off it).
- *The bed it ploughed:* after a fall, `titans go nearest base; wait 2` then drive out along the fallen trunk: the
  furrow and its dirt rims run beside it to the crown crater (`mods` gives the crater's position).
- *Canopy crash:* `time 21:00; canopy go air; fly jumbo agl 2600 target canopy in 15; wait 20` (night: lit windows).
- *Dominoes:* `day; biome go titans agl 1500; titans 6; titans fell nearest e; wait 70`.
- *Limb snap from the deck:* `canopy go deck; wait 2; limb snap nearest; wait 15`.
- *Tremor:* `time 17:00; canopy go air; wait 3; titans tremor city 700 meteor; cam director; wait 20` (the rock
  lands beside the trunk, the wave reaches the city and buildings tumble off the decks facing you). Quicker:
  `canopy go air; wait 3; titans tremor; wait 12`.
- *Up the spiral:* `time 18:30; spiral go; wait 1; gas; turbo on` (the lamps come on as you climb into the city).
- *From the road network into the trunk:* `day; spiral go; wait 1; drive road spur` — or turn around at the foot:
  the access spur behind you runs back to the country roads.
- *Lift drop:* `lift go; wait 1; gas; wait 3; brake; wait 30; lift cut; cam director; wait 15`.
- *Take-off from a branch:* `time 07:30; airstrip go prop; wait 1; gas` (the runway ends in a 1.5 km drop).
- *Leaf storm fly-through:* `canopy go air; leafstorm; fly viper target canopy in 8; wait 12`.
- *Across the fallen giant:* `time 17:30; titans bridge go; wait 1; gas; turbo on; wait 12` (the gorge opens under
  the deck after ~150 m).
- *Wall of death:* `titans arena inside; wait 1; gas; turbo on; steer left 14 0.3; wait 15` (round the bowl, up the wall).
- *Through the Root Gate at night:* `time 22:00; titans gate go; wait 1; gas; wait 10` (fungus glowing overhead).
- *Under the bridge:* `titans bridge air; wait 1` then fly down into the gorge and under the span.
- *Bridge out:* `titans bridge go; wait 1; gas; wait 4; titans bridge break; cam director; wait 12` (the car rides
  the falling deck into the gorge).
- *Arena collapse:* `titans arena inside; wait 2; titans arena break 6; wait 10`.
- *Gate across the road:* `titans gate go; wait 2; titans gate break; wait 9` (the halves land on the road ahead).

### B17 · Bone wastes

**Bone wastes.** Ring 3, north-east: a grey-orange desert of ash dunes and cracked pans under a dim orange sky, with
the bones of beasts that never existed lying across it. Rib cages a kilometre tall: slalom them, ring them, bring them
down. `ribs go air viper speed 190`, `skeleton collapse nearest`.

- **Where:** `biome go bones [agl N]` or `bones go [agl N] [car|viper|jet]` (the nearest bone wastes' centre). Places →
  Bone wastes · The Rib Cathedral / Skull Arena / The Spine Bridge (listed once you are within ~10 km of them).
- **The land:** ash dunes 10–40 m lined up across one seeded wind (dark ripples), rusty ground, pale cracked pans
  (polygon cracks, 2 m steps) holding black tar pits, black basalt mesas (80 m terraces), dry gullies, a dead grey sea
  here and there. Scatter: loose vertebrae 1–8 m, small rib cages breaking out of the ash, horned skulls, whole small
  skeletons on the pans, dead thorn trees (they burn), basalt boulders, half-buried horns; fossil dig camps (crane,
  tents, a humming generator lit at night). Everything bone shatters. Sky: dim orange, a big pale sun at half strength,
  ash falling, few stars. At night the giant bones glow a cold mineral green along their veins.
- **The skeletons** (one per 5 km cell, the species per cell; drawn far on the horizon by W04, for real within ~4 km):
  - *Leviathan*: a serpent spine 3–6 km long (90 vertebrae) arching over the dunes like broken bridges, rib pairs
    150–600 m on the arches, a 270 m serpent skull on the sand.
  - *Titanbeast*: a collapsed quadruped, its rib cage 600–1,200 m tall on femur pillars (the tallest one in reach is
    **The Rib Cathedral**), the spine broken in the middle (two vertebrae lie below the gap), a 450 m skull half sunk
    in the ash, two tusks arching 800 m forward over the ground.
  - *Skywing*: wing bones spread 2–4 km wide, half sunk, a long neck and a beaked skull.
- **Rib bells:** every rib you clip, ram or shoot rings a deep bell (the longer the bone, the lower the note), once per
  rib per 0.5 s, with a puff of bone dust. Bones have HP (ribs 30,000, vertebrae 60,000, skull 200,000, hits × 40):
  a jet crashing into a rib shatters it, a car at 100 km/h shatters a rib, rockets take a few.
- **The Rib Organ:** go fast (> 25 m/s, any vehicle or flying) within ~45 m of a rib, tusk, finger or leg bone and it
  sings its note as you pass (snapped to a minor pentatonic scale) and lights up for a moment: a slalom through a
  cage plays a tune. Filmable: `time 18:00; ribs go air viper speed 160` and weave between the ribs.
- **The collapse:** shatter 3 ribs around one stretch of spine, break a vertebra or a leg, or use
  `skeleton collapse nearest`, and the skeleton slumps: the spine gives way **vertebra by vertebra** in a rolling chain
  (0.15–0.4 s apart, up to 40, stopping at the legs / where it rests on the ground), each vertebra falling hundreds of
  metres onto the dunes, the ribs folding in, a wave of dust and ash rising behind, a boom and a crush where each one
  lands (cars under it are crushed), the camera shaking near it. A Titanbeast back drops ~17 vertebrae, a Leviathan
  arch ~25. Fallen bones stay down until a world restore (`bones restore` near you); a slumped skeleton leaves the
  skyline.
- **The Spine Bridge** (`spine go car` / `spine go air`): a 1.5 km vertebra chain with a road deck on top (bleached
  concrete, bone-white kerbs) across a 1 km gorge 230 m deep, rib pairs hanging into the void. Drivable end to end.
  `skeleton collapse nearest` (or blowing a vertebra) drops it into the gorge joint by joint, deck and all.
- **Tar pits** (`tarpit go`, in the cracked pans, 40–160 m across): glossy black tar with bubbles swelling and
  popping, fossils that surface and sink again. Stop your car in one and it sinks: heavy drag, then after ~3 s the pit
  swallows you (reset). A blast in a pit sets it on fire (black smoke column); a big one (a tanker, `tarpit erupt`)
  makes it erupt in a geyser of burning tar. `tarpit ignite` / `tarpit erupt`.
- **Ash plumes:** a medium or bigger blast on the ash dunes throws a grey plume 300–600 m high that hangs for minutes
  and drifts down the dune wind; a car within ~40 m gets buried in an ash slump. `bones plume` = a huge blast 80 m east
  of you.
- **Far plumes:** from ~300 m out each ash plume is a stack of soft ash sprites (one draw for all) that stands on the
  horizon for minutes, leans down the wind and spreads at the top: blow up the dunes, then climb to 2 km and count them.
- **The Weeping Skull** (`weepingskull go [air]`, every Leviathan skull): milky mineral water arcs out of both eye
  sockets and falls 50–90 m into a pale pool, mist drifting off it; at night the tears glow phosphor green. Any hit
  near the skull (bullets, blasts, a crash) makes it SOB: the jets surge wide and fast for ~10 s (`weepingskull sob`).
  Fly or drive through a fall: splash + shake. Break the skull and the tears stop.
- **Derby in the Skull Arena** (`bones derby`): a real S06 demolition derby bowl sits on the floor of every big
  Titanbeast skull (dirt ring, tyre wall, bleachers of fans, ten battered cars ramming nonstop, wrecks towed, fresh cars
  rolling in through the gate, which faces the skull's open back). `arenas` lists it as "Skull Arena".
- **Bone-road toll gate** (`tollgate go` / `tollgate smash`): where a road crosses the wastes, two pairs of tusks cross
  over the lanes, a vertebra lintel, a skull booth, skulls on posts and a femur barrier boom. Roll up slowly (< 6 m/s)
  and the boom lifts ("toll paid: one tooth"); hit it above ~9 m/s and it shatters into flying bone (slow-mo breath,
  the skull posts ring a dissonant chord, "TOLL UNPAID"); it grows back 25 s after you leave. A blast within 40 m
  brings the whole gate down until `bones restore`. `tollgate smash` = car, 180 m out, 120 km/h, heading for it.
- **Sound:** the wind moans through the wastes and ash hisses over the dunes; near a standing rib the wind whistles
  through it (pitch by the rib's length, louder the faster you pass); the Weeping Skull roars.
- **Commands:** `bones status|go|collapse|plume|weep|toll|derby|restore|list`, `tollgate [go|smash] [car|truck]`,
  `weepingskull [go [air] | sob]`, `ribs go [air] [agl N] [viper|jet|car] [speed S]`,
  `spine go [car|air]`, `skeleton collapse [nearest] | list | go [leviathan|titanbeast|skywing] [ground]`,
  `tarpit [go|ignite|erupt]`, `bones skull` (the Skull Arena: on the ground behind the Titanbeast skull, facing its open
  back). Target words for `fly … target …` / `target`: `ribs` (a homing plane flies through the cage at 45 % of its
  height), `skull`, `spine bridge`, `tar`, `weeping`, `toll`. God menu → Chaos → Bone wastes (collapse, Rib Cathedral,
  Spine Bridge, tar eruption, Weeping Skull, crash the toll gate, Skull Arena derby). Places add `bones.weepingSkull` and
  `bones.tollGate` (once found near you). `gca.json().features.bones` = { near, skeletons, chains, fallen, pits, plumes,
  falls, derbies, tollGates, tollSmashed }; `world.biome` reads `bones` inside.
- **Filmable scenes:**
  - *Rib slalom:* `time 18:00; ribs go air; fly viper agl 300 speed 210 target ribs in 6; wait 15`.
  - *Spine collapse:* `time 18:30; ribs go air viper speed 120; wait 4; skeleton collapse nearest; cam director; wait 30`.
  - *Bridge drop:* `spine go car; wait 3; skeleton collapse nearest; wait 20`.
  - *Tar eruption:* `tarpit go; wait 2; tarpit erupt; wait 10`.
  - *Toll unpaid:* `time 17:30; tollgate smash; wait 8`.
  - *The skull sobs:* `time 19:30; weepingskull go air; wait 4; weepingskull sob; wait 10`.
  - *Skull derby:* `bones derby; wait 12`.

### B18 · Candy pastel land (Pastel Sugarlands)

**Pastel Sugarlands.** Ring 3, east-south-east: the world melts into sugar. Pink dunes, cake mountains and soda lakes:
everything squishes and sprinkles fly. `soda go car; gas; wait 4; geyser`.

- **Where:** `biome go candy [agl N]` or `candy go [air|car]` (the nearest sugarlands' centre). Places → Pastel
  Sugarlands · <Flavour> Lake (`candy.soda-lake`, the nearest soda lake's shore) / The Great Layer Cake or Cake
  Mountain (`candy.cake-mountain`) / Gumball Globe (`candy.gumball-globe`: `teleport gumball-globe` works).
- **The land:** pink sugar dunes (smooth swells 10–60 m), pastel sugar meadows (mint, lemon, lavender, baby blue),
  sprinkles on the ground, fizzy foam lines on the lake shores, chocolate-brown banks along the rivers (the rivers
  and the far seas are chocolate). Sky candy-floss pink and blue, pink-white clouds, rainbow sprinkles drifting in
  the air, powdered sugar on everything above 900 m. Explosions here are the `candy` style: pastel smoke, sprinkle
  chips, no soot.
- **Cake mountains** (one per 7 km cell): 3–6 stacked tiers of sponge (vanilla, chocolate, strawberry, lemon) with
  cream and jam fillings in the walls, icing dripping over every tier edge, sprinkled icing on every ledge, gumdrops
  on the ledges, a cream slump at the foot. 400–1,100 m tall. **The Great Layer Cake** (1 in ~6): 1.2 km, 6 tiers, a
  cherry the size of a stadium on top. `cake go [great] [air|top] [viper|car]`. Some cake tops hold a little soda pool.
- **Cake collapse (destruction):** blast the FOOT of a cake mountain (the bottom tier's wall, below its first ledge):
  each blast fills a squish meter by its reach (40 m total: one big bomb, or ~3 rockets; smaller hits just puff
  cream). Then it goes like a dropped cake: the bottom tier squishes and bulges, the tiers above slump and **slide off
  one another toward the blow** (top first, tilting, dropping, crushing whatever they run over), the ground re-forms
  as a squashed stump with frosting heaps where the tiers came to rest, and a **frosting avalanche** (E05, white) rolls
  off the slumped side into the valley. Slow-mo and a deep wet rumble when you are within 4 km.
  `cake collapse` brings down the nearest standing cake (≤ 9 km) toward you. Collapsed until a world restore.
- **Scatter:** lollipop trees 6–18 m (swirled discs that glow softly at night), gumdrop bushes, candy-cane posts,
  marshmallow boulders and jelly cubes 2–8 m (bouncy: cars bounce off them), cupcake cottages, cotton-candy trees;
  sugar villages (cupcake cottages round a gumball machine, a gingerbread-style hall, a candy factory with pipes and
  tanks, wafer fences) and cotton-candy farms. Roads are the candy-stripe style (red / white stripes, candy-cane rails).
- **Lollipop pops:** ram, shoot or blast a lollipop tree and its disc pops off the stick and **rolls away like a
  wheel** (a real physics body, 7–15 m/s along the hit, bowling over what it meets; ≤ 16 at once, gone after ~24 s),
  with a burst of candy chips. A monster truck through a grove = a stampede of rolling candy.
- **Jelly wobble:** every blast in the sugarlands makes the squashy things around it (gumdrops, marshmallows, jelly
  cubes, cupcakes, cotton candy, lollipops) jiggle for ~1.5 s, out to 2.6× the blast's reach (≤ 64 at once), with a
  rubbery squeak. `candy wobble` jiggles everything around you.
- **Soda lakes** (lakes ×2.5): every lake in the sugarlands is soda: **cola**, **lime** or **berry**, fizzing
  (bubbles rising and popping, a foam line at the shore). `soda go [car|air|viper]` puts you on the shore facing it.
- **Soda geysers (the surprise):** anything that falls into a soda lake (a car, a bomb, a plane crash) or a blast on
  it sets the lake off: **5–12 foam columns 80–200 m high** burst across it over ~1.5 s and stand for 8 s (crowned
  with splashes, the whole lake boiling white), then collapse into falling foam. Everything within 15 m of a column
  in its first 2 s is thrown straight up at 25–40 m/s: cars, boats, planes. Cooldown 45 s per lake for the automatic
  trigger; `geyser` erupts the nearest soda lake (≤ 7 km) any time.
- **The Gumball Globe** (one per ~15 km of sugarlands, on a 600 m pink-and-white checkered pad, never on a cake): a
  200 m glass sphere packed with gumballs on a red stand (coin box, crank, red cap), its top 270 m above the pad.
  `globe go [air] [hammerhead|viper|car]`. Solid: cars bounce off the glass. **The gumball flood (the surprise):**
  crash into the glass faster than ~80 km/h, fly a plane into it, shoot / blast it until it gives (D01 hp 2,600,
  bullets weak) or run `gumballs`: the globe **shatters** (slow-mo, a flash, a crack and a shower of tinkling glass,
  240 huge panes tumbling onto the pad), the heap inside drains to the cup and **1,500 gumballs** (400 on low) pour
  out over 4.5 s and roll across the dunes and down the roads for 30 s, bouncing over cars (the ≤ 64 nearest to you
  are real physics balls that hit your car), then freeze as a candy-coloured pile (≤ 35 s for all). The globe stays
  broken until a world restore (`candy restore` brings it back; `gumballs` again on a broken globe restores and
  shatters it anew).
- **Fizz Lakes (geyser fields):** 1 soda lake in 5 is a geyser field: within 3 km of you it keeps throwing small
  spouts (20–60 m, up to 3 at once) and erupts on its own every 50–80 s. `soda go fizz [car|air]`, Places → Fizz Lake.
- **Waffle-cone lighthouses:** about 1 soda lake in 3 has one on its shore: a 30 m checkered waffle-cone tower, a
  chocolate gallery, a lit lamp under a strawberry scoop with a cherry; at night its beam sweeps over the soda.
  Destructible (blast / ram / shoot it: it bursts into candy chips with a candy blast), gone until a world restore.
- **Licorice arches:** red twisted licorice arches 25–50 m tall stand alone on the dunes (1 per ~40 ha): fly or drive
  through them; blasts shatter them into candy chips.
- **Commands:** `candy [status|go|soda|geyser|cake|globe|gumballs|wobble|restore]`, `soda go [car|air]`, `geyser`,
  `cake go [great] [air|top]`, `cake collapse`, `globe go [air]`, `gumballs`. Aliases: `sugarlands` = `candy`,
  `sodageyser` = `geyser`, `cakemountain` = `cake`, `gumballglobe` = `globe`, `gumballflood` = `gumballs`. Target words for `fly … target`: `soda`, `cake`,
  `globe` / `gumball` (aims at the middle of the glass). `gca.json().features.candy`: `{ cakesCollapsed, near, sodaLakes, geysers,
  eruptions, launched, discs, popped, wobbled, globe, globesBroken, gumballs, gumballsRapier, gumballsFrozen }`;
  `gca.json().features.world.biome` is `'candy'` inside.
- **God menu:** Chaos → Pastel Sugarlands → Erupt the nearest soda lake · Drive into a soda lake · Fly to the Great
  Layer Cake · Jiggle the candy around you · Go to the Gumball Globe · Shatter the Gumball Globe · Collapse the
  nearest cake mountain.
- **Filmable scenes:**
  - *Soda launch:* `day; soda go car; gas; wait 4; geyser; cam director; wait 10` — the car rolls into a cola lake
    and the lake erupts under it, flinging it 100 m up between the foam columns.
  - *Cake flyby:* `day; weather clear; cake go great air viper speed 160; wait 12` — the Great Layer Cake and its
    cherry fill the windscreen.
  - *Dropped cake:* `day; cake go great air viper speed 120; wait 4; cake collapse; cam director; wait 14` — the
    Great Layer Cake slumps, its tiers sliding off one another, a white frosting avalanche pouring into the valley.
  - *Gumball flood:* `day; weather clear; teleport gumball-globe; fly hammerhead agl 300 target globe in 10; wait 30`
    — the jet punches into the glass, the globe bursts and 1,500 gumballs flood the pad and the dunes.
  - *Lollipop stampede:* `day; biome go candy agl 3; wait 3; gas; wait 8` through a grove, or a rocket into one.

### B23 · Neon realm

**The showpiece biome.** Due south past 700 km (ring 4, home bearing 180°; `biome go neon` jumps there) the day
switches off: the instant you cross in, it is night, always — an ink-violet sky with stars, a hot-pink horizon band
and a huge **striped retro sun** sitting on the southern horizon in yellow-to-magenta bands, rising out of the haze as
you cross (≈ 2 s at 300 km/h, ≈ 1.5 s after a teleport; leaving fades back to the real time of day just as fast, no
shader compile). The world clock keeps running: `time 12:00` in the realm still looks like midnight.

- **Ground:** a dark mirror-glass plain ruled by a glowing grid — thin lines every 40 m, bright ones every 200 m — and
  ridged "grid mountains" (200–1,200 m, in bands) drawn by 40 m contour lines like wireframe. Black mirror lakes.
- **Five colour districts** (2.5 km cells): Synth Pink, Toxic Green, Ice Cyan, Sunset Orange, Ultraviolet. The grid,
  the hologram palms, the glowing data pylons and the glow shards take the district's colour; the sky's horizon, glow
  and haze tint toward it. All five are always within ~5 km of anywhere in the realm.
- **The beat:** everything pulses at 100 BPM (grid brightness, pyramid edges, rings, the sun), with a soft built-in
  synth kick + offbeat tick on the beat while you are in the realm (until the realm music exists; `neon pulse off`
  mutes it). The bass drop plays a sub-bass sweep; flying through a ring plays a chime.
- **Neon rain:** when it rains in the realm (light rain 12 %, storms 8 %), the streaks glow in the district colour.
- **Bass drop:** any explosion with a damage radius ≥ 30 m in the realm (a car explosion, missiles, bombs, a crashing
  jumbo, meteors, `drop`) drops the bass: the realm flashes white-magenta for 0.2 s, the grid **ripples outward** as
  a glowing wave at 300 m/s for 6 s, everything surges, and a 0.4 s glitch tears the screen (scanlines, cyan/magenta
  torn slices, chromatic split on Medium/High; Low gets the white flash only).
- **Grid burns:** blasts burn dark craters into the grid that stay: charred glass, broken flickering line stubs and
  sparks around the rim (up to 96 remembered craters).
- Explosions here use F01's `neon` style. Palms pop, pylons fall over, shards shatter when hit.
- **Neon pyramids** (100–600 m, one in ~40 % of the 1.5 km cells): dark mirror-glass bodies with blazing district-
  coloured edge tubes, scan lines climbing their faces on the beat; a soft halo shell around every tube, so they glow
  on every quality tier (bloom or not), and far edges stay visible as thin glowing lines 10+ km away. They are solid
  (crash into them) and destructible: a big blast or a plane hitting one **shatters** it — its edges and scan bands
  burst into up to 1,500 tumbling glowing sticks (6 s), a huge magenta neon fireball with a shock ring, the bass drop,
  a burnt crater in the grid, and a moment of slow-mo when you are close. Also **neon arches** (300 m) and
  **floating rings** (200 m, slowly turning, 120–320 m up): fly through a ring and it flares white with a chime
  (`💫 RING ×n`); fly or drive through an arch and it flares white (`✨ ARCH ×n`, the Sun Gate: `🌅 THROUGH THE SUN
  GATE`); fly through the Lightwell's beam and the whole realm whites out with a glitch.
- **Hologram whales:** 1 km wireframe whales swim slowly 400–900 m above the realm (one per ~7.5 km, in their
  district's colour, tail strokes, a scan band sweeping nose to tail). Fly through one — or blow something up next to
  it — and it **glitches apart** into drifting, flickering lines (your screen glitches with it), then reassembles 20 s
  later.
- **Light trails:** in the realm you leave a 10 s ribbon of light (a glowing wall behind cars and anything on the
  ground, a flat light sheet between the wingtips of a plane), and so do the nearest traffic cars (4 / 8 / 13 trails
  on Low / Medium / High); each piece takes the colour of the district it was laid in.
- Floating light motes take the colour of the district you are in.
- **Landmarks** (one set per ~24 km of realm): the **Neon Grand Pyramid** (1.2 km, five colour tiers stacked pink →
  green → cyan → orange → ultraviolet, a white-hot spike on top), the **Sun Gate** 4 km west of it (a 460 m nested
  pink/orange/gold arch: from its viewpoint 1.3 km north you look south through it at the retro sun) and the
  **Lightwell** 4 km east (a white beam 5 km into the sky), and the **Neon Ring Road** 6.5 km south: a 3 km ring
  road floating 55 m above the glass on glowing pylons, its deck dark glass with edges in all five district colours,
  dashed lanes and light pulses racing along it at 60 m/s. It is drivable (solid deck + edge walls within 3 km) and
  breakable: a blast on or under the deck knocks segments out — they fall as glass slabs and crash on the plain 55 m
  below — so you can blow a gap and jump it.
- **Laser fences** line the realm's roads (posts every 24 m a few metres off both shoulders, three glowing laser beams
  per span in the district colour). Drive through one and the span snaps: the beams whip apart into glowing sticks,
  sparks spray, an electric arc jumps between the two posts. Blasts snap every span they reach.
- In the sky: a **ringed magenta planet** hangs high in the north (7° wide), lit from the retro sun's side.

Commands:
- `district` → the colour district you are in. `district <pink|green|cyan|orange|uv> [agl N]` → teleport into the
  nearest district of that colour inside the realm (from the realm centre when you are elsewhere), 300 m up, facing
  the retro sun. Example: `district green`.
- `drop` → force a bass drop at the crosshair (where the camera looks, ≤ 4 km); `drop boom` adds a huge neon blast
  there (which also burns the grid).
- `pyramid` → the nearest neon pyramid + what is drawn; `pyramid go` → a viewpoint in front of the biggest pyramid
  within 4 km, approached from the north (retro sun behind it); `pyramid go grand` → 4.5 km north of the Grand
  Pyramid, 600 m up; `pyramid break [grand]` → shatter it now.
- Targets for `fly … target …` / `target …` (when a neon realm is within ~30 km): `pyramid` (the biggest one within
  4 km, aimed at a third of its height), `grand pyramid`, `sun gate`, `lightwell`, `ring`. Example (the jumbo strike):
  `biome go neon agl 600; district pink; fly jumbo agl 300 speed 160 target pyramid in 12; cam director; wait 20`.
- `whale` → the nearest hologram whale; `whale go` → 1.4 km off its flank at its altitude, facing it (then
  `fly viper` / keep flying straight through it). Recipe: `biome go neon; whale go; fly viper speed 200; wait 15`.
- `neon` → realm status (district, sky weight, beat, drops, burns); `neon pulse on|off`, `neon sky on|off|auto` (on = eternal night
  anywhere, for filming), `neon bpm <30..240>`, `neon burns clear`.
- State: `gca.json().features.neon` → `{ sky, district, beat, bpm, drops, wave, burns, skyMode }`;
  `gca.json().features.world.biome === 'neon'` and `.district` = the colour under you (`'pink'` …).
- Places (Teleport → Places/Biomes): `neon.district.pink|green|cyan|orange|uv` ("Neon realm · Synth Pink district" …),
  `neon.grandPyramid` (Neon Grand Pyramid), `neon.sunGate` (Sun Gate), `neon.lightwell` (Lightwell),
  `neon.ringRoad` (Neon Ring Road: you arrive ON the deck, heading east along it at 25 m/s — in a car, just drive).
- `gca.json().features.neon.whales` (drawn) / `.whaleGlitches`; `gca.json().features.neon.kit` → `{ items, tubes, bodies, rings, solid, broken, shattered, sticks, ringPasses,
  ringRoads, deckBreaks }`; `.fenceSnaps`.
- Filmable scene — "The gap": `teleport neon.ringRoad; wait 3; drop boom; wait 1; turbo; wait 8` (in a car: the
  blast ahead knocks out deck segments, the slabs fall, you fly the gap or follow them down).

Filmable scene — "Border snap at noon": `time 12:00; weather clear; biome go neon agl 400; wait 4; district pink;
wait 3; drop boom; wait 6` (noon sky turns to eternal night, then a pink district, a neon blast, the grid rippling out
and the glitch). Neighbours: the neon titan forest (B26) and the neon metropolis (B27) continue the same districts.

### B25 · Storm realm

**Storm realm.** A thunderstorm that never ends, ring 4 to the south-east: the sky closes like a lid over black wet
plains and bolts land every second or two. `storm go agl 1500 jumbo`, `lightning magnet on`.

- **Where:** `biome go storm` or `storm go [agl N] [jumbo|jet|viper|car] [speed S]` (`stormrealm` = `storm`) (the nearest realm's centre, heading
  south-east). Inside, `env.stormEffective` is 1 (W07 `storm` sky: rain, gale, anvil clouds on the horizon, flashes).
- **The land:** black glossy plains (±15 m swells), low basalt ridges and black mesas, puddle pans of mirror-black
  water that reflect every flash, fulgurite fields streaked with glass veins, 2–15 m fulgurite sculptures (lightning
  frozen in glass; they shatter), charred split dead trees (they topple and burn), 15 m lightning rods with glowing
  tips, iron debris.
- **The storm (B25 schedules it, E03 strikes):** inside the realm a bolt lands every 0.8–2.5 s (`stormCoreAt`: 1 beyond
  2 km inside the border, the rate scales with it), 1 in 8 is a superbolt. Bolts prefer the tall things (rods, sculptures,
  later tesla towers, anvils, the lightning tree) and your plane: 14 % of realm bolts go for it (× 1.3 above 800 m AGL),
  on top of E03's `lightning magnet`. E03 tears the plane apart part by part (engine fire, flaps, wing split, tail).
- **Glass scars:** every superbolt that lands on the ground fuses a 40–100 m crater of blue glass into the plain (deep
  blue in the middle, pale at the edge, crystal glints), the rim glows for 20 s and steams, a shock ring runs out and the
  sky flashes white-blue. They stay (≤ 40 per session; later superbolts re-light the nearest). `glass` lists them,
  `glass here` fuses one 60 m east of you.
- **Fulgurite waves:** after every strike the glass sculptures within 200 m light up one after another in a wave
  running out from the impact.
- **The Lightning Tree:** one per ~10 km, a 1.1–1.3 km dead tree of charred wood with blue glass seams and ~24
  branches of glowing blue glass, standing in scorched ground veined with glass Lichtenberg streaks. While you are
  within 6 km it is struck every 2–4 s (a branch tip or its crown): the whole tree flares, current runs down the trunk
  into a ring of light at its foot, the fulgurites around it light up. A big enough hit (a jumbo, a pile of missiles at
  the foot, `storm tree fell`) fells it: a 1 km fall (D03), crushing what it lands on. `storm tree go [air|ground]`
  (alias `lightningtree go` = `stormtree go`; `tree` is the tree finder's), Places → the Lightning Tree, `storm tree strike [super]`.
- **Tesla lines:** rows of 4–10 lattice towers 300–600 m tall, 1 km apart, with glowing coil heads. Each one zaps
  whatever comes within 400 m every 2–4 s (your plane takes a real E03 bolt thrown from the head; cars and people a
  D01 'electric' zap) or throws crawling arcs to its neighbour. **Tesla chain:** topple a tower (weapons, a crash,
  `tesla topple nearest`) or strike it twice in 10 s and it OVERLOADS: a blue nova at the head (60 m electric), the
  neighbours arc to it, then blow one after another 0.8 s apart down the line both ways (≤ 8 towers), each nova
  calling a bolt from the clouds onto its stump, each tower toppling (D03). Fallen towers stay down until a world
  restore. `tesla go [ground]` (Places → the Tesla Line), `tesla topple [nearest]`, `tesla overload [nearest]`,
  `tesla status`.
- **Floating anvils:** dark iron-rock slabs 80–300 m long with horns and torn rock roots, hanging 300–1,500 m over the
  plain (one per ~1.6 km cell), charged veins glowing cyan and violet. Bolts love them (they flare, current crawls over
  them). **Anvil gates:** two anvils < 600 m apart carry a permanent crawling arc; fly between them and you get exactly
  one E03 bolt per crossing (1.5 s cooldown, the bolt leaves from the arc). **Shoot an anvil** (weapons, a crash, or
  `anvil drop nearest`) and it tumbles ~1 km onto the plain (~12 s; the director films the landing): crater, huge
  storm blast, shock ring, debris; it stays in its crater (solid) until a world restore. `anvilgate go [viper|jumbo]
  [speed S]` (Places → the Anvil Gate) puts you 2.5 km in front of a gate at its altitude, heading in;
  `fly viper agl 600 speed 220 target anvilgate` homes through it.
- **The Glass Bowl:** a 400 m crater pre-fused into blue glass by one colossal bolt (Teleport → Places, `storm bowl go
  [ground]`).
- **Storm roads:** a 16 m lightning rod with a glowing tip stands on the shoulder every 100 m (alternating sides).
  While you drive a storm road a quarter of the realm's bolts hit a rod ahead of you: the strikes walk along the road
  beside you.
- **The wall cloud:** from outside, the realm's border is a 3 km black curtain of cloud on the horizon, flickering
  with lightning inside (up to 90 km away).
- Ball lightning (F05) rolls 4× more often inside.

Commands: `storm [status | go | core | bolt [super] | superbolt | glass [here] | bowl go [ground] | tesla …]`,
`glass [here]`, `tesla [status | go | topple | overload]`, `anvilgate [go | status]`, `anvil [status | drop]`.
Targets for `fly … target <x>` / the director: `anvilgate`, `anvil`, `tesla`, `lightning tree`.
State: `gca.json().features.biomeStorm` (realmWeight, core, bolts, superbolts, planeBolts, glass, avgInterval).
Plane damage commands are E03's: `lightning strike plane [super]`, `lightning magnet on`, `lightning status`.

Scene "Torn apart": `storm go agl 1500 jumbo speed 180; wait 2; lightning magnet on; cam chase; wait 40`.
Scene "Glass scars": `storm go agl 300 viper; wait 3; storm superbolt; wait 2; lightning strike here super; wait 6; glass`.
Scene "Tesla chain": `tesla go agl 300; wait 3; tesla topple nearest; cam director; wait 15`.
Scene "The tree": `storm tree go agl 600; wait 12; storm tree strike super; wait 4; storm tree fell; cam director; wait 30`.
Scene "Anvil gate": `anvilgate go viper speed 220; wait 1; fly viper agl 600 speed 220 target anvilgate in 8; wait 12`.
Scene "Anvil drop": `anvilgate go; wait 3; anvil drop nearest; cam director; wait 14`.

### B26 · Neon titan forest

**Neon titan forest.** Glowing trees 1–2 km tall in five colour groves (eternal night). Pods pop in chains, canopies
shatter into gliding petals, trunks fall for 30 s. `neonforest goto pink air 400`, `fell nearest`.

Ring 3, due south on the road to the Neon Realm (`biome go neontitan`): the sky goes dark for good (the neon night)
and the forest begins. One giant per ~0.7 km cell (more than half of them), 420 m apart at least, kept off the highways.

- **The titans:** black glass trunks 110–220 m wide, threaded with veins glowing in the grove colour; every 6–10 s a
  pulse of light climbs each trunk like sap (120 m/s). 3–6 stacked parasol canopies of glowing petals 500–1,200 m
  across (ribs and rims blaze), 40–80 light-vines hanging up to 400 m with beads of light dripping down them, seed pods
  the size of houses hanging in branches under the canopies, 6–10 root arches 100–200 m high you drive under, giant
  glowing mushrooms at the foot.
- **Groves:** Synth Pink, Toxic Green, Ice Cyan, Sunset Orange, Ultraviolet (B23's colour districts run on through the
  forest into the realm). The forest floor is dark with glowing mycelium lines in the grove colour, rivers run as
  liquid light, small glowing fungi and light-reeds grow everywhere, pollen motes drift in the glow.
- **From afar** every titan stays on the skyline as a glowing silhouette (impostors to 20 km on High, more when you
  fly high); LODs cross-fade with a dither, no popping.
- **Pods:** any hit of 50+ (a few cannon rounds, any missile, lightning) pops a pod in a neon blast; every pod within
  40 m goes 0.15–0.35 s later, so the whole branch goes off in a chain (`💥 Pod chain ×n`, event `podChain`). A bare
  branch drops its petals.
- **Canopies:** a missile or a crash into a tier sheds 6–12 petals that glide down for 20–40 s, see-sawing like
  leaves, then rest glowing on the ground and fade; strip a tier below 30 % and it lets go entirely (its pods drop and pop).
- **Felling:** a 100 m trunk band that takes ~900 damage (≈ 3 big missiles, a jet crash, a jumbo) breaks the trunk at
  the nearest cut below the hit and everything above it falls AWAY from the hit (D03): ~30 s for a whole titan, the
  parasols fold like umbrellas as it goes, the tip goes supersonic (sonic boom), slow-mo + a director side shot at the
  impact, a shock ring in the grove colour (+ F02's 1.5 km ring), every pod on it pops along the log, the canopies
  burst into hundreds of petals. It stays as a glowing log 1–2 km long (sap still runs along it) with colliders: drive
  along it. Falling titans crush what they hit; a titan that keeps being crushed by a falling neighbour goes down too
  (dominoes). A nuke fells every titan within 2 km, outward, as the shock reaches each one.
- **The Heart Tree:** one per ~20 km, 3 km tall, six huge canopies and a white-hot core (≈ 120 m) beating at 60 % of
  its height. The trunk has no collider through the core: **fly into it** → slow-mo, flash, a ring of light runs
  through every titan of the forest at 2.4 km/s, and every pod branch nearby goes off in a cascade.
- **Pollen storms** (surprise): every few minutes a grove exhales a drifting cloud of glowing pollen across your way;
  any explosion inside it ignites the whole cloud in a sparkling flash wave (180 m/s).
- **Chaos** (F06): in the forest the chaos director may fell a titan 0.5–3 km from you (`chaos event titanfall`).
- Reset (R) resets only you. God → World → Restore regrows every titan (felled, popped, stripped).

Commands:
- `neonforest goto <pink|green|cyan|orange|violet|heart> [air|ground] [agl N] [speed S] [wraith|car]` — teleport
  1.8 km out heading BETWEEN two giants of that grove (air, default 400 m), onto the forest floor facing a trunk
  (ground), or level with the Heart Tree's core 2.4 km out (heart). `wraith` arrives in the Wraith jet at 250 m/s.
- `fell [nearest | aim | heart | <id>] [towards <x> <z> | towards me | towards road | dir <deg>]` — fell a titan
  (aim = the one you look at); default direction: across your view; `towards road` drops it across the nearest
  highway (within 2.2 km).
- `podpop [nearest]` (= `neonforest pods pop`; `pods` is the violet forest's) — pop the pod nearest the camera (its branch chains).
- `neonforest status` → `{trees, lod0, lod1, imp, falling, fallen, popped, petals, colliders, heart:{x,z,id}, weight,
  nearest, pollen}` · `neonforest list` · `neonforest petals` (shed a tier) · `neonforest pollen [here]` ·
  `neonforest heart` (the forest-wide light wave) · `neonforest restore`.
- Events: `titanFell {position, height, color}`, `podChain {position, count}`, `neonforest.heart {position}`.
- Places: Teleport → Neon titan forest · <colour> grove (arrive 400 m up at 250 m/s between two giants) and · the
  Heart Tree. God → Chaos → Neon titan forest: fell nearest / fell the one you look at / pop a pod branch / pollen
  storm / fly to the Heart Tree. Phone: a FELL TITAN button shows near a giant.

Filmable scenes: `neonforest goto pink air 400; fly wraith; speed 280; wait 8; fell nearest; cam director; wait 40` ·
`neonforest goto cyan ground car; fell nearest towards road; wait 35` (a 1–2 km tree across the highway, then drive
along the glowing log) · `neonforest goto heart wraith speed 200` (fly straight into the core).

Alias: `neontitans` = `neonforest`.

### B27 · Neon metropolis

**Neon metropolis.** A city of light towers, holograms and light-trail expressways in eternal night. Everything
breaks; big blasts black out the power in a wave. `neoncity goto plaza air 300`, `blackout city`, `droneshow koi`.

Ring 4, SSW beside the Neon Realm (`biome go neoncity`, or `neoncity goto plaza`): one metropolis on the centre of
every neon-metropolis biome site, 6–10 km in radius, on a dead-flat black glass floor ruled by the glowing district grid.

- **The skyline:** thousands of towers on street grids turned their own way in each colour district (Synth Pink, Toxic
  Green, Ice Cyan, Sunset Orange, Ultraviolet: the realm's districts run on through the city). Heights follow
  150 m + 1,050 m · (1 − d/R)^1.6 ± 20 %: 1.2 km downtown, 150 m at the edge. Five kinds: 12-sided needles with
  setbacks and a beacon spire, slabs with setbacks, stepped ziggurats, twisted towers (70–200° of twist), ringed spires
  whose tilted halo ring precesses slowly. Every edge and ledge is a line of neon in the district colour.
- **Windows** pump in patterns: a giant EQUALIZER (bars 4 windows wide with white peaks, on the beat), digital rain
  streaming down the columns, scanner bands climbing, ripples, calm offices. The skyline glows through the haze from
  8 km (High), 5 km (Medium), 3 km (phones).
- **Expressways:** two ring roads (30 m and 55 m up) and four diameters (55 m and 80 m) stacked over the plaza, ramping
  down to the plains at the city edge (drive off the end of one). Glowing rails, lane dashes, pier columns with light
  strips. **Light-trail traffic:** up to 2,048 streaks (white heads one way, red tails the other, a few neon cars)
  flowing along every lane; the decks are solid within 650 m (drive them: `neoncity goto expressway`).
- **Holographic billboards:** rooftop signs, wall screens and 8 giant screens (80–110 m) ringing the plaza, showing
  invented glyph tickers, rotating wireframe shapes, a dancing silhouette, a looking eye, an equalizer (scanlines,
  flicker, never real brands). A missile, a burst of cannon or flying THROUGH one: it glitches 0.3 s, tears, then bursts
  into hundreds of big glowing pixels that tumble down, a neon pop, and its frame falls as one physical body.
- **Hologram creatures:** a 200 m koi swimming a figure-eight between the downtown towers (~350 m up), a 150 m
  jellyfish drifting over the city (tentacles to 240 m), a 400 m dancer looping an original dance on the plaza (the
  wave, the reach, a spin with the coat flaring, the call). Fly through one: the screen tears in a chromatic glitch
  (0.4 s), the hologram scatters into noisy blocks where you passed (event `hologramHit`). Blasts scatter them too.
  Off on low quality.
- **The power plant:** a 420 m reactor tower beside the plaza (white-hot slits, three coil rings with racing hot spots,
  a beam of light 3 km into the sky: you see it from anywhere in the city) and 6 amber substations on the inner ring.
- **Blackouts** (surprise): any blast of 40 m+ in the city, or a destroyed substation, cuts the power: a wave rolls out
  at 400 m/s up to 2.5 km and EVERY light in it dies (tower edges, windows, billboards, rails, the ground grid), sparks
  crackling along the front; 6–10 s later the lights flicker back, staggered. Destroy the reactor (≈ 2,600 dp: bombs,
  a jet, a jumbo, or `blackout city`): two neon blasts up the core, a white-out, the beam dies, and the blackout rolls
  across the WHOLE metropolis; it stays dark (only fires, the sky, the cars' lights and the drones) until
  God → World → Restore / `powercut restore`. Event `blackout {position, radius, total}`.
- **Drone show** (surprise): every 3 min while you are in the city (or `droneshow`) 1,500 light drones (800 / 400 on
  Medium / Low) take off from the plaza and draw a heart, a skull with red eyes, a koi, then the silhouette of what you
  are (car side view, jet top view, a figure on foot), burst like a firework and land (~60 s, facing you). Battery
  powered: the show goes on through a blackout. Blasts knock the drones they reach out of the sky, sparking; a plane
  through the swarm drops the 200 nearest its path.
- **Destruction:** slabs and ziggurats are D02 buildings: missiles, jets and jumbos fracture them slab by slab; the
  chunks keep their neon edges, which flicker out floor by floor as the building pancakes. Needles, twisted towers
  and ringed spires are D03 columns: break one of their 8 segments (a few missiles low on it, a jet, a jumbo) and
  everything above snaps and topples AWAY from the hit, the real tower model in pieces (a 1 km needle takes ~15 s
  to land, crushing what it falls on), then its neon flickers out on the ground. `neoncity topple tallest` drops the
  tallest one near you across the nearest expressway.
- **Expressway spans** are D03 chains (16 spans per section around you): kill a pier and the spans on it swing down,
  cars riding them; the gap stays.
- **Real cars:** on an expressway deck, the light trails within 250 m of you turn into up to 12 physical cars (black
  glass, a neon rim, lit lamps) driving their lanes at the trails' speed: ram them, blast them, push them off the
  deck; knocked off their line they tumble as free wrecks. Out of the window they hand back to their light trails.
- Everything stays broken until God → World → Restore (`neoncity restore`).
- The neon night (retro sun, ringed planet, district haze) and the realm's beat run here too; big blasts trigger the
  realm's bass drop; your car leaves a light trail.

Commands:
- `neoncity goto <plaza|top|expressway|powerplant|pink|green|cyan|orange|violet> [air|ground] [agl] [viper|wraith|car|foot]`
  — `top` = level with the tallest tower's tip (`top ground` = on the roof of the tallest flat-topped tower, in your
  vehicle), `expressway` = on the nearest expressway deck in the right-hand lanes, rolling at 25 m/s, `plaza` = over the
  plaza facing the power plant.
- `hologram <koi|jellyfish|dancer> [here|home]` — bring a creature in front of you (the koi swims through the point
  in front of you at your height ~8 s later; the jellyfish drifts in just above you; the dancer stands 260 m ahead)
  or send it back to its route. God menu: Chaos → Neon metropolis → Hologram koi / jellyfish / dancer here.
- `neoncity topple [nearest|tallest] [me|away]` — snap a needle / twisted / ring tower within 1.7 km and topple it
  (default: across the nearest expressway; `me` = toward you).
- `powercut [here|city|<x> <z>|restore] [radius]` (same as `blackout here|city|restore|<x> <z>`; a bare `blackout [s]` is the
  planes' avionics blackout) — here = a wave from you (2.5 km), city = blow the reactor (dark until restore), x z = an
  ABSOLUTE point, restore = everything back on.
- Chaos director (F06): `chaos event blackout [reactor]` — inside a metropolis a substation in front of you blows and
  the wave rolls out (2.5 km at 400 m/s): towers, screens, holograms, the grid ground AND the neon roads / expressways
  go dark, sparks ride the front, the lights flicker back 6–10 s later; `reactor` (or 25 % at Mayhem+) = the reactor
  goes and the city stays dark until `powercut restore`. Picked by the director on its own while you are in a metropolis.
- `droneshow [heart|skull|koi|car|stop]` — start the show now (optionally opening with one shape).
- God menu: Chaos → Neon metropolis → Blackout here · Blackout: blow the reactor · Power back on · Drone show ·
  Hologram koi / jellyfish / dancer here.
- `neoncity status` → `{towersStanding, towersDown, towersDrawn, powerOn, blackoutT (s, −1 = until restore), reactor,
  substationsDown, blackouts, droneShow, dronesDown, streaks, decks, billboards, billboardBursts, hologramHits,
  toppled, fallingTowers, spansDown, skylineCities, skylineDrawn, worker, metro}`;
  `neoncity restore` (towers, billboards, power).
- Places: `neoncity.plaza`, `neoncity.top`, `neoncity.expressway`, `neoncity.powerplant`, `neoncity.district.<colour>`.

Far skyline: every metropolis within 36 km (high; 22 / 12 km on medium / low) stands on the horizon as a glowing
skyline (its tallest towers, same neon edges and beat windows, they black out with the city). Filmable approach:
`neoncity goto plaza air 900 viper` then fly 20 km out and turn back, or arrive from afar with `teleport` and watch it
grow. The towers are generated in a background worker (no hitch when a city streams in).

Scene: `neoncity goto top air 900 viper; wait 3; droneshow koi; wait 12; blackout city; cam director; wait 20` — the
drones draw the koi over the plaza, then the reactor blows and the skyline goes dark in a wave under the glowing swarm.
Hologram pass: `neoncity goto plaza air 350 viper; wait 3; hologram koi here; wait 10; cam director; wait 12` — the koi swims
into the jet's path between the towers, the screen tears as you pass through it, the equalizer windows pump below.
Billboard burst: `neoncity goto plaza air 120 viper` then fly through one of the giant plaza screens.
Topple: `neoncity goto expressway; wait 4; neoncity topple tallest; cam director; wait 18` — a 1 km needle falls across
the river of light trails you are driving in.

Alias: `holo` = `hologram`.

### C01 · People of the world (character system)

Every person in the game (pedestrians, the concert crowd, cabin passengers, the player on foot, and the people you
spawn) is a little low-poly human on one shared skeleton, and they react like people:

- **Rubberneck.** When something blows up, every head within 25× the blast radius (up to 1.2 km) snaps toward the
  fireball at the flash, in the same instant, the whole concert included. People close to it scatter; everyone else
  **flinches when the boom arrives** (sound travels at 343 m/s, so a crowd 700 m away flinches 2 s after the flash).
  Heads hold on the fireball for about 2 s, then life goes on. Spawned people also half-turn their bodies toward it.
- **Thrown.** Spawned people inside a blast are thrown by the shock front, flailing and spinning, slam into the
  ground, lie there a moment and get back up (inside 2.2× the radius they cower instead).
- **Soot.** Anyone within 1.5× the blast radius comes out blackened (up to 60 % darker); it fades over a minute.
- **Blinking.** Everyone blinks, each at their own rhythm. Lightning X-rays people as dark silhouettes with an
  electric rim.
- **20 moves:** hover, flyFwd, guard (fighting stance), jabL, jabR, hook, uppercut, kick, roundhouse, charge,
  fireBeam, raiseOrb, skydive, flail, sitPilot, phoneFilm, dance, march, wave, cower (plus the 33 older ones:
  idle, walk, run, flee, talk, phone, cheer, clap, jump, sway, flinch, tumble, lieBack…). `fight` = a street fighter
  throwing random strikes from the guard.

**Spawn → People** (god menu, or `spawn <id> [xN] [sky]`): `person.idle`, `person.dancer`, `person.fighter`,
`person.marcher`, `person.filmer`, `person.waver`, `person.cheerer`. With `sky` they rain down flailing, slam into
the ground and get back up: `spawn person.dancer x20 sky`.

| Command | What it does |
|---|---|
| `char lineup` | every move side by side 12 m in front of the camera, facing it (two rows when 3 m spacing does not fit the view) |
| `char spawn 10 dance` · `char spawn 5 flail at 0 40` | n people playing a clip, ahead of the camera or around absolute X Z (`fight` works too) |
| `char play <clip>` | every `char` person switches to that clip |
| `char aim [s]` | the nearest one points a fist at the nearest sky plane and tracks it (default 6 s) |
| `char blast [m] [radius]` | a small blast m metres from them (default 60 m, radius 6): heads turn, the boom makes them flinch; use a short distance (`char blast 4 8`) to throw them |
| `char clear` | removes the `char` people · `char clips` lists the clips · `char stats` prints the pool |

`gca.json().features.characters` = `{ live, rows, frozenRows, instances, drawn, drawCalls, actors }` (live = people
posed on the CPU this frame, budget 32 on phones / 64 on desktop).

**Filmable scenes:**
- Turntable of the move set: `day; char lineup; cam orbit` (12 s).
- Rubberneck: `char lineup; wait 3; char blast 60`: twenty heads whip round together, then the flinch on the boom.
- Rag-doll comedy: `char spawn 30 fight; wait 2; char blast 5 9`: the fighters fly, land flat and get back up swinging.
- The concert: `teleport concert; wait 4; explode`: hundreds of heads turn to the fireball in the same frame, the
  near fans are thrown, the far rows flinch a beat later.

### C02 · Your character (character customizer)

Make your own person in a minute, then become them on foot or as the ki hero. A clean editor over a live 3D preview
that turns as you drag it: height (1.50–2.10 m), shoulders / hips / girth, Everyday / Athletic / Heroic builds, skin
tones, four faces (calm, bold brows, bearded, freckled), seven hairstyles (bald, buzz, short, swept back, long, bun,
ponytail), tops (tank, tee, long sleeves, jacket over shirt), bottoms (trousers, shorts, skirt, long skirt, dress, long
dress), martial wraps (sash + forearm / shin wraps), hats (cap, sun hat, beanie, crash helmet), sunglasses, bag or
backpack, a **cape that flutters** (hangs still standing, streams behind when you run, fly, fall or get hit), every
colour (swatches + a hue / saturation / lightness picker) and the hero's **aura colour**. Save up to 12 characters,
share one as a short code, paste a friend's code.

- **Open it:** Tab (pad GOD, phone ☰) → Become → **My characters** → Character editor / New character, or `look edit`.
  Mouse drag turns the preview, wheel zooms; Q / E switch tabs, R randomize, X crash test, Esc closes. Pad: D-pad
  moves, A changes, LB / RB tabs, right stick turns, LT / RT zoom, Y randomize, X crash test, B closes. Phone: the
  preview is on the top half (drag / pinch), tabs as chips in the bottom sheet, buttons pinned at the bottom.
- **Buttons:** Save · Become (on foot) · Become hero · Share (copies the code) · Paste (loads a code) · Randomize (a 1 s
  slot-machine roll through 20 people) · **CRASH TEST**: the panel slides away, time drops to 0.3, a hatchback rolls in
  at 45 km/h and hits your character at the knees; the body cartwheels over the bonnet (cape streaming), the camera
  follows it for 3 s, then everything is back in the editor.
- **Become:** the Become tab also lists `Me: <name>` (`become me`: on foot in your look) and `Hero: <name>`
  (`become me.hero`: the hero wearing it, with your aura as his base ki colour; Gold / Blue / Violet keep theirs).
- **Codes** look like `GCAC1-AQ…` (≈ 50–70 characters, name included). They are **stable across versions** (a version
  byte leads the code; old codes keep loading). `?char=<code>` in the URL wears it from the first second (on foot and
  as the hero), like `?car=`. The choice is remembered between sessions.

| Command | What it does |
|---|---|
| `look` | the current look: name, height, code, what the walker / the hero wear, saved count |
| `look edit` · `look edit new` · `look edit random` · `look edit <code\|name>` | open the editor on the current look, a random one (with the slot-machine roll, CRASH TEST glowing), or a saved one |
| `look random [seed]` | wear a random character on foot AND as the hero; prints its code (same seed = same person) |
| `look use <code\|slot name\|#> [me\|hero]` | wear a code / a saved character (default both: on foot and the hero) |
| `look me <code>` · `look hero <code>` | only the on-foot body / only the hero |
| `look share` | the code of the current look |
| `look list` · `look save [name]` · `look name <name>` | saved slots (12) · save the current look · rename it |
| `look reset [me\|hero]` | back to the stock walker / Kestrel |
| `look crash` | the CRASH TEST (opens the editor if needed) |
| `look close` | close the editor |

`gca.json().features.look` = `{ name, code, onFoot, hero, open, slots }`.

**Filmable scene (a custom hero):** `look random 7; become hero; wait 1; hero at park agl 2; wait 2; hero form violet`
(your colours, your cape, his powers). Crash test close-up: `look edit random; wait 2; look crash` (3 s of
slow-motion cape cartwheel; record it).

### C03 · Ragdolls

Every person you hit (with the car, a blast, a plane, a missile, or another flying body) becomes a real ragdoll: a
13-joint body that cartwheels over the roof, windmills its arms while airborne, bounces on the asphalt, slides into
walls and crumples. When it stops, it **stays where it fell, in its own crumpled pose**, until the next blast or car
throws the pile again; after a few seconds the person **blends into a lying pose and gets back up** (NPCs then run
off). Blasts throw people outward in a ring (bigger blasts = faster: a car bomb ~25 m/s, a nuke up to 120 m/s), with
soot on the close ones and a thin dust trail behind anyone thrown higher than 60 m. Thuds, "oof"s and screams in
flight come with it. Up to 64 bodies fly at once on a phone, 256 on desktop; up to 512 / 1024 settled bodies lie
around for free. A body that comes to rest upright on a bench, a car or a roof fires the toast **"🎯 Stuck the
landing!"**. A body thrown into a wall, a car or a window faster than 22 m/s cracks it (human cannonball), and the
longest flight of the session pops **"🪂 Air record: 64 m in 3.1 s"**.

| Command | What it does |
|---|---|
| `ragdoll here [N] [dist]` | N calm people (default 30, max 120) standing in a tight block `dist` m ahead of the camera (default 15), facing it. They don't dodge: they freeze in the headlights |
| `ragdoll launch [N] [speed V]` | the N people nearest to the last `here` block (else the crosshair) fly outward at ~V m/s (default 20 people, 35 m/s) |
| `ragdoll blast [radius R] [speed V] [crosshair]` | a pure ragdoll blast (no fire, just a dust ring and a thump): everyone within R m (default 20) flies outward at up to V m/s (default 8 + 0.4·R = 16: the pile lands inside the radius, so the next `ragdoll blast` throws it again; `speed 60` sends them out of the frame); lying bodies are thrown again. At the last `here` block when it's within 250 m, else the crosshair (`crosshair` forces it) |
| `ragdoll bomb [N] [c4 \| timed \| sticky] [calm]` | X04 charges stuck **between the shoulder blades** of the N people (default 3, max 12) nearest the last `here` block (else the crosshair): each runs off screaming, the people around stare and scatter (`calm` = they just stand there). Then `detonate c4` / `detonate sticky`; timed bombs beep faster and go off by themselves after 5 s. Needs X04 |
| `ragdoll freeze [radius R] [seconds S] [max N]` | ice without the freeze bomb, at the last `here` block (else the crosshair): every flying / tumbling / lying body within R m (default 25) **holds its exact pose as ice** (mid-air too) for S s (default 8); the N standing people nearest (default 24) turn into **ice statues** in a frost wave. Any blast, a `ragdoll blast` or a car at any speed **shatters** them (shards, ice chips, glass tinkle, then they fly); when it thaws they crumple where they stood and get up |
| `ragdoll shatter [radius R]` / `ragdoll thaw [radius R]` | end the ice now: shatter = every statue bursts with a small pop outward, thaw = they just crumple |
| `ragdoll clear` | every body is handed back to its person, standing |
| `ragdoll status` | `{ active, frozen, launched, styles, record, cap, solverMs, casts, drawCalls }` (also `gca.json().features.ragdolls`; record = longest flight in m) |

Real explosions (`explode`, `blast …`, missiles, plane crashes) throw people too, and re-launch every body already
lying in reach. A fast body that flies into standing people knocks them over too (**domino**: a body thrown at a
crowd bowls it over), planes and wreck pieces scoop up bodies lying in their path, lightning jolts the people it
hits into the air, sooty. `char …` people (C01) are ragdolls too when a blast throws them.

**People are targets** (X04): a thrown sticky bomb, C4 or timed bomb that touches a person (walking, sitting, tumbling,
flying or lying: the test uses their posed body, arms and legs included) **sticks to them** and rides the body
wherever it goes: the person bolts away from the camera screaming while everyone within 10 m stares and scatters;
when a blast throws them, the charge **flies with the body** (the next charge in a ripple goes off mid-air), lies with
it, and gets back up with them. People walking or running over an armed mine set it off (and so does a tumbling
body landing on one). `charges` lists a charge riding someone as `on: "person"`.

**Ice statues** (X06 freeze bomb): the freeze bomb's frost wave turns everyone in reach into frosted, pale-blue
statues in the pose they were in (mid-stride, mid-scream, mid-flight); bodies already flying stop dead in the air.
They hold for the field's 8 s: ram one with the car or throw a blast and it bursts into shards and flies; when the
ice melts the statues crumple to the ground and the people get back up. `ragdoll status` counts them as `iced`.

**You are a ragdoll too** (`become foot`): a car, truck or plane running you over, a blast near you, or a landing
faster than 25 m/s throws your body (the camera follows it in third person). You get up after 1.5 s lying, or
earlier with any movement key.

**Filmable scenes:**
- The pile (16 s): `day; ragdoll here 40; wait 1; slowmo 0.3; ragdoll blast; wait 6; ragdoll blast`: a ring of 40
  bodies tumbling outward, the pile settling, then the second blast launching the whole pile again.
- Bowling (12 s): `become car; ragdoll here 40 120; autoslowmo on`, then drive into them at full speed: bodies peel
  off the grille and roll over the roof.
- Walking bombs (12 s): `day; ragdoll here 30 25; wait 1; ragdoll bomb 4 timed; wait 8`: four people with beeping
  bombs on their backs sprint out of the block in four directions, the crowd scattering, then four blasts throw them
  (and whoever is near) across the street.
- Human chain (10 s): `ragdoll here 40 20; wait 1; ragdoll bomb 6 c4 calm; wait 1; slowmo 0.3; detonate c4`: the
  first brick throws the next carrier into the air and their brick goes off mid-flight, six times.
- Ice statues (12 s): `day; ragdoll here 40 25; wait 1; ragdoll freeze; wait 2; slowmo 0.3; ragdoll blast speed 30`:
  a frost wave turns the block into statues, then the blast shatters them outward in slow motion.
- Frozen mid-air (10 s): `ragdoll here 30 20; wait 1; ragdoll blast speed 25; wait 0.5; ragdoll freeze radius 60 seconds 4; wait 5`:
  the pile freezes at the top of its arc, hangs there, then rains down.
- Dome of people (14 s): `ragdoll here 60 40; wait 1; blast nuke ahead 400`: sixty people blown outward in a
  dome at up to ~70 m/s, then raining down around the camera.

### C04 · Crowds 2.0 (thousands of people: panic waves, phones, onlookers, the wave)

The city is **busy**: window shoppers and chatting groups line every shop front, plazas pack with clusters and street
audiences, the beach concert is full. Up to **4000 static people** on desktop (1200 on phones, + the concert's own
crowd), drawn in 3 levels of detail: the far ones (beyond ~120 m, 80 m on Low) are 48-triangle "sticks" that still
animate, so a city seen from a plane or from the hero's altitude is full of tiny moving people.

- **Panic rolls out as a wave.** Any explosion (or `people panic`) starts a ring at **6 m/s** from the centre: people
  within 2.2 × its radius bolt when the ring reaches them, nearest first. Then **contagion**: anyone who sees a runner
  (walkers within 8 m, whole crowds within ~24 m) runs 0.3–0.8 s later, street after street, out to 250 m past the
  ring. Runners flee away from the blast and bend around buildings; the near ones (≤ 70 m from the camera) are real
  pedestrians (hit them, they ragdoll), the far crowd sprints on the GPU and fades out at the end of its run. **20 s
  after the last panic the fled walk back** to where they stood. People knocked by the blast itself still fly (C03).
- **Phones up.** Explosions of radius ≥ 12 (a car blowing up and bigger), plane crashes, collapses, the hero's
  transformations and the Sky Orb make **30 % of the calm people 60–400 m away** turn toward it and film for 6–15 s
  (they react when the sound reaches them), heads tracking it. **At night the screens glow**: a field of little lights.
- **The concert cheers** (4 s, cheering and clapping) at any blast more than 150 m away.
- **Onlookers.** 12 s after a crash, a big blast or a collapse, 10–40 people walk over and form a **ring 15–30 m round
  the wreck**, filming, arms crossed, looking around, for 60 s, or until something explodes within 100 m (they scatter).
- **The wave.** Fly a plane below 300 m (or hover as the hero) over the concert and the floor **does the wave**: bands
  of standing, cheering fans sweep across it, five passes; S06 stadiums start their own wave on low flyovers too.
- **Beaches** have sunbathers lying in loose rows facing the sea and a **beach-volleyball game**; **stands** built
  by other features (`addCrowdArea`) fill with seated fans who stand for the wave.
- **Stampedes.** A panic that more than 60 people catch **shoves the bins, cones and light props** along the runners'
  paths (near the camera, where props are physical). The crowd's scream swells with the size of the panic, and
  cheering crowds / the wave get their own roar.

| Command | Effect |
|---|---|
| `people density 2.5` | people density 0.5×–3× (god menu World → People): walkers × it, the static crowd refills at it nearest first (extra shop-front and plaza groups appear above 1×) |
| `people panic` | a panic wave from the crosshair point (no damage); `people panic downtown` / `people panic 120 -300` (absolute X Z) / `people panic concert r 30` (radius 30: ring reach 66 m) |
| `people film` | everyone in view (85 %, 6–600 m) films the crosshair point for 6–15 s; `people film concert` = a place |
| `people cheer` | the concert crowd cheers and claps for 4 s |
| `people wave` | the nearest concert floor / stand crowd does the wave now (5 passes / 2 laps) + S06 stadiums within 2.5 km |
| `people gather here` | an onlooker ring forms round the crosshair point (or `people gather downtown`) for 60 s |
| `people count` | `static` (drawn crowd members) · `dynamic` (walkers) · `fleeing` · `filming` · `cheering` · `gathering` · `sites`; the same object (+ `density`, `shoved` = props pushed by stampedes, `wave` = the last wave report) is `gca.json().features.people` |

**Night of phones** (25 s): `night; people density 2.5; fly jumbo target concert in 12; wait 14; people film` → the
jumbo comes down on the beach, the panic wave rolls up the promenade, then hundreds of phone screens light up across
the beach facing the wreck. A high wide shot reads best (`director shot wide`).

**The panic wave from above**: `day; people density 3; hero at downtown agl 90; wait 3; hero look downtown; wait 1;
people panic downtown r 15` → the ring of running people expands at 6 m/s and jumps from group to group along the
sidewalks for ~40 s; 20 s later they drift back.

### C05 · Animals (herds + birds)

**Herds** graze, wander and stampede across the countryside: **cows, pigs, sheep, horses and chickens** in every S03
farm's pens (chickens around their coop), **deer** in the forests, herds of **savanna striders** (an original striped
horse), **savanna leapers** (antelope-like) and **plains oxen** on the savanna, **wild horses** on the plains, sheep in
the mountains, a few cows and horses around the start region. Same seed = same farm herds in the same places. They
graze with their heads down, walk to new spots, lie down at night, lift their heads at a horn. **Scare them** (a vehicle
above 20 km/h within 25 m, a horn within 40 m, any blast, a hero landing, a plane below 60 m, gunfire) and the herd
**stampedes**: the whole herd turns together and gallops away (8–20 s) with a hoof rumble, **flattening the farm
fences** and **bowling people over**. **Hit them and they fly**: the car loses momentum by the mass ratio and its nose
dents / crumples (a cow at 110 km/h really hurts a car; a semi ploughs through), the animal cartwheels away as a quad
ragdoll, legs flailing, mooing all the way, lies a while, then gets up and wanders off dazed. Blasts throw them
radially (charred near the centre), F02 shock fronts sweep whole herds into the air, a **hero ground pound in a sheep
field makes a ring of airborne sheep**. **Coop burst:** a hit on a farm's chicken coop (or driving into it) releases 30
chickens in a cloud of feathers. At night their eyes catch your headlights.

| Command | Effect |
|---|---|
| `animals herd cows 40` · `animals cows 40 ahead 200` · `animals herd sheep 30 at 1200 -800` | a herd (cows, pigs, sheep, horses, deer, striders, leapers, oxen, chickens) 60 m ahead (or `here`, `ahead D`, `at <place / X Z>`) |
| `animals stampede` · `animals stampede from 1200 -800` | the herds near you stampede away from you (or from that absolute point) |
| `animals launch 18` | the nearest herd is thrown into the air (~18 m/s, 4–60) |
| `animals calm` | everyone stands up, stampedes end |
| `animals wild off` · `animals wild on` | wild herds in the countryside off / on |
| `animals list` | herds (species, count, distance, stampede, flying) + flocks + stats (car hits, fences, people bowled, longest flight) |
| `animals clear herds` · `animals clear birds` · `animals clear` | remove herds / flocks / both |
| `spawn animals.herd.cow` | Spawn → Animals (also `.horse .pig .sheep .deer .strider .leaper .ox .chicken`) |

**Birds**: **starling murmurations** (up to 2000 birds folding through the sky; one forms at dusk between you and the low
sun), **gulls** over the coast and on the beaches, **V's of geese**, **pigeons** on city plazas. Ground flocks burst into
the air when you come, a horn flushes them, a plane / the hero passing within 40 m scatters a flock, explosions and
huge / nuke shock fronts knock birds out of the sky. **Bird strike:** a plane through a flock rolls 35 % per engine
that swallowed birds to catch fire (feathers out of the intake, a thump, a short slow-mo); sky-traffic airliners too.

| Command | Effect |
|---|---|
| `animals flock 1500` · `animals murmuration 800 ahead 400` | a starling murmuration (default 800 birds, 260 m ahead, 90 m up; at your altitude when you fly) |
| `animals gulls 30` · `animals gulls 20 ground` | gulls circling 38 m up · sitting on the ground |
| `animals geese 25` · `animals pigeons 40 here` | a V of geese crossing in front of you · pigeons on the road |
| `animals knock 120` · `animals scatter` · `animals ambient off` | birds fall out of the sky · every flock bursts · no ambient bird life |

`gca.json().features.animals` = `{ total, ragdolls, flocks, herds, birds, stampedes, launched, carHits, record, knocked,
strikes, engineFires, herdList, list }` (total = animals in herds). Budgets: 150 / 320 / 500 animals (Low / Medium /
High, phones × 0.6), wild herds use at most 60 %; 600 / 1200 / 2000 birds. Draw calls: one per species present (+ its
box LOD beyond 150 m), one for every blob shadow, one for every bird.

**Scene: cow stampede** — `day; truck semi; animals herd cows 40 ahead 200; wait 2; gas 10; wait 8` (the semi ploughs
through the herd at speed: cows somersault over the cab; try `bullettime on` just before the hit). **Scene: the ring of sheep** —
`day; become hero; animals herd sheep 40 here; wait 1` then fly up and ground-pound (Q) in the middle.
**Scene: flying cows** — `day; animals herd cows 30 ahead 80; wait 3; animals launch 22; wait 5`.
**Scene: the murmuration and the bomb** — `sunset; animals flock 1500 ahead 320; wait 3; shockwave huge ahead 380 air 80; wait 6`.
**Scene: bird strike** — `sunset; fly jumbo; animals flock 1800 ahead 900; wait 14`.

**Flat worlds (G07):** wild herds and Earth's ambient birds stay on Earth; herds and flocks you spawn work there as usual.

### C07 · Skydive, parachute, wingsuit

Jump out of anything at any height. **Freefall** belly-down (terminal ~190 km/h), track forward with W, tuck into a
**head-down dive** (Shift, ~280 km/h) with speed lines streaming past. **Space opens the wingsuit**: you fly (glide
2.5 : 1 at 180 km/h, 160–250 km/h; W dives, S flattens, A/D bank up to 50°). Skim the terrain: below 30 m at speed
the wind roars, the speed lines thicken and every pass under 10 m counts (**"🔥 CLOSE PASS 6.2 m · 214 km/h"**). Fly a
wingsuit into a car, a building or a prop above 180 km/h = **HUMAN MISSILE**: it crumples / cracks (D01), slow-mo, and
you ragdoll over it. **Space again (or G) pulls the chute**: lines whip out, the striped ram-air canopy snaps open
(3 g snatch, camera kick), then 10 m/s forward / 5.5 m/s down: A/D turn, S brakes, **S below 8 m flares** into a
stand-up landing ("🪂 Stood it up!"), on the ground or on a **rooftop** (roofs, props and parked cars are landable,
and you can walk on them). X cuts the canopy away (it flutters off) and you freefall again. No chute: hit the ground
above 90 km/h = **SPLAT** (dust, shake, the C03 ragdoll bounces and cartwheels, gets up: invincible). **F any time =
a plane again** right where you are, along your flight path, above its stall speed. Walk off any roof or cliff and
you are base jumping (the skydive controls take over after ~12 m).

**Door jump + formation**: walking the cabin of a flying airliner / jumbo, stand against the wall by the door and
press F (phone: 🪂 JUMP OUT): you step out at the plane's speed (it flies on, empty), and **up to 8 passengers jump
with you**: they fly into a ring around you holding hands, break off at 900 m, track away and their canopies bloom
one after another in different colours, then they land, cheer and wave.

| Command | What it does |
|---|---|
| `jump` | in a flying cabin (or flying a cabin plane): out the door (passengers follow from airliners / jumbos); flying anything else: bail out at its height and speed (it flies on, empty) |
| `jump agl N [at <place>] [formation [N]]` | start falling N m above the ground (default 3000, max 40000: above 15 km the air is too thin to slow you) right here or over a place (`places` lists them; `at relief.canyon`, `at downtown`, `at airport`); `formation` adds up to 8 companions in a ring |
| `wingsuit` | open the wingsuit (in freefall) |
| `chute` (`parachute`) | pull the chute (freefall or wingsuit) |
| `flare [s]` | brake the canopy for s seconds (default 3): below 8 m it is a flare = a soft landing |
| `cutaway` (`cut`) | cut the canopy away (it flutters off for 10 s), back to freefall |
| `skydive dive [s]` / `skydive track [s]` / `skydive steer left\|right [s]` | hold the head-down dive / track forward / steer (wingsuit: bank, canopy: turn) for s seconds |
| `skydive plane` | a plane again right here (the last type you flew, default jumbo) |
| `skydive formation [n]` | n companions join the jump now |
| `skydive status` | `{ phase, agl, speed, glide, passes, bestPass, canopy, formation, canopies }` (also `gca.json().features.skydive`; phase off / freefall / wingsuit / canopy, speed m/s, glide = horizontal : vertical) |

Keys: Space wingsuit → chute, G chute, Shift dive, WASD steer / track, S brake / flare, X cut away, F plane, C first
person (helmet cam: look up at the canopy). Pad: RT wingsuit → chute, A dive, stick back flare, D-pad SPECIAL1 cut
away, INTERACT plane. Phone: WINGSUIT · CHUTE · DIVE (hold) · CUT · ✈ PLANE, altimeter chip on top.

Filmable scene (40 s): `dusk; fly jumbo agl 3000; walk; wait 1; jump; wait 8; wingsuit; wait 22; chute; wait 12` —
out of the jumbo's door with the passengers in a ring, the empty jumbo flying on, the wingsuit dive, eight canopies
blooming below. Human missile: `jump agl 400 at downtown; wait 2; wingsuit; skydive dive 3` (aim with `skydive steer`).

### D01 · Everything breaks (destruction core)

One damage system for the whole game. Rockets, crashes, plane impacts, nukes, the hero, disasters: they all hit the
same things with a falloff, the target's material and its health. Things that die can **explode in turn**, so chain
reactions run by themselves (a propane sphere going off sets off its neighbours 0.15–0.6 s later). Big blasts throw
real physical chunks that **glow molten orange** for a few seconds, trail smoke (and hiss as steam in the rain), bounce
off your car, then freeze into rubble you can drive over. **Destruction stays until `damage restore`**: the car reset
(R) does not rebuild anything. Wrecked things more than 1.5 km away quietly rebuild after 90 s out of sight.

| Command | Effect |
|---|---|
| `damage blast ahead 40 r 14 power 13` | an explosion 40 m in front of what you control, at ground level. `r` = radius in metres, `power` = push in m/s (car blast 13, fuel tanker 30, nuke 80) |
| `damage blast at X Z r 30 power 25` | the same at absolute map coordinates |
| `damage blast ahead 30 r 20 power 10 kind shake` | other damage kinds without a fireball: `impact`, `bullet`, `beam`, `fire`, `electric`, `crush`, `lava`, `flood`, `shake` |
| `damage chain road 400 speed 120` | a racing chain of blasts along the road ahead, one every 15 m (`spacing 15`, `r 8`, `power 10`) |
| `damage tanks 6 ahead 40` | a zigzag row of six 4 m propane spheres starting 40 m ahead (`spacing 7`) |
| `spawn damage.gastank x6 ahead 40` | the same spheres through the Spawn registry; `spawn damage.gastank x20 sky` drops them from the sky and each one blows up on landing |
| `damage debris 30 ahead 20` | throws 30 hot chunks (`size 0.8`, `speed 14`, `look concrete` / `metal` / `glass` / `brick` / `wood` / `ice` / `crystal` / `neon` / `candy`) |
| `damage pile ahead 20 size 8` | drops a smoking rubble heap (broken blocks on a mound) you can drive over |
| `damage restore` | rebuilds everything that broke, clears debris and rubble (also: god menu ▸ World ▸ Restore destruction) |
| `damage stats` | `hits, reached, destroyed, bodies, instances, piles`; the same numbers are in `gca.json().features.damage` |

Budgets: 24 / 48 / 140 flying chunks (low / medium / high quality); past that, cheap non-colliding fragments stand in.
Big chunks that come to rest stay solid: the car bumps over them. Three or more things blowing each other up shows
a **CHAIN REACTION ×N** callout.

Scene (20 s, a chain reaction in slow motion, then a racing chain down the street):
`day; weather clear; teleport downtown; damage tanks 6 ahead 40; wait 1; slowmo 0.4 6; damage blast ahead 40 r 8 power 10; wait 6; damage chain road 300 speed 90`

### D02 · Destructible cities

Every building in the city is one cheap piece until something really hits it. Then it turns into a **pre-sliced
fracture set** (bays of about 6 m by one to three floors, wrapped round a concrete core per floor) drawn with the same
facade, so the windows, shop signs and lit night windows line up exactly. Chunks break where you hit them and fly as
real debris (a car through a shop window takes the bays above down with it), facades **peel off in sheets** next to a
blast, and when a floor loses its support **the floors above pancake one by one**: the top of the tower comes down
into a crush front of dust, every floor throws facade pieces out, a **rolling dust wall** spreads to 2.5 × the
footprint and swallows the camera, and a smoking rubble hill is left that you can drive over. At night the lit
windows **flicker and die floor by floor, top to bottom**, and towers over 40 m release a storm of office paper that
drifts out of the dust for 10 s. Off-centre damage makes the falling block lean toward the missing side (a balanced
one still drifts a few degrees). **At night the rooms behind the holes glow**: every broken bay, peeled wall and exposed
core of a lit floor shows a warm office interior (ceiling light strips, some rooms dark), and those rooms go dark with
the windows when the tower comes down. **The director camera films every tower collapse near you** (towers over
18 m): an anticipation lens holds on the falling block, the ground hit gets the slow-motion beat, then a cut through the
dust wall (director on = default; O / 🎬 toggles it).

| Command | Effect |
|---|---|
| `city blast tallest floor 3 power 40` | an explosion at the 3rd floor of the tallest building within 1.5 km, on the side facing the camera. `power` = push in m/s (40 drops a tower, 15 punches a hole), `r` = radius (default power × 0.6). Targets: `tallest`, `nearest`, `ahead` (the building in the middle of your view, 25–450 m away), or a lot id from `city list` |
| `city blast ahead floor 2 power 40` | the building you are looking at comes down (best for filming: it is already in frame) |
| `city collapse tallest floor 3` | that floor fails at once: everything above pancakes (no explosion) |
| `city activate nearest` | turns a building into its fracture set without damage (look at it before you hit it) |
| `city list` | the 8 tallest buildings near you with their ids, heights, slab counts and distances |
| `city stats` | `live, chunks, collapsed, ruins` (+ rubble piles, registered lots); also `gca.json().features.citydamage` |
| `city restore` | the whole skyline back, rubble and debris cleared (same as `damage restore` / god menu ▸ World ▸ Restore destruction) |
| `?city=blast ahead floor 2 power 40` | URL deep link: runs that `city …` command 1.5 s after driving starts (`;`-separated, other commands allowed: `?city=night; blast ahead floor 2 power 40`); the result and the stats 12 s later are logged to the console |

Anything that hurts buildings works too: crash into them, shoot them (rockets punch holes, enough of them drop a
floor), `damage blast`, `blast huge`, meteors, a jet or a jumbo flown into the skyline (`fly jumbo target city`).
Budgets: 3 / 6 / 12 live buildings (low / medium / high quality); past that the oldest damaged one turns into rubble.

Scene (12 s, a night pancake with dust wall and dying lights):
`night; teleport downtown; wait 2; city blast tallest floor 3 power 40; wait 1; slowmo 0.5 6; wait 6`

Scene (night, glowing holes): `night; teleport downtown; wait 2; city blast ahead floor 4 power 15; wait 3` (a hole
punched in the facade in front of you: the lit office behind it glows through the broken bays).

### D03 · Structural collapse

Big things now fall the way big things fall. Every structure registered with the collapse system is a stack of
**segments held by a support graph**: destroy a segment and whatever it held loses its support in the same instant.
The failed block **hinges over its remaining edge** (or tips away from the hit when nothing holds it), leans a few
degrees first, then accelerates like a felled tree: a 120 m chimney takes about 8 s, a 1 km column about 15–20 s, a
3 km titan tree half a minute, and **its tip breaks the sound barrier** (sonic boom, vapour cone, "SONIC BOOM · tip
1,400 km/h"). On the way down it **crushes whatever it sweeps through**: buildings (they fracture and can come down in
turn: "DOMINO ×N"), cars, gas tanks, other chimneys. It lands **in pieces that stay where they fell** (you can drive
into them, blow them apart further), with a dust wall along the whole length, a shock ring, felled trees in the strip,
slow motion for anything over 100 m, and a side-on director shot.

**City towers topple too.** When a floor of a live building fails lopsided (one side of it blown out), D02 no longer
just pancakes it: the whole top **leans, groans, hinges over its fall-side edge and topples like a felled tree**,
lights dying floor by floor, office paper streaming out. It **slams into whatever stands in the way**: the neighbour
fractures, and if its own floors fail it **falls on in the same direction** ("DOMINO ×2", "×3" …). The toppled block
shatters on the street into a line of rubble hills and flying facade pieces under a dust wall. Blocks up to 120 m near
you fall as real rigid bodies after the first 28° (they bounce off what they hit, shove cars, rest on stumps); taller
or far ones follow the hinge exactly. Short or wide buildings and evenly destroyed floors still pancake (D02).

| Command | Effect |
|---|---|
| `collapse topple tallest toward nearest` | the tallest building within 1.5 km: demolition charges blow out the side of floor 2 facing its nearest neighbour and the tower falls onto it (the domino setup). Also Tab ▸ World ▸ Topple the tallest tower |
| `collapse topple ahead dir 90` | the building in the middle of your view, felled toward the east (compass degrees); `away` = away from you, `at me` = onto you, `floor 5` = cut higher up; `collapse topple <lotId>` (ids from `city list`) |
| `collapse stats` | `registered, falling, toppled, domino, rigid, landed · city collapsed, live` |
| `collapse spawn chimney ahead 80` | a 120 m brick factory chimney (smoking, red-and-white bands) 80 m ahead; `h 200` makes it taller. Also in the Spawn menu (`spawn collapse.chimney`) |
| `damage blast ahead 74 r 6 power 20` | (with the chimney above) blows out the side of its base facing you: it falls **away from you**. A blast right on its axis drops it to the side of your view; ramming its base at 100+ km/h works too |
| `collapse topple chimney dir 90` | (structures: `chimney`, `column`, `#<id>`) cut it at the base and fell it toward the east (compass degrees: 0 north, 90 east); `toward nearest` = onto the nearest other structure, `away` = away from you, `at me` = onto you; default = to the right of your view (side-on) |
| `collapse spawn column 1000` | a 1 km concrete test column 300 m ahead that topples at once to the right of your view (`stand` = it waits; `collapse spawn column 3000` breaks the sound barrier) |
| `collapse spawn bridge ahead 70` | a 180 m concrete viaduct across your view (5 spans on 4 piers, 16 m up) with parked cars on the deck (drivable: the deck is a road). Also `spawn collapse.bridge` |
| `collapse topple bridge` | demolition charge on its middle pier (`pier 1` … `pier 4` for another): both spans resting on it swing down about their other pier and slam into the ground, the parked cars riding the deck down (sliding as it tilts) and crushed only when it lands; blow two neighbouring piers and the span between them drops flat |
| `collapse break <id> <segment>` | destroy one segment (`collapse segments <id>` lists their states) |
| `collapse list` | registered structures (chimneys, columns, other features' towers / trees / bridges) near you with ids (also `gca.json().features.collapse`) |
| `collapse restore` | everything stands again (same as `damage restore`, Tab ▸ World ▸ Restore destruction) |

Scene (14 s, the downtown domino, slow-mo at the big impacts): `teleport city.downtown; wait 2; collapse topple tallest toward nearest; wait 12`

Scene (10 s, a chimney felled toward the camera's right, dust wall along its length):
`collapse spawn chimney ahead 90; wait 1.5; collapse topple chimney; wait 9`

Scene (25 s, the 1 km column, side-on): `collapse spawn column 1000; wait 22`

Scene (10 s, a viaduct losing its middle pier, cars on it): `collapse spawn bridge ahead 80; wait 2; collapse topple bridge; wait 7`

Scene (domino of chimneys, 16 s): `collapse spawn chimney ahead 80; collapse spawn chimney ahead 170; wait 1.5; collapse topple chimney toward nearest; wait 14`
(the nearest chimney falls onto the second one, which breaks and topples on: "DOMINO ×2").

### D04 · Craters & scorch marks

Explosions leave the world changed. Every blast on the ground (weapons, X, airstrikes, chain reactions, tankers,
meteors, lava bombs, falling planes, lightning) burns a mark: small blasts a **black star-shaped scorch** (fades after
3 min), bigger ones a **crater** — a dark blasted bowl, a ring of thrown-up soil and broken asphalt, ejecta rays out to
twice its radius. Crater radius ≈ 0.35 × the blast radius: a car blast → a 5 m crater with a 0.6 m rim, a tanker → 16 m
with a 1.9 m rim right across the lanes, a nuke → 245 m with a 12 m rim and a **glassed** centre.

- **Rims are solid ramps.** On streets, highways and for craters under 20 m the rim is a real mesh with colliders: a
  long outer ramp, a flat crest, a steep inner wall. Hit it at speed and you jump; drop into the bowl and the far
  inner wall launches you out.
- **Big craters on open terrain are real holes**: the heightfield and its colliders are cut (W06), trees in the bowl
  fall, rubble heaps sit on the rim, burning debris in the floor. Drive down in and race up the far wall.
- **Molten floors** (meteors, lava, nukes): a dark crust broken by glowing orange cracks that cool over a minute,
  embers popping, smoke wisps; rain on a hot crater boils off as steam.
- **Hot floors bite.** While a floor still glows (about 30 s after a meteor), whatever sits in the bowl cooks: tyres
  smoke and spit embers, your engine overheats and catches fire within a few seconds, traffic cars smoke, burn and
  blow up, and a leaking car lights its own fuel trail. Drive through fast, or wait for it to go dark.
- **Bowls that look deep.** On streets the ground under a crater stays flat, so the bowl is painted with its own
  light: the wall facing the sun is bright, the other side dark, and the rim's shadow falls into the bowl as a
  crescent that swings round with the time of day (long and dramatic at `time 07:30` / `time 18:30`, almost gone at
  noon). Rims cast real shadows. Street, plaza and highway craters are ringed by **heaved-up asphalt slabs** with
  black cracks between them.
- **Rain fills them**: in the rain, bowls slowly fill with muddy water (to 40 % of the way up the rim in ~3 min,
  rain rings on the surface); drive through and it sprays.
- Viaduct and highway decks only get scorch marks; water hits leave nothing (the sea handles those). A blast inside an
  older crater grows it instead of stacking. Caps (low / medium / high): 24 / 64 / 128 marks, 6 / 12 / 24 craters:
  beyond them the oldest far one sinks into the ground. **Tab ▸ World ▸ Restore destruction** (`damage restore`)
  clears everything and heals the ground.

| Command | Effect |
|---|---|
| `crater ahead 60 r 25 molten` | a 25 m crater 60 m in front of you (car, plane, walker or camera) with a glowing molten floor. Kinds: `crater` (default), `molten`, `glass`, `dirt`, and the flat marks `scorch`, `burnscar`, `glitter`, `lightning`. Extras: `rim 3` (m), `depth 10` (real bowls), `fire` (burning debris), `cut` / `nocut` (force / forbid a real terrain bowl), `quiet` (no blast) |
| `crater here 8` | an 8 m crater right where you are (below you when flying) |
| `crater at 1200 -3400 r 40` | at ABSOLUTE coordinates |
| `crater 70 28` | the old W06 syntax (radius 70, depth 28), just ahead of you |
| `crater row 6 r 10` | six craters in a line ahead (`spacing 30`): a bombing run's scars |
| `crater fill 1` | every crater's rain pond filled now (0..1 of the max; off on low quality). Also Tab ▸ World ▸ Flood the craters |
| `crater list` / `crater stats` | nearest crater (kind, size, rim, real bowl or rim mesh, pond) / counts: `craters, marks, rim colliders, ponds, terrain cuts, building, merged, sunk` |
| `crater clear` | every mark and crater gone (terrain bowls stay until Restore destruction) |
| `scorch ahead 20 r 4` | a flat mark only (`burnscar`, `glitter`, `lightning` work too) |

`craters …` is the same verb. `gca.json().features.craters` = `{ marks, craters, colliders, ponds, cuts, pending }`.
Other features call `ctx.craters.add({ position, radius, kind, rim, depth, fire, source })` (LOCAL position).

**Filmable scene · "out of the crater":** `farms go; wait 3; fleet drive monster; crater ahead 120 r 40 molten fire;
wait 2; gas 8` (farmland: a real 80 m bowl with a glowing floor; the monster truck drops in and climbs the far wall). City
version (rim mesh): `teleport downtown; crater ahead 70 r 16; wait 1; gas 6; turbo 2` → the car hits the rim and flies
over the bowl. Rain version: `weather rain; crater ahead 60 r 20; crater fill 0.8; wait 1; gas 5`.

**Filmable scene · "cook-off":** `teleport downtown; time 18:30; weather clear; crater ahead 45 r 14 molten quiet;
fleet spawn sedan x3 ahead 45; wait 8` (three cars parked in a glowing bowl: tyre smoke, then they burn and blow up one
by one; the long evening sun throws the rim's crescent shadow across the slabs). Drive in yourself: `crater ahead 40
r 14 molten; wait 1; gas 3` and stop in the middle (your engine catches fire).

### D05 · Wildfire

Fire is alive. Anything hot that touches burnable ground starts a fire that **spreads by itself**: explosions on the
ground (radius ≥ 8 m), fire and lava hits (napalm, incendiaries, fire rivers, burning wrecks, fuel trails), beams and
lightning along their length, plane crashes on land, lightning strikes in dry weather, blown silos. It runs
**downwind** (≈ 4 m/s through a forest in a 10 m/s wind, ≈ 1 m/s against it) and **uphill**, races through **dry
grass and wheat** (they flash up fast and burn out quick), roars through **forests** as a crown fire (flame sheets
10–18 m tall), and is **stopped by roads, rivers, bare rock, sand and rain**.

- **What burns** (16 m cells): forests 1.0 · farm fields by crop (wheat / fallow most, ploughed fields barely) ·
  grass 0.6 · city parks 0.5 · **buildings** 0.7 (wood more): their facade spits flames that climb the floors and the
  lot takes D01 fire damage until it **collapses** (≈ 90 s of full fire on a D02 city tower). Asphalt, concrete,
  rock, sand, snow, water: never. Wet ground (after rain) barely catches.
- **It burns what stands in it**: cars cook and **explode** (≈ 30 s in the flames), wooden props and bales burn, trees
  turn into **charred black skeletons**, NPCs scream and run.
- **Behind the front** the land is **black**: charcoal scars with grey ash and ember speckles that glow and cool over a
  minute, fading after 10 min. Big ignitions also burn a D04 burn scar.
- **Smoke columns** 80–400 m tall by the fire's size rise over each part of the blaze, **lean with the wind** over the
  valley and are visible from kilometres. At night the whole column is **lit orange from below**, embers drift around
  the camera and the flames light the scene.
- **Fire whirls**: a big fire (≥ 40 burning cells) in a wind ≥ 6 m/s may spin up a **30–60 m flame tornado** that
  wanders downwind for ~20 s, hops roads, lights everything it crosses, sucks debris up into the spin and **rocks
  cars on their springs**.
- **Putting it out**: rain (heavy rain stops new ignitions and halves burn times: `weather rain` halves a big fire in
  ~30 s), floods (D01 `flood` damage, tsunamis, dam bursts), the **fire truck's water cannon** (steam), `burn out`,
  **Tab ▸ World ▸ Restore destruction** (`damage restore`: fires, smoke and scars all gone).
- Caps (low / medium / high): 100 / 250 / 600 burning cells (beyond: the oldest burn out early, spread slows),
  2,000 / 4,500 / 8,000 scars, 16 / 32 / 64 smoke columns. Fires > 3 km from the camera freeze, > 6 km are dropped.
  3 draw calls (flames, smoke, scars).
- Controls: no buttons. PC / pad / phone: fire weapons, 💥, crashes. **Tab ▸ World ▸ Wildfire** (start a wildfire
  ahead, wall of fire, ring of fire, fire whirl, put out every fire) · **Tab ▸ Time & Weather ▸ Fire weather** (a dry
  12 m/s wind for fires).

Commands:
- `burn ahead 80 r 30` — light a 30 m patch 80 m ahead (default `burn` = ahead 100 r 30). `burn here r 20`.
- `burn at X Z r 50` — ABSOLUTE coordinates.
- `burn line 300 [ahead 120]` — a 300 m wall of fire across the view (perpendicular to where you look).
- `burn ring 60` — a ring of fire 60 m around you.
- `burn whirl` — a fire whirl in the largest fire (lights one ahead if nothing burns).
- `burn wind 12 [N|NE|E|…|deg]` — fire weather: the fire's own wind (m/s, toward the heading; default the weather's
  direction); `burn wind off` returns to the weather's wind.
- `burn out` — every fire out at once (scars stay) · `burn clear` — fires, smoke and scars gone.
- `burn stats` → `burning N · burnt N · clusters N · whirls N · cells · queued · smoke columns · scars · wind`.
- `gca.json().features.wildfire` = `{ burning, burnt, clusters, whirls, whirl, cells, queued, wind, columns, scars }`.
- Events for other systems: `wildfire.cluster {position, intensity, cells, distance}` (1 Hz, nearest 3),
  `wildfire.whirl {phase start|end}`, `wildfire.ignite`. API: `ctx.fire.ignite(pos, r, intensity)` /
  `extinguish(pos, r)` / `at(x, z)` / `stats`.

Filmable scene (forest at sunset, wind-driven front, then a whirl):
`sunset; weather clear; biome go forest car; wait 3; burn wind 10; burn ahead 120 r 40; wait 25; burn whirl; wait 15`
Night city block: `night; teleport city.downtown; wait 2; burn ahead 60 r 20; wait 30` (facades burn, smoke glows).
Wall of fire racing across wheat: `farms go; wait 3; burn wind 12; burn line 250 ahead 90; wait 20`.

### D06 · Glass everywhere

Every window of every building can break, and stays broken. Shop fronts burst into the street, office towers lose their
windows floor by floor, glass towers pour **glass waterfalls** down their faces. A broken window is a black jagged hole
with teeth of glass left in the frame; at night the holes of lit offices keep a faint warm glow, so a wrecked skyline
still sparkles.

- **Blasts pop windows at the speed of sound.** An explosion breaks windows out to 2.5 × its radius (near ones
  certainly, far ones less and less often), each one when the shock front reaches it (d / 340 m/s): a big blast in
  downtown makes a ring of popping windows racing outward building after building, the tinkling arriving with it. Slow-mo
  slows the wave too.
- **Bullets, crashes, punches** break the windows within 1.5 m of the hit; beams along their length; falling buildings
  and debris the windows they crush; quakes 10 % of the windows of tall buildings per shake; fires now and then.
- **Glass waterfalls**: break 4+ curtain-wall panes of a glass tower within a second and a sheet of shards pours down
  its face for 2 s, glinting, and lands as a glitter carpet on the pavement.
- Shop fronts throw the most glass (40 shards), curtain panes 30, windows 14; every 8th window also drops a real glass
  wedge you can drive over. Glass sounds: up to 12 per second, nearest first.
- Buildings blown open (D02 live chunks) take over their windows. Caps (low / medium / high): 600 / 1,500 / 4,096
  holes (the oldest far ones heal), 1 / 2 / 4 waterfalls at once. **Tab ▸ World ▸ Restore destruction**
  (`damage restore`) makes every window whole again.
- God menu: **Tab ▸ World ▸ Destruction ▸ Shatter wave** (= `glass wave r 500`).

Commands (`glass …` and `windows …` are the same; plain `glass` / `glass here` stay the storm realm's glass scars):
- `glass wave r 400` — a speed-of-sound shatter wave from the camera's ground point · `glass wave at 120 -300 r 300`
  (absolute X Z) · options `speed 340`, `chance 1`.
- `glass shoot` — breaks the windows under the crosshair (3 m, `r 5` for more) · `glass blast r 30` — a shatter
  sphere at the crosshair.
- `glass stats` — `broken`, holes drawn, pending, waterfalls (also `gca.json().features.glass`).
- `glass restore` — every window whole again (windows only).

Other features call `ctx.glass?.shatterSphere(center, radius, { speed })` (shock fronts, sonic booms, dashes),
`registerPanes` (greenhouses, bus shelters, glass bridges: drawn and broken by glass) and `shardBurst` (crystals).

Filmable scene: `night; teleport city.downtown; wait 2; slowmo 0.5; glass wave r 500; wait 6` — the skyline pops
outward in a ring, warm glowing holes left behind. Waterfall: `teleport city.downtown; wait 2; glass blast r 25`
aimed high at a glass tower.

### D07 · Controlled demolition

**Controlled demolition.** Charges on a building's bays / core, then one sequence: an implosion into its own footprint,
or a sideways topple (domino) if placed unevenly. Pick **Demolition charges** (🧨) from the weapon wheel and aim at any
city building: an **x-ray overlay** shows every slab split into the exact pieces the destruction system breaks: the
perimeter bays (cyan) round a concrete core (amber). FIRE snaps a red charge with a blinking light and a det cord onto
the aimed bay (again = remove it; close range at the middle of a face, or Shift, = the core). Hold ALT: the **preview**
runs the city's own collapse rules on a copy of the building (no guessing: preview = result) and shows the predicted
outcome with a ghost of the fall: `IMPLOSION ✔` (a rubble zone round the base), `TOPPLE → E` (the tower lying where it
will land), `KINK` (the floor that gives way high up) or `FIZZLE · add charges`. Keep holding 0.6 s: **sirens, a 5 s
countdown**, then the charges go off running up the building in 90 ms steps (core first, then the bays, floor by
floor), slow motion at the first failing floor, and the tower drops into its footprint while a dust wall rolls
through the streets ("PERFECT IMPLOSION ✔"), or leans, hinges and falls across the street onto the next building
("DOMINO ×N"). Wire several buildings and one ARM fires them all as a wave, 0.6 s apart.

| Command | Effect |
|---|---|
| `demo target nearest` | the nearest tower (≥ 30 m) becomes the target and the charges go in your hand (`tallest`, `ahead` = the one in the middle of the view, `crosshair`, or a lot id from `city list`) |
| `demo preset implode` | slab 0 fully charged (core + every bay) plus the cores of the next 4 slabs: a straight implosion |
| `demo preset topple E` | slab 0's east half + core blown: the tower topples east (N / E / S / W), onto whatever stands there |
| `demo preset kink` | a ring + core at ~half height: the top block comes down |
| `demo place 0 ring` · `demo place low core` · `demo place 2 side W` · `demo place floor 6 all` | charges by slab (0-based, `low` = 0–1, `mid`, `top`, `kink`, `all`, `floor N`) and pattern (`core`, `ring`, `corners`, `all`, `side N/E/S/W`) |
| `demo chain 6` | the 6 nearest towers wired to implode, fired left → right as the camera sees them |
| `demo preview` | the predicted outcome (+ the ghost on screen for 4 s): `IMPLOSION · slab 0 fails at step 2/6` |
| `demo arm` | sirens + 5 s countdown, then the sequence (every wired building). `demo abort` stops the countdown |
| `demo status` | `{phase, target {lot, height, slabs, chunks, charges}, charges, buildings, predicted {outcome, dir, failSlab}, outcome {outcome, dir, perfect, predicted, match, domino}}` (also `gca.json().features.demolition`) |
| `demo clear` | removes every charge (also God ▸ World ▸ Restore). Charges survive R |

Limits: 40 charges per building, 120 in the world, 4 placements per second. Events: `demolition {phase placed |
armed | detonate | outcome | clear, lotId, outcome, dir}`.

Scene (25 s, the implosion from street level, dust wall rushing at the lens):
`teleport downtown ground; walk; demo target nearest; demo preset implode; demo arm; cam director; wait 25`

Scene (25 s, the "oops": a lopsided layout, the tower topples onto its neighbour):
`teleport downtown ground; walk; demo target nearest; demo preset topple E; demo arm; cam director; wait 25`

Scene (30 s, the skyline wave): `teleport downtown; demo chain 6; demo arm; wait 30`

### D08 · Gas mains & pipelines

**Gas mains & pipelines.** Explosions on manholes / valves run along the gas network under the streets (fire geysers,
flying covers, flipped cars) and along countryside pipelines to the storage spheres. `gas ignite nearest`,
`gas leak crosshair`, `pipeline ignite nearest`, `gas lines on`.

- **Under every street** (the city and every town street) runs a gas main: manhole covers every 40–70 m (both sides
  of wide streets), one at every intersection, yellow shutoff valve boxes at 30 % of the intersections, a yellow gas
  meter on the wall of most buildings.
- **The front**: a blast (radius ≥ 3 m within ~4 m of a manhole / valve), a crash ≥ 25 m/s into a valve box or meter,
  or a lightning strike lights the network. The explosion races along the mains at **80 m/s**: every manhole it
  reaches blows its cover 20–30 m into the air (the nearest ones are real spinning physics discs), shoots an 8–15 m
  fire geyser for 2–4 s, flips the cars parked above it (+7–12 m/s up with a tumble), blows out shop windows within
  25 m, scorches and cracks the asphalt along the main, and leaves the hole open. It splits at junctions (each side
  branch 75 %), an **intact shutoff valve stops it** (a damaged one doesn't), and one ignition burns at most 1.2 km of
  main. Gas meters it reaches spark; 15 % blow out one floor of the building's facade and set it on fire.
- **Countryside pipelines**: a fat Ø 1.2 m silver pipe on steel H-frames runs 25 m beside every highway, with a
  pumping station of 2–3 white **storage spheres** (Ø 20–30 m) about every 5 km. Rupture it (any blast on it,
  `pipeline ignite`) and a **zipper of fireballs** runs along it at **150 m/s** (one every 30 m, pipe spans thrown,
  burning ground, wildfire in dry grass, a 30 s jet fire at the rupture) for up to 6 km. Shooting the pipe starts an
  8 s jet-fire leak, then it ruptures.
- **Storage sphere BLEVE**: when the zipper reaches a station (or you destroy a sphere), each sphere goes up one after
  the other: an 80 m fireball rolling up into a mushroom, white-hot shell fragments rocketing hundreds of metres, a
  600 m shock ring that knocks cars over, a burning rubble heap, slow-mo if you are within 1.5 km.
- **Gas leaks**: shoot a valve box (or `gas leak`) and gas pours into the street: a faint heat shimmer drifting with
  the wind over 8 m cells (16 × 16 on high). ANY spark inside the cloud (an explosion, fire, a bullet, a car scraping a
  wall, turbo, lightning, the gas front itself) detonates every connected cell within 0.3 s: a **fuel-air explosion**
  (one fireball per cell, ≤ 40, one combined shock), and the valve's main lights up after it.
- **X-ray**: `gas lines on` (Tab ▸ World ▸ Gas & pipelines ▸ Show gas lines) draws the network through everything:
  cyan mains, amber pipelines, magenta valve crosses, and the burnt lines turn red as the front runs.
- Restore: Tab ▸ World ▸ Restore destruction / `damage restore` / `gas restore` re-seats covers, repairs pipes and
  spheres and clears leaks. R resets only you.

Commands (`gas <seconds>` still holds the throttle; any other `gas …` word is the gas network, also `gasmain …`):
- `gas ignite [nearest | here | crosshair | ahead 60 | <X> <Z>] [max M]` — light the nearest main (X Z absolute).
- `gas leak [here | crosshair | ahead 40] [small | big]` — a leak (big fills a block in ~5–10 s) · `gas spark` — a
  spark where you are.
- `gas lines on|off` · `gas mark ahead 40` (pulsing ring over the nearest manhole, 30 s) · `gas restore`.
- `gas status` → `{nodes, burning, frontM, covers, leaks:[{cells, maxConc}], manholes, valves, meters, pipelineKm,
  stations, lines}` (also `gca.json().features.gasmains`).
- `pipeline ignite nearest` — ruptures the pipeline ~1.1–1.6 km up from the storage station nearest to you, so the
  zipper reaches the spheres in ~10 s · `pipeline ignite here` (the nearest pipe) · `pipeline sphere` (BLEVE the
  nearest sphere now) · `pipeline go` (teleport next to the nearest station) · `pipeline status`.
- Spawn menu: **Gas leak** (`spawn gasmains.leak`). Chaos: the **Gas main explosion** event now lights the real network
  (`chaos event gasmain 8` = up to 8 manholes' worth of main).

Filmable scenes:
- `teleport city.downtown alt 150; fly heli; gas lines on; gas ignite nearest; cam director; wait 25` — lines of fire
  geysers racing down the streets, covers in the air, cars flipping.
- `pipeline go; wait 3; fly jet; pipeline ignite nearest; cam director; wait 20` — the zipper and the sphere BLEVE.
- `teleport city.downtown; car; gas leak ahead 30; wait 10; gas 4` (drive in, scrape a wall or `turbo 1`) — the
  whole block detonates.

### E01 · Volcano eruption

**Wake a volcano: lava bombs, ash lightning, burning avalanches, and if you push it, the whole mountain blows apart.**
Volcanoes come from the volcanic lands (B09) once they exist; until then (and anywhere, any time: god mode) a volcano
**rises out of the ground**: a real 1.5 km stratovolcano cone with a crater, cut into the terrain (drivable, collidable,
trees on it knocked flat), 6–9 km ahead of you. `erupt nearest` raises one by itself when none is within 30 km.

Stages (game time, slow-mo slows the mountain):
1. **Unrest** (12–25 s): the ground trembles (camera shake ramping up within 8 km), steam jets hiss from the flank
   vents, dust shakes off the slopes, boulders break off the rim and bounce down, the crater glow triples, deep groans.
2. **Blast**: a white flash and an ash-style F01 blast at the crater, a shock ring racing 2 km over the land (8 km for a
   paroxysm), slow-mo when you are within 10 km, the director's wide shot when it is on (O).
3. **Plinian**: the ash column punches up at ~240 → 100 m/s to `clamp(4 × height, 6, 14 km)`, mushrooms into a
   6 km umbrella sheared downwind, with **violet lightning** crawling inside it every 0.5–2 s (a quarter of the bolts
   hit the flanks; thunder arrives with the distance delay). A 300–600 m **lava fountain** glows in the crater.
   **Lava bombs** (60; 150 for a paroxysm; 2–9 m) arc out on burning smoke trails and blow up where they land (a
   blast 4 × their size, fires, D04 craters); bombs landing within 400 m of you leave **real glowing boulders** that
   roll down the slope into cars (≤ 8, phones 3). Under the umbrella the sky turns into the red-brown **ash sky** (W07
   `volcanic`: ash falls, the light goes red).
4. **Collapse** (35–60 s after the blast): 3–6 grey-brown **pyroclastic flows** pour down the fall lines at up to
   160 m/s, 300 → 900 m wide, up to 10 km out: everything in them burns and breaks (D01 lava), forests go flat, people
   fly, your car is shoved and rolled like a leaf, a plane inside for 1.5 s loses an engine. Over water they run on as a
   white steam surge.
5. **Waning** → the column thins, the umbrella drifts away; the volcano rests 8–15 min before chaos may wake it again.

**Paroxysm**: 3 s of silence, the crater glow swells white, a **white-out**, then the summit detonates (nuke-tier blast,
an 8 km shock ring): the top of the mountain is gone, a **caldera** ~1 km wide and hundreds of metres deep is left
(raised cones: a W06 caldera; B09 volcanoes: their 8 summit sectors slide down the flanks), 40 car-park-sized
**ejecta chunks** (20–90 m) fly kilometres and crash down as blasts with rolling dust rings and rubble mounds you can
crash into, and a ring of collapse dust rolls down every flank. The column keeps going for 3 minutes.
Triggers: the god menu, the Spawn menu, a big blast / meteor / plane crash **inside a crater** (radius ≥ 45 m wakes
it, nuke-sized → paroxysm), F06 chaos (Lively+: a rested volcano within 20 km wakes; Mayhem+: **a new volcano rises**
ahead of you and erupts, or **a volcanic island rises from the sea** and blows its flank into it).

**Island paroxysm (the surprise).** Volcanic islands rise out of the nearest sea or big lake (1.5 km dark cone,
~800 m peak; O02's volcanic islands are used when they exist). When an island, or any cone with the sea within reach of
its flanks, blows apart, its **sea-facing flank lets go** 2–4 s after the detonation: the head scarp splits (dust jets,
a crack, the director lines up on the shore), then a **400 m wide slab of rock** (≈ 90 tumbling chunks, its upper part
glowing hot inside) slides down the flank leaving a raw glowing, steaming scar, and pours into the sea: giant
splashes, a spray dome, the water dipping where it went in, a steaming hot spot. Then a **tsunami** races away (A0
25–60 m; E04's when it lands, until then a local ring wave): a dome at the source, a turquoise ridge with a foaming
crest running at √(g·depth)×1.6 (25–140 m/s), rising as the water shallows, leaving a shadow behind islands. Where it
reaches land it **breaks** (spray wall, boom, D01 flood) and a dirty white surge runs inland (run-up ≈ 2.8 × A,
≤ 1.5 km) **shoving your car** inland; a car on the face of the wave is thrown with it. Before a big front reaches the
shore in front of you **the sea pulls back** (drawdown) and the director takes the beach shot. The debris deposit pokes
out of the sea as **new steaming islets**, and **pumice rafts** (grey floating stone mats) drift around the island for
10 minutes, riding the swell and the wave, stranding on the beaches. Planes caught in a pyroclastic flow come out
**charred**.

Controls: Tab → Chaos → Volcano (Erupt nearest: puff / ERUPTION / PAROXYSM, Raise a volcano ahead, Raise a HUGE
volcano, Volcanic island: PAROXYSM, Raise a volcanic island offshore, Drop the nearest flank into the sea, Go to the
shore facing the volcanic island, Fly to the nearest volcano, Calm the volcanoes) · Tab → Spawn → Volcano ("Volcano
(rises here)", "Volcanic island" in the sea, "Wake volcano" at the crosshair; U repeats) · Gamepad GOD → Chaos →
Volcano · Phone ☰ → Chaos → Volcano (no HUD button).

Commands:
- `erupt <id|nearest> [puff|eruption|paroxysm] [delayS]` — e.g. `erupt nearest paroxysm 4`. On an erupting volcano,
  `paroxysm` escalates it (silence → detonation).
- `erupt island [puff|eruption|paroxysm] [delayS]` — the nearest volcanic island within 30 km (a new one rises in the
  nearest sea when there is none, or when the nearest is already blown); default **paroxysm** = flank slide + tsunami
  + pumice. Error when no sea ≥ 1.5 km wide is within 30 km.
- `eruption status` → JSON list `[{id, volcano, stage, scale, t, columnTop, flows, flowRun, bombs, bombsLanded,
  physical, blastTrees, km}]`; stages `unrest | silence | blast | plinian | collapse | waning | cooldown`.
- `eruption volcanoes` (list with distance), `eruption raise [small|big|huge|island] [ahead <m> | at <x> <z>]` (ABSOLUTE
  x z; `island` = out of the nearest sea), `eruption go [air|rim|base|beach] [id|nearest|island] [jet|car|foot]` (air:
  5+ km out in a jet facing it; rim: on the crater rim; base: at the foot facing away, for the flow chase; beach: on
  the dry shore across the water from it, facing it = where its tsunami comes ashore), `eruption bomb [n]`,
  `eruption stop [id|all]`, `eruption restore [id|all]` (ends everything; God → World → Restore also heals the
  terrain: raised cones and islands go).
- `eruption flank [id|nearest|island] [me]` — the sea-facing flank slides into the sea **now** (no eruption; `me` =
  the flank facing you). `eruption wave [small|big|mega|A0] [ahead <m> | at <x> <z>]` — a tsunami from open water
  ≥ 20 m deep ahead of you (default A0 40 m). `eruption pumice [n]` — pumice rafts round the nearest volcanic island
  (or on the water 900 m ahead). `eruption sea` → `{slide: {phase, volcano, chunks, inWater, frontSpeed, frontRun,
  waveA0, islets, reason}, wave: {on, t, A0, maxAmplitude, frontKm, open, surging, landfalls, pushed}, pumice}`.
- State: `gca.json().features.eruption` → `{eruptions: [...status], volcanoesNear, nearest: {id, name, state, island},
  source: 'raised'|'b09'|'o02+raised', slide, wave, pumice}`. Events: `eruption.flank {id, phase: crack|slide|splash|
  wave|islets, position, amplitude}`, `eruption.landfall {position, amplitude}`.

Filmable scene: `eruption go air; wait 4; director on; erupt nearest paroxysm 4; wait 70` — the unrest, the white-out,
the summit blowing apart, ejecta raining around the jet, the column with lightning, flows filling the valleys.
Chase: `eruption go base car; erupt nearest eruption; wait 50` then drive away from the mountain with the flow in the
mirror.
Island scene: `eruption raise island; wait 3; eruption go beach island car; director on; erupt island paroxysm 3;
wait 90` — the island blows, its flank slides into the sea, the sea pulls back off your beach, the wall arrives and
throws the car inland; then `eruption go air island` for the pumice rafts and the new islets from above.

### E02 · Dive into the volcano

**Crater dive.** `craterdive jumbo nearest` flies a plane into the nearest volcano's lava lake: heat shimmer, charring,
lava crown splash, then the volcano erupts and throws the burning wreck back out.

Every volcano's crater now holds a **lava lake** (black crust plates drifting out from a glowing upwelling, cracks and a
bright shore line, a soft orange halo over it: a beacon at night). Fly (or drive) into it:
- **Above the crater** (1.3 × crater radius, up to 600 m over the rim) a **thermal updraft** throws planes up
  (`a = 18·(1 − r/R)²·k` m/s², k = 1 dormant, 1.6 rumbling, 3 erupting) with turbulence jolts: skim just over the rim
  and the **volcano elevator** lifts you.
- **Past the rim the heat rises** toward the lava: the sky turns orange (W07 `volcanic`), the air shimmers (F01 heat
  haze; warm sprites on Low), the instruments flicker, the paint blisters black part by part, the engines overheat into
  fire one after another (`ENGINE OVERHEAT` master caution), and in the cockpit view the canopy glows orange-red and
  the windscreen crazes.
- **Lava contact**: a crown of molten rock (40–160 glowing blobs, up to ~150 m high) rains back as splats, steam boils
  off, an ash blast, an orange flash on the crater walls, a glowing ring races across the lake; the plane's every
  engine catches fire, it burns end to end, the normal crash flow runs (crash buttons), and the wreck sinks slowly
  (lava drag, ~2 m/s), frozen under the crust after 8 s. Cars explode and sink the same way.
- **The volcano answers 3–6 s later** (E01): < 20 MJ (a prop plane, a car) a **puff**; < 2 GJ an **eruption**;
  ≥ 2 GJ (a jumbo at 420+ km/h) an eruption that **spits the burning wreck back out** (up to 6 pieces at 120–200 m/s
  among the lava bombs, the director follows the biggest); **3 dives into one volcano within 2 min = PAROXYSM** ("had
  enough"). Even a car gets coughed back up.

Commands:
- `craterdive <prop|bizjet|airliner|jumbo|viper|hammerhead|wraith> [id|nearest] [speedKmh] [skim]` → the plane 4 km
  out, 500 m over the rim, on an autopilot that dives into the lake (≈ 35 s; touch the stick to take over). Default
  speeds: prop 260, jets 430, jumbo 450 km/h. No volcano within 30 km: one rises ahead first (huge for airliner/jumbo).
  `skim` = the volcano elevator (level just over the rim; the autopilot lets the updraft lift it).
  e.g. `craterdive jumbo nearest 450`, `craterdive prop nearest`, `craterdive airliner v1 400 skim`.
- `craterdive car [id]` → your car on the crater rim facing the lake, shoved over the edge a second later.
- `craterdive status` → `{inZone, heat, lavaContact, energyMJ, answer, volcano, autopilot, contactKmh, engineFires,
  updraft, lakes, blobs, spit, enterCount}` (also `gca.json().features.craterdive`). `craterdive off` = autopilot off.
- Places: `places` lists **Crater rim · <volcano>** for every volcano within 60 km (`teleport eruption.rim.<id>`).
- Events: `craterEnter {volcanoId, kind, speed, position}` (once per entry below the rim), `craterDive {phase: heat |
  contact | spit, energy, position}`.
- God menu: Chaos → Volcano → Crater dive: JUMBO / prop plane, Volcano elevator, Car on the crater rim.

Filmable scene (≈ 45 s): `time 21:00; craterdive jumbo nearest 450; cam chase; wait 25; cam director; wait 20`
— the glowing crater ahead at night, the orange shimmer as the jumbo noses over the rim, the lava crown, the mountain
waking 3–6 s later and throwing the burning halves back into the sky among the lava bombs.

Alias: `volcanodive` = `craterdive`.

### E03 · Avionics blackout (radome strike)

A lightning bolt into your plane's nose (E03's `nose` failure) kills the avionics for 4 s. The cockpit glass goes dark
and sputters, the flight HUD dies (alerts glitch, engine lamps grey out), the stall warning goes silent (you fly
blind) and weapon locks drop. Then the screens reboot: a backlight flash, red SPD / ALT / HDG / V/S fail flags that
clear one by one, "AVIONICS REBOOT · SELF TEST" and a two-tone chime. In the chase view an electric tear, a dark
scanline vignette and a CRT power-on sweep show it; a power-down whine plays on the strike.

Commands (`gca.do("…")`):
- `blackout [seconds]`: kill your plane's avionics now (default 4, range 0.3–30; a longer one restarts it).
  `blackout off` brings the power back at once. Only while flying a plane.
- `gca.json().features['planes.blackout']` = seconds left (0 = normal). God menu: Chaos → Planes → Avionics blackout.

Scene (cockpit blackout in a storm, ~12 s):
`weather storm; time 19:10; fly airliner agl 900 speed 140; wait 2; cam cockpit; wait 2; lightning strike plane nose nowarn; blackout 4; wait 6`.
Chase variant (the HUD dying on screen): the same with `cam chase`, plus `weapon homing; trigger alt 3` started just
before the strike, so the lock box disappears mid-lock.

### E03 · Lightning vs planes

**Lightning vs planes.** In storms (and constantly in the Storm Realm) bolts target tall things and planes. Each hit
damages one part; repeated hits set engines on fire, tear wing tips, stabilisers and tails off. Before a bolt takes
your plane, blue St. Elmo's fire crawls over the wingtips, nose and fin for ~1.5 s (dive hard to dodge it). Every bolt
grows down from the clouds as a stepped leader, then flashes 3–5 times, lights the whole sky and clouds, and the
thunder follows by distance. 1 in 30 is a violet **superbolt**: twice as wide, hits two parts, and on a plane that has
soaked up enough charge it blows the fuel tank. On the ground: cars stall (a second hit blows them up), people are
knocked flying, tower tops blow off, roofs spark and smoke, water flashes a blue ring with stunned fish jumping, in
forests the tallest tree takes the bolt in its crown, splits and topples charred, open ground gets a glassy scorch. Spider bolts crawl along the cloud base, and above 3 km red sprites
flicker over the storm.

Commands (`gca.do("…")`):
- `lightning strike [here|crosshair|plane|car|sky [id]|<x> <z>] [super] [part]` — one bolt. `plane` = your plane with
  the St. Elmo's warning (add `nowarn` for an instant bolt); `part` = `wingl3`, `wingr2`, `engine2`, `fin`, `nose`,
  `tailplanel`, `fuselagecenter`…; `sky` = the nearest sky-traffic plane (or `sky 12`); `<x> <z>` = absolute map coords.
- `lightning magnet on [seconds]` / `lightning magnet off` — the storm comes for YOU: a bolt every 3–6 s at your plane
  or car, in any weather.
- `lightning rate 0.2..5` — storm strike frequency multiplier.
- `lightning sprite` — a red sprite above the storm (looks best from above 3 km).
- `lightning status` — `{rate, magnet, storm, alive, strikes, avgInterval, lastTarget, lastPart, plane:{part: charge},
  planeTotal, failures:[…], ground}`; also in `gca.json().features.lightning`.

Examples: `lightning strike plane engine2 nowarn` · `lightning strike plane super` · `lightning strike car` ·
`lightning strike 1200 -800 super`.

Scene (jumbo taken apart by the storm, ~45 s):
`weather storm; time 18:40; fly jumbo agl 900 speed 150; wait 2; alt 900; cam chase; lightning magnet on 40; wait 40`.
Close-up variant: `lightning strike plane wingl3; wait 3; lightning strike plane wingl3 nowarn; wait 3;
lightning strike plane engine2 nowarn; wait 2; lightning strike plane engine2 nowarn; wait 4; lightning strike plane fin nowarn; wait 2; lightning strike plane fin nowarn`.

### E05 · Avalanches & landslides

**Blow up a mountainside and the mountain comes down.** Explosions on steep slopes release slides (snow ≥ 24°, rock
≥ 28°; any D01 explosion ≥ 8 m radius: weapons, bombs, meteors, a crash with a big impact): a crack, a powder cloud
or boulders, then a deposit that blocks the road. `slide crosshair snow face`.

- **Avalanche (snow, above the snow line or on snow)**: a dark crack races sideways across the slab at 80 m/s
  (0.5–3 s), the slab lets go with a whoomp, 60–200 snow blocks tumble down and a white powder cloud (30–150 m tall,
  growing with distance) races ahead at 30–80 m/s, an air blast in front of it. Flying into the powder = a 2 s
  whiteout and a 30 % chance an engine flames out.
- **Landslide (rock)**: dust jets along the scar, the face tears loose: 40–120 boulders (1–8 m, the biggest the size
  of a van) bounce down under brown dust; up to 8 of them near you are real (they hit and roll cars).
- **The front** (16 points following the fall line, a = g(sinθ − μcosθ) − 0.0015v², μ 0.15 snow / 0.35 rock) crushes
  what it reaches every 0.2 s (D01 `crush`: trees snap, chalets break, people are knocked down and carried, cars are
  pushed and rolled with the flow, traffic panics) and stops on flat ground (< 8°, < 5 m/s; run-out ≤ 4 km).
  Into a lake or the sea: splashes and a wave (E04 / E01's ring) for big slides.
- **Deposit**: W06 mounds over the run-out lobe raise the ground 2–8 m (packed snow or brown rubble, rubble piles for
  rock) and bury the road. Your car inside it is **buried**: a snow / rubble mound over it, the car held down until you
  hold the throttle for 3 s (DUG OUT) or press R. Deposits stay until God → World → Restore.
- **Face release**: a blast ≥ 60 m (nuke, mega bomb) on a mountain, or the `face` word: 3–5 slides chain along the
  ridge 1.5–3 s apart (a 2–3 km white wave), the first one in slow motion.
- Quakes (D01 `shake` ≥ 120 m, heavy quakes) and volcanic unrest roll a 15 % chance per steep slope within 3 km.
- Limits: 3 slides at once (a face release may use 5). Draws: blocks 1, cloud 1, crack 1 (+1 burial mound).

Commands:
- `slide [crosshair | here | ahead N | at <place> | at X Z | X Z] [snow|rock] [small|big|face]` — default: the
  crosshair; snaps to the steepest slope within 300 m; the kind follows the snow line unless given. X Z ABSOLUTE.
  e.g. `slide crosshair snow face`, `slide ahead 800 rock big`, `slide at 12000 -40000 snow`
- `slide try [snow|rock]` — finds a steep face near you (else in the alpine / arctic peaks), puts you in a car 700 m
  below it facing the slope and releases the whole face 6 s later. Turn around and floor it.
- `slide status` → `{active:[{id, kind, phase, speed, distM, width, x, z}], deposits, bodies, blocks, puffs, buried, pending}`.
- `slide off` — ends every slide (deposits stay).
- Aliases: `slides`, `avalanche` (= snow), `landslide` (= rock). Spawnables `slides.avalanche`, `slides.landslide`
  (`spawn slides.avalanche`), chaos event `chaos event avalanche [snow|rock|face]` (Wild+).

State: `gca.json().features.slides = { active, deposits, bodies, buried }`. Event `slide { phase: crack | release |
stop, kind: snow | rock, position, width }`.

Filmable scene: `slide try snow; wait 8; cam director; wait 25` — the face lets go above your car; or from the air:
fly toward a snowy mountain (`fly viper`), aim at the face and `slide crosshair snow face; cam director; wait 30`.

### E08 · Apocalypse button

**Everything. At once.** One red button (God → Chaos → ☢ APOCALYPSE, hold it 2 s until the red ring fills) or one command
runs a scripted end of the world on game time (slow-mo stretches it, the god menu pauses it, R does not stop it),
centred on you or on a map point (map card: "☢ Apocalypse here"):

| act | game s | what happens |
|---|---|---|
| 0 · Omen | 0–8 | the sky bleeds red from the horizon (W07 `apocalypse` sky), the sun turns into a **black disc with a white corona** (at night it rises anyway), air-raid sirens wind up, people look up and scream |
| 1 · Tremors | 8–22 | an earthquake, **lightning walking across the city** in a line, strike after strike (E03 rate ×3), the first meteors scratch the sky |
| 2 · The sky falls | 22–45 | the stinger hits, a meteor shower (12 over 20 s within 4 km), 2 tornadoes 1.5–3 km out crossing the city, every sky plane within 8 km struck by lightning or a meteor and falling, an airliner falling on the city, the nearest volcanoes (≤ 2 within 30 km) erupting, gas mains ripping through the streets |
| 3 · Fire | 45–65 | **three nukes** 6–12 km away in a 120° arc in front of the camera, 4–6 s apart (slow-mo, director wide shots), a tsunami from the nearest sea ≥ 30 m deep within 20 km, 3–6 tower collapses within 1.5 km; a huge pale moon rises (moonfall) |
| 4 · Finale | 65–90 | `moonfall`: the moon's cracks glow molten, a chunk breaks off and a 90 m rock comes down 15–25 km away 25 s later (visible, survivable); `skycrack`: a white-violet seam tears open across the sky and shards rain from it for 20 s; `quiet`: nothing, the sirens stop |
| Aftermath | 90–130 | the red sky gives way to an impact winter (ash lid, dim orange sun, ash falling, the wind drops), the omens fade, fires on every horizon, "The end." |

Levels scale the counts ×0.6 / ×1 / ×1.6 (level 3 on High also fires every chaos event once). A **spectacle budget**
(meteor 1, collapse 1, gas 2, quake 2, tornado 3, eruption 4, nuke 4, tsunami 4, shower 4, moonfall 6; phones & Low 6,
Medium 10, High 16; frame-time guard: −2 after 1 s of frames over 50 ms) makes an event wait ≤ 4 s, then halves it
(the shower) or drops it, so phones get a lighter apocalypse. Anything whose feature is missing or refuses (no sea, no
volcano, no sky plane near) is listed in `skipped` and the show goes on. Optional letterbox bars + act title cards.

Commands (aliases `armageddon`, `endoftheworld`):
- `apocalypse start [level 1|2|3] [finale moonfall|skycrack|quiet] [at X Z] [titles on|off]` — default level 2,
  moonfall, centred on you, no titles (X Z ABSOLUTE). Shorthand: `apocalypse start 3 skycrack titles on`.
- `apocalypse arm [same words as start]` (alias `countdown`) — a big on-screen "APOCALYPSE IN 3" with a CANCEL button
  (3 s real time, only while driving), then the show starts: film the countdown, then the red sky.
- `apocalypse stop` — cancels every pending event (and an `arm` countdown); the sky fades back to the world palette
  over 6 s; what already started (a falling rock, a tornado, a mushroom cloud) finishes on its own.
- `apocalypse skip <act 1..5>` — jump ahead (5 = aftermath); the sky / omens of skipped acts are applied.
- `apocalypse status` → `{phase, act, actName, t, level, finale, centre, budget, budgetUsed, peak, pending, fired, skipped}`.
  `gca.json().features.apocalypse` has the short version. Event `apocalypse {phase: start|act|finale|aftermath|end, act}`.

Filmable scene ("The end, from 3 km"): `teleport downtown; fly jumbo agl 3000; apocalypse start 2 moonfall titles on; cam director; wait 130`
— or on the ground: `teleport downtown; become car; apocalypse start 3 skycrack titles on; cam director; wait 95`.

### F01 · Explosions (cinematic explosion kit)

Every explosion is a layered, film-grade event in four sizes: **small** (barrel, grenade), **medium** (car, missile,
propane sphere), **huge** (airliner, fuel depot), **nuke**. A white flash pops, a boiling shader fireball rolls from
white-yellow to orange to deep red and tears open into soot, a shock dome and a dust ring race out, hot chunks fly
(real bodies that glow molten and settle into rubble), burning streamers arc away, the crater keeps burning and a smoke
column climbs (20 s medium, 90 s huge, 300 s nuke). The air over every fireball **shimmers with heat haze** (a real
screen distortion, 1.2 s small … 8 s nuke; Medium and High quality). Huge blasts add satellite fireballs, 2–5
**cook-offs** (small delayed pops of fuel and ammo over 1–6 s) and a **base surge** (two dust rings and a skirt of low
billows rolling out along the ground); a nuke grows a mushroom (a rising stem and a flattened cap) and **burns the
whole frame white** for a moment (the closer and the more squarely you look at it, the whiter; a huge blast up close
just pops the exposure). **Far away you see it first: the boom, the camera shake and a lens punch (a short
red/blue split of the picture) arrive together at distance / 343 s** (2 s late at 700 m), so a recording shows the
delay even without sound. When that wave reaches your car, a huge blast within 250 m (a nuke within 1.5 km)
**bursts its windows** and dents the roof. Over water a medium+ blast throws up a tall column of spray. Weapons, chain reactions (`damage …`) and spawned explosions all use it;
the car's own explosion (X) and plane crashes get the shader fireball too. Damage goes through D01 exactly once.

| Command | Effect |
|---|---|
| `blast huge ahead 700` | a huge blast 700 m in front of what you control (defaults: small 25 m, medium 60 m, huge 400 m, nuke 3000 m) |
| `blast medium here` | right on top of you |
| `blast nuke at downtown air 600` | at a place (`places` lists them, map places too) or `at X Z` (absolute metres); `air H` = H m above the ground (air bursts: no crater, no fires, metal chunks rain down) |
| `blast small ahead 30 r 12` | `r` = damage reach in metres (what gets hit, pushed, knocked over); `fireball F` = visual fireball radius |
| `blast medium ahead 80 style neon` | one blast in a look: `neon` (pure magenta / cyan / acid-green light, no soot, a grid of light rings and spokes racing over the ground), `candy` (pastel smoke, a burst of sprinkles), `voxel` (blocky stepped fireball, cube chips in grass / dirt / stone colours), `ash` (dark, heavy embers), `crystal` (prismatic, glittering shards), `storm` (white-violet, crawling sparks) |
| `blast style neon` | every blast from now on in that look (`blast style auto` = each biome's own look, default elsewhere) |
| `blast huge ahead 300 visual` | looks and sounds only: nothing is damaged, nobody reacts |
| `spawn blast.huge x3 ahead 500` | through the Spawn registry (`blast.small`, `blast.medium`, `blast.huge`, `blast.nuke`, `blast.neon`, `blast.crystal`, `blast.voxel`, `blast.candy`, `blast.storm`); `x20 sky` = air bursts raining over you |
| `blast douse ahead 60 r 40` | water on the fires (what R06's fire trucks spray): crater fires, burning fuel patches, attached fires and pending cook-offs within `r` m (default 40 m ahead, r 40; `here`) go out in a white steam plume with a hiss; returns how many |
| `blast stats` | `live, fireballs, total, pendingShakes, nextShakeIn, lastShakeLate, sinceBlast, sinceShake, haze, hazeDrawn, punch, whiteout, last {tier, x, z, radius, fireball, style}`; the same object is `gca.json().features.blast` |

`pendingShakes` > 0 means a shake is still travelling to the camera (`nextShakeIn` = seconds until it lands);
`sinceShake` resets when it lands and `lastShakeLate` says how late it came after its blast (read them to prove "the
boom arrives late": a huge blast 700 m away gives `lastShakeLate` ≈ 2.0). `haze` / `hazeDrawn` = heat sources alive /
on screen (always 0 on Low quality), `punch` = the lens split now, `whiteout` = how white the frame is now (0..1).
At night huge blasts and nukes light the sky orange.

**The fireball swallows the camera.** When a fireball grows over the camera (a blast right next to you, flying or
walking through one), its far wall veils the whole view in fire: blinding white-orange while it is hot, clearing to a
faint smoky dimming as it cools, never a dark wall. Its near side thins out by the lens (hot fire reaches closer than
its soot). Easiest shot: `blast medium here visual` (or `blast huge here visual` for a long, deep engulf).

Scene (12 s, "the boom arrives late": the flash, 2 s of silent fireball, then the shake hits):
`sunset; weather clear; car; teleport highway; wait 2; blast huge ahead 700; wait 8; blast medium ahead 120`

Scene (6 s, "swallowed": the fireball rolls over the chase cam, the screen burns, then clears on the car):
`sunset; weather clear; car; teleport highway; wait 2; blast medium here visual; wait 4`

Scene (14 s, "white-out": a nuke 4 km ahead whites the frame, then the mushroom swims out of the glare and the shake
lands 12 s later): `day; weather clear; car; teleport highway; wait 2; blast nuke ahead 4000; wait 13`

Scene (8 s, "heat"): the air over a huge fireball ripples (use `--quality medium` or `high`; Low has no haze):
`sunset; weather clear; car; teleport highway; wait 2; blast huge ahead 260; wait 6`

### F02 · Shockwaves (the wall of air)

Every medium-or-bigger explosion now sends out a **shockwave**: a thin bright ring races out across the ground,
hugging hills and roads, with a **dust wall** (in the colour of the ground: sand, grass, snow, concrete) rolling up
behind its edge; over lakes and the sea it turns into a white foam ring with a spray band. Above the ground a faint
**sphere of compressed air** grows and fades; huge blasts and nukes (and medium ones over water, in rain or fog) form a
**white condensation ring** (High quality, desktop). Junk (chips, leaves) tumbles out ahead of the dust. The front does things **in order of distance**, exactly when it gets there: parked cars,
props, debris and traffic slide and tip over row by row (**their alarms start one after another**, up to 8), people are
**knocked down in a spreading circle** (ragdolls fly), parked cars' windows burst, structures break annulus by annulus, **trees bow
flat and spring back** (huge and nuke **fell whole forests** along the front: Tunguska style, even for air bursts),
**streetlights blink off in a ring** for 3 s at night, your plane inside the shell gets kicked and shaken for 2 s and
airliners of the sky traffic caught in a huge shell are knocked out of the sky. The shell's edge **bends the view
behind it like a lens** racing outward (Medium and High quality). When the
front passes the camera the frame **punches** (shake, FOV kick, a short red/blue split), dust gusts past the lens and
the world goes **muffled for a beat**. A huge front that hits a cliff or a tall wall within 200 m **echoes back**
(a weaker arc, 0.6 s; High quality on desktop). Your car's own explosion (X) and plane crashes send a ring too.

| tier | front speed | reach | dust wall | push at 10 % reach | trees |
|---|---|---|---|---|---|
| small | 120 m/s | 25 m | 1.5 m | 4 m/s | none |
| medium | 220 m/s | 90 m | 4 m | 9 m/s | bowed < 0.4 reach |
| huge | 330 m/s | 600 m | 15 m | 18 m/s | felled < 0.5, bowed < 1 |
| nuke | 420 → 340 m/s | 3.5 km | 60 m | 35 m/s | felled < 0.6, bowed < 1 |

| Command | Effect |
|---|---|
| `shockwave huge ahead 300` | a **pure air blast** (no fireball: a white pop + boom) 300 m in front of what you control (defaults: small 15 m, medium 40 m, huge 300 m, nuke 1500 m) |
| `shockwave medium here` · `shockwave nuke at downtown` · `shockwave huge at 1200 -800` | right on you · at a place (`places`) · at absolute X Z (metres) |
| `shockwave huge ahead 400 air 150` | centre 150 m above the ground: the ring appears where the shell meets the ground and races out (air bursts up to ¼ of the reach still flatten trees) |
| `shockwave huge ahead 300 x 2` | `x S` = strength multiplier (push, bend, damage, camera; 0–4) |
| `shockwave ring 800 speed 150 ahead 500` | a custom ring: reach 800 m at 150 m/s (`dv N` = push Δv at 10 % reach) |
| `shockwave clear` | every wave ends now (also on reset) |
| `shockwave stats` | `waves [{r, reach, tier, age, pops, trees, targets}], echoes, total, pops, treesFelled, alarms, camHits, echoesTotal, sinceFront, grass, drawn`; the same object is `gca.json().features.shockwave` |
| `spawn shockwave.huge` | Spawn → Explosions → "Shockwave only" (also `shockwave.medium`, `shockwave.nuke`); U repeats it at the crosshair |

`waves[].r` grows at the front speed (read it to time a cut), `sinceFront` = seconds since a front last passed the
camera (the punch), `treesFelled` counts trees knocked flat, `grass` = foliage is bending right now, `drawn` = draw calls
the rings + shells use now (0 when idle, ≤ 2).

**The ring needs a wide or high camera**: use F03 (`director shot wide`) or stand on a hill / roof.
Filmable scene: `day; weather clear; teleport downtown; wait 3; shockwave huge ahead 250; director shot wide for 6; wait 5`
(the ring and the dust wall cross the streets in ~1 s; parked cars tip over in order and their alarms start). For the
forest roll: `sunset; teleport` to a hill, `shockwave nuke ahead 1500; wait 8` and watch the trees go down toward you.

### F03 · Director camera

An invisible film crew, **on by default**. When something big happens near you, the camera takes over for a few
seconds and gives it back: a mega jump gets a bumper-height tracking shot alongside the car and a lens waiting at the
landing; a plane diving at a target gets a lens pre-placed beyond the target, looking back at the plane coming at it
(at the hit that lens does a vertigo dolly-zoom: it zooms in while backing away, the fireball keeps its size);
blasts, plane crashes, meteors and every feature that announces a big moment get the impact in slow motion (25 % for
1.2 s, easing back over 0.8 s), one cut to an orbit round the fireball or a wide establishing shot (never crossing the
line of action), then a 0.8 s glide back to your normal camera. Letterbox bars slide in while it films, a slate names
the take (`● TAKE 07 · MEGA JUMP`, with a clapper), cuts whip, and big impacts hang on the flash for a few frames before
the slow-mo. Your controls never stop working, and touching the camera (C, pad CAM, a drag on the screen, the right
stick on foot), firing a weapon (you aim with the camera), pausing, a menu or a mode change hands the camera back at
once; it never takes over within 0.4 s of a shot you fired.

Shots: `anticipation` (lens waiting near the impact, low, looking back at what is coming) · `track` (1.2 m above the
ground, 6–12 m to the side, matching speed) · `orbit` (radius 2.5× the blast, 4° dutch) · `flyby` (300 m ahead on the
path, 30 m to the side, zooms as it approaches and whips round as it passes) · `wide` (establishing, slow dolly) ·
`top` (straight down from 60 m+, slow spin) · `witness` (1 in 4 crowd-side impacts: a bystander's phone video, 9:16
frame, REC dot, handheld and startled; not on Low quality). Surprise: debris flying within 3 m of the lens cracks the
glass and spatters dirt on it for a second.

**Falling giants (W04)** get their own sequence, scaled to kilometre-tall subjects: `● TAKE 07 · TIMBER! · 🌳 Titan
tree · 2.8 km`, then **timber** (the giant in profile, side-on to its fall, about one height away, low on the ground;
every other take a high 3/4 aerial) ⇄ **looking up** (at its foot, ultra wide, the trunk going over overhead), the
**drop zone** (a lens beside where the crown will land, looking up at it coming down out of the sky; it punches in at
the hit) → the impact in slow motion (held 2 s: dust wall, shock rings) → **crane up** (low at the crown end looking
back down the fallen trunk, rising into a 3/4 aerial of its whole length) → home. A 3 km titan falls for ~30 s: after
~9.5 s of intro the director hands your camera back and returns 4.5 s before the landing (a 👁 **WATCH IT LAND**
button meanwhile: O / pad DIRECTOR / tap = the whole thing without the break). Giants count from 5× their height away
(a 3 km titan 8 km off still takes over); dominoes are filmed one after the other. With the director off (or too far
away) you get the WATCH IT FALL button instead. Touching the camera skips the return (the button stays). Shattered
giants (crystal colossi, bone giants, bergs) are a huge impact moment (`SHATTERED`).

What takes over: score = magnitude × proximity (1 for your own car / plane, fading to 0 at 1.5 km) × novelty (a kind
it just filmed in the last 20 s counts half); threshold 1.0 (`freq low` 1.6, `freq high` 0.6); 4 s cooldown after a
shot, never two take-overs within 6 s. Your car's ordinary crashes only take over on `freq high`.

Controls: O cycles off → on → on + second angle (auto) · C or a camera drag cancels a shot. Pad: DIRECTOR (View + D-pad →)
cycles, CAM cancels. Phone: the 🎬 chip in the top bar (tap = on/off, long-press = settings: how often, impact
slow-mo, second angle); a one-finger drag cancels. God menu: World → Camera.

| Command | Effect |
|---|---|
| `director off` | fully manual cameras: nothing takes over (send this first for hand-directed scenes) |
| `director on` · `director auto` | on (default) · on + a 4 s quick replay after each shot (F12: ground lens on the hit, then top; in a plane: a top-down second angle) |
| `director freq low\|normal\|high` | how often it takes over (threshold 1.6 / 1.0 / 0.6) |
| `director slowmo on\|off` | the 25 % impact slow-mo |
| `director shot <anticipation\|track\|orbit\|flyby\|wide\|top\|witness> [at <where>] [for S]` | force a shot now (works even when the director is off). Without a kind: the best for what is happening |
| `director watch <where> [for S]` | frame a point and wait (default 8 s): anything big there gets the slow-mo + cut. Good before a scripted meteor or a homing crash |
| `director giant [id]` | film the falling giant now (nearest by default; also `director watch giant …`, and `director shot` without a kind while one falls). Works with the director off. Error when none is falling |
| `director cancel` | hand the camera back now |
| `cam director [kind] [at <where>] [for S]` | the same as `director shot` (all the old `cam` forms still work; any other `cam` cancels a director shot first) |

`<where>`: `X Z` (absolute) · `ahead N` · `me` · `last` (the last big moment) · any `target` word (`wizard`,
`concert`, `city`…) · a place / tower / map POI id or name.

`gca.json().features.director` = `{ on, mode, freq, shot, phase, t, subject, moment, slowmo, slowActive, takeovers, score, giant }`
(`shot` null = your own camera; `phase` idle | pre (waiting for the impact) | hold (impact) | post; `shot` can also be
`timber | worm | crown | trunk` during a giant; `moment` `giant` / `giant.land`; `giant` = the falling giant being
filmed or the nearest one: `{ id, kind, height, stage new|intro|away|landing|done, filming, landed, eta }`, eta in
real seconds, or null).

Timing: the director runs on real time; its impact slow-mo stretches `wait` (game time) by up to 4× for about 2 s.
The letterbox, the witness phone frame and the lens crack are page overlays: they show on screen but not in
`gca.film.frame()` captures (the camera moves and the slow-mo do).

Filmable scene (anticipation → impact slow-mo → orbit → home):
`director on; fly jumbo target wizard in 10; wait 14`
Car version: `director on; car; teleport jump; turbo 3; gas 5; wait 8` (low track during the jump, a lens at the landing).
A giant coming down (TIMBER → looking up → drop zone → impact slow-mo → crane up), filmed whole:
`director on; giant go nearest; wait 4; giant fell nearest; wait 1; director giant; wait 45` (without `director giant`
a 3 km titan hands the camera back mid-fall and returns for the landing).
A blast: `director on; blast huge ahead 400` (slow-mo + an orbit or wide from the first frame). A point you choose,
framed before it goes off: `director watch ahead 300 for 10; wait 2; blast huge ahead 300`.

### F04 · Meteorites

**Call a rock from space onto anything, or let them rain.** A point of light appears high in the sky (3–10 km up,
always in front of the camera unless you pick the direction), grows into a burning boulder wrapped in a white-hot
plasma sheath, dragging a glowing trail and a long smoke ribbon across the sky. It roars in (the ground under it
flickers orange from 1.5 km), cracks a **sonic boom** when it passes within 800 m of the camera, and hits: blinding
flash, fireball, shock ring, a crater, and **burning ejecta** thrown up to 1.5 km on ballistic arcs that keep raining
down for ~20 s, each one a small blast with its own little crater. A near miss within ~30 m launches your car.
Big, giant and extinction rocks dig a **real bowl into the ground** outside the city (W06 heightfield: drivable,
collidable, trees in it knocked flat; 9 / 22 / 80 m deep, stays until a world restore, listed by `mods`) with a
scorched, glowing molten floor and a rim of drivable rubble heaps (in the city: the scorch and rubble only). In a
shower, at most one big rock per 5 s digs a bowl (6 banked); giant and extinction always do.

| size | rock Ø | lands in (default) | appears at | blast | crater Ø |
|---|---|---|---|---|---|
| small | 2 m | 7 s | ≥ 1.8 km | medium, reach 10 m | 12 m |
| big | 8 m | 8.5 s | ≥ 3 km | huge, reach 40 m | 45 m |
| giant | 25 m | 9 s | ≥ 4.2 km | huge, reach 90 m | 120 m |
| extinction | 90 m | 10 s | ≥ 6 km | nuke tier | 600 m |

Extras: big / giant rocks from showers and the Spawn menu **airburst** at ~2 km 30 % of the time (a flash that lights
the sky, a bang, 3–7 burning fragments fanning out, each its own impact; scripted `meteor` commands only do it with the
word `breakup`). An **extinction** rock **becomes the sun** for its last 6 s: the sky turns orange toward it and the
world's one key light swings onto it, so every shadow sweeps away from the rock as it comes down (W07 sky preset
`meteorSky`). Its ejecta rain lasts 40 s and an **impact winter** follows: 80 s of a brown-grey ash lid, a dim orange
coin of a sun, ash falling like grey snow, the wind dropping (W07 preset `impactWinter`; a giant leaves 18 s of a
lighter one; overlapping impacts extend it).
Meteors hit what is in their way first: buildings, bridges, towers, **planes** (a sky plane is marked hit and falls;
big+ rocks blow it apart; your own plane breaks), the hero / you on foot. On water: a steam blast + spray (F09/E04
take over when they land). R (reset) cancels every rock in the sky and the pending ejecta.

Commands (`gca.do("…")`):
- `meteor [small|big|giant|extinction] [here | ahead N | at <place> | at X Z] [from n|ne|e|se|s|sw|w|nw|<deg>] [in S] [angle DEG] [breakup]`
  — default `big`, 400 m ahead (small 150, giant 700, extinction 3000), from in front of the camera, landing in the
  size's time. `in S` sets the exact impact time (seconds, game time), `from` the compass direction it comes FROM,
  `angle` its entry elevation (25–60° random). Example: `meteor big ahead 600 from w in 8`.
- `meteor small on nearest plane` / `meteor giant on plane <id>` — aimed at a sky-traffic plane (intercept at `in S`,
  default the size's time), then on down to the ground. `meteor big on me` when flying: aimed at your plane.
- `meteor big on me` (car / on foot / hero) — **it hunts you**: it leads your car (speed × time left) and re-aims until
  2 s before impact, a red ring pulsing faster and faster where it will land. Keep driving straight and it gets you;
  swerve or brake late and it misses (and the near miss launches the car). `meteor big on me`: your plane when flying, else where you stand.
- `meteors shower [count N] [radius R] [for S] [at <place> | at X Z] [big P]` — N rocks over S seconds within R m
  (default 24 in 30 s within 1.2 km, 15 % big, around you and following you; never within 60 m of you; at most 2
  impacts per second). `meteors shower loop [count N] [radius R]` = endless (the god-menu toggle). `meteors off` stops
  the shower, `meteors cancel` removes every rock in the sky, `meteors status`.
- `meteors winter [S] [weight W]` — the impact-winter sky for S seconds (default 60, weight 0..1, default 1) without a
  rock; `meteors winter off` clears it over 6 s. Also `biomesky force meteorsky|impactwinter` / `biomesky push …` (W07).
- Spawn: `spawn meteor.small|meteor.big|meteor.giant|meteor.extinction [ahead N | at X Z]`.
- `gca.json().features.meteors` = `{ flying: [{ id, size, eta, x, z, agl, tx, tz, fragment, homing }], impacts, ejecta,
  shower: { on, left, total, radius, follow } | null, last: { size, x, z, onWater, what, t } | null, airbursts, planesHit,
  winter: { left, weight } | null }`
  (x/z/tx/tz absolute; `eta` counts down to the impact in game seconds).
- Events for other features: `meteorIncoming { id, position, from, eta, size, source }`, `meteorImpact { id, position,
  size, energy (J), onWater, source, fragment, radius }`, plus `bigMoment { kind: 'meteor', predictedAt: eta }` when called.

God menu: Tab / GOD / ☰ → Spawn → Meteors → size (placed at the crosshair / map point; U repeats). Tab → Chaos →
Meteors: Meteor shower (toggle), meteors per 30 s, shower radius, Extinction event (3 km ahead), Meteor hunting me
(outrun it), Impact winter (ash sky, 60 s), Clear the sky. Every called rock shows a pulsing ring where it will land
for its last 5 s. Tab → Time & Weather → Sky also lists ☄️ Meteor sky and 🌫️ Impact winter (force them anywhere).

Scenes:
- **The streak** (~14 s): `sunset; weather clear; car; teleport highway; wait 2; meteor big ahead 600 from w in 8; wait 12`
  — at −5 s a streak + ribbon across the sky, at −1 s the rock is big and the ground glows, then flash, crater, column.
- **Meteor on the concert** (~16 s): `sunset; teleport concert; wait 3; meteor giant ahead 500 from s in 9; wait 14`
  (with F03 landed: `director on` first, or `meteor giant at concert from w in 9` to hit the stage itself).
- **Shower on the highway** (~30 s): `teleport highway; wait 2; meteors shower count 20 for 20 radius 600; wait 28`.
- **Outrun it** (~12 s): `car; teleport highway; wait 2; meteor big on me in 9; wait 11` (drive straight = hit; turn hard at −2 s = launched).
- **Plane kill** (~12 s): `meteor giant on nearest plane in 8; wait 10` (the camera should look up / follow the plane).
- **The rock becomes the sun** (~30 s): `time 12:00; weather clear; car; teleport highway; wait 2; meteor extinction ahead 3000 from w in 12; wait 25`
  — noon turns orange, the shadows swing toward you as it comes down, white-out, then the ash closes the sky and grey
  flakes fall (film the last 8 s from a wide shot: the sun gone dim and orange behind the ash).

### F05 · Lightning strikes

**Lightning that hunts around YOU, in any weather.** Turn on "Lightning around me" and branching bolts slam down
40–400 m away (300–2500 m when flying), mostly where the camera looks, and always into the most interesting thing
nearby: tall towers, crowds, cars. The whole scene flashes blue-white and the thunder follows by distance (a crack when
close, a long roll when far). What a bolt does on the ground:
- **People**: everyone within 14 m lights up like an X-ray (glowing skeletons strobing for a quarter second), then
  they are flung limp in every direction, smoking. Close hits dip into slow-mo.
- **Cars**: a spark shower pours off the car, the alarm wails, 1 in 4 catches fire, 1 in 10 blows up. Your own car:
  the headlights pop and die for 5 s, the turbo charge is gone (and E03 stalls it; a second hit blows it up).
- **Trees** (outside the city): bolts go for the tallest tree near where they land (storm bolts too). A blue-white
  spiral of current races down the trunk, the sap boils and the bark bursts off in a puff of steam with a crack, then
  the tree splits and topples sideways across your view, charred black, its foot on fire. People sheltering under it
  get the side flash. A superbolt flattens a charred clearing (12 m). In a chain, the bolt jumps treetop to treetop.
- **The ground**: a glowing Lichtenberg burn figure (a branching fern of embers) races out over the ground and cools
  to a dark scar; on wet roads it is a blue-white flicker of current skittering over the puddles.
- **The hero**: absorbs the bolt, ki fully charged, crackling aura for 3 s.
- **Ball lightning** (1 in 30 strikes, or on demand): a crackling 2 m orb rolls along the ground at ~8 m/s for 6 s,
  x-raying and throwing the people it touches, jumping onto cars (sparks, alarm), then detonates in a neon-blue blast.
  Touch it and it goes off on you.
- **Chains**: with "around me" at 15+/min, a bolt into a tower or tall roof jumps to the next tall thing within 60 m,
  up to 3 hops. **Lightning rod**: the tallest tower near you glows faintly and takes 3× its share of the strikes.
- Flying with "around me" on: some bolts go for your plane (St. Elmo's fire first, then E03's part damage).

Strikes are random by design; use `lightning strike <target>` for a scripted hit.

Commands (`gca.do("…")`, same `lightning` command as E03):
- `lightning around on [rate 2..30]` / `lightning around off` / `lightning around rate 20` / `lightning around now`
  (one strike right away). Phones cap the rate at 10/min.
- `lightning strike crowd` — the nearest crowd (within 1.5 km): x-ray, then they fly.
- `lightning strike car` — your car when you drive (E03), else the nearest parked / traffic car within 300 m;
  `lightning strike parked` always takes the nearest other car.
- `lightning strike tree` — the tallest tree ahead of you (searched 20–140 m where the camera looks, then 60–320 m
  ahead, then all around within 320 m); replies `bolt into a 12 m tree 85 m away`. Errors in the city (no trees).
- `lightning strike me` — as the hero: absorbed, ki charged (otherwise E03's: your plane / car / beside you).
- All E03 targets still work: `here`, `crosshair`, `plane [part] [nowarn]`, `sky [id]`, `<x> <z>`; add `super`.
- `lightning ball [ahead N | here | <x> <z>]` — ball lightning (default 30 m ahead, crossing the view; `here` rolls
  past beside you; `<x> <z>` absolute map coords, rolls toward you). Not on low quality.
- `lightning burst [n] [seconds]` — n strikes around you (default 5 in 10 s).
- `gca.json().features.lightning` adds (to E03's keys): `around`, `aroundRate`, `chaosRate`, `effectiveRate`,
  `aroundStrikes`, `aroundInCone`, `rod`, `orbs`, `orbList` [{x, z, t}], `ballsSpawned`, `ballsDetonated`, `people`,
  `cars`, `trees`, `heroCharges`, `outcome`, `last` {target, source, t, x, z}.

God menu: Tab / GOD / ☰ → Chaos → Lightning: "Lightning around me", strikes per minute, Ball lightning, Lightning
burst. Spawn → Disasters → Ball lightning (U repeats at the crosshair).

Strike events: `strike.target` can now be `tree` (the bolt ends in the crown; `lightning status` → `lastTarget: "tree"`).

Scene (night storm at the concert, ~20 s):
`night; weather storm; teleport concert; wait 3; lightning strike crowd; wait 4; lightning strike parked; wait 3; lightning ball ahead 30; wait 7`.
Highway variant (clear sky): `lightning around on rate 20; wait 30`.
Forest scene (~15 s, any terrain forest outside the city): `night; weather storm; lightning strike tree; wait 4; lightning strike tree super; wait 6`.

### F06 · Chaos director

**A slider from Calm to Apocalypse that makes the world attack itself around you.** Every event happens near you and
in view (150–900 m away on the ground, 300–2500 m when flying, 70 % inside the camera's forward 100° cone, never
within 40 m of you), and a **news ticker** at the bottom names it ("● BREAKING  Gas main explodes under Coral Avenue
↗ 420 m · WILD"). The director camera (F03) films each one when it is on. The level is saved; R never changes it (R
drops the pending events, the running ones play out). The clock pauses in the god menu, the editor and replays.

| level | events/min | max at once | min gap | what joins |
|---|---|---|---|---|
| calm | 0 | 0 | – | nothing |
| lively | 0.6 | 1 | 45 s | lightning strikes, falling planes, gas mains |
| wild | 1.5 | 2 | 18 s | + tanker crashes, meteors, lightning bursts (+ tornadoes, sinkholes when F07/F13 land) |
| mayhem | 4 | 4 | 6 s | + meteor showers, earthquakes, raining cars, highway pileups |
| apocalypse | 10 | 8 | 2 s | + planes falling everywhere, a distant nuclear flash; **the sky goes red** (W07 preset `apocalypse`: a blood-red sun that never climbs above 9°, long red shadows, fire-lit cloud bases), embers and ash drift down, an EMERGENCY ALERT flashes (+ UFO, kaiju, eruption, tsunami as they land). Turning the level down after 20+ s of it: 45 s of impact-winter ash sky, the aftermath |

Phones cap Mayhem / Apocalypse at 2 / 4 events at once and double the min gap. The rate is × `chaos rate` (G09's
chaos slider, 0–3). The sky also crackles more as chaos rises (F05 strikes around you: +1 / 3 / 6 / 12 per minute).

The events (`chaos list`; each delegates to the feature that owns it):
- `lightning` — a bolt into the tallest thing near the point (E03/F05). Variant `super`.
- `storm` — a burst of strikes all around you (F05).
- `meteor` — a rock from space on the point (F04); size by level, variant `small|big|giant|extinction`.
- `shower` — a meteor shower over an area for 22 s (F04).
- `plane` — a plane of the real sky (P04 sky traffic, any flight within ~6 km, a far one is promoted on the spot)
  loses an engine and dives, burning, into the field: it lands **exactly** on the point at the announced time (the
  ticker names the flight: "Flight GC 482 to Port Halcyon loses an engine…"). On the way down: the engine fire, half
  way the burning engine tears off and tumbles away on its own, a second engine catches, the crew fights it (wings
  rocking, full rudder, the plane slipping toward the dead engine), and in the last seconds the gear and flaps drop
  and the landing lights flicker on for a field landing that never comes. Physics takes the last 40 m (it hits with
  its full momentum and breaks up), then a huge blast, a river of burning fuel down the skid, a scorched trail, a
  crater, and the fuel tanks going off one after another down the wreck path. When no flight is placed well, an
  airliner is staged just out of view and crosses the frame diagonally into the field (~10 s). Variants: a plane type
  (`airliner | jumbo | bizjet | prop | viper | hammerhead | wraith`), `staged` (always the staged shot, best for
  filming), `flight` (a real flight only, error if none fits). `near`: it crosses your road ~40 m up just ahead of
  you and goes in on the far side (a pass within 240 m shakes the camera). You can still shoot it down, board it
  (map) or let lightning hit it on the way down; `chaos stop` lets the crew recover it.
- `skyfall` — three (Apocalypse: four) planes at once, 1.3 s apart, on points 250–650 m apart. Same variants.
- `gasmain` — manholes pop one after another **walking along the street** (25 m apart, every 0.4 s): blast, the
  manhole cover flies 40 m up, a flame jet, a fire that keeps burning. Variant = number of manholes (2–16).
- `tanker` — a truck slews across the lanes and goes up: huge blast, traffic thrown, a river of burning fuel, two
  secondary blasts.
- `rain` — 5–18 cars fall out of the sky onto the point.
- `pileup` — a jam forms on the highway and cars slam into each other down the lanes.
- `quake` — the ground splits (a dark fissure), 6–10 s of shaking: buildings take damage, cars and props jump, your car
  bucks, dust everywhere; under the city the gas mains rupture too.
- `nuke` — a nuclear flash 2–3 km away (Apocalypse only, never near you).
- `airport` — the nearest loaded airport's fuel farm goes up and the fire walks down the parked planes (within 3 km).
- `collapse` — demolition charges race around a structure's base, then it gives way: a biome border spire topples,
  a fuel tank goes up; buildings join when D02/D03 register them with D01.
- A falling plane marks its crash site with a red ring pulsing faster as it comes down.

**Chaos favours you:** 1 event in 8 aims at your surroundings (the road ahead of your car, what you fly toward): a
falling plane crossing your road 200 m ahead, a meteor that hunts you (ticker tag HEADS UP). **Combos** when two events
overlap: a meteor into a tanker fire / a pileup sets off another tanker; lightning near a falling plane goes for the
plane; a plane coming down on a burning street ruptures more gas mains (ticker tag COMBO).

Commands (`gca.do("…")`):
- `chaos calm|lively|wild|mayhem|apocalypse` (or `chaos 0..4`) — set the level.
- `chaos event <id> [variant] [ahead N | at X Z | at <place> | here | near | crosshair]` — start one now (any level).
  Without a place the director places it as it would. Examples: `chaos event gasmain ahead 200`,
  `chaos event meteor giant ahead 600`, `chaos event plane near`, `chaos event plane jumbo ahead 700`,
  `chaos event plane staged ahead 700` (one variant word per event), `chaos event quake at 300 -150`.
- `chaos list` (ids, availability, cooldowns) · `chaos all` (one of everything, 0.75 s apart: the E08 button calls
  this) · `chaos stop` (end running + pending events) · `chaos off` (= calm + stop) · `chaos rate <0..3>` · `chaos status`.
- `chaos ticker on|off` or `ticker on|off` — hide the ticker for clean footage (it also hides in recording mode).
- `gca.json().features.chaos` = `{ level, name, running: [{ id, x, z, t }], next, paused, rateScale, ticker, started, failed, combos, sky, planes }`
  (x / z ABSOLUTE, t = seconds since it started, next = seconds to the next scheduled event; `planes` = the falling
  planes `[{ id, type, name, phase: 'diving' | 'falling', eta, staged }]`, eta = seconds to impact, id = the sky-plane
  id for `lightning strike sky <id>`, `meteor … on plane <id>`, `board <id>`).

URL: `?chaos=wild` starts the session at a level (saved like the slider), `?chaos=all` = Apocalypse + one of everything.

Chaos is random: for reproducible scenes use `chaos event <id> …` at fixed places.

Filmable scene: `sunset; teleport downtown; wait 3; director on; ticker off; chaos event gasmain ahead 220; wait 6; chaos event tanker ahead 400; wait 8`

Filmable scene (falling plane): `noon; director off; ticker off; chaos event plane staged ahead 650; wait 13` — the
airliner enters from behind one side of the frame, burning, sheds its engine half way, drops its gear and goes in
650 m ahead with the fuel tanks rippling down the skid. Drive toward it (`chaos event plane near`) for the low pass
over your road.
(then for the wide shot: `chaos apocalypse; fly airliner agl 600; wait 60` and pick the best minute).

For other lanes: `import { registerChaosEvent } from '../chaos/registry'` and register
`{ id, title, icon, feature, weight, minLevel, cooldown, needs?, place?: 'any'|'ground'|'land'|'water'|'road'|'street'|'highway'|fn, range?, run(ctx, where, o) → { duration } | null }`;
`registerChaosCombo({ id, a, b, title, run })` for combos. API `ctx.features.chaos`: `level`, `setLevel`, `rateScale`,
`trigger(id, { at, near, variant })`, `fireAll()`, `stopAll()`, `news(text, tag)` (Y13 live news shares the ticker).
Events: `chaosEvent { id, position, level }`, `chaos.level { level, name }`, `chaos.combo { id, position }`.

### F07 · Tornadoes

**A funnel that throws cars, cows and you kilometres away.** A dark rotating funnel drops out of a lowered wall cloud
over 4 s and touches down: a skirt of dust spins at its base, chips, leaves and shards whirl up the funnel, lightning
flickers in the cloud (now and then a bolt comes down beside it), the light goes sickly green-grey within ~1.5 km
(W07 sky preset `tornado`, weather held at storm unless you locked it) and it roars like a freight train. It wanders
(or chases you), tearing through what it crosses: D01 impact damage at the base every 0.5 s (roofs, fences, props,
buildings), trees knocked down along its path (big / monster smash them flat in the core), lamp posts snapped loose,
traffic woken up and sucked in, people knocked into ragdolls, cows lifted. Its vortex lifts every dynamic body near
the core (your car too, debris, props, traffic, planes) into a widening spiral up to the **lift ceiling**, then
flings it out tangentially to land far away. Your car's fling gets a beat of slow motion, a "FLUNG from N m" toast,
and a "Landed X km from where the tornado let go" toast when it comes down. A plane flying through the funnel is
thrown about (violent roll / pitch); jumbos break up (30 %/s inside), others take hits (8 %/s).

| size | core radius | funnel top | max wind | lift ceiling | fling speed | lifetime |
|---|---|---|---|---|---|---|
| small | 25 m | 600 m | 45 m/s | 120 m | 30 m/s | 60 s |
| big | 60 m | 900 m | 80 m/s | 300 m | 55 m/s | 90 s |
| monster | 140 m | 1400 m | 120 m/s | 600 m | 80 m/s | 120 s |

**Firenado**: 2 s over a fire (wildfire cells, a fresh explosion) — or the word `fire` — turns the funnel into an
orange, self-lit pillar of fire: flames climb it, everything it lifts burns, and it leaves burning fuel patches
every 30 m (20 s each) and sets the ground alight. **Waterspout**: over a lake or the sea the funnel turns white and
lifts spray (and boats). End: the funnel ropes out (thins and bends over 5 s) and drops everything it holds.
R (reset) ends every tornado instantly. Max tornadoes: 3 (phones 1); captured bodies: 40 high / 20 medium / 12 low
& phones (nearest first; the rest are only pushed).

Commands:
- `tornado [small|big|monster] [here | ahead N | at <place> | at X Z] [chase] [fire]` — default big, 400 m ahead,
  wandering. `chase` = it follows you at 0.8 × your speed (6–25 m/s). X Z ABSOLUTE.
  e.g. `tornado big ahead 300`, `tornado monster at airport`, `tornado small here`, `tornado big ahead 650 chase`
- `tornado steer <place>` — every live tornado heads for a place (`tornado steer city`, `tornado steer airport`).
- `tornado chase` / `tornado wander` — switch every live tornado.
- `tornado ignite` — every live tornado becomes a firenado now.
- `tornado off` (rope out, 5 s) · `tornado off now` (gone) · `tornado status`.
- Aliases: `tornadoes`, `twister`. Spawnables `tornado.small|big|monster` (`spawn tornado.big`), chaos event
  `chaos event tornado [small|big|monster]` (Wild+ in the chaos director).

State: `gca.json().features.tornado = [{ id, x, z, size, captured, state, mode, age, left, lifted, flung }]` (x z
ABSOLUTE; state `touchdown | on | firenado | waterspout | ropeout`). Event `tornado { id, state: spawn | firenado |
end, position, size }`.

Filmable scene: `day; teleport highway; tornado big ahead 400 chase; wait 3; gas 6` — drive into it with the director
on: the car spirals up to ~300 m and is flung out over the land. Firenado: `farms ignite; wait 3; tornado monster
ahead 320 chase fire`.

### F08 · Slow-mo (bullet time)

Bullet time anywhere. The world sinks to 10 % speed in a quarter of a second while the camera keeps full speed, so you
can swing around a fireball, an impact or a jump while it hangs in the air. While time crawls, fast things (your car or
plane, wreck pieces, debris) leave ghostly after-images, the frame cools down under a soft vignette, a ripple runs out
from the centre, and the lens tightens; when real time returns, a ripple snaps back in and the lens kicks out.
Huge moments near the camera get an automatic short dip to 25 % (at most once every 5 s, never in replays): a whole
plane exploding, a plane crashing into the ground, water or a building, nukes, and, as those features arrive, huge
blasts, meteor impacts and hero finishers. If your own car or plane blows up during bullet time, the first flash
freezes for a third of a second.

Controls: K on/off · Shift+K freeze ⇄ crawl · Alt + mouse wheel sets the speed (0–50 %) while it runs. K also works
while input is blocked (menus, missile views). Phone: the ⏱ chip at the top (tap = on/off, hold = speed sheet: freeze,
5, 10, 25, 50 %, auto slow-mo on/off; a short buzz when time sinks or snaps back). Gamepad: SLOWMO (View + D-pad ←):
tap = on/off, with LT held = freeze ⇄ crawl, hold half a second = the speed sheet (D-pad ↑/↓ or the left stick scrub
the speed live, A keeps it, B goes back to what ran before; gameplay buttons are paused while it is open). The pad
rumbles as time sinks, freezes or snaps back, with a faint heartbeat while it crawls.

| Command | Effect |
|---|---|
| `bullettime on` · `bullettime on 0.08` | bullet time at the saved speed (default 10 %) or at 8 % (0.01–0.5; `bullettime on 10` also means 10 %) |
| `bullettime 0.25` | on at 25 %, or change the speed while it runs |
| `bullettime off` | back to full speed over 0.6 s |
| `bullettime` | toggle |
| `bullettime freeze` | total freeze, the camera still moves. **`wait` does not advance during a freeze**: end it with `bullettime off`, or use the timed form below |
| `bullettime freeze 2` | freeze for 2 real seconds, then back to what was running before (bullet time or full speed) |
| `autoslowmo on` · `autoslowmo off` | the automatic dips for huge moments (on by default) |

`gca.json().features.slowmo` = `{ on, frozen, scale, current, effective, auto, autoActive, autoCount, ghosts }`.
`effective` is the time scale actually running (bullet time × any explosion slow-mo, the slowest wins).

Timing: `wait` counts game time, so waits stretch in slow motion. At 10 %, `wait 1` takes about 10 s of real time.
`slowmo 0.3 3` and `timescale 0.5` still work; while bullet time is on, the slower of the two wins.

Filmable scene (jumbo into the Wizard's Spire, orbiting the impact at 8 %):
`fly jumbo target wizard in 8; wait 7.6; bullettime on 0.08; wait 0.6; cam orbit; wait 0.5; bullettime off`
(about 15 s of real time. Car version: `car; gas 3; wait 2; bullettime on; explode; wait 0.4; cam orbit; wait 0.5; bullettime off`).

### F09 · Water impacts (spray walls, ring waves, skipping stones)

Water is no soft landing any more. Every splash in the game is sorted into four classes by size and speed:
**small** (a person, debris: a plume and one ripple ring), **big** (a car at 30 m/s: a 10–25 m plume, a 20 m arc of
spray, 2 ring waves), **huge** (an airliner, a huge blast on water: a 40–90 m plume, a **120 m spray curtain** thrown
ahead of the impact that hangs ~1.5 s and falls back as rain and rolling mist, 3 ring waves, and **silver fish flung
into the air** that rain back with little plops) and **cataclysm** (a giant / extinction meteor or a nuke on the sea:
a **300–900 m column of water**, a **spray dome** rising to 0.6 × its height, then raining down, a base surge of mist,
**5 ring waves** up to 6 m high racing out and fading over 30 s). Hot impactors (meteors, fireballs touching the water)
add a **steam column**. Ring waves are real raised water on the surface (lit by the sun, foam on the crests); where they
reach a shore they throw spray up the beach and shove loose cars inland, and floating wrecks ride them.

- **Skipping**: fast and flat (under 12°, over 22 m/s) things bounce off the water like stones: your car (2 skips, then
  it floats nose-up and sinks), the intact plane on its belly (up to 4 skips before the wings dig in, a spray curtain
  along the span), and loose cars / props thrown by blasts. Then they sink: bubbles every 0.3 s, a burning slick if
  they were on fire.
- **Nuke on water**: a dark hole is punched in the sea for 15 s, then the walls collapse with a second column; within
  300 m everything on the surface is thrown up and out, small boats capsize, ships heel hard.
- Lakes at any altitude use their own water height (a mountain lake at 400 m splashes at 400 m, not at sea level).

| Command | Effect |
|---|---|
| `splash huge in lake` | effects only (set dressing, nothing damaged): a huge impact in the middle of the nearest lake |
| `splash cataclysm at sea` | 300 m off the nearest sea shore; classes `small` · `big` · `huge` · `cataclysm`, add `hot` for steam |
| `splash big ahead 80` | N m ahead of you (if there is no water there: the nearest lake); also `here`, `at <place>`, `at X Z` (absolute) |
| `skip car speed 45` | your car 60 m from the nearest lake shore, facing the water at N m/s with the gas held 3 s (default 45) |
| `fly jumbo agl 15 over sea speed 95; wait 3; dive 1` | belly skip: the jumbo skips, then the wings dig in |
| `meteor giant at lake` | (F04) a giant meteor into the lake: column, dome, steam, rings |

`gca.json().features.waterfx` = `{ rings, ringSlots, skipping: [{ id, skips }], sinking, carPhase, tracked, impacts,
byClass {splash, big, huge, cataclysm}, last {cls, x, z, y, ago, size, source}, hammers, holes, bodySkips, sunk,
shoreHits }` (`id` = `car`, `plane` or `body.N`; `carPhase` = the car's water phase: dry · float · sink).
Ring waves: 2 on Low quality and phones, 4 Medium, 8 High; no curtain and no fish on Low.

**Scene "Stone skip"**: `sunset; weather clear; skip car speed 45; turbo 4; wait 7` → watch `skipping` count up, then
`carPhase` go float → sink. **Scene "The lake fights back"**: `day; splash cataclysm in lake; wait 2` (dome + rings),
`wait 8` (rings still rolling).

### F10 · Smoke on the horizon (visible from 10 km)

Every big crash now **marks the horizon** for minutes. Smoke columns stand over burning sites, fat at the base and
spreading into an anvil at the top, **leaning downwind**, billowing slowly; the lit side is warm, the shade lavender;
at night they turn dark blue-grey with an **orange fire glow** at the base. A nuke leaves a **mushroom** 2.5–4 km
tall with a 2 km cap whose underside glows red for a minute, for 6 minutes. Collapses and meteor impacts raise
**dust plumes**, sea cataclysms a white **steam column**. They read through haze up to ~12 km and are never cut by
the far plane: climb to 2 km after a chaos session and count the columns around the city.

Sources: huge blasts (400–800 m column; steam on water), nukes (mushroom), medium blasts whose crater fires stayed
(150 m), big burning patches (plane wreck fields, fuel farms, tar pits), D02/D03 collapses (dust), F04 meteors
(dust / smoke / steam; an extinction rock = a mushroom), D05 wildfires over ~0.5 ha (a column per burning area, a
ground fire glow over 2 ha), chain-reaction sites (refinery ~1.2 km). Two plumes within 150 m merge (the bigger one
grows). Cap 48 (Medium 32, Low and phones 16); new ones replace the oldest fading ones.

Near the source the real particle smoke is shown: the far plume fades in from 200 to 400 m for its first 2 minutes,
then from 40–140 m (so you can fly into one). **Flying through a column** darkens the frame with soot for a second and
shakes the camera. High quality adds **ember storms** (sparks rising up burning columns at night, within 2 km) and
**ash fall** (grey flakes drifting down within 400 m downwind of a big column).

**Plumes persist after reset (R) and teleports: run `plumes clear` for clean takes.**

| Command | Effect |
|---|---|
| `plume smoke ahead 2000` | a smoke column 2 km in front of what you control (default 600 m ahead) |
| `plume mushroom at downtown` · `plume dust at 1200 -800` · `plume steam here` | at a place (`places`) · at absolute X Z · right here |
| `plume smoke ahead 3000 height 1200 width 500 life 600` | size (m) and life (s, fade-out included) |
| `plume fire ahead 1500 width 200` | a ground fire glow only (visible at night, Medium / High) |
| `plumes` / `plumes list` | every plume: kind, absolute position, height, age, seconds left, distance, source |
| `plumes clear` | removes them all (also god menu → World → Clear smoke plumes) |

State: `gca.json().features.farplumes = [{ kind, x, z, height, age }]` (ABSOLUTE x / z), `features["farplumes.stats"]`
(count, drawn, glows, merged, replaced, embers, ash, `inside` = the plume the camera is in, flownThrough).

Filmable scene: `sunset; weather clear; car; blast huge ahead 700; wait 1; plume smoke ahead 2500 height 900; plume
dust ahead 1500; wait 30; fly airliner agl 1500; wait 10` (columns on the horizon at sunset, the mushroom-free version).
Night version: `night; plume smoke ahead 4000 height 1100; plume fire ahead 4000 width 250; fly airliner agl 1200`.

### F11 · Cinematic sound (the core mix + guns + angry traffic + sirens + falling giants + ships + wildfire)

#### The core mix: booms arrive late, big ones shake the room

Automatic on every device. Settings → Audio → **Cinematic mix** (on by default) and **Ear ringing**.
- **Sub layer** under every F01 blast tier (a sine sweeping 55 → 28 Hz + an 80 Hz rumble: small 0.4 s, medium 1.2 s,
  huge 4 s, nuke 12 s in three stages: the crack, the body, a rolling tail with three slow swells). Everything far
  loses its highs (9 kHz at 0 m → 300 Hz at 8 km) and arrives distance / 343 s late (a blast 1 km away: 2.9 s).
- **Silence beat**: a huge / nuke flash more than 400 m away empties the ambience until its wave arrives (a nuke 6 km
  away: 17 s of silence, then the rumble).
- **Pressure duck**: a huge blast within 150 m, a medium within 25 m, a nuke within 1.5 km or an F02 shock front
  passing the camera punches the air out: everything −12 dB under a 600 Hz lowpass for 0.4–1.5 s, a thin **4.1 kHz
  ear ring** fading over 2.5 s, the world back over 2 s, and **glass rain** (20–60 tinkles all around you) 1–3 s later.
- **Slow-motion stretch** (F08 bullet time, the explosion dip, any time hold): new sounds play at rate
  0.45 + 0.55 × time scale (bullet time 0.1 → ≈ 0.5: one octave down, twice as long), world lowpass down to 900 Hz,
  reverb +6 dB, a 70 bpm heartbeat below 0.2, a reverse swell into it and a rising snap out of it, the engine sags.
- **Sonic booms** (`sonicBoom`: F15 jets crossing Mach 1, meteors, the gravity gun's crack): the double crack arrives
  distance / 343 s late, with a rumble tail and a camera shake.
- **Doppler pass-bys**: airliners / jets passing within 200 m whoosh by with a pitch bend (1.4 → 0.7).
- **Big-moment hits**: a `bigMoment` scoring > 1.5 lands a low brass + timpani hit (≥ 9 s apart; F14 stingers later).
- **Falling trees** crack deep (titan trees long and low).

| Command | Effect |
|---|---|
| `mix` | the state = `gca.json().features.cinesound`: `{ on, earRinging, pending, duck, pressure, cutoff, stretch, rate, ringing, passes, counts }` (`pending` = booms in flight to you, `duck` 0..1, `stretch` = smoothed time scale, `rate` = playback rate of new sounds) |
| `mix cinematic on` · `mix cinematic off` | the Settings → Audio → Cinematic mix switch |
| `earring on` · `earring off` | ear ringing after close blasts (aliases `earrings`, `tinnitus`) |
| `mix test sub nuke` · `mix test duck 0.9` · `mix test ring` · `mix test rain` · `mix test hit` · `mix test swell` · `mix test heart` | one piece of the mix now (sub = 1 km ahead, arrives 2.9 s late) |

Audio only: recordings are silent, but the late boom is visible: the camera shake of a far blast arrives with its
sound. Scene: `day; teleport highway; wait 2; blast huge ahead 1000; wait 6` (flash, ~2.9 s of silence, then the
boom + shake), then `blast huge ahead 40` (the muffled world, ear ring and glass rain).

#### Slice 6: wildfire (D05 fires, whirls, ignitions)

The three nearest wildfires each get their own voice, placed on **the edge of the fire nearest you** (walk or drive
into it and the fire is all around you): a deep roar that breathes in gusts and roars louder and brighter in wind, the
burning bed, dense crackle and fatter sap pops, trunks splitting with a crack beside you, and a firestorm rumble under
the huge fires (≥ 90 burning cells). A **fire whirl** howls (a rotating vortex whistle with a debris whoosh and a low
column roar) and spins up with a WHOOMP; **a big fire catching** (napalm, a fireball, a burning crown landing) first
sucks the air in, then WHOOMPs, heard distance / 343 s late. All automatic.

| Command | Effect |
|---|---|
| `sound fire 150 60` | a test wildfire 150 m ahead, 60 burning cells, for 8 s (sound only; defaults 150 m, 60) |
| `sound whirl 200` · `sound whirl off` | a fire whirl howling 200 m ahead until `off` |
| `sound whoomp 300 40` | a 40-cell fire catching 300 m ahead (arrives ~0.9 s late) |
| `sound fires` | `{ fires, voiced, pops, saps, trunks, whirls, whoomps, dropped, enabled, whirl, slots }` = `gca.json().features['audio.fire']` |

Audio only (recordings are silent). Scene (listen, ~30 s): `forest fire 300; wait 20`, then fly low over the front.

#### Slice 5: ships (SH02: rams, grinds, horn echoes, the engine room)

On top of the ships' own synths (SH01 horn, SH02 bridge bell, engine drone, steel groan). All automatic, audio only
(recordings are silent: film the picture, add sound in the edit).
- **Rams** (`shipImpact`, any free / driven hull: yours, the AI's, a thrown one): the hull **BOOMS and rings like an
  empty steel drum** (lower and longer the bigger she is: a jet ski clanks, a tanker tolls), **two notes when two hulls
  meet**, plates crumple, hard hits tear steel and **pop rivets along the seams**, the bow wave slaps back, the hull
  girder groans (AI / thrown ships; yours has SH02's own groan), a **sub rumble** under rams above 300 MJ. Heard
  distance / 343 s late (a ram 3 km away arrives 9 s after you see it).
- **Grinds**: a hull leaning on a pier, a rock or another hull (SH02 re-sends the contact every 0.35 s) becomes ONE
  held voice: **shrieking steel** (two resonant bands, stick-slip grabs every 60–160 ms, a squeal that comes and
  goes) over a low grinding bed, riding along with her until she is clear.
- **Horn echoes** (`ships.horn`, every horn within 2.6 km of you): 8 directions × 7 rings (120 m → 2.5 km) of terrain
  are scanned one ring per frame; every cliff or hillside ≥ 12 m above the horn (and the city's walls) **sends the
  blast back** along horn → wall → you: same pitch, dulled by the path, panned from the wall, the nearest first (≤ 4
  echoes, every blast of a `horn 3`). A long blast in a fjord rolls around the walls for seconds.
- **Heads turn**: your horn (`shipHorn`) turns the heads of everyone within 300 m + 3 × her length (crowds startle as
  it reaches them).
- **The engine room answers your telegraph** (`shipTelegraph`, ships ≥ 25 m): its repeater bell rings back from below
  decks, then the engines: **a blast of compressed starting air and the diesel catching chuff by chuff** on a start or
  a reversal, **the turbos spooling up** on more revs, the engine running down on STOP, and on a **crash stop** (Space:
  FULL AHEAD → FULL ASTERN) three bells, the shaft clunking into reverse and **the screws thrashing astern**
  (cavitation roar beating with the blades, the hull shuddering) for 3–6 s.

| Command | Effect |
|---|---|
| `sound ship hit 300 400` | a 300 m hull ramming something 400 m ahead (defaults 60 m, 200 m): boom, ring, crumple, rivets, a sub rumble for big hulls |
| `sound ship scrape 5 120` | a hull grinding along a pier for 5 s, 120 m ahead (defaults 4 s, 120 m) |
| `sound ship telegraph crash 150` | the engine room 150 m ahead answering an order: `full` `half` `slow` `flank` (spool / air start), `stop` (run-down), `astern` (air start), `crash` (bells ×3, air start, cavitation) |
| `sound ship echo` | the echoes of a liner's long blast here, off the cliffs / the city around you (only the echoes; a real horn: `horn long`) |
| `sound ships` | `{ hits, grinds, scans, echoes, bells, engines, crowds, dropped, pending, grinding, scanning }`; the same object is `gca.json().features['audio.ships']` |

Scene (listen, ~30 s): `day; ship tanker at sea heading n speed 14; wait 2; telegraph full; wait 6; horn long; wait 8; telegraph crash; wait 12`:
the engine room answers (bell, starting air, chuffs, the turbos), a long blast and its echoes off the shore, then the
crash stop's three bells and the screws thrashing astern. Rams: `ship ram nearest` at a helm (the boom + ring + rivets
when she hits).

#### Slice 4: falling giants & creaks (W04 giants, D03 topples, D02 towers)

**Giants sound as big as they look.** When a giant goes (W04: `giant fell`, a bomb at its base, a domino), its base
gives way with a crack you hear **distance / 343 s after you see it** (wood splinters in an accelerating run before
the trunk lets go, stone fractures and grinds, a giant mushroom rips, steel shears) and the birds around you burst out
of the trees, then the forest falls silent. While it leans, **the trunk groans**: deep stick-slip creaks through its
body resonances, grinding and fibre pops, coming faster, longer and louder as the strain grows. What you hear is the
giant **as it was when that sound left it** (retarded time: a titan 5 km away groans 15 s behind the picture; fly
toward it and you catch up). **The crown roars through the sky** (a band of wind, a deep whoom under it, a leaf storm
for trees), louder with the crown's speed, bending in pitch with its closing speed (Doppler); the crowns of the tallest
titans sweep past ~290 m/s and **crack the air** before they land. **The landing rolls along the trunk**: 3–7 impact
grains from the base to the crown, each heard when the wave from ITS point arrives (stand at the base of a 3 km titan
and the impact runs away from you for 8 s; stand broadside and it all hits at once), a **sub layer** (55 → 24 Hz sweep
and brown rumble, lighter on phones), a long ground-roll camera shake for big ones, and a debris tail (branches
snapping, gravel, a glass shower and car alarms when a titan's canopy town comes down near you). **Seen but not yet
heard**, a far landing hushes the world (the ambience holds its breath until the first grain arrives, ≤ 20 s).
Shatters (crystal colossi, bone giants, icebergs) burst into glass and clatter over their footprint. D03 chimneys and
towers get the same crack, groan and landing (their tip's sonic boom included); D02 city towers groan as they go down.
All automatic. Every sound waits on its own wavefront (c × age ≥ the distance to the camera NOW), so the late arrival
is right even while you fly.

| Command | Effect |
|---|---|
| `sound giant 3000 2500` | a 3000 m giant 2500 m ahead falling sideways across your view (sound only; defaults 3000 m, 2500 m; add a material first: `sound giant stone 900 1500`, `wood` `stone` `concrete` `soft` `metal` …) |
| `sound topple 80 150` | an 80 m chimney / tower toppling 150 m ahead (defaults; material word optional, `concrete` by default) |
| `sound creak wood 120` | a structure groaning for 7 s, 120 m ahead |
| `sound creaks` | `{ falls, cracks, groans, roars, impacts, grains, subs, tails, booms, birds, dropped, live, heard, pending, hush }`; the same object is `gca.json().features['audio.creaks']` (`pending` = sounds still on their way to you, `hush` = the ambience factor now) |

Scene (listen, ~45 s): `day; biome go B16 agl 900; giants 3; giant fell nearest e; wait 40`: the crack a few seconds
after the base bursts, ~30 s of groaning with the crown's roar swelling, the hush as it lands, then the impact rolling
in along the trunk with the ground roll (the sound-driven shake needs audio running; W04's F02 shock rings shake the
camera within ~2.6 km either way, which is what a silent recording shows).

#### Slice 3: sirens & the apocalypse (F06 chaos levels)

**The chaos levels have a sound.** Chaos events bring **emergency sirens racing in from about a kilometre away**
(police wail with yelp bursts, ambulance two-tone, fire engines growling with air-horn blasts); each one **bends in
pitch as it closes and passes** (Doppler from its real closing speed) and pulls up behind the buildings, never seen.
About 20 s after any huge blast within 3 km, a fire engine and a second unit are on their way. At **Mayhem**, far sirens
criss-cross the land and car alarms wake up in the distance. Entering **Apocalypse**: an emergency-alert tone blares
under F06's banner, noise rushes up into a **choir hit** with low brass, timpani and a sub drop, then **air-raid sirens
wind up on far towers one after another**, a growl climbing into a slow wail that swells and dulls as each horn turns.
Leave Apocalypse and they hold a **steady all-clear**, then groan down. Fly on and the towers left behind fade while
the next town's siren winds up ahead. **The silence beat:** a huge / nuke flash more than 400 m away empties the world
of ambience (wind, birds, traffic, sirens) until its wave arrives, then the rumble rolls in. **A nuke's EMP** kills
every electronic siren at the flash (a glitch, then nothing) and the air-raid motors lose power, groan down and spin
back up after the rumble has passed. All automatic.

| Command | Effect |
|---|---|
| `sound siren police 500` | a siren (`police`, `fire`, `ambulance`; random without a kind) racing in from ~1 km toward a point 500 m ahead (default 400); it stops 170 m from you |
| `sound raid on` | air-raid sirens on now, whatever the chaos level; `sound raid off` = the all-clear then the wind-down; `sound raid auto` = follow the chaos level (on at Apocalypse) |
| `sound apocalypse` | the alert tone + the stinger (the hit lands 1.25 s in); `sound alert` / `sound stinger` = one of them |
| `sound emp 2500` | a nuke's EMP 2500 m away (sirens die, air-raid motors restart ~11 s later); add a real flash with `blast nuke ahead 2500` |
| `sound sirens` | `{ level, raid, wailing, live, pending, sirens, responders, attached, towers, stingers, alerts, emps, alarms, dropped }`; the same object is `gca.json().features['audio.sirens']` |

Other lanes: `ctx.audio.cineSirens?.attach('police' | 'fire' | 'ambulance', localPos, { pattern? })` returns a
handle (write `handle.pos` each frame, `handle.pattern = 'wail' | 'yelp' | 'hilo' | 'growl' | 'auto'`, `handle.stop()`,
`handle.alive`); Doppler included, max 1 / 2 / 3 sirens by quality. `CONFIG.features.cinesound.sirens.respond.enabled = false`
switches the unseen responders off.

Scene (listen, ~40 s): `chaos apocalypse; wait 30; chaos wild; wait 12`: the alert and the hit, towers joining in one by
one, sirens racing to every event, then the all-clear.

#### Slice 2: guns

**Guns you can hear.** Every X01 weapon plays through the game's mixer (compressor, reverb, voice cap): baked rifle
and autocannon reports with a slapback off the walls, rocket launches that roar away, the grenade launcher's hollow
"thoonk", the bomb rack's clunk. **Your minigun spins up, BRRRTs at 40 rounds a second and winds down** with a barrel
whir after you let go; **brass casings tinkle on the road** behind a car / on-foot burst. Other shooters are heard
**a beat late** (343 m/s: an AI jet strafing 700 m away is heard 2 s after its tracers), thinned to ~14 shots a second.
Rounds that pass within ~7 m of the camera **crack past it** (supersonic snap) before the shot arrives; rockets tear
past with a whoosh. Hits: metal tinks, concrete chips, dirt thups, water plips, and now and then **a ricochet whines
off**. The laser hums at the muzzle and sizzles where it burns. **Dropped bombs whistle down** along their predicted
fall (the whistle stops on the blast). Lock-on: seeker beeps speed up and rise with the lock, then a steady tone.
Switching / empty / reload / overheat have their own handling sounds. Your own car's engine and wreck-fire loop only
react to YOUR car exploding (no more muted engine when rockets go off around you).

| Command | Effect |
|---|---|
| `sound gunfire 16 300` | 16 rounds of machine-gun fire from 300 m ahead, aimed past the camera: the rounds crack past first, the reports arrive 0.9 s late (defaults 12, 300 m) |
| `sound whistle 5 150` | a bomb whistling down for 5 s onto a point 150 m ahead (no blast: add `blast medium ahead 150` after `wait 5`) |
| `sound ricochet 30` | a round hitting a wall 30 m ahead and whining off it |
| `sound weapons` | `{ shots, streams, hits, ricochets, snaps, passbys, casings, whistles, clicks, dropped, pending, minigun, beam, whistling, tone, takeover }`; the same object is `gca.json().features['audio.weapons']` |

Scene (listen, ~10 s): `car; weapon minigun; trigger 2; wait 3; weapon homing; aim nearest car; trigger alt 1.5; trigger tap; wait 2; aim off`:
spin-up, BRRRT, the barrels winding down, brass tinkling behind you, the seeker beeps racing up to the lock tone.

#### Slice 1: angry traffic

**Traffic you can hear.** A queue stuck behind a wreck honks in a wave that runs back down the jam (R04 flashes the
headlights, F11 plays the horns): every car has its own horn and pitch (compact beeps, sedan two-tones, vans, truck and
bus air horns that swell up to pitch with a hiss), and a jam that keeps honking gets angrier (impatient stutters,
drivers leaning on the horn). Far pileups crunch **a beat after you see them** (sound travels at 343 m/s: 1.5 s late at
500 m): a heavy body thump, crumpling metal, a sprinkle of glass, a debris tail for big ones. The aftermath: sometimes a
wreck's horn stays stuck on (a driver slumped on the wheel) and drones on for seconds before the battery gives out,
and car alarms wake up around the pileup. **Honk at the drivers around you (H) and they honk back**, angrier every time.
All automatic, nothing to unlock.

| Command | Effect |
|---|---|
| `sound honk 8 150` | a horn wave of 8 cars starting 150 m ahead of the camera, running away from you (defaults 6, 120 m) |
| `sound crash 12 400` | a pileup crunch (pileup size 1–200 → heavier) 400 m ahead, plus the chance of a stuck horn / alarm (defaults 8, 350 m) |
| `sound stuck 8 80` | a wreck's horn stuck on for 8 s, 80 m ahead |
| `sound reply` | as if you honked: the traffic within 70 m honks back |
| `sound stats` | `{ horns, crunches, stuck, alarms, replies, dropped, pending, anger, stuckOn }`; the same object is `gca.json().features['audio.traffic']` |

Audio only: **recorded videos are silent** (the recorder mutes the tab), so film the visuals (`pileup setup`, `jam`) and
add sound in editing. The commands need the page to have been clicked / tapped once (browsers start audio on a gesture).

Scene (listen, ~20 s): `car; cars rush; teleport highway; pileup setup; wait 2; gas 8`: the chain reaction ahead
crunches late, the queue behind the wreck honks in waves; press H in the jam and the cars around you answer.

### F12 · Replay 2.0

Every big crash, again, like TV, **for every vehicle, not just planes**. The game always records the last 12 s around
you (your car with its wheels and torn-off panels, the hero / truck / ship / machine you are, and up to 24 moving
things near you: debris, wreck pieces, spawned cars, missiles) plus every big moment (explosions, blasts, meteors,
plane crashes, hard impacts). After a big moment a **🎬 REPLAY** prompt shows for 6 s (Enter · pad X · the button).
The replay is auto-edited around the key moment (the highest-scoring one, F03 scoring): **Chase** (behind you until
0.6 s before the hit) → **Ground** (a lens 1 m above the ground 12–30 m from the impact, looking up; **0.25× slow
motion** from 0.2 s before to 0.8 s after the hit) → **Top** (40–80 m straight down, slow spin, your path of the last 4 s
drawn as a glowing **ghost trail**) → a 1.2 s freeze-frame **title card** (who, top speed, airtime, the moment) → a
0.8 s blend back to your camera. ≈ 11 s. The world is frozen meanwhile; explosions and sounds re-fire, fires and
smoke rewind, panels that came off ride on the car until the moment they did. Planes keep the Classic passes
(`replay` in a plane is unchanged). Instanced far things (traffic far away, crowds) keep their current pose.

**Surprise:** NEXT twice quickly in the Ground shot = **"Again, but closer"**: the impact a third time at **0.1×** from a
lens 4 m away, glass shattering in front of it. `replay closer` does the same.

| Command | Effect |
|---|---|
| `replay` | play the newest story: the auto edit (car, hero, chaos…) or the Classic plane replay |
| `replay next` · `replay restart` · `replay stop` | next angle (auto → side → orbit → witness) · from the start · stop (old syntax kept) |
| `replay closer` | in the ground shot: the impact again at 0.1× from 4 m |
| `replay angle auto\|chase\|ground\|top\|side\|orbit\|witness` | play / switch to one angle for the whole clip (`classic` = planes only) |
| `replay quick` | the 4 s quick replay (ground on the hit, then top), what the director's auto mode plays |
| `replay auto on\|off\|director` | Auto replay setting (saved): `on` = a full replay ~2 s after every big crash of yours (score ≥ 1.1, 20 s cooldown) · `director` (default) = only with `director auto` (a 4 s quick replay after each director shot) · `off` |
| `replay save` | copy the clip into a session slot (3, phones 2; the oldest goes) |
| `replay saved` · `replay saved N` | how many are saved · play saved clip N (1 = oldest) |
| `replay export` | **live play only** (not with film.mjs: the recorder films frames itself): plays the clip once while the canvas records a WebM (VP9/VP8, 6 Mbps, no title card), then the share sheet (phones, after a tap on SHARE) or a download. Takes about as long as the clip. |

Keys in a replay: C / pad CAM / NEXT next angle · Space / Esc / pad X skip · S / pad D-pad ← save · E / pad D-pad → export
· phone: NEXT · SAVE · EXPORT buttons, a tap anywhere skips. God menu: World → Camera → "Replay the last big
moment", "Auto replay", "Play saved replay 1".

State: `gca.json().features.replay2 = { canReplay, active, mode: 'auto'|'classic'|null, shot: 'CHASE'|'GROUND'|'TOP'|
'SIDE'|'ORBIT'|'WITNESS'|'CLOSER'|'TITLE', angle, speed (0.25 in the slow-mo), keyMoment: { kind, t } (while playing: t =
seconds into the clip; else the last moment's { kind, score }), saved, auto, prompt, export: { state, bytes } | null }`.

Filmable scene ("Mega jump, again like TV", ~25 s): `director off; replay auto off; car; teleport jump; turbo 3; gas 5;
wait 7; replay; wait 13`. With a tanker at the landing: `car; teleport jump; spawn truck.tanker ahead 120; turbo 3; gas 5;
wait 7; replay; wait 13`. Crash-anything version: `car; gas 3; wait 2; explode; wait 2; replay; wait 12`.

### F15 · Aero effects: contrails & sonic booms

**Aero effects.** Contrails above ~2.2 km, wingtip vortices in humid high-g pulls, vapour cones near Mach 1, sonic
booms with a ground carpet that shatters windows and knocks people over on low passes. `boompass 45 1.3`,
`smoke rainbow`, `aero status`.

- **Contrails**: every engine of your plane draws a long white line above ~2.2 km (900 m in snow / tundra or while
  it snows) with ≥ 30 % thrust; real sky-traffic planes above 1.6 km draw two. They hang for **90 s**, widening from
  0.6 m to 40 m, drifting with the wind, lit by the sun: **pink / orange at sunset**, dark at night. A jumbo = 4 lines.
  Trails of a reset / swapped plane keep fading on their own (`contrails clear` removes them).
- **Wingtip vortices**: pull > 2.5 g (or AoA > 10°) in humid air (rain, wet roads, fog, heavy cloud) → two thin white
  spirals off the wing tips (1.5 s); any pull over 5.5 g makes them even in dry air. Off on Low quality.
- **Vapour cone**: Mach 0.88–1.03 (humid air from 0.85; > 5 g above Mach 0.7 in humid air) → a flickering white
  shroud around the fuselage at the wing. A full-throttle jumbo in humid air shows a faint one.
- **Sonic boom**: crossing Mach 1 → a shimmer ring snaps off the plane (+ F02's condensation shell) and the double
  crack (F11). While supersonic the **boom carpet** follows h·cot μ behind on the ground: every 0.25 s a row of 8
  points (roof or ground) gets overpressure p = (60 / max(h, 30))^0.75 · (M − 1)^0.125. p ≥ 0.15: dust jumps off the
  roofs, car alarms, people startled · p ≥ 0.3: windows shatter in a running line (glass + D01 impacts) · p ≥ 0.6
  (≈ below 60 m at Mach 1.2+): whole glass facades blow out and people are knocked flat. When the carpet passes over
  a camera near the ground you hear the crack right there. The hero (Kestrel) at Mach 1+ and titan-tree tips get the
  same treatment.
- **Air-show smoke**: white / red / blue / rainbow smoke from your plane's engines at any altitude (20 s trails).
- Afterburner shock diamonds glow in the jets' flames (P01).

| Command | Effect |
|---|---|
| `boompass 45 1.3` | a Wraith jet comes at the camera from 3 km out, 45 m above the ground, breaking Mach 1 on the way (vapour cone + ring), and passes overhead at Mach 1.3 ~7 s later. `boompass [agl 25..500] [mach 1.05..2]` |
| `smoke rainbow` · `smoke red` · `smoke off` | air-show smoke from your plane (god menu World → Air → Smoke trails) |
| `contrails on` · `contrails auto` · `contrails off` · `contrails clear` | always (any plane above 150 m) · altitude rule · never · remove the trails in the sky (god menu World → Air → Contrails) |
| `aero status` | `{mach, vapour, contrails, booms, carpetHits, carpetRows, gLoad, humid, smoke, mode}` (also `gca.json().features.aero`) |
| `aero boom` | a sonic boom at your plane / the camera (ring + carpet row below) |

**Filmable scene · the glass wave**: `teleport downtown ground; walk; boompass 45 1.3; cam director; wait 15` — the jet
streaks in low, the windows of the street burst in a line behind it, alarms start, people drop.
Sunset lines: `sunset; weather clear; fly jumbo agl 3000; wait 30` (fly level, throttle up; a second camera angle
shows four pink lines). At 400 m (`boompass 400 1.3`) the street only gets dust and alarms.

### G01 · God menu

One button and the whole game is yours. **Everything is unlocked from the first second**: no progression, no
"discover first". Tab (PC), View tap (gamepad) or ☰ top-left (phone) drops the world into slow motion (15 %), dims
it and slides in eight tabs: **Teleport, Become, Spawn, Weapons, World, Time & Weather, Chaos, Codex**. Every card is
big, colourful and does its thing in one tap; the menu closes so you see it happen. Each tab has a Recent row (last 8)
and a ★ Favourites row (saved), then the groups in a stable order (group, then name). The detail strip (desktop: right
side, phone: bottom bar) shows the options of the selected card (Teleport: arrival height Auto · Ground · 500 m · 3 km
· 10 km; Become: Here · 500 m · 3 km · 10 km; Spawn (G04, a chip bar on top of the tab): ×1 · ×5 · ×10 · ×25, Auto ·
Line · Grid · Ring · Scatter, In front · Crosshair · Map · Sky, Still · Moving · ▶ At me) and **the
exact gca command the card runs**, in mono, for filming. Search runs across all tabs at once ("jumbo" lists Become,
Spawn and Codex matches together). The Codex tab is G11's manual (F1 opens it directly): a list of pages, the page
beside it, NEW badges and SURPRISE TOUR first (see G11). Empty tabs say "Coming soon" with the feature IDs that will fill them. Weapons / World / Time & Weather
/ Chaos list every lane's `registerGodItem` buttons, toggles, sliders and choices.
**Hold-to-confirm** buttons (a `HOLD 2s` badge, e.g. Chaos → ☢ APOCALYPSE): press and hold the card or its detail
button (mouse, touch, Enter / Space, pad A) until the red ring around the icon fills; the card trembles harder, the
phone / pad pulses four times, then it fires. Let go early = nothing happens (a quick tap just says "hold"). The gca
command of the card (`apocalypse start …`) runs at once, with no hold: film the ring from the menu, the event from the command.

**Chaos tab** (with F06): a live banner on top names the chaos level and says when the next event comes ("Next event
in 12 s", counted after you close the menu: the director pauses behind it), what is running ("2 running: Meteor, Gas
main explosion") and the rate. The Chaos director section leads: Chaos level (Calm → Apocalypse), **How often** (0–3 ×
the event rate, = `chaos rate 2`, also more ambient lightning), Everything at once, Stop the chaos, News ticker. Then
**Trigger now**: one card per chaos event, climbing Lively → Wild → Mayhem → Apocalypse with a level badge and colour
(faded = nothing for it to work with here; it still tries and says why). The Chaos tab button shows the level
("Wild") while chaos is on.

**SURPRISE ME** (the big coral card, first in every tab): one tap picks a place, a machine and a burst of things to
crash into that fit together (a jet 3 km above an uncanny biome with a dozen propane spheres ahead and a meteor on its
way; a truck in a fantasy biome facing a wall of cars; you on foot while cars rain down). Each surprise is a seed and
a printed gca script: `surprise 42` brings that exact one back.

Controls: PC: Tab opens / closes (Esc closes too) · type to search (the box has focus) · ↓ / arrows / WASD move ·
Enter go · Q / E or 1–8 switch tabs · F star a favourite · Backspace back · R closes and resets · N closes and opens
the map. Gamepad: View tap opens / closes · D-pad / left stick move · A go · B back · LB / RB tabs · Y star · right
stick scrolls · Menu closes. Phone: ☰ top-left · full-screen sheet · tabs scroll sideways · two rows of big tiles per
group that swipe sideways · tap = do it · long-press = select (options + command) · ✕ or tap outside to close. The
pause menu has a God menu button. While the menu is open gameplay input is blocked (holding W does nothing) and the
world crawls; World → God menu has "Freeze the world while this menu is open" and "Stay open after an action".

| Command | Effect |
|---|---|
| `god open` · `god open become` | open the menu (on a tab: `teleport become spawn weapons world time chaos codex`; starts playing / resumes first) |
| `god close` | close it (time back to 1 within 0.2 s) |
| `god search jumbo` | open on the search results; prints the matches per tab |
| `god` | state: open / closed, tab, time scale, cards per tab |
| `god freeze on` · `god stay on` | world frozen (not 15 %) while open · stay open after an action |
| `surprise` · `surprise 42` | SURPRISE ME: prints the seed, the title and the script it runs (same seed = same script) |

`gca.json().features.god` = `{ open, tab, search, timeScale, stayOpen, freeze, favourites }` (`timeScale` 0.15 while
open, 1 after closing).

What the cards run (all plain gca commands you can also send yourself): Teleport `map go <place id> [ground | 500 |
3000 | 10000]`, Become `become <id> [agl N]`, Spawn `spawn <id> [xN] [line|grid|ring|scatter] [crosshair | map | sky]
[moving [toward]]` (G04), Codex `try <id>`.

Filmable scene (the menu itself, then the jump it promises):
`rec off; god open become; wait 1.5; god close; become plane.jumbo agl 3000; wait 6`
(the world crawls at 15 % behind the menu, so `wait 1.5` is about 10 s of real time with it open). Surprise reel:
`surprise 7; wait 12; surprise 42; wait 12`.

### G02-b · Invincible car (the shield)

**Invincible car.** For a few seconds (or until you switch it off) the player car / truck takes no damage: big blast
waves (no burst windows, no roof dent, no popped tyres), crash landings (no dent, it never explodes), contact dents,
glass and bumpers, and tyre bursts from anything but an explicit command. A faint cyan hex bubble rises from the ground
around the car when it comes up, ripples out from wherever a hit bounces off (a cold flash, glints skating off the
shell, a glassy ping) and flickers for half a second before it drops. Hits still push the car, crunch and spark; X / 💥
and scripted kills still blow it up. A ☄ meteor arrival (`teleport … alt meteor`) gives you 2 s of it as you climb out
of the crater.

Commands (`gca.do("…")`):
- `invincible [seconds]` — up for that long (default 10 s; again while up = extends it, the longer one wins).
- `invincible on` / `invincible off` — up until switched off (1 h of game time) / drop it now.
- `invincible status` — `{invincible: seconds left, active, exploded}`; also `gca.json().features["vehicle.invincible"]` = `{left}`.
- God menu: Chaos → Vehicles → **Invincible car** (toggle).
- `wreck tyre …` still bursts tyres while invincible (it is an explicit command).

Scenes:
- A huge blast breaks on the shield (~8 s): `car; day; teleport downtown; cam chase; invincible 20; wait 1; blast huge ahead 90; wait 5`.
- A mega jump that lands with a ripple instead of a fireball (~10 s): `car; invincible 30; teleport jump; turbo 3; gas 5; wait 8`.

### G02 · Teleport anywhere

Jump to any place of the endless world in whatever you are, on the ground or 500 m / 3 km / 10 km up, or **☄ as a
meteor**, and arrive already moving. **Every place is listed and works from the first second**, discovered or not.
A one-second **warp** (a hyperspace tunnel with the destination's name, distance and ring) covers the jump while the
world streams in, then a white flash and a film-style **location caption** ("STONE ARCH · ring 2 · uncanny · 3 km
up"). **Teleport takes 1–3 s** (the warp holds until the destination renders smoothly). Inside one script, `wait N`
after a teleport counts from the arrival (`teleport highway; wait 2; blast huge ahead 700` = 2 s after you land);
between separate calls, wait until `gca.json().features.teleport.busy` is false (or `wait 3`). A meteor ride adds ~7 s.

How you arrive:
- **Ground**: a car / truck rolls in at **60 km/h on the nearest road** (city streets, highways, country roads; on the
  deck of a bridge place), on foot you stand there, a plane flies over it 150 m up at cruise.
- **500 m / 3 km / 10 km**: planes (and jets) arrive **level at cruise, 2 km back from the place, facing it** (the
  wonder fills the windscreen); a car or truck is **dropped** there with the speed it had (crash-first: it falls);
  on foot you skydive; the hero hovers.
- **☄ Meteor**: you ride an F04 re-entry fireball from 3 km on a 50° dive (the camera on its back, sonic boom, trail),
  it slams into the place (F01 blast, crater, everything within 40 m knocked flat, bullet time), and you stand in
  the crater, untouched: no dent, no burst tyre, 2 s of invincibility (a plane bursts out of the smoke 150 m up).
- **As on foot**: you step out at the destination (your car stays where you left it: `become car` brings it).

Places (`places` lists them with ids): **Cities** (`city.downtown city.beach city.park city.garage city.concert`),
**Airports** (`city.airport`, `airport-<id>`, `airport-<id>-rwy`), **Biomes** by ring 0–4 (`biome.<key>`, `ring.1`–
`ring.4` just past each ring border), **Wonders** (`wonder-<key>` ids, or `wonder.stone-arch` / `wonder.pyramid` = the nearest of that kind), **Islands**, **Towers**
(`tower.<id>`), **Sites** (air-defence turrets `site.<id>`, the lighthouse / pier / summit, seas `sea.<id>`),
**Roads** (`road.<id>` highway places, `bridge-halcyon`, `city.jump`, `city.highway`). The old map ids still work
(`teleport beach`, `teleport highway`, `teleport jump`), from a car, a plane or on foot.

| Command | Effect |
|---|---|
| `teleport <id or name>` | go there at the place's own height (biomes / seas: 500 m, the rest: the ground). `teleport city.downtown` · `teleport beach` · `teleport violet` (a name or biome key) |
| `teleport <id> alt ground\|500\|3000\|10000\|meteor` | the arrival height (`3k`, `agl 750` work too). `teleport city.downtown alt meteor` · `teleport biome.neon alt 3000` |
| `… foot` · `… speed 40` · `… heading 90` | arrive on foot · at that speed (m/s) · facing that heading (0 = north; an explicit heading also skips the 2 km run-up) |
| `… as plane.jumbo` · `… exact` · `… y 42` | become any playable behind the warp (`become` ids) · land exactly on the point (no road search, no run-up) · stand on that surface height (a deck / roof). Bookmarks use all three: `teleport at 1200 -3400 alt 600 heading 90 speed 110 as plane.jumbo exact` |
| `teleport at X Z [alt …]` | ABSOLUTE coordinates (x east, z south): `teleport at 12000 -40000 alt 500`; the old `agl N heading H speed S` options still work |
| `teleport biome <key or name> [alt …]` | the nearest site of that biome (W03 search): `teleport biome violet alt 500` · `teleport biome neon` (keys: `places biomes`) |
| `teleport random [ring N] [alt …]` | a random place (of that ring): `teleport random ring 3 alt 3000` |
| `places [cities\|airports\|biomes\|wonders\|islands\|towers\|sites\|roads]` | every place with its id and distance (`places biomes` = all 27 + the ring borders) |

In the game: **Tab → Teleport** (pad View → LB/RB, phone ☰): the chips on top pick the arrival (Auto · Ground · 500 m
· 3 km · 10 km · ☄ Meteor; pad LT/RT) and **As** (me / on foot), then one click / tap / A on a place goes. Typing
coordinates in the search ("12000 -40000") offers **Go to X Z** (Enter goes); **Pick on map** opens the map to click
any point; **Random place**. Map teleports (place cards, the pin, map actions) use the same warp and arrivals.

`gca.json().features.teleport` = `{ busy, phase, to, count, last: { id, name, ax, az, alt, kind, ms } }` (`ms` =
request → control). Event for features: `teleport.arrived`.

Filmable scenes:
- **The arch fills the windscreen** (~8 s): `become plane.jumbo; teleport wonder.stone-arch alt 3000; wait 8` (the
  nearest stone arch; `wonder.<kind | key | name>` works for every wonder: the jumbo arrives 2 km out, level, facing it).
- **Meteor arrival** (~9 s): `sunset; teleport city.downtown alt meteor; wait 8` (ride the fireball down, the crater,
  then drive out of it).
- **Drop in** (~10 s): `day; car; teleport biome violet alt 500; wait 9` (the car falls 500 m into the violet
  forest: crash-first).

### G03 · Become anything

Swap into anything registered right where you are, at the same speed, heading and height: cars, trucks, the walker,
planes, the three jets (helicopters, ships and the hero join when their lanes register them). Driving at 140 km/h →
`become plane.jumbo agl 3000` = a jumbo 3 km up, same heading. Falling off a cliff → `become foot` = a skydive.
The thing you leave does not vanish: a plane flies on empty and crashes on its own, a car keeps its momentum.

**Command:** `become <id|name> [agl M | 500m | 3km] [speed V [kmh]] [keep|drop]`. Names resolve loosely: `jumbo`,
`viper`, `jet.viper` (= `plane.viper`), `taxi` (= `fleet.taxi`), `coupe` (= `car.coupe`), `tanker` (= `trucks.tanker`).
`become back` = what you were just before, right here. `become` alone or `playables [group]` lists everything by group (flying ones with their start height and cruise; YOU
marks what you are). `gca.json().control = { playable, mode }`; `gca.json().features.become.current` also names
`car.<model>`.

| From → into | What happens (applied before the new one takes control) |
|---|---|
| ground → anything that flies | lifted to max(your height, its minimum: planes 300 m, jets 200 m, helicopters 30 m), at max(your speed, its cruise) along your heading, level |
| air → air | same sky: your height, your speed (at least its cruise, at most 1.8× it) |
| air (> 30 m) → car / truck | same position and velocity: it falls with your momentum and crashes |
| air (> 30 m) → `foot` | skydive (walker `fall` mode) |
| anything → hero / flying character | hovers where you were, with 0.3 × your speed |
| `agl M` (altitude chip) | that height above the ground first ("drop from there" for cars) |
| into what you already are | nothing happens (toast) unless you add `agl`, or it crashed (= a fresh one) |

**Leave-behind** (`keep` = always, `drop` = never; `ghost on|off` switches it for the session): a plane you leave
moving > 20 m/s or > 50 m up flies on with nobody at the controls and spirals into the ground (see below). A car you
leave at speed (or > 50 m up) **for another car / truck** is replaced by its V01 fleet twin (same spin and velocity, your
paint) one gap behind the new car: it rolls on empty, crashes, then parks. A car you leave for anything else (a jet,
on foot) is your real car: it keeps its momentum by itself. A car you leave more than 6 m up gets a **👁 WATCH IT**
offer: the director follows it to its landing (`ghost car`).

**Wreck stays:** Become a car / truck while your car is an exploded wreck (right after the blast, or later from foot
or a plane while the wreck still lies there) and the wreck does NOT turn into the new car: a V01 burnt-out twin takes
its exact place, spin and velocity (charred, glass out, crumpled, hood gone, tyres flat; no second blast), keeps
burning for ~12 s, then smoulders (embers + a thinning smoke column, ~40 s). The fresh car stands on a free spot
beside it (a lane to its right, else left / ahead / behind: checked against walls, props, cars and people; on decks and
bridges too), same heading, standing still (`speed V` still works). A wreck falling from more than 30 m up: the new
car falls a car width beside it with the same momentum. `drop` = the old behaviour (the wreck becomes the new car);
`become` reports `your burnt-out <name> stays where it lies`. Wrecks count toward the spawn cap (`despawn all` clears
them, `fleet repair` restores them like new), blasts still push them, so explode → become → explode builds a row of
burnt-out cars.

**Swap moment:** a light burst and a pastel shimmer shell where you were, a whoomp + chime, a 10° FOV punch and the
camera eases from the old view to the new one over 0.6 s (a jumbo 3 km up = the camera sweeps up into the sky).

**Garage models:** `car.coupe`, `car.muscle`, `car.hatch`, `car.suv` = the four garage cars, stock parts, your paint;
`become car` gives your own garage build back. Reset (R) after a swap respawns what you are now.

**Quick list:** `Y` (pad View + Y, phone long-press ☰) opens 8 tiles over a bullet-time world (0.2× while it is
open): your ★ combos, the god menu's ★ Become cards, your recent swaps with the height you used, then a starter set.
Height chips Here · 500 m · 3 km · 10 km on top (Q/E, pad LB/RB). 1–8 / click / tap / pad A = become; F, right-click,
long-press or pad X ★ pins the tile as a combo ("Jumbo @ 3 km"); Y / Esc / pad B close; Tab = the god menu's Become
tab. Commands: `become quick [open|close|phone|list]`, `become pin <id> [agl M]`, `become unpin <id> [agl M]`,
`become recent`. The full list: god menu (Tab) → Become (cards show top speed and a ✈ "flies" badge; ★ a card and it
leads the quick list).

#### Ghost planes (leave-behind for planes)

Become anything else while you fly (`foot` = you skydive, a car falls, a jet), or `board` another sky plane, and your
old plane stays in the sky with nobody at the controls (a P04 sky plane named "… · nobody at the controls"): within a
few seconds its nose drops, one wing goes down, it winds into a steepening spiral dive (≈ 12° → 50° over 16 s, speed
building up to 1.7× cruise) and ploughs into whatever is below: a real breakup, fire, debris, the crash ring on the
map. It is the REAL airframe with all its damage: torn wing tips, lost engines, charring, broken joints, burning
engines and their fires stay on it. A crippled one flies like it: a torn wing or dead engines on one side roll it into
that side, harder and further (up to ~75° of bank, a tight corkscrew), and a badly hurt one noses over sooner and
dives steeper. A plane → plane swap (`become plane.viper` in a jumbo) parks the old one off your left wing, a little
back and down: it peels away and spirals off beside you. At most 3 at once (a 4th sends the oldest straight down);
one still flying after 150 s falls.

The map (N) shows where it will hit: a glowing ✈️ mark with a countdown label (`👻 12 s`). **WATCH IT:** right after
you leave it (9 s), and again when its impact is < 14 s away, a 👁 WATCH IT button shows (bottom centre; keyboard O /
pad DIRECTOR run it while it shows; phone: tap). The director follows the plane down: flyby passes, a lens waiting
where it will hit, the impact in slow motion, then a wide or an orbit. Works with the director off. C / any camera
drag hands the camera back.

| Command | Effect |
|---|---|
| `ghost` (alias `leavebehind`) | your planes in the sky: id, altitude, speed, dive and bank angles, damage (hurt %), impact countdown |
| `ghost watch [#id]` | WATCH IT: the director follows your newest (or that) plane down to the crash |
| `ghost car` | WATCH IT for the car you left mid-air (to its landing) |
| `ghost drop [#id]` | it falls now (hit: no more flying, gravity) |
| `ghost on` / `ghost off` | leave-behind on (default) / off (a plane you leave goes back to its stand, a car is reused) |

`gca.json().features.become` = `{ current, swaps, lastRule, lastFrom, quickOpen, twins, wrecks, leaveBehind, made, ghosts: [{ id,
type, alt, speedKmh, dive, bank, hurt, impactIn, falling, down }] }` (`lastRule`: ground · lift · air · hover · fall ·
skydive · drop; `wrecks` = burnt-out wrecks left this session). Event `become.swapped {from, to, rule, agl}`.

**Filmable scenes:**
- Car into the sky: `become car.coupe; gas 4; wait 3; become plane.viper; wait 6` (at speed on the road → a Viper
  200 m up at cruise, the camera sweeps up; your coupe skids on below).
- Car from the sky: `become plane.airliner agl 400; wait 2; become car.muscle; wait 6` (a muscle car falls 400 m at
  airliner speed while the empty airliner spirals away).
- Ghost projectile: `become plane.jumbo agl 3000; wait 4; become foot keep; wait 1; ghost watch; wait 30` (you
  skydive while the empty jumbo noses over and spirals into the ground, filmed by the director).
- Swap at speed: `become fleet.taxi; gas 5; wait 3; become fleet.bus; wait 4` (your old taxi rolls on behind the bus).
- Wreck row: `become car.muscle; gas 3; wait 2; explode; wait 2.5; become car.coupe; wait 1.5; explode; wait 2.5;
  become car.suv; wait 1.5; explode; wait 2.5; become car.hatch; wait 4` (each fresh car appears beside the burning
  shell of the last; the blasts shove the wrecks: a smoking row of burnt-out cars, the hatchback drives off past them).
- Crippled corkscrew: `become plane.jumbo agl 2500; wait 2; engine 1; wait 1; engine 2; wait 2; become foot; wait 1;
  ghost watch; wait 30`.
- The quick list on screen: `become quick open; wait 1` (screenshot), `become quick close`.

### G04 · Spawn anything

Drop anything registered (cars, trucks, sky planes, people, explosives, meteors, lightning… and the G04 toys below)
**in front of you, on the crosshair, on a map point, at absolute coordinates or out of the sky**; one, five, ten or
twenty-five at a time (any count up to the cap), **in a line, a grid, a ring or scattered**, standing still or
**already driving at you (ONCOMING)**. Everything spawned is physical and destructible (each owner registers real
objects; D01 damage). Reset (R) never clears spawned things: `despawn all` does (send it between takes).

God menu: Tab → **Spawn**: a chip bar on top (count ×1 · ×5 · ×10 · ×25, shape, where, motion), then tap a card; a
"Spawned" group has **↻ Again** and **Clear spawned**; the banner shows `alive / cap`. **U** (pad View + X, phone
↻ AGAIN chip for 20 s after a spawn) repeats the last spawn at the screen centre.

| Command | Effect |
|---|---|
| `spawn <id or name> [xN]` | `spawn god.crate-stack`, `spawn car x10`, `spawn truck.tanker x25 ring`, `spawn fuel tanker x5` (ids, kind words like car / truck / tanker / plane / crate / crowd, or names) |
| `… line \| grid \| ring \| scatter` | formation (default: grid, scatter for sky). Line = along your heading (a wall across it when ONCOMING); grid = √n columns; **ring = around YOU** (in front, no distance) or around the target; scatter = seeded, 30 m+ disc. Spacing = footprint × 2.2 |
| `… ahead M` | in front (default 25–60 m by size; the formation never lands on you) |
| `… crosshair` | where the screen centre points (ray 2 km, terrain-marched beyond the streamed colliders; 40 m ahead when you aim at the sky) |
| `… at X Z` | ABSOLUTE coordinates (G14 bookmark lines use it) |
| `… map` | opens the map in pick mode: tap a spot (Esc cancels); the video maker should use `at X Z` |
| `… sky [H]` | rains them from **80–160 m** above the target (random spin, a glowing **INCOMING ring** under each one + a falling whistle); `sky 300` = a 300–600 m drop. Sky planes come in at your height when you fly |
| `… moving` | they start at 100 km/h along the heading (cars keep driving) |
| `… moving toward` (or `toward`) | **ONCOMING**: 150 m ahead (planes 900 m), facing you, at 100 km/h: a wall of cars, a grid of trucks, crates sliding at you; with `ring` everything closes in on you from all sides |
| `… speed V [kmh]` · `yaw D` · `seed S` · `quiet` | speed (m/s or km/h), facing (deg, 0 = +Z), scatter seed, no toast |
| `spawn again` | the last spawn again at the crosshair (= U) |
| `spawnables [group]` | every id by group |
| `spawned` | what is alive (newest first, distance, absolute position), the cap and the active physics bodies |
| `despawn all \| N \| <id>` | clear everything / the N newest / every one of an id |

**Cap**: at most 32 spawned things alive on desktop medium (16 low, 80 high; phones × 0.75): a spawn that would pass
it removes the oldest first (toast "Made room…"). A spawn whose bodies would push the active physics bodies past the
budget is **trimmed** (toast "Trimmed to 12 to stay smooth"); the report line says it too. Heavy batches stream in
over a few frames ("spawning 25× …, the rest over the next frames").

G04 toys (ids under `god.*`):
- `god.crate`, `god.crate-stack` (a 10 m pyramid wall of 15), real boxes in one instanced draw: hard hits **splinter**
  them into planks (a car at 100 km/h shatters a few and sends the rest flying; a sky drop lands as a shower of
  splinters).
- `god.crate-tnt` / `god.tnt-stack`: red TNT crates that **go off on a hard knock** and chain into each other (D01).
- `god.dumb-car.coupe|muscle|hatch|suv`: driverless cars on one box body: they dent where hit, the glass cracks then
  shatters, at 0 hp they blow up and burn as charred wrecks.
- `god.ramp` (14 m kicker) and `god.ramp.mega` (36 m launch ramp), low lip toward you; blast one and it goes in planks.
- `god.crowd` (25), `god.crowd.small` (10), `god.crowd.big` (40): a crowd standing around.

`gca.json().features.spawn` = `{ alive, cap, logged, crates, tnt, broken, dumbCars, ramps, markers, queued, trims,
evictions, last, againS }`. Events: `spawn.spawned {id, count, position, sky, batch}`, `spawn.cleared {count}`.

Filmable scenes:
- Crate wall: `despawn all; spawn god.crate-stack ahead 45; spawn god.ramp ahead 20; gas 5`
- ONCOMING: `despawn all; spawn car x10 line moving toward; wait 5`
- Ring of fire: `teleport biome salt-flats; spawn truck.tanker x25 ring; wait 1; explode`
- Crate rain: `spawn god.crate x25 sky; wait 5` · TNT chain: `spawn god.tnt-stack ahead 40; wait 1; gas 4`

### G05 · Crowd brush

**Paint people onto the world.** Lines, blocks, circles, sprays and **words spelled in people** (a 5 × 7 block font
that reads from the air), up to 500 per stroke and 2000 at once (phones 600: the oldest strokes fade out). Give them
something to do: **stand, cheer, dance, film** (phones up, screens glow at night), **march** in step (a column walks
1.3 m/s along its facing, there and back), **panic** (everyone runs in loops around the stroke, forever) or stand as
**dominoes** (one push and the whole row goes down in sequence with a rising clack, the first seconds in slow motion).
Calm people are pure GPU instances (no CPU cost). Anything that hits them turns them into real ragdolls: your car,
any fast vehicle or wreck piece, planes, explosions, shock waves, lightning, the hero's punches and beams, and other
flying bodies (the C03 domino rule). **A painted crowd sees you coming**: 3 s before impact the heads turn to you, at
about 1 s the people in your path with good reflexes run sideways; they stop and film what happened. Knocked people
lie for ~14 s, then get up where they fell and film. **Reset (R) keeps painted crowds** (they are content);
`crowd clear` removes them.

Brush (PC): Tab → **Spawn → Crowd brush**, or `crowd brush`. Left drag paints · 1 line · 2 block · 3 circle · 4 spray ·
5 text (type the word in the bar) · wheel = size (spacing / density / rows / radius / letter cell) · Ctrl+wheel or
+/− = people per stroke · B behaviour · L look · V facing (auto / you / along / random / in / out) · Ctrl+Z / Ctrl+Y undo / redo · right drag orbit · Shift+wheel zoom ·
WASD pan · P poke the dominoes · Esc / Enter done. Pad: right stick cursor, left stick pan, RB or A hold = paint, LB
next shape, D-pad ↓ behaviour / ↑ look / ←→ size, LT undo, RT redo, X poke, B or View done. Phone: one finger
paints, two fingers pan / pinch / twist, bottom sheet = shapes · people · behaviours · looks · UNDO · DONE. Looks:
random · me (everyone dressed like you) · teams (two colours alternate) · uniform. The world keeps running while you
paint (time holds at 5 % only while you fly or drive fast).

Coordinates are **absolute** `X Z` (like `target`), or `here` (you) / `ahead N` (N m in front of you).

| Command | Effect |
|---|---|
| `crowd block X Z <w> <d> <n> [behaviour] [yaw D \| heading D]` | a neat grid of n people in a w × d m block (default facing: toward the camera; march = away from it, along the block) |
| `crowd line X1 Z1 X2 Z2 <n> [behaviour]` | n people along the line (they face its side; march / domino face along it) |
| `crowd circle X Z <r> <n> [behaviour] [ring \| fill \| rows N] [in \| out]` | a ring (1–3 rows) or a filled disc; default facing in (spectators). `march` = a parade going round |
| `crowd spray X Z <r> <n> [behaviour]` | a random mob in radius r |
| `crowd text "WORD" X Z [cell M] [heading D] [behaviour]` | the word in people, ≤ 12 letters (A–Z 0–9 ! ? . , - + ' : and `<3` = ♥), cell 1.2–4 m (bigger cells = more people per cell, up to 500). The letters read from the camera, or from the compass `heading` you give (heading 0 = read by someone looking north) |
| `crowd here <n> <behaviour> [block \| circle \| line]` | a block (or ring / a line across your view) right in front of you, facing you |
| `crowd poke` · `crowd poke last` | push the first (last) standing domino of your newest domino row |
| `crowd undo` · `crowd redo` · `crowd restore` | undo / redo the last stroke · everyone back in place (dominoes stand up, marchers restart) |
| `crowd wave` | the stadium wave on every painted crowd within 3 km: arms go up in a front sweeping along each crowd's long side, there and back, with a roar (`people wave` does it too, with the concert / stadiums) |
| `crowd film [X Z\|here\|ahead N]` | painted people turn and film the point (default: YOU) for 6–12 s, phones glowing, then go back to what they were doing |
| `crowd cheer` · `crowd panic [X Z\|here]` | painted crowds cheer / clap / bounce for 5 s · a panic wave rolls out from the point (9 m/s): they run, then turn and film it |
| `crowd clear` · `crowd count` | remove every painted person · `{painted, standing, down, strokes, cap}` |
| `crowd brush [open] [shape] [n] [behaviour] [look] [at X Z \| ahead N]` · `crowd brush close` | open / close the brush (with presets: `crowd brush open text`, `crowd brush open block 300 cheer ahead 150`) |
| `crowd slowmo on \| off` | the domino slow-mo (default on) |
| `target painted` · `target word` · `target dominoes` · `target column` | your newest painted stroke (of that kind) is a target: `fly jumbo target word in 14` |

Behaviours: `stand` `cheer` `dance` `film` `march` `panic` `domino`. Looks: `random` `me` `teams` `uniform`. Facing:
`face you|along|random|in|out` (any word after the numbers, in any order). `gca.json().features.crowdbrush` = painted / standing / down / strokes / draws.
Bookmarks (G14) keep painted crowds exactly.

**Filmable scenes**

| Name | Scene | Length | What you get |
|---|---|---|---|
| Jumbo into a word | `day; crowd text "CRASH" 0 -600 cell 3 heading 0; fly jumbo target word from s in 14` | 20 s | the word of people reads from the plane's approach, heads turn up as it comes, the front rows run, the jumbo ploughs through the letters |
| Domino row | `crowd here 200 domino line; wait 2; crowd poke` | 12 s | a row of 200 across your view, the push, a clack that speeds up, the first seconds in slow motion |
| Painted stadium wave | `crowd block ahead 60 60 20 400 stand; wait 3; crowd wave` | 12 s | 400 painted people, a wave of raised arms sweeping across and back, the crowd roar |
| Marching column vs truck | `become fleet.semi; crowd here 400 march; wait 6; gas 10` | 20 s | a column marching away in step, then the truck catches up and ploughs through it |
| Panic ring | `crowd here 150 panic circle; wait 4; explode` | 12 s | a ring of people running in circles, then the blast throws the inner ones and the rest scatter and film |

Alias: `crowdbrush` = `crowd`.

### G06 · World editor

**Build any crash scene, play it, rewind, play again.** A build mode with a free-fly camera: the HUD folds away, a soft
grid follows the cursor, a palette lists **everything the game can spawn** (cars, trucks, machines, jets, ships,
people, animals, barrels, TNT, structures, ramps, meteors, airstrikes…). Place, move, rotate, duplicate and delete
with gizmos, grid snap (1 · 5 · 0.5 m · off) and undo (200 steps). In BUILD everything placed is **frozen** exactly
where you put it (stacks don't settle, cars don't roll). **▶ PLAY** drops you in as the start playable (your car by
default, or a jet / the hero / on foot) at the 🚩 start marker (or under the camera) and everything goes **live**:
physical, destructible (D01), AI on; one-shot effects (meteors, blasts, lightning, strikes) fire on PLAY (+`delay`).
**⏸ BUILD** (`` ` `` from anywhere, or `build`) despawns every live thing and respawns the snapshot in under a second,
the camera exactly where you left it, your car repaired at the start, and **the last run as a glowing ghost trail** so
you can aim the next take. Up to 2000 objects (phones 300).

Controls (PC): Tab → World → **World editor** (or `editor on`) · WASD fly · Space / Ctrl up / down · Shift ×4 · wheel =
fly speed · hold right mouse = look · middle drag = pan · pick a palette item, left click places it (stays armed; Esc
drops it; drag with it armed = a row of them along the drag) · left click selects (Shift adds) · drag on empty ground = box
select · Ctrl+A all · Ctrl+G group (click one = the whole group) · ⟂ align new objects to the slope · 1 move · 2 rotate · 3 scale gizmo · Q / E turn 15° · G snap · Ctrl+D
duplicate · Delete · Ctrl+Z / Ctrl+Shift+Z · Enter or F = PLAY · `` ` `` = BUILD ⇄ PLAY. Pad: left stick fly, right stick
look, RT / LT up / down, A fast, RB place / select at the centre ring, D-pad ↓ tap = next item, **hold = the palette
wheel** (8 slots: ✋ Select, 🚩 Start and what you used last, then every category; a stick points, LB / RB turn the
page, let go of ↓ to pick, B cancels), LB move → rotate → scale → fly (the left stick drags the selection, live), B drop,
D-pad ← duplicate, → delete, ↑ undo (hold = redo), X PLAY.
Phone: left stick fly, drag look, pinch dolly, two fingers pan, tap select / place, **hold a finger still (the ring
closes in, a buzz), then drag = box select** (with an item picked: **a row of them** along the drag), right column ➕
palette · gizmo · copy · delete · undo (hold = redo) · ▶ PLAY; ⏸ BUILD at the top.

Coordinates: `at X Z` / `X Y Z` are **absolute** (like `teleport at`); `ahead D` = D m along the editor camera's view
(or your heading when the editor is closed). Yaw: degrees to the right of your view.

| Command | Effect |
|---|---|
| `editor on` / `editor off` | open BUILD (starts a layout here) / close it (the build stays in the world, live) |
| `put <type> [ahead D \| at X Z \| at X Y Z] [yaw Y] [scale S] [count N] [spacing M] [wall\|line\|grid\|ring\|spiral] [delay S]` (= `editor place …`; `place` itself is X04's charges) | add to the layout (opens the editor). count N = a wall across the view (line = along it); spiral = a spiral around the point; delay = seconds after PLAY (effects) |
| `put start [ahead D \| at X Z] [yaw Y]` | the 🚩 start marker (where PLAY drops you) |
| `editor start as <playable>` · `editor start speed V [kmh]` · `editor start off` | start as car / plane.viper / hero / foot…, rolling at a speed, or under the camera |
| `play` | PLAY (in an editor session; again = rewind + a fresh take). Outside the editor it still starts the game from the menu |
| `build` | back to BUILD: everything snaps back exactly, camera where you left it, ghost trail of the run |
| `undo` / `redo` | BUILD edits |
| `editor select all\|none\|start\|<ids>` · `editor delete [all\|<ids>]` · `editor duplicate` · `editor group` / `ungroup` | selection edits (ids: `editor status`) |
| `editor scale S [over T]` · `editor move DX DY DZ [over T]` · `editor turn D [over T]` | the selection, live: ×S size (0.1–10), a move in metres (+X east, +Y up, +Z south), a turn in degrees; `over T` = it grows / glides on camera for T s (one undo step) |
| `editor align on\|off` | new objects tilt with the ground slope (ramps bank with it; most things stay upright) |
| `editor snap 1\|5\|0.5\|off` · `editor gizmo move\|rotate\|scale` · `editor speed V` | tools |
| `editor cam X Y Z [yaw D] [pitch D]` · `editor look X Z` | place / aim the free camera (ABSOLUTE) |
| `editor status` | JSON: state, objects, selection, start, camera (also `gca.json().features.editor`) |
| `layout save [name]` · `layout list` · `layout load <name \| n \| GL1-code>` · `layout delete <name \| n>` | up to 20 layouts in the save; load = flat world / teleport to its spot first, then BUILD, framed |
| `layout code` · `layout link` | the share code (`GL0-…` at once, the short `GL1-…` when you run it again a moment later) / a link with `?layout=` |
| `layout clear` · `layout new` · `layout json` | remove everything placed / a fresh empty layout here / the layout as JSON |

Scale: the editor stores any size (0.1–10×, per axis from the gizmo). **Real sizes** for G04's crates, TNT crates,
crate / TNT stacks and dumb cars (bigger = heavier, tougher, a bigger blast; a 6× dumb car is a monster-truck-sized
wall) and the kicker / mega ramps (a 3× mega ramp is a 100 m launch); all of them take full rotations (banked, tipped).
**Drags are live** for them: the gizmo moves, turns and re-sizes the real thing (crates, cars) as you drag, no respawn.
Other things show their size change while you drag and keep it if their owner reads `SpawnAt.scale`.

**Share codes:** positions quantised to 5 cm, rotations 1°, packed (type table, delta-coded) and deflated: ~3 bytes per
object in a wall, `GL1-` + base64url + a checksum byte. Open one with `layout load GL1-…` or the URL `?layout=GL1-…`
(it enters the flat world / teleports to the layout's spot, then opens BUILD); a G14 bookmark of an editor scene
carries its layout (`layout load …` line). The palette's 💾 saves, 🔗 copies a link, 📂 lists saves + a paste box.
Painted crowds (G05) ride along in the code, and stand back up on every BUILD. Each PLAY shows a TAKE n clapperboard.

Filmable scene, "Inflate it": `flat studio; wait 2; editor on; put god.dumb-car.muscle ahead 40; editor select all;
editor scale 6 over 4; wait 5; put start ahead 4; editor start speed 110 kmh; play` — a parked muscle car swells into a
two-storey wall on camera, then you hit it at 110 km/h.

Filmable scene, "Tanker spiral": `flat salt; wait 2; editor on; put truck.tanker ahead 70 count 30 spacing 12 spiral;
put ramp ahead 22; put start ahead 4; editor start speed 90 kmh; play; turbo on; wait 12; build` — then `play`
again for take two (the ghost of take one shows where you went).

### G07 · Flat worlds

**Empty, endless floors for clean crash shots.** `flat studio|salt|grid|ice|night` swaps the whole world (city,
terrain, roads, airports, sea, sky traffic) for an empty floor behind a ~1–2 s warp; you arrive at its centre **in
what you are, keeping your speed, heading and height** (a jet keeps its altitude, a car keeps rolling). Nothing is
there until you put it there: build the scene with `spawn …` (cars, crowds, crates, trucks), then crash into it.
`earth` brings you back **exactly where you left** (same absolute position, height, heading, speed; terrain streams
back behind the warp). Any other teleport while flat also brings Earth back first.

| Kind | Look | Surface / grip | Clock · sky |
|---|---|---|---|
| `flat studio` | infinite seamless white, a white cyclorama sweep on the horizon (product-photo set) | concrete · 1.0 | noon, clear, white haze |
| `flat salt` | white hexagonal salt crust with a water film: a **real mirror on high quality** (cars, planes, people reflected upside down), sky reflections elsewhere | concrete · 1.0 | sunset 18:36, few clouds |
| `flat grid` | dark teal floor, glowing 10 m / 100 m neon lines to a glowing horizon; **every explosion sends a neon ring rolling across the floor** | asphalt · 1.0 | late dusk 20:54 |
| `flat ice` | blue-white ice with cracks and frost; **breaks up** (below) | snow · 0.5 (slippery) | morning 10:30, clear |
| `flat night` | wet black tarmac with puddles, dashed lane paint every 40 m, double yellow every 240 m, lamp posts (40 × 60 m grid, the near ones are solid: crash into them) with sodium pools to the horizon | asphalt · 1.0 | 23:30, clear |

**Ice sheet breakup:** a blast ≥ 15 m radius (or a hard impact, or a plane hitting the ice) **cracks** it: radial
fracture lines. A **second hit inside the crack breaks it open**: a square hole (20–52 m) with a ragged edge, black
water 40 m deep, and **4–12 ice plates (6–18 m) burst out**, tumble, crash back and float (they bob and tip under
weight; cars slide off them into the water and sink). ≤ 4 holes (the oldest freezes over), ≤ 48 plates (24 on low).
`flat crack [ahead N]` / `flat break [ahead N]` do it without explosives (N m ahead, default 30).

| Command | Effect |
|---|---|
| `flat <kind>` | enter (from Earth: a G02 warp, ~1–2 s; in a script `wait N` after it counts from the arrival) · already flat: switches the look at once (short fade) |
| `flat` · `flat list` | where you are / the kinds |
| `flat crack [ahead N]` · `flat break [ahead N]` | ice sheet only: crack the ice / open a hole with floating plates N m ahead (default 30) |
| `earth` (or `flat off`) | back to Earth where you left |
| `teleport flat-studio` … | the flat worlds are also places (`flat-studio`, `flat-salt`, `flat-grid`, `flat-ice`, `flat-night`; Tab → Teleport → Flat worlds) |
| `teleport … flat` | (bookmarks) a teleport that stays inside the flat world |

- God menu: Tab → **World → Flat worlds** (and Tab → Teleport → Flat worlds); pad GOD → World; phone ☰ → World.
- **R** in a flat world: back at its centre (planes: 900 m back, 120 m up, flying at it).
- The floor is endless: drive any distance, it never ends (one physics floor re-centred under you).
- Entering or leaving clears what you spawned (`spawn …`) in the world you left (its ground is gone); switching
  floor kinds keeps the scene (build once, try it on every floor). Night asphalt puddles mirror the lamps and cars on
  high quality too.
- The clock holds the kind's hour (`time 14` still changes it); weather follows the kind unless you locked one (it
  settles at once behind the warp: no Earth rain, biome haze or pollen comes along). Back on Earth, Earth's weather is
  exactly as you left it (the shower, the wet roads, the snow cover) and so is its hour.
- Bookmarks (`bookmark save`) made in a flat world reload into the same floor at the same spot.
- State: `gca.json().features.flatworld` → `{ active, kind, ret (the Earth return pose), floor, ice, enters, leaves }`.

**Filmable scene · "Studio strike":** `flat studio; wait 1; spawn god.crowd.big x3 ahead 120; wait 2; fly jumbo
target crowd in 12` → a jumbo at crowd height into 120 people, every body silhouetted against pure white.
**"Ice breakup":** `flat ice; wait 1; spawn car x6 ahead 40; wait 2; flat break ahead 45` → the floor shatters under
six cars, plates tip and they slide into black water.
**"Neon shockwaves":** `flat grid; wait 1; spawn tanker x10 ring; wait 2; spawn meteor ahead 150` → each blast rolls
a glowing ring across the grid.

### G08 · Contraption kit

**Contraption kit** — big physical toys, each ONE placeable object that turns into many real physics pieces: `kit list`
shows the prefabs and what is alive (pieces, how many **fell**); `kit <type> ahead 40 key=value` spawns one live;
`kit reset` stands everything back up; `kit clear` removes them. They are ordinary spawnables in the group
**Contraptions** (`kit.<type>`, lowercase; `kit dominoWall` = `kit dominowall`): Tab → Spawn → Contraptions (U repeats
the last one at the crosshair with the same settings), and the world editor palette (frozen in BUILD, live on PLAY).

| Prefab | Params (`key value` or `key=value`) | What it is |
|---|---|---|
| `kit.dominowall` | `count` 10–200 (60), `height` 2–14 m (4), `path` straight\|arc\|spiral, `color` rainbow\|ivory\|coral\|neon\|gold\|ebony | dominoes with real pips, spacing 0.6 × height; the spiral winds inward from the first one; 200 kg–25 t each |
| `kit.ramp` | `kind` kicker\|mega\|curved, `lip` 10–35° (20), `height` 1–20 m (3) | low lip at the spot, facing you; mega = long run-in + smooth transition (1.5× wide), curved = a circular launcher; D01: blow it up = planks |
| `kit.loop` | `radius` 8–30 m (12) | a full vertical loop (entry and exit lanes side by side); hit it fast (≥ √(5 g r): 90 km/h for 12 m) |
| `kit.halfpipe` | `length` 20–120 m (60), `height` 4–12 m (8) | a U along your heading: ride the walls |
| `kit.barrelpyramid` | `levels` 3–10 (6), `explosive` 0–100 % (30) | a tetrahedral stack (levels 10 = 220 barrels); explosive ones (red, hazard band) chain through D01 |
| `kit.pins` | `height` 2–20 m (10), `color` classic\|gold\|neon\|rainbow | ten bowling pins in a triangle, head pin toward you: you are the ball |
| `kit.crate` | `blast` 5–60 m (18), `fuse` 0–5 s (1.5) | a hazard crate: any damage (D01 ≥ 50) or a hard knock lights the fuse (it blinks faster and beeps), then an F01 blast; crates light each other |
| `kit.towerrow` | `count` 3–20 (8), `height` 40–220 m (120), `color` sky\|gold\|mint\|night\|rose | skyscrapers (6 stacked sections, D03 columns) 0.7 × height apart along your heading: ram the first one (a truck at ~30 km/h) or shoot it and they fall into each other to the end of the row; windows glow at night |
| `kit.carwall` | `rows` 1–4 (2), `cols` 5–40 (12), `mix` random\|sedan\|taxi\|police\|van\|bus\|suv | parked cars broadside across your path, stacked `rows` high (V01 cars, asleep until hit); phones 24, desktop 80 |
| `kit.cannon` | `range` 30–600 m (120), `rate` 1–60 /min (20), `ammo` car\|barrel\|cow\|person | a carriage cannon firing along its heading at a target `range` m away (35° elevation, speed solved for the drop, ≤ 120 m/s); muzzle blast, recoil, shake; ≤ 24 shots alive, fired things fade after 30 s |
| `kit.boostpad` | `strength` 20–120 m/s (55) | a slab with chasing neon chevrons: anything crossing it (car, NPC car, kit piece) is shot along the arrows at ≥ `strength` |
| `kit.trampoline` | `size` 6–60 m (12), `bounce` 0.6–1.6 (1) | a drive-on trampoline: a car flies ~22 m up and keeps bouncing; bigger = higher (up to ×3); planes bounce too (try `scale 10` under a landing jumbo); big bounces dip into slow motion |

Placement: `ahead D` (default by size), `at X Z` (ABSOLUTE; then `yaw D` = absolute heading, 0 = +Z), `here`,
`crosshair`; `yaw D` with `ahead` = degrees turned from your heading; `scale S` (0.1–10, the whole prefab);
`frozen` = no physics until touched by the editor; `quiet`. Pieces sleep until touched; a first hit by anything that
is not a domino tips a domino **away** from it (along the path) and sends a pin flying like a bowling ball.

Caps: 400 live pieces on phones, 1,500 on desktop (big prefabs shrink and say "reduced for your device"); low quality
halves domino walls over 100. Awake pieces beyond 600 m go to sleep. `gca.json().features.contraptions` = {prefabs,
byType, pieces, cap, fallen, awake, building, blasts, kinds, parts} (parts = per prefab: towers down, cannon shots fired, trampoline bounces + best up speed, loop rides). The loop holds a fast car onto the track (grip assist).

| Command | Effect |
|---|---|
| `kit dominowall ahead 40 count 120 height 5 path spiral` | a 120-domino spiral 40 m ahead |
| `kit ramp ahead 15 kind kicker lip 18 height 2` | a kicker in front of you |
| `kit barrelpyramid ahead 30 levels 8 explosive 50` | 120 barrels, half of them explosive |
| `kit pins ahead 35 height 12` · `kit crate ahead 20 blast 40 fuse 3` | |
| `kit towerrow ahead 140 count 12 height 160` | twelve 160 m towers in a row: ram the first |
| `kit cannon ahead 15 range 150 rate 30 ammo car` · `kit barrelpyramid ahead 165 levels 8` | 30 cars a minute into a barrel pyramid |
| `kit trampoline ahead 30 size 16` · `kit boostpad ahead 12 strength 80` | boost into the trampoline |
| `kit carwall ahead 40 rows 2 cols 20` | a 2-high wall of 20 parked cars |
| `kit list` · `kit params dominowall` · `kit reset` · `kit clear [all]` | state + fallen count · the params · stand everything again · remove (all = the editor's too) |

Filmable scene (the TRY IT): `flat salt; wait 1; kit dominowall ahead 45 count 120 path spiral height 5; kit ramp ahead 22
lip 18 height 2; wait 1; gas 6` then film the spiral collapsing from a chase or orbit camera; `kit list` reports how
many fell; `kit reset` and drive again for the next take.

Second scene, "Tower dominoes": `flat salt; wait 1; kit towerrow ahead 250 count 12 height 160; wait 2; turbo on; gas 20`
(film from `cam orbit` or a drone: the row runs for ~20 s). Third: `kit cannon here range 200 rate 40` then turn the
camera to the target as cars arc in.

Aliases: `contraption`, `contraptions` = `kit`.

### G09 · Physics sliders

Change how the **whole world** behaves, live: **gravity** from the Moon (0.17 g) to 3 g, **time** (0.1–2×),
**explosion power** (0.25–4×: impulse × p, reach × p^⅓, fireballs × p^⅓, plane breakup blasts × p), **ragdoll
floppiness** (0 stiff and flailing … 1 limp from the first touch), **debris lifetime** (2–60 s), **chaos rate** (0–3 ×
the F06 event rate) and **bounce** (restitution 0.85 on debris, props, ragdolls and plane wreck pieces). One-tap
**presets** ease in over 0.6 s. A **gravity zone** is a 150 m bubble (a faint dome) of Moon / zero / **reversed** /
crushing gravity: cars, debris, wreck pieces and people inside float, drift, rise or slam down; switch it off and
everything comes back down at once.

God menu: Tab → **World → Physics** (pad GOD → World, phone ☰ → World): the preset chip row, seven sliders (drag;
arrows / pad ←→ nudge the focused one), **Gravity zone at the crosshair** (×0.17 · ×0 · ×−0.1 · ×3 · Off) and
**Reset to Earth**. A **top-bar chip** ("🌙 0.17 g", "🎬 Blockbuster", "💥 ×2.5") shows while the world is not
normal; tap it to open the page, long-press it to snap back to Earth. Every preset lands with its own sound (a
boing for Rubber World, a deep metal thud for Heavy Metal); a zone blooms in with a hum and collapses with a flash and
a whump. Planes keep their gravity ratio (a jumbo on the Moon needs far less lift), the
walker, ragdolls, ships, building collapses and every effect fall with the same gravity.

**Values persist across reloads** (a session keeps its world): end every scene with `physics preset earth`.
Explode / Reset (R) keeps the values; gravity zones end on reset.

| Command | Effect |
|---|---|
| `physics` | the current values (`physics json` = everything, incl. zones and the config values it moved) |
| `physics gravity 0.17` | × Earth gravity, 0.17–3 (less than 0.17 only inside a gravity zone) |
| `physics time 0.6` | × game speed, 0.1–2 (bullet time / menus still slow it further) |
| `physics explosion 2.5` | × explosion power, 0.25–4 |
| `physics floppy 1` | ragdoll floppiness 0–1 (0.5 = stock) |
| `physics debris 30` | debris lifetime in s, 2–60 (8 = stock) |
| `physics chaos 2` | × chaos event rate, 0–3 (same value as `chaos rate`) |
| `physics bounce 0.85` · `physics bounce off` | restitution override 0–0.9 (0 / off = stock) |
| `physics set gravity 0.5 explosion 2 …` | several at once |
| `physics preset moon\|blockbuster\|glass\|feather\|heavy\|rubber\|earth` | a preset (or just `physics moon`); `physics earth` = every boot value back, zones off |
| `… now` · `… quiet` | skip the 0.6 s ease · no toast |
| `gravityzone [here\|crosshair\|ahead N\|at X Z\|<place>] [scale S] [radius R] [for T] [dome on\|off]` | a bubble of × S gravity (default crosshair, ×0.17, 150 m, until off). S: 0.17 Moon · 0 zero-g · −0.1 reversed (everything rises) · 3 crushing. Lift zones (≤ 0.2) knock nearby people off their feet and wake the traffic so cars float too |
| `gravityzone off [id]` · `gravityzone list` | end every zone (or one) · list them (id, scale, radius, bodies inside, time left) |

| Preset | gravity / time / explosion / floppy / debris s / chaos / bounce | extra |
|---|---|---|
| `earth` 🌍 | 1 / 1 / 1 / 0.5 / 8 / 1 / off | every boot value |
| `moon` 🌙 | 0.17 / 1 / 1.5 / 0.6 / 24 / 1 / off | slow floaty arcs |
| `blockbuster` 🎬 | 1 / 1 / 2.5 / 0.7 / 16 / 1.5 / off | cars cartwheel twice as high |
| `glass` 🪟 Glass City | 1 / 1 / 1.2 / 0.5 / 12 / 1 / off | buildings 30 % health, glass breaks 2× easier |
| `feather` 🪶 | 0.35 / 1 / 2 / 1 / 16 / 1 / 0.3 | air drag × 3 on debris, props, people |
| `heavy` 🏋️ Heavy Metal | 2 / 1 / 0.7 / 0.2 / 32 / 1 / off | more debris bodies on desktop |
| `rubber` 🏀 Rubber World | 1 / 1 / 1 / 0.8 / 16 / 1 / 0.85 | everything bounces |

`gca.json().features.physicsSliders` = `{ preset, tweaked, earth, values, goal, tweening, bounce, extras, gravity
{ world, planes }, timeScale, zones [{ id, ax, ay, az, radius, scale, left, bodies, source }], tuner, knobs [{ path,
boot, now }], changes }`.

Scenes:
- **Moon jump** (~12 s): `physics preset moon; car; teleport jump; wait 1; turbo 3; gas 5; wait 4; barrel left; wait 6; physics preset earth`.
- **Blockbuster row** (~10 s): `physics preset blockbuster; car; spawn car x8 line ahead 40; wait 1; spawn explosives.barrel ahead 40; wait 6; physics preset earth`.
- **Antigravity jam** (~20 s): `car; teleport city.downtown; wait 2; gravityzone ahead 60 scale -0.1 radius 120; wait 12; gravityzone off; wait 6`
  (cars, people and debris rise slowly, then everything comes down at once).
- **Rubber World jumbo** (~15 s): `physics preset rubber; fly jumbo 300; wait 2; split; wait 12; physics preset earth`.

Aliases: `phys` = `physics`; `gzone`, `gravzone` = `gravityzone`.

### G11 · Codex: how to play

The in-game manual that can never go stale: **every feature registers a page next to its code** (title, a one-line
pitch, controls for PC, gamepad and phone, the input actions it uses, a TRY IT scene). **Every part-4 feature id has
a page and works with `try <id>`** (`try H02`, `try F04`, `try G03`), plus pages for everything older (`core.split`,
`core.engines`, `core.nuke`, `core.towers`…). **If unsure how to show a feature, `try <id>` and vary the script it
prints.**

In the game: **F1 or /** (PC), **View + D-pad ↓** (gamepad), **☰ → Codex** (phone) opens the god menu on its Codex
tab: a list of pages by category (Basics, God mode, World, Biomes, Places, Roads, Vehicles, Air, Weapons, Destruction,
Disasters, Hero, People, Spectacle, Camera & time…), each row with its icon, title, pitch and a **NEW** badge for
pages added since your last visit (the tab says "3 new"; the badges clear when you leave the Codex, and stay gone
after a reload). The page sits beside the list (phones: a tall sheet): the pitch, **a controls table in three columns
(PC · Pad · Phone) with the device you use right now highlighted** (first on phones), the **live keys** of its actions
read from the binding table (`Left click`, `Q`, `RB`, `View+D↓`), a **🎥 Film it** line with the TRY IT script in mono
(copy button) and a big **TRY IT** button. TRY IT closes the menu, cancels whatever the previous demo still had
queued, runs the script through the normal teleport path (warp cover) and, once you have arrived, slides in a 2.5 s
caption with the one control to try ("Press 1–4 to blow an engine").

Keys inside: type to search (Codex pages first) · ↑/↓ pages (the page follows) · Enter opens (focus on TRY IT) ·
**T = TRY IT** · Esc back, then close · F1 closes. Pad: D-pad browse · A open · **X TRY IT** · B back. Phone: tap a
page, TRY IT is pinned at the bottom of the sheet.

**SURPRISE TOUR** (🎬, the first card of the Codex tab): n random TRY IT scenes back to back, 20 s each (counted from
the arrival), a cinematic title card with the feature's name and pitch between them, **slow motion on the big hit of
each scene** (the first explosion / break / big moment after 1.2 s), a closing card, then the controls are yours.
Any key, tap or pad button stops it at once (that press does nothing else). A self-running trailer of the whole game,
different every time; the seed makes it repeatable. A chip on top says which scene is playing, with a thin line that
fills over the scene's 20 s.

**✨ WHAT'S NEW** (gold card beside the tour, only when there is something new): every page added since your last
visit, played the same way: the reel of what landed today (`codex tour new`).

| Command | Effect |
|---|---|
| `try <id \| title word>` | runs that page's TRY IT (`try h02` · `try core.split` · `try split`); the reply is `TRY IT · title (id)`, `script: …` and the report of every command. Teleporting scenes take 1–3 s: `wait 3` before filming the action. `try` alone lists every id with a scene |
| `codex [search]` | every page: id, title, NEW, category (`codex jet` filters) |
| `codex open <id>` · `codex close` | the page in the god menu (film the manual itself; the world runs at 15 % behind it) |
| `codex show <id>` | the page as text (controls per device, the caption, the script) |
| `codex tour [n] [seed]` · `codex stop` | SURPRISE TOUR (default 5 scenes; `codex tour 5 42` = the same reel every time); prints the scene list |
| `codex tour new` | WHAT'S NEW: every page added since the last Codex visit (with a TRY IT scene), back to back |
| `codex new` · `codex missing` | pages added since the last visit · feature ids without a page |

`gca.json().features.codex` = `{ open, entries, new, missing, lastTry, tour: { phase, scene, of, id, seed, again } | null, tours }`.
Events for other features: `codex.tried { id, script }`, `codex.tour { on, scene, of, id }`.

Filmable scenes:
- **The trailer** (~2 min): `rec on; codex tour 5 42` and film it all (title cards + slow-mo hits are part of the reel;
  `fstate codex` shows the scene). A different seed = a different reel.
- **The manual itself** (~8 s): `codex open core.split; wait 1` (screenshot the page), then `try core.split; wait 10`
  (the jumbo skims the trees, noses up and splits in two).
- **One feature, fast**: `try F04; wait 8` · `try H02; wait 6` · `try X02; wait 6`.

### G12 · Wonders & discovery

Every landmark has a name, a pin and a picture. Look toward the horizon and a small **label** fades in over anything
big out there ("🌉 Arch of Dusk · 18 km"): wonders (S01 arches, pyramids, Sentinels, the tether, ring walls, monolith
fields), W04 giants, islands, airports, towns and sites, 1.5–40 km away, within ~10° of the screen centre, never
hidden behind a ridge, **at most 3 at once**. Click / tap a label for its card: **Take me there in a jet** (a warp, then
you fly a Viper 6 km out on the line from you to it, nose on it at 900 km/h, at 0.6 × its height, 300–3,000 m) ·
**Crash a jumbo into it** (you fly a jumbo on the homing dive, impact in ≈ 14 s) · Teleport (ground) · Map. Gamepad: a
label shows MAP: View + ↑ opens the map on that place's card (the map card has **Jet there** and **Crash a jumbo into
it** too). God menu: Tab → Teleport → **Wonders** (nearest first, thumbnails, ✓ once seen, "destroyed N×", the same two
buttons in the detail strip, pad X = jet). A wonder seen within 10 km for 1 s gets a ✓ (saved) and the first time it
plays a 3 s **postcard** (letterbox, telephoto drift, its name in big type, a chime; any input skips; off on phones by
default; that frame becomes its thumbnail). Labels never show in replays, menus or **recording mode unless `labels on`**.

Commands:
- `sights [kind]` (`landmarks <kind>` forwards here; bare `landmarks [n]` is W05's terrain landmark list): the nearest of every kind (id, name, distance, bearing, height, ✓ seen, wrecks); with a kind
  (`arch`, `pyramid`, `sentinel`, `tether`, `ringwall`, `monoliths`, `giant`, `island`, `airport`, `city`, `site`) the
  10 nearest of it. Ids are `wonder-<key>`, `giant.<id>` or place ids.
- `jet to <id | name | kind> [viper|hammerhead|wraith]`: take me there in a jet (`jet to nearest arch wraith`; the
  last jet is remembered). Arrival 1–3 s (G02 warp).
- `jumbo into <id | name | kind>`: crash a jumbo into it (`jumbo into tether`), coming from your side.
- `labels on|off|auto`: horizon labels on (also while filming in `?rec`), off, or the setting.
- `postcard on|off|<name>`: first-sight postcards on / off, or play one now.
- State: `gca.json().features['wonders-ui']` = { labels (names on screen), labelCount, labelPeak, seen, postcards,
  lastJet, lastJumbo, jet, wrecks }. S01's `wonders` state shows the collapse.

Filmable scene ("Wonder dive"): `labels on; jet to nearest arch wraith; wait 12; replay`. Or: `jumbo into nearest
pyramid; wait 16` and watch it come down.

### G13 · Try this! scene presets

**The fastest way to film a complete disaster.** One command (or one tap: Tab / GOD / ☰ → **Chaos** → the **Try this!**
row, the first section) and about two seconds later you are there: a warp with the preset's name, the right machine,
the right hour and weather, the targets set up out of sight, the director camera on (frequency high), then a **3-2-1**
(0.6 s per step) while the world settles in slow motion (×0.2), and GO: it is yours. Every preset hides an
**escalation**: do nothing for ~12 s after GO (or let 30 s pass with nothing big) and it fires its own climax (the
tanker's brakes fail, the titan starts to fall, the sky keeps raining rocks), so a preset always ends in destruction.
Your own world (director mode, chaos level, the clock, the weather, road traffic) comes back on **R** (any mode), with
the next preset (behind its warp) or `preset stop`. The preset's hour and weather are **G10 holds** (owner `trythis`):
your own time lock and weather setting are left alone (a weather lock on another kind is lifted for the preset and
given back); the hour is held for 60 s, then the clock runs on from it; the weather is held until your world comes
back. Esc / pad B / ✕ during the countdown cancels (your world back behind a fade, no climax).

Cards: **↻ Again** (the last one), **🎬 Director's pick** (a remix that changes every day at midnight), **🔀 REMIX**
(two presets fused: place, time and weather from the first, the machine and the ending from the second, plus one
chaos event 6 s after GO; never one of your last five fusions; the card's command replays the exact one), then the
presets. A preset whose features are missing is hidden (greyed "coming soon" with `?debug`); presets are wired to
other lanes' features by the **commands** they use, so a scene appears by itself the day its feature lands, with a
**NEW** badge (✨ in `preset list`) until you run it, and a running preset **upgrades** itself when its dependency
lands (**✨ UPGRADED**: S06's stadium, P08's AI dogfighters). SURPRISE ME (G01) rolls a Try this! preset one time in
four. When the dust settles (5 s after the last big moment, ≥ 10 s after GO) a small
**aftermath card** offers "That was: … · 💥 ×N" with **↻ Again** and **🔀 Remix** buttons (any input hides it; never in
recording mode, so `rec on` keeps the frame clean).

| Command | Effect |
|---|---|
| `preset list` | the presets ready in this build (id · title · length · where), the next remix, today's pick, the coming-soon ones |
| `preset <id>` | run one: `preset pileup`, `preset titan`, `preset stadium-meteor` (words work: `preset hero jets`, `preset meteor`) |
| `preset remix` · `preset remix 42` | the next fusion / exactly fusion 42 (same catalogue = same scene) |
| `preset pick` | today's Director's pick |
| `preset again` | the last one, from the top |
| `preset escalate` | fire the climax now (also during the countdown: GO at once) |
| `preset cancel` · `preset stop` | cancel the countdown · end the preset and give your world back (behind a fade) |
| `preset status` | the same as `gca.json().features.trythis` |

`gca.json().features.trythis` = `{ last: {id, title, command}, running: {phase: warp|countdown|live, id, title, command,
countdown, t (s since GO), climaxed, bigMoments, firstBigAt, settingsHeld, queued, errors} | null, countdown (3 · 2 · 1 ·
"GO" · null), settingsHeld, available: [ids], fresh: [ids NEW / UPGRADED here], upgraded: {id: "S06 stadium" | "P08
dogfight"}, soon: [ids], remix: {seed, title} | null, runs }`. Events:
`trythis.started {id, title}`, `trythis.go {id}`, `trythis.climax {id, why: idle|force|command}`, `trythis.cancel`,
`trythis.restored`; core `resetRequested {mode}` (any R).

**Ready-made scenes** (what you get · film length from the command, warp + countdown included):

| id | what you get | length |
|---|---|---|
| `pileup` | 07:40 in thick fog, you in a fuel tanker rig on the highway at 60 km/h, rush-hour traffic, a jackknifed tanker across every lane 400 m ahead. Climax: your brakes fail (full throttle + turbo), then the tanker goes up | ~35 s |
| `titan` | golden hour, a jumbo on autopilot diving into a titan tree's canopy city (impact ≈ 18 s). Climax at 22 s: the titan is felled | ~40 s |
| `hero-jets` | Kestrel hovering 1.5 km over downtown, 12 Vipers in formation coming at him head-on (phones: 6). With P08: a 6-on-6 dogfight (phones 3-on-3) 2.6 km ahead, Red flies with you, Blue hunts you. Climax: gold form + a Nova Beam sweep, then a dash | ~30 s |
| `stadium-meteor` | dusk, you on a rooftop ~400 m from the packed beach concert, a giant meteor landing on the stage 10 s after the warp. With S06: "Meteor on a full stadium", the nearest stadium mid-match, you hovering as Kestrel 430 m south of the pitch at 110 m (on foot without the hero). Climax: a meteor shower on it | ~22 s |
| `violet-dogfight` | 23:00 over the glowing violet forest, you in a Wraith at 700 m, six Hammerheads head-on (phones: 3) + two airliners. With P08: a 3-on-3 dogfight (phones 2-on-2), you fly with Blue, Red hunts you, the airliners as stray-missile collateral. Climax: SHOOT DOWN on the nearest, then a meteor on a plane | ~35 s |
| `refinery` | noon, a fuel tanker rig at 80 km/h + turbo, 600 m from a refinery, aimed at it (a tanker convoy joins when a highway is near). Climax: the brakes fail, then the refinery is lit | ~45 s |
| `storm-concert` | 23:30 thunderstorm, bolts all around the concert, you on a rooftop. Climax: super bolts into the crowd + a burst | ~30 s |
| `meteor-hunt` | sunset highway in a muscle car, a big meteor hunting your car (14 s). Climax: a giant one on you | ~20 s |
| `neon-rush` | the neon realm at midnight, a muscle car in glowing rush-hour traffic. Climax: a bass-drop blast + the Grand Pyramid shatters | ~30 s |
| `fireworks` | 22:00, a Viper 250 m up, 600 m from a fireworks factory that lights up 3 s after GO. Climax: the magazine finale | ~35 s |
| `skyfall` | dusk downtown on foot, three airliners coming down on the streets around you. Climax: a jumbo too | ~30 s |
| `apocalypse` | chaos Apocalypse + one of everything, you in a Hammerhead at 600 m. Climax: an extinction meteor | ~40 s |
| `roadtrain` | 17:36 rush hour in a 53 m road train. Climax: full throttle, a hard bend and a brake: the jackknife | ~30 s |
| `nuke-jam` | the tail of a 3 km jam in a coupe. Climax (8 s): a nuclear flash 1.6 km ahead | ~25 s |
| `crown-fire` | 21:30 in the forest on foot, a 220 m fire front racing at you through the crowns. Climax (14 s): a burning jumbo falls into the fire, a 400 m front | ~40 s |
| `silo-chain` | 21:00 at a lamp-lit farm gate in a muscle car, the silo row lit 2.5 s after the warp (the farm is rebuilt first, so `preset again` works). Climax: a meteor on the farm, then you floor it | ~30 s |
| `cow-stampede` | 08:20 on the nearest farm's approach, 250 m out facing the yard, in a 9 t Ferro Hauler semi tractor at 72 km/h; full throttle for 10 s after GO. Forty cows (phones: 26) graze 180 m ahead, between you and the gate; the yard (lamps, tractors, the barn) is right behind them. Big hits: slow-mo, cows somersault over the cab, the director films it. Climax (~12 s without input): every herd within 450 m stampedes (the pens' fences go flat), the nearest herd is thrown into the air, 4 s later the silo row blows. As a remix's second half: Kestrel hovering 60 m over a flock of sheep, ending in a 160 m dive slam (a ring of flying sheep). Words: `preset cows`, `preset stampede` | ~30 s |

**Arriving with their features** (hidden until the command exists; `preset list` shows them under "coming soon"):

| id | appears with | what you get | length |
|---|---|---|---|
| `tornado-farm` | F07 `tornado` | 17:12 overcast at a farm gate in a muscle car, a big tornado 650 m ahead chasing you across the farm. Climax (14 s): the silos blow and a monster firenado follows | ~35 s |
| `ufo` | Y04 `ufo` | 17:48 downtown in a muscle car, a mothership parking over the city; 9 s after GO it beams up a car. Climax (16 s): it lasers the nearest tower, then beams YOU up | ~40 s |
| `kaiju` | Y05 `kaiju` | sunset on the beach road in a muscle car, a kaiju wading out of the sea toward you. Climax (20 s): its breath on the nearest tower, then it grabs your car | ~45 s |
| `volcano` | B09 `volcano` + `volcanoes` | 21:00 over a volcano, a jumbo on autopilot into the lava lake (E02's `craterdive` when present, else B09's homing dive). Climax (20 s): the volcano answers (E01 `erupt nearest paroxysm`, else `volcano blow`). Place-bound: a remix's first half only | ~40 s |

Filmable scene (complete clip, the preset's own director shots): `preset stadium-meteor; wait 16` — or
`rec on; preset pileup; wait 30` (do nothing: the brakes fail at ~12 s and the tanker ploughs into the pileup) — or
`rec on; preset cow-stampede; wait 26` (do nothing: the semi hits the herd at ~7 s, the stampede and the flying cows
at ~12 s, the silos at ~18 s). A clean slate under every warp also removes the herds an earlier scene made with
`animals herd …` (the farms' pens and the wild herds stay).
`wait` counts game time and the countdown runs at ×0.2: the 3-2-1 is ~0.4 s of game time.

### G14 · Bookmarks & share links

Save any moment and send it: **a bookmark is a gca script that recreates the moment**, compressed into a code and a
link. It holds the time of day, the weather, **where you are (exactly), what you are (car, jumbo, on foot…), your
height, heading and speed**, then every setting other features register (chaos level, director, bullet time,
traffic, lightning, meteor showers…). Opening it teleports you there behind the warp, as that, at that speed, with
that sky. **"On the edge" bookmarks** reopen **frozen at 5 % time** behind a pulsing **⏸ TAP TO UNLEASH**: the first
key / tap / pad button (or `bookmark unleash`) lets the disaster play. Also saved: the **camera view** (hood / orbit /
cockpit / wing) and **up to 32 spawned objects** still alive (`spawn <id> at X Z yaw D`, their current spots).
Loading clears the stage first (`despawn all`, `cleanup`). Lines a build doesn't know are skipped with a toast
"N parts not supported by this version". Hard cap 6,000 characters: spawned objects are left out first.

Codes: `bm1.` + base64url(deflate-raw(JSON)) (short), `bm0.` + base64url(JSON) (instant). **Codes are
case-sensitive**: pass them exactly. Link: `<game url>?autostart#bm=<code>` (the code is in the fragment: never
sent to a server); the recorder can open `?agent&autostart#bm=<code>` to film a user's exact scene.

| Command | Effect |
|---|---|
| `bookmark save [name] [edge]` | save this moment (newest = #1); prints its `code:` and `url:` (an instant bm0 code; the shorter bm1 is ready a moment later: `bookmark code last`). `bookmark save crash test edge` |
| `bookmark load <code \| link \| name \| #n \| last> [hold S]` | open it: teleport + become + time + weather + every part (**takes 1–3 s: `wait 3` after it**). Loading a new code also adds it to the list (marked received). `hold 3` = an edge freeze lets go by itself after 3 real seconds |
| `bookmark list` | every saved bookmark: `#n icon name · distance · age · ⏸ edge` |
| `bookmark script <code \| name \| #n \| last>` | the plain gca script inside (read it, tweak it, run it). A compressed bm1 code you never loaded decodes in the background: run `bookmark script last` a moment later |
| `bookmark code <name \| #n \| last>` | its code and link |
| `bookmark delete <name \| #n \| all>` | forget it |
| `bookmark unleash` | release an edge freeze (`bookmark edge` freezes now) |

In the game: **Tab → Teleport → Bookmarks** (pad View → Teleport; phone ☰ → Teleport): **📌 Save this moment** and
**⏸ Save on the edge** (the menu stays open: the new bookmark appears at the top of the group), then one card per
bookmark with its distance and age: click / A = **Open moment**, **🔗 Copy link** (pad X; phones: **📤 Share** opens
the share sheet), **🗑 Delete**. **Every bookmark is a lilac 🔖 pin on the map** (N): its card's highlighted button
**Open moment** (F / pad RB) replays the whole moment, not just the spot (`map act open bm.<id>`; ids in
`places custom`; `teleport bm.<id>` only goes to the spot).

`gca.json().features.bookmarks` = `{ count, frozen, loading, last, loads, newest }`.

Filmable scenes:
- **Press play on a disaster** (~9 s): `become plane.jumbo agl 400; wait 1; bookmark save jumbo demo edge; wait 1;
  bookmark load last hold 3; wait 6` (the jumbo reappears frozen mid-air behind TAP TO UNLEASH for 3 s, then flies
  on). **The agent's `wait` runs on game time: during an edge freeze (5 %) `wait 1` lasts 20 real seconds**, so film
  edge bookmarks with `hold S` or send `bookmark unleash` from the recorder.
- **Thirty-tanker ring** (~12 s): `spawn truck.tanker x30 ring; bookmark save tanker ring; wait 2; despawn all; wait 1;
  bookmark load tanker ring; wait 4` (the ring vanishes, then comes back exactly where it stood).
- **Same moment, twice** (~10 s): `sunset; weather storm; car; bookmark save storm run; wait 1; teleport random;
  wait 3; bookmark load storm run; wait 5` (warp away, then the bookmark drops you back into the storm).

### G15 · Free camera & photo mode

Camera control: free cam and drone make any angle filmable. **F2** detaches the camera: the HUD folds away, time drops
to 10 % (Space freezes it) and you fly a noclip camera on real time, so it keeps moving through a frozen fireball. The
lens is exact (8–120°, i.e. 600 mm telephoto to 10 mm fisheye), with dutch roll, depth of field (High quality: real
depth blur with bokeh; Medium / phones: tilt-shift), eight film looks (None, Warm film, Noir, Teal-orange, Faded
vintage, Neon pop, Toy town tilt-shift, Thermal false colour), exposure, vignette, grain and aspect masks (2.39, 1.85,
4:3, 9:16). Screenshots are PNGs cropped to the mask (2× supersampled on desktop if asked). The **drone** orbits
whatever you control (car, plane, hero; the last big moment when there is nothing) at 3–6 × its size, keeps line of
sight, pushes in on big moments, and you keep full control. The **bullet-time sweep** freezes time and flies a 360°
arc around the nearest explosion in 4 s, then lets time run at 10 % and eases back. In free cam, a left click (mouse
locked) drops your last spawned thing (G04) at the crosshair: frame the shot, then blow it up.

Controls: PC F2 on/off · WASD fly, Q/E down/up, mouse look (click locks the mouse), wheel speed (2–400 m/s), Shift
×5, Ctrl ×0.2 · Space pause/play time, − / = time steps (0, 5, 10, 25, 50, 100 %) · Z / V zoom · Alt + mouse X roll ·
F focus on the crosshair, right mouse held + wheel = focus distance · H panel · Enter screenshot · B sweep · T drone.
Pad: GOD → World → Camera → Free cam; sticks move / look, RT / LT up / down, A fast, RB shot, LB + RB place your last
spawn, LB + D-pad zoom / focus, D-pad ← pause, D-pad → drone, R3 exit. Phone: ☰ → World → Camera; left thumb moves,
drag right to look, pinch zoom, two-finger drag up/down = rise/fall, right column 📸 ⏯ ⚙ 🛸 ✕ (long-press ⏯ = speeds +
sweep). X / R / C / P / Tab keep their usual meaning in free cam.

| Command | Effect |
|---|---|
| `freecam on` · `freecam off` (alias `fcam`) | free cam (time 10 % unless `photo time` set it first) · back to the game camera, time 100 %, HUD back |
| `freecam at <X Y Z \| X Z \| ahead N \| me \| place> [up H] [look <…>] [fov F] [roll D] [snap]` | place the camera (X / Z absolute, Y = height; `up H` = metres over the ground, default 10; look default 12) |
| `freecam look <point>` · `freecam speed 60` | aim the camera · base speed (m/s) |
| `freecam move 0 10 -50 over 4` · `freecam move forward 80 up 15 over 5` | smooth camera move (world offsets, or along the view) over S real seconds |
| `photo filter noir` | none · warm · noir · tealorange · vintage · neon · toytown · thermal (also works outside free cam, as a live look) |
| `photo fov 12` · `photo roll -15` | lens (8–120°) · dutch angle (±30°) |
| `photo dof 40 f/1.4` · `photo dof auto` · `photo dof off` | focus distance + aperture · focus on what's under the crosshair · off |
| `photo tilt on` | tilt-shift band on any look |
| `photo letterbox 2.39` | masks: 2.39 · 1.85 · 4:3 · 9:16 · off (screenshots are cropped to it) |
| `photo time 0` · `photo time 0.25` | photo time scale (0 = frozen). **`wait` counts game time: nothing queued runs while frozen** (use separate calls) |
| `photo exposure 0.5` · `photo vignette 0.6` · `photo grain 0.4` · `photo reset` | grading · reset the look |
| `drone on` · `drone radius 40 height 15` · `drone off` | the orbiting drone (you keep driving / flying) |
| `sweep` (alias `bulletsweep`) | bullet-time sweep around the nearest explosion (else the crosshair / you) |
| `shot` · `shot 2x` · `shot nosave` | screenshot (downloads a PNG; `nosave` only measures it) |

`gca.json().features.photomode` = `{ on, mode: off|free|drone, fov, time, filter, pos: [X, Y, Z] absolute, roll, speed,
mask, dof, ev, sweeping, lastShot: { name, width, height, bytes } }`.

Filmable scene (frozen nuke-size fireball, Matrix sweep): `car; teleport highway; wait 2; blast huge ahead 300; wait 0.4;
photo time 0; freecam at ahead 260 look ahead 300; photo filter tealorange; photo letterbox 2.39; sweep` (8 s real time;
`freecam off` afterwards). Drone clip: `drone on; gas 8; wait 6; explode; wait 4; drone off`.

### H01 · Ki hero (Kestrel)

**KESTREL, an original ki martial artist you can become anytime** (god menu → Become → Characters, `become hero`, or
the `hero` command): dark-teal hair swept back, a sleeveless charcoal top, a coral sash, white-wrapped forearms, sand
trousers with black shin wraps. On foot he walks (7 m/s), runs (16 m/s with boost) and jumps; **hold UP 0.25 s and he
launches into the sky with a crack and a ring of dust**. Flying he goes **where you look**: cruise 45 m/s, boost 140,
**double-tap boost = DASH 420 m/s for 2.5 s** (instant, a crack). Above 200 m/s he turns at ≤ 120°/s. Ceiling 12 km.
Forms (H04 Ascend forms: a transformation cinematic, an aura, a burst): gold × 1.5 · blue × 2.2 · **violet × 3.5 (dash ≈ 1470 m/s)**.

- **Sound barrier**: crossing 343 m/s = a white **vapour cone**, a shock ring, a double-crack boom and an F02 pressure
  shell: below 150 m it rocks parked cars, sets off their alarms and breaks glass (`heroBoom` event; F15 adds the
  boom carpet).
- **Smash through**: faster than 60 m/s he goes THROUGH walls, towers, cars and planes (D01 impact radius 3 + v/40,
  dust + chips at the hole) keeping 70 % of his speed. He never tunnels into terrain, even at 1500 m/s.
- **Superhero landing**: hitting the ground faster than 40 m/s leaves **a real D04 crater** of radius 1.6 + v/28 m
  (≤ 26, × form): under 80 m/s a dusty dent; faster **a blasted bowl with a drivable rim** (12 % of the radius high:
  hit it in a car and you jump), ejecta rays and **chunks of asphalt / soil thrown out over the rim** (real debris);
  **from rc 20 on open terrain a REAL hole** cut into the ground (a dive at ~520 m/s+); **past ~Mach 1.3 (450 m/s) or
  in Violet form the floor is molten**: glowing cracks that cool over a minute, burning debris in big ones. Rain fills
  them. Plus a dust wall racing outward, **cars flipped in a ring of 10 + v/8 m**, the crowd ragdolled outward, an
  F02 shockwave; above 160 m/s slow-mo + **a 1.5 s low hero shot from in front of him** (the lens peeks over the new
  rim; look input or C ends it). On a roof or a ship deck: scorch + cracks only (the street below is spared). Ctrl /
  DOWN near the ground (or a roof) eases him down softly instead.
- **Punch** (FIRE: the X01 weapon "Ki fists", Kestrel's first weapon): a target within 3.5 m and 70° = jab, jab, kick
  (hit-stop, a ki ring). People fly as ragdolls at 25 m/s, **cars take mass × 22 m/s and roll down the street**
  (traffic wakes up first), buildings / props take a D01 impact. Something within 45 m in front: he **lunges** to it
  first. Far away: **ki blasts** (H02: 8 per second held, homing). Hold ALT = the **Nova Beam** (H02). The wheel still has every gun.
- **Speed draws the world** (surprise): above 200 m/s within 15 m of the ground he tears up dust and leaves, parked cars
  rock, people are bowled over, trees fall in his wake.
- Blasts push him (a tumble), never hurt him. **R** = hover 2 m above the nearest road. **X / 💥 = ki burst** (D01 +
  F02 ring, people and cars thrown). **F** next to your car = get in. **C** = chase / far / shoulder camera.
- **Ships (SH02): F takes her helm.** Next to a hull (a boarding point within 12 m, big ships 30 m, or her side) F = a
  ki streak to her bridge and you drive her (mode `ship`). **Aim at a ship up to 2.5 km away and press F: he SWOOPS to
  her bridge** (dash acceleration, a sonic boom on long runs, straight through her rigging) and takes the helm on
  arrival; S / DOWN calls it off, F again blinks the rest of the way. The context button says ⚓ TAKE THE HELM · name
  (in reach) or FLY TO HER HELM · name (in the sights). **F at a helm he took = Kestrel again**: he bursts up off the
  roof over her helm with her speed (not the shore car).
- Become from anything: from a car he steps out beside it; **from a plane in flight he appears 22 m above it** with
  30 % of its speed (`hero dash` gets it back); the plane flies on empty (G03 leave-behind).

Controls: PC WASD · mouse look (click to lock; without lock A/D turn) · Space up / jump (hold = take off) · Ctrl down ·
Shift boost, double-tap dash · left mouse / J punch · E or Q slam (in the air: meteor dive into a landing) · V blink to
the crosshair · 1/2/3 forms · hold 4 Sky Orb (H07) · G puppet a plane (H05 map pick) · X burst. Pad: sticks, RT up,
LT down, A boost (double-tap dash), FIRE, B / D-pad ← slam, D-pad → blink, D-pad ↑ next form (hold: orb), L3 puppet,
Y burst. Phone: stick + drag look, FIRE, ▲ UP, BOOST, SLAM, BLINK, ▼ DOWN, POWER (tap next form, long-press = the forms
radial with PUPPET).

| Command | Effect |
|---|---|
| `hero` (alias `kestrel`) | become Kestrel right here (from a plane: above it, 30 % of its speed) |
| `hero at downtown agl 600` · `hero at 1200 -800 agl 300` | teleport as the hero (G02 warp), hovering N m up (no agl = standing) |
| `hero fly n` · `hero fly 135 speed 300` · `hero fly e agl 20` | autopilot on a heading (n/e/s/w or degrees, 0 = north), m/s, hold N m above the ground |
| `hero fly to park speed 420` · `hero fly to 1200 -800` | fly to a place (or absolute X Z) and hover above it; the camera rides behind (> 200 m/s: a launch crack). Steering with the keys / stick takes over |
| `hero stop` | hover |
| `hero dash` · `hero dash 4` | dash where he looks (420 m/s, × form) for N s |
| `hero land` | dive straight down (agl × 0.35 m/s, ≤ 450) into a superhero landing |
| `hero look nearest plane` · `hero look nearest car` · `hero look park` · `hero look 100 50 -300` | aim the look / camera |
| `hero punch nearest car` · `hero punch nearest person` | lunge (≤ 220 m) and punch: the car rolls away / the person flies |
| `hero cam chase` · `far` · `shoulder` · `front` · `orbit` | the hero camera |
| `hero form gold` · `blue` · `violet` · `base` · `… fast` | H04 Ascend forms: the transformation (cracks, rocks, aura, burst; speed × 1.5 / 2.2 / 3.5); `fast` = straight to the burst |
| `hero burst` · `hero blink` · `hero slam` | aura burst of the current form (H04) · blink to the crosshair · ground pound / dive slam (H02) |
| `hero orb charge 4 at downtown` · `hero orb drop` | H07 Sky Orb: gather the sky's light into a 100 m orb (Violet 220 m), throw it / drop it straight down: a dome of white light swallows the block (see H07) |
| `hero helm` · `hero helm 12` · `hero board ship nearest` | take the helm of the nearest ship (≤ 6 km) / ship #12: in reach at once, else the swoop to her bridge (then `ship …` / `horn` / `cam bow` drive her; F or `become hero` = he leaps off) |
| `hero status` | `{ active, mode, form, pos, speed, agl, dash, supersonic, target, autopilot, cam, booms, landings, lastLanding, lastCrater, smashes, punches, maxSpeed, helm }` (`lastCrater` = `{ kind: dirt\|crater\|molten\|mark, r, rim }` of the last landing, null = none; `helm` = `{ near, sights, swoop, boarded, swoops, leaps, last }`: the ship in reach / in the sights) |

`gca.json().features.hero` = the same object (`mode` is `air` after take-off, `ground` after landing; `speed` > 343
during a dash). Commands typed while a teleport warp runs wait for it to land.

**Scene "Meteor hero":** `day; hero at downtown agl 1500; wait 3; hero fly to park speed 420; wait 6; hero land; wait 8`
(dive, boom + vapour cone, landing crater with cars flipped in a ring).
**Scene "Molten meteor":** `day; farms go; wait 3; hero; wait 1; hero form violet; hero slam from 1500; wait 8`
(farmland: a Violet dive at several hundred m/s, the ground is cut into a 25–33 m bowl with a glowing molten floor, chunks of soil
fly over the rim, he stands in the hole; `teleport downtown` instead of `farms go` = a 4 m rim kicker across the street).
**Scene "Hero takes the helm":** `day; ship liner at sea heading e speed 18; wait 4; hero; wait 1; hero fly s agl 60 speed 120; wait 4; hero helm nearest; wait 3; horn 2; wait 6; become hero; wait 4`
(he swoops back onto the liner's bridge, takes her helm, two long blasts, then bursts up off her roof).
**Scene "Car bowling":** `day; teleport downtown; hero; wait 1; hero punch nearest car; wait 1.5; hero punch nearest car; wait 4`.

### H02 · Ki blasts & Nova Beam

**Kestrel's ranged ki and the beam that cuts a city in half** (become the hero first: `hero`). Everything works from
the first second, from the ground or the air.

- **Ki blasts** (FIRE with nothing within punch reach): glowing comet-like orbs (warm white-gold; the form colour in
  gold / blue / violet) leave **his palms one after the other** at 220 m/s, **8 per second while FIRE is held**, with
  a short light trail. They **home 6°/s inside an 8° cone** on a soft-locked sky plane or the car under the crosshair
  (proximity burst on planes). Each burst = a small fireball + a D01 explosion (radius 5) + the legacy explosion
  (props, people, towers react) + C03 ragdolls thrown (8 m) + **cars within 6.5 m flipped**; on a plane the part
  breaks off (engine fire + trail, charred skin, the plane falls); on water a splash + steam. Range 1.5 km.
- **Nova Beam** (hold ALT = right mouse / I / pad ALT / phone ⚡ CHARGE): he drops into a low stance, **a ball of
  light grows at his hip**, ki motes spiral into it, a **dust vortex** turns around his feet, **pebbles lift off the
  ground**, the light and the hum swell, the camera tightens. Release = FIRE: charge c = 0 → 1 between 0.4 s and
  2.5 s held. **Radius 1.5 → 6 m, length 3 km, duration 1.2 → 3 s**, a white-hot core in a coloured spiral glow;
  the air blows out around him (F02 ring) and a full charge gets a beat of slow-mo. **Steer it while it fires**
  (mouse / right stick / drag): it follows at **≤ 45°/s** (the **sweeping beam**). In the air it pushes him back
  (recoil 3 m/s).
  - Below 70 % charge it **stops at the first solid thing** (a tower facade, a car, a plane); **above 70 % it pierces
    every building and keeps going to the terrain**. Every 0.1 s a D01 **'beam' capsule** (radius × 1.5) carves
    whatever it crosses (towers lose floors and fall, D02/D03), **people in it fly along it at 40 m/s** (sooty), cars
    are thrown along it (+ 6 m/s up), trees in its path fall.
  - **Planes**: a sky plane the beam passes through (analytic hit, even between thin colliders) loses the joints
    around the hit part (the engine tears off and burns, the wing goes, it rolls and falls burning); a full-charge
    beam through a fuselage **splits it in half**. Every 0.25 s where it bites: a fireball / steam (water), a D01 blast
    carrying the charge (E01 volcano craters read it), people + cars thrown, a pooled light flash.
  - **Glassing** (surprise): wherever a full beam's end drags across the ground it leaves a **glowing molten
    trench** (width = beam radius) cooling white → orange → red → black glass over ~20 s, heat wisps, small fires
    every 30 m. **A beam fired straight up at night lights the clouds from below.**
- **Ground pound** (Q / pad SPECIAL1 / phone SLAM, also E with nothing to grab): one fist into the street, a shock
  ring races out (F02) and **every car within 25 m flips like a pancake** (9 m/s up + outward + a roll), people are
  thrown 18 m/s, props topple, and his fist leaves a **D04 crater round his feet** (3.9 m, bigger by form, molten in
  Violet; **pound the same spot again and it grows**, up to 2×). **In the air = a dive slam**: he dives into a superhero landing and pounds
  on impact with a ring of **25 + height / 10 m (max 70)**; above 45 m a beat of slow-mo.

Controls: PC left mouse / J blast (hold = 8/s) · right mouse / I hold = charge, release = fire, mouse sweeps · Q pound
/ dive slam. Pad FIRE · ALT hold / release (right stick sweeps) · SPECIAL1. Phone FIRE (hold = auto) · ⚡ CHARGE
(hold, release; drag on the screen to sweep) · SLAM.

| Command | Effect |
|---|---|
| `hero blast` · `hero blast 12` · `hero blast 12 at nearest car` | N ki blasts at 8 per second (max 60) at the crosshair or a target (`at nearest car` / `nearest plane` / `nearest person` / a place / `x y z` absolute): the look turns to it, the orbs home on it |
| `hero beam` · `hero beam charge 1.2` · `hero beam charge 2.5 at downtown` | charge (seconds, 0.4–2.5 = 0–100 %, default 2.5 = full) then fire; `at …` keeps the look (and the beam) on the target. Without `at`, a soft-locked plane in the crosshair is tracked |
| `hero beam charge 2.5 sweep right 60` · `… sweep left 90` | the beam sweeps that many degrees while it fires (≤ 45°/s) |
| `hero look nearest plane; hero beam charge 2` | the beam tracks the nearest real sky plane (pinned; reached up to 6 km) and tears it apart |
| `hero pound` | ground pound now (in the air: the dive slam) |
| `hero slam` · `hero slam from 300` | slam now / placed 300 m above the ground here, he dives and pounds (ring 25 + 300 / 10 = 55 m) |
| `hero status` | adds `{ charging, charge, beamOn, beamCharge, blastsLive, lastHit, kiBlasts, beams, pounds, lastPoundCars, planeHits, trench }` |

`lastHit` = what a blast / the beam / the pound hit last: `plane | car | building | person | prop | ground | water`
(a plane hit outranks the ground the beam bites behind it for 4 s). `gca.json().features.heroBeams` = the same keys
+ `beamT, beamDur, biting, hits`. A beam command is refused while one charges / fires; commands typed during a
teleport warp wait for it to land.

**Scene "Skyline sweep" (12 s):** `sunset; hero at 480 -48 agl 110; wait 2.5; hero look -35 70 -48; wait 1; hero beam
charge 2.5 sweep right 60; wait 6` — hovering 500 m east of downtown, the beam charges at his hip, then tears
across the towers from left to right, tops sliding off, a molten trench glowing where it drags through the streets.
(Looking at a place you stand right above aims straight down: stand off to the side.)
**Scene "Airliner down":** `day; hero at airport agl 300; wait 2; hero look nearest plane; hero beam charge 2; wait 5`.
**Scene "Pancakes":** `day; teleport downtown; hero; wait 1; hero slam from 250; wait 5` (every car in a 50 m ring flips).

### H03 · Rush combos (punch chains, launch, blink, hammer-fist, Storm Rush)

**Rush combat that works on anything** (become the hero first: `hero`). Tap FIRE near a target and **Kestrel lunges to
it** (70 m/s × form speed, a blur for long lunges) and chains **jab, jab, hook, uppercut**: every hit **freezes the
world for a few frames** (hit-stop 60 ms, 90 ms on the 4th, 160 ms on the hammer-fist), the camera kicks, a **white
anime impact frame** pops at the fist (a ring racing out with radial speed lines), and the punch thud **climbs in pitch
with the count**. A **×N counter** with a rank word (**CLEAN ×4, BRUTAL ×8, STORM ×30**) sits right of centre (phones:
next to FIRE, never over FIRE / ALT).

- **Rhythm**: each hit opens a 0.35 s window; tap inside it and the chain goes on, miss it and it starts over. Taps
  sooner than the strike allows are buffered. W / S, UP or DOWN between hits = step out of the fight.
- **Punches connect**: he squares up an arm's length from it (0.62 m from the surface) and every hit lands on the
  clip's extension frame, the fist reaching for the (knocked, sliding) target the whole swing; cars are hit at his
  chest height (a sedan's window, a bus's flank). Contact frames are live in `?debug` → `heroCombos.contact`.
- **Forms scale it** (1 / 2 / 3: gold, blue, violet): damage × 1.6 / 2.5 / 4 (D01, plane / ship energy), launches and
  knock-backs × the square root, impact frames and craters bigger. A Violet chain wrecks a sedan before the uppercut.
- **Target**: what the crosshair is on (≤ 30 m), else the nearest person / car / sky plane within 30 m in a 35° cone
  (phones: wider, "in view"). Nothing there = FIRE is the old punch / ki blast.
- **The uppercut launches** it: people 30 m/s up, cars 24, trucks / buses 14, small boats 12 (lifted out of the water).
  **Surprise: collateral juggle**: the uppercut's shock lifts everything within 6 m (people, bins, cones, parked cars,
  bikes) a few metres into the air, in slow-mo: one launch throws the whole bus stop.
- **Blink behind** (V / pad D-pad → / phone BLINK within 1.2 s of a launch; V while the uppercut swings = blink the
  moment it launches): the hero's blink (streak, flares, camera cut, the blink crack) puts him 3 m above-behind the
  climbing target, looking down at it, time at 0.35 for 0.5 s.
- **Hammer-fist** (FIRE from above; FIRE after a launch without the blink = a ki dash up to it first): he **dives onto
  it** during the wind-up and both fists smash its roof / shoulders on the contact frame; the target is **driven into
  the street at 80 m/s**: a **crater** (D04: a dark bowl with a drivable rim of thrown-up asphalt and ejecta rays; in
  **Violet a molten crater** with glowing cracks), a D01 impact r 8, a dust wall, a ground ring, **cars around hop and
  flip** (the hammered one stays down in its crater), a deep boom and a beat of slow-mo. **A car hammered flat out
  folds**: spawned vehicles are crushed flat (V05: body squashed, glass out, tyres flat); traffic cars burst their
  windows. Into a lake or the sea: a **water column and a ring wall of spray** instead of a crater.
- **Storm Rush** (hold FIRE 0.6 s on a target): he hovers and lands **30 punches in 1.5 s** (each 0.3×), **8 ghost fists**
  in his ki colour hammer in around it, the target shudders; then a **4× punch sends it flying along the camera**
  (cars 90 m/s, people 60): a car flies hundreds of metres down the avenue and **explodes where it stops**.
- **Shift / BOOST + FIRE** = the uppercut at once.
- **On anything**: people (C03 ragdolls), cars / trucks / buses (impulses + V05 dents that survive the chain), **sky planes** (each hit breaks
  the joints around the fist: parts tear off, engines burn; the uppercut pitches an intact plane's nose up; the
  hammer-fist **splits it in half** and drives the front section down), **ships** (holes that flood, small boats lifted
  by the uppercut and **snapped in two** by the hammer-fist, decks under 60 m snap), **buildings** (D01 dents; the 4th
  hit punches clean through a facade), **volcanoes** (a hammer-fist or Storm Rush on a cone **wakes it: it erupts**).
- Time always comes back to 1 (every slow / freeze is released on real time).

Controls: PC left mouse / J (tap in rhythm; hold = Storm Rush) · Shift + click uppercut · V blink behind · click from
above = hammer-fist. Pad FIRE (tap / hold) · BOOST + FIRE · D-pad → (SPECIAL2) · FIRE. Phone FIRE taps / hold · BLINK.

| Command | Effect |
|---|---|
| `hero combo` · `hero combo nearest car` | the full chain on the nearest car (≤ 400 m): lunge, jab, jab, hook, uppercut (launch + juggle), blink behind, hammer-fist into the street |
| `hero combo nearest person` · `… nearest plane` · `… nearest ship` · `hero combo target` | same on the nearest person (≤ 300 m), the nearest real sky plane (≤ 8 km: he blinks next to it first), the nearest ship (≤ 6 km), or what the crosshair is on. Things that can't be launched (big ships, planes, buildings) get 8 hits instead |
| `hero uppercut nearest car` | lunge + uppercut at once (launch + collateral juggle) |
| `hero rush nearest car` | lunge + Storm Rush: 30 hits, ghost fists, then the car flies along the camera and explodes |
| `hero hammer` | a launched target in the air: blink + hammer-fist now; else launches what is within 12 m first (uppercut → blink → hammer); nothing near: both fists into the street at his feet |
| `hero status` | adds `{ combo, rank, comboState, comboTarget, comboBest, hammers, rushes, lastRushDistance }` |

`gca.json().features.heroCombos` = `{ state, chain, rank, target, lastRushDistance, timeHolds, chains, hits, best,
hammers, rushes, launches }`; `gca.json().features.hero.lastRushDistance` = metres the last Storm Rush sent its target
(grows while it flies). Combo commands typed during a teleport warp wait for it to land.

**Scene "Bus juggle" (10 s, not filmed yet):** `day; hero at park agl 2; hero combo nearest car; wait 4; slowmo 0.4`
— the lunge, the chain with white impact frames, the uppercut throwing the car and everything around it up, the blink
above it in slow-mo, the hammer-fist and the crater, cars hopping around it.
**Scene "Violet hammer" (12 s):** `day; teleport downtown; cars off; hero; fleet spawn bus ahead 12; hero form violet;
wait 2; hero combo nearest car; wait 5` — the spawned bus (traffic off: it is the nearest vehicle) launched, blinked
over and hammered flat into a molten crater.
**Scene "Storm Rush":** `day; hero at downtown; wait 2; hero rush nearest car; wait 6` — ghost fists, then the car flies
down the street and explodes (`hero status` → `lastRushDistance`).
**Scene "Jumbo brawl":** `day; hero at airport agl 300; wait 2; hero combo nearest plane; wait 8`.

### H04 · Ascend forms (Gold, Blue, Violet)

**Kestrel's three original aura forms** (become the hero first: `hero`). Press a number and **the world holds its
breath**: he stops dead and hovers, fists clenched, the camera **cuts to a low front orbit** (4 m out, looking up at
him, sweeping 120° around him while the FOV opens 50 → 70) in **slow-mo (0.6)**, **the street splits in glowing
cracks** (6 / 9 / 12 m, in the aura colour), **24 chunks of asphalt and rock tear out and hang in the air** around
him, orbiting, his **aura shell ignites** (a flickering skin of light hugging his body, licking upward, streaming
behind him in flight) and **his hair floats, its tips glowing** (it stays dark teal: only the glow changes). Then he
shouts and **the energy bursts out**: a shock ring (F02, 30 / 45 / 70 m) that **pushes cars back, ragdolls the crowd
and shatters windows** (D01), the rocks drop in puffs of dust, the cracks flash white-hot and cool over 6 s, a beat
of deeper slow-mo, the lens kicks and pulls back while the ring races out.

| Form | Key | Speed | Damage | Effect size | Aura | Transformation |
|---|---|---|---|---|---|---|
| Base | same key again | × 1 | × 1 | × 1 | white-gold #fff1c8 (no shell) | power-down 0.6 s, no cinematic |
| **Ascend Gold** | 1 | × 1.5 | × 1.6 | × 1.3 | warm gold #ffd35a | 1.6 s |
| **Ascend Blue** | 2 | × 2.2 | × 2.5 | × 1.7 | cold blue #5cc8ff | 2.0 s |
| **Ascend Violet** | 3 | × 3.5 (dash ≈ 1470 m/s) | × 4 | × 2.2 | crackling violet #b06bff | 2.6 s |

Speed scales flight, dashes and lunges; damage scales punches, combos (H03), ki blasts and the beam (H02); effect
scales rings, craters, flashes. **Violet extras**: lightning arcs dance around him while it builds; at the burst **six
bolts strike the nearest cars / props within 40 m** (E03 strikes: cars burn, people x-rayed) and **the trees in a
60 m ring are flattened**. **Over water** the burst is a splash, a ring wall of spray and **a disc of spray racing
out on the surface below him** (works from up to 60 m above the sea). In the air (> 20 m) it is an air burst.

- **The world answers** (surprise): **Gold**: dust motes, leaves and gold sparks within 50 m drift slowly UP the whole
  time he hovers. **Blue**: lakes, the sea and puddles under him ripple outward in rings. **Violet**: **a slow vortex
  of dark cloud forms 400 m above him** (a 260 m spiral disc with a glowing eye), drifts after him and **pulses
  violet with every bolt**.
- Invulnerable and hovering in place during the transformation; **any move / attack key after 0.5 s skips straight to
  the burst** (the shot ends at once). **A second form key during a transformation chains into it**: Gold → Blue →
  Violet in a row, each burst bigger. **X / 💥 / pad Y = the aura burst again** (the current form's ring, no form
  change; in base a white-gold flare). The form stays until changed: R keeps it, `hero form base` clears it.
- Nothing recompiles when switching forms (colour and strength are uniforms). +1 draw call for the shell while in a
  form, +3 during a transformation (rocks, cracks, vortex).

Controls: PC 1 / 2 / 3 (the same key again = base) · X burst. Pad SPECIAL3 (D-pad ↑) tap = next form (hold = Sky Orb)
· Y burst. Phone POWER tap = next form (base → gold → blue → violet → base) · **POWER long-press = a radial of the
forms by colour** (GOLD / BLUE / VIOLET / BASE + 🪄 PUPPET, which used to own the long-press) · 💥 burst.

| Command | Effect |
|---|---|
| `hero form gold` · `hero form blue` · `hero form violet` | the full transformation (1.6 / 2.0 / 2.6 s: cinematic shot, cracks, rocks, aura, burst). During one: chains into the next |
| `hero form violet fast` | straight to the burst (no camera cut, no slow-mo): for chains in a script |
| `hero form base` · `hero form gold` (while gold) | power down (0.6 s) |
| `hero form next` | the next form of the cycle |
| `hero form violet quiet` | the form at once, aura lit, no transformation and no burst (bookmarks restore this way) |
| `hero burst` | the aura burst of the current form (no form change); during a transformation = skip to its burst |
| `hero status` | adds `{ form, formPhase: idle\|transform\|down, formTarget, formT, formDur, aura, formBursts }` |

`gca.json().features.hero.form` = the form (`'violet'` from the first frame of its transformation);
`gca.json().features.heroForms` = `{ form, phase, target, t, dur, queued, aura, shellDrawn, speed, damage, effect,
transforms, bursts, skips, chains, powerDowns, bolts, lastBurst: { form, at, reach, ground, water, bolts }, rocks,
cracks }`. Event `heroForm { form, phase: start|burst|down|burstOnly, position }`.

**Scene "Triple ascend" (14 s, not filmed yet):** `dusk; hero at downtown agl 0; wait 2; hero cam orbit; wait 1; hero form gold; wait 3; hero form blue; wait 3; hero form violet; wait 4`
— three transformations in a city street, each burst bigger: gold cracks and rising rocks, the blue ring throwing
cars, then Violet's lightning hitting six cars, windows bursting outward and the cloud vortex forming overhead.
**Scene "Ascend over the sea":** `day; ship liner at sea heading e speed 18; wait 4; hero; wait 1; hero fly s agl 20 speed 60; wait 3; hero stop; wait 1; hero form blue; wait 4`
(he hovers 20 m over the open sea beside the liner: blue ripples ring out under him, then the burst throws a disc of
spray across the water).

### H05 · Hero vs planes & ships: grab, throw, ride, punch through, PUPPET, lift ships

**Kestrel (the ki hero, `hero`) takes planes apart from the outside, and lifts ships out of the sea.** Everything works
on the P04 sky planes (any of the hundreds of flights; a far one is made real at once). **Ships** are T7's fleet
(`ships`, `ship spawn <type>`): every ship can be lifted, thrown, snapped and puppeted (`hero status` → `ships.api`
lists the fleet hooks this build has: `list grab split damage ram`).

**GRAB / CARRY / THROW.** E grabs a plane whose surface is within 30 m (or dashes to the one under the crosshair,
≤ 800 m) by the nearest point of its body: wingtip, nose, tail, engine. A violet ki tether runs from his hand to the
grip. He flies at most the type's carry speed (prop 300, bizjet 200, airliner 140, jumbo 110 m/s × form) and turns at
most 90 … 20°/s; the plane **trails behind the motion and swings around the grip** (grab a wingtip and circle: the
jumbo swings round him like a hammer; hovering, it hangs). Ctrl / DOWN swings it below and ahead: **drag it nose-first
into the ground** (he lets go 4 m above contact). E / click throws it where he aims (hero velocity + aim × 95–160 m/s
× form, tumbling); a building / the ground / another plane under the crosshair within 3 km bends the arc onto it.
Hold right mouse / ALT 1 s = **snap it in half** (slow motion, cabin spill). Swing it into a tower: it crashes there
(physical breakup). Thrown planes far away still hit: D01 impact + `planeImpact` + total breakup fireball.

**RIDE.** Land on a plane's top at < 40 m/s relative speed (or E within 5 m above it): he stands on the wing /
fuselage / tailplane in the plane's frame at 900 km/h, leaning into the wind, speed lines streaming past, the horizon
leaning with the bank. WASD walks (BOOST runs), Ctrl crouches, Space jumps clear, E **lifts the plane he stands on**.
Click punches what he faces: **an engine within 6 m tears off its pylon** (engine blast, he is blown off and
recovers; the last engine = it rolls over and goes down), **a wing breaks off and he rides the falling wing**, the
fuselage = **PUNCH THROUGH** (joints within 5 m break, panels / cushions / paper burst, passengers tumble out as
ragdolls, he falls through and out below), the tailplane snaps the tail. Q stomps through the roof.
**Engine sniping:** the soft lock on a plane within 3 km snaps to the engine nearest the crosshair; ki blasts home
on that engine and tear it off.

**SHIPS (slice D).** E on a hull within 40 m (or dash to the ship under the crosshair, ≤ 1.5 km): he plunges in beside
it and **lifts it out of the sea from under the keel** (speedboat 30 m/s up … tanker 4 m/s, × √form) while the water
**pours off the hull in sheets** and crashes back as mist; the sea collapses into the hole it leaves (a low water wall).
His form caps the mass: base form ≤ 600 t, Gold ≤ 20 kt, Blue / Violet any ship (the command powers up by itself).
Then he flies with it over his head (carry caps by type: speedboat 220 … tanker 40 m/s × form): the hull **sways
like a balanced broom** against his acceleration and swings bow-first into his flight. E / click **throws it** where
he aims (tanker 60 m/s × √form, tumbling end over end; a target within 3 km bends the arc onto it; it can even be
hurled straight out of the lift). It flies on his ki until it lands, 3 km away or more: **on the sea a water WALL**
(spray curtains the length of the hull, up to 150 m, falling back as rain and rolling mist, rings and foam), **on
land a fireball** (tankers: huge), dust and the shock ring, D01 impact r ≤ 40 m, an SH03 hole, a long hull breaks in
two on a hard landing; on a shore the end over the water throws its own wall. Ctrl / DOWN **slams it in** (he lets go
6 m above the surface). Hold right mouse / ALT 1 s **snaps it in two** (slow motion, sparks, steel, steam; SH03
`split`, else a D01 beam across midships cracks the hull and he keeps holding it).
**Ship PUPPET:** G on a ship (crosshair on the hull, or within 6° + its size, ≤ 10 km, any tier): a violet string
takes it; aim at a coast and G / click / 🪄 SEND sends it ramming there at flank speed through T7's helm (it beaches);
map → ship card → 🪄 Puppet: ram a coast; `puppet ship <id|nearest> to <target>` from any mode.

**PUPPET (G).** G on a plane in the 6° cone (≤ 10 km) picks it: the strings take it and it holds its course; aim at a
building, the ground or another plane (≤ 10 km, analytic beyond the streamed world) and G / click / 🪄 SEND throws it
in (the puppet cam rides it; C toggles plane cam ↔ hero cam; any attack takes the camera back). G with nothing in
the sights = the map flow (phone: POWER long-press with nothing in the sights = **tap a plane / ship on screen, then
tap what it crashes into**; POWER again = the map). Everything of slice C below works from any mode.

| Command | Effect |
|---|---|
| `hero grab nearest plane` · `hero grab 42` | he blinks beside it and catches it (the nearest point of its body) |
| `hero grab nearest ship` · `hero grab ship 12` | he blinks beside its hull at the waterline and lifts it out of the sea (too heavy for his form: he goes Violet first; a far ship: he blinks next to it and lifts it as soon as it is real) |
| `hero throw at downtown` (holding a ship) · `hero slam` · `hero snap` · `hero release` | throw the ship at a place (always connects) · slam it into the ground / sea below · tear it in two · let it fall |
| `hero throw` · `hero throw at downtown` · `hero throw at nearest plane` · `hero throw at 1200 -800` | throw where he aims / at a place, X Z, a plane (named targets always connect: a lob of ≤ 14 s) |
| `hero drag down` | he dives with it: the plane swings ahead and slams into the ground below; he pulls up |
| `hero snap` | snapped in half in his hands |
| `hero ride` · `hero ride wing left` · `hero ride wing right` · `hero ride tail` | onto the nearest plane (≤ 20 km): standing on top / the left / right wing / the tailplane |
| `hero punch engine 1` · `hero punch wing left` · `hero punch through` · `hero punch tail` | while riding (plain `hero punch` = what he faces) |
| `hero lift` | while riding: lift that plane (it becomes a carry) |
| `hero release` | drop it / jump off / let every puppet go |
| `hero puppet` · `hero puppet send` | G: pick the plane in his sights · send the picked one into the crosshair |
| `hero puppet nearest to downtown [cam off]` | the `puppet` command, strings from his hand |
| `hero status` | `holding {id,type,part,speed,dive}`, `riding {id,part,piece,crouch,speed}`, `puppets [...]`, `puppetPick`, `planes {grabs, throws, drags, snaps, impacts, rides, engines, wings, throughs, tails, picks, sends, dashes, ships}`, `ship {id,name,type,phase lift/carry,tonnes,speed,snapping}`, `ships {grabs, lifts, throws, snaps, slams, impacts, tooHeavy, thrown, api}`, `shipPick`, `shipPuppets [{id,name,ramming,age}]` |

**PUPPET strings (any mode).** Violet ki strings take any plane in the sky and fly it into anything: a place, a
spot, a tower, another plane, a ship marker, or **you**. It shudders as the strings bite, banks round, **holds its
height until the glide slope reaches 14°, then dives** at 1.3 × cruise and slams in (towers at 60 % of their height,
a place at the tallest building within 70 m, a building hit by the crosshair where it was hit). Turn rate 6 → 15 →
30°/s and escalating: **it always connects**. Impact = D01 impact (wingspan × 0.8) + total breakup fireball. A
parked plane is ripped into the air. **PUPPET CAM**: behind and above the plane, a wide slow-motion side shot 1.5 s
before impact, 4 s on the fireball, back to you. Up to 3 puppets.

| Command | Effect |
|---|---|
| `puppet nearest to downtown` · `puppet nearest jumbo to airport` | the nearest sky plane (type prefix optional) into a place |
| `puppet 42 to beach` · `puppet 42 to 1200 -800` · `puppet nearest to me` · `puppet 42 to plane 17` | a place / absolute X Z / you (live) / a mid-air |
| `puppet spawn jumbo to downtown in 16 [from n|ne|…|<deg>]` | a fresh jumbo 16 s of flight away, puppeted at once |
| `puppet list` · `puppet cam on|off` · `puppet release [id]` · `puppet pick [id]` | `[{id, name, type, target, targetKind, phase, dist, eta, speed, alt, age, brokenJoints}]` · cameras · let go · the map flow |
| `map act plane.puppet <plane>` | the 🪄 Puppet button of the map's sky-plane card |
| `puppet ship nearest to beach` · `puppet ship 12 to 1200 -800` | a ship rams a place / spot at flank speed (T7's helm, `ram` hook) · map: ship card → `ship.puppet` |

`gca.json().features.hero.puppets[0].dist` falls to the impact, `brokenJoints` > 0 after it;
`gca.json().features.puppet` = `{ puppets, cam, flying, hits, started }` in any mode.

**Scene "Puppet into downtown":** `day; hero at downtown agl 400; wait 1; hero puppet nearest to downtown; wait 25`
(violet strings from his hand, the chase cam rides it down, the wide slow-motion cut, the fireball, back to the hero).
Three from three sides: `puppet spawn airliner to downtown in 14 from n; puppet spawn jumbo to downtown in 16 from e; puppet spawn bizjet to downtown in 18 from w; wait 25`.
**Scene "Wing rider":** `sunset; hero at downtown agl 600; wait 1.5; hero ride wing left; wait 3; hero punch engine 1; wait 4; hero ride wing left; wait 2.5; hero punch wing left; wait 8`
(on the wing at speed, the engine tears off in slow motion and blows him clear, back on, the wing snaps and he rides it down).
**Scene "Jumbo toss":** `day; hero at downtown agl 300; wait 1; hero grab nearest plane; wait 3; hero throw at downtown; wait 8`
(he catches it, the pulled-back cam shows it swinging behind him, the throw, the throw cam watches it hit the towers).
**Scene "Tanker toss"**: `sunset; hero at beach agl 60; wait 1; ship spawn tanker ahead 700; wait 3; hero grab nearest ship; wait 9; hero throw at downtown; wait 12`
(he plunges in, the hull rises from the sea in a waterfall, he hurls it end over end, the throw cam rides it to the
towers: fireball, shock ring, slow motion). Or out at sea: `… hero grab nearest ship; wait 9; hero slam; wait 8` (the water wall).

### H06 · Inside the plane: board it, smash out, burst up, rip a wing off, bowl the seat rows, take the controls

**Kestrel (the ki hero, `hero`) gets INTO a flying plane and takes it apart from inside.** Any airliner, jumbo or
private jet in the sky (P04 traffic, a ghost you left behind, a fresh one with `hero board new jumbo`) that is still
intact. **F within 40 m of its fuselage** (phone: 🛫 BOARD THE PLANE): he swoops to the nearest window, punches it
in (glass everywhere, a short slow motion) and **tumbles over a seat row into the aisle** while the passengers scream
and brace. The sky plane becomes YOUR flight at the same pose and speed (mode `plane`, the assists hold it), and he
walks its cabin (the walker: real apparent gravity, anti-noclip, first / third person: C) as **the hero**: 1.3× faster,
5 m/s jumps, **Shift double-tap = shoulder dash** (12 m/s along the aisle, passengers flying). Riding a plane's roof
(H05), the **punch through** (or Q stomp) now **drops him into the cabin** instead. Damaged planes cannot be boarded
("too broken to board: ride it instead").

Inside: **click / J / pad RB punches** (a passenger in reach is thrown out of the seat; **a wall within 2.6 m along
your look = SMASH OUT**: the hull bursts, glass / panels / cushions / paper and mist, the decompression drags him to
the hole in slow motion and out; the plane (handed to the sky first) splits at his section and falls, passengers
tumbling out with him). **Q = BURST UP** through the roof at 60 m/s through a shower of panels (the section blown
apart). **Hold E 1.2 s facing a window over the wing = RIP THE WING**: the window pops, the wing tears in half (the
plane starts to roll, you feel it), 0.6 s later the whole wing goes and he **rides it down** (H05 ride: Space / E jumps
off). **F at the cockpit door = take the controls** (the hero is the pilot; there **Q shoves the yoke**: the plane
noses over into a jammed 25° dive and he gets up to watch it from the aisle; F gets up any time). **V = BLINK OUT**:
a flash, he is 25 m beside it with its speed while it flies on as a ghost (G03). **R** = out beside it, hovering. Thrown
out by anything else (X, a split, the crash of his own dive) he comes out as the hero too: the plane is never a trap.

**SEAT-ROW BOWLING.** A shoulder dash up an aisle above 9 m/s **tears every seat row it touches out of the floor**
(both sides of the aisle; whoever sits there flies with it) and keeps going while it hits rows: the torn seats tumble
ahead of him, ploughed along, and **pile up against the front bulkhead** in a jumble. Reach the front wall after 3+
rows and **the cockpit's joint snaps: the nose falls away in front of you** (slow motion, the door and panels blown
out, the pile spilling into the sky), then the open end sucks him out. **RESCUE:** while the plane is breaking up (a
joint gone, a wing failure, his nosedive), **hold E 0.5 s on a passenger** (phone 🫂 RESCUE): he blinks out under
the plane with them under one arm, flies down to the ground and sets them on their feet; they cheer, then wave.

| Command | Effect |
|---|---|
| `hero board nearest` · `hero board 42` · `hero board new jumbo` | into the nearest cabin plane (any distance; far ones are made real) / sky plane #42 / a fresh airliner \| jumbo \| bizjet 300 m ahead, 1.5 km up — straight in through a window (no swoop) |
| `hero smash out` | the wall beside him (the side he faces) bursts: sucked out, the plane splits behind him |
| `hero burst up` | up through the roof at 60 m/s, the section blown open (`traffic` still lists the falling plane) |
| `hero rip wing left` · `hero rip wing right` | to the window over that wing: it pops, the wing tears, 0.6 s later he rides the whole wing down |
| `hero pilot` · `hero walk` | to the cockpit and into the seat (mode `plane`, the hero flies) · up again into the aisle |
| `hero nosedive` | the yoke shoved forward: the assists hold a 25° dive, he gets up and walks back to watch |
| `hero blink out` · `hero blink out hover` | 25 m beside the plane with its speed / hovering (works from the aisle, a seat, the cockpit, mid-decompression) |
| `hero bowl` | from the rear of the cabin, dashing up the busiest aisle: the rows go, the pile slams into the front bulkhead, the nose snaps off |
| `hero rescue` | the nearest passenger under his arm: out under the plane, down to the ground, set down cheering |
| `hero cabin` | `{inside, pilot, phase, section, plane, candidate, overWing, nosedive, aboard, pile, noseGone, carrying, boarded, punches, smashOuts, burstUps, wings, blinks, dives, thrown, seatsTorn, noses, rescued}` (also `gca.json().features.heroCabin` and `hero status` → `cabin`) |

After `hero smash out` / `hero burst up` / `hero blink out`: `gca.json().mode === 'hero'` and the plane is still a
sky plane (`traffic` lists it: falling after a smash / burst, flying on empty after a blink).

**Scene "Inside job" (16 s, not filmed yet):** `day; fly jumbo agl 1200; wait 1; hero; wait 1; hero board nearest; wait 4; hero smash out; wait 3; hero beam charge 2 at nearest plane; wait 5`
**Scene "Bowling" (12 s):** `day; hero board new jumbo; wait 2; hero bowl; wait 4; hero blink out; wait 1; hero beam charge 2 at nearest plane; wait 4`
(the rows tear loose and tumble ahead of him, the pile hits the bulkhead, the nose falls away in front of him; out in a blink, the beam).
(you leave your jumbo as the hero, it flies on as a ghost; he swoops to its window and crashes into the aisle among
screaming passengers; the hull bursts, the decompression drags him out, the jumbo splits behind him; the Nova Beam
finishes it). **Scene "Rip it off":** `sunset; hero board new airliner; wait 3; hero rip wing left; wait 8` (the
window pops, the wing tears in half through the window, he is pulled out and rides the wing down).
**Scene "Dive and walk away":** `day; hero board new jumbo; wait 2; hero pilot; wait 2; hero nosedive; wait 6; hero blink out; wait 8`.

### H07-cloudhole · Cloud holes

What it is: a blast punches a **cloud-free disc** through the cumulus layer. The Sky Orb (H07) calls it after every
burst (`env.cloudHole(ax, az, r, seconds)`, absolute x/z). The hole tears open in ~1.2 s as a blast front: clouds
inside shrink away and the rim clouds are shoved outward into a ring wall. Then the sky slowly knits shut over
`seconds` (default 60). Two holes at most; a hit near an open hole widens that one. Fly through the gap: no whiteout
inside the hole.

| Command | Example / what it prints |
|---|---|
| `cloudhole [radius] [seconds]` | `cloudhole 600 90` → `cloud hole r 600 m at 1520 -3310 (absolute), closes over 90 s` (above the player) |
| `cloudhole at <x> <z> [r] [s]` | `cloudhole at 0 -1100 450 60` (absolute point) |
| `cloudhole status` / `clear` | open holes `[{"x":0,"z":-1100,"r":430}]` / close them all |

Filmable scene: `fly wraith agl 1500 speed 120; cloudhole 700 45; wait 1` then film looking down: the cumulus deck
blasts open around the plane and the ground appears through the ring, which closes over 45 s (`time 16` for a warm light).

### H07 · Sky Orb (giant energy orb)

**Kestrel gathers the light of the whole sky into one ball and throws it** (become the hero first: `hero`). He raises
both hands and **the light drains out of the world**: the sky, the sun and the fog dim to about half (a violet dusk,
more stars), **streetlights sag and stutter** within 400 m, and **threads of light pour in from every direction** (from
the ground, the sea and the clouds, 150–400 m out, 60 per second) into a ball above his palms that **swells from a
car-sized spark to a sun 100 m across in 4 s** (× the form's size: Gold 130 m, Blue 170 m, **Violet 220 m**), centred
1.2 radii above his hands, churning with plasma, humming so low the lens shakes. **The camera dollies back as it
grows** so the orb stays in frame (the crosshair stays the aim). Released before 1 s it fizzles.

**The throw**: two-handed overhead, along the crosshair, 60 → 90 m/s, no gravity, up to 6 km (then an air burst).
**Drop** (right mouse / ALT while holding, `hero orb drop`): straight down at 40 m/s. On its way it is **a gravity
well**: within 3 radii, cars lift off and circle it (traffic wakes up first), props and debris swirl, **people are torn
off their feet and orbit it**, and sky planes within 600 m lose control and fall into it. The camera stays where it
was and watches it go (move the mouse to take it back).

**First contact** (ground, a building, a ship, a plane, water) = **the burst**: a **dome of white light 1.8 × the
orb's radius (180 m at full; phones ≤ 120 m) rises over 1.2 s, holds 0.8 s and tears apart into holes over 1.5 s**,
swallowing the towers inside it; underneath it F01's huge blast (D01 hit of the whole dome: **towers collapse**, cars
die), **a shock ring rolls out to 4 radii (400 m)** flattening trees, flipping cars and emptying windows, people in
the ring are thrown, sky planes within 600 m are torn apart, **slow-mo 0.35 for 1.5 s** and a **wide shot from 2.5 dome
radii on the hero's side**. Then **a smoking crater bowl (0.6 × the dome: 108 m)** where the block was, **glowing
embers drifting up out of it for 20 s** like snow falling upward, and **the sky comes back within 2.4 s**. On water: no
crater: **a ring wall of water rises round the dome and a train of crests rolls out to 4 radii**; every ship in the ring (on water or from a quay burst) is **shoved outward and heeled over when the crest reaches her: boats capsize, a liner lurches**. **Down a volcano's throat** (within ~1.6 crater radii): E01 blows the mountain (paroxysm). The bowl smokes off its rim while the embers rise, and the burst punches a hole in the cloud deck above it (closing over 60 s) where the clouds support it. Contact high on a tower / a plane = an air burst (no crater).

Controls: PC **hold 4** (≥ 1 s, full at 4 s), aim with the mouse, release = throw · right mouse while holding = drop.
Pad **hold D-pad ↑ (SPECIAL3)**, release = throw · ALT while holding = drop. Phone **POWER long-press → ☀ SKY ORB**,
then **hold FIRE** to gather (drag to aim), release FIRE = throw · ⚡ ALT while holding = drop. One orb at a time (a new
one can gather while the dome still glows); no cooldown: the gather is the cost. R removes it and restores the sky
at once.

| Command | Effect |
|---|---|
| `hero orb` · `hero orb charge 4` · `hero orb charge 2.5` | gather N s (1–8, default 4: the full 100 m orb), then throw it at the crosshair |
| `hero orb charge 4 at downtown` · `… at nearest plane` · `… at 1200 -800` | gather while looking at that target, then throw it there |
| `hero orb drop` · `hero orb drop charge 3` | gather (default 4 s), then drop it straight down (while gathering: drop now) |
| `hero orb cancel` | let the light slip away (fizzle) |
| `hero status` | adds `{ orb: radius \| null, orbPhase: idle\|gather\|fly\|blast, orbCharge, orbLastDome }` (`orb` reaches 100 at a full base-form gather) |

`gca.json().features.heroOrb` = `{ phase, radius, gatherT, charge, speed, travelled, center: [x, y, z] absolute, dome,
blastT, dim, armed, well: { bodies, people, planes }, shipsRolled, orbs, blasts, fizzles, maxRadius, lastDome, lastReached }`
(`lastReached` = destructibles D01 reached). Events: `orbBlast { position, radius, ring, orb, water, air }`,
`powerSurge { position, radius, strength, seconds, source }`; `heroAction` kinds `orb`, `orbThrow`, `orbBlast`,
`orbFizzle`. God menu → Chaos → Hero → ☀ Sky Orb.

**Scene "City-block orb" (16 s, not filmed yet; tip: film it from `cam far`):**
`dusk; hero at downtown agl 500; wait 2; hero look downtown; wait 1; hero orb charge 4 at downtown; wait 10`
— the light drains out of the dusk sky, threads of light stream up from the streets into a 100 m sun over his head,
he throws it down: it drifts onto downtown dragging cars up into orbit, the white dome swallows three towers, the
ring races out and the towers come down; a glowing bowl with embers rising is left.
**Scene "Orb into the harbour":** `day; ship liner at sea heading e speed 18; wait 4; hero; wait 1; hero fly s agl 300 speed 120; wait 4; hero stop; hero orb drop; wait 12`.

### H08 · Blink & speed moves (blink, afterimage dodge, super-speed dash, blink barrage)

**Speed as a weapon** (become the hero first: `hero`). Every blink now leaves **afterimages**: glowing ki-coloured
copies of Kestrel frozen in his pose along the line, their horizontal slices smearing back as they fade (0.6 s).

- **Blink** (V / pad D-pad → / phone BLINK): to the crosshair's hit point pulled back 2 m (range 600 m × form speed,
  max 3 km), or 300 m along the look when nothing is hit. Never ends inside a building or under the ground. His speed
  is kept along the new look (blink out of a dash and keep flying). FOV punch +8°. ≤ 6 blinks per second.
- **Afterimage dodge** (double-tap A / D, flick the stick sideways twice, or A / D + Shift on foot): an 8 m sidestep
  (stopped by walls), a ghost left standing where he was (it is the decoy rivals aim at for 0.3 s).
- **Super-speed dash** (hold Shift / BOOST within 15 m of the ground or water): he drops to ~3.5 m over the street and
  accelerates to **360 m/s in 1.2 s** (× form: Violet ≈ 1260), hugging the terrain, steering ≤ 60°/s (look down = lower,
  look up hard = climb out, release = brake). Past 343 m/s: the sonic boom + vapour cone. **Behind him a corridor of
  chaos** rolls along: cars and trucks within 6 m somersault up and out of his wake, people spin off their feet
  sideways, windows burst down the street, trees and props topple, a **dust wall** rises; over water a wall of spray
  and **small boats capsize**. Walls in the way are smashed through.
- **Surprise: sonic glass rain**: past Mach 1 a glass facade beside him shatters **floor by floor** in the order he
  passes, and the glass rains down behind him, denting the cars below.
- **Blink barrage** (V on a car / person / prop / plane / ship within 60 m): the world drops to 0.05 speed and he
  blinks round it up to **5 times in 2 s** (V or FIRE at each stop), a punch frozen mid-swing at each stop with a
  ghost left behind; then time snaps back and **every hit lands in the same frame** from its own side (summed
  impulse, 1.5× damage): a truck goes up in one blast.

Commands:
- `hero blink` (crosshair) · `hero blink forward 300` · `hero blink up 80` · `hero blink nearest car` / `<place>`
- `hero dodge left|right`
- `hero dash <n|e|s|w|deg|to place> [seconds] [speed N]`, e.g. `hero dash e 6 speed 500` (a bare `hero dash [s]` is
  still the H01 air dash)
- `hero barrage <target>`, e.g. `hero barrage nearest car` (5 scripted stops, then all hits at once)
- `hero status` → `blink: { blinks, dodges, ghosts, dashing, dashPeak, wakeBodies, wakePeople, windows, boats,
  barrage, lastBarrage: { hits, kind, frame } }`

Filmable scene (12 s, "highway sonic dash"): `day; hero at highway agl 3; hero look e; wait 1; hero dash e 6 speed 500; wait 2; cam far`
— a wave of flipped cars behind a supersonic Kestrel. Barrage: `hero at downtown; wait 2; hero barrage nearest car; wait 3`.

### H09 · Rival fighter VANTOR (a boss with the hero's powers)

**Vantor**, an original rival: ash-grey hair tied back, a black sleeveless vest with silver trim, crimson forearm
wraps, a crimson aura. He drops out of the sky into a superhero landing (crater) and the fight is on, in the streets
and in the air. Fight him as the hero (`become hero`). Two bars appear under the top bar: **VANTOR** (HP 1000) and your
**STAGGER** (0–100). Nobody dies: at 100 stagger you are knocked out of the sky (1.5 s tumble), the meter resets, you
recover hovering and go again. HP 0: slow-mo, he crashes into the street, kneels, and blinks away in a crimson flash.

| He does | What you see |
|---|---|
| approach | flies in, or (40 %) blinks right next to you |
| rush | a punch exchange within 4 m; every 4th strike is a finisher that sends you flying ≥ 90 m/s (through towers) |
| zone | keeps 80–200 m, **5 ki blasts/s with ±4° aim error**: the misses keep going into the city, the planes, the towers behind you (he picks firing lines with a sky plane / tall tower behind you) |
| beam | plants 150–400 m away, charges 1.5–2.5 s, fires a **crimson Nova Beam** (2.6 km, sweeps ≤ 30°/s): a charged beam through an airliner's fuselage **cuts it in half**; buildings, ships, trees, people along it |
| beam clash | fire your Nova Beam (ALT) into his: the beams meet in a ball of light, your charge × form vs his pushes the point; when they stop the loser eats the blast |
| throw | rips a car / bus off the road and throws it (it explodes where it lands or on you), or grabs a sky plane by the tail and flings it at you on ki strings |
| dodge | sidesteps your attacks (35 % normal, 60 % brutal) |
| retreat | below 30 %: shoots 300 m up, then a meteor dive back at you |
| forms | 60 %: CRIMSON (burst, ×1.2 speed) · 25 %: **ECLIPSE** (dark aura, ×1.5 speed, more beams) and he **lifts the nearest ship out of the harbour** and hurls it at you (no ship near: a 30 m slab of road deck) |

Your damage on him (× your form's damage): punch 12, hook 18, uppercut / hammer 60, Storm Rush ≈ 120, ki blast 8,
Nova Beam 25/s × (0.4 + charge), Sky Orb 400, blink barrage 14 per blow, something big blown up next to him 80–200.
Your FIRE near him locks the combo on him (H03); ki blasts and the beam snap onto him within ~7° of the crosshair.
When either of you is launched above 60 m/s through buildings, each one crossed (≤ 3) takes a hit with dust on both
sides; above 150 m/s the floors above the hole give way (towers can topple).

Commands:
- `rival spawn` (60 m ahead of the hero) · `rival spawn at <place>` (e.g. `rival spawn at downtown`) · alias `vantor`
- `rival off` (every rival object removed) · `rival hp 25` (set HP %, triggers the forms) · `rival form crimson|eclipse`
- `rival difficulty easy|normal|brutal` · `rival beam` · `rival throw [car|plane]` · `rival heave` (ship / slab)
- `rival status` → `{ on, hp, hpPct, form, state, distance, difficulty, stagger, misses: { blasts, beam, planes,
  buildings, ships }, knockdowns, hitsTaken, defeats }` (also `gca.json().features.rival`, + `line`, `dodges`,
  `clashes`, `throws`, `lastThrow`)
- Spawn menu: Characters → Rival fighter (Vantor); god menu Chaos → Hero: spawn / send away.

Filmable scene (35 s of AI fight, let the text timeline pick moments):
`day; hero at downtown agl 50; rival spawn at downtown; wait 30; cam far`. Eclipse + ship: `hero at harbour agl 30;
rival spawn at harbour; wait 6; rival hp 24; wait 10`. Beam clash: `rival beam; wait 2; hero beam charge 2 at rival`
(aim your beam back at him while his fires).

### O01-glow · Liquid light: glowing rivers & lakes

What it is: biomes whose water glows (`BiomeDef.water.glow` 0..3: the Neon titan forest B26 = 3, pink and violet;
the Neon Realm B23 and the Violet forest B14 = 0.8) light their **rivers and lakes from within at night**: emissive =
the biome's shallow water colour × glow. A river carries its own biome's glow (it lights up where its biome begins and
goes dark where it ends, whichever biome you watch it from): brightest along the current's streaks, **pulses of light
rolling downstream** at the current's speed (~150 m apart), white-hot rapids, foam and dam-burst surge crests. Lakes
glow all over with a bright shallow rim and a slow shimmer; seas in those biomes glow only along their shallow shores
and foam lines. B26 and B23 are eternal night (W07 neon sky): always glowing; B14 glows after dusk (`night`).

The touch: **rings of light** race out across glowing water from every splash (cars, wrecks, crates: the bigger and
faster, the wider), every stone skip of a car and every blast on the water (radius → ring size), 4 at once, slowed by
slow-mo. Nothing to press: drive, fly or blow something up into glowing water.

| Command | What |
|---|---|
| `water` | in a glowing biome adds `liquid light: rivers and lakes here glow ×3.0 (glowing now)` (or "at night") |
| `gca.json().features.water.glow` | the camera biome mix's water glow, 0..3 (smoothed) |

Filmable scene — "Liquid light": `biome go neontitan car; wait 4; shore river speed 32; wait 8` — the car runs down
the bank into a pink river of light: rings of light ripple out from each skip and the splash while pulses of light flow
past downstream.

Filmable scene — "Light burst": `biome go neontitan car; wait 4; shore river speed 0; wait 3; cam orbit; surge 60;
wait 8` — the blast rings the river with light and the surge's crest burns white-hot as it rolls downstream.

### O01 · Seas, lakes & rivers

What it is: **water anywhere, at any height**. Seas (the Halcyon Sea next to the city, noise seas further out) sit at
0 m; **lakes sit at any altitude** (4 m up to the high ranges: glacier lakes, tarns, ponds) and **rivers** (30–140 m
wide) wind along valley floors at their own level, flowing toward the sea at 2–6 m/s. The ocean surface (Gerstner
waves, glitter, turquoise shallows, foam) follows you: within 3 km of a sea it is the sea; near a lake (no sea within
3 km) the same water **moves up to the lake's level** (masked to that lake, never over the valley below; distant seas
keep drawing at 0 m). Lakes always wear the ocean palette (turquoise by day, ink at night, biome tints).

Arriving at a lake (the ocean grid moves up to it) shows a toast once per lake: `🏞️ Heron Tarn · lake at 1,412 m`.
Quality: low keeps the moving surface on the seas only (lakes flat, rivers flat strips); medium bakes the water mask
at 128²; high at 256² plus mist and spray drifting off the rapids near the camera.

**Rivers are drawn**: glossy murky-teal water strips (one per 2 km block, the 6 nearest blocks within 2.6 / 4.2 /
6.5 km by quality) with ripples racing downstream at the current's speed, white rapids streaks (slope > 1.5 %, gorge
sections of narrow rivers, choppy mouths) and lacy bank foam; they meet the sea at the shoreline.

**Dam-burst river** (the spectacular touch): any blast of radius ≥ 40 m on (or next to) a river throws a **60 m water
column** with a ring curtain, the spray **falls back as rain** on the banks (short local rain burst when you are
within 1.5 km), and a **1.5 m surge mound rolls downstream for 10 s** (white churning crest, the strip visibly lifts)
**sweeping cars, props and debris along** at ~11 m/s.

Water behaves: hit it fast and flat and **the car skips like a stone (2 skips)**, then **floats nose-up for 4 s,
sinks for 8 s trailing bubbles** and resets (no instant reset any more, any water at any height). Any body (car,
debris, props, ragdolls) that hits water above 15 m/s throws a splash (size ∝ ∛mass); in shallow water (< 3 m) a
white **spray wall** (150 km/h into a bay = ~15 m high); driving fast through shallow water throws a rooster tail;
rivers grip 0.45 and drag. Jets skimming a river throw spray (the river is water now). No new keys.

| Command | What it does / prints |
|---|---|
| `water [km]` | `water: Halcyon Sea (sea, level 0 m) 1.2 km S · Heron Tarn (lake, 1,412 m) 9 km N · river (64 m wide, 3.1 m) 2.4 km E` + what you are on (level, depth, river current) + which body the ocean grid shows |
| `shore sea\|lake\|river [speed N]` | car on the nearest shore of that kind, facing the water, at N m/s (default 25). `lake` picks a high lake (≥ 300 m when one is within 40 km) and its best launch bank (downhill run to the water) |
| `fly <type> [agl N] over lake\|river` | (the `fly` command's `over` option) `over lake`: 1.2 km before the nearest high lake, heading straight across it; `over river`: 1.5 km upstream on the nearest river, flying downstream (the river bends: hold the heading). Low agl = terrain-following, e.g. `fly viper agl 6 over river` |
| `surge [radius]` | a demolition blast (radius 48 m default, 40–120) on the nearest river within 4 km: the dam-burst column + rain + surge. Alias `damburst` |
| `lanes [km]` | shipping within 20 km: `lane.<cell>.<k>` (open / coastal, length, heading, min depth, ends ABSOLUTE), harbours (`harbour.<cell>`, berths, 20 m at the quay; Coastline Harbour = `harbour.lakecity`), anchorages (`anchorage.<cell>`, the Halcyon Anchorage `anchorage.halcyon`: depth, offshore distance, carrier spot). Aliases `shipping`, `harbours`, `anchorages` |

State: `gca.json().features.water` = `{ here: {kind, level, depth, body} | null, grid: {id, level, name}, car:
'dry'|'float'|'sink'|'done', entries, lastEntry: {kind, speed, mass, depth}, bursts, rivers: {blocks, drawn, tris,
pending, surges} }`. Event `waterEntry {position,
velocity, mass, depth, kind}` (LOCAL position on the surface) fires once per entry.

Teleport: Tab → Teleport → **Seas & sites** lists the seas (W01), the 5 nearest lakes (on their best bank), the
nearest river bank, harbours (on the quay facing the sea) and anchorages ("Anchorage n", 150 m above the spot).

Shipping (for ship scenes, SH01–SH05): lanes are straight runs 3–9 km long through water ≥ 20 m deep (8 km sea cells
with ≥ 35 % of their area deeper than 25 m get 1–3); harbours sit on straight open coasts (one per ~20 km of shore)
with a basin dredged to 20 m in front of 2–6 berths; anchorages (one per ~3 sea cells, ≥ 40 m deep, ≥ 3 km
offshore) are where carriers wait. The Halcyon Sea always has the Halcyon Anchorage and the Coastline Harbour.

Filmable scene — "River burst": `day; weather clear; shore river speed 0; wait 3; cam orbit; surge 60; wait 8` — the
column erupts in front of the car, rain patters on the bank, the surge lifts the river and carries the car off.

Filmable scene — "Lake launch": `day; weather clear; shore lake speed 45; wait 1; turbo on; wait 6` — the car runs
down the bank, flies off, skips twice across the lake, bobs nose-up, then slides under in a column of bubbles.

### O02 · Islands everywhere

What it is: **every sea is dotted with islands, and they are real ground** (terrain tiles, colliders, shading, trees,
the horizon ring, the turquoise shallows round them): you can drive them, belly-land on them, plough into them. Five
kinds, one candidate per 4 km of open sea (≥ 1.2 km from any shore; a sea point is never far from one):

- **archipelago** — 5–14 palm islets over ~3 km, channels between them wide enough for a liner;
- **volcanic** — a dark cone 1.2–3 km across, 300–900 m high, ash and basalt above a green apron, black-sand beaches,
  a sulphur-yellow crater on top **and a steam plume** leaning with the wind (the 2 nearest within 14–36 km by
  quality; lit orange from the crater after dusk). **The home volcano** sits ~10 km south-west of the city (its plume
  is on the horizon from the beach);
- **sandbar** — a white bar 1.5–4 km long, 40–120 m wide and 1.5 m high, a shoal all round (ships run aground);
- **cliff** — a grassy plateau 60–140 m up with sheer sides, wind-bent pines on top and a **red-and-white lighthouse**
  near the seaward edge (lantern glowing, beam sweeping at night). Hit it (crash, weapon, explosion, `island lighthouse
  topple`) and the tower hinges over the cliff into the sea with its beam still turning: brief slow-mo, the lamp sparks
  out on impact, steam and a 40 m splash. Restore destruction puts it back;
- **resort** — a low lawn island with a white beach ring, palms, 3–6 pastel **hotel towers** 20–60 m tall (glass
  lobbies, balconies, windows lit at night) that topple or pancake like any D03 tower, pools that glow aqua after dusk,
  a marina pier with a T-head and moored boats, and a **real S02 island airport**: a 1.6 km runway on a level 2 × 0.44 km
  pad (it pokes out into the lagoon as a reclaimed tab on shorter islands), taxiway, apron with a bizjet, an airliner and
  the three fighter jets, a small terminal, tower, hangar and fence — every resort island is in `airports` (id
  `isl.<key>`, type `island`), so `airport go`, `airport takeoff`, `airport fly` and the sky traffic use it.

**Ferry quays** (resort + cliff islands): a 180 m concrete quay with bollards, lamps (and a ticket kiosk on resorts) at
the waterline — on the hotel side of a resort, at the foot of the cliffs on the city side of a cliff island — with two
90 m berths in a basin dredged to 20 m. They are O01 harbour records (`lanes` lists them as `harbour.isl.<key>`, "<name>
Ferry Quay") and Teleport places (`island.<key>.ferry`, standing on the deck facing the berths).

The structures appear on the islands within 8 km of you (3 lighthouses + 3 resorts at most). The painted islands off
the city beach are gone: every island you see is real ground.

Islands are seeded (same seed = same islands) and never sit on Lake City's ferry crossing; the 12 nearest are in
Teleport → Islands (`island.<key>`), so every island is also a `fly … target`.

| Command | What it does |
|---|---|
| `islands [n] [type]` | the nearest islands: `#key name type distance bearing · size`, e.g. `islands`, `islands 5 volcanic` |
| `island [key\|name\|type\|nearest] [info]` | one island: type, size, peak, ring / biome, centre (ABSOLUTE), where `go` puts you |
| `island <…> go` / `air` | teleport to its arrival pose (black-sand beach under a volcano, a resort's runway threshold, the end of a sandbar looking along it, a cliff top facing the sea, an islet beach) / 500 m above it; alias `isle` |
| `land [sandbar\|resort\|name] [prop\|jet\|airliner\|jumbo]` (= `island land …`) | a plane on final approach to the nearest sandbar (default) or resort runway: 900 m out, 26 m above the water, gear down, idle; `gear` raises it for a belly slide |
| `island <resort\|cliff\|key\|name> ferry` | on that island's ferry quay deck, facing the sea (resort / cliff islands) |
| `island <resort\|key\|name> airstrip` | its S02 airport: id, runway length / heading, pad elevation (then `airport go isl.<key>` = the car park, `airport takeoff isl.<key>` = lined up on the runway) |
| `island <lighthouse\|cliff\|resort\|key> topple` | the cliff lighthouse falls toward the open sea / the tallest hotel of a resort falls (needs the island within 8 km) |
| `teleport island.<key>` | any listed island (Teleport → Islands) |

Targets: `fly jumbo target island volcanic in 14` (into the crater), `target island sandbar`, `target sandbar`,
`target archipelago`, by name: `fly airliner target sulphurcrown`, and the structures: `fly jumbo target lighthouse in
10` (the nearest cliff-island lighthouse, aimed 40 % up the tower), `fly airliner target hotel in 12` (the tallest hotel
of the nearest resort, aimed at its lower floors).

For other lanes: `ctx.terrain.islandsInRect(minX, minZ, maxX, maxZ, seed?)` → ABSOLUTE records `{ key, type, name, ax,
az, R, peak, craterR, rimY, floorY, runway, islets, … }` (E01 wraps the volcanic ones: `erupt island` drops a flank of
the home volcano into the sea); `ctx.terrain.islandAt(x, z, reach)` (LOCAL); pure `shoalAt(ax, az)` in
src/terrain/gen/islands.ts (SH03 groundings). `gca.json().features.islands` = how many within 25 km by type, the
nearest, the one you are on, which volcanoes are smoking, `built` (lighthouses / resorts standing near you).

Filmable scenes:
- "Sandbar belly slide": `day; land sandbar airliner; wait 3; gear; wait 14`
- "Lighthouse topple": `night; island lighthouse air; wait 4; fly jumbo target lighthouse in 10; cam director; wait 16`
- "Hotel lobby": `day; island resort air; wait 4; fly airliner target hotel in 12; wait 16`
- "Into the crater": `day; fly jumbo target island volcanic in 16; cam director; wait 18`
- "Island hopping": `day; island resort go; wait 2; islands`
- "Island airport departure": `day; island resort airstrip; airport takeoff isl.<key> airliner; wait 20` (key from `islands 5 resort`)
- "Ferry quay": `sunset; island resort ferry; wait 3; cam orbit` — or drive off the end of the quay into the 20 m basin
- "The volcano wakes": `day; island volcanic air; wait 3; erupt island`

### P01 · Fighter jets (Viper, Hammerhead, Wraith)

Three original fighter jets, parked in three hardened shelters past the jumbo stand at the start airport (noses
out) and on the jet stands of every other airport (S02), flyable from the first second. Small, loud and absurdly fast
next to the jumbo:

| Jet | Maker | Top speed | Character |
|---|---|---|---|
| `viper` | Saltworks V-1 | 1,900 km/h | light single-engine dogfighter, sand + coral, mint fin flash; rolls ~270°/s |
| `hammerhead` | Brightwater HX-2 | 1,750 km/h | heavy twin-engine striker: flat "hammerhead" forebody, twin fins canted 25°, 8 pylons |
| `wraith` | Lumen W-9 | 2,450 km/h | stealth interceptor: forward-swept wings, V-tail, serrated nozzles, flies dark at night |

- **Afterburner**: throttle past 92 % lights a blue-white cone with shock diamonds (3–9 m) and ×1.55–1.65 thrust;
  the camera kicks when it lights. Without it a jet tops out at 62 % of its top speed (the Wraith still supercruises).
- **Speed brake**: B in the air (or `speedbrake 2`): a panel opens on the spine, ≈ 9 m/s² of braking at 900 km/h.
- **Assists**: no bank or pitch limits: full stick held = an endless roll or loop; let go below 75° of bank and the
  jet holds that bank, past it the wings roll level at 120°/s. Ceiling 12 km.
- **Mach 1** (1,235 km/h): event `sonicBoom` once per crossing; below 60 m over 1,000 km/h a rooster tail of dust
  (land) or spray (sea) follows the jet.
- **Stores**: the Viper carries two missiles on its wingtip rails and two rocket pods, the Hammerhead four missiles,
  two bombs and two cluster bombs on pylons; the Wraith keeps its six stores in internal bays. Weapons fire from these
  hardpoints (X01 mounts `gun`, `pod*`, `belly*`).
- **Any airport is home**: board a jet at another airport (F next to it, or `airport board viper`) and R / Respawn
  puts it back on THAT stand ("back at …"), Retry in air drops it 9 km out on that airport's final
  approach; leave it on its stand and it shows up parked there again.
- **Jet blast**: within 22 m of the ground, the exhaust of any working jet (fighters, bizjet, airliner, jumbo) is a
  cone of hurricane behind the tail, longer with power (Viper dry ≈ 34 m, with afterburner ≈ 43 m, airliner at
  take-off power ≈ 65 m, jumbo 95 m): it throws loose bodies (your parked car, debris, wreck pieces, knocked props),
  wakes traffic cars into physics so they tumble, makes the traffic around it panic, and drags a dust storm (over
  land) or a spray wake (over water) behind the plane. At idle it stays calm.
- **Cook-off**: when a jet explodes or crashes, every loaded store goes off one by one, 0.2–0.8 s apart, along the
  wreck's fall line (Viper 4, Hammerhead 8, Wraith 6 secondary blasts; events `cookOff` + `planeExplosion` kind
  `secondary`).

| Command | Effect |
|---|---|
| `fly viper` · `fly hammerhead agl 300 speed 900 kmh` · `fly wraith agl 40 speed 1300 kmh over sea heading w` | start in the air (aliases: `fighter`, `striker`, `stealth`) |
| `switch wraith` | swap to another jet mid-air (same place and heading) |
| `runway viper` | lined up on the start airport's runway, engines at 60 % (full throttle = afterburner take-off) |
| `afterburner on` · `afterburner off` | light / cut the afterburner (aliases `ab`, `reheat`) |
| `speedbrake 2` · `speedbrake off` | speed brake out for 2 s / in |
| `hook down` · `hook up` | the tail hook (carrier traps come with SH05) |
| `become plane.viper` · `spawn jet.hammerhead` | Become a jet in the air · park one at the crosshair (drive up, F to board) |

`gca.json().features.jets` = `{ flying, afterburner, speedBrake, mach, kmh, hook, blast }` (`blast` = jet blast cone
length in m, 0 = none). The flight telemetry also
carries `ab`, `speedBrake`, `mach`.

Keys: the usual plane keys (W/S pitch, A/D roll, Q/E rudder, Shift/Ctrl throttle, G gear, 1–2 engines, M/T explode
middle/tail). Gamepad: A (BOOST) held = afterburner (on a stopped jet = AIRBORNE), B (BRAKE) = speed brake / wheel
brakes. Phone: the top 8 % of the throttle slider is the red AB zone, SPEED BRAKE (hold) on the right, 🔥 AB chip in
the top bar.

Proven scene, "Wraith boom run": `day; fly wraith agl 40 speed 1300 kmh over sea heading w; wait 6; cam orbit`.
Afterburner take-off: `runway viper; afterburner on; wait 5; pitch up 3; wait 6; cam orbit`.
Cook-off chain: `fly hammerhead agl 400; wait 2; explode; wait 6`.
Jet blast spray wake: `day; fly hammerhead agl 6 speed 500 kmh over sea heading w; afterburner on; wait 4; cam orbit`.
Jet blast vs traffic: a low afterburner pass (`agl 5`) along a busy highway tosses the cars behind the tail.
Fly from another airport: `airport fly wraith nearest military stand; wait 2; throttle max` (crash it, then R: back on
that base's stand).

### P02 · SHOOT DOWN (fighter-jet intercept)

In a fighter jet, put any sky plane under your nose: a yellow **diamond** snaps onto it ("Airliner · 6.4 km · L").
Press **L** (pad: D-pad ←, phone: the SHOOT DOWN button on the right, or the map card **✈ Shoot down**) and the
autopilot takes the stick:

1. `pursue`: full afterburner when it is far (> 8 km), a wide **conversion turn** around to its tail when you start in
   front of it (it never flies through the target: head-on it breaks out sideways and passes 0.6–1.2 km off its nose),
   lead pursuit once behind it; ahead of it flying its way, it slows down beside its line and lets it pass.
2. `close`: on its six it **brakes hard** (speed brake out, engines rumbling down) along a braking curve and slides
   into the firing slot **250 m behind and 12 m above** it, matching its speed exactly.
3. `slot`: inside the slot window (≤ 70 m off, ≤ 10 m/s, ≤ 8°) for 1 s →
4. `cine` (2.6 s, slow motion 0.6): an over-the-shoulder shot past your canopy, the target growing in the lens,
   letterbox bars, caption "TARGET · Airliner · 250 m · YOUR CONTROLS".
5. `yours`: bars away, the stick is yours (a 2 s slot assist holds it steady until you move the stick), the target is
   **locked**, the gun is up (cannon / minigun under 600 m, the heat-seeker further out). The first time the pipper
   settles on it: a 0.15 s **breath** at 10 % speed with a heartbeat thump. Kill it within 10 s: slow motion, a
   "SPLASH" callout and **HIT PLANE CAM** on offer (chip / C).

Typical run: **30–60 s** from the press to YOUR CONTROLS (today's sky traffic is 2–7 km away). Radio-style callouts
narrate it ("TALLY ONE · AIRLINER · 6.4 KM · CONVERTING TO ITS SIX", "ON ITS SIX · SPEED BRAKES · CLOSING", "IN THE
SLOT", "SPLASH · … · KILL 3"); kills are counted and saved.

- **From any plane or none**: in a civil plane L swaps you into a Viper on the spot first; from the car, on foot or as
  the hero (map card **✈ Shoot down**) you arrive in a Viper 4 km behind the target at its height, already closing.
- **Take over**: any stick input over 30 % for 0.25 s turns the autopilot off ("AUTOPILOT OFF"); the target stays
  designated, L resumes. L again = cancel; while it flies you in, look at another plane (within 5° of the view centre,
  the label shows "L → Jumbo 747") and L switches onto it. V = next plane (by angle from the view centre; while
  intercepting it retargets). RAM / WATCH IT and SHOOT DOWN cancel each other (one autopilot at a time).
- **Failures**: the target hit by something else → "TARGET DOWN"; it vanished → "TARGET LOST"; under 60 m above the
  ground → "TOO LOW — RAM IT?" (a 💥 RAM IT button for 6 s); a nuke on its way to it → "NUKE INBOUND" and WATCH IT takes over; terrain ahead → it
  climbs first ("TERRAIN"); 180 s pursuing / 60 s closing → "COULDN'T CATCH IT" (within 700 m behind: the CINE anyway).
  A target slower than your jet (prop planes) gets a 400 m slot, flaps down and S-turns to stay behind it.

| Command | Effect |
|---|---|
| `shootdown nearest` · `shootdown 3` | SHOOT DOWN the nearest sky plane / plane #3 (`traffic` lists them). Not flying: you become a jet 4 km behind it |
| `shootdown off` | cancel (alias `intercept`) |
| `shootdown nearest with wraith` · `… with hammerhead` | use that jet (swaps / spawns it first) |
| `shootdown nearest slot 400` | a different slot distance (80–1500 m) |
| `shootdown setup` | the Codex demo: a Viper 5 km behind and 1 km beside an airliner, the diamond on it (then `shootdown` or L) |
| after YOUR CONTROLS: `trigger 2` · `trigger alt` + `trigger tap` | fire the gun 2 s · fire the locked missile (X01) |

`gca.json().features.intercept` (also `fstate intercept`) = `{ phase, targetId, target, range, slotErr, dv, e, t, slot,
slow, autopilot, cineT, handT, lock, kills }` while it runs (`phase`: `pursue` → `close` → `slot` → `cine` → `yours`),
`{ phase: 'off', candidate, designated, kills }` otherwise. Events: `shootdown.phase`, `shootdown.kill`,
`shootdown.breath`. God menu: Weapons → Jets → "SHOOT DOWN the nearest plane".

Proven scene, "Shoot it down": `fly wraith agl 1800 speed 900 kmh; wait 1; shootdown nearest; wait 45; trigger 2.5;
wait 2; watch hit` (poll `fstate intercept` and fire as soon as `phase` is `yours`; ≈ 60–80 s of footage).

### P03 · Jet weapons (cannons, heat-seekers, rocket pods, bombs · per-part plane damage)

The three fighter jets fight. Flying a Viper, Hammerhead or Wraith, the weapon list is the **jet loadout**: the jet's
own cannon first, then its own stores (the Viper's rails and pods, the Hammerhead's bombs…), then every other jet store
and the X01 weapons. Everything is available in every jet (god mode). Every hit on a plane — yours or a sky plane —
damages **the part it hits**: engines catch fire and tear off, wings split, tails come off, fuselages break in two.

| Weapon id | What it does |
|---|---|
| `cannon20` (Viper) · `cannon25` (Wraith) · `cannon30` (Hammerhead) | real 1,050 m/s rounds (+ your speed, gravity drop): 50 / 33 / 20 rounds per second, 6 / 9 / 16 damage each, a golden / orange / red tracer every 3rd round, 2 km. Overheats after 6 s of fire |
| `aam` | heat-seeker: hold ALT on a plane (lock cone 2.5°, 8 km, 1 s; the Wraith takes 3×) until the growl turns into a steady tone, fire: 30 → 850 m/s in 0.6 s, 9 m proximity fuse, breaks the joints within 7 m + 160 part damage |
| `rocketPod` | hold FIRE: 10 rockets a second at 650 m/s (19 per pod, two pods), 6 m blasts, smoke puffs |
| `bomb` | the 500 kg bomb: drops with your speed, nose follows the velocity, 32 m blast |
| `clusterBomb` | bursts open 300 m over the ground (or 2.5 s after a low release) into 24 bomblets on a 90 × 40 m ellipse along your track: they bounce once and pop in a rolling carpet (7 m each; blasts within 15 m / 0.1 s share one fireball, ≤ 8 per 0.25 s) |
| `guidedBomb` | the Wraith's glide bomb: hold ALT on a ground target to lock it (9 km, 6°), or just drop it — it glides (lift up to 0.85 g) and steers 0.25 rad/s to the lock or to its impact cross, straight in for the last 200 m, 38 m blast |

**Bombs**: with a bomb selected the gunsight draws the **CCIP fall line** from your jet down to the **impact cross**
(drag + gravity arc against the ground) — release when the cross sits on the target. **Hold ALT = BOMB CAM**: the
camera rides your last bomb down (a cluster: the middle of its carpet), dips into slow motion at the blast and holds
1.8 s, then comes home (`bombcam`). Fired stores leave their hardpoints and come back after a reload (heat-seeker 6 s,
an emptied rocket pod 10 s, bombs 8 s); a burning jet cooks off only the stores still hanging on it.

**The gunsight** (jets only, drawn over the game): the gun cross on the nose, the **lead pip** (where the rounds must go
to meet the target: its speed minus yours over the flight time, plus the drop) with a range bar around it, the target
box (red far · amber in range · **green** = under 1,200 m with the pip on the cross → "IN RANGE"), an edge arrow for
targets off screen, a heat arc around the cross. With the pip inside 2.5° of the cross the cannon fires **at the pip**
(aim assist), so lining up the pip = hits. The heat-seeker shows its 2.5° seeker circle and a diamond on what it hears.

**Heat-seekers and flares**: a heat-seeker sees 30° around its nose; a target that leaves that cone (flares, an
overshoot) is lost and it **re-acquires the hottest thing in its cone** (heat × cos angle: flares 1.4, burning wrecks and
engine fires 1, afterburning jets 1, fighters 0.85, airliners 0.7) — missed missiles curve away into something nobody
aimed at; nothing in the cone = unguided, it blows up at the end of its life. **Flares** (H · pad D-pad → · phone
FLARES; 1.5 s cooldown, infinite): 6 burning decoys fan out behind you (3 per side), burn 4 s, decoy for 3 s: every
hostile heat-seeker within 2 km chasing you diverts with probability 0.75 per burst. **Hold 1 s = ANGEL WINGS**: 24
flares in two curling arcs (the air-show display; it decoys too). A heat-seeker homing on you raises "MISSILE INBOUND".

**Part damage** (`planedamage`, also what lightning, punches and every weapon use): part HP = 100 × part (engine 1 ·
wing tip 1.2 · mid wing 2 · wing root 3.5 · fin / tailplane 1.5 · tail cone 2 · fuselage 4 · cockpit 2.5) × size
(prop 0.4 · bizjet 0.7 · jets 0.8 · airliner 1 · jumbo 1.4). Engine ≥ 35 % → **fire** (your plane: the same flow as
key 1–4; a sky plane trails fire and smoke, limps on and sinks 3 m/s), engine 100 % → **torn off**; a wing segment at
100 % breaks the joint inboard of it (your plane: tip = wingtip lost, mid / root = wing torn in half), fin / tailplane /
tail cone → **tail off**, centre fuselage → **broken in two**; all parts summed past 250 % → total explosion. A sky plane
whose wing / tail / fuselage breaks starts a **death roll** toward the broken side. Bullets char the skin and peel
panels off; explosions splash every part within their radius. Your cannon taking a wing off within 2.6 km of the
camera = a slow-motion beat and a callout ("✂ LEFT WINGTIP OFF", "💥 SPLASH ONE").

| Command | Effect |
|---|---|
| `jetweapons setup [viper\|hammerhead\|wraith]` (alias `jw`) | the demo: your jet (default Hammerhead) 600 m behind an airliner 1,500 m up, a second airliner 3 km ahead |
| `weapon cannon` · `weapon aam` · `weapon rockets` · `weapon bomb` | pick a jet weapon (`cannon` = this jet's own gun; prefixes and `missile`, `rockets`, `cluster`, `guided` work) |
| `trigger 2` · `trigger alt 1.2` then `trigger tap` | hold the cannon 2 s · lock a heat-seeker, then launch |
| `planedamage engine2 40` · `planedamage wingL3 100%` · `planedamage list` | damage one part of the plane you fly (amount = points, or `%` of the part's HP; `damage engine2 40` works too; aliases `hurt`, `pdamage`). Jumbo engine HP 140, airliner 100, jets 80 |
| `weapon clusterBomb; trigger tap` · `bombcam` | drop a cluster bomb, ride it down (`bombcam off` = back; alias `bomb-cam`) |
| `flares` · `flares wings` | a flare burst · ANGEL WINGS (any plane you fly; ignores the cooldown) |
| `jetweapons incoming [n] [m]` | film helper: n (1–4) heat-seekers fired at you from m metres behind (default 1800) — then `flares` |
| `jetweapons info` | gunsight state: target, range, pip on the cross, heat, live flares, missiles inbound |

`gca.json().features.jetweapons` = `{ jet, target: { label, skyId, range, inRange, pipOnCross } | null, assist, heat, flares, flaresReady, inbound }`.

**Filmable scene — the decoy:** `jetweapons setup viper; wait 2; jetweapons incoming 2 1500; wait 1.5; flares; wait 0.4;
flares wings` → two smoke ribbons close in from behind, the flares fan out like burning wings and both missiles curl
away after them.

**Filmable scene — the carpet:** `fly hammerhead agl 450 speed 200; wait 1; weapon clusterBomb; trigger tap; bombcam`
→ the camera rides the canister, it bursts into 24 bomblets that spread into a 90 m carpet and pop down the ground in
a rolling chain, slow motion at the first blasts.

**Filmable scene — the gun kill:** `jetweapons setup hammerhead` (its report names the airliner's id N); then
`wait 1; weapon cannon; aim #N engine1; trigger 1.5; wait 1; aim #N wingL3; trigger 2.5` → red tracers stream into
the airliner, sparks and panels walk across the wing, the left engine bursts into fire, then the wingtip folds away in
slow motion ("✂ LEFT WINGTIP OFF") and the airliner rolls into its death dive. `aim #N <part>` puts the cannon (with
its lead) on one part: engine1…4, wingL1…3 / wingR1…3, fin, tailplaneL/R, fuselageCenter, cockpit.

### P04 · The plane you leave keeps its damage (G03 hand-over)

When you leave a plane in the air (Become anything else, `become plane.<other>` / the flight HUD's plane picker /
`switch <type>` mid-air, or `board` another sky plane), the sky now takes over **the real airframe you flew**, not a
fresh copy: torn wingtips and half wings stay off, broken joints stay broken, charred skin stays black, burning engines
keep their own fire and smoke (no new blast). It becomes a pilotless sky plane (G03's ghost: it
noses over and spirals down, `ghost watch` follows it). Its stand at the airport gets a fresh plane of the type at once.
Pieces it shed before (a falling wingtip, a torn-off engine) keep falling and burning. A mid-air swap no longer wipes the
smoke and fires around you. Only an intact plane in the air (> 6 m up, and > 20 m/s or > 50 m up) with leave-behind on
(`ghost on`, the default); a crashed / split plane, one on the ground, or `ghost off` re-parks as before. Teleports and
`fly …` set-ups never leave one behind.

Filmable scene ("it limps away burning"): `become plane.jumbo agl 2200; wait 2; engine 1; wait 1; engine 4; wing left far;
wait 3; become foot; wait 1; ghost watch; wait 30` (you skydive; the jumbo with two burning engines and a missing
wingtip noses over and spirals into the ground, the director following it down). Side by side:
`become plane.airliner agl 1500; wait 2; engine 2; wing right far; wait 2; become plane.viper; wait 10` (the burning,
clipped airliner peels off your left wing).

### P04 · Busy skies (hundreds of planes, any of them boardable)

The sky is never empty: **hundreds of flights** (airliners 40 %, jumbos 20 %, private jets 20 %, prop planes 12 %,
fighter pairs 8 %) fly routes between airports and far destinations across the endless world. Each has a stable id, a
flight number / callsign / registration, a destination and people on board ("Airliner · SW 214 · to Cloud Atoll",
"👥 168 on board"). Three tiers by distance from the camera:

- **real** (< 6 km, the nearest 6 / 10 / 14 by quality + up to 4 pinned): full planes with colliders and breakup —
  missiles, nukes, bolts, meteors and collisions tear them apart exactly like your own plane;
- **impostors** (6–25 km, 12 km on low): instanced low-poly planes with **blinking strobes, red / green nav lights and
  red beacons** (the night sky crawls with moving stars), lit cabin windows at night, 1.6× bigger beyond 12–18 km;
- **data** (out to 20 / 30 / 40 km): map glyphs, targets for every command.

**Ids work at any distance**: every action (`shoot`, `shootdown`, `ram`, `watch`, `nuke`, `board`, map buttons, a lock,
a bolt) **pins** the flight: it is promoted to a real plane at once (allow ~1 s before filming its close-up) and stays
real 120 s after the last action. Promotion / demotion happens at 6 / 7.6 km, so the swap is invisible. Reset (R)
does not touch the sky; a hit plane's slot refills with a new flight after 20 s.

- **Board** (new): take any sky plane's controls — it leaves the sky and you fly it from its exact altitude, heading
  and speed (from the car, on foot, as the hero, or from another plane). Map card **🛫 Board**, god menu World → Sky
  traffic → "Board the nearest sky plane", or `board`.
- **Density** (god menu World → **Sky traffic**): Off / Light / Normal / Busy / Holiday rush (× 0, 0.5, 1, 2, 3 of
  120 / 220 / 400 flights by quality). Saved.
- **News ticker** (surprise): a plane going down reads like breaking news — "📰 BREAKING · SW 214 to Cloud Atoll · 168
  on board is going down"; a nuke through a busy corridor rolls the victims into one line.
- **Nukes catch the neighbours**: every flight inside the shock wave (1.8 km) is promoted and breaks up, whatever its tier.
- **Pilotless planes** (Spawn → Sky planes → `plane.<type>`): a plane in the air with nobody at the controls — straight
  on, sinking 2 m/s, until it hits something.
- **Airports come alive**: the 3 nearest airports (within 22 km) each keep an **approach queue** of 2–5 planes on the
  extended centre line, 2.4–3.8 km apart (denser with density), flying the 3° glide path at approach speed: gear and
  **landing lights** down below 700 m (at night a line of bright stars sliding down to the runway), a flare, touchdown
  300 m past the threshold, roll-out at −2.5 m/s², a turn off the runway; within 800 m of the camera they stay parked
  there 60 s. **Departures** every 45–100 s: take-off roll at +2.2 m/s², rotation at Vr, an 8° climb-out, then a cruise
  flight somewhere. Both into the wind; the home airport always lands from the sea and its departures turn north,
  away from the city. Air bases fly jets, long runways jumbos, short strips prop planes.
- **Mid-air chain**: bring down a plane on final and its debris rains into the one behind it 3–7 s later (it loses its
  front), then into the next (a wing), and the fourth limps on with an engine on fire — up to 3 planes deep.
- **Go-arounds (P04-b)**: park on a runway (car, plane, on foot, hero — anything; also your plane left there or a
  wreck) and every arrival **goes around**: ~450 m out (≈ 38 m up) it goes to full power, pitches up, retracts the gear
  and thunders **~90 m over your roof** — **slow-mo**, camera shake, a phone buzz, its **wake** kicks up a dust storm and
  rocks your car; toast "✈ GO AROUND! SW 214 · 168 on board · you are on the runway". It flies a circuit on the
  runway's side (upwind, crosswind, downwind, base) and comes back onto final a few minutes later; a second go-around
  in a row **diverts** it to another airport. Planes already rolling out brake hard and stop short of you; a departure
  rolling toward you **rejects its take-off** and waits; no departures start while you sit there. Too close behind the
  plane ahead on final: it slows down, and goes around under 650 m.
- **Flights join the queue (P04-b)**: a cruise flight bound for an airport no longer vanishes 2.5 km out — 16 km before
  it (props 9 km) it **joins that airport's approach queue**: straight in down the final when it comes from that side,
  else a downwind leg on its side of the runway, a banked base turn and the final, into a slot behind everything that
  will still be on final when it gets there (full queue: it flies on to somewhere else). Flights reaching the end of
  their route near you fly on to a new destination instead of popping out of the sky.
- **Low passes roar (P04-b)**: every real plane taking off, landing, joining or going around that passes within ~300 m
  of the camera roars (rising rumble, turbine whine or prop buzz, a stereo sweep across you).
- **Visible from the ground (P04-b)**: from a car / on foot the camera only draws ~1.8–4.3 km, which used to clip the
  far sky. Impostors (and real planes beyond ~0.6 × the camera's range) are now pulled in radially like the distant
  terrain (same direction and size on screen), with their own distance haze, landing gear (down on final / take-off)
  and banked turns: the approach line and the strobes are visible from the city.

| Command | Effect |
|---|---|
| `traffic` · `traffic 50` · `traffic all` | the nearest 20 / 50 / every flight (any tier): `#12* Airliner · SW 214 · to Cloud Atoll · 168 on board · 2140 m · hdg 270° · 540 km/h · 3.2 km` (`*` = a real plane right now). Alias `sky` |
| `traffic real` | only the real planes |
| `traffic airports` | the approach queues: `Coastline International (home) · runway heading 90° · RUNWAY BLOCKED BY YOU · on final: #212 2.1 km, #230 5.0 km · joining: #77 · go-around circuit: #241 · taking off: #250 · 3 go-arounds so far` |
| `traffic block` | teleport onto the nearest runway the sky uses (else home), on the numbers, facing the approach; the next arrival is ≤ 5 km out (one is put 2.6 km out if not): it goes around over your roof in ~30 s, and the next ones too while you stay |
| `traffic goaround` · `traffic goaround 212` | send the plane nearest the threshold of the nearest queue (or #212) around now |
| `traffic count` | `312 flights in the sky · 10 real planes · 141 impostors · density 1 (Normal)` |
| `traffic density 2` · `traffic density holiday` · `traffic density off` | 0–3 or off / light / normal / busy / holiday |
| `traffic route 12` · `traffic info 12` | the ABSOLUTE route ahead of flight 12 · its full record (JSON) |
| `board nearest` · `board 12` · `board jumbo` | take its controls (mode becomes `plane`, same type, altitude ±5 m, same speed) |
| `shoot 12` · `shootdown 12` · `ram 12` · `watch 12` · `nuke 12` | as before, now for any id at any distance |

`gca.json().features.skytraffic` = `{ flights, real, impostors, density, goArounds }`. Events: `skytraffic.boarded {id, type}`,
`skytraffic.down {id, type, flightNo, dest, pax, ax, az}`, `skytraffic.goAround {id, type, flightNo, why: blocked |
spacing | atc, byPlayer, divert, ax, az}`. For other features: `ctx.skyTraffic` (byId / all / pin /
control / markHit / damage / remove / adopt / board / info / route / count / density) and
`missiles.damageSkyPlane(id, part, energy)`.

Scenes to film (written from the code, not filmed yet): "Go around!": `traffic block; wait 32` — sitting on the runway
numbers facing the approach, the airliner on final pitches up 450 m out and thunders over the car in slow-mo, the wake
rocks it (`traffic airports` shows the next one; stay for the next go-around ~40–60 s later). Phases now also read
`joining` · `go-around` · `diverting`. "Corridor chain": `fly jumbo agl 1800; traffic density 3; wait 3; nuke nearest; watch nuke` (the shock
wave takes the neighbours too; ≈ 25 s). "Approach chain": `traffic density busy; wait 15; traffic airports` (pick the
second plane on final, id N), `shoot N` — the missile takes it, its debris takes the one behind it, then the next (≈ 20 s
after the hit; `watch hit` follows the first one down). Flights' `phase` (in `traffic` rows and `missiles.sky`): cruise ·
takeoff · approach · landing · parked. "Night of stars": `night; traffic density holiday; become foot; wait 3` then
look up (strobes everywhere), `shootdown nearest` turns one into a falling fireball. "Hijack": `traffic` (pick a jumbo
id N), `board N; wait 3` — you are suddenly at its controls, 2 km up.

### P05 · Helicopters (Mantis AH-6, Atlas CH-9, Skyline 4)

Three original helicopters you can **Become anywhere** (Become → Helicopters, or `heli <type>`), spawn (Spawn →
Helicopters: parked on the ground, or hovering pilotless when spawned in the air) or board (walk / drive up to a
parked one: F, or the FLY IT button). Mode `heli`.

- **Mantis AH-6** · attack helicopter: narrow stepped tandem canopy, stub wings with two rocket pods and four
  anti-tank missiles, a **chin gun that swings to wherever you aim**. Olive-sand with a coral stripe. 300 km/h, dash 340.
- **Atlas CH-9** · twin-rotor heavy transport: long boxy butter-yellow fuselage, a rotor at each end (counter-rotating,
  intermeshing), a **rear ramp** (G). 270 km/h. Door guns.
- **Skyline 4** · news helicopter: white + aqua bubble cabin, camera ball under the nose, searchlight. 230 km/h.

Flight (arcade, one physics body): W/S/A/D tilt the rotor disc (lean forward = fly forward, A/D strafe; above 15 m/s
the nose follows the flight path by itself), Space / Ctrl collective up / down, Q/E yaw, Shift **dash** (3 s nose-down
sprint, 4 s cooldown). **Assist** (default): let go = hover hold (height + drift cancel), a flare near the ground.
The rotor blurs into a disc above 60 % rpm; a ring of **dust** (or spray over water) kicks up within 1.5 rotor
diameters of the ground and loose props skid away. Weapons: X01 host `heli` (Mantis: heliGun chin turret, rocketPod,
atgm; every heli-capable weapon is in the wheel).

**Damage per part** (bullets, rockets, lightning, punches through D01): tail rotor or tail boom gone → **SPIN-OUT**
(the machine whirls toward 4 rad/s in 1.5 s, smoking, controls at 30 %); engine gone → **autorotation** (rpm decays,
the descent keeps the rotor turning, a flare near the ground cushions it); main rotor gone → the blades shear.
**Blade strike**: if a turning rotor touches anything, every blade shears off and **flies away spinning, slicing
through what it hits for 2 s** (lampposts, signs, trees, car roofs; people become ragdolls). Crash (touchdown > 6 m/s
or any impact > 18 m/s) → explosion, 4–6 hot pieces, the cabin burns 30 s. X on a wreck = a fresh one 60 m above it,
R = back to your car. F exits only when landed.

| Command | Effect |
|---|---|
| `heli mantis\|atlas\|skyline [agl N] [at x z \| over <place>] [heading H]` | become it in the air (default 60 m AGL), hovering; e.g. `heli mantis agl 120 over city heading e` |
| `collective <0..1> [s]` | raw collective for N s (0.5 ≈ hover, 1 = full climb), then the hold keeps the new height |
| `cyclic forward\|back\|left\|right <0..1> [s]` | tilt the disc for N s (`cyclic forward 1 4` ≈ 200+ km/h) |
| `yaw left\|right [s]` | pedals (in a plane: the old rudder hold) |
| `hover` · `dash` | let go (hold height + kill the drift) · 3 s sprint |
| `tailrotor off [boom]` | shoot the tail rotor (boom = the whole boom flies off): spin-out |
| `rotor strike` | shear the main rotor: the blades fly and slice |
| `ramp open\|close` (also `heliramp open\|close`) | Atlas rear ramp |
| `heli` · `heli list` · `heli log` | status · every heli · acceptance log (hover band, top speed, spin rate, blades / slices) |
| `heli spawn <type> [air]` · `heli clear` | a parked (or hovering pilotless) one 40 m ahead · remove all but yours |
| `heli damage <part> <hp>` · `heli engine off\|on` · `heli repair` | parts: mainRotor tailRotor tailBoom cabin engine stubL stubR |
| `heli cam chase\|cockpit\|orbit\|gunner` · `heli assist on\|off` | camera (gunner = along the Mantis chin gun) · hover assist |
| `newscam on [last \| <place>]` · `newscam off` | **NEWS CAM** (Skyline; becomes it here if needed): locks on what you point at / the place / the latest disaster |
| `cargo [n]` (alias `airdrop`) · `ramp open\|close` | Atlas: ramp down + n cargo items (a car, crates, TNT crates) out the back (= ALT with the ramp down) |
| `searchlight on\|off` | force the Skyline's searchlight on (it lights by itself at night) |

**NEWS CAM** (the filming tool): in the Skyline press G (pad SPECIAL1, phone 📺 NEWS) and the view becomes the news
chopper's gimbal camera, locked on what you point at (a moving car / plane / ship / heli is tracked live), else on the
latest disaster within 5 km. It slowly zooms in with a handheld breath; drag / mouse slews the lock. A broadcast package
sits on top (DOM): ● LIVE · SKYLINE NEWS · clock, frame corners, zoom readout (HD / IR at night), a **BREAKING** lower
third with the headline nearest the shot ("Airliner down over Lake City", "Tower collapses in …", "Massive explosion
rocks …", "Helicopter down near …", "NUCLEAR BLAST over …", "SW 214 to Cloud Atoll down · 168 on board") and a ticker
of the latest destruction everywhere (it listens all the time). Director shots (F03) take over while they run.
At night the Skyline's searchlight throws a volumetric beam and a pool of light on what it looks at (no real light).
**Helipads**: the home airport's helipad (and S02's remote ones) keep a parked heli: walk or drive up, F.

`gca.json().features.heli` = `{ flying: {type, kmh, agl, rpm, collective, heading, spin, engine, blades, crashed, hp},
others, news: {on, headlines}, blades: {live, flown, slices, people}, log }`.

**Filming tool · NEWS CAM:** `newscam on over city` (or after any chaos: `nuke …; wait 4; newscam on last`): a live
broadcast of everyone else's destruction. **Cargo rain:** `heli atlas agl 80; cargo 8`.
**Proven scene · spin-out over downtown:** `heli mantis agl 120 over city; wait 3; tailrotor off; wait 8; replay`
(the whirl, the smoke spiral, the fireball in the streets). **Blade carnage:** `heli mantis agl 3; wait 2; cyclic
forward 0.6 2; wait 1; rotor strike` low over a boulevard: four blades cartwheel down the street.

### P06 · Bomber runs (the Stormcrow B-12)

Draw a line across anything and an original heavy bomber walks explosions down it. The **Stormcrow B-12** (46 m long,
high swept 52 m wing, four podded engines, glazed bombardier nose, dark slate with a lilac belly) appears ≈ 5 km out on
the line's extension, low and heavy, with **two Viper escorts** 300 m off its wing tips. 3 km before the drop its
**clamshell bay doors** swing open, and it lays a string of **250 kg bombs** (one every 30 m, ≤ 60; low quality 40 m /
30) released exactly where each one's fall lands it on the line: the explosions walk from the start to the end. Then it
climbs out and banks away over the smoke. Height: 900 m over the highest ground along the line and 3 km before it
(`low` 450 m, `high` 2,500 m), 720 km/h. Timing: ≈ 25 s inbound, the bay opens ≈ 10 s before the first release,
≈ 9 s of bombs (1.2 km), each falls ≈ 11 s from 900 m.

- **The dud.** The last bomb of every run sticks nose-first in the road, its tail lamp blinking, a tick that speeds up…
  and goes off 8 s after landing (big fireball, slow motion if the camera is near).
- **FULL BAY.** Shoot the bomber down mid-run (any weapon; a hit into the open bay counts double on its centre
  fuselage) and it stops bombing, falls, and where the wreck comes down every bomb still in the bay goes at once: a
  fireball 2× the bomber's explosion radius (120 m reach) plus one ring of secondary blasts per 5 bombs left.
- **BOMBER CAM** (default on, saved; 🎥 chip in the top bar while a run is on; offered to the director first when it is
  on): approach (a ground lens 400 m beside the start, telephoto on the bomber skimming in) → the bay (under the
  fuselage, the bomb string tumbling out) → the walk (700 m off the line near its end, 350 m up, panning as the impacts
  walk toward the lens, slow motion at the first impact) → aftermath (crane up over the burning line, the bomber banking
  away) → the dud close-up until it goes off. Shot down: a cut to the falling wreck and the FULL BAY. C / pad CAM / a
  drag or Reset (R) hands the camera back; bombs already falling still land, the bomber flies on.
- Incendiary option: smaller blasts (r 14), every impact lights a D05 fire. Bombs damage through D01 (fractures,
  craters, fires); fireballs batched (≤ 8 per 0.25 s, 4 on low). X05's carpet bombing (map line ✈, laser, `strike
  carpet`) now calls the bomber too.

**Fly it yourself.** Become → Planes → **Stormcrow B-12 bomber** (`become plane.bomber`): its weapon is the **bomb bay**
(selected at once): ALT (I / right mouse · pad ALT · phone ALT or the 🚪 BAY button) opens / closes the doors, hold FIRE
(J / left mouse · pad FIRE · phone FIRE) streams 250 kg bombs, 6.7 a second, 60 in the bay, 20 s to reload; FIRE with
the doors shut opens them first. The sight shows the CCIP fall line and impact cross. Any other plane can select the
bomb bay too (weapon wheel) and drops them from its belly. Agent: `become plane.bomber; wait 1; trigger alt 0.2; wait 1.5; trigger 4`
(or just `trigger 4`: the first round opens the doors).

**Controls.** PC / pad / phone: god menu Chaos → **Airstrikes** → ✈ *Call a bomber · draw the line on the map* (drag
start → end, or tap start, tap end; pad: stick moves the cursor, FIRE sets each end) · 💣 *Call a bomber here* (the
crosshair is the start, your camera heading, 1.2 km) · 🎥 BOMBER CAM toggle. Spawn → Airstrikes → *Bomber run*.

| command | what it does |
|---|---|
| `bomber run downtown heading 90 length 1200` | a run centred on a place along a compass heading (default: your camera's), 300–2,500 m |
| `bomber run here` · `bomber run me heading 180` | the line STARTS at the crosshair / at you |
| `bomber run 0 -200 to 0 -1400` · `bomber run stadium to airport` | an exact line A → B (ABSOLUTE x z or places) |
| `bomber run downtown low incendiary escort off` | options: `low` / `high`, `incendiary`, `escort off` |
| `bomber` · `bomber log` | status · the last run's impacts along the line (m from A; B = its length) and the last FULL BAY |
| `bomber hit [900]` | damage the bomber's centre fuselage (shoot it down mid-run → FULL BAY) |
| `bomber cancel` | stop the releases still to come (bombs in the air land) |
| `bombercam on|off` | the cinematic (saved) |
| `bombers` · `stormcrow` | aliases of `bomber` (same subcommands) |

State: `gca.json().features.bomber` = { runs, dropped, called, bayCrashes, cam, camActive, duds, dudsExploded, last:
{ name, phase inbound|bay|release|exit|done, bombs, left, impacts, len, alt, bomber, escorts, hit } }. Event
`bomber.run` { phase, id, name, bombs }.

**Filmable scene.** `day; car; teleport downtown; wait 2; bomber run downtown heading 90 length 1200` → the BOMBER CAM
films it, ≈ 40 s: the approach over the rooftops, the bombs leaving the bay, the shock rings walking down the street in
slow motion, the bomber banking away, then the dud ticking in the road… For the crash: run it, `wait 22; bomber hit`.

### R01 · Endless road network

**Roads** — the 6-lane highways now run in EVERY direction, forever: a jittered 4 km lattice of junctions covers the
whole endless world (not only north and east any more). The Lake City shore highway still runs east along the
Halcyon Sea (the "lakeshore trunk", with the Coastal Bridge) and on east forever; the mountain highway runs north
forever; the west shore highway runs north past the airport. Junctions never sit in the sea, a lake or a river.

**Water crossings:** a highway whose straight line would cross more than 1.2 km of sea or lake is not built (the
network goes around: roads ring the Halcyon Sea, crossed only by the Halcyon Bridge below); shorter
crossings are bridges with the deck 15 m over the water, river crossings are bridges 7 m over the river.
**Sky-high crossings:** where a bridge spans more than ~320 m of open water (straits, sea channels), the deck climbs
to 55 m over the middle of the channel on tall stout piers (ships pass underneath) — a long hump you can launch off
at turbo speed.

Filmable: `teleport sea` (W01 lists seas) then fly along its shore to find a highway bridge; drive one at turbo.

**The Halcyon Bridge (R01-b):** one mega-bridge crosses the home sea: about 16 km of six-lane highway, nearly all of
it a deck 55 m over the Halcyon Sea, on tall piers. It leaves the west shore highway at a junction ~6.4 km north-west
of the city, heads due west across the sea to the far west shore (the dramatic biomes beyond the Halcyon) and joins the
lattice there. Halfway across, a 600 m cable-stayed navigation span hangs between two giant cream A-frame pylons
(~130 m above the deck, ~190 m above the sea, white stay fans, blinking beacons): visible from far out at sea.
Highway kickers sit on the deck (launch at turbo and land on the bridge); R04 traffic drives it.
It is the "S08 hook" (`megaBridgeFor('halcyon')`: the narrowest crossing ≤ 20 km through the sea's middle between
two junctions); S08 will later dress it as a suspension bridge.

**The Narrows (R01-b):** every W01 strait (a sea channel ≤ 600 m wide between two land masses, `sea straits` lists
them) now ALWAYS has a sky-high crossing: a dead-straight two-lane bridge along the strait's axis whose deck climbs
on viaducts to 55 m over the water, with a cable-stayed main span (220–720 m, no piers) between two cream A-frame
pylons 50–160 m above the deck (white stay cables fanning to both parapets, a blinking beacon on each crown). Each
bridgehead joins the nearest country junction, so the crossing is part of the network: map, directions, traffic.
They are rare (straits are): `roads` lists the known ones.

**Spur T-junctions:** a site spur that joins a highway junction now opens the highway's guardrail and median there,
like the country T-links.

Commands for the bridges:
- `drive road halcyon [speed N]` — fade, then the car is on the Halcyon Bridge 1.2 km out from the city-side end,
  facing the far shore (the deck is streamed behind the fade). God menu: World → Roads → "Drive onto the Halcyon
  Bridge (16 km over the sea)".
- `drive road bridge [speed N]` — the nearest Narrows crossing streamed within 12 km (on its ramp ~600 m before the
  main span), else the Halcyon Bridge. `drive road narrows` = Narrows only (error when none is near). God menu:
  "Drive the nearest sky-high bridge".
- `teleport bridge-halcyon` — the shore junction at the Halcyon Bridge's city-side end, facing the sea;
  `teleport bridge-<id>` — a Narrows bridgehead facing the crossing (ids from `roads` / `places`).
- `roads` gains a line `🌉 sky-high: Halcyon Bridge · 15.9 km … · nearest end … away · <Name> Narrows Bridge · … m
  strait, cable-stayed … m main span · … away`.
- Map pins: 🌉 "Halcyon Bridge" (midpoint) and "<Name> Narrows Bridge" (main span) once streamed.

Recipes:
- Sea run: `drive road halcyon speed 45; wait 1; turbo on; wait 25` — 55 m over open water; the kickers on the deck
  throw you over the parapet into the sea if you hit them off-line.
- Pylon fly-by: `drive road bridge speed 30; wait 3; director shot flyby for 8; turbo on` — through the main span
  between the A-frames, the stays sweeping past.

**Country roads:** between the highways a mesh of two-lane country roads (one 3.4 m lane each way, a dashed butter
centre line, white edge lines, white guard posts with reflectors, yellow chevron boards on tight curves) winds through
farmland, forest and canyons on a 1.6 km lattice of junctions. They join the highways at simple T-junctions (no ramps:
the median and guardrail open up, you can turn straight across six lanes), and where a country road crosses a highway
elsewhere it climbs over it on an overpass bridge 7 m above the traffic (or ducks under a highway viaduct). Country
roads bridge rivers and narrow inlets, never tunnel, and have lay-bys (a parking pocket with a bench, a bin and a
blue P sign) every few km. R04 traffic drives them too (80 km/h, one lane each way): head-on chaos on narrow roads.
Country roads appear within ~4 km of you (map and directions included) and as a thin far ribbon up to 3 km away.

Filmable: drive off a highway at a T-junction (the median gap), floor it up a country road, launch off the overpass
hump onto the highway below.

**Spurs:** every airport and every wonder (and, as they land, every town / farm / landmark site whose type has a
gate) has its own two-lane access road from its gate to the nearest country junction within 3 km (a highway
junction as a fallback), so every place on the map is reachable by road and by directions. A board 22 m in from the
junction names the place and the distance (blue for airports, brown for wonders: "Arch of Velmar · 2.4 km").
**Junction cards:** on a highway, a "🛣️ <name> junction ahead" card pops up ~300 m before each junction.

**Roads to the wonders (R01-c):** a wonder's spur starts at its gate, the viewpoint 3–8 km out that faces it
(`teleport` to a wonder lands there), and leaves AWAY from the wonder: drive it in and the last kilometre aims
straight at the arch / pyramid / Sentinel / Skyhook / ring wall / monolith field. The road ends at a **viewpoint**: a
paved turning circle (24 m across) with a cream kerb, a low stone parapet on the wonder side, two mint coin
telescopes aimed at it, a bench facing it and a brown "VIEWPOINT · <name>" board for arriving drivers. The parapet
has a collider: hit it fast and you vault over toward the wonder.
- `drive road vista [speed N]` (also `viewpoint` / `wonder`) — fade, then the car is on the access road of the
  nearest wonder within 30 km whose gate has a road, ~480 m before the turning circle, driving in (toast "🔭 <name>
  · viewpoint ahead"). God menu: World → Roads → "Drive to the nearest wonder viewpoint".
- `roads` gains a line `🔭 viewpoints: <name> · 4.2 km · …` (the viewpoint gates known around you).
- Rolling into the turning circle shows a card "🔭 Viewpoint · <name>" (once per visit).
- Recipe "Wonder reveal": `day; drive road vista speed 24; wait 1; director shot track for 12` — the wonder grows in
  the windscreen until the road ends at the parapet. Variant: `turbo on` at 200 m and vault the parapet.
- Note: the gates come from the structure-site lattice (`sitesInRect`, S01 today, W05 later); the main thread gets
  them from a road-network worker within ~6.2 km of you, so a spur appears a moment after you arrive in a new area.

Commands (`gca.do("…")`):
- `roads [km]` — the nearest highway, country road and site spur: `name A → B · distance · road/bridge/tunnel ·
  lanes · heading your way · next junction in … · style · edge key`, plus how many edges are routed around you.
- `drive road [highway|country|spur|vista] [north|east|south|west] [speed N [kmh]]` — fade, then the car is on the nearest
  road of that class (middle lane), facing your current heading (or the compass word) at N m/s (default 25). Plain
  `drive` is still "back in the car".
- `route <place | id | at X Z>` — map directions (ribbon + turn card) to any place: airports, towns, wonders, biomes,
  coordinates; the route extends as the network generates toward the target. `route off` clears them.
- God menu: World → Roads → "Drive the nearest highway (200 km/h)" / "Drive the nearest country road".
- State: `gca.json().features.roads` = `{ routed: { highway, country, spur, km }, nearestHighwayM, nearestCountryM }`.

Recipes:
- Endless drive: `drive road highway speed 60; turbo on; wait 60` — a minute of uninterrupted highway.
- Country chase: `drive road country speed 25; wait 2; turbo on; wait 20` (T-junctions, overpasses, curve chevrons).
- Sky-high crossing: `sea` (nearest sea), fly along its shore at 300 m until a highway bridge humps over the water,
  then `drive road highway speed 70; turbo on` near it and launch off the 55 m crest.
- Road trip with directions: `route nearest airport` (or `route <airport id>`), then drive the ribbon.
- **From a flat world (G07):** no roads and no junction cards there. `drive road halcyon` / `drive road vista` /
  `drive style neon` bring Earth back first (behind their fade) and put you on that road; `drive road`, `drive road
  narrows` and `bridge go` only find roads streamed near you (usually none: they answer with an `"earth" goes back` hint).

#### Island causeways
Islands whose land lies within 1.5 km of the mainland shore get a causeway 30 % of the time (seeded per island, so
the same world always has the same ones). It is a straight two-lane road on a low trestle 4.5 m above the waves, with
a humpback arch 17 m high over the middle for boats. The road ends on the island in a turning circle with telescopes
facing the island (its volcano, cliff plateau, resort or sandbar). At the mainland end an access road joins the nearest
junction, so map directions reach the island. The trestle is a normal breakable bridge: blow it up and the island is
cut off.
- `drive road causeway [speed N [kmh]]` (alias `drive road island`): the car at the mainland end of the nearest
  causeway within 30 km, driving onto it. Unknown island cells are evaluated behind the fade.
- `roads` lists the known causeways (`🏝️ causeways: …`). Teleport places `causeway-<island key>` (4 nearest), god item
  World → Roads → "Drive the causeway to the nearest island". Cards: "🏝️ <name> · N m over the water to <island>" when
  you roll on, "🏝️ Welcome to <island>" at the turning circle.
- Filmable: `day; drive road causeway speed 34; wait 2; turbo on` — skim the waves, crest the humpback arch, roll
  onto the island. Then `fly` back over it and blow up the trestle behind you.

### R02 · Biome road styles

**Road styles**: roads change with the biome they cross (ice, crystal, candy, neon light-trails, bone, plank & chain,
timber). `roadstyle` says what you drive on, `drive style neon speed 70` starts a neon run. Every highway and country
road takes the style of the dominant biome along it. Biomes that author their own road data (farmland, forest, violet,
storm, titans…) get their own pavement / line / verge colours on the plain asphalt look.

| style | where | look | tyres |
|---|---|---|---|
| `ice` 🧊 | B08 arctic (ring 1) | translucent blue ice cells with white cracks and frosted edges, snowbanks on both verges, tall orange snow poles every 24 m, ice-blue structures | **snow** (grip 0.5: it slides) |
| `crystal` 💎 | B13 crystal fields | faceted pink / cyan glass, seams and lane lines that glow (brighter at night), sparkles, glowing glass rails with clusters of shards leaning out of the verges, lamps crowned with glowing crystals | glass (0.85) |
| `candy` 🍭 | B18 candy land | 3 m red / white diagonal stripes, a cream edge line, candy-cane posts hooked over a striped rail, giant glowing lollipop lamps, pink frosting verges | asphalt |
| `bone` 🦴 | B17 bone wastes | ivory pavement with brown lines, giant ribs arching over the shoulders every 12 m, an ivory rail | concrete |
| `chain` ⛓️ | B15 floating isles | wooden plank deck (boards, gaps, grain), iron posts with sagging chains | wood |
| `timber` 🪵 | B16 titan forest | dark asphalt, wooden rails, glowing mushroom lamps, plank decks on bridges | asphalt |
| `neon` 🌃 | B23 / B26 / B27 (700 km+ south) | black glass, district-coloured light lines, light pulses racing with the traffic at 60 m/s, light tubes on every barrier | asphalt |

**Bridges by style** (same S08 breaking rules: piers, spans, D03 collapse):
- **Crystal-arch bridges** (crystal): twin arches of glowing pink / cyan crystal blocks between the piers, glass rails
  on the parapets. **Shatter road:** any explosion near one sends a glowing fracture net through its blocks; when a
  span breaks, its arch bursts into a cloud of glittering glass shards (pink / cyan crystal debris) that rain into the
  gorge while the deck drops ("💎 THE CRYSTAL ARCH SHATTERS").
- **Bone-arch bridges** (bone): arched spines of vertebrae under the deck with rib braces; ivory debris when they fall.
- **Ice bridges** (ice): icicles hang off both deck edges; ice debris.
- **Chain bridges** (chain, floating isles): a plank deck hung from two iron chains slung between timber towers at
  every support, with a chain handrail and glowing lanterns on the towers. The deck, chains and hangers **sway in the
  wind** (more wind = more sway; the physics deck stays fixed). Wooden debris. **Shoot the chains:** each bay's two
  main chains are damage targets (a rocket or a burst of gunfire cuts one: sparks + "CHAIN CUT"); cut both and that
  bay's deck drops ("BOTH CHAINS CUT · THE SPAN DROPS").
- **Timber trestles** (timber): plank decks on X-braced timber piers.

From a plane every style reads in its own colours (the far road ribbons take the style's pavement / structure colours).
Bridge pieces that fall keep their pattern colours.

**Neon details:** the edge lines, lane dashes and country centre lines glow in the colour of the **colour district**
you are in (pink, green, cyan, orange, ultraviolet). Light pulses race along every line and lane the same way as the
traffic on that side, so at turbo speed (~250 km/h) they run beside the car like speed lines. Bridges are outlined in
light. The lines throb on the realm's kick drum, every explosion sends a ring of light racing out through the road,
and the B23 bass drop (`drop`) ripples the roads at 300 m/s.

Commands:
- `roadstyle` (alias `roadstyles`) → the style of the road under the car (+ tyre surface; neon: its colour district,
  pulse speed), the styles routed around you with distance / compass bearing, and the nearest biome of every other
  style.
- `drive style <neon|ice|crystal|candy|bone|chain|timber> [speed N [kmh]]` → the car on the nearest road of that
  style, middle lane, rolling at N m/s (default 30). Within 8 km: straight onto it behind a fade. Further away (the
  usual case), it finds the nearest biome of that style, routes a highway there (a few seconds), then teleports you
  onto it, arriving in a lane at speed. Words: `neon` / `synthwave` / `tron`, `ice` / `frozen` / `arctic`,
  `crystal` / `glass`, `candy` / `lollipop`, `bone` / `rib`, `chain` / `plank`, `timber` / `wood`.
- `drive style <style> bridge [speed N]` → 140 m before the longest bridge of a road of that style, driving toward
  it (e.g. `drive style crystal bridge speed 18`, `drive style chain bridge`). God menu: World → Roads →
  "Crystal-arch bridge" / "Chain bridge between the floating isles".
- `gca.state()` wheel surfaces read `snow` on an ice road, `glass` on crystal, `wood` on planks.
- God menu: World → Roads → "Drive a biome road style" (choice: pick one and you are driven there) and "Neon run"
  (= `drive style neon speed 70`). Codex R02 "Biome road styles".

Filmable scenes:
- "Neon run": `night; drive style neon speed 70; turbo on; wait 15` (the pulses stream past, lines throb with the
  beat), then `explode` to watch the ring of light run out through the road.
- "Candy rush": `day; drive style candy speed 40; wait 2; turbo on; wait 8` (stripes and canes strobing past).
- "Ice slide": `drive style ice speed 35; wait 3` then steer hard: the car slides on the ice between the snowbanks.
- "Shatter road": `drive style crystal bridge speed 14; wait 4; brake` then `fly viper target bridge` (or `explode` on
  the deck): the fracture net glows, the arch bursts into shards, the deck drops into the gorge.
- "Cut the chains": `drive style chain bridge speed 10; wait 5; brake` then fire at one chain, then the other: the
  deck between the towers falls away under the car.
- "Swaying chain bridge": `weather storm; drive style chain bridge speed 12; wait 8` (the deck and chains swing in
  the storm wind; the towers' lanterns glow at night).
- "Crystal night": `night; drive style crystal speed 30; wait 10` (glowing seams, sparkles, shard clusters).

### R03 · Railways & trains (rails)

Long trains run on rail lines, from the first second. Until the road network streams real rail lines, R03 builds
three lines of its own (surveyed at boot; a `train …` command that arrives early finishes the survey at once):
- **Lakeside Loop**: a 9.1 km closed loop through the farmland north-east of the city (absolute centre ≈ 2600,
  −2600; place `rails.lakeside`, or `train go`), on embankments and over viaducts where the ground dips, with gentle
  sweeps and four tight curves (≈ 290 m radius).
- **Express Line**: a dead-straight 13 km high-speed line north of the loop (absolute ≈ 700, −4750 → 13700, −5350;
  place `rails.express`, `train go express`) on long viaducts over every dip. Its express cruises at **300 km/h** and
  shuttles between the buffer stops at both ends (it stops, waits 6 s, turns back). Anything that reaches a buffer
  stop faster than 30 km/h goes off the end of the line.
- **Summit Railway**: a 12 km mountain line spiralling up the Summit's flank at ~4 % (place `rails.summit`, `train go
  summit`), ~500 m of climb with kinked curves: a train with its brakes cut picks up speed by gravity alone until a
  curve throws it off.
Ambient trains run on every line within 2.5 km of you (the loop: 1 / 2 / 3 by quality tier, all one direction; the
open lines: one shuttling train each), keeping their distance and slowing for the curves; they honk when they pass
near the camera.

**Viaducts come down (D03):** every viaduct is 30 m spans on piers. Near you each one is a D03 structure: blow a pier
(any blast / weapon / crash) and both spans on it swing down about their other pier, blow two neighbours and the span
between them drops flat. The track on a falling span goes with it, the rails there are broken (the AI stops short of
the gap with the horn on; a train that arrives too fast plunges in), and every train with cars over the span leaves
the rails and rides it down. `train viaduct [loop|express|summit] [here] [empty]` = you are put 70 m beside the
nearest viaduct, an 18-car freight rolls onto it at 45 km/h and its middle pier goes 2.5 s later (+ the next pier
0.7 s after). D01 restore (`restore`) rebuilds it all.

**Level crossings:** wherever one of the streamed roads crosses the loop at its level, the line dips to the road and
a crossing appears: a flush deck between the rails, two crossbuck posts facing the traffic, red lamps that blink and
striped barrier arms that drop while a train comes (event `rails.crossing`; the drivers sound their horns ~400 m
out). Park a tanker on one (`train block`) for the classic.

**Consists:** freight (a 120 t art-deco diesel + 12–40 wagons: boxcars 40 t, tank wagons 80 t that **explode**,
container flats 30 t carrying two 8 t containers, hoppers 70 t), container trains, tank trains, passenger trains (loco
+ coaches, windows lit at night) and the streamlined **express** (8 cars, 400 t, up to 320 km/h; it only reaches that
where the line allows). Physics is 1D along the line (traction `min(P/v, μ·m·g)`, brakes 0.9 / 1.6 m/s², rolling,
drag, grade); safe curve speed `√(1.4·R)`, above **2.2×** that the train leaves the rails.

**What you can do to a train:**
- **Block it**: a ≥ 20 t thing on the rails (a tanker truck, another train) derails it at contact; the AI driver sees
  it 30 m ahead, slams the emergency brake and holds the horn, too late. Anything lighter (cars, you) is **launched**.
- **Break the rail** (`train break`, or any blast that wrecks a 50 m rail segment — D01 structures, hp 300): the
  next train over it derails; broken rail is drawn twisted and heaved.
- **Too fast into a curve** → derail. **Blow a car** (big blasts lift the train off the rails).
- **Runaway** (V / `train runaway`): brakes cut, lever jammed at full power, horn stuck, sparks from every wheel,
  until the first tight curve throws it off.
- **Derailment**: the front cars become physics bodies keeping their speed, joined by couplers that snap (70° or
  after 0.8–3 s); the loco digs in, the cars pile into it in a zigzag, roll down the embankment; tank wagons cook off
  one after another (D01 secondary blasts r 35); the containers tumble off as real 8 t corrugated shipping containers
  (bodies of their own: blasts and the next train shove them; ≤ 40, phones 16) and some burst into crates; hard hits
  crush what they land on; sliding wagons mow down the trees in their way (and a running loco clears any tree that
  stands on the line). Slow-mo + director beat (`bigMoment` kind `derail`). Max 24 dynamic cars (phones 10); the
  rest of a long train stops on the rails.
- **Drawing / limits**: all lines draw in 4 calls (sleepered track near, ballast + rail tops mid, 30 m ballast
  spans far, one earthworks mesh); trains beyond 700 m (phones 300 m) are livery-coloured boxes. Phones and the low
  tier draw rails only within ~the terrain fog (≈ 1.3 km on a medium phone): a train filmed from farther is not drawn.

**Drive a locomotive** (player mode `train`): Tab ▸ Become ▸ Other ▸ Locomotive (or `become rails.loco`, or
`train ride` = the nearest train's loco). W / S move the lever (power up, below zero the brake), Space / pad B / RT
emergency brake, H horn, V runaway, C camera (chase / cab / wheel-side), F get off when stopped (your car waits
beside the loco), X blow the loco, R back on the rails at the nearest intact point. Phone: stick = lever, HORN,
RUNAWAY, E-BRAKE, GET OFF. The cab HUD shows speed, the lever, the next curve's limit (blinks when you are too
fast), OBSTACLE / RUNAWAY / DERAILED tags. Embankments are solid near you: drive up onto the rails and park on them.

Commands:
- `train express` — you beside the Express Line, an express 2.3 km away coming past at 300 km/h.
- `train mountain [ride] [cars N]` — a 16-car freight at the top of the Summit Railway with its brakes cut, heading
  down (`ride` = you are in its cab; else you watch from beside the line 2.2 km below the top).
- `train viaduct …` — see above. `train go [loop|express|summit]` — teleport beside that line.
- `train spawn freight|passenger|express|container|tanker [cars N] [speed KMH] [ahead M]` — on the nearest line,
  M m (default 650) ahead of the camera along the line, rolling toward the camera.
- `train …` commands act on the train you drive, else the one you last spawned, else the nearest.
- `train ride` — become that train's loco. `train speed KMH` — set its speed now.
- `train block [M]` — a tanker truck (semi + 32 t tank trailer) parked across the rails M m (default 500) ahead of the
  nearest train. `train break [M]` — break the rail M m (default 300) ahead of it.
- `train derail` · `train runaway` · `train stop` (emergency brake) · `train horn [S]` · `train lever -1..1` ·
  `train explode [car N]` · `train clear` (ambient trains go) · `train go` (teleport beside the Lakeside Loop) ·
  `train stats`.
- Driving: `gas S` / `brake S` move the lever (W / S) in the locomotive.
- Spawn ▸ Trains: `spawn rails.freight|rails.passenger|rails.express|rails.container|rails.tanker`.
- God menu ▸ Chaos ▸ Trains: Drive a locomotive, Freight vs tanker truck, Runaway train, Break the rail, Express at
  300 km/h, Mountain runaway (watch / ride it), Viaduct collapse under a train, Derail.
- Events `rails.derail {position, speed, cars}`, `rails.horn {position, on}`, `rails.crossing`.
- `gca.json().features.rails` → `{ lines, trains, cars, derails, dynamic, launched, horn, nearest: { kind, cars, kmh,
  derailed, runaway, you } }`.

Filmable scene (≈ 25 s): `train go; wait 3; train spawn freight cars 24 speed 110; wait 1; train block 600; cam orbit;
wait 22` — the freight comes round the bend at 110 km/h, honks, brakes in a shower of sparks, ploughs the tanker
(fireball), leaves the rails and folds into an accordion of boxcars while the tank wagons go off one by one.
Runaway: `train go; wait 3; train spawn freight cars 12 speed 60 ahead 300; wait 1; train ride; wait 1; train
runaway; wait 25`.
Viaduct collapse (≈ 12 s): `train viaduct; wait 1; cam orbit; wait 11` — a freight rolls onto the viaduct, the middle
pier crumbles, two spans swing down with the wagons on them and slam into the field below. Express fly-by: `train
express; wait 24`. Gravity runaway: `train mountain ride; wait 60` (cab view down the mountain until a curve throws
it off).

### R04 · Dense traffic

**Dense traffic.** City streets and highways are full of traffic: hatchbacks, sedans, cruisers, SUVs, taxis, vans,
city buses, delivery trucks, semis, tankers and car carriers. Cars follow their lanes (right-hand traffic), keep their
distance, change lanes, stop at red lights (the same lights you see), queue at stop signs, turn at intersections and
flow on and off the highways. Far away they are cheap instanced shapes (visible to ~1.5 km); within ~60–120 m of you
every one is solid; hit one (or blast it) and it becomes a real physics car that slides, spins and flips. Brake lights,
indicators, hazard blinkers and headlights at night / in fog. In fog, rain and snow drivers see less and react later:
a stopped car on a fast road starts a **chain-reaction pileup** that keeps growing. Explosions within 150 m make
drivers panic: they brake, swerve to the shoulder, some reverse and turn back; cars near a blast fly. Wrecks near you
stay physical; far ones settle into static wrecks (towed away after a few minutes out of sight). Traffic near a wreck
slows down to look (rubbernecking). A queue stuck behind a wreck honks: a wave of horns and flashing headlights runs
backwards down the jam. Cars torn apart by a blast go up a moment later (chain reactions). **Car carrier spill:** hit a
car carrier hard and its 7 cars tumble off the decks, every one a physics car. **Tanker roulette:** a badly damaged
tanker starts leaking, drags a burning fuel trail for a few seconds, then goes up in a huge fireball that throws the
cars around it. Big pileups near you get a slow-motion beat and a "💥 PILEUP ×N" counter (10, 25, 50, 100, 200).
On the map (N) a leaking tanker counts down where it drives (`⛽ TANKER 4 s`, then the blast ring), and a pileup of
5+ cars glows red over its crashes with the live count (`💥 PILEUP ×37`), orange once it stops growing.
At night on high quality the nearest cars light the road with headlight beams.
**Flattened cars (crush):** a traffic car can be folded flat: the body squashed to about a third of its height above
the sills (crumpled roof, a little wider), windows burst out (dark holes), tyres flat, every lamp dead, a flat shadow.
It is a dead wreck that never blows up (no leak, no secondary boom, no car-carrier spill) and its box is as low as the
car now, so you can drive over it like a speed bump. Glass shards, dust, a metal crunch with sparks; sometimes the horn
sticks on (a driver slumped on the wheel) or a car alarm starts, and the drivers around it brake and swerve. Who folds
them: the hero's hammer-fist (a hammered car hitting the street at 45 m/s or more), heavy machines / monster trucks
rolling over them (a car lighter than 2/3 of the wheel's load: a hatchback folds, a tanker shrugs it off), the god menu
and `cars crush`. Parked cars in the towns fold the same way under the hammer-fist.

Commands (`gca.do("…")`):
- `cars off|light|normal|rush|jam` — density (cars per km per lane: 0 / 4 / 9 / 18 / 60; `jam` = everybody crawls at
  ≤ 15 km/h). Normal is ×1.8 at rush hour (07–09 h and 17–19 h on the game clock). `cars` / `cars stats` = counts;
  `cars clear` tows every wreck (the core `cleanup` command / god menu "Clean up world" does too). (The word `traffic` still lists the sky planes.)
- `cars crush [n] [r]` — the n nearest cars within r m of you (default 8 within 80 m) stamped flat one after another,
  nearest first, ~0.14 s apart (an invisible giant walking down the street); `cars crush all 300` = every car within
  300 m. Cars beyond ~420 m fold as static wrecks. Answers `cars: 8 cars within 80 m about to be stamped flat…`.
- `jam [here|highway|at X Z] [length 1500]` — a traffic jam ahead of you on your road (all lanes, a broken-down truck
  with hazard lights at its head); `at X Z` = absolute map coordinates.
- `convoy <tankers|trucks|carriers|buses|vans> [6] [here|at highway]` — 3–8 trucks, 25 m apart, in the right lane ahead
  of you on the nearest highway.
- `pileup setup` — fog, rush-hour traffic on your highway and a jackknifed tanker across all lanes 400 m ahead: the
  cars behind can't stop in time.
- `cars aim [tanker|truck|semi|bus|van|carrier|car|taxi|suv|any]` — points every mount of your CURRENT weapon at the
  nearest live traffic vehicle of that kind (in front of you preferred, ≤ 1.2 km); the aim follows it as it drives.
  Then `trigger 3`. Answers `aim: Tanker at 212 m — fire with "trigger 3" …` or `error: no tanker in traffic within
  1.2 km …`. `aim off` gives the aim back.
- State: `gca.json().features.traffic` = `{ cars, kinematic, physical, wrecks, crushed, pileup: { size }, density, near, neon, simMs, draws, shot, caps: { cars, kinematic, physical, near, phone } }` (`caps` = the limits in use; phones run half of every cap: cars / bodies / detailed cars)
  (`crushed` = flattened cars still on the road; `shot` = `{ hits, smoking, burning, booms, spins, hot }`: bullet
  hits on traffic so far, cars smoking / burning now, cars your bullets blew up, tyre spin-outs, far cars made solid
  by your aim right now).

**Traffic under fire (X03 guns):** bullets wear traffic down. Every round adds damage (a 7.6 mm round ≈ 4 %; buses,
box trucks, semis and car carriers take 2.5× less, tankers ~1.4× MORE: they are the soft target). Stages: ~12 % the
windows burst (glass shards); 35 % the engine smokes from under the bonnet and the car slows down; 70 % flames come
out of the engine, the driver stops on the shoulder with the hazards blinking and the horn stuck, and the car cooks off
4–7 s later even if you stop shooting; past 100 % it goes up within a second (fireball, nearby cars thrown, chain
reactions). Tankers start LEAKING at 60 %: a burning fuel trail, the map countdown (`⛽ TANKER 6 s`), then the 32 m
blast that takes the road with it (a slow-motion beat when it happens in front of you). A low hit (tyre height) on a
fast car can blow a tyre: it lurches toward the flat, spins round and sometimes rolls, into the traffic around it.
Gunfire makes drivers brake and swerve. Range: whatever your gun points at turns solid out to ~1.6 km (normally only
cars within ~60–120 m of you are), so a minigun on a rooftop or a helicopter gun reaches a highway 500 m away; cars
beyond ~420 m don't fly when they blow up (they burn out where they stop). Traffic cars are also weapons targets:
homing missiles lock onto them and `aim nearest car` / `aim nearest truck` find them.

Scene (tanker under fire, film ~20 s): `car; teleport highway; cars rush; convoy tankers 6; wait 4;
weapon twinMg; cars aim tanker; trigger 3; wait 6` — hold the camera wide down the road: the tanker smokes, leaks
fire, the convoy behind brakes, then it goes up. On foot: `become foot; weapon minigun; cars aim tanker; trigger 4`.
Variant (spin-outs): `car; teleport highway; cars rush; wait 3; weapon twinMg; cars aim car; trigger 1` — repeat
`cars aim car; trigger 1` down the queue.

God menu: Tab → World → Traffic density / Flatten the cars around you / Tow every wreck; Tab → Spawn → Traffic:
Traffic jam here, Tanker / Truck / Car-carrier convoy, Pileup setup.

Scene (the foggy highway pileup, film ~30 s):
`car; teleport highway; cars rush; pileup setup; wait 2; gas 8` — then hold the camera on the chain reaction.
Scene (the giant's footsteps, film ~10 s): `car; cars rush; jam here 600; wait 3; cars crush 24` — hold a low camera
along the queue: the cars fold flat one after another, glass bursting, horns sticking on; then drive over them.
Variants: `convoy tankers 8; wait 3; gas 6` (ram the convoy: tanker roulette) · `convoy carriers 4; wait 3; gas 6`
(spill the car carriers) · `jam here 1500` then drive the wrong way along it ·
`cars rush` downtown at 17:30, then a big explosion at an intersection: cars scatter and fly.

**Neon traffic (R02 / R04, the neon realm):** on the realm's light-trail roads (B23, B26, B27; `drive style neon`)
every car, van, bus and truck is dark glass with glowing outlines: its body edges, window frames and wheel rims are lit
in the colour of the district it is driving through (the colour changes as it crosses a district border), its windows
glow faintly from inside, and the nearest ones throw a pool of coloured light on the black road beneath them. Lamps,
brake lights and indicators work as usual; charred wrecks go dark. `gca.json().features.traffic.neon` = how many
neon cars are drawn. Scene: `drive style neon speed 40; cars rush; wait 6` then ram the traffic at turbo.
- **Flat worlds (G07):** no traffic there. Entering one clears every car, wreck and leaking tanker; `jam`, `convoy` and
  `pileup` answer `error: no roads here`; Earth back (`earth`) → the lanes refill around you within a second.

### R05 · Stunt ramps everywhere

**Stunt ramps** — `ramps` lists kickers, loops, half-pipes and aimed launch ramps (aimed at wonders and landmarks);
`ramp aimed speed 85; turbo on` launches you at the target; some ramps are rigged.

- **Country kickers:** every 2–4 km of country road a kicker (lip 12–22°, 1.2–3 m) stands in its own shoulder
  pocket (the lane widens on the right, chevron board 150 m before, flashing arrows where the pocket opens). Every
  one passed the landing-zone check: straight, flat or downhill road for the whole flight at ~200 km/h, no bridge
  ends, tunnel portals, galleries or towns in range.
- **Stunt parks:** beside straight, flat country-road stretches (about one per 26 km of road) a 224 × 118 m concrete
  pad open to the road: a **14 m vertical loop** (helix: in at one lane, out one lane over; assisted above 17 m/s:
  it never fails above that, drops off below), a **half-pipe** (60 m long, 8 m walls), a **corkscrew** (a ribbon
  that rises 5 m while it banks to 120°; off the end an assist rolls you upright through a full barrel roll), a
  **step-up** (kicker onto a 6 m platform with a down-ramp), a **launch pad** over a dirt pit onto a dirt landing
  mound, and 2 kickers. Pop-ups: "LOOP!", "HALF-PIPE AIR", "CORKSCREW!".
- **Aimed launch ramps:** for landmarks (W05) and wonders (S01) within 6.5 km the game solves 20 m tall, 80 m long,
  30° ramps pointed at them, with a 600 m straight run-up deck (grade ≤ 4 %, on piers where the ground drops away)
  that **refills the turbo**. A sign at the start reads "→ NAME 1.1 km". The ramp is placed by a ballistic + glide
  integration so the car lands on the target; after the lip an aim assist steers the flight onto it. Landing within
  40 m = **BULLSEYE** (slow-mo); `ramps` reports the last result (bullseye or the miss distance, air time).
- **Rigged ramps (1 in 5 aimed ramps, red drums, "⚠" on the sign):** after you launch, 12 charges fire in pairs
  0.15 s apart from the run-up toward the lip (fireballs chasing your rear bumper), a 0.4× slow-mo dip, and the ramp
  sinks into its own crater. `ramps reset` rebuilds them.

Commands:
- `ramps [n]` → nearest ramps: `id`, kind (`kicker` / `mega` / `park` / `aimed`), target, distance, heading, + the last
  aimed launch. `ramps reset` → blown-up ramps stand again.
- `ramp <id|nearest|kicker|mega|loop|halfpipe|corkscrew|stepup|park|aimed|rigged> [speed N]` → the car on the run-up,
  aligned, at N m/s. Aimed: 500 m before the lip (default 60 m/s; solves the nearest landmark's ramp if none is known
  yet). Loop default 25 m/s, half-pipe 16, corkscrew 22, kicker 42 (110 m before it).
- Teleport places `ramp-…` (category road): stunt parks and aimed ramps, arriving on the run-up at speed.
- God menu → World → Stunt ramps. State: `gca.json().features.ramps` (parks / aimed built, bullseyes, last aimed,
  collapsed ramps, country kicker counters).

Filmable scenes:
- "Bullseye": `ramp aimed speed 85; turbo on; wait 4; barrel left; wait 6` (camera chase; the landmark grows ahead).
- "Loop": `ramp loop speed 25; wait 6` (upside down at the top ~4 s in, out upright).
- "Rigged": `ramp rigged speed 85; turbo on; wait 3` (look back: the ramp blows up behind you, slow-mo).

### R06 · Police & emergency

**Police** — cause chaos and the city answers: sirens, red-blue light bars, cruisers that chase and ram you. Nobody
arrests you: they just chase and crash. `wanted 3` sets the level directly.

- **Wanted level 0–5** (5 siren dots under the top bar, hidden in rec mode). Crashing into traffic / parked cars,
  knocking people over, blasts (huge = +2), Y13 damage dollars (> $50k per 10 s = +1, > $1M = +2), hitting a police
  car (+1) or destroying one (+2) raise it; −1 every 25 s without new chaos; out of their sight for 20 s after they
  had you = they give up. `wanted N` holds N for 60 s before it may decay.
- **Units by level:** 1 = one cruiser following ~20 m behind · 2 = three cruisers, the two nearest try PIT rams at
  your rear wheel (6 s cooldown each) · 3 = 4 units in a tight domino line (one brakes, the next rear-ends it) ·
  4 = 6 units + 2 tactical vans (Corvan Bastion) that overtake and brake in front of you · 5 = 8 units + the armoured
  Ferro Rampart ram truck, and roadblocks get a barricade of two parked buses broadside behind the cars.
  Units spawn 260–420 m away on the road network, out of view, drive the lanes (overtaking
  traffic) and leave them for an intercept once you are in sight within ~120 m. They are real fleet cars with full
  damage: they dent, lose panels, burn and blow up. Caps: 14 units desktop high, 8 medium, 4 low / phones.
- **Pile-ups:** two units slamming into each other within 10 m of each other near you = "🚓💥🚓 PILE-UP!" and a
  0.4× slow-mo beat (at most one per 8 s; counted in `pileups`). Brake hard in front of a domino line to start one.
- **Roadblocks (heat ≥ 3, every 45 s, or `roadblock`):** 300–600 m ahead on your route (the straightest road on
  from yours): 3–4 units parked across the road at 35°, 6 striped sawhorse barriers 8 m in front, a taper of 8 cones
  16–32 m before. Barriers (18 kg) and cones (3.5 kg) are light physics props: smash through and they fly ("💥
  ROADBLOCK SMASHED", a 0.35× slow-mo beat above ~65 km/h, +0.5 heat). Once you pass, its cars join the chase.
- **Helicopters:** heat ≥ 4 (≥ 2 while you fly) a police chopper circles you 90 m out at 70 m (a flying player: it
  follows 300 m behind). At night it sweeps a **searchlight** over you (additive cone + ground pool, no real light).
  At heat ≥ 3 and after big crashes a **news chopper** (white / coral) circles the story 300 m out at 140 m. Both
  are D01 targets: shoot or blast them, they spin down trailing fire and explode (+2 / +1 heat). Not on phones / low
  quality (except `newschopper`).
- **Emergency:** a huge / nuke blast, a plane ground crash or a traffic pileup of 6+ within 1.5 km (and near a road):
  a fire truck, an ambulance and a cruiser race in from 220–420 m along the roads with sirens, park in a 25–40 m ring
  around the site with lights flashing, crews step out (3 firefighters in tan + yellow, 2 medics in white + green,
  an officer). Firefighters walk up to 11–14 m and hose the fire (water jets + mist), the truck's roof monitor sprays
  too: every 8 s of water puts out the fires within 6 m of the aim spot (fx fires, burning fuel patches, burning fleet
  wrecks, wildfire), then the next spot (7 spots). They leave after 60 s on site. Fair targets: a destroyed fire truck
  sheds its ladder as a long physical piece and the crews run.
- New fleet vehicles (also in Spawn / Become): `fleet.policesuv` (Corvan Warden), `fleet.swatvan` (Corvan Bastion),
  `fleet.armored` (Ferro Rampart).

Commands:
- `police on|off|max|clear|status` → mode (max = always level 5), clear = every unit home + heat 0.
- `wanted 0..5` (alias `heat`) → set the wanted level.
- `roadblock [ahead N]` → a roadblock N m ahead on your route (default 300–600 by speed).
- `emergency [here | ahead N | at <place>] [fire|ambulance]` → responders to that spot (default all three, to you).
- `newschopper [here|off]` → the news chopper circles you for 2 min.
- Spawn menu (Tab → Spawn → Traffic): `spawn police.roadblock ahead 200`, `spawn police.firetruck ahead 60`,
  `spawn police.ambulance ahead 60` (a responding vehicle drives to that spot). God menu: World → Police (mode,
  wanted level, Roadblock ahead, Call fire & rescue here).

State: `gca.json().features.police = { heat, heatValue, mode, units: [{ kind, role, d }], cap, roadblocks, smashed, pileups,
emergency: { scenes, dispatched, firesOut }, heli, news, newsCam: {x,y,z}|null }` (role chase / block / respond /
parked / leave, d = metres from you; heli / news = off / in / on / out / down). Events: `police.heatChanged {level,
prev}`, `police.emergencyDispatched {position}`, `police.roadblockSmashed {position}`.

Scenes:
- Night chase + roadblock (~30 s): `night; teleport downtown; become fleet.muscle2; wanted 3; wait 2; turbo 3; gas 10`.
- Searchlight: `night; teleport downtown; wanted 4; wait 12` (the chopper arrives in ~10 s).
- Fire crew at work: `teleport downtown; blast huge ahead 200; wait 40` (responders arrive in 20–40 s, film them
  hosing the fire down; a fuel slick going up under the truck is a bonus).

### S01 · Megastructures (wonders)

**Wonders** — `wonders` lists arches, pyramids, sentinels, tethers, ring walls, monoliths; each is a place and a
target (`fly jumbo target arch`); hits bring down sections in stages; `wonders reset` rebuilds.

Kilometre-scale wonders that are not cities, placed by the seed (same seed → same list), visible from 30+ km (they
render past the camera's far plane and keep a hazy silhouette in clear air; fog and storms swallow them), all
crashable. Built so far: the **stone arch**: a 5 km catenary of 36 voussoirs, apex 1.8 km up, one always
7–10 km from the start city (more every ~25 km in rings 1–2). Each wonder is ONE D01 destructible with a part per
section: missiles, crashes, bombs and nukes break sections. Break the **keystone** and the two halves sag for ~6 s
(creaking, dust spilling from the joints), then fall for ~25 s, voussoir by voussoir from the tip, each landing in a
wall of dust kilometres wide, flattening the forest under it, crushing what it lands on, the ground shaking when the
boom arrives (distance / 343 m/s). The stubs near the feet stay standing; fallen pieces lie half-sunk in the ground
and are solid again once the dust settles. Then pyramids, Sentinels, the space-elevator tether, ring walls and monolith
fields:

- **Pyramids** (rings 2–3, one always 21–26 km out): 3 km tall on a 4.2 km base, five stepped tiers with a staircase
  up every face, a glowing doorway, a gold capstone. 20 wedge sections (tier × face): break a wedge and the wedges
  above it on that face **crumble in stages** (D03's staged rule): each one waits a seeded 0.5–6 s, groaning and
  spilling dust, then peels away outward with whatever still rests on it, so the face slides off from a random tier
  and the tiers below follow one by one; hit the capstone and it tumbles down the face.
- **Sentinels** (rings 2–4, one group always 12–17 km out): 1–3 original hooded, robed stone colossi, 1.2 km standing
  or ~0.96 km kneeling, amber eyes in a shadowed hood. 9 sections each: break the neck and the hood falls; break the
  robe and the whole statue topples like a felled tree.
- **Monolith fields** (rings 2–3): 40 black slabs 300–800 m tall with cyan seams, the tallest in the middle, two
  rows of them standing like dominoes: topple the first one (`wonders hit monoliths`) and the row goes down slab by
  slab.
- **The space-elevator tether** (rings 3–4, one always 14–20 km out, visible from the city): an anchor station with a
  ring of lights and a 6 m metal ribbon rising 30 km "into the clouds and out of sight" (it never draws thinner than
  ~1.5 px below 16 km, so it reads as a bright line from far away), red beacons every km, 4 climber pods crawling up
  and down at 40 m/s. Ram it or shoot it (segments below 12 km are solid): the ribbon **snaps**, the top half whips
  up into the sky and is gone, the lower half falls from the top down in coils across ~10 km of land, every 500 m
  piece landing in a dust wall; the climbers go with their half. Destroy the station and the whole ribbon escapes.
- **Ring walls** (ring 3): 600 m stone walls enclosing 12 km of land, 64 arcs on their own ground, crenellations,
  buttresses, a gate with two burning braziers facing the viewpoint. A breached arc cracks its neighbours: the breach
  widens arc by arc, each one toppling away from the blow.
- **Sentinel awakening:** hit a Sentinel's hood and its eyes flare, it turns to look at you (2.6 s), cracks at the
  neck, and the hood falls 1 km and **rolls downhill like a boulder**, flattening the forest in its path (D01 crush,
  dust, shake), until it comes to rest.
- **Every collapse, D03-style:** wonders keep their own collapse engine (km-scale pieces tumble free; D03's
  `ctx.collapse` would land them as rigid blocks) but share D03's beats: a hinging piece whose tip passes Mach 1
  (arch halves, pyramid faces) **booms** (vapour cone, an air shock, toast `💥 SONIC BOOM · <name> at N km/h`, event
  `collapse.boom`); the biggest landings (sections ≥ 120 m, at most one per 2.5 s per wonder) throw an F02 shockwave
  ring (`huge` from 400 m: cars within ~600 m flip), emit `collapse.impact` (F11's creaks + a layered boom) and a
  director impact beat; the first big landing of a collapse within 4 km of the camera dips into slow motion
  (×0.45 for 1.4 s).

Where: God menu → Teleport → **Wonders** (each entry = the wonder's gate, a viewpoint ~7 km out facing it; pick
ground / 500 m / 3 km / 10 km: in the air you arrive in a jet heading for it). Phone: ☰ GOD → Teleport → Wonders.
God → World → "Rebuild every wonder"; God → Chaos → "Bring down the nearest wonder".

Commands (`gca.do("…")`):
- `wonders [km] [kind]` — nearest 10 (default within 60 km): `wonder-<key> · name · kind · distance bearing · state`
  (`intact`, `collapsing n/36`, `wrecked n/36`, `not loaded` beyond view).
- `wonders go <id|kind|name> [ground|500|3000|10000]` — teleport to its gate (= `map go wonder-<key> [height]`).
- `wonders hit <id|kind> [keystone|head|neck|gate|top|base|N]` — break a section now; default = the weak spot: the
  arch keystone, a pyramid's front wedge, a Sentinel's hood (the awakening), the tether ~3 km up, the ring wall's
  gate, the first domino of a monolith row. `wonders fell <id|kind>` breaks the base. The wonder must be loaded
  (within view distance: ~30–50 km). After a teleport the wonders stream in nearest first in the background (no
  frame stalls): the one at your gate stands within about a second, far ones over the next seconds; keep a
  `wait 2`–`wait 3` between `wonders go` and `wonders hit`.
- `wonders reset [id|kind|all]` — rebuild (also D01 `damage restore`).
- `wonders try [kind]` — Codex TRY IT: a Viper 3 km from the nearest arch at 900 m, heading for the opening.
- Targets: `fly jumbo target arch in 15`, `target arch` (while flying), `fly viper target wonder-<key>` — aim at the
  wonder itself (the arch keystone), not its gate. `fly hammerhead agl 900 target arch in 20` dives into the keystone.
- `gca.json().features.wonders` → `{ loaded, collapsing, nearest: { id, kind, km, state }, dust, kinds }`;
  `features.structures` → streamer stats (`live`, `building`, `scanning` 1 while the lattice around a new place is
  still settling, `sites`, `cells`, `lastScanMs`, `lastBuildMs`).

More filmable scenes: `wonders go tether 3000; wait 4; wonders hit tether; wait 40` (the snap, then the coils);
`wonders go sentinel; wait 3; wonders hit sentinel; wait 25` (the awakening, the head rolling at you);
`wonders go monoliths 500; wait 3; wonders hit monoliths; wait 20` (dominoes). `?wondertest` in the URL flies you to
the nearest arch at 3 km and breaks its keystone (then a Sentinel's head) for a quick look.

Filmable scene — "Arch collapse": `wonders go arch 3000; wait 3; wonders hit arch; wait 30` (watch from the gate
in the jet: the halves sag, then fall into dust walls). Or crash into it: `fly hammerhead agl 900 target arch in 20;
wait 25`.

### S02 · Airports everywhere

**Airports** — wherever you are, an airport is a short drive or flight away (about one every 9 km in every
direction, ~15 within 30 km of the city). Kinds: **international hub** (two parallel 3.2 km runways, terminal with jet
bridges, control tower, hangars, fuel farm, 2 helipads), **regional field** (1.4 km runway, small terminal, tower,
hangar), **desert air base** (2.8 km runway, sand ground, 4 hangars, jet shelters), **military air base** (3 km runway,
hardened jet shelters, an alert line of jets, barracks, helipads), **mountain altiport** (a 900 m strip on a ledge
climbing +8 %: you take off DOWNHILL and the runway ends where the mountain drops away; a prop, a bizjet and the jets
on the flat apron at the top); island and tree-branch airstrips follow. Desert air bases and altiports belong to the
weird rings (ring 1+, from 40 km out since the rings grew 10×): hop there first (`biome go alpine`, `biome go desert`). Every airport has full runway paint (designators match the real heading), edge / threshold /
approach / taxiway lights that glow at night (visible ~15 km away at night), a windsock, a fence and a car park with
a gate. Planes are parked on every stand (jumbos, airliners, bizjets, props and the three fighter jets Viper,
Hammerhead and Wraith in their shelters): drive up and press F / BOARD to take one. Airports 3–12 km away show their
parked planes too (instanced silhouettes, one draw call per plane type for all far airports): from the air you see the
jumbos lined up at the next airport before you get there.
The home airport west of the city is `home` (now with 3 jet shelters and a helipad). The terrain levels itself under
each airport (hill airports sit on terraces).

**Fuel farm finale:** hubs (and desert / military bases) have a fuel farm of big white tanks on the apron, next to the
parked jumbos, plus fuel trucks and baggage carts. Everything parked is destructible: ram a parked plane or a fuel truck
hard, crash a plane on the apron, or blast it, and it cooks off. A tank going up slows the world down for a beat
("⛽ FUEL FARM — … is going up!"), and the blasts walk down the line of parked jumbos and airliners, each one exploding
in turn and left as a charred, broken, burning wreck on its belly. Everything is repaired on reset (R) or when you
come back later. **Far airports burn too:** the far silhouettes are destructible, so a meteor, a missile, an airstrike
or a nuke on an airport 3–12 km away cooks its parked planes off one by one (a fireball each, smoke columns, a toast
"🔥 <airport>: N parked planes cooked off"); fly there and the wrecks are still charred on their stands.
**Burning airports on the map:** open the map (N) during a chain and the airport glows on the chaos layer with a live
count, e.g. `Alder Intl · ⛽3 ✈️5` (tanks · planes · fuel trucks gone): red while blasts keep coming, orange while it
burns (~2 min), then gone. Tap it for a director cut; `map events` lists it as `live`; state:
`gca.json().features.airports.burning` = `[{ id, name, tanks, vehicles, planes, chain }]`.

Commands (`gca.do("…")`):
- `airports [km] [kind]` — airports around you, nearest first: `id · kind · name · distance bearing · elevation ·
  jets ready · parked`. Kinds: hub regional desert military altiport (island branch when their islands / trees exist). Default 30 km.
- `fly <type> at <id | nearest [kind] | home> [stand]` — start lined up on that airport's runway (into the wind),
  brakes on; `throttle max` to roll. `stand` = in the parked plane on its stand instead. Types: prop, bizjet,
  airliner, jumbo, viper, hammerhead, wraith.
  Examples: `fly airliner at nearest hub`, `fly prop at 2_0`, `fly jumbo at home`.
- `airport go <id | nearest [kind]>` — teleport (car) to that airport's car park, facing the apron.
- `airport fly <type> <id | nearest [kind]> [stand]` — same as `fly … at …`.
- `airport board <type>` — board the nearest parked plane of that type at a loaded airport (fade, then you are in it
  on its stand).
- `airport info <id | nearest>` — kind, elevation, runways, active runway, stands.
- `airport takeoff [<id | nearest [kind] | home>] [type]` — fade, then lined up on that airport's active runway (into
  the wind) in the take-off plane (default: the last plane you flew, else the Viper; or give a type). The same as the
  map: N → tap / click an airport pin (✈️ 🛩️ 🏜️ 🛡️ 🏔️ — every airport within 40 km is on the map) → **🛫 Take off here**
  (keyboard F, pad RB inside the map). God menu: Tab → World → Airports (take off at the nearest, pick the plane).
  Examples: `airport takeoff nearest hub wraith`, `airport takeoff home jumbo`.
- `airport ignite` — the nearest LOADED airport's fuel farm blows up (start the chain on demand; be within ~3 km).
  God menu: Tab → Chaos → Airports → Fuel farm finale.
- Teleport places: `airport-<id>` (car park) and `airport-<id>-rwy` (runway threshold, lined up), e.g.
  `teleport airport-home-rwy`. Tab → Teleport → Airports lists them.
- State: `gca.json().features.airports` = `{ nearest: { id, type, name, km, bearing, stands }, within30km, types,
  loaded: [{ id, type, near, parked, wrecked }], far: { airports, planes, wrecked, draws, tris }, takeOffType,
  placement, builds: { inFlight, built, avgMs, maxMs, jobs } }` (`far` = the silhouettes of airports 3–12 km away;
  `builds` = airports built off the main thread by the airport worker and the build slices still pending, e.g.
  `jobs: ["0_-1:near"]`). Streaming airports in no longer stutters: the worker builds each airport's meshes, the main
  thread only finishes them in ≤ 1.5 ms slices (`perf` shows `airports.build` / `airports.plan` / `airports.statics`).

Scenes:
- Night departure: `night; fly airliner at nearest hub; throttle max; wait 25` (runway lights streaming past).
- Sunset line-up: `sunset; fly jumbo at nearest hub; wait 2; throttle max` — the parked jumbos and the terminal on the
  left as you roll.
- Military: `fly bizjet at nearest military; throttle max; wait 18` over the shelters.
- Fuel farm finale (~25 s): `airport go nearest hub; wait 3; airport ignite; wait 20` — or from the air:
  `fly jumbo target airport-<hub id> in 14` dives into the apron next to the farm. Variant: `fly airliner at nearest hub stand; wait 2;
  airport ignite` and watch the line of planes go up from the cockpit.
- Far airport strike (~20 s): `fly viper agl 600 speed 250`, `airports` → pick one 4–8 km ahead, then
  `meteor giant at airport-<id>` (or `meteors shower at airport-<id> count 14 radius 500`, any missile, a nuke) and
  watch the horizon: the parked silhouettes go up one after the other; then `fly viper at <id>` to roll out between
  the burning wrecks.
- Map take-off (the command does what the map pill does): `airport takeoff nearest military wraith; wait 1; throttle max;
  wait 12`.
- Altiport cliff launch: `biome go alpine; wait 6; fly wraith at nearest altiport runway; throttle max; wait 14` — rolls
  downhill and drops off the ledge (an altiport's `airport-<id>-rwy` place is the TOP end, facing down the slope).
  Altiports are ring-1+ airports (40 km+ from the city): `airports 30 altiport` lists the ones around you.
- **From a flat world (G07):** airports are not there (they unload). `airport takeoff`, `airport fly …`, `fly <type> at
  <airport>` and the map's "Take off here" bring Earth back first behind their fade, then start you on the runway / stand.
- **Phones (quality.isMobile):** at most 2 remote airports are drawn, within 8 km; parked-plane silhouettes only within
  4 km, the detail mesh within 900 m. Film airport skylines from far away on a desktop viewport.

### S03 · Big farms

**Farms** — `farms` lists big farms; barns break apart, silos explode in chains, fields burn; each farm is a place and
a target (`target farm`, `target silo`, `target barn`). Working farms stand across the farmland (one per ~1.5 km² of
B02 fields), as ranches on the savanna (no silos, big corrals) and in the fields around Lake City, plus one farm
guaranteed 3–6 km from the city. Each sits on a level gravel yard facing the nearest country road, with a dirt track
out to it: a **red gambrel barn** (40 × 20 × 16 m), a **row of 2–4 steel grain silos** (Ø 8 m, 28 m tall), a white
**farmhouse** with a porch, a **machine shed**, a **wind pump** whose head turns into the wind and whose wheel spins
with it, troughs, **yard lamps** (they glow at night: the silos stand lit in the dark), two tractors and a combine
parked in the yard, fenced pens around.

**Everything breaks:** the barn is 12 sections (6 long-wall panels, 2 gambrel gables, 4 roof quarters) that fail
one after another when hit (a car at speed punches a wall out, a bomb takes a corner and the roof folds in, the roof
sheets fly as panels); the house and the shed collapse floor by floor; the wind pump topples. **Silos are grain-dust
bombs:** a hit lights one (smoke and flames at the hatch), 0.6–1.8 s later it blows: a fireball out of the top, the
roof spins 40 m into the air and crashes down in the field, the body buckles and topples (usually into the next silo)
and the blast (30 m) lights its neighbours: the row pops one after another (`🌾💥 SILO CHAIN ×n`), the first blast
dips into slow motion. **Harvest moon:** every blown silo throws a column of burning grain ~120 m up that comes down
as hundreds of glowing embers drifting with the wind, and ~5 s later the field around it catches fire in a ring
(wheat and fallow burn hardest, ploughed earth not at all). Wreckage stays until `farms reset` (or until you are
4 km+ away and the farm unloads).

**Hay, fences, machines:** 40–120 round bales (Ø 1.6 m, 350 kg) lie in rows across the wheat and fallow fields around
each farm. Within 300 m they are real bodies (the nearest 160): ram one and it rolls, blast one and it flies, on a
slope it keeps rolling; explosions and fire light them (a rolling fire wheel for ~20 s, then a charred lump), a big hit
bursts one into loose hay. 0.6–2 km of post-and-rail fence rings the pens and lines the road side: drive through it
and the panels snap into flying planks; blasts flatten it. Two tractors and a combine stand in the yard: solid, and a
hard hit blows the fuel tank (the wreck burns). Pens are laid out for cows, pigs, sheep, horses and a chicken run
with a coop (the animals themselves come with C05).

Commands:
- `farms` → nearest known farms first: `name (id) · distance bearing · silos intact/total · barn standing|down ·
  animals · at x z` (searches the nearest farmland when none is near). State: `gca.json().features.farms` =
  `{ loaded, detailed, physics, colliders, silosBlown, chains, bales: { attached, bodies, burning, burst, awake },
  fences: { panels, broken }, embers, farms: [{ id, name, kind, dist, silos, silosIntact, sectionsDown, bales, fence,
  animals }] }`.
- `farms go [n|id] [air]` → teleport to farm n's gate (34 m outside the yard), facing it. Places: Teleport → 🚜
  `farm-<i>_<j>` (`farm-g` = the one near the city); 🚜 pins on the map.
- `farms ignite [n|id]` → light the first intact silo of the nearest (or n-th) farm: the chain runs by itself.
- `farms reset [id]` → rebuild barns, houses, sheds, silos and roofs (all loaded farms, or one).
- Targets: `fly airliner agl 30 target silo in 8`, `fly jumbo target farm in 10`, `fly hammerhead target barn in 6`.
- God menu: World → Farms (go / light the silo row / rebuild), Chaos → Farms → Harvest moon.

Filmable scene — "Silo chain": `teleport farm-g; wait 2; fly hammerhead agl 120 target silo in 6; wait 15` (or
`farms go; wait 2; farms ignite`), film 15 s from the gate: the row pops one by one, roofs spinning up, embers raining.

Filmable scene — "Harvest moon": `night; farms go air; wait 6; farms ignite`, film 20 s: lamp-lit silos, the
grain-dust fireball, a column of embers 120 m into the night sky, then the wheat burning in a ring.

### S04 · Car showrooms

A glass car dealership: **Coastline Motors** replaced the old garage building in the start-city hub (the player spawns
right in front of its glass wall). A bright two-storey hall, 35 m of floor-to-ceiling glass (9 × 2 panes) under a pink
neon name sign, seven slowly turning display platforms with cars on them (one "star" car on a raised platform: a
supercar, a limousine or a monster truck), a mezzanine along the back, a service door at the side and a mint
drive-through paint booth with roller doors at the back. **Every S05 town** (not villages) has one too, named after
the town ("Pinebrook Motors"): it takes a frontage on the main street (a garage / hall / shop lot and its neighbours),
stands on a plinth with ramps up from the street at the glass and at the service door, and comes and goes with the town.

- **Through the glass**: hit the front wall above ~15 km/h and the panes burst just before you reach them; the faster,
  the wider (150 km/h ≈ 8 panes across both rows). Shards rain and glitter on the floor, the display cars get thrown
  off their platforms, and a big smash shakes the neon sign loose: it flickers, sparks and drops. Slower than that,
  the glass holds (you bonk off it). Weapons and blasts break it too.
- **The turntables keep turning** with whatever wreck is left on them.
- **The hall itself breaks**: each wall, the roof, the mezzanine and the paint booth take damage separately (crash
  through a side wall, blast the back wall). Lose the back wall and a side (or both sides) and the roof comes down in
  slabs onto the display cars, crushing them, bursting every pane left and dropping the sign, in slow motion.
- **Drive in at the side door** (or stop anywhere inside the hall) under 25 km/h: the SHOWROOM prompt appears
  (F · pad INTERACT · phone SHOWROOM button). The garage opens on its **Showroom** tab: every hero car and every
  generated vehicle (cars, sports, utility, service, buses…) as cards with a class filter, a colour row, a **finish**
  row (Stock · Gloss · Metallic · Matte · Pearl · Chrome; hero cars: gloss to pearl) and a size row (×0.5–×4 for
  generated vehicles), plus a **Weapons** row that bolts V08 mounts on at the door (Keep · Bare ·
  Interceptor · Sentinel · Artillery · Wasteland). DRIVE rolls you out of the service door in it at 15 km/h; Back returns you to
  the door in your car. Hero cars keep the full garage (paint, wheels, kit, stance, perf).
- **Paint booth**: drive through it at any speed: three puffs of coloured mist, a confetti pop and a random two-tone
  paint job with matching rims and a random finish (gloss, metallic, pearl, matte; a generated car comes out chrome
  one time in five).
- `damage restore` (or `showroom restore`) rebuilds the glass, the sign and the display cars.

Commands:
- `showroom list` · every showroom with distance and intact glass (`showroom status` = same)
- `showroom go nearest|<name|id> [dist 45]` · on its forecourt, facing the glass (town showrooms exist while their town
  is loaded: `towns go; wait 3; showroom go nearest`)
- `showroom smash [speed 150]` · 160 m in front of the nearest glass wall, facing it, already at 150 km/h
- `showroom open [nearest|<name>]` · open the garage on the Showroom tab (DRIVE leaves by that door)
- `showroom pick <defId|coupe|hatch|muscle|suv…> [color #hex] [size 2] [finish gloss|metallic|matte|pearl|chrome] [mounts none|interceptor|wasteland|artillery|sentinel]`
  · choose in the open showroom (e.g. `showroom pick bus color #ff7a6b`, `showroom pick super color #ffb38a chrome`,
  `showroom pick monster size 2 mounts sentinel`)
- `showroom drive` · drive out of the service door in the pick (`gca.json().control.playable` = `fleet.<id>`)
- `showroom paint` · a paint-booth job on your car right now
- `showroom wall roof|back|side|door|mezzanine|booth` · knock one part down · `showroom collapse` · both walls go,
  the roof lands on the display cars (also Tab ▸ World ▸ Destruction ▸ Collapse the showroom roof)
- State: `gca.json().features.showrooms` → `{ sites, nearest: { name, broken, panes, displaced }, candidate, paints }`

Filmable scene: `showroom go nearest; wait 1; showroom smash; slowmo 0.4; wait 4; slowmo off` — the glass wall
explodes across the frame, display cars cartwheel off their platforms, the neon sign sparks and falls.
Collapse scene: `showroom go nearest dist 60; wait 2; showroom collapse; wait 5` — dust walls, roof slabs pancake the
turning display cars, every pane bursts outward.
Second scene: `showroom open; showroom pick bus color #ff7a6b; showroom drive` — a coral city bus rolls out of
the service door.
Chrome scene: `showroom open; showroom pick super color #ffb38a chrome; showroom drive; wait 1; time 18` — a mirror
supercar rolls out into a sunset and reflects the sky (also `fleet drive limo chrome`, `fleet spawn sports x6 ahead 20
matte`, `fleet finish chrome all` re-finishes your generated car + every spawned one).

### S05 · Towns & villages

**Towns** — `towns` lists towns and villages (pastel, alpine, adobe, stilt, candy, neon, voxel styles); each is a place
and a target; gas stations explode, water towers flood the street. Every country road leads somewhere: small towns and
villages sit on the R01 country roads (the road itself is the main street), about one settlement per 2–4 km of road,
never closer than 1.5 km to each other, in rings 0–3. A **village** is a 200–350 m main street with 8–20 houses and
two landmarks; a **town** is a 500–900 m main street with 30–80 buildings, shops downtown, houses outward, 1–3 cross
streets and a square. Names are unique within 30 km (`Ashford`, `Cedar Springs`, `Juniper Mesa`, `Lark Bayou`,
`Pixel Blocks`…) and are painted on the water tower and on WELCOME TO boards at both ends of the main street.

**Landmarks:** a **gas station** (canopy, 4 pumps, a buried tank, a snack shop: it is an S07 chain site: one hit and
the forecourt goes up pump by pump), a chrome **diner** with a DINER neon pole sign, a two-storey L-shaped **motel**
behind its car park (MOTEL + red VACANCY neon), a 30 m **water tower** on four legs with the town's name on the tank and
a red beacon on top, a **chapel** with an 18 m bell tower and spire, and the **square**: paved, a fountain, benches,
corner trees, lamps and people chatting on it (more people at the diner and the gas station). Towns are busy:
a crowd fills the square round the fountain and window shoppers stand in front of most shops (C04 static crowds,
within ~1.3 km; `fstate` → `features.towns.towns[].crowdAreas`). When a water tower goes over they film it, then
run from the flood. Main streets have parking
lanes, sidewalks, street lamps, striped shop awnings, storefront signs (BAKERY, CANTINA, BAIT, ARCADE…), front lawns.

**Styles by biome:** `pastel` (ring 0 farmland / forest / Lake City: coral, mint, lilac, butter houses, gable roofs),
`alpine` (chalets with steep dark roofs, lantern lamps, cone trees), `adobe` (desert: flat roofs, domes, rafters
poking out of the walls), `stilt` (swamp: wooden houses on piles over the water, no levelling), `candy` (frosting
roofs with icing rims, lollipop lamps, pink trees), `neon` (dark walls, glowing neon fins on every shop, neon tube
lamps, every window lit), `voxel` (cube houses with cube roofs, stacked-block lamps, cube trees).

**Destruction:** every building is a D02 lot: crash into it, shoot it or blast it and it fractures where it was hit,
floors pancake, rubble and dust (`city` command shows D02 stats). Gas stations chain. **Water tower flood:** the tower
stands on four legs (D03 structure); shoot or blast one leg and the whole tower tips over toward it (a breath of slow
motion when you are close), the tank bursts where it lands and a 300 m³ wave runs down the main street both ways (a
translucent water front with spray, ~250 m each way, 16 m/s slowing down): it shoves parked cars and people sideways
into the shop fronts and drags cars along the street. **Parked cars** line the main-street parking lanes and the motel
car park: within ~220 m of you they are real 1.3 t bodies (ram them, blast them, flood them); enough damage blows one
up and its blast lights its neighbours; the hero's hammer-fist folds one flat (a third of its height, glass out, dead:
no blast; R04's crush look). At dusk the windows light up (neon towns glow all night) and the street lamps
glow, light the pavement and borrow the pooled real lights (no lights are added); the water tower's red beacon blinks
and the motel's VACANCY tube flickers. **Voxel towns pop into cubes:** in a voxel town (`towns go voxel`) every building is a stack of cubes: ram it, shoot
it or blast it and it bursts into ~120 tumbling cubes (190 on high, 46 on low) that fly off the hit point, bounce down
the street and settle in a heap; ram one fast enough and the car keeps going straight through the cloud. Bullets knock
single cubes off the walls. `R` (or `damage restore`) stands the houses back up. **Storefront glass:** when a shop,
the diner or the gas-station shop breaks (D02), its whole window line bursts out onto the sidewalk. **Neon lamps:**
street lamps glow, pool and light the street in their own colour (neon tubes in neon towns, lollipops in candy towns).
Main streets never get an R01 lay-by. **Cross streets are real roads:** a town's 1–3 cross streets end in a
cul-de-sac and are part of the road network: nav directions route along them (the main street between two of them is
a 50 km/h stretch), and R04 traffic turns into them, crawls round the cul-de-sac, stops at the main street and waits
for a gap before pulling out (main-street traffic has priority; no trucks or buses in the cul-de-sacs). **Road signs:** highway gantries before a junction add a panel for the nearest
town reachable through that junction's country roads (`ASHFORD 4` with an arrow toward it), and a town's own country
road has green `ASHFORD · 1.2 km` boards 40 m in from each end for the drivers heading in (towns the scan has already
seen: from a cold start the first gantries may still be blank).

**Blackout:** when a town's gas station starts its chain (or the flood hits the
street) the town loses power 1–2 s later: windows, shop neon, signs and street lamps go dark (`⚡ BLACKOUT` toast at
night), only the fires light the street; ~30 s later the power flickers back on.

Commands:
- `towns [style]` → known towns / villages nearest first: `name (town-<id>) · style size · distance bearing ·
  buildings · loaded · at x z` (searches around you when none is near). State: `gca.json().features.towns` =
  `{ loaded, physics, colliders, buildings, kit, builds, drops, known, pool: { boxes, roofs }, towns: [{ id, name,
  style, size, dist, buildings, physics, down, gas, tower }] }`.
- `towns go [n|id|name|village|town|<style>] [air]` → drive into that town on its main street, ~120 m before the centre,
  in the lane (air = 90 m above the square). `towns go neon` = the nearest neon town (searches the neon realm).
- `towns find <style>` → the nearest town of a style. `towns info [id]` → layout details. `towns reset [id]` → rebuild.
- `towns pop [n]` (default 3) → break the n buildings of the nearest town nearest to you: a voxel town pops them into
  cubes, any other town fractures them (D02, shops and the diner first: their storefront glass bursts onto the
  sidewalk). `R` restores. God menu: Chaos → Towns → Break the nearest buildings.
- `towns flood [id]` → snap a leg of the nearest standing water tower (the one facing you): it tips over toward you,
  bursts and floods the main street.
- Places: Teleport → 🏘️ `town-<id>` (the 10 nearest; pins with the names on the map).
- Targets: `fly airliner agl 40 target town in 10` (the main street), `target <town name>`, `target village`,
  `target water tower`, `target motel`, `target diner`, `target chapel`, `target square`, `target gas station` (S07).
- God menu: World → Towns (drive into the nearest town / village, above the nearest town, rebuild),
  Chaos → Towns → Topple the nearest water tower, Jumbo down main street (dusk).

Filmable scene — "Main street landing": `sunset; towns go air; wait 3; fly airliner agl 40 target town in 10; wait 3;
gear; wait 10`, film the jumbo coming down the main street at dusk: welcome board, gas station, diner, motel sign, the
water tower, lit windows, people scattering on the square.

Filmable scene — "Gas station chain": `towns go; wait 3; fly hammerhead target gas station in 6; wait 10`.

Filmable scene — "Blackout": `night; towns go; wait 4; fly hammerhead target gas station in 6; wait 14`, film the main
street from the square: the forecourt goes up pump by pump, then every window and lamp in town cuts out.

Filmable scene — "Voxel pop": `towns go voxel; wait 4; towns pop 3; wait 6`, film from the lane ~40 m back: three
cube houses burst into tumbling cubes that bounce down the street and settle in heaps; then drive straight through
the next house (≥ 30 km/h): the car keeps going through the cloud of cubes.

Filmable scene — "Cul-de-sac traffic": `towns go; wait 6`, look down a cross street: cars turn in off the main
street, crawl round the cul-de-sac and wait at the stop line for a gap in the main-street traffic.

Filmable scene — "Water tower flood": `towns go; wait 4; towns flood; wait 9`, film from the street ~80 m from the
tower: the leg snaps, the tower leans and falls across the lots, the tank bursts, the wave comes down the street and
sweeps the parked cars into the shop windows.

### S06 · Stadiums & arenas

**Arenas** — `arenas` lists the **stadiums** (a live match, 12,000 fans), **racetracks** and **demolition-derby bowls**
near you (distance + live state, e.g. `match 2–1 · 67' · 11800 fans`). `target stadium` crash-lands on the pitch;
stands, floodlights and the scoreboard collapse.

**Stadiums** (about one per 15 km of realistic land, one guaranteed 3–9 km from the city, on a level plaza with its
own access road): an oval bowl ~240 × 190 m, four stands 30 m high with roof canopies (64 sections) and four corner
fans, **12,000 fans** (low quality 4,000) in team shirts (the home end, the away end, mixed on the long sides) who
**do the wave every 40 s** (a ripple of standing fans with arms up running around the bowl), jump on goals and
panic when something hits; **22 players** (4-4-2, two kits, keepers in their own colours) chasing a real ball (your
car can punt it), passing, shooting, scoring (the crowd roars, `GOAL!` flashes on the scoreboard, kickoff), a
match clock (6 s per minute) and full time; **four 60 m floodlight towers** (at night the bowl is floodlit: light
pools on the pitch, halos on the heads); the **giant scoreboard** (30 × 10 m, live score + clock) hanging on four
cables from the floodlight towers over the centre circle; LED ad boards, dugouts, goals.

**Destruction:** every stand section is a D03 structure (hit points, ground + neighbour supports, staged collapse):
crash a plane or a car into it, blast it, shoot it: sections **fold over**, a section that loses both neighbours goes
too, the fans on it ride it down and a dozen fly off as ragdolls; any blast in the bowl throws the nearest fans out
of their seats (up to 40 per hit, ≤ 256 ragdolls PC / 64 phones) and sends the players flying, everyone else
screams. The floodlight towers are D03 columns: topple one and its lamps flicker, spark and die. A jet coming in low
at the stadium makes the players scatter before it arrives.

**Scoreboard drop (the touch):** shoot one of its cables (or `arena scoreboard`): the board swings down on that corner,
the other cables snap one after another (sparks, a twang), it falls onto the pitch and explodes in a shower of
sparks, and the **floodlights flicker out one tower at a time** (sparks at each head), leaving the stadium lit only by
the burning board.

**Racetracks** (about one per 30 km on flat farmland / savanna / salt flats / desert, one guaranteed 7–17 km from the
city): a 2.2 km circuit (1 km main straight, two hairpins, kerbs, gravel traps, Armco, tyre walls), a chequered
start line with a five-light gantry, a pit lane + pit building with garages and a control tower, two **300 m
grandstands** packed with fans (they do the wave, jump up at every crash) and **12 race cars** (low quality 6) lapping
at 150–220 km/h: braking zones (brake lights), slipstream, overtakes, headlights at night. Anything that touches a
car (you, a wreck, a blast) turns it into a real fleet car with its speed: dents, parts, glass, fire, and the pack
behind piles into it (yellow flags: the others slow and steer round the wreck). Wrecks are towed and the field
refilled from the pit exit once you leave (or `arenas reset`). Grandstand sections collapse like the stadium's.

**Derby bowls** (about one per 20 km, one guaranteed 2.4–7.5 km from the city): a round dirt ring 120 m across inside
a wall of concrete blocks and tyres (the gate on one side), 11 bleacher sections of fans around it and **10 battered
cars ramming each other nonstop** (each picks a victim every 2–4 s, reverses out of jams, random reverse bursts).
**Drive in through the gate and they come for you too.** Big hits make the crowd jump; a wrecked car is towed and a
fresh one rolls in through the gate 20 s later while you are within 500 m. From afar (no physics) the cars wait in
the ring.

**Commands**
- `arenas` — the nearest stadiums / tracks / derby bowls with distance and live state; `arena info <id>`.
- `arena go <stadium|track|derby|arena-id> [air]` — teleport there (stadium: on the touchline at halfway; track: the
  pit lane exit; derby: outside the gate facing the ring; `air`: 700 m out, 260 m up, looking at it).
- `arena go track wrongway` — on the main straight facing the oncoming pack.
- `arena scoreboard [cable 1-4]` — cut a cable: swing, drop, blackout. `arena blackout` — floodlights out.
- `arena wave` — start the wave now. `arena goal` — the home side scores (cheer, GOAL! on the board).
- `arenas reset` — rebuild stands, floodlights, the scoreboard, every fan (also: Reset destruction).
- Targets (`target …`, `fly <type> … target …`): `stadium` (the centre circle), `scoreboard` (homes at 46 m: the board
  itself), `grandstand` / `stand` (the north stand), `floodlight`, `racetrack` / `track` (the start line), `derby` (the
  ring centre), `arena-<id>`.
- Places: `arena-<key>` (🏟️ / 🏁 / 💥, Teleport ▸ Arenas, pinned on the map) = the pitch centre / the pit lane / the gate.

**Filmable scenes**
- *Pitch invasion:* `night; arena go stadium air; wait 3; fly airliner agl 30 target stadium in 10; wait 12; replay`
  — the players scatter, the airliner clips the end stand (it folds), fans fly, 12,000 scream.
- *Scoreboard drop:* `night; arena go stadium; wait 4; arena scoreboard; wait 8` — swing, snap, drop, explosion,
  the floodlights die one tower at a time.
- *The wave:* `arena go stadium air; wait 3; arena wave; wait 8`.
- *Jumbo on the scoreboard:* `fly jumbo target scoreboard in 12`.
- *Wrong way:* `arena go track wrongway; wait 1; turbo 4; gas 4` — turbo head-on into 12 cars at 200 km/h.
- *Derby:* `arena go derby; wait 4; gas 3` — drive into the ring; the cars turn on you.
- *Grandstand strike:* `fly jet target track in 10` on the start line (the main grandstand behind it).

Limits: fans are cards (billboards); corner fans and the plaza don't collapse; race cars are on rails until something
touches them (no race timing); derby cars only run while you are within ~700 m (beyond, they wait in the ring).

### S07 · Chain-reaction sites

**Chain reactions** — places built to blow up beautifully. `chains` lists the **refineries** (distillation columns,
pipe racks, three rows of big white tanks, LPG spheres, a flare stack with a constant flame), **fuel depots** (bunded
rows of tanks, LPG spheres, a truck loading rack), **fireworks factories** (five sheds, a yard of 60 crates, an
earth-covered magazine), **power plants** (two 120 m cooling towers, turbine hall, boiler, a 160 m chimney, a
transformer yard) and the **gas station at every highway rest stop** (canopy, 4 pumps, a buried tank). Lattice sites
sit about one per 10–15 km of realistic land on a level gravel yard with their own access road; one of each kind is
guaranteed within ~3–17 km of the city (fireworks within 9 km).

**One spark is enough:** any hit (a missile, a bomb, gunfire, a crash into a pump, a burning truck, a neighbour's
blast) lights a node. It burns (flames, smoke, a venting jet of sparks in its last second), then explodes and lights
its neighbours: the reaction walks the whole site for ~30 s (refinery ~40 s, gas station ~14 s), at most 3 big
blasts per second, with burning fuel pools, flying tank roofs, hot shell plates, a pipe blast racing along every rack,
distillation columns toppling, the gas station canopy dropping onto the pumps (the buried tank goes up last) and the
cooling towers telescoping down into their own dust. The first big blast dips into slow motion; a smoke column rises
over the site. **Burnt sites stay burnt**, even after you leave (charred wrecks, cooling towers down) until
`chains reset` or Reset destruction rebuilds them. A chain still running when you leave **goes on out of reach**: you
watch it from afar (below), and if you come back before it ends the real chain picks up where it is.

**Seen from 15 km (far view):** beyond the build radius (4.5–7 km) every refinery, depot, fireworks factory and power
plant is drawn as a silhouette out to 15 km (high; medium 12, low 8): cooling towers, distillation columns, the flare
stack, the 160 m chimney, the tank farm, the LPG spheres and the big halls, in the same haze as the land around them.
At night **red obstacle lights blink** on the cooling-tower rims, chimneys, flare stacks and tall columns (in sync per
site, a few pixels even at 15 km) and the refinery's **flare flame** flickers orange on the horizon. A burnt site looks
burnt from afar too (charred, towers reduced to stumps, tanks squashed, columns lying, beacons and flare out).
**Watching a chain from afar:** each blast is a flash of light on the horizon (white-orange; coloured at a fireworks
factory, white for its magazine finale), its distant boom arrives seconds later (sound at 343 m/s: 29 s from 10 km),
tanks squash, distillation columns topple and the cooling towers telescope down on the skyline while the column
climbs.
**Smoke columns:** a burning site raises a column that climbs to ~1.2 km (refinery; depot 950 m, power plant 720 m,
fireworks 620 m, gas station 340 m) over ~40 s, leans downwind, spreads into an anvil, glows orange at its base at
night (with a fire glow under it) and holds for minutes after the last blast (refinery 6 min, depot 5, power 3,
fireworks 2.5) before fading over a minute. It stays when you fly away (it marks the place on the horizon and on the
map) and fades out near the camera so the real smoke owns the close view.

**Night sky show (fireworks factory):** every burning crate stack and shed sends its stored shells up (~600 over the
30 s chain on high, ~360 medium, ~150 low): peonies, gold willows, crackles, rings, chrysanthemums with gold tails and
two-colour bursts 100–250 m up, each lighting the valley in its colour (pooled flash lights, no new lights), with
booms and crackle pops delayed by distance. Some shells skitter low over the yard and set more crates off. When the
earth-covered magazine goes, every shell left launches at once, the rest of the factory detonates and a white flash
lights everything for kilometres ("🎆 … FINALE!"). It works by day too; at night (`night`) it is the show.

Commands:
- `chains` → nearest sites first: `id · name · distance · nodes: intact / burning / exploded` (+ not-loaded lattice
  sites with their key). State: `gca.json().features.chains.sites` = `[{ id, kind, name, dist, nodes, intact, burning, exploded, active }]`.
- `chain ignite <id|nearest|refinery|depot|fireworks|power|gas> [node #|tank|sphere|column|pump|crate|magazine|…]`
  → lights it (default: the node that walks the longest). `chain info <id>` → node counts per kind, walk depth.
- `chain go <id|refinery|depot|fireworks|power|gas> [air]` → teleport to the site's gate facing it (`air`: 600 m
  out, 250 m up). Places: Teleport → Sites (💥 `chain-<key>`), 💥 pins on the map.
- `chain watch [id]` (also `watch chain`) → director orbit over the burning (or nearest) site for 35 s.
- `chains reset` → rebuild every burnt site (loaded or far). `chain dump` / `spawn chain.dump` → a fuel dump (6 tanks
  + a pipe rack) 70 m ahead, anywhere.
- `chain far` → the far view: radius, sites drawn as silhouettes (`built near` when loaded), glow points, smoke
  columns (alpha), burnt sites remembered. State: `gca.json().features.chains.far` =
  `{ radius, sites, silhouettes, parts, glows, columns, columnsF10, burnt }`.
- `chain burn <id|refinery|depot|fireworks|power|nearest|all>` → a site out of reach goes up from afar: its chain
  unzips over ~30–40 s in the far view (flashes, falling silhouettes, booms, the column climbing, a 💥 mark on the map
  counting `Refinery · 12/40`); a loaded one is lit for real. `chain burn all` = every chain site within the far view
  (≤ 12). God menu: Chaos → Chain reactions → Set every chain site in view ablaze. `features.chains.far.remote` =
  `[{ key, name, exploded, total }]` of the chains going up out of reach.
- Targets: `target refinery`, `fly hammerhead target refinery in 12`, `target fireworks`, `target gas station`,
  `target power plant` (aim = the next intact big node).
- Map: a burning site glows on the chaos layer, e.g. `Refinery · 12/40`.

Filmable scene — "Fireworks finale": `night; chain go fireworks air; wait 8; chain ignite fireworks; wait 1; watch chain`,
film 35 s (state: `gca.json().features.chains.shells` = `{ flying, launched, bursts }`).

Filmable scene — "Refinery unzips": `chain go refinery air; wait 8; chain ignite refinery; wait 1; watch chain`,
film 40 s. Or by hand: `fly hammerhead target refinery in 12` and fire a missile into the first tank.

Filmable scene — "Count your crimes" (far view): `sunset; chain burn all; wait 30; fly viper agl 1500` (or `night` for
the beacons and the orange glow under each column), film 20 s: smoke columns standing over the horizon, cooling towers
and flare flames in the haze. `chain far` lists what is on screen. Columns persist after Reset: `chains reset` clears
them for clean takes.

### S08 · Bridges that fall

**Every highway and country-road bridge breaks** (girder bridges, valley viaducts, sea crossings, overpasses, the
approach viaducts of the Halcyon Bridge and the Narrows crossings). A bridge is built of deck pieces (~24 m) resting
on piers (every ~48 m) and on the land at both ends. **Blow a pier** (missile, bomb, a crash, `X` beside it): the
pier bursts into concrete chunks and **both spans on it swing down about their other pier**, hinging from the far
end and slamming into the valley or the sea, **cars and trucks riding them down** (traffic on a falling span turns
physical; the player's car rides the span within 1 km). **Shoot a deck piece**: the span folds in a V about its two
piers. Lose two neighbouring piers: the span between them drops flat. A falling span can crush the next pier
(dominoes). Concrete chunks and dust burst off both fracture lines, spans plunging into water throw a wall of spray,
and when **the deck under your own car goes** the game dips into slow motion for a breath ("⚠️ THE DECK IS GOING").
**Traffic queues at the broken edge** from both sides (lanes close over the gap), **nav reroutes** around the broken
road, and the road at the gap counts as gone (no respawn on it, the ground is the valley floor).
A span cut by a streaming boundary still swings as one. Fallen pieces stay where they landed (you can drive on them)
until `bridges reset`, Restore destruction, or until that stretch of road streams out (~1.2 km away) and back.

Commands:
- `bridges` → the breakable bridges near you, nearest first: `1. Bridge 3.2 km E #412 · viaduct · 340 m long, 64 m
  up · 210 m away · intact` (bridges stream in with the road, ~1 km around you).
- `bridge go [speed N]` → fade, the car on the road 300 m before the nearest real bridge (≥ 120 m long, ≥ 12 m up,
  routed within 6 km), driving onto it at N m/s (default 26).
- `bridge break ahead` → blows the pier 30–420 m in front of you (the span you are about to drive onto falls);
  `bridge break nearest` / `bridge break <n>` → the pier of bridge n (from `bridges`) nearest to you.
- `bridge unzip [n]` → every pier of that bridge blows one after another, 0.35 s apart, starting from the end nearer to
  you: the whole viaduct comes down span by span.
- **Suspension bridges**: the Halcyon's 600 m navigation span and about half of the Narrows crossings (every main
  span ≥ 500 m) are suspension bridges: twin-leg portal towers up to ~180 m over the deck, sweeping main cables, a
  hanger every 12 m, self-anchored back-stays; the rest stay cable-stayed (A-frame pylons with fans of stays).
- `bridge break pylon` → the nearest tower / cable-stayed pylon of a sky-high crossing (every W01 Narrows strait, the
  Halcyon's navigation span when its run is breakable) blows: the tower topples with its stays and its blinking red
  beacon, and the main span it carried **unzips from the tower outward**, one ~24 m deck piece every 0.3 s (hangers /
  stays snapping with sparks), cars riding each piece 55 m down into the sea. A cable-stayed pylon drops ITS half of
  the main span (the other pylon's stays hold theirs); a suspension tower drops the whole main span and **its main
  cables snap**: four whipping steel ropes (verlet, pooled 8) recoil from the cut toward the standing tower, flick up
  and swing down into the water ("🪢 CABLES SNAPPED"). Shooting a single main-span deck piece now only punches a hole
  (the rest hangs on). The pylon takes ~5 rockets; `target pylon`, `fly hammerhead target pylon`. Get there with
  `drive road narrows`.
- `bridge ram [ship type]` → **a ship rams a pier**: the nearest ship within 3 km (or a new container ship, any type
  from `ship lineup`, spawned ~400 m off the bridge broadside to it) steams at OVERDRIVE into the nearest pier standing
  in water; when its bow reaches the pier the pier goes over away from the bow, the hull is holed (it floods), concrete,
  spray, a breath of slow motion, "🚢 … RAMMED BRIDGE …", and the spans above fall onto / around the ship. Any free
  ship works the same way: drive one at the helm into a pier, `ship ram <id> at <x> <z>`, adrift hulls (≥ 2 MJ).
- `bridges reset` (or `bridge reset`) → every broken bridge back.
- Targets: `target bridge`, `fly hammerhead target bridge` (the nearest standing pier of the nearest breakable bridge).

Scene "Drop the Narrows": `drive road narrows; wait 8; cam orbit; bridge break pylon; wait 15`. Scene "Ship vs
bridge": `drive road narrows; wait 8; bridge ram container; cam orbit; wait 40`. Scene "Drive off the edge": `bridge go speed 24; wait 5; bridge break ahead; wait 10` (the span in front drops while
you brake; film from the car or `cam orbit`). Scene "Unzip": `bridge go speed 0; wait 3; cam orbit; bridge unzip; wait
20`. Agent state: `gca.json().features.bridges` = { sections, pieces, piers, down, falls, splashes, standIns, ropes
(whipping cables now), snaps (main-span pieces let go), rams (piers rammed by ships) }.

#### Dams & valley floods

Lakes above a valley are held back by **concrete arch dams** (24 columns, 300–900 m wide, 40–80 m tall near the start;
the nearest is ~5 km from the city). Between the lake and the dam the valley is a **reservoir**. Blow a block
(missiles, a jumbo, a nuke, or the command): the crest cracks and **water jets out**, pressure fails the neighbouring
columns one by one, the **centre gives way** and the lake **drains through the gap for 60–90 s** (the lake and the
reservoir visibly drop) as a **25 m foaming wall racing down the valley** at ~25 m/s (decaying to 3 m over 15 km):
it shoves cars, debris and traffic along, flattens trees in a 60 m swathe, smashes buildings / parked planes (D01
'flood'), throws animals, sprays off its crest, roars, and dips into slow motion when it reaches you. Its front glows
on the Map (`🌊 FLOOD · 18 m`). **The flood is real water**: inside the wave `waterInfo` reports a fast 'river'
(body id `flood`, level = the wave surface, current = the front speed), so your car floats and is swept down the
valley (then sinks like in any river), ships and buoyant things float on it, and every loose car, truck and wreck in
the water is lifted and carried along with the current. Dams appear in Teleport (🏞️, category site) and as Map pins,
and **stay visible from up to 20 km** (far silhouettes of the 16 nearest beyond the 6 km build radius).

Commands:
- `dams` → the dams near you, nearest first: `1. Pine Water Dam · 550 m wide, 53 m tall, valley drops 42 m · 5.1 km
  NE · standing · dam-65519` (the list fills within a few seconds as lakes are surveyed, 22 km around you).
- `dam go [n]` → fade to the valley floor 1.1 km below the dam, facing it (right in the flood's path).
- `dam break [nearest|n|dam-<key>]` → crack the crest now, the centre gives way 2 s later. A dam that is not streamed
  in yet (> 6 km) teleports you to its foot first and bursts ~2.5 s after it appears.
- `watch flood` (or `dam watch`) → the camera rides 150 m above the wave front for 30 s (C / CAM ends it).
- `dams reset` (or `dam reset`) → every dam rebuilt, the lakes refill over 20 s (Restore destruction works too).
- Targets: `target dam`, `fly jumbo target dam`.

Scene "Valley flood": `dam go; wait 6; dam break nearest; wait 4; watch flood; wait 30`. Scene "Run from the wall":
`dam go; wait 6; dam break nearest; wait 3` then drive down the valley at full turbo. Agent state:
`gca.json().features.dams` = { known, built, cracks, breaches, nearest {id, name, distance, height, width, state},
flood {front, height, length, lakeDrop, pushes, trees} | null }.

### S09 · Live SAM sites (base air defence)

The air-defence turrets of the military bases are live: each one keeps its rounds (a quad = 4, reloading one at a time)
and shoots real surface-to-air missiles at sky-traffic planes within 6 km (one SAM per plane; it comes back for
survivors after 20 s). Once you attack a base, its turrets shoot at YOU too, whatever you drive or fly: the SAM pops
straight up out of the tube in a cloud of booster smoke, pitches over and curls after you ("🚨 SAM LAUNCH" warning +
vibration). They are heat-seekers: flares (H / pad SPECIAL2 / phone FLARES in a jet) decoy them, a lit afterburner
draws them. A hit on an airliner breaks its parts like any missile (engines on fire, wings off).

Commands (`gca.do("…")`):
- `sam` (alias `sams`): list the live sites (rounds, HOSTILE, distance) and the SAMs in flight.
- `sam here`: a hostile quad site 1.2 km in front of the camera (shoots at you within 6 km). `sam here calm` = sky
  planes only. `sam off` removes it.
- `gca.json().features.sam` = `{ sites, inFlight, atPlayer, fired }`.

Scene (flares vs SAMs, ~14 s): `fly viper agl 600 speed 260; wait 2; sam here; wait 3; cam chase; wait 3; flares; wait 4; sam off`.
Sky-traffic version: `traffic density 3; sam here calm; wait 10` near the home airport: airliners on approach get
picked off one by one.

### S09 · Military bases

**Military bases** — `bases` lists them; hangars, radars, bunkers and ammo dumps are targets; ammo dumps cook off for
20 s; `tank at nearest` puts you in a parked tank. Every military airfield (one ~8 km north of the start city, about
one per 20–30 km beyond) is a fenced fort named "Fort <name>" on a level 3.4 × 0.64 km pad: the 3 km runway with its
taxiway, **5 hardened jet shelters** with a fighter in each, an alert jet on the apron, helicopters on the pads, the
tower, barracks and the fuel farm, plus the base compound around it:

- **3 arched hangars** on a west apron, a fighter (Viper / Hammerhead / Wraith) parked inside each. Each roof is 6
  barrel sections on hidden ribs: a bomb or rocket that takes one section makes its neighbours **fold in one after
  another** (0.3–0.75 s apart) onto the jet below, which is crushed and wrecked; knock a side wall out and the whole
  roof caves in.
- **10 parked battle tanks** (V04 Rook, 4 on low quality) in two rows in the tank park right by the gate. Real
  vehicles within ~1.3 km: shoot them, ram them, or walk / drive up and press **F** (pad INTERACT, phone **TAKE THE
  TANK**) to climb in. A tank you drive off stays where you leave it until `bases reset`.
- **2 radars**: red-and-white masts with a dish turning 0.6 rad/s. The dish (500 hp) shot off its mast tumbles to the
  ground; break the mast and the whole thing topples.
- **4 live air-defence turrets** (twin launcher pods): they track the nearest sky-traffic plane within 6 km (scanning
  when none) and **fire real heat-seeking SAMs** at it: two-round salvos 0.45 s apart once the head is on target and
  the plane is within 4.2 km, smoke trails, proximity fuse, wings and engines break off (an airliner passing a base
  can come down). Once you damage the base ("🚨 Fort … is on alert") they swing onto **you** within 4 km, a salvo
  every ~6 s per turret ("🚀 SAM LAUNCH" toast): in a jet, **flares** (H / pad / phone FLARES) decoy them; on the
  ground they slam into your car. A kill blows the head off.
- **The perimeter fence is breakable**: ~1 600 panels of chain link with a green privacy screen and barbed wire on
  canted arms around the whole 3.4 km pad. Drive (or run a tank) through it at ≥ 6 m/s and the panels you hit lie
  flat in your travel direction; a blast blows them away in pieces. The **gate boom** (red / white) snaps and
  cartwheels off when rammed. Everything stays broken until `bases reset`.
- Loaded bases now read from as far as the airfield renders (12 km, in the terrain's haze); beyond that, known bases
  keep a **far silhouette** (hangar roofs, radar masts, watchtowers, bunkers) out to ~20 km.
- **2 bunkers** (20 000 hp, earth-covered): only big explosives / a bunker buster crack them: they sink, scorch and
  blow out with an inner blast and a rubble pile.
- **3 bermed ammo dumps** east of the gate (the first ~450 m from the tank park). A hard hit (≥ 150 dp), fire or
  their destruction lights one: it **cooks off for 20 s**: tracer bursts in every direction (4–8 / s), a mortar shell
  lobbed every ~0.8 s that lands 80–600 m away as a small explosion (radius 12 m: it can light the next dump or the
  fuel farm), pops at the dump, fire; then the **mushroom**: a huge blast (90 m reach), a rising stem and cap of
  fire, a shock ring that **topples every watchtower of the base** as it reaches them (slow motion if you are within
  1.5 km).
- **6 watchtowers** along the fence (they topple when hit), **3 fuel bladders** (blast + burning fuel), a gatehouse
  at the barrier gate.

Commands:
- `bases` → known bases nearest first: id (`base-<i>_<j>`), distance, bearing, intact hangars / ammo dumps / tanks /
  radars / bunkers / watchtowers / turrets, alert.
- `bases go [n|id] [air]` → teleport inside the gate (air: 120 m up).
- `tank at nearest|<id|n>` → teleport next to the tank parked nearest the gate and climb in; the turret swings onto
  the nearest ammo dump (`machine fire` to shoot).
- `bases ignite [all]` → light the nearest ammo dump (or all of them) of the nearest loaded base.
- `bases reset` → rebuild everything (D01 / D03 restore around the base), tanks back on their spots.
- `bases alert on|off`.
- `bases sam [on|off|you]` → air-defence report (launches at planes / at you); `off` = they only track sky traffic,
  `you` = put the nearest base on alert (its turrets fire at you).
- Targets: `target ammo dump`, `target hangar`, `target radar`, `target bunker`, `target watchtower`,
  `target military base`. Places: `base-<id>` (Teleport ▸ Bases, ⭐ pins on the map).
- State: `gca.json().features.bases` → loaded, known, cooking, shells, nearest {id, name, dist, alert, hangars,
  hangarsIntact, ammo, ammoIntact, cooking, tanks, tanksParked, radarsUp, bunkersIntact, towersUp, turretsUp,
  fenceBroken}, sam {launched, atPlayer, atSky}. Event `bases.sam` {base, target} on every launch.

Filmable scenes:
- **Cook-off from the air:** `bases go air; wait 3; fly hammerhead agl 300 target ammo dump in 12; wait 25`.
- **Tank vs ammo dump:** `tank at nearest; wait 6; machine fire; wait 25` (the dump cooks off, the ring flattens the
  watchtowers).
- **SAM gauntlet:** `bases go air; bases sam you; fly viper agl 400; wait 12` (turrets fire at you; press H for
  flares, film the missiles curling off after the decoys).
- **Fence crash:** `bases go; drive; wait 1` then floor it along the inside of the fence: panels go flat in a long
  row, the gate boom cartwheels away.
- **Airliner down:** `bases go air; wait 30` near a base under a busy sky: the turrets pick off the next plane that
  comes within 4 km.
- **Hangar fold:** `bases go; wait 3; fly hammerhead agl 200 target hangar in 10; wait 8`.

### SH01 · Ships (eight real-scale ships + a jet ski, sea traffic on the lanes)

The seas are alive. Nine original ships, built in code at **real proportions**, each with a silhouette you can tell
from 5 km and named breakable sections (SH03 splits them): **Skeeter** jet ski (3.3 m) · **Rip Tide 38** offshore
speedboat (11.6 m, twin outboards, rooster tail) · **Marnie Gale** stern trawler (34 m, A-frame gantry, net drum,
outriggers, gulls wheeling over it) · **Halcyon Azure** superyacht (92 m, navy hull, glass decks, helipad, beach club,
a **pool party** dancing on the upper deck) · **Coastline Spirit** car ferry (186 m, bow visor, stern ramp, twin funnels,
140 cars + 16 trucks) · **Meridian Atlas** container ship (300 m, deckhouse 2/3 aft, 20 bays × 16 rows × 6 tiers of
boxes, lashing bridges) · **Pelican Crown** VLCC tanker (330 m black wall over a red underbody, pipe manifolds,
catwalk) · **Solstice Grandeur** cruise liner (300 m, 66 m tall, 12 balcony rows: ~2,000 lit windows at night, glass
atrium, spiral waterslide, 20 orange tenders) · **Bastion** aircraft carrier (320 m, 76 m angled flight deck, island,
catapults, wires, elevators, deck lights).

- **Traffic**: O01's shipping lanes become loops (out along the lane, a half turn, back on a parallel leg: opposing
  ships pass port to port). Open-sea lanes carry container ships, tankers and liners; coastal lanes ferries, yachts,
  trawlers, speedboats. Every carrier anchorage holds a Bastion; the superyacht rides at anchor off the Lake City
  marina. Same seed = same ships in the same places at t = 0. ~24 ships within 13 km (phones 12). Far ships are
  instanced impostors (the near ship's own far LOD: no pop), near ones (≤ 4, high 6, phones 2) are **real kinematic
  ships** that heave, pitch and roll on the live waves: cars, planes, debris and ragdolls hit them like a moving cliff
  (and can ride the decks). Every moving ship drags a wake (Kelvin V + churned centre); speedboats throw a rooster tail.
- **Rules of the road**: where two lanes cross, the ship that reaches the crossing later slows to 30 % until clear and
  gives one long blast; a big ship gives **two long blasts** when you cross its bow under 300 m. Horns are delayed by
  distance (343 m/s): you see the ship, then you hear it.
- **Night**: red / green sidelights, white masthead and stern lights, red beacons on the masts, the carrier's deck
  lights; lit windows everywhere.
- **Spawn**: Spawn → Ships (U repeats at the crosshair): it appears on the sea in front of you, broadside, sailing
  across your view (a spiral search finds water ≥ draft + 2 m within 3 km, else "No water here: teleport to a sea").
  Reset (R) never touches traffic; "Clear spawned ships" removes yours.
- **Teleport**: Superyacht anchorage, Container lane, Tanker lane, Ferry crossing, Liner route, Carrier at anchor
  (beside the nearest such ship, in the air facing it). **Map**: hull glyphs with heading and length; card → 🔭 Watch it.

| Command | Effect |
|---|---|
| `ships` · `ships 20` | list: `#3 container "Meridian Atlas" 2.4 km NE, hdg 270, 23 kn · far` (nearest first) |
| `ships traffic off\|on\|dense` | sea traffic density (spawned ships stay) |
| `ships stats` | counts (near / far / spawned / lanes / wakes) + triangles per LOD and type |
| `ship spawn <type> [here\|ahead <m>\|at <x> <z>] [heading <deg\|n\|e\|s\|w>] [speed <kn>\|anchored]` | e.g. `ship spawn liner ahead 800 heading e speed 18` · types: speedboat jetski trawler yacht ferry container tanker liner carrier |
| `ship lineup [dist=750] [gap=150]` | all 9 types abeam, 150 m apart, anchored, bows toward the camera, 750 m in front (the row slides to water that floats them all) |
| `ship look <id\|nearest\|type>` | slow orbit camera around it (C ends it) |
| `ship horn [id] [long\|2]` · `ship info [id]` · `ship clear` · `ship despawn <id>` | horn / details / remove spawned / remove one |
| `ship lights on\|off\|auto` · `ship visor\|ramp open\|close [ferry id]` | nav lights · the ferry's bow visor / stern ramp |
| `boat …` | alias of `ship` (e.g. `boat spawn speedboat ahead 200`) |

**Off the rails (drop, snap, beach, sink).** Any real ship can leave its rail and become a **free body**: real gravity,
buoyancy on up to 20 hull stations (waves sampled per station: it bobs, pitches and rolls back upright, capsizes past
70°), drag, and ground contact that works anywhere (it lands on beaches, slides up sand, rests on its side, sits on
the sea floor). Hard landings hole the hull or **break a long hull in two**; holes flood the hull station by station
(Torricelli inflow + water spilling over the bulkheads, × `sinkspeed`) until it trims, lists and goes under with a
final plunge (bubbles, steam). A snapped ship becomes two pieces (momentum kept, torn ends sag, jagged lit cross-
sections, a fuel flash, sparks, tearing steel): each half floods through the break, the stern rises, they sink.
A ship that floats upright and dry again sails on. Map card on a ship: 🏖️ **Beach it** (OVERDRIVE to the nearest
coast: it ploughs up the sand, flattens trees, smashes what's on the beach), 💥 **Snap it**, ⬇️ **Drop it** (150 m).
GOD → World → Ships has the same four for the nearest ship (+ "Hole the nearest ship").

| Command | Effect |
|---|---|
| `ship drop [ship] [m=150]` | lift it straight up and let go: a wall of spray (≥ 15 m/s holes it, ≥ 32 m/s snaps a long hull) or a crater on land |
| `ship split [ship] [0..1=0.5]` · `ship snap` | break at the hull joint nearest that point (0 stern … 1 bow): two sinking halves |
| `ship hole [ship] [bow\|fwd\|mid\|aft\|stern] [port\|starboard] [m²=12]` | a hole below the waterline: it stops, floods, lists to that side, sinks |
| `ship scuttle [ship] [fast]` | bow holes (6 m², fast 25 m²): it settles by the head and goes under |
| `ship beach [ship]` · `ship ram [ship] [at <x> <z>\|here]` · `ship ram [ship] off` | OVERDRIVE to the nearest coast / to a point (ABSOLUTE) / back to its lane |
| `ship grab [ship]` · `ship release [ship]` | freeze it where it is (held) / let it go |
| `ship sinkspeed <n>` | flooding time scale (default 6; 20 = fast) |

`[ship]` = `#id`, a type (`liner`), `nearest` (default) or a bare id. `ships` lines show the state (`adrift`,
`beached`, `sinking`, `held`, `ramming`, `piece`) with flooded %, list and trim.

`gca.json().features.ships` = { traffic, ships, near, far, spawned, lanes, held, adrift, pieces, ramming, sinkSpeed,
counts: { grabs, releases, splits, holes, rams, beached, sunk }, nearest: [5 lines] }. `ctx.ships` (IShips: list / get
/ spawn / despawn / nearest / grab / damage / split / ram) is the API SH02–SH05 and the hero's ship lifting build on.

**Scene "Liner drop"**: `day; weather clear; ship spawn liner ahead 900 heading e anchored; wait 3; ship look nearest;
wait 2; ship drop liner 220; wait 12` (it falls 220 m, hits the sea at 66 m/s, the hull snaps, the halves trim and
go under). **Scene "Beaching"**: `ship spawn container ahead 700; wait 2; ship look nearest; ship beach nearest; wait
60` (it turns for the nearest coast at OVERDRIVE and ploughs up the beach).

**Scene "Golden fleet"**: `sunset; weather clear; fly jumbo over sea agl 60; ship lineup 1000; wait 2; heading 90; wait 25`
(the row of nine stands in the sea ahead, speedboat to carrier; fly low along it). Night variant: `night; ship spawn
liner ahead 900; ship look nearest; wait 20` (the liner's 2,000 windows, nav lights, the wake).

### SH02 · Drive any ship (jet ski to supertanker)

Every ship is yours, like the planes. **Small boats** (jet ski, speedboat) are a throttle: slam W and the bow lifts,
the hull climbs onto the plane, a rooster tail shoots up and it skips across the swells (airborne off the big ones,
the engine revs free in the air). **Big ships** ring an engine-order telegraph (FULL ASTERN … STOP … FULL AHEAD ·
FLANK): the bell rings, the deck shudders, black smoke puffs from the funnels and the hull gathers way for minutes;
FULL ASTERN from full speed takes the table distance to stop (tanker ≈ 1.1 km). Real hydrodynamics on every hull:
buoyancy per hull station (draft, trim, pitching into waves), GM roll righting (liner rolls in ~20 s, speedboat < 3 s),
thrust ∝ shaft², resistance ∝ v² (0 → 90 % top speed in the table time: speedboat 6 s, tanker 3 min), rudder with
prop wash (ships turn while gathering way, the turning circle is the real one at any speed), big ships **heel outward**
in turns, planing boats **bank into** them, bow thrusters below 3 m/s. **OVERDRIVE** (hold Shift / pad A / phone 🔥):
god thrust ×4, ×1.25 top speed, black funnel smoke. Ram anything: hard contacts are `shipImpact` events (D01 impact
damage at the bow, sparks, debris, a steel groan; big rams hole the plates; a ram over 150 MJ gets a slow-mo beat and a
"💥 RAM · n MJ" card). Beach it: the hull ploughs up the sand, heels ~10° over as the bilge digs in, flattens trees
(BEACHED on the HUD, R refloats). Drop the anchor at speed: the chain runs out (you see it), then she swings round it
(above 12 m/s the chain parts). Blow your horn and the two nearest ships answer a moment later. While you drive, the real **traffic ships near you leave their rails** and sail on the same dynamics (2 / 4 / 6 by
quality within ~1.5 km): an autopilot keeps them on their lane; when your ship is within 3 lengths ahead of one it gives
**5 short blasts** and turns hard to starboard at half speed. Ram one and both hulls slew round for real (a rammed
traffic ship leaves its rails on the spot); out of reach they rejoin their lane, hurt ones stay drifting wrecks.
HUD bottom-left (phones: beside the stick): telegraph with the live shaft
needle (or the throttle bar), knots + km/h, heading, rudder, tags.

**Controls** — PC: F boards (within 12 m of a small boat's boarding point, 30 m of a big ship or her side; from the car the
BOARD prompt shows the ship) or Become → Ships · small boats W gas / S brake-reverse / A D steer / Shift turbo · big
ships W/S telegraph (tap = one step, hold = a step every 0.35 s), A/D rudder (centres when released), Space crash stop
(FULL ASTERN, STOP rung once she stops) · H horn (hold = long blast) · 1 anchor · C camera (chase → bridge → bow → orbit →
top-down) · X engine room explodes (fireball, she floods) · R refloat at the last safe pose · F exit (your car on the
nearest shore road; the ship drifts, engines stopped). Pad: left stick X rudder, RT / LT gas-brake or telegraph, A
OVERDRIVE, D-pad ← anchor, D-pad → horn, X exit, R3 camera. Phone: drive stick (up/down gas or telegraph, sideways
rudder), telegraph gauge beside it, HORN · ANCHOR · BOOST (hold) · EXIT.

| Command | Effect |
|---|---|
| `ship <type> [here\|at <x> <z>\|ahead <m>\|at sea] [heading <deg\|n\|e\|s\|w>] [speed <kn>]` | take the helm of a new one (nearest water; `at sea` searches 9 km). e.g. `ship tanker heading 90`, `ship speedboat at sea heading e speed 30` |
| `ship drive [nearest\|#id\|type]` | take the helm of an existing ship (traffic or spawned) |
| `telegraph full\|half\|slow\|stop\|astern\|half astern\|slow astern\|crash\|flank` | ring the telegraph (`crash` = crash stop) |
| `overdrive on\|off` | god thrust ×4, black smoke |
| `rudder <deg>` · `rudder port\|starboard [deg]` · `rudder midships` | hold a rudder angle (+ = starboard, ±35°); planes keep `rudder left\|right [s]` |
| `course <deg\|n\|e\|s\|w>` · `course off` | autopilot heading hold (works the rudder for you) |
| `ship speed <kn>` · `ship speed off` | autopilot speed hold (sets the shaft order) |
| `anchor drop\|up` | drop at speed: 2 s chain run, then she pivots round it |
| `horn [n] [long]` | n blasts |
| `ship ram <id\|nearest\|type\|x z>` | (at a helm) your ship at OVERDRIVE into it (leads a moving ship); any rudder input takes the helm back |
| `beach [nearest]` | (at a helm) OVERDRIVE onto the nearest coast until she grinds to a stop; not at a helm = the nearest ship does it |
| `cam chase\|bridge\|bow\|orbit\|top\|next` · `ship cam …` | ship views (the bow cam for beachings, top-down shows the wake) |
| `ship exit` | leave the helm (car on the shore road) |
| `ship test stop [run]` | crash-stop table: SH02 table vs the model for every type; `run` = full speed + crash stop now, the measured distance pops up |
| `ship state` | one line: knots, telegraph, rudder, heading, trim, list, draft, beached, anchor |

`gca.state()` adds a `SHIP` line at a helm (`Solstice Grandeur: 18.2 kn · FULL AHEAD · rudder 12° · hdg 090° · trim 0.3° ·
list -4.1° · draft 8.62 m · anchor up`); `gca.json().features.ship` = { type, kn, telegraph, shaft, overdrive, rudder,
heading, trim, list, draft, designDraft, beached, airborne, flooded, anchor, autopilot, cam }. Events: `shipImpact
{shipId, position, velocity, normalSpeed, energy, other}`, `shipHorn`, `shipTelegraph {shipId, order}`.

Filmable scene — **Liner beaching**: `day; weather clear; ship liner at sea heading e; telegraph full; overdrive on;
beach nearest; cam bow; wait 35; cam orbit; wait 10` (sand spray, trees flattened, she heels in the sand). Also:
`ship speedboat at sea; telegraph full; wait 4; cam chase; wait 6; rudder 30; wait 4` (rooster tail, banking turn) ·
`ship tanker at sea heading 0 speed 15; wait 2; telegraph crash; cam top; wait 60` (a kilometre to stop).

### SH03 · Sinking ships (flooding compartments, the hull snaps, whirlpools, burning seas)

Ships die like ships. Every hull section is split into a **port and a starboard watertight compartment** (liner 12,
tanker 4 + 10 cargo tanks, speedboat 2). A hole below the waterline gurgles in (Torricelli: Q = 0.6 A √(2 g h)), the
water is **weight** in its compartment: one side holed → she **lists toward the damage** (5–25°; a big one rolls her
past 70° and she capsizes), the bow holed → she **trims by the head**. Water spills over the bulkhead crests into the
next compartment and pours in over the deck once it is under: **progressive flooding**. Half-flooded compartments lose
GM (free surface): she lolls. The **hull girder** is checked 5×/s (bending moment at every section joint vs its
strength, weaker where it burns and for good where something blew up): past 80 % she **groans** (deep steel groans,
creaks, the camera trembles), past 100 % — or a flooding hull past 18° of trim — she **snaps**: the Titanic moment.
Slow-mo 0.25 for 2.5 s, a break camera side-on to the gap, a spray wall, steam from the engine room, the tearing roar,
torn decks lit and flickering. **Tankers and container ships break into 3**: their long broken halves keep a hull beam
(the torn girder holds half its strength), so 7+ s after the first snap the half that bends hardest (usually the stern
as it rises) snaps again — or anyway once a half trims past 26°. With the **F03 director on** (`director on`, O) the
director films the break side-on (its own slow-mo), the stern standing up against the sky and a big hull going under
(an orbit round the whirlpool); off, the break camera does the snap. F11 voices `shipGroan` (a held steel groan at the
joint), `shipBreak` (steel cracking + tearing + the sea rushing in + a sub rumble) and `shipSink` (air roaring out)
through the game's mixer (they stretch in slow-mo and arrive late with the distance). Momentum is conserved (`ship sink` / agent state logs the error). The stern falls back
(slam ring), floods through the open break, stands up vertical against the sky, hangs and slides under; the bow planes
away and dives. Where a big piece (> 20,000 t) went under a **whirlpool** spins for 25 s (foam spiral, pulls lifeboats,
debris, jet skis and you toward the eye), bubbles boil up, deck chairs pop to the surface, and 6–10 s later the
**boilers** dome the sea white with a muffled boom. Fires spread section to section (soot, windows going dark, put out
when the section goes under). A holed **tanker** leaks a **burning slick** every 4–6 s per tank: the sea catches fire
(≤ 24 alive, phones 10). Tanker cargo tanks hit by a blast go up in **120 m fireballs**, deck plates flying.
**People and boats**: as she floods (30 %), lists past 12°, trims past 8° or on ABANDON SHIP, the liner's 20 and the
ferry's 12 lifeboats swing out of the davits one by one, are lowered down her side and motor away with red hand flares
(a blast flips them: they tumble as bodies and float keel up; a whirlpool swallows them). A deck crowd on the nearest
sinking ship runs to the high side / uphill, and past 8° of list, after the snap or on ABANDON they go over the rail
(C03 ragdolls that splash and float; up to 24, phones 8). Traffic ships that sank come back on their lane 2 min later.
`sinkspeed` scales time: 6 (default) = a scuttled liner is gone in ~3 min (snap at ~13° of trim after ~2 min, the stern
stands ~70° with its propellers 90 m up for 20–40 s, then slides under). Any weapon holes hulls through D01
(explosions A = π (0.25 r)², bullets pinholes, beams slits, fire / lava set sections burning).
**Container avalanches** (SH05 slice): when a box ship snaps, the bays either side of the tear empty into the gap (≤ 30
boxes per piece, phones 12); a deck heeling or trimming past 20° sheds its top tiers over the low side (faster the
steeper: a stern piece standing up cascades its stacks into the sea), and boxes on a deck going under float off. Each
box leaves its hold and becomes a loose 12 m container: near the camera a real body (≤ 60 / 30 / 16 by quality, 4–28 t,
floating high on four buoyancy points with the waves, drifting with the wind, pulled into the whirlpools, ramming and
ramp-able), farther ones tumble ballistically, splash, bob and go under. Floating boxes leak and sink after 30–300 s.
**Rubber ducks**: one spilled box in 40 is a duck container: it bursts open as it hits the sea and 1,500 rubber ducks
(phones 300) fountain out, rain down around it and bob away for 10 minutes, drifting with the wind and parting around
the boat you drive (one instanced draw, a squeaky chorus). Event `containerSpill {shipId, position, count, floating}`;
`features.ships.sink.spill` = {floating, bodies, spilled, physical, ballistic, splashed, sunk, ducks, duckBursts}.
God → World → Ships → Spill 20 containers / Rubber ducks!

Controls at a helm: **X** engine room explodes (fireball, 30 m² below the waterline, the joints there weakened) ·
**2** SCUTTLE (the bow seacocks) · **3** SPLIT now · **4** ABANDON SHIP (the general alarm: 7 short + 1 long) · pad
D-pad ↑ scuttle (hold 1 s = split) · phone **SINK** (tap = scuttle, long-press = split). God menu → World → Ships:
scuttle / engine room / tanker tanks / abandon / sinking speed. R clears the wreck (pieces, fires, slicks, whirlpools)
and refloats your ship intact at the last safe pose.

| Command | Effect |
|---|---|
| `ship scuttle [id\|type] [fast]` | open the bow seacocks (sized to sink her in ~3 min at sinkspeed 6; fast × 4) |
| `ship hole [id] <bow\|fwd\|mid\|aft\|stern> [port\|starboard] [m²]` | a hole half a draft below the waterline on that side (no side = both): `ship hole liner mid port 30` lists her to port |
| `ship split [id] [now\|0..1]` | snap the hull now at its most loaded joint (between the funnels on a liner) or at a share of the length |
| `ship explode [id] [engine\|tanks]` | the engine room (fireball r = 0.2 B + 10 m) / a tanker's midships cargo tanks (120 m fireballs, burning sea) |
| `ship fire [id] <section>` | set a section burning (`stern aft mid fwd bow` or a part name: `super3`, `funnel`, `tank3`…) |
| `ship abandon [id]` · `abandon ship [id]` | the general alarm, lifeboats swing out, people go over the side |
| `ship spill [id\|container] [n]` | n (12, ≤ 40) containers off the top of the stacks over the low side: they splash, float, drift and sink |
| `ship ducks [id\|ahead]` | a duck container goes over the side of the nearest box ship (≤ 2.5 km) and bursts on the sea; none near (or `ahead`) = it bursts 45 m in front of the camera |
| `ship sink [id]` | `#4 Solstice Grandeur: 38 % flooded · trim 12.5° · list 2° port · GM 1.7 m · hull girder 84 % · pieces 1 · SINKING …` |
| `sinkspeed 1\|6\|20` | flooding time scale (also God → World → Ships → Sinking speed) |

`gca.state()`: `features.ship` (the ship you drive) adds `flooded` %, `trim`, `list` + `listSide`, `gm`, `girder` %,
`pieces`, `sinking`, `burning`, `whirlpool`; `features.ships.sink` = counters (groans, breaks, sunk, whirlpools, fires,
slicks, boilers), `whirlpools` active, `slicksAlive`, `lastSplit` {trim, momentumErr %}, and the sinking ships near you.
Events for other tools: `shipGroan`, `shipBreak`, `shipSink`, `shipFire`, `shipAbandon`.

**Scene "Night of the liner"**: `night; weather clear; ship liner at sea heading w speed 18; ship scuttle; cam orbit;
wait 50; slowmo 0.3; wait 20; cam chase` (at the helm of the liner: she settles by the head, the stern rises, the lights
flicker, she snaps between the funnels with the break camera, the stern stands up and slides under, the whirlpool).
**Burning sea**: `day; ship spawn tanker ahead 900 anchored; wait 2; ship explode tanker tanks; ship look tanker; wait 40`.
**Three pieces**: `day; director on; ship spawn tanker ahead 1000 heading e anchored; wait 2; ship scuttle tanker fast;
ship split tanker; wait 25` (the halves bend; one snaps again within ~10–25 s; `ship sink tanker` shows `pieces 3`).
**Container avalanche**: `day; ship spawn container ahead 700 heading e anchored; wait 2; ship look container; ship split
container; wait 20` (the torn bays spill into the gap, the rising stern sheds its stacks, boxes bob around the wreck).
**Duck flotilla**: `day; weather clear; ship spawn container ahead 400 heading e anchored; wait 2; ship ducks; wait 8`
(then `ship jetski` and ride through them: they part around you).
**Sucked in**: `ship spawn liner ahead 700 anchored; ship scuttle liner fast; wait 60; ship jetski` then full throttle
into the whirlpool.

### SH04 · Mega ships (Colossus Aurelia mega-liner, Dominion supercarrier, Driftcity)

Ships so big they are places. They sail permanent **home loops** on deep water (the same route every session for a
seed): `fstate mega` / `gca.json().features.mega` gives where they are; Teleport puts you beside them.

| Ship | Size | What's on it |
|---|---|---|
| **Colossus Aurelia** (`megaliner`) | 450 × 66 m, 11 m draft, 96 m air draft, 280,000 t, 24 kn, turn Ø 1.6 km | 4-deck podium + two white 16-deck towers (20 deck rows of balconies), a tree-lined **canyon promenade** between them, gold sky bridges, a **glass dome theatre** on the bow terrace, a **waterpark** with 3 spiral slides on the stern terrace, 4 funnels, 40 lifeboats, deck crowds (2 × 48 people, phones 48) |
| **Dominion** (`supercarrier`) | 420 m deck × 92 m (hull 52), 13 m draft, 160,000 t, 34 kn, turn Ø 1.4 km | 14° angled deck, main + aft island, 4 catapults (2 bow, 2 waist, 95 m strokes), 4 arresting wires, 4 deck-edge elevators (one lowered: the hangar shows), 4 point-defence mounts |
| **Driftcity** (`driftcity`) | 1,600 × 600 m platform, 12 m draft, 10 Mt, 8 kn on a slow loop in the far seas (~38 km out) | 30 pastel towers 60–300 m either side of a **1,200 m runway** down its spine (edge lights, strobes, thresholds), an inner harbour with moored yachts and a lighthouse, parks, a glass-railed rim promenade, a control tower (the helm); 6 mega-sections: blown apart it breaks into up to 4 pieces and the towers lean over with them, and any tower can be toppled (below); its skyline shows from 22 km |

- **MEGAHORN**: H at the Aurelia's helm (or `megahorn`): a 4 s blast heard 10 km away (arrives at 343 m/s), the camera
  shakes within 1 km, glass bursts within 300 m, steam plumes from the four funnels.
- **Sink it**: scuttled / snapped, the Aurelia breaks twice → 3 pieces, each > 20,000 t → 3 whirlpools (SH03).
- Drive them like any ship (SH02): `ship megaliner` / `ship supercarrier` puts you at the helm; spawn with
  `ship spawn megaliner ahead 900` (Spawn → Ships). Phones keep one mega ship near at a time (desktop 2); `fstate mega` lists all three home ships.

- **Deck park**: 24 jets (8 Viper, 8 Hammerhead, 8 Wraith; phones 12) ride the Dominion's deck. F (car / on foot,
  phone JET) next to one = **board** → 3 s auto-taxi to the nearest free catapult → hook-up (the blast deflector rises,
  steam) → **full throttle** (Shift / RT / slider, phone LAUNCH chip) → a 2.5 s stroke to **75 m/s relative to the
  deck** (≈ 3 g, steam along the track) → off the bow at full afterburner. The console logs
  `[SH04] catapult: … left the shuttle 2.5 s after LAUNCH at 75 m/s relative to the deck`; `carrier info` has `lastLaunch`.
- **Launch all**: AI jets (sky planes) 2 at a time every 8 s from the 4 catapults, climbing out, joining a **vee**
  (leader + 5 slots, 22 m apart) circling 1.2 km ahead of the carrier, then a **flypast** along the island side at
  60 m above the deck, then circling again. **Strike**: the vee flies to the place and the jets peel off one by one
  (1.3 s apart) into a dive: each one a huge fuel blast on the target.
- **Cook-off**: any blast within ~15 m of a parked jet lights it; every burning jet blows up (medium fuel blast, burning
  wreck left on deck) and lights its neighbours 1–3 s later: a chain down the deck park. Each blast holes the deck →
  SH03 flooding (`carrier info` → decks[].flood %). Past 12° of list the parked jets slide downhill and fall into the sea.

- **Trap landing (SH05 arrestor)**: fly any jet onto the Dominion's angled deck: the **hook drops by itself** within
  2 km; crossing one of the 4 wires low (wheels within ~2.5 m of the deck, 15–120 m/s relative) = **TRAPPED**: slow-mo
  beat, camera shake, cable whine, the wire (a V of cable to the hook) stops the jet in ~95 m (≈ 3 g), toast with the
  wire grade (3-wire = perfect). Touching down elsewhere on the deck under 45 m/s relative = a braked rollout. Stopped:
  **full throttle** = taxi to the nearest free catapult and launch again. `carrier info` → `lastTrap {wire, speed,
  runout, seconds, grade}`, event `carrierTrap`. Console: `[SH05] trap: viper caught wire 3 at 68.0 m/s relative…`.
- **Deck life**: ~22 deck crew (phones 10): a shooter by each catapult + two hands behind its deflector, plane
  captains by the park; they cheer every shot / trap, run from blasts (inside a fireball they're gone), brace when she
  lists; `carrier reset` brings them back. The 4 point-defence heads turn: an idle sky scan, slewing onto targets
  (they only fire once on them). Parked jets are solid (cars, people, debris hit them). Catapult hiss / roar /
  water-brake thump, arresting-wire whine, cook-off crackle (all synth, delayed by distance).
- **Cook-offs come apart**: the first 3 cook-offs per 20 s near you (phones 1) are real airframes blown apart
  (breakup: torn wings, tail, burning fuselage pieces tumbling over the deck / over the side).
- **Driftcity towers topple**: each of the 30 towers is its own part. Hit one hard enough (blasts, crashes, plane
  explosions near it, sustained fire) and it goes over away from the hit: a stub stays, 2–7 segments (windows, lit at
  night) rotate off the base and tumble across the city / runway or over the rim into the sea (big splash), dust, glass
  down the facade, a long rumble, camera shake, a slow-mo breath when you're within 1.5 km. A falling segment that
  reaches another standing tower knocks it over too (**domino**). Settled rubble rides the city (solid: drive on it,
  crash into it). Segment budget 150 (phones 50): past it a tower pancakes in its own dust cloud. Event `driftTower`.
- **Point defence** (toggle, default off: `carrier defence on`, Tab → World → Ships): the Dominion's 4 mounts fire
  lead-computed minigun streams (X01/X03 rounds: real damage) at any plane diving at her within 2 km (never her own wing).

Commands
- `catapult` · you in a jet on the Dominion's free bow catapult, launched after 3 s (teleports to her deck first
  when she is far).
- `carrier land [viper|hammerhead|wraith]` · you in a jet on final 2.2 km astern (150 m above her deck, 68 m/s
  relative): the LSO autopilot flies the 4° glide path onto a wire (any stick input = you take over). `carrier approach
  [jet]` = the same, you fly it.
- `carrier launch [n] [viper|hammerhead|wraith]` (default 6) · `carrier strike <place>` (downtown, beach, a tower, `x z`;
  launches 6 first when nobody is up) · `carrier defence on|off` · `carrier cookoff` · `carrier reset` (24 jets + crew back) · `carrier info` (JSON: decks,
  counts, lastLaunch, lastTrap, trapped, wing mode / airborne / formed).
- `driftcity topple [n|tallest|random|all]` (across the runway; `all` = one every 0.6 s) · `driftcity domino` (the tallest
  into its nearest neighbour) · `driftcity rebuild` · `driftcity info` (JSON: fallen tower numbers per ship id,
  segments, flying, counts {toppled, domino, segments, splashed, pancaked}, last). Teleports to Driftcity first when far.
- `megahorn` · the nearest mega-liner (or yours) blows the MEGAHORN.
- `teleport ships.megaliner` (Colossus Aurelia, 520 m off her beam, 60 m up) · `teleport ships.dominion.deck` (on the
  flight deck) · `teleport ships.dominion.approach` (3 km astern down the angled deck, 250 m up, 75 m/s).
- `teleport ships.driftcity` (1.5 km off, 220 m up) · `teleport ships.driftcity.approach` (5 km out on the runway line, 350 m
  up, 85 m/s: land on it).
- `ship megaliner [at x z|ahead m] [heading h] [speed kn]` · `ship supercarrier …` · `ship driftcity` (drive), `ship scuttle megaliner`, `ship split driftcity`.

Filmable scenes:
- "Megahorn": `day; weather clear; teleport ships.megaliner; wait 3; cam orbit; megahorn; wait 6`.
- "Catapult": `day; weather clear; catapult; wait 8` (cockpit view: C).
- "Strike group": `day; teleport ships.dominion.deck; wait 3; carrier launch 6; wait 45; carrier strike downtown; wait 40`.
- "Trap": `day; weather clear; carrier land; wait 40` (then `cam orbit` while it rolls out; full throttle relaunches).
- "Deck fire": `teleport ships.dominion.deck; wait 3; carrier cookoff; wait 25`.
- "Skyline domino": `day; teleport ships.driftcity; wait 5; cam orbit; driftcity domino; wait 20` (night: `night;` first — lit windows tumbling).
- "Driftcity": `day; become plane.jumbo; teleport ships.driftcity.approach; wait 60` (land it), then `ship split driftcity`.

### SH05 · Planes vs ships

Planes and ships finally meet. Every ship hull is a hard metal wall for planes and wreck pieces (outcome
`building`); its decks (flight deck, car deck, helipad, pool deck: any contact whose normal points up) are a moving
`runway`. Velocities are measured relative to the ship, so a plane parked on a deck rides it.

**Planes vs ships table**

| What | Command | What happens |
|---|---|---|
| Ram a ship | `ram ship <id\|nearest\|type> [aim bow\|bridge\|mid\|stern\|funnel\|deckpark\|stacks]` (= `ramship …`; `ram ship off`) | flying: the RAM autopilot dives your plane into the ship, leading it (default aim: liners the bridge, container ships the stacks, carriers the deck park) |
| Shoot a ship | `shoot ship <id\|nearest> [n 1..6] [aim …]` (= `shootship …`) | an air-defence salvo of seeker missiles from the camera's side, 1.4 km out: they hole her (flooding rises, `ship sink <id>`) |
| Spill boxes | `ship spill [id] [n]` · `ship ducks [id\|ahead]` | containers over the side; a duck container bursts into 1,500 rubber ducks |

**The hit** (any plane / wreck piece into a ship): energy E = ½ m v² relative to the ship.
- A **hole** at the contact: area = clamp(E / 4 MJ, 0.1, 40) m² (SH03 floods it); hits under 6 MJ only scorch, deck
  touches under 60 MJ do nothing (landings).
- **Fire**: plane fuel lights the section hit **and the next one** along the wreck's path, plus burning wreck patches
  riding the deck.
- **Heel**: the ship rolls away from the blow, up to 8° (a 400 t jumbo at 230 m/s into a liner: the full 8°).
- **Punch-through**: a superstructure block hit past 12 % of its joint energy (a 300 m ship's superstructure: 6 GJ ×
  (L / 300)²) opens for 1.5 s: the wreck keeps 50–70 % of its speed and comes out of the far side in slow-mo, trailing
  cushions, paper and panels. A **top** block hit with more than its full joint energy is **torn off** for good (a
  toast says which). The hull below the main deck never lets anything through: holes only; a hull hit past its joint
  energy (20 GJ × (L/300)²) **snaps** the ship there.
- A hit > 50 MJ within 30 m of a **container stack** throws boxes off (so do missile / bomb blasts ≥ 6 m radius).
- A plane hitting a **parked jet** on the Dominion's deck cooks it off (the deck park chain follows).

Lock-on: ships are X01 / X02 lock targets (heat 0.3) once they are near (real). Map: N → tap a ship → **RAM**
(flying) or **LAND** (carriers). God menu World → Ships: *Ram the nearest ship (flying)*, *Jumbo through a liner*.
Events: `shipHit {shipId, part, energy, passThrough, torn, heelDeg, deck}`. State: `fstate shipvs` →
`{hits: {counts, last, punched, torn, deckFires}, trap}`.

**Scene · Through the liner**:
`day; fly jumbo over sea agl 35 speed 120; wait 1; ship spawn liner ahead 3000 speed 8; wait 1; ram ship nearest aim bridge; cam chase; wait 9; slowmo 0.3`
(faster = more destruction: `speed 230` tears the upper block off).

### T2-N01 · Wrath brush

**Paint destruction onto the world.** Draw strokes on the ground (3D brush, pad cursor, finger, or a line on the god
map), rings, spirals or **words**, pick a power and unleash it: the power runs along each stroke as a **travelling
front** from its first point to its last at the speed you chose (10–400 m/s, default 60). Strokes queued before an
unleash fire together (0.4 s apart in draw order, or all at once with `sync`); a word's strokes chain letter by letter.
Max 4 km of stroke per unleash (phones 2 km), 16 strokes queued. A glowing ribbon previews every stroke in the power's
colour with flow arrows; running fronts burn a hot leading edge and leave a cooling scar (rift scars sink into the
trench). **The Signature**: after each unleash the camera pulls back high over the whole scar for 3 s ("Wrath of the
driver"), then hands back (`wrath sign off` disables it). Reset (R) does not stop a running front; `wrath stop` does.

| # | Power | Along the front |
|---|---|---|
| 1 | **Rift** (6–60 m) | the ground tears open: W06 trench segments (depth 8–40 m by width) on open terrain, D04 bowls in the city / airport; cars and props pop up and fall in, buildings across it collapse, dust curtain + rumble + quake, slow-mo the first time it passes within 80 m of you |
| 2 | **Firewall** (4–40 m) | D05 fire every 12 m + burning ground patches, a racing flame curtain, fire damage |
| 3 | **Lightning fence** (10 m) | E03 bolts every 25–40 m (2 per s), arcs between the posts, the last is a superbolt |
| 4 | **Meteor stitch** (10–80 m) | F04 meteors every 30 m, timed to land as the front passes (size by width, ≤ 12 in flight) |
| 5 | **Tornado path** (10–60 m) | an F07 tornado spawns at the start and follows the exact path, ends at the last point (fire tornado if the unleash has a firewall or it starts in fire) |
| 6 | **Force wall** (8–60 m) | a broom of force: cars, people, debris swept off the line, F02 ring at the end |
| 7 | **Sinkholes** (10–40 m) | 25 m deep holes pop every 40 m, things fall in, muddy dust |
| 8 | **Airstrike** | X05 artillery walks each straight run of the stroke |

Brush (PC): `;` (ò on Italian keyboards) or Tab → **Chaos → Wrath brush**. Left drag on the ground draws · 1–8 power ·
`[` `]` width · `-` `=` speed · Enter / Space unleash · Backspace undo · T type a word (Enter stamps it at the cursor,
read from the camera) · G auto unleash (release = go) · right drag orbit · wheel zoom · WASD pan · Esc close. Pad:
left stick cursor, right stick orbit / zoom, RT hold draw, LB / RB power, D-pad ↑↓ width / ←→ speed, A unleash, B
undo / close, Y stamp the word. Phone: one finger draws, two fingers pan / pinch, bottom sheet with power chips,
sliders, ⌨ word and a red UNLEASH. **Map**: draw a line (right-drag / long-press + drag) → line actions **Rift,
Firewall, Lightning fence, Tornado path, Force wall, Sinkholes** (next to Meteor rain / Strafe), or `map act rift line X Z X Z …`.

| Command | Effect |
|---|---|
| `wrath open [at <place>]` / `wrath close` | the brush |
| `wrath power rift\|fire\|lightning\|meteors\|tornado\|force\|sinkholes\|airstrike` (or 1–8) | pick the power (a power word right after `wrath` sets it too: `wrath rift ahead 600 across`) |
| `wrath width 30` · `wrath speed 80` | width (m, per power) · front speed (m/s) |
| `wrath line AX AZ BX BZ [CX CZ …]` | queue a stroke (ABSOLUTE points) |
| `wrath ahead 600 [across\|along] [len L]` | a line 600 m ahead of you: across your path (default, 260 m) or along it |
| `wrath ring 140 [at <place>]` · `wrath spiral 200 [at <place>]` | a ring / an inward spiral around you or a place |
| `wrath word "BOOM" [size 200] [at <place>]` | stamp the word (letters 40–400 m tall), in front of you or at the place |
| `wrath go [sync]` | unleash everything queued |
| `wrath undo` · `wrath clear` · `wrath stop` | drop the last stroke / word · drop all queued · stop every running front |
| `wrath sign on\|off` · `wrath auto on\|off` · `wrath sync on\|off` | the Signature shot · release = unleash · strokes all at once |

State: `gca.json().features.wrath` = `{ open, power, width, speed, strokes, queuedM, running, front: [s, len], unleashed, events, sign, auto, sync }`.

Filmable scenes:
- Jump the rift: `teleport highway; wait 1; wrath power rift; wrath width 40; wrath ahead 600 across; wrath go; wait 1; keys w 8`.
- Fire tornado: `wrath fire ring 160; wrath tornado spiral 150; wrath go sync`.
- Words from the sky: `teleport airport; wait 1; wrath meteors word "BOOM" size 200 at airport; wrath go; wait 1; become plane.viper agl 600`.

### T2-N02 · Live feeds (breaking-news picture-in-picture, Multicam wall)

The world keeps exploding when you are not looking. When something big happens OFF your screen (within 3 km: a
plane breaking up or going down, a giant tree falling, a building or wonder collapsing, a giant meteor, a huge or
nuclear blast, a tornado touching down, a volcano erupting, a tsunami landfall, a dam breach, a chaos event), a live
TV inset slides in at the top-left: a REAL second camera rendering the live 3D scene, with a red LIVE bug, a
timecode, the headline ("PLANE BREAKING UP") and a distance tag ("2.4 km N · Halcyon Airport"), a slight broadcast
grade (scanlines, vignette) and SIGNAL WEAK noise beyond the streamed terrain. A camera operator frames it: a
telephoto "news camera on a hill" 400–1200 m away on the line between you and it, a low ground shot, or a chase 80 m
behind a falling plane; 18–40° lens, smoothed, a little handheld drift, climbs when a hill or building blocks it.
Moments on your screen (or that the F03 director is already filming) never pop up. One inset at a time, at most one
every 12 s; a bigger moment replaces a smaller one. It lasts 6–10 s, holds 2 s after the subject dies, slides out.
**Take** cuts the main camera to the feed for 6 s (white cut flash), then back; beyond 1.5 km a GO THERE button
teleports you there. **Swap** makes the feed your main view and the inset shows YOU (again = back). The very biggest
moments (nukes, extinction meteors, titan falls, paroxysm eruptions, tsunamis) get **"WE INTERRUPT THIS PROGRAMME"**:
the inset grows to a full-screen broadcast for 1.5 s with a BREAKING lower third and a news ticker (F06's ticker text
when one is running), then shrinks back. The **Multicam wall** splits the screen 2×2: your view top-left, then three
live subjects ranked by score (empty slots: a drone circling you, a sky cam straight down, the last moment's spot);
phones get 2 viewports. It switches itself off under 24 fps.

Controls: PC `'` (the key left of Enter, `à` on Italian layouts) = take · hold `'` 0.5 s = swap · `\` (`ù`) = Multicam
wall · click the inset = take · drag it = move it to another corner · right-click = dismiss · with no inset up, `'`
replays the last big moment live. Pad: while an inset is up, DIRECTOR = take, hold = swap; GOD → World → Camera.
Phone: tap the inset = take · long-press = swap · swipe it away = dismiss · ☰ GOD → World → Camera → Multicam wall.

| Command | Effect |
|---|---|
| `feeds on` · `feeds off` | automatic insets on / off (saved) |
| `feeds show <place \| X Z \| plane \| last> [for S]` | force a live inset: a place (X / Z absolute), the falling (else nearest) sky plane, the last big moment |
| `feeds take` · `feeds swap` · `feeds dismiss` | cut there (6 s) · swap views (again = back) · slide it out |
| `feeds wall on` · `feeds wall off` | the 2×2 Multicam wall |
| `feeds breaking` | the BREAKING full-screen takeover on the live feed (or the last moment) |
| `feeds size 0.35` · `feeds corner tl\|tr\|bl\|br` | inset width (0.2–0.4 of the screen) · corner (desktop) |
| `feeds interrupt on\|off` | BREAKING takeovers for the biggest moments |
| `feeds rec on\|off` | insets in recording mode (`?rec`): off by default, the video maker decides |

`gca.json().features.livefeeds` = `{ on, wall, swapped, take, breaking, subject: { kind, title, label, dist } | null,
wallSubjects, interrupt, size, corner, rec }`. Events: `livefeeds.start`, `livefeeds.breaking`, `livefeeds.wall`.

Triggers (scored `size × 1 / (1 + d / 800) × offscreen`, ≥ 1.2 = inset, ≥ 4 = BREAKING; offscreen = outside the
frustum or ≥ 2 of 3 sight lines blocked): `bigMoment`, `blast` (large / huge / nuke), `meteorImpact` (big / giant /
extinction), `planeExplosion`, `planeBreak` (the sky plane is followed down), `giantFall`, `damage.destroyed`
(building / structure / wonder), `collapse.fall`, `citydamage.collapse`, `wonders.collapse`, `landmarkDestroyed`,
`bones.collapse`, `chaosEvent`, `tornado` (spawn / firenado), `eruptionStage` (blast / collapse), `eruption.landfall`,
`dams.breach`, `orbBlast`, `chain.blast` (big). Quality: High = the feed renders every frame, Medium every 2nd,
phones every 4th, Low = no automatic insets (forced ones every 4th frame).

Filmable scene (the crash plays in the corner while you drive):
`fly jumbo target lake in 14; teleport downtown; feeds show plane; wait 16`
Control room: `feeds wall on; meteors shower; wait 20; feeds wall off`

### T2-N03 · Time loops (crash into your past selves)

A one-person stunt crew. Start a take, do a run (drive, fly, run on foot, fly as the hero), end it: next time the
world rewinds (a chromatic smear + reverse whoosh), counts 3-2-1 with your previous takes frozen at their start poses
(game time held at 0), and on GO every past take plays again as a **REAL vehicle / plane / person on its exact recorded
line** while you record the next take alongside it. Up to 8 takes (phones 4). A past self is "on rails" (kinematic,
within centimetres of the recording) until something knocks it off: a car / body closing in on it with enough momentum
(caught BEFORE the hit, so the crash is momentum-true), a D01 blast / bullet / beam, a NEW obstacle in its path (a
10 Hz probe compared with what the take saw: a fresh wreck, a spawned wall), a contact force above 25 kN, or its own
recorded crash (released 0.15 s before the impact, so it crashes for real into whatever is there NOW). From then on
it is pure physics with its recorded velocity, so every loop plays out differently. Its own recorded explosion replays
only while it is still on rails. A track that runs out hands the car / plane on (it rolls / flies on as ordinary
traffic). The first knock-off within 60 m of the camera dips to 0.3× for 1 s.

Looks: each take has a colour: a pulsing hologram halo under the self, a ghost-ribbon trail while on rails, a "T2"
tag over the 4 nearest ("T2 · REAL" once knocked off, the halo flashes white and swells away). The top pill reads
`● REC TAKE 3 · 12.4 / 60 s` (or `LOOP · 4.2 s`) with a colour dot per take (hollow = knocked off last loop).
**PARADOX**: wreck a past self BEFORE the moment a later take still needed it (a later take's recorded path came
within 10 m of it afterwards) and the screen tears (glitch slices, 0.4 s freeze, a PARADOX stamp) and those later
takes wobble out of sync for 3 s. `loops paradox off` to disable.

Kinds: cars (your car and its paint, every V01 fleet vehicle you became, `car.*`, `trucks.*` as their tractor) =
V01 fleet bodies; planes and jets = P04 sky planes under `skyTraffic.control` (a missile / hit = it falls and breaks
up); the hero and on foot = a C01 character + a kinematic capsule (knocked off = a C03 ragdoll launch; the hero gets
up). Ships, machines and the editor are not recorded. Becoming something else, resetting or teleporting ends the
take there. "Rewind the world too" (on by default) runs D01's restoreAll (buildings, glass, scatter heal) and Z05's
cleanup every loop; off = the previous loop's wrecks stay (up to 16) and the new loop crashes into them.

Controls: PC `,` (comma) = start a take / end it · hold `,` 0.6 s = loop again · Tab → Time → Time loops (● REC, Loop
again, Watch, Take list, toggles, length, Clear all). Pad: GOD → Time → Time loops; while recording the context button
shows END TAKE: DIRECTOR (or O) ends the take. Phone: ☰ GOD → Time → Time loops → ● REC; the red ■ STOP chip ends the
take (hold = loop), the ⟲ LOOP chip loops again (hold = new take).

| Command | Effect |
|---|---|
| `loops take` | start a take: rewind + 3-2-1 + record (again while recording = end it) |
| `loops end` | end the take (kept; during the countdown = cancel) |
| `loops go` | rewind, every take plays again, you keep control (drive among them) |
| `loops watch` | the same, you spectate: the F03 director follows one past self after another |
| `loops list` · `loops panel` | the takes (playable, seconds, how each was knocked off) · the on-screen take list |
| `loops mute 2` · `loops solo 3` · `loops remove 1` · `loops clear` | per take (numbers from `loops list`) |
| `loops keep on\|off` | new takes start where you are (default) · off = beside take 1's start |
| `loops world on\|off` | rewind the world too (default on) · off = the chaos accumulates |
| `loops length 30` | take length limit, 10–60 s (`CONFIG.features.timeloops.maxSeconds`) |
| `loops paradox on\|off` | the PARADOX tear |

`gca.json().features.timeloops` = `{ takes: [{ id, playable, seconds, knocked, muted, solo }], recording, looping,
phase: 'idle'|'rewind'|'countdown'|'run', t, rec, selves: [{ take, state: 'frozen'|'rail'|'free'|'gone', why }],
settings: { keep, world, paradox, length }, stats, kb }`. Event `timeloops.knock { take, why, position }`.

Timing for scripts: `loops take` returns at once; the rewind (0.5 s) + countdown (3 s, real time; game time is held
at 0 so `wait` does not advance during it: use real-time pauses or `wait 4` after it, which starts counting at GO)
come before recording starts. `loops go` / `loops watch` use a 1.5 s countdown.

Filmable scene (an agent T-bones its own first car): `car; teleport downtown; loops clear; loops take; wait 1;
keys w 6; loops end; loops take; wait 1; turn 90; keys w 6; loops end; loops watch; wait 8`. Bigger: take 1 a bus
across the bridge (`become fleet.bus`), take 2 a sports car off the ramp onto its roof, take 3 `become plane.viper`
and shoot both down, then `loops watch` while the director cuts between them.

### U01 · One control scheme

What it is: one grammar of controls for every machine. The same key, pad button and thumb spot always mean the same
kind of thing: FIRE is fire in a car, a jet, as the hero or on foot; BOOST is always A / Shift; the god menu is always
Tab / View / ☰. Changing mode only changes what the mode buttons show, never where things are. Commands never depend
on keys, so every recipe keeps working; this section is for live play and for describing controls in a video.

**Keyboard** (physical keys, any layout):

| Where | Keys |
|---|---|
| Everywhere | Tab god menu · N map · F1 or / Codex · Esc or P pause · C camera (also NUKE / HIT PLANE CAM while on offer) · K slow-mo · X explode · R reset · F enter / exit · Enter skip · F8 recording mode · ` debug (`?debug`) |
| Weapons (any mode with a loadout) | left mouse or J fire · right mouse or I alt (hold: aim / lock / charge) · mouse wheel or [ ] cycle · hold Z wheel. While armed the left mouse fires and the camera orbits with the middle mouse; unarmed, left-drag orbits as before |
| Car | WASD / arrows · Space handbrake · Shift turbo · Q/E barrel rolls · H horn · L lights · B look back |
| Plane / jet | W/S pitch · A/D bank · Q/E rudder · Shift/Ctrl (or = / -) throttle · B or Space brakes · G gear · 1–4 engines · M / T split middle / tail · V switch part |
| Hero / on foot | WASD move · Space up / jump · Ctrl, - or PgDn down · Shift boost / run |
| Agent mode (`?agent`) | F4 freeze / go (K is slow-mo now) · `.` steps 1 s |

**Gamepad** (standard mapping):

| Button | Car | Plane / jet | Hero | On foot |
|---|---|---|---|---|
| RT / LT | gas / brake | throttle + / − | fly up / down | jump / crouch |
| RB (FIRE) | fire | fire (unarmed: explode the next engine) | punch / ki blast | fire |
| LB (ALT) | alt / aim | lock (unarmed: switch part) | charge | aim |
| A (BOOST) | turbo | full power (stopped on the ground: AIRBORNE) | boost / dash | sprint |
| B (BRAKE) | handbrake | wheel brakes | grab / throw | grab |
| X | enter / exit / flip | board / exit / walk | board / exit | enter |
| Y tap · hold 0.6 s | explode · reset | explode · respawn | burst · reset | self-destruct · reset |
| D-pad ← → ↑ | barrel L / R · lights | split middle / tail · gear | slam / blink / forms | in a plane cabin: ← window |
| D-pad ↓ | tap next weapon, hold the wheel | same | same | same |
| L3 · R3 | horn · camera | – · camera | puppet · camera | – · 1st / 3rd person |
| View (tap) | god menu | | | |
| View + D-pad ↑ ← → ↓ | map · slow-mo · director · Codex | | | |
| View + Y · View + X | Become quick list · spawn the last thing again | | | |
| Menu | pause | | | |

Sticks: left steers / flies / moves; right = camera (car: pushed fully back = look back; planes: X = rudder).
Walking an airliner's cabin (F, pad X) counts as **on foot**: A sprint, B grab / sit, RT jump, D-pad ← window; the
flight meanings (A full power, B wheel brakes) come back when you take the controls again.

**Phone**: ☰ GOD top-left, MAP top-right (the speed card sits left of it), top-centre bar = camera, the chips
(⏱ slow-mo, 🎬 director, ☢ NUKE CAM, 🎯 HIT CAM, ☀ day / night), fullscreen, pause. Right thumb: a big FIRE (hold =
auto) with ALT above it and the WEAPON chip beside it (tap = next, long-press = wheel); up to six mode buttons in
fixed spots that never overlap: car LIGHTS · HORN · LOOK BACK (+ BARREL ROLL buttons in the air), plane GEAR · WINGS ·
WALK · PART · PLANE · REPLAY, on foot GRAB · JUMP · VIEW. In the car, FIRE sits right above the gas pedal: slide
the thumb up from gas onto FIRE and the car **keeps full throttle** while the missiles leave the roof (drive-by,
until you let go of FIRE or touch the brake). Day / night and recording mode are also god-menu items.

| Command | Effect |
|---|---|
| `keys` · `keys plane` · `keys hero` | the live binding table of the current (or a named) mode: keys, pad (`RB (FIRE)`, `View+D↑ (MAP)`, `Y hold (RESET)`) and phone slot |
| `rec on` · `rec off` | recording mode (F8 on the keyboard) |

Filmable scene (drive-by): `become car; day; spawn damage.gastank x6 ahead 60; gas 4; wait 1; trigger 2; wait 2`
(on a phone: hold gas, slide the thumb up onto FIRE). Ride the nuke: launch one, then press C (the camera cycle
reaches NUKE CAM while it flies).

### U02 · Map 2.0: the biome map, teleport anywhere, map actions

The map (N · pad MAP · phone MAP) now zooms out to the **whole world, about 5,000 km across** (the rings are 10× bigger since 2026-12-16). The land is painted in
the colours of its 27 biomes (W02): lilac violet forests, white salt flats, pink candy land, the dark neon realm with a
glowing pink/cyan grid, voxel lands as a checkerboard, crystal fields that sparkle, volcanic land with lava veins.
Up close the city and countryside keep their detailed colours; out in the weird rings the biome colour always shows.
The four **ring borders** (40 · 120 · 300 · 700 km, wobbly) are dashed glowing lines in the ring colours (mint, peach,
lilac, coral, neon pink), each named on the map: `RING 2 · UNCANNY · 120 km` means crossing outward enters ring 2.

Every place is a pin and **nothing is locked**: the nearest site of each of the 27 biomes (ring-coloured pins),
airports, named seas, towers, air-defence sites and the city places, discovered or not. The places panel (L) is a
teleport list: your pin, nearby, airports, seas & sites, then **Biomes by ring** (0 realistic … 4 absurd), nearest
first; every row has a teleport button. **Drop a pin anywhere**: right-click (P = at the centre), long-press on a
phone, pad A on empty ground: its card names the biome and ring under it with the distance and direction.

Two buttons in the map's right column: **🌍 the whole world** (Home: zooms out until the 700 km border fits) and
**🎲 surprise me** (a random biome, the weird rings three times as likely, never the one you are in: you drop in 500 m
above its nearest site, facing deeper into the weirdness, and its title card greets you).

The card picks the **arrival height**: Ground · 500 m · 3 km · 10 km (V or pad D-pad ←/→; biomes default to 500 m).
Teleport works in whatever you are, through G02's warp: a plane arrives flying at cruise (never below 150 m, 2 km
back facing the place when high up), on foot you drop in, a car on the ground rolls in at 60 km/h on the nearest road,
and a car sent to 500 m / 3 km / 10 km is dropped from there (crash-first). Control comes back in 1–2 s.

| Command | Effect |
|---|---|
| `map world` | opens the map with every ring and biome on screen (`map world 0.004` = your zoom) |
| `map open [ppm]` · `map close` | open (optionally at a zoom, px per metre: 0.0002 whole world … 0.3 city … 5 street) / close |
| `map center <x> <z> [ppm]` | centre on absolute coordinates; also `map center <place id / name / biome key> [ppm]` (selects it, card shown) or `map center me` |
| `map zoom <ppm>` | zoom only |
| `map pin <x> <z>` | drops the pin there and shows its card (biome, ring, distance); also `map pin <place>` |
| `map go <place / biome key / x z> [ground / 500 / 3000 / 10000 / agl N]` | teleport there at that height, whatever you are (G02 arrivals: a car at a height falls). `map go violet 3000` · `map go 24000 -31000 500` · `map go downtown` |
| `map surprise [ring N]` | 🎲 a random biome (optionally from one ring), 500 m up (`map surprise ring 4`) |
| `map biome [x z]` | the biome + ring under a point (default the map centre) |
| `map` | the map state: open, centre (biome there), zoom, selected place |

`gca.json().features.map` = `{ open, cx, cz, ppm, level, selected, tiles }`. Coordinates are absolute (the map is
always absolute). Tiles are generated in the background: give a fresh zoom level `wait 2` before filming it.

Scene (map reveal, ~14 s): `map world; wait 3; map center violet 0.02; wait 2; map go violet 3000; wait 6` — the
whole world in colour, a glide onto the violet forest, then you are in a jet 3 km above it.

**Map actions (slice B).** Every card on the map now carries action buttons from a registry other features add to
(`registerMapAction`). A place or a dropped pin shows them in a row under its card, a sky plane (tap a moving plane
on the map) in its own card. Built in today: on airports **🛫 Take off here · <plane>** (fade, lined up on that
airport's active runway into the wind), on any spot or place **☄️ Meteor here** (a big meteor falls there) and
**☢️ Nuke here** (the nuke turret fires at it, airburst); on a sky plane **🎯 Shoot** (pick a glowing air-defence turret
on the map → its control room), **✈ Shoot down** (a jet puts you on its tail), **💥 Ram it** and **👁 Watch it** (while
flying), **☄️ Meteor it** (a meteor hunts the plane), **☢️ Nuke**, **🛫 Board** (P04: its controls are yours, at its
height and speed). The sky card reads like a ticker: flight number, phase (🛫 taking off · 🛬 on final · 🛬 landing ·
🅿️ parked), people on board, destination, height, speed, distance. One action is highlighted: F (pad RB) runs it, pad
D-pad ↑/↓ chooses, pad A on a plane under the centre opens its card. Phones show at most 4 under a place card (+ More).
An action closes the map and plays at once (the game resumes first).

| Command | Effect |
|---|---|
| `map act <action> <target>` | runs a map action exactly like its button. Targets: `x z` (absolute), a place id / name / biome key, `selected` (the card on screen), `me`, `center`; plane actions take `nearest`, a sky plane id or a type (`jumbo`). Examples: `map act meteor 1200 -800` · `map act meteor downtown` · `map act nuke selected` · `map act takeoff airport-home` · `map act shootdown nearest` · `map act meteor jumbo` (hunts the nearest jumbo) · `map act teleport3k violet` |
| `map actions [target]` | every registered action (id, targets, aliases), or what a target offers right now (`map actions airport-home`, `map actions nearest`) |
| `map plane [nearest / id / type]` | opens the map on a sky plane with its card (its actions are listed in the reply) |

Action words: `teleport` (`tp`) · `teleport.ground` / `teleport.500` / `teleport.3k` / `teleport.10k` (also `teleport500`,
`teleport3k`, `teleport10k`) · `directions` · `takeoff` · `meteor` (a spot; on a plane = Meteor it) · `nuke` (a spot or a
plane) · `shoot` · `shootdown` · `ram` · `watch`. `gca.json().features.map` adds `sky` (the selected plane id) and
`actions` (the buttons on the card on screen).

Scene (map strike, ~16 s): `map go downtown; wait 3; map pin downtown; wait 2; map act meteor selected; wait 10` —
the map opens on downtown with the pin's card (Meteor here · Nuke here), the action closes it and the meteor comes down
on the street in front of you.

Scene (scramble, ~14 s): `map act takeoff airport-home; wait 12` — fade, you are on the runway into the wind, full
power. Scene (map intercept, ~25 s): `map plane jumbo; wait 2; map act shootdown selected; wait 20`.

**The live god map (slice C).** The map no longer pauses the game: **the world runs at 10 % behind it** (planes crawl,
meteors fall, fires burn) and comes back to full speed when it closes. The **⏱ 10 %** chip (top left), K or pad LB
**freezes** it fully (⏸ Frozen, remembered). Live layers redraw 10 times a second (5 on phones):

- **Air**: every flight of the busy skies (P04, up to 1,200), plane glyphs coloured by type along their heading;
  crowded spots become **✈ count bubbles** (tap = zoom in until they separate); more than ~90 singles become dots with
  heading ticks; at most 400 drawn (150 on phones). The selected plane shows its **route ahead** to its destination
  (dashed line + ring) and its card reads like a ticker: `👥 168 on board · to Cloud Atoll · 2140 m up · 540 km/h`.
- **Sea**: ships as hull shapes with a wake, sized by their length, tappable (cards with their actions: ☄️ Meteor it,
  ☢️ Nuke it…). Ships appear as soon as the ship fleet registers them (`registerMapMarkers`).
- **Chaos**: **every explosion in the world is an expanding ring in real time**, scaled by its radius and coloured by
  kind: fire orange (blasts), white with a cyan echo (nukes), violet (meteors), red triple pulses (chain reactions /
  chaos combos), red (planes going down, labelled `SW 214 ↓ 👥168`), gold (lightning), sand (collapses). Incoming
  meteors glow at their impact point with a **countdown** (`☄️ 7 s`). Old rings stay as faded scars for 45 s.
  **Tap a ring = director cut**: the map closes and the director camera films that spot (wide for big blasts, orbit
  for small); a ring more than 5 km away flies you in first (a jet, 400 m up, facing it), then the cut.
- **Layer chips** (left edge, keys **1–6**): Places · Wonders · Roads · Air · Sea · Chaos (saved).
- **Search** (🔍 or `/`): places, the 27 biomes, flights (by flight number, type or destination) and ships;
  Enter / tap a result flies there and opens its card.
- **Draw a line**: right-drag (mouse) or long-press then drag (phone) → a **line card**: **☄️ Meteor rain** (big
  meteors land one after another down the line, 0.55 s apart, a carpet of craters) and **✈ Strafe run** (you arrive in
  a jet 1.2 km short of the line, 260 m up, lined up on it at cruise). P06 bomber runs and X06's laser add theirs.
- **Pick modes for other features** (`ctx.features.map.pickPoint / pickLine / pickTarget`): the map opens with a red
  banner ("Pick where the meteor falls") and a crosshair; tap / drag / pad A picks, Esc / B / Cancel cancels.

| Command | Effect |
|---|---|
| `map time [0.1 / freeze / slow / live / 0..1]` | the world speed while the map is open (default 10 %; `live` = full speed, best for filming the map; `freeze` = old pause). **`wait N` counts game time: inside the map at 10 %, `wait 1` = 10 real seconds** |
| `map layers` · `map layer <places / wonders / roads / air / sea / chaos / all / none> [on / off]` | the layer switches |
| `map search <text>` · `map find <text>` | search results (places, biomes, flights, ships) · select the first and fly there (`map find jumbo`, `map find SW 214`, `map find salt`) |
| `map line <x1 z1 x2 z2 …>` · `map line <place> to <place>` | opens the map with that line drawn (absolute points, ≤ 64) and its card |
| `map act <action> line <x1 z1 x2 z2 …>` | runs a line action: `map act meteorrain line 0 -300 600 -300` · `map act strafe line downtown to airport-home` |
| `map ship [nearest / id / name]` · `map act <action> ship <id / nearest>` | a ship's card · its actions (`map act nuke ship nearest`) |
| `map events` · `map cut [# / last]` | the chaos log (newest first, `#seq`, kind, where, how long ago) · a director cut to one (flies in first when far) |
| `map pick point / line [n] / target [plane ship place ground] / cancel` | tries a pick mode (the result is toasted) |

God menu (Tab): **Time → Map → World speed while the map is open** (Frozen · 10 % · Full speed), **Chaos → Map →
Explosion rings on the map** (on / off) and **Film the last explosion** (= `map cut last`).

`gca.json().features.map` adds `live` (the live card: plane / marker / line), `marker`, `line` (points), `picking`,
`time`, `layers`, `planes` / `clusters` / `ships` / `rings` on screen and `events` (chaos log size).

Scene (chaos from above, ~20 s): `map time live; meteors shower count 16 for 8; map open 0.08; wait 8; map close;
map cut last; wait 8` — your surroundings with rings blooming where the rocks land (incoming ones counting down),
then the camera cuts to the last one. Scene (meteor carpet, ~18 s): `map line 0 -200 700 -200; wait 2; map act meteorrain line 0 -200 700 -200;
wait 14` — the line on the map, the card, then seven rocks walk down the boulevard. Scene (strafe, ~15 s):
`map act strafe line downtown to airport-home; wait 12`.

**More built-in actions (slice D).** A spot or a place card now also offers, at the height picked on the card:
**🎭 Be <your last Become pick> here** (warp there as the last thing you became, not what you are now; a jumbo when
you never switched: `Be Jumbo Jet here` at 3 km = an airliner over the spot), **↻ <your last spawn> here** (the last
G04 spawn again on that spot, count / formation / sky drop kept; farther than 1.5 km you warp there and it is already
waiting, a ship target gets it dropped on its deck) and **🔖 Bookmark** (the spot becomes a G14 bookmark: god menu →
Bookmarks, share link; it warps you there at that height as what you are now).

| Command | Effect |
|---|---|
| `map act be <target>` | warp there as your last Become pick (`map act be violet`, `become jumbo; become car; map act be downtown` = a jumbo over downtown) |
| `map act spawn <target>` | your last spawn there (`spawn tanker x5; map act spawn 1200 -800`, `map act spawn ship nearest`) |
| `map act bookmark <target>` | the spot as a bookmark (`map act bookmark arch`, then `bookmark list`) |

Scene (tanker drop, ~14 s): `spawn fuel tanker x6 sky; despawn all; map act spawn violet; wait 10` — you warp to the
violet forest and six fuel tankers come down out of its sky in front of you (spots within 1.5 km: no warp, they just fall).

**Every island on the map (O02).** The Wonders layer now names every island of the ocean, not just the nearest:
type-coloured dots zoomed far out (from ≈ 330 km across), then a badge with the type icon (🏝️ archipelago, 🌋 volcanic,
🏖️ sandbar, 🗼 cliff, 🏨 resort) and the name under it, and the type + size from ≈ 50 km across. Click / tap one =
its card (teleport at a height, meteor, nuke, Be … here, directions…), search finds every island the map has shown.
`gca.json().features.map.islands` = islands drawn on screen.

| Command | Effect |
|---|---|
| `map island [nearest / archipelago / volcanic / sandbar / cliff / resort / <name or key>] [ppm]` | the map opens on that island (within 60 km, or any island already paged in), badge selected (`map island volcanic`, `map island resort 0.2`) |

Scene (island hop, ~16 s): `map time live; map island volcanic 0.05; wait 3; map act nuke island.<key from the reply>;
wait 10` — the map flies to the nearest volcanic island, its card up, then the warhead lands on the cone. Simpler:
`map island sandbar; wait 3; map go island.<key> 500` (or `island sandbar land` for the belly-slide approach).

### V01 · Vehicle generator (fleet)

One parametric recipe builds every generated car, van, bus and truck: side profile with wheel arches, glasshouse,
hood, doors, bumpers, lamps, wheels and extras (taxi sign, roof racks, light bars, beds, box bodies). All of them
share one material and draw as instances, so a street full of different cars costs a handful of draw calls. Spawned
ones are **real physics cars**: they bounce on their suspension, dent where they are hit (4 dents each), crack then
shatter their glass, **lose doors / hood / trunk / bumpers as flying panels**, and **blow up** (charred, burning,
panels and wheels bouncing away) — their blast sets off the cars next to them, so a row of parked cars goes up in a chain.
Every spawned car gets a **seeded personality**: a roof box, a surfboard, stickers, a bike rack, a mismatched door,
sun-faded paint or an old dent. **Giant mode**: any vehicle spawns (and drives) at scale ×0.5–×4 — a 19 m taxi
with 1.3 m wheels and 95 t of mass that rolls over parked cars.

Ids come from `fleet list` (now: `sedan`, `taxi`, `hatch`, `wagon`, `suv`, `pickup`, `sports`, `micro`, `van`,
`bus`, `boxtruck`; more arrive with later features).

| Command | Effect |
|---|---|
| `fleet list` | every vehicle id with its name and class |
| `fleet spawn sedan x6 ahead 30` | six sedans side by side across the road, 30 m ahead (`random` = a different car each) |
| `fleet spawn taxi scale 4 ahead 25` | giant mode: a 19 m taxi (scale 0.5–4; mass × s³) |
| `fleet spawn bus ahead 20 color #ff7a6b` | any colour (`#hex` or a CSS name) |
| `fleet spawn random x10 sky` | ten random cars dropped from the sky |
| `fleet spawn sedan x6 ahead 40 ai cruise speed 18` | they drive off holding speed and heading (`ai parked` / `cruise` / `none`) |
| `fleet rain 20` | twenty random cars tumble down from ~55 m, 26 m in front of you (`fleet rain 15 bus` = buses) |
| `fleet drive bus` | become a generated vehicle (= `become fleet.bus`); `fleet drive taxi scale 3` drives a giant one. Normal car controls, HUD and camera; R resets it, X explodes it, `become car` gives your own car back |
| `fleet explode 3` / `fleet explode all` | blows up the nearest 3 / every spawned vehicle |
| `fleet ai cruise 20` | every spawned vehicle drives off at 20 m/s |
| `fleet repair` · `fleet clear` | repair them all · remove them all |
| `fleet scale 3` | default scale for the Spawn menu and Become (god menu ▸ World ▸ Vehicles slider) |
| `fleet wrecks 8` | **the aftermath**: 8 burnt-out wrecks strewn along the road ahead in two staggered lanes, skewed, about a third on their roofs or sides, scorched ground under each, the nearest three still smoking (`fleet wrecks 12 bus ahead 30`, up to 24; god menu ▸ Chaos ▸ Vehicles ▸ Aftermath) |
| `fleet spawn taxi wreck ahead 20` | any vehicle as a **silent burnt-out wreck**: fully charred, glass gone, roof and nose crumpled, hood (and sometimes a door, the trunk, a bumper) gone, tyres burnt flat, embers + a smoke column fading over 40 s (`smoulder 0` = cold, `smoulder 90`). No blast. Still a real body: ram it, blast it. `fleet spawn wreck x5` = random wrecks · `fleet rain 15 wreck` drops wrecks trailing smoke |
| `spawn fleet.wreck x6 sky` | the same through the Spawn registry (Tab ▸ Spawn ▸ Cars ▸ Burnt-out wreck; U repeats) |
| `fleet stats` | `defs, live, physics, instances, draws, frozen, parts, fires, tris, wrecks`; also `gca.json().features.fleet` |
| `spawn fleet.random x20 sky` · `become fleet.taxi` | the same through the Spawn / Become registries (`fleet.<id>`) |

Deep link: `?fleet=rain 20` runs that fleet command 1.5 s after you start driving.
Physics budget: 8 / 16 / 40 simulated vehicles (low / medium / high); the rest freeze into solid parked cars and
wake up when you get within ~25 m or something hits them. Spawned vehicles more than 1.5 km away and unseen for 30 s
are removed (160 max; the oldest go first).

Scene (25 s, raining cars then a giant taxi): `teleport downtown; day; fleet rain 25; wait 4; fleet spawn taxi scale 4 ahead 20; wait 1; fleet drive taxi; gas 4`
Scene (chain): `fleet spawn sedan x6 ahead 30; wait 2; damage blast ahead 30 r 6 power 8; slowmo 0.4 5`
Scene (aftermath, 20 s, smoke columns at sunset, then the wrecks fly): `teleport downtown; sunset; fleet wrecks 10; wait 4; damage blast ahead 40 r 8 power 10; slowmo 0.4 4`

**World editor (G06):** fleet vehicles placed in the editor take edits live: full rotation (banked / tipped /
upside-down placements), size ×0.1–×10 (per-axis scales become one uniform size), frozen in BUILD at their exact
pose and released on PLAY, moved and re-sized without a respawn, with exact bounds. Editor placements never despawn
or get frozen by the fleet budget.

### V02 · 28 cars (fleet)

A whole automotive world of original vehicles from V01's one generator: a 2.5 m bubble microcar to a 12 m city bus
and a 4.35 m double-decker, each with its own silhouette, palette, engine voice and handling. Every one is
**spawnable** (`fleet spawn <id>`, Spawn menu), **drivable** (`become fleet.<id>`, Become menu: Cars / Trucks),
**destructible** (dents, glass, flying panels, wreck fires, chain blasts) and instanced (one material for all).

| id | name | class | length | mass | top speed | notes |
|---|---|---|---|---|---|---|
| `micro` | Lumo Pip | micro | 2.5 m | 520 kg | 115 km/h | bubble car, rolls easily |
| `hatch` | Wren Dash | compact | 3.9 m | 1,050 kg | 185 km/h | |
| `sedan` | Corvan Avenue | sedan | 4.7 m | 1,450 kg | 200 km/h | |
| `coupe2` | Solano Arc | coupe | 4.5 m | 1,350 kg | 230 km/h | fastback |
| `sports` | Kestrel GT | sports | 4.4 m | 1,280 kg | 275 km/h | rear wing |
| `super` | Aurelia Vento | super | 4.6 m | 1,350 kg | 340 km/h | extreme wedge, side intakes |
| `hyper` | Elara Volt | super | 4.7 m | 1,900 kg | 380 km/h | electric, AWD, light-bar lamps |
| `muscle2` | Ferro Stallion | muscle | 4.9 m | 1,650 kg | 250 km/h | hood scoop, racing stripes |
| `wagon` | Dunmore Estate | wagon | 4.9 m | 1,550 kg | 205 km/h | roof rack |
| `suv2` | Tundra Ridge | suv | 4.8 m | 2,100 kg | 200 km/h | bull bar, spare wheel |
| `pickup` | Rook Hauler | pickup | 5.4 m | 2,200 kg | 180 km/h | open bed with cargo |
| `van` | Pelican Cargo | van | 5.2 m | 2,300 kg | 160 km/h | box body |
| `minivan` | Nimbus Family | van | 5.0 m | 1,900 kg | 175 km/h | sliding doors |
| `taxi` | Corvan Taxi | service | 4.7 m | 1,450 kg | 195 km/h | roof sign glows at night (headlights on) |
| `police` | Corvan Interceptor | service | 4.8 m | 1,600 kg | 240 km/h | light bar, push bar, two-tone doors |
| `ambulance` | Pelican Rescue | service | 5.9 m | 3,200 kg | 160 km/h | box body, corner beacons, light bar |
| `firetruck` | Ferro Blaze | service | 9.5 m | 14,000 kg | 120 km/h | 3 axles, ladder, lockers, water-cannon monitor |
| `limo` | Aurelia Royale | sedan | 7.2 m | 2,600 kg | 190 km/h | stretched |
| `bus` | Orca Metro | bus | 12 m | 11,000 kg | 100 km/h | 2 doors |
| `schoolbus` | Marlin Scholar | bus | 11 m | 10,000 kg | 95 km/h | hood, stop arm, rub rails |
| `decker` | Orca Twin | bus | 11 m | 12,500 kg | 90 km/h | two decks; tips over in fast turns |
| `monster` | Rook Titan | offroad | 6.0 m | 4,500 kg | 150 km/h | 1.6 m wheels, long-travel shocks |
| `kart` | Quill Kart | kart | 1.9 m | 160 kg | 120 km/h | open frame, the camera sits low |
| `rally` | Kestrel Rally | compact | 4.1 m | 1,250 kg | 210 km/h | AWD, light pod, mud flaps |
| `tow` | Bramble Hook | service | 6.4 m | 4,200 kg | 140 km/h | boom, winch, wheel lift |
| `cabrio` | Solano Breeze | coupe | 4.4 m | 1,400 kg | 230 km/h | open top, tan seats |
| `icecream` | Vesta Scoop | van | 5.6 m | 2,800 kg | 130 km/h | giant cone on the roof, serving hatch |
| `camper` | Zephyr Nomad | van | 5.4 m | 2,700 kg | 150 km/h | pop-up roof, awning |
| `sixbysix` | Tundra Goliath | offroad | 6.2 m | 4,000 kg | 160 km/h | 3 axles, snorkel, roof lamps |

(V01's `suv` Oakridge Trail and `boxtruck` Haulwell 7.5 are still there: 31 ids in `fleet list`.)
Spawning right after a long teleport is safe: a vehicle with no ground collider under it yet (terrain still
streaming) waits frozen in place and drops onto the ground as soon as it exists.
3-axle vehicles (fire truck, 6×6) drive on their first and last axle for now.

| Command | Effect |
|---|---|
| `fleet lineup` | the catalogue shot: every vehicle in 3 rows (small → big), 8 m apart, 36–68 m ahead, all facing the camera, each in its signature colour (again = a fresh lineup) |
| `fleet spawn schoolbus ahead 30` | any id from the table (also `spawn fleet.<id>`) |
| `become fleet.police` · `fleet drive monster` | drive one (normal car controls, HUD and camera) |
| `fleet spawn super x5 ahead 40 ai cruise speed 30` | a convoy |
| `fleet spawn sedan behind 9` | spawn behind you (`behind M`, the tow-truck setup) |
| `fleet siren on` / `fleet siren off` | the driven police car / ambulance / fire truck **and every one in traffic**: light bars flash red / blue, sirens wail (police wail, ambulance hi-lo, fire-truck growl; the nearest one is heard, muffled by distance). In the vehicle: **V** / pad SPECIAL2 / phone SIREN |
| `fleet spray 5` | the fire truck's **water cannon** for 5 s at the crosshair (follows the camera): a 60 m arc of droplets that shoves cars, bowls people over and **puts out burning wrecks** (steam). Driving the fire truck it is also the X01 weapon `fleet.watercannon`: **J / left mouse / FIRE** (40 s of water, refills in 20 s). Works from any car roof too |
| `fleet tow` | tow truck: hook / unhook the fleet car within 6 m behind the boom (a real rope; it snaps above 60 m/s relative speed or when the towed car blows up). In the truck: **G** / pad SPECIAL1 / phone HOOK. A burning wreck on the rope sets fire to what it hits |
| `fleet sprinkle` | the ice-cream van's sprinkle bomb on its own, 25 m ahead |
| `fleet preview hyper` · `fleet preview off` | one vehicle on a slow turntable beside you (recipe close-ups; `CONFIG.features.fleet.preview` in `?debug`) |
| `fleet stats` | adds `sirens, towing, towed, dummiesLaunched, sprinkleBombs, sprinkles, spraying, water, soaks, firesOut` (also `gca.json().features.fleet`) |

**School bus** (`schoolbus`): 20 yellow crash-test dummies sit inside (visible through the windows). Off a jump they
bail out through the windows one after another mid-air; a crash above 15 m/s or an explosion (X, or `fleet explode`
for a spawned one) throws all of them as ragdolls. R puts them back in their seats.
**Ice-cream van** (`icecream`): plays a music-box jingle while you drive it (the nearest spawned one plays it as you
pass). Blow it up: a pastel cloud, ~180 sprinkles and 10 spinning waffle cones, candy chunks of the roof cone, and the
tune winds down. **Hypercar** (`hyper`): an electric whine that climbs with speed. **Double-decker** (`decker`):
high centre of mass, weak anti-roll: it tips over in fast turns.

Scene (catalogue, 15 s): `teleport downtown; day; fleet lineup; wait 3` (hold the camera on it: 31 vehicles in one frame).
Scene (monster truck): `teleport jump; become fleet.monster; gas 6; turbo 3; wait 4; slowmo 0.3; wait 3`.
Scene (dummies fly, 12 s): `teleport jump; become fleet.schoolbus; gas 6; turbo 3; wait 4; slowmo 0.3; wait 3`.
Scene (sprinkle bomb, 8 s): `day; fleet spawn icecream ahead 22; wait 3; slowmo 0.4 4; fleet explode`.
Scene (firefighting, 15 s): `become fleet.firetruck; fleet spawn sedan x3 ahead 28; wait 1; fleet explode all; wait 2; fleet spray 8`.
Scene (police at night, 10 s): `night; become fleet.police; fleet spawn police x3 ahead 30 ai cruise speed 14; fleet siren on; gas 3`.

### V03 · Trucks (trucks)

Big rigs with real trailers on a real hitch. The **Ferro Hauler** cab-over semi (3 axles: a steered front axle and a
driven tandem on twin tyres, 9 t, 125 km/h) drives with the full car physics on 6 raycast wheels; its trailer is a
separate body on a spherical fifth-wheel joint, braking at 70 % of your pedal, so it swings out, **jackknifes** across
the lanes, folds into the cab and **tears off** (past 110° at speed, 80 damage points at the kingpin, or when the
tractor explodes). The **fuel tanker** (12.5 m, 32 t) dies in two stages: a 20 m rupture, 0.4 s later a 45 m huge
fireball, then a **river of burning fuel** runs downhill along the road for 40 s (6 patches, 8 m apart, laid one after
another) and cooks off every car it reaches (D01 fire, chain reactions). Camera: the chase cam pulls back over the
whole rig. Feel: trailer sway assist (off under hard braking: brake in a bend and it still folds), an air-brake
PSSHHT + steam puff when a truck stops, black diesel soot from the stacks when you floor it, turbo flames out of the
stacks.

**Road train** (`trucks.roadtrain`, `truck roadtrain`): semi + tanker + dolly + flatbed (four steel coils) + dolly +
tanker, ≈ 53 m on 5 hitches; every link brakes, sways, jackknifes and tears off on its own — fold it at speed and it
sweeps every lane. **Rigid trucks** (no trailer): the **Rook Tipper** dump truck (`trucks.dump`, `truck tipper`,
26 t) — V tips the bed 60° in 2 s and 60 stone chunks slide out of the tail (D01 debris, 45 s) onto a drivable rubble
heap (none if it all went off a bridge); the **Ferro Churn** mixer (`trucks.mixer`, `truck mixer`, 24 t, top-heavy) —
its striped drum turns, V pours concrete out of the chute (chunks + a heap), and when it rolls over the drum tears off
and rolls away as a 3 t cylinder (45 s). R reloads the bed / brings the drum back.

Trailers (all `Haulwell`, coupled the same way; Become ▸ Trucks, `truck <kind>`; loose ones spawn as `fleet.<id>`):

| rig | trailer id | cargo | spills when | V (function) |
|---|---|---|---|---|
| `tanker` | `tanker` | 26 t of fuel | it dies: rupture → fireball → fire river | — |
| `carrier` | `carrier` | 8 cars on 2 open decks (fleet instances) | roll > 25°, a crash at speed, 60 dp, death | RAMP: the cars roll off the back |
| `logs` | `logtrailer` | 12 logs Ø 0.7 × 12 m | tip > 20°, a crash at speed, 40 dp, death | LOGS: the stakes release, they roll off the side |
| `container` | `container` | one 12 m, 8 t container | a hit at > 25 m/s (> 35: doors fly, 20 boxes burst out), death | DOORS: the load pours out |
| `flatbed` | `flatbed` | 4 steel coils, 3.5 t each | tip > 25°, a crash at speed, 50 dp, a buckle, death | CHAINS: the coils roll off the side |

Spilled cars are real fleet cars (they keep the deck's speed: a crash at speed sends them somersaulting over the cab);
logs are rolling 900 kg cylinders (30 s); the container is an 8 t D01 debris box; steel coils are rolling 3.5 t
cylinders (40 s) that keep the momentum the trailer lost in a crash: they roll on, over the cab and down the road,
bowling over whatever is in the way. Container, flatbed and log trailers can also **buckle** (break their back at the
middle, see V05). R reloads the trailer.

Controls: drive as a car (WASD / Space / Shift …). **G** (pad SPECIAL1, phone HITCH) unhitches; with no trailer,
reverse the fifth wheel under a loose kingpin (≤ 2 m, < 2 m/s) and press G to couple. Unhitched slowly the landing
legs come down; at speed the trailer rolls on alone and its nose drags in sparks. **V** (SPECIAL2) = the trailer's
function (none on the tanker). **R** puts the rig back hitched and loaded behind the tractor (a burnt trailer stays
where it burns). Become: Tab ▸ Become ▸ Trucks ▸ Fuel tanker rig (`trucks.tanker`); the bare tractor is
`fleet.semi`, a loose tanker `spawn fleet.tanker`.

Commands:
- `truck tanker|carrier|logs|container|flatbed|roadtrain` — become the semi with that trailer (or the road train) on
  the nearest road, along it. `truck tipper` / `truck mixer` — become the dump truck / the cement mixer there.
- `truck convoy [N] [tanker|carrier|logs|container|flatbed] [speed V [kmh]]` — N AI rigs (max 3, phone 1; default a mix at
  80 km/h) 70 m ahead on the road, 42 m apart, keeping their lane. They jackknife, spill and burn like yours; far
  away (> 450 m) they freeze. Spawn menu: Spawn ▸ Trucks ▸ `trucks.ai.<kind>` (one AI rig on the nearest road).
- `truck detach` — unhitch (slowly: legs down; at speed: it rolls on alone). `truck hitch` — couple the loose trailer.
- `truck ignite` — blow the trailer now (tanker: rupture → fireball → fire river; the others spill as they burn).
- `truck dump` — the function of what you drive: carrier ramps, log stakes, container doors, flatbed chains, the tipper's bed (also
  `truck tip`), the mixer's pour (also `truck pour`).
- `truck stats` — `{kind, hitched, angleDeg, legsDown, trailer{def, alive, dp, cargo}, looseLogs, rigs, aiRigs, fireRiver, trailers, jackknifes, unhitches, tankers, spills, rivers}`.
- `gca.json().features.trucks` — `{kind, hitched, angle, rigs, river, …stats}`.
- Events: `trucks.jackknife {position, angle}`, `trucks.unhitch {position, why}`, `trucks.spill {kind, count}`; a
  jackknife and the tanker fireball also announce `bigMoment` (the director / auto slow-mo film them).

Filmable scene (jackknife, then the fire river):
`teleport highway; truck tanker; gas 7; wait 6; steer left 1 0.8; brake 2; wait 4; damage blast ahead 5 r 6 power 20`
(or end with `truck ignite`). Second scene (the car carrier into a jam):
`teleport highway; fleet spawn bus ahead 120; truck carrier; gas 8; wait 9` — the decks spill on impact.
Log scene: `teleport highway; truck logs; gas 6; wait 4; truck dump; wait 3`.
Steel coils (~8 s): `day; teleport highway; truck flatbed; gas 8; wait 6; truck dump; wait 4` (four coils roll off the
side and down the road); for the scary one, crash the flatbed rig into a wall at > 55 km/h: the coils roll on over the cab.
Convoy scene: `teleport highway; truck convoy 3 tanker; car; gas 9; wait 8` — ram the last tanker of the convoy.
Tipper scene: `teleport highway; truck tipper; gas 4; wait 3; brake 2; truck dump; wait 5`.
Road-train scythe: `teleport highway; truck roadtrain; gas 9; wait 12; steer left 1 0.9; brake 3; wait 5`.

### V04 · Heavy machines (heavy)

The big toys, all available from the first second. **Slice A (live): the Ferro Bastion battle tank** (60 t, 9.5 ×
3.6 m, 70 km/h, 12 road wheels on two tracks, hp 2,500). It drives in its own player mode `machine`: skid steer
(W/S throttle, A/D turn the hull — it pivots on the spot at standstill, ≈ 44°/s), the tracks grip sideways (no
sliding), climb onto cars and hold on slopes; Space brakes, Shift boosts. The **turret follows your aim** (mouse /
right stick / touch drag) at 40°/s, the gun elevates −8°…+25° at 22°/s.

**The cannon** (X01 weapon `heavy.cannon`, the tank's first weapon; the X01 wheel adds the machine gun, rockets and
seekers): 900 m/s, 3 s reload. The round **punches through buildings**: entering a building it blows a ~3 m hole in
the facade (160 damage points), tears a tunnel through the floor it crosses (a capsule of 70 dp), blows out the far
wall (120 dp) in a burst of dust, glass and concrete chunks, leaves a line of dust hanging inside, and flies on at
60 % speed — through a second building — then detonates on the next surface (or the ground, a vehicle, a prop) as a
medium blast (r 10). Every shot: the gun slams back into the turret, the hull rocks back (−0.6 m/s) and lifts its
nose, a muzzle fireball + smoke cloud, a ring of dust blown off the ground, and the muzzle blast (r 4) flattens props
in front of the gun (never the tank). Hold ALT (I / right mouse) for the **gunner sight**: a 20° lens on the turret
roof. Everything about the tank is destructible: shots dent it, side-skirt plates, the driver's hatch, mudguards and
stowage bins fly off, at 0 hp it explodes (slow-mo) and burns as a wreck; R brings a new tank to the nearest road.

Commands:
- `machine tank|dozer|excavator|miner|behemoth` — become it on the nearest road (Become ▸ Machines ▸ Ferro Bastion does the same where you
  are). `machine exit` (F) — climb out: your car is parked beside it; the tank stays parked (Spawn ▸ Machines spawns
  more parked ones: `spawn fleet.tank`).
- `machine aim tallest|nearest|ahead` — turret AND camera onto that building (within 1.2 km); `machine aim X Z`
  (absolute coordinates); `machine aim off` — back to the crosshair (moving the mouse also frees it).
- `machine fire [N]` — N rounds (1–20), one per reload, each as soon as the gun is on target.
- `machine stats` — kind, hp, speed, turret / gun angles, reload, shells fired, penetrations.
- Driving: `gas S`, `brake S`, `steer left|right S` work in the tank like in a car. `cam`-free: the machine camera
  frames the tank from behind; `machine aim` swings it onto the target.
- `gca.json().features.heavy` → `{ kind, speedKmh, alive, turretDeg, reload, shells, penetrations, crushed, quakes, chunks }`.

Filmable scene (≈ 10 s): `teleport city.downtown; machine tank; wait 1.5; machine aim tallest; wait 2.5; slowmo 0.4;
machine fire; wait 4; slowmo off` — the turret swings onto the tallest tower, the gun fires, the round punches
through the tower in a line of dust and glass and goes off behind it.

Every tracked machine also **rams**: hitting a building or a prop faster than 4 m/s hits it with D01 impact =
speed × √(mass t) at the hull front (a tank at 50 km/h punches through a wall and drives on into the hole). A diesel
drone + track clatter follow your speed. While the turret is still swinging, a small orange ring shows where the gun
really points. `machine <kind>` (or Become) within 16 m of a parked machine of that kind climbs back into it.

**The builders** (mode `machine`, the same skid-steer drive, camera and F / R / X as the tank):
- **Rook Grader** bulldozer (`machine dozer`, 32 t, 18 km/h): a 4.4 m curved blade on push arms, 1.2 m of lift.
  V (pad SPECIAL1, phone BLADE) toggles it; FIRE holds it down, ALT raises it; `machine blade down|up`. Its box
  collider moves with the blade, so it really shoves cars, props and debris. Every 0.2 s with the blade down and
  touching something solid: D01 crush at the blade face, impulse = push speed × √(32) (a wall that stops the dozer
  still feels the tracks pushing) → building chunks crumble in front of the blade, the dozer pushes on into the hole,
  cars are shoved and dented (a gentler share), the blade cuts the ground (clods + dust).
- **Rook Reach** excavator (`machine excavator`, 36 t, 12 km/h): the house slews 360° toward your aim, a 2-link IK
  (boom 5.7 m + stick 2.9 m, 35°/s) puts the bucket where the crosshair is. FIRE = dig (the bucket bites down,
  curls and drags back toward the cab), ALT = curl and lift, release = dump. The bucket is a kinematic scoop
  (floor, back, sides) that shoves cars and carries the rubble it scoops; it passes through buildings, which take
  D01 crush every 0.1 s it moves through them (a full swing ≈ 200 dp): facades come off chunk by chunk.
  `machine dig [N]` = N automatic strokes (reach, dig, lift, dump ≈ 4.4 s each, each 0.9 m lower) at the held aim,
  default the facade nearest to you (drive up to a building first: reach ≈ 9 m).
- Spawn ▸ Machines also has parked dozers and excavators (`spawn heavy.dozer`, `spawn heavy.excavator`).

Filmable scenes: `teleport city.downtown; machine dozer; machine aim nearest; wait 1; machine blade down; gas 8`
(steer it into the building first) — the blade eats the ground floor; `machine excavator; gas 3; wait 3; machine dig
4` next to a building — the facade comes off floor by floor.

**The big trucks** (driven like cars, mode `car`: car HUD, chase camera, R, X, turbo):
- **Rook Behemoth** (`machine behemoth`, Become ▸ Machines): a 20 m monster truck, 80 t, four 10 m wheels with 3 m
  of travel, 4-wheel steering, 110 km/h, tips over if you throw it into a turn too fast. **Landings faster than
  12 m/s are a small earthquake**: D01 shake r 40 (windows pop, tall buildings crack), a crush dent (and a small D04
  crater) under every wheel, every loose thing within 40 m bounces, parked fleet cars blink their hazards and their
  alarms wail, a ring of dust, a sub rumble, slow-mo above 18 m/s. Event `heavy.quake`.
  **JUMP** (V / pad SPECIAL2 / phone button, `machine jump`): its hydraulic legs fire 80 t into the air at 13 m/s
  (≈ 8 m up, 3 s recharge) — the landing is the quake, on demand.
- **Ferro Colossus** (`machine miner`): a 220 t mining haul truck, 15 × 9 × 7.5 m, six 3.5 m tyres (dual rears), the
  cab on the left of the upper deck, a bed heaped with rock, 64 km/h. **DUMP** (V / SPECIAL2 / button, `machine
  dump`): the bed rises 55° about its rear hinge in 3 s and 70 boulders (up to 2 m, D01 stone debris) avalanche off
  the lip for 1.6 s while D01 crush hammers whatever stands behind the truck; a drivable rock heap, dust, a rumble.
  R reloads the bed. Scene: `teleport downtown; fleet spawn sedan x3 behind 14; machine miner; wait 2; machine dump`.
- **Crush** (behemoth, colossus, tank): wheels / tracks standing on a vehicle carrying more than max(8 t, 1.5 × its
  mass) crush it flat with a metal crunch — the V05 crushed state (roof down to the sills, glass out, tyres flat, no
  explosion) + D01 crush 400 dp under the wheel; a props parked car is slammed down. A bus (11 t) needs the colossus,
  the behemoth or the tank. Event `heavy.crush`.
- Spawn ▸ Machines (`spawn heavy.tank|heavy.miner|heavy.behemoth`, xN, ahead M…): parked machines at true size.

Filmable scene (crush, ≈ 12 s): `teleport highway; fleet spawn sedan x4 ahead 30; machine behemoth; wait 1.5; gas 6`
— the monster rolls over four cars, flattening each with a crunch. Quake: drive the behemoth off a ramp
(`teleport ramp` if your build has one) or `machine behemoth; wait 1; gas 4; turbo 3`.

**Bramble Furrow** tractor (`machine tractor`, 7 t, 45 km/h, steers like a car: no pivot turns): a 4 m five-furrow
plough on the 3-point hitch. V / FIRE lowers it, V / ALT lifts it (`machine plough down|up`). Lowered and moving it
bites: heavy drag (top speed × 0.42), a 4 m furrow strip on the ground (fx.gouge), clods thrown off the mouldboards,
event `heavy.plough { a, b, width }` every 0.25 s (crop fields can listen); its collider knocks hay bales, props and
people over. Scene: `farms go; wait 3; machine tractor; wait 1; machine plough down; gas 8`.

**Turret blow-off**: the tank's turret is a part — 600 damage points landing on it, or the tank's death, throw it off
its ring: a real 12 t body flung ~20 m up with a tumble, trailing fire and smoke, slamming down (crush where it lands,
dust, a clang) and lying there (≤ 4 loose turrets, 2 min). A tank that loses its turret drives on unarmed.

### V05 · Hood cam vs the flying hood (camera side)

**The hood camera reacts to a popped hood.** The hood swings up about its rear edge, right through where the hood
camera sits, so the camera now gets out of its way instead of clipping through it:
- A popped hood that stands up (tented, flapping) rises into the lower half of the frame; the lens rides up and back
  around the hinge just enough to stay clear of it.
- Past ~120 km/h the wind flips it up and **slams it against the windshield**: painted metal fills the frame, the view
  jolts (shake + a short lens punch on the impact).
- About 0.3 s later the view **leans out of the driver's window** (left side): out sideways, then back to head height
  beside the mirror, head tilted a few degrees, buffeted by the wind. The raised hood is a wall on the right third
  of the frame, and the road ahead is visible again. Slow down and the hood drops back (the view leans back in, ~0.7 s);
  past ~160 km/h it tears off over the roof and the normal hood view returns.
- Switching to the hood camera while the hood is already up starts leaned out.

Commands (`gca.do("…")`):
- `cam hood`: the hood camera (car only). `wreck hood`: pop the hood now (`wreck hood off` tears it off).
- `gca.json().features["vehicle.damage"].hood` = how far the hood stands up (0..1). The view leans out once it holds
  ≥ 0.6 for 0.3 s and leans back in below 0.3.
- Codex: **Hood cam: blinded by your own hood** (`try core.hoodcam`).

Scene (hood slams into the lens, then the lean-out, ~12 s):
`car; teleport highway; cam hood; wreck hood; gas 10; turbo 6; wait 10`.
Tear-off ending: the same, then `turbo 8; wait 6` (≥ 160 km/h rips it off over the roof).

### V05 · Engine stall (lightning hits your car)

**Engine stall.** When lightning strikes the player car (E03, first hit) the engine dies for ~3 s: the lamps blaze with
the surge and go dark, blue arcs crawl over the paint and the tyres spit sparks into the road, the rpm needle falls to
zero, the engine sound dies with two coughs and the HUD speedometer flickers with the car's electrics. The gas does
nothing (no turbo either) and the car coasts down hard; brakes and steering still work. In the last half second the
starter cranks it over (the lamps dim on every stroke), then it catches: a rev blip, a black cough and a flame pop out
of the exhaust, and the lamps surge back. A second strike while stalled re-arcs it and extends the stall; a second hit
within 20 s still blows the car up (E03).

Commands (`gca.do("…")`):
- `stall [seconds]` — kill the engine now (default 3 s, max 30): the same stall the lightning causes, with the jolt.
- `stall off` — crank it back to life now (the engine catches ~0.5 s later).
- `stall status` — `{stalled, lamp, rpm}`; also `gca.json().features["vehicle.stall"]`.
- God menu: Chaos → Lightning → **Stall my engine (3 s)**.

Scene (night storm, the car dies under you, ~10 s):
`car; time 21:30; weather storm; cam chase; gas 9; wait 3; stall 3; wait 6`.
With the real bolt: `car; time 21:30; weather storm; gas 9; wait 3; lightning strike car; wait 6`.

### V05 · Blown tyres (blast waves pop them)

**Blown tyres.** When the pressure wave of a huge blast (within 250 m) or a nuke (within 1.5 km) reaches your car, it
bursts the glass, dents the roof and now also **pops the tyres facing the blast**: one tyre, or two for a nuke or a
close huge blast, a beat apart. Each one goes BANG with a hiss of escaping air, a pale puff and a spray of black rubber
shreds. The corner drops onto the rim: that wheel is drawn squashed, its radius shrinks by 20 % and its grip falls to
40 %. The dragging rim pulls the car toward that side (with a twitch at the moment it blows), the carcass thumps once
per wheel turn, and on asphalt or concrete the bare rim throws a fan of sparks with a scrape sound (more once the rubber
has shredded, after ~2 s). Steer against the pull. R / RESET / ↺ repairs everything. The tyres of a parked car pop too.
The event `vehicle.tyre {wheel, position, cause, flat}` fires for every burst.

Commands (`gca.do("…")`):
- `wreck tyre fl|fr|rl|rr` — burst one tyre (front-left, front-right, rear-left, rear-right). Alias: `tyre fl`.
- `wreck tyre front|rear|left|right|all` — burst a pair, or all four.
- `wreck tyre random [n]` — burst n random intact tyres (default 1).
- `wreck fix` — repair the whole car in place (tyres, zones, panels, wheels, glass, dents; see V05 · Damage 2.0).
- `wreck stats` — JSON with `flatTyres` (bit mask) and the Damage 2.0 zones; also `gca.json().features["vehicle.tyres"]` → `{flat: "FL RR"}`.
- God menu: Chaos → Vehicles → **Blow two of my tyres**.

Scene (a huge blast ahead pops the front tyres, the car limps on its rims in a shower of sparks, ~10 s):
`day; weather clear; car; teleport highway; wait 2; gas 9; wait 2; blast huge ahead 170; wait 7`.
On demand at speed: `car; teleport highway; gas 8; wait 3; wreck tyre fl; wait 4`.

### V05 · Damage 2.0 (zones, flapping doors, wheels off, engine fires, fuel trails, split in two)

**Damage 2.0.** Your car takes damage by zone: front, rear, left, right, roof and the four wheel corners. Every
contact turns its velocity change into damage points (`dp = Δv × 4 × √(mass in t)`: a 30 m/s wall hit in a 1.3 t car
≈ 137 dp) on the zone under the contact. Explosions, bullets, beams, fire and falling mass reach the car through the
destruction core too (rockets also push it).
- **Bumpers** hang at 40 dp and fall off at 70 (front / rear zone).
- **Doors** spring open at 50 dp on their side (the door nearest the hit) and swing on a real hinge at their front
  edge: brake hard and they fling wide, accelerate and they slam shut, the outer door swings out in a turn, and the
  airflow flaps them. A broken latch never catches: it bounces off the frame with a clunk. At 100 dp they tear off;
  a door hanging wide open above ~120 km/h is ripped off by the wind after a moment.
- **Hood** pops at 60 dp (it stands up, tented); above ~120 km/h the wind slams it up against the windshield (the
  hood camera is half blind: `vehicle.state.hoodOpen` 0..1). It tears off at 110 dp. The **trunk** opens at 60 and
  tears off at 110 (braking throws it up).
- **Wheels** come off at 120 dp on their corner from a hit faster than 18 m/s (or a close blast): the wheel bounces
  away, that corner drops onto the chassis, drags (the car pulls that way) and throws sparks on hard ground.
- **Crumple:** one hit of 150 dp or more folds the body in where it landed (a wall: the whole nose; a pole: a narrow
  V), up to 0.6 m deep, with accordion folds. It stays folded until R.
- **Split in two:** one hit of ≥ 230 dp on a thin obstacle (contacts within 0.8 m: poles, trees, piers; ≈ 190 km/h
  side-on into a pole) or ≥ 380 dp anywhere tears the car in two between the axles (a torn, jagged cut). Slow-mo
  beat, sparks, metal, glass, a fuel flash, the tank leaks. You keep the front half (55 % of the mass, its chassis
  box shrunk to it, the torn edge drags on the road and sparks, it spins); the rear half (45 %, its own visual sharing
  the dented geometry, its own body) inherits the speed and cartwheels at 2–4 rad/s. Hero cars AND the generated
  cars you drive (Become any fleet car, `fleet drive <id>`): those tear where their rear body slice starts (behind the
  cabin) and the rear half is an instance of the same batch (no new draw call). Trucks, 3+ axles and karts don't
  split. Event `vehicle.split {position, speed}` + a director `bigMoment`
  (kind 'split'); `vehicle.state.split` = true. R restores one intact car (bodies back to one).
  **Fleet cars split too:** one hit of ≥ 150 dp (× hp / 120: a 180 km/h T-bone, a rocket point blank) tears a traffic
  car in two behind its cabin: the rear slice, trunk, rear bumper and rear wheels tumble away as one heavy instance
  of the same batch (no new draw call), the front keeps a shorter body and drags its torn end; it leaks.
  `fleet spawn sedan ahead 15; wait 1; damage blast ahead 15 r 3 power 14`.
- **Crushed:** `wreck crush` (a monster truck's work): six roof dents fold the cabin down and the glass bursts. Fleet
  cars: `fleet crush [N|all]` flattens the nearest to 35 % height (glass out, tyres flat, dead, no blast).
- **Tyres:** a bullet within 0.5 m of a wheel bursts that tyre.
- **Engine:** past 150 dp on the front (or 60 % of the car's 400 dp in total) it smokes from the hood and loses
  power; past 250 dp (or the whole 400, or enough fire / lava on it) the engine bay catches fire and the car **cooks
  off 6 s later** (toast countdown, the fire grows, then the normal explosion) unless water reaches it (D01 `flood`:
  the fire truck's water cannon) or `wreck extinguish`. A burning engine misfires.
- **Fuel leak — the fuse chase:** rear or side damage ≥ 50 dp, or a blast hit ≥ 30 dp, ruptures the tank: it drips
  and leaves a glossy dark fuel line on the road (a segment every 1.5 m, 60 s of leaking, evaporates after ~90 s).
  A spark lights it: a scrape within 2 m (your sparking rim or bumper!), a blast or fire hit, turbo flames at your
  exhausts (Shift while leaking), `wreck ignite`. The flame races along the line at **12 m/s in both directions**,
  flaring into fuel fires and leaving a scorch line; when it reaches your tank the car explodes. Drive faster than
  ~45 km/h and you outrun it; stop and you blow up. Burning fuel heats what stands in it (D01 fire).
- R / RESET / ↺ repairs everything. Generated vehicles you drive (fleet, trucks) use the same model, with thresholds
  scaled by their hit points (a bus or a semi is much tougher).
- **Fleet cars** (traffic, spawned, parked) get it too: a door / hood / trunk that takes 20 dp springs open and swings
  on its hinge while the car keeps driving (the 16 nearest simulate; drawn as instances of the same batch: no new draw
  calls), 45 dp throws it off from its open pose; a fast corner hit (> 18 m/s) or a close blast throws a wheel and the
  corner drops onto the body; rear damage (≥ 25 dp) or a blast ruptures the tank and the car draws its own fuel line
  (the flame reaching it blows it up). **Engine smoke before death:** past 45 % of its hit points (or a hard nose
  hit) a fleet car's engine smokes white from the hood; past 75 % it pours black smoke with flames licking out of the
  hood seam, until the last hit blows it up. A cruising car limps on (70 % / 40 % of its speed) with its hazards
  blinking. Particles only (no fire slot), within 240 m of the camera. `fleet smoke [N|all] [fire]` forces it on the
  nearest spawned cars. A **tanker** trailer past 120 dp ruptures AND catches fire: its fire lights its
  own trail behind it and the flame chases the rig. Try: `fleet spawn sedan ahead 12; wait 1; damage blast ahead 12 r
  5 power 6` (doors and hood fly as instances); a tanker to rupture: `truck convoy 1 tanker`, then shoot / ram its trailer.
- **Container, flatbed and log trailers buckle:** one D01 hit of ≥ 85 dp (a rocket, a big blast, a T-bone; a hit at
  an end counts half) or a crash at speed (the trailer loses > 4.5 m/s in one physics step while faster than 15 m/s:
  the rig slams into something) breaks the trailer's back. The trailer body keeps the front half (on the kingpin, half
  the mass, no wheels; its damage box shrinks to that half); the rear half (chassis, the load's rear half, doors, both
  rear axles) becomes its own body (rolling wheels, gripping sideways) drawn as an instance of the same batch (no new
  draw call) with its **own damage box**: shoot it and it dents, enough hits char it and blow it up. A **revolute
  joint at the fold** holds them for 1 s while they fold: up into a Λ (head-on crash, blast from below) or sideways
  into a V (side hit). The load goes with it: the container's roof tears open and cardboard erupts out of the gap,
  the **logs leap out of the stakes**, the flatbed's **four 3.5 t steel coils are flung off and roll** (after a crash
  they keep the rig's momentum and roll on over the cab). Then the hinge snaps: the halves part with a shove, both
  torn ends drop and drag on the road in sparks, the rear half rolls on alone; on the **road train** (its flatbed
  buckles) the rear half takes the dolly and the second tanker with it. Far away (> 220 m) each half draws only
  itself (the far silhouette follows what a vehicle still shows: also split cars and a trailer whose container came
  off). Slow-mo beat for your own rig, director `bigMoment` (kind 'buckle'), event `trucks.buckle {position, phase:
  fold|tear}`. R gives you a fresh trailer (the broken one stays where it lies).

Events: `vehicle.zone {zone, dp, total, position, what}` (`what` = what broke this hit: `doorL:open`, `hood:off`,
`bumperF:hang`, `wheel:2`, …), `partDetached` for every flying part. State: `gca.json().features["vehicle.damage"]`
→ `{zones: {front, rear, left, right, roof, fl, fr, rl, rr}, hood, wheelsOff, engine, leaking, split}`.

Commands (`gca.do("…")`):
- `wreck front|rear|left|right|roof [dp]` — damage a zone of your car (default 100 dp), e.g. `wreck left 60` (the left
  door springs open), `wreck left 120` (it tears off), `wreck front 160` (bumper off, hood off, the nose folds in).
- `wreck wheel fl|fr|rl|rr|all` — tear a wheel off.
- `wreck door l|r [off]`, `wreck hood [off]`, `wreck trunk [off]` — spring a panel open (or tear it off).
- `wreck tyre fl|fr|rl|rr|front|rear|left|right|all|random [n]` — burst tyres (see V05 · Blown tyres).
- `wreck leak [off]` — rupture your tank (or stop the leak). `wreck ignite` — light the FAR end of your trail (the
  fuse), else the nearest trail within 30 m.
- `wreck smoke` / `wreck fire` — smoke / set the engine on fire (cooks off in 6 s); `wreck extinguish` — put it out.
- `wreck split` — tear the car in two now (you keep the front half). `wreck crush` — crush the roof flat.
- `wreck stats` — JSON: engine (ok / smoking / burning), cookOffIn, leaking (s), trail {segments, burning}, zones,
  total, panels (`shut 12dp` / `open 34°` / `gone`), wheelsOff mask, flatTyres, glass.
- `wreck fix` — repair everything in place (no reset).
- `fleet smoke [N|all] [fire]` — the nearest N spawned vehicles' engines smoke white (`fire`: black smoke + flame
  licks), they limp with hazards blinking (repair: `fleet repair`).
- `truck buckle [side] [power 0.5–2.2]` — break the back of your container / flatbed / log trailer (the road
  train's flatbed; else the nearest one, e.g. an AI one from `truck convoy 1 flatbed`): it folds at the middle for 1 s,
  then the halves part. `side` = a sideways V instead of a Λ. God menu: Chaos → Vehicles → **Buckle a trailer (breaks
  its back)** (none around: an AI container, flatbed or log rig rolls in and folds).
- God menu: Chaos → Vehicles → **Wreck my car (doors, hood, a wheel)**, **Leak fuel (the fuse chase)**, **Set my
  engine on fire**, **Split my car in two**.

Events: `vehicle.leak {position}` when the tank ruptures. State `vehicle.damage` → `engine` 0 / 1 / 2, `leaking` s.

Scene (the fuse chase, ~12 s): `day; car; teleport highway; wait 2; wreck leak; gas 5; wait 5; wreck ignite; wait 1;
brake 3; wait 4` (the flame runs up the line and the car explodes when it stops). Outrun it instead: `…; wreck ignite;
gas 8; turbo 3; wait 6`. Engine cook-off: `car; teleport highway; gas 6; wreck fire; wait 7`.

Scene (doors flapping down the highway, ~8 s): `day; car; teleport highway; wait 2; wreck left 60; wreck right 60;
wreck hood; gas 9; wait 3; steer left 1.5 0.5; wait 1.5; steer right 1.5 0.5; wait 1.5; brake 1`.
Wheel-off: `car; teleport highway; gas 8; wait 3; wreck wheel fr; wait 4`.
Split (~6 s): `day; car; teleport highway; wait 2; gas 6; wait 4; wreck split; wait 4` (slow-mo at the cut; the rear
half tumbles behind, the front half drags its torn edge). A generated car: `day; fleet drive muscle2; teleport highway;
wait 2; gas 6; wait 4; wreck split; wait 4`.
Trailer buckle (~8 s): `day; teleport highway; truck container; wait 2; gas 6; wait 5; truck buckle; wait 4` (the
trailer folds behind the cab, the cargo erupts out of its roof, the hinge snaps, the rear half rolls on alone). Or crash
it for real: `…; gas 8; wait 6` into a wall / an overpass pier at > 55 km/h. Steel coils flung out of the fold (~8 s):
`day; teleport highway; truck flatbed; wait 2; gas 7; wait 5; truck buckle; wait 5`. Logs: `…; truck logs; …`. Road
train broken in two: `day; teleport highway; truck roadtrain; gas 8; wait 8; truck buckle; wait 6`.
Limping traffic (~10 s): `day; teleport highway; wait 2; fleet spawn sedan x3 ahead 30 ai cruise speed 18; wait 1;
fleet smoke 2; fleet smoke 1 fire; wait 8` (white and black smoke trails, flames under one hood, hazards blinking).

### V06 · Motorbikes & quads (bikes)

Light, fast, two-wheeled crash toys with a rider who flies. Five original rides, all available from the first second:
**Kestrel R9** sport bike (190 kg, 265 km/h, 0–100 in 3.1 s, full fairing), **Lumo Zip** step-through scooter
(110 kg, 95 km/h), **Rook Scrambler** dirt bike (120 kg, 150 km/h, 0.3 m of suspension travel), **Ferro Drifter**
cruiser (300 kg, 200 km/h, long and low, V-twin) and the **Tundra Mule** quad (300 kg, 110 km/h, 4 wheels).
They ride in player mode `bike`: the bikes lean into every corner (up to 52°, the camera rolls with them) and never
fall over by themselves; the quad rolls for real (roll it = you're thrown).

- **Wheelie** (Q / pad D-pad ← / phone WHEELIE): the front lifts higher with more throttle; past 60° you loop out.
  **Stoppie** (E): front brake, the rear wheel lifts. **Nitro**: Shift / pad A / phone NITRO.
- **Air flips**: off a ramp Q / E spin the bike into back- / frontflips (360°/s), A / D roll it (180°/s). Land within
  25° of the ground for a clean landing ("BACKFLIP · CLEAN!" + a `stunt` event); land more than 35° off or upside
  down and the rider is thrown.
- **Ejection**: any hit that changes the bike's speed by ≥ 9 m/s in one step (a wall, a bus, a car, a blast), a bad
  landing, a loop-out or going over the bars throws the rider as a C03 ragdoll with the bike's velocity × 1.05 + 4 m/s
  up and a 3–8 rad/s tumble; slow motion (× 0.35, 1 s) and the camera follows him. The empty bike runs on, falls over
  after 1.5 s and slides on its side in a stream of sparks; hit hard (or 60 hp of D01 damage) it explodes (r 6).
- **Bail**: F above 15 km/h — the rider leaps off to the side on purpose, the bike torpedoes on upright for 1.5 s.
  F when slow = get off on foot. **R** (or F after a crash) = back on the bike, upright, on the nearest road, at once;
  2 s after the rider settles it happens by itself. **X** blows the bike up (the rider is thrown, sooty).
- Riding through people bowls them over. Spawn ▸ Bikes parks bikes in front of you (`spawn bikes.dirt x3`); Become
  next to a parked one of the same kind and you climb on it.

Commands:
- `bike sport|scooter|dirt|cruiser|quad` — ride it from the nearest road (Become ▸ Cars ▸ the bikes = where you are).
- `bike wheelie [S]` (hold the wheelie S s; add `gas` for a higher one) · `bike stoppie [S]` · `bike nitro [S]`.
- `bike flip back|fwd` — in the air: one full flip; on the ground: a hop first, then the flip.
- `bike bail` · `bike eject` (thrown off at the current speed) · `bike back` (back on the bike).
- `bike spawn <kind> [xN]` — N parked bikes 8 m ahead · `bike stats` → `{ kind, speedKmh, airborne, flips, stunts,
  ejected, ejections, longestThrow, wheelieS }` (also `gca.json().features.bikes`).
- Driving: `gas S`, `brake S`, `steer left|right S` and `turbo S` (= nitro) work on the bike.

Filmable scene: `teleport jump; bike sport; gas 6; turbo 2; wait 3; bike flip back; wait 1.5; bike bail; slowmo 0.4; wait 4`
— the superbike launches off the jump, backflips mid-air, the rider bails and tumbles in slow motion while the empty
bike torpedoes on. Also: `bike sport; gas 8; turbo 3` straight down an avenue into a bus = the rider sails over the roof.

### V08 · Vehicle weapon mounts (mounts)

Bolt weapons onto anything that drives: the garage car, any `fleet.<id>` vehicle you Become (bus, pickup, kart…),
the trucks. Four mount points are found from the vehicle's own shape (roof centre, the hood 0.35 of its length ahead
of the windscreen, the rear bumper top, the front bumper) and the hardware is scaled to the vehicle. Every piece
**drops onto its mount** with a bounce, an impact-wrench rattle, a clank and sparks; it is torn off and thrown as hot
debris when the vehicle explodes, and bolts back on after **R**. Each vehicle keeps its own loadout (saved).

| slot | hardware | what it does |
|---|---|---|
| roof | `pod` | X02's roof rack: homing missiles, the 8-rocket salvo, the bunker buster |
| roof | `turret` | a rotating twin-barrel turret (180°/s, −8…55°) firing the minigun; it follows your crosshair, idles with a slow sweep; **auto** = it tracks the nearest target by itself and, while you hold FIRE, shoots there (you keep your eyes on the road) |
| hood | `guns` | twin machine guns on the hood (the machine gun fires from the visible barrels; they kick back per shot) |
| rear | `mines` | the **Mine dropper**: a hatch box on the back bumper; hold FIRE = a proximity mine every 0.4 s (X04 mines: arm in 1.5 s, ignore you until you left them, launch whatever drives over them); ALT sets them all off. Picking the Mine dropper in the weapon wheel folds the box out of ANY car's bumper |
| front | `plough` | a 35° steel ram wedge (an extra chassis collider, friction 0.05): cars you hit ride up it, get a launch kick (Δv ≈ 0.34 × closing speed, max 14 m/s) and somersault over your roof; ≥ 18 m/s closing = 0.35× slow-mo for a moment + a director beat; the blade deals D01 damage × 1.8 to them and only × 0.3 of an equivalent crash to your front zone (V05 dents / bumper) |
| front | `spikes` | a spike bar + hub spikes; loose props it meets (cones, bins, benches… ≤ 600 kg) are **skewered** on it and ride the bar for 2 s, then fly off with a twist |
| deck | `turret` | semis only (V03): a second minigun turret on the hitched trailer's roof. It fires together with the roof turret (X01 alternates the muzzles), follows your crosshair / the auto target, and while idle it watches your back. `mount set deck turret` (drawn only while a trailer is hitched) |
| wheels | hubs | hub spikes: touch another car's wheel (≤ 0.6 m) and its tyre bursts (D01 bullet 60 dp, grip × 0.25, a yaw kick): it spins out behind you |
| body | armour | riveted plates on the side windows and doors, a welded windscreen grille, rear-glass slats: +300 kg, damage thresholds × 2, glass ignores hits below 80 dp |

Presets: **interceptor** (hood guns + roof pod), **wasteland** (plough + hub spikes + rear mines + armour),
**artillery** (roof salvo pod + armour), **sentinel** (auto turret + hood guns). The mounted weapons become the car's
weapon list (cycle them with the mouse wheel / [ ] / the WEAPON chip); taking everything off restores the list you had.

Garage: the **Weapons** tab (crosshair icon, "Arms" on phones) edits the garage car's mounts — presets (Bare,
Interceptor, Wasteland, Artillery, Sentinel), hardware per slot, hub spikes / armour / auto-turret toggles — with the
hardware bolted onto the car on the turntable as you pick it.

Controls: Tab ▸ Weapons ▸ Vehicle mounts (pad GOD, phone ☰): a preset, hardware per slot, hub spikes / armour / auto
toggles, "Take everything off". Then X01's buttons: J / left mouse / pad FIRE / phone FIRE fires (hold = auto, the
dropper lays a trail), I / right mouse / ALT = alt (lock, detonate mines), wheel / [ ] / WEAPON chip cycles (the chip
counts your mines out there). Plough, spikes, armour: passive.

Commands:
- `mount` / `mount list` — what the driven vehicle carries + every slot's options and the presets.
- `mount preset interceptor|wasteland|artillery|sentinel` (or just `mount wasteland`) — bolt a preset on (selects its
  headline weapon: carHoming / mineDropper / carSalvo / minigun).
- `mount set roof pod|turret|none` · `mount set hood guns|none` · `mount set rear mines|none` ·
  `mount set front plough|spikes|none` · `mount set hubs on|off` · `mount set armour on|off` · `mount set auto on|off`
  (auto puts a turret on the roof). `mount <slot> <value>` works too.
- `mount set deck turret|none` — the trailer deck turret (`become fleet.semi` or any rig with a trailer first).
- `mount clear` — everything off (the car's previous weapon list comes back).
- `mount stats` — `{vehicle, loadout, weapons, current, frame{scale, roof, hood, rear, front}, turret{yawDeg, pitchDeg,
  target}, plough, instances, draws, stats{dropped, launched, bursts, bolts}}`; also `gca.json().features.mounts`.
- `mount chase [interceptor|wasteland|artillery|sentinel|mixed] [n=3] [def]` — spawn n (≤ 10) **armed chasers**
  ~55 m behind you (default cars: muscle / pickup / SUV / sports; `def` = any fleet id, e.g. `mount chase sentinel 2 bus`).
  They carry the preset's hardware (a 2×4 missile pod on their roof, turrets, hood guns, droppers, ploughs, armour),
  steer at you, back out when stuck, give up beyond 700 m, and fire from their visible hardware: turret / hood-gun
  bursts (1.3 s on, ~1.6 s off, ± 1.6 m aim error, ≤ 110 m), homing volleys from the pod every 5.5–8.5 s (artillery
  = 6 missiles, ≤ 220 m), mines when you are behind them (≤ 45 m). Their plough launches what it rams (you too),
  their hub spikes burst your tyres. Killed, their hardware is torn off as hot debris.
- `mount ai <preset|mixed> [n] [chase]` — arm the n nearest fleet vehicles (≤ 160 m) instead; `chase` = they hunt you.
  `mount ai clear` disarms them all. God menu: Weapons ▸ Vehicle mounts ▸ Armed chasers / Arm the traffic around me /
  Disarm every AI vehicle. API for other features: `ctx.features.mounts.equip(fleetHandle | id, preset | 'none',
  {chase})`, `.chase(preset, n, def?)`, `.armedAi`. `mount stats` → `ai {armed, chasing, list, stats{rounds,
  missiles, mines, launched, bursts, killed}}`.
- Weapon id `mineDropper` (`weapon mineDropper; trigger 3` lays ~8 mines; `trigger alt 0.2` detonates them).
- Events: `mounts.changed {key, loadout}`, `mounts.mineDropped {position}`, `mounts.plough {position, speed}`,
  `mounts.spikes {position}`; a big plough launch announces `bigMoment` (kind `mounts.plough`).

Filmable scenes:
- Plough (the spec scene): `car; teleport highway; mount preset wasteland; fleet spawn sedan x6 ahead 60; gas 6; turbo 3; wait 3; slowmo 0.3; wait 3`.
- Mine trail into pursuers: `car; teleport highway; mount set rear mines; gas 8; wait 1; trigger 4; fleet spawn sedan x4 behind 40 ai cruise speed 30; wait 6` (the cars behind hit the armed trail and go up).
- Sentinel turret on a bus: `become fleet.bus; mount preset sentinel; fleet spawn sedan x3 ahead 40 ai cruise speed 15; trigger 4; wait 4`.
- Armed pursuit: `car; teleport highway; gas 8; mount chase mixed 4; wait 2; camera chase; wait 10` (tracers and
  homing missiles from behind; `mount preset wasteland` first and brake to plough into them).
- Bolt-on reveal (2 s, nice for a cut): `car; mount clear; wait 1; mount preset sentinel; wait 2`.

Aliases: `mounts`, `v08` = `mount`.

### W01 · Forests: the tallest tree, charred blasts

Every pine and round tree outside the city can be found and felled. Lightning goes for the **tallest standing tree**
near its target (`terrain.treesNear`, used by `lightning strike tree`). Every blast that reaches a forest (bolts,
rockets, grenades, car explosions, missiles, nukes) now topples the trees **charred**: charcoal-black at the heart,
singed at the edge, falling away from the blast. Only blasts wider than 16 m vaporize the trees at their centre;
a bolt or a rocket topples every tree it reaches, including the one it hit. Trees knocked over by planes keep their
own colour (autumn trees stay orange). Felled trees stay down until the area is rebuilt.

| Command | Example / what it prints |
|---|---|
| `trees [radius]` | `tallest tree within 150 m: 13.4 m tall · 38 m NE · top at y 212 m · a bolt finds it: lightning strike tree` (radius 5–600 m, default 150; only trees drawn at the current quality count) |

Filmable scene ("Burnt clearing"): drive or fly into a forest, `trees` to confirm one is close, then
`weather storm; lightning strike tree; wait 4` (the struck tree falls blackened and burns). For a whole charred
clearing: `blast huge ahead 80` (or `blast nuke ahead 400` from far away) in a forest, then drive or fly low over
the black fan of fallen trees.

### W01 · Endless world, no coast

What it is: **no world edge.** The world never ends and there is no more "OUT OF MAP" countdown: fly any distance in
any direction. Seas are giant lakes inside endless land. The city beach now looks out over the **Halcyon Sea**
(~28 km across): fly south and its far shore rises out of the haze after ~16–19 km — high sea cliffs (up to ~200 m)
with plateau country behind them. Past ~13 km from the city, other named seas 10–40 km wide appear in every direction
("The Opal Reach", "Willow Sea", "Sea of Gullee"…), joined by straits and separated by isthmuses. Rivers wind along
valley floors (wide near the seas, narrow inland), cut gorges where they cross mountains and split into deltas with
sand bars where they reach a sea. Everything is the same every time for a seed. The city coast, beach, sea wall,
pier, lighthouse, cove + Coastal Bridge and the three islands offshore are exactly where they were.

| Command | Example / what it prints |
|---|---|
| `sea` | `nearest sea: Halcyon Sea (sea.halcyon) · shore 294 m S · ~28 km across · you are over land` (over water: offshore distance, nearest shore direction, depth) |
| `sea list` | the 6 nearest named seas with their teleport id, shore distance + direction and size |
| `teleport sea.<id>` | `teleport sea.halcyon` (far cliffs) · `teleport sea.0_-1` — arrives 500 m above that sea's shore, facing the water |
| `sea cliffs` | crumbling sea-cliff zones within 3 km (cliffiness ≥ 0.6, ≥ 25 m high): height, distance, direction, absolute x z |
| `sea straits` | "the Narrows" within 15 km: isthmus (land neck) or strait (water channel) ≤ 600 m wide, absolute x z |
| `river` | `nearest river: 4.8 km SE (abs 9799 -3557) · 122 m wide · water level 6.4 m · flows E` |

`gca.json().features.terra` = `{ seaDistance, overSea, sea, worldLimit: false }` (seaDistance: metres to the nearest
shore, negative offshore). `gca.json().plane.outOfMap.state` stays `ok` forever, 30 km offshore or 300 km away.
Teleport menu: Tab → Teleport → the named seas around you (+ "Halcyon Sea Shore" on the map, on the far cliffs).

Filmable scene — "Far shore": `rec on; day; weather clear; fly jumbo at 0 2000 agl 300 speed 230 heading s; wait 70`
(open sea, then the far Halcyon cliffs climb over the horizon at ~16 km; no out-of-map warning ever appears).
River run: `river` (note the abs x z), then `fly jet at <x> <z> agl 40 speed 120` and steer along the valley.

### W02 · Weirdness rings

What it is: **the farther from Coastline, the stranger the world, and the direction decides how.** Five distance
rings around the city, at a huge scale (10× bigger since 2026-12-16): **0 realistic** (< 40 km: Lake City, farmland, temperate forest) · **1 dramatic** (40–120 km:
alps, swamp, red desert, savanna, jungle, volcanic lands, arctic tundra) · **2 uncanny** (120–300 km: violet forest,
mirror salt flats, giant mushrooms, crystal fields, floating isles) · **3 fantasy** (300–700 km: titan trees, bone
wastes, candy land, neon titan forest, megastructures, clockwork plains) · **4 absurd** (700 km +, endless: giant's
table, voxel lands, storm realm, neon realm, neon metropolis, upside-down lands). Borders are warped and blended
over kilometres, never walls; each biome region spans tens to hundreds of km. Crossing the Halcyon Sea counts extra:
its far shores (~20 km south / west of the city) are already ring 1 (jungle and savanna to the south, volcanic lands to the south-west, red desert to the
south-east). About 3 % of each ring's land is a biome from the NEXT ring ("weirdness bleed": a lone titan-tree cell
beyond the farmland). The same seed always gives the same map. Each new biome greets you with a title card; crossing
into a new ring adds "ENTERING RING 2 · UNCANNY" and a ring-coloured glow at the screen edges. Every border from
120 km outward carries a broken line of **fractured rock spires** (70–280 m, every ~500 m, glowing ring-coloured
cracks). Shoot them, bomb them or crash into them: the upper segments topple away from the blow as huge tumbling
rocks, a rubble pile and a glowing stump remain (Tab → World → Restore destruction rebuilds them).
Until each biome's own look lands (W03 + B-specs), every biome renders like today's temperate land: the rings
already decide names, places, title cards and the map colours.

Home bearings (0 = north, 90 = east; a biome is most common around its home, its neighbours mix in):

| Ring | Biomes (key · home bearing) |
|---|---|
| 0 realistic | lakecity (the city disc + the Halcyon Sea) · farmland 060 · forest 330 |
| 1 dramatic | alpine 000 · swamp 050 · desert 100 · savanna 145 · jungle 195 · volcanic 250 · arctic 315 |
| 2 uncanny | violet 030 · saltflats 100 · mushrooms 170 · crystals 240 · isles 310 |
| 3 fantasy | titans 000 · bones 060 · candy 120 · neontitan 180 · mega 240 · clockwork 300 |
| 4 absurd | table 030 · voxel 090 · storm 135 · neon 180 · neoncity 192 · upsidedown 270 |

| Command | Example / what it prints |
|---|---|
| `biome` | `biome: Violet forest (B14) · ring 2 uncanny · 72 % (28 % Mushroom forest) · 142 km from the city` |
| `biome list` | all 27: id, icon, name, key, ring, distance and bearing of the nearest site from you |
| `biome go <key\|id> [agl N] [jet\|car\|hero]` | `biome go violet agl 250` · `biome go B23 car` · teleports to the nearest site of that biome (default 400 m up in the Viper fighter, facing outward, deeper into the weirdness; `hero` falls back to on foot until the hero lands) |
| `biome <key>` | one biome: ring, home bearing, nearest site (absolute x z) |
| `ring` | `ring 2 (uncanny) · 146 km from the city · next border 300 km at bearing 041 in 158 km (into ring 3, fantasy) · inner border 120 km at bearing 220 in 24 km` |
| `teleport biome.<key>` | same as `biome go <key>` in whatever you are (Teleport menu → Biomes lists all 27 with ring and distance) |
| `teleport ring.<1-4>` | just past the nearest border of ring 1 (dramatic, 40 km) … 4 (absurd, 700 km), 400 m up, facing outward (Teleport menu → Biomes: "Ring 3 · fantasy") |

`gca.json().features.world` = `{ biome, name, id, ring, mix: { a, b, t, c, u }, distKm, camera: { biome, weight },
lastChange, seam }` (`biome` = the key under you: `farmland`, `violet`…; `mix` = up to three blended biomes with
weights 1 − t − u / t / u; `camera` = the smoothed biome the title cards follow; `seam` = spire counters: shown,
colliders, felled).

Filmable scenes:
- "Across a ring border": `rec on; day; weather clear; teleport ring.2; wait 3` then turn back toward the city and fly
  at full throttle: the violet / crystal ring gives way to the dramatic one in a few km of blend, title card on the way
  (the rings are far apart now: hop between them with `teleport ring.<n>` or `biome go <key>`).
- "The threshold": `day; biome go violet agl 120`, turn back toward the city (heading opposite the arrival) and fly
  low into the line of fractured spires at the 120 km border; fire into them or ram one.
- "Across the Halcyon": `day; weather clear; fly jumbo at 0 2000 agl 300 speed 230 heading s; wait 70` — the far
  shore is already ring 1 (savanna / jungle: "ENTERING RING 1 · DRAMATIC").

### W03-b · Solid nature

What it is: **the countryside is solid and breakable.** Every tree, palm, farmhouse, barn, house, cabin, wind turbine,
boulder and biome thing with a collider (crystals, candy, jelly blocks…) gets a real collider once you are within
~70 m (trunks, boxes, convex hulls; the radius shrinks in dense forests to keep the count down). Bump one slowly and
you stop. Hit it hard (the speed you lose in the hit > 10 m/s × its toughness: pine 1, cabin 2, house 3, turbine 7)
and it breaks by its own mode: pines and palms **topple the way you hit them**, farmhouses and barns **pancake** in a
dust cloud and a burst of planks, wind turbines **fall with their rotor still spinning**, boulders and crystals
**shatter**, candy and voxel blocks **pop**; you keep part of your speed and plough on. Bouncy things (jelly blocks,
B12 / B18 later) throw you back and **wobble**. Fences, bushes and hay bales burst as you sweep through them above
7 m/s (no collider). Hits faster than a thing's ignite speed (trees 55 m/s, barns 30, hay 18) **start a fire**
(D05's spreading fire once it lands; a burning patch until then). Explosions now also flatten houses, topple
turbines, shatter boulders, pop hay and bushes and splinter fences; fire chars instead of felling. Everything stays
broken until Tab → World → Restore destruction. Biome files say it per rule: `collider: 'trunk'|'box'|'hull'`,
`bounce: 0.85`, `ignite: 55`, and `seas: 0.4` scales the far noise seas of a biome (0 = none, 2 ≈ twice).

| Command | Example / what it prints |
|---|---|
| `scatter` | `scatter colliders: 118 live within 70 m · 402 built · 9 hits · 4 broken through · 0 wobbles · 37 things broken in the world` + the thresholds and the fire path |
| `scatter break [r] [kind]` | `scatter break 40` → everything breakable within 40 m of you breaks as if a blast hit it (`impact`, `fire`, `bullet` work too) |
| `scatter char [r]` | `scatter char 80` → every standing tree within 80 m turns into a charred skeleton |
| `scatter colliders on\|off` | turn the scatter colliders off (drive through trees again) / on |

`gca.json().features.world.scatter` = `{ colliders, built, removed, broken, wobbles, radius, hits, brokenThings }`.

Filmable scenes:
- "Plough through the woods": `day; weather clear; biome go forest car; wait 2` then full throttle + turbo into the
  trees: the first ones topple ahead of the car, the car slows with every trunk, fences burst.
- "Wind farm down": fly low over the ridges east of the city (`fly viper agl 120 speed 160 heading e`) and fire a
  missile at a turbine: the tower topples, rotor still turning, and crashes into the hillside.
- "Farm flattening": `scatter break 60` next to a farmstead (or bomb it): the farmhouse and barn pancake in a cloud of
  planks; with D05 the barn burns.

### W03 · Biomes (one file each) and the reality wave

What it is: **every biome is ONE definition file** (`src/terrain/biomes/defs/bNN-<key>.ts`): its height shape,
ground colours, ground style (standard, mirror, grid, voxel, gloss, lava, ice, crystal, ash, veins), snow line,
shores, lakes / rivers, the trees / rocks / props it scatters (and how each one BREAKS: topple, shatter, pop, squash,
burn, melt), fog tint, ambient particles, weather odds, sound mood and explosion style. The same files run in the
terrain workers, so the world is the same for the same seed. Biomes that have not received their own look yet still
render like today's temperate land (the B-specs switch them on one by one).

**Each biome brings its own air.** Its fog tint (and a touch of it on the horizon), view distance (thick jungle air,
crystal-clear salt flats), water colours, weather odds (the next automatic weather is drawn from the biome you are in)
and ambient particles drifting with the wind: golden pollen, spores, falling ash, rising embers, snow, rainbow candy
sprinkles, night-only fireflies, sparks, tumbling leaves, dust (600 / 1,500 / 3,000 by quality). Crossing a border
blends them over a couple of seconds.

**Everything breaks its own way.** Any explosion, rocket, crash, beam or bullet (every `damage.apply`) breaks the
scatter it reaches: trees topple charred, crystals shatter into glinting shards, candy and voxel things pop into
tumbling chips, soft things squash flat, some things burn to charcoal or melt into the ground. Broken things stay
broken until Tab → World → Restore destruction.

**The surprise: the reality wave.** Tab → World → Turn the world into… (or `biome force <key> wave`): a shimmering
curtain of light races outward from you at **2 km/s**. Behind it, terrain, colours, trees and colliders regenerate as
the chosen biome and every old tree / rock / prop the front passes pops. A breath of slow-mo and a flash where you
stand when it starts. "Normal" (`biome force off wave`) sends a wave back the other way.

| Command | Example / what it prints |
|---|---|
| `biome` | where you are + the biome's look: `look: ground crystal · snow line never · 3 scatter rules · models shard, lolly, cube, stone · clusters stoneRing · explosions candy · particles sprinkles` |
| `biome force <key\|off> [wave]` | `biome force testgarden wave` → `the whole world is now Test garden · reality wave racing out at 2.0 km/s (full view in ~3 s)` · `biome force off` back to normal (without `wave` everything regenerates as it streams) |
| `biome models` | biome models built so far: `testgarden.shard · 412 drawn · 3 buckets · 96k tris` (instances drawn now, LOD buckets, triangles) |
| `biome <key>` | one biome: ring, home bearing, nearest site, and its look line |

`biome force testgarden` is the framework's test biome (crystal clusters that shatter, glowing lollipops that pop,
voxel blocks that tumble, rings of standing stones, a sparkling pastel ground). It is never placed in the normal world;
force it to see the framework at work. `gca.json().features.world` adds `forced` (the forced key or null), `wave`
(the front's radius in m while it runs, else null) and `look` (`{ ground, snowLine, explosions, live }` of the biome
under you).

Filmable scene · "Reality wave": `day; weather clear; fly viper at 0 -600 agl 350 heading n; wait 3; biome force testgarden wave; wait 6`
— the curtain races away from the jet across the city's hills, the land behind it turning pastel and sparkling, the
forests popping into crystal clusters and lollipops. Then `biome force off wave; wait 6` rolls it back. For the
destruction beat: `biome force testgarden; teleport at 2000 -2500 agl 40; wait 4; damage blast ahead 60 r 25 power 40`.

### W04 · Giant-scale horizon

What it is: **the world reaches to the horizon, and everything big out there is real.** From a jet at 3 km you see
30–90 km: the land no longer fades into a fog wall at the terrain view distance, it continues as one low-poly
**horizon ring** (same colours, biome tints, snow lines and seas as the near terrain) out to the **horizon
distance**, and the air thickens with distance in the colour of the biome you are in. Seas are part of the ring: from
10 km up you see coastlines and far seas, not a hazy void. Tall things (above ~1 km) always read as silhouettes.

**Giants** stand at real places, seeded (same seed = same giants): fly there and the silhouette sharpens into the low-poly
model, then the full model with colliders (planes crash into canopies, cars bounce off mushroom caps; near giants
catch car and plane shadows). Hit one hard enough (bombs, missiles, a jumbo, `giant fell`) and it **falls through
the structural collapse system (D03)**: the giant is a stack of segments (stump, felling notch, trunk pieces,
crown). Blow out the base and the notch bursts, the whole trunk drops onto its stump and hinges over, 10–20 s for a
mushroom or a 2 km titan, the tip of a tall one breaking the sound barrier (vapour cone + boom), a director side shot,
then it slams down in pieces with a dust wall along its length, a shock ring, slow motion and crushed everything in the
strip, **into a trench it digs as long as its trunk** (W06 scars: real terrain, stays until Restore destruction). Hit it higher up (a missile into the trunk, a jumbo into the crown) and it **breaks there**: the top falls, the
rest keeps standing. The pieces stay where they landed (you can drive along a fallen trunk) and can be blown apart
further. **Giant dominoes:** any giant the falling trunk sweeps through is struck and starts to fall the same way.
Crystal colossi, bone giants and icebergs **shatter** instead. Fallen / shattered giants stay down until Tab → World →
Restore destruction (R doesn't restore them). Titan trees (B16) are the titans biome's own live module (B16 draws,
collides and fells them), but they answer the giant commands too (their id is their key `titan-<i>_<j>`) and **the
dominoes run across both kinds**: a giant whose falling trunk sweeps through a titan tree fells it (if the trunk is at
least ~30 % of the titan's height; a mushroom only dents it), and a falling titan tree strikes every giant in its path,
so a line can run mushroom → titan → titan → neon titan. The other biomes' giant rules live in their biome defs
(`giants: [...]`).

| Giant | Biome (ring) | Height | Breaks |
|---|---|---|---|
| 🌠 Neon titan (glowing crown, cyan veins) | neontitan (3) | 1.4–2.8 km | fell |
| 🍄 Giant mushroom (bouncy cap 0.92, glowing spots; dense: 600 m cells) | mushrooms (2, 120 km+) | 105–400 m | fell |
| 💎 Crystal colossus | crystals (2) | 210–590 m | shatter |
| 💀 Bone giant (skeleton, 2 km long) | bones (3) | 540–1260 m | shatter |
| 🗿 Granite sentinel (rock needle) | alpine (1, 40 km+ north) | 500–1160 m | fell |
| 🧊 Tabular iceberg (on the sea) | arctic (1) | 56–120 m | shatter |
| ⬛ Monolith (glowing seams) | mega (3) | 0.9–2 km | fell |
| 🌳 Titan tree (B16: canopy cities, spiral roads) | titans (3, 300 km+ due north) | 2–4.5 km | fell (B16's 30 s fall) |

View distances (horizon distance = giants' far band + the ring's outer edge):

| Quality | On the ground | At 3 km agl | Cap | Far giants drawn |
|---|---|---|---|---|
| low | 18 km | 36 km | 90 km | 60 (no mid band) |
| medium | 30 km | 60 km | 90 km | 150 |
| high | 60 km | 90 km | 90 km | 300 |

Bands per giant: near ≤ 2.5 km (full model, colliders ≤ 1.5 km), mid ≤ 10 km, far to the horizon; 300 m dithered
cross-fades (no pop). Mid / far giants outside the view are not drawn (per-instance frustum culling, rebuilt as the
camera turns). At night glowing giants add a far glow point (canopy cities, neon crowns, mushrooms, crystals; it rides
the piece that holds it after a fall).

| Command | Example / what it prints |
|---|---|
| `horizon` | the current horizon distance and the ring's last build |
| `horizon <km>` / `horizon auto` | override (2–250 km), e.g. `horizon 60` for far vistas on medium / back to quality × altitude |
| `horizon off` / `horizon on` | the part-3 look (land fades out at the view distance) / back |
| `giants [n]` | the n nearest, titan trees included: `id  🍄 Giant mushroom · mushrooms · 1.4 km NE (42°) · 310 m tall · standing`, `titan-12_-80  🌳 Titan tree Ashmother · titans · 3.1 km N (4°) · 3.4 km tall · canopy city · standing` |
| `giant fell <id \| titan-key \| nearest \| kind> [n\|e\|s\|w\|ne…]` | fells it (default: away from you), e.g. `giant fell nearest e`, `giant fell mushroom`, `giant fell tree e`, `giant fell titan-12_-80 w` (titan trees: B16's fall, its report) |
| `giant go <id \| titan-key \| nearest \| kind> [agl N]` | teleports in front of it, facing it, ~1/3 of its height up |
| `giant info <id \| titan-key>` | one line about it |
| `teleport giant.<id>` | Teleport → Places lists the 8 nearest giants and titan trees as `giant.<id>` / `giant.titan-<i>_<j>` |
| `fly jumbo target giant <id \| titan-key \| nearest \| tree>` | homing crash into it (aims at 60 % of its height) |

Kinds for `<kind>`: titan (titan trees AND neon titans: the nearer one), tree / eldest / canopy (titan trees only), neon,
mushroom, crystal, bone, sentinel, berg, monolith (or a biome key), or a titan tree's name.
`titan …` is an alias of `giant …` (e.g. `titan fell nearest e`); the 4 km titan trees of the far north (B16) have
their own `titans …` commands.
Events: `giantFall { id, kind, position, height, dirX, dirZ }`, `giantImpact { position, length, energy }`.
`gca.json().features.giants` → `{ horizon, on, overrideKm, ring, giants: { sites, near, mid, far, culled, glow, colliders, falling, fallen, drawCalls, tris }, titans: { known, reach, crossDominoes } }` (titans = what B16 knows around + giant ↔ titan domino strikes since boot).
D03 also emits its own `collapse.fall` / `collapse.impact` / `collapse.boom` for giant falls (`collapse` command stats).

Filmable scenes:
- "Mushroom dominoes": `day; weather clear; biome go mushrooms agl 300; wait 3; giants 6; giant fell nearest e; cam director; wait 25`
- "Sonic needle": `day; biome go alpine agl 600; wait 3; giant fell sentinel e; wait 20` (an 800 m rock needle; listen
  for the boom at the tip)
- "Neon timber": `time 22:00; biome go neontitan agl 1200; wait 3; giant fell nearest e; cam director; wait 30`
- "Ninety kilometres": `day; weather clear; horizon 90; fly jumbo at 0 -14000 agl 2500 heading n; wait 20` (granite
  needles of the alps rising out of the haze 40+ km north)
- "Into the cap": `time 17:30; biome go mushrooms agl 400; wait 3; fly jumbo target giant mushroom`
- "Titan timber": `time 17:00; weather clear; biome go titans agl 1500; wait 4; giants 6; giant fell tree e; cam director; wait 35`
  (a 3–4 km titan tree with its canopy city goes over; any titan or giant in its path goes too)
- "Jumbo into the trunk": `time 18:00; biome go titans agl 1200; wait 4; fly jumbo target giant tree` (aims at 60 % of the trunk)

### W05-b · Landmark polish (one-draw skyline, ruin stumps)

What it is: the landmark skyline got cheaper and more readable. **Every landmark silhouette beyond 2.5 km now draws in
two calls total** (one batch for the 2.5–10 km band, one for the far band to the horizon), whatever mix of masts,
arches, pyramids and skulls is in view. **Shattered landmarks leave a ruin stump on the horizon**: a soot-dark broken
base with jagged stubs and a leaning slab, sized to the landmark that stood there, drawn from 600 m out to the horizon
(nearer, the rubble pile shows). For 15 minutes after the blast its **embers glow orange at night**, so a night flight
over a ruined valley shows where you've been.

**Levelled pads.** Cooling towers, temple and neon pyramids, colossal skulls and grain elevators stand on a
**levelled terrain pad** (cut into the hillside, filled on the downhill side, a smooth skirt around it) in every terrain
LOD out to the horizon: no more half-buried pyramids or towers hanging over a slope. Land a plane on a temple's pad.

**Biome structures are landmarks now.** In the violet forest every **Lavender Arch** and **Pillar Garden**, and in the
jungle half the **rope bridges** over the ravines, are the landmark of their 3 km cell: a name ("… Arch", "… Pillars",
"… Crossing"), a discovery beacon and card, a Teleport → Landmarks entry, and a silhouette on the horizon long before
the real structure is built (the arch from 7 km out, its gold keystone eye glowing at night). Break the arch's
keystone (`arch collapse`), topple half the pillar garden (`pillars topple`) or snap a rope bridge (`ropebridge cut`)
and it goes into the ruin log with its smoke column and a stump on the skyline. `landmark fell` on one of them names
the command that brings it down. Normal landmarks keep clear of these sites.

Commands (W05's): `landmark fell nearest` (pick a shattering type: `landmark fell arch`, `landmark fell skull`,
`landmark fell pyramid`), then fly away 1 km+ and look back: the stump stands in the smoke column.

Filmable scene: `time 22; landmark fell skull; wait 3; landmark go skull agl 400` → a dusk/night pass over a burning
ruin stump under its smoke column. Violet: `biome go violet; landmarks` → `landmark go arch agl 250`, then
`arch go; arch collapse` and fly out past 7 km: the arch's stump smokes on the skyline.

### W05 · Landmarks everywhere (the 3 km guarantee)

What it is: **wherever you point the nose, something is waiting on the horizon.** Every 3 × 3 km cell of the world
(absolute cells, the same for a seed) holds **exactly one landmark**, picked by the biome it stands in: near the city
guyed **300 m radio masts** (red aviation light at night), **stone viaducts** spanning a dip or a river, **grain
elevators**, **old windmills**, **observation towers**, **water towers** and **twin cooling towers**; **ski-jump towers**
in the alps, **balanced-rock arches** in the red desert, **temple pyramids** in the jungle and the swamp, **colossal
skulls** (glowing eyes) in the bone wastes, **neon pyramids** in the neon realm, crystal and lantern spires, giant
lollipops in candy land, clock towers, upturned pyramids, storm masts… On the water: **sea stacks, buoy towers and
lighthouses**. Where nothing fits (steep, wet, a highway everywhere), the cell gets its biome's fallback (rock needle,
glyph stele, a 160 m colossus; never the same fallback twice side by side). Cells next to the city / home airport have
none (the city is the landmark), and a wonder / town / farm footprint wins over a landmark. Two landmarks are never
closer than 600 m; neighbouring cells of one biome almost never repeat a type.

Every landmark is ≥ 120 m tall or ≥ 300 m wide and **reads to the horizon** (the giants' far band: one low-poly
silhouette per type, 14–30 km depending on its height), and has a **name** ("Old Kestrel Mast", "Saltglass Arch",
"Marrowjaw Skull"; no repeats within 20 km). Fly into one, bomb it or blow its base: masts, towers, windmills, the
colossus **topple** through the structural collapse (the mast hinges over in a few seconds, the pieces stay), arches,
pyramids, skulls, viaducts and cooling towers **shatter** into debris and a rubble pile. A jumbo at full speed brings
any of them down.

**The ruin log.** The first time you pass within 2 km of a landmark, a **beacon** (a 300 m column of light in its
colour) marks the discovery and a name card shows. Bring one down and it goes into the ruin log: a card with its name
struck through, a **smoke column** over the ruin for 10 minutes (readable from 20 km), and its map pin / Teleport
entry turns into 🔥 (smoking) then 🏚️ with a s̶t̶r̶u̶c̶k̶-̶t̶h̶r̶o̶u̶g̶h̶ name. Ruins stay ruins when you fly 20 km away and come
back; Tab → World → Restore destruction stands them up again.

Controls: no new keys / buttons. Tab (pad: GOD, phone: ☰ GOD) → Teleport → **Landmarks** (the nearest 20 + the ruins),
or tap a pin on the map.

| Command | What it does |
|---|---|
| `landmarks [n]` | the n nearest (default 5): `key  icon name · type · biome · distance bearing · height · standing / ruin` + counts (live, discovered, ruins, smoking) |
| `landmark go <key \| name \| type \| nearest> [agl N] [jet \| car]` | arrive 2 km out facing it, 300 m up (default); `jet` = in a Viper at that spot; `car` = on the ground 500 m+ out. Type words: mast, viaduct, elevator, windmill, tower, stacks, jump, arch, temple, skull, pyramid, spire, needle, stele, colossus, buoy, light… |
| `landmark random [km]` | picks one within km (default 50, at least 4 km away) and starts a **Viper diving at it** (homing, impact in ~12 s) |
| `landmark fell <key \| name \| type \| nearest> [n\|e\|s\|w…]` | blow its base: it topples (default away from you) or shatters; logged as a ruin |
| `landmark info <…>` · `landmark <…>` | one line about it |
| `landmark beacon <…>` | fire its discovery beacon again |
| `landmark ruins` | the ruin log (name, distance, how long ago, smoking or not) |
| `landmark types` | every type id |
| `fly <type> target landmark <key \| name \| type \| nearest> [in s]` · `target landmark …` | homing crash into it (aims at 60 % of its height); a landmark's name works as a target too |

State: `gca.json().features.landmarks = { nearest: [{ key, name, type, dist, state }], discovered, destroyed, smoking,
live, suppressed, lattice: { cells, sites, fallbacks, skipped, ms } }`. Events for other features:
`landmarkDiscovered { key, name, type }`, `landmarkDestroyed { key, name, type, position }`.

Filmable scene · **"Mast topple"**: `day; weather clear; landmark go mast agl 120; wait 3; fly jumbo target landmark
nearest in 12; wait 20` (the jumbo takes the 300 m mast down: it hinges over, the card logs the ruin, smoke rises).
**"Silhouette hunt"**: `day; landmark random 30` (a Viper dives at a random landmark; on the way you pass others, each
discovery fires its beacon).

### W06 · Terrain at real scale

**The land at its true size.** Ring-1 alps (B04, `biome go alpine`) rise 2–5 km over a 600 m plateau with rare 6 km
needle peaks, glacier ice in the hollows above 3 km and snow above 2.2 km; U-shaped valleys hold the rivers, which cut
gorges through the range. The red desert (B05, `biome go desert`) is table land on an orange sand plain: terraced
mesas (45 m strata steps), flat-topped buttes, and canyons up to 1 km deep with 250–700 m floors and banded strata
walls (every river runs at the bottom of its own canyon). Canyons read as dark lines from far away. Standing on a
summit extends the view like flying (the view boost uses the height over the regional ground, not just the agl).

| Command | What it does |
|---|---|
| `relief` | the ground under you: `ground 3,412 m · slope 38° · regional base 1,050 m · nearest arch 4.1 km · canyon depth here 0 m`, plus where the highest summit and the deepest canyon are |
| `teleport relief.summit` | onto the highest peak of the nearest alps (found a few seconds after start; also Teleport → Places → Summit) |
| `teleport relief.canyon` | onto the floor of the deepest canyon near the nearest red desert, facing along it (Places → Deepest canyon) |

**Stone arches.** Natural sandstone arches (200–600 m span, openings 110–320 m high, banded strata, rough blocky
rock) stand across the red desert's canyons, about one per 9 km² of canyon country, each with a name ("Hawk
Window"). They are solid (trimesh colliders within ~1.2 km) and breakable: after **30,000 HP** of damage the keystone
goes and the span collapses in **3 rigid chunks** that slam into the canyon floor (crush damage, dust walls, a shock
ring, slow-mo when you are close); the two legs stay standing. Broken arches stay broken until Restore destruction.
In / near the violet forest `arch …` means its Lavender Arch (B14, same as `lavender …`).

**Cave mouths.** Dark slots 20–40 m wide open at the foot of the canyon walls: the heightfield itself is cut 60 m
into the wall down to the floor level (so the ground and its colliders are real), and a rock roof closes it 13–22 m up
(a fixed collider too). Drive straight in.

**Overhangs.** Sandstone ledges jut 40–120 m out over the canyons from their rims (solid: land on one, drive out to
the tip). Blow one (9,000 HP) and it snaps off at the rim, tips over the edge as one slab, slams into the canyon floor,
and the rim's boulders follow it down.

**Rockfall.** Every steep slope (rock faces of the alps, canyon walls, sea cliffs) is a loose boulder field: an
explosion, a hard crash or a quake within ~80 m lets 10–30 boulders (2–9 m) go. They bounce down the fall line,
smash the trees and cars in their way and throw dust on every bounce, then freeze into static rubble within 20 s
(≤ 60 rolling at once, 4 on low quality; each 128 m cell lets go once per 25 s). **Surprise:** anything screaming
past a rock face low and fast (a jet threading a canyon at 400+ km/h, within ~60 m of the wall, < 140 m up) shakes the
walls loose behind it: a trail of rockfalls chases you down the canyon.

| Command | What it does |
|---|---|
| `arch` / `arch list` (alias `arches`) | the nearest stone arches within 24 km: name, span, height, distance, the canyon's heading, the Great Arch |
| `arch go [n|great]` | onto the canyon floor ~1.3 spans in front of the nearest (n-th / the Great) arch, facing it; prints the heading to fly |
| `arch fly [n|great]` | the same in a Viper, 40 m up, flying at the opening |
| `arch collapse [n]` | the keystone goes (within 9 km): the span falls in 3 pieces |
| `teleport relief.arch` | the Great Arch (the widest within 25 km of the nearest desert; Teleport → Places → Great Arch) |
| `cave` / `cave go [n]` (alias `caves`) | the cave mouths near you (or near the deepest canyon) / onto the floor 45 m in front of one, facing in |
| `ledge` / `ledge go [n]` / `ledge break [n]` (aliases `overhang`, `ledges`) | the rock overhangs near you (or near the deepest canyon) / onto the rim behind one, facing out / snap it off |
| `rockfall` (alias `boulders`) | the nearest steep slope within 500 m lets its boulders go (e.g. after `biome go alpine` or `arch go`) |

Filmable scenes:
- "Under the arch": `day; arch go; fly viper agl 40 speed 220 heading <the heading arch go prints>; wait 8` (or `arch fly`)
- "Arch down": `time 18:30; arch go; wait 2; cam orbit; arch collapse; wait 10`
- "Rockfall": `day; biome go alpine agl 5; wait 3; rockfall; cam director; wait 12`
- "Off the ledge": `time 18:40; ledge go; wait 2; turbo on; gas` (drive off the tip into the canyon), or `ledge go; wait 2; cam orbit; ledge break; wait 8`
- "Sonic rockfall": `day; arch fly; wait 2; power full; wait 12` (stay low: the walls let go behind you; `power full` for more speed)
- "Into the cave": `day; teleport relief.canyon; wait 3; cave go; wait 2; gas; wait 4`
- "Canyon run": `day; teleport relief.canyon; wait 2; fly viper agl 40 speed 220; wait 15`
- "Summit at sunset": `time 18:40; teleport relief.summit; wait 3; cam orbit` (the view reaches the horizon)
- "The range": `day; biome go alpine agl 3000; wait 4; relief`

#### Scars in the ground (Slice C)

What it is: **the ground can be wounded, for real.** Runtime terrain modifiers cut craters, trenches and mounds into
the heightfield itself: the terrain tiles (every LOD, seen from the air) and the physics colliders change, so you can
drive down into a crater or along a trench. Height queries see a new scar at once; the tiles and colliders around it
regenerate in the background (~0.1–0.5 s; the old ground stays drawn until the new one arrives, no holes). Trees in it
topple, rocks and small structures break. Scars stay until Tab → World → Restore destruction (R doesn't heal them);
96 are kept exactly; beyond that the oldest settle into a baked 8 m layer and STAY (a carpet-bombed valley keeps
every crater). The city and the airport keep their own ground (no scars there).

**Felled giants dig their own trench**: just before a falling giant's trunk hits the ground, a trench as long as the
trunk is cut along the fall line, so the trunk comes to rest IN it, with ridges of thrown-up earth along both sides
(the landing toast says how long: `🌳 Neon titan down · 2.4 km · 2.1 km trench`).

| Command | What it does |
|---|---|
| `crater [r=60] [depth=25]` | a real crater (bowl + rim) just ahead of you on the ground, or straight below you when flying, with a blast and dust; e.g. `crater 80 30` |
| `trench [len=400] [r=22] [depth=11]` | a trench from just ahead of you along your heading, e.g. `trench 600 30 15` |
| `mods` / `mods clear` | lists the scars (newest first: kind, size, distance, who cut it) / heals them all |

Fresh scars wear churned dark earth (rock on their steep walls) until they heal.

For other lanes (D04 craters, E01 calderas, E05 slides, E09 moonfall, W01 cliff collapse): `ctx.terrain.addModifier({
kind: 'crater' | 'trench' | 'mound' | 'caldera' | 'flatten' | 'slab', ax, az (ABSOLUTE), r, depth, rim?, dirX?, dirZ?,
len?, level?, glass?, source? })` — caldera = flat floor to 0.7 r + steep walls + broad rim; flatten = eases the ground
to `level` (default: the ground at the centre) inside 0.8 r; slab = a cliff wedge removed along `dir` (the edge
retreats; add a mound below for the debris). `clearModifiers()`, `modifiers()`. `gca.json().features.terra.scars` =
how many there are.

Filmable scenes:
- "Drive into the crater": `day; crater 70 28; wait 2; gas 4` (car on the ground: the crater opens just ahead)
- "Giant trench": `day; biome go mushrooms agl 300; wait 3; giant fell nearest e; cam director; wait 20; mods`
- "Scarred valley": `day; fly jumbo at 0 3000 agl 300; crater 120 40; wait 2; trench 800 35 18; wait 3`

### W07 · Biome skies & perpetual night

What it is: **some lands bring their own sky, regardless of the clock.** The **Neon Realm** (B23, ring 4 due south,
and the whole neon sector: the neon titan forest B26 on the way in, the neon metropolis B27 beside it) is eternal
night: ink-violet sky, a hot-pink horizon band, a huge **striped synthwave sun** sitting on the southern horizon (it
rises out of the haze as you cross in and throbs with the realm beat), a **ringed magenta planet** high in the NNE,
square stars, a dim violet key light, district-coloured horizon / fog / clouds / rain, and every window, streetlight
and neon edge below switches on. The world clock still says 12:00. The **Storm Realm** (B25) is a slate-black sky
with rain, wind, dark anvil clouds on the horizon and lightning **3.5× as often** as a world storm. The **Volcanic
Lands** (B09) burn under a red ash sky: swollen dim red sun, an ash deck lit orange from below, falling ash. The
**arctic tundra** (B08) keeps a low golden sun all day and gets **aurora curtains** every clear night. Fly back out
and the true time of day returns through a dusk. Above 1 km the sky reads the land around you (R = 1.5 × altitude),
so it turns before you reach a border far below. A teleport into a realm is a hard cut (the storm realm strikes on
frame one). Precedence: **forced sky > event skies / biome skies > world weather**. One sun light, one hemisphere
light, no new lights, no shader recompiles: everything is a palette blend. Reset (R) changes nothing.

`env.weather` is now the weather you SEE where you are (biome floors / ceilings applied: grip, wipers, rain sound
follow it); the world clock and world weather keep running underneath (`time`, `weather` still set them).

| Command | Example / what it prints |
|---|---|
| `biomesky` / `biomesky status` | `{"dominant":"neon","weights":{"neon":1},"total":1,"night":1,"clockHours":12,"stormEffective":0.15,"lightningRate":1,"force":"auto","pushed":0}` |
| `biomesky force <preset>` | `biomesky force neon` · `storm` · `volcanic` · `aurora` (any registered preset, anywhere; ~3 s crossfade) |
| `biomesky force auto` / `off` | back to biome skies / world sky only (no biome skies at all) |
| `biomesky push <preset> [weight 0..1] [fadeS]` | `biomesky push volcanic 1 3` → red ash sky in ~3 s (like an eruption would) |
| `biomesky release <preset\|all> [fadeS]` | `biomesky release volcanic 4` → back to the world palette |
| `biomesky list` | registered presets (mode, label) and which biome uses which sky |
| `biomesky border [preset]` | the start point 3 km outside the nearest realm of that sky (absolute x z, heading in) |
| `biomesky go [preset] [wraith\|viper\|hammerhead]` | a jet 3 km outside that realm's border, 300 m up, 250 m/s, heading in |
| `biomesky demo [preset]` | same, at world noon first (the Codex TRY IT) |
| `teleport sky.neon-border` | also `sky.storm-border`, `sky.volcanic-border`, `sky.aurora-border` (Teleport → Biomes, arrive 300 m up at 250 m/s facing in) |

God menu: Tab / pad GOD / phone ☰ → **Time & Weather → Sky**: Auto (biome skies) · World only · Neon night ·
Storm sky · Ash sky · Aurora night (+ presets other features register), and **Fly into eternal night** (the demo).
`gca.json().features.sky` = `{ dominant, weights, night, stormEffective, force }`.
Event `skyOverride {dominant, previous, label, source}` when the dominant sky changes (crosses 0.5).

For other features (code): `registerSkyPreset({ id, mode: 'replace'|'tint', colors, numbers, light, weatherFloor,
features: { retroSun, ringedPlanet, ash, aurora, anvils }, … })` (src/world/env/skyOverride.ts),
`ctx.env.pushSkyOverride(id, weight, fadeS) → handle`, `releaseSkyOverride(handle, fadeS)`, `hasSkyPreset(id)`,
`env.sky {dominant, weights, total}`, `env.addFlash(peak, decayS, color)`, `env.stormEffective`, `env.worldWeather`.

Filmable scene (day to eternal night in one take):
```
biomesky demo neon; wait 20
```
or by hand: `day; teleport sky.neon-border; wait 20` (in whatever you are). Storm cut: `day; biomesky force storm;
wait 6` (rain, black sky, anvils, lightning within seconds), then `biomesky force auto`.

### X01 · Weapons (fire, cycle, the wheel)

Whatever you control has a loadout: the car, the plane you fly, you on foot (later: trucks, jets, helis, ships, the
hero). A crosshair sits where the shots converge, a weapon chip shows the current weapon (bottom-right; on a phone it
is the WEAPON chip beside FIRE). Every weapon is available from the first second, ammo is infinite (magazines and
reloads are rhythm only). Hits go through the destruction core, so whatever can break, breaks: parked cars fly,
people get knocked over, towers topple, sky planes lose wings and engines.

Weapon ids: `mg` (machine gun, tracers) · `rocket` · `minigun` · `homing` (seeker missiles, lock with ALT) ·
`grenadeLauncher` (bounces once, then goes off) · `stickyBomb` (sticks to anything, ALT = detonate all) · `laser`
(continuous heat beam: cuts, scorches, leaves the ground burning) · `bomb` (dropped from under you, vehicles only).
Every explosive hit is an F01 cinematic blast: `rocket` / `grenadeLauncher` / `stickyBomb` = medium (shader fireball,
5 m), `homing` / `bomb` = medium with a bigger 8.5 m fireball and a harder push; the shake and boom arrive at the
speed of sound (fire a bomb from altitude and hear it a beat later).

| Command | Effect |
|---|---|
| `weapon list` · `weapon rocket` · `weapon next` | the loadout of what you control · pick a weapon (returns its name + magazine) |
| `trigger 2` · `trigger tap` · `trigger tap 3` | hold FIRE 2 s · one shot · three shots |
| `trigger alt 1.5` | hold ALT: zoom, lock-on (`homing`), detonate (`stickyBomb`) |
| `trigger both 1.4` | FIRE + ALT held together for 1 s = **everything at once**: every weapon of the loadout fires one salvo |
| `aim nearest car` · `aim nearest plane` · `aim nearest building` | every mount points at that target (prefers what is ahead) until `aim off` |
| `aim #3` · `aim #3 engine2` · `aim X Y Z` · `aim X Z` · `aim off` | a sky plane by id (see `traffic`) · one part of it (engine1…4, wingL3, fin, fuselageCenter…; jet cannons lead it) · an absolute point · the ground there · back to the player's aim |
| `loadout car mg,rocket,homing` · `loadout car` | set / show the weapons of a host (`car`, `plane`, `foot`, `jet`, `heli`, `ship`, `hero`, `truck`) |

`gca.json().features.weapons` = `{ host, current, live, ammo, mag, reloading, overheated, lock, aim, loadout, shots, hits }`.

Keys (after a click on the game): left mouse or J fire · right mouse or I alt · mouse wheel or [ ] cycle · hold Z
for the weapon wheel (point at a sector, release; Esc cancels; the world slows to 30 % while it is open, except in
agent mode). Alt + mouse wheel still zooms the camera.

Touch: a one-shot kill of something ten times bigger than the blast (one rocket bringing down an airliner) drops into
a 1.2 s slow-motion "overkill" moment.

Scene "drive-by rocket": `car; weather clear; weapon rocket; gas 3; wait 1.5; aim nearest car; trigger tap; wait 0.6; slowmo 0.3 2; trigger tap 2; wait 3; aim off; weapon mg; trigger 2`.

Scene "airliner duel": `traffic` (pick a plane id N), then `fly jumbo at X Z agl 1500 heading H` close behind it,
`weapon mg; aim #N; trigger 4; wait 4; weapon homing; trigger tap 2` (MG tracers walk across the airliner, parts
break off, then two seekers finish it).

### X02 · Car missiles (any car is a missile truck)

Three launchers for every car and truck, in the weapon wheel next to X01's guns. Picking one unfolds a **four-tube
rack out of the roof** (it swings up out of the car, overshoots, clacks into place at 12°); it folds away 2 s after
you switch to something that is not a launcher. X01's `rocket` / `homing` also raise it and leave its tubes. Every
launch kicks the car's nose up, flashes and smokes out of the tube and the backblast.

- **Homing** `carHoming`: 4 ready, each tube reloads on its own in 1.5 s. Hold ALT: a **red box** slides onto the
  car / truck / building / plane / ship nearest the crosshair (25° cone; 1.5 km on the ground, 4 km for planes and
  ships), beeps faster as it fills, goes **solid red = LOCKED**; the box **flashes white** while a missile flies at it;
  off screen an arrow on the edge points at it. Line of sight blocked 0.5 s drops a lock in progress. Fire: 40 →
  320 m/s in 0.4 s, arcs over the traffic, proximity fuse 4 m, a big blast (sky planes lose the part it hits).
  Unlocked: it flies straight and seeks (35°). Building locks fly at the wall you see. Phone: a dashed box sits on the
  best candidate, a tap locks it.
- **Rear launch**: hold **B** (look back) and fire Homing: the missile leaves the rack forward, loops 25 m over the
  car in a 0.8 s half loop and dives onto whatever chases you (the look-back camera watches it all).
- **Salvo** `carSalvo`: one press ripples **8 rockets in 1.2 s** from alternating tubes: a carpet that **marches away
  from the car** in four pairs zigzagging across the road, all inside a 30 × 40 m ellipse around the crosshair
  (nothing within 800 m: the road ahead, further at speed); four fireballs, every rocket hits. Cars in it are thrown UP
  and flip; traffic panics. **After dark the rockets burn coral, mint and butter** (fireworks fired flat). 6 s reload.
- **Bunker Buster** `bunkerBuster`: hold ALT = a **red target disc + light pillar** on the ground or on a roof (aim at a
  wall: it climbs onto that building's roof), FIRE: one 4.2 m missile climbs steeply to 120 m over the mark, cruises
  at 180 m/s, **hangs and tips over**, dives at 260 m/s, goes **6 m through the roof** and blows a 45 m blast inside
  (D01 radius 45: floors blow out, towers come down). An automatic **MISSILE CAM** rides the dive (C skips it).
- **Cook-off** (surprise): blow your car up (X) with the rack raised: its four missiles leave in every direction and
  go looking for something to hit.

| Command | Effect |
|---|---|
| `weapon carHoming` · `weapon carSalvo` · `weapon bunkerBuster` | pick a launcher (the rack unfolds; `trigger tap` before it is up snaps it up) |
| `aim nearest truck` · `aim nearest car` · `aim nearest building` | point the launchers at it (X01) |
| `trigger alt 1` | Homing: lock what you aim at (box solid red after 0.8 s) · Bunker Buster: put the mark down |
| `trigger tap` | Homing: one missile (`trigger tap 4` = the whole rack) · Salvo: the full 8-rocket ripple · Buster: launch |
| `rearlaunch` | Homing locks the nearest thing within 1.5 km BEHIND your car and fires one missile backward (the loop) |
| `bustercam on` · `bustercam off` | the automatic MISSILE CAM on the buster's dive |
| `carmissiles setup` (aliases `cm`, `missiletruck`) | the Codex demo: 90 km/h, Homing up, three tanker rigs ahead (do `car; teleport highway; wait 3` first) |
| `carmissiles info` | rack (deploy, roof), ammo, the mark, logs of the last salvo / buster / rear launch |

`gca.json().features.carmissiles` = `{ rack, current, ammo, inFlight, mark, lockInFlight, busterCam, salvo { fired,
hits, inside40, maxOff, speedKmh }, buster { launched, roof, roofY, impactY, depth, d01Radius, hit }, rear { launched,
target, hit, hitDist }, cookOffs }` (the logs: salvo impacts inside a 40 m ellipse, how deep the buster went under the
roof, whether the rear launch hit). `gca.json().features.weapons.lock.locked` is true once the box is solid.

Scene "tanker convoy": `car; teleport highway; wait 3; carmissiles setup; gas 8; wait 1.5; aim nearest truck;
trigger alt 1; wait 1.1; trigger tap; wait 0.4; slowmo 0.35 2; wait 2; aim off`.

Scene "salvo into a jam": `car; teleport highway; wait 3; jam; gas 6; weapon carSalvo; wait 2; aim nearest car;
trigger tap; slowmo 0.4 2` (night version: `night` first, the rockets burn coloured).

Scene "downtown bunker buster" (proven path: the city towers are D01 buildings): `car; teleport downtown; wait 3;
weapon bunkerBuster; aim nearest building; trigger alt 1; wait 1.2; trigger tap; wait 9` (the missile cam rides the
dive; `bustercam off` to film it from the car instead).

Scene "rear launch": `car; teleport highway; wait 3; gas 6; wait 2; rearlaunch; wait 4` (spawn something behind
first, e.g. `truck convoy` and drive past it, or let traffic follow you).

### X03 · Guns (twin hood guns, minigun, ricochets, breaches)

Guns you can hold down forever. In a car, **two machine guns pop out of the hood** the moment you fire (or aim with
ALT), track the crosshair and chatter in alternation (brass bounces off the hood and stays behind on the road); they
fold away a few seconds after the last shot. On foot, the **minigun** whirs up for half a
second, then pours 40 rounds a second (every round a tracer after dark: a river of orange light; you walk at 60 %
while it fires). Barrels glow orange as they heat up; an overheated gun stays locked until the glow fades.

Every round finds what it hits and goes through the destruction core (`damage.apply({kind:'bullet', collider})`):
sparks on metal, dust and chips on stone, glittering shards from glass and from facade windows (each window bursts
once, then shows a crack star), tiny splashes on water, people knocked over as ragdolls (no blood), bullet holes that
stay in walls and roads for 30 s. Rounds that hit metal or stone at a grazing angle (< 20°) **ricochet** with a whine
and a spark streak; 30 % of them fly on and hit something else. **3 s of fire on one spot of a wall punches a breach**
(chunks fly, dust, a crunch): a minigun cuts a hole clean through. Hold fire on a fuel tanker and it leaks, burns and
goes up (V05).

| id | on | rate | damage / push | spread | range | overheats after | notes |
|---|---|---|---|---|---|---|---|
| `twinMg` | car, truck | 2 × 12 /s (alternating) | 8 / 700 | 0.5° | 900 m | 8 s | hood pair, 4° nudge toward the target nearest the aim; ALT = 1.6× zoom |
| `mg` | everything | 12 /s | 8 / 600 | 0.6° | 900 m | 8 s | on a car it fires from the hood pair, on foot a light MG |
| `minigun` | foot, hero, heli, plane, ship | 40 /s (0.5 s spin-up) | 6 / 500 | 1.2° | 800 m | 12 s | ALT = spin up without firing (next burst starts at full rate) |
| `heliGun` | heli, AI, turrets | 15 /s | 20 / 2500 | 0.4° | 1500 m | 10 s | heavy rounds |
| `cannon20/25/30` | jets (P03) | 50 / 33 / 20 /s | 6 / 9 / 16 | 0.25° | 2000 m | 6 s | ballistic rounds; impacts, flashes and holes are the guns' |

Spread comes from a seeded sequence per weapon: the same burst lands the same way twice (`guns seed` restarts it).

| Command | Effect |
|---|---|
| `weapon twinMg` · `weapon minigun` · `weapon mg` | pick a gun (the car starts on the twin hood guns, on foot on the minigun) |
| `trigger 6` · `trigger alt 0.6` then `trigger 4` | hold fire 6 s · spin the minigun up first, then pour |
| `aim nearest car` · `aim nearest building` · `aim X Y Z` | point the guns (the hood pair visibly turns) |
| `guns setup` · `guns setup foot night` | TRY IT: you on foot on a rooftop over a road, a fuel tanker below, the minigun in your hands (night = after dark) |
| `guns setup car` | in a car, twin hood guns aimed at the nearest building (then `trigger 4`) |
| `guns setup ricochet` | the hood guns at the road 35 m ahead: grazing rounds skip off with sparks and whines |
| `guns info` | the logs: rounds, hits by material, ricochets (+ carried on), breaches, windows burst, glass (D06 vs fallback shards), people hit, brass, holes, heat, spin, the last `damage.apply` (kind + collider handle) |
| `guns clear` · `guns seed` | remove brass + holes · restart the spread sequences |

`gca.json().features.guns` = the `guns info` object. Events: `weaponHit {kind:'ricochet'}` (the whine), `guns.breach`
`{position, weapon}`.

Scene "minigun night" (~15 s): `guns setup foot night; wait 3; trigger alt 0.6; wait 0.6; aim nearest building;
trigger 8; wait 8; aim nearest car; trigger 5` (tracer river into a facade, windows bursting floor after floor, brass
raining on the roof, then the tanker).

Scene "hood guns" (~8 s): `guns setup car; wait 1.5; trigger 4; wait 4; guns setup ricochet; trigger 3` (the pair
pops out of the hood, sweeps the wall, then sparks skip along the road).

### X04 · Bombs & explosives (stick it, place it, throw it, drop it, press one button)

Four charges in the weapon wheel (every controllable: car, truck, ship, plane, jet, heli, on foot, hero) plus the
grenade launcher and explosive barrels. Hold FIRE to throw farther (0–1 s → 60–100 %): a **dotted arc** shows where it
will land. Placeable charges show a **pulsing ghost** where FIRE puts them. ALT (I / right mouse / pad ALT / phone BOOM)
**detonates** that kind in placement order (none of that kind live → every charge). The WEAPON chip counts them
("C4 3/10").

- **Sticky bombs** `stickyBomb` (8 live, r 8): thrown (24 m/s arc, pitched 12° up from the camera aim). They **thunk
  onto whatever they hit** and ride it: a moving car, a bus, a bridge pillar, a cow, a person (who runs off screaming
  with it while the crowd scatters; it stays on them through the flight and the get-up, see C03), a low airliner's belly
  (it re-attaches to the nearest piece when that plane breaks up, else it falls). In a car, look sideways: it leaves
  the **side window** at the car's speed + 12 m/s sideways + 4 m/s up (look ahead / back: over the roof to the
  crosshair). From planes / helis everything is **dropped** with your speed.
- **C4** `c4` (10 live, r 10, part damage 300 on a plane): FIRE places it on the surface under the crosshair within
  4 m, **under the car** when driving, dropped out of the belly when flying, thrown when nothing is in reach.
  ALT: they go off **0.08 s apart, in the order you placed them** (game time: slow-mo slows the ripple).
- **Timed bombs** `timedBomb` (6 live, r 14, the big one): throw or place; a **5 s fuse that beeps faster and faster**
  (1 → 8 Hz, the LED blinks with it); still in the air at 5 s = an air burst. ALT sets them off early.
- **Mines** `mine` (20 live, r 7): dropped **behind the car**, placed within reach / at your feet on foot. They
  **arm with a click after 1.5 s** (amber → green LED), then anything moving over them (car, truck, traffic, person,
  animal, debris, wreck piece) makes them **pop up and blow**, throwing it UP (your car leaves the road at > 8 m/s).
  A mine dropped under / beside you waits until you have left it.
- **Grenade launcher** `grenadeLauncher`: 40 m/s lofted grenades (1.5 a second, 6 a magazine) that bounce once and go
  off on the next touch or after 2.5 s. Its ALT sets off **every** live charge.
- **Explosive barrels** (spawnables `explosives.barrel`, `explosives.barrelStack` 8, `explosives.barrelPyramid` 30:
  4×4 + 3×3 + 2×2 + 1; 64 live, 32 on low): real 80 kg drums. **3 bullet hits** (the first one starts a **leak**: a jet
  of flame from the hole shoves the barrel around for 2 s, then it blows), a **12 m/s knock** (ram it, drop it), **2 s
  in a barrel fire** (every barrel leaves a burning puddle) or any blast sets one off; the chain runs through D01 into
  its neighbours. **ROCKET BARRELS** (the surprise): 20 % of shot / burning barrels blow their lid instead, turn their
  closed bottom to the sky and fly on a jet of flame, spinning, up to ~60 m, and go off where they land: often in the
  next stack. Fireballs are batched (≤ 8 per 0.25 s, 4 on low); every barrel still does its damage.
- **Barrels in the G06 world editor**: a barrel, stack or pyramid is one rigid group. BUILD freezes it exactly where
  it stands (fuses held: a barrel you set off in BUILD goes up after PLAY); move / rotate (tilt too) / scale
  (×0.1–10) edits apply live (no respawn) and the editor's box hugs the real drums. Drums stay round: a stack's
  wider axis spreads it out. **Scaled drums blow to scale**: a ×6 barrel (5.4 m tall) goes off like a fuel depot (36 m
  blast, the biggest fireball tier, a 6 m burning pool, a 3.6 m lid spinning away), a ×0.1 one pops. R in an editor take keeps the layout's
  barrels, mines and C4.
- **CHAIN CAM**: detonating **5 or more charges at once** drops the game to 0.3× and the camera **cuts from charge to
  charge as each one fires**, then holds wide on the whole line (C skips it; `chaincam off`).

| Command | Effect |
|---|---|
| `weapon stickyBomb` · `weapon c4` · `weapon timedBomb` · `weapon mine` · `weapon grenadeLauncher` | pick one (X01) |
| `trigger tap` · `trigger 0.6` | throw / place one at full power · hold FIRE 0.6 s then release (a shorter throw) |
| `trigger alt 0.2` | ALT = detonate (same as the `detonate` command for that kind) |
| `place c4 6` | 6 charges: around the base of the building / structure / tree under the crosshair, else along the aim line 6 m out (≤ 8 m apart) |
| `place c4 6 line` · `place c4 4 base` · `place sticky 3 here` · `place mine 16 field` | force the layout: aim line · structure base · ring around you · a minefield ahead |
| `detonate` · `detonate c4` · `detonate mine` | set them off in placement order (0.08 s apart; 5+ = CHAIN CAM) |
| `charges` · `charges clear` | live charges (kind, what each rides, its offset in that body's frame, armed, fuse, the last ripple's blast times) · remove all |
| `barrels pyramid` · `barrels stack` · `barrels one 5` | barrels at the crosshair (≤ 120 m, else 25 m ahead) |
| `barrels boom` · `barrels clear` · `barrels info` | set off the one nearest the crosshair · remove all · stats (blasts, rockets, leaks, fx per 0.25 s) |
| `spawn explosives.barrelPyramid` · `spawn explosives.mine x20` · `spawn explosives.barrel x12 sky` | G04 spawns (sky barrels go off where they land) |
| `put explosives.barrel ahead 25 scale 6` · `put explosives.barrelPyramid ahead 18 pitch 20` · `play` | G06 editor: a giant barrel / a tilted pyramid in the layout (frozen in BUILD), then PLAY |
| `chaincam on` · `chaincam off` | the automatic CHAIN CAM |
| `explosives setup` (alias `x04`) | the Codex demo: a 30-barrel pyramid 24 m ahead, 3 C4 at its foot, C4 in hand |
| `explosives info` | everything above as JSON (also `gca.json().features.explosives`) |

`gca.json().features.explosives` = `{ charges { live, by { stickyBomb, c4, timedBomb, mine }, charges [ { kind, on,
offset, armed?, fuse? } ], lastRipple [s since the ripple started, per blast], mineLaunchVy }, barrels { live, cap,
leaking, flying, waiting, frozen, editor, blasts, rockets, leaks, fx, fxMax250, chainLen }, chainCam { on, active }, last, current }`.
`lastRipple` logs the C4 timing (6 charges → `[0, 0.083, 0.167, …]`), `mineLaunchVy` the highest vertical speed of your
car within 0.5 s of a mine going off next to it, `fxMax250` the most barrel fireballs shown in any 0.25 s.

Scene "barrel pyramid" (proven path: spawned on the road ahead, no streaming needed): `car; wait 1; explosives setup;
wait 1; weapon grenadeLauncher; trigger tap; wait 5` — the pyramid goes up in a 3–4 s chain, rocket barrels arc into
the street. Or with the C4: `car; wait 1; explosives setup; wait 1; detonate; wait 5`.

Scene "C4 ripple + CHAIN CAM": `car; teleport downtown; wait 3; place c4 6 line; gas 4; wait 2.5; brake; wait 1;
detonate; wait 4` (6 blasts 0.08 s apart, the camera cuts along them in 0.3× slow-mo).

Scene "bridge drop": `car; teleport highway; place c4 6; gas 4; wait 3; detonate` (on a D03 bridge: `spawn
collapse.bridge` ahead first, aim at a pier, `place c4 6 base`).

Scene "minefield": `car; wait 1; place mine 16 field; wait 2; gas 6; wait 4` (cars and you go up one after another).

Scene "sticky on a moving car": `car; wait 1; spawn fleet.random ahead 20; wait 1; weapon stickyBomb; aim nearest car;
trigger tap; wait 2; detonate`.

Scene "giant barrel" (G06 editor, untested): `car; wait 1; put explosives.barrel ahead 25 scale 6; play; wait 2;
barrels boom; wait 6`: a 5.4 m drum glows, then goes off with the huge fireball tier and throws the car.

### X05 · Airstrikes (laser designator, cruise missiles, artillery, carpet bombing, the Sky Lance)

Point at something and call down the sky. The **laser designator** (a weapon: wheel → Tools → 🔴) paints a red dot that
dances on whatever it touches (3 km); pick a strike type and confirm. Four strikes, each with its own cinematic camera
(**STRIKE CAM**, default on; offered to the director first when it is on) and **⚠ DANGER CLOSE** (red edge flash + buzz)
when the mark is within 60 m of you: the strike still comes and the last cut is your own car flying.

| strike | what arrives | timing (from the call) |
|---|---|---|
| 🚀 **cruise** | 3 missiles (count 1–6) launched 6 km out (`far` = 15 km) on the bearing with the lowest ground, 270 m/s, hugging the terrain at 50 m (15 m over water), pop-up to 300 m 2 km out, then a dive; aims scattered within 25 m; r 20 blasts | first impact ≈ 25 s (far ≈ 58 s), then every 1.5 s |
| 💥 **artillery** | a ranging round (white smoke, "Splash, over"), then 24 shells (8–60) walking 400 m (100–3,000) along the heading, ± 10 m | ranging ≈ 3.4 s, first shell ≈ 6.4 s, then every 0.5 s (≈ 18 s in all) |
| ✈ **carpet** | P06's Stormcrow B-12 bomber (+ two Viper escorts) lays a string of bombs walking 1.2 km (300–2,500) from the point along the heading (see P06 · Bomber runs; the old three-Hammerhead flight only flies when the bomber feature is off) | first impact ≈ 35 s |
| ☄ **lance** | the Sky Lance: a glowing white line drawn from the top of the sky to the mark in 4 s (scream, sonic crack 0.3 s before), it punches in (≤ 30 m, to the bottom of a building), the ground HEAVES into a 120 m dome that lifts everything on it, then bursts: blast r 60, D04 crater r 45. On a summit the top shears off into a landslide; on water a bulge of sea bursts into a spray column. One per 20 s | descent 4 s, heave 0.4 s, blast at 4.4 s |

Cruise missiles are real targets: lock them (heat 0.8) and shoot them down (any blast near one, or 3 rounds of gunfire
through it). Ships are fair game (map ship card: cruise missiles chase its predicted position, the lance leads it,
artillery walks stern to bow). Munitions already in the air keep coming through Reset (R); R hands the camera back.

**Controls.** PC: weapon wheel (hold Z) → 🔴 Laser designator · hold I / right mouse = laser · [ ] = strike type (on the
chip) · J / left mouse = call it on the dot (artillery / carpet: hold and drag the view for the line's heading, release =
call). Pad: WHEEL hold → designator, ALT hold = laser, WHEEL tap = type, FIRE = call. Phone: WEAPON chip long-press →
designator, hold MARK = laser, tap the chip = type, FIRE = call. Also: god menu Chaos → **Airstrikes** (each type where
you look / on the map, equip the designator, STRIKE CAM toggle, Cease fire), Spawn → Airstrikes, the map (a spot or
a ship card: 🚀 Cruise missiles here · 🎯 Artillery here · ✈ Carpet bomb here · ☄ Sky Lance here; a drawn line:
🎯 Artillery · n · ✈ Carpet bomb this line). The 🎥 STRIKE CAM chip in the top bar toggles the camera.

| command | what it does |
|---|---|
| `strike cruise here` · `strike cruise stadium count 5 far` | cruise missiles on the laser dot / the crosshair (3 km), a place, `x z` (ABSOLUTE), `me`, `nearest building` |
| `strike artillery here heading 90 length 600 count 30` | a barrage from the point along the heading (default: your camera's) |
| `strike artillery tome length 400` · `strike carpet tome` | the walk starts `length` m out where you look and comes toward you (DANGER CLOSE) |
| `strike artillery line 0 -300 600 -300` · `strike carpet line 0 -200 0 -1400` | down an ABSOLUTE line (carpet: first → last point) |
| `strike carpet downtown heading 0 length 1500` | the jets lay the line from the point along the heading |
| `strike lance here` · `strike lance nearest building` · `strike lance me` | the Sky Lance (a roof: it stops at the building's bottom; `me` = DANGER CLOSE) |
| `strike cancel` · `strike` · `strike log` | stop what is still to come · status · the logs (cruise impact distances + min AGL en route, artillery impacts along the line, lance depth / lifted bodies / crater, carpet impacts) |
| `strikecam on\|off` · `laser on\|off` | the strike camera · the visible designator beam + dot at the crosshair (`strike … here` aims at it) |
| `weapon designator` · `map act cruise 1200 -800` · `map act lance 1200 -800` · `map act carpetline line 0 -200 0 -1400` | equip it · the map buttons (same path) |

`gca.json().features.airstrikes` = `{ type, laser, dot, aiming, barrages, shellsLeft, nextS, cruise: { strikes, inFlight, next },
lance: { falling, phase, readyIn }, carpet: { runs, bombsLeft }, cam: { on, filming }, called, shells, missiles, bombs, lances }`.

**Filmable scenes.**
- *Sky Lance on the stadium*: `sunset; car; teleport stadium; wait 2; laser on; strike lance stadium; wait 8` — the line
  falls out of the sky, the pitch bulges into a dome with glowing cracks, cars on it rise, then the burst and the crater
  (STRIKE CAM films it from 300 m, looking up the streak). Downtown instead: `teleport downtown; strike lance nearest building`.
- *Cruise missiles*: `day; car; teleport downtown; wait 1; laser on; strike cruise here; wait 30` — the seeker feed rides
  the first missile over the terrain, cuts to the target a second out, three impacts 1.5 s apart.
- *Danger close*: `car; teleport downtown; wait 1; strike artillery tome length 400; wait 16` — the walk starts 400 m out
  where you look and comes down the street toward your car, ⚠ DANGER CLOSE, the last cut is your car flying.

### X06 · Doomsday weapons (nuke upgraded, Sunbreaker, nuke bomb, orbital laser, black hole, gravity, freeze, tornado)

Weapons that end neighbourhoods. **Every nuke** (the Doomsday Silo, `nuke …` commands, map nukes, the jets' nuke bomb,
the handheld Sunbreaker) is a staged blast on GAME time (slow-mo stretches every stage): a white-out and a sky flash
(day and night), the fireball, a ground **shock ring** racing out at 420 → 340 m/s flattening forests and flipping cars,
a **mushroom cloud** that climbs to 6 km over 40 s and stays on the horizon for 5 minutes, an **EMP** (streetlights die,
your engine stalls, a plane's cockpit glass goes dark, the screen fills with static for 20 s) and a **ring of fires**
lit as the front passes 1 km out. Sky planes within 1.8 km break up as the front reaches them.

| weapon | what it does | timing |
|---|---|---|
| ☢ **nuke** (silo, map, `doomsday nuke`, jets' nuke bomb) | fireball 240 m, ground 700 m (everything inside 400 m destroyed), shock ring to 3.5 km, mushroom to 6 km, EMP 3 km / 20 s, 12 fires on a 1 km ring | flash 0 s · EMP 0.05 s · mushroom from 0.35 s, top at ≈ 40 s, gone after 5 min · fires ≈ 3 s |
| ☀ **sunbreaker** (handheld launcher) | lobbed in a 90 m/s arc (≤ 8 s flight, range 3.5 km): fireball 90 m, ground 280 m, ring to 1.2 km, mushroom to 2.6 km, EMP 1.2 km / 12 s, 6 fires on a 400 m ring | flight ≤ 8 s, then the same stages, smaller |
| 🛰 **orbital laser** | a 20 m column of white-violet light from orbit: 0.6 s targeting line, then the beam cuts (D01 beam capsules every 0.1 s + a vertical one down the column every 0.2 s: towers and parked jumbos are cut in half), a glowing molten trench (orange → black over 60 s), fires along the cut, steam over water | weapon: up to 6 s while FIRE is held, the spot follows the crosshair at ≤ 60 m/s · path: 6–14 s |
| ⚫ **black hole** | a black sphere in a burning accretion disc 16 m over the spot drags every car, wreck, crate and person within 250 m into a spinning knot (sky planes below 400 m within 600 m fall in), then BURSTS: a huge blast r 120 and everything swallowed flies back out at 60–90 m/s | 2 s spin-up · 6 s suction · burst at 8 s |
| 🟣 **gravity bomb** | a violet dome: gravity × −0.08 within 300 m, everything floats up and tumbles slowly, then it all slams down (× 1.3 for 1 s) | 10 s float · 1 s slam |
| ❄ **freeze bomb** | everything within 120 m stops mid-motion inside ice (≤ 60 things); water in reach becomes a drivable ice sheet that cracks and drops you in at the end. A frozen thing hit by any blast / bullet / beam, or rammed faster than 5 m/s, **shatters** into ice | 8 s frozen · ice sheet cracks for 2 s |
| 🌪 **tornado launcher** | a canister that spins up a tornado where it lands (F07's when present, else a dusty funnel that wanders at 6 m/s lifting everything within 60 m, ripping trees and props) | 20 s |

One black hole / gravity / freeze field at a time (a new one ends the old). Reset (R) ends every field (bodies restored
first); mushrooms and trenches fade on their own. Infinite uses.

**Controls.** PC: weapon wheel (hold Z) → ☀ Sunbreaker · 🛰 Orbital laser · ⚫ Black-hole bomb · 🟣 Gravity bomb · ❄ Freeze
bomb · 🌪 Tornado launcher (jets also ☢ Nuke bomb) · J / left mouse = fire (canisters arc to the crosshair; from a plane
everything drops from the belly) · hold I / right mouse = the blast radius drawn on the ground at the crosshair · laser:
hold J up to 6 s and sweep the crosshair. Pad: WHEEL hold → the weapon, ALT hold = radius, FIRE (hold = laser, steer with
the right stick). Phone: WEAPON chip long-press → the weapon, hold ALT = radius, FIRE (hold for the laser, drag to steer).
God menu **Chaos → Doomsday**: each weapon at the crosshair or on the map (laser: draw its path); Spawn → Doomsday; the map
(a spot / ship card: ☢ ☀ ⚫ 🟣 ❄ 🌪 … here; a drawn line: 🛰 Orbital laser along this line).

| command | what it does |
|---|---|
| `doomsday nuke downtown` · `doomsday nuke here` · `doomsday nuke 0 -900` | the full nuke at a place / the crosshair (6 km) / ABSOLUTE x z / `me` (instant, no flight) |
| `doomsday sunbreaker here` · `doomsday blackhole here` · `doomsday gravity me` · `doomsday freeze here` · `doomsday tornado 300 -600` | the others at a point |
| `doomsday laser here heading 90` | the orbital laser sweeping 360 m along the heading (default: your camera's) |
| `laser path airport to beach` · `laser path 0 -200 to 400 -200 to 400 -600` | the orbital laser along places / ABSOLUTE points |
| `doomsday log` | the last nuke's stages (`flash@0 fireball@0 ring@0 emp@0.05 mushroom@0.35 trees@… fires@… done@…`), ring speed (m/s), fires, sky planes hit; the laser's beam damage calls / trench decals / craters; black hole pulled / swallowed / thrown out; freeze frozen / shattered / thawed |
| `doomsday end` · `doomsday clear` | end every field / also fade the mushrooms and cool the trenches |
| `weapon sunbreaker` · `weapon orbitalLaser` · `weapon blackHole` · `weapon gravityBomb` · `weapon freezeBomb` · `weapon tornadoLauncher` · `weapon nukeBomb` (jets) | equip it (`trigger` fires at the crosshair) |

`gca.json().features.doomsday`: `nukesStaging`, `mushrooms`, `empFields`, `empPulses`, `inAir` (munitions, ABSOLUTE),
`laser { firing, left, phase, mode, spot }`, `fields [{ kind, phase, left, bodies }]`, `calls`, `lastNuke { at, size,
age, ringSpeed, fires, skyHit, stages }`. Events: `emp { position, radius, seconds }`, `doomsday.started`,
`doomsday.shatter`, `doomsday.burst`.

**Filmable scene — freeze then smash.** `day; car; teleport downtown; doomsday freeze here; wait 2; doomsday sunbreaker
here; wait 6` — every frozen car bursts into ice as the shock front reaches it, then the mushroom climbs.

**Filmable scene — the laser through the airport.** `day; car; teleport airport; wait 2; laser path airport to beach;
wait 12` — a violet column from the sky walks across the aprons, cutting parked jets, leaving a glowing trench.

**Filmable scene — the Sunbreaker from a hill.** `day; car; teleport downtown; wait 2; doomsday sunbreaker 0 -900;
wait 1.5; slowmo 0.3; wait 4; slowmo off; wait 20` — the flash, the silence, then the shock ring sweeping toward you.

Alias: `doom` = `doomsday`.

### X07 · Gravity gun (grab anything with a body, spin it, throw it at 300 km/h)

A humming cyan beam in the weapon wheel's **Tools** (`gravityGun`; on foot, as the hero, from a heli). Hold ALT
(I / right mouse / pad LB / phone BEAM): the beam reaches out (reach 60 m on foot, 90 m hero, 120 m heli) and takes the
first thing with a body it touches: a parked or traffic car, a bus, a truck, a prop, a wreck piece, a burning wing, a
person (a C03 body hanging by the pelvis, limbs dangling), even an **intact airliner below 400 m** (it stops flying: it
is marked hit, its engines die, it hangs from your beam and P04 never recycles it while held). **Animals** too (C05
cows, sheep, pigs, horses, chickens…: the beam pops one into its ragdoll, it hangs there with its legs flailing, the
herd stampedes; thrown, it bounces off walls with a D01 impact, and a fully charged cow goes *through* a wall). **Forest
trees** (pine, round tree, palm) are **torn out by the roots** (soil + clods + leaves, a crack of snapping roots) and
become a real 1–2 t log you can swing and throw; **street signs, lamps, posts and city tree props** snap off the
pavement (sparks) the same way. Buildings and other fixed things are **anchored to the world** (a toast). What you hold hangs in front of you on a spring: a hatchback
snaps into place (~1 s), a bus or truck **lags and swings** like a wrecking ball, a 70 t plane heaves. It still
collides: sweep it through a wall. Release ALT = drop (damping, gravity and CCD come back).

- **Distance** 4–40 m: mouse wheel or `[` `]`, pad D-pad ↑ / ↓, phone: slide the thumb up / down on BEAM.
- **Spin**: Shift / pad BOOST / phone SPIN (context button while holding): 6 rad/s about the beam (heavy things slower).
- **Throw**: FIRE (J / left mouse / pad RB / phone FIRE) on release: 83 m/s (300 km/h) + your speed; **hold up to 2 s
  to charge** (the beam brightens and tightens, the FIRE ring fills): 167 m/s (600 km/h), a **sonic crack** (F15 boom +
  slow-mo breath) and a motion-blur streak. Thrown bodies keep CCD 4 s and every hard hit is a D01 `impact` apply ∝ ½mΔv²
  (cars crumple facades, people bowl over); a **fully charged throw punches straight through a building's ground floor**
  (it keeps 82 % of its speed and blows the path out behind it, up to 3 walls).
- FIRE with nothing held = a **gravity punt** (a shove along the aim, ~26 m/s for a car).

| Command | What it does |
|---|---|
| `grab [nearest] car\|truck\|bus\|person\|piece\|plane\|prop\|any` · `grab cow\|sheep\|pig\|horse\|chicken\|animal` · `grab tree` · `grab sign` | selects the gravity gun and grabs the nearest such thing (2.5× reach) — held until `throw` / `ungrab` (no ALT needed). Heavy objects sway: **allow 1–2 s after `grab`** before throwing |
| `grab #12` | grab sky plane #12 (real tier; below 400 m AGL) |
| `grab distance 20` · `grab spin on\|off` · `grab drop` (= `ungrab` = `letgo`) · `grab info` | hold distance 4–40 m · spin · let go · state |
| `throw` · `throw charge 2` · `throw at nearest building charge 2` · `throw at 120 40 -800` · `throw at downtown` | throw along the aim / at a target (ABSOLUTE x y z or x z, a place, the nearest building; lofted for the drop) with a charge 0–2 s (aliases `hurl`, `yeet`) |
| `gravitygun farm` | on foot, gun out, 8 cows 25 m ahead (`animals herd cows 8 ahead 25`) |
| `gravitygun setup` · `gravitygun info` (aliases `gg`, `x07`) | the Codex demo (on foot, gun out, a bus 16 m and three coupes 30 m ahead) · JSON: state, held thing (mass, offset from the hold point, speed), last throw speed, impacts (last dp, what it hit), punches, settle time + overshoot of the last grab, the restore log |

`gca.json().features.gravitygun` = the same JSON. Events: `gravitygun.grab {kind, mass}`, `gravitygun.throw {kind, speed,
charge}`, `gravitygun.impact {kind, position, speed, dp, punched}` (kind adds `animal`, `tree`). God menu: Weapons → Gravity gun.

**Scene: bus bowling** (10 s) — `gravitygun setup; wait 2; grab nearest truck; wait 1.5; throw at nearest building charge 2; slowmo 0.3 2`
(the bus lifts with a heave, hangs swaying, leaves at 600 km/h with a crack and goes through the ground floor).
From a hero: `become hero; wait 1; weapon gravityGun; grab nearest car; wait 1; grab spin on; wait 1; throw charge 2`.

**Scene: cow cannon** (12 s) — `gravitygun farm; wait 2; grab cow; wait 1.5; grab spin on; wait 1; throw at nearest building charge 2`
(the cow lifts bawling, legs pedalling in the cyan beam, spins, leaves with a sonic crack and punches through a wall).
**Scene: lumberjack** (8 s) — `become foot; wait 1; weapon gravityGun; grab tree; wait 1.5; throw charge 1` in a forest
(the pine rips out with a spray of soil and leaves, swings on the beam, then spears away).

### Y02 · It's raining cars

**Absurd weather.** For 15 / 30 / 60 s it rains **cars**, **cows**, **grand pianos** or **explosive barrels** (or a
**mix**) within 120 m of you: the sky turns cloudy, a rush builds overhead, then they tumble down end over end from
220–350 m (≈ 5 s fall, ~70 m/s at the bottom). A **dark shadow grows on the ground** where each one is about to land
(roofs, bridges and car roofs included), and the closest ones whistle down at you. Around you, the rain **follows you
and lands ahead of you** (your speed × 4 s), one in five aimed right at you. Cars land as real V01 vehicles (crumpled,
glass everywhere, one in four bursts into flames, one in twelve blows up), cows as C05 ragdolls (mooing all the way
down), barrels go off where they land, pianos hit with a horrible **KLANG** and burst into keys, legs, lid and
splinters. Everything deals impact damage to what it lands on. **The finale** (3 s before the end, at the centre): a
giant burning double-decker (cars), a 20 m inflatable cow that bounces three times then deflates (cows), a concert
grand the size of a house (pianos), a fuel tank (barrels → huge blast). Something landing on your car roof =
**🎯 BULLSEYE** (witness cam + hit-stop). Max live objects: 60 (phones 18, rate halved); landed things fade after 60 s.
R stops the rain (landed things stay). God menu: Tab / GOD / ☰ → **Time & Weather** → **It's raining…** (a kind,
duration, area "around me / at the crosshair", Finale now, Stop); U / pad AGAIN repeats the last rain at the
crosshair (they are also G04 spawnables `skyrain.cars|cows|pianos|barrels|mix`, group Weather). Chaos level 3+ may
start one over a spot near you.

| Command | Effect |
|---|---|
| `rain cars` · `rain cows for 60` · `rain pianos for 15` · `rain mix` | rain that kind around you (follows you), default 30 s |
| `rain barrels here` · `rain cars ahead 120` | over a fixed spot: where you are / N m ahead |
| `rain pianos at concert` · `rain cows at 1200 -3400` · `rain cars at downtown radius 60` | over a place (any `target` phrase) or ABSOLUTE x z; radius in m (default 120) |
| `rain finale now` | drop the finale object now (at the centre, or ahead of you) |
| `rain stop` · `rain` | stop (landed things stay) · status |

`gca.json().features.skyrain = { kind, t, live, landed, falling, cap, chords, blasts, bullseyes, finales }` (`kind`
null when dry; `chords` counts piano KLANGs, `blasts` barrel / car blasts). Events: `skyRain {kind, on}`,
`skyrain.bullseye`, `skyrain.finale`, and `bigMoment` at the finale's impact (the director films it).

**Scene (35 s):** `day; teleport downtown; director on; rain cars for 30` — falling cars + shadows at +5 s, crushed cars
on the street at +12 s, the giant double-decker drops at 27 s and lands ≈ 32 s. Also: `sunset; teleport concert; wait
2; rain pianos for 30 here`, or `become fleet.sports; rain mix` and drive at full speed through it.

### Y12 · Clone army

**A hundred of you.** Up to 100 copies (phones / low quality: 40) of the **ki hero** (his current look, form colour and
ki hair) or **your own on-foot character** blink in round you in a ring (6–20 m, one flash every 30 ms), cross their
arms / power up, then all go at once. **Hero clones** fly at 80 m/s; far from the target they streak across the sky in a
loose **V with glowing ki trails** (the director follows the flight), within 300 m they break up and attack what is
around the target every 2–4 s: **ki volleys** (real H02 blasts, global cap 24 per second, phones 12), **dive punches**
that hole a facade and carry on straight THROUGH the tower, **car uppercuts** (24 m/s up), dive punches on people, and
at most **2 Nova Beams** at once (1.5 s charge, 2.2 s sweeping beam carving with D01). Sky planes within 1 km get
volleys with lead or a ramming punch. **Character clones** charge on foot at 8 m/s like a horde, jump at every car
(bounce off / over it, the car takes a shove), dive at people (both fly as C03 ragdolls) and splat into walls; they get
up and keep charging up to 3 times, then stay down. **Guard me**: they circle you 30–60 m out and hit sky planes /
creatures within 200 m. Blasts throw clones too (heroes tumble and recover, characters ragdoll, lowest C03 priority).
**Mirror:** in the first seconds, whatever the hero does (a punch, H04 transformation, a wave, a pose) ripples round the
ring like a stadium wave. **Dismiss:** they turn to the camera, wave and blink out in a 2 s cascade. Reset (R) removes
them at once. God menu: Tab / GOD / ☰ → **Spawn → Clone army** (Hero clone army / My character army, count, behaviour,
one-tap scenes, Finale, Dismiss; the Where chip = crosshair or a map pick); **U** / pad AGAIN repeats the last army at
the crosshair; phones: the **CLONES** chip (tap = finale, hold = dismiss).

| Command | Effect |
|---|---|
| `clones 100 hero at downtown` · `clones 60 hero` | spawn N hero clones round you, attacking a place / the crosshair |
| `clones 40 me charge nearest traffic` · `clones me at 1200 -3400` | character clones charging a target (any `target` phrase, `nearest car|traffic|plane|people`, `tallest tower`, ABSOLUTE x z, `crosshair`) |
| `clones charge <target>` · `clones attack <target>` | send the live army somewhere else |
| `clones guard` · `clones 30 hero guard` | they guard you |
| `clones finale` | hero clones: the **Army Orb** · character clones: the pile |
| `clones dismiss` · `clones off` | salute + blink-out cascade · gone at once |
| `clones status` | `{count, state, kind, behaviour, attacking, down, beams, blastsPerS, target, max, stats}` |
| `clonearmy` · `army` | aliases of `clones` (same subcommands) |

`gca.json().features.clones` = the same object (`state` = off · go · finale · pile · dismiss). Spawnables
`clones.hero` / `clones.me` (group "Clone army"; `spawn clones.hero map` picks the target on the map).

**Army orb (§8 filmable):** `clones finale` with hero clones: every clone flies to a point 300 m above the target, they
spiral in over 4 s and vanish one by one into a growing sun (radius 1.2 × (count + 50) m, max 250), which drops on the
target as an H07 Sky Orb (dome, ring, crater, cloud hole). With character clones: everyone sprints to the target and
leaps into one giant pile in 4 s of slow motion.

**Scene (30 s):** `sunset; hero at downtown agl 400; wait 2; clones 100 hero at downtown; wait 18; clones finale; wait 10`
— the ring of flashes at +1 s, the swarm falling on the towers from +5 s (volleys, punches through, two beams), the
spiral at +20 s, the orb lands ≈ +27 s. Also: `teleport downtown; clones 40 me charge nearest traffic; wait 15`.

### Y13 · Damage counter

A just-for-fun dollar tally of everything you wreck, top-centre under the HUD bar. The digits roll like a slot machine
(up to 2 s for a huge jump, spinning through the orders of magnitude), jump and flash on big hits, and turn white →
gold → red as the damage rate climbs. Under it, tickers: 🚗 cars wrecked / flipped · 🏢 buildings dropped · ✈️ planes
downed · 🧍 people launched · 🐄 animals airborne (people and animals are counted, never priced). Strings of wreckage
less than 1.5 s apart show a **CHAIN ×n** pill. Crossing $1M, $10M, $100M, $1B and $1T plays a brass fanfare with
confetti, and an insurance adjuster's red rubber stamp lands on the receipt ("TOTAL LOSS", "NOT COVERED", "ACT OF
GOD"); from $100M up the chaos news ticker (when on) reads "Damage estimates rise to $4.2 billion". After a big moment
(or when a pricey crash goes quiet) a torn paper **receipt** slides in with the top 5 lines of the last 8 s
("Jumbo jet $350M · Building dropped $22.7M · Windows ×212 $116.6K…"), plus ★ BULLSEYE (something you fired or threw
destroyed a big target) and ★ COLLATERAL (a chain reaction destroyed something) bonus labels. No goals, no unlocks:
money does nothing. **The counter is off by default; turn it on for score-style clips.** Totals persist (also across
reloads) until `counter reset`.

Prices (fictional): car $28K, truck $120K, tanker $260K, bus $300K, building damage $1,200 per HP lost, dropped building
height × footprint × $900/m³ (cap $400M), window $550, tree $1,500, titan tree $25M, prop plane $1.2M, business jet $18M,
airliner $95M, jumbo $350M, fighter $80M, ships $25K (jet ski) – $900M (carrier), UFO / kaiju "priceless" (+$1T).

Controls: PC Tab → World → Damage counter (on / reset / receipt) · pad GOD → World · phone ☰ → World; on phones it is a
compact $ pill, tap it to see the tickers for 4 s.

| Command | Effect |
|---|---|
| `counter on` · `counter off` (alias `damagecounter`) | show / hide (and start / stop counting) |
| `counter reset` | back to $0, tickers cleared |
| `counter receipt on` · `off` · `auto` | the receipt card: always (also in recording mode) · never · default (hidden in recording mode) |
| `counter receipt show` | slide the receipt of the last 8 s in now |
| `counter compact on` · `off` · `auto` | force the phone pill (only $) or the full counter |
| `counter add 999000000 Wizard's Spire` | add your own priced line (turns the counter on) |
| `counter` | status line |

`gca.json().features.damagecounter` = `{ on, total, cars, buildings, planes, people, cows, chain, lastCrash, fanfares,
receipt }` (`lastCrash` = the current / most recent crash's subtotal; `receipt` = the card is up). Event for other
features: `damageTally { total, delta, item }` once per frame while things are priced.

Scene: `counter reset; counter on; counter receipt on; blast huge ahead 200; wait 6` (the digits spin past $1M with a
fanfare and confetti, then the receipt slides in with its stamp; end the clip on the receipt).

### Z00 · Plug-in infrastructure (the registry)

What it is: the plumbing every part-4 feature plugs into. Each new vehicle, character, weapon, place or disaster
registers itself once and is then, automatically, in the god menu (Become / Spawn / Teleport), in the Codex, on a
key / pad button / phone button, and in the command language. For you it means generic commands that work for
**every** feature the day it lands:

| Command | Example |
|---|---|
| `registry` | what exists right now, with its owner feature |
| `become <id>` | `become plane.jumbo` · `become car` (from a plane: the car appears where the plane was, with its speed, and falls) · `become foot` (step out of the car; from a plane: jump out and skydive; on foot `explode` = self-destruct blast that throws you up, `interact` by your car = get back in) |
| `spawn <id> [xN] [ahead M \| sky \| at X Z]` | `spawn barrel.explosive x40 sky` rains forty of them around you |
| `teleport <place>` (alias `goto`) | `teleport city.downtown` (registered places) · `teleport beach` (map places, as before) · `teleport at 2400 -5200 agl 300 heading 90` (anywhere, absolute coordinates) |
| `try <codexId>` | `try H02` runs a feature's demo set-up |
| `keys [mode]` | `keys hero` |
| `fstate [filter]` | `fstate damage` · `fstate pileup` · every feature's live state as one readable line each (`damage: hits 12 · destroyed 3 · …`, the same data as `gca.json().features`) |

`gca.json()` now also has `control` (`{ playable, mode }`) and `features` (one live block per feature).
The Codex already has the basics (`try core.car`, `try core.plane`, `try core.foot`, `try core.explode`).
Every part-4 feature documents itself in this section with its own entry (this list grows with each update).

Filmable scenes: `rec on; day; weather clear; become plane.jumbo; wait 4; become car; wait 8` (the jumbo turns into
your car in mid-air and it drops out of the sky) · `rec on; fly jumbo agl 600; wait 3; become foot; wait 12` (jump out
of a jumbo and skydive down to the city) · `become foot; wait 2; explode` (self-destruct: the blast throws you high).

### Z01 · Perf dashboard (developer tool)

What it is: a measuring tape inside the game. It records every frame (real frame time, JS time, physics, render
submit, the milliseconds of every system and feature, draw calls, triangles, physics bodies) and turns it into
p50 / p95 numbers. You never need it to film; use it when a take stutters or renders slowly, and report its output
with the scene. Not part of the stable contract (debug tool).

| Command | What it does |
|---|---|
| `perf` | the summary: fps, frame / JS / physics / render p95 ms, frames over 33 ms, draw calls, triangles, bodies, shader programs, and the systems / features that cost the most |
| `perf show` · `perf hide` | a small live graph top-left (160×44: one bar per frame, red = a frame over 33 ms, fps, p95, draw calls) |
| `perf reset` | start a new measuring window (do the scene, then `perf`) |
| `perf start` · `perf stop` | recording on / off (on by default with `?perf`, `?perfhud` or `?debug`) |
| `perf json` | the whole summary as JSON (same as `gca.perf()` in `?agent`) |

`?perfhud` in the URL shows the live graph from the start (made for phones). In `?agent`, `gca.perf()` returns the
summary object and `gca.perf.show()` / `gca.perf.reset()` work too.

Example: `perf reset; wait 10; perf` after setting up a heavy scene tells you which feature ate the frames.

**Benchmark Boulevard** (`bench`), the stress test that is also a show: the nearest highway is packed with every
vehicle kind in four lanes, nose to tail, a crowd lines the hard shoulder, your car parks behind the jam, then a jumbo
comes in low along the road and ploughs into the middle of it in slow motion. Afterwards a result card shows how the
game coped (fps, p95 frame time, the worst frame, draw calls, physics bodies); `bench last` repeats it, `bench stop`
clears everything it spawned. Also in the god menu (Chaos ▸ Showpieces).

| Command | Example |
|---|---|
| `bench` | `rec on; bench; wait 16` films the whole thing (impact ≈ 8 s in) |
| `bench last` | the last run's numbers |
| `bench stop` | clears the vehicles and the crowd it spawned |

Filmable scene: `rec on; day; weather clear; bench; wait 16` (the jumbo flies over your parked car and dives into
the jam; the camera rides behind it, the impact plays at 0.3× speed).

### Z02 · Hitch hunter (developer tool)

What it is: the game watches its own frames for stutters ("hitches": a frame over 33 ms, 50 ms on phones) and names
the culprit of each one: a shader compiling for the first time, garbage collection, physics catching up, a GPU upload,
or the system / feature that spent the time (event listeners count for the feature that registered them, so the
first explosion's cost shows up as fx / audio / crowd, not as "input"). You never need it to film; when a take
stutters, run `perf hitches` and report the lines with the scene.

| Command | What it does |
|---|---|
| `perf hitches [n]` | the last n stutters, newest first: `84 ms ! SHADER shader ×2 MeshStandardMaterial (fx) · js 12 r 70 ph 1×1 · prog +2 · explosion -40ms` (ms, `!` = severe, kind, culprit, JS / render / physics ms × fixed steps, what changed, the moments just before) |
| `perf marks` | the last labelled moments (explosions, origin shifts, Become, every command) |
| `perf shift` | what the last floating-origin shift cost (it happens every ~2 km of travel; budget 8 ms) |

`perf show` (or `?perfhud`): the live graph now puts a coral tick over every attributed hitch and names the newest one
for 4 s. The `?debug` panel's Perf section lists the last 20. In `?agent`: `gca.perf().hitches` (newest first, each
with `kind`, `culprit`, `top` owners, deltas, marks), `gca.perf.hitches()`, `gca.perf.marks()`, `gca.perf.shift()`.

Fixes that make takes smoother: the boot shader warm-up now compiles the programs the High preset really uses (the
bloom chain renders through its own target), the plane warm-up no longer throws its compiled programs away after
20 s (first Become into a jumbo), and anything spawned or become for the first time waits a frame or two on a hidden
layer while its shaders compile in the background instead of freezing the frame.

Example: `perf reset; spawn tanker; wait 3; perf hitches`.

**Z02-b (smoother teleports and resets):** the reset / teleport cover now stays up until the new place renders
smoothly (a few calm frames in a row; the reset fade holds at most 1.2 s, the teleport warp at most its 3 s), so the
first seconds of streaming at a far destination happen behind the cover instead of on camera. When you film an
arrival, wait until `gca.json().features.teleport.busy` is false (or `wait 3`) before rolling.
`perf hitches` marks stalls that happened while the screen was fully covered with `· behind the fade` (invisible on
camera). Under the hood: materials shared by instanced and plain meshes (and transparent double-sided ones) no longer
re-select their shader every frame, and the floating-origin shift's core part is a flat loop (budget 8 ms).

**Z02-c (steadier shadows):** the sun's shadow pass no longer re-selects its depth shader for every batched object
(terrain farm buildings, traffic cars, wonders, titan trees, Lake City): one fixed depth shader per kind of mesh, so
less garbage collection while driving through busy places. Nothing to do when filming. For the curious:
`perf json` counters `shadowSubs` (depth shaders in use), `matShadow` / `matAlphaMixed` (should stay 0 or tiny).

### Z03 · Draw-call X-ray (developer tool)

What it is: a look under the hood of the renderer. One audited frame lists every draw call by the feature or module
that drew it (draws, triangles, shadow draws, shader programs) and flags what wastes them: the same mesh drawn many
times separately ("instance me"), many small meshes of one material ("merge me"), identical materials that should be
one ("share me"), too many shadow casters, features over their draw budget. `?xray` (or `xray on`) turns it into a
look: every object tinted by its owner's colour, its draw count floating over it, and big red boxes around anything
that should have been instanced. Developer tool: not part of the stable contract, commands may change.

| Command | What it does |
|---|---|
| `draws` (alias `drawaudit`) | one audited frame: top 30 owners (draws · triangles · shadow draws · programs · materials · geometries · instanced draws / instances) + the flags |
| `draws 50 tris` | top 50, sorted by triangles |
| `draws traffic` | one owner in detail: what draws it (object paths, numbers folded to #) and its flags |
| `draws flags` | only the flags (instance me, merge me, share me, casters, over budget, untagged objects) |
| `draws json` | the whole report as JSON (`mainDraws`, `shadowDraws`, `programs`, `byOwner`, `flags`, `untagged`) |
| `xray` / `xray on` / `xray off` | the X-ray look (doubles the draw calls while on; also the `?xray` URL parameter) |

Filmable scene (the X-ray city): `weather clear; time 12; teleport downtown; xray on` then drive or `fly jumbo agl 300`:
the city breaks into owner colours with floating labels ("traffic · 3 draws · 40k tris"). `xray off` to end.

### Z05 · Physics budget (wrecks stay, frame rate holds)

What it is: the physics engine keeps a budget, so a 200-object chain reaction keeps its frame rate. Every moving
body is counted; when too many are awake at once (100 low / 150 medium / 400 high quality), the least important,
farthest ones fall asleep first. Settled wrecks, barrels and debris then **freeze where they died**: they look the
same, cost nothing, and stay in the world for the whole session (fly away and come back: the burnt-out convoy is still
there). A new blast, the player driving into them or anything touching them brings them back to life: they fly again.
If physics gets too heavy anyway, the game runs in slight slow motion for a moment instead of stuttering.

| Command | What it does |
|---|---|
| `bodies` (or `physics stats` / `physics-stats`) | awake bodies vs the cap, asleep, frozen, tracked per owner, physics step ms (p95), the slow-motion guard |
| `bodies json` | the same as JSON (`active`, `cap`, `asleep`, `frozen`, `total`, `byOwner`, `stepMs`, `stepP95`, `guardSubSteps` …) |
| `cleanup` (alias `clean`) | removes wrecks and frozen rubble that their features allow to remove, clears fires and smoke: start a clean take with it |
| `cleanup <owner>` | only that feature's bodies (owner names as listed by `bodies`) |

God menu: World → Physics → **Clean up world** (= `cleanup`). In `?agent`: `gca.json().features.physics` = `{ active,
cap, asleep, frozen, total, stepMs, guard }`.

Filmable scene (the convoy that stays):
`weather clear; time 17; teleport highway; spawn fleet.random x30 ahead 120; wait 1; spawn explosives.barrel x20 ahead 120; wait 2; blast medium ahead 120; wait 25; bodies`
then fly a lap and come back: the wrecks are still on the road (`bodies` shows them frozen). End with `cleanup`.

**The wreck graveyard:** wrecks of features that support it turn into instanced static rubble when they settle away
from you (up to 600 / 1,500 / 3,000 pieces by quality, the oldest go first): solid, cheap, there for the whole
session. A blast of radius 30 m or more (`blast huge`, a nuke, a big airstrike) next to the graveyard throws its
wrecks into the air again; they settle and stay where they land. `bodies` lists the graveyard (wrecks, pieces, draw
pools) and how many city buildings currently have collision near you (static colliders stream with distance).

### Z07 · Mobile tier (phones, battery saver, haptic blasts)

What it is: the god-mode sandbox on a phone. Phones get their own tier on top of the chosen preset: every part-4 cap
has a phone value (crowds and traffic × 0.5, debris chunks and trails × 0.6, ragdolls and spawned items × 0.75, far
view × 0.6, impostor atlas 1024 px, sun shadows 1024 px and 75 % of the distance, no bloom from a preset, post effects
only on High, resolution floor 0.6). The game keeps an estimate of its GPU memory (budget 350 MB on phones: over it the
sun shadow map and then the impostor atlas shrink). **Battery saver** (Settings → Graphics, or the god menu World →
Performance) renders at most 30 frames per second while physics keeps stepping at 60 Hz. If the phone takes the
graphics away (a WebGL context loss) the game shows **"Tap to restore"**: the tap saves the moment as a bookmark,
reloads and drops you back where you were. On Android every blast buzzes by its size: a car pop is a 20 ms tick, a
tanker a double thump, a nuke a rolling 1.2 s rumble that swells and fades, arriving with the shock front (distance /
343 m/s). iOS has no vibration API.

| Command | What it does |
|---|---|
| `phone` (aliases `mobile`, `tier`) | the tier in use: preset, every part-4 cap after the phone multipliers, battery saver, render scale, GPU memory |
| `phone json` · `phone modes` | the same as JSON · one playable per player mode (what the mobile tour becomes) |
| `quality low` / `medium` / `high` / `auto` | switch the graphics preset live (phones apply their multipliers on top) |
| `battery on` / `battery off` (alias `batterysaver`) | Battery saver: 30 fps rendering, physics 60 Hz; no argument = toggle |
| `gpu` · `gpu json` | estimated GPU memory (textures, buffers, render targets, canvas) and the largest textures |
| `gpu lose` · `gpu restore` | simulate a WebGL context loss (the "Tap to restore" overlay) · the tap (bookmark + reload) |
| `haptics` (alias `haptic`) | the last vibration patterns (📳 fired, · skipped by the 250 ms gap) |
| `haptics test 30 200` · `haptics blast 30 200` | the pattern a 30 m blast 200 m away gives · feel it (no explosion) |

In `?agent`: `gca.json().features.phone` = `{ mobile, level, battery, gpuMB, drops }`; `gca.perf()` `counters.gpuMB`.
Video makers: nothing to film here (the recorder runs desktop); film on desktop `medium`.

Filmable scene (for a phone screen recording by hand, not the recorder): `become hero; teleport downtown; wait 2;
fly jumbo agl 300` then blast it with the hero: the phone buzzes when the shockwave reaches you.

### Z08 · Memory & leak guard (long sessions stay smooth)

What it is: a developer tool that keeps an hour of play as smooth as the first minute. Torture loops (50 explosions,
50 teleports across every distance ring, 50 Becomes, 50 spawn-blast-cleanup cycles, a long flight across the world)
measure memory after a forced garbage collection and fail when something keeps growing. A watcher names any spawned
object that is still held in memory after it was despawned, so the fix goes to the code that owns it. Nothing to play.

| Command | What it does |
|---|---|
| `mem` (alias `memory`) | one line of counters: JS heap, GPU memory estimate, physics engine memory, geometries / textures / shader programs, bodies / colliders, scene objects, event handlers, page elements, frozen wrecks |
| `mem base` then `mem diff` | sets a baseline, then shows what grew since and who owns it (event handlers by event and feature, scene objects by feature) |
| `mem json` | the counters as JSON (`heapMB`, `gpuMB`, `wasmMB`, `geometries`, `textures`, `programs`, `bodies`, `colliders`, `scene`, `events`, `dom`, `frozen` …) |
| `mem events [n]` / `mem scene [n]` | event handlers by event and owner / scene objects by owner, biggest first |
| `mem alive` | despawned objects still held in memory, by label (needs `?debug`) |
| `mem gc` | forces a garbage collection when the browser allows it (headless runs), then prints the heap before / after |

In `?agent`: `gca.json().features.mem` = `{ heapMB, geometries, textures, events, tags, leak }`. In `?debug`, the
panel's **Memory** section shows the same counters live, with Baseline / GC buttons.

Filmable scene (the endurance montage): the guard's long flight takes a screenshot every 2 minutes on a jumbo flying
600 m up, heading 60°, from the city out through the distance rings; to film the same trip:
`weather clear; time 12; fly jumbo agl 600 heading 60 speed 250; alt 600; heading 60; speed 250`, then record a few
seconds every couple of minutes (the landscape grows stranger with distance).

<!-- features:end -->

## Changelog (newest first)

- **v663 · 2026-12-17:** Integration health check: build and desktop + phone smoke clean; the candy (sugarlands, sodageyser, cakemountain, gumballglobe, gumballflood) and SAM (sams) command aliases are now in the endpoint.

- **v662 · 2026-12-17:** While Vantor is on, low taiko-style fight drums keep the beat (tune or mute with rival.drums in ?debug). Spawn him as the hero with `rival spawn`.

- **v661 · 2026-12-17:** Lane notes for time loops (no gameplay change).

- **v660 · 2026-12-17:** Press , (comma) to record a take, , again to end it; your next take plays alongside a REAL replay of the last one that crashes for real when you hit it (hold , = loop, loops watch = director cuts). Tab → Time → Time loops.

- **v659 · 2026-12-17:** Lean a bike past 44° at speed and the footpeg drags sparks; after a crash a toast tells how far the rider was thrown (with a NEW RECORD marker). Try: bike sport, then corner hard or hit a wall.

- **v658 · 2026-12-17:** A rival with your powers drops out of the sky: punch exchanges through towers, missed ki blasts and a crimson Nova Beam that cut planes in half, beam clashes, thrown cars and planes, a ship heaved at you at 25 %. Become the hero, then god menu Spawn → Rival fighter (or `rival spawn`); his HP and your STAGGER show under the top bar.

- **v657 · 2026-12-17:** Planes now really hit ships: holes, fires on two sections, the hull heels, a big plane punches through a liner's superstructure (or tears the top block off) and container stacks avalanche. Try: fly a jumbo low, then N map → tap a ship → RAM, or 'ram ship nearest aim bridge' (God → World → Ships → Jumbo through a liner).

- **v656 · 2026-12-17:** Five rideable bikes (Kestrel R9 superbike, Lumo Zip scooter, Rook Scrambler, Ferro Drifter cruiser, Tundra Mule quad): they lean into corners, Q wheelie / E stoppie, Q/E flips off ramps, and any hard hit throws the rider as a ragdoll in slow-mo while the empty bike runs on. Try: Tab ▸ Become ▸ Cars ▸ Kestrel R9, or 'bike sport'; F at speed = bail, R = back on.

- **v655 · 2026-12-17:** Soda lakes in Pastel Sugarlands now have waffle-cone lighthouses with a strawberry-scoop lamp whose beam sweeps the soda at night; blast one and it bursts into candy. Try: soda go; time 22:00.

- **v654 · 2026-12-17:** Ran the 10-minute endurance flight memory check (jumbo from the city out to 121 km): no leaked event handlers or DOM nodes, but the heap still grows as you travel. The lanes that own the growing data were asked to fix it.

- **v653 · 2026-12-17:** Pastel Sugarlands gets geyser fields: 1 soda lake in 5 is a Fizz Lake that spouts foam constantly and erupts on its own every minute, plus giant twisted licorice arches to fly through. Try: soda go fizz air (or Teleport → Places → Fizz Lake).

- **v652 · 2026-12-17:** Bomb the foot of a cake mountain in Pastel Sugarlands and it goes like a dropped cake: the bottom tier squishes, the tiers slide off one another crushing everything, and a frosting avalanche rolls into the valley. Try: cake go great air viper; cake collapse (or God → Chaos → Pastel Sugarlands).

- **v651 · 2026-12-17:** Debug only: with ?debug or ?leak, 'mem alive' after a cleanup now names leaked ships (ships.<type>, ships.rail, ships.rec), plane wreck pieces (breakup.piece) and plane visuals (planes.visual).

- **v650 · 2026-12-17:** A 200 m glass Gumball Globe now stands in Pastel Sugarlands: crash into it, fly a jet into it or run gumballs, and it shatters in slow-mo, flooding the dunes with 1,500 gumballs that bounce over cars for 30 s. Try: teleport gumball-globe; fly hammerhead agl 300 target globe in 10 (or God → Chaos → Pastel Sugarlands → Shatter the Gumball Globe).

- **v649 · 2026-12-17:** Debug: traffic cars, airports, towns, farms, bases, arenas, chain sites, bridges and police roadblocks/scenes are now named by the leak guard; run 'cleanup' then 'mem alive' with ?debug to see any survivors.

- **v648 · 2026-12-17:** Base air-defence turrets can now launch real heat-seeking SAMs at airliners within 6 km and at you once the base is alerted; flares (H) decoy them. Try it: command 'sam here' drops a hostile SAM site 1.2 km ahead.

- **v647 · 2026-12-17:** Military base turrets now fire real heat-seeking SAMs at passing planes, and at you once you hit the base (pop flares with H); the perimeter fence and gate boom break when you ram or blast them, and bases stay visible from up to 20 km. Try: bases go air; bases sam you; fly viper agl 400.

- **v646 · 2026-12-17:** Integration health check: the Wrath brush's Signature camera no longer jumps when the world re-centres during its pull-back, and the 'earrings' / 'tinnitus' aliases of the earring command are documented.

- **v645 · 2026-12-17:** Landmark labels on the horizon now stack instead of piling on top of each other: the nearer one keeps its spot, the others lift above it with a stem down to their landmark. Look toward the mountains while driving to see it.

- **v644 · 2026-12-17:** Pastel Sugarlands comes alive: every lake there fizzes cola, lime or berry and ERUPTS when a car, bomb or plane falls in (5–12 foam columns up to 200 m, throwing cars into the sky); lollipop discs pop off and roll away like wheels; blasts make the candy jiggle. Try: soda go car; gas; wait 4; geyser (or God → Chaos → Pastel Sugarlands).

- **v643 · 2026-12-17:** Planes above ~2.2 km leave contrails that hang for 90 s (pink at sunset), hard pulls in humid air spin wingtip vortices, jets near Mach 1 wear a vapour cone and the boom's ground carpet shatters windows and knocks people flat on low passes. Try: boompass 45 1.3 on a downtown street, smoke rainbow, or GOD → World → Air → Smoke trails.

- **v642 · 2026-12-17:** Debug leak guard now names despawned fleet vehicles, truck rigs, showroom sites and car debris that stay in memory: run 'mem alive' after a cleanup with ?debug.

- **v641 · 2026-12-17:** Big moments off-screen (plane crashes, collapses, giant meteors, nukes, tornadoes) now pop up as a live TV inset top-left: ' (à) or click takes the feed, hold swaps views, \ (ù) opens the 2×2 Multicam wall; the biggest get a full-screen BREAKING takeover. Try: feeds show last, or Tab → World → Camera.

- **v640 · 2026-12-17:** Your best ski-jump distance (the hill record shown after every landing and in the alpine command) now survives reloads.

- **v639 · 2026-12-17:** Driftcity's 30 towers can now fall: blast or crash into one and it topples in pieces across the runway, knocking its neighbours over like dominoes; the rubble rides the floating city. Try God menu → World → Ships → 'Driftcity: domino the skyline' or the command 'driftcity domino'.

- **v638 · 2026-12-17:** The streets hide gas mains: blow up a manhole and a line of fire geysers races down the boulevard, covers flying, cars flipping; countryside pipelines zip fireballs to storage spheres that BLEVE. Try: gas lines on, gas ignite nearest, pipeline go then pipeline ignite nearest, or Tab > Spawn > Gas leak and scrape a wall.

- **v637 · 2026-12-17:** Tab → World → Alpine puts your car on the ski jump's gate, cuts the cable car or sets off an avalanche on the pass. The jump's landing hill now has distance lines every 50 m (the 300 m line is red) and its side walls show from the deck.

- **v636 · 2026-12-17:** The leak.mjs torture loops now run with an empty sky, re-check a failing end sample and list the src lines holding the heap since the baseline (perf/leak-<mode>.json 'retained'). Dev tooling only, nothing changes in game.

- **v635 · 2026-12-17:** Every military airfield is now a fort: tanks to steal by the gate (F / TAKE THE TANK), jets in arched hangars whose roofs fold in, turning radars, bunkers, and ammo dumps that cook off for 20 s before a mushroom fireball flattens the watchtowers. Try: Tab ▸ World ▸ Military bases, or the command 'tank at nearest'.

- **v634 · 2026-12-17:** Ring 3 east-south-east is now Pastel Sugarlands: pink sugar dunes, stacked layer-cake mountains with dripping icing (the Great Layer Cake has a cherry on top), lollipop groves, gumdrops, candy canes, marshmallow boulders, jelly cubes, cupcake villages and cotton-candy farms. Try: biome go candy (or Teleport → Biomes).

- **v633 · 2026-12-17:** Land jets on the Dominion: the hook drops by itself, catch a wire for a slow-mo TRAPPED beat, then full throttle taxis you to a catapult. Try 'carrier land' (autopilot flies the approach) or God menu → World → Ships → 'Me: trap landing'. Cook-off jets now blow apart into real wreck pieces.

- **v632 · 2026-12-17:** Every blast now has a deep sub rumble that arrives late with the boom; a close blast muffles the world, rings your ears and rains glass; bullet time stretches every sound into a low roar with a heartbeat; jet / meteor sonic booms crack late and shake the camera; airliners whoosh past. Try: blast huge ahead 1000, then blast huge ahead 40 (Settings → Audio → Cinematic mix / Ear ringing).

- **v631 · 2026-12-17:** After R the respawned car no longer shows up behind leftover cinematic letterbox bars: the director's bars drop at once on every reset. Try it: X, wait 2 s, R.

- **v630 · 2026-12-17:** The alps (ring 1, north) get larch forests, mountain huts and ski resorts: chalets and hotels that collapse, a 276 m CAR SKI JUMP that throws you 250–350 m over the valley (type skijump, or Teleport → Places → Ski jump) and a cable car whose ropes you can shoot or cut (cable cut) to drop the cabins hundreds of metres.

- **v629 · 2026-12-17:** The Dominion supercarrier now has a deck crew (they cheer launches, run from blasts), rotating point-defence turret heads, catapult hiss/roar/thump sounds, and parked jets you can actually crash your car into. Try: teleport to 'ships.dominion.deck', then 'carrier launch 4'.

- **v628 · 2026-12-17:** Rift scars from the Wrath brush now sink to the trench floor and keep a magma glow for about a minute. Try: wrath rift ahead 500 across; wrath go

- **v627 · 2026-12-17:** God → Chaos → ☢ APOCALYPSE now starts after a 2 s hold (ring fills). The big 'APOCALYPSE IN 3' countdown with CANCEL lives on as the command 'apocalypse arm 3 skycrack titles on'.

- **v626 · 2026-12-17:** New god tool: press ; (ò) or Tab → Chaos → Wrath brush, drag a line on the ground, pick one of 8 powers (1–8: Rift, Firewall, Lightning fence, Meteor stitch, Tornado path, Force wall, Sinkholes, Airstrike) and hit Enter: it runs along your stroke as a travelling front. Words too (T), and map lines get Rift / Firewall / … actions. Try: wrath rift ahead 600 across; wrath go

- **v625 · 2026-12-17:** The bone wastes got a Weeping Skull (water arcs from both eye sockets, shoot near it and it sobs: weepingskull go), a bone-road toll gate (roll up slowly to pay a tooth, or smash the femur boom: tollgate smash), a real demolition derby inside the Skull Arena (bones derby), ash plumes that stand on the horizon for minutes, and moaning wind with ribs that whistle as you pass. God menu → Chaos → Bone wastes.

- **v624 · 2026-12-17:** `catapult` (Tab → World → Ships: Me: jet on the catapult) puts you in a jet on the Dominion's bow catapult, launched after 3 s; R at the Dominion's helm brings the 24 parked jets back.

- **v623 · 2026-12-17:** The memory torture loops (scripts/perf/leak.mjs) now wait in game time and for the world to finish loading before measuring, so a slow machine reads INCONCLUSIVE instead of a false leak; spawned objects are charged to the feature that made them in `mem events`.

- **v622 · 2026-12-17:** Big blasts, nukes, burning wrecks, collapses, meteors and wildfires now leave smoke columns, mushrooms and dust plumes you can see from 10 km for minutes (they glow at night and persist after reset). Try: plume smoke ahead 2500, then climb; god menu World → Clear smoke plumes or 'plumes clear' removes them.

- **v621 · 2026-12-17:** A 1.6 km floating city sails the far seas: 30 towers, a harbour and a 1,200 m runway you can land on (Tab → Teleport → Driftcity / Driftcity runway approach). Also: the Dominion's point defence (`carrier defence on`, Tab → World → Ships).

- **v620 · 2026-12-17:** Islands within 1.5 km of the coast now get a causeway 30% of the time: a low trestle over the waves with a humpback arch, ending at a viewpoint on the island. Try it: god menu World → Roads → "Drive the causeway to the nearest island" (or drive road causeway).

- **v619 · 2026-12-17:** Developer tool: `mem` (alias `memory`) prints the memory counters (heap, GPU, physics, scene objects, event handlers); `mem base` then `mem diff` shows what grew and who owns it, `mem alive` lists despawned objects still held. The ?debug panel has a live Memory section; scripts/perf/leak.mjs runs the explode / teleport / become / spawn / flight torture loops.

- **v618 · 2026-12-17:** The Dominion supercarrier has 24 jets on deck: F next to one (or `jet catapult`) taxis you onto a catapult, full throttle flings you off the bow at 75 m/s. Tab → World → Ships: launch all (6 jets form a vee), carrier strike, and `carrier cookoff` sets the deck park cooking off.

- **v617 · 2026-12-17:** Explosions now pop building windows at the speed of sound (a ring of breaking glass racing outward), bullets and crashes break the windows they hit, glass towers pour glass waterfalls, and broken windows stay as jagged holes that glow warm at night. Try Tab ▸ World ▸ Destruction ▸ Shatter wave, or 'night; teleport city.downtown; glass wave r 500'.

- **v616 · 2026-12-17:** Water on fire now boils off in a white steam plume with a hiss, and it also cancels a crater's pending cook-offs. Try it: blast huge ahead 120, then blast douse ahead 120 r 60 (R06 fire trucks do this on their own). Police light bars can now borrow a spare fx light at night.

- **v615 · 2026-12-17:** Endpoint: the Bone wastes' Rib Organ is documented (fly fast past the ribs to play them).

- **v614 · 2026-12-17:** Phones draw far less of the city's highway ring and distant airports (culled per 128 m cell, max 2 remote airports within 8 km, silhouettes within 4 km); desktop also gets per-cell highway culling. Nothing to press: drive downtown on a phone.

- **v613 · 2026-12-17:** Fly or drive fast past the giant ribs in the Bone wastes and each one sings its note and lights up: a slalom through a rib cage plays a tune. Cage ribs are now ~100 m apart for jet slaloms. Try: ribs go air viper speed 190.

- **v612 · 2026-12-17:** Standing near a huge water impact? Its spray curtain or dome now comes down on you as a short downpour, and free ships rise and fall as the ring waves pass. Try: splash cataclysm ahead 400.

- **v611 · 2026-12-17:** Planned: a Wrath brush that paints rifts, firewalls, lightning and meteors along your strokes; live picture-in-picture news feeds of off-screen disasters; time loops where you crash into your own past takes.

- **v610 · 2026-12-17:** Water fights back: every splash is now classed small/big/huge/cataclysm with spray curtains, a 900 m column + spray dome for meteors and nukes on the sea, flying fish, steam and real ring waves rolling to the shore; planes skip on their belly. Try: splash cataclysm in lake, or skip car speed 45.

- **v609 · 2026-12-17:** A 450 m mega-liner (two 20-deck towers, a tree canyon, glass dome, waterpark) and the 420 m Dominion supercarrier now sail home loops at sea: Tab → Teleport → Colossus Aurelia / Dominion, or Spawn → Ships. H at the Aurelia's helm (or `megahorn`) = the MEGAHORN.

- **v608 · 2026-12-17:** B17 Bone wastes: a grey-orange ash desert under an orange sky with giant skeletons (serpent spines, kilometre-tall rib cages, winged ones) whose ribs ring like bells and whose spines collapse vertebra by vertebra; tar pits that swallow cars, ash plumes, the drivable Spine Bridge and the Skull Arena. Try: ribs go air viper speed 190; skeleton collapse nearest (or God menu → Chaos → Bone wastes).

- **v607 · 2026-12-17:** R06: police cars steer within their tyres' grip at speed, so they stay on your tail at 200+ km/h instead of spinning out. Try: wanted 3 on a highway.

- **v606 · 2026-12-16:** Health check: the BOMBER CAM no longer jumps 128 m when the world re-centres mid-run (try: bomber run downtown); the bombers / stormcrow / clonearmy command aliases are now documented.

- **v605 · 2026-12-16:** Wonder labels and the discovery catalog no longer stall a frame after teleports or big explosions on phones: place lists load one source per frame and the ridge check uses cheap terrain. Nothing to press, just smoother horizon labels.

- **v604 · 2026-12-16:** Railways draw all lines in 4 calls (near / mid / far track LODs + one earthworks mesh), distant trains become simple livery boxes, and phones draw rails only up to the fog; the background line survey is now time-budgeted (no more frame spikes on phones). Try: train go, then fly away and watch the line fade into cheaper LODs.

- **v603 · 2026-12-16:** R06: two police cars slamming into each other near you trigger a PILE-UP slow-mo beat; at wanted 5 roadblocks add a barricade of parked buses. Try: wanted 5, then brake hard in front of the chasing line.

- **v602 · 2026-12-16:** Phones now draw distant terrain and trees with coarser detail (smaller fine-detail ring, slower view growth when flying, cap 5.5 km), cutting terrain triangles on hero / heli / ship views. Desktop is unchanged.

- **v601 · 2026-12-16:** R06: at wanted 3 roadblocks wait across the road ahead (smash through: barriers and cones fly); after huge blasts, plane crashes and pileups a fire truck, ambulance and cruiser race in, park around the wreck and firefighters hose the fires out; at wanted 4 a police chopper sweeps a searchlight over you at night, a news chopper circles big crashes. Try: wanted 3, roadblock, emergency, newschopper.

- **v600 · 2026-12-16:** The map now names every island of the ocean with its type icon (🌋 volcanic, 🏖️ sandbar, 🏨 resort, 🗼 cliff, 🏝️ archipelago): zoom out on the Map (N) and tap one for its card, or run map island volcanic.

- **v599 · 2026-12-16:** Every resort island now has a real airport (1.6 km runway on a level pad, apron with jets, terminal, tower): 'island resort airstrip', then 'airport takeoff isl.<key>'. Resort and cliff islands get a 20 m deep ferry quay: Teleport → Islands → '<name> ferry quay' or 'island resort ferry'.

- **v598 · 2026-12-16:** On phones the sky traffic keeps half as many real planes and swaps them for impostors beyond ~2.5 km (desktop unchanged); a quality drop now trims the real-plane tier at once.

- **v597 · 2026-12-16:** Battery saver (Settings → Graphics, or the battery command) now keeps physics at 60 steps per second even when a 30 fps frame runs long; the daily phone tour checks every menu and mode.

- **v596 · 2026-12-16:** Codex for vehicle weapon mounts now points at the garage Weapons tab and the Armed chasers button.

- **v595 · 2026-12-16:** Semis can carry a second turret on the trailer roof: drive a rig, then Tab ▸ Weapons ▸ Vehicle mounts ▸ Trailer deck (or 'mount set deck turret'). It fires with the minigun and watches your back when idle.

- **v594 · 2026-12-16:** Bomber runs keep every bomb's damage but share fireballs between neighbours (about 30 per run) for smoother frame times.

- **v593 · 2026-12-16:** Static crowds now scale down on phones with the mobile tier (×0.5, max 1200); 'people count' shows drawn/budget.

- **v592 · 2026-12-16:** Lane notes for the Stormcrow bomber runs (no gameplay change).

- **v591 · 2026-12-16:** Open the map (N), pick a spot or place: 'Clone army here' sends a hero clone army there (or redirects the live one). Clone ki blasts now never exceed the global cap.

- **v590 · 2026-12-16:** The garage has a new Weapons tab: pick a preset or a turret, missile pod, hood guns, mine dropper, plough or spikes and watch it bolt onto your car on the turntable. Bonus: the spike bar now skewers cones and bins for 2 s.

- **v589 · 2026-12-16:** Become → Planes → Stormcrow B-12: ALT (I / right mouse) opens the clamshell bomb bay, hold FIRE to stream 250 kg bombs with a CCIP fall line on the sight; X05's carpet bombing now sends the bomber too.

- **v588 · 2026-12-16:** R06: cause chaos (crash into traffic, run people over, blow things up) and police cruisers with flashing light bars and sirens chase you; level 2+ they PIT-ram your rear wheel, level 4 vans box you in, level 5 an armoured truck rams. Try: wanted 3 (or Tab → World → Police / Wanted level); siren dots under the top bar.

- **v587 · 2026-12-16:** Jump out of anything: F at the door of a flying airliner/jumbo (passengers jump with you in a ring), or 'jump agl 3000'. Space = wingsuit (fly close to the rock for close passes, ram a car = human missile), Space/G = chute, S flares, X cuts away, F = a plane again; walk off any roof to base jump.

- **v586 · 2026-12-16:** Up to 100 copies of the ki hero or your character blink in round you and attack the crosshair or a place: ki volleys, punches through towers, car uppercuts, Nova Beams; character clones charge traffic and ragdoll. Tab → Spawn → Clone army (U repeats), clones finale = the Army Orb, clones dismiss = salute + blink out; phones: CLONES chip.

- **v585 · 2026-12-16:** Integration health check: the game boots without errors on desktop and phone; command aliases armageddon, endoftheworld, damagecounter and heliramp are now in the docs.

- **v584 · 2026-12-16:** Cars can now carry weapon mounts too: Tab ▸ Weapons ▸ Vehicle mounts ▸ Armed chasers (or 'mount chase mixed 4') spawns pursuers with roof turrets, missile pods, hood guns, mine droppers and ploughs that shoot at you from their visible hardware.

- **v583 · 2026-12-16:** New heavy bomber with two Viper escorts walks a string of bombs down any line, filmed by the BOMBER CAM; the last bomb is a dud, and shooting it down mid-run sets off the whole bay. Try Tab → Chaos → Airstrikes → Call a bomber (draw on the map), or the command: bomber run downtown heading 90 length 1200.

- **v582 · 2026-12-16:** Cliff islands now have a red-and-white lighthouse (beam at night) that topples into the sea when hit; resort islands get pastel hotel towers that topple, glowing pools, a marina and an asphalt runway with lights. Try: island lighthouse air; fly jumbo target lighthouse in 10 — or: land sandbar.

- **v581 · 2026-12-16:** Phones draw a slightly nearer city (view x0.7, props x0.65) to stay near the 300k-triangle budget; the daily phone tour (scripts/perf/mobile-tour.mjs) screenshots every touch layout, checks button overlaps and measures the city drive. Try 'phone' to see the tier.

- **v580 · 2026-12-16:** Car parts left behind now settle into charred rubble that stays for the session, burnt-out traffic wrecks are no longer despawned, and debris follows the shared physics budget. God menu 'Clean up world' (or the cleanup command) clears debris, car-part rubble and wrecks.

- **v579 · 2026-12-16:** Phones now run half the traffic caps (cars, physical/kinematic bodies, detailed cars) to fit the mobile budget; see the limits in use with 'fstate traffic' (caps).

- **v578 · 2026-12-16:** Performance: all seven towers now draw in 3 calls (was up to 32) and the city ground streams through one batched draw (was 18–28); towers still topple the same way when you crash into them.

- **v577 · 2026-12-16:** Cars no longer reset when they drop into deep canyons or abysses below sea level: the out-of-world reset now follows the ground (60 m under it). Near walls steeper than 60° the car gets extra collision prediction so it can't slip through mountain faces at speed.

- **v576 · 2026-12-16:** God-menu buttons can now ask for a hold: press and hold Chaos → ☢ APOCALYPSE for 2 s (mouse, touch, Enter or pad A) while a red ring fills and the card trembles; let go early and nothing happens.

- **v575 · 2026-12-16:** Developer-only: the draw audit now shows the giants' near / mid / far materials by band name ('draws flags'), and explains why they stay separate (each band has its own fade uniforms). No visual change.

- **v574 · 2026-12-16:** Every car's four wheels now draw as two instanced meshes (tyres + rims) instead of eight, and lamps share the rim material: about 6 fewer draw calls per car. Try 'draws vehicle' or 'xray on'; wheels still fly off on 'wreck wheel'.

- **v573 · 2026-12-16:** Sunbathers and a volleyball game now fill every Halcyon beach outside the city: the promenade east and west, Ferry Cove, Harbour Sands and the far-shore landing. They film when a crane falls or a ferry sinks. Try: teleport beach (or the beaches command, 'beaches go far').

- **v572 · 2026-12-16:** Phones get their own tier (fewer people/fragments, nearer far view, 1024 shadows), Settings → Graphics → Battery saver (30 fps, physics 60 Hz), haptic blasts on Android that arrive with the shock front, and 'Tap to restore' after a GPU reset. Commands: phone, quality, battery, gpu, haptics.

- **v571 · 2026-12-16:** Towns and villages now have crowds: people fill the square round the fountain and window-shop in front of most stores; topple a water tower (towns flood) and they film it, then run from the wave. Try: towns go, then walk the main street.

- **v570 · 2026-12-16:** Painted people (crowd brush) now react like the city crowd: they film big moments, cheer far blasts, flee 'people panic' waves and do the stadium wave. Paint a block (Tab → Spawn → Crowd brush), then type 'crowd wave', 'crowd film' (they film you) or 'people wave'.

- **v569 · 2026-12-16:** Crashed plane pieces and beached ship hulks resting on land now become permanent static rubble (cheap instanced graveyard) instead of vanishing; a big blast (30 m+) throws them again, and 'cleanup' / god menu Clean up world clears them. Crash a plane on land, fly away and come back.

- **v568 · 2026-12-16:** Country roads get pocket kickers, stunt parks (14 m loop, half-pipe, corkscrew, step-up) and 20 m launch ramps aimed at landmarks, some rigged to blow behind you. Try: ramp aimed speed 85 (or God menu → World → Stunt ramps; ramps lists them).

- **v567 · 2026-12-16:** Derailed container trains now throw real corrugated shipping containers (physics bodies you can shove and blast), and sliding wagons mow down trees; running locos clear trees on the line. Try: train spawn container cars 16 speed 110; train block 500.

- **v566 · 2026-12-16:** God → Chaos → ☢ APOCALYPSE (or `apocalypse start 2 moonfall titles on`): 130 s of scripted end of the world — red sky and a black sun, walking lightning, meteor showers, tornadoes, falling planes, eruptions, three nukes on the horizon, a tsunami, then the moon cracks and a piece of it falls (finales: moonfall, sky crack, quiet).

- **v565 · 2026-12-16:** Rock ledges now jut 40–120 m over the desert canyons: drive out to the tip, or blow one and it tips into the canyon with the rim's boulders behind it ('ledge go', 'ledge break'). Fly a jet low and fast past a rock wall and your sonic boom shakes rockfalls loose behind you (try 'arch fly; power full').

- **v564 · 2026-12-16:** Ragdoll counts now follow the physics budget (32/64/256 by quality, more with Heavy Metal), and god menu 'Clean up world' / the cleanup command clears lying bodies too.

- **v563 · 2026-12-16:** Railway viaducts now come down (D03): blow a pier and the spans swing down with the wagons on them (Tab ▸ Chaos ▸ Trains ▸ Viaduct collapse, or train viaduct). Two new lines: the straight 13 km Express Line where the express hits 300 km/h (train express) and the Summit Railway climbing the mountain at 4 % (train mountain ride = a gravity runaway).

- **v562 · 2026-12-16:** Lane notes for bookmarks on the map.

- **v561 · 2026-12-16:** Perf: an intact plane (jumbo included) now renders as one mesh plus one shadow draw at every distance (parts split off only when it breaks), and every far sky-traffic plane renders in a single batched draw. Nothing to press: fly the jumbo or watch busy skies, same look, fewer draw calls.

- **v560 · 2026-12-16:** Every bookmark is now a lilac 🔖 pin on the map (N): its card's Open moment replays the whole scene. Bookmarks also keep your camera view, and very long links drop spawned objects first.

- **v559 · 2026-12-16:** Filming crowds now twinkle with phone camera flashes (best at night), and fans in stands scramble along their rows when panic hits. Try `night; people film`.

- **v558 · 2026-12-16:** Integration health check: free-cam aliases fcam and bulletsweep are now documented; small tornado allocation fix.

- **v557 · 2026-12-16:** A just-for-fun dollar tally of your wreckage: rolling slot-machine digits, cars/buildings/planes/people/cows tickers, CHAIN ×n, fanfare + confetti at $1M/$1B/$1T and an itemized receipt with adjuster stamps. Turn it on in Tab → World → Damage counter, or `counter on`.

- **v556 · 2026-12-16:** Beaches now have sunbathers and a volleyball game, big panics (60+ people) shove bins and cones along the runners' paths, and crowds get a swelling scream / cheer roar. Other features can fill stands and plazas with npcs.addCrowdArea. Try `people panic downtown r 20` with `people density 3`.

- **v555 · 2026-12-16:** Dark cave mouths now open in the red desert's canyon walls (real cut ground with a rock roof: drive in with 'cave go'). Craters, trenches and new calderas/slabs wear fresh churned earth, and scars past the 96th no longer heal: they settle into the ground for good.

- **v554 · 2026-12-16:** Parked helicopters on far helipads now wait for the ground to load instead of falling through; NEWS CAM ticker is rate-limited during huge chains. Try: heli mantis agl 120 over city; tailrotor off.

- **v553 · 2026-12-16:** Developer notes for the draw-call audit (no gameplay change).

- **v552 · 2026-12-16:** Fly the Skyline (heli skyline) and press G (phone NEWS): a live news-chopper camera locks on what you point at, with a LIVE · BREAKING lower third and a ticker of the latest destruction ('newscam on last'). Atlas: G lowers the ramp, ALT drops cars and crates ('cargo 8'); helipads now have a parked heli.

- **v551 · 2026-12-16:** `draws <owner>` (e.g. `draws traffic`) shows what one feature draws (object paths, draw counts) and its flags, so each lane can see where its draw calls go.

- **v550 · 2026-12-16:** Blow up a steep mountainside (any explosion ≥ 8 m on snow ≥ 24° / rock ≥ 28°) and it comes down: a crack, a racing powder cloud or bouncing boulders, then a deposit that buries the road (and your car). Try it: Tab → Chaos → Avalanches & landslides → "Try it: outrun an avalanche", or FACE RELEASE at the crosshair; command `slide try snow`.

- **v549 · 2026-12-16:** Big blasts and crashes now make distant people turn and film them (phone screens glow at night), the concert cheers far explosions, onlookers form a ring round wrecks 12 s later, and flying low over the concert starts the wave. Try `people film`, `people wave`, `people gather here`.

- **v548 · 2026-12-16:** In a fast derailment the 8 t containers now fly off the flat cars spinning like dice and some burst into crates. Try: Tab ▸ Chaos ▸ Trains ▸ Freight vs tanker truck (or train spawn container cars 16 speed 110; train block 500).

- **v547 · 2026-12-16:** Sky rain meshes cost no draw calls when the sky is dry. Try: rain cows for 30.

- **v546 · 2026-12-16:** Natural stone arches (200–600 m) now span the red desert's canyons: fly under them, or blow the keystone and the span crashes down in 3 pieces. Blasts and crashes near steep rock faces set off rockfalls. Try: arch go / arch fly, arch collapse, rockfall, or Teleport → Places → Great Arch.

- **v545 · 2026-12-16:** Cars, cows, grand pianos or explosive barrels rain from the sky for 15-60 s, with growing landing shadows and a giant finale object. Tab → Time & Weather → It's raining…, or the command: rain pianos for 30.

- **v544 · 2026-12-16:** Where a road crosses the Lakeside Loop the line now dips to the road: a crossing with crossbucks, blinking red lamps and barrier arms that drop when a train comes. Try: train go, then train spawn freight and watch the arms come down.

- **v543 · 2026-12-16:** New developer tools: `draws` lists every draw call by the feature that made it and flags waste (instance me, share me, too many shadow casters, over budget); `xray on` (or ?xray) tints the world by owner with floating draw counts and red boxes around meshes that should be instanced. ?debug panel: new Draws section.

- **v542 · 2026-12-16:** Thousands of people: shop fronts and plazas fill up (far crowds are tiny animated stick people), and explosions now send panic rolling outward as a wave, street after street; the fled walk back 20 s later. God menu → World → People density 0.5–3×, or `people density 3` / `people panic`.

- **v541 · 2026-12-16:** Internal notes only, no gameplay change.

- **v540 · 2026-12-16:** Crashed traffic cars now settle into cheap static wrecks under the global physics budget, and 'Clean up world' (god menu or the cleanup command) tows every traffic wreck too.

- **v539 · 2026-12-16:** Three flyable helicopters: Become → Helicopters (or 'heli mantis'), Spawn → Helicopters, F to board a parked one. W/S/A/D lean, Space/Ctrl up/down, Q/E yaw, Shift dash; shoot the tail rotor for a spin-out, clip anything with the rotor and the blades fly off slicing ('rotor strike').

- **v538 · 2026-12-16:** Internal notes for the biome road styles (no gameplay change).

- **v537 · 2026-12-16:** Each bay of a plank-and-chain bridge hangs from two chains you can shoot or blast: cut one for a warning, cut both and the deck between the towers drops. Try: god menu World → Roads → 'Chain bridge between the floating isles', stop on the deck, then fire at the chains.

- **v536 · 2026-12-16:** A 9 km rail loop north-east of the city with freight, passenger and express trains. Tab ▸ Become ▸ Other ▸ Locomotive to drive one (W/S lever, Space e-brake, H horn, V runaway), or Tab ▸ Chaos ▸ Trains ▸ Freight vs tanker truck to watch one plough a tanker and fold into an accordion.

- **v535 · 2026-12-16:** Where roads of two biome styles meet, their colours (pavement, lines, verges) now blend over 200 m into the junction instead of switching abruptly. Drive any road across a biome border to see it (roadstyle tells you which style you are on).

- **v534 · 2026-12-16:** Bridges now match their biome: glowing crystal-arch bridges (blow one up: a fracture net glows through the blocks and the arch bursts into glittering shards), bone-arch spines, icicle-hung ice bridges, plank decks hanging from swaying chains between timber towers. Try: god menu World → Roads → 'Crystal-arch bridge' or drive style chain bridge.

- **v533 · 2026-12-16:** The alps now rise 2–5 km with 6 km needle peaks, glaciers and snow above 2.2 km; the red desert is terraced table land cut by 1 km deep canyons with banded strata walls. Try: teleport relief.summit or relief.canyon (Teleport → Places), and the new 'relief' command.

- **v532 · 2026-12-16:** Gravity zones now wake far-away settled wrecks so they float with everything else, and the Heavy Metal physics preset raises the whole physics body budget (×1.5). Try: god menu → Physics → Heavy Metal, or 'gravity zone' on a wreck field.

- **v531 · 2026-12-16:** F2 detaches the camera: HUD off, time at 10 % (Space freezes), fly anywhere with an exact lens, dutch roll, depth of field, 8 film looks, aspect masks and PNG screenshots (Enter); B = 360° bullet-time sweep around the nearest explosion, T = a drone that orbits you while you drive. Also in GOD → World → Camera; commands freecam / photo / drone / sweep / shot.

- **v530 · 2026-12-16:** Lane notes for tornadoes (no gameplay change).

- **v529 · 2026-12-16:** F07: tornadoes touch down out of a green-grey storm, suck up cars (yours too), debris, people and cows, and fling them hundreds of metres; firenado over fires, waterspout over water. Tab → Spawn → Tornadoes or Tab → Chaos → Tornado (size, chase me, FIRENADO); command 'tornado big ahead 400 chase'.

- **v528 · 2026-12-16:** The red 'duplicate agent command landmarks' overlay on every load is gone: the wonders catalogue list is now `sights [kind]` (`landmarks arch` still works), `landmarks [n]` lists terrain landmarks.

- **v527 · 2026-12-16:** Roads now take the look of their biome: translucent ice roads with snow poles (tyres slide like on snow), glowing pink/cyan crystal roads with shard clusters, red/white candy-stripe roads with candy canes and lollipop lamps, bone roads under giant ribs, plank roads with chain rails, timber roads with glowing mushroom lamps. Try: god menu World → Roads → 'Drive a biome road style', or drive style candy speed 40.

- **v526 · 2026-12-16:** Physics budget documentation for every lane (track / bury / collider streaming); no gameplay change. Try 'bodies' to see the live counters.

- **v525 · 2026-12-16:** A Sky Orb burst now tears a cloud-free disc through the cumulus deck (rim clouds shoved out into a ring wall) that knits shut over a minute. Try it from the air: command cloudhole 600 60 (also cloudhole at x z, status, clear).

- **v524 · 2026-12-16:** Settled wrecks can now become instanced static rubble that stays for the whole session (a 30 m+ blast throws them into the air again), and city building collisions stream with distance. Type 'bodies' to see awake / frozen / graveyard counts; 'cleanup' or god menu World > Physics > Clean up world clears it.

- **v523 · 2026-12-16:** In the character editor (Tab → Become → My characters) the Aura tab now wraps your character in its aura colour live; Randomize ends in a cheer and Save gets a wave.

- **v522 · 2026-12-16:** Character editor: Tab → Become → My characters (or look edit). Build a person (height, face, 7 hairstyles, outfits, beanie / helmet, a cape that flutters, aura colour), save 12, share a GCAC1 code (?char= in links), become them on foot or as the hero, and hit CRASH TEST for a slow-mo hatchback hit.

- **v521 · 2026-12-16:** The Landmarks Codex page now covers ruin stumps, levelled pads and the violet / jungle structure landmarks.

- **v520 · 2026-12-16:** Cooling towers, pyramids, skulls and grain elevators now stand on levelled terrain pads cut into the slope (every LOD to the horizon). Try: landmark go pyramid car.

- **v519 · 2026-12-16:** Storm roads now have lightning rods every 100 m and the bolts walk along the shoulders beside you; from outside, the realm shows as a black 3 km wall of cloud flickering on the horizon. Try: storm go car, drive.

- **v518 · 2026-12-16:** Every moving body is now budgeted: over the quality cap the farthest, least important bodies sleep, settled wrecks freeze in place for the whole session and fly again when a blast or your car hits them; heavy physics turns into slight slow-mo instead of stutter. Try: blow up a convoy, then type 'bodies' (or god menu World > Physics > Clean up world).

- **v517 · 2026-12-16:** Replays now also show you on foot: the walker's pose is recorded and replayed (crash, run, get blown up, then Enter on the 🎬 REPLAY prompt).

- **v516 · 2026-12-16:** The gravity gun (Tools → Gravity gun, hold ALT) now lifts cows, sheep and other farm animals (legs flailing in the beam, they bounce off walls when thrown; a fully charged cow punches through), tears forest trees out by the roots and rips street signs and lamps out of the pavement. Try god menu Weapons → Gravity gun → 8 cows to levitate, or the command gravitygun farm.

- **v515 · 2026-12-16:** After any big crash (car, hero, truck, chaos) a 🎬 REPLAY prompt shows for 6 s (Enter / pad X / tap): an auto-edited replay plays chase → low ground lens with 0.25× slow-mo on the hit → top shot with a glowing ghost trail → title card. C = next angle (twice in the ground shot = again, closer at 0.1×), S save, E export a WebM; Tab → World → Camera → Auto replay.

- **v514 · 2026-12-16:** Lavender Arches, Pillar Gardens and half the jungle rope bridges are now named landmarks with beacons, Teleport entries and horizon silhouettes; collapse one and it joins the ruin log. Try: biome go violet, then landmarks.

- **v513 · 2026-12-16:** Notes only: every S05 town already gets one S04 car showroom on its main street (wired in S04-b).

- **v512 · 2026-12-16:** Lane notes for the bridges & dams polish (no gameplay change).

- **v511 · 2026-12-16:** Topple a sea-crossing tower (bridge break pylon): its main span now unzips into the sea piece by piece and a suspension bridge's cut cables whip; 'bridge ram' (Tab ▸ World ▸ Bridges ▸ Ram a pier with a ship) sends a ship into a pier. Dam floods are real water now (your car floats down the valley) and dams stay visible from 20 km.

- **v510 · 2026-12-16:** A 1.2 km dead tree of charred wood and glowing blue glass now stands in the storm realm, struck every few seconds while you are near; hit it hard enough and it falls a kilometre. Try: storm tree go, then storm tree fell.

- **v509 · 2026-12-16:** Wildfire's fallback sound now yields to the cinematic fire audio (F11), which follows the fire whirl's howl; try: burn ahead 45 r 40; burn whirl.

- **v508 · 2026-12-16:** Lane notes for the showroom polish (no gameplay change).

- **v507 · 2026-12-16:** Every landmark silhouette past 2.5 km now draws in two batched calls, and shattered landmarks leave a sooty ruin stump on the horizon whose embers glow at night. Try: landmark fell skull, then fly 1 km away and look back.

- **v506 · 2026-12-16:** Every S05 town now has its own glass car showroom on the main street (named after the town), with ramps up from the street: smash through it or drive in at the side door. Try: towns go; wait 3; showroom go nearest; showroom smash.

- **v505 · 2026-12-16:** Iron-rock anvils now float 300–1,500 m over the storm realm with live arcs between close pairs: fly through an Anvil Gate and a bolt is guaranteed, shoot an anvil and it falls a kilometre onto the plain. Try: anvilgate go viper speed 220, or anvil drop nearest.

- **v504 · 2026-12-16:** Lane notes for the gravity gun (no gameplay change).

- **v503 · 2026-12-16:** New tool in the weapon wheel (Tools → Gravity gun, on foot / hero / heli): hold I or right mouse to grab a car, bus, person, wreck piece or a low airliner, wheel = distance, Shift = spin, J / left mouse throws (hold 2 s = 600 km/h with a sonic crack, punches through buildings). Try: gravitygun setup; grab nearest truck; throw at nearest building charge 2.

- **v502 · 2026-12-16:** A full-speed jumbo now brings down any landmark (pyramids, skulls, arches and cooling towers included). Try: landmark go skull; fly jumbo target landmark nearest in 12.

- **v501 · 2026-12-16:** Giant 300–600 m tesla towers now stand in lines across the storm realm, zapping anything within 400 m. Knock one down (or try: tesla go, then tesla topple nearest) and the whole line overloads, tower after tower blowing in blue novas.

- **v500 · 2026-12-16:** Generated cars now have a paint finish: gloss, metallic, matte, pearl or chrome. Pick it on the showroom's new Finish row, or try 'fleet drive limo chrome' / 'fleet finish chrome all'; the paint booth sometimes turns a generated car chrome.

- **v499 · 2026-12-16:** Landmarks now get their horizon labels at the real tower (look at one from afar), radio masts and towers flash red aviation lights at night, and no landmark blocks the airport climb-out or the ferry lane. Try: night; landmark go mast agl 400.

- **v498 · 2026-12-16:** Dams and their reservoirs now stay visible from several kilometres away (same far haze as the terrain); notes for the bridges & dams work.

- **v497 · 2026-12-16:** Every 3 km of the world now holds a named landmark picked by its biome (300 m radio masts, viaducts, windmills, ski jumps, rock arches, temple pyramids, skulls, neon pyramids, sea stacks…), visible from 20 km and destructible. Fly within 2 km for a discovery beacon; bring one down for the ruin log (smoke column, struck-through map pin). Try: landmark random 30, or Tab → Teleport → Landmarks.

- **v496 · 2026-12-16:** fly <plane> target <wonder> and the director's 'at' now aim at the landmark itself (e.g. 'fly jumbo target arch' dives at the keystone) via new target/aim provider registries.

- **v495 · 2026-12-16:** The Halcyon mega-bridge's navigation span and about half of the Narrows sea crossings are now suspension bridges: twin portal towers up to 180 m over the deck, sweeping main cables and hangers every 12 m. Topple a tower (bridge break pylon) and its cables and the main span fall into the sea; drive road narrows or drive road halcyon to see one.

- **v494 · 2026-12-16:** Notes for the showroom feature (no gameplay change).

- **v493 · 2026-12-16:** Integration health run: build and desktop smoke pass, every command documented, no new errors; no gameplay change.

- **v492 · 2026-12-16:** The freeze bomb now freezes people too: standing people become frosted ice statues mid-pose and flying bodies stop dead in the air; ram or blast them to shatter them, or wait for the thaw and they crumple. Try: ragdoll here 40 25; ragdoll freeze; then ragdoll blast speed 30.

- **v491 · 2026-12-16:** The showroom hall is now destructible part by part: crash through a wall, and without support the roof slabs crush the turning display cars (try: showroom collapse). The Showroom tab gained a Weapons row that bolts V08 mounts on your pick as you drive out.

- **v490 · 2026-12-16:** The towers of the sky-high sea crossings now break: ~5 rockets (or bridge break pylon, Tab > World > Bridges > Topple the nearest pylon) and the A-frame pylon falls with its fans of stays while the main span drops into the sea. drive road narrows takes you onto one.

- **v489 · 2026-12-16:** T2 lane notes for Map 2.0 (no game change).

- **v488 · 2026-12-16:** Ring 4 south-east is now a black, glossy storm plain with fulgurite glass sculptures, lightning rods and dead trees; bolts land every 1–2 s and every superbolt fuses a glowing blue glass crater that stays. Try: storm go agl 1500 jumbo, or Tab → Chaos → Storm realm.

- **v487 · 2026-12-16:** Tap any spot or place on the map (N): new buttons 🎭 Be <your last Become pick> here (a jumbo at 3 km over it), ↻ <your last spawn> here (far away you warp there and it is waiting) and 🔖 Bookmark. Commands: map act be|spawn|bookmark <place or x z>.

- **v486 · 2026-12-16:** Lakes above valleys are now held by huge concrete arch dams with a reservoir behind them (nearest ~5 km from the city). Blow the wall (or type dam go; dam break nearest; watch flood, or Tab > World > Dams): the crest cracks, water jets, the centre gives way and a 25 m foaming wave races down the valley, sweeping cars and trees while the lake drains.

- **v485 · 2026-12-16:** Integration health run: build and phone smoke pass, every command documented, no new errors; no gameplay change.

- **v484 · 2026-12-16:** Coastline Motors replaces the old garage building right behind the spawn: a glass showroom with turning display cars, a neon sign and a paint booth. Smash through the glass at speed (showroom smash), drive through the paint booth for a random two-tone job, or stop inside and press F / SHOWROOM to pick ANY vehicle (buses, monster trucks…) on the new Showroom tab and drive out of the side door.

- **v483 · 2026-12-16:** Internal notes for the blink & speed moves (no gameplay change).

- **v482 · 2026-12-16:** People caught by the black-hole bomb are now lifted up into the spinning knot instead of dragged along the ground ('doomsday blackhole here').

- **v481 · 2026-12-16:** Hero (become: hero) gets speed moves: V blinks to the crosshair leaving glowing afterimages, double-tap A/D dodges, holding Shift near the ground = supersonic dash that flips cars and bursts windows in its wake, and V on a car within 60 m = a 5-stop blink barrage that lands every hit at once. Try: hero dash e 6 speed 500 / hero barrage nearest car.

- **v480 · 2026-12-16:** Doomsday page complete: an orbital laser that carves a molten trench, a black-hole bomb that swallows cars and spits them back out, a gravity bomb (everything floats), a freeze bomb (hit a frozen car and it shatters; lakes turn to ice) and a tornado launcher. Weapon wheel (hold Z) or 'laser path airport to beach', 'doomsday blackhole here'.

- **v479 · 2026-12-16:** Map place cards of wonders now show the wonder's picture (painted, or the real frame from your first sighting / its postcard); the card also has Jet there and Crash a jumbo into it.

- **v478 · 2026-12-16:** Horizon labels name every wonder, giant and landmark out there (click / tap one: Take me there in a jet · Crash a jumbo into it); Tab → Teleport → Wonders has thumbnails, ✓ seen and wreck counts; first sight of a wonder plays a postcard. Try: labels on; jet to nearest arch wraith.

- **v477 · 2026-12-16:** Every land now also runs a static boot-order check that catches import cycles that would leave the dev preview stuck at 0 % while loading (invisible to tsc and the build).

- **v476 · 2026-12-16:** Integration health run: strike and crowd-brush cameras stay put across long flights (origin shift), highway/airport workers no longer give up under load, and the doom / holo / volcanodive / crowdbrush aliases are documented.

- **v475 · 2026-12-16:** Internal notes for the neon metropolis polish (no gameplay change).

- **v474 · 2026-12-16:** Neon metropolises now stand on the horizon from up to 36 km away as a glowing skyline (fly out of one and look back: neoncity goto plaza air 900 viper), and their towers are built in a background worker so cities stream in without hitches.

- **v473 · 2026-12-16:** Every nuke is now a staged blast: white-out, shock ring, a mushroom that climbs to 6 km and stays, an EMP that kills streetlights and your engine, a ring of fires. New handheld Sunbreaker (weapon wheel, hold I for the blast radius) and a jet nuke bomb; try 'doomsday nuke downtown' or Tab → Chaos → Doomsday.

- **v472 · 2026-12-16:** The Sky Orb (hero, hold 4) now raises a ring wall of water and rolling crests on the sea that heel over and capsize ships in the ring, blows a volcano apart when thrown down its crater, and leaves its bowl smoking. Try: hero orb drop over the harbour, or hero orb charge 4 at a volcano.

- **v471 · 2026-12-16:** In the neon metropolis a blackout now kills the neon road lines too, and the chaos director can black out the city by blowing a substation (chaos event blackout, or Tab → Chaos → Trigger now → City blackout).

- **v470 · 2026-12-16:** Lane notes for the contraption kit (no gameplay change).

- **v469 · 2026-12-16:** Spawn → Contraptions now also has rows of skyscrapers that fall like dominoes, walls of parked cars, a car cannon (cars, barrels, cows or people), neon boost pads and drive-on trampolines (planes bounce too), and loops hold you on the track. Try: kit towerrow ahead 140 count 12, then ram the first tower; or kit boostpad ahead 12 then kit trampoline ahead 30.

- **v468 · 2026-12-16:** Racetracks (12 cars lapping at 200 km/h that pile into anything they touch, two packed grandstands) and demolition-derby bowls (10 cars ramming nonstop: drive in and they come for you). Tab ▸ World ▸ Arenas, or Chaos ▸ Arenas ▸ Wrong way into the race pack (arena go track wrongway / arena go derby).

- **v467 · 2026-12-16:** Every wildfire now has its own voice from its nearest edge: a breathing roar (louder in wind), crackle, sap pops, trunks splitting, a firestorm rumble under huge fires, fire whirls howl and big fires WHOOMP as they catch. Try: forest fire 300, then fly low over the front (or sound fire / sound whirl).

- **v466 · 2026-12-16:** The 200 m hologram koi over the neon metropolis now renders (its shader failed to compile); the city power cut is 'powercut here|city|restore' (blackout here|city still works, bare 'blackout' stays the plane avionics blackout). Try: neoncity goto plaza air 300, then Tab → Chaos → Neon metropolis.

- **v465 · 2026-12-16:** World editor: cars, vans, buses and trucks from the fleet now rotate (banked, tipped), re-size ×0.1–×10, freeze in BUILD and move without respawning, with exact selection bounds. Place one in the editor and drag its gizmo.

- **v464 · 2026-12-16:** Try this! presets now switch the weather at once (no 8 s blend) and give your own rain, wet roads and snow back exactly when you leave the preset.

- **v463 · 2026-12-16:** Eruptions on volcanic islands now use the island's exact crater rim and floor, so lava fills the real crater. Try: erupt island (the home volcano Sulphurcrown, ~10 km SW of the city).

- **v462 · 2026-12-16:** Fixed a shader error (uNight declared twice) that made rivers and lakes invisible since 'Rivers of liquid light'. Fly or drive to any river and wait for night to see them glow again.

- **v461 · 2026-12-16:** Lanes: big features, new models and textures run at xhigh effort, everything else at high (was max for all).

- **v460 · 2026-12-16:** Forest fires now run on the real wildfire: burning trees crash down and their crowns start new fires across roads and rivers, lookout towers burn and collapse, and burning hay bales leave a trail of fire through the wheat. Try: Tab → Teleport → Biomes → Temperate forest, then type forest fire 300 (or Tab → World → Wildfire).

- **v459 · 2026-12-16:** Wildfire damage ticks and fire events no longer create garbage every call, so big blazes stay smooth. Light one with 'burn ahead 100 r 30' or Tab ▸ World ▸ Wildfire.

- **v458 · 2026-12-16:** New Spawn → Contraptions group and kit command: domino walls (up to 200, line / arc / inward spiral), 10 m bowling pins, barrel pyramids with explosive barrels, fused explosive crates, kicker / mega / curved ramps, loops and half-pipes. Try: kit dominowall ahead 45 count 120 path spiral, then kit ramp ahead 22 and drive in.

- **v457 · 2026-12-16:** Stadiums near every city: 12,000 fans doing the wave, 22 players mid-match, 60 m floodlights and a giant scoreboard hanging on 4 cables. Tab ▸ World ▸ Arenas (or arena go stadium); shoot a cable (arena scoreboard) to drop the board and black out the floodlights, or fly an airliner onto the pitch (Chaos ▸ Arenas ▸ Pitch invasion).

- **v456 · 2026-12-16:** Wildfires now roar and crackle louder the closer and bigger they are, a fire whirl howls and the director films it when it spins up, and charred trees come crashing down in burnt forests. Try: 'burn wind 10; burn ahead 100 r 30; wait 20; burn whirl' (or Tab ▸ Time & Weather ▸ Fire weather).

- **v455 · 2026-12-16:** B27: needles, twisted towers and ringed spires now snap and topple through D03 (a 1 km needle falls for ~15 s, its neon flickering out on the ground), expressway spans drop when a pier dies, and on a deck the light trails around you become real cars you can ram. Try: neoncity goto expressway, then neoncity topple tallest.

- **v454 · 2026-12-16:** Barrels, stacks and pyramids placed in the world editor now freeze exactly in BUILD, move / tilt / scale live without respawning and get tight selection boxes; scale one up (put explosives.barrel ahead 25 scale 6; play; barrels boom) and it goes off like a fuel depot. R in an editor take keeps the layout's barrels, mines and C4.

- **v453 · 2026-12-16:** Lane notes for the islands (no gameplay change).

- **v452 · 2026-12-16:** The volcanic islands now trail a tall steam plume from their crater, leaning with the wind and glowing orange from below after dusk; the home volcano's plume is on the horizon from the city beach. Try: island volcanic air (or Teleport → Islands → the volcano), then time night.

- **v451 · 2026-12-16:** B27: blow the reactor beside the plaza (or any 40 m+ blast, or a substation) and the city's lights die in a wave rolling out at 400 m/s, sparks crackling at the front; every 3 min 1,500 light drones draw a heart, a skull, a koi and your vehicle over the plaza. Try: blackout city, droneshow koi (Chaos → Neon metropolis).

- **v450 · 2026-12-16:** Every sea now has real islands you can drive, land on or crash into: palm archipelagos, smoking-dark volcanic cones with a crater (the home volcano sits ~10 km south-west of the city beach), kilometre-long white sandbars, sheer cliff islands and resort islands with a runway strip. Try Tab → Teleport → Islands, or the commands islands / island volcanic go / island land sandbar then gear (belly slide).

- **v449 · 2026-12-16:** Fires now spread on their own: explosions, napalm, beams, plane crashes and lightning light the ground, the front runs downwind and uphill through forests, wheat and grass, stops at roads and rivers, burns cars and buildings, leaves black scars and leaning smoke columns, and big fires spin up fire whirls. Try Tab ▸ World ▸ Wildfire, or 'burn ahead 100 r 30' / 'burn whirl' / 'burn out'.

- **v448 · 2026-12-16:** Cruise missile impact distances in `strike log` stay right when the world re-centres mid-flight (long drives / far teleports).

- **v447 · 2026-12-16:** Cruise missiles now punch through roofs before they go off and pull up harder over hills; the Sky Lance's ground heave shakes the buildings on it (glass bursts) before the blast; carpet runs get a slow-mo beat on the first bombs. Try `strike cruise here` with the laser on (`laser on`).

- **v446 · 2026-12-16:** B27: a 200 m hologram koi, a 150 m jellyfish and a 400 m dancer over the neon metropolis (fly through one: the screen tears), plus holographic billboards that glitch and burst into giant pixels with their frames falling. Try: neoncity goto plaza air 350 viper, then hologram koi here (or Chaos → Neon metropolis).

- **v445 · 2026-12-16:** Weapon wheel → Tools → 🔴 Laser designator: hold right mouse / I for the red dot, [ ] picks Cruise · Artillery · Carpet · Sky Lance, left mouse / J calls it (also Tab → Chaos → Airstrikes and the map). Try `strike lance here`: a white line falls from the sky, the ground heaves into a 120 m dome, then it bursts; STRIKE CAM films every strike.

- **v444 · 2026-12-16:** Boarding a plane as Kestrel now keeps the cabin controls from the very first frame. Try: hero; hero board new airliner; hero rip wing left.

- **v443 · 2026-12-16:** Inside a plane as Kestrel, a shoulder dash (Shift twice) up the aisle tears every seat row loose and piles them on the front bulkhead until the nose snaps off in front of you; while it breaks up, hold E on a passenger to carry them down to the ground, where they cheer. Try: hero board new jumbo; hero bowl.

- **v442 · 2026-12-16:** Pad players in the World editor: holding D-pad ↓ while flying no longer picks a wheel slot by accident; a stick you were already pushing only counts after it returns to centre.

- **v441 · 2026-12-16:** World editor (Tab → World → World editor): crates, TNT stacks, dumb cars and ramps now follow the gizmo live and really grow when scaled (a 6× dumb car is a two-storey wall); try 'editor select all; editor scale 6 over 4' to watch it swell on camera. Pad: hold D-pad ↓ for a palette wheel (stick points, LB/RB pages); phone: hold a finger still, then drag to box-select or paint a row.

- **v440 · 2026-12-16:** B27: a megacity in ring 4 (SSW, beside the Neon Realm): 1.2 km needle towers outlined in neon, equalizer windows pumping on the beat, three-level expressways full of light-trail traffic; slabs and ziggurats fracture with their neon flickering out. Tab → Teleport → Neon metropolis, or neoncity goto plaza air 300.

- **v439 · 2026-12-16:** As Kestrel, F near a flying airliner or jumbo swoops him through a window into the cabin among screaming passengers: click a wall to smash out (the decompression sucks him out), Q bursts up through the roof, hold E at a window over the wing rips it off, F at the cockpit flies it (Q there = nosedive), V blinks out. Try: hero; hero board new jumbo.

- **v438 · 2026-12-16:** Guns now wreck traffic: rake a car and its windows burst, it smokes, catches fire on the shoulder and goes up; tankers leak a burning trail then blow; low shots on fast cars blow a tyre and spin them out. Works far away (a rooftop minigun reaches the highway) and missiles lock onto traffic. Try: car; teleport highway; convoy tankers 6; weapon twinMg; cars aim tanker; trigger 3

- **v437 · 2026-12-16:** Street craters now read as real bowls: a sunlit far wall, a rim shadow crescent that swings with the time of day, heaved-up asphalt slabs, and rims cast shadows. Glowing molten floors cook whatever sits in them (tyres smoke, engines catch fire, parked cars blow): try Tab ▸ World ▸ Destruction ▸ Cook-off, or crater ahead 45 r 14 molten.

- **v436 · 2026-12-16:** Glowing biomes now light their water: in the Neon titan forest (biome go neontitan) rivers and lakes glow pink and violet at night with pulses of light flowing downstream, and every splash, skip or blast sends a ring of light racing across the water. B23 neon and B14 violet water glows softly after dusk.

- **v435 · 2026-12-16:** World editor: the ⚡ Hero start chip now works (PLAY drops you in as the hero), and the ghost trail of your last run stays off on low quality.

- **v434 · 2026-12-16:** World editor: drag on empty ground to box-select, drag with an item armed to lay a whole row of it, Ctrl+G groups things (click one = all), ⟂ tilts new objects with the slope, and kicker / mega ramps now scale (3 = scale gizmo) and bank with full rotation.

- **v433 · 2026-12-16:** World editor layouts now save (💾, up to 20) and share as short codes: 🔗 copies a link with ?layout=GL1-…, 📂 opens a saved one or a pasted code (it takes you to the layout's spot or flat world first). Every PLAY shows a TAKE clapperboard; painted crowds stand back up on BUILD. Video maker: `layout code`, `layout load GL1-…`.

- **v432 · 2026-12-16:** Jungle rope bridges: the ravine walls keep catching the falling halves after long drives (floating-origin fix) and the gate guy ropes and stakes draw correctly. Try 'ropebridge go', drive half way, then 'ropebridge cut'.

- **v431 · 2026-12-16:** Fixed a rare mis-aimed round when the minigun keeps more than 128 rounds in the air at once (a ricochet could steal the next round's hit point). Nothing to try: just hold fire.

- **v430 · 2026-12-16:** Small polish of the demolition x-ray overlay shader; no new controls (try Tab ▸ Weapons ▸ Demolition).

- **v429 · 2026-12-16:** Violet forest walkway trees now topple (rocket or bomb a trunk, or 'walkway fell'): the deck and crown come down and every rope bridge tied to that tree lets go and swings down. Try 'walkway walk' then 'walkway fell'.

- **v428 · 2026-12-16:** The twin hood machine guns now stay hidden while you cruise: they pop out of the hood with a clack the moment you fire (J / left mouse) or aim (I / right mouse), and fold away a few seconds after the last shot.

- **v427 · 2026-12-16:** Fixed a rare road-network crash: a highway junction cut off by water made nearby terrain lose its road cuttings and embankments, and kept giant neon trees from seeing the highway. Roads and country lanes around lakes and islands now carve cleanly; drive or fly anywhere to see it.

- **v426 · 2026-12-16:** Arming a demolition now gathers 40 cheering spectators behind red-white police tape at 1.5× the tower's height; the dust wall scatters them. demo preset topple nearest fells the tower onto its closest neighbour (DOMINO), and demo chain 6 shares the 120-charge limit evenly so every tower still implodes.

- **v425 · 2026-12-16:** Rounds landing near people make them bolt and the crowd scatter, traffic brakes and swerves under fire, and every tracer leaves a glowing ember where it lands (best at night). Try: Tab > Weapons > Guns > Minigun on a rooftop (night), then hold J / left mouse on the street below.

- **v424 · 2026-12-16:** New World editor (G06): Tab → World → World editor (or `editor on`). Fly with WASD + right mouse, pick anything from the palette and click to place it (1/2/3 move/rotate/scale, Q/E turn, Ctrl+Z undo), Enter = PLAY to drive into it, ` = BUILD rewinds the whole scene exactly with a ghost trail of your last run. Video maker: `put <type> ahead 30 count 10`, `play`, `build`.

- **v423 · 2026-12-16:** Small performance cleanup in the neon titan forest's level-of-detail pass (no garbage while you fly through it).

- **v422 · 2026-12-16:** Neon titan trunks now reach into the hillside instead of floating on slopes (full and low-detail models); lane notes for the neon titan forest.

- **v421 · 2026-12-16:** The neon titans' far and mid-distance versions now draw each canopy with its real petal count and droop, so the switch to the full model as you fly in no longer changes the parasols. Fly in with 'neonforest goto green air 600 wraith'.

- **v420 · 2026-12-16:** In the neon titan forest the chaos director can now bring a titan down 0.5–3 km from you (Tab → Chaos → Trigger now → A neon titan falls, or 'chaos event titanfall'); the forest's streaming scan also got lighter.

- **v419 · 2026-12-16:** New weapon 🧨 Demolition charges (hold Z or [ ]): aim at a tower to see its x-ray of bays and core, FIRE snaps red charges on, hold ALT to preview IMPLOSION / TOPPLE / KINK and keep holding to arm a 5 s countdown. Fastest try: Tab ▸ Weapons ▸ Demolition ▸ Wire the nearest tower to IMPLODE, then ARM (or demo chain 6 for a skyline wave).

- **v418 · 2026-12-16:** In a car two machine guns pop out of the hood and track your crosshair (J / left mouse; cars start on them). On foot the minigun whirs up (hold I / right mouse to spin) and pours tracers. Rounds leave holes, burst facade windows, ricochet off metal with sparks, and 3 s on one wall spot punches a breach. Try: Tab > Weapons > Guns > Minigun on a rooftop.

- **v417 · 2026-12-16:** Ascend forms polish: the street only splits where he stands on the ground (not on car roofs or decks), no tree blast on low quality, forms refuse politely while riding or carrying a plane; hero form violet quiet sets a form without the cinematic (bookmarks use it).

- **v416 · 2026-12-16:** The jungle (ring 1, south across the Halcyon Sea) now exists in every world and is cut by deep ravines spanned by drivable verlet rope bridges: drive across (the deck sags under the car), shoot the ropes or blow a gate and the span swings down into the gorge. Teleport → Places → Rope bridge, or 'ropebridge go' then 'ropebridge cut'.

- **v415 · 2026-12-16:** When a neon titan gives way its trunk bursts in a huge neon blast at the cut before the 30 s fall; the Heart Tree's white-hot core now shows as a beating beacon across the forest and keeps full detail out to 5 km. Try: neonforest goto heart wraith speed 200 and fly into the core.

- **v414 · 2026-12-16:** Under the hood: traffic physics and falling tower sections no longer allocate per frame (smoother with many wrecks around). Nothing new to try.

- **v413 · 2026-12-16:** Kestrel transforms: press 1 / 2 / 3 as the hero (pad D-pad up, phone POWER or its long-press radial) for a slow-mo low orbit shot, glowing street cracks, rising rocks, an aura shell and floating glowing hair, then a burst that throws cars and people and shatters windows; Violet adds six lightning bolts and a cloud vortex overhead. X = aura burst; same key again = back to base.

- **v412 · 2026-12-16:** Traffic cars can now be folded flat (a third of their height, windows burst, tyres flat, lights dead, a horn that sometimes sticks on): the hero's hammer-fist, monster trucks rolling over them, or Tab → World → Traffic → Flatten the cars around you (command: cars crush 10). Drive over the flattened wrecks like speed bumps.

- **v411 · 2026-12-16:** Neon titan forest polish: pods now have colliders so any gun or missile pops them (branches of 4–6 chain-pop), vines whip away as a jet tears past, glowing halos on pods without bloom, root arches follow slopes, and landings + the Heart Tree fire the neon realm's bass drop. Try 'neonforest goto cyan ground car; fell nearest towards road' to drop a titan across the highway.

- **v410 · 2026-12-16:** Ring 3 due south now grows a neon forest of 1–2 km glowing titans in five colour groves under the eternal neon night: shoot a pod and its branch chain-pops, hit a canopy and petals glide down, hit a trunk hard enough and it falls for 30 s and lands as a glowing log. Try it: Tab → Teleport → Neon titan forest (or 'neonforest goto pink air 400 wraith'), then Tab → Chaos → Fell the nearest titan.

- **v409 · 2026-12-16:** New command towns pop [n] (and God menu Chaos → Towns → Break the nearest buildings): voxel towns burst into cubes, other towns fracture their shops first with the storefront glass bursting onto the sidewalk.

- **v408 · 2026-12-16:** Town cross streets are now real roads: nav directions use them, traffic turns in, loops the new cul-de-sacs, stops at the main street and waits for a gap (towns go, then watch a cross street); the main street between cross streets is a 50 km/h zone.

- **v407 · 2026-12-16:** Painted crowds are steadier when many people are knocked at once (Tab → Spawn → Crowd brush, then drive through a block).

- **v406 · 2026-12-16:** Lane notes for the heavy machines (tank, dozer, excavator, tractor, mining truck, monster truck). Try: machine tank; machine aim tallest; machine fire

- **v405 · 2026-12-16:** In the crowd brush (Tab → Spawn → Crowd brush) middle-drag / two-finger drag now grabs the ground and drags it; time only pauses while you paint from a flying plane, the hero or a speeding car.

- **v404 · 2026-12-16:** R on a destroyed tank or dozer now brings the new machine 25 m further along the road instead of on top of the burning wreck. Try: machine tank; X; R

- **v403 · 2026-12-16:** In the Ferro Colossus press V to tip the bed: 70 boulders avalanche onto whatever is behind it. In the Rook Behemoth press V to fire its hydraulic legs and leap 8 m; the landing is an earthquake (windows pop, car alarms). Try: machine behemoth; machine jump

- **v402 · 2026-12-16:** In the crowd brush, V now cycles which way painted people face (you / along / random / in / out). Panic crowds scream, a falling domino row (P) gets a director shot, and big painted crowds stay light on phones.

- **v401 · 2026-12-16:** A snapping ship now plays one clean steel-tearing break through the sound mix instead of a doubled tear. Try: ship spawn tanker ahead 900 anchored; ship split tanker.

- **v400 · 2026-12-16:** Highway gantries now point to the nearest town through the next junction (e.g. ASHFORD 4 with an arrow), and every town road has green ASHFORD · 1.2 km boards at both ends; drive any highway near a town (towns go, then head out) to see them.

- **v399 · 2026-12-16:** Switching from one heavy machine straight into another no longer spawns it on top of the one you left; at most 4 parked machines are spawned at once (2 on phones). Try: machine tank; machine dozer

- **v398 · 2026-12-16:** One spilled container in forty is full of rubber ducks: it bursts as it hits the sea and 1,500 ducks fountain out, rain down and bob away for ten minutes, parting around the boat you drive. Try: ship spawn container ahead 400 anchored; ship ducks (or God → World → Ships → Rubber ducks!).

- **v397 · 2026-12-16:** The 20 m Rook Behemoth and the Ferro Colossus now flatten every car (and bus) under the full width of their giant tyres, not just under the wheel's centre line. Try: teleport highway; fleet spawn sedan x4 ahead 30; machine behemoth; gas 6

- **v396 · 2026-12-16:** Voxel town buildings burst into tumbling cubes when rammed, shot or blasted (try: towns go voxel, then drive into a house); shop windows shatter onto the sidewalk when a town shop breaks; neon and candy town lamps glow in their own colours at night.

- **v395 · 2026-12-16:** Tab → Spawn → Crowd brush: drag to paint lines, blocks, circles, sprays or words in people (1–5 shapes, B behaviour: stand/cheer/dance/film/march/panic/domino, L look), Esc when done, then drive into them. One-tap scenes in the same Spawn group (Block of 300, Marching column, Domino row: press P to poke), or 'crowd here 300 cheer'.

- **v394 · 2026-12-16:** Heavy machines now ram: drive a tank into a building above 15 km/h and it punches through the wall. Machines rumble with a diesel drone and track clatter, a ring shows where the tank gun really points, and the chase camera frames the 220 t mining truck properly. Try: machine tank; gas 6 toward a building

- **v393 · 2026-12-16:** Ship rams now boom and ring like steel drums (rivets pop, hulls grind and shriek along piers), horns echo back off cliffs and the city, people turn to look, and ringing the telegraph makes the engine room answer (starting air, turbos, a cavitation roar on a crash stop). Try: ship tanker at sea; telegraph full; horn long; telegraph crash.

- **v392 · 2026-12-16:** Snap or sink a container ship and its stacks go over the side: the torn bays empty into the gap, heeling decks shed their top tiers, and the boxes float, drift with the wind and get sucked into whirlpools before they sink. Try: ship spawn container ahead 700 anchored; ship split container (or God → World → Ships → Spill 20 containers).

- **v391 · 2026-12-16:** No gameplay change: terrain model builders no longer import the module that loads them (the loop behind the v325-v355 loading-screen hang in the dev preview), and node src/terrain/smoke/cycles.mjs now flags any import cycle that would freeze the loading screen.

- **v390 · 2026-12-16:** Become ▸ Machines ▸ Bramble Furrow: a farm tractor with a 4 m plough (V drops it: furrows, flying clods). Tank turrets now blow off their ring when the tank dies or the turret takes heavy fire: a 12 t burning turret flies 20 m up and crashes down. Try: farms go; machine tractor; machine plough down; gas 8

- **v389 · 2026-12-16:** Blow up a town's gas station at night (towns go, then fly hammerhead target gas station in 6) and the whole town loses power: windows, shop neon and street lamps cut out, then flicker back ~30 s later. Water tower beacons now blink and motel VACANCY signs flicker.

- **v388 · 2026-12-16:** Broken tankers and container ships keep bending after the first snap and break again: three pieces. With the director on (O) it films every ship break side-on, the stern standing up and the plunge; ship groans, breaks and sinkings now play through the game's sound mix. Try: director on; ship spawn tanker ahead 1000 anchored; ship split tanker.

- **v387 · 2026-12-16:** As the hero, press F next to any ship (or aim at one up to 2.5 km away: he swoops onto her bridge) to take her helm; F at the helm and he bursts up off her roof. Command: hero helm nearest.

- **v386 · 2026-12-16:** Become ▸ Machines ▸ Rook Grader (bulldozer: V drops the blade, push into a building and it crumbles in front of you) and Rook Reach (excavator: the bucket goes where you look, J digs, I lifts). Try: teleport city.downtown; machine excavator; drive up to a building; machine dig 4

- **v385 · 2026-12-16:** Shoot a leg of a town's water tower (or run towns flood / Chaos → Towns → Topple the nearest water tower): it tips over, bursts and a wave sweeps the parked cars into the shop windows. Towns also got parked cars you can ram or blow up and street lamps that light up at dusk.

- **v384 · 2026-12-16:** Become ▸ Machines ▸ Rook Behemoth (20 m monster truck, 10 m wheels) or Ferro Colossus (220 t mining truck): drive over cars and buses to crush them flat with a crunch; the Behemoth's big landings shake the ground (windows pop, car alarms wail). Try: teleport highway; fleet spawn sedan x4 ahead 30; machine behemoth; gas 6

- **v383 · 2026-12-16:** Small towns and villages now line the country roads, styled by biome (pastel, alpine, adobe, stilt, candy, neon, voxel), each with a gas station, diner, motel, water tower, chapel or square; every building breaks floor by floor. Try it: towns go, or Tab → World → Towns / Teleport → 🏘️.

- **v382 · 2026-12-16:** Fixed the console error '[registry] feature ID SH02 claimed by both ships and shipdrive' logged on every load. Ships, the helm and the ship camera work as before (Tab → Become → Ships).

- **v381 · 2026-12-16:** Crater dives tuned: a jumbo that hits the lava in one piece is torn in half when the volcano spits it back out (Tab → Chaos → Volcano → Crater dive: JUMBO); skimming the rim (Volcano elevator) no longer sets an engine on fire at once, and the heat shimmer is gentler.

- **v380 · 2026-12-16:** Ship-on-ship rams now hole the hull by the impact energy (E / 4 MJ, up to 40 m², just below the waterline) and big tears near the waterline flood even when hit above it. Try: 'ship lineup', then 'ship liner' and ram a neighbour at OVERDRIVE.

- **v379 · 2026-12-16:** Notes only: where the violet forest structures live and how B06 reuses the rope bridge.

- **v378 · 2026-12-16:** Kestrel's superhero landings now leave real D04 craters: a dusty dent for hops, a bowl with a drivable rim for real landings (chunks of ground fly out), a real hole in open country and a glowing molten floor past Mach 1.3 or in Violet form; the ground pound (Q) leaves one too. Try: farms go; hero; hero form violet; hero slam from 1500

- **v377 · 2026-12-16:** Every crater now holds a glowing lava lake. Tab → Chaos → Volcano → Crater dive: a jumbo noses into it (orange shimmering air, blistering paint, engine fires, a lava crown splash) and 3–6 s later the volcano erupts and spits the burning wreck back out; also Volcano elevator (skim the rim) and Car on the crater rim. Command: craterdive jumbo nearest 450.

- **v376 · 2026-12-16:** Sinking ships now play out like the Titanic: the hull snaps at ~13 degrees of trim, the stern falls back, stands up with its propellers in the air, hangs, then slides under. Lifeboats swing out and motor away with red flares, people run uphill and jump, traffic ships come back 2 min later. Try: 'ship spawn liner ahead 700 anchored; ship scuttle liner; ship look liner', or 4 / ABANDON SHIP at a helm.

- **v375 · 2026-12-16:** Two landmarks in the violet forest: the Lavender Arch, a 100-250 m natural stone arch with glowing crystal veins (fly under it, then break the keystone and watch it come down in stages), and the Pillar Garden, stone pillars with hanging gardens that topple into each other like dominoes. Teleport > Places > Lavender Arch / Pillar Garden, or arch fly / arch collapse / pillars topple.

- **v374 · 2026-12-16:** New Become ▸ Machines ▸ Ferro Bastion: a 60 t tank (WASD skid-steer, pivots on the spot, mouse aims the turret, J fires, hold I for the gunner sight). Its rounds punch through two buildings in a line of dust and glass before they detonate. Try: teleport city.downtown; machine tank; machine aim tallest; machine fire

- **v373 · 2026-12-16:** Violet lakes now have a glass lodge you can drive straight through (up the back ramp, through the living room, off the deck into the lake), and the woods hide pollen research domes: shoot out the glass or hit the glowing core and it breaches in a golden pollen storm. Teleport > Places > Glass Lodge / Pollen Dome, or lodge go / dome go / dome breach.

- **v372 · 2026-12-16:** Hero combos now hit for real: Kestrel squares up an arm's length away so every punch lands, dives onto launched targets for the hammer-fist, and smashes them into a real crater (molten in Violet form); hammered spawned cars fold flat, a lake gets a water column. Forms 1/2/3 scale combo damage. Try: hero, tap FIRE by a car, V, FIRE.

- **v371 · 2026-12-16:** New Try this! preset 'Cow stampede': a 9-tonne semi at full throttle on a farm's approach, forty cows grazing in its way, the yard right behind them. Do nothing and the whole farm stampedes, a herd flies and the silos blow. Tab / GOD / ☰ → Chaos → Try this! → 🐄, or the command 'preset cow-stampede'.

- **v370 · 2026-12-16:** Lantern groves in the violet forest now hold a tree-top walkway: glowing lantern trees with decks 11-24 m up, joined by swaying verlet rope bridges and a spiral ramp you can drive up. Shoot a rope and the bridge flips or swings down; the lanterns pop in chains. Teleport > Places > Lantern Walk, or walkway go / walkway walk / walkway cut.

- **v369 · 2026-12-16:** Ships now flood compartment by compartment: a hole lists her toward the damage, the bow settles, the hull groans and snaps in two (slow-mo + break camera), the stern stands up and slides under, big hulls leave a whirlpool and a boiler blast, holed tankers set the sea on fire. At a ship's helm: X engine room, 2 scuttle, 3 split, 4 abandon ship (phone: SINK; pad D-pad up); or 'ship scuttle liner'.

- **v368 · 2026-12-16:** Internal notes for the physics sliders (no gameplay change).

- **v367 · 2026-12-16:** Every physics preset now lands with its own sound (a boing for Rubber World, a metal thud for Heavy Metal, an airy rise for Moon), gravity-zone bubbles bloom in with a hum and collapse with a flash and a whump, and long-pressing the physics chip in the top bar snaps the world back to Earth. Try: physics preset rubber.

- **v366 · 2026-12-16:** Housekeeping for the animals feature (no gameplay change). Try a herd with animals herd cows 40.

- **v365 · 2026-12-16:** Wild herds (deer in forests, striders and oxen on the savanna, sheep in the mountains) now stream in around you without stutter. Turn them off or on with god menu World → Animals → Wild herds, or animals wild off.

- **v364 · 2026-12-16:** God menu → World → Physics: live sliders for gravity (Moon to 3 g), time, explosion power, ragdoll floppiness, debris lifetime, chaos rate and bounce, one-tap presets (Moon, Blockbuster, Glass City, Feather World, Heavy Metal, Rubber World) and gravity-zone bubbles dropped at the crosshair (×0.17 · zero-g · reversed · ×3). A top-bar chip shows when the world is not normal. Try: physics preset moon, then gravityzone crosshair scale -0.1.

- **v363 · 2026-12-16:** Fixed the combo impact rings and the Nova Beam charge-ball ring on GPUs that render pow() of negative numbers as garbage: the white impact frames of hero combos now draw cleanly everywhere. Try: become hero, tap FIRE next to a car.

- **v362 · 2026-12-16:** Herds now draw in one call per species (the far box version only kicks in when many animals are far away) and drop distant wild herds when you lower the quality. Nothing new to press: spawn a herd from the god menu (World → Animals).

- **v361 · 2026-12-16:** Blowing up again and again at the same spot now widens a crater to at most twice its biggest blast instead of without limit. Try: crater here 6, then press X a few times.

- **v360 · 2026-12-16:** Hero rush combos: each punch now lands on the fist's full extension (the fist reaches for the car / person), then the world freezes; V pressed during the uppercut blinks you above the target the moment it launches. Try: become hero, tap FIRE next to a car, V, FIRE.

- **v359 · 2026-12-16:** Stampedes now kick up rolling dust clouds, ploughing a car through a herd at speed triggers a short slow-mo, a horn makes herds lift their heads (stampede within 40 m), and hero punches, ki blasts, beams and bullets launch animals. Try animals herd cows 40, then honk (H) or drive through.

- **v358 · 2026-12-16:** Crater and scorch decals now render before smoke and fire, so plumes rising from a crater are no longer darkened by it; rim colliders build a few at a time after teleports. Try: crater ahead 50 r 20 molten fire.

- **v357 · 2026-12-16:** Tab → Chaos → Volcano → 'Volcanic island: PAROXYSM': an island rises in the nearest sea, blows apart, and its flank slides into the water, launching a tsunami that breaks on your shore (the sea pulls back first) while grey pumice rafts drift for 10 minutes. 'Go to the shore facing the volcanic island' to meet the wave; command: erupt island.

- **v356 · 2026-12-16:** Fixed: the game stopped at the loading screen (0 %) since v350; model builders are now read on first use, so the violet forest's lantern pods no longer break boot.

- **v355 · 2026-12-16:** As the hero (become hero), tap FIRE / left mouse near a car, person, plane or ship: Kestrel lunges in and chains jab-jab-hook-uppercut with hit-stop and white impact frames; V right after the launch blinks above it, FIRE again hammer-fists it into a crater. Hold FIRE 0.6 s for the Storm Rush (30 hits, then it flies and explodes). Try: hero combo nearest car

- **v354 · 2026-12-16:** Cows, horses, pigs, sheep and chickens on every farm, deer, striders, leapers and oxen in the wild: they graze, stampede when you honk (H) or speed past (fences break), and cartwheel away when you hit them. Try god menu World → Animals → Herd of 40 cows ahead, or the command animals herd cows 40.

- **v353 · 2026-12-16:** Every blast now scorches the ground or digs a crater: drivable rims you can jump, molten meteor floors that cool, glassed nuke centres, real terrain bowls for big ones, and rain fills them with muddy water. Try: crater ahead 60 r 25 molten (or Tab > World > Molten crater ahead), then drive at it.

- **v352 · 2026-12-16:** Endpoint: the violet forest's filmable scenes now include a magenta wildfire (time 22:30; biome go violet; forest fire 200).

- **v351 · 2026-12-16:** Fires in the violet forest burn with magenta flames and leave the trees as dark purple ash (they stop glowing). Try: time 22:00; biome go violet; forest fire 160.

- **v350 · 2026-12-16:** The violet forest (ring 2, ~120 km north-east) is real: purple canopies, weeping veil trees, lantern trees hung with glowing pods, lavender stone pillars and the 140 m Mother Tree; at night the woods glow pink and cyan and anything flying through leaves a 30 s ribbon of glowing pollen. Try: time 22:00; grove go; pods (or Tab → Teleport → Places → Lantern Grove, then shoot a pod).

- **v349 · 2026-12-16:** Small boats now back up at a realistic ~20 % of top speed and the ship helm runs allocation-free; 'ship test stop' prints the crash-stop table for every ship.

- **v348 · 2026-12-16:** Tornado vs the farm, UFO over Lake City, Kaiju at sunset and Volcano dive are scripted and pop into Tab → Chaos → Try this! (NEW badge + a toast) the day their features land; the stadium meteor and both dogfight cards upgrade themselves to S06's stadium and P08's AI fighters. Presets now hold the hour and weather without touching your own time/weather settings (preset list shows what is ready).

- **v347 · 2026-12-16:** Ramming with your ship now groans steel and a ram over 150 MJ drops into slow-mo; a beached hull heels over ~10° in the sand; the anchor chain is visible as she swings round it; blow H and nearby ships answer your horn. Try 'ship liner at sea; beach nearest; cam bow'.

- **v346 · 2026-12-16:** Moving ships now leave long curved wakes (two foam arms at 19.5°, churned prop wash, bow waves) that bend with every turn and fade over 30–90 s; your ship's funnels smoke with the engine load, thick and black in OVERDRIVE. Try 'ship speedboat at sea; telegraph full; rudder 25; cam top'.

- **v345 · 2026-12-16:** While you drive a ship, nearby traffic ships switch to real physics: they follow their lane, blow 5 short blasts and turn away when you head at them, and a ram shoves and spins both hulls. Try 'ship container at sea' then 'ship ram nearest'.

- **v344 · 2026-12-16:** Raised volcanoes now wear dark basalt and ash. Fly a plane through an eruption cloud (Tab → Chaos → Volcano → Erupt nearest, then Fly to the nearest volcano): the violet lightning goes for you, ash chokes your engines one by one, lava bombs can hit you; pyroclastic flows now race down at 100+ m/s.

- **v343 · 2026-12-16:** Become → Ships (or F near a boat / big ship from your car or on foot) puts you at the helm: W/S gas or engine telegraph, A/D rudder, Space crash stop, Shift OVERDRIVE, H horn, 1 anchor, C chase/bridge/bow/orbit/top-down; try 'ship speedboat at sea' or 'ship liner at sea; telegraph full; beach nearest'.

- **v342 · 2026-12-16:** The Mine dropper (weapon wheel / WEAPON chip) now shows ⏬ instead of the barrel icon. Pick it in any car: a hatch box folds out of the bumper; hold FIRE to lay a trail of mines, ALT sets them off.

- **v341 · 2026-12-16:** Sticky bombs, C4 and timed bombs now stick to pedestrians: they bolt screaming while the crowd scatters, and the charge rides their body through the blast flight (walkers set mines off too). Try: ragdoll here 30 25; ragdoll bomb 4 timed

- **v340 · 2026-12-16:** Fix: the bolted-on hardware (turret, hood guns, mine dropper, plough, spikes, armour) failed to draw because of a shader error; it shows now. Try: mount preset sentinel (or Tab ▸ Weapons ▸ Vehicle mounts).

- **v339 · 2026-12-16:** Tab → Chaos → Volcano → Erupt nearest: if no volcano is near, one rises 6–9 km ahead, rumbles, blasts, punches a 6–14 km ash column with violet lightning, rains lava bombs and sends pyroclastic flows down its slopes; PAROXYSM blows the summit into a caldera. Try: eruption go air; erupt nearest paroxysm

- **v338 · 2026-12-16:** Notes only: what the Try this! presets are made of and what is left for them (stadium, AI dogfights, tornado / UFO / kaiju / volcano cards).

- **v337 · 2026-12-16:** Try this! → REMIX now keeps each place's own show when it fuses two scenes: the fireworks factory still lights up, the planes still fall downtown, the farm silos still blow, the apocalypse still runs (preset remix 42 to replay one).

- **v336 · 2026-12-16:** Bolt hardware onto any car or Become'd vehicle: Tab ▸ Weapons ▸ Vehicle mounts or mount preset wasteland|interceptor|artillery|sentinel. A rotating roof turret, twin hood guns, a rear mine dropper (hold FIRE: a mine every 0.4 s), a ram plough that flips cars over your roof, hub spikes that burst tyres, armour plates.

- **v335 · 2026-12-16:** Flat worlds (flat studio / salt / grid / ice / night) are now truly empty: Earth's traffic, ambient birds, highway gas stations, fallen bridge spans and rest-stop crowds stay behind, and 'drive road halcyon', 'drive road vista', 'airport takeoff' or the map's Take off here bring Earth back first. Try: flat grid, then airport takeoff.

- **v334 · 2026-12-16:** Flat worlds now arrive with their sky already settled (no Earth rain, biome haze, pollen or biome skies come along, no sea work in the background), and back on Earth the weather you left (the shower, wet roads, snow) is waiting exactly as it was. Try it: Tab → World → Flat worlds → Mirror salt flat, then Back to Earth.

- **v333 · 2026-12-16:** When a Try this! scene calms down, an aftermath card says what that was (💥 ×N big moments) with ↻ Again and 🔀 Remix buttons. Two new presets in Tab → Chaos → Try this!: Crown fire at night (a fire front racing through the forest at you) and Harvest moon silo chain (preset crown-fire / preset silo-chain).

- **v332 · 2026-12-16:** New Try this! row first in Tab / GOD / ☰ → Chaos: one tap warps you into a ready-made disaster (200-car foggy pileup in a tanker, jumbo into a titan tree, hero vs 12 jets, meteor on the packed concert, night dogfight over the violet forest, tanker into a refinery and 8 more) with a 3-2-1 in slow motion; do nothing and it ends in destruction on its own. REMIX fuses two, Director's pick changes daily, R gives your own world back. gca: preset list / preset pileup / preset remix 42.

- **v331 · 2026-12-16:** Calm mornings now fill the forest valleys with a thicker pale mist; the crown-fire flames got a more robust shader. Try: time 06:30; weather clear; biome go forest.

- **v330 · 2026-12-16:** Teleport → 🚜 always lists the farm by the city (farm-g), and farms go <id> / teleport farm-<id> now reach any farm, even far away.

- **v329 · 2026-12-16:** At night farmhouse windows and the lantern over the barn door glow warm and the yard lamps light the silos; they go dark when the building comes down. Barn roofs spill a golden cloud of hay when they fall. Try: night; farms go; farms ignite.

- **v328 · 2026-12-16:** Fires now spread through the trees for minutes: crown flames lick out of the canopy, ground fires light the forest from below at night, embers swirl around you after dusk, a smoke column rises, and lookout towers the fire reaches burn and collapse. Skim the forest in a jumbo (fly jumbo agl 25 speed 95, then dive) or type forest fire at night.

- **v327 · 2026-12-16:** Notes only: how Kestrel's ship lifting is wired and what to tune.

- **v326 · 2026-12-16:** As Kestrel press E on a ship: he plunges in and lifts it out of the sea in a waterfall (base form 600 t, Gold 20 kt, Blue/Violet any ship). E throws it (water wall on the sea, fireball on land), Ctrl slams it down, hold right mouse snaps it in two, G then G at a coast makes a ship ram it. Try: 'hero grab nearest ship' or god menu Chaos > Puppet strings.

- **v325 · 2026-12-16:** Logging camps on the forest slopes: shoot the log piles (or type timber) and 60 twelve-metre logs thunder down the skidway onto the road, bowling over cars and trees. Fire lookout towers stand on the hilltops and topple when hit (lookouts fell). Try: biome go forest car; timber — or Tab → Teleport → Places → Logging camp / Fire lookout.

- **v324 · 2026-12-16:** Any ship can now float, flood and sink for real: tap a ship on the map (N) → Drop it / Snap it / Beach it, or GOD → World → Ships for the nearest one. Snapped hulls tear in two with glowing torn decks and both halves sink; beached ships plough up the sand at OVERDRIVE. Commands: ship drop|split|hole|scuttle|beach|ram.

- **v323 · 2026-12-16:** Big farms got their fields: rows of round hay bales that roll when you ram or blast them and burn as fire wheels, fences that snap into flying planks when you drive through, tractors and a combine in the yard that blow up on a hard hit. Try farms go, then drive through the fields.

- **v322 · 2026-12-16:** When a W04 giant, another titan or a big meteor lands near a titan tree, the ground wave shakes buildings off its canopy decks and snaps wounded limbs. Try it: canopy go air, then titans tremor (or titans tremor city 700 meteor).

- **v321 · 2026-12-16:** When a bridge span collapses, the cars on its deck now ride it down and are crushed only when it lands, and a falling span no longer drags the next stretch of the same bridge with it. Try: bridge go; bridge break ahead (or collapse spawn bridge ahead 80; collapse topple bridge).

- **v320 · 2026-12-16:** Working farms now stand across the farmland (and one 3–6 km from the city): red gambrel barns that come apart section by section, rows of grain silos that blow one after another (flying roofs, a 120 m column of burning embers, the field catches fire in a ring), farmhouse, machine shed, a wind pump turning into the wind. Try Tab → Teleport → 🚜 a farm, or the command farms go; farms ignite.

- **v319 · 2026-12-16:** North-west of the city the hills now wear a dense mixed forest: tall pine spires on the slopes, round oaks and white birches in the valleys, orange/red/gold autumn stands, ferns, mossy rocks, fallen logs and lakeside cabins; jets and airliners clip the treetops and fast hits set them alight. Try it: Tab → Teleport → Biomes → Temperate forest (or biome go forest agl 300).

- **v318 · 2026-12-16:** In the hood camera a popped hood now slams up into the lens (jolt + punch), then the view leans out of the driver's window to see the road past it. Try it: C until Hood camera, crash the nose (or Tab → Chaos → Vehicles → Wreck my car), floor it past 120 km/h; or try core.hoodcam.

- **v317 · 2026-12-16:** The Codex's Trucks page now lists the flatbed rig and its CHAINS function (four steel coils roll off); towing with the tow truck no longer allocates every frame.

- **v316 · 2026-12-16:** Break a pyramid wedge (`wonders hit pyramid`): the face above now crumbles in stages, tier by tier over ~6 s. Falling arch halves and pyramid faces break the sound barrier (vapour cone + boom), and the biggest landings throw a shockwave ring that flips cars, with a slow-motion beat when you're close.

- **v315 · 2026-12-16:** Flatbed and log trailers now buckle like the container: the logs leap out of the stakes and four 3.5 t steel coils are flung off and ROLL down the road (after a crash they keep rolling over the cab). New rig: Become ▸ Trucks ▸ Flatbed rig (V = CHAINS drops the coils). A buckled trailer's rear half has its own damage (shoot it: it dents, burns, blows up), the road train's rear half takes the rest of the train with it, and far-away halves draw as halves. Try: truck flatbed; gas 7; wait 5; truck buckle.

- **v314 · 2026-12-16:** Blow a titan's trunk out a third of the way up (a nuke, three bunker busters, a Nova Beam held 2 s, or `titans cut nearest mid`): the top drops onto the stump, tips over away from you and comes to rest leaning on it, its city raining off. The tallest crowns now break the sound barrier as a felled titan comes down.

- **v313 · 2026-12-16:** Health check after 277 lands: the jet bomb cam, the bunker-buster missile cam and Kestrel's puppet cam no longer jump 100+ m when the world recentres mid-shot. Try it: fly a jet far out of town, pick bombs, drop one and hold ALT (BOMB CAM), or run the bombcam command.

- **v312 · 2026-12-16:** As Kestrel on a phone, long-press POWER with nothing in the sights, tap a plane (or ship) on screen, then tap what it should crash into. The crosshair now names ships, and ki blasts / the Nova Beam are wired to hole and cut ships as soon as the fleet supports it.

- **v311 · 2026-12-16:** Pilotless planes left in the sky by Become no longer create garbage every frame (smoother long flights).

- **v310 · 2026-12-16:** Entering a flat world no longer stalls while its floors compile (one look per frame behind the warp); fewer lamp posts on low quality. Try Tab → World → Flat worlds.

- **v309 · 2026-12-16:** Planes, sky traffic, the intercept autopilot, jet blast and sticky bombs no longer create new physics objects every step, so there are fewer GC stutters while flying. Nothing new to press: fly any jet (Become → Jets) or watch busy skies to feel it.

- **v308 · 2026-12-16:** Internal: the harbour containers, crane pieces and scatter-collider hits no longer create garbage every frame (smoother long sessions). Nothing new to try.

- **v307 · 2026-12-16:** Gusts now roll across the farmland's wheat, canola and corn in bright waves of bent stalks, faster in a stronger wind (best seen 100–300 m up: biome go farmland agl 200; weather storm makes them race). Orchards and scarecrows trimmed to stay light on phones.

- **v306 · 2026-12-16:** On high quality the salt flat (`flat salt`) is a real mirror: every car, plane and person is reflected upside down in the water film, and night asphalt puddles mirror the lamps and headlights. Entering or leaving a flat world clears what you spawned in the world you left.

- **v305 · 2026-12-16:** Under the hood: your car's contact and per-step physics reads no longer create garbage every frame (fewer GC hitches while crashing). Nothing new to try.

- **v304 · 2026-12-16:** The hero side of lifting ships is in: once T7's ship-lift hook lands, E on a hull lifts it out of the sea in a waterfall, E throws it (water walls on the sea, fireballs on land), hold right mouse snaps it, G rams a ship into a coast. Try now: 'hero grab nearest ship' reports what the fleet still needs.

- **v303 · 2026-12-16:** The nine ship models are now built behind the loading bar, so the first ships on the horizon appear without a stutter. Try Tab → Spawn → Ships.

- **v302 · 2026-12-16:** Crash a container rig hard (or rocket its trailer) and the trailer buckles at the middle: it folds on a hinge for a second, the roof tears open and the cargo erupts, then the halves part and drag in sparks. Try: truck container, gas 6, truck buckle (or Tab, Chaos, Vehicles, Buckle a container trailer).

- **v301 · 2026-12-16:** Notes for the bridges work; props and stage riders no longer allocate every frame (smoother driving).

- **v300 · 2026-12-16:** The seas have traffic now: container ships, tankers, liners, ferries, yachts, trawlers and speedboats sail the lanes and a carrier waits at anchor. Try Tab → Spawn → Ships, or Tab → World → Ships → Fleet lineup (command: ship lineup).

- **v299 · 2026-12-16:** North-east of the city the farmland biome opens up: golden fields everywhere, orchards, scarecrows, silo rows behind the barns, old windmills with turning sails. Bomb a silo (the row follows), blast hay bales into rolling burning wheels, fly through the morning balloons. Try: biome go farmland; silos go; silos blast · balloons · bales 8

- **v298 · 2026-12-16:** On the flat ice (`flat ice`), a big blast cracks the floor and a second hit breaks it open: 4–12 ice plates burst out and float on black water, tipping cars into the sea (`flat break ahead 40` does it without bombs). Night asphalt lamp posts are now solid.

- **v297 · 2026-12-16:** When a bridge span falls, the cars on it now ride it down instead of being crushed by it, the game breathes into slow motion if it is your deck, chunks burst off the broken ends, traffic queues at the edge and nav reroutes. Try: bridge go; bridge break ahead.

- **v296 · 2026-12-16:** Every highway and country bridge now breaks: blow a pier and both spans swing down into the valley or sea with the traffic on them, cars queue at the broken edge. Try Tab ▸ World ▸ Bridges ▸ Drive onto the nearest bridge, then Drop the span ahead (or: bridge go; bridge break ahead).

- **v295 · 2026-12-16:** An extinction meteor now becomes the sun for its last seconds (shadows swing toward it as it falls), then ash closes the sky for 80 s; the Apocalypse chaos level paints a blood-red sky with a low sun and leaves an ash aftermath. Try Tab → Chaos → Meteors → Extinction event or Impact winter; Tab → Time & Weather → Sky lists Apocalypse, Meteor sky and Impact winter.

- **v294 · 2026-12-16:** Tab → World → Flat worlds (or `flat studio|salt|grid|ice|night`): the city, terrain and roads give way to a white studio void, a mirror salt flat at sunset, a neon grid (blasts roll glowing rings across it), an ice sheet or wet night asphalt with lamps to the horizon. You keep your vehicle, speed and height; Back to Earth (`earth`) returns you exactly where you left.

- **v293 · 2026-12-16:** Generated cars you drive (Become any fleet car) now tear in two like the hero cars: try fleet drive muscle2, then wreck split. Battered traffic smokes white from the hood, then black with flames, limping on with hazards blinking before it blows: fleet smoke 3 or fleet smoke 1 fire.

- **v292 · 2026-12-16:** Under the hood: every lane's code is now rewritten as it lands to allocation-free lengths (no Math.hypot) and pooled GPU upload ranges, and core physics interpolation stopped allocating per body per step, so fewer garbage-collection stutters as lands roll in. Check it with the perf hitches command (gc rows) or ?perfhud.

- **v291 · 2026-12-16:** A felled titan tree now lies flat on the forest floor in the furrow it ploughs (dirt rims along the trunk, a crater ~400 m across where the crown hits), snapped limbs punch pits, and big / giant meteors dig real drivable craters outside the city. Try: biome go titans agl 1500; titans fell nearest e (then 'mods' lists the scars).

- **v290 · 2026-12-16:** A monster hit on a traffic car (a 180 km/h T-bone, a rocket point blank) now tears it in two behind the cabin: the rear end tumbles away on its own while the front drags its torn edge. Try: fleet spawn sedan ahead 15, wait 1, damage blast ahead 15 r 3 power 14.

- **v289 · 2026-12-16:** Riding a plane's wing as Kestrel without pointer lock, A / D now turn your view like in flight instead of side-stepping off the wing. Try: hero ride wing left.

- **v288 · 2026-12-16:** As the hero: aim at a plane and press G (pad L3, phone POWER long-press): violet strings take it and it holds course; aim at a tower, the ground or another plane and press G / click (phone 🪄 SEND) to send it in, camera riding along. After the impact his hand smokes. Thrown planes now hit in slow motion while the camera watches.

- **v287 · 2026-12-16:** A monster hit (about 190 km/h side-on into a pole, or any huge blow) now tears your car in two in slow-mo: you drive on in the front half dragging its sparking torn edge while the rear half cartwheels away. Also: wreck crush flattens your roof, fleet crush flattens traffic. Try: wreck split, or Tab → Chaos → Vehicles → Split my car in two; R restores one car.

- **v286 · 2026-12-16:** As the hero (become hero): E grabs a plane (or dashes to the one in your sights) and swings it like a hammer; E / click throws it where you aim, Ctrl drags it into the ground, hold right mouse snaps it in half. Land on a wing to ride it at 900 km/h and punch engines off, wings off or straight through the roof. G picks a plane on violet strings, G again sends it into what you aim at. Try: hero ride wing left; hero punch engine 1.

- **v285 · 2026-12-16:** Housekeeping for biome skies (no gameplay change): biomesky force neon still turns any place into the eternal neon night.

- **v284 · 2026-12-16:** The neon titan forest and the neon metropolis are eternal night too, the retro sun throbs with the realm beat, storm and ash skies fill up with clouds. Try it: biomesky demo neon (or Tab → Time & Weather → Sky → Fly into eternal night).

- **v283 · 2026-12-16:** Smoke columns over burning chain sites now vanish with the rest of the world in flat empty worlds, like the far silhouettes do. Try it: chain burn all, then switch to a flat world from the god menu.

- **v282 · 2026-12-16:** Under the hood: a physics lookup of a body or collider that was already destroyed now finds nothing instead of a random new piece that took its slot (rare glitches like a stuck arrow or charge suddenly riding unrelated debris after big crashes). Nothing to press: smash a lot of stuff and things stay attached to the right pieces.

- **v281 · 2026-12-16:** Set a refinery 10 km away ablaze and watch it unzip on the horizon: flashes of light, cooling towers sinking, columns toppling, the smoke column climbing, and the booms arriving seconds later. Leave a burning site mid-chain and it keeps going without you. Try it: god menu → Chaos → Set every chain site in view ablaze (chain burn all), then fly viper agl 1500.

- **v280 · 2026-12-16:** Internal: titan landmark bookkeeping and T4 lane notes (no gameplay change).

- **v279 · 2026-12-16:** Cross into the Neon Realm and it is night forever (striped retro sun, ringed planet, square stars, lit city) while the clock says noon; the Storm Realm turns slate black with constant lightning, the Volcanic Lands get a red ash sky, the tundra aurora curtains. Try it: Tab → Time & Weather → Sky (force Neon / Storm / Volcanic / Aurora) or 'Fly into eternal night'; commands biomesky force neon / biomesky demo neon.

- **v278 · 2026-12-16:** F1 and Tab now open the Codex / god menu every time (a key released inside the search box no longer swallows the next press). TRY IT on the god tools (slow-mo, director, map, teleport, Become, spawn, bookmarks) now captions the exact key to press on your device.

- **v277 · 2026-12-16:** The fallen titan bridge, hollow stump arenas and Root Gates now break: the bridge span snaps and crashes into its gorge (cars on the deck ride it down), stump wall sections topple, the Root Gate falls across the road. Try: titans bridge go, gas, then titans bridge break (or bomb them).

- **v276 · 2026-12-16:** Open the Codex (F1, or ☰ → Codex) after an update and a gold ✨ WHAT'S NEW card plays every page added since your last visit back to back, with title cards and slow-mo on each big hit (codex tour new); the tour chip now shows a progress line per scene.

- **v275 · 2026-12-16:** Press F1 or / (pad View + D-pad ↓, phone ☰ → Codex) for the Codex: every feature's page with controls for your device and its live keys, NEW badges for what landed since your last visit, and TRY IT (or T / pad X) that drops you straight into the scene with the key to press. The 🎬 SURPRISE TOUR card plays 5 random TRY IT scenes as a self-running trailer (codex tour 5).

- **v274 · 2026-12-16:** Slow-mo after-images trail the fastest cars again, Kestrel punches cleanly through walls at speed instead of stalling on them, ki blasts shove each car once, and the CHAIN CAM no longer jumps when the world recentres. Try: K for slow-mo in traffic, or fly Kestrel fast into a building. Health check after 257 lands: boots clean on desktop and phone.

- **v273 · 2026-12-16:** Refineries, fuel depots, fireworks factories and power plants now stand on the horizon up to 15 km away (cooling towers, flare stacks, tank farms, red beacons blinking at night), and a burning site raises a smoke column you can see for kilometres. What you burn stays burnt, even after you leave. Try it: god menu → Chaos → Set every chain site in view ablaze (or chain burn all), then climb to 1.5 km.

- **v272 · 2026-12-16:** The flight crash-choices panel, the title prompt, main menu, pause/settings panels and the debug drawer no longer blur the live game behind them (a per-frame canvas read-back): they are near-opaque glass cards with a white hairline edge. Crash a plane and look top-left, or open the pause menu.

- **v271 · 2026-12-16:** Explosive barrels now go up in a rolling 3-4 s chain instead of one bang: a blast kills only its neighbours and flings the rest, which explode where they land or cook off in the burning puddles (20% fly as rocket barrels). Try: Tab > Weapons > Explosives > 'Barrel pyramid + 3 C4', then lob a grenade (grenade launcher) into it.

- **v270 · 2026-12-16:** With Settings → Auto-reset on, Becoming a new car within 6 s of a blast no longer fades and respawns it; the countdown now also starts for every way the car blows up (crash, cook-off, missile), not only X.

- **v269 · 2026-12-16:** Fleet and traffic cars now crumple like yours: doors and hoods spring open and swing as they drive on, fast corner hits throw wheels, rear hits rupture tanks that draw a fuel line the flame can chase, and a tanker past 120 dp ruptures and burns. Try: fleet spawn sedan ahead 12, then damage blast ahead 12 r 5 power 6.

- **v268 · 2026-12-16:** Between the titans: fallen titan bridges (a road along a dead giant's spine over a 150 m gorge), hollow stump arenas (400 m across, wall-ride bowl, kickers) and Root Gates (a 300 m root arch over the road), all joined to the road network. Try: titans landmarks, then titans bridge go / titans arena inside / titans gate go (or Teleport → Places).

- **v267 · 2026-12-16:** New weapons in the wheel: sticky bombs, C4, timed bombs and proximity mines (hold FIRE to throw farther, a dotted arc shows the landing; ALT / right mouse detonates in a ripple, 5+ charges roll a slow-mo CHAIN CAM), plus explosive barrels that leak, chain and sometimes fly as rocket barrels. Try: Tab > Weapons > Explosives > 'Barrel pyramid + 3 C4', or command 'explosives setup'.

- **v266 · 2026-12-16:** Fix: god menu ▸ World ▸ Chain sites ▸ Rebuild (or `chains reset`) now rebuilds only the chain sites; craters, felled giants and trees, the neon realm, Lake City and airport wrecks elsewhere stay as you left them. Health check after 245 lands: boots clean on desktop and phone.

- **v265 · 2026-12-16:** hero look nearest plane; hero beam charge 2 now tracks that airliner through the whole charge and tears it apart (the beam reaches it up to 6 km); a quick tap of ALT no longer fires a stray ki blast.

- **v264 · 2026-12-16:** Blow up your car, then Become another one (Y quick list, Tab ▸ Become, or 'become car.coupe'): the burnt-out shell stays where it lies, still burning, then smouldering, and your fresh car appears in a free spot beside it. Explode, become, explode again to build a smoking row of wrecks.

- **v263 · 2026-12-16:** Wrecked engines now smoke, catch fire and cook off 6 s later unless water reaches them; a ruptured tank draws a glossy fuel line you can light (sparks, blasts, turbo flames) and the flame races after your car at 12 m/s: outrun it or blow up. Try: wreck leak, drive, wreck ignite; or Tab → Chaos → Vehicles → Leak fuel / Set my engine on fire.

- **v262 · 2026-12-16:** The Nova Beam's release now punches the lens (chromatic split), the air shimmers where it bites and facades keep scorched holes; the ground pound grows with the hero's form, and hero slam from 300 dives and pounds a 55 m ring of flipping cars.

- **v261 · 2026-12-16:** Become the hero (hero) and FIRE throws rapid homing ki blasts; hold right mouse / I (phone ⚡ CHARGE) to charge the Nova Beam, release to sweep a 3 km beam through towers and planes (full power glasses a molten trench); Q pounds the street and flips every car around, in the air a dive slam. Try: hero beam charge 2.5 sweep right 60

- **v260 · 2026-12-16:** Developer note: the hitch tour after the shadow-pass fix is recorded (shadow shader switching gone; what still stutters is physics with 1000+ bodies, garbage collection and origin shifts). No gameplay change.

- **v259 · 2026-12-16:** Crashes now wreck your car by zone: doors spring open and flap on real hinges (brake and they swing wide), a popped hood flies up against the windshield at speed, hard corner hits rip wheels off so the car drops onto its sparking chassis, and big hits fold the body in. Try: wreck left 60, wreck front 160, wreck wheel fr, or Tab → Chaos → Vehicles → Wreck my car; R repairs.

- **v258 · 2026-12-16:** The giant commands now include B16's titan trees: 'giants' lists them (id titan-<i>_<j>), 'giant fell tree e' / 'giant fell titan-12_-80 w' fells one, 'fly jumbo target giant tree' crashes into one, and the dominoes run across kinds: a falling neon titan or monolith fells the titan tree it hits, a falling titan tree takes every giant in its path. Try: biome go titans agl 1500; giant fell tree e

- **v257 · 2026-12-16:** chain go fireworks / refinery now works right after start-up (the sites near the city are always known), and target gas station aims at the pumps.

- **v256 · 2026-12-16:** The sun's shadow pass no longer re-selects its depth shader for every batched object (farm buildings, traffic, wonders, titan trees, Lake City): less garbage collection and steadier frames in busy places. Check with perf json: shadowSubs counter.

- **v255 · 2026-12-16:** Light a fireworks factory and its whole stock goes up over ~30 s: peonies, willows, crackles and rings 100–250 m up colouring the valley, ending in a magazine finale and a white flash. Try at night: Tab → Chaos → Night sky show (or: night; chain go fireworks air; chain ignite fireworks; watch chain).

- **v254 · 2026-12-16:** Every city titan's spiral road is now joined to the road network: an access spur from the nearest country road ends at the ramp's foot (signposted '<titan> Spiral Road'). Try: biome go titans, then spiral go and drive back down the spur, or follow the signs from any forest road.

- **v253 · 2026-12-16:** When a giant topples near you the director films it at full scale: TIMBER profile, looking up the trunk, a lens in the drop zone as the crown comes down, impact slow-mo, then a crane-up along the fallen giant. Try: giant fell nearest (big ones hand the camera back mid-fall: tap 👁 WATCH IT LAND / O, or director giant for the whole thing).

- **v252 · 2026-12-16:** Refineries, fuel depots, fireworks factories and power plants now stand on gravel yards near the city (and a gas station at every highway rest stop): hit one tank and the fire walks the whole site for ~30 s. Try: chain go refinery air, then chain ignite refinery (Tab → World → Chain sites, Teleport → Sites 💥).

- **v251 · 2026-12-16:** Typing 'titan fell nearest e' fells the nearest horizon giant again (alias of 'giant'); the far-north titan trees keep their own 'titans …' commands. Fixes the health check (undocumented alias).

- **v250 · 2026-12-16:** The ground can now be wounded for real: felled giants dig a trench as long as their trunk and land in it, and the new crater / trench commands cut real terrain you can drive into (tiles and colliders change; Restore destruction heals it). Try: crater 70 28, then gas 4.

- **v249 · 2026-12-16:** Integration health check: desktop + phone smoke clean apart from a duplicate 'titan' command (fixed upstream in v243), 7 command aliases added to the endpoint docs (kestrel, jw, pdamage, bomb-cam, roadstyles, cm, missiletruck). The health script now catches duplicate command names and unmarked cross-lane edits without a browser.

- **v248 · 2026-12-16:** God menu → Weapons → Car loadout has a new 'Car missiles + MG' preset (Homing, Salvo, Bunker Buster, MG); 'Explosives' now includes the car missiles too.

- **v247 · 2026-12-16:** Crossing the 2 km floating-origin boundary (or teleporting far) no longer rewrites every destructible in the world: D01 now refreshes them lazily, near ones first, so origin shifts cost ~1-2 ms less. Try it: drive or fly far out of the city (or 'teleport' 60 km away) and watch 'perf shift' in the console.

- **v246 · 2026-12-16:** Car missiles polish: the 8-rocket salvo now marches away from your car in zigzag pairs across the road (4 big fireballs, every rocket flips cars); the bunker buster noses up and hangs before it pitches over into its dive. Try: weapon carSalvo, then J on a jam.

- **v245 · 2026-12-16:** Any car is a missile truck: pick Homing, Salvo or Bunker Buster (mouse wheel / [ ] / hold Z) and a 4-tube rack unfolds from the roof. Homing: hold I/right mouse until the red box goes solid, J fires (hold B + J = rear launch loop). Salvo: J ripples 8 rockets (coloured flares at night). Bunker Buster: hold I to mark a roof, J: it climbs, dives through the roof, missile cam. Try: Codex X02 or 'carmissiles setup'.

- **v244 · 2026-12-16:** Spawn silent burnt-out wrecks: charred, glass gone, crumpled, hood blown off, some on their roofs, the freshest still smoking. Try god menu ▸ Chaos ▸ Vehicles ▸ Aftermath (fleet wrecks 8), Spawn ▸ Cars ▸ Burnt-out wreck, or fleet spawn taxi wreck.

- **v243 · 2026-12-16:** Drive a 12 m road spiralling 1–2 km up a titan's trunk into its canopy city (spiral go, or Places → Spiral Road), then park on the cargo lift and ride it to the crown (lift go; lift cut drops it). Titan verbs now live under 'titans' (titans fell nearest e).

- **v242 · 2026-12-16:** Felled giants now come down through structural collapse: the notch blows out, the trunk drops onto its stump and hinges over (the tip of tall ones goes supersonic), breaks where you hit it, and lands in pieces you can drive along; dominoes still knock the next giant over. Try: biome go mushrooms agl 300; giant fell nearest e.

- **v241 · 2026-12-16:** Internal: T2 lane notes for Spawn anything (G04).

- **v240 · 2026-12-16:** Things rained from the sky (Tab → Spawn → ☁ Sky) now mark each landing spot with a ring that tightens and glows hotter as it falls, plus a falling whistle. Try: spawn god.crate x25 sky, or spawn god.tnt-stack sky for a TNT carpet.

- **v239 · 2026-12-16:** The first 2 km boundary crossing no longer stutters (every world-shift listener is warmed at boot), Math.hypot is gone from core code (it allocated every call), and the hitch tour now reports what you actually see. Try it: fly a jet fast ('fly viper agl 250 speed 300') and watch for a smooth crossing.

- **v238 · 2026-12-16:** Notes only: no game change.

- **v237 · 2026-12-16:** Giants and towers sound their size: the base cracks a beat after you see it, the trunk groans as it leans, the crown roars through the sky and the landing rolls toward you along the trunk with a sub rumble and a ground shake (D03 chimneys and D02 towers groan too). Try it: fly to a titan and run giant fell nearest, or type sound giant 3000 2500 to hear one.

- **v236 · 2026-12-16:** Flying a plane or jet? Spawning in front now drops things in the air ahead of you at your height (far enough to see them coming), so you fly straight into a crate cloud or flak bursts. Try: become plane.viper agl 400; spawn god.crate x25 scatter.

- **v235 · 2026-12-16:** Driverless cars spawned with ▶ At me (Tab → Spawn → Motion) now hold 100 km/h until they hit something; cars left behind by Become count toward the spawn cap and Clear spawned removes them. Try: spawn god.dumb-car.muscle x10 line moving toward.

- **v234 · 2026-12-16:** D03 docs: the collapse API (column, chain, register) is documented for other features (titan trees, bridges, wonders).

- **v233 · 2026-12-16:** D03 fix: a blast that destroys several segments of a chimney or column at once now fells the part above the highest break as one block (no floating hinge), and staged structures bring down everything resting on a failing section.

- **v232 · 2026-12-16:** Tab → Spawn now has chips for count (×1–×25), shape (line · grid · ring · scatter), where (in front · crosshair · map · sky) and motion (▶ At me = a wall of cars driving straight at you). New toys: crate stacks that splinter, TNT crates that chain-explode, kicker and mega ramps, dumb cars. U (pad View+X, phone ↻ AGAIN) repeats the last spawn at the crosshair; try spawn god.tnt-stack ahead 40.

- **v231 · 2026-12-16:** D03: spawn a 180 m viaduct with parked cars (Spawn ▸ Structures ▸ Viaduct, or 'collapse spawn bridge ahead 70'), then 'collapse topple bridge' (or any weapon on a pier): both spans on that pier swing down about their other pier and slam into the ground, cars riding them down.

- **v230 · 2026-12-16:** Lane notes only: how the road and traffic streaming stays hitch-free (no gameplay change).

- **v229 · 2026-12-16:** Dense traffic no longer churns memory (fewer GC stutters while driving), a teleport refills the streets over a few frames instead of one, and arriving on an airport pad in view builds it in slices. Try it: drive downtown in heavy traffic, or teleport onto an airport.

- **v228 · 2026-12-16:** Far and mid giants outside your view are no longer drawn (more of the ones you see fit the budget), near giants now catch car and plane shadows, and the mushroom forest is denser (B12 numbers, bouncier caps 0.92). Try: biome go mushrooms; giants 8.

- **v227 · 2026-12-16:** Every canopy city titan now has a branch airstrip on a flattened limb (airstrip go, or Places → Branch Airstrip) with planes to board; big hits in a canopy shake loose 300 house-sized leaves that spiral down for a minute (leafstorm) and plaster your windscreen.

- **v226 · 2026-12-16:** D03: knock out one side of a tower's lower floors and it now leans, hinges over and slams into its neighbour, which can fall on in turn (DOMINO ×N toast); try Tab ▸ World ▸ Topple the tallest tower or 'collapse topple tallest toward nearest' downtown. Falls under 120 m near you are real rigid bodies after 28° (they shove cars and bounce off stumps).

- **v225 · 2026-12-16:** Due north 300–700 km (biome go titans, or Teleport → Places → Canopy City): a forest of 2–4 km titan trees on arching roots, with canopy cities on their decks. Fell one with 'titan fell nearest e' (30 s fall, city raining down, dust wall, dominoes) or snap a limb with 'limb snap'.

- **v224 · 2026-12-16:** Notes only: the ki hero's internals are documented for the next hero powers (H02 to H10).

- **v223 · 2026-12-16:** Roads now stream in tiny slices: no more 120 ms freezes after a teleport or when a jet crosses new land, origin shifts got cheaper, and dense traffic stopped churning memory. Try it: teleport 60 km away from the map, or fly a Viper low at full throttle.

- **v222 · 2026-12-16:** Big superhero landings now cut to a low slow-mo shot of Kestrel in his crater, and breaking the sound barrier low over the city rocks parked cars, sets off alarms and breaks glass. Command flights launch with a crack and hand control back as soon as you steer. Try: hero at downtown agl 300; hero fly e speed 420 agl 40

- **v221 · 2026-12-16:** Video makers can put jet cannon fire on a single part of a sky plane: 'aim #12 engine2' (also wingL3, fin, fuselageCenter…) — the gunsight leads that part, so the engine bursts into fire and the wing folds away on cue.

- **v220 · 2026-12-16:** Internal notes only: no gameplay change.

- **v219 · 2026-12-16:** The ki hero now drops into a real superhero landing (one knee down, fist on the ground), shows km/h, MACH and height under the top bar, leaves a ki trail at speed and glows in his forms (1 gold, 2 blue, 3 violet: up to 3.6x speed). Hold Ctrl over a roof to land on it. Try: hero at downtown agl 600; hero form violet; hero land

- **v218 · 2026-12-16:** Felling a giant no longer stutters at the start or on impact: the ground crush rolls along the trunk over a few frames. Try: biome go titans agl 900; wait 3; giant fell nearest e

- **v217 · 2026-12-16:** Seas seen from high up no longer flicker where the ocean meets the far horizon ring. Try: horizon 90; fly jumbo agl 3000 over sea

- **v216 · 2026-12-16:** Jet bombs now show where they will land: a fall line and impact cross in the gunsight. Cluster bombs burst 300 m up into 24 bomblets that carpet 90 m of ground, the Wraith's guided bomb glides to a locked target, and holding ALT with a bomb selected rides the camera down with it (try: fly hammerhead, 'weapon clusterBomb', fire, hold ALT or 'bombcam').

- **v215 · 2026-12-16:** Dense giant forests (mushrooms, crystals) now keep their frame rate: the nearest giants get the detailed model, the rest show their silhouette instead of popping. Try: biome go mushrooms agl 600; giants 10

- **v214 · 2026-12-16:** New playable hero (Become → Characters, or the command 'hero'): fly where you look, double-tap boost to dash through the sound barrier (vapour cone + boom), punch cars down the street (FIRE), smash through towers and dive into superhero landings (Q). Try: hero at downtown agl 1500; hero fly to park speed 420; hero land

- **v213 · 2026-12-16:** D03 structural collapse: spawn a 120 m smoking brick chimney (Spawn menu or 'collapse spawn chimney ahead 80'), blast or ram one side of its base and it hinges over away from you, crushes whatever it sweeps through and lands in drivable pieces under a dust wall; 'collapse spawn column 1000' fells a 1 km test column.

- **v212 · 2026-12-16:** Titan trees, giant mushrooms, crystal colossi, bone giants, granite needles in the alps, icebergs and monoliths now stand at real places out to the horizon; bomb one, ram it or type giant fell nearest e and it falls for ~30 s, knocking over every giant in its path. Try: biome go titans agl 900; wait 3; giant fell nearest e (or giants to list them)

- **v211 · 2026-12-16:** New 'become back' swaps you into what you were just before, right where you are. Becoming something during a director shot now hands the camera straight back and sweeps it to your new body; the quick list (Y) pre-loads its tiles while you choose.

- **v210 · 2026-12-16:** no gameplay change. GAME_OVERVIEW.md describes the whole game: stack, controls, cameras and recording, automation, performance, how to add objects, quirks, the top 10 and 80+ scenarios.

- **v209 · 2026-12-16:** Jets fire heat-seekers that growl, lock with a steady tone and curl after the target, then hunt the hottest thing in view when they lose it. Press H (pad D-pad right, phone FLARES) for flares that decoy missiles; hold H 1 s for ANGEL WINGS, 24 flares in two burning arcs (try 'jetweapons incoming 2' then 'flares').

- **v208 · 2026-12-16:** Press Y (pad View+Y, phone: long-press ☰) for the Become quick list: 8 tiles + height chips while the world slows to bullet time. Swap into a Viper off a jump (lifted to 200 m at cruise), a car from 3 km (it falls), car.coupe/muscle/hatch/suv; a car you leave at speed rolls on, and WATCH IT follows one you left mid-air.

- **v207 · 2026-12-16:** Fighter jets now have their own cannons (Viper 20 mm, Wraith 25 mm, Hammerhead 30 mm) with a lead-computing gunsight: put the round pip on a plane until the box turns green. Every hit damages the exact part it hits: engines catch fire and tear off, wings split, tails come off (try: Codex › Jet weapons, or 'jetweapons setup' then 'weapon cannon').

- **v206 · 2026-12-16:** In the neon realm every car, bus and truck on the light-trail roads is now dark glass with glowing outlines (body, windows, wheel rims) in the colour of the district it drives through, and the nearest ones cast pools of coloured light on the road. Try it: drive style neon speed 40, then cars rush.

- **v205 · 2026-12-16:** Fly high and the land no longer fades into a fog wall: a horizon ring carries the terrain, its seas and biome colours out to 30-90 km (by quality and altitude), with biome-tinted haze and tall peaks always readable. Try it: horizon 90; fly jumbo at 0 -14000 agl 2500 heading n

- **v204 · 2026-12-16:** Roads in the neon realm are now black glass: edge lines glow in the colour district you are in, light pulses race along every lane at 60 m/s with the traffic, barriers and bridges carry light tubes, and blasts send a ring of light through the road. Try it: god menu World → Roads → Neon run, or drive style neon speed 70 (roadstyle tells you what you drive on).

- **v203 · 2026-12-16:** Your car can now be invincible: blast waves, crash landings, dents and tyre bursts bounce off a shimmering cyan hex shield that ripples where each hit lands (a meteor arrival gives you 2 s of it). Try Tab → Chaos → Vehicles → Invincible car, or the command 'invincible 20'; X still blows the car up.

- **v202 · 2026-12-16:** The teleport warp now also hides its own first stall and holds until the destination renders smoothly (up to 3 s). In a command script, wait N after a teleport counts from the moment you land: try 'teleport highway; wait 2; blast huge ahead 700'.

- **v201 · 2026-12-16:** Teleporting far out (Tab → Teleport, or 60 km away) no longer freezes a frame while the megastructures around you are worked out: they now settle nearest first in the background and the wonder at your gate stands within about a second (wonders go pyramid; wait 2; wonders hit pyramid).

- **v200 · 2026-12-16:** Planes taken by the 🪄 Puppet strings while landing or parked now retract their gear and landing lights once they are airborne.

- **v199 · 2026-12-16:** Map (N) → tap any plane in the sky → 🪄 Puppet → tap what it crashes into (a place, a spot, another plane): violet ki strings fly it in while the camera rides behind it, with a wide slow-motion shot at impact. Also god menu → Chaos → Puppet strings, or the command puppet spawn jumbo to downtown.

- **v198 · 2026-12-16:** A plane you leave in the air (become anything else while flying) is now always the real airframe with its damage, and flies like it: blow the left engines (1, 2) of a jumbo, then become foot: it rolls hard into its dead side and corkscrews down. 'ghost' shows bank and damage; 'ghost watch' films it.

- **v197 · 2026-12-16:** Log trucks no longer stutter the first time their load comes off (the log material is prepared while the game loads).

- **v196 · 2026-12-16:** Tab → Teleport → Bookmarks: 📌 Save this moment (place, ride, speed, time, weather, chaos…) or ⏸ Save on the edge (it reopens frozen behind TAP TO UNLEASH); open it again, Copy link / Share, Delete. Commands: bookmark save / load / list / script; links ?autostart#bm=<code>.

- **v195 · 2026-12-16:** The bottom-right weapon info card (desktop, while armed) is now a solid pastel card instead of blurred glass: no more per-frame canvas read-back, so the game stays smooth behind it. Arm a weapon and look bottom-right.

- **v194 · 2026-12-16:** Arriving at a mountain lake now greets you with its name and altitude, and on high quality mist and spray drift off river rapids near the camera; phones keep the moving water on the seas for speed.

- **v193 · 2026-12-16:** Leave a plane in the air (Become anything, swap planes mid-air, or board another sky plane) and the empty plane flying on is now the one you flew: torn wingtips, black scorch marks and burning engines stay. Try: become plane.jumbo agl 2200; engine 1; wing left far; become foot; ghost watch.

- **v192 · 2026-12-16:** More trucks in Tab ▸ Become ▸ Trucks: a 53 m road train (`truck roadtrain`) that folds across every lane, the Rook Tipper (V tips 60 t of rubble out of its bed) and the Ferro Churn mixer (V pours concrete; roll it and the drum tears off and rolls away). Trucks now hiss their air brakes and puff diesel soot.

- **v191 · 2026-12-16:** Rivers are now real water: rippling strips racing downstream with white rapids. Blow one up with a big blast (or the 'surge' command) and a 60 m water column erupts, rains back on the banks, and a surge rolls downstream sweeping cars along.

- **v190 · 2026-12-16:** Lane notes for the Neon realm (no game change).

- **v189 · 2026-12-16:** The Neon realm's pyramids, arches and rings stream in with smaller GPU uploads, and a jumbo shattering a pyramid no longer interrupts the damage system mid-hit. No new controls.

- **v188 · 2026-12-16:** In the Neon realm, flying or driving through an arch (or the Sun Gate) makes it flare white with a chime, and flying through the Lightwell's beam whites out the whole realm with a glitch. Try Teleport > Places > Sun Gate and fly south.

- **v187 · 2026-12-16:** The Neon realm now has a soft synth pulse on its 100 BPM beat (neon pulse off mutes it), a sub-bass sweep on every bass drop, a chime when you fly through a ring, and rain that falls as glowing streaks in each district's colour.

- **v186 · 2026-12-16:** Thousands of birds now fill the world: pigeons on city plazas burst into the air when you drive at them, gulls circle the coast, geese fly over in V's and a starling murmuration swirls at dusk. Explosions and big shockwaves knock whole flocks out of the sky, and flying a plane through one can set an engine on fire. Try it: Spawn → Animals, or the command animals flock 1500

- **v185 · 2026-12-16:** The Neon realm gains a 3 km Ring Road floating 55 m up (Teleport > Places > Neon Ring Road drops you on it): drive it, then drop boom to blast a gap and watch the deck fall. Laser fences line the realm roads and snap with sparks when you drive through, and a ringed magenta planet hangs in the night sky.

- **v184 · 2026-12-16:** Teleports and resets keep their cover until the new place renders smoothly (arrival streaming happens behind it), shared materials stop re-picking shaders every frame and origin shifts got cheaper. Try it: Tab → Teleport somewhere far, or 'teleport at 60000 -55000'.

- **v183 · 2026-12-16:** Seas now carry shipping data: straight deep-water lanes, harbours with 20 m dredged basins and berths, and open-water anchorages where carriers wait (Halcyon Anchorage, Coastline Harbour). Try the 'lanes' command, Tab → Teleport → Seas & sites, or 'fly viper agl 6 over river'.

- **v182 · 2026-12-16:** AI big rigs: `truck convoy 3 tanker` (or Tab ▸ Spawn ▸ Trucks) puts up to 3 semis with real trailers ahead of you, keeping their lane at 80 km/h. Ram one: tankers burst into a fire river, carriers spill their cars.

- **v181 · 2026-12-16:** ☄ meteor arrivals (Tab → Teleport → ☄ chip, or teleport city.downtown alt meteor) no longer dent the car or pop a tyre after you land in the crater: you wait out of the blast wave and get 2 s of invincibility.

- **v180 · 2026-12-16:** Three new rigs (Tab ▸ Become ▸ Trucks, or `truck carrier|logs|container`): crash the car carrier and its 8 cars somersault over the cab, tip the log truck (or press V) and 12 logs roll down the road, hit anything at speed with the container rig and it flies off, bursting open.

- **v179 · 2026-12-16:** In the Neon realm, 1 km wireframe whales now swim overhead: fly through one (whale go) and it glitches apart, reassembling 20 s later. You and nearby traffic leave 10-second ribbons of light coloured by each district.

- **v178 · 2026-12-16:** Water is everywhere now: mountain lakes at any altitude get the real ocean surface (waves, glitter, turquoise shallows) and rivers count as water. Hit water fast and the car skips like a stone, floats nose-up 4 s, then sinks in bubbles; try 'shore lake speed 45' or the 'water' command.

- **v177 · 2026-12-16:** Teleporting far away no longer stutters when crashed planes or sky traffic are around: far wreck pieces settle where they lie (and wake up again when you come back within ~200 m), and new sky planes are brought in one per frame. Try it: shoot down an airliner, then teleport at 7000 -3000 and back.

- **v176 · 2026-12-16:** Pedestrians now check only the crowds near them (sorted index) instead of every crowd in the city, and the last per-frame arrays in the people / character code are gone: steadier frame times when you drive through packed sidewalks or a concert crowd.

- **v175 · 2026-12-16:** The Neon realm now has glowing glass pyramids, arches and floating rings, plus the 1.2 km Neon Grand Pyramid, the Sun Gate and the Lightwell (Teleport > Places). Crash a jumbo into one (pyramid go, then fly jumbo target pyramid) and it shatters into thousands of tumbling neon sticks; fly through a ring for a chime.

- **v174 · 2026-12-16:** Teleporting a plane to 500 m / 3 km / 10 km now measures the height over the ground under you; teleport wonder.stone-arch / teleport violet / teleport biome neon resolve by kind, name or biome key (places lists every id). Hover a Teleport card and the destination starts streaming (once Z09 lands).

- **v173 · 2026-12-16:** Pedestrians, ragdolls, the shockwave and engine/weather sound no longer make garbage every frame (Math.hypot, Rapier getters, update ranges), so fewer GC hitches driving through busy downtown. A car explosion's flying-part clanks and screams are now spread over a few frames instead of one: press X downtown and it should no longer stutter.

- **v172 · 2026-12-16:** Trucks (V03): Tab ▸ Become ▸ Trucks ▸ Fuel tanker rig (or `truck tanker`): a 3-axle Ferro Hauler semi pulling a 32 t tanker on a real hitch. Brake hard in a bend to jackknife it, G unhitches, `truck ignite` ruptures the tank: a 45 m fireball and a river of burning fuel running downhill.

- **v171 · 2026-12-16:** Tab → Teleport has arrival chips on top (Auto · Ground · 500 m · 3 km · 10 km · ☄ Meteor · on foot; pad LT/RT): a one-second warp, then cars roll in at 60 km/h on a road, planes arrive level at cruise facing the place, cars dropped from altitude fall. ☄ rides a fireball down into the place and leaves a crater: try teleport city.downtown alt meteor (also: type 12000 -40000 in the search, Pick on map, Random place).

- **v170 · 2026-12-16:** Fly due south past 700 km (biome go neon) into the Neon realm: the day switches off, a striped retro sun sits on the horizon and a glowing grid in five colour districts covers the glass plains. Any big explosion drops the bass (flash, grid ripple, glitch) and burns craters into the grid; try district pink, then drop boom.

- **v169 · 2026-12-16:** Airports now build their runways, paint and lights in a background worker and finish in tiny frame slices, so driving or flying toward an airport no longer hitches (perf run: airports p95 128 ms → 4 ms). Try fly jumbo agl 25 toward the nearest hub; perf shows airports.build.

- **v168 · 2026-12-16:** Health check after 148 lands: the game boots clean on desktop and phone with wonders, busy skies, shockwaves and artillery in. The ghost command (your empty planes still in the sky) is now documented under its alias leavebehind too: become plane.jumbo agl 2500; wait 3; become foot; leavebehind.

- **v167 · 2026-12-16:** The Halcyon ferries and the terminal ramp no longer create garbage every physics step (steadier frame times near the terminal).

- **v166 · 2026-12-16:** The harbour, marina and ferry channel are dredged (deep blue water at the quay, ready for ships), the Halcyon ferries trail white V wakes, and the ferry line never doubles up at a berth. Try: teleport ferry; ferry go.

- **v165 · 2026-12-16:** Draw a line on the map (right-drag / long-press + drag) → 🎯 Artillery: a ranging round with white smoke, then a shell every 0.5 s walks explosions down your line; also 🎯 Artillery here on any spot, god menu Chaos → Airstrikes (where you look / draw on the map / tap a spot), and gca `strike artillery here heading 90`. DANGER CLOSE flashes when it lands near you.

- **v164 · 2026-12-16:** The start city now has a waterfront on the Halcyon Sea: a marina with 24 boats and a fuel dock that chains for 15 s (marina fuel), a harbour whose three 60 m cranes fall like dominoes (teleport harbour; cranes topple 1), and car ferries every 6 min from a terminal at the end of the promenade with a lifting launch ramp (teleport ferry; ferry go; ferry board).

- **v163 · 2026-12-16:** The shadow pass no longer makes three.js re-select the depth shader dozens of times per frame when cars, crowds and instanced props cast shadows together: less CPU and garbage per frame, fewer GC stutters while driving.

- **v162 · 2026-12-16:** Shockwaves now hand their front to the upcoming glass system so building windows will pop in a ring as the wave races out; nothing to try yet beyond shockwave huge ahead 300.

- **v161 · 2026-12-16:** Big shockwaves now refract the view along the edge of their air bubble, burst the windows of parked cars as the ring hits them, carry tumbling leaves and chips, and knock airliners caught inside a huge or nuke shell out of the sky. Try shockwave huge ahead 300 from a car park or a plane.

- **v160 · 2026-12-16:** Teleporting far away now does its ground and road lookups while the screen is black instead of freezing the frame before the fade. Weapon picks, spawns and Become now signal effect owners to pre-compile what comes next (perf.prewarm), and 'perf hitches' names physics catch-ups more clearly.

- **v159 · 2026-12-16:** Lane notes only: where the plane leave-behind and the director's WATCH IT follow live.

- **v158 · 2026-12-16:** After you leave a plane in the air, the map (N) shows a glowing mark where it will hit with a live countdown (tap it for a director cut there); sky-plane cards now say if a flight is taking off, on final, landing or parked.

- **v157 · 2026-12-16:** Medium and bigger explosions (your own car's X too) now send a bright ring and a dust wall racing over the ground: parked cars tip over row by row and their alarms start, people fall in a spreading circle, trees bow (huge/nuke flatten forests), streetlights blink off, and the camera punches as the front passes. Try Tab → Spawn → Explosions → Shockwave only, or the command shockwave huge ahead 300.

- **v156 · 2026-12-16:** Hitch tour fixes: the physics engine no longer re-maps every collider after every step (most of the 50 MB/s garbage while driving), heavy destruction slows game time slightly instead of stuttering, and the first explosion's heat-haze shader (300 ms freeze) plus plane shadow shaders now compile behind the loading bar. New dev tools: node scripts/perf/hitch-tour.mjs and scripts/perf/profile.mjs (--cpu / --alloc).

- **v155 · 2026-12-16:** A huge blast (within 250 m) or a nuke (within 1.5 km) now pops the 1-2 tyres facing it when its wave hits your car: BANG, rubber shreds, the car drops onto its rims, pulls to that side and drags sparks. Try: Tab → Chaos → Vehicles → Blow two of my tyres, or 'wreck tyre fl' (R repairs).

- **v154 · 2026-12-16:** Become anything else while flying (Tab → Become, or board another plane from the map) and your old plane keeps flying with nobody at the controls, noses over and spirals into the ground. Tap 👁 WATCH IT (or press O) and the director follows it down to the crash; command: ghost watch.

- **v153 · 2026-12-16:** Park on any runway (car, plane, on foot) and arrivals go around ~90 m over you in slow-mo, their wake rocking your car; cruise flights now join airport approach queues and the far sky (impostors, strobes) is finally visible from the ground. Try: traffic block (or Codex → Busy skies → TRY IT).

- **v152 · 2026-12-16:** The map's chaos layer now shows T5 chaos live: a burning airport glows with a live count (⛽ tanks ✈️ planes, red while the chain runs, orange while it burns), a leaking tanker counts down where it drives (⛽ TANKER 4 s), a pileup of 5+ cars glows with its count (💥 PILEUP ×37). Try: airport ignite, then N.

- **v151 · 2026-12-16:** Chaos 'Falling plane' now takes a real flight from the busy skies (or stages an airliner just out of view): an engine catches fire, tears off half way, the crew fights it with gear down and landing lights flickering, and it hits the marked field exactly on time, then a river of burning fuel and the tanks going off down the skid. Try Tab → Chaos → Falling plane, or the command chaos event plane staged ahead 650 (near = it crosses your road low).

- **v150 · 2026-12-16:** Rolling into a wonder viewpoint's turning circle now shows a "🔭 Viewpoint · name" card. Try it: drive road vista, then drive to the end of the road.

- **v149 · 2026-12-16:** Notes only: no gameplay change.

- **v148 · 2026-12-16:** Spawned cars that cruise (fleet spawn taxi x4 ahead 30 ai cruise) switch their headlights on at night, so taxi roof signs glow; sirens keep flashing on top. Try: night; fleet spawn taxi x4 ahead 30 ai cruise speed 14

- **v147 · 2026-12-16:** Every wonder now has its own road: a brown sign at the junction names it, and the road ends at a viewpoint (turning circle, stone parapet, telescopes, bench) facing the wonder. Try it: Tab → World → Roads → "Drive to the nearest wonder viewpoint" (or drive road vista).

- **v146 · 2026-12-16:** In the police car, ambulance and fire truck the phone SIREN button shows a 🚨, the tow truck's HOOK a 🪝. The kart and bubble car keep their speed when you lift off the gas.

- **v145 · 2026-12-16:** fleet preview <id> puts any vehicle on a slow turntable next to you for close-ups (fleet preview off). Vehicles spawned right after a long teleport now wait for the ground to load instead of falling through the world.

- **v144 · 2026-12-16:** Tab → Time → Map sets how fast the world runs behind the open map (Frozen · 10 % · Full speed); Tab → Chaos → Map toggles the explosion rings and 'Film the last explosion' cuts the director camera to the latest blast.

- **v143 · 2026-12-16:** On the live map, a nuke's or meteor's ring is no longer pushed out by the hundreds of collapsing buildings after it: the map keeps the big moments and thins out the small ones (N, then nuke anything).

- **v142 · 2026-12-16:** Every frame over 33 ms is now recorded with its culprit (shader compile, GC, physics, upload or the system / feature): run 'perf hitches', or 'perf show' for red ticks. Boot shader warm-up fixed for the High preset, plane shaders no longer thrown away after 20 s, and first-time spawns / Become compile in the background instead of freezing the frame.

- **v141 · 2026-12-16:** The map (N) is now live: the world keeps running at 10 % behind it (⏱ chip / K freezes), every plane in the sky moves on it (crowds cluster, tap to zoom), every explosion blooms as a coloured ring (tap a ring = the director camera cuts there), right-drag / long-press-drag draws a line for ☄️ Meteor rain or ✈ Strafe run, / searches places, biomes and flights, keys 1–6 toggle layers.

- **v140 · 2026-12-16:** Police, ambulance and fire truck: V = siren + flashing light bar (fleet siren on lights up traffic). Fire truck: J / FIRE sprays a 60 m water cannon that shoves cars and puts out burning wrecks. Tow truck: G hooks the car behind you. Blow up the ice-cream van (fleet spawn icecream) for a sprinkle bomb; jump the school bus and 20 crash-test dummies bail out.

- **v139 · 2026-12-16:** Megastructures: the Chaos director's collapse event now topples nearby wonders in stages from their weak spot (the arch keystone, a Sentinel's head, the tether 3 km up) instead of all at once; phones draw distant wonders as cheap blocks sooner. Set Chaos to Mayhem near a wonder to see it.

- **v138 · 2026-12-16:** Lane notes for the sky-high bridges (no gameplay change).

- **v137 · 2026-12-16:** Halfway across the 16 km Halcyon Bridge, a 600 m cable-stayed span now hangs between two A-frame pylons 190 m above the sea, with blinking beacons. Try drive road halcyon speed 45; turbo on (or Tab → World → Roads → Drive onto the Halcyon Bridge).

- **v136 · 2026-12-16:** Specs for the hero vs planes, inside planes and passenger reactions now use the new sky-traffic API; no gameplay change.

- **v135 · 2026-12-16:** A 16 km six-lane bridge now crosses the Halcyon Sea 55 m above the water, and every narrow strait has a cable-stayed sky-high crossing with A-frame pylons. Try Tab → World → Roads → 'Drive onto the Halcyon Bridge' (or drive road halcyon / drive road bridge); site spurs now get guardrail gaps at highway junctions.

- **v134 · 2026-12-16:** Megastructures (S01) complete: a space-elevator tether rises 30 km from 14–20 km out (ram it: the top whips into space, the rest falls in coils across 10 km), 600 m ring walls around 12 km of land (breaches spread arc by arc), and Sentinel awakening: hit a statue's hood, its eyes flare, it turns to you, and its head rolls downhill flattening the forest. Try: wonders hit tether · wonders hit sentinel · God → Teleport → Wonders.

- **v133 · 2026-12-16:** Follow-up to the 10x weirdness rings: the map zoomed all the way out (N, then Home or wheel out) now loads the whole 40/120/300/700 km ring world in a few big tiles instead of stalling on hundreds. Altiports and desert air bases sit in ring 1+ now (40 km+): 'biome go alpine' then 'fly wraith at nearest altiport runway'.

- **v132 · 2026-12-16:** Lane notes for the explosion kit; the heat haze pass no longer allocates per frame.

- **v131 · 2026-12-16:** 29 original vehicles join the fleet: bubble car, hypercar, limo, kart, rally car, cabrio, camper, ice-cream van, police, ambulance, fire truck, tow truck, school bus, double-decker, monster truck, 6x6. Tab > Become > Cars / Trucks, or Tab > World > Vehicles > Line up every vehicle (fleet lineup).

- **v130 · 2026-12-16:** Every fireball now ripples the air with real heat haze (Medium/High), the far boom lands with a lens punch, nukes burn the frame white, huge blasts roll a base surge over the ground and burst your car's windows within 250 m; new crystal / voxel / candy / storm blasts in Tab → Spawn → Explosions (try: blast huge ahead 260).

- **v129 · 2026-12-16:** Lane notes for busy skies (P04); no gameplay change.

- **v128 · 2026-12-16:** The nearest airports now have a queue of planes on final (gear and landing lights down, flare, touchdown, roll-out) and departures rolling down the runway and climbing out; at night the landing lights make a line of stars toward the runway. Shoot a plane on final and its debris takes the next one behind it (up to 3 deep). Try: traffic density busy, then traffic airports.

- **v127 · 2026-12-16:** Megastructures (S01) grow: 3 km stepped pyramids with gold capstones (one 21–26 km from the city), hooded stone Sentinels 1.2 km tall (a group 12–17 km out) and fields of 40 black monoliths that fall like dominoes. God → Teleport → Wonders; break a wedge, a neck or a slab and watch it peel, topple and chain. Try: wonders hit pyramid · wonders hit sentinel neck · wonders hit monoliths base.

- **v126 · 2026-12-16:** Trees, farmhouses, barns, wind turbines, boulders and biome crystals/candy are solid near you now: bump them and you stop, hit them fast and they go down (pines topple the way you hit them, houses pancake in a cloud of planks, turbines fall with their rotor still spinning) while your car ploughs on; fences, bushes and hay bales burst as you drive through, and fast crashes set trees and barns alight. Try it: 'biome go forest car', then full throttle + turbo into the trees (or 'scatter break 40' next to a farm).

- **v125 · 2026-12-16:** Megastructures (S01), first wonder: a 5 km stone arch, apex 1.8 km, stands 7–10 km from the city (more every ~25 km), visible from tens of km. God → Teleport → Wonders takes you to its gate (ground or in a jet at 500 m / 3 km); fly under it, ram it, or put a missile into its keystone: the halves sag, then fall into kilometre-wide dust walls. Commands: wonders, wonders hit arch, fly jumbo target arch.

- **v124 · 2026-12-16:** The agent text view (gca.state()) now shows an INTERCEPT line while a SHOOT DOWN runs (phase, target #, range, closing speed, slot error, CINE countdown, lock and kill window), and every phase change lands in EVENTS. Try: ?agent, then shootdown setup; shootdown.

- **v123 · 2026-12-16:** No new gameplay: integration health check after 103 part-4 lands (desktop and phone boot, drive, explode and reset with no errors). On phones the director's witness-cam caption no longer covers the Reset button. Benchmark Boulevard now has a Codex page (try Z01). Endpoint §13 now points to the god menu (Tab / ☰).

- **v122 · 2026-12-16:** The sky now holds hundreds of flights between airports: open the map (N) and tap any plane, 2 km or 40 km away, for Shoot down / Ram / Watch / Nuke or the new 🛫 Board (you take its controls at its altitude and speed; command: board nearest). At night far planes blink with strobes; Tab → World → Sky traffic sets Off to Holiday rush.

- **v121 · 2026-12-16:** Chaos now has a sound: disasters bring emergency sirens racing in from far away (they bend in pitch as they pass), and Tab → Chaos → Apocalypse blares an alert, lands a choir hit and winds up air-raid sirens across the land (all-clear when it ends); far nuke flashes go silent until the rumble arrives and their EMP kills the sirens. Try: sound apocalypse; sound raid on; sound siren police 500.

- **v120 · 2026-12-16:** Every map card now has action buttons: right-click anywhere (or long-press) and hit ☄️ Meteor here or ☢️ Nuke here, airports get 🛫 Take off here, and tapping a plane in the sky offers Shoot down, Meteor it, Ram, Nuke. F (pad RB) runs the highlighted one; video maker: map act meteor 1200 -800.

- **v119 · 2026-12-16:** R01 lane notes and endpoint docs for the road commands (roads, drive road, route).

- **v118 · 2026-12-16:** R01: every airport now has its own access road to the network; on highways a card announces each junction ahead. Tab → World → Roads drops you on the nearest highway or country road at speed; the map's directions reach any place.

- **v117 · 2026-12-16:** New showpiece + stress test: type `bench` (or god menu ▸ Chaos ▸ Showpieces) to pack the nearest highway with every vehicle kind and a roadside crowd, then watch a jumbo dive into it in slow motion; a result card shows fps, worst frame and draw calls. Developers: `node scripts/perf/run.mjs --quick` compares 3 perf scenarios with the new baseline.

- **v116 · 2026-12-16:** Weirdness rings are 10x bigger and 10x further apart: realistic land for 40 km around the city, dramatic from 40 km (right across the Halcyon Sea in the south and west), uncanny from 120 km, fantasy from 300 km, absurd beyond 700 km, each biome now tens to hundreds of km wide. Getting there stays instant: Tab -> Teleport -> Biomes (all 27 biomes plus new 'Ring 1-4' entries that drop you just past each border), the map zooms out to ~5,000 km (N, then wheel out or Home), or 'biome go <key>' / 'teleport ring.3'.

- **v115 · 2026-12-16:** A pancaking tower now throws a rising dust billow off every crushed floor, so the cloud swallows the falling block and shows above the neighbouring buildings. Try: city blast ahead floor 2 power 40.

- **v114 · 2026-12-16:** Towers that pancake are now filmed by the director camera (a lens on the falling block, slow-mo on the ground hit), and at night every hole you punch shows a warm lit office behind it. Try: night, then crash or shoot a building (J / left mouse), or the command city blast ahead floor 2 power 40.

- **v113 · 2026-12-16:** R01: two-lane country roads now wind between the highways on a 1.6 km grid: dashed centre line, guard posts, curve chevrons, lay-bys, traffic. They meet highways at T-junctions (the median opens) and bridge over them elsewhere. Drive off any highway junction to try one.

- **v112 · 2026-12-16:** Tab → Chaos now opens on a live banner (level, next event countdown, what's running) and leads with the director: Chaos level, a new How often slider (0–3× the event rate, = chaos rate 2), then Trigger now cards that climb from Lively to Apocalypse with level badges. The Chaos tab button shows the level while chaos is on.

- **v111 · 2026-12-16:** ragdoll blast now throws people at ~16 m/s by default so the pile lands inside the blast radius and the next ragdoll blast launches it again (speed 60 for a bigger throw).

- **v110 · 2026-12-16:** Ragdolls thrown faster than 22 m/s now crack windows, cars and walls they hit, and the longest flight of the session pops an air-record toast. Try: ragdoll here 40; ragdoll blast radius 30 speed 90.

- **v109 · 2026-12-16:** New developer tool: type `perf` to see p95 frame time, draw calls, triangles and which feature costs the most; `?perfhud` (or `perf show`) puts a live frame graph top-left, and the debug panel (`) has a Perf section.

- **v108 · 2026-12-16:** On foot, getting run over, blown up or landing faster than 25 m/s now throws your own body as a ragdoll (third-person camera follows it; any key gets you up). Flying bodies knock over the people they hit, planes scoop up bodies, lightning jolts people into the air.

- **v107 · 2026-12-16:** God menu (G01): Teleport cards whose place id is not a plain word now run and show map go X Z (absolute coordinates), so every command in the detail strip can be pasted straight into gca.

- **v106 · 2026-12-16:** Chaos lightning bursts, raining cars and falling planes now always come down 150-900 m from you, in front of the camera, so you never miss one. Try: chaos wild and keep driving.

- **v105 · 2026-12-16:** God menu polish (G01): Teleport cards show a compass needle pointing at the place from where you look ("3.2 km, behind you, left"), the card you pick flies at the screen as the menu drops away, the header shows the world crawling at 15 % (🧊 when frozen), and the phone bar is compact enough for two rows of big tiles.

- **v104 · 2026-12-16:** The chaos director's collapse event now brings down biome border spires and airport fuel tanks near you (buildings join when they become destructible), with a matching BREAKING headline. Try: chaos event collapse near a border spire.

- **v103 · 2026-12-16:** Every person you hit with the car or a blast now becomes a real ragdoll: cartwheels, flailing arms, bounces, then lies in a crumpled pose until the next blast throws the pile again, then gets up. Try: ragdoll here 40; ragdoll blast (or drive into them).

- **v102 · 2026-12-16:** At chaos Apocalypse the sky now burns deep red-orange with a smoky orange haze (it read as pale pink before); on phones the BREAKING ticker sits under the top bar instead of covering the RESET button. Try: chaos apocalypse.

- **v101 · 2026-12-16:** Generators that register their buildings with destructible cities can now give their own facade material (the neon metropolis will fracture with glowing neon chunks). Nothing new to try yet in the start city.

- **v100 · 2026-12-16:** Each biome now tints the fog and water, sets its own view distance and weather odds, and fills the air with its particles (pollen, ash, embers, snow, rainbow sprinkles, fireflies…). Try: biome force testgarden wave, then look around.

- **v99 · 2026-12-16:** God menu (G01): Tab / pad View / ☰ top-left drops the world to 15 % and opens 8 tabs (Teleport, Become, Spawn, Weapons, World, Time & Weather, Chaos, Codex) with search across all of them, recents, ★ favourites and the gca command of every card; 🎲 SURPRISE ME rolls a place + machine + burst (surprise 42 replays one). Also in the pause menu.

- **v98 · 2026-12-16:** R01: the 6-lane highways now run in every direction forever (south and west too, ringing the Halcyon Sea); junctions never sit in water, short sea/lake crossings are bridges and wide straits get 55 m sky-high humps. Drive out of the city any way and keep going.

- **v97 · 2026-12-16:** Sustained gunfire now cracks buildings open: a few bullets burst a shop window or a glass-tower bay into shards, concrete shrugs bullets off (use rockets). Try: shoot a glass tower downtown with J / left mouse.

- **v96 · 2026-12-16:** Lane notes for SHOOT DOWN (no gameplay change).

- **v95 · 2026-12-16:** SHOOT DOWN: the autopilot now finishes its turn onto the target's heading before the braking run (no more chasing the slot sideways after a wide conversion), and slows for tighter turns while lining up.

- **v94 · 2026-12-16:** Collapses now rumble, thud floor by floor and boom when they hit the ground; shop windows and glass towers burst into shards; a falling tower smashes its neighbours' shop fronts; a nuke turns every building it reaches into smoking rubble with dust walls. Try: city blast tallest floor 3 power 40, or blast nuke.

- **v93 · 2026-12-16:** Chaos at Apocalypse now rains glowing embers and ash under the red sky and flashes an EMERGENCY ALERT; falling planes mark their crash site with a pulsing red ring; new chaos events: airport fuel-farm fire and building collapse. Try: chaos apocalypse, or open the game with ?chaos=all.

- **v92 · 2026-12-16:** SHOOT DOWN: starting head-on, the jet now breaks out sideways and never passes within ~400 m of the target; while it flies you in, look at another plane and press L to switch onto it; a target too low to slot behind offers a 💥 RAM IT button.

- **v91 · 2026-12-16:** Tab → World → Turn the world into… (or biome force testgarden wave): a shimmering wave races out from you at 2 km/s and rewrites terrain, trees and colliders behind it, popping everything it passes. Biome things now break their own way: crystals shatter, candy pops, voxels tumble.

- **v90 · 2026-12-16:** SHOOT DOWN (P02): in a fighter jet look at a plane (yellow diamond) and press L (pad D-pad ←, phone SHOOT DOWN, or map card ✈ Shoot down): the autopilot converts onto its tail, brakes into a firing slot 250 m behind it, plays a letterboxed CINE past your canopy, then hands you the stick with the target locked. Try `shootdown setup` then L, or `shootdown nearest`.

- **v89 · 2026-12-16:** Every city building now breaks for real: crash through a shop window and the bays above fall on you, rockets punch holes and peel facades, and a floor that loses its support brings the whole tower down floor by floor into a rolling dust wall and a rubble hill (lights die floor by floor at night). Try: city blast tallest floor 3 power 40 (restore: Tab ▸ World ▸ Restore destruction).

- **v88 · 2026-12-16:** The world now attacks itself around you: Tab → Chaos → Chaos level (Calm / Lively / Wild / Mayhem / Apocalypse) schedules falling planes, gas-main chains walking down the street, tanker fires, meteors, quakes, raining cars and pileups near you and in view, a BREAKING news ticker names each one, and at Apocalypse the sky turns red. Try: chaos mayhem, or chaos event gasmain ahead 200.

- **v87 · 2026-12-16:** Walking an airliner's cabin now uses the on-foot pad buttons: A sprints, B grabs a seat, RT jumps, D-pad ← goes to the window. The flight meanings come back when you take the controls again. Try it: fly the jumbo and press F (pad X) to get up and walk.

- **v86 · 2026-12-16:** Small performance polish for the far-airport parked planes (no per-frame garbage while nothing burns).

- **v85 · 2026-12-16:** Airport discovery now runs in a background worker, so flying a jet across the world no longer hitches every few seconds while new airports are placed; airports and their map pins appear around you as before.

- **v84 · 2026-12-16:** fly jumbo target <place> and target <place> now take every place that 'places' lists (wonders, biomes, airports, towers), and the director's anticipation shot reads the homing target through a stable API. Try: director on; fly jumbo target <any id from places> in 12

- **v83 · 2026-12-16:** When the director camera films a shot, its name (e.g. ORBIT) now sits in the bottom-left of the letterbox instead of under the EXPLODE / RESET button, on desktop and phone. Try it: X to blow up the car with the director on (O).

- **v82 · 2026-12-16:** Airports 3–12 km away now show their parked jumbos, airliners and jets, and they cook off if you hit them from afar (meteor, missile, nuke). Open the map (N), tap any airport pin and press 🛫 Take off here (F / pad RB) to start on its runway into the wind; Tab → World → Airports picks the plane.

- **v81 · 2026-12-16:** Lane notes for the biome map (no gameplay change).

- **v80 · 2026-12-16:** Two new map buttons: 🌍 shows every ring and biome at once (Home key), 🎲 drops you 500 m above a random weird biome (a car flies in by jet). Map tiles now follow each biome's own ground look as the biome files land. Try: map surprise ring 4

- **v79 · 2026-12-16:** The map (N) zooms out to ~500 km: 27 biomes painted in their colours (neon grid, candy stripes, salt polygons, lava veins), glowing ring borders with names, every biome/airport/sea as a pin with nothing locked. Right-click or long-press anywhere drops a pin; teleport at Ground/500 m/3 km/10 km (a car flies in by jet). Try: map world

- **v78 · 2026-12-16:** Under the hood: the endless world is now built from 27 biome definition files (height, colours, scatter, snow line). Nothing looks different yet: the weird biomes switch on file by file.

- **v77 · 2026-12-16:** Phone: every mode without its own controls (hero, trucks, ships as they arrive) now gets the walk stick on the left and drag-anywhere-to-look, like on foot. Lanes: actions can be gated with when(), slot buttons can share a spot by visibility.

- **v76 · 2026-12-16:** Lane notes only: no gameplay change.

- **v75 · 2026-12-16:** Every weapon now has a real report through the game's mixer: your minigun spins up, BRRRTs and winds down, brass tinkles on the road, far gunfire arrives a beat after its tracers, rounds crack past the camera, ricochets whine, bombs whistle down, and the seeker beeps race up to the lock tone. Your car's engine no longer goes silent when rockets explode near it. Try: weapon minigun, then hold fire (or 'sound gunfire 16 300').

- **v74 · 2026-12-16:** Controls now follow one grammar everywhere. Keyboard: Tab = god menu, N = map, K = slow-mo (NUKE / HIT PLANE CAM moved into the C camera cycle), F8 = recording mode (was U), agent freeze is F4 (was K). Gamepad: RB fire, LB alt, A boost, B brake, X enter, Y explode (hold = reset), D-pad specials, View = god menu with View + D-pad for map / slow-mo / director / Codex; unarmed planes explode the next engine on RB. Phone: MAP top-right, FIRE / ALT above the gas pedal (slide your thumb up from gas onto FIRE: the car keeps full throttle while firing), LIGHTS / HORN / LOOK above the brake, the plane's GEAR / WINGS / WALK / PART / PLANE / REPLAY beside the throttle, slow-mo / day-night chips in the top bar. Try it: keys (or the Codex page Controls).

- **v73 · 2026-12-16:** Bolts now hit the tallest tree nearby (storms, Lightning around me, chains). A blue spiral of current races down the trunk, the bark bursts off in steam, and the tree splits and falls sideways across your view, charred and burning. Try it in any forest outside the city with `lightning strike tree` (add `super` to flatten a charred clearing).

- **v72 · 2026-12-16:** Rockets, seekers, grenades, sticky bombs and bombs now go through the cinematic blast with their real push and damage (rockets throw cars like a car explosion, bombs like a tanker) and a pinned fireball: rockets/grenades/sticky = medium shader fireball, seekers/bombs = bigger 8.5 m one. Try it: weapon wheel (Z) → Rocket launcher, fire at a parked car.

- **v71 · 2026-12-16:** Light a jet's afterburner near the ground and its blast throws cars, debris and wreck pieces behind the tail, with a dust storm (or a spray wake over water). Jets boarded at any airport now fade in like at home, and R puts you back on THAT airport's stand: try 'airport fly wraith nearest military stand', crash, press R.

- **v70 · 2026-12-16:** Meteors: far-away rocks now draw a visible streak and smoke trail across the sky (pixel-width floor), impacts tell the director how big they are, and a rock hunting you no longer cuts the camera away while you dodge.

- **v69 · 2026-12-16:** Lane notes for the airports feature (no gameplay change).

- **v68 · 2026-12-16:** Meteors: 'meteor big on me' (or Tab → Chaos → Meteors → Meteor hunting me) sends a rock that leads your car and re-aims until 2 s before impact; a red ring pulses where it will land. Swerve late and the near miss launches you instead.

- **v67 · 2026-12-16:** Airports now have fuel farms, fuel trucks and baggage carts; ram or blast them (or crash a plane on the apron) and the fire walks down the line of parked jumbos and airliners, each cooking off into a burning wreck. Try: drive to an airport (Tab → Teleport → Airports) and use Tab → Chaos → Airports → Fuel farm finale, or the command "airport ignite".

- **v66 · 2026-12-16:** Director camera docs: the vertigo zoom and the take slate are now described for video makers (send director off for fully manual cameras).

- **v65 · 2026-12-16:** Trees felled by bolts, rockets, car explosions and nukes now topple charcoal-black (singed at the edge) instead of vanishing; small blasts knock over every tree they reach. New command 'trees [radius]' shows the tallest tree near you, the one lightning goes for (terrain.treesNear for F05).

- **v64 · 2026-12-16:** When the director's waiting lens sees the hit, it zooms in while dollying back: the fireball holds its size and the world stretches behind it, in 25 % slow-mo. Try: director on; fly jumbo target wizard in 10

- **v63 · 2026-12-16:** The director no longer steals the camera while you are shooting: firing a weapon hands the camera straight back, and it waits until you stop spraying. The anticipation lens now starts already framed on the incoming plane or car. Try: director on; car; teleport jump; turbo 3; gas 5

- **v62 · 2026-12-16:** Meteorites (F04): small / big / giant / EXTINCTION rocks with a plasma sheath, smoke ribbon, sonic boom, flash, crater and burning ejecta; showers; they hit planes too; the director films them coming. Try: Tab → Spawn → Meteors, Tab → Chaos → Meteor shower, or the command meteor big ahead 600 from w in 8.

- **v61 · 2026-12-16:** Each director take now gets a film slate (TAKE 07 · MEGA JUMP) with a clapper sound, cuts whip, big impacts hang on the flash for a beat before the 25 % slow-mo, and meteors or nukes far away still get filmed. Debris flying past the lens cracks the glass. Try: director on; blast huge ahead 400

- **v60 · 2026-12-16:** Generated cars (fleet rain 20, then fleet explode all) now throw 1–3 wheels that bounce away, and driving one (fleet drive sedan, X) sends its wheels flying like the hero cars.

- **v59 · 2026-12-16:** Mountains now get altiports: a short runway on a ledge that climbs 8 %, so you roll downhill and the strip ends where the mountain drops away (the nearest is ~14 km from the city). Try: "fly bizjet at nearest altiport runway", then full throttle.

- **v58 · 2026-12-16:** Sedan, taxi, hatch, wagon, SUV, pickup, sports car, micro, van, city bus and box truck built from one recipe: they dent, shed doors and hoods, and blow up in chains. Try fleet rain 20, Tab ▸ Spawn ▸ Cars / Big, or fleet drive taxi scale 3 for a giant taxi; every car gets its own quirk (roof box, surfboard, odd door, stickers).

- **v57 · 2026-12-16:** biome go <key> (and Teleport → Biomes jumps from the command) now puts you in the Viper fighter, 400 m up, heading deeper into the weirdness.

- **v56 · 2026-12-16:** A fireball that rolls over the camera now fills the view with fire while it's hot, then clears to a faint smoky haze instead of a dark wall. Fireballs are also smoother (4x finer mesh). Try: blast medium here visual

- **v55 · 2026-12-16:** The Viper now shows missiles on its wingtip rails and rocket pods under the wings, the Hammerhead hangs missiles, bombs and cluster bombs on its pylons (the Wraith keeps its in internal bays); weapons fire from those hardpoints and they all cook off when the jet blows up. Try: Become → Jets → Hammerhead, then X.

- **v54 · 2026-12-16:** Big moments near you now get filmed: mega jumps get a low tracking shot and a lens waiting at the landing, planes diving at a target get a lens beyond it, blasts and crashes get 25 % slow-mo and a cut to an orbit or wide shot, then your camera comes back. O (pad DIRECTOR, 🎬 chip) cycles off / on / on + second angle; C or a drag hands the camera back. Try: director on; fly jumbo target wizard in 10

- **v53 · 2026-12-16:** Missile locks on a Wraith take 3x longer and a lit afterburner glows hot to seekers; the jets' speed brake now really slows you (about 9 m/s² at 900 km/h); breaking Mach 1 below 200 m drops a beat of slow motion with a camera jolt. Try: fly wraith agl 60 speed 1100 kmh over sea, then afterburner on.

- **v52 · 2026-12-16:** The world now has 5 distance rings (realistic → dramatic → uncanny → fantasy → absurd) and 27 biome regions chosen by distance and direction; the Halcyon Sea's far shores are already the dramatic ring. Each new biome gets a title card, and a broken line of glowing rock spires you can topple marks every border from 12 km out. Try Tab → Teleport → Biomes, or the commands biome go violet / biome list / ring.

- **v51 · 2026-12-16:** Three original fighter jets park past the jumbo at the airport and fly from the first second: throttle past 92 % lights a blue-white afterburner with shock diamonds, B in the air opens the speed brake, held stick = endless rolls and loops, crossing Mach 1 booms, and an exploding jet cooks off its missiles one by one. Try: Become → Jets, or the command runway viper then afterburner on (Codex: Fighter jets).

- **v50 · 2026-12-16:** There is now an airport about every 9 km in every direction (international hubs, regional fields, desert air bases, military bases), each with runway lights, terminal or shelters and planes parked on every stand: drive up and press F to take one. Try: Tab → Teleport → Airports, or the command "fly airliner at nearest hub".

- **v49 · 2026-12-16:** Jams stuck behind a wreck now honk in a wave down the queue (every car its own horn, trucks with air horns, angrier the longer it lasts), far pileups crunch a beat after you see them, a wreck's horn can stay stuck on, and when you honk (H) the drivers around you honk back. Try: pileup setup, or 'sound honk 8' / 'sound crash 12'.

- **v48 · 2026-12-16:** Health check after 30 lands: all green. A car blast's fireball now thins out when the chase camera sits right at it, so the cooling soot shell no longer covers the screen (press X, watch the wreck); goto is listed as teleport's alias.

- **v47 · 2026-12-16:** The new shader fireball now has a soft smoky rim and per-pixel boiling detail: hot creases, charred lobes, a ragged dissolve into soot. Try 'blast medium ahead 60' or Tab → Spawn → Explosions.

- **v46 · 2026-12-16:** F05: with Lightning around me at 15+/min, a bolt into a tower jumps to the next tall thing within 60 m (up to 3 hops) instead of chaining off every roof; ball lightning and lightning car blasts use the new cinematic explosion kit (neon-blue for ball lightning). Try: lightning around on rate 20 near the towers.

- **v45 · 2026-12-16:** Headless smoke runs, the timelapse and the film recorder turn off Chrome's Windows occlusion tracking, so an idle or locked laptop no longer freezes the page. A timed-out smoke screenshot now says why (hidden page: retried once; backdrop-filter: names the elements).

- **v44 · 2026-12-16:** F05: struck traffic cars lose control and roll to a stop, drivers swerve around bolts and ball lightning, zaps and orbs crackle, and with Lightning around me on the tallest tower or wonder near you becomes a glowing lightning rod. Try: lightning around on rate 20, or Tab → Chaos → Lightning.

- **v43 · 2026-12-16:** Every explosion is now a layered film-grade blast in 4 sizes (small, medium, huge, nuke): boiling shader fireball, hot flying chunks, crater fires, smoke column, cook-offs, and far away the boom and camera shake arrive 2 s late. Try Tab → Spawn → Explosions, or the gca command 'blast huge ahead 700'.

- **v42 · 2026-12-16:** F05 Lightning strikes: Tab → Chaos → Lightning → "Lightning around me" makes bolts hunt around you in any weather (crowds light up like an X-ray then fly, cars spark and wail, trees split and burn, glowing burn figures race over the ground). Also Ball lightning (Chaos button or Spawn → Disasters) and gca: lightning strike crowd | lightning ball ahead 30.

- **v41 · 2026-12-16:** The ?debug panel has a new Feature state section: every feature's live numbers (damage hits, traffic cars, weapons ammo…) refresh twice a second, changed values flash with ↑/↓, click a feature to fold it, filter, pause or copy the JSON. The same view as text: the new command fstate (fstate damage).

- **v40 · 2026-12-16:** Only your own car blowing up cuts to the crash cinematic now; rockets, sticky bombs and tankers going off next to you just shake the camera and shove it away from the fireball. Try it: blow up a car 5-10 m away with a sticky bomb or rocket while driving.

- **v39 · 2026-12-16:** A bolt in the nose now kills your avionics for 4 s: the cockpit glass goes dark and sputters, the flight HUD glitches out, no stall warning or missile lock, then a reboot with red fail flags and a chime. Try it in any plane: god menu Chaos → Planes → Avionics blackout, or the gca command blackout 4 (lightning on sky planes uses E03's full failure table again).

- **v38 · 2026-12-16:** When lightning hits your car the engine dies for ~3 s: lamps blaze then flicker, blue arcs crawl over the paint, the HUD dash flickers, the gas is dead, then the starter cranks it and it catches with a flame pop. Try it: Tab/GOD → Chaos → Stall my engine, or the command stall 3.

- **v37 · 2026-12-16:** No gameplay change: integration health check after the first 18 part-4 lands (desktop and phone boot, drive, explode and reset with no errors). Section 13 now says the god menu (Tab) has not arrived yet: until it does, use each feature's commands (registry lists every god-menu item).

- **v36 · 2026-12-16:** Gamepad: tap SLOWMO (View + D-pad ←) for bullet time, hold it half a second for a speed sheet where the D-pad or stick scrubs the speed live (A keeps, B cancels); the pad rumbles as time sinks, freezes or snaps back, with a heartbeat while it crawls, and phones buzz. K now also works in menus and missile views.

- **v35 · 2026-12-16:** Lane notes for dense traffic (R04); no gameplay change.

- **v34 · 2026-12-16:** Traffic slice C (R04): ram a car carrier and its 7 cars tumble off the decks as physics cars; a badly damaged tanker leaks, drags a burning fuel trail, then goes up in a huge fireball that throws the traffic around it; cars torn apart by a blast go up a moment later (chain reactions). Queues stuck behind a wreck honk in a wave of horns and flashing headlights. Big pileups near you get a slow-motion beat and a PILEUP ×N counter. Headlight beams at night on high quality. Lightning near the road makes drivers stop.

- **v33 · 2026-12-16:** God menu ▸ Weapons: pick a loadout preset for the car, the plane and on foot (everything, guns + laser, explosives, MG + rockets); bottomless magazines toggle; clear all projectiles and charges. Seekers and lock-on never target yourself.

- **v32 · 2026-12-16:** Tooling only, no gameplay change: the lane launcher now really opens the live-preview tab (vite on port 5999) in Windows Terminal. Its arguments are one quoted string and the inner ';' is escaped.

- **v31 · 2026-12-16:** No world edge any more: the out-of-map limit is gone, fly any distance in any direction. The city beach now faces the Halcyon Sea (~28 km across) whose far shore is high sea cliffs; past ~13 km more named seas appear in every direction, joined by straits, plus rivers along the valley floors with gorges and deltas. New commands: sea, sea list, sea cliffs, sea straits, river; teleport sea.<id> arrives 500 m above that sea's shore. City coast, pier, lighthouse, cove and bridge unchanged.

- **v30 · 2026-12-16:** New: whatever you control is armed (car, plane, on foot). Left mouse / J fires, right mouse / I is alt (zoom, lock-on, detonate), mouse wheel or [ ] cycles, hold Z for the weapon wheel (the world slows to 30 % while you pick; Alt + wheel still zooms the camera). Eight weapons from the first second: machine gun with tracers, rocket launcher, minigun, seeker missiles (hold ALT until the box turns green), grenade launcher, sticky bombs (ALT blows them all), a heat laser that leaves the ground burning, and bombs. FIRE + ALT held together for 1 s = everything at once. Sky planes lose parts to gunfire; one shot that downs an airliner drops into an OVERKILL slow-mo. Phones: FIRE, ALT and a WEAPON chip (tap = next, long-press = wheel). Video maker: weapon, trigger, aim, loadout and gca.json().features.weapons (section 13, X01).

- **v29 · 2026-12-16:** No gameplay change: builder notes for the character system.

- **v28 · 2026-12-16:** Static crowds (the concert, mini crowds) now flinch when the sound of a blast reaches each fan (343 m/s), so a far explosion sends a visible wave through the crowd a beat after every head has turned to the flash. GPU only: no cost while nothing blows up.

- **v27 · 2026-12-16:** Roads come alive (R04): city streets and highways full of cars, taxis, vans, buses, semis, tankers and car carriers that follow lanes, stop at the red lights you see, queue at stop signs, change lanes and flow onto the highways. Near you every car is solid; ram one or blast it and it flies as a real physics car. Fog/rain make drivers see less and react later: chain-reaction pileups. Explosions make drivers panic (brake, swerve, reverse, U-turn). New commands: cars off|light|normal|rush|jam|stats|clear, jam, convoy, pileup setup; gca.json().features.traffic. God menu: World → Traffic density, Spawn → Traffic.

- **v26 · 2026-12-16:** New destruction core (D01): every explosion, crash, plane impact and nuke now goes through one damage system. Propane spheres (spawn damage.gastank, or damage tanks 6 ahead 40) set each other off in chain reactions with a CHAIN REACTION callout; big blasts throw real chunks that glow molten orange, trail smoke (steam in the rain), bounce off your car and settle into solid rubble you can drive over; rubble heaps; sky-dropped tanks blow up on landing. New damage command (blast, chain, tanks, debris, pile, restore, stats). Destruction stays until damage restore (god menu: World, Restore destruction).

- **v25 · 2026-12-16:** New: Spawn → People (person, dancer, street fighter, marcher, phone filmer, waving and cheering fans; with sky they rain down flailing and get back up). Spawned people half-turn toward any blast, flinch when the boom arrives, cower close by and get thrown by the shock front inside it (they land flat and get up again). Video maker: char lineup (all 20 moves side by side), char spawn N clip [at X Z], char play, char aim (a fist tracks a sky plane), char blast, char clear; gca.json().features.characters. Codex: People of the world.

- **v24 · 2026-12-16:** New: bullet time (F08). K (phone: the ⏱ chip, pad: hold View + D-pad ←) sinks the world to 10 % in a quarter second while the camera keeps full speed; Shift+K (or the chip's long-press sheet) freezes it completely, Alt + mouse wheel sets 0–50 %. While time crawls, fast things leave ghostly after-images, the frame cools under a soft vignette, a ripple runs out from the centre and the lens tightens; leaving snaps it all back with a kick. Huge moments near the camera (whole-plane explosions, plane crashes, nukes) get an automatic 25 % dip (once per 5 s), and your own car or plane blowing up in bullet time freezes on the first flash. Commands: bullettime on|off [0.01–0.5], bullettime freeze [seconds], autoslowmo on|off; state in gca.json().features.slowmo. wait counts game time, so it stretches in slow motion and stops during a freeze.

- **v23 · 2026-12-16:** The Codex has its first pages (driving, flying, on foot, explode & reset, map): try core.car / core.plane / core.foot / core.explode run their demos. New: teleport at X Z [agl M] [heading deg] [speed m/s] goes anywhere by absolute coordinates, whatever you are (a plane arrives flying). Becoming another plane type while flying now swaps in mid-air. Bookmarks (coming) can already save the time, the weather and who and where you are.

- **v22 · 2026-12-16:** Every head within 25x a blast's radius (up to 1.2 km, the whole concert included) snaps toward the fireball at the flash; the close ones scatter, everyone else flinches when the boom reaches them (sound at 343 m/s); people near a blast come out sooty (fades in a minute); everyone blinks. Under the hood: a live pose path for characters near the camera and 20 new baked moves (hover, fly, fighting stance, jabs, hook, uppercut, kicks, charge, beam, orb lift, skydive, flail, pilot seat, phone filming, dance, march, wave, cower) for the hero, fights and skydives to come.

- **v21 · 2026-12-16:** New: become foot. You step out beside your car anywhere, or (from a flying plane) jump out at its height and speed and skydive down. On foot, explode is a self-destruct blast that throws you high into the air (everything around reacts), reset puts you back on your feet at the nearest road, interact next to your car gets you back in, and become car brings the car to you. On phones the walk stick and buttons appear on foot. The agent text view, forecast and tap-to-hold keys now understand the new modes; become shows a short toast.

- **v20 · 2026-12-16:** Storm lightning rebuilt (E03): branching bolts grow down from the clouds, flash 3–5 times, light the sky and clouds and the thunder follows by distance. In any storm the bolts hit the tallest things around you: towers lose their tops, roofs spark, cars stall (a second hit blows them up), people are knocked flying, water flashes a blue ring with stunned fish, trees split and burn. Flying? Blue St. Elmo's fire crawls over your wingtips, then the bolt takes a part: wing tips torn off, engines on fire, stabilisers and the tail blown away; a violet superbolt hits two parts and can blow the fuel tank. Spider bolts crawl along the cloud base and red sprites flicker above the storm from 3 km up. God menu: Spawn → Lightning bolt (U repeats), Chaos → Lightning magnet. Video maker: lightning strike [here|crosshair|plane|car|sky|x z] [super] [part], lightning magnet on [s]|off, lightning rate, lightning sprite, lightning status.

- **v19 · 2026-12-16:** Part 4 plumbing is in: every new feature now plugs into the game by itself (god-menu data, keys, pad and phone buttons, its own commands). New commands that work for everything as it lands: registry (what exists, with its owner), become <id> (become plane.jumbo / become car at the same place, speed and height: become car in mid-air and the car drops out of the sky), spawn <id> [xN] [ahead M | sky | at X Z], teleport <place> (registered places and the old map places), places, try <codexId>, keys [mode]. gca.json() now has control ({ playable, mode }) and features. Tab no longer opens the map (N does): Tab is reserved for the god menu. Also fixed: steer left|right in a car no longer answers 'not in a control room'.

- **v18 · 2026-12-16:** no gameplay change. The live preview shows what landed since the last reload.

- **v17 · 2026-12-16:** no gameplay change. The 8 terminals now spend their time building features instead of testing them.

- **v16 · 2026-12-16:** no gameplay change yet. The plan for part 4 is in: 182 features (endless world from realistic to absurd, 27 biomes incl. the neon realm, volcano eruptions, storm lightning that tears planes apart, 8 drivable ships, fighter jets with SHOOT DOWN, fully destructible cities, an original ki hero, ragdolls, meteorites, the apocalypse button…). They will show up in section 13 as they land.

- **v15 · 2026-12-15:** part 4 begins (god mode, endless world). No gameplay change in this update. From now on eight builder terminals add features in parallel, so the version will rise often: new features are listed in the new section 13, which is generated. Re-read it whenever the version goes up.

- **v14 · 2026-11-26:** missile exhaust, centred missile cam, WATCH IT.
  - New missile exhaust: a flickering flame plus a continuous smoke trail drawn along the real flight path (one mesh per missile: it looks right at any speed, at no extra cost). Replays show the trails too.
  - The camera keeps the missile in the centre of the screen after you fire (and in NUKE CAM).
  - Your camera no longer cuts away to a plane you shot or nuked when it blows up.
  - WATCH IT (map, next to RAM IT; agent `watch <#|nearest>`): formation flight beside the plane, camera on it, about 1 km away, about 2.7 km while a nuke is on its way. STOP WATCHING in the button column.

- **v13 · 2026-11-25:** missiles: no flicker, clean aiming, the right replay.
  - No more screen flicker with missiles: in the control room and the missile / hit-plane cameras, the normal camera kept rewriting the zoom under them every frame, so the view pumped in and out. Missile chase cameras are now steady (no back-and-forth stutter), flares no longer jitter or pop, and a salvo flashes once instead of strobing.
  - Aiming: the target has a box, red until it is inside the circle, then green = locked. The circle is now the real lock zone (smaller than before: you no longer start already locked). A dashed line points from the circle to the red box.
  - Replay: after you shoot a plane down, a crash of your own plane replays **your** plane (it showed the plane you shot). The control room's REPLAY still shows the missile run. Fixed: replayed planes and missiles jumped about 2 km away after the world recentred mid-replay (the camera then showed empty sky). The replay buttons now show for a replay started from the control room, also in the car.

- **v12 · 2026-11-25:** no more overlapping buttons. The camera buttons (NUKE CAM / MISSILE CAM / HIT PLANE CAM) moved from the top centre into the right-hand button column (under the speed card in the car). While a camera is on, in the control room and in the replay, the top menu bar and Explode / Reset are hidden, so the replay buttons and the camera bar no longer cover them. The control-room key hints moved under its top line (hidden on phones).

- **v11 · 2026-11-24:** throttle, camera switches, ram replay.
  - The throttle now changes the speed for real. Top speeds: jumbo 1050 km/h, airliner 980, private jet 920, prop 340. Full power reaches the top in about 15–20 s, and idle slows down like airbrakes.
  - **NUKE CAM / MISSILE CAM** (K or the button) rides your nuke or missile, then follows the plane it hits. **HIT PLANE CAM** follows the plane you just rammed or hit. Agent: `watch nuke|missile|hit|off`.
  - After a ram, the replay records the other plane too and adds a "Hit plane" pass.
  - Fixed: up close, a missile's glow washed out the whole screen in the control room and missile views.

- **v10 · 2026-11-24:** towers.
  - 3 medieval towers (Old Keep, Watchtower, Red Roof Tower) and 4 fantasy towers (Wizard's Spire, Crystal Spire, Moon Tower, Sky Citadel Spire), all teleport places, all crashable (they topple from where they are hit).
  - Crash set-ups (`fly … target <tower>`) aim at 60 % of a tower's height.

- **v9 · 2026-11-24:** missiles smoother.
  - Firing no longer lags: the world keeps streaming around the turret instead of chasing the missile, trails are lighter, and each missile is one mesh.
  - New AUTO LOCK button (L); it also locks missiles already flying blind.
  - Your plane is paused while you are in a control room.
  - Missiles glow (exhaust flare), much brighter at night.

- **v8 · 2026-11-24:** shooting reworked.
  - The launchers are now **turrets** in the mountains only: Twin (2 side by side), Quad (4 in a square), Octo (8 in 4×2) and Nuke (2 nukes). There are no trucks, silos or city launchers any more.
  - The turret is picked **on the map** (tap it after SHOOT).
  - Aiming works: the keys no longer also drive your car or plane.
  - S fires **without a lock** too. Locked missiles always hit; unlocked ones fly straight and lock on if the plane crosses their seeker.
  - Agent: `from twin|quad|octo|nuke`; the old names still work.

- **v7 · 2026-11-24:** missiles, nukes and sky traffic.
  - Perpetual sky traffic (jumbos, airliners, jets, props) shown on the map.
  - 7 air-defence sites of 5 kinds (Twin Titan, Quad Lancer, Hornet Swarm, Hexa Pike, Doomsday Silo), each a teleport place.
  - Map: tap a plane for SHOOT (pick a site, then the control room: aim, S fires, missiles always hit, steer where), RAM and NUKE.
  - Mid-air collisions break both planes, and the replay records missile strikes.
  - Agent: `traffic`, `sites`, `shoot`, `steer`, `back`, `ram`, `nuke`.

- **v6 · 2026-11-24:** targets, concert and terrain.
  - New `fly <type> target <place> [in s] [from dir]` and `target <place>` / `target off`: homing crash set-ups (concert, stage, crowd, city, beach, airport… or x z).
  - The concert stage now breaks apart on a crash, and the crowd reacts to plane crashes (knocked flying near the impact, fleeing and screaming further out, band included). Before, they stayed perfectly fine.
  - Cockpit and wing cameras: free 360° look.
  - Terrain: smooth shading and colours instead of blocky facets. Farmland is only greens, yellows and green-browns (no purple), and mountains are smooth.

- **v5 · 2026-11-24:** passengers and crew.
  - About 30 % of the seats are taken, by the same people every flight. Most are belted, with fixed reactions: engine blast (that side panics, looks out and screams mildly), split or explosion (panic then brace), spin or dive (brace and scream now and then).
  - Two flight attendants walk the aisles. They and a few unbelted passengers get thrown around, sucked out and fall, with the same physics as you.
  - Good shots: `fly jumbo agl 1500; walk; wait 3; engine 1` (first person, then `view` for third person) or `…; walk; wait 4; split`.

- **v4 · 2026-11-24:** on foot.
  - Faster walking: the old sprint is the walk now, and speed doubles outside the plane.
  - First person has a head bob and a visible blocky hand that swings with each step.
  - Anti-noclip in the cabin: the body and the eye stay inside the curved walls, bins and ceiling, with no tunnelling through seats, even when thrown around.
  - Fixed: the commands `hold moveX` / `hold moveY` were rejected before.

- **v3 · 2026-11-24:** trees break and wrecks stay.
  - Trees break: plane parts and wreck pieces clipping trees knock them over in the direction of travel, and fast low hits smash them.
  - Crashed planes stay in the world after a respawn (last 2 wrecks, 1 on low quality, 3 on high). Their fires burn on, then fade slowly over minutes, with flames shrinking first and smoke lingering.
  - Wreck fires in general burn longer and fade progressively.

- **v2 · 2026-11-24:** replay reworked.
  - One camera for a whole pass instead of cutting every 2.8 s. The cockpit shot is gone, and Side and Ground are new fixed spectators. `replay next` restarts the clip from the next camera.
  - The plane looks intact until it actually broke: no torn edges early, no charring before the fire.
  - Fires appear only from the moment they started, and follow the falling pieces. A crash fire is no longer burning from the first frame.
  - Slow motion only around the main moments.
  - Engines can no longer be blown up after a crash or a hard landing (the buttons grey out).
  - Wing breaks now catch fire with smoke and light: a tip burns about 15 s, a half wing keeps burning.

- **v1 · 2026-11-24:** first endpoint.
  - Agent mode (`?agent`): text view, ghost-physics forecast, latched keys, timed commands, freeze and step.
  - Recording mode (`&rec`).
  - Film API `gca.film.*`, `gca.version`, `gca.ready()`, the `places` command.
  - The zero-dependency recorder `/endpoint/film.mjs`: landscape, vertical or square; dry rehearsals with a timeline
    and contact sheet.
  - Recently shipped and filmable: walking inside planes (even while they split), mid-air plane switch, a cockpit
    view that survives crashes, crash replay with rotating angles, wing breaks, night cabin lighting, beach concert
    and crowds.
