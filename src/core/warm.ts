import * as THREE from 'three';
import { CONFIG } from '../config';
import type { GameContext } from '../game/contracts';

/**
 * Z02 · shader / pipeline warm-up helpers (owner: T1, core). The first frame that draws a new material variant
 * compiles its program: 20–200 ms on desktop (ANGLE → D3D), more on phones. That is THE classic hitch: the first
 * explosion, the first nuke, the first Become into a jumbo. Two tools:
 *
 *  - `warmMaterials(ctx, items)`: register materials that will appear later (fx templates, pooled debris, a weapon's
 *    projectile…). Each gets a tiny mesh (3 vertices, a degenerate triangle: it never covers a pixel) of the matching
 *    program variant (Mesh / InstancedMesh (+ instance colours) / SkinnedMesh / Points / Line, shadow caster or not),
 *    parented to one hidden group. Before the game starts, Game.warmUp() compiles them all (in parallel, with the
 *    same render target as the real frames, + one warm frame for their shadow-depth programs). After boot they
 *    compile in the background right away (prewarm).
 *  - `prewarm(ctx, object)`: `renderer.compileAsync` of one object (template, spawned model, Become target) against
 *    the main scene's lights / fog / environment, with the render target the main scene really uses bound (the bloom
 *    chain renders into its own target: tone mapping and output colour space differ from the screen variant, so a
 *    compile without it would compile the wrong programs). Capped at CONFIG.perf.prewarmCapMs; never throws. Use it
 *    before something becomes visible (show it one frame after the promise resolves, never block on it).
 *  - Predictive warm-up: `ctx.events.emit('perf.prewarm', { key })` when a big effect becomes POSSIBLE (nuke picked
 *    in the weapon wheel, meteor armed, a jumbo spawned next to a fuel depot); owners listen and prewarm their hidden
 *    templates, so the biggest explosion of the session is never the one that stutters. `onPrewarm(ctx, key, make)`
 *    is the one-liner for owners: `make()` runs at most once per key and its result is prewarmed.
 */

declare module './events' {
  interface GameEvents {
    /** Z02: a big effect just became possible: owners of `key` prewarm its shaders / pools (see core/warm.ts). */
    'perf.prewarm': { key: string };
  }
}

export interface WarmItem {
  material: THREE.Material;
  /** InstancedMesh variant; 'color' = with per-instance colours (setColorAt). */
  instanced?: boolean | 'color';
  skinned?: boolean;
  points?: boolean;
  line?: boolean;
  /** Also warm the shadow-depth program (the real object casts shadows). */
  shadow?: boolean;
  /**
   * The runtime geometry (or any with the same attributes): attribute names / sizes are part of the program key
   * (no normals on a full-screen triangle, uv1, RGBA colours, tangents, morph targets). Default: position + normal +
   * uv + RGB colour (what most meshes have).
   */
  geometry?: THREE.BufferGeometry;
}

const WARM_GROUP = 'z02-warmup';
let warmGeo: THREE.BufferGeometry | null = null;
let dummyTarget: THREE.WebGLRenderTarget | null = null;

/** A 3-vertex degenerate triangle with position / normal / uv (+ colour): every common attribute set, no pixels. */
function geometry(): THREE.BufferGeometry {
  if (warmGeo) return warmGeo;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 0, 0, 0, 0], 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1], 2));
  g.setAttribute('color', new THREE.Float32BufferAttribute([1, 1, 1, 1, 1, 1, 1, 1, 1], 3));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e-3);
  warmGeo = g;
  return g;
}

/** A 3-vertex degenerate stand-in with exactly the attribute set (names, item sizes, morphs) of `src`. */
const likeCache = new Map<string, THREE.BufferGeometry>();
function geometryLike(src: THREE.BufferGeometry): { geo: THREE.BufferGeometry; sig: string } {
  const names = Object.keys(src.attributes).sort();
  const morphs = src.morphAttributes as Record<string, (THREE.BufferAttribute | THREE.InterleavedBufferAttribute)[] | undefined>;
  const morph = Object.keys(morphs).filter((n) => morphs[n]?.length).sort();
  const sig = names.map((n) => `${n}${src.attributes[n].itemSize}`).join(',') + (morph.length ? `|m:${morph.map((n) => `${n}${morphs[n]!.length}`).join(',')}` : '');
  let g = likeCache.get(sig);
  if (!g) {
    g = new THREE.BufferGeometry();
    for (const n of names) {
      const a = src.attributes[n];
      g.setAttribute(n, new THREE.BufferAttribute(new Float32Array(3 * a.itemSize), a.itemSize, a.normalized));
    }
    const gm = g.morphAttributes as Record<string, THREE.BufferAttribute[]>;
    for (const n of morph) gm[n] = morphs[n]!.map((a) => new THREE.BufferAttribute(new Float32Array(3 * a.itemSize), a.itemSize));
    g.morphTargetsRelative = src.morphTargetsRelative;
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e-3);
    likeCache.set(sig, g);
  }
  return { geo: g, sig };
}

let warmGroup: THREE.Group | null = null;

/** The hidden group that holds every warm mesh (one top-level scene child, never shifted, never drawn after boot). */
function group(ctx: GameContext): THREE.Group {
  const scene = ctx.engine.scene;
  let g = warmGroup && warmGroup.parent === scene ? warmGroup : undefined;
  if (!g) {
    g = new THREE.Group();
    g.name = WARM_GROUP;
    g.visible = false;
    g.userData.noOriginShift = true;
    g.userData.owner = 'warmup';
    g.userData.warmup = true;
    scene.add(g);
    warmGroup = g;
  }
  return g;
}

function warmMesh(item: WarmItem): THREE.Object3D {
  const geo = item.geometry ? geometryLike(item.geometry).geo : geometry();
  const m = item.material;
  let o: THREE.Object3D;
  if (item.points) o = new THREE.Points(geo, m);
  else if (item.line) o = new THREE.LineSegments(geo, m);
  else if (item.skinned) {
    const sk = new THREE.SkinnedMesh(geo, m);
    const bone = new THREE.Bone();
    sk.add(bone);
    sk.bind(new THREE.Skeleton([bone]));
    o = sk;
  } else if (item.instanced) {
    const im = new THREE.InstancedMesh(geo, m, 1);
    if (item.instanced === 'color') im.setColorAt(0, new THREE.Color(1, 1, 1));
    o = im;
  } else o = new THREE.Mesh(geo, m);
  o.frustumCulled = false; // also skips the shadow-frustum test: the warm frame draws it into the shadow map
  o.castShadow = !!item.shadow;
  o.receiveShadow = true;
  o.matrixAutoUpdate = false;
  o.userData.warmup = true;
  o.name = `warmup:${m.name || m.type}`;
  return o;
}

/** Program variants are identical per (material, kind): don't add the same pair twice. */
const seen = new WeakMap<THREE.Material, Set<string>>();

/**
 * Register materials to compile ahead of their first use (see the file header). Before boot: compiled by
 * Game.warmUp(). After boot: compiled in the background now. Returns how many new warm meshes were added.
 */
export function warmMaterials(ctx: GameContext, items: WarmItem[]): number {
  const g = group(ctx);
  const fresh: THREE.Object3D[] = [];
  for (const it of items) {
    if (!it?.material) continue;
    const key = `${it.points ? 'p' : it.line ? 'l' : it.skinned ? 's' : it.instanced === 'color' ? 'ic' : it.instanced ? 'i' : 'm'}${it.shadow ? '+s' : ''}${it.geometry ? '|' + geometryLike(it.geometry).sig : ''}`;
    let set = seen.get(it.material);
    if (!set) seen.set(it.material, (set = new Set()));
    if (set.has(key)) continue;
    set.add(key);
    const o = warmMesh(it);
    g.add(o);
    fresh.push(o);
  }
  if (fresh.length && ctx.game.state !== 'boot') {
    // compile just the new ones: compileAsync's synchronous part runs inside prewarm(), then they go back
    const holder = new THREE.Group();
    for (const o of fresh) holder.add(o);
    void prewarm(ctx, holder);
    for (const o of fresh) g.add(o);
  }
  return fresh.length;
}

/** The render target to bind while compiling for the main scene (null = the screen), see Engine.sceneTarget. */
export function compileTarget(ctx: GameContext): THREE.WebGLRenderTarget | null {
  const e = ctx.engine;
  const known = e.sceneTarget;
  if (known !== undefined) return known; // the real one, from the last frame
  if (!e.post) return null;
  // before the first frame: the bloom chain renders into a (non-XR) target; any such target gives the same programs
  dummyTarget ??= new THREE.WebGLRenderTarget(1, 1);
  return dummyTarget;
}

let warming = 0;
/** T2 hook (FR-0009): background compiles still running (the fast preroll gives them real time). */
export function pendingWarms(): number {
  return warming;
}

type CompileAsync = (scene: THREE.Object3D, camera: THREE.Camera, target?: THREE.Scene | null) => Promise<unknown>;

/**
 * Compile `object`'s programs (and its children's) for the main scene in the background: lights / fog / environment
 * of ctx.engine.scene, the same render target as the real frames. Resolves when ready or after the cap; never throws.
 */
export function prewarm(ctx: GameContext, object: THREE.Object3D, capMs = CONFIG.perf.prewarmCapMs): Promise<void> {
  const { renderer, scene, camera } = ctx.engine;
  const comp = (renderer as unknown as { compileAsync?: CompileAsync }).compileAsync;
  let p: Promise<unknown>;
  const prev = renderer.getRenderTarget();
  try {
    renderer.setRenderTarget(compileTarget(ctx));
    const target = object === scene ? null : scene;
    if (comp) p = comp.call(renderer, object, camera, target);
    else {
      renderer.compile(object, camera, target);
      p = Promise.resolve();
    }
  } catch (err) {
    console.warn('[warm] compile failed', err);
    p = Promise.resolve();
  } finally {
    renderer.setRenderTarget(prev);
  }
  let timer = 0;
  warming++;
  return Promise.race([p.then(() => undefined, () => undefined), new Promise<void>((r) => (timer = window.setTimeout(r, capMs)))]).finally(() => {
    warming--;
    window.clearTimeout(timer);
  });
}

/** A layer no camera or shadow camera renders (objects waiting for their programs sit on it). */
const HIDDEN_LAYER_MASK = 1 << 30;

function needsCompile(ctx: GameContext, o: THREE.Object3D): boolean {
  const props = ctx.engine.renderer.properties;
  let need = false;
  o.traverse((x) => {
    if (need) return;
    const mat = (x as THREE.Mesh).material;
    if (!mat) return;
    for (const m of Array.isArray(mat) ? mat : [mat]) {
      if (!(props.get(m) as { currentProgram?: unknown }).currentProgram) {
        need = true;
        return;
      }
    }
  });
  return need;
}

/**
 * Spawn / Become (Z02): objects whose materials were never compiled wait on a hidden layer (no camera or light sees
 * it, visibility untouched) while their programs compile in the background, then show — at most
 * CONFIG.perf.prewarmCapMs later, usually a frame or two. Already-compiled objects are left alone. Returns how many
 * objects wait.
 */
export function compileBeforeShow(ctx: GameContext, objects: THREE.Object3D[]): number {
  let n = 0;
  for (const o of objects) {
    if (!o?.parent || o.userData.warmup || !needsCompile(ctx, o)) continue;
    const saved: [THREE.Object3D, number][] = [];
    o.traverse((x) => {
      const m = x as THREE.Mesh;
      if (!m.isMesh && !(x as THREE.Points).isPoints && !(x as THREE.Line).isLine && !(x as THREE.Sprite).isSprite) return;
      saved.push([x, x.layers.mask]);
      x.layers.mask = HIDDEN_LAYER_MASK;
    });
    if (!saved.length) continue;
    n++;
    void prewarm(ctx, o).then(() => {
      for (const [x, mask] of saved) if (x.layers.mask === HIDDEN_LAYER_MASK) x.layers.mask = mask;
    });
  }
  return n;
}

/** Run `fn` (a spawn, a Become) capturing what it adds straight to the scene / camera, then compileBeforeShow it. */
export function withCompileBeforeShow<T>(ctx: GameContext, fn: () => T): T {
  const perf = ctx.perf;
  const outer = perf.capture;
  const list: THREE.Object3D[] = [];
  perf.capture = list;
  try {
    return fn();
  } finally {
    perf.capture = outer;
    if (outer) for (const o of list) outer.push(o);
    else if (list.length) compileBeforeShow(ctx, list);
  }
}

/** Show / hide the warm group (Game.warmUp draws it for one warm frame so shadow-depth variants compile too). */
export function showWarmGroup(ctx: GameContext, on: boolean): void {
  if (warmGroup && warmGroup.parent === ctx.engine.scene) warmGroup.visible = on;
}

/**
 * Predictive warm-up for owners: when `perf.prewarm` with `key` is emitted the first time, `make()` builds (or
 * returns) the object(s) / materials to compile and they are prewarmed in the background. Returns the unsubscribe.
 *   onPrewarm(ctx, 'nuke', () => this.nukeTemplate);
 */
export function onPrewarm(ctx: GameContext, key: string, make: () => THREE.Object3D | THREE.Material[] | null | undefined): () => void {
  let done = false;
  return ctx.events.on('perf.prewarm', (e) => {
    if (done || e.key !== key) return;
    done = true;
    try {
      const r = make();
      if (!r) return;
      if (Array.isArray(r)) warmMaterials(ctx, r.map((material) => ({ material })));
      else void prewarm(ctx, r);
    } catch (err) {
      console.warn(`[warm] prewarm "${key}" failed`, err);
    }
  });
}

/**
 * Z02 · core's predictive warm-up moments (Game installs it once): the weapon wheel / cycle picks a weapon →
 * `weapon:<id>` (X01's 'weaponSwitched'), a spawn command made something → `spawned:<id>` (its future explosions,
 * chain reactions), a Become → `became:<id>`. Owners: `onPrewarm(ctx, 'weapon:x.nuke', () => template)`. Any feature
 * may emit its own keys (meteor armed, jumbo near a fuel depot…).
 */
export function installPrewarmBridges(ctx: GameContext): void {
  const ev = ctx.events as unknown as { on(type: string, fn: (p: unknown) => void): () => void };
  ev.on('weaponSwitched', (p) => {
    const id = (p as { id?: string } | null)?.id;
    if (id) ctx.events.emit('perf.prewarm', { key: `weapon:${id}` });
  });
  ctx.events.on('controlChanged', (e) => ctx.events.emit('perf.prewarm', { key: `became:${e.id}` }));
}
