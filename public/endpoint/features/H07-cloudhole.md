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
