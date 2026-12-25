# Filming Grand Crash Auto unattended

For a script that plans, films and edits takes with no human watching. The full player-facing contract is
`public/endpoint.md` (served at `/endpoint.md`); this file links to its sections instead of repeating them:
commands §6, proven scenes §8, the text view §9, the recorder §10, limits §11, the contract §12.

## 1. Which URL

| | URL | Use |
|---|---|---|
| Live site | `https://grandcrashauto.netlify.app/` (recorder default) | only once it has Z13: `gca.version` ≥ **1213** and `gca.build` exists |
| Local dev server | `--local` = `http://localhost:5999/` | the builder's checkout; has every landed change at once |
| A static build, no server | `--serve <folder \| zip>` (recorder v12) | `dist/` of `npm run build`, or the kit zip of `node scripts/film-pack.mjs`: the recorder serves it itself on 127.0.0.1. Films anywhere, offline (§2l) |

- Check before filming: the recorder prints `game endpoint version N · build <commit>` (also in `events.json`:
  `endpointVersion`, `build`). In a page: `gca.version` (number) and `gca.build` (git commit, `-dirty` = built with
  local edits; on the dev server it is the commit the server started from).
- **Z13 lands on the GitHub branch `part4`, not on the live site.** Until the owner deploys, film with `--local`.
  On an older build the recorder still films, but writes no `events.json` / `.wav` and says so in `missing`.
- The dev server must already be running (`npm run dev` in the game checkout, port 5999). The first page load after
  the server starts compiles every module and can take 1–3 minutes; later loads take ~20–60 s.
- Z12: the hero, the editor, the customizer, the flat worlds, the garage and the map load on demand for players. With
  `?agent` (always set by the recorder) they load during boot, before `gca.ready()`, so scenes and timing are the same as
  before; attract mode stays off. If a part failed to download, `gca.do` loads it first and the recorder waits for it.
- On the dev server `gca.version` / `gca.build` are baked when the server starts (code changes reload live, the
  numbers don't): after new lands they can lag behind `public/endpoint.md` until the server restarts. The features
  themselves are live. `npm run build` + `npx vite preview --port <port>` serves a static build (lighter page) if
  you prefer: then pass `--url http://localhost:<port>/`.

## 2. The recorder

```
node public/endpoint/film.mjs --local --vertical --seconds 15 --name <name> --out <dir>/<name>.mp4 \
     --strict --seed 7 --sound-sync --no-open --scene-file <name>.scene
```

| Flag | Default | Meaning |
|---|---|---|
| `--scene "<cmds>"` / `--scene-file f` | required | agent commands (`;` or newline separates, `wait N` = N s of game time later) |
| `--seconds N` · `--fps N` | 15 · 30 (15 dry) | shot length · frame rate (game time = film time at any rate, §8) |
| `--size WxH` · `--vertical` · `--square` | 1920x1080 | `--vertical` = 1080x1920 |
| `--name n` · `--out path.mp4` | `scene` | file name (`videos/<name>-<time>.mp4`) · exact path (all outputs sit next to it) |
| `--url URL` · `--local` | live site | game URL · `http://localhost:5999/` |
| `--quality low\|medium\|high` | medium | keep medium |
| `--preroll S` | 0.6 | game seconds played before frame 0 (not in the video, not in the WAV) |
| `--fast-preroll` | | play the preroll as fast as the machine allows, not drawn except its last second (§2b) |
| `--batch f1 f2 …` | | several scene files, or a `.json` shot list, in one page load; the world is reset between them (§2b) |
| `--batch-fresh` · `--out-dir dir` | · `videos` | with `--batch`: a fresh page per shot, same browser · folder for the outputs |
| `--keep [min]` · `--keep-stop` | · | leave the loaded game open for the next run: it starts with a world reset, not a page load (§2k) · close it now |
| `--classic` · `--preset p` | · `veryfast` (classic: `slow`) | the old frame loop (also the automatic fallback, §2k) · x264 preset of the MP4 |
| `--dry` | | rehearsal: 540x960-class frames, no MP4; still writes `.txt`, `.sheet.jpg`, `.events.json`, `.wav` |
| `--strict` | | a scene command replying `error…` or a page error after the scene started stops the take: only the `.txt` (with the error), exit 2. The game's "worker stopped answering" notice (a busy machine) does not count |
| `--seed N` | | seeded outcome: same paint, traffic and same things broken in the rehearsal and the take, at any `--fps` (§8) |
| `--like f.events.json` | | compares the take's ending with this rehearsal: `repeat` = `same` / `different` / `unknown` in the result line and `events.json`, differences in the `.txt` (§8) |
| `--sound-sync` | | no speed-of-sound delay: every sound starts on its event's frame |
| `--no-audio` · `--music` · `--voices` | | no `.wav` · include the game music · include people's screams / shouts |
| `--alarms` | off | include car alarms in `.wav` / `.sfx.wav` (left out by default, §4) |
| `--load-timeout S` | 300 | seconds to wait for the game to boot |
| `--log-every S` · `--no-sheet` · `--keep-frames` · `--no-open` · `--chrome path` | | as before (endpoint §10) |
| `--serve dir\|zip` · `--serve-port N` | | film a static build (a folder with `index.html`, or the kit zip, read without unpacking) instead of a URL (§2l) |
| `--gpu mode` · `--gpu-check` · `--no-sandbox` | `auto` | the browser's GPU backend (`vulkan`, `anglevk`, `egl`, `gl`, `d3d11`, `metal`, `default`, `software`) · print every mode's WebGL renderer and exit (0 = one draws on the GPU) · Chrome without its sandbox (automatic as root on Linux) (§2l) |

**Outputs** (all next to the MP4, same stem): `.mp4` (H.264 CRF 17, yuv420p full range; `<name>.part.mp4` while it is written) ·
`.sheet.jpg` (4×4 frames) · `.txt` (scene, replies, text view every `--log-every` s, page errors, event summary, `time`: where the
real seconds went) · `.events.json` · `.wav` · `.sfx.wav`.

**Last stdout line** (always one JSON object):
`{"ok":true,"video":"…mp4","events":"…events.json","audio":"…wav","sfx":"…sfx.wav","sheet":"…sheet.jpg","log":"…txt"}`
(`null` = not written; `missing` = `{ what: why }`; `error` on failure; v10 adds `took` = real seconds, `loop` = `fast` / `classic`,
`page` = `loaded` / `reset` / `kept`).

**Exit codes:** 0 = every requested file written · 1 = setup / browser / game failure (no Chrome, ffmpeg, game did not
load) · 2 = `--strict` stopped the take · 3 = the take ran but a requested file is missing (see `missing`).

**A game version landing during a take** (recorder v3, always on, no flag): nothing to do and nothing to wait for.
- While the game loads: if a version lands then, the recorder loads the page again (up to 3 times), so a take never runs on
  half old, half new code.
- From "loaded" to the end of the take the page cannot be reloaded: the dev server's reload message is ignored and any
  navigation is refused. The take shows the version it loaded; the next take loads the new one.
- If the page is lost all the same, the recorder starts the take over at once (2 times at most, same command line, same
  seed, still one JSON line at the end) before it gives up with exit 1. Allow for that in an outer time limit.
- `events.json`: `servedVersion` = the version of the code that was filmed (dev server only, else null; `endpointVersion`
  lags there), `heldReloads` = reloads held during the take, `retakes` = times it started over.
- Run `public/endpoint/film.mjs` from the game checkout, or copy it again: a copy older than v3 still loses the take.

One headless browser at a time on this machine: the recorder waits for the shared lock (same lock files as the game's
smoke tests). Never run two recorders in parallel.

## 2b. Many shots, less waiting: `--fast-preroll` and `--batch` (recorder v5)

```
node public/endpoint/film.mjs --local --vertical --dry --fps 10 --fast-preroll --strict --sound-sync --no-open \
     --out-dir <dir> --batch ep12-s1.scene ep12-s2.scene ep12-s3.scene
```
- **Fast preroll:** the same game steps, undrawn (one drawn frame per game second). It gives the game real time only while a
  teleport, the ground under you or shaders load; the last game second is drawn at the usual pace. A teleport's warp always
  takes 2 s of game time (without the flag: as long as the ground loads). Measured on a busy machine: a 20 s preroll with a
  teleport in 36 s instead of 82 s. The `.txt` says
  `preroll 60 s of game time in N s (fast: …)`, `events.json` `prerollRealSeconds`.
- **Batch:** options per shot in the scene file's `#! --seconds 8 --preroll 40 --seed 7` line, or in a `.json` list
  (`[{ "sceneFile": "s1.scene", "name": "s1", "seconds": 8, "preroll": 40 }]`); they win over the command line. Do not put what
  you vary (`--dry`, `--fps`) there.
- **Reset between shots:** see §7. A reset that is not clean, a failed or `--strict`-stopped shot, or a page over 1.8 GB of
  heap = a fresh page load for the next shot, by itself. `--batch-fresh` = always.
- **Results:** a JSON line per shot when it is done (pick finished shots up early), the summary as the last line. One bad shot
  does not stop the batch. Exit 1 / 2 / 3 = the worst of the shots (failed / strict / file missing).
- **The browser slot** is held for the whole batch. After 15 min it lets waiting smoke tests go first between two shots.
- Keep `--seed` and `--fast-preroll` the same for a rehearsal and its take.

## 2c. Nothing pops in: `wait loaded` (recorder v6)

`rocket go; wait loaded; rocket reset; wait 2; …` — the scene holds until the ground, roads, sites, arches, far horizon, far towns,
spawned vehicles and shaders around you are there, then goes on and replies (`ready in N s: …`). Use it instead of a guessed `wait`
after every `teleport` / `spawn` / `freecam` / `eruption raise`, before frame 0. The held time is added to `--preroll` (`heldFrames` in
`events.json`), so the preroll only has to cover your own setup. Not ready after 180 real seconds = an `error:` reply (`--strict`
stops); `wait loaded max 300` waits longer, `wait loaded 2000` asks for less. Start moving things after it: the game clock runs
on while it holds. Endpoint "FR-0010 · Wait until the world is loaded".

## 2d. Only the normal city: `film normalworld on`

First command of a normal-city scene: no landmarks (arches, masts), discovery beams, wonders, volcano island or far mountains in the
picture for the whole take. Only the drawing changes. `film normalworld list` names what is drawn, `hide <name>` / `show <name>` adjust
it. `--batch` turns it off between shots: put it in every scene file. Endpoint "FR-0011 · Normal world only".

## 2e. No airship in the shot: `airship off`

Once, at the start of the scene: the ambient airship goes and none drifts in for the whole take (teleports included). No repeated
`airship clear`. Airships the scene flies or spawns still work. `airship on` or a reset brings it back. Endpoint "FR-0014 · No ambient airship".

## 2f. Aircraft that are not dots: `camera frame jets`

`formation 5 jets v at me flyby in 35; wait 1; camera frame jets side fill 0.5` — the camera flies with the formation and keeps it at
that share of the frame from frame 0 (`side`, `chase`, `below`, `front`, `above`; `zoom` = a long lens from where the camera is). Send it
in the preroll. `camera frame below over 3` swings round, `camera frame fill 0.8 over 4` pushes in, `camera frame off` ends it.
The plane you fly yourself: `camera frame jets me side fill 0.6 spin 6` (`me` = only yours, `us` = you and your wingmen).
The reply and `gca.json().features.skyframe.each` say how large one plane is. Endpoint "FR-0016 · Frame a formation of aircraft".

## 2g. The big crater stays

When the crater cap is reached the smallest crater goes, never the biggest: nothing to send. `crater cap max` keeps 24 craters at any
quality (the ejecta craters stay too), `crater expect 50` at the end of a scene fails a `--strict` take without a crater of 50 m radius.
Endpoint "FR-0017 · The big crater stays".

## 2h. Bombs per target

Read `targets[]` in `events.json` for "how many bombs hit it": `landed` is counted from the explosion events, each bomb on the target it
was dropped on, also when `bombs` commands overlap (before FR-0018 the newest command got them all). `bombs expect 30` at the end of a
scene fails a `--strict` take unless exactly 30 landed. Endpoint "FR-0018 · Bombs counted per target".

**The car starts over, the scene goes on:** `reset` repairs and respawns only the car, meteors / missiles / fires stay (`reset all` clears them).
`teleport` puts the car down standing still on the nearest road: `exact` = on the point, `speed 16` = moving. Endpoint "FR-0019 · Reset and
teleport leave the scene alone".

**A braked car stays where it stopped:** `brake 3` (and the S key) brakes to 0 km/h and holds, `stop` does it without a time. Only `reverse 2` or
`gas -2` backs up. Endpoint "FR-0022 · Brake means stop".

**A hit on the plane you fly:** `hit me wing right medium` (also `wing left`, `engine 2`, `tail`, `nose`; `small`, `big`): flash, then fire and
black smoke that ride on the plane, seen from the cockpit (the pilot looks round at it, `nolook` = no) and from outside. Visual only: add
`engine 1` / `wing right half`, or the word `real`. `blast medium here visual` in flight does the same. Endpoint "FR-0025 · Hit on your own plane".

**A truck that clears a traffic queue:** `truck runaway tanker at X Z heading H speed V burst M` (no brakes, throttle stuck) shoves the cars
aside and blows up after M metres; `queue 8` brings its own queue. `truck convoy` drives normally and jams on a queue. Endpoint
"FR-0023 · Runaway truck".

**A building over water is a building:** missiles on a roof, wall or deck above a pond throw no splash and no waves, and waves from a hit in
the water end at its banks. Nothing to send. `splash clear` ends every ring wave at once. Endpoint "FR-0026 · Hits over water".

## 2i. A dam that shows every hit

`dam hit 1`, `dam hit 10`, `dam hit 50` put real shells into the wall of the nearest dam: soot, then cracks, falling chunks, leaks, then it
bursts. `dam strength 4` makes it hold longer (bombs, jets), `dam stage 0..4` sets a look at once, `dam view` puts the camera in front of the
wall, `dam expect standing` / `stage 2` / `broken` checks a `--strict` take. Endpoint "FR-0020 · The dam shows its damage".

## 2j. Several cameras, one run: `cams add` (recorder v9)

```
cams add low freecam at 7.4 -1868 up 9 look 5 -1790 up 0 fov 48; cams add top freecam at 0 -1902 up 28 look 3 -1800 up 0 fov 46; cams add hood cam hood
```
Put it at the start of the scene (inside `--preroll`). The scene's own camera stays the main one; every extra camera gets its own
video of the SAME run: each tick is simulated once and drawn once per camera, so the explosion, the debris and the timing are the same
in every angle. Up to 3 extra cameras. Nothing changes on the command line.

- **A camera** = what the scene language takes for the game camera: `freecam at … look … fov …` (fixed), `freecam track me side`
  (rides along), `cam hood | chase | orbit | cockpit | wing`, `camera frame jets me side fill 0.6`, `here` (where the game camera is now).
  Moves during the shot: `cams low freecam move forward 20 up 4 over 5`, `cams low freecam look 5 -1790`, `cams low fov 30`.
- **The game's camera logic never moves them:** director cuts, crash shots, blast shake and the slow-motion lens only act on the main
  camera. Slow motion itself is the run's time, so it shows in every video.
- **Outputs:** `<name>.mp4` + `<name>.sheet.jpg` (main), `<name>-<cam>.mp4` + `<name>-<cam>.sheet.jpg` per camera, ONE
  `<name>.events.json`, ONE `<name>.wav` / `.sfx.wav` (heard from the main camera; it fits every angle, the frames are the same).
  `--dry` = the sheets without the MP4s. `--batch`: each shot names its own cameras. Result line: `"cameras": { "low": { "video", "sheet" } }`;
  a camera video that could not be written = `missing["video-low"]`, exit 3.
- **Which angle has the hit:** `events.json` `cameras[]` = `{ name, spec, video, sheet, eventsInFrame }` (first entry `main`); each event's
  `where.screen` is its pixel in the main frame and `where.cams.low` its pixel in camera `low` (`null` = not in that picture).
- **Rehearse the framing live:** `cams view low` makes the game camera look through `low` (`cams view off` ends it), `cams list` says
  where each camera is.
- **Limits:** keep the extra cameras within a few hundred metres of the action (detail exists around the player and the main camera);
  no heat shimmer / god rays / turbo blur and no camera shake in the extra pictures; `dist` / `boomT` and the sound are the main camera's.
  A camera added after frame 0 is not filmed; one removed during the shot holds its last picture.
- **Cost:** see §8 (4 cameras = one take's load, preroll and simulation, four times the drawing).
  Endpoint "FR-0028 · Multi-camera takes".

## 2k. Faster takes (recorder v10)

```
node public/endpoint/film.mjs --local --vertical --dry --fps 10 --no-audio --fast-preroll --strict --seed 7 --keep --out-dir <dir> --batch s1.scene s2.scene …
node public/endpoint/film.mjs --local --vertical --fps 30 --quality medium --fast-preroll --strict --seed 7 --sound-sync --keep --out-dir <dir> --batch s1.scene s2.scene …
```
- **The fast loop** (always on): the frame loop runs in the page (`gca.film.run`), each frame is read back from the GPU while the
  next one is simulated, a worker turns it into YUV 4:2:0 and POSTs it to a local port of the recorder, which pipes it into ffmpeg
  while the shot runs (x264 `veryfast`, CRF 17). No JPEG per frame, no image files, no encode afterwards. The sound of a step
  renders while the step is drawn. Same steps, same events, same sound as the classic loop.
- **`--dry` draws only the 16 pictures of its contact sheet** (and the frame before each, and one frame per game second).
- **`--keep [minutes]`**: the browser with the loaded game stays open after the run (detached, idle: the game only moves when a
  recorder steps it). The next run with the same URL and `--quality`, from any project on this machine, takes it over: a world
  reset (§7) instead of a page load. It closes after 15 idle minutes (or the minutes you give); `--keep-stop` closes it now. A
  new game version on the server, a reset that is not clean, a failed take or a page over 1.8 GB = a fresh page load by itself.
  A take stopped by `--strict` keeps the page. The browser slot is free between runs (smoke tests go on).
- **`--no-audio` for practice rounds**: the offline sound is most of a rehearsal's shot (15 s of bombs: 17–32 s of sound on
  top of 7–18 s of simulation, §8). Every sound's time is in `events.json` without it.
- **Fallback**: `--classic`, a game build without `gca.film.run`, or a page that cannot reach the recorder's port = the classic
  loop (the `.txt` says `loop    classic (why)`). A fast take that loses a frame is filmed again the classic way by itself.
- **`time`** at the end of every `.txt` (and `timing` in `events.json`): real seconds per phase and, inside the preroll and the
  shot, by cause. The `loaded` line says how long each thing held the scene (`waited for the teleport 7.8 s, land 13.4 s, …` =
  the second of the wait at which it was last missing). `node scripts/perf/film-timing.mjs --url http://localhost:600N/` films
  the reference shot classic and fast and prints the tables of §8 (a browser run of 10–15 min: it is a lane session's one run;
  `--only B` = the fast pair alone, `--no-audio`, `--no-stop` = leave the kept page for the next run of the script).
- **Recorder v11** (same options): a kept browser that is slow to answer while a page loads on a busy machine is no longer taken
  for dead and closed under the run that uses it (its idle watchdog now looks at the process), and a browser or page that does
  die during a take is noticed at once: the take starts over in a new browser (2 times at most, `retake` in the `.txt`)
  instead of waiting out `--load-timeout`.

## 2l. Film on a cloud GPU, or anywhere from one zip (recorder v12)

For Kaggle (T4) and Google Colab (T4 / L4): Ubuntu, an NVIDIA GPU, no display. Also any other machine: the kit needs no
dev server, no checkout and no internet once Chrome, ffmpeg and Node 22+ are there.

**On the builder's laptop: make the kit** (11.8 MB at v1262; again after every game version you want to film)
```
node scripts/film-pack.mjs                      # npm run build + zip → film/gca-film-kit.zip
```
The zip is the static build with `index.html` at its root, so it carries `endpoint/film.mjs` (the recorder),
`endpoint/film-cloud-setup.sh`, `endpoint.md` and a `README-FILM.txt`. `--no-build` zips the `dist/` that is there.

**On the cloud machine: three commands**
```
python3 -m zipfile -e gca-film-kit.zip kit      # Kaggle unpacks an uploaded dataset zip by itself: skip this there
bash kit/endpoint/film-cloud-setup.sh           # once per machine / session; ends with READY or NOT READY
gca-film --serve kit --vertical --fps 30 --quality medium --fast-preroll --strict --seed 7 --sound-sync --no-open \
         --out-dir takes --batch s1.scene s2.scene
```
- Kaggle: Settings → Accelerator **GPU T4 x2**, Internet **on** (the setup uses apt). Upload the zip as a Dataset: it appears
  unpacked (read-only, which is fine) under `/kaggle/input/<name>/` → `bash /kaggle/input/<name>/endpoint/film-cloud-setup.sh`,
  `--serve /kaggle/input/<name> --out-dir /kaggle/working/takes`.
- Colab: Runtime → Change runtime type → **T4 GPU** (or L4). Upload the zip to `/content`, prefix each line with `!`.
- `gca-film` = `film.mjs` with the Node, Chrome and ffmpeg the setup found (`CHROME_PATH`, `FFMPEG_PATH`). Every option of
  §2 works; `--keep` too (rehearse and film in the same loaded page).
- `--serve` also takes the zip itself (`--serve gca-film-kit.zip`, read from the file, nothing unpacked) and works the same on
  Windows and macOS: `node public/endpoint/film.mjs --serve dist …` films a build with no dev server. The port follows from
  the path (same build = same URL, so `--keep` finds its page); `--serve-port N` fixes it.

**What the setup script does** (`bash film-cloud-setup.sh [--cft] [--check]`, safe to run again, installs only what is missing):
1. `nvidia-smi`: the GPU and its driver version (no GPU = a warning: the session has no accelerator).
2. apt: `ffmpeg` (one with libx264: a conda ffmpeg without it is passed over), `libvulkan1`, `vulkan-tools`, the EGL / GLES
   loaders, and fonts (`fonts-liberation`, `fonts-dejavu-core`, `fonts-noto-core`, `fonts-noto-color-emoji`): the game paints
   signs, plates and instruments with `system-ui` / `sans-serif` / `serif` / `monospace` / Arial / Georgia, and a machine with
   no fonts draws that text as empty boxes.
3. Chrome: `google-chrome-stable` from Google's `.deb` (apt resolves its libraries); `--cft`, or a failed `.deb`, = Chrome for
   Testing unpacked under `/opt/gca-film` plus the libraries it needs.
4. Node 22 unpacked under `/opt/gca-film/node` when the machine's node is older (the system's node is not touched).
5. **The part that decides GPU or software:** cloud containers mount NVIDIA's libraries (Colab: `/usr/lib64-nvidia`) but
   not the two loader files that point at them. The script finds `libEGL_nvidia.so.0` / `libGLX_nvidia.so.0` and, when no
   such file exists, writes `/usr/share/glvnd/egl_vendor.d/10_nvidia.json` and `/usr/share/vulkan/icd.d/nvidia_icd.json`.
   If the libraries themselves are missing it takes them from `libnvidia-gl-<major>` (only when apt has exactly the driver's
   version) or from NVIDIA's driver package of that exact version (350 MB download, only the GL / Vulkan libraries kept, in
   `/opt/gca-film/nvidia-gl`). Then `vulkaninfo --summary`.
6. Writes `gca-film` (`/opt/gca-film/bin`, linked into `/usr/local/bin`).
7. Runs the GPU check. Exit 0 = READY.

**The GPU check, at the start of every run, on every OS** (and alone: `gca-film --gpu-check`)
- The recorder starts the browser, opens a WebGL 2 context in a blank page and reads its renderer. First lines of a run:
  `[film] gpu     ANGLE (NVIDIA, Vulkan 1.3.x (NVIDIA Tesla T4 …), NVIDIA-…) · mode vulkan · Chrome/…`; the same line is
  `gpu` in the `.txt`, and `events.json` has `gpu: { mode, renderer, vendor, version, software, browser }`.
- A renderer named SwiftShader, llvmpipe, lavapipe, softpipe or "Basic Render Driver", or no WebGL 2 at all, is software. In
  `auto` the next mode is tried; when none draws on the GPU the run **stops with exit 1 before the game loads**, listing every
  mode's renderer and what the browser's GPU process said. `--gpu software` films on the CPU all the same (hours).
- Modes on Linux, in this order: `vulkan` (`--use-angle=vulkan --enable-features=Vulkan --disable-vulkan-surface`: Chrome's
  own recipe for a Colab T4) · `anglevk` (`--use-angle=vulkan` alone: WebGL on Vulkan, the browser's compositing not) · `egl`
  (`--use-gl=angle --use-angle=gl-egl`: the driver's OpenGL ES through EGL) · `gl` (only with `DISPLAY`) · `default`.
  Windows: `d3d11`, `default`. macOS: `metal`, `default`. The mode that worked is remembered per browser
  (`<tmp>/gca-film-gpu.json`) and tried first next time. `--gpu <mode>` (or `GCA_FILM_GPU`) forces one, without fallback.
- Linux as root (Kaggle, Colab): `--no-sandbox` by itself; elsewhere it is added when Chrome refuses to start with its
  sandbox. `--disable-dev-shm-usage` always on Linux. With no `DISPLAY` the video is not opened.

**What is proven and what is not.** Run on the builder's Windows laptop: `--gpu-check` (D3D11 = GPU; the same Vulkan
flags = GPU on the AMD driver; `egl` there = "Microsoft Basic Render Driver" = caught as software; `software` = SwiftShader =
caught), a take stopped with exit 1 by a software renderer before the page loaded, and a rehearsal filmed straight from
`gca-film-kit.zip` (fast loop, no errors, 152 s of which 112 s page load). **Not run: anything on Linux.** No Linux machine,
WSL or Docker was available; the flags come from Chrome's documentation for headless Chrome on a Colab T4 and the loader
files from how Colab mounts the driver. The first cloud run is the test. **When it fails, send back** the whole output of
`film-cloud-setup.sh` and the last line of `gca-film --gpu-check` (JSON: per mode the renderer, the GPU devices Chrome sees and
its GPU process's error lines).

**What to expect from the speed.** The GPU only draws and hands frames over. Simulation, the offline sound, the colour
conversion and x264 are CPU work (§8), and a Colab T4 session typically has 2 vCPUs, a Kaggle one 4, against the laptop's 16 threads:
a single cloud take may be no faster than the laptop's. The gain is several machines filming at once. Read the `time` line
of the first cloud take before planning around it. One recorder per machine (the lock of §2).

## 2m. Record once, render any camera later: `--tape`, `--replay` (recorder v13, slow motion and layers v14)

A take can leave a **replay file** behind: `<name>.replay`, the world as it was drawn on every simulation tick. The recorder renders
such a file again without simulating anything, so the picture is that run to the last shard, from any cameras, at any frame rate and
size. The rehearsal becomes the final take; a bad camera costs a render, not a new take. Feature page: endpoint.md "FR-0031".

```
node film.mjs --local --vertical --dry --fps 10 --seed 7 --fast-preroll --preroll 6 --seconds 12 --tape --keep --out takes/crash.mp4 --scene-file crash.scene
node film.mjs --local --vertical --fps 30 --keep --replay takes/crash.replay --out takes/crash-final.mp4 --cams "low; ride: track side dist 9 up 2; top: orbit dist 40 up 30 spin 8"
```

- **`--tape`** works on a real take and on a `--dry` rehearsal. It records per simulation tick, which is 1/30 s at 10, 15 and 30 fps:
  a 10 fps rehearsal's tape holds all 30 frames per second of the final. While a tape is recorded nothing is culled away behind
  the take's camera (the scene costs a little more to simulate), so a replay camera may look anywhere.
- **`--replay <file>`** needs no scene, no preroll, no seed and plays no sound render. `--cam "<camera>"` = the main video (default
  `main`, the take's own camera), `--cams "name: camera; …"` = more videos. Cameras: `main` · a camera the take had, by name ·
  `at X Z up H look X Z up H | look me [to X Z up H over S from T]` · `track side|left|behind|front|top dist D up H` · `chase` ·
  `hood` · `orbit dist D up H spin S` · `cockpit` · `wing` (mounted on the recorded body of what was controlled: they roll and
  pitch with it; no need to have had such a camera in the take) · plus `fov F`, `roll D`, `pip` / `nopip` (the take's
  picture-in-picture inset over this camera: default only over `main`), `nohaze`. `--start S` / `--seconds N` = a part of the tape.
- **`--fps 60` from a normal tape is a real 60**: a picture between two ticks is drawn between them (bodies, wheels, debris,
  instanced crowds and traffic, bones, lamps, shader clocks, the take's cameras, the subject). Since v14 also the
  places a system rewrites every tick (CPU particles, trails, crumpling metal); GPU particles move by their blended clock. Textures,
  colours and sizes still step 30 times a second. Jumps (pooled slots, teleports, camera cuts) are never blended. 30 fps = the ticks,
  unchanged. `--smooth rigid` = without the particle places, `--smooth off` = the ticks exactly.
- **`--slow [X]`** (v14) = slow motion, X × speed (default 0.2), for the whole render or `--slow-from S --slow-to S` (tape seconds, eased
  over `--slow-ease 0.25`). Drawn between the ticks; `--seconds` = the video's length; the cameras keep the film's clock (an orbit
  circles on); events get their new `t` / `frame` and keep `tapeT`; the take's `.wav` is slowed with the picture (deeper).
- **Layers** (v14): `… only <name>` / `… without <name>` on any camera draws only (or all but) the things whose material or owner is
  named like that: `--cams "fire: main only fx-fireball; clean: main without fx-"`. Names: `node scripts/tape-info.mjs <file> --mat`.
- Outputs as for a take. `<out>.events.json` = the take's events on the new frame numbers with their place in each new camera's
  frame (the take's `events.json` must lie next to the tape); the take's `.wav` / `.sfx.wav` are copied.
- **Keep the take's files together** (`.replay`, `.events.json`, `.wav`) and **record with the `--quality` of the final**: the tape
  holds that quality's models, particles and lights.
- `node scripts/tape-info.mjs <file.replay> [--tex] [--mat] [--owners] [--json]` (game repo): what a tape holds, no browser.

**What a replay does not redo** (see the feature page for the full list): god rays, turbo blur, photo-mode depth of field, detail
beyond what the take's camera and player had loaded, pictures inside the picture more often than twice a second. The take's `.txt`
lists what its tape could not hold (`tape … not in the tape`). **Redone since FR-0031-b** (tapes recorded from then on): the heat
shimmer over blasts, for every replay camera, and the picture-in-picture inset (missile / bomb / falling-plane feed, the multicam
wall), re-rendered from its recorded camera. Both were compared with their take on a GPU (FR-0031-c): 40 dB on average, the same picture to the eye.

**Measured** (the builder's laptop, GPU, quality medium, vertical; the game's own dev server): 

| | Open country: 3 tanks, 10 bombs, 8 s | Downtown: 5 cruise missiles on a parking garage, 14 s |
|---|---|---|
| Tape on disk (as recorded, before gzip) | 31 MB (272 MB) | 55–78 MB (441–478 MB) |
| In it | 563 objects, 502 geometries, 265 materials, 27 textures, 14 lights | 631 objects, 580 geometries, 295 materials, 37 textures, 14 lights |
| First tick (the whole visible world) · a later tick | 113 MB · 0.65 MB | 77 MB · 0.8 MB |
| What recording added to the rehearsal's shot | 3–7 s of 24 s | 5.5–9 s of 36–56 s |
| Replay 30 fps 1080x1920, 1 camera | not run | **41 s in all** for 420 frames (tape opened in 1.4 s: that page had rendered it before) |
| Replay, 2 cameras | 92 s in all (tape opened in 21 s, 480 pictures in 58 s) | 75 s in all (opened in 6 s, 840 pictures in 65 s) |
| Replay, 4 cameras | 119 s in all (opened in 16 s, 960 pictures in 97 s) | not run |
| Replay `--dry` (contact sheets), 2 cameras | not run | 19 s in all |

A replay costs about 0.08–0.12 s per 1080x1920 picture (drawing, reading it back, x264) and nothing else: no page load on a kept page,
no preroll, no simulation, no sound render. Opening a tape for the first time in a page compiles its shaders (6–21 s here); the same
tape again in that page opens in 1–3 s, which is the "only the camera was wrong" loop. Use `--keep`. One GPU laptop, shared with
other jobs: expect ±30 %.

What was compared by eye: the replay's main camera against the take's own contact sheet, tile for tile, for both scenes (same smoke
columns, fires, debris, traffic, the director's cut to the missile camera); the take's extra camera (`low`) against its replay; new
orbit / ride cameras show the same blasts from the other side. Found and fixed on the way: metal went black without the environment
map; a second tape in one page was incomplete; a replay inherited the heat shimmer and a picture-in-picture left over by the live
game; the sky was missing on ticks the rehearsal had not drawn. Different in that comparison (the inset is in replays since FR-0031-b): the take shows the missile
camera's picture-in-picture inset, the replay does not.

## 3. `<name>.events.json`

```json
{
 "recorder": 5, "endpointVersion": 1213, "servedVersion": 1231, "heldReloads": 0, "retakes": 0, "build": "a1b2c3d4e5", "url": "http://localhost:5999/?agent&autostart&quality=medium",
 "quality": "medium", "fps": 30, "size": "1080x1920", "width": 1080, "height": 1920, "seconds": 15, "preroll": 0.6,
 "prerollFrames": 18, "heldFrames": 0, "frames": 450, "dry": false, "seed": 7, "scene": "…",
 "shotStart": { "gameT": 57.282, "clock": 28.5 },
 "commands": [ { "gameT": 56.682, "cmd": "engine 1", "reply": "engine 1 exploded", "ok": true, "queued": true } ],
 "events": [
  { "frame": 36, "t": 1.2, "gameT": 59.682, "type": "engine_explode", "subject": { "id": "jet-1", "kind": "fighter" },
    "part": "engine2", "where": { "x": 1094.8, "y": 401.1, "z": 170.2, "screen": [515, 463] }, "dist": 20,
    "size": 2.5, "cause": "engine 2", "count": 2, "soundT": 1.2, "boomT": 1.258 },
  { "frame": 112, "t": 3.733, "type": "explosion", "subject": { "id": "target-1", "kind": "Ferro Bastion (battle tank) ×3" },
    "n": 1, "N": 10, "round": 1, "hit": 1, "size": 9, "cause": "bombs 10", "…": "…" }
 ],
 "biggest": { "frame": 140, "t": 4.667, "type": "explosion", "size": 9, "subject": "target-1" },
 "peak": { "frame": 150, "t": 5, "sizeWithinHalfSecond": 81 },
 "subjects": [ { "id": "jet-1", "kind": "fighter", "model": "hammerhead", "state": "burning",
   "partsLost": ["engine1", "engine2"], "hits": 0, "destroyedFrame": null, "firstFrame": 6 } ],
 "targets": [ { "id": "target-1", "kind": "Ferro Bastion (battle tank) ×3", "asked": 10, "landed": 10, "inShot": 10, "preroll": 0, "merged": 2,
   "missing": 0, "otherExplosions": 0, "firstFrame": 112, "lastFrame": 144, "rounds": [ { "round": 1, "N": 10, "landed": 10, "inShot": 10 } ] } ],
 "flags": [ { "frame": 230, "t": 7.667, "kind": "aircraft_structure", "what": "aircraft crashed into a building", "where": { "…": "…" } } ],
 "counts": { "engine_explode": 2 },
 "prerollEvents": [],
 "audio": { "file": "x.wav", "sfx": "x.sfx.wav", "sampleRate": 48000, "channels": 2, "bits": 16, "seconds": 15, "peak": 0.84, "sfxPeak": 0.99, "music": false, "voices": false, "alarms": false, "carAlarms": { "played": 0, "leftOut": 6 }, "soundSync": true,
            "cueSync": { "cued": 3, "ignite": 2, "tear": 1, "alone": 2, "onFrame": 2, "toleranceS": 0.072, "worstS": 0.005, "off": [] } },
 "pageErrors": []
}
```

Event fields:
- `frame`: 0-based index of the **first MP4 frame that shows it** (frame i = film step i after the shot mark;
  the effect is created and rendered in the same step; a lightning strike is logged on its flash, drawn one step
  after the bolt connects). `t` = `frame / fps` (video seconds). `gameT` = the game
  clock (`engine.time`) when it happened; `shotStart.gameT` = the game clock at frame 0. Under slow motion `t` runs
  at video speed and `gameT` slower (§6).
- `type`: `explosion` · `engine_explode` · `engine_fire` · `fire_start` · `fire_spread` · `lightning_strike` ·
  `part_torn_off` · `breakup` · `crash` · `destroyed` · `collapse` · `cook_off` · `nuke` · `dam_damage` (`detail.stage` 1–4).
- `subject` `{ id, kind }`: stable within the take. Planes `jet-N` (kind `fighter` / `business jet`) or `plane-N`
  (`airliner`, `bomber`, …; `model` in `subjects`), bomb targets `target-N` (kind = what was spawned), destroyed
  world things `<kind>-N` (`vehicle-1`, `building-2`…), the player's car `car-1`. `null` = nothing in particular.
- `part`: `engine1` / `wingR2` / `tailplaneR` / `fuselageCenter` / `cockpit`… (planes), `bumperF:hang` (car).
- `where`: absolute world position (m) + `screen` `[x, y]` in pixels of the output frame (top-left origin) when the
  point is inside the frame, else `null`. `dist` = metres from the camera. With extra cameras (§2j) also
  `cams`: `{ "low": [x, y] | null, … }` = the same point in each extra camera's frame; top level `cameras` lists them.
- `size`: **about the radius in metres of what you see** (fireball radius for blasts, 8 for a bolt / 16 a superbolt,
  4 for a torn part, 8 + pieces for a breakup, the bounding radius of a destroyed thing). Compare within a take.
- `cause`: the scene command that set it off when it ran in that step (`engine 2`, `bombs 10`), else the game's
  source (`lightning (command)`, `weapons.filming.bomb`, `waterCrash`, `damage.secondary`…). `pileup.finale` = the
  fuel blast a big pile-up ends in: the last and the biggest `explosion` of its pile (`pileup.chain` = the growing
  blasts right before it; `pileup finale in S` puts it on an exact second, see FR-0033 in the endpoint).
- `count`: nth event of this `type` in the take · `hit`: running hit count on the subject (strikes, bombs) ·
  `n` / `N` / `round`: bomb n of N in round r (`bombs` command) · `merged: true` = a bomb whose fireball merged into
  a neighbour's (it still counts and still damages; only one fireball shows) · `detail`: extra (`tier`, `pieces`,
  `what` for lightning failures: "right wing tip off", "fuselage split"…).
- `soundT`: when its first sound starts in the WAV (= `t`: the game's crack / cinematic layer is immediate);
  `boomT`: when the main boom arrives (`t + dist / 343`; = `t` with `--sound-sync`).
- `cue` (recorder v15): `"ignite"` on a `fire_start` / `engine_fire`, `"tear"` on a `part_torn_off` = the event has
  its own cue sound in the WAV, starting on this frame (§4). Absent = no cue for it (`--no-audio`, further than
  2.5 km from the camera, or the mix was full of louder sounds).

`subjects[]`: `state` (`intact` · `damaged` · `burning` · `broken up` · `destroyed`), `partsLost`, `hits`,
`destroyedFrame` (null = it survived the take), `brokenUpFrame` (first split / tail or fuselage lost), `firstFrame`. `biggest` = the largest in-frame event (ties: the busiest
moment); `peak` = the frame whose ±0.5 s window adds up to the most size (60 bombs landing together). `prerollEvents`
happened before frame 0 (frame −1). `counts` = events per type (shot + preroll).

**`flags[]` — reject the take if not empty.** Kinds: `aircraft_structure` (an aircraft within reach of a tower or a
city building, crashing into a building, or destroying a building / structure / wonder), `person_left_aircraft`
(ejection, a skydive exit, the player walking out of a plane), `person_hit` (a pedestrian hit, any ragdoll thrown).
Flags in the preroll also count. The game cannot see real-world text or brands (see §9).

## 4. `<name>.wav` and `<name>.sfx.wav`

- 48 kHz, 16-bit PCM, stereo, **exactly `frames / fps` seconds** (15 s at 30 fps = 720,000 samples). A sound
  triggered during frame N starts at N / fps s (± 2.7 ms: the render quantum). Measured: see §8.
- **How:** the game's whole audio graph (mixer, compressor / limiter, reverb, every sound module, the feature
  synths) is rebuilt on an `OfflineAudioContext` that renders exactly one frame of samples per film step, so it is
  the same however slow the machine is. Mixed as in the game, for the film camera (the listener).
- **Left out by default:** the music bus (`--music` adds it), the UI bus (clicks, cockpit warning tones, the ear
  ring), people's vocals (screams, oofs; `--voices` adds them). There are no spoken voice lines in the game.
- **Car alarms are left out by default** (`--alarms` puts them back): every parked / traffic car alarm the take
  would sound, whatever set it off (a blast or bomb front, a hard hit, lightning or hail on a car, a parking deck's
  alarm wave, a heavy machine's quake, a traffic pileup, the far alarms of a mayhem-level city, a falling crown, the
  exodus jam's alarm wave and arming chirps). Only the sound goes: hazard lights, events and every other sound
  (explosions, debris, collapses, fire) are the same as with `--alarms`. `events.json` `audio.alarms` = the flag,
  `audio.carAlarms` = `{ played, leftOut }` over the whole render (preroll included). Not car alarms, so still in:
  sirens (police / ambulance / fire, air-raid poles, the demolition siren), the cockpit alarm whoop and master
  caution of a breaking airliner, the emergency-alert phone tone, the mall lockdown siren, the breach klaxon, the
  shredder's overload beeps, stuck car horns.
- **Distance delay:** like the game, sound travels at 343 m/s (a bolt 700 m away thunders 2 s later); close blasts
  also have an immediate crack. `--sound-sync` removes the delay for the take: everything lands on its frame.
- **Cue sounds (v15, FR-0034): every `fire_start` has an ignition whoomph and every `part_torn_off` a metal tear, on
  the event's own frame** (+ 3 ms), with or without `--sound-sync`. Their first 5 ms are their steepest rise, and they
  are mixed for the film camera (full level up to 45 m, half at 95 m, a quarter at 190 m), not for the driver: before,
  a torn part 80 m from the camera was 10 times quieter than the crash that tore it off, and most fire starts had no
  sound at all (the game's own fire whoomp came 0.2–0.45 s late and only for big fires; takes leave it out now).
  Events of one kind in the same frame share one cue; in a burst (a pile-up lights ten fires a second) each next one
  is quieter and shorter, one that stands alone plays in full. Only in takes: live play is unchanged.
- **`audio.cueSync`** = the recorder's own measurement of the finished `.wav` (loudness every 5 ms, the steepest rise
  within ±0.3 s of the event, as an editor's onset check does it): `cued` events with a cue (`ignite` / `tear` of
  them) · `alone` = those with no other event within 0.3 s (only these can be measured: a blast in the same third of
  a second rises harder than any cue) · `onFrame` = of these, the ones whose sound rises within 2 frames + 5 ms
  (`toleranceS`) · `worstS` · `off` = the others (`offsetS`, `null` = nothing rose). **`off` should be `[]`**; the
  `.txt` says the same in its "cue sounds:" line. `null` in a replay render that cuts or slows the sound.
- `.sfx.wav`: one-shots only = the sfx bus (post volume) + feature synths (weapons, whistles), through their own
  limiter: no engine loops, no ambience beds (feature synths that hum, e.g. a weather bed, can still be in it).
- Written for `--dry` too (cheap: rendering 15 s of audio takes ~1 s of the take).

## 5. Vertical camera (1080x1920)

TikTok covers about the top 160 px, the bottom 480 px and the right 140 px: keep the subject inside x 0–940,
y 160–1440 (the `screen` field tells you where each event landed). Portrait frames are narrow: the default chase
camera cuts the wings of a close jet.
- Fixed shot of a spot: `freecam at <X Z> up 20 look <X Z>; photo time 1` (absolute X Z; **`photo time 1` after
  `freecam`**, else free cam runs the world at 10 %). Put the camera 50–70 m from the target, 15–25 m up.
- A walking character: `become foot; wait 1; freecam track me side dist 5; hold moveY 0.2 12` (angles `side` / `left` /
  `behind` / `front` / `low`, `up`, `smooth`, `over S` to swing between them; time runs at 100 % by itself; endpoint
  "G15 · Free camera & photo mode"). `freecam move` / `look` work on top of it, `freecam track off` leaves him.
- Send him somewhere without held keys: `walk to <X Z | ahead N | car | camera | place> [run]` (1.5 m/s, `run` 5 m/s; he goes
  round obstacles and stops; the reply says how many seconds: put that in `wait`; `walk stop`; `walk to car enter` gets in;
  endpoint "FR-0003 · Walk to"). Works under `freecam track me …` and with gestures.
- Getting into a vehicle on camera: `board parked <nearest | car | truck | jet | airliner> [run]` on foot: he walks there, opens the door
  (or climbs the ladder under the canopy, or the airstairs), sits down and has the controls. The reply says how many seconds:
  put that in `wait`, then `freecam off` and drive / fly. Endpoint "FR-0004 · Get in".
- His reactions: `gesture lookup|wave|shrug|flinch|point|facepalm` (1.4–2 s each, once, then he stands or walks on;
  `for S` holds one up to 20 s; `at blast` / `at camera` / `at car` / `at <X Z> up H` turns him to it; endpoint
  "FR-0002 · Gestures"). Leave `wait` ≥ the seconds in the reply before the next one, or let the next one cut in (it blends).
- Planes: `cam chase` (behind), `cam orbit`, `cam wing`. For a jet in a storm, `cam chase` keeps it centred.
- **Send `director off` first** in every hand-made scene: otherwise the director may cut to something else
  (a far crash, a burning wreck) in the middle of the shot.

## 6. A fast start, slow motion

- Destruction in the first 2 s: put setup (teleport, spawn, weather) before the shot with `--preroll` (game seconds
  before frame 0) and time the first hit ~0.5–1 s after the preroll. A `teleport` takes 1–3.5 s: `--preroll 4` (else the first frames show the arrival), and `wait loaded` after it (§2c).
  The first bomb of `bombs` lands 1.4 s after the command (from 120 m at 80 m/s).
- **`autoslowmo off` first in every scene file**: the game then never slows down on its own (blasts, waves, dams, crashes, lightning
  failures, director, replays). `--batch` turns it on again between shots. Endpoint "FR-0015 · No slow motion of its own".
- `slowmo 0.3 3` / `bullettime` / automatic slow-mo (when it is on) slow the game:
  each video frame still lasts 1 / fps, but advances less game time. In `events.json` `t` / `frame` stay video time,
  `gameT` grows slower. Events during slow motion are further apart in frames than in `gameT`.

## 7. Resets and limits

- **A fresh take = a fresh page**: the recorder reloads the game for every single take (without `--keep`) and with `--batch-fresh`.
  That is the only exact reset.
- **`--batch`** and a page kept with `--keep` (§2k) reset the world in the page instead (`gca.film.reset()`): commands of the last scene stopped, spawned things and
  wrecks gone, damage rebuilt, every god-menu switch, setting, save block and CONFIG number as after loading, start clock and
  weather, you in your car at the start. It checks itself and reports what is not as it was (`dirty`). Not reset: the game
  clock `gameT` (it runs on) and the random state of ambient traffic and people. While a batch runs, `weather auto` holds
  the start weather.
- Inside a take: `cleanup` (sleeping / far bodies go), `despawn all` (spawned things that still exist). Wrecks of
  spawned machines are no longer "spawned": they stay; respawning on the same spot can be trimmed by the budget
  ("trimmed from 3 to stay smooth"). Put round 2 at a new spot, or film rounds as separate takes.
- Far plumes (every collapse / huge blast leaves one, `plumes`): inside visible smoke the picture darkens softly. For
  aftermath shots put `plumes tint off` in the setup (no tint, the columns stay); `plumes clear` removes the columns too.
- Limits (medium quality): spawned things 32 at once (the oldest goes); 150 active physics bodies (more fall asleep
  / freeze), 500 in all, 80 debris bodies, 64 ragdolls; 256 projectiles in flight (bombs, shells, rockets);
  `bombs` takes 1–200 per command; fireballs: at most 8 per 0.25 s are drawn, the rest merge (they still damage).

## 8. Repeatability, speed, disk

- **Repeat (FR-0027):** `--seed` seeds what decides the ending: paint, traffic, which parts break, the order floors fall in.
  Same seed, scene, `--quality`, `--preroll` and `--fast-preroll` for the rehearsal and the take, `wait loaded` after a `teleport`.
  `events.json` has `outcome` (what is broken at the end): write the script from the rehearsal's. Film the take with
  `--like <rehearsal>.events.json`: `repeat` says `same` or `different`. Particles, people and resting debris still vary, and so can
  things that load at another moment: judge the real take by its own `events.json`.
  Without `--seed` debris, bomb spread and lightning part choice change every take.
- **Rehearse at 10 fps** (`--dry --fps 10`): the clock is the take's clock (FR-0008). A frame longer than 1/30 s is played
  as several ticks of ≤ 1/30 s and only the last is drawn, so hits come within about one frame (0.1 s) of the 30 fps
  take. The `.txt` ends with `clock   N s of game time in M s of film` (`gameSeconds` in `events.json`): less game time =
  slow motion in the scene. Recorder v4 also gives a teleport's loading the same chance at every rate. Waits that were
  tuned on rehearsals before this fix need their real values back.
- **Speed, measured** (2026-12-24, this laptop: Ryzen 7 5700U, integrated GPU, 16 threads, seven other jobs running; the dev
  server; `node scripts/perf/film-timing.mjs`). One 15 s vertical shot: teleport into open country, `wait loaded`, three tanks,
  10 bombs then 30; `--preroll 2 --fast-preroll --strict --seed 7 --sound-sync`. "Before" = recorder v9. "Now" = the game from
  endpoint v1261 on a page an earlier run left open (`--keep`), the place loaded by that earlier run. Real seconds:

  | Phase | Rehearsal `--dry --fps 10` (540x960) before | now, `--no-audio` | now, with sound | Take `--fps 30 --quality medium` (1080x1920) before | now, with sound | now, `--no-audio` |
  |---|---|---|---|---|---|---|
  | Chrome start | 1.6 | 0.2 (attach to the kept page) | 0.1 | (same browser) | (same browser) | (same browser) |
  | Page load, then settling | 184.1 + 0.7 | 0 (`--keep`) | 0 | 0 (second shot of a batch) | 0 | 0 |
  | World reset | – | 10.3 | 11.9 | 14.6 | 8.8 | 6.2 (after a shot without sound) |
  | Sound bakes | 3.4 | 0 | 0.8 | 0.9 | 0.5 | 0 |
  | Preroll (2 s; nearly all of it `wait loaded` = the world streaming in) | 70.2 | 15.2 | 30.6 | 55.0 | 19.7 | 16.9 |
  | Shot | 65.6 | 12.8 | 24.7 | 159.8 | 83.1 | 44.4 |
  | Event log, sound file, closing the files | 1.0 | 0.0 | 0.7 | 1.1 | 0.7 | 0.5 |
  | Contact sheet + MP4 encode after the shot | 0.6 | 0 | 0 | 43.7 | 0 (encoded during the shot) | 0 |
  | **Total** | **328.6 (5 min 29 s)** | **38.6** | **68.9 (1 min 09 s)** | **276.1 (4 min 36 s)**; alone, with its page load: about 7 min 30 s | **113.1 (1 min 53 s)** | **68.1 (1 min 08 s)** |

  Inside the shot (the page's own clock):

  | Cause | Rehearsal before | now, `--no-audio` | now, with sound | Take before | now, with sound | now, `--no-audio` |
  |---|---|---|---|---|---|---|
  | Film steps (drawn / filmed) | 150 (150 / 16) | 150 (31 / 16) | 150 (31 / 16) | 450 (450 / 450) | 450 (450 / 450) | 450 (450 / 450) |
  | Simulation (physics + update) | 19.9 | 11.2 | 7.3 | 16.0 | 16.6 | 12.2 |
  | Drawing (CPU side) | 5.2 | 0.9 | 0.6 | 16.0 | 18.9 | 14.2 |
  | Reading frames back | 0.7 | 0.1 | 0.0 | 37.5 (waits for the GPU each frame) | 8.5 + 15.9 waiting for the GPU | 7.1 + 8.5 waiting for the GPU |
  | JPEG + base64 in the page | 0.4 | 0 | 0 | 30.7 | 0 | 0 |
  | DevTools transfer, pacing calls | 1.3 | 0.0 | 0.0 | 17.3 | 0.1 | 0.1 |
  | Writing frames to disk | 0.0 | 0 | 0 | 1.2 | 0 | 0 |
  | Waiting for the recorder to take raw frames | – | 0.0 | 0.0 | – | 0.1 | 0.1 |
  | Offline sound (what is left of it after the step's drawing) | 38.1 | 0 | 16.7 | 42.5 | 22.2 | 0 |

  **The goals of FR-0029: a rehearsal under 1 min, a 15 s 30 fps take under 2 min.** Rehearsal: 38.6 s without sound (met), 1 min
  09 s with it. Take with sound: 1 min 53 s when this page has loaded the place twice before (met), **2 min 14 s when it has
  loaded it once** (reset 14.0, preroll 56.2, shot 61.9: not met, by the preroll), 3 min 44 s as the first shot of a fresh page
  (page load 105.7, preroll 51.8, shot 61.3). Without sound: 1 min 08 s.

  What v1261 changed against v1260 (the first v10: rehearsal 100.6 s, take 179.4 s, same shot, same kept-page setup):
  - **Take, shot 135.9 → 61.3 / 61.9 / 83.1 s** (three takes; the 83 s one ran while another project's x264 used 11 of the 16
    threads). Waiting for the recorder 27.0 → 0.1 s (frames cross as I420 from a worker, 3.1 MB instead of 8.3 MB; x264
    `veryfast`). Sound left to wait for 64.3 → 15.7–22.2 s (a step's sound starts when the step is simulated and renders while it
    is drawn and read back). The MP4: 450 frames, `yuvj420p`, 19–20 MB (16 MB with `slow`); the sheet is upright, the colours right.
  - **Rehearsal, shot 59.3 → 24.7 s** with sound (sound 44.5 → 16.7 s), 12.8 s without.
  - **World reset after a shot without sound: 6.2 s** (3.7 s of game time) against 8.8–14.0 s (8.3 s).
  - **`wait loaded` without the real-time floor**: the hold of a place this page knows (the same 5.1 s of game time every time)
    took 13.7–16.1 s, against 20.3–20.4 s.

  **The preroll is now the part that varies, and it depends on how often this page has loaded the place** (same scene, same
  seed; what the `loaded` line of each `.txt` names):

  | This page loads the place for the | `wait loaded` | Game time held | Held longest by |
  |---|---|---|---|
  | first time (a fresh page) | 48–60 s | 9–11 s | land 44 s · giants 45 s · sites 36 s · the teleport 13 s |
  | second time | 29–54 s | 18–20 s | giants 29 s · land 22 s |
  | third time and later | 14–16 s | 5.1 s | land 13 s · solid ground 8 s · the teleport 8 s |

  (The v1260 table's preroll of 70 → 24 s compared a first load with a third: most of that gain was this, not the recorder.)
  So a take is fastest right after the rehearsals of the same scene in the same kept page: rehearse twice, or let the first take
  of a place cost its 30–55 s. Left in a take with the place loaded: drawing 14–19 s, simulation 12–17 s, the GPU readback 15–24 s,
  the sound 16–22 s. Left in a rehearsal: the sound, then `wait loaded`.
  The numbers move with the machine's load: page loads of 106 s, 142 s and 184 s were seen on the same day.
- **Several cameras (§2j), measured on this laptop** (2026-12-24, recorder v9, one `--batch` of the same 15 s shot: `--vertical`
  1080x1920, 30 fps = 450 ticks, medium quality, `--seed 7`, three tanks bombed twice, the dev server, other jobs running on the machine):

  | Cameras | Filming the 450 ticks | Sheets + MP4 encoding | Shot + encoding | Per tick |
  |---|---|---|---|---|
  | 1 (main) | 112 s | 28 s | **2 min 20 s** | 0.25 s |
  | 2 (main + `low`) | 219 s | 66 s | **4 min 45 s** | 0.49 s |
  | 4 (main + `low` + `top` + `hood`) | 495 s | 159 s | **10 min 54 s** | 1.10 s |

  On top, once per take whatever the number of cameras: the page load (131 s; 11–12 s for the reset between shots of a batch) and the
  preroll (62–84 s here, most of it `wait loaded` after the teleport). So this shot from 4 angles = one take of about 14 min with a
  fresh page, instead of four takes of about 6 min each that end four different ways. An extra camera costs about what the main one
  costs (draw, read back, JPEG, encode): the saving is the load, the preroll and the simulation, and above all that it is ONE run.
  A `--dry` rehearsal draws only the 16 sheet moments per camera: 4 cameras cost almost nothing more than 1 there. MP4s are encoded
  one after the other (about 35–40 s per camera).
- **Disk:** the fast loop writes no frames to disk (`--classic`: ~0.3 MB per vertical frame in the temp dir until the MP4 is
  assembled). Outputs: MP4 ~10–25 MB per 15 s vertical, WAV 5.8 MB per 30 s, events.json < 200 kB.
- **Sync, measured** (`node scripts/film-check.mjs <take.mp4>`: first luma jump of the flash vs the logged frame,
  WAV onset vs `soundT`): flash on the logged frame (0 frames off), sound onset +14 ms (0.42 frame) after it.

## 9. Recipes (vertical, 30 fps, medium)

Common flags: `--local --vertical --fps 30 --quality medium --strict --seed 7 --sound-sync --no-open`.

**1 bomb vs 10 bombs vs 60 bombs** — three battle tanks parked in open country, a fixed free camera. One take per
round (identical setup, a fresh page each = an exact reset), `--seconds 8 --preroll 4`:
```
director off; autoslowmo off; day; weather clear; teleport at 2600 -2600; wait 2.4; spawn heavy.tank x3 at 2600 -2660; freecam at 2560 -2615 up 22 look 2600 -2660; photo time 1; wait 0.4; bombs N on spawned
```
with N = 1, 10, 60. `events.json`: every bomb is an `explosion` with `n` of `N` and `round`; each tank that dies is a
`destroyed` event on the target, whose `state` becomes `destroyed` when all three are gone. A single take with all
three rounds also works if each round uses a new spot (`spawn … at 2600 -2760; freecam at 2560 -2715 …`).

**How many lightning strikes can a fighter jet survive?** — a Hammerhead over the sea in a storm, a bolt every
second, 7 anywhere then into the fuselage until the airframe splits (`--seconds 15 --preroll 0.6`; the full scene is
`film/channel-tests/lightning-jet.scene`):
```
director off; autoslowmo off; weather storm; time 17:30; lightning rate 0.2; fly hammerhead agl 700 speed 450 kmh over sea heading w; cam chase; wait 1; lightning strike plane nowarn; wait 1; …(7×)…; lightning strike plane fuselagecenter nowarn; wait 1; …(6×)
```
Every bolt is a `lightning_strike` with `hit` = the running count (`lightning rate 0.2` keeps random storm bolts rare;
the ones that still hit the jet count too, `cause` "lightning (storm)"); what it breaks is a `part_torn_off` /
`fire_start` / `engine_explode` / `breakup` with `detail.what` ("radome blown", "engine 2 fire", "fuselage split");
the strike that splits it is the `breakup`. `subjects[jet-1]`: `hits`, `partsLost`, `state`, `brokenUpFrame` (null
= it survived `hits` strikes). In the test take it split on strike 12.

**Both engines suddenly explode** — a Hammerhead (twin engine) close behind, low over the sea; after the second
engine the autopilot lets go and the nose drops into a burning glide to the water (`--seconds 15 --preroll 1.5`):
```
director off; autoslowmo off; day; weather clear; fly hammerhead agl 220 speed 520 kmh over sea heading w; cam chase; wait 1.2; engine 1; wait 2.3; engine 2; wait 1.5; ap off; pitch down 4 0.35
```
Two `engine_explode` events (`part` engine1 / engine2, about 2.3 s apart), the fire spreading, then the `crash` on
the sea (and its breakup). Without `ap off; pitch down` the game keeps a two-engine-out fighter flying level on its
assists for a long time, trailing fire. No one ejects (only `react eject` does; the flags would say so).

## 10. Never film these

| What | Comes from (avoid) |
|---|---|
| an aircraft hitting a tower or a city building | `fly … target <tower / city / downtown / building>`, `target …`, `ram`, `react eject` (the empty jet dives into the nearest building), pilotless sky planes (`spawn plane.*`, `aircraft.*`), `halcyon.doomed`, `chaos event plane`, `formation`, kamikaze / crash replays over the city, the director's falling-plane shots, `nuke` on a sky plane over the city |
| people falling out of aircraft | `walk`, `jump`, `skydive`, `wingsuit`, `chute`, `react eject`, `skyrecord`, jumbo / airliner splits and breakups (passengers are thrown out), `split`, `tail` on airliners, `shoot` / `shootdown` / `ram` on sky airliners |
| gore | the game has none (ragdolls are limp figures, no blood); still avoid people being hit: `ragdoll *`, crowds near blasts, `lightning strike crowd`, cars into crowds, `people panic`, the concert / parade / festival scenes |
| anything like a real disaster | airliners or jumbos into a city, towers, crowds or stadiums; burning skyscrapers with people; `tsunami` / `quake` / `kaiju` on the city with crowds; `nuke` on the city |
| real brands, people, logos, fonts | none known in the 3D view: cars, planes (Saltworks, Brightwater, Lumen), ships and places are original. Sky-traffic flight numbers (`traffic`) use 2-letter codes that can match real airline codes (LX, TW, CU…): they only appear in the text view and HUD, never in recorder frames. The UI font never appears in recorder frames (pure 3D view) |

Fighter jets over the sea, forests, deserts or open country, ground vehicles, fuel depots, barrels, tanks and
empty structures (`collapse.chimney`, `collapse.bridge` away from traffic) are safe subjects.

## 11. The checks

- `node scripts/film-check.mjs <take.mp4> [--type explosion] [--event N]`: proves frame exactness (the first frame
  that brightens in a window around the event's logged screen point = the logged frame) and sound alignment (WAV
  onset within one frame of `soundT`); exit 0 = both pass. Use an isolated event (the first blast, an engine): a bomb
  landing inside an earlier fireball or a loud mix cannot be told apart by brightness / energy. Reference take:
  `film/channel-tests/sync-check.*`.
