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
