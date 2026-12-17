import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { CONFIG } from '../../config';
import { libMaterial, sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { eggSlots, eggsInRect, type EggSite } from '../../terrain/gen/islands';
import { EGG_INFO, type EggKind } from './gen';
import type { Egg, EggHost } from './egg';
import { farGeometry } from './far';
import { EggSound } from './sound';
import { EGGS_CFG } from './config';
import { DuckEgg } from './build/duck';
import { BowlingEgg } from './build/bowling';
import { DominoEgg } from './build/domino';
import { UfoEgg } from './build/ufo';
import { CarEgg } from './build/car';
import { SkullEgg } from './build/skull';
import { PyramidEgg } from './build/pyramid';
import { DummyEgg } from './build/dummy';

export const NAME = 'eggs';

interface Rec {
  site: EggSite;
  far: THREE.Mesh | null;
  egg: Egg | null;
  /** The sliced build is running. */
  building: boolean;
  job: Generator<void, void, void> | null;
  dist: number;
  /** Seen this session (first-sighting toast fired). */
  seen: boolean;
  /** Bumped on dispose: a stale build job stops. */
  gen: number;
}

const MAKERS: Record<EggKind, new (host: EggHost, site: EggSite) => Egg> = {
  duck: DuckEgg,
  skull: SkullEgg,
  bowling: BowlingEgg,
  pyramid: PyramidEgg,
  ufo: UfoEgg,
  dummy: DummyEgg,
  domino: DominoEgg,
  car: CarEgg,
};

/**
 * O03 · The egg streamer: far silhouettes (one mesh each, ≤ 800 tris) for every egg within `farRange`, the near model
 * (an Egg: batched parts, colliders, bodies, D01 / D03) built through ctx.tasks inside `nearRange` and disposed past
 * `nearRange × 1.3` (it comes back intact). First sighting inside 2 km → toast + saved as seen (Codex / `eggs`).
 */
export class EggsSystem implements FeatureSystem, EggHost {
  readonly name = NAME;
  readonly recs = new Map<string, Rec>();
  mats!: EggHost['mats'];
  private farGeo = new Map<EggKind, THREE.BufferGeometry>();
  private scanT = 0;
  private readonly found: EggSite[] = [];
  private readonly f = { x: 0, z: 0 };
  readonly sound: EggSound;
  private save: { data: { seen: string[] }; update(fn: (d: { seen: string[] }) => void): void } | null = null;
  private offShift: (() => void) | null = null;
  private offRestore: (() => void) | null = null;

  constructor(readonly ctx: GameContext) {
    this.sound = new EggSound(ctx);
  }

  get tier(): number {
    const n = this.ctx.quality.level;
    return n === 'low' ? 0 : n === 'medium' ? 1 : 2;
  }
  get shadows(): boolean {
    return !!this.ctx.quality.current.shadows;
  }

  init(): void {
    const ctx = this.ctx;
    this.mats = {
      matte: libMaterial('vc.flat'),
      gold: sharedStandard({ vertexColors: true, flatShading: true, metalness: 0.9, roughness: 0.28 }),
      glow: libMaterial('emissive.neon'),
    };
    try {
      warmMaterials(ctx, [
        { material: this.mats.matte, shadow: true, geometry: farGeometry('pyramid') },
        { material: this.mats.matte, instanced: 'color', shadow: true },
        { material: this.mats.gold, shadow: true },
        { material: this.mats.glow },
      ]);
    } catch {
      /* warm-up is best effort */
    }
    this.save = ctx.save.feature(NAME, { seen: [] as string[] });
    // the eight slots cost sea probes: pay them behind the loading screen
    eggSlots(CONFIG.game.seed);
    this.offShift = ctx.events.on('originShift', (e) => {
      for (const r of this.recs.values()) r.egg?.onShift(e.delta.x, e.delta.z);
    });
    this.offRestore = ctx.events.on('damage.restored', (e) => {
      if (e.near) return;
      for (const r of this.recs.values()) if (r.egg?.built) r.egg.reset();
    });
    this.scanT = 1e9;
  }

  // ─────────────────────────────── EggHost ───────────────────────────────
  focusDist(e: Egg): number {
    return this.recs.get(e.site.id)?.dist ?? 1e9;
  }
  toast(text: string): void {
    this.ctx.events.emit('toast', { text });
  }
  sfx(kind: 'squeak' | 'strike' | 'hum' | 'humStop' | 'clack', at: THREE.Vector3, gain = 1, pitch = 1): void {
    this.sound.play(kind, at, gain, pitch);
  }

  // ─────────────────────────────── streaming ───────────────────────────────
  focusAbs(): { x: number; z: number } {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    this.f.x = f.x + o.x;
    this.f.z = f.z + o.z;
    return this.f;
  }

  private scan(): void {
    const C = EGGS_CFG;
    const f = this.focusAbs();
    const R = C.farRange;
    this.found.length = 0;
    eggsInRect(f.x - R, f.z - R, f.x + R, f.z + R, CONFIG.game.seed, this.found);
    for (const s of this.found) {
      if (this.recs.has(s.id)) continue;
      this.recs.set(s.id, { site: s, far: null, egg: null, building: false, job: null, dist: 1e9, seen: false, gen: 0 });
    }
  }

  update(dt: number): void {
    const C = EGGS_CFG;
    if (!C.on) return;
    this.scanT += this.ctx.engine.realDt;
    if (this.scanT > 0.5) {
      this.scanT = 0;
      this.scan();
    }
    const f = this.focusAbs();
    const seenList = this.save?.data.seen;
    for (const [id, r] of this.recs) {
      const s = r.site;
      r.dist = Math.sqrt((s.ax - f.x) * (s.ax - f.x) + (s.az - f.z) * (s.az - f.z));
      if (r.dist > C.farRange * 1.15) {
        this.drop(r);
        this.recs.delete(id);
        continue;
      }
      // far silhouette
      if (!r.far) this.makeFar(r);
      // near model
      const wantNear = r.dist < C.nearRange;
      if (wantNear && !r.egg) this.startBuild(r);
      else if (r.egg && r.dist > C.nearRange * 1.3) this.dropNear(r);
      const live = !!r.egg?.built;
      if (r.far) r.far.visible = !live;
      if (live) r.egg!.update(dt);
      // first sighting
      if (!r.seen && r.dist < C.sightRange) {
        r.seen = true;
        const I = EGG_INFO[s.kind];
        this.toast(`${I.icon} ${I.name}!`);
        if (seenList && !seenList.includes(s.kind)) this.save!.update((d) => d.seen.push(s.kind));
      }
    }
  }

  fixedUpdate(dt: number): void {
    for (const r of this.recs.values()) if (r.egg?.built) r.egg.fixedUpdate(dt);
  }

  private makeFar(r: Rec): void {
    const k = r.site.kind;
    let g = this.farGeo.get(k);
    if (!g) {
      g = farGeometry(k);
      this.farGeo.set(k, g);
    }
    const m = new THREE.Mesh(g, this.mats.matte);
    m.name = `eggs.far.${r.site.id}`;
    m.userData.owner = 'eggs';
    const o = this.ctx.origin.offset;
    m.position.set(r.site.ax - o.x, 0, r.site.az - o.z);
    m.rotation.y = r.site.yaw;
    m.castShadow = false;
    m.receiveShadow = false;
    m.matrixAutoUpdate = true;
    this.ctx.engine.scene.add(m);
    r.far = m;
  }

  private startBuild(r: Rec): void {
    const egg = new MAKERS[r.site.kind](this, r.site);
    r.egg = egg;
    r.building = true;
    const job = egg.build();
    r.job = job;
    const gen = ++r.gen;
    this.ctx.tasks.enqueue(NAME, () => {
      if (r.gen !== gen || r.egg !== egg) return true; // dropped meanwhile
      try {
        const step = job.next();
        if (!step.done) return false;
        egg.built = true;
      } catch (err) {
        console.error('[eggs] build failed', r.site.id, err);
        egg.dispose();
        r.egg = null;
      }
      r.building = false;
      r.job = null;
      return true;
    });
  }

  private dropNear(r: Rec): void {
    r.gen++;
    if (r.job) {
      try {
        r.job.return(undefined);
      } catch {
        /* already closed */
      }
      r.job = null;
    }
    r.egg?.dispose();
    r.egg = null;
    r.building = false;
  }

  private drop(r: Rec): void {
    this.dropNear(r);
    r.far?.removeFromParent();
    r.far = null;
  }

  // ─────────────────────────────── API (commands) ───────────────────────────────
  /** The record of an id / kind (nearest of that kind when repeated). */
  find(word: string): Rec | null {
    const w = word.toLowerCase().replace(/^egg[-.]?/, '');
    let best: Rec | null = null;
    for (const r of this.recs.values()) {
      if (r.site.id === word || r.site.id === `egg-${w}` || r.site.kind === w) {
        if (!best || r.dist < best.dist) best = r;
      }
    }
    return best;
  }

  /** Rebuild one egg (or all) intact. */
  reset(id?: string): number {
    let n = 0;
    for (const r of this.recs.values()) {
      if (id && r.site.id !== id && r.site.kind !== id) continue;
      if (r.egg?.built) {
        r.egg.reset();
        n++;
      }
    }
    return n;
  }

  seenKinds(): readonly string[] {
    return this.save?.data.seen ?? [];
  }

  dispose(): void {
    for (const r of this.recs.values()) this.drop(r);
    this.recs.clear();
    for (const g of this.farGeo.values()) g.dispose();
    this.farGeo.clear();
    this.ctx.tasks.cancel(NAME);
    this.offShift?.();
    this.offRestore?.();
    this.sound.dispose();
  }
}
