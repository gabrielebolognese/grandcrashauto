import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { hashString } from '../../core/rng';
import type { GameContext } from '../../game/contracts';
import type { StructureSite } from '../structures/types';
import { CHAIN } from './config';
import { patchChainMaterial } from './farMaterial';
import { chainSitesInRect, kindOfType, type ChainSiteKind, type LatticeKind } from './gen';
import { GLOW_BEACON, GLOW_FLARE, type ChainGlows } from './glows';
import { BOX, CYL, PRISM, SHAPES, SPH, TANK, TOWER, siteLayout, type Layout, type Part } from './layouts';
import { paint, prismGeometry } from './render';

/**
 * S07-b · Chain sites far LOD. Near sites (render.ts) are built within 4.5–7 km; beyond that, out to 8 / 12 / 15 km
 * (quality), every lattice site the S01 streamer has settled is drawn as cheap silhouettes: its cooling towers,
 * distillation columns, flare stack, chimney, tank farm, LPG spheres and big buildings (the parts that read from
 * kilometres away, each a low-poly unit shape) in ONE BatchedMesh for all far sites (1 draw call, ~40 instances per
 * refinery), plus glow points (glows.ts: blinking red obstacle lights, the flare flame). Same W04 squash + haze as
 * the near material, so the hand-over at the unload distance is seamless; a site's silhouette hides the moment its
 * near build completes and comes back when it unloads.
 * Burnt sites: the burn memory (Chain.ts `memory`) keeps a site burnt after it unloads: its far silhouette is charred,
 * cooling towers are stumps, tanks squashed, columns lie toppled, spheres gone, beacons out, the flare flame out.
 * ABSOLUTE positions (StructureSite); the mesh is noOriginShift and rewritten on origin shifts (≤ a few hundred).
 */

/** Mirrors Chain.ts INTACT (no value import: Chain.ts imports this file). */
const NODE_INTACT = 0;
/** glowNode code of the flare flame (off once the site burnt). */
const FLARE_NODE = -2;
const CAP = 1024;
const CHAR = new THREE.Color(0x2a2522);
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');

/** A site's burn record (kept by the chain engine after it unloads; far + near rebuild read it). */
export interface BurnMemo {
  key: string;
  kind: ChainSiteKind;
  name: string;
  /** Site centre (ABSOLUTE, floor height). */
  ax: number;
  ay: number;
  az: number;
  radius: number;
  /** Per node: 1 = exploded / collapsed. */
  gone: Uint8Array;
  /** Per part: char 0..1 (scenery scorched by the blasts). */
  char: Float32Array;
  exploded: number;
  total: number;
  /** Chain clock of its last blast. */
  lastBlast: number;
  /** Bumped on every write (far recs re-apply their look). */
  ver: number;
  /** The map's fire mark is up. */
  markOn: boolean;
}

/** What the far view reads from the chain engine. */
export interface FarHost {
  readonly sites: ReadonlyMap<string, { disposed: boolean; nodes: readonly { state: number }[] }>;
  readonly memory: ReadonlyMap<string, BurnMemo>;
}

interface FarRec {
  key: string;
  site: StructureSite;
  kind: LatticeKind;
  layout: Layout;
  cs: number;
  sn: number;
  /** far part → layout part index */
  parts: Int32Array;
  /** far part → BatchedMesh instance id (−1 = none: the batch was full) */
  ids: Int32Array;
  /** far part drawable (0 = its wreck is gone) */
  vis: Uint8Array;
  visDirty: boolean;
  glowSlot: number[];
  glowNode: number[];
  shown: boolean;
  /** memo version written (−2 = never, 0 = intact) */
  memoVer: number;
  /** far part: its node was written gone / is animating (tower collapse, column topple) */
  wgone: Uint8Array;
  anim: Uint8Array;
  removed: boolean;
  seen: number;
  dist: number;
}

/** A far part falling while you watch (a remote chain): cooling towers telescope down, columns topple. */
interface FarAnim {
  r: FarRec;
  k: number;
  t0: number;
  dur: number;
}

/** Parts that read from 5+ km: towers, tanks, spheres, tall stacks / columns, big buildings and roofs. */
function isFar(p: Part): boolean {
  switch (p.shape) {
    case TANK:
    case TOWER:
    case SPH:
      return true;
    case CYL:
      return p.tilt === 0 && p.sy >= 14 && p.sx >= 1.5;
    case BOX:
      return p.sy >= 4 && p.sx * p.sz >= 90;
    case PRISM:
      return p.sx * p.sz >= 150;
    default:
      return false;
  }
}

/** Low-poly unit shapes (same conventions as render.ts: base at y 0, unit size), non-indexed, position/normal/color. */
function farShape(shape: number): THREE.BufferGeometry {
  let g: THREE.BufferGeometry;
  switch (shape) {
    case BOX:
      g = paint(new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0), () => 1);
      break;
    case CYL:
      g = paint(new THREE.CylinderGeometry(0.5, 0.5, 1, 8, 1).translate(0, 0.5, 0), () => 1);
      break;
    case SPH:
      g = paint(new THREE.SphereGeometry(0.5, 10, 6).translate(0, 0.5, 0), () => 1);
      break;
    case TANK: {
      const body = paint(new THREE.CylinderGeometry(0.5, 0.5, 0.92, 12, 1, true).translate(0, 0.46, 0), (_x, y) => (y < 0.04 ? 0.72 : 1));
      const roof = paint(new THREE.ConeGeometry(0.5, 0.08, 12, 1, false).translate(0, 0.96, 0), () => 0.86);
      g = mergeGeometries([body, roof], false)!;
      body.dispose();
      roof.dispose();
      break;
    }
    case TOWER: {
      const N = 6;
      const rOf = (t: number) => (t < 0.72 ? 0.3 + 0.2 * (1 - t / 0.72) ** 2 : 0.3 + 0.03 * ((t - 0.72) / 0.28) ** 2);
      const outer: THREE.Vector2[] = [];
      const inner: THREE.Vector2[] = [];
      for (let k = 0; k <= N; k++) outer.push(new THREE.Vector2(rOf(k / N), k / N));
      for (let k = N; k >= 0; k--) inner.push(new THREE.Vector2(rOf(k / N) - 0.012, k / N));
      const o = paint(new THREE.LatheGeometry(outer, 16), (_x, y) => (y < 0.05 ? 0.7 : 0.97 - 0.06 * y));
      const i = paint(new THREE.LatheGeometry(inner, 16), () => 0.55);
      g = mergeGeometries([o, i], false)!;
      o.dispose();
      i.dispose();
      break;
    }
    default:
      g = prismGeometry();
  }
  g.computeBoundingSphere();
  return g;
}

export class ChainFar {
  mesh: THREE.BatchedMesh | null = null;
  private mat: THREE.MeshStandardMaterial | null = null;
  private readonly geo: number[] = [];
  private readonly recs = new Map<string, FarRec>();
  private readonly list: FarRec[] = [];
  private readonly scratch: StructureSite[] = [];
  private refreshT = 0;
  private lastX = NaN;
  private lastZ = NaN;
  private dirty = true;
  private hidden = false;
  private shownSites = 0;
  private stamp = 0;
  private clock = 0;
  private readonly anims: FarAnim[] = [];
  readonly stats = { sites: 0, shown: 0, instances: 0, radius: 0, full: 0 };

  constructor(
    private ctx: GameContext,
    private host: FarHost,
    private glows: ChainGlows,
  ) {}

  init(): void {
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.12, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 2 });
    mat.name = 'chain-far';
    patchChainMaterial(mat, 'chain-far-v1');
    this.mat = mat;
    const geos: THREE.BufferGeometry[] = [];
    let nv = 0;
    for (let s = 0; s < SHAPES; s++) {
      const g = farShape(s);
      geos.push(g);
      nv += g.getAttribute('position').count;
    }
    const bm = new THREE.BatchedMesh(CAP, nv, nv * 2, mat);
    for (const g of geos) this.geo.push(bm.addGeometry(g));
    for (const g of geos) g.dispose();
    // per-instance colours from the start: the program (USE_BATCHING_COLOR) compiles once, behind the loading screen
    const id = bm.addInstance(this.geo[BOX]);
    bm.setColorAt(id, _c.setRGB(1, 1, 1));
    bm.deleteInstance(id);
    // the far squash pulls vertices inside the far plane: the CPU must not cull them by their real distance
    bm.perObjectFrustumCulled = false;
    bm.sortObjects = false;
    bm.frustumCulled = false;
    bm.castShadow = false;
    bm.receiveShadow = false;
    bm.name = 'chain-far';
    bm.visible = false;
    bm.userData.noOriginShift = true;
    bm.userData.owner = 'chain';
    bm.userData.warmup = true;
    this.ctx.engine.scene.add(bm);
    this.mesh = bm;
  }

  /** G07 flat worlds: the far view (and the columns, Chain.ts) are hidden. */
  get worldHidden(): boolean {
    return this.hidden;
  }

  /** Re-scan next frame (quality change, burn memory cleared). */
  poke(): void {
    this.dirty = true;
  }

  /** The near site of `key` was built / disposed (the host map is already up to date). */
  nearChanged(key: string): void {
    const r = this.recs.get(key);
    if (r) this.sync(r);
    else if (!this.host.sites.has(key)) this.dirty = true; // just unloaded: its silhouette at once
    if (this.mesh) this.mesh.visible = !this.hidden && this.shownSites > 0;
  }

  /** The burn memory of `key` changed (written / forgotten). */
  memoChanged(key: string): void {
    const r = this.recs.get(key);
    if (r) this.sync(r);
  }

  update(dt: number): void {
    const m = this.mesh;
    if (!m) return;
    this.clock += dt;
    if (this.anims.length) this.stepAnims();
    // G07 flat worlds: nothing stands in the void
    const susp = !!(this.ctx.terrain as unknown as { suspended?: boolean } | undefined)?.suspended;
    if (susp !== this.hidden) {
      this.hidden = susp;
      this.glows.setHidden(susp);
    }
    if (susp) {
      m.visible = false;
      return;
    }
    this.refreshT -= dt;
    const c = this.ctx.engine.camera.position;
    const o = this.ctx.origin.offset;
    const fx = c.x + o.x, fz = c.z + o.z;
    const mv = CHAIN.far.move;
    if (this.refreshT <= 0 || this.dirty || Number.isNaN(this.lastX) || Math.abs(fx - this.lastX) > mv || Math.abs(fz - this.lastZ) > mv) this.refresh(fx, fz);
    m.visible = this.shownSites > 0;
  }

  private refresh(fx: number, fz: number): void {
    this.refreshT = CHAIN.far.refreshS;
    this.dirty = false;
    this.lastX = fx;
    this.lastZ = fz;
    const R = CHAIN.far.radius[this.ctx.quality.level ?? 'medium'] ?? 12000;
    this.stats.radius = R;
    let list: StructureSite[];
    try {
      list = chainSitesInRect(fx - R, fz - R, fx + R, fz + R, this.scratch, true);
    } catch {
      return;
    }
    const stamp = ++this.stamp;
    let builds = 0;
    for (let i = 0; i < list.length; i++) {
      const st = list[i];
      const dx = st.ax - fx, dz = st.az - fz;
      const d = Math.sqrt(dx * dx + dz * dz);
      let r = this.recs.get(st.key);
      if (d > R * (r ? 1.05 : 1)) continue;
      if (!r) {
        if (builds >= CHAIN.far.buildsPerPass) {
          this.dirty = true;
          continue;
        }
        builds++;
        r = this.create(st) ?? undefined;
        if (!r) continue;
      }
      r.seen = stamp;
      r.dist = d;
      this.sync(r);
    }
    for (let i = this.list.length - 1; i >= 0; i--) if (this.list[i].seen !== stamp) this.removeAt(i);
    this.stats.sites = this.list.length;
    this.stats.shown = this.shownSites;
  }

  private create(st: StructureSite): FarRec | null {
    const kind = kindOfType(st.type);
    const m = this.mesh;
    if (!kind || !m) return null;
    let layout: Layout;
    try {
      layout = siteLayout(kind, st.seed);
    } catch {
      return null;
    }
    const idx: number[] = [];
    for (let i = 0; i < layout.parts.length; i++) if (isFar(layout.parts[i])) idx.push(i);
    const n = idx.length;
    const r: FarRec = {
      key: st.key, site: st, kind, layout, cs: Math.cos(st.yaw), sn: Math.sin(st.yaw),
      parts: Int32Array.from(idx), ids: new Int32Array(n).fill(-1), vis: new Uint8Array(n).fill(1), visDirty: true,
      glowSlot: [], glowNode: [], shown: false, memoVer: -2, wgone: new Uint8Array(n), anim: new Uint8Array(n), removed: false, seen: 0, dist: 0,
    };
    for (let k = 0; k < n; k++) {
      try {
        const id = m.addInstance(this.geo[layout.parts[idx[k]].shape]);
        m.setVisibleAt(id, false);
        r.ids[k] = id;
        this.stats.instances++;
      } catch {
        this.stats.full++;
        break; // the batch is full: the rest of this site stays undrawn
      }
    }
    this.addGlows(r);
    this.recs.set(r.key, r);
    this.list.push(r);
    return r;
  }

  /** Beacons on cooling-tower rims, chimneys / flare stacks / tall columns; the flare flame. */
  private addGlows(r: FarRec): void {
    const L = r.layout;
    const phase = (hashString(r.key) % 1000) / 1000;
    const minH = CHAIN.far.beaconMinH;
    let n = 0;
    for (let i = 0; i < L.parts.length && n < 8; i++) {
      const p = L.parts[i];
      if (p.shape === TOWER) {
        this.glowAt(r, p.x - p.sx * 0.33, p.y + p.sy + 1, p.z, GLOW_BEACON, phase, p.node);
        this.glowAt(r, p.x + p.sx * 0.33, p.y + p.sy + 1, p.z, GLOW_BEACON, phase, p.node);
        n += 2;
      } else if (p.shape === CYL && p.tilt === 0 && p.sy >= minH && p.sx >= 1.5) {
        this.glowAt(r, p.x + p.sx * 0.55, p.y + p.sy - 3, p.z, GLOW_BEACON, phase, p.node);
        n++;
        if (p.sy >= 120) {
          this.glowAt(r, p.x - p.sx * 0.55, p.y + p.sy * 0.5, p.z, GLOW_BEACON, phase, p.node);
          n++;
        }
      }
    }
    if (L.flare) this.glowAt(r, L.flare.x, L.flare.y + 5, L.flare.z, GLOW_FLARE, phase, FLARE_NODE);
  }

  private glowAt(r: FarRec, x: number, y: number, z: number, kind: number, phase: number, node: number): void {
    const s = r.site;
    const ax = s.ax + x * r.cs + z * r.sn, az = s.az - x * r.sn + z * r.cs;
    const beacon = kind === GLOW_BEACON;
    const slot = this.glows.alloc(ax, s.ay + y, az, beacon ? 2.6 : 11, kind, phase, beacon ? 2.4 : 2.2, 1, beacon ? 0.1 : 0.55, beacon ? 0.06 : 0.16);
    if (slot < 0) return;
    r.glowSlot.push(slot);
    r.glowNode.push(node);
  }

  /** Solids on unless the near site is up; the burnt look when the memo changed; beacons per node state. */
  private sync(r: FarRec): void {
    const near = this.host.sites.get(r.key);
    const nearOn = !!near && !near.disposed;
    const memo = this.host.memory.get(r.key);
    const ver = memo ? memo.ver : 0;
    if (ver !== r.memoVer) {
      // live = a chain unzipping while this silhouette is on screen: towers / columns fall, the rest snaps
      const live = r.shown && r.memoVer !== -2;
      r.memoVer = ver;
      this.writeRec(r, memo, live);
    }
    this.show(r, !nearOn);
    for (let k = 0; k < r.glowSlot.length; k++) {
      const ni = r.glowNode[k];
      let on = true;
      if (ni >= 0) on = nearOn ? near!.nodes[ni]?.state === NODE_INTACT : !(memo && memo.gone[ni]);
      else if (ni === FLARE_NODE) on = nearOn || !memo;
      this.glows.setOn(r.glowSlot[k], on);
    }
  }

  private show(r: FarRec, on: boolean): void {
    if (r.shown === on && !r.visDirty) return;
    r.visDirty = false;
    const m = this.mesh!;
    for (let k = 0; k < r.ids.length; k++) {
      const id = r.ids[k];
      if (id >= 0) m.setVisibleAt(id, on && r.vis[k] === 1);
    }
    if (r.shown !== on) {
      r.shown = on;
      this.shownSites += on ? 1 : -1;
    }
  }

  /** Every far part's matrix + colour (intact, or its wreck from the burn memo); `live` animates fresh falls. */
  private writeRec(r: FarRec, memo: BurnMemo | undefined, live = false): void {
    if (!this.mesh) return;
    const L = r.layout;
    const useMemo = !!memo && memo.gone.length === L.nodes.length;
    const charOk = useMemo && memo!.char.length === L.parts.length;
    for (let k = 0; k < r.ids.length; k++) {
      if (r.ids[k] < 0) continue;
      const pi = r.parts[k];
      const p = L.parts[pi];
      const gone = useMemo && p.node >= 0 && memo!.gone[p.node] === 1;
      const char = charOk ? memo!.char[pi] : 0;
      if (!gone) {
        r.wgone[k] = 0;
        r.anim[k] = 0; // a restore stops a fall
        this.writePart(r, k, false, char, 1);
        continue;
      }
      if (!r.wgone[k]) {
        r.wgone[k] = 1;
        const nk = L.nodes[p.node].kind;
        if (live && (nk === 'tower' || nk === 'column')) {
          r.anim[k] = 1;
          this.anims.push({ r, k, t0: this.clock, dur: nk === 'tower' ? 6 : 2.6 });
          this.writePart(r, k, true, char, 0);
          continue;
        }
      }
      if (r.anim[k]) continue; // falling: stepAnims owns its pose
      this.writePart(r, k, true, char, 1);
    }
  }

  /**
   * One far part: intact, or its wreck at fall progress u (0..1; towers telescope down, columns topple, tanks
   * squash, spheres / roofs vanish).
   */
  private writePart(r: FarRec, k: number, gone: boolean, char: number, u: number): void {
    const m = this.mesh!;
    const id = r.ids[k];
    const L = r.layout, s = r.site;
    const p = L.parts[r.parts[k]];
    const o = this.ctx.origin.offset;
    let sxK = 1, syK = 1, szK = 1, dy = 0, vis = 1;
    let yaw = s.yaw + p.yaw, tilt = p.tilt;
    if (gone) {
      const nk = L.nodes[p.node].kind;
      const e = u * u;
      char = Math.max(char, 0.82 * Math.min(1, 0.4 + u));
      if (nk === 'tank') {
        if (p.shape === TANK) {
          syK = 0.32;
          sxK = szK = 1.05;
        }
      } else if (nk === 'tower') {
        sxK = szK = 1 + 0.12 * e;
        syK = 1 - 0.84 * e;
      } else if (nk === 'column') {
        // toppled, a fixed direction per column (a vertical cylinder looks the same under any yaw)
        yaw = ((hashString(r.key) + p.node * 7919) % 6283) / 1000;
        tilt = p.tilt + (Math.PI / 2 - 0.08 - p.tilt) * e;
        dy = p.sx * 0.4 * u;
      } else if (nk === 'shed' || nk === 'magazine') {
        if (p.shape === PRISM) vis = 0;
        else syK = 0.45;
      } else if (nk === 'boiler') {
        if (p.y > 1) vis = 0;
      } else vis = 0; // spheres, pumps, crates…: rubble, not silhouettes
    }
    if (r.vis[k] !== vis) {
      r.vis[k] = vis;
      r.visDirty = true;
    }
    const ax = s.ax + p.x * r.cs + p.z * r.sn, az = s.az - p.x * r.sn + p.z * r.cs;
    _e.set(tilt, yaw, 0, 'YXZ');
    _q.setFromEuler(_e);
    _p.set(ax - o.x, s.ay + p.y + dy, az - o.z);
    _s.set(p.sx * sxK, p.sy * syK, p.sz * szK);
    _m.compose(_p, _q, _s);
    m.setMatrixAt(id, _m);
    _c.setHex(p.color);
    if (char > 0) _c.lerp(CHAR, Math.min(1, char));
    m.setColorAt(id, _c);
  }

  /** Falls in progress (≤ a few dozen parts): pose per frame until they land. */
  private stepAnims(): void {
    let vis = false;
    for (let i = this.anims.length - 1; i >= 0; i--) {
      const a = this.anims[i];
      const r = a.r;
      const done = r.removed || !r.anim[a.k] || r.ids[a.k] < 0;
      const u = done ? 1 : Math.min(1, (this.clock - a.t0) / a.dur);
      if (!done) {
        const memo = this.host.memory.get(r.key);
        const pi = r.parts[a.k];
        const char = memo && memo.char.length === r.layout.parts.length ? memo.char[pi] : 0;
        this.writePart(r, a.k, true, char, u);
        if (r.visDirty) vis = true;
      }
      if (done || u >= 1) {
        r.anim[a.k] = 0;
        this.anims[i] = this.anims[this.anims.length - 1];
        this.anims.pop();
      }
    }
    if (vis) for (const r of this.list) if (r.visDirty) this.show(r, r.shown);
  }

  private removeAt(i: number): void {
    const r = this.list[i];
    r.removed = true;
    const m = this.mesh!;
    for (let k = 0; k < r.ids.length; k++) {
      if (r.ids[k] < 0) continue;
      try {
        m.deleteInstance(r.ids[k]);
      } catch {
        /* already gone */
      }
      this.stats.instances--;
    }
    for (const g of r.glowSlot) this.glows.release(g);
    if (r.shown) this.shownSites--;
    this.recs.delete(r.key);
    this.list[i] = this.list[this.list.length - 1];
    this.list.pop();
  }

  /** Floating origin: every far instance rewritten LOCAL (the glows shift themselves). */
  onShift(): void {
    for (const r of this.list) {
      const memo = this.host.memory.get(r.key);
      this.writeRec(r, memo);
      r.memoVer = memo ? memo.ver : 0;
      this.show(r, r.shown);
    }
  }

  /** Far sites for commands / state, nearest first. */
  describe(): { key: string; kind: LatticeKind; name: string; dist: number; drawn: boolean; burnt: boolean }[] {
    return this.list
      .map((r) => ({ key: r.key, kind: r.kind, name: r.site.name, dist: Math.round(r.dist), drawn: r.shown, burnt: this.host.memory.has(r.key) }))
      .sort((a, b) => a.dist - b.dist);
  }

  clear(): void {
    while (this.list.length) this.removeAt(this.list.length - 1);
    this.stats.sites = 0;
    this.stats.shown = 0;
  }

  dispose(): void {
    this.clear();
    this.mesh?.removeFromParent();
    this.mesh?.dispose();
    this.mat?.dispose();
    this.mesh = null;
    this.mat = null;
  }
}
