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
