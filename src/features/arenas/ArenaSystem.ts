import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { leakWatch } from '../../core/leakWatch';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { earthHidden } from '../../world/flat';
import type { StructureInstance } from '../structures/Streamer';
import type { StructureSite } from '../structures/types';
import { ARENAS } from './config';
import { arenaKindOf, type ArenaKind } from './gen';
import { ballGeometry, boardGeometry, crowdGeometry, crowdUniforms, glowGeometry, glowMaterial, goalGeometry, headGeometry, makeCrowdMaterial, makeSolid, mastGeometry, standSectionGeometry, unitBox, type Flood } from './kit';
import { ArenaSound } from './sound';
import { Derby } from './Derby';
import { Stadium } from './Stadium';
import { Track } from './Track';
import type { Arena, ArenaHost, ArenaKit } from './types';

/**
 * S06 · The arenas feature system (slot postVehicle): the shared kit (unit geometries, warmed programs), the live
 * arenas built by the S01 structure streamer (stadiums today; racetracks and derby bowls plug in the same way), the
 * D01 hit dispatch (fans → ragdolls, players scatter), the ragdoll budget, slow-mo moments and the sound bed.
 */

export interface ArenasApi {
  /** Live (built) arenas, nearest first (distance m from the focus). */
  live(): { arena: Arena; dist: number }[];
  /** Rebuild every live arena (D01 restore near each + crowds, matches, boards). */
  reset(): number;
  readonly stats: Record<string, number>;
}

export class ArenaSystem implements FeatureSystem, ArenaHost, ArenasApi {
  readonly name = 'arenas';
  readonly arenas = new Map<string, Arena>();
  kit!: ArenaKit;
  sound: ArenaSound | null = null;
  readonly focus = new THREE.Vector3();
  readonly focusVel = new THREE.Vector3();
  private prevFocus = new THREE.Vector3();
  private havePrev = false;
  private rags: number[] = [];
  private ragT = 0;
  private slowT = 0;
  private flat = false;
  private offs: (() => void)[] = [];
  /** Kept alive: their programs stay compiled while no arena is loaded (never dispose a warm-up material). */
  private warm: THREE.Material[] = [];
  private warmObjs: THREE.Object3D[] = [];
  readonly stats = { live: 0, built: 0, ragdolls: 0, hits: 0 };
  private readonly engineNear = { d: Infinity, v: 0, closing: 0 };
  private readonly engineTmp = { d: Infinity, v: 0, closing: 0 };

  constructor(readonly ctx: GameContext) {}

  init(): void {
    const mast: THREE.BufferGeometry[] = [];
    const n = 5;
    for (let i = 0; i < n; i++) {
      const w0 = 1.35 - (0.6 * i) / n, w1 = 1.35 - (0.6 * (i + 1)) / n;
      mast.push(mastGeometry(60 / n, w0, w1));
    }
    this.kit = {
      stand: standSectionGeometry(),
      mast,
      head: headGeometry(),
      ball: ballGeometry(),
      goal: goalGeometry(),
      box: unitBox(0xffffff),
      board: boardGeometry(),
      tyres: unitBox(0x2a2a2e),
    };
    this.sound = new ArenaSound(this.ctx);
    this.warmUp();
    const ev = this.ctx.events;
    this.offs.push(
      ev.on('damage.hit', (e) => this.onHit(e.input.position, e.input.radius, e.input.impulse, e.input.kind, e.input.source)),
      ev.on('originShift', () => {
        this.havePrev = false;
      }),
    );
    const off = this.ctx.damage?.onRestore?.((o) => this.onRestore(o));
    if (off) this.offs.push(off);
  }

  /** Programs of every arena material compile at boot (hidden dummies kept alive). */
  private warmUp(): void {
    const ctx = this.ctx;
    const flood: Flood = { value: 1 };
    try {
      const bowl = makeSolid('bowl', flood);
      const stand = makeSolid('stand', flood);
      const props = makeSolid('props', flood);
      const cu = crowdUniforms(flood, 4);
      const crowd = makeCrowdMaterial(cu);
      const cg = crowdGeometry(1);
      cg.setAttribute('aSeat', new THREE.InstancedBufferAttribute(new Float32Array(4), 4));
      cg.setAttribute('aInfo', new THREE.InstancedBufferAttribute(new Float32Array(4), 4));
      cg.setAttribute('aVis', new THREE.InstancedBufferAttribute(new Float32Array(1), 1));
      const gg = glowGeometry(1);
      const wt = new THREE.Texture();
      wt.colorSpace = THREE.SRGBColorSpace;
      const screen = new THREE.MeshBasicMaterial({ toneMapped: false, map: wt });
      screen.name = 'arena-screen';
      this.warm.push(bowl, stand, props, crowd, screen);
      warmMaterials(ctx, [
        { material: bowl, shadow: true },
        { material: stand, instanced: 'color', shadow: true, geometry: this.kit.stand },
        { material: crowd, geometry: cg },
        { material: glowMaterial(), geometry: gg },
        { material: screen },
      ]);
      // the props batch program (+ batching colour): a hidden dummy batch drawn in the boot warm frames
      const b = new THREE.BatchedMesh(2, this.kit.box.getAttribute('position').count + 8, 0, props);
      const id = b.addInstance(b.addGeometry(this.kit.box));
      b.setMatrixAt(id, new THREE.Matrix4().makeTranslation(0, -900, 0));
      b.setColorAt(id, new THREE.Color(1, 1, 1));
      b.frustumCulled = false;
      b.castShadow = true;
      b.userData.warmup = true;
      b.userData.perfOwner = 'arenas';
      b.name = 'arenas-warm';
      ctx.engine.scene.add(b);
      this.warmObjs.push(b);
    } catch (err) {
      reportError('[arenas] warm-up failed', err);
    }
  }

  // ─────────────────────────────── S01 builder ───────────────────────────────
  *build(site: StructureSite): Generator<void, StructureInstance | null, void> {
    const kind = arenaKindOf(site.type);
    if (!kind || !this.kit) return null;
    const old = this.arenas.get(site.key);
    if (old) this.drop(old);
    const a = this.make(kind, site);
    if (!a) return null;
    leakWatch.track(a, `arenas.${kind}`);
    let done = false;
    try {
      this.ctx.engine.scene.add(a.root);
      yield* (a as unknown as { build(): Generator<void, void, void> }).build();
      this.arenas.set(site.key, a);
      if (this.flat) a.setHidden(true);
      this.stats.built++;
      done = true;
      return {
        root: a.root,
        aimY: () => a.ay + 10,
        setHidden: (on: boolean) => a.setHidden(on || this.flat),
        dispose: () => this.drop(a),
      };
    } finally {
      if (!done) {
        try {
          a.dispose();
          leakWatch.released(a);
        } catch (err) {
          reportError('[arenas] abandoned build dispose failed', err);
        }
      }
    }
  }

  private make(kind: ArenaKind, site: StructureSite): Arena | null {
    if (kind === 'stadium') return new Stadium(this, site);
    if (kind === 'track') return new Track(this, site);
    return new Derby(this, site);
  }

  private drop(a: Arena): void {
    if (this.arenas.get(a.key) === a) this.arenas.delete(a.key);
    try {
      a.dispose();
    } catch (err) {
      reportError('[arenas] dispose failed', err);
    }
    leakWatch.released(a);
  }

  // ─────────────────────────────── host ───────────────────────────────
  takeRagdoll(): boolean {
    const cap = this.ctx.quality.level === 'low' ? ARENAS.ragCapLow : ARENAS.ragCap;
    if (this.rags.length >= cap) this.pruneRags();
    return this.rags.length < cap && !!this.ctx.ragdolls;
  }

  noteRagdoll(id: number): void {
    this.rags.push(id);
  }

  private pruneRags(): void {
    const R = this.ctx.ragdolls;
    if (!R) {
      this.rags.length = 0;
      return;
    }
    let w = 0;
    for (let i = 0; i < this.rags.length; i++) if (R.alive(this.rags[i])) this.rags[w++] = this.rags[i];
    this.rags.length = w;
  }

  moment(text: string, slow: number, at: THREE.Vector3): void {
    const cam = this.ctx.engine.camera.position;
    if (cam.distanceTo(at) > 520) return;
    this.ctx.events.emit('toast', { text, ms: 2200 });
    if (slow > 0 && slow < 1 && this.slowT <= 0) {
      this.ctx.game.holdTimeScale('arenas', slow);
      this.slowT = 1.3;
    }
  }

  // ─────────────────────────────── events ───────────────────────────────
  private onHit(pos: THREE.Vector3, radius: number, impulse: number, kind: string, source?: string): void {
    if (!pos || !this.arenas.size) return;
    if (source === 'arenas.scoreboard' && kind !== 'explosion') return;
    this.stats.hits++;
    for (const a of this.arenas.values()) {
      try {
        a.onHit(pos, radius, impulse, kind);
      } catch (err) {
        reportError('[arenas] hit failed', err);
      }
    }
  }

  private onRestore(o?: { near?: THREE.Vector3; radius?: number }): void {
    for (const a of this.arenas.values()) {
      if (o?.near) {
        const d = o.near.distanceTo(a.root.position);
        if (d > (o.radius ?? 0) + 600) continue;
      }
      try {
        a.restore();
      } catch (err) {
        reportError('[arenas] restore failed', err);
      }
    }
  }

  // ─────────────────────────────── API ───────────────────────────────
  live(): { arena: Arena; dist: number }[] {
    const out: { arena: Arena; dist: number }[] = [];
    for (const a of this.arenas.values()) {
      const dx = a.root.position.x - this.focus.x, dz = a.root.position.z - this.focus.z;
      out.push({ arena: a, dist: Math.sqrt(dx * dx + dz * dz) });
    }
    return out.sort((x, y) => x.dist - y.dist);
  }

  reset(): number {
    let n = 0;
    for (const a of this.arenas.values()) {
      try {
        this.ctx.damage?.restoreAll({ near: a.root.position.clone(), radius: 700 });
      } catch {
        /* D01 off */
      }
      a.restore();
      n++;
    }
    return n;
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const rdt = Math.max(1e-3, ctx.engine.realDt);
    if (this.havePrev && dt > 0) {
      this.focusVel.subVectors(f, this.prevFocus).divideScalar(Math.max(1e-3, dt));
      if (this.focusVel.lengthSq() > 600 * 600) this.focusVel.set(0, 0, 0);
    } else this.focusVel.set(0, 0, 0);
    this.prevFocus.copy(f);
    this.havePrev = true;
    this.focus.copy(f);
    // flat worlds: everything hides (G07)
    const flat = earthHidden(ctx);
    if (flat !== this.flat) {
      this.flat = flat;
      for (const a of this.arenas.values()) a.setHidden(flat);
    }
    if (this.slowT > 0) {
      this.slowT -= rdt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('arenas', null);
    }
    this.ragT -= dt;
    if (this.ragT <= 0) {
      this.ragT = 0.5;
      this.pruneRags();
    }
    let bedDist = Infinity, panic = 0, cheer = 0;
    const cam = ctx.engine.camera.position;
    const eng = this.engineNear;
    eng.d = Infinity;
    for (const a of this.arenas.values()) {
      try {
        a.update(dt);
        if (a.engine) {
          a.engine(cam, this.engineTmp);
          if (this.engineTmp.d < eng.d) {
            eng.d = this.engineTmp.d;
            eng.v = this.engineTmp.v;
            eng.closing = this.engineTmp.closing;
          }
        }
      } catch (err) {
        reportError(`[arenas] ${a.key} update failed`, err);
      }
      if (a.kind === 'stadium') {
        const s = a as Stadium;
        const d = s.root.position.distanceTo(f);
        if (d < bedDist) {
          bedDist = d;
          panic = s.panicLevel;
          cheer = s.cheerLevel;
        }
      }
    }
    if (!this.flat) {
      this.sound?.updateBed(bedDist, panic, cheer);
      this.sound?.updateEngine(eng.d, eng.v, eng.closing, 0);
    }
    this.stats.live = this.arenas.size;
    this.stats.ragdolls = this.rags.length;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    for (const a of Array.from(this.arenas.values())) this.drop(a);
    this.ctx.game.holdTimeScale('arenas', null);
    this.sound?.dispose();
    for (const o of this.warmObjs) o.removeFromParent();
    // the warm-up materials stay referenced until here (their programs must outlive the arenas)
    this.warm.length = 0;
    if (this.kit) {
      for (const g of [this.kit.stand, this.kit.head, this.kit.ball, this.kit.goal, this.kit.box, this.kit.board, this.kit.tyres, ...this.kit.mast]) g.dispose();
    }
  }
}
