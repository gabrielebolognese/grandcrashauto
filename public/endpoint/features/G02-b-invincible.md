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
- A mega jump that lands with a ripple instead of a fireball (~10 s): `car; invincible 30; teleport jump roll; turbo 3; gas 5; wait 8`.
