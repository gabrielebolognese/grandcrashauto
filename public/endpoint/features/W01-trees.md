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
