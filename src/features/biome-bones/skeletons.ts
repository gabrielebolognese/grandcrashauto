import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { BK, BONE, BONES_PROXY, BRIDGE, BRIDGE_SPECIES, bridgeCell, SPECIES, skeletonLayout, type BridgeSite } from '../../terrain/bones/kit';
import { newBiomeMix, sampleBiome, weightOf } from '../../terrain/gen/field';
import { hash2 } from '../../terrain/gen/noise';
import { cellOfSite, ruleOfSite } from '../../terrain/giants/gen';
import type { DamageHit, DestructibleHandle } from '../damage/types';
import { WonderDust } from '../wonders/Dust';
import { BC } from './config';
import { boneMaterial } from './material';
import { NearSkeleton, ST, type RBone, type SkelHost, type SkelSite } from './skeleton';

/**
 * B17 · the near skeletons: which W04 skeleton sites (and Spine Bridges) are close enough to draw for real (≤ W04's hide
 * distance + a pre-build margin; one sliced build at a time through ctx.tasks), their colliders (the nearest ≤ 120
 * capsules within 1.5 km of the focus, all skeletons together), ONE D01 handle per skeleton (bound = its box, hp ∞:
 * hits are resolved per bone here), rib bells, the collapse chains (a vertebra gives way → its neighbours follow one by
 * one, 0.15–0.4 s apart, until a leg / the ground holds, ≤ 40), ribs folding in, dust waves, crush damage where the
 * bones land, the W04 proxy marked a ruin once a skeleton has slumped, and the wreck state kept per site until a
 * world restore.
 */

declare module '../../core/events' {
  interface GameEvents {
    /** B17: bone sounds (Audio T4 hook): a rib bell (freq Hz), a crack, a groan. position LOCAL. */
    'bones.sfx': { kind: 'bell' | 'crack' | 'groan'; position: THREE.Vector3; freq: number; gain: number };
    /** B17: a collapse chain started on a skeleton (LOCAL point, display name). */
    'bones.collapse': { position: THREE.Vector3; name: string; species: string };
  }
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _rel = new THREE.Vector3();
const _site = { i: 0, j: 0 };
const _col = new THREE.Color();

/** Snap a pitch to A minor pentatonic (A C D E G): a slalom through a cage plays a tune, never a cluster. */
function pentatonic(f: number): number {
  const deg = [0, 3, 5, 7, 10, 12];
  const n = 12 * Math.log2(f / 55);
  const oct = Math.floor(n / 12);
  const r = n - oct * 12;
  let best = 0;
  for (const d of deg) if (Math.abs(d - r) < Math.abs(best - r)) best = d;
  return 55 * Math.pow(2, (oct * 12 + best) / 12);
}
const _bs: BridgeSite = { i: 0, j: 0, ax: 0, az: 0, yaw: 0, ux: 1, uz: 0 };

interface Wreck {
  state: number;
  A: number[] | null;
}

export class Skeletons implements SkelHost {
  readonly near = new Map<string, NearSkeleton>();
  readonly material: THREE.Material;
  readonly dust: WonderDust;
  /** Persisted wreck states per site key (until a world restore). */
  readonly wrecked = new Map<string, Map<number, Wreck>>();
  /** Accepted Spine Bridges (key → yes / no), sites known this session. */
  private bridgeOk = new Map<string, boolean>();
  private sites: SkelSite[] = [];
  private scanT = 0;
  private colT = 0;
  private building: NearSkeleton | null = null;
  private job: Generator<void, void, void> | null = null;
  private dmg = new Map<NearSkeleton, DestructibleHandle>();
  /** Commands waiting for a build: collapse the nearest once it is ready. */
  private wantCollapse = 0;
  private time = 0;
  readonly stats = { near: 0, built: 0, capsules: 0, chains: 0, ribsRung: 0, fallen: 0, shattered: 0, ruins: 0 };
  private keys: number[] = [];
  private dists: number[] = [];
  private owners: NearSkeleton[] = [];
  private order: number[] = [];
  private mix = newBiomeMix();
  /** Ribs lit after ringing: [skeleton, bone, time left]. */
  private flashes: { sk: NearSkeleton; b: RBone; t: number }[] = [];
  private organT = 0;
  private organDt = 0;
  private organP = new THREE.Vector3();
  /** B17-b: the skull derby (S06) takes a Titanbeast skull: no hulks there. */
  skullArenaHook: ((sk: NearSkeleton) => boolean) | null = null;

  constructor(readonly ctx: GameContext) {
    this.material = boneMaterial(ctx);
    this.dust = new WonderDust(ctx, { cap: 640, color: 0x9a8e84, name: 'bones.dust' });
  }

  init(): void {
    this.dust.init();
  }

  // ─────────────────────────────── sites ───────────────────────────────

  private camAbs(out: THREE.Vector3): THREE.Vector3 {
    const c = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    return out.set(c.x + o.x, c.y, c.z + o.z);
  }

  /** The W04 skeleton sites + accepted Spine Bridges within `r` m of an ABSOLUTE point (fresh list). */
  sitesAround(ax: number, az: number, r: number): SkelSite[] {
    const out: SkelSite[] = [];
    const giants = this.ctx.terrain?.giants;
    const o = this.ctx.origin.offset;
    const low = this.ctx.quality.level === 'low';
    if (giants) {
      let list: ReturnType<typeof giants.near> = [];
      try {
        list = giants.near(ax - o.x, az - o.z, r);
      } catch {
        list = [];
      }
      for (const g of list) this.pushSkel(out, g.kind, parseInt(g.id, 36), g.ax, g.ay, g.az, g.height, low);
    }
    this.pushBridges(out, ax, az, r);
    return out;
  }

  /**
   * ASK-T1-mxr54ybz: the same list from raw W04 records (`giantRuleSitesJob`, sliced: B17's place search no longer
   * runs giants.ensureAround), `rules` = giantRules().
   */
  sitesFromRecords(recs: readonly Float64Array[], rules: readonly { model: string }[], ax: number, az: number, r: number): SkelSite[] {
    const out: SkelSite[] = [];
    const low = this.ctx.quality.level === 'low';
    for (const rec of recs) {
      const model = rules[rec[1]]?.model;
      if (model && (rec[2] - ax) ** 2 + (rec[4] - az) ** 2 <= r * r) this.pushSkel(out, model, rec[0], rec[2], rec[3], rec[4], rec[7], low);
    }
    out.sort((a, b) => (a.ax - ax) ** 2 + (a.az - az) ** 2 - ((b.ax - ax) ** 2 + (b.az - az) ** 2));
    this.pushBridges(out, ax, az, r);
    return out;
  }

  private pushSkel(out: SkelSite[], kind: string, num: number, ax: number, ay: number, az: number, height: number, low: boolean): void {
    if (!kind.startsWith('bones.')) return;
    const species = (SPECIES as readonly string[]).indexOf(kind.slice(6));
    if (species < 0 || !Number.isFinite(num)) return;
    const idx = ruleOfSite(num);
    cellOfSite(num, _site);
    const yaw = hash2(CONFIG.game.seed, _site.i, _site.j, 4000 + idx + 106) * Math.PI * 2;
    const L = skeletonLayout(species);
    out.push({ key: `g${Math.round(num).toString(36)}`, num, species, ax, ay, az, yaw, scale: height / L.height, hide: BONES_PROXY[species] * (low ? 0.75 : 1), name: L.name });
  }

  private pushBridges(out: SkelSite[], ax: number, az: number, r: number): void {
    const seed = CONFIG.game.seed;
    // Spine Bridges (own lattice, accepted where the bone wastes are)
    const ci = Math.floor(ax / BRIDGE.cell);
    const cj = Math.floor(az / BRIDGE.cell);
    for (let dj = -1; dj <= 1; dj++) {
      for (let di = -1; di <= 1; di++) {
        const s = bridgeCell(seed, ci + di, cj + dj, _bs);
        if (!s || len2(s.ax - ax, s.az - az) > r) continue;
        const key = `b${s.i}_${s.j}`;
        if (!this.bridgeAccepted(key, s)) continue;
        out.push({ key, num: -1, species: BRIDGE_SPECIES, ax: s.ax, ay: 0, az: s.az, yaw: s.yaw, scale: 1, hide: 1e9, name: 'Spine Bridge' });
      }
    }
  }

  /** A bridge stands where the bone wastes are (weight ≥ 0.85 at the middle and both abutments). */
  private bridgeAccepted(key: string, s: BridgeSite): boolean {
    const hit = this.bridgeOk.get(key);
    if (hit !== undefined) return hit;
    const bi = biomeIndexOf('bones');
    let ok = bi >= 0;
    const seed = CONFIG.game.seed;
    for (const u of [0, -BRIDGE.half - 300, BRIDGE.half + 300]) {
      if (!ok) break;
      const w = weightOf(sampleBiome(s.ax + s.ux * u, s.az + s.uz * u, seed, this.mix), bi);
      if (w < 0.85) ok = false;
    }
    this.bridgeOk.set(key, ok);
    return ok;
  }

  private scan(): void {
    const cam = this.camAbs(_v);
    this.sites = this.sitesAround(cam.x, cam.z, 9000);
    // drop the far ones (never while something falls)
    for (const [key, sk] of this.near) {
      const d = len2(sk.site.ax - cam.x, sk.site.az - cam.z);
      const lim = sk.bridge ? 7500 : sk.site.hide + BC.dropPad;
      if (d > lim && !sk.moving.length && !sk.pending.length) this.drop(key, sk);
    }
    // build the nearest missing one (one at a time)
    if (this.building) return;
    let best: SkelSite | null = null;
    let bd = Infinity;
    for (const s of this.sites) {
      if (this.near.has(s.key)) continue;
      const d = len2(s.ax - cam.x, s.az - cam.z);
      const lim = s.species === BRIDGE_SPECIES ? 6000 : s.hide + BC.prebuild;
      if (d < lim && d < bd) {
        bd = d;
        best = s;
      }
    }
    if (best && this.near.size < BC.maxNear + 1) this.startBuild(best);
  }

  private startBuild(site: SkelSite): void {
    const sk = new NearSkeleton(this, site);
    this.building = sk;
    this.job = sk.build();
    this.ctx.tasks.enqueue('bones', () => {
      if (!this.job || this.building !== sk) return true;
      try {
        const r = this.job.next();
        if (!r.done) return false;
      } catch (err) {
        console.warn('[bones] skeleton build failed', err);
        sk.dispose();
        this.building = null;
        this.job = null;
        return true;
      }
      this.job = null;
      this.building = null;
      this.near.set(site.key, sk);
      this.stats.built++;
      this.afterBuild(sk);
      return true;
    }, 1);
  }

  private afterBuild(sk: NearSkeleton): void {
    // persisted wreck state
    const w = this.wrecked.get(sk.site.key);
    if (w) for (const [i, st] of w) if (sk.bones[i]) sk.restorePose(sk.bones[i], st.state, st.A);
    if (w && sk.vertsDown >= 15) sk.ruined = true;
    this.register(sk);
  }

  private drop(key: string, sk: NearSkeleton): void {
    this.persist(sk);
    const h = this.dmg.get(sk);
    if (h) {
      try {
        h.unregister();
      } catch {
        /* gone */
      }
      this.dmg.delete(sk);
    }
    sk.dispose();
    this.near.delete(key);
  }

  private persist(sk: NearSkeleton): void {
    let w = this.wrecked.get(sk.site.key);
    for (const b of sk.bones) {
      if (b.state !== ST.down && b.state !== ST.gone) continue;
      if (b.def.pre && b.state === ST.down) continue;
      if (!w) {
        w = new Map();
        this.wrecked.set(sk.site.key, w);
      }
      w.set(b.i, { state: b.state, A: b.state === ST.down ? b.A.toArray() : null });
    }
  }

  // ─────────────────────────────── D01 ───────────────────────────────

  private register(sk: NearSkeleton): void {
    const dmg = this.ctx.damage;
    if (!dmg || this.dmg.has(sk)) return;
    _v.addVectors(sk.min, sk.max).multiplyScalar(0.5);
    sk.toLocal(_v, _w);
    _v.subVectors(sk.max, sk.min).multiplyScalar(0.5);
    const h = dmg.register({
      kind: 'structure',
      material: 'bone',
      center: _w,
      half: _v.clone(),
      yaw: 0,
      hp: Infinity,
      height: sk.max.y - sk.min.y,
      noTarget: true,
      owner: sk,
      onHit: (_h, hit) => this.onHit(sk, hit),
    });
    this.dmg.set(sk, h);
  }

  private onHit(sk: NearSkeleton, hit: DamageHit): void {
    const inp = hit.input;
    if (inp.source === 'bones.fall' || !sk.ready) return;
    const base = hit.amount / Math.max(0.05, hit.falloff);
    const r = Math.max(3, inp.radius || 0);
    sk.toRelLocal(inp.position.x, inp.position.y, inp.position.z, _rel);
    if (_rel.x < sk.min.x - r || _rel.x > sk.max.x + r || _rel.z < sk.min.z - r || _rel.z > sk.max.z + r || _rel.y > sk.max.y + r) return;
    for (const b of sk.bones) {
      if (b.state === ST.gone) continue;
      const d = sk.distTo(b, _rel.x, _rel.y, _rel.z);
      if (d > r) continue;
      const f = 1 - Math.max(0, d) / r;
      this.damageBone(sk, b, base * (0.25 + 0.75 * f) * BC.hitMul, inp.position);
    }
  }

  /** Damage one bone (dp after the multiplier). position LOCAL. */
  damageBone(sk: NearSkeleton, b: RBone, amount: number, at: THREE.Vector3): void {
    if (b.state === ST.gone || !(amount > 0)) return;
    this.bell(sk, b, at, amount);
    b.hp -= amount;
    if (b.hp > 0) return;
    this.breakBone(sk, b);
  }

  private bell(sk: NearSkeleton, b: RBone, at: THREE.Vector3, amount: number): void {
    if (this.time - b.bellT < BC.bellCooldown) return;
    b.bellT = this.time;
    if (b.def.role === 'skull' || b.def.role === 'deck') return;
    const freq = pentatonic(Math.max(26, Math.min(340, BC.bellK / Math.max(20, b.len))));
    this.stats.ribsRung++;
    this.ctx.events.emit('bones.sfx', { kind: 'bell', position: at.clone(), freq, gain: Math.max(0.35, Math.min(1, amount / 30000)) });
    this.flash(sk, b);
    // a puff of bone dust where it was struck
    this.dust.puff(at.x, at.y, at.z, (Math.random() - 0.5) * 6, 2, (Math.random() - 0.5) * 6, Math.max(6, b.size * 0.25), b.size * 0.03, 8, 0.45, 0.05, 0.4);
  }

  /** A rung bone glows bright for a moment (instance colour > 1, fading). */
  private flash(sk: NearSkeleton, b: RBone): void {
    if (!sk.mesh || b.iid < 0 || b.state === ST.gone) return;
    const f = this.flashes.find((x) => x.b === b);
    if (f) f.t = 0.7;
    else if (this.flashes.length < 48) this.flashes.push({ sk, b, t: 0.7 });
  }

  private stepFlashes(dt: number): void {
    for (let i = this.flashes.length - 1; i >= 0; i--) {
      const f = this.flashes[i];
      f.t -= dt;
      const mesh = f.sk.mesh;
      if (!mesh || f.b.iid < 0 || f.b.state === ST.gone) {
        this.flashes.splice(i, 1);
        continue;
      }
      const k = f.t > 0 ? 1 + 1.4 * (f.t / 0.7) * (f.t / 0.7) : 1;
      const base = f.sk.baseTint(f.b);
      mesh.setColorAt(f.b.iid, _col.setRGB(base * k, base * k * (0.985 + 0.02 * (k - 1)), base * k * 0.97));
      if (f.t <= 0) this.flashes.splice(i, 1);
    }
  }

  /**
   * The Rib Organ: going fast past the ribs of a cage (within 45 m), each one sings its note as you pass and lights up:
   * a slalom plays a tune. Checked 10× a second against the focus.
   */
  private organ(dt: number): void {
    this.organDt += dt;
    if ((this.organT -= dt) > 0) return;
    this.organT = 0.1;
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    // speed of the focus (any mode): ABSOLUTE positions, so origin shifts don't count; teleports are ignored
    const o = ctx.origin.offset;
    const ax = f.x + o.x;
    const ay = f.y;
    const az = f.z + o.z;
    const speed = Math.sqrt((ax - this.organP.x) ** 2 + (ay - this.organP.y) ** 2 + (az - this.organP.z) ** 2) / Math.max(1e-3, this.organDt);
    this.organP.set(ax, ay, az);
    this.organDt = 0;
    if (!(speed > 25 && speed < 1500)) return;
    for (const sk of this.near.values()) {
      if (!sk.ready) continue;
      sk.toRelLocal(f.x, f.y, f.z, _rel);
      if (_rel.x < sk.min.x - 60 || _rel.x > sk.max.x + 60 || _rel.z < sk.min.z - 60 || _rel.z > sk.max.z + 60 || _rel.y > sk.max.y + 60) continue;
      for (const b of sk.bones) {
        if (b.state !== ST.standing || (b.def.role !== 'rib' && b.def.role !== 'tusk' && b.def.role !== 'finger' && b.def.role !== 'leg')) continue;
        if (this.time - b.bellT < 1.2) continue;
        const d = sk.distTo(b, _rel.x, _rel.y, _rel.z);
        if (d > 45 || d < 0) continue;
        sk.toLocal(_rel, _w);
        b.bellT = this.time;
        this.stats.ribsRung++;
        this.ctx.events.emit('bones.sfx', { kind: 'bell', position: _w.clone(), freq: pentatonic(Math.max(26, Math.min(340, BC.bellK / Math.max(20, b.len)))), gain: 0.55 * (1 - d / 45) + 0.25 });
        this.flash(sk, b);
      }
    }
  }

  /** A bone's HP ran out: vertebrae give way (a chain), everything else shatters. */
  breakBone(sk: NearSkeleton, b: RBone): void {
    if (b.def.kind === BK.vert && b.state === ST.standing) {
      this.startChain(sk, b, 'break');
      this.chips(sk, b, 8);
      return;
    }
    if (b.state === ST.falling) return;
    this.shatter(sk, b);
  }

  shatter(sk: NearSkeleton, b: RBone): void {
    if (b.state === ST.gone) return;
    const wasStanding = b.state === ST.standing;
    sk.vanish(b);
    this.stats.shattered++;
    this.chips(sk, b, b.def.kind === BK.skull ? 18 : 10);
    sk.centreOf(b, _v);
    sk.toLocal(_v, _w);
    this.ctx.events.emit('bones.sfx', { kind: 'crack', position: _w.clone(), freq: 0, gain: Math.min(1, b.size / 60) });
    this.ctx.events.emit('wonders.sfx', { kind: 'crack', position: _w.clone(), size: Math.min(300, b.len) });
    // dust spilling along it
    const c = b.caps;
    const stride = b.box ? 8 : 7;
    for (let k = 0; k + stride <= c.length; k += stride) {
      _v.set((c[k] + c[k + 3]) / 2, (c[k + 1] + c[k + 4]) / 2, (c[k + 2] + c[k + 5]) / 2).applyMatrix4(b.A);
      sk.toLocal(_v, _w);
      this.dust.spill(_w.x, _w.y, _w.z, Math.max(10, b.size * 0.4));
    }
    if (!wasStanding) return;
    // what hung on it goes
    for (const h of b.hangers) {
      const hb = sk.bones[h];
      if (hb.state !== ST.standing) continue;
      if (hb.def.kind === BK.arc || hb.def.role === 'wing') sk.fold(hb, 0.1 + Math.random() * 0.3);
      else sk.drop(hb, 0.05 + Math.random() * 0.2);
    }
    if (b.def.role === 'rib' && b.def.on >= 0) {
      sk.ribsLost++;
      this.checkSlump(sk, b.def.on);
    }
    if (b.def.role === 'leg' && b.def.holds !== undefined && b.def.holds >= 0) this.checkAnchor(sk, b.def.holds);
    if (b.def.role === 'wing' && b.def.holds !== undefined && b.def.holds >= 0) this.checkAnchor(sk, b.def.holds);
  }

  /** Bone chips from D01's debris pool (near the camera only). */
  private chips(sk: NearSkeleton, b: RBone, count: number): void {
    const dmg = this.ctx.damage;
    if (!dmg || this.ctx.quality.level === 'low') return;
    sk.centreOf(b, _v);
    sk.toLocal(_v, _w);
    if (this.ctx.engine.camera.position.distanceTo(_w) > 900) return;
    try {
      dmg.debris.burst(_w, { count: Math.min(16, count), size: Math.max(0.8, Math.min(7, b.size * 0.12)), look: 'bone', color: BONE.bone, speed: 8 + Math.min(18, b.size * 0.2) });
    } catch {
      /* pool full */
    }
  }

  /** A rib went: if its vertebra's window (±2 along the spine) lost enough ribs, that stretch slumps. */
  private checkSlump(sk: NearSkeleton, vi: number): void {
    const v = sk.bones[vi];
    if (!v || v.state !== ST.standing) return;
    const L = sk.L;
    const k = L.spine.indexOf(vi);
    if (k < 0) return;
    let lost = 0;
    for (let j = Math.max(0, k - 2); j <= Math.min(L.spine.length - 1, k + 2); j++) {
      const vb = sk.bones[L.spine[j]];
      for (const h of vb.hangers) {
        const hb = sk.bones[h];
        if (hb.def.role === 'rib' && hb.state === ST.gone) lost++;
      }
    }
    if (lost < BC.ribsToSlump) return;
    // the weakest standing non-anchor vertebra of the window gives way
    let pick: RBone | null = null;
    for (let j = Math.max(0, k - 2); j <= Math.min(L.spine.length - 1, k + 2); j++) {
      const vb = sk.bones[L.spine[j]];
      if (vb.state !== ST.standing || this.isAnchor(sk, vb) || vb.def.grounded) continue;
      if (!pick || Math.abs(j - k) < Math.abs(L.spine.indexOf(pick.i) - k)) pick = vb;
    }
    if (pick) this.startChain(sk, pick, 'slump');
  }

  /** Leg / wing broken: the vertebra it held keeps standing only while another one holds it. */
  private checkAnchor(sk: NearSkeleton, vi: number): void {
    const v = sk.bones[vi];
    if (!v || v.state !== ST.standing) return;
    let held = false;
    for (const b of sk.bones) {
      if (b.def.holds !== vi || b.def.on >= 0) continue;
      if (b.state !== ST.standing) continue;
      // a leg = the tibia + the femur on it, both standing
      let whole = true;
      for (const h of b.hangers) if (sk.bones[h].state !== ST.standing) whole = false;
      if (whole) held = true;
    }
    if (held) return;
    sk.lostAnchor.add(vi);
    this.startChain(sk, v, 'legs');
  }

  isAnchor(sk: NearSkeleton, b: RBone): boolean {
    return b.def.anchor && !sk.lostAnchor.has(b.i);
  }

  // ─────────────────────────────── collapse chains ───────────────────────────────

  /** Vertebra `at` gives way; its neighbours follow one by one until a leg / the ground holds (≤ chainMax). */
  startChain(sk: NearSkeleton, at: RBone, _why: string): void {
    if (at.state !== ST.standing || at.def.kind !== BK.vert) return;
    const id = sk.chains++;
    sk.chainCount[id] = 0;
    this.stats.chains++;
    this.chainHost(sk, at);
    this.fallVert(sk, at, id, true);
  }

  private fallVert(sk: NearSkeleton, v: RBone, id: number, first: boolean): void {
    if (v.state !== ST.standing) return;
    if (!first && (this.isAnchor(sk, v) || v.def.grounded)) return;
    if (sk.chainCount[id] >= BC.chainMax) return;
    sk.chainCount[id]++;
    v.chain = id;
    sk.drop(v);
    this.stats.fallen++;
    // neighbours along the spine (the gap where it broke long ago stops it)
    const L = sk.L;
    const k = L.spine.indexOf(v.i);
    for (const j of [k - 1, k + 1]) {
      if (j < 0 || j >= L.spine.length) continue;
      const nb = sk.bones[L.spine[j]];
      if (Math.abs(nb.def.i - v.def.i) !== 1 || nb.state !== ST.standing) continue;
      if (this.isAnchor(sk, nb) || nb.def.grounded) continue;
      if (sk.pending.some((p, q) => q % 3 === 0 && p === nb.i)) continue;
      sk.pending.push(nb.i, BC.staggerMin + Math.random() * (BC.staggerMax - BC.staggerMin), id);
    }
  }

  chainStarted(sk: NearSkeleton, at: RBone): void {
    this.chainHost(sk, at);
  }

  private chainHost(sk: NearSkeleton, at: RBone): void {
    sk.centreOf(at, _v);
    sk.toLocal(_v, _w);
    this.ctx.events.emit('bones.collapse', { position: _w.clone(), name: sk.site.name, species: sk.L.name });
    this.ctx.events.emit('wonders.sfx', { kind: 'groan', position: _w.clone(), size: 2500 });
    this.ctx.events.emit('bones.sfx', { kind: 'groan', position: _w.clone(), freq: 0, gain: 1 });
  }

  /** The best vertebra to bring the whole thing down: the middle of the longest unheld standing run. */
  collapsePoint(sk: NearSkeleton): RBone | null {
    const L = sk.L;
    let bestLen = 0;
    let bestMid = -1;
    let run = 0;
    let start = 0;
    const close = () => {
      if (run > bestLen) {
        bestLen = run;
        bestMid = start + Math.floor(run / 2);
      }
    };
    for (let k = 0; k < L.spine.length; k++) {
      const b = sk.bones[L.spine[k]];
      const ok = b.state === ST.standing && !this.isAnchor(sk, b) && !b.def.grounded;
      const contiguous = k > 0 && Math.abs(b.def.i - sk.bones[L.spine[k - 1]].def.i) === 1;
      if (ok && run > 0 && contiguous) run++;
      else {
        close();
        run = ok ? 1 : 0;
        start = k;
      }
    }
    close();
    return bestMid >= 0 ? sk.bones[L.spine[bestMid]] : null;
  }

  /** Command: collapse the nearest built skeleton (or the next one built within 12 s). */
  collapseNearest(): string {
    const sk = this.nearestBuilt();
    if (!sk) {
      this.wantCollapse = 12;
      return '💀 no skeleton built here yet: the nearest one collapses as soon as it is (12 s)';
    }
    return this.collapse(sk);
  }

  collapse(sk: NearSkeleton): string {
    const v = this.collapsePoint(sk);
    if (!v) return `error: ${sk.site.name} has nothing left standing to bring down`;
    // the crack: a muffled ash blast at the joint (visual + sound, the bone breaks by itself)
    sk.centreOf(v, _v);
    sk.toLocal(_v, _w);
    try {
      this.ctx.fx.blast?.({ position: _w.clone(), tier: 'medium', style: 'ash', damage: false, legacy: false, source: 'bones.collapse' });
    } catch {
      /* optional */
    }
    this.startChain(sk, v, 'command');
    return `💀 ${sk.site.name} (${sk.L.name}) gives way at vertebra ${v.def.i}: the spine collapses joint by joint`;
  }

  nearestBuilt(): NearSkeleton | null {
    const cam = this.camAbs(_v);
    let best: NearSkeleton | null = null;
    let bd = Infinity;
    for (const sk of this.near.values()) {
      if (!sk.ready || sk.bridge) continue;
      const d = len2(sk.site.ax - cam.x, sk.site.az - cam.z);
      if (d < bd) {
        bd = d;
        best = sk;
      }
    }
    return best;
  }

  // ─────────────────────────────── host callbacks ───────────────────────────────

  landed(sk: NearSkeleton, b: RBone, pos: THREE.Vector3, size: number): void {
    const q = this.ctx.quality.current.particleScale ?? 1;
    this.dust.impact(pos.x, pos.y, pos.z, Math.min(160, size * 1.3), Math.min(1, size / 80), Math.max(4, Math.round(9 * q)));
    // the long ones raise dust along their length too
    if (b.def.kind === BK.arc || b.def.kind === BK.long) {
      const c = b.caps;
      for (let k = 0; k + 7 <= c.length; k += 7) {
        _v.set(c[k + 3], c[k + 4], c[k + 5]).applyMatrix4(b.A);
        sk.toLocal(_v, _w);
        this.dust.impact(_w.x, _w.y, _w.z, Math.min(120, size * 0.8), 0.4, 3);
      }
    }
    this.ctx.events.emit('wonders.sfx', { kind: 'land', position: pos.clone(), size: Math.min(400, size * 3) });
    // what it lands on gets crushed
    const dmg = this.ctx.damage;
    const own = this.dmg.get(sk);
    if (dmg) {
      try {
        dmg.apply({ position: pos.clone(), radius: Math.max(8, size * 0.8), impulse: 22, kind: 'crush', source: 'bones.fall', skip: own ? (h) => h === own : undefined });
      } catch {
        /* optional */
      }
    }
    // shake if close
    const d = this.ctx.engine.camera.position.distanceTo(pos);
    if (d < 1500) this.ctx.cameraRig.blastShake?.(Math.min(0.8, (size / 60) * (1 - d / 1500)), 0.9, 0.04);
    if (!sk.ruined && b.def.kind === BK.vert && sk.vertsDown >= 15) {
      sk.ruined = true;
      this.stats.ruins++;
      if (sk.site.num >= 0) {
        try {
          this.ctx.terrain?.giants?.markRuin(sk.site.ax, sk.site.az, 400);
        } catch {
          /* optional */
        }
      }
    }
  }

  shattered(sk: NearSkeleton, b: RBone, _pos: THREE.Vector3): void {
    this.shatter(sk, b);
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number, realDt: number): void {
    this.time += realDt;
    this.dust.update(dt);
    if ((this.scanT -= realDt) <= 0) {
      this.scanT = BC.scanEvery;
      this.scan();
      this.lodRibs();
    }
    const cam = this.camAbs(_v);
    for (const sk of this.near.values()) {
      if (!sk.ready || !sk.mesh) continue;
      const d = len2(sk.site.ax - cam.x, sk.site.az - cam.z);
      sk.mesh.visible = sk.bridge || d < sk.site.hide;
      sk.step(dt);
      if (!sk.hulks && sk.site.species === 1 && sk.L.skull >= 0) this.arenaWrecks(sk);
      // pending chain falls
      const P = sk.pending;
      for (let k = 0; k < P.length; k += 3) {
        P[k + 1] -= dt;
        if (P[k + 1] > 0) continue;
        const b = sk.bones[P[k]];
        const id = P[k + 2];
        P.splice(k, 3);
        k -= 3;
        if (b) this.fallVert(sk, b, id, false);
      }
    }
    if (this.wantCollapse > 0) {
      this.wantCollapse -= realDt;
      const sk = this.nearestBuilt();
      if (sk) {
        this.wantCollapse = 0;
        this.ctx.events.emit('toast', { text: this.collapse(sk) });
      }
    }
    if ((this.colT -= realDt) <= 0) {
      this.colT = BC.colEvery;
      this.refreshColliders();
    }
    this.organ(realDt);
    this.stepFlashes(realDt);
    this.stats.near = this.near.size;
  }

  /** Low quality: every 2nd standing rib hidden beyond 1 km (the cage still reads; half the triangles). */
  private lodRibs(): void {
    const low = this.ctx.quality.level === 'low';
    const cam = this.ctx.engine.camera.position;
    for (const sk of this.near.values()) {
      if (!sk.ready || !sk.mesh) continue;
      sk.toRelLocal(cam.x, cam.y, cam.z, _rel);
      for (const b of sk.bones) {
        if (b.def.role !== 'rib' || b.state !== ST.standing || b.iid < 0) continue;
        let show = true;
        if (low && b.i % 2) {
          const dx = b.caps[0] - _rel.x;
          const dz = b.caps[2] - _rel.z;
          show = dx * dx + dz * dz < 1000 * 1000;
        }
        if (b.hidden !== !show) {
          b.hidden = !show;
          sk.mesh.setVisibleAt(b.iid, show);
        }
      }
    }
  }

  /** The nearest ≤ maxCapsules capsules within colRadius of the focus, over every near skeleton. */
  private refreshColliders(): void {
    const ctx = this.ctx;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    const R = BC.colRadius;
    const keys = this.keys;
    const dists = this.dists;
    const owners = this.owners;
    keys.length = 0;
    dists.length = 0;
    owners.length = 0;
    for (const sk of this.near.values()) {
      if (!sk.ready) continue;
      sk.toRelLocal(f.x, f.y, f.z, _rel);
      const far = _rel.x < sk.min.x - R || _rel.x > sk.max.x + R || _rel.z < sk.min.z - R || _rel.z > sk.max.z + R;
      for (const b of sk.bones) {
        const live = b.state === ST.standing || b.state === ST.down;
        if (b.colDirty) {
          for (let k = 0; k < 8; k++) sk.removeCollider(b.i * 8 + k);
          b.colDirty = false;
        }
        if (far || !live) continue;
        const n = sk.capCount(b);
        const d = sk.distTo(b, _rel.x, _rel.y, _rel.z);
        if (d > R) continue;
        for (let k = 0; k < n; k++) {
          keys.push(b.i * 8 + k);
          dists.push(d);
          owners.push(sk);
        }
      }
    }
    const order = this.order;
    order.length = keys.length;
    for (let i = 0; i < keys.length; i++) order[i] = i;
    if (keys.length > BC.maxCapsules) order.sort((a, b) => dists[a] - dists[b]);
    const n = Math.min(BC.maxCapsules, order.length);
    // remove what is no longer kept
    for (const sk of this.near.values()) {
      for (const key of sk.cols.keys()) {
        let kept = false;
        for (let i = 0; i < n && !kept; i++) {
          const o = order[i];
          if (owners[o] === sk && keys[o] === key) kept = true;
        }
        if (!kept) sk.removeCollider(key);
      }
    }
    let count = 0;
    for (let i = 0; i < n; i++) {
      const o = order[i];
      const sk = owners[o];
      const key = keys[o];
      const b = sk.bones[Math.floor(key / 8)];
      if (b) sk.addCollider(b, key % 8);
      count++;
    }
    this.stats.capsules = count;
  }

  /** The Skull Arena: a few rusted car hulks inside the skull (D01 debris boxes: shove them about) once you are near. */
  private arenaWrecks(sk: NearSkeleton): void {
    const b = sk.bones[sk.L.skull];
    if (!b || b.state === ST.gone) return;
    if (this.skullArenaHook?.(sk)) {
      sk.hulks = true;
      return;
    }
    sk.toLocal(b.c0, _w);
    const cam = this.ctx.engine.camera.position;
    if ((cam.x - _w.x) ** 2 + (cam.z - _w.z) ** 2 > 800 * 800) return;
    sk.hulks = true;
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const R = (b.def.dims?.[1] ?? 300) * sk.site.scale * 0.22;
    const cols = [0x6a3a2a, 0x4a4a52, 0x8a5a2a, 0x3a4a5a, 0x7a2a22, 0x5a5a3a];
    for (let k = 0; k < 6; k++) {
      const a = (k / 6) * Math.PI * 2 + 0.4;
      const x = _w.x + Math.cos(a) * R * (0.5 + 0.4 * (k % 2));
      const z = _w.z + Math.sin(a) * R * (0.5 + 0.4 * (k % 2));
      let y = _w.y;
      try {
        y = this.ctx.world.groundHeightAt(x, z);
      } catch {
        /* keep */
      }
      try {
        dmg.debris.spawn({ position: new THREE.Vector3(x, y + 1.2, z), quaternion: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), a * 2.3), half: new THREE.Vector3(1.0, 0.75, 2.3), shape: 'box', look: 'metal', color: cols[k], mass: 1300, life: 900, collide: 'full' });
      } catch {
        /* pool full */
      }
    }
  }

  /** A car / truck hit a bone collider (impact event). */
  onImpact(data: unknown, id: number | undefined, speed: number, at: THREE.Vector3): void {
    const key = (data as { bones?: string } | null)?.bones;
    if (!key || id === undefined) return;
    const sk = this.near.get(key);
    const b = sk?.bones[id];
    if (!sk || !b) return;
    this.damageBone(sk, b, speed * speed * 2 * BC.hitMul, at);
  }

  /** A plane crashed near the bones: the nearest bone within 140 m takes it. */
  onPlaneImpact(at: THREE.Vector3, speed: number): void {
    let best: RBone | null = null;
    let bs: NearSkeleton | null = null;
    let bd = 140;
    for (const sk of this.near.values()) {
      if (!sk.ready) continue;
      sk.toRelLocal(at.x, at.y, at.z, _rel);
      if (_rel.x < sk.min.x - bd || _rel.x > sk.max.x + bd || _rel.z < sk.min.z - bd || _rel.z > sk.max.z + bd) continue;
      for (const b of sk.bones) {
        if (b.state === ST.gone) continue;
        const d = sk.distTo(b, _rel.x, _rel.y, _rel.z);
        if (d < bd) {
          bd = d;
          best = b;
          bs = sk;
        }
      }
    }
    if (best && bs) this.damageBone(bs, best, Math.max(20000, speed * speed * 4) * BC.hitMul, at);
  }

  /** World restore: every bone back up. */
  restoreAll(): void {
    this.wrecked.clear();
    for (const [key, sk] of [...this.near]) {
      const h = this.dmg.get(sk);
      if (h) {
        try {
          h.unregister();
        } catch {
          /* gone */
        }
        this.dmg.delete(sk);
      }
      sk.dispose();
      this.near.delete(key);
    }
    this.scanT = 0;
  }

  /** Floating origin: the meshes / bodies are shifted by the core; the dust is ours. */
  clearDust(): void {
    this.dust.clear();
  }

  list(): { key: string; name: string; species: string; ready: boolean; visible: boolean; fallen: number; bones: number }[] {
    return [...this.near.values()].map((sk) => ({ key: sk.site.key, name: sk.site.name, species: sk.L.name, ready: sk.ready, visible: !!sk.mesh?.visible, fallen: sk.vertsDown, bones: sk.bones.length }));
  }

  dispose(): void {
    if (this.building) this.building.dispose();
    this.building = null;
    this.job = null;
    this.ctx.tasks.cancel?.('bones');
    for (const [key, sk] of [...this.near]) this.drop(key, sk);
    this.dust.dispose();
  }
}
