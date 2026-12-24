import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { FeatureSave } from '../../core/Save';
import { len2 } from '../../core/math';
import { C2 } from './config';
import { Stampede } from './stampede';
import type { PeopleApi, PeopleStats } from './types';

/** A bowl that can do the wave: LOCAL centre, angular span of its crowd seen from the centre, laps or passes. */
interface Bowl {
  x: number;
  z: number;
  y: number;
  /** Concert floor seen from the stage: mid angle + half span (passes sweep it); round stands: span π (laps). */
  mid: number;
  half: number;
  round: boolean;
  /** Flyover reach (m). */
  reach: number;
}

/**
 * C04 · Crowds 2.0, the feature side: the people density (saved, god menu + `people density`), the triggers of the
 * crowd's reactions (filming big moments, the concert cheering, onlookers gathering round wrecks), the wave (concert
 * floor passes, stadium-area laps, S06 stadiums) on low flyovers, `people` commands and stats. The crowd itself lives
 * in src/npc (NpcSystem: panic ring wave + contagion + film / gather, CrowdManager: LOD3 sticks, block buffers, GPU
 * flee / film / cheer / wave).
 */
export class PeopleSystem implements FeatureSystem, PeopleApi {
  readonly name = 'crowds2';
  private save: FeatureSave<{ density: number }> | null = null;
  private applied = false;
  private st: PeopleStats = { static: 0, dynamic: 0, fleeing: 0, filming: 0, cheering: 0, gathering: 0, sites: 0 };
  private tmpO = new THREE.Vector3();
  private tmpD = new THREE.Vector3();
  private tmpP = new THREE.Vector3();
  private offs: (() => void)[] = [];
  private stamp: Stampede | null = null;
  // the wave
  private passes = 0;
  private passEnd = 0;
  private passDir = 1;
  private bowl: Bowl | null = null;
  private waveCd = 0;
  private flyT = 0;
  private arenaCd = new Map<string, number>();
  private clock = 0;
  private bowlBuf: Bowl[] = [];
  private cheerEv = { position: new THREE.Vector3(), count: 0, seconds: 0 };
  lastWave = '';

  constructor(private ctx: GameContext) {}

  init(): void {
    this.save = this.ctx.save.feature('crowds2', { density: 1 });
    this.apply();
    const ev = this.ctx.events;
    const npcs = () => this.ctx.npcs;
    this.stamp = new Stampede(this.ctx);
    this.offs.push(
      ev.on('crowds2.stampede', (e) => this.stamp?.add(e.x, e.z, e.dx, e.dz, e.len, e.delay, e.width)),
      ev.on('carReset', (e) => void (e.keepScene || this.stamp?.clear())),
      ev.on('explosion', (e) => this.onBoom(e.position, e.radius)),
      ev.on('planeExplosion', (e) => {
        if (!e.replay && e.kind !== 'secondary') this.onBoom(e.position, Math.max(C2.film.minRadius, e.radius));
      }),
      ev.on('planeImpact', (e) => {
        if (e.replay || e.outcome === 'landing') return;
        const r = Math.min(40, Math.max(10, 8 + Math.sqrt(Math.max(0, e.energy)) / 800));
        npcs()?.film?.(e.position, true);
        npcs()?.noteWreck?.(e.position.x, e.position.y, e.position.z, r);
      }),
      ev.on('orbBlast', (e) => this.onBoom(e.position, Math.max(40, e.radius))),
      ev.on('heroAction', (e) => {
        // the hero's transformation / the Sky Orb gathering: everyone around films the glowing figure
        if (e.kind === 'formStart' || e.kind === 'orb') npcs()?.film?.(e.position, true, 15, 400, C2.film.share);
      }),
      ev.on('collapse.boom', (e) => {
        npcs()?.film?.(e.position);
        npcs()?.noteWreck?.(e.position.x, e.position.y, e.position.z, 25);
      }),
      ev.on('citydamage.collapse', (e) => npcs()?.noteWreck?.(e.position.x, e.position.y, e.position.z, Math.min(40, 10 + e.height * 0.3))),
      ev.on('originShift', (e) => {
        this.stamp?.shift(e.delta.x, e.delta.z);
        if (!this.bowl) return;
        this.bowl.x -= e.delta.x;
        this.bowl.z -= e.delta.z;
      }),
    );
  }

  /** The saved density reaches the NPC system once it exists (init order between systems and features). */
  private apply(): void {
    if (this.applied || !this.ctx.npcs?.setDensity || !this.save) return;
    this.applied = true;
    const d = this.save.data.density;
    if (Number.isFinite(d) && d !== 1) this.ctx.npcs.setDensity(d);
  }

  /** Any explosion: big ones are filmed from afar, the concert cheers far ones, onlookers gather round it later. */
  private onBoom(pos: THREE.Vector3, r: number): void {
    const n = this.ctx.npcs;
    if (!n || !(r > 0)) return;
    if (r >= C2.film.minRadius) n.film?.(pos);
    if (r >= 6) n.cheerAway?.(pos);
    if (r >= C2.gather.minRadius) {
      const gy = this.ctx.world.groundHeightAt(pos.x, pos.z);
      if (!Number.isFinite(gy) || pos.y - gy < 25) n.noteWreck?.(pos.x, pos.y, pos.z, r);
    }
  }

  update(dt: number): void {
    if (!this.applied) this.apply();
    this.clock += dt;
    this.stamp?.update(dt);
    this.waveCd -= dt;
    // the wave: passes chain one after another (alternating sweep direction on a concert floor)
    if (this.passes > 0 && this.clock >= this.passEnd) this.nextPass();
    this.flyT -= dt;
    if (this.flyT <= 0) {
      this.flyT = 0.5;
      this.flyovers();
    }
  }

  uiUpdate(): void {
    if (!this.applied) this.apply();
  }

  // ───────────── the wave ─────────────
  /** The concert floor as a bowl (seen from its stage), or null. */
  private concertBowl(): Bowl | null {
    const cc = this.ctx.world.data?.concert;
    if (!cc) return null;
    const f = cc.floor;
    const fx = (f.minX + f.maxX) / 2, fz = (f.minZ + f.maxZ) / 2;
    const sx = cc.stage.x, sz = cc.stage.z;
    const mid = Math.atan2(fx - sx, fz - sz);
    let half = 0.2;
    for (const [x, z] of [[f.minX, f.minZ], [f.maxX, f.minZ], [f.maxX, f.maxZ], [f.minX, f.maxZ]]) {
      let a = Math.atan2(x - sx, z - sz) - mid;
      a = Math.atan2(Math.sin(a), Math.cos(a));
      half = Math.max(half, Math.abs(a));
    }
    return { x: sx, z: sz, y: f.y, mid, half: Math.min(1.5, half), round: false, reach: Math.max(f.maxX - f.minX, f.maxZ - f.minZ) / 2 + 220 };
  }

  /** Start the wave on the nearest bowl (concert floor / stadium areas) and S06 stadiums nearby. Returns a report. */
  wave(near?: THREE.Vector3): string {
    const at = near ?? this.ctx.engine.camera.position;
    let best: Bowl | null = null;
    let bd = Infinity;
    for (const b of this.allBowls()) {
      const d = len2(b.x - at.x, b.z - at.z);
      if (d < bd) {
        bd = d;
        best = b;
      }
    }
    let rep = '';
    if (best && bd < 3000) {
      this.bowl = best;
      this.passes = best.round ? 1 : 5;
      this.passDir = Math.random() < 0.5 ? 1 : -1;
      this.passEnd = this.clock;
      this.nextPass();
      rep = best.round ? 'the stands do the wave (2 laps)' : 'the concert crowd does the wave (5 passes)';
    }
    const arenas = this.arenaWaves(at, 2500, true);
    if (arenas) rep += (rep ? ' · ' : '') + `${arenas} stadium${arenas > 1 ? 's' : ''} start the wave`;
    this.lastWave = rep;
    this.waveCd = 25;
    return rep;
  }

  private nextPass(): void {
    const b = this.bowl;
    const crowd = this.ctx.npcs?.crowds;
    if (!b || !crowd || this.passes <= 0) {
      this.passes = 0;
      return;
    }
    this.passes--;
    const W = 0.55;
    const ce = this.cheerEv;
    ce.position.set(b.x, b.y, b.z);
    ce.count = 400;
    ce.seconds = b.round ? 9 : 4;
    this.ctx.events.emit('crowds2.cheer', ce);
    if (b.round) {
      const omega = 0.75 * this.passDir;
      const dur = ((Math.PI * 2) / Math.abs(omega)) * 2 + 1;
      crowd.startWave(b.x, b.z, omega, dur, Math.random() * Math.PI * 2, W);
      this.passEnd = this.clock + dur;
    } else {
      const span = 2 * b.half + 2 * W;
      const dur = 3.6;
      const omega = (span / dur) * this.passDir;
      crowd.startWave(b.x, b.z, omega, dur + 1.2, b.mid - (b.half + W) * this.passDir, W * 0.8);
      this.passEnd = this.clock + dur + 0.4;
      this.passDir = -this.passDir;
    }
  }

  /** S06 stadiums near a LOCAL point start their own wave (cooldown per arena). */
  private arenaWaves(at: THREE.Vector3, reach: number, force: boolean): number {
    const ar = this.ctx.features.arenas;
    if (!ar?.live) return 0;
    let n = 0;
    for (const { arena } of ar.live()) {
      const w = arena as unknown as { startWave?(): void; key: string; kind: string; root: THREE.Object3D };
      if (w.kind !== 'stadium' || typeof w.startWave !== 'function') continue;
      const p = w.root.position;
      if (len2(p.x - at.x, p.z - at.z) > reach) continue;
      if (!force && (this.arenaCd.get(w.key) ?? -1e9) > this.clock) continue;
      this.arenaCd.set(w.key, this.clock + 30);
      w.startWave();
      n++;
    }
    return n;
  }

  /** A plane below 300 m (yours or the sky traffic) or the hero hovering over a bowl / stadium → the wave. */
  private flyovers(): void {
    if (this.waveCd > 0 && this.passes > 0) return;
    const pts = this.flyPoints();
    if (!pts) return;
    const list = this.allBowls();
    for (let i = 0; i < pts.length; i += 3) {
      const x = pts[i], y = pts[i + 1], z = pts[i + 2];
      if (this.waveCd <= 0)
        for (const b of list) {
          if (len2(b.x - x, b.z - z) > b.reach || y - b.y > 300 || y - b.y < 6) continue;
          this.tmpP.set(x, y, z);
          this.wave(this.tmpP);
          return;
        }
      // S06 stadiums: their crowd does its own wave
      this.tmpP.set(x, y, z);
      const ar = this.ctx.features.arenas;
      if (ar?.live && y - (this.ctx.world.groundHeightAt(x, z) || 0) < 300) this.arenaWaves(this.tmpP, 260, false);
    }
  }

  private flyBuf: number[] = [];
  /** LOCAL points (x, y, z triples) of what flies: what you control when airborne (plane / jet / hero), sky planes. */
  private flyPoints(): number[] | null {
    const b = this.flyBuf;
    b.length = 0;
    const act = this.ctx.control?.active;
    const f = act?.focus;
    if (f && act && act.mode !== 'car') {
      const gy = this.ctx.world.groundHeightAt(f.x, f.z);
      if (Number.isFinite(gy) && f.y - gy > 6) b.push(f.x, f.y, f.z);
    }
    const sky = this.ctx.missiles?.sky;
    if (sky) {
      const o = this.ctx.origin.offset;
      const cx = this.ctx.engine.camera.position.x, cz = this.ctx.engine.camera.position.z;
      for (const p of sky) {
        if (p.alt > 450) continue;
        const x = p.ax - o.x, z = p.az - o.z;
        if (len2(x - cx, z - cz) > 3000) continue;
        b.push(x, p.alt, z);
        if (b.length > 30) break;
      }
    }
    return b.length ? b : null;
  }

  /** The concert floor + every stadium crowd area (addCrowdArea 'stadium') as bowls (fresh objects: called ≤ 2 Hz). */
  private allBowls(): Bowl[] {
    const out = this.bowlBuf;
    out.length = 0;
    const cb = this.concertBowl();
    if (cb) out.push(cb);
    const areas = this.ctx.npcs?.crowds?.areas;
    if (areas)
      for (const a of areas) if (a.kind === 'stadium') out.push({ x: a.cx, y: a.y, z: a.cz, mid: 0, half: Math.PI, round: true, reach: a.reach + len2(a.x - a.cx, a.z - a.cz) + 200 });
    return out;
  }

  // ───────────── API ─────────────
  get density(): number {
    return this.ctx.npcs?.userDensity ?? 1;
  }

  setDensity(v: number): number {
    const d = this.ctx.npcs?.setDensity?.(Math.max(C2.densityMin, Math.min(C2.densityMax, v))) ?? 1;
    this.save?.update((s) => {
      s.density = d;
    });
    return d;
  }

  /** Props shoved by stampedes so far. */
  get shoved(): number {
    return this.stamp?.pushed ?? 0;
  }

  stats(): PeopleStats {
    this.ctx.npcs?.peopleStats?.(this.st);
    return this.st;
  }

  panic(at: THREE.Vector3, radius = 12): void {
    this.ctx.npcs?.scare?.(at, radius);
  }

  /** The point under the crosshair (camera ray vs the physics world, else the ground 80 m ahead). LOCAL. */
  crosshair(out: THREE.Vector3): THREE.Vector3 {
    const cam = this.ctx.engine.camera;
    cam.getWorldPosition(this.tmpO);
    cam.getWorldDirection(this.tmpD);
    const hit = this.ctx.physics.raycast(this.tmpO, this.tmpD, 1500);
    if (hit) return out.copy(this.tmpO).addScaledVector(this.tmpD, hit.toi);
    out.copy(this.tmpO).addScaledVector(this.tmpD, 80);
    const gy = this.ctx.world.groundHeightAt(out.x, out.z);
    if (Number.isFinite(gy)) out.y = gy;
    return out;
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.applied = false;
  }
}
