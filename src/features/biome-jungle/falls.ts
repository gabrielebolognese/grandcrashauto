import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { reportError } from '../../core/debugOverlay';
import { sharedStandard } from '../../core/materials';
import { G, groups, RAPIER as R } from '../../core/Physics';
import type { TaskHandle } from '../../core/Tasks';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { creekAt, fallsInRect, greatFallsOf, JFALLS, lipEdgeA, outflowAt, type FallsSite } from '../../terrain/gen/jungleFalls';
import { jungleSampler, type JungleProbe } from '../../terrain/gen/jungleSites';
import { addDisc, addMist, addRibbon, fallsWaterMaterial, mistGeometry, mistMaterial, newMistBuf, newWaterBuf, waterGeometry, type MistBuf, type WaterBuf } from '../../terrain/models/waterfall';
import { glide, audioOut, noiseBuffer } from '../fleet/special/audio';
import { CFG } from './config';

/**
 * B06 · the jungle WATERFALLS, live (sites: src/terrain/gen/jungleFalls.ts, pure; the def raises the massifs).
 * Every second the sites around the focus are listed (falls within ~4.5 km, Thunder Falls within ~9 km), kept when the
 * jungle holds them and the drop really exists, SAMPLED once (ABSOLUTE: lip, free-fall path clamped off the wall,
 * pool level, creek + outflow lines, the great cave's roof), and the visible set is merged into:
 *  - ONE water mesh (every curtain, pool, creek and outflow: the shared waterfall builder, src/terrain/models/waterfall.ts),
 *  - ONE instanced mist draw (puffs rising from every foot; none on low quality),
 *  - ONE rock mesh: the roofs over the Thunder Falls caves (+ a streamed cuboid collider each).
 * = ≤ 3 draw calls. Near the nearest fall: spray (fx.splash) at its foot, its roar (WebAudio), and flying / driving
 * through a curtain throws a burst of spray (slow-mo through Thunder Falls). Zero cost away from the jungle.
 */

export interface FallsRt {
  site: FallsSite;
  /** Water top at the lip, pool level, cave floor (ABSOLUTE y), the real drop (m). */
  topY: number;
  poolY: number;
  floorY: number;
  drop: number;
  /** Lip edge along the lip axis (m). */
  lipA: number;
  /** Curtain centreline (ABSOLUTE xyz triplets), its half widths, la of each point (lip frame). */
  path: Float64Array;
  pathLa: Float64Array;
  pathHw: Float64Array;
  n: number;
  /** Creek (on the plateau, ending at the lip) and outflow centrelines + half widths (ABSOLUTE xyz). */
  creek: number[];
  creekHw: number[];
  out: number[];
  outHw: number[];
  /** Pool centre (ABSOLUTE) + radius. */
  px: number;
  pz: number;
  poolR: number;
  /** Great: the cave roof (plug) top y; 0 = none. */
  plugTop: number;
  colId: number;
}

const P: JungleProbe = { h: 0, jungle: false, coast: 1e9, lake: NaN, lakeR: 9, river: 1e9, riverLevel: NaN };
const CR = { b: 0, half: 0 };
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();

/** Lip frame → ABSOLUTE. */
function frame(f: FallsSite, la: number, lb: number, out: { x: number; z: number }): { x: number; z: number } {
  out.x = f.x + f.ux * la - f.uz * lb;
  out.z = f.z + f.uz * la + f.ux * lb;
  return out;
}
const FP = { x: 0, z: 0 };
const AIM = { x: 0, y: 0, z: 0 };

export class JungleFalls {
  /** Sampled sites by key (null = rejected), kept for the session (small: ~2 kB each). */
  readonly known = new Map<string, FallsRt | null>();
  /** Drawn now. */
  shown: FallsRt[] = [];
  private wanted: FallsSite[] = [];
  private wantKey = '';
  private shownKey = '';
  private water: THREE.Mesh | null = null;
  private mist: THREE.Mesh | null = null;
  private roof: THREE.Mesh | null = null;
  private scanT = 0;
  private task: TaskHandle | null = null;
  private job: Generator<void, void, void> | null = null;
  private hidden = false;
  private readonly rect: FallsSite[] = [];
  private sprayT = 0;
  private lastSide = 0;
  private lastKey = '';
  private crossT = 0;
  private roar: FallsRoar;
  /** Nearest shown fall (debug + commands): key, distance (m). */
  nearest: { rt: FallsRt; d: number } | null = null;
  readonly stats = { shown: 0, sampled: 0, rejected: 0, tris: 0, mist: 0, rebuilds: 0, crossings: 0 };

  constructor(private ctx: GameContext) {
    this.roar = new FallsRoar(ctx);
  }

  warmup(): void {
    warmMaterials(this.ctx, [
      { material: fallsWaterMaterial(), geometry: waterGeometry(sampleBuf()) },
      { material: mistMaterial(), geometry: mistGeometry(sampleMist()) },
      { material: roofMaterial(), shadow: true },
    ]);
  }

  /** Focus (ABSOLUTE). */
  private focusAbs(out: THREE.Vector3): THREE.Vector3 {
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    out.copy(f);
    out.x += this.ctx.origin.offset.x;
    out.z += this.ctx.origin.offset.z;
    return out;
  }

  update(dt: number, near: boolean): void {
    const susp = !!(this.ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
    if (susp !== this.hidden) {
      this.hidden = susp;
      this.applyHidden();
    }
    this.scanT -= dt;
    if (this.scanT <= 0) {
      this.scanT = 1;
      this.scan(near);
    }
    if (this.wantKey !== this.shownKey && !this.job) {
      this.job = this.rebuildJob();
      this.ensureTask();
    }
    this.live(dt);
  }

  /** Run the pending sampling / rebuild now (commands right after a teleport). */
  flush(): void {
    this.scan(true);
    if (this.wantKey !== this.shownKey && !this.job) this.job = this.rebuildJob();
    if (!this.job) return;
    try {
      for (;;) if (this.job.next().done) break;
    } catch (err) {
      reportError('[jungle.falls] rebuild', err);
    }
    this.job = null;
  }

  private ensureTask(): void {
    if (this.task && !this.task.done && !this.task.cancelled) return;
    this.task = this.ctx.tasks.enqueue('jungle.falls', () => {
      if (!this.job) return true;
      const t0 = performance.now();
      try {
        while (performance.now() - t0 < 1.6) {
          if (this.job.next().done) {
            this.job = null;
            return true;
          }
        }
      } catch (err) {
        reportError('[jungle.falls] rebuild', err);
        this.job = null;
        return true;
      }
      return false;
    });
  }

  /** The wanted set: sites around the focus (hash-only listing; biome checks happen when sampled). */
  private scan(near: boolean): void {
    if (!near && !this.shown.length) {
      if (this.wantKey !== '') {
        this.wanted.length = 0;
        this.wantKey = '';
      }
      return;
    }
    const f = this.focusAbs(_p);
    const low = this.ctx.quality.level === 'low';
    const V = CFG.falls;
    const viewS = near ? V.view * (low ? 0.65 : 1) : 0;
    const viewG = near ? V.viewGreat * (low ? 0.75 : 1) : 0;
    const R = Math.max(viewS, viewG);
    fallsInRect(f.x - R, f.z - R, f.x + R, f.z + R, CONFIG.game.seed, this.rect);
    const list: { s: FallsSite; d: number }[] = [];
    for (const s of this.rect) {
      const d = Math.sqrt((s.x - f.x) ** 2 + (s.z - f.z) ** 2);
      if (d > (s.great ? viewG : viewS)) continue;
      if (this.known.get(s.key) === null) continue;
      list.push({ s, d });
    }
    list.sort((a, b) => a.d - b.d);
    this.wanted.length = 0;
    let nS = 0;
    let nG = 0;
    for (const e of list) {
      if (e.s.great ? nG++ >= 2 : nS++ >= (low ? 8 : V.max)) continue;
      this.wanted.push(e.s);
    }
    this.wantKey = this.wanted
      .map((s) => s.key)
      .sort()
      .join(',') + (low ? '|l' : '|m');
  }

  /** Sample what is missing, then rebuild the merged meshes (sliced). */
  private *rebuildJob(): Generator<void, void, void> {
    const key = this.wantKey;
    for (const s of this.wanted) {
      if (this.known.has(s.key)) continue;
      yield* this.sample(s);
    }
    const sites: FallsRt[] = [];
    for (const s of this.wanted) {
      const rt = this.known.get(s.key);
      if (rt) sites.push(rt);
    }
    yield;
    this.build(sites);
    this.shownKey = key;
  }

  /** Sample one site (ABSOLUTE): ≈ 80 terrain samples, yields every ~16. */
  private *sample(f: FallsSite): Generator<void, void, void> {
    const S = jungleSampler();
    if (!S) {
      this.known.set(f.key, null);
      return;
    }
    // the jungle holds the massif, the foot is dry land
    if (S.weight(f.px, f.pz) < 0.45) {
      this.reject(f);
      return;
    }
    const pool = frame(f, f.poolA, 0, { x: 0, z: 0 });
    S.probe(pool.x, pool.z, P);
    if (P.coast < 220 || (P.lake === P.lake && P.lakeR < 1.1)) {
      this.reject(f);
      return;
    }
    yield;
    const lipA = lipEdgeA(f);
    let k = 0;
    // pool level: the lowest rim sample (water never floats over its bowl's rim), ≥ 0.8 m deep
    const bottom = S.height(pool.x, pool.z);
    let rim = Infinity;
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2;
      rim = Math.min(rim, S.height(pool.x + Math.cos(a) * f.poolR * 0.92, pool.z + Math.sin(a) * f.poolR * 0.92));
    }
    const poolY = Math.max(bottom + 0.8, rim - 0.5);
    // the top: the creek bed just behind the lip (great: the cave roof's top = the bed behind the cave)
    let topY: number;
    let plugTop = 0;
    let floorY = poolY;
    if (f.cave > 0) {
      const bp = frame(f, -f.cave - 14, creekAt(f, -f.cave - 14, CR).b, FP);
      plugTop = S.height(bp.x, bp.z) + 0.5;
      const fl = frame(f, -f.cave * 0.5, 0, FP);
      floorY = S.height(fl.x, fl.z);
      topY = plugTop + 1.0;
    } else {
      const lp = frame(f, lipA - 3, creekAt(f, lipA - 3, CR).b, FP);
      topY = S.height(lp.x, lp.z) + f.creekD * 0.45;
    }
    yield;
    const drop = topY - poolY;
    // a real drop (the biome mix / a river can flatten a massif): Thunder Falls keeps ≥ 85 % of its height (≥ 350 m)
    if (drop < f.H * (f.great ? 0.85 : 0.4)) {
      this.reject(f);
      return;
    }
    // the ground profile under the curtain (lip axis, 3–4 m steps) → free fall clamped off the wall
    const step = f.great ? 4 : 2.5;
    const span = f.poolA - lipA + 4;
    const ng = Math.max(4, Math.ceil(span / step) + 1);
    const gp = new Float64Array(ng);
    for (let i = 0; i < ng; i++) {
      const q = frame(f, lipA + i * step, 0, FP);
      gp[i] = f.cave > 0 && lipA + i * step < 6 ? floorY : S.height(q.x, q.z);
      if (++k % 16 === 0) yield;
    }
    const groundAt = (la: number) => {
      const t = (la - lipA) / step;
      if (t <= 0) return gp[0];
      if (t >= ng - 1) return gp[ng - 1];
      const i = Math.floor(t);
      return gp[i] + (gp[i + 1] - gp[i]) * (t - i);
    };
    const v0 = f.great ? 6 : 2.6 + f.W * 0.03;
    // fine free-fall steps, then resample by arc length
    const fine: number[] = [];
    let la = lipA;
    let y = topY;
    let t = 0;
    for (let i = 0; i < 400; i++) {
      fine.push(la, y);
      if (y <= poolY + 0.05) break;
      t += f.great ? 0.06 : 0.04;
      const laN = lipA + v0 * t;
      let yN = topY - 0.5 * 9.81 * t * t;
      const gy = groundAt(laN) + (f.cave > 0 ? 0 : 0.7);
      if (yN < gy && gy > poolY) yN = gy;
      if (yN < poolY) yN = poolY;
      la = laN;
      y = yN;
    }
    const n = f.great ? 30 : 16;
    const path = new Float64Array(n * 3);
    const pathLa = new Float64Array(n);
    const pathHw = new Float64Array(n);
    // cumulative arc length of the fine path
    const m = fine.length / 2;
    const cum = new Float64Array(m);
    for (let i = 1; i < m; i++) cum[i] = cum[i - 1] + Math.sqrt((fine[i * 2] - fine[i * 2 - 2]) ** 2 + (fine[i * 2 + 1] - fine[i * 2 - 1]) ** 2);
    const L = cum[m - 1] || 1;
    let j = 0;
    for (let i = 0; i < n; i++) {
      const s = (i / (n - 1)) * L;
      while (j < m - 2 && cum[j + 1] < s) j++;
      const seg = cum[j + 1] - cum[j] || 1;
      const u = Math.min(1, Math.max(0, (s - cum[j]) / seg));
      const lA = fine[j * 2] + (fine[j * 2 + 2] - fine[j * 2]) * u;
      const yy = fine[j * 2 + 1] + (fine[j * 2 + 3] - fine[j * 2 + 1]) * u;
      frame(f, lA, 0, FP);
      path[i * 3] = FP.x;
      path[i * 3 + 1] = yy;
      path[i * 3 + 2] = FP.z;
      pathLa[i] = lA;
      // the curtain spreads a little as it falls
      pathHw[i] = f.W * 0.5 * (1 + 0.14 * (i / (n - 1)));
    }
    // the creek on the plateau → the lip (great: the groove, then the wide shelf over the cave roof)
    const creek: number[] = [];
    const creekHw: number[] = [];
    const cEnd = f.cave > 0 ? -f.cave - 14 : lipA - 1;
    const cStart = -f.R * 0.9;
    const cn = f.great ? 24 : 16;
    for (let i = 0; i <= cn; i++) {
      const a = cStart + ((cEnd - cStart) * i) / cn;
      creekAt(f, a, CR);
      const q = frame(f, a, CR.b, FP);
      creek.push(q.x, S.height(q.x, q.z) + f.creekD * 0.42, q.z);
      creekHw.push(CR.half * 0.85);
      if (++k % 16 === 0) yield;
    }
    if (f.cave > 0) {
      // the shelf: the river spreads over the cave roof to the full curtain width
      for (let i = 1; i <= 5; i++) {
        const a = cEnd + ((lipA - cEnd) * i) / 5;
        const q = frame(f, a, 0, FP);
        creek.push(q.x, topY, q.z);
        creekHw.push(creekHw[creekHw.length - 1] + (f.W * 0.5 - creekHw[creekHw.length - 1]) * (i / 5));
      }
    } else {
      // end exactly at the curtain's top
      creek.push(path[0], topY, path[2]);
      creekHw.push(pathHw[0]);
    }
    // the outflow below the pool
    const out: number[] = [];
    const outHw: number[] = [];
    const oStart = f.poolA + f.poolR * 0.75;
    const oEnd = f.poolA + JFALLS.outflow * 0.72;
    for (let a = oStart; a <= oEnd; a += f.great ? 16 : 11) {
      outflowAt(f, a, CR);
      const q = frame(f, a, CR.b, FP);
      out.push(q.x, Math.max(poolY - 0.3 - (a - oStart) * 0.004, S.height(q.x, q.z) + 0.55), q.z);
      outHw.push(CR.half * 0.62);
      if (++k % 16 === 0) yield;
    }
    const rt: FallsRt = {
      site: f,
      topY,
      poolY,
      floorY,
      drop,
      lipA,
      path,
      pathLa,
      pathHw,
      n,
      creek,
      creekHw,
      out,
      outHw,
      px: pool.x,
      pz: pool.z,
      poolR: f.poolR,
      plugTop,
      colId: 0,
    };
    if (f.cave > 0) this.addRoofCollider(rt);
    this.known.set(f.key, rt);
    this.stats.sampled++;
  }

  private reject(f: FallsSite): void {
    this.known.set(f.key, null);
    this.stats.rejected++;
  }

  /** Merge the visible set into the water / mist / roof meshes (anchor = the first site's pool, ABSOLUTE). */
  private build(sites: FallsRt[]): void {
    this.clearMeshes();
    this.shown = sites;
    this.stats.shown = sites.length;
    this.stats.rebuilds++;
    if (!sites.length) return;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const ax = Math.round(sites[0].px);
    const az = Math.round(sites[0].pz);
    const ay = 0;
    const low = ctx.quality.level === 'low';
    const wb = newWaterBuf();
    const mb = newMistBuf();
    const tmp = new Float64Array(64 * 3);
    for (const rt of sites) {
      const f = rt.site;
      const seed = (f.ci * 0.137 + f.cj * 0.071) % 1;
      // curtain (+ a thinner veil in front of the great ones)
      for (let i = 0; i < rt.n; i++) {
        tmp[i * 3] = rt.path[i * 3] - ax;
        tmp[i * 3 + 1] = rt.path[i * 3 + 1] - ay;
        tmp[i * 3 + 2] = rt.path[i * 3 + 2] - az;
      }
      const cols = f.great ? 14 : Math.max(3, Math.round(f.W / 7));
      addRibbon(wb, tmp, rt.n, rt.pathHw, -f.uz, f.ux, cols, 0, f.great ? 26 : 13, seed, f.great ? 10 : 1.2, f.ux, 0, f.uz);
      if (f.great) {
        for (let i = 0; i < rt.n; i++) {
          tmp[i * 3] += f.ux * 7;
          tmp[i * 3 + 2] += f.uz * 7;
        }
        const hw2 = new Float64Array(rt.n);
        for (let i = 0; i < rt.n; i++) hw2[i] = rt.pathHw[i] * 0.82;
        addRibbon(wb, tmp, rt.n, hw2, -f.uz, f.ux, 10, 0, 31, seed + 0.37, 6, f.ux, 0, f.uz);
      }
      // creek + outflow
      const cN = rt.creek.length / 3;
      for (let i = 0; i < cN; i++) {
        tmp[i * 3] = rt.creek[i * 3] - ax;
        tmp[i * 3 + 1] = rt.creek[i * 3 + 1] - ay;
        tmp[i * 3 + 2] = rt.creek[i * 3 + 2] - az;
      }
      addRibbon(wb, tmp, cN, rt.creekHw, -f.uz, f.ux, f.great ? 6 : 2, 2, f.great ? 4 : 2.2, seed);
      const oN = rt.out.length / 3;
      if (oN >= 2) {
        for (let i = 0; i < oN; i++) {
          tmp[i * 3] = rt.out[i * 3] - ax;
          tmp[i * 3 + 1] = rt.out[i * 3 + 1] - ay;
          tmp[i * 3 + 2] = rt.out[i * 3 + 2] - az;
        }
        addRibbon(wb, tmp, oN, rt.outHw, -f.uz, f.ux, 2, 2, f.great ? 3.2 : 1.8, seed + 0.5);
      }
      // the pool (foam boils where the curtain lands)
      const footLa = rt.pathLa[rt.n - 1];
      const fx = (footLa - f.poolA) * f.ux;
      const fz = (footLa - f.poolA) * f.uz;
      addDisc(wb, rt.px - ax, rt.poolY - ay, rt.pz - az, rt.poolR * 0.99, f.great ? 4 : 3, f.great ? 28 : 16, seed, f.W * (f.great ? 0.55 : 0.75), fx, fz);
      // mist from the foot
      if (!low) {
        const foot = frame(f, footLa, 0, FP);
        const count = f.great ? CFG.falls.mistGreat : Math.round(CFG.falls.mistSmall * (0.6 + f.W / 46));
        const spots = f.great ? 9 : 3;
        for (let s = 0; s < spots; s++) {
          const lb = ((s + 0.5) / spots - 0.5) * f.W * 1.05;
          const px = foot.x - f.uz * lb - ax;
          const pz = foot.z + f.ux * lb - az;
          addMist(mb, px, rt.poolY + 1, pz, Math.ceil(count / spots), f.great ? 46 : 7 + f.W * 0.35, f.great ? 70 : 5 + f.W * 0.3, f.great ? 150 : rt.drop * 0.35, f.great ? 0.09 : 0.14, seed + s * 0.11, f.great ? 30 : 4, f.great ? 30 : 4);
        }
      }
    }
    const scene = ctx.engine.scene;
    const wg = waterGeometry(wb);
    this.stats.tris = wb.idx.length / 3;
    const water = new THREE.Mesh(wg, fallsWaterMaterial());
    water.position.set(ax - o.x, ay, az - o.z);
    water.renderOrder = 2;
    water.userData.owner = 'jungle.falls';
    scene.add(water);
    this.water = water;
    if (mb.m0.length) {
      const mg = mistGeometry(mb);
      mg.boundingSphere = wg.boundingSphere ? wg.boundingSphere.clone() : new THREE.Sphere(new THREE.Vector3(), 4000);
      mg.boundingSphere.radius += 400;
      const mist = new THREE.Mesh(mg, mistMaterial());
      mist.position.copy(water.position);
      mist.renderOrder = 3;
      mist.userData.owner = 'jungle.falls';
      scene.add(mist);
      this.mist = mist;
      this.stats.mist = mb.m0.length / 4;
    } else this.stats.mist = 0;
    const roofs = sites.filter((s) => s.plugTop > 0);
    if (roofs.length) {
      const rg = roofGeometry(roofs, ax, ay, az);
      const roof = new THREE.Mesh(rg, roofMaterial());
      roof.position.copy(water.position);
      roof.castShadow = true;
      roof.receiveShadow = true;
      roof.userData.owner = 'jungle.falls';
      scene.add(roof);
      this.roof = roof;
    }
    this.applyHidden();
  }

  /** A streamed cuboid collider for a Thunder Falls cave roof (ABSOLUTE aabb). */
  private addRoofCollider(rt: FallsRt): void {
    const f = rt.site;
    const ctx = this.ctx;
    const la0 = -f.cave - 6;
    const la1 = rt.lipA;
    const y0 = rt.floorY + f.caveH;
    const y1 = rt.plugTop;
    if (y1 - y0 < 10) return;
    const cA = (la0 + la1) * 0.5;
    const c = frame(f, cA, 0, { x: 0, z: 0 });
    const hx = (la1 - la0) * 0.5;
    const hz = f.caveHalf + 6;
    const hy = (y1 - y0) * 0.5;
    const r = Math.sqrt(hx * hx + hz * hz);
    const yaw = Math.atan2(-f.uz, f.ux);
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
    const build = (): RAPIER.Collider[] => {
      const o = ctx.origin.offset;
      const col = ctx.physics.world.createCollider(
        R.ColliderDesc.cuboid(hx, hy, hz)
          .setTranslation(c.x - o.x, y0 + hy, c.z - o.z)
          .setRotation({ x: q.x, y: q.y, z: q.z, w: q.w })
          .setFriction(0.9)
          .setCollisionGroups(groups(G.WORLD, G.ALL)),
      );
      ctx.physics.tag(col, { kind: 'ground', material: 'rock' });
      return [col];
    };
    rt.colId = ctx.colliders?.addStatic?.('jungle.falls', { minX: c.x - r, minY: y0, minZ: c.z - r, maxX: c.x + r, maxY: y1, maxZ: c.z + r }, build) ?? 0;
  }

  private applyHidden(): void {
    const on = !this.hidden;
    if (this.water) this.water.visible = on;
    if (this.mist) this.mist.visible = on;
    if (this.roof) this.roof.visible = on;
  }

  private clearMeshes(): void {
    for (const m of [this.water, this.mist, this.roof]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
    }
    this.water = this.mist = this.roof = null;
  }

  // ─────────────────────────────── live: spray, roar, crossings ───────────────────────────────

  private live(dt: number): void {
    this.nearest = null;
    if (!this.shown.length || this.hidden) {
      this.roar.update(dt, 0, 0);
      return;
    }
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const cam = ctx.engine.camera.position;
    const cx = cam.x + o.x;
    const cz = cam.z + o.z;
    let best: FallsRt | null = null;
    let bd = Infinity;
    let loud = 0;
    for (const rt of this.shown) {
      const fx = rt.path[(rt.n - 1) * 3];
      const fz = rt.path[(rt.n - 1) * 3 + 2];
      const d = Math.sqrt((fx - cx) ** 2 + (fz - cz) ** 2 + (cam.y - (rt.poolY + rt.drop * 0.4)) ** 2 * 0.5);
      if (d < bd) {
        bd = d;
        best = rt;
      }
      const size = Math.sqrt(rt.drop * rt.site.W);
      const r0 = 120 + size * 2.2;
      loud = Math.max(loud, Math.min(1, size / 110 + 0.25) * (1 - Math.min(1, Math.max(0, (d - r0 * 0.25) / (r0 * 2.75)))));
    }
    if (!best) return;
    this.nearest = { rt: best, d: bd };
    this.roar.update(dt, loud, best.site.great ? 1 : 0.4);
    const f = best.site;
    // spray at the foot (≤ 450 m)
    this.sprayT -= dt;
    if (bd < 450 && this.sprayT <= 0 && ctx.fx.splash) {
      const low = ctx.quality.level === 'low';
      this.sprayT = (f.great ? 0.22 : 0.5) * (low ? 2.5 : 1);
      const footLa = best.pathLa[best.n - 1];
      const lb = (Math.random() - 0.5) * f.W;
      frame(f, footLa + (Math.random() - 0.3) * 6, lb, FP);
      _p.set(FP.x - o.x, best.poolY + 0.2, FP.z - o.z);
      _v.set(f.ux * 3, f.great ? 16 + Math.random() * 10 : 7 + Math.random() * 5, f.uz * 3);
      ctx.fx.splash({ position: _p, velocity: _v, size: f.great ? 3.2 : 1.1 + f.W / 40 });
    }
    // through the curtain: the focus crosses the curtain sheet inside its width and height
    const foc = ctx.control?.active?.focus;
    if (!foc || bd > 700) {
      this.lastKey = '';
      return;
    }
    const lx = foc.x + o.x - f.x;
    const lz = foc.z + o.z - f.z;
    const la = lx * f.ux + lz * f.uz;
    const lb = -lx * f.uz + lz * f.ux;
    const y = foc.y;
    // the curtain's la at this height (path is monotonic in y)
    let cla = NaN;
    for (let i = 0; i + 1 < best.n; i++) {
      const y0 = best.path[i * 3 + 1];
      const y1 = best.path[i * 3 + 4];
      if (y <= y0 && y >= y1) {
        const t = y0 - y1 > 1e-3 ? (y0 - y) / (y0 - y1) : 0;
        cla = best.pathLa[i] + (best.pathLa[i + 1] - best.pathLa[i]) * t;
        break;
      }
    }
    const inside = cla === cla && Math.abs(lb) < f.W * 0.55;
    const side = inside ? (la > cla ? 1 : -1) : 0;
    this.crossT -= dt;
    if (this.lastKey === f.key && side !== 0 && this.lastSide !== 0 && side !== this.lastSide && this.crossT <= 0) this.crossed(best, foc);
    this.lastKey = f.key;
    this.lastSide = side;
  }

  private crossed(rt: FallsRt, foc: THREE.Vector3): void {
    const ctx = this.ctx;
    const f = rt.site;
    this.crossT = 3;
    this.stats.crossings++;
    if (ctx.fx.splash) {
      for (let i = 0; i < (f.great ? 4 : 2); i++) {
        _p.set(foc.x + (Math.random() - 0.5) * 8, foc.y + (Math.random() - 0.5) * 6, foc.z + (Math.random() - 0.5) * 8);
        _v.set(f.ux * 6, 4 + Math.random() * 6, f.uz * 6);
        ctx.fx.splash({ position: _p, velocity: _v, size: f.great ? 3 : 1.6 });
      }
    }
    ctx.events.emit('vibrate', { pattern: f.great ? 220 : 90 });
    if (f.great) {
      ctx.game.slowMo(0.45, 1.0);
      ctx.events.emit('toast', { text: `🌊 Through ${f.name}! (${Math.round(rt.drop)} m of water over you)`, ms: 2600 });
    }
  }

  /** Viewpoint for commands: `dist` m out from the foot along the flow, at the lip's height (ABSOLUTE). */
  view(rt: FallsRt, dist: number): { x: number; z: number; y: number; heading: number } {
    const f = rt.site;
    const p = frame(f, rt.pathLa[rt.n - 1] + dist, 0, { x: 0, z: 0 });
    return { x: p.x, z: p.z, y: rt.topY, heading: ((Math.atan2(-f.ux, f.uz) * 180) / Math.PI + 360) % 360 };
  }

  /** The curtain's middle at the cave height (great) / half way down (ABSOLUTE): fly-through aim point. */
  /** REUSED result: copy what you keep. */
  aimPoint(rt: FallsRt): { x: number; y: number; z: number } {
    const f = rt.site;
    const y = f.great ? rt.floorY + f.caveH * 0.55 : rt.poolY + rt.drop * 0.5;
    let la = rt.pathLa[rt.n - 1];
    for (let i = 0; i + 1 < rt.n; i++) {
      if (rt.path[i * 3 + 1] >= y && rt.path[i * 3 + 4] <= y) {
        la = rt.pathLa[i];
        break;
      }
    }
    frame(f, la, 0, AIM);
    AIM.y = y;
    return AIM;
  }

  /** Sampled + kept sites around an ABSOLUTE point (sampling the missing ones now: commands). */
  listAround(ax: number, az: number, radius: number, max = 40): FallsRt[] {
    fallsInRect(ax - radius, az - radius, ax + radius, az + radius, CONFIG.game.seed, this.rect);
    const out: FallsRt[] = [];
    const sites = this.rect.slice().sort((a, b) => (a.x - ax) ** 2 + (a.z - az) ** 2 - ((b.x - ax) ** 2 + (b.z - az) ** 2));
    for (const s of sites) {
      if (out.length >= max) break;
      if ((s.x - ax) ** 2 + (s.z - az) ** 2 > radius * radius) continue;
      if (!this.known.has(s.key)) {
        const g = this.sample(s);
        while (!g.next().done) {
          /* run it now */
        }
      }
      const rt = this.known.get(s.key);
      if (rt) out.push(rt);
    }
    return out;
  }

  /** One site sampled now (null = rejected: not jungle, wet, or no real drop). */
  ensure(s: FallsSite): FallsRt | null {
    if (!this.known.has(s.key)) {
      const g = this.sample(s);
      while (!g.next().done) {
        /* run it now */
      }
    }
    return this.known.get(s.key) ?? null;
  }

  /** The nearest valid Thunder Falls (great falls) to an ABSOLUTE point, cells outward up to `rings` (sampled now). */
  nearestGreat(ax: number, az: number, rings = 3): FallsRt | null {
    const C = JFALLS.great.cell;
    const ci = Math.floor(ax / C);
    const cj = Math.floor(az / C);
    const cands: FallsSite[] = [];
    for (let i = ci - rings; i <= ci + rings; i++) for (let j = cj - rings; j <= cj + rings; j++) {
      const g = greatFallsOf(i, j, CONFIG.game.seed);
      if (g) cands.push(g);
    }
    cands.sort((a, b) => (a.x - ax) ** 2 + (a.z - az) ** 2 - ((b.x - ax) ** 2 + (b.z - az) ** 2));
    for (const g of cands) {
      const rt = this.ensure(g);
      if (rt) return rt;
    }
    return null;
  }

  /** Force the next scan + rebuild (quality change, restore). */
  invalidate(): void {
    this.shownKey = '#';
    this.scanT = 0;
  }

  dispose(): void {
    this.task?.cancel();
    this.task = null;
    this.job = null;
    this.clearMeshes();
    for (const rt of this.known.values()) if (rt?.colId) this.ctx.colliders?.remove?.(rt.colId);
    this.known.clear();
    this.shown = [];
    this.roar.dispose();
  }
}

// ─────────────────────────────── the cave roofs ───────────────────────────────

function roofMaterial(): THREE.MeshStandardMaterial {
  return sharedStandard({ vertexColors: true, flatShading: true, roughness: 0.95, metalness: 0, side: THREE.DoubleSide });
}

const LIME = new THREE.Color(0xc9c3a6);
const MOSS = new THREE.Color(0x7a8a63);
const DARK = new THREE.Color(0x4f5446);

/**
 * The rock put back above each Thunder Falls cave: a block from the roof height to the shelf, its front face (the
 * cliff behind the curtain) jagged, its underside hung with stalactite points, mossy streaks down the face.
 */
function roofGeometry(sites: FallsRt[], ax: number, ay: number, az: number): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const c = new THREE.Color();
  for (const rt of sites) {
    const f = rt.site;
    const la0 = -f.cave - 6;
    const la1 = rt.lipA;
    const y0 = rt.floorY + f.caveH;
    const y1 = rt.plugTop;
    const hb = f.caveHalf + 6;
    const NU = 12;
    const NV = 8;
    const NA = 5;
    let s = (f.ci * 7919 + f.cj * 104729) >>> 0 || 1;
    const rnd = () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 4294967296;
    };
    const P = (la: number, lb: number, y: number) => {
      frame(f, la, lb, FP);
      return [FP.x - ax, y - ay, FP.z - az];
    };
    const push = (a: number[], b: number[], d: number[], cc: THREE.Color) => {
      pos.push(a[0], a[1], a[2], b[0], b[1], b[2], d[0], d[1], d[2]);
      for (let i = 0; i < 3; i++) col.push(cc.r, cc.g, cc.b);
    };
    // front face (la = la1): grid NU across × NV down, jittered in and out
    const front: number[][][] = [];
    for (let i = 0; i <= NU; i++) {
      const row: number[][] = [];
      for (let j = 0; j <= NV; j++) {
        const lb = -hb + (2 * hb * i) / NU;
        const y = y1 - ((y1 - y0) * j) / NV;
        const edge = i === 0 || i === NU || j === 0;
        const jit = edge ? 0 : (rnd() - 0.5) * 9 - (j === NV ? 4 : 0);
        row.push(P(la1 + jit, lb + (edge ? 0 : (rnd() - 0.5) * 6), y + (edge || j === NV ? 0 : (rnd() - 0.5) * 8)));
      }
      front.push(row);
    }
    for (let i = 0; i < NU; i++) {
      for (let j = 0; j < NV; j++) {
        const t = j / NV;
        c.copy(LIME).lerp(MOSS, 0.25 + 0.5 * rnd() * (1 - t * 0.5)).multiplyScalar(0.85 + 0.15 * rnd());
        push(front[i][j], front[i][j + 1], front[i + 1][j], c);
        push(front[i + 1][j], front[i][j + 1], front[i + 1][j + 1], c);
      }
    }
    // underside: grid NU × NA from the front's bottom row back to the cave's back wall, stalactite points
    const under: number[][][] = [];
    for (let i = 0; i <= NU; i++) {
      const row: number[][] = [];
      for (let k = 0; k <= NA; k++) {
        const la = la1 + ((la0 - la1) * k) / NA;
        const lb = -hb + (2 * hb * i) / NU;
        const edge = i === 0 || i === NU || k === NA;
        const y = k === 0 ? front[i][NV][1] + ay : y0 - (edge ? 0 : rnd() * 10);
        row.push(k === 0 ? front[i][NV] : P(la, lb, y));
      }
      under.push(row);
    }
    for (let i = 0; i < NU; i++) {
      for (let k = 0; k < NA; k++) {
        c.copy(DARK).lerp(LIME, 0.2 + 0.25 * rnd());
        push(under[i][k], under[i + 1][k], under[i][k + 1], c);
        push(under[i + 1][k], under[i + 1][k + 1], under[i][k + 1], c);
      }
    }
    // top (the shelf the river spreads over), sides and back: plain quads
    const tl = P(la1, -hb, y1);
    const tr = P(la1, hb, y1);
    const bl = P(la0, -hb, y1);
    const br = P(la0, hb, y1);
    c.copy(MOSS).lerp(LIME, 0.3);
    push(tl, bl, tr, c);
    push(tr, bl, br, c);
    const sideQuad = (lbS: number) => {
      const a = P(la1, lbS, y1);
      const b = P(la0, lbS, y1);
      const d = P(la0, lbS, y0);
      const e = P(la1, lbS, y0);
      c.copy(LIME).lerp(DARK, 0.3);
      if (lbS < 0) {
        push(a, e, b, c);
        push(b, e, d, c);
      } else {
        push(a, b, e, c);
        push(b, d, e, c);
      }
    };
    sideQuad(-hb);
    sideQuad(hb);
    const bk = [P(la0, -hb, y1), P(la0, hb, y1), P(la0, hb, y0), P(la0, -hb, y0)];
    c.copy(DARK);
    push(bk[0], bk[1], bk[2], c);
    push(bk[0], bk[2], bk[3], c);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

/** Tiny buffers for the warm-up meshes (attributes = the runtime ones). */
function sampleBuf(): WaterBuf {
  const b = newWaterBuf();
  addDisc(b, 0, 0, 0, 2, 1, 6, 0.1, 1);
  return b;
}
function sampleMist(): MistBuf {
  const b = newMistBuf();
  addMist(b, 0, 0, 0, 2, 2, 1, 1, 0.1, 0.3);
  return b;
}

// ─────────────────────────────── the roar ───────────────────────────────

/**
 * The falls' voice (WebAudio through the game's sfx bus): a deep low-passed rumble + a bright hiss band, both swelling
 * with the nearest fall's size and nearness (Thunder Falls carries kilometres). Built on first use, torn down after
 * 4 s of silence.
 */
class FallsRoar {
  private ac: AudioContext | null = null;
  private src: AudioBufferSourceNode | null = null;
  private lowF: BiquadFilterNode | null = null;
  private lowG: GainNode | null = null;
  private hiF: BiquadFilterNode | null = null;
  private hiG: GainNode | null = null;
  private quiet = 0;
  private t = 0;
  level = 0;

  constructor(private ctx: GameContext) {}

  update(dt: number, loud: number, great: number): void {
    this.level = loud;
    if (!this.src) {
      if (loud < 0.02) return;
      if (!this.build()) return;
    }
    if (loud < 0.02) {
      this.quiet += dt;
      if (this.quiet > 4) {
        this.teardown();
        return;
      }
    } else this.quiet = 0;
    const ac = this.ac!;
    this.t += dt;
    const surge = 0.88 + 0.12 * Math.sin(this.t * 1.3) * Math.sin(this.t * 0.37 + 1);
    glide(this.lowG!.gain, Math.min(0.6, loud * loud * (0.35 + 0.25 * great) * surge), ac, 0.35);
    glide(this.lowF!.frequency, 180 + 360 * loud, ac, 0.4);
    glide(this.hiG!.gain, Math.min(0.28, loud * 0.22 * surge), ac, 0.3);
    glide(this.hiF!.frequency, 1600 + 1800 * loud, ac, 0.4);
  }

  private build(): boolean {
    const o = audioOut(this.ctx);
    if (!o) return false;
    const ac = o.ac;
    this.ac = ac;
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    src.loop = true;
    const lowF = ac.createBiquadFilter();
    lowF.type = 'lowpass';
    lowF.frequency.value = 300;
    const lowG = ac.createGain();
    lowG.gain.value = 0;
    const hiF = ac.createBiquadFilter();
    hiF.type = 'bandpass';
    hiF.frequency.value = 2400;
    hiF.Q.value = 0.6;
    const hiG = ac.createGain();
    hiG.gain.value = 0;
    src.connect(lowF).connect(lowG).connect(o.dest);
    src.connect(hiF).connect(hiG).connect(o.dest);
    src.start();
    this.src = src;
    this.lowF = lowF;
    this.lowG = lowG;
    this.hiF = hiF;
    this.hiG = hiG;
    return true;
  }

  private teardown(): void {
    try {
      this.src?.stop();
    } catch {
      /* stopped */
    }
    for (const n of [this.src, this.lowF, this.lowG, this.hiF, this.hiG]) n?.disconnect();
    this.src = null;
    this.lowF = this.lowG = this.hiF = this.hiG = null;
    this.quiet = 0;
  }

  dispose(): void {
    this.teardown();
  }
}
