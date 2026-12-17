### ASK-T2 · Gulliver: giant people

**The size ray works on walking people.** Aim it at a passer-by: they grow like anything
else (spring, glow, neighbours shoved), keep walking their route with long slow strides, and stay spawned while
they are giants (within 2 km). From ×1.8 (absolute) their shins are a solid capsule: cars crash into them, props get
kicked. From ×3 every footstep is a **stomp**: a dust puff, a sub thud heard and felt within 45 × size metres
(camera shake), people around the sole popped off their feet as ragdolls. From ×4 the sole **crushes** (a D01 crush
under the foot: parked cars cave in, props break). People see a walking giant coming and dive out of its path
(C08). A knocked giant becomes a giant ragdoll; a grown thing landing hard still gets the size ray's meteor impact.
Shrink someone below ×0.05 and they pop out of existence.

**You on foot** (`become foot`): the size ray's ME bigger / smaller grows the player: body, stride (feet planted),
speed (× s^0.75), jump (× √s), step height (a giant steps onto cars and bus shelters), camera distance. Your own
steps stomp and crush from ×3 / ×4, a giant's jump landing thuds (×6+: a small shockwave ring). Giants are not
run over or thrown by small blasts.

- `gulliver [k=8]` · the nearest person within 90 m of you grows to ×k (k < 1 shrinks)
- `gulliver crowd [k=6] [n=5]` · the n nearest people
- `gulliver me [k=6]` · you on foot (same as `size` ME)
- `gulliver reset` · everything the size ray holds back to ×1 · `gulliver status` (people, giants, stomps, crushes) · alias: `bigperson`
- Agent state: `gulliver` in `gca.json().features`.

Filmable: `teleport city; become foot; wait 1; gulliver 10; wait 8` then orbit the giant as it strolls down the
sidewalk with people diving away and parked cars crumpling under its shoes; then `gulliver me 8; wait 2` and walk
the player through the traffic.
