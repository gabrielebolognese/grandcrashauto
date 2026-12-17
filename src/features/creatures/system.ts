import * as THREE from 'three';
import { CONFIG } from '../../config';
import { Rng } from '../../core/rng';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { PlaceDef } from '../../game/registry';
import { CREATURES } from './config';
import { buildSeaWhale, buildSkyWhale, buildStrider } from './geo';
import type { CreatureInfo, CreatureKind, Giant } from './Giant';
import { beamMaterials, creatureMaterial, disposeCreatureMaterials, updateCreatureGlow } from './material';
import { SeaPod } from './SeaPod';
import { SkyWhale, type SkyAssets } from './SkyWhale';
import { Strider, type StriderAssets } from './Strider';
import type { CreaturesApi } from './types';
import { len2 } from '../../core/math';

const _v = new THREE.Vector3();
const _cam = new THREE.Vector3();
const DIRS: Record<string, [number, number]> = { n: [0, -1], s: [0, 1], e: [1, 0], w: [-1, 0], ne: [0.7071, -0.7071], nw: [-0.7071, -0.7071], se: [0.7071, 0.7071], sw: [-0.7071, 0.7071], north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };
const KIND_WORDS: Record<string, CreatureKind> = {
  walker: 'strider', strider: 'strider', striders: 'strider', creature: 'strider', giant: 'strider',
  whale: 'whale', whales: 'whale', pod: 'whale', seawhale: 'whale',
  skywhale: 'skywhale', 'sky-whale': 'skywhale', skywhales: 'skywhale', sky: 'skywhale',
};
const VERBS = new Set(['spawn', 'walk', 'list', 'clear', 'breach', 'beam', 'provoke', 'stagger', 'creatures']);
const km = (m: number) => (m < 950 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

/** C06 · owner of every creature: spawner (deterministic cells, ABSOLUTE), events, commands, places. */
export class CreaturesSystem implements FeatureSystem, CreaturesApi {
  readonly name = 'creatures';
  readonly list_: Giant[] = [];
  private nextId = 1;
  private strider: StriderAssets | null = null;
  private sky: SkyAssets | null = null;
  private seaGeo: THREE.BufferGeometry | null = null;
  private readonly byKey = new Map<string, Giant[]>();
  private readonly seaCells = new Map<string, boolean>();
  private readonly skyCells = new Map<string, boolean>();
  private spawnT = 2;
  private contactT = new Map<number, number>();
  private clock = 0;
  private offs: (() => void)[] = [];
  stats = { tris: { strider: 0, striderLo: 0, sky: 0, skyLo: 0, whale: 0 } };

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const ctx = this.ctx;
    const ev = ctx.events;
    this.offs.push(
      ev.on('originShift', (e) => {
        for (const c of this.list_) c.shift(e.delta.x, e.delta.z);
      }),
      ev.on('planeImpact', (e) => this.onPlaneImpact(e.position, e.velocity, e.energy)),
      ev.on('contact', (e) => {
        const a = e.tag1?.data as { creature?: number } | undefined;
        const b = e.tag2?.data as { creature?: number } | undefined;
        const id = a?.creature ?? b?.creature;
        if (id === undefined) return;
        const other = a?.creature !== undefined ? e.tag2 : e.tag1;
        this.onContact(id, e.force, other?.kind === 'player');
      }),
    );
  }

  /** Geometry + programs, built on first use (a few ms) and warmed. */
  private assets(): void {
    if (this.strider) return;
    const mat = creatureMaterial();
    const sh = buildStrider(0), sl = buildStrider(1);
    const kh = buildSkyWhale(0), kl = buildSkyWhale(1);
    const w = buildSeaWhale();
    this.stats.tris = { strider: Math.round(sh.tris), striderLo: Math.round(sl.tris), sky: Math.round(kh.tris), skyLo: Math.round(kl.tris), whale: Math.round(w.tris) };
    this.strider = { hi: sh.geo, lo: sl.geo, mat };
    this.sky = { hi: kh.geo, lo: kl.geo, mat };
    this.seaGeo = w.geo;
    const bm = beamMaterials();
    warmMaterials(this.ctx, [
      { material: mat, skinned: true, shadow: true, geometry: sh.geo },
      { material: mat, instanced: true, geometry: w.geo },
      { material: bm.outer },
      { material: bm.core },
    ]);
  }

  warmup(): void {
    this.assets();
  }

  // ─────────────────────────────── spawning ───────────────────────────────
  spawn(kind: CreatureKind, x: number, z: number, yaw?: number, gen: string | null = null, seed?: number): CreatureInfo | null {
    this.assets();
    const id = this.nextId++;
    const s = seed ?? id * 7919;
    let c: Giant;
    if (kind === 'strider') c = new Strider(this.ctx, id, this.strider!, x, z, yaw ?? 0, s);
    else if (kind === 'skywhale') c = new SkyWhale(this.ctx, id, this.sky!, x, z, s);
    else {
      const p = this.deepWaterNear(x, z, 4000);
      if (!p) return null;
      c = new SeaPod(this.ctx, id, this.seaGeo!, this.strider!.mat, p.x, p.z, s);
    }
    c.generated = gen;
    this.list_.push(c);
    c.frame(0, this.ctx.engine.camera.position);
    return c.info();
  }

  /** The nearest sea point ≥ 30 m deep within r of a LOCAL point (spiral search), or null. */
  private deepWaterNear(x: number, z: number, r: number): { x: number; z: number } | null {
    const T = this.ctx.terrain;
    const ok = (px: number, pz: number) => {
      const wi = T.waterInfo?.(px, pz);
      return !!wi && wi.kind === 'sea' && wi.depth > 30;
    };
    if (ok(x, z)) return { x, z };
    for (let d = 300; d <= r; d += 300) {
      for (let k = 0; k < 12; k++) {
        const a = (k / 12) * Math.PI * 2;
        const px = x + Math.sin(a) * d, pz = z + Math.cos(a) * d;
        if (ok(px, pz)) return { x: px, z: pz };
      }
    }
    return null;
  }

  private remove(c: Giant): void {
    const i = this.list_.indexOf(c);
    if (i >= 0) this.list_.splice(i, 1);
    c.dispose();
  }

  clear(all = false): number {
    let n = 0;
    for (let i = this.list_.length - 1; i >= 0; i--) {
      const c = this.list_[i];
      if (!all && c.generated) continue;
      this.remove(c);
      n++;
    }
    if (all) this.byKey.clear();
    return n;
  }

  list(): CreatureInfo[] {
    return this.list_.map((c) => c.info());
  }

  private spawnTick(dt: number): void {
    if ((this.spawnT -= dt) > 0) return;
    const SP = CREATURES.spawn;
    this.spawnT = SP.every;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const fx = cam.x + o.x, fz = cam.z + o.z;
    const seed = CONFIG.game.seed;
    // despawn generated ones that fell far behind
    for (const [key, arr] of this.byKey) {
      const lim = key[0] === 's' ? SP.strider.active * 1.3 : key[0] === 'w' ? SP.whale.active * 1.4 : SP.sky.active * 1.3;
      let far = true;
      for (const c of arr) if (c.dist < lim) far = false;
      if (!far) continue;
      for (const c of arr) this.remove(c);
      this.byKey.delete(key);
    }
    // Striders: per 20 km cell (30 %, ≥ 30 km out), ≤ 2 (low: 1) within 15 km
    {
      const S = SP.strider;
      const max = ctx.quality.level === 'low' ? 1 : S.max;
      let have = 0;
      for (const k of this.byKey.keys()) if (k[0] === 's') have++;
      if (have < max) {
        const best = this.striderCellsNear(fx, fz, S.active, seed);
        for (const b of best) {
          if (have >= max) break;
          if (this.byKey.has(b.key)) continue;
          const p = this.dryNear(b.ax - o.x, b.az - o.z);
          if (!p) {
            this.byKey.set(b.key, []);
            continue;
          }
          const info = this.spawn('strider', p.x, p.z, b.yaw, b.key, b.seed);
          const c = info ? this.byId(info.id) : null;
          this.byKey.set(b.key, c ? [c] : []);
          have++;
        }
      }
    }
    // Whales: per 5 km sea cell (25 %, > 2 km offshore)
    {
      const W = SP.whale;
      const cell = W.cell;
      let pods = 0;
      for (const k of this.byKey.keys()) if (k[0] === 'w') pods++;
      const i0 = Math.floor((fx - W.active) / cell), i1 = Math.floor((fx + W.active) / cell);
      const j0 = Math.floor((fz - W.active) / cell), j1 = Math.floor((fz + W.active) / cell);
      for (let i = i0; i <= i1 && pods < W.maxPods; i++) {
        for (let j = j0; j <= j1 && pods < W.maxPods; j++) {
          const key = `w:${i}:${j}`;
          if (this.byKey.has(key)) continue;
          const ax = (i + 0.5) * cell, az = (j + 0.5) * cell;
          if (len2(ax - fx, az - fz) > W.active) continue;
          if (!this.whaleCell(i, j, seed)) continue;
          const info = this.spawn('whale', ax - o.x, az - o.z, 0, key, (i * 73856093) ^ (j * 19349663) ^ seed);
          const c = info ? this.byId(info.id) : null;
          this.byKey.set(key, c ? [c] : []);
          pods++;
        }
      }
    }
    // Sky whales: 1–3 per floating-isle cell (B15 biome)
    {
      const K = SP.sky;
      const cell = K.cell;
      let clusters = 0;
      for (const k of this.byKey.keys()) if (k[0] === 'k') clusters++;
      const i0 = Math.floor((fx - K.active) / cell), i1 = Math.floor((fx + K.active) / cell);
      const j0 = Math.floor((fz - K.active) / cell), j1 = Math.floor((fz + K.active) / cell);
      for (let i = i0; i <= i1 && clusters < K.maxClusters; i++) {
        for (let j = j0; j <= j1 && clusters < K.maxClusters; j++) {
          const key = `k:${i}:${j}`;
          if (this.byKey.has(key)) continue;
          const ax = (i + 0.5) * cell, az = (j + 0.5) * cell;
          if (len2(ax - fx, az - fz) > K.active) continue;
          if (!this.skyCell(i, j, ax - o.x, az - o.z)) continue;
          const r = Rng.from(seed, i, j, 0x5c06);
          const n = r.int(1, ctx.quality.level === 'low' ? 1 : 3);
          const arr: Giant[] = [];
          for (let k = 0; k < n; k++) {
            const info = this.spawn('skywhale', ax - o.x + r.range(-1500, 1500), az - o.z + r.range(-1500, 1500), 0, key, (i * 92821) ^ (j * 68917) ^ (k * 131) ^ seed);
            const c = info ? this.byId(info.id) : null;
            if (c) arr.push(c);
          }
          this.byKey.set(key, arr);
          clusters++;
        }
      }
    }
  }

  /** Strider cells near an ABSOLUTE point (sorted by distance). */
  private striderCellsNear(fx: number, fz: number, radius: number, seed: number): { key: string; ax: number; az: number; yaw: number; d: number; seed: number }[] {
    const S = CREATURES.spawn.strider;
    const cell = S.cell;
    const out: { key: string; ax: number; az: number; yaw: number; d: number; seed: number }[] = [];
    const i0 = Math.floor((fx - radius) / cell), i1 = Math.floor((fx + radius) / cell);
    const j0 = Math.floor((fz - radius) / cell), j1 = Math.floor((fz + radius) / cell);
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        const r = Rng.from(seed, i, j, 0xc06);
        if (!r.chance(S.chance)) continue;
        const ax = (i + 0.5 + r.range(-0.3, 0.3)) * cell;
        const az = (j + 0.5 + r.range(-0.3, 0.3)) * cell;
        if (len2(ax, az) < S.minDist) continue;
        const d = len2(ax - fx, az - fz);
        if (d > radius) continue;
        out.push({ key: `s:${i}:${j}`, ax, az, yaw: r.range(0, Math.PI * 2), d, seed: (i * 7349) ^ (j * 5113) ^ seed });
      }
    }
    out.sort((a, b) => a.d - b.d);
    return out;
  }

  private whaleCell(i: number, j: number, seed: number): boolean {
    const key = `${i}:${j}`;
    const c = this.seaCells.get(key);
    if (c !== undefined) return c;
    const W = CREATURES.spawn.whale;
    const r = Rng.from(seed, i, j, 0x3a1e);
    let ok = r.chance(W.chance);
    if (ok) {
      const o = this.ctx.origin.offset;
      const sd = this.ctx.terrain.seaDistance?.((i + 0.5) * W.cell - o.x, (j + 0.5) * W.cell - o.z);
      ok = !!sd && sd.c < -W.offshore;
    }
    if (this.seaCells.size > 4000) this.seaCells.clear();
    this.seaCells.set(key, ok);
    return ok;
  }

  private skyCell(i: number, j: number, lx: number, lz: number): boolean {
    const key = `${i}:${j}`;
    const c = this.skyCells.get(key);
    if (c !== undefined) return c;
    const reg = this.ctx.terrain.regionAt?.(lx, lz);
    const ok = !!reg && reg.key === 'isles';
    if (this.skyCells.size > 4000) this.skyCells.clear();
    this.skyCells.set(key, ok);
    return ok;
  }

  /** A dry LOCAL point near (x, z) (not in a lake or the sea), or null. */
  private dryNear(x: number, z: number): { x: number; z: number } | null {
    const T = this.ctx.terrain;
    const dry = (px: number, pz: number) => {
      const wi = T.waterInfo?.(px, pz);
      return !wi || wi.depth < 2;
    };
    if (dry(x, z)) return { x, z };
    for (let d = 500; d <= 4000; d += 500) {
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        if (dry(x + Math.sin(a) * d, z + Math.cos(a) * d)) return { x: x + Math.sin(a) * d, z: z + Math.cos(a) * d };
      }
    }
    return null;
  }

  byId(id: number): Giant | null {
    for (const c of this.list_) if (c.id === id) return c;
    return null;
  }

  // ─────────────────────────────── hits ───────────────────────────────
  private onPlaneImpact(p: THREE.Vector3, v: THREE.Vector3, energy: number): void {
    for (const c of this.list_) {
      if (c.dist > 4000 || c.kind === 'whale') continue;
      if (c.surfaceDistance(p) > 35) continue;
      const s = Math.max(40, Math.min(100, 40 + 20 * (Math.log10(Math.max(1, energy)) - 7)));
      _v.copy(p).addScaledVector(v, -1.5);
      c.addStagger(s, p, _v);
    }
  }

  private onContact(id: number, force: number, player: boolean): void {
    const t = this.contactT.get(id) ?? -1;
    if (this.clock - t < 0.3) return;
    this.contactT.set(id, this.clock);
    const c = this.byId(id);
    if (!c) return;
    const s = Math.min(8, force / 4e5);
    if (s < 0.3) return;
    const ph = this.ctx.control.handoff();
    c.addStagger(s, null, player ? _v.copy(ph.position) : null);
  }

  // ─────────────────────────────── loop ───────────────────────────────
  fixedUpdate(dt: number): void {
    for (let i = 0; i < this.list_.length; i++) this.list_[i].step(dt);
  }

  update(dt: number): void {
    this.clock += dt;
    updateCreatureGlow();
    this.spawnTick(dt);
    _cam.copy(this.ctx.engine.camera.position);
    for (let i = 0; i < this.list_.length; i++) this.list_[i].frame(dt, _cam);
  }

  dispose(): void {
    for (const o of this.offs) o();
    this.offs.length = 0;
    for (const c of this.list_) c.dispose();
    this.list_.length = 0;
    this.strider?.hi.dispose();
    this.strider?.lo.dispose();
    this.sky?.hi.dispose();
    this.sky?.lo.dispose();
    this.seaGeo?.dispose();
    this.strider = null;
    this.sky = null;
    this.seaGeo = null;
    disposeCreatureMaterials();
  }

  // ─────────────────────────────── queries ───────────────────────────────
  nearest(kind: CreatureKind | null, from: THREE.Vector3): Giant | null {
    let best: Giant | null = null;
    let bd = Infinity;
    for (const c of this.list_) {
      if (kind && c.kind !== kind) continue;
      const d = c.center.distanceTo(from);
      if (d < bd) {
        bd = d;
        best = c;
      }
    }
    return best;
  }

  /** Aim point (LOCAL) for homing planes / the director. */
  aimOf(c: Giant, out: THREE.Vector3): THREE.Vector3 {
    if (c instanceof Strider) return c.aimPoint(out);
    return out.copy(c.center);
  }

  /** Teleport places: the nearest Strider path, whale waters, sky-whale isles (ABSOLUTE). */
  places(): PlaceDef[] {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const fx = cam.x + o.x, fz = cam.z + o.z;
    const out: PlaceDef[] = [];
    const seed = CONFIG.game.seed;
    const s = this.striderCellsNear(fx, fz, 130000, seed)[0];
    if (s) {
      const dx = fx - s.ax, dz = fz - s.az;
      const l = len2(dx, dz) || 1;
      const x = s.ax + (dx / l) * 2600, z = s.az + (dz / l) * 2600;
      const heading = ((Math.atan2(s.ax - x, -(s.az - z)) * 180) / Math.PI + 360) % 360;
      out.push({ id: 'creatures.strider', name: 'Strider path', icon: '🦕', category: 'wonder', feature: 'creatures', ax: x, az: z, blurb: 'A 300 m walker with a village on its back', arrive: { agl: 220, heading: Math.round(heading) } });
    }
    // whale waters: the nearest whale cell (5 km grid, spiral up to 60 km)
    const W = CREATURES.spawn.whale;
    const ci = Math.floor(fx / W.cell), cj = Math.floor(fz / W.cell);
    let found: [number, number] | null = null;
    for (let r = 0; r <= 12 && !found; r++) {
      for (let i = ci - r; i <= ci + r && !found; i++) {
        for (let j = cj - r; j <= cj + r; j++) {
          if (Math.max(Math.abs(i - ci), Math.abs(j - cj)) !== r) continue;
          if (this.whaleCell(i, j, seed)) {
            found = [i, j];
            break;
          }
        }
      }
    }
    if (found) out.push({ id: 'creatures.whales', name: 'Whale waters', icon: '🐋', category: 'wonder', feature: 'creatures', ax: (found[0] + 0.5) * W.cell, az: (found[1] + 0.5) * W.cell, blurb: 'Pods of 30 m whales that breach', arrive: { agl: 60 } });
    const isles = ctx.terrain.findBiome?.('isles', fx, fz);
    if (isles) out.push({ id: 'creatures.skywhales', name: 'Sky whale isles', icon: '🌌', category: 'wonder', feature: 'creatures', ax: isles.ax, az: isles.az, ring: isles.ring, blurb: '200 m whales gliding between the floating isles', arrive: { agl: 700 } });
    return out;
  }

  // ─────────────────────────────── commands ───────────────────────────────
  claims(args: readonly string[]): boolean {
    const a = (args[0] ?? '').toLowerCase();
    if (VERBS.has(a)) return true;
    if (a === 'topple' || a === 'fell' || a === 'down') {
      const b = (args[1] ?? '').toLowerCase();
      if (KIND_WORDS[b] || /^c\d+$/.test(b)) return true;
      if (!b || DIRS[b]) return this.list_.some((c) => c.kind !== 'whale' && c.dist < 20000);
    }
    return false;
  }

  /** Player position + forward (LOCAL). */
  private player(): { p: THREE.Vector3; yaw: number } {
    const h = this.ctx.control.handoff();
    return { p: h.position.clone(), yaw: h.yaw };
  }

  private pick(word: string | undefined, kinds: CreatureKind[]): Giant | null {
    const w = (word ?? '').toLowerCase();
    const m = /^c?(\d+)$/.exec(w);
    if (m) return this.byId(+m[1]);
    const k = KIND_WORDS[w];
    const { p } = this.player();
    let best: Giant | null = null;
    let bd = Infinity;
    for (const c of this.list_) {
      if (k ? c.kind !== k : !kinds.includes(c.kind)) continue;
      const d = c.center.distanceTo(p);
      if (d < bd) {
        bd = d;
        best = c;
      }
    }
    return best;
  }

  command(args: string[]): string {
    const ctx = this.ctx;
    const sub = (args[0] ?? 'list').toLowerCase();
    if (sub === 'list' || sub === 'creatures') {
      if (!this.list_.length) return 'no creatures nearby (giant spawn walker | whale | skywhale, or Teleport → Wonders → Strider path / Whale waters / Sky whale isles)';
      return this.list_.map((c) => `c${c.id} ${c.label} · ${c.state} · stagger ${Math.round(c.stagger)} · ${km(c.dist)}${c.generated ? '' : ' · spawned'}`).join('\n');
    }
    if (sub === 'clear') {
      const n = this.clear(args[1] === 'all');
      return `🧹 ${n} creature(s) removed${args[1] === 'all' ? ' (generated ones come back as you travel)' : ' (generated ones stay: giant clear all)'}`;
    }
    if (sub === 'spawn') {
      const kind = KIND_WORDS[(args[1] ?? 'walker').toLowerCase()];
      if (!kind) return 'error: giant spawn walker | whale | skywhale [at <target> | ahead N]';
      const { p, yaw } = this.player();
      let x: number, z: number;
      const at = args.indexOf('at');
      const ah = args.indexOf('ahead');
      if (at >= 0) {
        const words = args.slice(at + 1);
        let t: { x: number; z: number } | null = null;
        if (words.length >= 2 && Number.isFinite(+words[0]) && Number.isFinite(+words[1])) t = { x: +words[0], z: +words[1] };
        else t = ctx.commands.findTarget(words);
        if (!t) return `error: no target "${words.join(' ')}"`;
        x = t.x - ctx.origin.offset.x;
        z = t.z - ctx.origin.offset.z;
      } else {
        const d = ah >= 0 ? parseFloat(args[ah + 1] ?? '') || 0 : kind === 'strider' ? 2500 : kind === 'skywhale' ? 1200 : 500;
        x = p.x + Math.sin(yaw) * d;
        z = p.z + Math.cos(yaw) * d;
      }
      const face = Math.atan2(p.x - x, p.z - z) + Math.PI * 0.5; // walks across your view
      const info = this.spawn(kind, x, z, face);
      if (!info) return kind === 'whale' ? 'error: no deep sea within 4 km of there (whales need the sea)' : 'error: could not spawn';
      ctx.events.emit('perf.prewarm', { key: `spawned:creatures.${kind}` });
      const what = kind === 'strider' ? '🦕 A Strider (300 m, a village on its back) walks there' : kind === 'skywhale' ? '🌌 A sky whale (200 m) glides loops there' : '🐋 A pod of whales cruises there (it surfaces within ~20 s)';
      return `${what} · c${info.id} · ${km(len2(x - p.x, z - p.z))} away. Crash into it, beam it, giant topple c${info.id}.`;
    }
    if (sub === 'walk') {
      const c = this.pick(undefined, ['strider']) as Strider | null;
      if (!c) return 'error: no Strider (giant spawn walker)';
      const words = args.slice(args[1] === 'to' ? 2 : 1);
      let t: { x: number; z: number } | null = null;
      if (words.length >= 2 && Number.isFinite(+words[0]) && Number.isFinite(+words[1])) t = { x: +words[0], z: +words[1] };
      else t = ctx.commands.findTarget(words);
      if (!t) return `error: no target "${words.join(' ')}"`;
      c.walkTo(t.x - ctx.origin.offset.x, t.z - ctx.origin.offset.z);
      return `🦕 c${c.id} turns and walks toward ${words.join(' ')} (6 m/s: ${km(len2(t.x - ctx.origin.offset.x - c.px, t.z - ctx.origin.offset.z - c.pz))})`;
    }
    if (sub === 'topple' || sub === 'fell' || sub === 'down') {
      const w1 = args[1] && !DIRS[args[1]] ? args[1] : undefined;
      const dirW = DIRS[(w1 ? args[2] : args[1]) ?? ''];
      const c = this.pick(w1, ['strider', 'skywhale']);
      if (!c || c.kind === 'whale') return 'error: no Strider or sky whale nearby (giant spawn walker | skywhale)';
      const { p } = this.player();
      let dx: number, dz: number;
      if (dirW) [dx, dz] = dirW;
      else {
        dx = c.center.x - p.x;
        dz = c.center.z - p.z;
        const l = len2(dx, dz) || 1;
        dx /= l;
        dz /= l;
      }
      const ok = (c as Strider | SkyWhale).toppleNow(dx, dz);
      if (!ok) return `error: c${c.id} is already ${c.state}`;
      return c.kind === 'strider'
        ? `🦕 c${c.id} staggers and topples (30 s fall, the village pours off its back, a dust wall at the landing); it lies 90 s, then gets up (40 s)`
        : `🌌 c${c.id} rolls over and glides down into the nearest sea or ground; it rises again after 60 s`;
    }
    if (sub === 'breach') {
      const c = this.pick(args[1], ['whale']) as SeaPod | null;
      if (!c) return 'error: no whale pod nearby (giant spawn whale)';
      c.breachNow();
      return `🐋 c${c.id}: the lead whale breaches (~4 s)`;
    }
    if (sub === 'beam' || sub === 'provoke') {
      const c = this.pick(args[1], ['strider', 'skywhale']) as Strider | SkyWhale | null;
      if (!c) return 'error: no Strider or sky whale nearby';
      const { p } = this.player();
      c.attacker.copy(p);
      c.hasAttacker = true;
      c.beam.fire(p);
      return `✨ c${c.id} fires its soft beam at you for ${CREATURES.beam.seconds} s (hero: fire a Nova Beam into it for a struggle)`;
    }
    if (sub === 'stagger') {
      const c = this.pick(args[2], ['strider', 'skywhale', 'whale']);
      const n = parseFloat(args[1] ?? '') || 20;
      if (!c) return 'error: no creature nearby';
      c.addStagger(n, null, this.player().p);
      return `c${c.id} stagger ${Math.round(c.stagger)} (${c.state})`;
    }
    return 'error: giant spawn walker|whale|skywhale [at <target> | ahead N] · giant walk to <target> · giant topple [walker|skywhale|c<id>] [n|e|s|w] · giant breach · giant beam · giant stagger N · giant list · giant clear [all]';
  }
}
