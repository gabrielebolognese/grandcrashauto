/**
 * FR-0011 · `film normalworld on` (owner T5): one switch that keeps fantasy scenery out of normal-city shots.
 *  - Objects: the top-level scene children of the owners / names below are skipped by the main scene's render (visible = false
 *    in scene.onBeforeRender, back in onAfterRender), so no feature notices and nothing has to be rebuilt.
 *  - Giants + landmarks (arches, masts, statues) also lose their colliders (Giants.setFilmHidden), and landmarks are not
 *    discovered meanwhile (landmarks/system.ts): no beam, no card.
 *  - The land itself (src/terrain/normalWorld.ts, vertex shader): far islands with a peak (the home volcano, 10–15 km
 *    south-west of the city) sink under the sea, land beyond 6.5–11 km flattens into low hills.
 * Physics, roads, streaming and the saved game are untouched. `filming.reset` (film.mjs --batch) turns it off again.
 */
import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { registerFeature, type FeatureSystem } from '../../game/features';
import { registerAgentCommand, registerAgentState, registerCodex, registerGodItem } from '../../game/registry';
import { len2 } from '../../core/math';
import { eggsInRect, islandsInRectSteps, islandsNear, type Island } from '../../terrain/gen/islands';
import { NORMAL_WORLD_UNIFORMS, NW_ISLES } from '../../terrain/normalWorld';
import { WATER_COLORS } from '../../world/env/waterColors';
import type { NormalWorldApi } from './types';

const NAME = 'normalworld';

/** Draw-call owners (the part before the first dot counts too) that are not the normal city. */
const OWNERS: readonly string[] = [
  // landmarks, wonders, islands and odd places
  'landmarks', 'giants', 'wonders', 'islands', 'eggs', 'halcyon', 'colossus', 'pinball', 'strip', 'terrain.overlays', 'terrain.rockfall',
  // the uncanny, fantasy and absurd lands + the volcanoes
  'volcanoes', 'saltflats', 'mushrooms', 'crystals', 'violet', 'isles', 'titans', 'bones', 'candy', 'neonforest', 'mega', 'clockwork',
  'table', 'voxel', 'neon', 'neoncity', 'biomeStorm', 'upsidedown',
];
/** The same by object name, where the owner is a module that also draws normal things. */
const NAMES = /^(terrain\.(giants|arch|archPiece|caveRoofs|ledges|ledgeFall)$|world\.spire|env\.scenery$|wonders\.|landmarks\.)/;

/** Islands are looked for this far from the camera (m) and again after this much travel. */
const SCAN_R = 44000;
const SCAN_NEAR = 24000;
const SCAN_MOVE = 3000;
/** An island with a peak below this (m) is an ordinary beach on the horizon: it stays. */
const PEAK_MIN = 60;

interface Disc {
  ax: number;
  az: number;
  r: number;
  peak: number;
  /** Rank this scan (peak over distance). */
  k: number;
}

type RenderHook = (...a: unknown[]) => void;

class NormalWorld implements FeatureSystem, NormalWorldApi {
  readonly name = NAME;
  on = false;
  /** Scene children left out of the last picture. */
  hidden = 0;
  discs: Disc[] = [];
  private readonly owners = new Set<string>(OWNERS);
  private readonly shown = new Set<string>();
  private readonly byOwner = new Map<string, boolean>();
  private readonly byName = new Map<string, boolean>();
  private readonly off: THREE.Object3D[] = [];
  private hooked = false;
  private playing = '';
  private sx = 1e18;
  private sz = 1e18;
  private giantsOff = false;
  private readonly unsub: (() => void)[] = [];

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    this.unsub.push(this.ctx.events.on('filming.reset', () => {
      this.set(false);
      this.defaults();
    }));
  }

  set(on: boolean): void {
    if (on === this.on) return;
    this.on = on;
    this.sx = this.sz = 1e18;
    if (on) {
      this.hook();
      this.scan(true);
    } else {
      this.putBack();
      this.hidden = 0;
      this.ctx.tasks.cancel(NAME);
      NORMAL_WORLD_UNIFORMS.uNwCfg.value.x = 0;
    }
    this.giants();
    this.write();
  }

  private defaults(): void {
    this.owners.clear();
    for (const o of OWNERS) this.owners.add(o);
    this.shown.clear();
    this.forget();
  }

  private forget(): void {
    this.byOwner.clear();
    this.byName.clear();
  }

  hide(owner: string): void {
    this.shown.delete(owner);
    this.owners.add(owner);
    this.forget();
  }

  show(owner: string): void {
    this.owners.delete(owner);
    this.shown.add(owner);
    this.forget();
    this.giants();
  }

  /** Giants + landmarks: no colliders either, unless a scene asked to see them. */
  private giants(): void {
    const want = this.on && !this.shown.has('giants') && !this.shown.has('landmarks');
    if (want === this.giantsOff) return;
    const G = this.ctx.terrain?.giants;
    if (!G) return; // the terrain is not up yet: asked again every frame
    this.giantsOff = want;
    G.setFilmHidden(want);
  }

  // ─────────────────────────────── objects ───────────────────────────────

  private hook(): void {
    if (this.hooked) return;
    this.hooked = true;
    const s = this.ctx.engine.scene as unknown as { onBeforeRender: RenderHook; onAfterRender: RenderHook };
    const before = s.onBeforeRender;
    const after = s.onAfterRender;
    const self = this;
    s.onBeforeRender = function (this: unknown, ...a: unknown[]) {
      before.apply(this, a);
      if (self.on) self.takeOut();
    };
    s.onAfterRender = function (this: unknown, ...a: unknown[]) {
      if (self.off.length) self.putBack();
      after.apply(this, a);
    };
  }

  static ownerOf(o: THREE.Object3D): string {
    const u = o.userData as { owner?: unknown; perfOwner?: unknown };
    return typeof u.owner === 'string' && u.owner ? u.owner : typeof u.perfOwner === 'string' ? u.perfOwner : '';
  }

  isHidden(o: THREE.Object3D): boolean {
    const owner = NormalWorld.ownerOf(o);
    let h = this.byOwner.get(owner);
    if (h === undefined) {
      const dot = owner.indexOf('.');
      const root = dot > 0 ? owner.slice(0, dot) : owner;
      h = !this.shown.has(owner) && root !== this.playing && (this.owners.has(owner) || (this.owners.has(root) && !this.shown.has(root)));
      this.byOwner.set(owner, h);
    }
    if (h || !o.name) return h;
    let n = this.byName.get(o.name);
    if (n === undefined) {
      n = NAMES.test(o.name);
      if (this.byName.size > 4000) this.byName.clear();
      this.byName.set(o.name, n);
    }
    return n && !this.shown.has(owner) && !this.shown.has(o.name);
  }

  private takeOut(): void {
    this.putBack(); // a render that threw never came to its end
    const kids = this.ctx.engine.scene.children;
    for (let i = 0; i < kids.length; i++) {
      const o = kids[i];
      if (!o.visible || !this.isHidden(o)) continue;
      o.visible = false;
      this.off.push(o);
    }
    this.hidden = this.off.length;
  }

  private putBack(): void {
    for (let i = 0; i < this.off.length; i++) this.off[i].visible = true;
    this.off.length = 0;
  }

  /** Every owner that draws right now (debug names of the features), hidden ones marked. */
  list(): string {
    const n = new Map<string, number>();
    const h = new Set<string>();
    for (const o of this.ctx.engine.scene.children) {
      if (!o.visible) continue;
      const owner = NormalWorld.ownerOf(o);
      const hide = this.isHidden(o);
      // hidden by its own name (a stone arch of `terrain`): that name, its owner's other things stay
      const w = (hide && !this.byOwner.get(owner) ? o.name : owner) || o.name || o.type;
      n.set(w, (n.get(w) ?? 0) + 1);
      if (hide) h.add(w);
    }
    return Array.from(n.keys()).sort().map((w) => (h.has(w) ? `[${w}]` : w)).join(' · ');
  }

  // ─────────────────────────────── land ───────────────────────────────

  private camAbs(out: { x: number; z: number }): void {
    const c = this.ctx.engine.camera.position;
    out.x = c.x + this.ctx.origin.offset.x;
    out.z = c.z + this.ctx.origin.offset.z;
  }
  private readonly cam = { x: 0, z: 0 };

  /** The far islands: the near ones now, the rest as a sliced job (`wait loaded` waits for it). */
  private scan(first: boolean): void {
    this.camAbs(this.cam);
    const { x, z } = this.cam;
    this.sx = x;
    this.sz = z;
    if (first) this.take(islandsNear(x, z, SCAN_NEAR, 400).map((e) => e.island), x, z);
    this.ctx.tasks.cancel(NAME);
    const steps = islandsInRectSteps(x - SCAN_R, z - SCAN_R, x + SCAN_R, z + SCAN_R);
    this.ctx.tasks.enqueue(NAME, () => {
      const r = steps.next();
      if (!r.done) return false;
      this.take(r.value, x, z);
      return true;
    });
  }

  private take(list: readonly Island[], x: number, z: number): void {
    const D: Disc[] = [];
    const add = (ax: number, az: number, r: number, peak: number) => {
      if (r > 0) D.push({ ax, az, r, peak, k: peak / Math.max(500, len2(ax - x, az - z)) });
    };
    for (const I of list) if (I.type === 'volcanic' || I.peak >= PEAK_MIN) add(I.ax, I.az, I.ext, I.peak);
    if (!this.shown.has('eggs')) for (const E of eggsInRect(x - SCAN_R, z - SCAN_R, x + SCAN_R, z + SCAN_R)) add(E.ax, E.az, E.ext, PEAK_MIN);
    D.sort((a, b) => b.k - a.k);
    if (D.length > NW_ISLES) D.length = NW_ISLES;
    this.discs = D;
  }

  private write(): void {
    const U = NORMAL_WORLD_UNIFORMS;
    U.uNwCfg.value.x = this.on ? 1 : 0;
    if (!this.on) return;
    const o = this.ctx.origin.offset;
    this.camAbs(this.cam);
    for (let i = 0; i < NW_ISLES; i++) {
      const v = U.uNwIsle.value[i];
      const d = this.discs[i];
      if (!d) {
        v.w = 0;
        continue;
      }
      // an island you go to is really there: it rises again between 4 and 2.5 km from its shore
      const far = (len2(d.ax - this.cam.x, d.az - this.cam.z) - d.r - 2500) / 1500;
      v.set(d.ax - o.x, d.az - o.z, d.r, Math.max(0, Math.min(1, far)));
    }
    U.uNwSea.value.copy(WATER_COLORS.deep).lerp(WATER_COLORS.mid, 0.35);
  }

  /** Every frame in every state, after the camera. */
  uiUpdate(): void {
    if (!this.on) return;
    this.giants();
    const id = this.ctx.control?.active?.id ?? '';
    if (id !== this.playing) {
      this.playing = id;
      this.byOwner.clear();
    }
    this.camAbs(this.cam);
    if (len2(this.cam.x - this.sx, this.cam.z - this.sz) > SCAN_MOVE) this.scan(false);
    this.write();
  }

  dispose(): void {
    this.set(false);
    for (const f of this.unsub) f();
    this.unsub.length = 0;
  }
}

let sys: NormalWorld | null = null;
registerFeature({
  name: NAME,
  ids: ['FR-0011'],
  slot: 'postCamera',
  create: (ctx) => {
    sys = new NormalWorld(ctx);
    ctx.features.normalworld = sys;
    return sys;
  },
});

const USE = 'film normalworld on | off · film normalworld hide <owner> | show <owner> · film normalworld list';

function normalWorld(args: string[]): string {
  if (!sys) return 'error: normalworld is not available';
  const a = (args[0] ?? '').toLowerCase();
  const what = args[1] ?? '';
  if (a === 'on' || a === 'off') {
    sys.set(a === 'on');
    return a === 'on'
      ? `normal world on: landmarks, discovery beams, wonders, fantasy lands and ${sys.discs.length} far islands are out of the picture until "film normalworld off"`
      : 'normal world off: everything is drawn again';
  }
  if (a === 'list') return `drawn now, [in brackets] = ${sys.on ? 'hidden' : 'hidden once it is on'}: ${sys.list()}`;
  if (a === 'hide' || a === 'show') {
    if (!what) return `error: ${USE} ("film normalworld list" names the owners)`;
    if (a === 'hide') sys.hide(what);
    else sys.show(what);
    return `${what}: ${a === 'hide' ? 'hidden' : 'drawn'}${sys.on ? '' : ' once "film normalworld on" is set'}`;
  }
  if (!a) return `normal world ${sys.on ? `on: ${sys.hidden} things and ${sys.discs.length} far islands out of the picture` : 'off'} · ${USE}`;
  return `error: ${USE}`;
}

registerAgentCommand('film', (args) => {
  const a = (args[0] ?? '').toLowerCase();
  if (a === 'normalworld' || a === 'normal') return normalWorld(args.slice(1));
  return `error: ${USE}`;
}, `${USE} — only the normal city in the picture, for the whole take: no landmarks (arches, masts, statues), discovery beams, wonders, volcano islands, fantasy lands or far peaks`, { feature: NAME });

registerGodItem({
  id: 'normalworld.on', tab: 'world', section: 'Filming', label: 'Normal world only', icon: '🏙️', feature: NAME, kind: 'toggle',
  command: 'film normalworld on', get: () => !!sys?.on, set: (v) => sys?.set(!!v),
});
registerAgentState(NAME, () => (sys ? { on: sys.on, hidden: sys.hidden, islands: sys.on ? sys.discs.length : 0 } : null));
registerCodex({
  id: 'FR-0011',
  title: 'Normal world only',
  pitch: 'One switch and the horizon is just the city, its hills and the sea: no giant arches, no beams, no volcano.',
  category: 'Debug',
  feature: NAME,
  controls: { pc: 'Tab → World → Filming → Normal world only', pad: 'GOD → World → Filming', phone: '☰ GOD → World → Filming' },
  tryIt: 'day; weather clear; fly viper at 0 1500 agl 500 heading 225; film normalworld on',
});
