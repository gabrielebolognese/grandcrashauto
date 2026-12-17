### H01-rewind · Rewind on foot and as the hero

The T2-N05 rewind now poses **Kestrel** (`become hero`) and **the player on foot** (`become foot`) exactly while it
scrubs, not just on release: the hero glides back along his flight path with his speed, look, dash, tumble, landing
crouch and ki charge glow, and on release resumes flying / standing at that instant with that velocity and the form
he had then (gold / blue / violet come back quietly, no transformation). On foot the walker runs back along their
path with the walk / run cycle playing backwards, falls rise back up, a landing roll un-rolls; a ragdoll moment comes
back as the player lying where they lay, getting up after the release. Fire, smoke, skid marks and F01 fireballs
born after the cursor die on the branch (fires, burning slicks, crater cook-offs, heat haze), the particles' clock
follows the cursor while scrubbing.

Commands: the rewind's own (`rewind 3`, `rewind hold`, `rewind to 2`, `rewind stop`), now in any of these modes.

Filmable scene (the meteor landing, undone and redone):
`hero at downtown agl 600; wait 1; hero pound; wait 4; rewind 3; wait 0.5; hero look park; hero fly to park`
— Kestrel rises back out of his crater into the sky, then flies off somewhere else.
