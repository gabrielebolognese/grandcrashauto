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
