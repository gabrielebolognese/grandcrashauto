/**
 * S08 slice C · DamSystem: finds the dams around you (pure gen, one lake cell per sliced step), builds the ones within
 * `buildR` (Dam: blocks + colliders + D03), runs crack → water-pressure unzip → breach, the lake drawdown (env water
 * dip on the active lake + the terrain's lake polygon + the reservoir plane) and ONE flood (Flood) at a time.
 * Restore: D01 restore / `dams reset` / unload; the lake refills over `refillS`.
 */
import * as THREE from 'three';
import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import { playerPose } from '../../game/coreCommands';
import { lakeAtCell, type Lake } from '../../terrain/gen/height';
import { warmMaterials } from '../../core/warm';
import { earthHidden } from '../../world/flat';
import { len2 } from '../../core/math';
import { DAMS } from './config';
import { Dam, damBlockGeometry, R_LOW, R_UP, type DamKit } from './Dam';
import { DAM_GEN, damOfLakeSteps, floodPathSteps, newFloodPath, type DamSite, type FloodPath } from './gen';
import { Flood } from './Flood';
import { patchChainMaterial } from '../chain/farMaterial';
import { damMaterial } from './woundMaterial';
import { STAGES } from './Wounds';
import type { BlastHandle, BlastOpts } from '../../fx/blast/types';

declare module '../../core/events' {
  interface GameEvents {
    /** S08: a dam cracked (first column open) / breached (the flood starts). LOCAL position of the breach. */
    'dams.crack': { id: string; position: THREE.Vector3 };
    'dams.breach': { id: string; position: THREE.Vector3; height: number };
    /** FR-0020: a dam that still stands went up to damage stage 1..4 (scorched, cracks, chunks falling, leaking). */
    'dams.damage': { id: string; name: string; position: THREE.Vector3; stage: number; label: string; hits: number };
  }
}

const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _UP = new THREE.Vector3(0, 1, 0);
/** S08-b far LOD: dams drawn as silhouettes (one instance per column) */
const FAR_DAMS = 16;
const FAR_CAP = FAR_DAMS * 32;

export class DamSystem implements FeatureSystem {
  readonly name = 'dams';
  /** every dam found so far (lake key → site), nearest-first lists are computed on demand */
  readonly known = new Map<number, DamSite>();
  readonly built = new Map<number, Dam>();
  flood: Flood | null = null;
  /** the dam whose water is in the flood (drain owner) */
  floodDam: Dam | null = null;
  kit: DamKit | null = null;
  private scanI = 0;
  private scanCx = NaN;
  private scanCz = NaN;
  private scanList: [number, number][] = [];
  private pathJob: Generator<void, FloodPath, void> | null = null;
  private siteJob: Generator<void, DamSite | null, void> | null = null;
  private pathDam: Dam | null = null;
  /** T3's lake polygons per lake key (found every 2 s while drained) */
  private lakeMeshes = new Map<number, { t: number; meshes: THREE.Mesh[] }>();
  /** a dam to break as soon as it is built (`dam break` on a far dam teleports first) */
  pendingBreak: number | null = null;
  private pendingBreakT = 0;
  private hidden = false;
  /** S08-b: far LOD (every known dam that is not built, within farR): ONE InstancedMesh of full-height columns */
  private far: THREE.InstancedMesh | null = null;
  private farGeo: THREE.BufferGeometry | null = null;
  private farT = 0;
  private farDirty = true;
  private farList: DamSite[] = [];
  stats = { known: 0, built: 0, cracks: 0, breaches: 0, scanned: 0, far: 0 };

  constructor(private ctx: GameContext) {}

  init(): void {
    const kit: DamKit = {
      lower: damBlockGeometry(R_LOW, 0.66, 0.9, false),
      upper: damBlockGeometry(R_UP, 0.9, 0.97, true, 1),
      mat: damMaterial().mat, // warm-up + far silhouettes; every built dam has its own with the same program (FR-0020)
      water: new THREE.MeshStandardMaterial({ color: 0x1f5f6e, roughness: 0.08, metalness: 0.15, side: THREE.DoubleSide }),
    };
    // seen from 6 km: W04 far squash + haze (the ground far plane is only ~2–4 km)
    patchChainMaterial(kit.water, 's08-res');
    this.kit = kit;
    this.flood = new Flood(this.ctx);
    // far LOD: the same concrete (warmed instanced + colour program), one column = one full-height prism
    this.farGeo = damBlockGeometry(DAM_GEN.TOP, 0.68, 0.96, true);
    const far = new THREE.InstancedMesh(this.farGeo, kit.mat, FAR_CAP);
    far.name = 'dams.far';
    far.userData.owner = 'dams';
    far.userData.noOriginShift = true; // instances are rewritten after a shift
    far.frustumCulled = false;
    far.count = 0;
    far.visible = false;
    _c.setRGB(1, 1, 1);
    for (let i = 0; i < FAR_CAP; i++) far.setColorAt(i, _c);
    this.ctx.engine.scene.add(far);
    this.far = far;
    try {
      warmMaterials(this.ctx, [
        { material: kit.mat, instanced: 'color', shadow: true, geometry: kit.lower },
        { material: kit.water },
        { material: this.flood.material, geometry: this.flood.mesh.geometry },
      ]);
    } catch {
      /* warm-up is best effort */
    }
    // FR-0020: every hit that reached something may have reached a wall
    this.ctx.events.on('damage.hit', (e) => {
      if (!e.reached || !this.built.size) return;
      for (const d of this.built.values()) if (d.state === 'standing') this.wounded(d, d.wounds.hit(e.input));
    });
    this.ctx.damage?.onRestore((o) => {
      for (const d of this.built.values()) {
        if (d.state !== 'standing' || !d.wounds.stage) continue; // a broken one: D03 restores it (onDamEvent)
        const a = d.toeLocal(d.kMax, _p);
        if (!o?.near || a.distanceTo(o.near) <= (o.radius ?? Infinity)) d.wounds.clear();
      }
    });
    this.ctx.events.on('filming.reset', () => {
      this.shells.length = 0;
      this.setStrength(1);
    });
    this.ctx.events.on('originShift', () => {
      this.flood?.onOriginShift();
      this.farDirty = true;
    });
  }

  /** Focus (ABSOLUTE): the player. */
  focus(): { ax: number; az: number } {
    const p = playerPose(this.ctx).position;
    const o = this.ctx.origin.offset;
    this.foc.ax = p.x + o.x;
    this.foc.az = p.z + o.z;
    return this.foc;
  }
  private readonly foc = { ax: 0, az: 0 };
  private markT = 0;

  /** Known dams, nearest first (ABSOLUTE distance from the focus). */
  list(max = 12): { site: DamSite; d: number; dam: Dam | null }[] {
    const { ax, az } = this.focus();
    const out: { site: DamSite; d: number; dam: Dam | null }[] = [];
    for (const s of this.known.values()) out.push({ site: s, d: len2(s.ax - ax, s.az - az), dam: this.built.get(s.lakeKey) ?? null });
    out.sort((a, b) => a.d - b.d);
    return out.slice(0, max);
  }

  stateOf(d: Dam | null): string {
    if (!d) return 'standing (far)';
    if (d.state === 'breached') return this.flood?.active && this.floodDam === d ? `BREACHED · flood ${Math.round(this.flood.front)} m down the valley, ${Math.round(this.flood.height)} m high` : 'breached';
    if (d.state === 'cracked') return `cracked (${d.openCount} column${d.openCount > 1 ? 's' : ''} open)`;
    const w = d.wounds;
    return w.stage ? `standing · damage ${w.stage} of 4: ${STAGES[w.stage]} (${w.hits} hit${w.hits > 1 ? 's' : ''}, worst block ${Math.round(w.worst * 100)} %)` : 'standing';
  }

  // ─────────────────────────────── scan + build ───────────────────────────────
  private scanStep(budgetMs: number): void {
    const t0 = performance.now();
    const { ax, az } = this.foc;
    const cell = CONFIG.terrain.lake.cell;
    if (!(len2(ax - this.scanCx, az - this.scanCz) < 1500)) {
      // re-centre: cells by distance
      this.scanCx = ax;
      this.scanCz = az;
      const R = Math.ceil(DAMS.scanR / cell);
      const ci = Math.floor(ax / cell), cj = Math.floor(az / cell);
      const L: [number, number, number][] = [];
      for (let j = -R; j <= R; j++) for (let i = -R; i <= R; i++) L.push([ci + i, cj + j, i * i + j * j]);
      L.sort((a, b) => a[2] - b[2]);
      this.scanList = L.map((e) => [e[0], e[1]]);
      this.scanI = 0;
    }
    const seed = CONFIG.game.seed;
    while (performance.now() - t0 < budgetMs) {
      if (this.siteJob) {
        const r = this.siteJob.next();
        if (!r.done) continue;
        this.siteJob = null;
        this.stats.scanned++;
        if (r.value) this.known.set(r.value.lakeKey, r.value);
        continue;
      }
      if (this.scanI >= this.scanList.length) break;
      const [i, j] = this.scanList[this.scanI++];
      let L: Lake | null = null;
      try {
        L = lakeAtCell(seed, i, j);
      } catch {
        L = null;
      }
      if (!L || this.known.has(L.key)) continue;
      this.siteJob = damOfLakeSteps(L, seed);
    }
    this.stats.known = this.known.size;
  }

  private plan(): void {
    if (!this.kit) return;
    const { ax, az } = this.foc;
    for (const [key, d] of this.built) {
      const s = d.site;
      if (len2(s.ax - ax, s.az - az) > DAMS.dropR) this.unbuild(key, d);
    }
    let made = 0;
    for (const s of this.known.values()) {
      if (made >= 1 || this.built.has(s.lakeKey)) continue;
      if (len2(s.ax - ax, s.az - az) > DAMS.buildR) continue;
      try {
        const d = new Dam(this.ctx, s, this.kit, (dam, what, segs) => this.onDamEvent(dam, what, segs));
        this.built.set(s.lakeKey, d);
        made++;
      } catch (err) {
        console.warn('[dams] build failed', err);
      }
    }
    this.stats.built = this.built.size;
  }

  /**
   * S08-b far LOD (> buildR, up to farR): the nearest FAR_DAMS known dams that are not built, each column one
   * full-height trapezoid prism at its rest pose (LOCAL; rewritten after origin shifts, re-picked every farEvery s).
   */
  private updateFar(dt: number): void {
    const far = this.far;
    if (!far) return;
    this.farT -= dt;
    if (this.farT > 0 && !this.farDirty) return;
    this.farT = 1.5;
    this.farDirty = false;
    const { ax, az } = this.foc;
    const R = DAMS.farR;
    const L = this.farList;
    L.length = 0;
    for (const s of this.known.values()) {
      if (this.built.has(s.lakeKey)) continue;
      const d = len2(s.ax - ax, s.az - az);
      if (d > R) continue;
      L.push(s);
    }
    L.sort((a, b) => len2(a.ax - ax, a.az - az) - len2(b.ax - ax, b.az - az));
    const o = this.ctx.origin.offset;
    let n = 0;
    for (let q = 0; q < L.length && q < FAR_DAMS; q++) {
      const s = L[q];
      const cols = s.cols;
      if (n + cols > FAR_CAP) break;
      const px = s.dz, pz = -s.dx;
      const colW = (s.rArc * 2 * s.half) / cols;
      for (let k = 0; k < cols; k++) {
        const th = -s.half + ((k + 0.5) / cols) * 2 * s.half;
        const cs = Math.cos(th), sn = Math.sin(th);
        const qx = s.ox + s.rArc * (-s.dx * cs + px * sn);
        const qz = s.oz + s.rArc * (-s.dz * cs + pz * sn);
        const rx = (s.ox - qx) / s.rArc, rz = (s.oz - qz) / s.rArc;
        const H = s.crest - s.base[k];
        const T = s.thick[k];
        if (H <= 0.5) continue;
        _q.setFromAxisAngle(_UP, Math.atan2(rx, rz));
        _p.set(qx + rx * T * 0.5 - o.x, s.base[k] + H / 2, qz + rz * T * 0.5 - o.z);
        _m.compose(_p, _q, _s.set(colW * 1.004, H, T));
        far.setMatrixAt(n++, _m);
      }
    }
    far.count = n;
    far.visible = n > 0;
    if (n) far.instanceMatrix.needsUpdate = true;
    this.stats.far = Math.min(L.length, FAR_DAMS);
  }

  private unbuild(key: number, d: Dam): void {
    if (this.floodDam === d) {
      this.flood?.stop();
      this.floodDam = null;
    }
    if (this.pathDam === d) {
      this.pathJob = null;
      this.pathDam = null;
    }
    this.clearDip(d);
    this.setLakeMeshDrop(d.site.lake, 0);
    d.dispose();
    this.built.delete(key);
  }

  // ─────────────────────────────── breaks ───────────────────────────────
  private onDamEvent(d: Dam, what: 'fall' | 'restore', _segs?: number[]): void {
    if (what === 'restore') {
      d.wounds.clear();
      d.state = 'standing';
      d.open.fill(0);
      d.openCount = 0;
      d.pendingT = -1;
      d.refilling = true;
      if (this.floodDam === d) {
        this.flood?.stop();
        this.floodDam = null;
      }
      if (this.pathDam === d) {
        this.pathJob = null;
        this.pathDam = null;
      }
    }
  }

  // ─────────────────────────────── FR-0020 · damage before the break ───────────────────────────────
  private wounded(d: Dam, stage: number): void {
    if (!stage) return;
    const w = d.wounds;
    w.face(w.lastX, w.lastY, _p, _v);
    this.ctx.events.emit('dams.damage', { id: d.site.id, name: d.site.name, position: _p.clone(), stage, label: STAGES[stage], hits: w.hits });
    if (stage === 4) this.ctx.events.emit('toast', { text: `💧 ${d.site.name} is leaking: it won't take much more`, ms: 2400 });
  }

  /** `dam hit N`: shells still on their way (game seconds left). */
  private shells: { d: Dam; t: number; dp: number; r: number; N: number }[] = [];

  shell(d: Dam, N: number, over: number, dp: number, r: number): void {
    for (let i = 0; i < N; i++) this.shells.push({ d, t: 0.3 + (N > 1 ? (over * i) / (N - 1) : 0), dp, r, N });
  }

  private stepShells(dt: number): void {
    for (let i = 0; i < this.shells.length; ) {
      const s = this.shells[i];
      s.t -= dt;
      if (s.t > 0) {
        i++;
        continue;
      }
      this.shells.splice(i, 1);
      if (s.d.disposed) continue;
      const position = s.d.wounds.aimShell(s.N, new THREE.Vector3(), _v);
      const fx = this.ctx.fx as unknown as { blast?: (o: BlastOpts) => BlastHandle };
      if (fx.blast) fx.blast({ position, radius: s.r, fireball: s.r * 0.42, tier: s.r > 18 ? 'huge' : s.r < 10 ? 'small' : 'medium', impulse: 22, dp: s.dp, fires: false, source: 'dams.shell' });
      else this.ctx.damage?.apply({ position, radius: s.r, impulse: 22, damage: s.dp, kind: 'explosion', source: 'dams.shell', legacyEvent: true });
    }
  }

  /** Blocks hold `k` × the normal damage. Standing dams are built again with it (clean). */
  setStrength(k: number): void {
    if (DAMS.strength === k) return;
    DAMS.strength = k;
    for (const [key, d] of [...this.built]) this.unbuild(key, d);
    this.farDirty = true;
  }

  /** Scripted break (`dam break`): a notch in the crest now (water jets), the centre columns give way 1.8 s later. */
  breakDam(d: Dam): string {
    if (!d.h) return 'error: that dam is not breakable (D03 off)';
    const k = d.kMax;
    d.breakSeg(d.n + k, 1);
    d.pendingT = 1.8;
    d.pendingK = k;
    return `💥 ${d.site.name}: the crest is cracking (${Math.round(d.site.height)} m tall, ${Math.round(d.site.width)} m wide) · the centre gives way in 2 s · "watch flood" rides the wave`;
  }

  resetAll(): number {
    let n = 0;
    for (const d of this.built.values()) {
      if (d.state === 'standing' && d.drop <= 0.01 && !d.wounds.hits) continue;
      try {
        d.h?.restore();
      } catch {
        /* D03 */
      }
      // D03 calls onRestore; make sure even without it
      this.onDamEvent(d, 'restore');
      n++;
    }
    this.pendingBreak = null;
    return n;
  }

  private breach(d: Dam): void {
    d.state = 'breached';
    d.breachT = 0;
    this.stats.breaches++;
    const L = d.site.lake;
    d.dropTarget = Math.min(60, L.depth + 5);
    d.drainS = DAMS.drainMinS + (DAMS.drainMaxS - DAMS.drainMinS) * Math.max(0, Math.min(1, (L.R - 110) / 230));
    d.refilling = false;
    const pos = d.toeLocal(d.kMax, new THREE.Vector3());
    this.ctx.events.emit('dams.breach', { id: d.site.id, position: pos, height: d.site.height });
    this.ctx.events.emit('toast', { text: `🌊 ${d.site.name.toUpperCase()} HAS BURST · the valley floods`, ms: 3200 });
    try {
      this.ctx.features.map?.mark({ kind: 'collapse', ax: d.site.tx, az: d.site.tz, radius: d.site.width / 2, label: `🌊 ${d.site.name}` });
    } catch {
      /* map */
    }
    // the slow-mo breath when you can see it
    const cam = this.ctx.engine.camera.position;
    if (cam.distanceTo(pos) < 3500) {
      this.ctx.game.holdTimeScale('dams.breach', 0.3);
      window.setTimeout(() => this.ctx.game.holdTimeScale('dams.breach', null), 1800);
    }
    // the flood path (sliced, a few frames)
    this.pathDam = d;
    this.pathJob = floodPathSteps(d.site, newFloodPath());
  }

  /** Per-dam game-time logic. */
  private stepDam(d: Dam, dt: number): void {
    if (d.pendingT >= 0) {
      d.pendingT -= dt;
      if (d.pendingT < 0) {
        const k = d.pendingK;
        d.breakSeg(k, 1);
        const k2 = k + 1 < d.n ? k + 1 : k - 1;
        d.breakSeg(k2, 1);
      }
    }
    const open = d.poll();
    d.wounds.step(dt, open === 0 && d.state === 'standing');
    if (open > 0 && d.state === 'standing') {
      d.state = 'cracked';
      d.crackT = 0;
      d.pressT = DAMS.pressureS;
      this.stats.cracks++;
      this.ctx.events.emit('dams.crack', { id: d.site.id, position: d.toeLocal(d.kMax, new THREE.Vector3()) });
      this.ctx.events.emit('toast', { text: `💧 ${d.site.name} is cracking…`, ms: 2200 });
    }
    if (d.state === 'standing') {
      this.stepDrain(d, dt);
      return;
    }
    d.crackT += dt;
    // water pressure widens the gap: every open column fails a closed neighbour, until breachCols are open
    d.pressT -= dt;
    if (d.pressT <= 0) {
      d.pressT = DAMS.pressureS;
      if (open < DAMS.breachCols) {
        let added = 0;
        for (let k = 0; k < d.n && added < 2; k++) {
          if (!d.open[k]) continue;
          for (const nk of [k - 1, k + 1]) {
            if (nk < 0 || nk >= d.n || d.open[nk] || added >= 2) continue;
            if (open + added >= DAMS.breachCols) break;
            d.breakSeg(nk, 0.8);
            added++;
          }
        }
      }
    }
    if (d.state === 'cracked' && d.adjacentOpen()) this.breach(d);
    if (d.state === 'breached') d.breachT += dt;
    this.stepDrain(d, dt);
    this.jets(d);
  }

  /** Spray out of the open columns (the jet through the crack, the torrent through the breach). */
  private jets(d: Dam): void {
    const fx = this.ctx.fx;
    if (!fx.spraySheet || d.drop >= d.dropTarget * 0.98 && d.state === 'breached') return;
    const low = this.ctx.quality.level === 'low';
    let n = 0;
    const s = d.site;
    for (let k = 0; k < d.n && n < (low ? 2 : 4); k++) {
      if (!d.open[k]) continue;
      d.toeLocal(k, _p);
      const head = Math.max(0.15, 1 - d.drop / Math.max(1, d.dropTarget || 1));
      _p.y = s.crest - (s.crest - s.base[k]) * (d.state === 'breached' ? 0.75 : 0.25);
      const sp = 22 * head;
      fx.spraySheet(_p, _v.set(s.dx * sp, 4 + 8 * head, s.dz * sp), Math.min(1, 0.5 + head));
      n++;
    }
  }

  /** Lake drawdown while breached, refill after a restore. */
  private stepDrain(d: Dam, dt: number): void {
    if (d.state === 'breached') {
      const p = Math.min(1, d.breachT / d.drainS);
      const e = 1 - (1 - p) * (1 - p);
      d.setDrop(d.dropTarget * e);
      if (this.floodDam === d && this.flood) this.flood.drain = 1 - p;
    } else if (d.refilling) {
      d.setDrop(Math.max(0, d.drop - (Math.max(1, d.dropTarget) / DAMS.refillS) * dt));
      if (d.drop <= 0) {
        d.refilling = false;
        this.clearDip(d);
        this.setLakeMeshDrop(d.site.lake, 0);
        return;
      }
    } else return;
    this.applyDip(d);
    this.setLakeMeshDrop(d.site.lake, d.drop);
  }

  /** The ocean grid's active lake: a dip disc over the whole lake (uniforms only). */
  private applyDip(d: Dam): void {
    const env = this.ctx.env;
    if (!env.setWaterDip) return;
    const L = d.site.lake;
    const o = this.ctx.origin.offset;
    const ext = (L.R + L.W) * 1.15;
    const R = ext * 2.2;
    const q = (ext / R) * (ext / R);
    const edge = (1 - q) * (1 - q);
    const depth = Math.min(60, d.drop / edge);
    if (depth <= 0.01) return;
    d.dipSlot = env.setWaterDip(L.x - o.x, L.z - o.z, R, depth, d.dipSlot >= 0 ? d.dipSlot : undefined);
  }

  private clearDip(d: Dam): void {
    if (d.dipSlot < 0) return;
    try {
      this.ctx.env.setWaterDip?.(0, 0, 0, 0, d.dipSlot);
    } catch {
      /* env */
    }
    d.dipSlot = -1;
  }

  /**
   * The terrain's flat lake polygon (low quality / far / not the ocean grid's active body): moved down with the drop.
   * T3's mesh (src/terrain/Features.ts, name 'terrain.lake', userData.lake): we only move its y while the lake is
   * drained and put it back at the lake level (found by a scene search every 2 s, never per frame).
   */
  private setLakeMeshDrop(L: Lake, drop: number): void {
    const now = performance.now();
    let e = this.lakeMeshes.get(L.key);
    if (!e || now - e.t > 2000) {
      if (!e) this.lakeMeshes.set(L.key, (e = { t: now, meshes: [] }));
      e.t = now;
      const list = e.meshes;
      list.length = 0;
      this.ctx.engine.scene.traverse((o) => {
        if (o.name === 'terrain.lake' && (o.userData.lake as Lake | undefined)?.key === L.key) list.push(o as THREE.Mesh);
      });
    }
    for (const m of e.meshes) if (m.parent) m.position.y = L.level - drop;
    if (drop <= 0) this.lakeMeshes.delete(L.key);
  }

  // ─────────────────────────────── frame ───────────────────────────────
  update(dt: number): void {
    const ctx = this.ctx;
    const hide = earthHidden(ctx);
    if (hide !== this.hidden) {
      this.hidden = hide;
      if (hide) for (const [k, d] of [...this.built]) this.unbuild(k, d);
      if (this.far) this.far.visible = false;
      this.farDirty = true;
    }
    if (hide) return;
    this.focus();
    this.scanStep(1);
    const nb = this.built.size;
    this.plan();
    if (this.built.size !== nb) this.farDirty = true;
    this.updateFar(dt);
    if (this.shells.length) this.stepShells(dt);
    for (const d of this.built.values()) this.stepDam(d, dt);
    // flood path job (≤ 2 ms per frame)
    if (this.pathJob && this.pathDam) {
      const t0 = performance.now();
      let done: FloodPath | null = null;
      try {
        while (performance.now() - t0 < 2) {
          const r = this.pathJob.next();
          if (r.done) {
            done = r.value;
            break;
          }
        }
      } catch (err) {
        console.warn('[dams] flood path failed', err);
        this.pathJob = null;
      }
      if (done && this.flood) {
        const d = this.pathDam;
        this.pathJob = null;
        this.pathDam = null;
        this.floodDam = d;
        this.flood.start(done, d.site.name);
      }
    }
    if (this.flood?.active) {
      this.flood.update(dt, ctx.engine.realDt);
      const f = this.flood;
      this.markT -= ctx.engine.realDt;
      if (f.active && f.path && this.markT <= 0) {
        this.markT = 0.5;
        try {
          const o = ctx.origin.offset;
          const c = f.at(f.front, _p);
          ctx.features.map?.mark({ kind: 'chaos', key: 'dams:flood', ax: c.x + o.x, az: c.z + o.z, radius: Math.max(60, f.widthAt(f.front)), label: `🌊 FLOOD · ${Math.round(f.height)} m`, seconds: 3 });
        } catch {
          /* map */
        }
      }
    }
    // a dam asked to break before it was built (teleport + stream)
    if (this.pendingBreak !== null) {
      const d = this.built.get(this.pendingBreak);
      if (d && d.h) {
        this.pendingBreakT += dt;
        if (this.pendingBreakT > 2.5) {
          this.pendingBreak = null;
          this.pendingBreakT = 0;
          if (d.state === 'standing') this.breakDam(d);
        }
      }
    }
  }

  /** Nearest built dam. */
  nearestBuilt(): Dam | null {
    const { ax, az } = this.focus();
    let best: Dam | null = null;
    let bd = Infinity;
    for (const d of this.built.values()) {
      const dd = len2(d.site.ax - ax, d.site.az - az);
      if (dd < bd) {
        bd = dd;
        best = d;
      }
    }
    return best;
  }

  dispose(): void {
    for (const [k, d] of [...this.built]) this.unbuild(k, d);
    this.flood?.dispose();
    this.flood = null;
    if (this.far) {
      this.far.removeFromParent();
      this.far.dispose();
      this.far = null;
    }
    this.farGeo?.dispose();
    this.farGeo = null;
    if (this.kit) {
      this.kit.lower.dispose();
      this.kit.upper.dispose();
      this.kit.mat.dispose();
      this.kit.water.dispose();
    }
  }
}
