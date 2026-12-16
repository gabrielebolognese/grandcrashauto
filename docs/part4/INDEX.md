# Part 4 feature index

Generated from the feature list. One spec per ID in this folder (`<ID>.md`). Terminal = owner. Priority: P0 first wave, P1 second, P2 stretch.

## T1 · Performance & integration

| ID | Feature | P | One-liner |
|---|---|---|---|
| U01 | One control scheme | P0 | Consistent controls across car, truck, plane, jet, hero and on foot: same buttons for fire, alt-fire, boost, special, swap. The phone layout switches per mode; every action works on PC, pad and touch. |
| U03 | Minimal cinematic HUD | P1 | A tiny HUD that fades away during action, a clean screen in cinematic moments, and big readable touch buttons on phones that never overlap. |
| Z00 | Plug-in infrastructure | P0 | First task: a feature registry (auto-discovered folders) with per-feature events, config, key bindings, HUD slots and video-maker commands, so 4 terminals can build in parallel without conflicts. |
| Z01 | Perf dashboard & budgets | P0 | Automated perf scenarios per biome and feature (draw calls, triangles, JS ms, frame spikes) recorded on every merge; regressions are flagged and fixed the same hour. |
| Z02 | Hitch hunter | P0 | Find and kill frame spikes over 33 ms: shader warm-up, pooled objects, sliced chunk building, no garbage in hot paths, worker offload for heavy generation. |
| Z03 | Instancing & merging audit | P0 | Everything repeated is instanced or merged: trees, buildings, debris, cars, people, animals, far planes. Shared materials, texture-free shaders, one draw call per kind. |
| Z04 | Impostors & giant LOD | P1 | Far LODs and impostor cards for titan trees, megastructures, mountains and cities, so a 30 km view costs only a few draw calls. |
| Z05 | Physics budget | P0 | Caps and sleeping for debris, ragdolls and wrecks; far bodies freeze into static meshes; colliders stream with chunks. Big chain reactions stay above 30 fps on desktop. |
| Z06 | GPU particles | P1 | Move smoke, fire, sparks, dust and debris particles to GPU-driven instanced systems, so cinematic explosions cost almost no CPU. |
| Z07 | Mobile tier | P0 | Phone presets that keep the game smooth on a mid-range phone: DPR, view distance, effect scaling, crowd and debris caps. A daily mobile smoke run with touch-layout screenshots. |
| Z08 | Memory & leak guard | P0 | Automated tests: 50× explode/reset, 50 teleports across biomes, a 30-minute flight. Memory must plateau; leaks are fixed at the source. |
| Z09 | Fast teleport & streaming | P1 | Teleport lands in under 2 s: prioritized chunk loading around the arrival point, cheap placeholders first, details streamed in afterwards. |
| Z10 | Auto quality governor | P1 | Watches frame time and quietly lowers effects, view distance and crowd density when the game drops below target, then raises them back. |
| Z11 | Integration health | P1 | Every few merges: full scenario run, mobile run, endpoint check, perf trend. Fixes cross-terminal breakage, or reverts it and files a task for the owner. |
| Z12 | Load time & bundle | P2 | Code-split rarely used systems (editor, customizer, hero) and load them on demand, for a faster first start on phones. |

## T2 · God tools, creative & camera

| ID | Feature | P | One-liner |
|---|---|---|---|
| G01 | God menu | P0 | One button (Tab on PC, ☰ on phone, View on pad) opens the god menu: Teleport, Become, Spawn, Weapons, World, Time & Weather, Chaos, Codex. Everything is unlocked from the first second: no progression, no gates. |
| G02 | Teleport anywhere | P0 | Jump to any biome, wonder, island, airport, city or map point. Choose ground or altitude (500 m, 3 km, 10 km) and arrive already moving, in your current vehicle or on foot, in under 2 seconds. |
| G03 | Become anything | P0 | Swap instantly into any car, truck, tank, plane, fighter jet, the ki hero or your custom character, right where you are, at the same speed and height. Driving → jumbo jet at 3 km in one tap. |
| G04 | Spawn anything | P0 | Drop cars, trucks, planes, crowds, animals, fuel tankers, barrels, bombs or whole buildings in front of you, on the crosshair or on a map point. Everything spawned is physical and destructible. |
| G05 | Crowd brush | P1 | Paint people onto the ground: drag to place 10–500 NPCs in lines, blocks, circles or random. Pick a behaviour (stand, dance, march, panic, cheer). Instanced while calm, ragdolls the moment they're hit. |
| G06 | World editor | P1 | Build mode with a free-fly camera: place, move, rotate, scale and duplicate any object from a palette, with grid snapping and undo/redo. Save layouts locally and share them as a code. Works on phone too. |
| G07 | Flat worlds | P0 | Empty endless worlds for pure sandbox: white studio void, mirror salt flat, green grid, ice sheet, night asphalt. Build crowd scenes and contraptions, then crash into them and watch the ragdolls fly. |
| G08 | Contraption kit | P1 | Editor prefabs: domino walls, rows of skyscrapers, ramps, loops, half-pipes, walls of parked cars, barrel pyramids, 10 m bowling pins, car cannons, boost pads, trampolines, explosive crates. |
| G09 | Physics sliders | P1 | Gravity (moon to 3×), time scale, explosion power, ragdoll floppiness, debris lifetime, chaos rate. Presets: Moon, Blockbuster, Glass City, Feather World, Heavy Metal. |
| G11 | Codex: how to play | P0 | In-game list of every feature with controls for PC, gamepad and phone, plus a TRY IT button that teleports you and sets up the scene. Built automatically from the feature registry, so it never goes stale. |
| G12 | Wonders & discovery | P1 | Every landmark and weird place gets a pin, a name and a thumbnail. One tap: 'take me there in a jet'. Distant wonders show a label when you look at them, so you know what you're about to crash into. |
| G13 | Try this! scene presets | P1 | One-tap chaos setups: jumbo into a titan tree, 200-car highway pileup, hero vs a fleet of jets, meteor on a full stadium, dogfight over the violet forest, tanker convoy into a refinery. |
| G14 | Bookmarks & share links | P2 | Save any moment (place, vehicle, time, weather, spawned stuff) as a bookmark and share it as a URL code. The video maker can open the exact scene and film it. |
| G15 | Free camera & photo mode | P1 | Detach the camera anywhere, pause or slow time, set FOV, depth of field, filters and letterbox, take screenshots. A drone cam orbits the action automatically while you keep crashing. |
| F03 | Director camera | P0 | Automatic cinematic camera for big moments: low tracking shots, orbits, impact slow-mo, a cut to the best angle, a quick replay. Toggle anytime; the manual cams still work. |
| F08 | Slow-mo button | P1 | Bullet time anywhere: slow to 10% with full camera control, then ramp back up. Automatic short slow-mo on huge impacts (toggle). |
| F12 | Replay 2.0 | P1 | Automatic multi-angle replay of the last big crash: chase cam, ground cam, top cam, slow-mo on the impact. Save the moment and share it. |
| U02 | Map 2.0 | P1 | Endless zoomable map with biomes, wonders, roads, airports and every plane in the sky. Tap anything: teleport, ram, shoot down, puppet, bomb it, call a meteor on it. |
| Y02 | It's raining cars | P2 | God-menu weather: for 30 seconds it rains cars, cows, pianos or explosive barrels over wherever you are. |
| Y12 | Clone army | P2 | Spawn 100 copies of the hero or your character and send them charging into a city. |
| Y13 | Damage counter | P2 | Optional fun counter: damage in $, cars flipped, buildings dropped, people launched. No goals, no unlocks, just a satisfying number going up. |

## T3 · Terra: world core & nature

| ID | Feature | P | One-liner |
|---|---|---|---|
| G10 | Time & weather control | P1 | Scrub the clock, freeze time, pick any weather: storm, blizzard, sandstorm, thick fog, aurora night, blood-red sky, eclipse. Changes blend in seconds and work anywhere in the world. |
| W01 | Endless world, no coast | P0 | New geography: land in every direction forever, no world limit, no out-of-map. Seas are giant lakes generated by noise, rivers cut through valleys. Replaces the coast lines and the ocean warning/failure. |
| W02 | Weirdness rings | P0 | Biomes depend on distance from the start city: 0–40 km realistic, 40–120 km dramatic nature, 120–300 km uncanny, 300–700 km fantasy, 700 km+ absurd (×10 since 2026-12-16; read `CONFIG.terrain.rings.radii`). Borders blend; direction picks which biome of the ring. |
| W03 | Biome framework | P0 | Data-driven biome files: height shape, palette, sky & fog tint, scatter sets, structures, road style, weather odds, music mood. Adding a biome = one file. Worker-safe and deterministic from the seed. |
| W04 | Giant-scale horizon | P0 | See megastructures from 30+ km: far impostors and low-poly LODs, view distance of tens of km, per-biome haze. Anything big on the horizon is real and reachable: see it, fly there, crash into it. |
| W05 | Landmark density guarantee | P1 | Each biome seeds its own landmark types at a guaranteed density (about one wonder every 3 km), so a flight in any direction shows something new on the horizon within a minute. |
| W06 | Terrain at real scale | P1 | Mountains up to 6 km, canyons 1 km deep, plateaus, cliffs, natural arches and overhangs (as meshes), cave mouths. Heightfield colliders near the player, cheap far LOD everywhere else. |
| B01 | Lake City · ring 0 | P0 | The current city now sits on the shore of a huge freshwater sea: beach, marina, piers and downtown towers stay. The realistic heart of the world and the default start. |
| B02 | Farmland & villages · ring 0 | P0 | Rolling fields, barns, silos, windmills, tractors, hay bales, farms full of animals and small villages along country roads. Realistic, calm, extremely blow-up-able. |
| B03 | Temperate forest & hills · ring 0 | P0 | Dense pine and oak forests, rivers, logging camps with log piles, cabins, fire lookout towers and winding roads. Planes crashing into forests cut long burning lanes. |
| B04 | Alpine peaks · ring 1 | P1 | Snow mountains 2–5 km high, a ski resort, cable cars, a giant dam, hairpin passes, tunnels and avalanche slopes that let go when an explosion hits them. |
| B05 | Red desert & canyons · ring 1 | P1 | Mesas, natural arches and deep canyons to fly through at low altitude, a highway across a salt basin, lonely gas stations, a giant open-pit mine and a rocket launch site. |
| B06 | Jungle & waterfalls · ring 1 | P1 | Thick jungle, huge waterfalls, temple ruins on hills, rope bridges, river deltas and mangroves. Fly under the falls, blast the temples. |
| B07 | Savanna · ring 1 | P1 | Golden grass, acacia trees, herds of animals, safari lodges and dirt tracks. Wide open space for stampedes, low-level jet passes and bombing runs. |
| B08 | Arctic tundra & glaciers · ring 1 | P1 | Ice sheets, a frozen sea with icebergs, research stations, ice roads, aurora at night. Explosions crack the ice; cars and planes break through into the water. |
| B09 | Volcanic lands · ring 1 | P1 | Black rock, glowing lava rivers (instant fire) and volcanoes that rumble, erupt and can blow apart completely. Geothermal plants under a red sky. Anything that touches lava ignites and melts. |
| B10 | Swamp & bayou · ring 1 | P2 | Foggy cypress wetlands, stilt houses, boardwalks, airboats, fireflies at night. Mud physics: cars sink, planes skid and flip across the water. |
| B11 | Mirror salt flats · ring 2 | P1 | Perfectly flat white ground that mirrors the sky. Nothing for 20 km except a few lonely towers and a 10-lane straight road. Top-speed runs and pure head-on crashes. |
| B12 | Giant mushroom forest · ring 2 | P1 | Mushrooms 100–400 m tall with bouncy caps (trampoline physics for cars and planes), glowing spores at night, roads winding between the stems. |
| B13 | Crystal fields · ring 2 | P1 | Colossal cyan and magenta crystals that shatter into glittering shards, refract the sun and hum as you pass. Crystal arches over the roads. |
| B14 | Violet forest · ring 2 | P0 | Purple trees with glowing leaves, lilac grass, floating pollen, a pink sky tint, bioluminescent at night. The first clearly 'not normal' place you reach. |
| B15 | Floating isles · ring 2 | P1 | Rock islands hanging 200–1500 m up with waterfalls pouring into the void, joined by chain bridges and roads. Drive off the edge, or thread a jumbo through the gaps. |
| O01 | Seas, lakes & rivers | P0 | Seas tens of km wide, big lakes and rivers at any height, with the current water look, waves and splashes. Deep water sinks wrecks; shallow water throws huge spray. |
| O02 | Islands everywhere | P1 | Archipelagos, volcanic islands, sandbars, cliff islands with lighthouses, resort islands with hotels and a runway. From the air, every sea has something to aim at. |
| W07 | Biome skies & perpetual night | P0 | Biomes can take over the sky: step into the neon realm and it's instantly night, the storm realm is always black and flashing, volcanic lands glow red, the tundra has auroras. Smooth blend at the borders. |
| F16 | Sky spectacle | P2 | Auroras, meteor-shower nights, eclipses, rainbows after storms and god rays through the clouds. The sky alone is worth stopping for (then crashing into). |
| F17 | Fly through clouds | P2 | Thick clouds you can fly through: soft puffs rushing past, moisture on the canopy, lightning flashing inside the cloud, then bursting out into sunlight. |
| F18 | Bioluminescent seas | P2 | At night the seas glow blue where waves break and boats pass; a plane crashing into the water lights up huge glowing rings. |

## T4 · Wonders & disasters

| ID | Feature | P | One-liner |
|---|---|---|---|
| B16 | Titan trees · ring 3 | P0 | Trees 2–4 km tall with whole cities in the canopy, spiral roads up the trunks, airstrips on branches. Fly between trunks, crash into the canopy city, or fell a tree and watch it fall for 30 s. |
| B17 | Bone wastes · ring 3 | P1 | Colossal skeletons of ancient beasts: rib cages 1 km tall, skulls the size of stadiums, roads through the ribs, bone bridges, ash dunes under a dim orange sky. |
| B18 | Candy pastel land · ring 3 | P1 | Pink dunes, lollipop trees, striped candy roads, cake mountains and soda lakes. Everything bright and squishy; explosions throw sprinkles and pastel smoke. |
| B19 | Megastructure wastes · ring 3 | P1 | Endless concrete walls 3 km high, black monoliths, abandoned arcologies and colossal dead machines. Brutal scale: fly a jet along a wall 50 km long. |
| B20 | Clockwork plains · ring 3 | P2 | Giant gears and pistons turning in the ground, moving platforms and bridges, ticking and clanking audio. Time your drive across the gears or get crushed. |
| B21 | Giant's table · ring 4 | P1 | A world at furniture scale: a table 1 km high, chairs, a coffee-cup lake, books like skyscrapers, toy cars bigger than buildings. You are tiny; land a jet on the table. |
| B22 | Voxel lands · ring 4 | P1 | Blocky cube terrain, block trees and cube clouds; explosions pop out cubes that tumble and bounce. An original voxel look, cheap to render and easy to destroy. |
| B23 | Neon realm · ring 4 | P0 | THE showpiece: perpetual night the moment you enter, a glowing grid ground, neon pyramids, a striped retro sun, light-trail roads and colour districts (pink, green, cyan, orange, violet). Explosions are pure neon. |
| B24 | Upside-down lands · ring 4 | P2 | Mountains hanging from the sky, waterfalls flowing up, inverted cities on the ceiling of the world. Gravity stays normal: it just looks insane from the air. |
| B25 | Storm realm · ring 4 | P1 | A perpetual thunderstorm over black plains: massive lightning every few seconds that can tear your plane apart, floating anvils, a lightning tree, giant tesla towers. Fly through it and pray. |
| O03 | Easter-egg islands | P1 | Rare custom islands: a giant rubber duck, skull island, bowling island with 50 m pins, pyramid island, a crashed UFO, golden statue island, domino island, a car-shaped island. |
| S01 | Megastructures | P0 | Non-city wonders: a 5 km stone arch, a space-elevator tether into the clouds, colossal statues, 3 km pyramids, a 20 km bridge over a sea, ring walls, monolith fields. Visible from far, all crashable. |
| F04 | Meteorites | P0 | Meteor showers and single giant meteors: fiery entry with a trail, sonic boom, impact flash, crater and shockwave. Call one on a target or let them fall at random. |
| F05 | Lightning strikes | P0 | Random strikes near you: they electrocute people (x-ray flash, ragdoll), fry cars, hit planes (engine fire, failure). Thunder delayed by distance. Totally random, totally epic. |
| F06 | Chaos director | P0 | Random events around you: lightning, meteors, a tornado, a plane falling from the sky, a tanker crash, a sinkhole, a gas-explosion chain. A slider from Calm to Apocalypse. |
| F07 | Tornadoes | P1 | A tornado that lifts cars, cows, people and debris and flings them kilometres away. Spawn one, chase it, or drive straight into it. |
| F13 | Earthquakes & sinkholes | P2 | The ground shakes, roads crack, buildings sway and collapse, sinkholes swallow cars. Triggered by the chaos director or from the god menu. |
| B26 | Neon titan forest · ring 3 | P1 | Glowing trees 1–2 km tall in neon colour districts: pink, toxic green, ice cyan, sunset orange, ultraviolet. Light rivers between the roots, glowing pollen, perpetual night. Fly a jet through the trunks. |
| B27 | Neon metropolis · ring 4 | P1 | A city of light towers, holographic billboards and light-trail highways under an eternal night sky. Fully destructible: towers collapse in showers of neon shards, explosions burn in electric colours. |
| E01 | Volcano eruption | P1 | Volcanoes rumble, then erupt: an ash column with lightning inside, lava bombs with smoke trails, pyroclastic flows racing down the slopes, lava fountains. Push it further and the whole mountain blows apart. |
| E02 | Dive into the volcano | P1 | Fly a plane straight into the crater: heat shimmer, the canopy glowing, a lava-splash fireball, and the volcano answers with an eruption. Cinematic camera all the way down. |
| E03 | Lightning vs planes | P0 | In storms, and constantly in the storm realm, huge branching bolts hit planes: each strike sets an engine on fire, rips a flap off, splits a wing or snaps the tail. Enough hits and the plane comes apart in the sky. |
| E04 | Tsunami | P2 | Drop a meteor or a doomsday bomb into a sea: a giant wave rises and rolls onto islands and coasts, lifting ships, sweeping cars away and smashing towns. |
| E05 | Landslides & avalanches | P1 | Explosions on steep slopes release avalanches and landslides: walls of snow, mud and rock that bury roads, sweep cars off cliffs and flatten the villages below. |
| E06 | Glacier calving | P2 | Huge ice cliffs crack and collapse into the sea with towering splashes and waves; blast an ice shelf and watch kilometres of ice break away. |
| E07 | Lava meets the sea | P2 | Where lava reaches the water: violent steam explosions, a boiling sea, new black rock forming. Planes flying through the steam plumes get thrown around. |
| E08 | Apocalypse button | P1 | One button for the end of the world: meteor shower, lightning storm, erupting volcanoes, tornadoes and earthquakes all at once, with a cinematic camera touring the destruction. |
| E09 | Moonfall | P2 | A fragment of the moon grows in the sky for a minute while the light turns strange, then it hits: the biggest explosion in the game and a crater kilometres wide. |

## T5 · Roads, cities & places

| ID | Feature | P | One-liner |
|---|---|---|---|
| S02 | Airports everywhere | P0 | 6+ airport types: international hub, regional strip, desert air base, mountain altiport, island runway, tree-branch airstrip, military base. Each has airliners and all 3 fighter jets ready. |
| S03 | Big farms | P1 | Large farms with barns, silos, crop fields, tractors, hay bales, fences and animals everywhere. Fields burn, silos explode, cows fly. Spread across the farmland ring. |
| S05 | Towns & villages | P1 | Procedural small towns styled per biome along the roads: gas stations, diners, motels, water towers, churches, main streets. Destructible and full of people. |
| S06 | Stadiums & arenas | P1 | Stadiums packed with crowds, a racetrack with grandstands, a demolition-derby arena. Land a plane on the pitch mid-match. |
| S07 | Chain-reaction sites | P1 | Fuel depots, refineries, gas stations, a fireworks factory, power plants: one hit starts a chain of explosions that spreads for 30 seconds, fireworks included. |
| S08 | Bridges & dams | P1 | Long suspension bridges over seas, huge dams, viaducts. Bridges snap with cars on them; a broken dam releases a (cheap, faked) flood wave. |
| S09 | Military bases | P2 | Hangars, tanks, radars, air-defence turrets, bunkers and ammo dumps. Tanks to steal, bunkers to blast, ammo dumps to chain. |
| S10 | Theme park | P2 | A roller coaster you can derail, a ferris wheel that breaks loose and rolls away, a drop tower, giant inflatable mascots. |
| S11 | Wind farms & power lines | P2 | Rows of wind turbines that topple and fling their blades, power lines that snap and spark, pylons that fall like dominoes. |
| S12 | Rocket launch site | P2 | A launch pad with a rocket that lifts off every few minutes. Fly into it mid-launch, or blow it up on the pad for the biggest fireball in the game. |
| R01 | Endless road network | P0 | Highways, country roads and biome roads connect every city, airport and wonder, generated on the fly from the seed. From anywhere, a road leads to the next interesting place. |
| R02 | Biome road styles | P1 | Crystal bridges, roads spiralling up titan trees, candy-stripe roads, neon light-trail roads, ice roads, bone bridges, chain bridges between floating isles. |
| R04 | Dense traffic | P0 | Lots of cars of all shapes on every road: instanced far away, real physics near you. Highway jams, convoys and rush hour, ready for 100-car pileups. Drivers swerve, brake and panic. |
| R05 | Stunt ramps everywhere | P1 | Kickers, mega-jumps, loops, half-pipes and launch ramps by the roads in every biome, some aimed at wonders (ramp into the titan-tree canopy, ramp over the canyon). |
| R06 | Police & emergency | P1 | Police chase you when you cause chaos (just for fun, no arrests), roadblocks to smash, fire trucks and ambulances that arrive at big crashes and become targets too. |
| C05 | Farm & wild animals | P1 | Cows, pigs, sheep, chickens and horses on farms; herds and bird flocks in the wild. They wander, stampede when scared, and ragdoll and fly when blown up. |
| Y03 | Giant boulder run | P2 | A 100 m boulder released from a mountain top rolls down through towns, forests and highways, flattening everything. Ride it, chase it, or stand in its way. |
| Y07 | Space jump | P2 | Teleport to 30 km up, see the whole world below, then skydive or dive a jet straight down into a wonder. |
| Y09 | Hyperloop tube | P2 | A glass hyperloop tube across biomes with pods at 1000 km/h. Break the tube and the pods fly out. |

## T6 · Destruction & ground machines

| ID | Feature | P | One-liner |
|---|---|---|---|
| S04 | Car garages & showrooms | P1 | Garages and dealerships in every town: drive in to customize and repaint, pick any car from the showroom. Big glass windows to crash through at full speed. |
| R03 | Railways & trains | P1 | Rail lines across biomes with freight and passenger trains. Derail them, park a tanker on the tracks, bomb the bridge as a train crosses; carriages concertina and roll. |
| V01 | Vehicle generator | P0 | Data-driven vehicles: size, mass, wheels, engine, body-shape recipe. Dozens of cars from one generator, sharing materials and instancing, all drivable and destructible. |
| V02 | 25+ cars | P0 | Microcar, hatchback, sedan, coupe, sports, supercar, muscle, wagon, SUV, pickup, van, taxi, police, ambulance, fire truck, limo, bus, school bus, double-decker, monster truck, go-kart, rally, tow truck… |
| V03 | Trucks | P0 | Semi trucks with real trailers: fuel tanker (huge explosion), car carrier (spills its cars), log truck, container truck, cement mixer, dump truck, a road train with 3 trailers. Trailers jackknife and detach. |
| V04 | Heavy machines | P1 | Battle tank with a cannon, bulldozer, excavator, tractor with plough, a mining truck as big as a house, a 20 m monster truck that drives over buses. |
| V05 | Damage 2.0 | P1 | Bodies crumple where they're hit, parts detach (doors, hoods, wheels, bumpers), fuel leaks and ignites, cars split in half at high speed. Same for trucks and their trailers. |
| V06 | Motorbikes & quads | P2 | Motorbike, scooter and quad bike with simple, stable physics and a rider who ragdolls off on impact and cartwheels far. |
| V07 | Absurd vehicles | P2 | Rocket sled, jet-engine car, wrecking-ball truck, a car with a 30 m snowplough, a giant hamster ball, a sofa with an engine. Pure crash toys. |
| V08 | Vehicle weapon mounts | P1 | Every vehicle can carry a loadout: roof missiles, hood guns, rear mines, a ram plough. Pick it from the god menu or the garage. |
| D01 | Destruction core | P0 | Every building, tree, prop and structure has health and breaks. One damage API for impacts, explosions, beams and bullets. Pooled debris that settles into cheap static rubble. |
| D02 | Destructible cities | P0 | Buildings fracture floor by floor, facades peel off, towers collapse into dust walls and leave rubble piles. Works for the start city, towns, canopy cities, everything. Restores on reset. |
| D03 | Structural collapse | P1 | Knock out the base and the top falls; skyscrapers lean and topple onto their neighbours in a domino chain; bridges snap; titan trees fall for kilometres; megastructures crumble in stages. |
| D04 | Craters & scorch marks | P1 | Explosions leave craters, scorch decals and burning debris on terrain and roads (pooled, fading). Meteors and nukes leave big ones you can drive into. |
| D05 | Fire spread | P1 | Fires spread through forests, fields, farms and buildings, with smoke columns visible from kilometres away, then burn out to blackened ground. |
| D06 | Glass everywhere | P2 | Shop windows, skyscraper glass walls, greenhouses and crystal-biome pieces shatter into glittering shards that rain down. |
| Y06 | Wrecking-ball cranes | P2 | Construction sites with cranes and wrecking balls: swing them through buildings, or cut the cable mid-swing. |
| Y08 | Helicopter magnet | P2 | Pick up cars, trucks and even small planes with a helicopter magnet, and drop them from 1 km onto anything. |
| D07 | Controlled demolition | P1 | Place charges on a skyscraper's floors and columns, then fire them in sequence: the building implodes into a dust cloud. Place them wrong and it topples sideways onto the next tower. |
| D08 | Pipelines & gas mains | P2 | Gas mains under every street and pipelines across biomes: one explosion races along the pipe, blowing manholes into the air, flipping cars and drawing a line of fire to the horizon. |

## T7 · Air, sea & weapons

| ID | Feature | P | One-liner |
|---|---|---|---|
| P01 | 3 fighter jets | P0 | Three original jets at every airport: Viper (light, agile, guns), Hammerhead (heavy twin-engine, missiles and bombs), Wraith (stealth, forward-swept, fastest). Distinct handling and sounds. |
| P02 | SHOOT DOWN button | P0 | In a jet, pick any plane (look at it or tap it on the map): the autopilot flies an intercept like RAM, but brakes into a firing slot ~250 m behind, matches speed, cinematic shot, then you take over and fire. |
| P03 | Jet weapons | P0 | Cannon with tracers and impact sparks, heat-seeking missiles with a lock tone, rocket pods, bombs, cluster bombs and flares. Hits break planes apart through the existing breakup system. |
| P04 | Busy skies | P1 | Hundreds of planes flying between airports, simulated as cheap data; only the few near you render as real planes. All of them show on the map; any can be targeted, rammed or shot down. |
| P05 | Helicopters | P1 | Attack helicopter, transport chopper, news chopper. Hover, strafe, spin out when hit; rotor blades fly off and slice through things. |
| P06 | Bomber runs | P1 | A heavy bomber that carpet-bombs a line across a city, plus a 'call a bomber' god-menu action: draw the line on the map, watch the run from a cinematic cam. |
| P07 | More aircraft | P2 | Cargo plane with a rear ramp (cars fall out), blimp, seaplane, a giant 8-engine fantasy flying boat, gliders, a paraglider. |
| P08 | AI dogfights | P2 | Jets dogfight in the sky on their own; join in, or watch missed missiles hit airliners and buildings below. |
| X01 | Weapon system & wheel | P0 | One system for every weapon on foot, hero, car, truck and plane: bullets, rockets, beams, thrown bombs. Damage reaches everything through the destruction core. Weapon wheel on PC, pad and phone. |
| X02 | Car missiles | P0 | Missile launchers on any car: homing missiles that lock onto cars, trucks, buildings and planes, an 8-rocket salvo, a single huge bunker buster. Fire while driving flat out. |
| X03 | Guns | P1 | Machine guns on cars and jets, a minigun on foot, tracers, shell casings and impact sparks. Pooled and cheap, so you can hold the trigger forever. |
| X04 | Bombs & explosives | P0 | Sticky bombs, C4 with a remote detonator (place 10, blow them all), timed bombs, mines, explosive barrels, grenade launcher. Throw from the car window or drop from a plane. |
| X05 | Airstrikes & artillery | P1 | Mark a spot: cruise missiles arrive, an artillery barrage walks down the street, a carpet-bomb line, a bunker buster from orbit. Cinematic camera on the impact. |
| X06 | Doomsday weapons | P1 | Nuke (upgraded), an orbital laser that carves a line, a black-hole bomb that sucks everything in then bursts, a gravity bomb (everything floats), a freeze bomb, a tornado launcher. |
| X07 | Gravity gun | P1 | Grab any car, truck, plane piece, cow or person; hold it, spin it, throw it at 300 km/h. Works on foot, as the hero and from a helicopter. |
| X08 | Weird weapons | P2 | Ragdoll cannon (fires people), car launcher, cow catapult, a bubble gun that lifts things, a grow/shrink ray that makes a car giant or a jumbo tiny. |
| Y01 | Car cannon | P2 | A giant cannon that fires cars (or you) across the map at any target. Aim it from the map, watch the flight from a chase cam. |
| Y11 | Jumbo formation | P2 | Spawn a line of 20 jumbos flying in formation toward a target of your choice. Pure spectacle. |
| SH01 | Ship fleet: 8 models | P0 | Speedboat, fishing trawler, superyacht, car ferry, container ship, oil tanker, cruise liner and aircraft carrier: real proportions, distinct silhouettes, sailing shipping lanes across every sea. |
| SH02 | Drive any ship | P0 | Board any ship like a plane (F) and take the helm: throttle, rudder, horn, cameras, real buoyancy and huge momentum. Ram other ships, beach a tanker on an island, crash a liner into a harbour. |
| SH03 | Sinking & breakup | P0 | Ships flood compartment by compartment, list, burn and explode; big hulls split in two like the Titanic, the stern rising before both halves sink. Burning oil on the water, people jumping, lifeboats. |
| SH04 | Massive ships | P1 | A 450 m mega-liner with 20 decks and a supercarrier with parked jets you can launch from its catapult. In the fantasy seas: a floating city ship. |
| SH05 | Planes vs ships | P1 | Fly a jumbo into a cruise liner, land a jet on the carrier, dive-bomb a container ship and watch the containers spill and float. Both sides break apart through the breakup system. |
| Y14 | Balloons & air shows | P2 | Hot-air-balloon festivals drifting over valleys and air-show formations looping above airports: things to fly through, scatter and crash into. |

## T8 · Hero, people & spectacle

| ID | Feature | P | One-liner |
|---|---|---|---|
| H01 | Ki hero | P0 | An original anime-style martial artist (classic fighting-anime powers, not a copy of any character). Flies at supersonic speed, punches, kicks, dashes. Become him anytime, anywhere. |
| H02 | Ki blasts & mega beam | P0 | Rapid ki shots, a charged mega beam that carves through buildings, mountains and planes, a sweeping beam, and a ground-pound shockwave that flips every car around you. |
| H03 | Combos | P1 | Rush combos on any target: punch chains, uppercut launch, blink behind, hammer-fist down into a crater. Combos work on people, cars, trucks, planes and buildings. |
| H04 | Power forms | P1 | Three aura forms that power you up: gold, blue, violet. Transformation cinematic: ground cracks, rocks float, shockwave, camera shake. Each form scales speed, damage and effects. |
| H05 | Hero vs planes | P0 | Grab a flying plane, throw it, drag it into the ground, ride its wing, punch through the fuselage, beam the engines. Or puppet any plane: pick a target and send it crashing down, camera following. |
| H06 | Hero inside planes | P1 | Board a plane as the hero: smash out through the cabin, rip a wing off from inside, or take the controls. Then fly out and finish it off. Full control at all times. |
| H07 | Giant energy orb | P1 | Raise both hands and gather energy for a few seconds while the sky darkens, then throw a 100 m orb that wipes out a city block with a dome-shaped blast and a huge shockwave. |
| H08 | Blink & speed moves | P1 | Instant blink-teleport to where you look, afterimage dodges, a super-speed dash that leaves a sonic boom and a trail of flipped cars. |
| H09 | Rival fighter boss | P2 | An AI rival with the same powers fights you in the city and the sky: beam clashes, punches through skyscrapers, missed shots that down planes and level blocks. Health bars. |
| H10 | Beam struggle & finishers | P2 | When beams collide, mash to push back; cinematic finishers with slow-mo and wide shots. Works against the rival and against giant creatures. |
| C01 | Character system | P0 | Low-poly procedural humans with a skeleton and procedural animation (walk, run, fly, punch, fall, sit), shared by the player, NPCs, pilots, passengers and the hero. Instanced crowds. |
| C02 | Character customizer | P1 | Body, height, skin, face, hair, outfits, colours, hats, capes, glasses, aura colour. Save several characters, share them as a code, use them on foot and as the hero. |
| C03 | Ragdolls | P0 | Cheap verlet ragdolls for every person and the player: hits launch bodies cartwheeling, they bounce off cars and walls, fly from explosions. 64–256 active; the rest settle into frozen poses. |
| C04 | Crowds 2.0 | P1 | Thousands of people, instanced: they walk, chat, flee in waves, film with phones, cheer at explosions, gather around wrecks. Dense crowds in stadiums, beaches and plazas. |
| C06 | Giant creatures | P2 | Colossal gentle walkers in the fantasy rings, whales in the seas, sky whales over the floating isles. Huge, slow, crashable targets. |
| C07 | Skydive, parachute, wingsuit | P1 | Jump out of anything at any height: skydive, wingsuit through canyons and titan trees, open the parachute or don't. Become a plane again mid-air. |
| C08 | Reactions & passengers | P2 | Drivers bail out of burning cars, pilots eject from jets, passengers scream in falling planes, people dive away from oncoming cars. |
| F01 | Cinematic explosion kit | P0 | Layered explosions: flash, fireball, heat distortion, expanding shock ring, debris with smoke trails, dust skirt, rising smoke column, lingering fires, light pulse, distance-scaled camera shake. |
| F02 | Shockwaves | P0 | Visible shock rings that race across the ground, flatten grass and trees, push cars and people, shatter windows in sequence and kick up a dust wall. Scaled from grenade to nuke. |
| F09 | Huge water impacts | P1 | Planes and meteors hitting the sea throw massive spray walls, steam and rings of waves; cars skip across the water; wrecks sink trailing bubbles. |
| F10 | Visible from 10 km | P1 | Smoke columns, fire glow, mushroom clouds and dust plumes stay visible from far away as cheap far sprites, so every past crash marks the horizon. |
| F11 | Cinematic sound | P1 | Booms delayed by distance, deep low-frequency rumble, slow-mo audio stretch, sonic booms, crowd screams, creaking collapses, music stingers on epic moments. |
| F14 | Dynamic music | P2 | Music that follows the action: calm themes per biome, rising tension in flight, a big hit when things explode. All generated in code, nothing downloaded. |
| Y04 | UFO mothership | P2 | A giant UFO parks over a city, abducts cars and cows with a tractor beam and lasers buildings. Take it down with jets, tanks or the hero. |
| Y05 | Kaiju | P2 | A colossal original monster wades out of the sea and stomps a city. Fight it with jets, tanks or the hero, or just watch from a helicopter. |
| Y10 | Fireworks show | P2 | Night fireworks over the city on demand: fly a jet through the show, or blow up the launch barge. |
| F15 | Contrails & sonic booms | P1 | Contrails behind high planes, vapour cones at transonic speed, and supersonic low passes (jets or the hero) whose sonic boom shatters windows and knocks people over below. |

