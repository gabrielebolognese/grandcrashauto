/**
 * Optional ITerrain members added by T3 features (module augmentation: contracts.ts stays add-only/untouched).
 * All coordinates LOCAL (absolute = local + ctx.origin.offset), like the rest of ITerrain, unless named ABSOLUTE.
 */
import type * as THREE from 'three';
import type { BiomeMix } from './gen/field';

/** W02: a biome mix with names (REUSED object: copy what you keep). */
export interface BiomeRegion extends BiomeMix {
  /** Dominant biome: id 'B14', key 'violet', name 'Violet forest'. */
  id: string;
  key: string;
  name: string;
  /** Second biome's key (= key when none). */
  keyB: string;
}

/** W03: ground under a point for vehicles (V01): surface name, the biome's grip / sink, cover name, biome key. */
export interface SurfaceInfo {
  surf: string;
  /** Grip multiplier (1 = normal; ice < 1). */
  grip: number;
  /** Wheel sink depth (m; mud > 0). */
  sink: number;
  cover: string;
  biome: string;
}

/** W02: the smoothed camera biome (τ 2.5 s). */
export interface BiomeHere {
  id: string;
  key: string;
  name: string;
  ring: number;
  /** Smoothed weight of the current biome (0..1). */
  weight: number;
  /** Second strongest biome and its smoothed weight. */
  keyB: string;
  weightB: number;
  /** Instant mix at the camera (unsmoothed): biome indices a/b/c with weights 1 − t − u / t / u. */
  mix: { a: number; b: number; t: number; c: number; u: number };
  /** Warped distance from the world centre (m) and the plain distance (m). */
  rw: number;
  dist: number;
}

declare module '../game/contracts' {
  interface ITerrain {
    /**
     * W01 / G07 flat worlds: `true` pauses terrain streaming, hides tiles, distant ring, scatter and coast features
     * and removes the heightfield colliders; `false` resumes and rebuilds around the focus.
     */
    setSuspended?(on: boolean): void;
    /**
     * W06: the steepest slope (deg) within `r` m of a LOCAL point (5×5 exact height lookups, memoized per frame).
     * V01 enables the player car's CCD near walls steeper than 60° (`steepNear(x, z, 12) > 60`).
     */
    steepNear?(x: number, z: number, r: number): number;
    /** W06 Slice B: stone arches + rockfall (`overlays.archesNear(ax, az, r)` ABSOLUTE, `collapse(id)`, …). */
    readonly overlays?: import('./overlays/Overlays').Overlays | null;
    /** W06 `relief`: ground (m), slope (deg), regional base (m, low-passed ground under the camera), canyon depth (m). */
    reliefAt?(x: number, z: number): { ground: number; slope: number; regionalBase: number; canyonDepth: number };
    /** T7 hook (X07-b): break one scatter instance (ScatterColTag rec cx / cz / t / i) as an impact (energy m/s, push LOCAL). */
    breakScatterInstance?(cx: number, cz: number, t: number, i: number, energy: number, push: THREE.Vector3): boolean;
    /** W01: signed distance to the nearest sea (m, > 0 on land, < 0 offshore), its cliffiness, noise-sea flag. */
    seaDistance?(x: number, z: number): { c: number; cliff: number; noise: boolean };
    /** W02: the biome mix at a LOCAL point (exact field, ~2 µs; REUSED result). */
    regionAt?(x: number, z: number): BiomeRegion;
    /** W02: the camera's smoothed biome (null before the first terrain frame). */
    biomeHere?(): BiomeHere | null;
    /**
     * W02: the nearest site of a biome (id 'B14' or key 'violet') to an ABSOLUTE point, within maxKm (default: every
     * ring, ~1,900 km since the ×10 rings: `biomeSearchKm()` in gen/field.ts). ABSOLUTE result (dry land, the biome
     * dominant there); cached per biome until the query point moves 5 km (or 5 % of the way to the site).
     */
    findBiome?(idOrKey: string, fromAx: number, fromAz: number, maxKm?: number): { ax: number; az: number; ring: number } | null;
    /** W02: every biome (G02 / U02 lists), sorted by id. */
    biomes?(): { id: string; key: string; name: string; ring: number; farColor: number }[];
    /**
     * F05 lightning (T4 ask): the tallest STANDING scatter tree (pine / round, drawn at the current quality and
     * distance band) whose base lies within `radius` m (horizontal) of a LOCAL point. Writes its base (LOCAL, on the
     * ground; its top = out.y + height) to `out` and returns its height (m); 0 when there is none (`out` untouched).
     * Read-only: nothing falls (`blastTrees` fells, charred). `distWeight` > 0 ranks by height − distWeight · distance
     * instead (StormStrike's targeting score: 0.5). Cost: a few ns per tree in the 128 m chunks the circle touches
     * (≈ 30 µs for 250 m in a dense forest): fine per strike, don't call it per frame over hundreds of metres.
     */
    treesNear?(center: THREE.Vector3, radius: number, out: THREE.Vector3, distWeight?: number): number;
    /**
     * W03: break scatter around a LOCAL point by each thing's BreakMode (trees topple charred, crystals shatter,
     * candy pops, voxels tumble, mud huts squash, lava rock melts). kind = a D01 DamageKind (default 'explosion'),
     * energy = impact speed (m/s) or impulse. Every `ctx.damage.apply` already reaches it (one D01 listener).
     */
    breakAt?(center: THREE.Vector3, radius: number, kind?: string, energy?: number): number;
    /** W03: ground under a LOCAL point for vehicles: surface, biome grip / sink (mud, ice), cover, biome key. REUSED. */
    surfaceInfoAt?(x: number, z: number): SurfaceInfo;
    /** W03: the biome def dominant at a LOCAL point (F01 explosionStyle, F11/F14 ambience, W07 sky). */
    biomeDefAt?(x: number, z: number): import('./biomes/types').BiomeDef;
    /** W03: max weight (0..1) of a biome at the camera and on a ring of `radius` m around it (live modules: 3000). */
    biomeWeightNear?(key: string, radius?: number): number;
    /** W03: the whole world becomes one biome (null / 'off' = normal); wave = the 2 km/s reality wave from the camera. */
    forceBiome?(key: string | null, wave?: boolean): { ok: boolean; key: string; name: string; error?: string };
    /** W03: the forced biome key ('' = normal). */
    readonly forcedBiome?: string;
    /** W03: biome models built so far with their drawn instances / triangles. */
    biomeModels?(): { key: string; instances: number; buckets: number; tris: number }[];
    /**
     * W03-b · D05 hook: every standing tree (pine, round, palm, bush, foliage biome models) within `radius` m of a LOCAL
     * point turns into a charred skeleton in place (persistent until the world is restored). Returns how many changed.
     */
    charTrees?(center: THREE.Vector3, radius: number): number;
    /**
     * B03 · fire fuel: how many standing, unburnt trees / foliage things (pine, round, palm, bush, foliage biome models)
     * stand within `radius` m of a LOCAL point (horizontal), counted up to `max` (default 64). Loaded scatter only.
     */
    fuelNear?(center: THREE.Vector3, radius: number, max?: number): number;
    /**
     * O01: water at a LOCAL point: still level (m, incl. E04 drawdown dips; NaN when dry), depth over the live ground,
     * kind ('sea' | 'lake' | 'river' | 'none'), surface current flowX/flowZ (m/s, rivers 2–6 downstream), bodyId
     * ('sea' | 'lake.<key>' | 'river' | ''). Fills `out` (default: a shared object, copy what you keep). ~1–6 µs.
     * Wave displacement on top: `env.waveHeightAt?(x, z, level)`.
     */
    waterInfo?(x: number, z: number, out?: import('./gen/water').WaterInfo): import('./gen/water').WaterInfo;
    /**
     * T1 hook (TODO-NOTES): set while a LOCAL point has no exact ground data yet (a far arrival: 'none' = no chunk,
     * 'quick' = only its provisional natural-ground one, which has a collider); false = exact. An exact height there is computed cold on the main thread: wait, or hold `setCoarse`.
     */
    groundCold?(x: number, z: number): false | 'quick' | 'none';
    /** O01 (env → terrain): the ocean grid now draws this lake ('lake.<key>') → its polygon mesh hides; null = none. */
    setActiveWater?(bodyId: string | null): void;
    /**
     * O01 dam-burst: a surge mound (`amp` m, default 1.5) rolls downstream from a LOCAL point on a river for `seconds`
     * (default 10), drawn by the river strips; false when there is no river there. ≤ 2 at a time (oldest replaced).
     */
    riverSurge?(x: number, z: number, amp?: number, seconds?: number): boolean;
    /** O01: live surges (LOCAL front x/z, downstream dx/dz, radius, amp m, t / life s, speed m/s) — READ ONLY. */
    riverSurges?(): readonly import('./Rivers').RiverSurge[];
    /** O01: river strip blocks loaded / drawn, triangles drawn, blocks pending in the workers. */
    riverStats?(): { blocks: number; drawn: number; tris: number; pending: number; surges: number };
    /**
     * B02 · a live module stages the breaks of a scatter model itself ('farmland.silo', 'farmland.windmill', 'hay'…):
     * `fn` gets the breaking instance (LOCAL, REUSED object) and returns true to take it over (it vanishes with no
     * default FX; its companions too); null removes the interceptor. false = unknown model key.
     */
    scatterIntercept?(model: string, fn: ((b: import('./Scatter').ScatterBreak) => boolean) | null): boolean;
    /**
     * B02 · standing instances of a scatter model within `radius` m of a LOCAL point (loaded chunks only): `out` gets
     * [x, y, z, yaw, scale] per instance (LOCAL base points); returns the count (≤ max, default 64).
     */
    scatterNear?(model: string, center: THREE.Vector3, radius: number, out: number[], max?: number): number;
    /** T5 hook (S11): chunk scatter data (read only), hide one instance (persistent), restore hidden keys "cx,cz,t,i". */
    scatterChunk?(cx: number, cz: number): import('./gen/scatterTypes').ScatterData | null;
    scatterHide?(cx: number, cz: number, t: number, i: number): boolean;
    scatterUnhide?(keys: readonly string[]): void;
    /**
     * B14 · the standing instances of a scatter model within `radius` m of a LOCAL point get the instance tint (r, g, b)
     * (≤ max, default 64). A NEGATIVE tint on a `glow` model = "spent": its pods (glow codes 4–5) vanish, the rest draws
     * with |tint| (B14's popped lantern trees). Until the chunk regenerates / the world is restored. Returns the count.
     */
    scatterRetint?(model: string, center: THREE.Vector3, radius: number, r: number, g: number, b: number, max?: number): number;
    /** B02 · D05 fire data at a LOCAL point: field fuel 0..1 (wheat 1, canola 0.8, pasture 0.5, green 0.3, ploughed 0), −1 = not a field. */
    fieldFuel?(x: number, z: number): number;
    /** W03-b · scatter colliders near the player: live count, built / removed / broken / wobbles, current radius. */
    scatterInfo?(): { colliders: number; built: number; removed: number; broken: number; wobbles: number; radius: number; hits: number; brokenThings: number } | null;
    /** W04: the horizon distance this frame (m): quality × (1 + agl / 3 km), cap 90 km, `horizon <km>` override. */
    readonly horizon?: number;
    /** W04: giants on the horizon (near / list / get / aimAt / fell / registerFarModel, stats). */
    readonly giants?: import('./giants/Giants').GiantsApi;
    /** W04: horizon state for gca / debug (distance, on, override km, the ring's last build). */
    horizonInfo?(): { horizon: number; on: boolean; override: number; ring: Readonly<Record<string, number>> };
    /**
     * W06 Slice C: cut a runtime modifier into the heightfield (ABSOLUTE ax / az; see src/terrain/gen/mods.ts):
     * crater (bowl + rim), trench (a capsule from ax, az along dirX / dirZ for len m), mound. Tiles and collider chunks
     * it reaches regenerate in the workers (old meshes stay drawn until the new ones arrive); height queries see it at
     * once; standing scatter in it is knocked down. Persists until a world restore (R doesn't clear it); ≤ 96 (the
     * oldest goes). Returns the modifier version. D04 craters / E01 calderas / E05 slides / E09 moonfall: call this.
     */
    addModifier?(m: import('./gen/mods').TerrainMod): number;
    /** W06 Slice C: remove every runtime modifier (the terrain heals: tiles / chunks regenerate). */
    clearModifiers?(): void;
    /** W06 Slice C: the live modifiers (ABSOLUTE), oldest first. */
    modifiers?(): import('./gen/mods').TerrainMod[];
    /**
     * O02: islands whose centre lies in an ABSOLUTE rectangle: records { key, type ('archipelago' | 'volcanic' |
     * 'sandbar' | 'cliff' | 'resort'), name, ax, az (ABSOLUTE centre), R, peak (m above sea level; volcanic = the crater
     * rim), craterR, rimY, floorY, … } (src/terrain/gen/islands.ts). Memoized per 4 km cell (~40 µs per new cell).
     */
    islandsInRect?(minX: number, minZ: number, maxX: number, maxZ: number, seed?: number): import('./gen/islands').Island[];
    /** O02: the island on (or within `reach` m of the shore of) a LOCAL point, else null. */
    islandAt?(x: number, z: number, reach?: number): import('./gen/islands').Island | null;
  }
}

export {};
